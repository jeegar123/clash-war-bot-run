import { describe, expect, it } from 'vitest';
import { parseIndex, parseMonthLabel, parseNumber, parseTab, rawTab, tabsToCache } from '../lib/sheetParse.js';
import { syncSheets } from '../sync-sheets.js';
import { memoryDb } from './memoryDb.js';

const link = (id) => `https://docs.google.com/spreadsheets/d/${id}/edit`;
const HEADERS = ['Name', 'Tag', 'Town Hall', 'Number of Attacks', 'Attack Percentage', 'Total Stars', 'Total Dest', ' avg. stars '];

describe('parseMonthLabel', () => {
  it.each([
    ['May', 5, 1], ['May-2', 5, 2], ['May 2', 5, 2], ['May(2)', 5, 2], ['June -2', 6, 2], ['May 2026-2', 5, 2],
    ['Sept', 9, 1], ['Sept 2025', 9, 1], ['september', 9, 1], ['Dec_3', 12, 3], ['Jan', 1, 1],
  ])('%s', (label, month, occurrence) => {
    expect(parseMonthLabel(label)).toEqual({ month, occurrence });
  });
  it.each(['Smarch', '', 'Summer 2', '2025'])('rejects %j instead of using January', (label) => {
    expect(parseMonthLabel(label)).toBeNull();
  });
});

describe('parseNumber', () => {
  it.each([
    ['85%', 85], ['85.5 %', 85.5], ['1,234', 1234], ['1,234,567.5', 1234567.5], [' 12 ', 12], ['-0.5', -0.5], ['.5', 0.5],
    [7, 7], ['', 0], [undefined, 0], ['N/A', 0], ['0x1A', 0], ['1,2', 0], ['#DIV/0!', 0],
  ])('%j -> %j', (input, expected) => {
    expect(parseNumber(input)).toBe(expected);
  });
  it('uses the default it is given', () => expect(parseNumber('', null)).toBeNull());
});

describe('parseIndex', () => {
  const { entries, skipped } = parseIndex([
    ['Link', 'Month'], ['2025', ''], [link('a'), 'Sept'], [link('b'), 'Smarch'], ['2026'], [link('c'), 'June'], [link('d'), 'June-2'],
    ['no link', 'July'], [link('e'), 'June'], [],
  ]);
  it('reads years, months and occurrences', () => {
    expect(entries.map((e) => [e.sheet_id, e.year, e.month, e.occurrence])).toEqual([['a', 2025, 9, 1], ['c', 2026, 6, 1], ['d', 2026, 6, 2]]);
  });
  it('reports what it leaves out', () => {
    expect(skipped).toHaveLength(3);
    expect(skipped[0]).toContain('"Smarch": unknown month');
  });
  it('falls back to the year in the label, then to the current year', () => {
    const rows = [['h'], [link('a'), 'May 2024'], [link('b'), 'May']];
    expect(parseIndex(rows, 2026).entries.map((e) => e.year)).toEqual([2024, 2026]);
  });
});

describe('tabs', () => {
  it('maps headers whatever their case and skips rows without a tag', () => {
    const rows = parseTab(
      [HEADERS, ['Ann', '#p2l', '17', '1,234', '85%', '2.6', '664.5', '2.57'], ['Total', '', '9'], [], ['Bob', '#Q80']],
      { clanId: 1, year: 2026, month: 6, occurrence: 2 },
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      player_tag: '#P2L', player_name: 'Ann', clan_id: 1, occurrence: 2, town_hall: 17, attacks_count: 1234,
      attack_percentage: 85, stars: 3, destruction: 664.5, avg_stars: 2.57, missed: 0,
    });
    expect(rows[1]).toMatchObject({ town_hall: null, stars: 0 });
  });
  it('caches the clan tabs first, three at most', () => {
    expect(tabsToCache(['Notes', 'clan one (#CC2222) ', 'A', 'B'], [{ id: 1, tag: '#CC2222' }])).toEqual(['clan one (#CC2222) ', 'Notes', 'A']);
  });
  it('pads short raw rows and drops blank ones', () => {
    expect(rawTab('T', [['a', 'b'], ['1'], ['', ' '], ['1', '2']])).toEqual({ title: 'T', headers: ['a', 'b'], rows: [['1', ''], ['1', '2']] });
  });
});

describe('syncSheets', () => {
  const INDEX = [['Link', 'Month'], ['2026'], [link('old'), 'June'], [link('new'), 'July'], [link('bad'), 'Smarch']];
  const tab = 'Clan One (#CC2222)';
  const make = (books) => ({
    range: (title) => title,
    tabs: async (id) => (id.startsWith('1i_') ? [{ sheetId: 1111, title: 'Index' }] : [{ sheetId: 1, title: tab }]),
    values: async (id) => {
      if (id.startsWith('1i_')) return [INDEX];
      if (books[id] instanceof Error) throw books[id];
      return [books[id]];
    },
  });
  const seed = () => memoryDb({
    admin: {
      clans: [null, { id: 1, tag: '#CC2222' }],
      players_mapping: [null, { id: 1, player_tag: '#P2L', name: 'Now' }],
      cwl_stats: { '2026_6': { _OLD: { player_name: 'stays' } }, '2026_7': { _OLD: { player_name: 'stays' } } },
    },
  });
  const run = (db, books, inputs = {}, waits = []) => syncSheets({
    db, sheets: make(books), inputs, env: { INDEX_SPREADSHEET_ID: '1i_test', INDEX_SPREADSHEET_GID: '1111' }, progress: async () => {}, log: () => {}, now: () => 99, wait: async (ms) => waits.push(ms),
  });

  it('imports every sheet, pausing in between, and keeps older rows', async () => {
    const db = seed();
    const waits = [];
    const result = await run(db, {
      old: [HEADERS, ['Before', '#P2L', '15']], new: [HEADERS, ['After', '#P2L', '16'], ['Eve', '#Q80', '14']],
    }, {}, waits);
    const { cwl_stats: stats, players_mapping: mapping } = db.root.admin;
    expect(Object.keys(stats['2026_7']).sort()).toEqual(['_OLD', '_P2L', '_Q80']);
    expect(stats['2026_7']._Q80).toMatchObject({ player_id: 2, clan_id: 1, town_hall: 14 });
    expect(mapping[1].name).toBe('After');
    expect(db.root.admin_data.cwl_periods).toEqual({ '2026_6': true, '2026_7': true });
    expect(db.root.admin_data.sheets.index.map((e) => [e.sheet_id, e.synced_at])).toEqual([['new', 99], ['old', 99]]);
    expect(db.root.admin_data.sheets.data['2026_7'][0].rows).toHaveLength(2);
    expect(waits).toEqual([10000]);
    expect(result.message).toContain('Imported 3 rows from 2 of 2 sheets.');
    expect(result.message).toContain('"Smarch": unknown month');
  });

  it('does one period, and an old sheet does not bring back an old name', async () => {
    const db = seed();
    await run(db, { old: [HEADERS, ['Before', '#P2L', '15']], new: new Error('must not be read') }, { period: '2026_6' });
    expect(db.root.admin.players_mapping[1].name).toBe('Now');
    expect(db.root.admin.cwl_stats['2026_6']._P2L.player_name).toBe('Before');
    expect(db.root.admin_data.sheets.index.map((e) => e.synced_at)).toEqual([null, 99]);
  });

  it('changes nothing for a sheet without rows, and survives a failing one', async () => {
    const db = seed();
    await expect(run(db, { old: [HEADERS], new: new Error('HTTP 403') })).rejects.toThrow('Nothing was imported');
    expect(db.root.admin.cwl_stats).toEqual(seed().root.admin.cwl_stats);
    const result = await run(db, { old: [HEADERS, ['A', '#P2L']], new: new Error('HTTP 403') });
    expect(result.message).toContain('2026_7: HTTP 403');
  });

  it('imports only sheets that were never imported', async () => {
    const db = seed();
    await run(db, { old: [HEADERS, ['Before', '#P2L', '15']], new: new Error('not ready') });
    const result = await run(db, { old: new Error('must not be read'), new: [HEADERS, ['Now', '#P2L', '16']] }, { period: 'new' });
    expect(result.message).toMatch(/from 1 of 1 sheets/);
    expect(Object.keys(db.root.admin_data.cwl_periods)).toHaveLength(2);
    const again = await run(db, { old: new Error('no'), new: new Error('no') }, { period: 'new' });
    expect(again.message).toMatch(/^No new sheets/);
  });

  it('rejects a bad or unknown period', async () => {
    await expect(run(seed(), {}, { period: '../x' })).rejects.toThrow('not a valid period');
    await expect(run(seed(), {}, { period: '2020_1' })).rejects.toThrow('no sheet for 2020_1');
  });
});
