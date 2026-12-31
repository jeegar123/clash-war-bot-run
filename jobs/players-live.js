// The live lookup of player-live.js for everybody who is in a managed clan now, so
// Player Details has recent data without a click. Run every hour by listen.js.
// The same answers show who was active, for the Activity tab of Clan Details.
import { unitCatalog } from './lib/army.js';
import { saveActivity } from './lib/clanActivity.js';
import { managedClans } from './lib/mapping.js';
import { mapLimit } from './lib/util.js';
import { playerLive } from './player-live.js';

const AT_ONCE = 3;
const HOUR = 60 * 60 * 1000;

/** When the next update is due, from the status of the last one. */
export function nextUpdate(last) {
  if (!last?.updated_at || last.partial) return 0;
  // Still "running" without a sign of life for 15 minutes: that runner is gone.
  return last.updated_at + (last.status === 'running' ? HOUR / 4 : HOUR);
}

/** The same client, but clans, wars and leagues that players share are read once. */
export function sharing(clash) {
  const asked = new Map();
  const once = (name, keyOf = (tag) => tag) => (...args) => {
    const key = `${name} ${keyOf(...args)}`;
    if (!asked.has(key)) asked.set(key, clash[name](...args));
    return asked.get(key);
  };
  return { ...clash, ...Object.fromEntries(['clan', 'war', 'cwlGroup', 'cwlWar', 'leagueHistory', 'leagueTiers'].map((name) => [name, once(name)])) };
}

/** The same client, but it remembers the profiles, battle logs and wars that were read. */
export function noting(clash) {
  const noted = { profiles: new Map(), battles: new Map(), wars: [] };
  const note = (name, keep) => clash[name] && {
    [name]: async (tag) => {
      const answer = await clash[name](tag);
      keep(tag, answer);
      return answer;
    },
  };
  return {
    noted,
    clash: {
      ...clash,
      ...note('player', (tag, player) => noted.profiles.set(tag, player)),
      ...note('battleLog', (tag, log) => noted.battles.set(tag, log?.items)),
      ...note('war', (_, war) => noted.wars.push(war)),
      ...note('cwlWar', (_, war) => noted.wars.push(war)),
    },
  };
}

export async function playersLive({
  db, clash, progress, stopped = () => false, lookup = playerLive, catalog = unitCatalog, activity = saveActivity,
}) {
  const clans = managedClans(await db.get('admin/clans'));
  const { noted, clash: watched } = noting(clash);
  const api = sharing(watched);
  const found = await Promise.allSettled(clans.map((clan) => api.clan(clan.tag)));
  const tags = [...new Set(found.flatMap((r) => (r.value?.memberList || []).map((m) => m.tag)))];
  if (!tags.length) throw new Error('No clan could be read.');

  const units = catalog();
  let done = 0;
  let failed = 0;
  await mapLimit(tags, AT_ONCE, async (tag) => {
    if (stopped()) return;
    try {
      await lookup({ db, clash: api, inputs: { tag }, others: false, catalog: () => units, progress: async () => {} });
      done += 1;
    } catch {
      failed += 1; // the last data stays
    }
    if ((done + failed) % 10 === 0) await progress({ message: 'Updating the clan players', done, total: tags.length });
  });
  const partial = done + failed < tags.length; // cut off: the next runner starts over at once
  if (!done && !partial) throw new Error('No player could be updated.');

  // Must not spoil the update itself. What is missed now shows in the next comparison.
  let note = '';
  try {
    const looks = found.flatMap((r, i) => (r.value?.memberList || []).filter((m) => noted.profiles.has(m.tag)).map((m) => (
      { tag: m.tag, clan: clans[i].tag, profile: noted.profiles.get(m.tag), battles: noted.battles.get(m.tag) })));
    if (looks.length) await activity({ db, looks, wars: noted.wars, complete: !partial });
  } catch (err) {
    note = ` Activity was not saved: ${err.message}`;
  }
  return { message: `Updated ${done} of ${tags.length} clan players.${note}`, done, total: tags.length, partial };
}
