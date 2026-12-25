import { describe, expect, it, vi } from 'vitest';
import { addPlayer } from '../add-player.js';
import { loadMapping } from '../lib/mapping.js';
import { runJob } from '../lib/progress.js';
import { refreshClans } from '../refresh-clans.js';
import { memoryDb } from './memoryDb.js';

const CLANS = [null,
  { id: 1, name: 'One', tag: '#CC2222', is_active: true, sort_order: 1 },
  { id: 2, name: 'Two', tag: '#CC8888', is_active: true, sort_order: 2 },
  { id: 3, name: 'Old', tag: '#PPP', is_active: false, sort_order: 3 },
];
const api = (tag, extra = {}) => ({
  tag, name: `P${tag}`, townHallLevel: 17, heroes: [{ name: 'King', level: 90 }], troops: [{ name: 'Yeti' }], ...extra,
});
const start = () => memoryDb({
  admin: {
    clans: CLANS,
    players: {
      _P2: { tag: '#P2', name: 'Old name', clan_tag: '1', player_id: 7, is_eligible: true, notes: 'keep me' },
      _P9: { tag: '#P9', name: 'Gone', clan_tag: '2', player_id: 9, is_eligible: true },
    },
    players_mapping: [null, { id: 1, player_tag: '#L1', name: 'x' }, ...Array(5).fill(null),
      { id: 7, player_tag: '#P2', name: 'Old name' }, null, { id: 9, player_tag: '#P9', name: 'Gone' }],
  },
});
const clashOf = (clans, players = {}) => ({
  clan: vi.fn(async (tag) => {
    if (!clans[tag]) throw new Error(`Clan ${tag} failed: HTTP 503`);
    return { members: clans[tag].length, memberList: clans[tag].map((t) => ({ tag: t })) };
  }),
  player: vi.fn(async (tag) => {
    if (players[tag] instanceof Error) throw players[tag];
    return api(tag, players[tag]);
  }),
});
const quiet = { progress: async () => {}, log: () => {}, now: () => 1000 };

describe('refreshClans', () => {
  const ENTRIES = { 2: { 7: { clan_id: 1, player_id: 7, position: 1 } } };

  it('updates and adds players, and resets eligibility and rosters like Laravel', async () => {
    const db = start();
    db.root.admin.cwl_roster_entries = structuredClone(ENTRIES);
    db.root.admin.cwl_rosters = { 2: { id: 2, name: 'One' } };
    db.root.admin.cwl_published_roster = { clans: 'live' };
    const clash = clashOf({ '#CC2222': ['#P2', '#Q8'], '#CC8888': [] });
    const result = await refreshClans({ db, clash, ...quiet });
    const { players, players_mapping: mapping, ...admin } = db.root.admin;

    expect(players._P2).toMatchObject({ name: 'P#P2', is_eligible: false, notes: 'keep me', player_id: 7, in_clan: true });
    expect(players._P2.troops).toBeUndefined();
    expect(players._P2.heroes).toHaveLength(1);
    expect(db.root.admin_data.player_details._P2).toEqual({ troops: [{ name: 'Yeti' }] });
    expect(players._Q8).toMatchObject({ is_eligible: false, player_id: 10, clan_tag: '1' });
    expect(Object.keys(players)).toEqual(['_P2', '_Q8']); // #P9 left
    expect(mapping[10]).toEqual({ id: 10, player_tag: '#Q8', name: 'P#Q8' });
    expect(mapping[7].name).toBe('P#P2');
    expect(mapping[9].name).toBe('Gone'); // ids are permanent
    expect(admin.cwl_roster_entries).toBeUndefined();
    expect(admin).toMatchObject({ cwl_rosters: { 2: { name: 'One' } }, cwl_published_roster: { clans: 'live' } });
    expect(clash.clan).toHaveBeenCalledTimes(2); // not the inactive clan
    expect(result.message).toBe('Updated 2 of 2 players in 2 of 2 clans. Rosters and eligibility were reset. 1 players who left were removed.');
  });

  it('keeps a backup of what it removes, and none when nothing was removed', async () => {
    const db = start();
    db.root.admin.cwl_roster_entries = structuredClone(ENTRIES);
    const clash = clashOf({ '#CC2222': ['#P2'], '#CC8888': [] });
    await refreshClans({ db, clash, ...quiet });
    await refreshClans({ db, clash, ...quiet, now: () => 2000 });
    expect(Object.keys(db.root.admin_data.refresh_backups)).toEqual(['1000']);
    expect(db.root.admin_data.refresh_backups[1000]).toEqual({
      cwl_roster_entries: ENTRIES, eligible: { _P2: true, _P9: true },
      players: { _P9: { tag: '#P9', name: 'Gone', clan_tag: '2', player_id: 9, is_eligible: true } },
    });
  });

  it('resets nothing when a clan could not be read', async () => {
    const db = start();
    db.root.admin.cwl_roster_entries = structuredClone(ENTRIES);
    const result = await refreshClans({ db, clash: clashOf({ '#CC2222': ['#P2'] }), ...quiet });
    expect(db.root.admin.players).toMatchObject({ _P2: { is_eligible: true }, _P9: { is_eligible: true } });
    expect(db.root.admin.cwl_roster_entries).toEqual(ENTRIES);
    expect(result.message).toContain('were not reset');
    expect(result.message).toContain('Clan #CC8888 failed');
  });

  it('carries on when one player fails, and keeps them on the list', async () => {
    const db = start();
    const clash = clashOf({ '#CC2222': ['#P2', '#P9'], '#CC8888': ['#Q8'] }, { '#P9': new Error('Player #P9 failed') });
    const result = await refreshClans({ db, clash, ...quiet });
    expect(result).toMatchObject({ done: 2, total: 3 });
    expect(db.root.admin.players._P9).toMatchObject({ name: 'Gone', is_eligible: false });
  });

  it('gives different ids to many new players at once and batches the writes', async () => {
    const db = start();
    const tags = Array.from({ length: 25 }, (_, i) => `#Q${i}`);
    await refreshClans({ db, clash: clashOf({ '#CC2222': tags, '#CC8888': ['#P9'] }), ...quiet });
    const ids = tags.map((t) => db.root.admin.players[t.replace('#', '_')].player_id);
    expect([...ids].sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, i) => i + 10));
    expect(db.writes.length).toBeLessThan(6);
  });

  it('fails when nothing could be read', async () => {
    await expect(refreshClans({ db: start(), clash: clashOf({}), ...quiet })).rejects.toThrow('No clan could be read');
  });
});

describe('loadMapping', () => {
  it('moves to the next id when somebody else just took it', async () => {
    const db = start();
    const mapping = await loadMapping(db);
    await db.create('admin/players_mapping/10', { id: 10, player_tag: '#VV', name: 'other' });
    expect(await mapping.resolve('#Q8', 'New')).toBe(11);
    expect(await mapping.resolve('#VV', 'other')).toBe(10);
    expect(await mapping.resolve('#Q8', 'New')).toBe(11);
  });
});

describe('addPlayer', () => {
  it('adds a player to the chosen clan', async () => {
    const db = start();
    const clash = clashOf({}, { '#Q80': { clan: { tag: '#CC2222' } } });
    const result = await addPlayer({ db, clash, inputs: { tag: 'q8o', clan_id: '2' }, ...quiet });
    expect(db.root.admin.players._Q80).toMatchObject({ clan_tag: '2', player_id: 10, is_eligible: false, in_clan: true });
    expect(result.message).toBe('P#Q80 (#Q80) was added to Two.');
  });

  it('updates an existing player without touching eligibility', async () => {
    const db = start();
    const tag = '#Q80';
    db.root.admin.players._Q80 = { tag, name: 'Before', clan_tag: '1', player_id: 1, is_eligible: true };
    db.root.admin.players_mapping[1].player_tag = tag;
    await addPlayer({ db, clash: clashOf({}), inputs: { tag, clan_id: '2' }, ...quiet });
    expect(db.root.admin.players._Q80).toMatchObject({
      name: 'P#Q80', clan_tag: '2', player_id: 1, is_eligible: true, in_clan: false, left_at: 1000,
    });
  });

  it('rejects bad input before calling the API', async () => {
    const clash = clashOf({});
    await expect(addPlayer({ db: start(), clash, inputs: { tag: '#P2/x', clan_id: '1' }, ...quiet })).rejects.toThrow('valid player tag');
    await expect(addPlayer({ db: start(), clash, inputs: { tag: '#Q80', clan_id: '99' }, ...quiet })).rejects.toThrow('clan does not exist');
    expect(clash.player).not.toHaveBeenCalled();
  });
});

describe('runJob', () => {
  const opts = { name: 'refresh-clans', now: () => 5, log: () => {} };

  it('records progress and success', async () => {
    const db = memoryDb();
    const run = async (progress) => {
      await progress({ message: 'half', done: 1, total: 2 });
      return { message: 'all', done: 2 };
    };
    expect(await runJob({ ...opts, db, run })).toBe(true);
    expect(db.writes.map((w) => w['admin_data/jobs/refresh-clans'].status)).toEqual(['running', 'running', 'completed']);
    expect(db.root.admin_data.jobs['refresh-clans']).toMatchObject({ status: 'completed', message: 'all', done: 2, total: 2, updated_at: 5 });
  });

  it('records failures', async () => {
    const db = memoryDb();
    expect(await runJob({ ...opts, db, run: async () => { throw new Error('broken'); } })).toBe(false);
    expect(db.root.admin_data.jobs['refresh-clans']).toMatchObject({ status: 'failed', error: 'broken' });
  });
});
