// Any clan, for the Activity tab of the admin's Clan Details: who attacked lately. Nothing is
// kept: the page deletes the answer when it has read it, and what a closed page leaves
// behind is deleted here. Runs only in the Site runner (listen.js).
import { attackSummary } from './lib/attackLog.js';
import { mapLimit, normalizeTag, tagToKey } from './lib/util.js';

export const LOOKUPS = 'admin_data/clan_lookup';
const AT_ONCE = 4;
const KEEP_MS = 2 * 60 * 1000;

/** Deletes answers that nobody read. They can only be there if the page was closed. */
export async function clearLookups(db, now = Date.now(), place = LOOKUPS) {
  const old = Object.entries((await db.get(place)) || {}).filter(([, v]) => !(now - v?.at < KEEP_MS));
  if (old.length) await db.update(Object.fromEntries(old.map(([key]) => [`${place}/${key}`, null])));
}

// No tag or name in the messages: they stay in admin_data/jobs.
export async function clanAttacks({ db, clash, inputs, now = Date.now }) {
  const tag = normalizeTag(inputs.tag);
  if (!tag) throw new Error('That is not a valid clan tag.');
  await clearLookups(db, now());
  const path = `${LOOKUPS}/${tagToKey(tag)}`;
  const answer = (value) => db.update({ [path]: { ...value, at: now() } });
  try {
    await answer({ status: 'running' });
    const api = await clash;
    let clan;
    try {
      clan = await api.clan(tag);
    } catch (err) {
      if (err.status !== 404) throw new Error('The game did not answer for this clan.', { cause: err });
      const message = 'The game knows no clan with this tag.'; // a typo, not a failed job
      await answer({ status: 'failed', message });
      return { message, done: 0, total: 0 };
    }
    const list = clan?.memberList || [];
    const members = {};
    let failed = 0;
    await mapLimit(list, AT_ONCE, async (m) => {
      let log = null; // null: could not be read, which is not the same as no attack
      try {
        log = attackSummary((await api.battleLog(m.tag))?.items, now());
      } catch {
        failed += 1;
      }
      members[tagToKey(m.tag)] = { name: String(m.name), log };
    });
    if (list.length && failed === list.length) throw new Error('The game did not answer for the members of this clan.');
    await answer({ status: 'completed', members });
    return { message: `Read ${list.length - failed} of ${list.length} members.`, done: list.length - failed, total: list.length };
  } catch (err) {
    await answer({ status: 'failed', message: err.cause || err.status === undefined ? err.message : 'The game did not answer.' });
    throw err;
  }
}
