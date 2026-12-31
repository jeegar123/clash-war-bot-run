import { describe, expect, it, vi } from 'vitest';
import { KEEP_DAYS, ROOT, activeDays, countersOf, dayOf, listId, saveActivity, unknownAchievements, warAttacks } from '../lib/clanActivity.js';
import { playersLive } from '../players-live.js';
import { memoryDb } from './memoryDb.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOON = Date.parse('2026-12-30T06:30:00Z'); // 12:00 in India
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '');

const profile = (more) => ({
  name: 'Thor', warPreference: 'in', donations: 10, attackWins: 5, warStars: 100, builderBaseTrophies: 2000, clanCapitalContributions: 50,
  trophies: 5000, donationsReceived: 5, defenseWins: 1, heroEquipment: [{ name: 'Vampstache', level: 9 }], troops: [{ name: 'Barbarian', level: 9 }],
  achievements: [{ name: 'Gold Grab', value: 1000 }, { name: 'Unbreakable', value: 5 }], ...more,
});
const look = (more, extra) => ({ tag: '#P2', clan: '#CC', profile: profile(more), battles: [], ...extra });
const saved = (db) => db.root.admin_data.clan_activity;

/** Two looks an hour apart. Returns what is stored for the day. */
async function twoLooks(first, second, { start = NOON, gap = HOUR, wars = [[], []] } = {}) {
  const db = memoryDb();
  await saveActivity({ db, looks: [first], wars: wars[0], now: start });
  await saveActivity({ db, looks: [second], wars: wars[1], now: start + gap });
  return { db, active: Object.fromEntries(Object.entries(saved(db).days).map(([day, clans]) => [day, clans._CC?.active])) };
}

describe('who counts as active', () => {
  it.each([
    ['donated', { donations: 11 }], ['attacked', { attackWins: 6 }], ['war stars', { warStars: 101 }], ['builder base', { builderBaseTrophies: 2010 }],
    ['capital gold', { clanCapitalContributions: 60 }], ['loot', { achievements: [{ name: 'Gold Grab', value: 1001 }] }],
    ['Builder Halls destroyed', { achievements: [{ name: 'Gold Grab', value: 1000 }, { name: 'Un-Build It', value: 1 }] }],
    ['equipment', { heroEquipment: [{ name: 'Vampstache', level: 10 }] }], ['new name', { name: 'Odin' }], ['war preference', { warPreference: 'out' }],
  ])('%s: active', async (_, change) => {
    expect((await twoLooks(look(), look(change))).active).toEqual({ '2026-12-30': 1 });
  });
  it.each([
    ['nothing changed', {}], ['was attacked', { trophies: 4900, defenseWins: 2, achievements: [{ name: 'Gold Grab', value: 1000 }, { name: 'Unbreakable', value: 6 }] }],
    ['new equipment unlocked', { heroEquipment: [{ name: 'Vampstache', level: 9 }, { name: 'Giant Gauntlet', level: 1 }] }],
    ['a new achievement in the game', { achievements: [{ name: 'Gold Grab', value: 1000 }, { name: 'Made Up', value: 9 }] }],
    ['received troops', { donationsReceived: 50 }], ['an upgrade finished', { troops: [{ name: 'Barbarian', level: 10 }] }],
    ['a new season', { donations: 0, attackWins: 0 }], ['lost builder trophies', { builderBaseTrophies: 1990 }],
  ])('%s: not active', async (_, change) => {
    expect((await twoLooks(look(), look(change))).active).toEqual({ '2026-12-30': 0 });
  });
  it('is not active on the first look', async () => {
    const db = memoryDb();
    await saveActivity({ db, looks: [look({}, { battles: [{ attack: true, battleTimestamp: stamp(NOON - HOUR) }] })], now: NOON });
    expect(saved(db).days).toEqual({ '2026-12-30': { _CC: { active: 0, members: 1, checks: 1 } } });
    expect(saved(db).players._P2).toMatchObject({ name: 'Thor', clan: '_CC', at: NOON, first_at: NOON });
  });
  it('counts an attack in the battle log, not a defense or an old attack', async () => {
    const battles = (attack, at) => look({}, { battles: [{ attack, battleTimestamp: stamp(at) }] });
    expect((await twoLooks(look(), battles(true, NOON + 1000))).active).toEqual({ '2026-12-30': 1 });
    expect((await twoLooks(look(), battles(false, NOON + 1000))).active).toEqual({ '2026-12-30': 0 });
    expect((await twoLooks(look(), battles(true, NOON - 1000))).active).toEqual({ '2026-12-30': 0 });
  });
  it('counts a war attack without new stars once, also when the war did not answer in between', async () => {
    const war = (attacks) => ({ preparationStartTime: '20261229T063000.000Z', clan: { tag: '#CC', members: [{ tag: '#P2', attacks }] }, opponent: { tag: '#YY', members: [] } });
    expect(warAttacks([null, {}, war([{}, {}])]).get('#P2')).toEqual({ '20261229T0630_CC': 2 });
    expect((await twoLooks(look(), look(), { wars: [[war()], [war([{}])]] })).active).toEqual({ '2026-12-30': 1 });
    const db = memoryDb();
    await saveActivity({ db, looks: [look()], wars: [war([{}])], now: NOON });
    await saveActivity({ db, looks: [look()], wars: [], now: NOON + HOUR });
    await saveActivity({ db, looks: [look()], wars: [war([{}])], now: NOON + 2 * HOUR });
    expect(saved(db).days['2026-12-30']._CC).toEqual({ active: 0, members: 1, checks: 3 });
  });
});

describe('the list of achievements', () => {
  it('can change without everybody looking active for an hour', async () => {
    const db = memoryDb();
    const more = (more) => look({ achievements: [{ name: 'Gold Grab', value: 5000 }], ...more });
    const active = () => saved(db).days['2026-12-30']._CC.active;
    await saveActivity({ db, looks: [look()], now: NOON, list: 'old' });
    await saveActivity({ db, looks: [more()], now: NOON + HOUR, list: 'new' });
    expect(active()).toBe(0);
    expect(saved(db).players._P2.list).toBe('new');
    await saveActivity({ db, looks: [look({ achievements: [{ name: 'Gold Grab', value: 5001 }] })], now: NOON + 2 * HOUR, list: 'new' });
    expect(active()).toBe(1);
  });
  it('still compares everything else in that hour', async () => {
    const db = memoryDb();
    await saveActivity({ db, looks: [look()], now: NOON, list: 'old' });
    await saveActivity({ db, looks: [look({ donations: 11 })], now: NOON + HOUR, list: 'new' });
    expect(saved(db).days['2026-12-30']._CC.active).toBe(1);
  });
  it('has an id that changes with the names, not with their order', () => {
    expect(listId(['A', 'B'])).toBe(listId(['B', 'A']));
    expect(listId(['A', 'B'])).not.toBe(listId(['A', 'B', 'C']));
  });
  it('tells once about an achievement it does not know, without player data', async () => {
    expect(unknownAchievements([{ achievements: [{ name: 'Gold Grab' }, { name: 'Unbreakable' }, { name: 'Crafter’s Nightmare' }] }, {}])).toEqual([]);
    const db = memoryDb();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const looks = [look({ achievements: [{ name: 'Brand\nNew', value: 1 }] }), { ...look({ achievements: [{ name: 'Brand\nNew', value: 2 }] }), tag: '#Q8' }];
    await saveActivity({ db, looks, now: NOON });
    await saveActivity({ db, looks, now: NOON + HOUR });
    const lines = log.mock.calls.map(([line]) => line);
    log.mockRestore();
    expect(lines).toEqual(['- New achievement in the game, not counted as activity: Brand New (lists: jobs/lib/clanActivity.js)']);
  });
});

describe('which day', () => {
  const MIDNIGHT = Date.parse('2026-12-30T18:30:00Z');
  it('starts a day at midnight in India', () => {
    expect([dayOf(MIDNIGHT - 1), dayOf(MIDNIGHT)]).toEqual(['2026-12-30', '2026-12-31']);
  });
  it('gives activity around midnight to the day with more of the hour', async () => {
    expect((await twoLooks(look(), look({ donations: 11 }), { start: MIDNIGHT - 0.8 * HOUR })).active).toEqual({ '2026-12-30': 1, '2026-12-31': 0 });
    expect((await twoLooks(look(), look({ donations: 11 }), { start: MIDNIGHT - 0.2 * HOUR })).active).toEqual({ '2026-12-30': 0, '2026-12-31': 1 });
  });
  it('uses the time of an attack around midnight', async () => {
    const second = look({ attackWins: 6 }, { battles: [{ attack: true, battleTimestamp: stamp(MIDNIGHT - 60000) }] });
    expect((await twoLooks(look(), second, { start: MIDNIGHT - 0.2 * HOUR })).active).toEqual({ '2026-12-30': 1, '2026-12-31': 0 });
  });
  it('does not guess the day after a long time offline', async () => {
    const { active } = await twoLooks(look(), look({ donations: 500 }), { gap: 3 * DAY });
    expect(active).toEqual({ '2026-12-30': 0, '2027-01-02': 0 });
  });
  it('ignores attacks from before a player changed the clan', () => {
    const seen = { clan: '_CC', numbers: {}, wars: {}, attacks: [NOON - 1000] };
    expect(activeDays({ at: NOON - HOUR, clan: '_OTHER' }, seen, NOON).size).toBe(0);
    expect(activeDays({ at: NOON - HOUR, clan: '_CC' }, seen, NOON).size).toBe(1);
  });
  it('keeps one count per member and day, and does not lose it later', async () => {
    const { db } = await twoLooks(look(), look({ donations: 11 }));
    await saveActivity({ db, looks: [look({ donations: 12 }), { ...look(), tag: '#Q8' }], now: NOON + 2 * HOUR });
    await saveActivity({ db, looks: [look({ donations: 12 })], complete: false, now: NOON + 3 * HOUR });
    expect(saved(db).days['2026-12-30']._CC).toEqual({ active: 1, members: 2, checks: 3 });
    expect(saved(db).who['2026-12-30']._CC).toEqual({ _P2: 1, _Q8: 0 });
  });
});

describe('only the last 90 days stay', () => {
  const dayAgo = (n) => dayOf(NOON - n * DAY);
  const filled = (count, from = 0) => {
    const days = {};
    const who = {};
    for (let n = from; n < count; n++) { days[dayAgo(n)] = { _CC: { active: 1, members: 1, checks: 24 } }; who[dayAgo(n)] = { _CC: { _P2: 1 } }; }
    return { days, who };
  };
  it('removes older days and players not seen for that long', async () => {
    const db = memoryDb({ admin_data: { clan_activity: { ...filled(95, 1), players: { _OLD: { at: NOON - 91 * DAY }, _GONE: { at: NOON - 80 * DAY } } } } });
    await saveActivity({ db, looks: [look()], now: NOON });
    const { days, who, players } = saved(db);
    expect(Object.keys(days).length).toBe(KEEP_DAYS);
    expect(Object.keys(days).sort()[0]).toBe(dayAgo(89));
    expect(Object.keys(who).sort()).toEqual(Object.keys(days).sort());
    expect(Object.keys(players).sort()).toEqual(['_GONE', '_P2']);
  });
  it('catches up after a long time offline', async () => {
    const db = memoryDb({ admin_data: { clan_activity: { ...filled(200, 60), pruned_on: dayAgo(60) } } });
    await saveActivity({ db, looks: [look()], now: NOON });
    expect(Object.keys(saved(db).days).sort()).toEqual([...Array.from({ length: 30 }, (_, i) => dayAgo(89 - i)), dayAgo(0)]);
  });
  it('looks for old days once a day', async () => {
    const db = memoryDb();
    const reads = vi.spyOn(db, 'get');
    await saveActivity({ db, looks: [look()], now: NOON });
    await saveActivity({ db, looks: [look()], now: NOON + HOUR });
    expect(reads.mock.calls.filter(([path]) => path === `${ROOT}/days`).length).toBe(1);
  });
  it('never writes or deletes outside its own place, whatever is stored there', async () => {
    const other = { admin: { players: { _P2: { tag: '#P2' } }, clan_live: { daily: { '2020-01-01': 1 } } }, admin_data: { war_stats: { '2020-01-01': 1 }, player_live: { _P2: { at: 1 } } } };
    const db = memoryDb({ ...other, admin_data: { ...other.admin_data, clan_activity: { ...filled(120, 1), days: { ...filled(120, 1).days, notes: 'x' } } } });
    await saveActivity({ db, looks: [look()], now: NOON });
    const paths = db.writes.flatMap((w) => Object.keys(w));
    expect(paths.every((path) => /^admin_data\/clan_activity\/(days\/\d{4}-\d\d-\d\d|who\/\d{4}-\d\d-\d\d|players\/_[A-Z0-9]+|pruned_on)/.test(path))).toBe(true);
    expect(db.root.admin).toEqual(other.admin);
    expect(db.root.admin_data).toMatchObject(other.admin_data);
    expect(saved(db).days.notes).toBe('x');
  });
});

describe('in the hourly update', () => {
  const clans = { admin: { clans: { 1: { id: 1, tag: '#CC2222', name: 'A', is_active: true } } } };
  const clash = {
    clan: async () => ({ memberList: [{ tag: '#P2' }, { tag: '#Q8' }] }),
    player: vi.fn(async (tag) => { if (tag === '#Q8') throw new Error('no'); return profile(); }),
    battleLog: async () => ({ items: [] }),
    war: async () => ({ state: 'notInWar' }),
  };
  const lookup = async ({ clash: api, inputs }) => { await api.player(inputs.tag); await api.battleLog(inputs.tag); await api.war('#CC2222'); };
  const quiet = { progress: async () => {}, catalog: async () => ({}), lookup };

  it('uses the answers of the update and asks nothing more', async () => {
    const db = memoryDb(clans);
    await playersLive({ db, clash, ...quiet });
    expect(clash.player.mock.calls.length).toBe(2);
    expect(Object.keys(saved(db).players)).toEqual(['_P2']);
    expect(Object.values(saved(db).days)[0]._CC2222).toEqual({ active: 0, members: 1, checks: 1 });
  });
  it('still finishes the update when the activity cannot be saved', async () => {
    const activity = async () => { throw new Error('Writing failed'); };
    expect(await playersLive({ db: memoryDb(clans), clash, ...quiet, activity })).toMatchObject({
      done: 1, message: 'Updated 1 of 2 clan players. Activity was not saved: Writing failed',
    });
  });
});

it('reads a profile without the newer fields', () => {
  expect(countersOf({ name: 'x' })).toEqual({ donated: 0, wins: 0, war_stars: 0, builder: 0, capital: 0, totals: 0, equipment: 0 });
});
