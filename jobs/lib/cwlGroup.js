// A clan's CWL group as small plain data: the 8 clans with everybody they signed up, and
// every war with both lineups. Only reads from the game. Used by cwl-live.js and clan-cwl.js.
//
//   group: { id, season, state, clans: { <clanKey>: { tag, name, level, badge, members: { <key>: { name, th } } } }, rounds }
//   wars:  { <warKey>: { day, state, prep, start, end, size, clan, opponent } }, and each side
//          { tag, stars, pct, used, members: [{ tag, stars, pct, on }] } in map order.
//          stars, pct and on (the base that was attacked) are only there after the attack.
//          name and th only for somebody who is not in the clan's list of the group.
import { apiTime } from './playerLive.js';
import { mapLimit, tagToKey } from './util.js';

const AT_ONCE = 4;
const DAY = 24 * 60 * 60 * 1000;
// Sign-up, preparation and seven wars take at most 12 days. The game can go on showing an
// older group until the clan is in a new one.
const LONGEST = 14 * DAY;

const int = (value) => Math.trunc(Number(value) || 0);
const pct = (value) => Math.round((Number(value) || 0) * 100) / 100;
const badge = (clan) => clan?.badgeUrls?.small ?? clan?.badgeUrls?.medium ?? null;
const WAR_STATES = new Set(['preparation', 'inWar', 'warEnded']);

/** '2027-01' or '2027-01-15': is that season over for sure? */
export function isOldSeason(season, now) {
  const m = String(season ?? '').match(/^(\d{4})-(\d\d)(?:-(\d\d))?/);
  if (!m) return false;
  const today = new Date(now);
  const sameMonth = today.getUTCFullYear() === Number(m[1]) && today.getUTCMonth() === m[2] - 1;
  return !sameMonth && now - Date.UTC(m[1], m[2] - 1, m[3] ?? 1) > LONGEST;
}

// Two CWLs of one month have the same season name, so the clans are part of the id.
const groupId = (group) => [group.season ?? '', ...group.clans.map((c) => c.tag).sort()].join(' ');

export function readGroup(raw) {
  const clans = {};
  raw.clans.forEach((clan) => {
    clans[tagToKey(clan.tag)] = {
      tag: clan.tag,
      name: String(clan.name ?? clan.tag),
      level: int(clan.clanLevel) || null,
      badge: badge(clan),
      members: Object.fromEntries((clan.members || []).map((m) => [tagToKey(m.tag), { name: String(m.name ?? m.tag), th: int(m.townHallLevel) || null }])),
    };
  });
  return { id: groupId(raw), season: raw.season ?? null, state: raw.state ?? null, clans, rounds: (raw.rounds || []).length };
}

// The game numbers a CWL lineup by everybody who signed up, so 1, 4, 9… Only the order counts.
const lineup = (side) => [...(side?.members || [])].sort((a, b) => int(a.mapPosition) - int(b.mapPosition));

function readSide(raw, other, group) {
  const listed = group.clans[tagToKey(raw.tag)]?.members ?? {};
  const places = new Map(lineup(other).map((m, i) => [m.tag, i + 1]));
  return {
    tag: raw.tag,
    stars: int(raw.stars),
    pct: pct(raw.destructionPercentage),
    used: int(raw.attacks),
    members: lineup(raw).map((m) => {
      const attack = m.attacks?.[0]; // one per war in CWL
      return {
        tag: m.tag,
        ...(!listed[tagToKey(m.tag)] && { name: String(m.name ?? m.tag), th: int(m.townhallLevel) || null }),
        ...(attack && { stars: int(attack.stars), pct: int(attack.destructionPercentage), on: places.get(attack.defenderTag) ?? null }),
      };
    }),
  };
}

/** Null for an answer without two clans. */
export function readWar(raw, day, group) {
  if (!raw?.clan?.tag || !raw.opponent?.tag || !WAR_STATES.has(raw.state)) return null;
  return {
    day,
    state: raw.state,
    prep: apiTime(raw.preparationStartTime),
    start: apiTime(raw.startTime),
    end: apiTime(raw.endTime),
    size: int(raw.teamSize),
    clan: readSide(raw.clan, raw.opponent, group),
    opponent: readSide(raw.opponent, raw.clan, group),
  };
}

async function askGroup(clash, tag) {
  try {
    return { raw: await clash.cwlGroup(tag) };
  } catch (err) {
    if (err.status === 404) return { state: 'none', why: 'unknown' };
    if (err.status === 403) return { state: 'private' };
    throw err;
  }
}

/**
 * { state: 'ok', group, wars, missing }, { state: 'private' } or { state: 'none', why }.
 * why: what the game answered. 'unknown': it knows no group of this clan (404), 'empty': an
 * answer without clans, 'old': still the group of an earlier season, which is then in season.
 * known(id): the wars that are already saved for a group. Finished ones are not asked again,
 * and one that cannot be read now stays as it was. missing: how many could not be read.
 */
export async function readCwl({ clash, tag, now, known = () => ({}) }) {
  let answer = await askGroup(clash, tag);
  if (answer.state === 'private') {
    // A key that is new or no longer works also gives 403. This throws then.
    await clash.clan(tag);
    answer = await askGroup(clash, tag);
  }
  if (answer.state) return answer;
  const { raw } = answer;
  if (!raw?.clans?.length) return { state: 'none', why: 'empty' };
  if (isOldSeason(raw.season, now)) return { state: 'none', why: 'old', season: String(raw.season) };

  const group = readGroup(raw);
  const saved = known(group.id);
  const wars = {};
  let missing = 0;
  const drawn = (raw.rounds || []).flatMap((round, i) => (round.warTags || []).filter((t) => t && t !== '#0').map((t) => ({ tag: t, day: i + 1 })));
  await mapLimit(drawn, AT_ONCE, async (war) => {
    const key = tagToKey(war.tag);
    if (saved[key]) wars[key] = saved[key];
    if (saved[key]?.state === 'warEnded') return;
    try {
      const fresh = readWar(await clash.cwlWar(war.tag), war.day, group);
      if (fresh) wars[key] = fresh;
      else missing += 1;
    } catch (err) {
      if (err.status === 403) throw err; // the key: nothing else will work either
      missing += 1;
    }
  });
  return { state: 'ok', group, wars, missing };
}

/** What the page is told about an answer of readCwl. */
export const statusOf = ({ state, missing = 0, why, season }, now) => (
  { state, checked_at: now, missing, ...(why && { why }), ...(season && { season }) });
