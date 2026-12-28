// The numbers the Discord bot shows for one player, as plain data for the website.
// Port of the pure parts of player_bot.py, clan_info.py and league_card.py.
import { describeArmy } from './army.js';

const int = (value) => Math.trunc(Number(value) || 0);
const sameTag = (a, b) => String(a ?? '').trim().toUpperCase() === String(b ?? '').trim().toUpperCase();

/** '20261225T093000.000Z' -> ms, or null. */
export function apiTime(raw) {
  const m = String(raw ?? '').match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/);
  return m ? Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6]) : null;
}

// Legend League battles come back as "legend"; both count as ranked.
const RANKED = new Set(['ranked', 'legend']);

/** Home-village battles, newest first. For a defense the army is the attacker's. */
export function battles(items, names) {
  return (items || []).filter((b) => b && b.battleType !== 'builderBase').map((b) => ({
    attack: Boolean(b.attack),
    ranked: RANKED.has(String(b.battleType ?? '').toLowerCase()),
    stars: int(b.stars),
    pct: int(b.destructionPercentage),
    opponent: b.opponentName || b.opponentPlayerTag || '?',
    opponent_tag: b.opponentPlayerTag || null,
    opponent_th: int(b.opponentTownHallLevel) || null,
    time: apiTime(b.battleTimestamp),
    army_code: b.armyShareCode || null,
    army: describeArmy(b.armyShareCode, names),
  })).sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
}

/** Place in the clan by trophies; previous is the place at the last season reset. */
export function clanRank(clan, tag) {
  const members = clan?.memberList || [];
  const me = members.find((m) => sameTag(m.tag, tag));
  return me ? { rank: int(me.clanRank), previous: int(me.previousClanRank), size: int(clan.members) || members.length } : null;
}

// One tile of the bot's Battle Log picture, oldest first like in the game.
const tiles = (rows) => (rows || []).map((r) => ({
  stars: int(r.stars), pct: int(r.destructionPercentage), trophies: int(r.trophies), opponent: r.opponentName || '?', time: apiTime(r.creationTime),
})).sort((a, b) => (a.time ?? 0) - (b.time ?? 0));

/** How a player's ranked attacks of this week went: { attacks, three_stars, avg_pct }. */
export function attackStats(rows) {
  const list = rows || [];
  const pct = list.reduce((sum, r) => sum + int(r.destructionPercentage), 0);
  return {
    attacks: list.length,
    three_stars: list.filter((r) => int(r.stars) === 3).length,
    avg_pct: list.length ? Math.round((pct / list.length) * 10) / 10 : null,
  };
}

/** This week's ranked league group: place, totals, every battle and all players. */
export function groupInfo(group, tag) {
  if (!group) return null;
  const ranked = [...(group.members || [])].sort((a, b) => int(b.leagueTrophies) - int(a.leagueTrophies));
  const at = ranked.findIndex((m) => sameTag(m.playerTag, tag));
  const total = (rows) => (rows || []).reduce((sum, r) => sum + int(r.trophies), 0);
  const person = (m) => (m ? { name: m.playerName || '?', trophies: int(m.leagueTrophies) } : null);
  return {
    rank: at + 1 || null,
    size: ranked.length,
    total: at >= 0 && ranked[at].leagueTrophies != null ? int(ranked[at].leagueTrophies) : total(group.attackLogs) + total(group.defenseLogs),
    attacks: (group.attackLogs || []).length,
    attack_trophies: total(group.attackLogs),
    defenses: (group.defenseLogs || []).length,
    defense_trophies: total(group.defenseLogs),
    above: at > 0 ? person(ranked[at - 1]) : null,
    leader: person(ranked[0]),
    attack_log: tiles(group.attackLogs),
    defense_log: tiles(group.defenseLogs),
    members: ranked.map((m) => ({ ...person(m), tag: m.playerTag ?? null, clan: m.clanName || null })),
  };
}

/** Ranked attacks per week in a league, from any player's finished weeks. null when never played there. */
export function battleLimit(history, tierId) {
  const weeks = (history || []).filter((w) => w.leagueTierId === tierId && int(w.maxBattles) > 0);
  return weeks.length ? int(weeks.sort((a, b) => int(b.leagueSeasonId) - int(a.leagueSeasonId))[0].maxBattles) : null;
}

/**
 * Every finished ranked week, newest first, and the leagues they were played in:
 * { weeks: [{ start, tier, place, ... }], tiers: { id: { name, icon } } }
 */
export function rankHistory(history, leagues) {
  const weeks = (history || []).filter((w) => int(w?.leagueSeasonId) > 0).map((w) => ({
    start: int(w.leagueSeasonId) * 1000, // the id is the second the week began
    tier: int(w.leagueTierId) || null,
    place: int(w.placement) || null,
    trophies: int(w.leagueTrophies),
    attack_wins: int(w.attackWins),
    attack_losses: int(w.attackLosses),
    attack_stars: int(w.attackStars),
    defense_wins: int(w.defenseWins),
    defense_losses: int(w.defenseLosses),
    attack_limit: int(w.maxBattles) || null,
  })).sort((a, b) => b.start - a.start);
  const played = new Set(weeks.map((w) => w.tier));
  const tiers = (leagues || []).filter((l) => played.has(l.id))
    .map((l) => [l.id, { name: l.name ?? null, icon: l.iconUrls?.small ?? null }]);
  return { weeks, tiers: Object.fromEntries(tiers) };
}

export const ACTIVE_WAR = new Set(['preparation', 'inWar', 'warEnded']);

/** What the player did in the clan's current war, or null when there is none. */
export function warInfo(war, tag, clanTag) {
  if (!war || !ACTIVE_WAR.has(war.state)) return null;
  const { clan = {}, opponent = {} } = war;
  const has = (side) => (side.members || []).find((m) => sameTag(m.tag, tag));
  const theirs = has(clan) || (!has(opponent) && !sameTag(opponent.tag, clanTag)) ? opponent : clan;
  const me = has(clan) || has(opponent) || null;
  const info = {
    state: war.state,
    cwl: Boolean(war.cwl),
    allowed: int(war.attacksPerMember) || (war.cwl ? 1 : 2),
    opponent: theirs.name || '?',
    start: apiTime(war.startTime),
    end: apiTime(war.endTime),
    in_lineup: Boolean(me),
  };
  if (!me) return info;
  return {
    ...info,
    position: int(me.mapPosition) || null,
    attacks: [...(me.attacks || [])].sort((a, b) => int(a.order) - int(b.order)).map((a) => {
      const target = (theirs.members || []).find((m) => sameTag(m.tag, a.defenderTag)) || {};
      return {
        stars: int(a.stars),
        pct: int(a.destructionPercentage),
        target: target.name || null,
        target_pos: int(target.mapPosition) || null,
        target_th: int(target.townhallLevel) || null,
      };
    }),
  };
}

/**
 * The clan's CWL war from the rounds, newest first. The newest round is usually
 * tomorrow's war in preparation, so one in battle a round earlier wins over it.
 */
export function pickCwlWar(rounds, clanTag) {
  const ours = rounds.flat().filter((w) => w && (sameTag(w.clan?.tag, clanTag) || sameTag(w.opponent?.tag, clanTag)));
  const war = ours.find((w) => w.state === 'inWar' || w.state === 'warEnded') || ours[0];
  return war ? { ...war, cwl: true } : null;
}
