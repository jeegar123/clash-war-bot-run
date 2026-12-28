import { describe, expect, it, vi } from 'vitest';
import { describeArmy, readCatalog } from '../lib/army.js';
import { HttpError } from '../lib/util.js';
import { apiTime, battleLimit, battles, clanRank, groupInfo, pickCwlWar, rankHistory, warInfo } from '../lib/playerLive.js';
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
      { label: 'Heroes', items: [{ name: 'King', gear: ['Owl', 'Vial', 'Equipment 7'] }] },
      { label: 'Troops', items: [{ name: 'Yeti', count: 6 }, { name: 'Troop 4', count: 2 }] },
      { label: 'Spells', items: [{ name: 'Rage', count: 3 }] },
      { label: 'Clan castle', items: [{ name: 'Yeti', count: 1 }, { name: 'Rage', count: 1 }] },
    ]);
  });
  it('reads home units and their pictures from the catalog', () => {
    const { names: map, pictures } = readCatalog({ troops: [{ id: 1, name: 'A', slug: 'a.webp' }, { id: 2, name: 'B', village_type: 'builder', slug: 'b' }], pets: [{ id: 3, name: 'P' }] });
    expect([...map]).toEqual([[1, 'A'], [3, 'P']]);
    expect(pictures).toEqual([{ name: 'A', kind: 'troops', icon: 'https://assets.clashperk.com/a.webp' }]);
    expect(readCatalog(null)).toEqual({ names: new Map(), pictures: [] });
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
    const group = { members: [{ playerTag: ME, leagueTrophies: 90 }, { playerTag: '#A', playerName: 'Top', leagueTrophies: 120 }], attackLogs: [{ trophies: 40, stars: 3, creationTime: '20261225T100000.000Z' }, { trophies: 30, creationTime: '20261224T100000.000Z' }], defenseLogs: [{ trophies: 20 }] };
    expect(groupInfo(group, ME)).toMatchObject({ rank: 2, size: 2, total: 90, attacks: 2, attack_trophies: 70, defense_trophies: 20, above: { name: 'Top', trophies: 120 } });
    expect(groupInfo(group, ME).attack_log.map((b) => b.trophies)).toEqual([30, 40]);
    expect(groupInfo(group, ME).members.map((m) => m.tag)).toEqual(['#A', ME]);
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
  it('lists the finished ranked weeks newest first, with the leagues played in', () => {
    const leagues = [{ id: 33, name: 'Electro League 33', iconUrls: { small: 'https://a/33' } }, { id: 34, name: 'Legend League III' }, { id: 1, name: 'Skeleton League 1' }];
    const history = rankHistory([
      { leagueSeasonId: 1796619600, leagueTierId: 33, placement: 4, leagueTrophies: 500, attackWins: 20, attackLosses: 1, attackStars: 55, defenseWins: 2, defenseLosses: 16, maxBattles: 24 },
      { leagueSeasonId: 1797224400, leagueTierId: 34, placement: 71, leagueTrophies: 310 },
      { leagueSeasonId: 0, leagueTierId: 1 },
    ], leagues);
    expect(history.weeks.map((w) => [w.start, w.tier, w.place])).toEqual([[Date.UTC(2026, 11, 14, 5), 34, 71], [Date.UTC(2026, 11, 7, 5), 33, 4]]);
    expect(history.weeks[1]).toMatchObject({ trophies: 500, attack_wins: 20, attack_losses: 1, attack_stars: 55, defense_wins: 2, defense_losses: 16, attack_limit: 24 });
    expect(history.tiers).toEqual({ 33: { name: 'Electro League 33', icon: 'https://a/33' }, 34: { name: 'Legend League III', icon: null } });
    expect(rankHistory(null, null)).toEqual({ weeks: [], tiers: {} });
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
    player: async (tag) => ({ tag, name: 'Al', clan: { tag: '#CC2' }, currentLeagueGroupTag: '#G', currentLeagueSeasonId: 5, leagueTier: { id: 34 } }),
    leagueHistory: async () => ({ items: [{ leagueTierId: 34, maxBattles: 24 }] }),
    leagueTiers: async () => ({ items: [{ id: 34, name: 'Legend League III', iconUrls: { small: 'https://a/34' } }, { id: 33, name: 'Electro League 33' }] }),
    battleLog: async () => ({ items: [{ attack: true, battleType: 'ranked', armyShareCode: 'u6x59' }] }),
    leagueGroup: async () => ({ members: [{ playerTag: ME, leagueTrophies: 9 }] }),
    clan: async () => ({ members: 1, memberList: [{ tag: ME, clanRank: 1 }] }),
    war: async () => war(), cwlGroup: fail(404), cwlWar: fail(404), ...extra,
  });
  const joined = [{ type: 'join', time: '2026-01-01T00:00:00Z', clan: { name: 'Us', tag: '#CC2' } }];
  const run = (db, api, tag = ME, history = async () => joined) => playerLive({ db, history, clash: api, inputs: { tag }, progress: async () => {}, catalog: async () => ({ names, pictures: [{ name: 'Yeti', kind: 'troops', icon: 'https://a/y' }] }), now: () => 77 });

  it('saves everything under the player and touches nothing else', async () => {
    const db = memoryDb({ admin: { players: { _P2L: { is_eligible: true } } } });
    const result = await run(db, clash(), 'p2l');
    const saved = db.root.admin_data.player_live._P2L;
    expect(saved).toMatchObject({ fetched_at: 77, profile: { name: 'Al' }, league_group: { rank: 1 }, clan_rank: { rank: 1 }, war: { position: 3 } });
    expect(saved.clan_history).toMatchObject([{ tag: '#CC2', joined: Date.UTC(2026, 0, 1), current: true }]);
    expect(saved.battles[0].army).toEqual([{ label: 'Troops', items: [{ name: 'Yeti', count: 6 }] }]);
    expect(db.root.admin_data.unit_pictures).toHaveLength(1);
    expect(db.root.admin.players).toEqual({ _P2L: { is_eligible: true } });
    expect(result.message).toBe('Live data saved.'); // public log: no name or tag
  });
  it('takes the weekly attacks from the same league, asking the group when needed', async () => {
    expect(battleLimit([{ leagueTierId: 33, maxBattles: 18, leagueSeasonId: 9 }, { leagueTierId: 34, maxBattles: 30, leagueSeasonId: 1 }, { leagueTierId: 34, maxBattles: 24, leagueSeasonId: 2 }], 34)).toBe(24);
    expect(battleLimit(null, 34)).toBeNull();
    const limit = async (leagueHistory) => {
      const db = memoryDb({});
      await run(db, clash({ leagueHistory, leagueGroup: async () => ({ members: [{ playerTag: ME }, { playerTag: '#Q8' }, { playerTag: '#Q9' }] }) }));
      return db.root.admin_data.player_live._P2L.league_group.attack_limit;
    };
    expect(await limit(async () => ({ items: [{ leagueTierId: 34, maxBattles: 24 }] }))).toBe(24);
    expect(await limit(async (tag) => {
      if (tag === '#Q8') throw new HttpError('no', 500);
      return { items: tag === '#Q9' ? [{ leagueTierId: 34, maxBattles: 12 }] : [] };
    })).toBe(12);
    expect(await limit(async () => ({ items: [] })) ?? null).toBeNull();
  });
  it('keeps the rest when one part fails, and names it', async () => {
    const db = memoryDb({});
    const result = await run(db, clash({ battleLog: fail(503), war: fail(403) }), ME, fail(500));
    expect(result.message).toContain('clan history, battle log');
    expect(db.root.admin_data.player_live._P2L).toMatchObject({ war_note: expect.stringContaining('private'), clan_rank: { rank: 1 } });
  });
  it('adds the attacks of everybody in the league group, also when some do not answer', async () => {
    const db = memoryDb({});
    const members = [{ playerTag: ME, leagueTrophies: 9 }, { playerTag: '#Q8', leagueTrophies: 7 }, { playerTag: '#Q9', leagueTrophies: 5 }];
    const logs = { [ME]: [{ stars: 3, destructionPercentage: 100 }, { stars: 1, destructionPercentage: 61 }], '#Q8': [] };
    const leagueGroup = async ({ tag }) => {
      if (!logs[tag]) throw new HttpError('no', 500);
      return { members, attackLogs: logs[tag] };
    };
    expect((await run(db, clash({ leagueGroup }))).message).toBe('Live data saved.');
    const saved = db.root.admin_data.player_live._P2L.league_group.members;
    expect(saved.map((m) => m.week)).toEqual([{ attacks: 2, three_stars: 1, avg_pct: 80.5 }, { attacks: 0, three_stars: 0, avg_pct: null }, undefined]);
  });
  it('keeps the attacks of the others from the last full lookup of the same group', async () => {
    const db = memoryDb({});
    const members = [{ playerTag: ME, leagueTrophies: 9 }, { playerTag: '#Q8', leagueTrophies: 7 }];
    const leagueGroup = vi.fn(async () => ({ members, attackLogs: [{ stars: 3, destructionPercentage: 100 }] }));
    const light = (api) => playerLive({ db, clash: api, inputs: { tag: ME }, others: false, history: async () => [], progress: async () => {}, catalog: async () => ({ names, pictures: [] }), now: () => 99 });
    await run(db, clash({ leagueGroup }));
    leagueGroup.mockClear();
    members.reverse()[0].leagueTrophies = 20; // the other one is ahead now
    await light(clash({ leagueGroup }));
    expect(leagueGroup).toHaveBeenCalledTimes(1);
    const group = () => db.root.admin_data.player_live._P2L.league_group;
    expect(group()).toMatchObject({ rank: 2, weeks_at: 77, members: [{ tag: '#Q8', week: { attacks: 1 } }, { tag: ME, week: { attacks: 1 } }] });
    await light(clash({ leagueGroup: fail(503), battleLog: fail(503) }));
    expect(db.root.admin_data.player_live._P2L).toMatchObject({ failed: expect.arrayContaining(['battle log', 'league group']), battles: [{ army: [{ label: 'Troops' }] }], league_group: { rank: 2 } });
    await light(clash({ leagueGroup, player: async (tag) => ({ tag, name: 'Al', currentLeagueGroupTag: '#NEW', currentLeagueSeasonId: 6 }) }));
    expect(group().members.map((m) => Boolean(m.week))).toEqual([false, true]);
  });
  it('gives the attacks to the right people when an hourly update changes the order meanwhile', async () => {
    const db = memoryDb({});
    const members = [{ playerTag: ME, leagueTrophies: 9 }, { playerTag: '#Q8', leagueTrophies: 7 }];
    const leagueGroup = async ({ tag }) => {
      if (tag === '#Q8') db.root.admin_data.player_live._P2L.league_group.members.reverse();
      return { members, attackLogs: tag === ME ? [{ stars: 3 }, { stars: 3 }] : [{ stars: 1 }] };
    };
    await run(db, clash({ leagueGroup }));
    expect(db.root.admin_data.player_live._P2L.league_group.members.map((m) => [m.tag, m.week.attacks])).toEqual([['#Q8', 1], [ME, 2]]);
  });
  it('keeps the named armies when the list of units is not available', async () => {
    const db = memoryDb({});
    await run(db, clash());
    await playerLive({ db, clash: clash(), inputs: { tag: ME }, others: false, history: async () => [], progress: async () => {}, catalog: async () => ({ names: new Map(), pictures: [] }), now: () => 99 });
    expect(db.root.admin_data.player_live._P2L).toMatchObject({ fetched_at: 99, battles: [{ army: [{ items: [{ name: 'Yeti' }] }] }] });
  });
  it('saves the rank history, also without a league group, and keeps it when a later read fails', async () => {
    const db = memoryDb({});
    const leagueHistory = async () => ({ items: [{ leagueSeasonId: 1797224400, leagueTierId: 34, placement: 7 }] });
    const player = async (tag) => ({ tag, name: 'Al' });
    const saved = () => db.root.admin_data.player_live._P2L;
    await run(db, clash({ leagueHistory, player }));
    expect(saved().rank_history).toMatchObject({ weeks: [{ place: 7, tier: 34 }], tiers: { 34: { name: 'Legend League III' } } });
    for (const broken of [{ leagueHistory: fail(503) }, { leagueHistory, leagueTiers: fail(503) }]) {
      await playerLive({ db, clash: clash({ player, ...broken }), inputs: { tag: ME }, others: false, history: async () => [], progress: async () => {}, catalog: async () => ({ names, pictures: [] }), now: () => 99 });
      expect(saved()).toMatchObject({ fetched_at: 99, rank_history: { weeks: [{ place: 7 }], tiers: { 34: { name: 'Legend League III' } } } });
    }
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
