// Which clan members were active on a day, for the Activity tab of the admin's Clan Details.
//
// The Clash API has no "last online", so two hourly looks at a player are compared, as
// ClashPerk does: a number that only grows while playing went up -> the player was active.
// Everything is in admin_data/clan_activity, and nothing here writes or deletes outside it:
//   days/<YYYY-MM-DD>/<clan>          { active, members, checks } (checks: full hourly looks)
//   who/<YYYY-MM-DD>/<clan>/<player>  1 active, 0 in the clan but not seen
//   players/<player>                  name, clan, first and last activity, last numbers, last attack (log)
//   pruned_on                         the day old data was last removed
// Days are India days. Only the last KEEP_DAYS stay.
import { createHash } from 'node:crypto';
import { attackSummary } from './attackLog.js';
import { apiTime } from './playerLive.js';
import { logLine, tagToKey } from './util.js';

export const ROOT = 'admin_data/clan_activity';
export const KEEP_DAYS = 90; // today included

const DAY = 24 * 60 * 60 * 1000;
const INDIA = 5.5 * 60 * 60 * 1000;
const LONG_GAP = 6 * 60 * 60 * 1000;
const DATE = /^\d{4}-\d\d-\d\d$/;

export const dayOf = (ms) => new Date(ms + INDIA).toISOString().slice(0, 10);

// All-time totals that only the player's own play raises. Unlike the season's numbers they never go back to 0.
// The API does not say which ones need play, so the names are listed. A name may be added or removed at any time.
const COUNTED = new Set([
  'Friend in Need', 'Sharing is caring', 'Siege Sharer', // donated
  'Gold Grab', 'Elixir Escapade', 'Heroic Heist', 'Conqueror', 'Wall Buster', 'Union Buster',
  'X-Bow Exterminator', 'Firefighter', 'Anti-Artillery', 'Get those Goblins!',
  'Un-Build It', // Builder Halls destroyed
  'War League Legend', 'Games Champion', 'Well Seasoned', 'Nice and Tidy', 'Superb Work',
  'Aggressive Capitalism', 'Most Valuable Clanmate', // capital: looted, given
]);
// Known, but not counted: they can go up without playing, or add nothing to the ones above.
const NOT_COUNTED = new Set([
  'Keep Your Account Safe!', 'Bigger & Better', 'Discover New Troops', 'Bigger Coffers', 'Empire Builder', 'Clan War Wealth', 'War Hero',
  'Unbreakable', 'Sweet Victory!', 'League All-Star', 'League Follower', 'League Enthusiast', 'League Superfan', 'League Fanatic',
  'League Master', 'Humiliator', 'Not So Easy This Time', 'Bust This!', 'Mortar Mauler', 'Shattered and Scattered', 'Counterspell',
  'Monolith Masher', 'Multi-Archer Tower Terminator', 'Ricochet Cannon Crusher', 'Firespitter Finisher', 'Multi-Gear Tower Trampler',
  "Crafter's Nightmare", 'Supercharger', 'Crafting Connoisseur', 'Get those other Goblins!', 'Get even more Goblins!', 'Dragon Slayer',
  'Ungrateful Child', 'Master Engineering', 'Hidden Treasures', 'High Gear', 'Next Generation Model', 'Champion Builder',
]);
/** Saved with a player's total: totals of two different lists must not be compared. */
export const listId = (names) => createHash('sha256').update([...names].sort().join('|')).digest('hex').slice(0, 8);
const LIST = listId(COUNTED);

const num = (value) => Number(value) || 0;
const sum = (list, value) => (list || []).reduce((total, item) => total + num(value(item)), 0);

/** The numbers of a profile that are compared. Not here: trophies, troops received and army levels, which change without playing. */
export function countersOf(profile) {
  return {
    donated: num(profile.donations),
    wins: num(profile.attackWins),
    war_stars: num(profile.warStars),
    builder: num(profile.builderBaseTrophies),
    capital: num(profile.clanCapitalContributions),
    totals: sum((profile.achievements || []).filter((a) => COUNTED.has(a.name)), (a) => a.value),
    // Levels above 1: new equipment comes at level 1, also from an upgrade that ends while the player is away.
    equipment: sum(profile.heroEquipment, (e) => Math.max(0, num(e.level) - 1)),
  };
}

/** Achievements in neither list: new in the game, or renamed. */
export function unknownAchievements(profiles) {
  const names = profiles.flatMap((p) => (p.achievements || []).map((a) => String(a.name).replaceAll('’', "'")));
  return [...new Set(names)].filter((name) => !COUNTED.has(name) && !NOT_COUNTED.has(name)).sort();
}

const told = new Set(); // once per runner is enough

/** Attacks per player in the wars that were read: Map(tag -> { [war]: attacks }). */
export function warAttacks(wars) {
  const byTag = new Map();
  wars.filter((w) => w?.preparationStartTime).forEach((war) => {
    [war.clan, war.opponent].forEach((side) => (side?.members || []).forEach((m) => {
      const id = `${war.preparationStartTime.slice(0, 13)}${tagToKey(side.tag)}`;
      if (m.attacks?.length) byTag.set(m.tag, { ...byTag.get(m.tag), [id]: m.attacks.length });
    }));
  });
  return byTag;
}

/** Days on which the player was active between two looks: Map(day -> last time seen that day). */
export function activeDays(last, seen, now) {
  const found = new Map();
  if (!last) return found; // first look: nothing to compare with
  const add = (at) => found.set(dayOf(at), Math.max(at, found.get(dayOf(at)) ?? 0));

  // Attacks come with their time. Those from before the player joined this clan are not ours.
  if (last.clan === seen.clan) seen.attacks.filter((at) => at > last.at && at <= now && at > now - 2 * DAY).forEach(add);

  // The list of achievements changed since the last look: that total cannot be compared this time.
  const comparable = ([name]) => last.numbers?.[name] !== undefined && (name !== 'totals' || last.list === seen.list);
  const grew = Object.entries(seen.numbers).filter(comparable).some(([name, value]) => value > last.numbers[name])
    || Object.entries(seen.wars).some(([war, attacks]) => attacks > (last.wars?.[war] ?? 0))
    || Boolean(last.name && last.name !== seen.name)
    || Boolean(last.pref && seen.pref && last.pref !== seen.pref);
  if (!grew) return found;
  const gap = now - last.at;
  if (dayOf(last.at) === dayOf(now)) add(now);
  // Between 23:40 and 00:40 the day is a guess: the one with more of that hour in it.
  else if (gap <= LONG_GAP && !found.size) add(last.at + gap / 2);
  // After a long time offline nobody knows the day, so only the attacks above count.
  return found;
}

const newestWars = (wars) => Object.fromEntries(Object.entries(wars).sort(([a], [b]) => b.localeCompare(a)).slice(0, 8));

/**
 * Saves one hourly look. looks: [{ tag, clan, profile, battles }] for every member that could be
 * read; clan is the tag of the managed clan. complete: false when the look was cut off.
 */
export async function saveActivity({ db, looks, wars = [], complete = true, now = Date.now(), list = LIST }) {
  const today = dayOf(now);
  const [players, prunedOn] = await Promise.all([db.get(`${ROOT}/players`), db.get(`${ROOT}/pruned_on`)]);
  const attacksInWars = warAttacks(wars);
  const updates = {};
  const marks = new Map(); // 'day/clan' -> { player: 1 or 0 }
  const mark = (day, clan, player, value) => {
    const at = `${day}/${clan}`;
    if (!marks.has(at)) marks.set(at, {});
    marks.get(at)[player] = Math.max(value, marks.get(at)[player] ?? 0);
  };

  looks.forEach(({ tag, clan, profile, battles }) => {
    const key = tagToKey(tag);
    const last = players?.[key];
    const seen = {
      clan: tagToKey(clan),
      name: String(profile.name),
      pref: profile.warPreference ?? null,
      numbers: countersOf(profile),
      list,
      wars: attacksInWars.get(tag) ?? {},
      attacks: (battles || []).filter((b) => b?.attack).map((b) => apiTime(b.battleTimestamp)).filter(Boolean),
    };
    const days = activeDays(last, seen, now);
    mark(today, seen.clan, key, 0);
    days.forEach((_, day) => mark(day, seen.clan, key, 1));
    updates[`${ROOT}/players/${key}`] = {
      name: seen.name,
      clan: seen.clan,
      pref: seen.pref,
      numbers: seen.numbers,
      list: seen.list,
      // A war that did not answer this time must not look like a new one next time.
      wars: newestWars({ ...last?.wars, ...seen.wars }),
      at: now,
      first_at: last?.first_at ?? now,
      active_at: Math.max(last?.active_at ?? 0, ...days.values()) || null,
      // Not read this time: the last one stays, with the time it was read.
      log: battles ? attackSummary(battles, now) : last?.log ?? null,
    };
  });

  const oldest = dayOf(now - (KEEP_DAYS - 1) * DAY);
  await Promise.all([...marks].map(async ([at, members]) => {
    if (at.slice(0, 10) < oldest) return;
    const [who, day] = await Promise.all([db.get(`${ROOT}/who/${at}`), db.get(`${ROOT}/days/${at}`)]);
    const all = { ...who };
    Object.entries(members).forEach(([key, value]) => {
      const next = Math.max(value, all[key] ?? 0);
      if (next !== all[key]) updates[`${ROOT}/who/${at}/${key}`] = next;
      all[key] = next;
    });
    const values = Object.values(all);
    updates[`${ROOT}/days/${at}`] = {
      active: values.filter((v) => v === 1).length,
      members: values.length,
      checks: num(day?.checks) + (complete && at.startsWith(today) ? 1 : 0),
    };
  }));

  // Once a day. It looks at every stored day, so days without a runner are caught up.
  if (prunedOn !== today) Object.assign(updates, await oldData({ db, players, updates, now }), { [`${ROOT}/pruned_on`]: today });
  await db.update(updates);

  unknownAchievements(looks.map((l) => l.profile)).filter((name) => !told.has(name)).forEach((name) => {
    told.add(name);
    // Without quotes: logLine hides quoted names.
    logLine(`New achievement in the game, not counted as activity: ${name.slice(0, 80)} (lists: jobs/lib/clanActivity.js)`);
  });
}

/** Deletes for days before the last KEEP_DAYS, and for players not looked at in that time. */
async function oldData({ db, players, updates, now }) {
  const oldest = dayOf(now - (KEEP_DAYS - 1) * DAY);
  const gone = {};
  Object.keys((await db.get(`${ROOT}/days`)) || {}).filter((day) => DATE.test(day) && day < oldest).forEach((day) => {
    gone[`${ROOT}/days/${day}`] = null;
    gone[`${ROOT}/who/${day}`] = null;
  });
  Object.entries(players || {}).forEach(([key, player]) => {
    const path = `${ROOT}/players/${key}`;
    if (!(path in updates) && dayOf(num(player?.at)) < oldest) gone[path] = null;
  });
  return gone;
}
