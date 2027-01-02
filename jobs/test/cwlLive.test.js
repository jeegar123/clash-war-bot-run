import { describe, expect, it, vi } from 'vitest';
import { clanCwl } from '../clan-cwl.js';
import { CWL_LIVE, LOOK_EVERY, cwlWatch, restOf } from '../cwl-live.js';
import { isOldSeason, readCwl } from '../lib/cwlGroup.js';
import { readRequest } from '../lib/runner.js';
import { memoryDb } from './memoryDb.js';

const NOW = Date.UTC(2027, 0, 3, 12);
const US = '#CC2222';
const KEY = '_CC2222';
const TAGS = [US, '#CC8888', '#CC9999', '#CC0000', '#CCPPPP', '#CCYYYY', '#CCLLLL', '#CCQQQQ'];
const fail = (status) => Object.assign(new Error('no'), { status });
const people = (c) => [1, 2, 3].map((n) => ({ tag: `#P${c}${n}`, name: `P${c}${n}`, townHallLevel: 18 - n }));
const clans = TAGS.map((tag, c) => ({ tag, name: `Clan ${c}`, clanLevel: 10 + c, badgeUrls: { small: `s${c}` }, members: people(c) }));

// War tags: '#D1W0' is day 1, war 0. Our clan is in war 0.
const warTags = (day) => [0, 1, 2, 3].map((w) => `#D${day}W${w}`);
const group = (days, more = {}) => ({
  state: 'inWar', season: '2027-01', clans,
  rounds: Array.from({ length: 7 }, (_, i) => ({ warTags: i < days ? warTags(i + 1) : ['#0', '#0', '#0', '#0'] })), ...more,
});
const member = (c, n, place, attack) => ({ tag: `#P${c}${n}`, name: `P${c}${n}`, townhallLevel: 18 - n, mapPosition: place, ...(attack && { attacks: [attack] }) });
const war = (state, w = 0) => {
  const [a, b] = [w * 2, w * 2 + 1];
  return {
    state, teamSize: 2, preparationStartTime: '20270102T080000.000Z', startTime: '20270103T080000.000Z', endTime: '20270104T080000.000Z',
    clan: { tag: TAGS[a], name: 'A', stars: 3, destructionPercentage: 50.004, attacks: 1, members: [member(a, 2, 9), member(a, 1, 4, { defenderTag: `#P${b}3`, stars: 3, destructionPercentage: 100 })] },
    opponent: { tag: TAGS[b], name: 'B', stars: 0, destructionPercentage: 0, attacks: 0, members: [member(b, 1, 1), member(b, 3, 7)] },
  };
};
const game = (days, states) => ({
  clan: vi.fn(async (tag) => ({ tag, name: 'Us', badgeUrls: { small: 's' }, warLeague: { id: 48000010, name: 'Crystal League III' } })),
  cwlGroup: vi.fn(async () => group(days)),
  cwlWar: vi.fn(async (tag) => war(states[tag[2] - 1], Number(tag[4]))),
});
const read = (clash, more) => readCwl({ clash, tag: US, now: NOW, ...more });

describe('readCwl', () => {
  it('gives the 8 clans, their players and every war that is drawn', async () => {
    const clash = game(2, ['inWar', 'preparation']);
    const answer = await read(clash);
    expect(answer).toMatchObject({ state: 'ok', missing: 0, group: { season: '2027-01', state: 'inWar', rounds: 7 } });
    expect(Object.keys(answer.group.clans)).toHaveLength(8);
    expect(answer.group.clans[KEY]).toEqual({
      tag: US, name: 'Clan 0', level: 10, badge: 's0', members: { _P01: { name: 'P01', th: 17 }, _P02: { name: 'P02', th: 16 }, _P03: { name: 'P03', th: 15 } },
    });
    expect(Object.keys(answer.wars)).toHaveLength(8);
    expect(answer.wars._D2W3.day).toBe(2);
    expect(clash.cwlWar).not.toHaveBeenCalledWith('#0');
  });
  it('puts a lineup in map order and names the attacked base by its place', async () => {
    const { wars } = await read(game(1, ['inWar']));
    expect(wars._D1W0).toEqual({
      day: 1, state: 'inWar', size: 2, prep: Date.UTC(2027, 0, 2, 8), start: Date.UTC(2027, 0, 3, 8), end: Date.UTC(2027, 0, 4, 8),
      clan: { tag: US, stars: 3, pct: 50, used: 1, members: [{ tag: '#P01', stars: 3, pct: 100, on: 2 }, { tag: '#P02' }] },
      opponent: { tag: TAGS[1], stars: 0, pct: 0, used: 0, members: [{ tag: '#P11' }, { tag: '#P13' }] },
    });
  });
  it('names somebody who is not in the clan’s list', async () => {
    const clash = game(1, ['inWar']);
    const extra = war('inWar');
    extra.clan.members.push({ tag: '#PNEW', name: 'New', townhallLevel: 12, mapPosition: 20 });
    clash.cwlWar = async () => extra;
    expect((await read(clash)).wars._D1W0.clan.members[2]).toEqual({ tag: '#PNEW', name: 'New', th: 12 });
  });
  it('asks a finished war only once, and keeps one that cannot be read now', async () => {
    const before = await read(game(2, ['warEnded', 'inWar']));
    const clash = game(2, ['warEnded', 'inWar']);
    clash.cwlWar.mockImplementation(async (tag) => { if (tag === '#D2W1') throw fail(503); return war('warEnded', Number(tag[4])); });
    const after = await read(clash, { known: (id) => (id === before.group.id ? before.wars : {}) });
    expect(clash.cwlWar).toHaveBeenCalledTimes(4);
    expect(after.missing).toBe(1);
    expect(after.wars._D2W1).toEqual(before.wars._D2W1);
    expect(after.wars._D2W0.state).toBe('warEnded');
  });
  it('tells no group, a search, an old group and a private one from a problem', async () => {
    const answers = (cwlGroup) => read({ ...game(0, []), cwlGroup });
    expect(await answers(async () => { throw fail(404); })).toEqual({ state: 'none', why: 'unknown' });
    expect(await answers(async () => ({ state: 'notInWar' }))).toEqual({ state: 'none', why: 'empty' });
    expect(await answers(async () => group(7, { season: '2026-12', state: 'ended' }))).toEqual({ state: 'none', why: 'old', season: '2026-12' });
    expect(await answers(async () => { throw fail(403); })).toEqual({ state: 'private' });
    await expect(answers(async () => { throw fail(503); })).rejects.toMatchObject({ status: 503 });
    await expect(read({ ...game(0, []), cwlGroup: async () => { throw fail(403); }, clan: async () => { throw fail(403); } })).rejects.toMatchObject({ status: 403 });
  });
  it('knows an old season', () => {
    expect(isOldSeason('2027-01', NOW)).toBe(false);
    expect(isOldSeason('2027-01', Date.UTC(2027, 0, 31))).toBe(false);
    expect(isOldSeason('2026-12', NOW)).toBe(true);
    expect(isOldSeason('2026-12-25', NOW)).toBe(false); // a second CWL that runs over the new year
    expect(isOldSeason(null, NOW)).toBe(false);
  });
});

describe('cwlWatch', () => {
  const rest = { admin: { clans: [null, { id: 1, tag: US, is_active: true }], cwl_rosters: { a: 1 }, cwl_roster_entries: { a: { 5: 1 } }, cwl_stats: { x: 1 } } };
  const start = (clash, root = rest) => {
    const db = memoryDb(root);
    const clock = { now: NOW };
    return { db, clock, look: cwlWatch({ db, getClash: async () => clash, now: () => clock.now }) };
  };
  const saved = (db) => db.root.admin_data.cwl_live[KEY];

  it('saves the group, then only what changed, and touches nothing else', async () => {
    const states = ['warEnded', 'inWar'];
    const clash = game(2, states);
    const { db, clock, look } = start(clash);
    await look();
    expect(saved(db)).toMatchObject({ status: { state: 'ok', checked_at: NOW, missing: 0 }, group: { season: '2027-01' } });
    await look();
    expect(clash.cwlGroup).toHaveBeenCalledTimes(1);
    clock.now += LOOK_EVERY;
    await look();
    expect(Object.keys(db.writes.at(-1))).toEqual([`${CWL_LIVE}/${KEY}/status`]);
    states[1] = 'warEnded';
    clock.now += LOOK_EVERY;
    await look();
    expect(Object.keys(db.writes.at(-1)).sort()).toEqual([`${CWL_LIVE}/${KEY}/status`, ...[0, 1, 2, 3].map((w) => `${CWL_LIVE}/${KEY}/wars/_D2W${w}`)]);
    expect(db.root.admin).toEqual(rest.admin);
    expect(db.writes.flatMap(Object.keys).every((path) => path.startsWith(`${CWL_LIVE}/`))).toBe(true);
  });
  it('goes on from what an earlier run saved', async () => {
    const first = start(game(2, ['warEnded', 'inWar']));
    await first.look();
    const clash = game(2, ['warEnded', 'inWar']);
    await start(clash, first.db.root).look();
    expect(clash.cwlWar).toHaveBeenCalledTimes(4);
  });
  it('replaces the old season, and keeps a finished one until the next month', async () => {
    const old = { status: { state: 'ok' }, group: { id: 'old', season: '2026-12' }, wars: { _X: { day: 1 } } };
    const withOld = { ...rest, admin_data: { cwl_live: { [KEY]: old } } };
    const none = { ...game(0, []), cwlGroup: async () => { throw fail(404); } };
    const a = start(none, withOld);
    await a.look();
    expect(saved(a.db)).toEqual({ status: { state: 'none', checked_at: NOW, missing: 0, why: 'unknown' } });
    const b = start(game(1, ['inWar']), withOld);
    await b.look();
    expect(Object.keys(saved(b.db).wars)).toEqual(['_D1W0', '_D1W1', '_D1W2', '_D1W3']);
    const c = start(none, { ...rest, admin_data: { cwl_live: { [KEY]: { ...old, group: { id: 'x', season: '2027-01' } } } } });
    await c.look();
    expect(saved(c.db)).toMatchObject({ status: { state: 'none' }, group: { season: '2027-01' } });
  });
  it('removes a clan that left the list, and nothing while the list is empty', async () => {
    const more = { admin_data: { cwl_live: { _GONE: { status: { state: 'ok' } } } } };
    const a = start(game(1, ['inWar']), { ...rest, ...more });
    await a.look();
    expect(Object.keys(a.db.root.admin_data.cwl_live)).toEqual([KEY]);
    const b = start(game(1, ['inWar']), more);
    await b.look();
    expect(b.db.writes).toEqual([]);
  });
  it('keeps the data and says so when the game does not answer, and still looks at the other clans', async () => {
    const clash = game(1, ['inWar']);
    const two = { admin: { clans: { 1: { id: 1, tag: US, is_active: true }, 2: { id: 2, tag: TAGS[1], is_active: true } } } };
    const { db, clock, look } = start(clash, two);
    await look();
    clock.now += LOOK_EVERY;
    clash.cwlGroup.mockImplementation(async (tag) => { if (tag === US) throw fail(503); return group(1); });
    await expect(look()).rejects.toMatchObject({ status: 503 });
    expect(saved(db)).toMatchObject({ status: { state: 'failed', checked_at: clock.now }, group: { season: '2027-01' } });
    expect(db.root.admin_data.cwl_live._CC8888.status).toMatchObject({ state: 'ok', checked_at: clock.now });
  });
  it('looks less often when nothing can happen', () => {
    const wars = (state) => Object.fromEntries([1, 7].map((day) => [`w${day}`, { day, state }]));
    expect(restOf({ state: 'none' }, NOW)).toBe(LOOK_EVERY);
    expect(restOf({ state: 'none' }, Date.UTC(2027, 0, 20))).toBe(3600000);
    expect(restOf({ state: 'ok', group: { state: 'inWar' }, wars: wars('inWar') }, NOW)).toBe(LOOK_EVERY);
    expect(restOf({ state: 'ok', group: { state: 'inWar' }, wars: wars('warEnded') }, NOW)).toBe(3600000);
    expect(restOf({ state: 'ok', group: { state: 'ended' }, wars: {}, missing: 2 }, NOW)).toBe(LOOK_EVERY);
  });
});

describe('clanCwl', () => {
  const run = (db, clash) => clanCwl({ db, clash: Promise.resolve(clash), inputs: { tag: 'cc2222' }, now: () => NOW });
  const place = (db) => db.root.admin_data.cwl_lookup[KEY];

  it('answers with the clan, its league and the same data as for our clans', async () => {
    const db = memoryDb({ admin_data: { cwl_lookup: { _OLD: { at: 1 } } } });
    await run(db, game(1, ['inWar']));
    expect(place(db)).toMatchObject({
      status: 'completed', at: NOW, clan: { tag: US, name: 'Us', league: { id: 48000010, name: 'Crystal League III' } },
      cwl: { status: { state: 'ok', checked_at: NOW }, group: { season: '2027-01' }, wars: { _D1W0: { day: 1 } } },
    });
    expect(Object.keys(db.root.admin_data.cwl_lookup)).toEqual([KEY]);
  });
  it('says what is wrong', async () => {
    const db = memoryDb();
    await run(db, { ...game(0, []), clan: async () => { throw fail(404); } });
    expect(place(db)).toMatchObject({ status: 'failed', message: 'The game knows no clan with this tag.' });
    await expect(run(db, { ...game(0, []), cwlGroup: async () => { throw fail(503); } })).rejects.toThrow();
    expect(place(db)).toMatchObject({ status: 'failed', message: 'The game did not answer.' });
    await run(db, { ...game(0, []), cwlGroup: async () => { throw fail(404); } });
    expect(place(db)).toMatchObject({ status: 'completed', cwl: { status: { state: 'none', why: 'unknown' } } });
    await expect(clanCwl({ db, clash: null, inputs: { tag: '!' } })).rejects.toThrow('not a valid');
  });
  it('can be asked for by the page', () => {
    expect(readRequest({ job: 'clan-cwl', inputs: { tag: US } })).toEqual({ name: 'clan-cwl', inputs: { tag: US } });
    expect(readRequest({ job: 'clan-cwl', inputs: { tag: 'x/y' } })).toBeNull();
  });
});
