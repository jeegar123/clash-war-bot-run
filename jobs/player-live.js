// Everything the Clash API knows about one player right now, for the admin's
// Player Details page. Only writes admin_data/player_live/<player>: the player
// list, eligibility and rosters stay as they are.
import { unitNames } from './lib/army.js';
import {
  ACTIVE_WAR, battles, clanRank, groupInfo, pickCwlWar, warInfo,
} from './lib/playerLive.js';
import { normalizeTag, tagToKey } from './lib/util.js';

// { war, note }: the current war, else the CWL war, else a note why there is none.
async function currentWar(clash, tag) {
  let note = null;
  try {
    const war = await clash.war(tag);
    if (ACTIVE_WAR.has(war?.state)) return { war, note };
  } catch (err) {
    if (err.status !== 403 && err.status !== 404) throw err;
    if (err.status === 403) note = 'The clan’s war log is private.';
  }
  let group;
  try {
    group = await clash.cwlGroup(tag);
  } catch (err) {
    if (err.status === 403 || err.status === 404) return { war: null, note };
    throw err;
  }
  if (!group || group.state === 'ended') return { war: null, note };
  const rounds = (group.rounds || []).map((r) => (r.warTags || []).filter((t) => t && t !== '#0')).filter((r) => r.length);
  const wars = await Promise.all(rounds.slice(-2).reverse().map(async (tags) => (
    (await Promise.allSettled(tags.map((t) => clash.cwlWar(t)))).filter((r) => r.status === 'fulfilled').map((r) => r.value))));
  return { war: pickCwlWar(wars, tag), note };
}

export async function playerLive({ db, clash, inputs, progress, names = unitNames, now = Date.now }) {
  const tag = normalizeTag(inputs.tag);
  if (!tag) throw new Error('That is not a valid player tag.');
  await progress({ message: 'Asking the Clash API', done: 0, total: 0 });
  let player;
  try {
    player = await clash.player(tag);
  } catch (err) {
    if (err.status === 404) throw new Error(`No player with the tag ${tag} was found.`, { cause: err });
    throw err;
  }

  // The profile is enough for a page. Anything else that fails is named, not hidden.
  const failed = [];
  const extra = async (label, load) => {
    try {
      return await load();
    } catch (err) {
      if (err.status !== 404) failed.push(label);
      return null;
    }
  };
  const clanTag = player.clan?.tag;
  const inGroup = player.currentLeagueGroupTag && player.currentLeagueSeasonId;
  const [log, group, clan, war, unitMap] = await Promise.all([
    extra('battle log', () => clash.battleLog(tag)),
    inGroup ? extra('league group', () => clash.leagueGroup(player)) : null,
    clanTag ? extra('clan rank', () => clash.clan(clanTag)) : null,
    clanTag ? extra('war', () => currentWar(clash, clanTag)) : null,
    names(),
  ]);

  await db.update({
    [`admin_data/player_live/${tagToKey(tag)}`]: {
      fetched_at: now(),
      failed,
      profile: player,
      battles: battles(log?.items, unitMap),
      league_group: groupInfo(group, tag),
      clan_rank: clanRank(clan, tag),
      war: warInfo(war?.war, tag, clanTag),
      war_note: war?.note ?? null,
    },
  });
  return { message: `Live data saved.${failed.length ? ` Could not read: ${failed.join(', ')}.` : ''}`, done: 1, total: 1 };
}
