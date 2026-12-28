import { describe, expect, it, vi } from 'vitest';
import { saveSideWar, sideWarWatch } from '../side-war.js';
import { memoryDb } from './memoryDb.js';

const NODE = 'admin/clan_live/side_war';
const TAG = '#CC2222';
const NOW = 1e12;
const fails = (status) => async () => { throw Object.assign(new Error('no'), { status }); };
const us = { tag: TAG, name: 'Us', badgeUrls: { small: 's', medium: 'm', large: 'l' }, stars: 20, destructionPercentage: 71.2666 };
const them = { tag: '#CC8888', name: 'Them', badgeUrls: { large: 'l2' }, stars: 18, destructionPercentage: 60 };
const war = { state: 'inWar', teamSize: 15, startTime: '20261225T093000.000Z', endTime: '20261226T093000.000Z', clan: us, opponent: them };
const api = (answer) => ({ war: vi.fn(answer), clan: vi.fn(async () => us) });
const none = { clan_tag: TAG, name: 'Us', badge: 'm', private: false, fetched_at: NOW };

const save = async (clash, db = memoryDb()) => {
  await saveSideWar({ db, clash, tag: TAG, now: () => NOW });
  return db.get(NODE);
};

describe('saveSideWar', () => {
  it('saves the war, whichever side the clan is on', async () => {
    const saved = {
      ...none,
      war: {
        state: 'inWar', start: Date.UTC(2026, 11, 25, 9, 30), end: Date.UTC(2026, 11, 26, 9, 30), opponent: 'Them', opponent_badge: 'l2',
        size: 15, stars: 20, opponent_stars: 18, pct: 71.3, opponent_pct: 60,
      },
    };
    const clash = api(async () => war);
    expect(await save(clash)).toEqual(saved);
    expect(clash.clan).not.toHaveBeenCalled();
    expect(await save(api(async () => ({ ...war, clan: them, opponent: us })))).toEqual(saved);
  });
  it('copes with an answer that lacks numbers', async () => {
    const saved = await save(api(async () => ({ state: 'preparation', endTime: war.endTime, clan: { tag: TAG, name: 'Us' } })));
    expect(saved).toMatchObject({ badge: null, war: { start: null, opponent: null, size: 0, stars: 0, pct: 0 } });
  });
  it('saves that there is no war', async () => {
    const answers = [
      async () => ({ state: 'notInWar', clan: { badgeUrls: {}, stars: 0 }, opponent: { badgeUrls: {} } }),
      async () => ({ ...war, endTime: undefined }),
      fails(404),
    ];
    for (const answer of answers) expect(await save(api(answer))).toEqual({ ...none, war: null });
    expect(await save({ war: fails(404), clan: fails(404) })).toEqual({ ...none, name: null, badge: null, war: null });
  });
  it('tells a private war log from a key that does not work yet', async () => {
    expect(await save(api(fails(403)))).toEqual({ ...none, private: true, war: null });
    const clash = api(async () => war);
    clash.war.mockImplementationOnce(fails(403));
    expect(await save(clash)).toMatchObject({ private: false, war: { state: 'inWar' } });
  });
  it('keeps the last data when the read fails', async () => {
    const db = memoryDb({ admin: { clan_live: { side_war: { clan_tag: TAG } } } });
    await expect(save(api(fails(503)), db)).rejects.toThrow();
    await expect(save(api(fails(0)), db)).rejects.toThrow();
    await expect(save({ war: fails(403), clan: fails(403) }, db)).rejects.toMatchObject({ status: 403 });
    expect(db.writes).toEqual([]);
    expect(await db.get(NODE)).toEqual({ clan_tag: TAG });
  });
});

describe('sideWarWatch', () => {
  const watch = (site) => {
    const db = memoryDb({ admin: { site } });
    const clash = api(async () => war);
    const getClash = vi.fn(async () => clash);
    const clock = { now: NOW };
    return { db, clash, getClash, clock, look: sideWarWatch({ db, getClash, now: () => clock.now }) };
  };

  it('does nothing while the page is off', async () => {
    for (const menu of [null, { sidewar: false }, { sidewar: 'true' }]) {
      const { db, getClash, look } = watch({ menu, side_war: { clan_tag: TAG } });
      await look();
      expect(getClash).not.toHaveBeenCalled();
      expect(db.writes).toEqual([]);
    }
  });
  it('uses the default clan when none is chosen', async () => {
    for (const side_war of [null, { clan_tag: 'nonsense' }]) {
      const { db, clash, look } = watch({ menu: { sidewar: true }, side_war });
      await look();
      expect(clash.war).toHaveBeenCalledWith('#2J9GGYVPP');
      expect((await db.get(NODE)).clan_tag).toBe('#2J9GGYVPP');
    }
  });
  it('reads every 5 minutes, and at once after a change', async () => {
    const { db, clash, clock, look } = watch({ menu: { sidewar: true }, side_war: { clan_tag: ' #cc2222 ' } });
    const reads = async (after) => { clock.now += after; await look(); return clash.war.mock.calls.length; };
    expect(await reads(0)).toBe(1);
    expect(clash.war).toHaveBeenLastCalledWith(TAG);
    expect(await reads(299999)).toBe(1);
    expect(await reads(1)).toBe(2);
    await db.update({ 'admin/site/side_war/clan_tag': '#CC8888' });
    expect(await reads(1)).toBe(3);
    await db.update({ 'admin/site/menu/sidewar': false });
    expect(await reads(1)).toBe(3);
    await db.update({ 'admin/site/menu/sidewar': true });
    expect(await reads(1)).toBe(4);
  });
  it('waits for its next turn after a failure', async () => {
    const { clash, clock, look } = watch({ menu: { sidewar: true } });
    clash.war.mockImplementationOnce(fails(503));
    await expect(look()).rejects.toThrow();
    await look();
    expect(clash.war).toHaveBeenCalledTimes(1);
    clock.now += 300000;
    await look();
    expect(clash.war).toHaveBeenCalledTimes(2);
  });
});
