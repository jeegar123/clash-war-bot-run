// The live lookup of player-live.js for everybody who is in a managed clan now, so
// Player Details has recent data without a click. Run every hour by listen.js.
import { unitCatalog } from './lib/army.js';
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

export async function playersLive({ db, clash, progress, stopped = () => false, lookup = playerLive, catalog = unitCatalog }) {
  const clans = managedClans(await db.get('admin/clans'));
  const api = sharing(clash);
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
  return { message: `Updated ${done} of ${tags.length} clan players.`, done, total: tags.length, partial };
}
