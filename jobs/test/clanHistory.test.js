import { describe, expect, it } from 'vitest';
import { clanStays } from '../lib/clanHistory.js';

const day = (n) => Date.UTC(2026, 0, n);
const event = (type, tag, n) => ({ type, time: new Date(day(n)).toISOString(), clan: { name: `Clan ${tag}`, tag } });

describe('clanStays', () => {
  it('pairs joins with leaves, newest first', () => {
    expect(clanStays([event('join', '#B', 5), event('leave', '#A', 4), event('join', '#A', 1)], { tag: '#B', name: 'New name' })).toEqual([
      { clan: 'New name', tag: '#B', joined: day(5), left: null, current: true },
      { clan: 'Clan #A', tag: '#A', joined: day(1), left: day(4) },
    ]);
  });
  it('keeps moves of which only one side was recorded', () => {
    expect(clanStays([event('leave', '#A', 2), event('join', '#B', 3), event('join', '#C', 6)])).toEqual([
      { clan: 'Clan #C', tag: '#C', joined: day(6), left: null },
      { clan: 'Clan #B', tag: '#B', joined: day(3), left: null },
      { clan: 'Clan #A', tag: '#A', joined: null, left: day(2) },
    ]);
  });
  it('handles a join that is seen before the leave from the old clan', () => {
    const items = [event('join', '#A', 1), event('join', '#B', 5), event('leave', '#A', 6), event('join', '#A', 8), event('leave', '#B', 9)];
    expect(clanStays(items, { tag: '#A', name: 'A' })).toEqual([
      { clan: 'A', tag: '#A', joined: day(8), left: null, current: true },
      { clan: 'Clan #B', tag: '#B', joined: day(5), left: day(9) },
      { clan: 'Clan #A', tag: '#A', joined: day(1), left: day(6) },
    ]);
  });
  it('ignores repeated and broken events, and always lists the clan of today', () => {
    const twice = [event('join', '#A', 1), event('join', '#A', 2), event('leave', '#A', 3), event('leave', '#A', 4), { type: 'join' }, null];
    expect(clanStays(twice)).toEqual([{ clan: 'Clan #A', tag: '#A', joined: day(1), left: day(3) }]);
    expect(clanStays(null, { tag: '#A', name: 'A' })).toEqual([{ clan: 'A', tag: '#A', joined: null, left: null, current: true }]);
    expect(clanStays([])).toEqual([]);
  });
  it('reads times without a zone as UTC', () => {
    expect(clanStays([{ ...event('join', '#A', 1), time: '2026-01-01T00:00:00' }])[0].joined).toBe(day(1));
  });
});
