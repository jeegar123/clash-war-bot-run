import { describe, expect, it, vi } from 'vitest';
import { nextUpdate, playersLive, sharing } from '../players-live.js';
import { memoryDb } from './memoryDb.js';

const db = () => memoryDb({ admin: { clans: { 1: { id: 1, tag: '#CC2222', name: 'A', is_active: true }, 2: { id: 2, tag: '#CC8888', name: 'B', is_active: true } } } });
const clans = { '#CC2222': ['#P2', '#Q8'], '#CC8888': ['#Q8', '#Q9'] };
const clash = { clan: vi.fn(async (tag) => ({ memberList: clans[tag].map((t) => ({ tag: t })) })) };
const quiet = { progress: async () => {}, catalog: async () => ({}) };

describe('playersLive', () => {
  it('looks up every member once, and goes on when one fails', async () => {
    const lookup = vi.fn(async ({ inputs }) => { if (inputs.tag === '#P2') throw new Error('no'); });
    const result = await playersLive({ db: db(), clash, lookup, ...quiet });
    expect(lookup.mock.calls.map(([c]) => c.inputs.tag).sort()).toEqual(['#P2', '#Q8', '#Q9']);
    expect(lookup.mock.calls[0][0].others).toBe(false);
    expect(result).toMatchObject({ message: 'Updated 2 of 3 clan players.', done: 2 });
  });
  it('stops early when the runner ends, and fails when nothing worked', async () => {
    const lookup = vi.fn();
    expect(await playersLive({ db: db(), clash, lookup, ...quiet, stopped: () => true })).toMatchObject({ done: 0, partial: true });
    expect(lookup).not.toHaveBeenCalled();
    const broken = async () => { throw new Error('no'); };
    await expect(playersLive({ db: db(), clash, lookup: broken, ...quiet })).rejects.toThrow('No player');
    await expect(playersLive({ db: db(), clash: { clan: async () => { throw new Error('x'); } }, lookup, ...quiet })).rejects.toThrow('No clan');
  });
  it('is due after an hour, at once when cut off, and soon when the runner died', () => {
    const at = 1e12;
    expect(nextUpdate(null)).toBe(0);
    expect(nextUpdate({ status: 'completed', partial: false, updated_at: at })).toBe(at + 3600000);
    expect(nextUpdate({ status: 'completed', partial: true, updated_at: at })).toBe(0);
    expect(nextUpdate({ status: 'running', updated_at: at })).toBe(at + 900000);
  });
  it('asks for a shared clan once', async () => {
    const clan = vi.fn(async () => 1);
    const api = sharing({ clan });
    await Promise.all([api.clan('#A'), api.clan('#A'), api.clan('#B')]);
    expect(clan).toHaveBeenCalledTimes(2);
  });
});
