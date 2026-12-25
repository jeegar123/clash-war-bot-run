import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../lib/db.js';
import { QUEUE, createRunner, readRequest } from '../lib/runner.js';
import { memoryDb } from './memoryDb.js';

const tick = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const ask = (db, id, job, inputs = {}, at = Date.now()) => db.update({ [`${QUEUE}/${id}`]: { job, inputs, at } });

function setup() {
  const db = memoryDb();
  const started = [];
  const finish = {};
  const job = (name) => ({ inputs }) => new Promise((resolve, reject) => {
    started.push([name, inputs]);
    finish[name] = (err) => (err ? reject(err) : resolve({ message: 'ok', done: 1, total: 1 }));
  });
  const onFailed = vi.fn();
  const jobs = Object.fromEntries(['refresh-clans', 'sync-sheets', 'add-player', 'player-live'].map((n) => [n, job(n)]));
  return { db, started, finish, onFailed, runner: createRunner({ db, jobs, onFailed, log: () => {} }) };
}

describe('runner', () => {
  it('runs changes one after another, and lookups at once', async () => {
    const { db, started, finish, runner } = setup();
    await ask(db, 'a', 'refresh-clans');
    await ask(db, 'b', 'sync-sheets', { period: '2026_6' });
    await ask(db, 'c', 'player-live', { tag: '#P2L' });
    await runner.drain();
    await tick();
    expect(await db.get(QUEUE)).toEqual({});
    expect(started).toEqual([['refresh-clans', {}], ['player-live', { tag: '#P2L' }]]);
    expect((await db.get('admin_data/jobs/sync-sheets')).status).toBe('queued');
    finish['refresh-clans']();
    await tick();
    expect(started[2]).toEqual(['sync-sheets', { period: '2026_6' }]);
    expect((await db.get('admin_data/jobs/refresh-clans')).status).toBe('completed');
  });

  it('runs a double click once', async () => {
    const { db, started, finish, runner } = setup();
    await ask(db, 'a', 'refresh-clans');
    await ask(db, 'b', 'refresh-clans');
    await runner.drain();
    finish['refresh-clans']();
    await tick();
    expect(started).toHaveLength(1);
  });

  it('drops old and invalid requests', async () => {
    const { db, started, runner } = setup();
    await ask(db, 'a', 'refresh-clans', {}, Date.now() - 61000);
    await db.update({ [`${QUEUE}/b`]: { job: 'refresh-clans' }, [`${QUEUE}/c`]: 'x' });
    await runner.drain();
    expect(started).toHaveLength(0);
    for (const bad of [null, { job: 'constructor' }, { job: 'add-player', inputs: { tag: '#P2L', clan_id: '../x' } }, { job: 'player-live' }, { job: 'sync-sheets', inputs: { period: '1; id' } }]) {
      expect(readRequest(bad)).toBeNull();
    }
  });

  it('goes on after a failed job, and finishes the running one before it closes', async () => {
    const { db, started, finish, onFailed, runner } = setup();
    await ask(db, 'a', 'refresh-clans');
    await runner.drain();
    await tick();
    finish['refresh-clans'](new Error('no'));
    await tick();
    expect(onFailed).toHaveBeenCalledWith('refresh-clans');
    await ask(db, 'b', 'add-player', { tag: '#P2L', clan_id: 2 });
    await runner.drain();
    await tick();
    const closed = vi.fn();
    const closing = runner.close().then(closed);
    await ask(db, 'c', 'refresh-clans');
    await runner.drain();
    expect(closed).not.toHaveBeenCalled();
    finish['add-player']();
    await closing;
    expect(started).toHaveLength(2);
  });
});

describe('db.take and db.follow', () => {
  let server;
  afterEach(() => server?.close());
  const serve = async (handler) => {
    server = createServer(handler);
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    return openDb({ FIREBASE_DATABASE_URL: `http://127.0.0.1:${server.address().port}/?ns=x` });
  };

  it('saves without getting everything sent back', async () => {
    let url;
    const db = await serve((req, res) => { url = req.url; res.writeHead(204).end(); });
    await db.update({ 'a/b': 1 });
    expect(url).toBe('/.json?ns=x&print=silent');
  });

  it('takes a value only once', async () => {
    let value = '{"job":"x"}';
    let race = false;
    const db = await serve((req, res) => {
      if (req.method === 'GET') return res.setHeader('ETag', 'e1').end(value);
      if (race || req.headers['if-match'] !== 'e1') return res.writeHead(412).end('null');
      value = 'null';
      return res.end('null');
    });
    race = true;
    expect(await db.take('q/a')).toBeNull();
    race = false;
    expect(await db.take('q/a')).toEqual({ job: 'x' });
    expect(await db.take('q/a')).toBeNull();
  });

  it('reports changes, even when they arrive in pieces, and ends with the sign-in', async () => {
    const db = await serve((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: put\ndata: {}\n\neve');
      setTimeout(() => res.write('nt: patch\ndata: {}\n\nevent: keep-alive\ndata: null\n\n'), 20);
      setTimeout(() => res.write('event: auth_revoked\ndata: x\n\n'), 40);
    });
    const onChange = vi.fn();
    await db.follow('q', onChange, new AbortController().signal);
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
