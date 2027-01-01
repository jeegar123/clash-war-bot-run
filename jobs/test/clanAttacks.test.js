import { describe, expect, it } from 'vitest';
import { LOOKUPS, clanAttacks, clearLookups } from '../clan-attacks.js';
import { attackSummary } from '../lib/attackLog.js';
import { ROOT, saveActivity } from '../lib/clanActivity.js';
import { QUEUE, createRunner, readRequest } from '../lib/runner.js';
import { memoryDb } from './memoryDb.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2027-01-01T12:00:00Z');
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '');
const battle = (ago, attack = true) => ({ attack, battleTimestamp: stamp(NOW - ago) });
const now = () => NOW;
const tick = () => new Promise((resolve) => { setTimeout(resolve, 5); });

describe('attackSummary', () => {
  it('finds the newest attack and counts a week, without defenses', () => {
    expect(attackSummary([battle(HOUR, false), battle(3 * HOUR), battle(6 * DAY), battle(8 * DAY), { attack: true }], NOW))
      .toEqual({ last: NOW - 3 * HOUR, week: 2, since: null, at: NOW });
    expect(attackSummary([], NOW)).toEqual({ last: null, week: 0, since: null, at: NOW });
    expect(attackSummary(undefined, NOW).last).toBe(null);
  });
  it('says how far back a full log goes', () => {
    const log = attackSummary(Array.from({ length: 50 }, (_, i) => battle((i + 1) * HOUR, i > 48)), NOW);
    expect(log).toEqual({ last: NOW - 50 * HOUR, week: 1, since: NOW - 50 * HOUR, at: NOW });
  });
});

describe('clanAttacks', () => {
  const clash = {
    clan: async () => ({ memberList: [{ tag: '#P2', name: 'Thor' }, { tag: '#Q8', name: 'Odin' }] }),
    battleLog: async (tag) => {
      if (tag === '#Q8') throw new Error('HTTP 500');
      return { items: [battle(HOUR)] };
    },
  };
  const at = (db, key = '_2PP') => db.root.admin_data.clan_lookup?.[key];

  it('answers for every member, and tells an unread log from no attack', async () => {
    const db = memoryDb();
    expect(await clanAttacks({ db, clash, inputs: { tag: '2pp' }, now })).toEqual({ message: 'Read 1 of 2 members.', done: 1, total: 2 });
    expect(db.writes[0]).toEqual({ [`${LOOKUPS}/_2PP`]: { status: 'running', at: NOW } });
    expect(at(db)).toEqual({ status: 'completed', at: NOW, members: {
      _P2: { name: 'Thor', log: { last: NOW - HOUR, week: 1, since: null, at: NOW } }, _Q8: { name: 'Odin', log: null },
    } });
  });
  it('says what went wrong, without the tag', async () => {
    const db = memoryDb();
    const no = (status) => ({ ...clash, clan: async () => { throw Object.assign(new Error('Clan #2PP failed'), { status }); } });
    expect((await clanAttacks({ db, clash: no(404), inputs: { tag: '#2PP' }, now })).message).toContain('no clan');
    expect(at(db)).toMatchObject({ status: 'failed', message: 'The game knows no clan with this tag.' });
    await expect(clanAttacks({ db, clash: no(503), inputs: { tag: '#2PP' }, now })).rejects.toThrow('did not answer for this clan');
    expect(at(db).message).toBe('The game did not answer for this clan.');
    await expect(clanAttacks({ db, clash: { ...clash, battleLog: no(500).clan }, inputs: { tag: '#2PP' }, now })).rejects.toThrow('members');
    await expect(clanAttacks({ db, clash, inputs: { tag: 'x' }, now })).rejects.toThrow('valid');
  });
  it('removes what a closed page left behind, and nothing else', async () => {
    const db = memoryDb({ admin_data: { clan_lookup: { _A: { at: NOW - 3 * 60000 }, _B: { at: NOW - 60000 }, _C: 'x' }, runner: { a: 1 } } });
    await clearLookups(db, NOW);
    expect(db.root).toEqual({ admin_data: { clan_lookup: { _B: { at: NOW - 60000 } }, runner: { a: 1 } } });
    db.writes.length = 0;
    await clearLookups(db, NOW);
    expect(db.writes).toEqual([]);
  });
});

describe('the runner', () => {
  it('reads one clan at a time beside the other jobs, and lets go of the oldest that waits', async () => {
    expect(readRequest({ job: 'clan-attacks', inputs: { tag: '../x' } })).toBe(null);
    const db = memoryDb();
    const started = [];
    const finish = [];
    const jobs = Object.fromEntries(['clan-attacks', 'player-live'].map((name) => [name, ({ inputs }) => new Promise((resolve) => {
      started.push(inputs.tag);
      finish.push(() => resolve({ message: 'ok', done: 1, total: 1 }));
    })]));
    const runner = createRunner({ db, jobs, log: () => {} });
    const ask = (id, job, tag) => db.update({ [`${QUEUE}/${id}`]: { job, inputs: { tag }, at: Date.now() } });
    await Promise.all(['#P2L', '#P2Q', '#P2Y', '#P2G', '#P2G'].map((tag, i) => ask(`a${i}`, 'clan-attacks', tag)));
    await ask('b', 'player-live', '#Q2L');
    await runner.drain();
    await tick();
    expect(started).toEqual(['#P2L', '#Q2L']);
    for (let i = 0; i < 4; i++) { finish.forEach((f) => f()); await tick(); }
    expect(started.slice(2)).toEqual(['#P2Y', '#P2G']);
    await runner.close();
  });
});

describe('our own clans', () => {
  it('saves the same numbers every hour, and keeps the last ones when the log did not answer', async () => {
    const db = memoryDb();
    const look = (battles) => ({ tag: '#P2', clan: '#CC', profile: { name: 'Thor' }, battles });
    const log = async () => (await db.get(`${ROOT}/players/_P2`)).log;
    await saveActivity({ db, looks: [look(undefined)], now: NOW - HOUR });
    expect(await log()).toBe(null);
    await saveActivity({ db, looks: [look([battle(HOUR)])], now: NOW });
    await saveActivity({ db, looks: [look(undefined)], now: NOW + HOUR });
    expect(await log()).toEqual({ last: NOW - HOUR, week: 1, since: null, at: NOW });
  });
});
