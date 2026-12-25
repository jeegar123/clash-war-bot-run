// Updates every player of the managed clans from the Clash API.
// Port of Service::insertDataToPlayers: like there, a refresh starts the CWL over.
// The clan rosters are emptied, nobody is eligible, and only players who are in a
// managed clan now stay on the list. Unlike there, this happens in one write after
// all clans were read, and what is removed is first kept in
// admin_data/refresh_backups/<ms>. The published roster on the website stays.
import { loadMapping, managedClans } from './lib/mapping.js';
import { playerUpdates, resetUpdates } from './lib/players.js';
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

  const parts = [`Updated ${updated} of ${total} players in ${clansRead} of ${clans.length} clans.`];
  if (clansRead === clans.length && total) {
    // Read again: the admin may have changed something in the meantime.
    const [players, entries] = await Promise.all([db.get('admin/players'), db.get('admin/cwl_roster_entries')]);
    const reset = resetUpdates(players, entries, new Set([...members.keys()].map(tagToKey)), now());
    await db.update(reset.updates);
    parts.push('Rosters and eligibility were reset.');
    if (reset.removed) parts.push(`${reset.removed} players who left were removed.`);
  } else {
    parts.push('Rosters and eligibility were not reset, because a clan could not be read.');
  }
  if (problems.length) parts.push(`Problems: ${shortList(problems)}`);
  return { message: parts.join(' '), done: updated, total };
}
