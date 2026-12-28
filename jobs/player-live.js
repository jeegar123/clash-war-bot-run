// Everything the Clash API knows about one player right now, for the admin's
// Player Details page. Only writes admin_data/player_live/<player> and the unit
// pictures in admin_data/unit_pictures: the player list, eligibility and rosters stay as they are.
import { unitCatalog } from './lib/army.js';
import { clanEvents, clanStays } from './lib/clanHistory.js';
import {
  ACTIVE_WAR, attackStats, battleLimit, battles, clanRank, groupInfo, pickCwlWar, rankHistory, warInfo,
} from './lib/playerLive.js';
import { mapLimit, normalizeTag, tagToKey, toList } from './lib/util.js';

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

// What stays as it was when the API does not answer for it during an hourly update.
const PARTS = {
  'battle log': ['battles'], 'league group': ['league_group'], 'clan rank': ['clan_rank'], war: ['war', 'war_note'], 'clan history': ['clan_history'],
  'rank history': ['rank_history'], 'league names': ['rank_history'],
};

// The API gives the weekly number of attacks only for finished weeks. A player new to
// the league has none there, so a few others from the same league group are asked.
async function weeklyAttacks(clash, player, groupLoad, historyLoad) {
  const tier = player.leagueTier?.id;
  const limitOf = async (tag) => battleLimit((await clash.leagueHistory(tag))?.items, tier);
  const mine = await historyLoad;
  if (!mine) return null; // the API did not answer: do not ask it for ten more players
  const own = battleLimit(mine.items, tier);
  if (own) return own;
  const others = ((await groupLoad)?.members || []).map((m) => m.playerTag).filter((t) => t && t !== player.tag).slice(0, 10);
  const found = await Promise.allSettled(others.map(limitOf));
  return found.find((r) => r.value)?.value ?? null;
}

// others: false leaves out the attacks of everybody else in the league group (some 100
// requests) and keeps the ones from the last full lookup of the same group.
// `clash` may be a promise: signing in takes seconds, so what needs no key starts before it.
export async function playerLive({ db, clash, inputs, progress, catalog = unitCatalog, history = clanEvents, others = true, now = Date.now }) {
  const tag = normalizeTag(inputs.tag);
  if (!tag) throw new Error('That is not a valid player tag.');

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
  const unitsLoad = catalog();
  const eventsLoad = extra('clan history', () => history(tag));
  const [api] = await Promise.all([clash, progress({ message: 'Asking the Clash API', done: 0, total: 0 })]);
  let player;
  try {
    player = await api.player(tag);
  } catch (err) {
    if (err.status === 404) throw new Error(`No player with the tag ${tag} was found.`, { cause: err });
    throw err;
  }

  const clanTag = player.clan?.tag;
  const inGroup = player.currentLeagueGroupTag && player.currentLeagueSeasonId;
  const groupLoad = inGroup ? extra('league group', () => api.leagueGroup(player)) : null;
  const historyLoad = extra('rank history', () => api.leagueHistory(tag));
  const [log, group, limit, weeks, leagues, clan, war, events, units] = await Promise.all([
    extra('battle log', () => api.battleLog(tag)),
    groupLoad,
    inGroup ? extra('attacks per week', () => weeklyAttacks(api, player, groupLoad, historyLoad)) : null,
    historyLoad,
    extra('league names', () => api.leagueTiers()),
    clanTag ? extra('clan rank', () => api.clan(clanTag)) : null,
    clanTag ? extra('war', () => currentWar(api, clanTag)) : null,
    eventsLoad,
    unitsLoad,
  ]);

  const path = `admin_data/player_live/${tagToKey(tag)}`;
  const info = group && { ...groupInfo(group, tag), attack_limit: limit, id: `${player.currentLeagueGroupTag} ${player.currentLeagueSeasonId}` };
  if (info && !others) {
    const last = await db.get(`${path}/league_group`);
    if (last?.id === info.id) {
      const weeks = new Map(toList(last.members).map((m) => [m.tag, m.week]));
      info.members.forEach((m) => { if (weeks.get(m.tag)) m.week = weeks.get(m.tag); });
      info.weeks_at = last.weeks_at ?? null;
      info.attack_limit ??= last.attack_limit ?? null;
    }
    const me = info.members.find((m) => m.tag === tag);
    if (me) me.week = attackStats(group.attackLogs);
  }
  const record = {
    fetched_at: now(),
    failed,
    profile: player,
    battles: battles(log?.items, units.names),
    league_group: info,
    clan_rank: clanRank(clan, tag),
    war: warInfo(war?.war, tag, clanTag),
    clan_history: events && clanStays(events, player.clan),
    rank_history: weeks && rankHistory(weeks.items, leagues?.items),
    war_note: war?.note ?? null,
  };
  const kept = others ? [] : failed.flatMap((label) => PARTS[label] ?? []);
  if (!others && !units.names.size) kept.push('battles'); // the armies would lose their names
  await db.update({
    ...Object.fromEntries(Object.entries(record).filter(([name]) => !kept.includes(name)).map(([name, value]) => [`${path}/${name}`, value])),
    ...(units.pictures.length && { 'admin_data/unit_pictures': units.pictures }),
  });
  // The group comes with the attacks of one player only, so the others are asked for
  // theirs. The page shows everything else meanwhile. Who does not answer stays empty.
  if (others && info?.members.length) {
    await progress({ message: 'Reading the attacks of the league group' });
    const attacks = new Map();
    await mapLimit(info.members, 10, async (member) => {
      if (!member.tag) return;
      try {
        const logs = member.tag === tag ? group : await api.leagueGroup({ ...player, tag: member.tag });
        attacks.set(member.tag, attackStats(logs?.attackLogs));
      } catch { /* shown as unknown */ }
    });
    // The hourly update may have saved a new order, or a new group, in the meantime.
    const saved = await db.get(`${path}/league_group`);
    if (saved?.id === info.id) {
      const stats = { [`${path}/league_group/weeks_at`]: now() };
      Object.entries(saved.members || {}).forEach(([i, member]) => {
        if (attacks.has(member?.tag)) stats[`${path}/league_group/members/${i}/week`] = attacks.get(member.tag);
      });
      await db.update(stats);
    }
  }
  return { message: `Live data saved.${failed.length ? ` Could not read: ${failed.join(', ')}.` : ''}`, done: 1, total: 1 };
}
