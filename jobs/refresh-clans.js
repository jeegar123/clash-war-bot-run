// Updates every player of the managed clans from the Clash API.
// Port of Service::insertDataToPlayers, without its "delete everything first".
//
// A player who has left all managed clans stays in admin/players, keeps clan_tag
// (the last managed clan) and is_eligible, and gets:
//     in_clan: false, left_at: <ms>
// in_clan is true for current members and missing on rows never refreshed, so
// readers should test `in_clan === false`. It clears itself if they come back.
import { loadMapping, managedClans } from './lib/mapping.js';
import { departedUpdates, playerUpdates } from './lib/players.js';
import { logLine, mapLimit, tagToKey } from './lib/util.js';

const CONCURRENCY = 5;
const BATCH = 10;
const shortList = (items) => items.slice(0, 5).join('; ') + (items.length > 5 ? `; and ${items.length - 5} more` : '');

export async function refreshClans({ db, clash, progress, now = Date.now, log = logLine }) {
  const clans = managedClans(await db.get('admin/clans'));
  if (!clans.length) throw new Error('No active clans with a tag were found.');
  await progress({ message: 'Reading clans', done: 0, total: 0 });

  const problems = [];
  const members = new Map(); // player tag -> clan id
  let clansRead = 0;
  for (const clan of clans) {
    try {
      const data = await clash.clan(clan.tag);
      if (!Array.isArray(data.memberList) || (data.members > 0 && !data.memberList.length)) {
        throw new Error(`Clan ${clan.tag}: the member list is missing`);
      }
      data.memberList.forEach((m) => members.set(m.tag, clan.id));
      clansRead += 1;
    } catch (err) {
      log(err.message);
      problems.push(err.message);
    }
  }
  if (!clansRead) throw new Error(`No clan could be read. ${problems[0]}`);

  const existing = (await db.get('admin/players')) || {};
  const mapping = await loadMapping(db);
  const total = members.size;
  let updated = 0;
  let failed = 0;
  let pending = {};
  let pendingCount = 0;

  const flush = async () => {
    const batch = pending;
    const count = pendingCount;
    pending = {};
    pendingCount = 0;
    if (!count) return;
    await db.update(batch);
    updated += count;
    await progress({ message: `Updating players (${updated + failed} of ${total})`, done: updated + failed, total });
  };

  await mapLimit([...members], CONCURRENCY, async ([tag, clanId]) => {
    let player;
    try {
      player = await clash.player(tag);
    } catch (err) {
      failed += 1;
      log(err.message);
      problems.push(err.message);
      return;
    }
    const playerId = await mapping.resolve(tag, player.name);
    Object.assign(
      pending,
      playerUpdates(player, { clanId, playerId, existing: existing[tagToKey(tag)], now: now() }),
      mapping.rename(tag, player.name),
    );
    pendingCount += 1;
    if (pendingCount >= BATCH) await flush();
  });
  await flush();
  if (total && !updated) throw new Error(`No player could be updated. ${problems.at(-1)}`);

  let departed = 0;
  if (clansRead === clans.length && total) {
    const updates = departedUpdates(existing, new Set([...members.keys()].map(tagToKey)), now());
    departed = Object.keys(updates).filter((path) => path.endsWith('/in_clan')).length;
    if (departed) await db.update(updates);
  }

  const parts = [`Updated ${updated} of ${total} players in ${clansRead} of ${clans.length} clans.`];
  if (departed) parts.push(`${departed} marked as left.`);
  if (problems.length) parts.push(`Problems: ${shortList(problems)}`);
  return { message: parts.join(' '), done: updated, total };
}
