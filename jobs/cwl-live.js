// The running CWL of our clans, copied to admin_data/cwl_live/<clanKey> for the Current CWL
// page: { status, group, wars }, see lib/cwlGroup.js. Run by listen.js. It only reads the clan
// list and writes only below that path: never rosters, CWL settings or stats.
// Only the newest season is kept.
import { isOldSeason, readCwl } from './lib/cwlGroup.js';
import { managedClans } from './lib/mapping.js';
import { normalizeTag, tagToKey } from './lib/util.js';

export const CWL_LIVE = 'admin_data/cwl_live';
const MINUTE = 60 * 1000;
export const LOOK_EVERY = 5 * MINUTE;
const LAST_START_DAY = 4; // of the month. A CWL that is found later is found within the hour.

/** How long the answer of a clan is good for. */
export function restOf({ state, group, wars = {}, missing = 0 }, now) {
  if (state !== 'ok') return new Date(now).getUTCDate() <= LAST_START_DAY ? LOOK_EVERY : 60 * MINUTE;
  const all = Object.values(wars);
  const over = group.state === 'ended' || (Math.max(0, ...all.map((w) => w.day)) >= 7 && all.every((w) => w.state === 'warEnded'));
  return over && !missing ? 60 * MINUTE : LOOK_EVERY;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What changes in the database. saved: what this clan has there now, or null. */
export function changesOf(path, saved, answer, now) {
  const status = { state: answer.state, checked_at: now, missing: answer.missing ?? 0 };
  if (answer.state !== 'ok') {
    // A finished group stays to look at until its season is over.
    return isOldSeason(saved?.group?.season, now) ? { [path]: { status } } : { [`${path}/status`]: status };
  }
  const { group, wars } = answer;
  if (saved?.group?.id !== group.id) return { [path]: { status, group, wars } };
  const updates = { [`${path}/status`]: status };
  if (!same(saved.group, group)) updates[`${path}/group`] = group;
  Object.entries(wars).forEach(([key, war]) => { if (!same(saved.wars?.[key], war)) updates[`${path}/wars/${key}`] = war; });
  return updates;
}

/**
 * Returns a function to call often: it looks every 5 minutes, and at a clan without a running
 * CWL less often. getClash is only asked when needed. Throws the first problem after all
 * clans had their turn. latest: a Map this keeps filled with the wars of each clan, clanKey -> wars.
 */
export function cwlWatch({ db, getClash, now = Date.now, latest = new Map() }) {
  let looked = -Infinity;
  let kept = null; // clanKey -> what is in the database. Read once, then remembered.
  const due = new Map();

  const load = async () => { kept ??= new Map(Object.entries((await db.get(CWL_LIVE)) || {})); };

  async function look(clash, tag) {
    const key = tagToKey(tag);
    const path = `${CWL_LIVE}/${key}`;
    const saved = kept.get(key) ?? null;
    let answer;
    try {
      answer = await readCwl({ clash, tag, now: now(), known: (id) => (saved?.group?.id === id ? saved.wars ?? {} : {}) });
    } catch (err) {
      // 401 and 403: our key. Anything else is the game, and the page says so.
      if (err.status !== 401 && err.status !== 403) await db.update({ [`${path}/status`]: { state: 'failed', checked_at: now(), missing: 0 } }).catch(() => {});
      throw err;
    }
    const updates = changesOf(path, saved, answer, now());
    try {
      await db.update(updates);
    } catch (err) {
      kept = null; // not known what arrived
      throw err;
    }
    if (answer.state === 'ok') {
      kept.set(key, { group: answer.group, wars: answer.wars });
      latest.set(key, answer.wars);
    } else {
      if (path in updates) kept.delete(key);
      latest.delete(key);
    }
    due.set(key, now() + restOf(answer, now()));
  }

  return async () => {
    if (now() < looked + LOOK_EVERY) return;
    looked = now();
    const tags = [...new Set(managedClans(await db.get('admin/clans')).map((c) => normalizeTag(c.tag)).filter(Boolean))];
    if (!tags.length) return;
    // JSON from the database has no nulls and no fixed order of keys: the first look writes
    // what seems different once more, which does no harm.
    await load();
    const gone = [...kept.keys()].filter((key) => !tags.some((tag) => tagToKey(tag) === key));
    if (gone.length) await db.update(Object.fromEntries(gone.map((key) => [`${CWL_LIVE}/${key}`, null])));
    gone.forEach((key) => { kept.delete(key); latest.delete(key); });

    let problem = null;
    for (const tag of tags) {
      if (now() < (due.get(tagToKey(tag)) ?? 0)) continue;
      try {
        await load();
        await look(await getClash(), tag);
      } catch (err) {
        problem ??= err; // the last data stays
      }
    }
    if (problem) throw problem;
  };
}
