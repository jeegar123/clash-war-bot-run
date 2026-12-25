// Adds (or updates) one player by tag and puts them under a managed clan.
// Port of PlayerController@store.
import { loadMapping, managedClans } from './lib/mapping.js';
import { playerUpdates } from './lib/players.js';
import { normalizeTag, tagToKey, toList } from './lib/util.js';

export async function addPlayer({ db, clash, inputs, progress, now = Date.now }) {
  const tag = normalizeTag(inputs.tag);
  if (!tag) throw new Error('That is not a valid player tag.');
  const clansNode = await db.get('admin/clans');
  const clan = toList(clansNode).find((c) => String(c.id) === String(inputs.clan_id ?? '').trim());
  if (!clan) throw new Error('That clan does not exist.');

  await progress({ message: `Fetching ${tag}`, done: 0, total: 1 });
  let player;
  try {
    player = await clash.player(tag);
  } catch (err) {
    if (err.status === 404) throw new Error(`No player with the tag ${tag} was found.`, { cause: err });
    throw err;
  }

  const mapping = await loadMapping(db);
  const playerId = await mapping.resolve(tag, player.name);
  await db.update({
    ...playerUpdates(player, {
      clanId: clan.id,
      playerId,
      existing: await db.get(`admin/players/${tagToKey(tag)}`),
      inClan: managedClans(clansNode).some((c) => c.tag === player.clan?.tag),
      now: now(),
    }),
    ...mapping.rename(tag, player.name),
  });
  return { message: `${player.name} (${tag}) was added to ${clan.name}.`, done: 1, total: 1 };
}
