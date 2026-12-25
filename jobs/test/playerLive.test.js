import { describe, expect, it, vi } from 'vitest';
import { describeArmy } from '../lib/army.js';
import { HttpError } from '../lib/util.js';
import { apiTime, battles, clanRank, groupInfo, pickCwlWar, warInfo } from '../lib/playerLive.js';
import { playerLive } from '../player-live.js';
import { memoryDb } from './memoryDb.js';

const names = new Map([[4000059, 'Yeti'], [26000005, 'Rage'], [28000000, 'King'], [73000001, 'Owl'], [90000002, 'Vial']]);
const ME = '#P2L';
const war = (extra) => ({
  state: 'inWar', attacksPerMember: 2, startTime: '20261225T090000.000Z', endTime: '20261226T090000.000Z',
  clan: { tag: '#CC2', name: 'Us', members: [{ tag: ME, mapPosition: 3, attacks: [{ order: 9, stars: 2, destructionPercentage: 80, defenderTag: '#E8' }, { order: 4, stars: 3, destructionPercentage: 100, defenderTag: '#E9' }] }] },
  opponent: { tag: '#CC8', name: 'Them', members: [{ tag: '#E8', name: 'Eve', mapPosition: 1, townhallLevel: 18 }] },
  ...extra,
});

describe('army codes', () => {
  it('lists heroes with gear, troops, spells and the clan castle', () => {
    expect(describeArmy('h0m1p1e2_7u6x59-2x4s3x5i1x59d1x5', names)).toEqual([
      { label: 'Heroes', text: 'King (Owl, Vial, Equipment 7)' },
      { label: 'Troops', text: '6× Yeti, 2× Troop 4' },
      { label: 'Spells', text: '3× Rage' },
      { label: 'Clan castle', text: '1× Yeti, 1× Rage' },
    ]);
  });
  it('gives nothing for a missing or odd code', () => {
    [null, '', '???', 'u-x'].forEach((code) => expect(describeArmy(code, names)).toEqual([]));
  });
});

describe('player numbers', () => {
  it('sorts battles newest first, counts legend as ranked and drops builder base', () => {
    const list = battles([
      { attack: true, battleType: 'homeVillage', stars: 1, battleTimestamp: '20261224T100000.000Z' },
      { attack: false, battleType: 'legend', stars: 3, destructionPercentage: 100, opponentName: 'Al', opponentTownHallLevel: 19, battleTimestamp: '20261225T100000.000Z' },
      { attack: true, battleType: 'builderBase' },
    ], names);
    expect(list.map((b) => [b.attack, b.ranked, b.stars, b.opponent])).toEqual([[false, true, 3, 'Al'], [true, false, 1, '?']]);
    expect(list[0].time).toBe(Date.UTC(2026, 11, 25, 10));
    expect(apiTime('x')).toBeNull();
    expect(battles(null)).toEqual([]);
  });
  it('finds the clan rank and the league group place', () => {
    expect(clanRank({ members: 40, memberList: [{ tag: ME, clanRank: 4, previousClanRank: 6 }] }, ME)).toEqual({ rank: 4, previous: 6, size: 40 });
    expect(clanRank(null, ME)).toBeNull();
    const group = { members: [{ playerTag: ME, leagueTrophies: 90 }, { playerTag: '#A', playerName: 'Top', leagueTrophies: 120 }], attackLogs: [{ trophies: 40 }, { trophies: 30 }], defenseLogs: [{ trophies: 20 }] };
    expect(groupInfo(group, ME)).toMatchObject({ rank: 2, size: 2, total: 90, attacks: 2, attack_trophies: 70, defense_trophies: 20, above: { name: 'Top', trophies: 120 } });
    expect(groupInfo(group, '#Z')).toMatchObject({ rank: null, total: 90 });
  });
  it('reads war attacks from either side, and a player who is not in the war', () => {
    const info = warInfo(war(), ME, '#CC2');
    expect(info).toMatchObject({ opponent: 'Them', allowed: 2, position: 3, in_lineup: true });
    expect(info.attacks.map((a) => [a.stars, a.target])).toEqual([[3, null], [2, 'Eve']]);
    const { clan, opponent } = war();
    expect(warInfo(war({ clan: opponent, opponent: clan }), ME, '#CC2')).toMatchObject({ opponent: 'Them', position: 3 });
    expect(warInfo(war(), '#Q', '#CC2')).toMatchObject({ opponent: 'Them', in_lineup: false });
    expect(warInfo(war(), '#Q', '#CC8')).toMatchObject({ opponent: 'Us', in_lineup: false });
    expect(warInfo({ state: 'notInWar' }, ME, '#CC2')).toBeNull();
  });
  it('prefers a CWL war in battle over tomorrow’s', () => {
    const mine = (state) => ({ state, clan: { tag: '#CC2' }, opponent: { tag: '#X' } });
    expect(pickCwlWar([[mine('preparation')], [mine('inWar')]], '#CC2')).toMatchObject({ state: 'inWar', cwl: true });
    expect(pickCwlWar([[mine('preparation')]], '#CC2').state).toBe('preparation');
    expect(pickCwlWar([[{ clan: { tag: '#Y' }, opponent: { tag: '#X' } }]], '#CC2')).toBeNull();
  });
});

describe('playerLive', () => {
  const fail = (status) => async () => { throw new HttpError('no', status); };
  const clash = (extra) => ({
    player: async (tag) => ({ tag, name: 'Al', clan: { tag: '#CC2' }, currentLeagueGroupTag: '#G', currentLeagueSeasonId: 5 }),
    battleLog: async () => ({ items: [{ attack: true, battleType: 'ranked', armyShareCode: 'u6x59' }] }),
    leagueGroup: async () => ({ members: [{ playerTag: ME, leagueTrophies: 9 }] }),
    clan: async () => ({ members: 1, memberList: [{ tag: ME, clanRank: 1 }] }),
    war: async () => war(), cwlGroup: fail(404), cwlWar: fail(404), ...extra,
  });
  const run = (db, api, tag = ME) => playerLive({ db, clash: api, inputs: { tag }, progress: async () => {}, names: async () => names, now: () => 77 });

  it('saves everything under the player and touches nothing else', async () => {
    const db = memoryDb({ admin: { players: { _P2L: { is_eligible: true } } } });
    const result = await run(db, clash(), 'p2l');
    const saved = db.root.admin_data.player_live._P2L;
    expect(saved).toMatchObject({ fetched_at: 77, profile: { name: 'Al' }, league_group: { rank: 1 }, clan_rank: { rank: 1 }, war: { position: 3 } });
    expect(saved.battles[0].army).toEqual([{ label: 'Troops', text: '6× Yeti' }]);
    expect(db.root.admin.players).toEqual({ _P2L: { is_eligible: true } });
    expect(result.message).toBe('Live data saved.'); // public log: no name or tag
  });
  it('keeps the rest when one part fails, and names it', async () => {
    const db = memoryDb({});
    const result = await run(db, clash({ battleLog: fail(503), war: fail(403) }));
    expect(result.message).toContain('battle log');
    expect(db.root.admin_data.player_live._P2L).toMatchObject({ war_note: expect.stringContaining('private'), clan_rank: { rank: 1 } });
  });
  it('uses the CWL war when there is no normal one', async () => {
    const db = memoryDb({});
    const cwlWar = vi.fn(async () => war({ attacksPerMember: undefined }));
    await run(db, clash({ war: async () => ({ state: 'notInWar' }), cwlGroup: async () => ({ state: 'inWar', rounds: [{ warTags: ['#W1'] }, { warTags: ['#0'] }] }), cwlWar }));
    expect(cwlWar).toHaveBeenCalledWith('#W1');
    expect(db.root.admin_data.player_live._P2L.war).toMatchObject({ cwl: true, allowed: 1 });
  });
  it('explains a wrong or unknown tag', async () => {
    await expect(run(memoryDb({}), clash(), 'x!')).rejects.toThrow('not a valid');
    await expect(run(memoryDb({}), clash({ player: fail(404) }))).rejects.toThrow('No player with the tag');
  });
});
