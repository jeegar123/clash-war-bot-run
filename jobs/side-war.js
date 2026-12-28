// The current regular war of the clan on the website's Side War page, copied to
// admin/clan_live/side_war. Run every 5 minutes by listen.js while the page is on.
import { ACTIVE_WAR, apiTime } from './lib/playerLive.js';
import { normalizeTag } from './lib/util.js';

const DEFAULT_TAG = '#2J9GGYVPP'; // also the default on the website
const EVERY = 5 * 60 * 1000;

const num = (value) => Number(value) || 0;
const pct = (side) => Math.round(num(side?.destructionPercentage) * 10) / 10;
const badge = (clan) => clan?.badgeUrls?.medium ?? clan?.badgeUrls?.large ?? clan?.badgeUrls?.small ?? null;

/** The clan to read, or null while the page is switched off. */
async function chosenClan(db) {
  if (await db.get('admin/site/menu/sidewar') !== true) return null;
  const tag = String(await db.get('admin/site/side_war/clan_tag') ?? '').trim().toUpperCase();
  return normalizeTag(tag) === tag ? tag : DEFAULT_TAG; // the website skips other spellings too
}

async function readWar(clash, tag) {
  try {
    return { war: await clash.war(tag), hidden: false };
  } catch (err) {
    if (err.status !== 403 && err.status !== 404) throw err;
    return { war: null, hidden: err.status === 403 };
  }
}

export async function saveSideWar({ db, clash, tag, now = Date.now }) {
  let { war, hidden } = await readWar(clash, tag);
  const sides = () => (war?.opponent?.tag === tag ? [war.opponent, war.clan] : [war?.clan, war?.opponent]);
  let [clan] = sides();
  if (!clan?.name) { // without a war the answer has no name
    clan = await clash.clan(tag).catch((err) => { if (err.status !== 404) throw err; return null; });
  }
  // A key that is new or no longer works also gives 403. The clan was readable just now,
  // so the key is fine and a second 403 does mean a private war log.
  if (hidden) ({ war, hidden } = await readWar(clash, tag));

  const [ours, theirs] = sides();
  const end = ACTIVE_WAR.has(war?.state) ? apiTime(war.endTime) : null;
  await db.update({ 'admin/clan_live/side_war': {
    clan_tag: tag,
    name: clan?.name ?? null,
    badge: badge(clan),
    private: hidden,
    war: end && {
      state: war.state,
      start: apiTime(war.startTime),
      end,
      opponent: theirs?.name ?? null,
      opponent_badge: badge(theirs),
      size: num(war.teamSize),
      stars: num(ours?.stars),
      opponent_stars: num(theirs?.stars),
      pct: pct(ours),
      opponent_pct: pct(theirs),
    },
    fetched_at: now(),
  } });
}

/**
 * Returns a function to call often: it reads the war every 5 minutes, and at once when
 * the page was switched on or the clan changed. getClash is only asked when needed.
 */
export function sideWarWatch({ db, getClash, now = Date.now }) {
  let last = null;
  return async () => {
    const tag = await chosenClan(db);
    if (tag && tag === last?.tag && now() < last.at + EVERY) return;
    last = tag && { tag, at: now() };
    if (tag) await saveSideWar({ db, clash: await getClash(), tag, now });
  };
}
