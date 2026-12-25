// Turns a Clash API player into database updates.
import { tagToKey } from './util.js';

const LIGHT = [
  'townHallLevel', 'expLevel', 'trophies', 'bestTrophies', 'warStars', 'attackWins', 'defenseWins', 'role',
  'warPreference', 'donations', 'donationsReceived', 'clanCapitalContributions', 'heroes',
];

export const HEAVY = [
  'townHallWeaponLevel', 'builderHallLevel', 'builderBaseTrophies', 'bestBuilderBaseTrophies', 'clan', 'league',
  'builderBaseLeague', 'legendStatistics', 'achievements', 'playerHouse', 'labels', 'troops', 'heroEquipment', 'spells',
];

// Field-by-field paths, so is_eligible and anything else the admin stored on
// the player is left alone. inClan says whether the player is in a managed clan
// right now; clan_tag (the managed clan's id) is kept after they leave.
export function playerUpdates(api, { clanId, playerId, existing, inClan = true, now = Date.now() }) {
  const key = tagToKey(api.tag);
  const base = `admin/players/${key}`;
  const updates = {
    [`${base}/tag`]: api.tag,
    [`${base}/name`]: api.name,
    [`${base}/clan_tag`]: String(clanId),
    [`${base}/player_id`]: playerId,
    ...presence(key, existing, inClan, now),
  };
  LIGHT.forEach((field) => { updates[`${base}/${field}`] = api[field] ?? null; });
  if (existing?.is_eligible === undefined) updates[`${base}/is_eligible`] = false;

  const details = {};
  HEAVY.forEach((field) => { if (api[field] !== undefined && api[field] !== null) details[field] = api[field]; });
  // The API is replacing `league` with `leagueTier`, which has the same shape.
  if (!details.league && api.leagueTier) details.league = api.leagueTier;
  updates[`admin_data/player_details/${key}`] = details;
  return updates;
}

function presence(key, existing, inClan, now) {
  const base = `admin/players/${key}`;
  if (inClan) return { [`${base}/in_clan`]: true, [`${base}/left_at`]: null };
  return { [`${base}/in_clan`]: false, [`${base}/left_at`]: existing?.left_at ?? now };
}

/**
 * Empties the rosters, makes nobody eligible and removes players who are in none of
 * the managed clans. Only call this when every managed clan was read: otherwise "not
 * seen" proves nothing. Returns { updates, removed }.
 */
export function resetUpdates(players, rosterEntries, seenKeys, now = Date.now()) {
  const updates = {};
  const gone = {};
  const eligible = {};
  Object.entries(players || {}).forEach(([key, player]) => {
    if (!player) return;
    if (player.is_eligible) eligible[key] = true;
    if (seenKeys.has(key)) {
      updates[`admin/players/${key}/is_eligible`] = false;
    } else {
      gone[key] = player;
      updates[`admin/players/${key}`] = null;
      updates[`admin_data/player_details/${key}`] = null;
    }
  });
  const removed = Object.keys(gone).length;
  updates['admin/cwl_roster_entries'] = null;
  if (rosterEntries || removed || Object.keys(eligible).length) {
    updates[`admin_data/refresh_backups/${now}`] = { cwl_roster_entries: rosterEntries ?? null, eligible, players: gone };
  }
  return { updates, removed };
}
