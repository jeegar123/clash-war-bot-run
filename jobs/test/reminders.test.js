import { describe, expect, it, vi } from 'vitest';
import { pushSender } from '../lib/push.js';
import { fetchJson } from '../lib/util.js';
import { LOOK_EVERY, REMINDERS, noteFor, readWar, remindersWatch, timeLeft } from '../reminders.js';
import { memoryDb } from './memoryDb.js';

const HOUR = 3600000;
const MINUTE = 60000;
const START = Date.UTC(2027, 0, 3, 16, 30);
const END = START + 24 * HOUR;
const US = '#CC2222';
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '');
const fails = (status) => async () => { throw Object.assign(new Error('no'), { status }); };
const member = (tag, used = 0) => ({ tag, name: `N${tag.slice(1)}`, attacks: Array(used).fill({ stars: 3 }) });
const war = (members, more = {}) => ({
  state: 'inWar', startTime: stamp(START), endTime: stamp(END), attacksPerMember: 2,
  clan: { tag: '#CC8888', name: 'Them', members: [member('#P8')] }, opponent: { tag: US, name: 'Us', members }, ...more,
});
const phone = (tags, more = {}) => ({
  players: Object.fromEntries(tags.map((t) => [t.replace('#', '_'), true])), start: true, attack: true, seen: START, ...more,
});

function setUp({ phones = { p1: phone(['#P2']) }, answer = () => war([member('#P2')]), cwlWars = new Map(), sent, clans = [{ id: 1, name: 'Us', tag: US, is_active: true }] } = {}) {
  const db = memoryDb({ admin: { clans }, admin_data: { reminders: { phones, ...(sent && { sent }) } } });
  const clock = { now: START - 30 * HOUR };
  const clash = { war: vi.fn(async (tag) => answer(tag)), cwlWar: vi.fn(async (tag) => answer(tag)), clan: vi.fn(async () => ({})) };
  const notes = [];
  const send = vi.fn(async (id, note, seconds) => { notes.push([id, note.title, note.body, seconds]); return true; });
  const look = remindersWatch({ db, getClash: async () => clash, send, cwlWars, now: () => clock.now });
  /** Looks every 30 seconds like listen.js, until `to`. Returns what was sent, with the time. */
  const run = async (to) => {
    const out = [];
    for (; clock.now <= to; clock.now += 30000) {
      const before = notes.length;
      await look().catch(() => {});
      notes.slice(before).forEach((n) => out.push([clock.now, ...n]));
    }
    return out;
  };
  return { db, clock, clash, send, look, run, notes, sent: () => db.root.admin_data.reminders.sent ?? {} };
}

describe('war reminders', () => {
  it('reminds at the start and 3 hours before the end, once each, within a minute', async () => {
    const t = setUp();
    const out = await t.run(END + HOUR);
    expect(out.map(([, ...rest]) => rest.slice(0, 3))).toEqual([
      ['p1', 'NP2, your war has started', 'Us: you have 2 attacks.'],
      ['p1', 'NP2, you have 2 attacks left', 'Us: the war ends in 3 hours.'],
    ]);
    expect(out[0][0] - START).toBeLessThan(MINUTE);
    expect(out[1][0] - (END - 3 * HOUR)).toBeLessThan(MINUTE);
    expect(Object.keys(t.sent())).toEqual([`_CC2222_${START}_start`, `_CC2222_${START}_attack`]);
  });

  it('looks at the attacks again right before it sends', async () => {
    let used = 0;
    const t = setUp({ answer: () => war([member('#P2', used)]) });
    await t.run(END - 3 * HOUR - MINUTE);
    used = 1;
    expect((await t.run(END)).map((n) => n[2])).toEqual(['NP2, you have 1 attack left']);
  });

  it('leaves somebody alone who has used every attack', async () => {
    const t = setUp({ answer: () => war([member('#P2', 2)]) });
    await t.run(END);
    expect(t.notes).toEqual([]);
    expect(Object.keys(t.sent())).toHaveLength(2);
  });

  it('only reaches players of the lineup, and only for what is switched on', async () => {
    const t = setUp({
      phones: { p1: phone(['#P2', '#P3', '#P9']), p2: phone(['#P2'], { start: false }), p3: phone(['#P2'], { attack: false }), p4: phone(['#P8']), p5: { seen: START } },
      answer: () => war([member('#P2'), member('#P3', 1)]),
    });
    await t.run(START + HOUR);
    expect(t.notes.map(([id, title]) => [id, title])).toEqual([['p1', 'NP2, your war has started'], ['p1', 'NP3, your war has started'], ['p3', 'NP2, your war has started']]);
    t.notes.length = 0;
    await t.run(END);
    expect(t.notes.map(([id]) => id)).toEqual(['p1', 'p1', 'p2']);
  });

  it('takes CWL wars from the CWL job, with one attack, and never sends twice for the same war', async () => {
    const cwlWars = new Map([['_CC2222', {
      _W1: { state: 'preparation', start: START, end: END, clan: { tag: US }, opponent: { tag: '#CC8888' } },
      _W2: { state: 'preparation', start: START, end: END, clan: { tag: '#CC9999' }, opponent: { tag: '#CC8888' } },
      _W0: { state: 'warEnded', start: START - 24 * HOUR, end: START, clan: { tag: US }, opponent: { tag: '#CC9999' } },
    }]]);
    const t = setUp({ cwlWars, answer: () => war([member('#P2')]) }); // the game also gives it as the regular war
    await t.run(END);
    expect(t.notes.map((n) => n.slice(1, 3))).toEqual([
      ['NP2, your CWL war has started', 'Us: you have 1 attack.'], ['NP2, you have 1 attack left', 'Us: the CWL war ends in 3 hours.']]);
    expect(new Set(t.clash.cwlWar.mock.calls.flat())).toEqual(new Set(['#W1']));
  });

  it('asks the game nothing while nobody wants reminders', async () => {
    const t = setUp({ phones: null });
    await t.run(START - 29 * HOUR);
    expect(t.clash.war).not.toHaveBeenCalled();
    expect(t.db.writes).toEqual([]);
  });

  it('reads the wars every 5 minutes', async () => {
    const t = setUp();
    await t.look();
    t.clock.now += LOOK_EVERY - 1;
    await t.look();
    expect(t.clash.war).toHaveBeenCalledTimes(1);
    t.clock.now += 1;
    await t.look();
    expect(t.clash.war).toHaveBeenCalledTimes(2);
  });

  it('after a time offline sends late while it helps, with the time that is left', async () => {
    const late = setUp();
    late.clock.now = END - 80 * MINUTE;
    await late.look();
    expect(late.notes).toEqual([['p1', 'NP2, you have 2 attacks left', 'Us: the war ends in 1 hour 20 minutes.', 80 * 60]]);
    for (const at of [END - 10 * MINUTE, START + 4 * HOUR]) {
      const t = setUp();
      t.clock.now = at;
      await t.look();
      expect(t.notes).toEqual([]);
    }
  });

  it('does not send again after a restart', async () => {
    const t = setUp({ sent: { [`_CC2222_${START}_start`]: START } });
    t.clock.now = START + MINUTE;
    await t.look();
    expect(t.notes).toEqual([]);
  });

  it('forgets a phone that is gone, and tries the others again after a problem', async () => {
    const t = setUp({ phones: { p1: phone(['#P2']), p2: phone(['#P2']), p3: phone(['#P2']) } });
    let broken = true;
    t.send.mockImplementation(async (id, note) => {
      if (id === 'p2') return false;
      if (id === 'p3' && broken) throw new Error('busy');
      t.notes.push([id, note.title]);
      return true;
    });
    t.clock.now = START;
    await expect(t.look()).rejects.toThrow('busy');
    expect(Object.keys(await t.db.get(`${REMINDERS}/phones`))).toEqual(['p1', 'p3']);
    expect(t.sent()).toEqual({});
    broken = false;
    await t.run(START + 5 * MINUTE);
    expect(t.notes.map(([id]) => id)).toEqual(['p1', 'p3']);
    expect(Object.keys(t.sent())).toHaveLength(1);
  });

  it('gives up on a phone that never works', async () => {
    const t = setUp();
    t.send.mockImplementation(async () => { throw new Error('bad'); });
    await t.run(START + 3 * HOUR);
    expect(t.send).toHaveBeenCalledTimes(6);
    expect(Object.keys(t.sent())).toHaveLength(1);
  });

  it('sends to a phone that was switched on a moment ago, and not to one switched off', async () => {
    const t = setUp();
    await t.run(START - MINUTE);
    await t.db.update({ [`${REMINDERS}/phones/p1`]: null, [`${REMINDERS}/phones/new`]: phone(['#P2']) });
    await t.run(START + MINUTE);
    expect(t.notes.map(([id]) => id)).toEqual(['new']);
  });

  it('removes phones after 90 days and old marks after a week', async () => {
    const now = START - 30 * HOUR;
    const t = setUp({ phones: { old: phone(['#P2'], { seen: now - 91 * 24 * HOUR }), none: { players: {} }, ok: phone(['#P2'], { seen: now - 89 * 24 * HOUR }) }, sent: { x_1_start: now - 8 * 24 * HOUR, y_1_start: now } });
    await t.look();
    expect(Object.keys(await t.db.get(`${REMINDERS}/phones`))).toEqual(['ok']);
    expect(Object.keys(t.sent())).toEqual(['y_1_start']);
  });

  it('waits when a maintenance break moved the end', async () => {
    let end = END;
    const t = setUp({ answer: () => war([member('#P2')], { endTime: stamp(end) }) });
    await t.run(END - 3 * HOUR - MINUTE);
    t.notes.length = 0;
    end = END + 2 * HOUR;
    expect((await t.run(end)).map(([at]) => at)).toEqual([expect.closeTo(end - 3 * HOUR, -5)]);
  });

  it('copes with a private war log, and reports a key that does not work', async () => {
    const hidden = setUp({ answer: () => fails(403)() });
    await hidden.look();
    expect(hidden.clash.war).toHaveBeenCalledTimes(2);
    const key = setUp({ answer: () => fails(403)() });
    key.clash.clan.mockImplementation(fails(403));
    await expect(key.look()).rejects.toMatchObject({ status: 403 });
  });

  it('one clan that cannot be read does not stop the other', async () => {
    const clans = [{ id: 1, name: 'A', tag: '#CC9999', is_active: true }, { id: 2, name: 'Us', tag: US, is_active: true }];
    const t = setUp({ clans, answer: (tag) => (tag === US ? war([member('#P2')]) : fails(503)()) });
    await t.run(START + MINUTE);
    expect(t.notes).toHaveLength(1);
  });
});

describe('texts', () => {
  it('says how much time is left', () => {
    expect([180, 178.5, 121, 60, 62, 45, 1].map((m) => timeLeft(m * MINUTE))).toEqual(['3 hours', '3 hours', '2 hours', '1 hour', '1 hour', '45 minutes', '5 minutes']);
  });
  it('takes the place of the earlier one for the same player and war', () => {
    const one = readWar(war([member('#P2'), member('#P3')]), US, false);
    const tags = ['start', 'attack'].flatMap((kind) => one.players.map((p) => noteFor(kind, one, p, START).tag));
    expect(new Set(tags).size).toBe(2);
  });
  it('reads no war from an answer without one', () => {
    for (const raw of [null, { state: 'notInWar' }, war([], { startTime: undefined }), war([], { opponent: { tag: '#CC9999' } })]) expect(readWar(raw, US, false)).toBeNull();
  });
});

describe('pushSender', () => {
  const key = JSON.stringify({ client_email: 'a@b', private_key: 'k', project_id: 'proj' });
  const note = { title: 'T', body: 'B', tag: 'x' };
  const problem = (status, code) => Object.assign(new Error('refused'), { status, code });

  it('sends to one phone and signs in once', async () => {
    const request = vi.fn(async () => ({ name: 'm' }));
    const accessToken = vi.fn(async () => 'tok');
    const send = pushSender(key, { request, accessToken });
    expect(await send('fid1', note, 60.7)).toBe(true);
    await send('fid2', note, -5);
    expect(accessToken).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0];
    expect(url).toBe('https://fcm.googleapis.com/v1/projects/proj/messages:send');
    expect(options.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(options.body)).toEqual({ message: { fid: 'fid1', data: note, webpush: { headers: { TTL: '60', Urgency: 'high' } } } });
    expect(JSON.parse(request.mock.calls[1][1].body).message.webpush.headers.TTL).toBe('0');
  });
  it('tells a phone that is gone from a wrong setting', async () => {
    const answer = (err) => pushSender(key, { accessToken: async () => 't', request: async () => { throw err; } })('f', note, 1);
    expect(await answer(problem(404, 'UNREGISTERED'))).toBe(false);
    await expect(answer(problem(404))).rejects.toThrow('refused');
    await expect(answer(problem(403))).rejects.not.toHaveProperty('status');
  });
  it('reads the reason in Firebase’s answer', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: { message: 'gone', details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 }));
    await expect(fetchJson('https://x.example')).rejects.toMatchObject({ status: 404, code: 'UNREGISTERED' });
    vi.unstubAllGlobals();
  });
});
