import { createVerify, generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clashClient } from '../lib/clash.js';
import { KEY_NAME, getClashToken, maskSecret } from '../lib/clashToken.js';
import { buildAssertion, parseServiceAccount } from '../lib/googleAuth.js';
import { fetchJson, logLine, mapLimit, normalizeTag } from '../lib/util.js';

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('fetchJson', () => {
  const wait = () => vi.fn(async () => {});

  it('retries 429, 5xx and network errors, honouring Retry-After', async () => {
    const pause = wait();
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(json({}, 429, { 'retry-after': '7' }))
      .mockResolvedValueOnce(json({}, 503))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(json({ ok: 1 })));
    expect(await fetchJson('https://x', { wait: pause })).toEqual({ ok: 1 });
    expect(pause.mock.calls[0][0]).toBe(7000);
    expect(pause).toHaveBeenCalledTimes(3);
  });

  it('does not retry a 404 and gives up after the last attempt', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ reason: 'notFound' }, 404)));
    await expect(fetchJson('https://x', { label: 'Player', wait: wait() }))
      .rejects.toMatchObject({ status: 404, message: 'Player failed: HTTP 404 (notFound)' });
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.stubGlobal('fetch', vi.fn(async () => json({}, 500)));
    await expect(fetchJson('https://x', { attempts: 3, wait: wait() })).rejects.toMatchObject({ status: 500 });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

it('clashClient encodes the tag and rejects an answer about somebody else', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ tag: '#OTHER', name: 'x' })));
  await expect(clashClient('t').player('#P2L')).rejects.toThrow('unexpected answer');
  expect(fetch.mock.calls[0][0]).toBe('https://api.clashofclans.com/v1/players/%23P2L');
});

it('mapLimit never runs more than the limit', async () => {
  let running = 0;
  let peak = 0;
  await mapLimit(Array.from({ length: 20 }), 5, async () => {
    peak = Math.max(peak, ++running);
    await new Promise((r) => { setTimeout(r, 1); });
    running -= 1;
  });
  expect(peak).toBe(5);
});

it('normalizeTag', () => {
  expect(normalizeTag(' p2lo ')).toBe('#P2L0');
  expect(normalizeTag('##P2L')).toBe('#P2L');
  ['', '#', 'P2', '#ABC', '#P2L/x', null].forEach((bad) => expect(normalizeTag(bad)).toBeNull());
});

it('logLine cannot be used to send GitHub Actions commands', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  logLine('name\n::stop-commands::x');
  expect(log).toHaveBeenCalledWith('- name ::stop-commands::x');
});

describe('service account', () => {
  it('signs a valid assertion', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const [head, claims, signature] = buildAssertion({ client_email: 'a@b', private_key: pem }, ['s1', 's2'], 100).split('.');
    expect(createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(publicKey, signature, 'base64url')).toBe(true);
    expect(JSON.parse(Buffer.from(claims, 'base64url'))).toMatchObject({ iss: 'a@b', scope: 's1 s2', iat: 100, exp: 3700 });
  });
  it('never repeats a broken secret in the error', () => {
    expect(() => parseServiceAccount('hunter2', 'X')).toThrow(/^The secret X is not/);
  });
});

describe('getClashToken', () => {
  const login = `x.${Buffer.from(JSON.stringify({ limits: [{}, { cidrs: ['1.2.3.4/32'] }] })).toString('base64url')}.y`;
  const env = { COC_EMAIL: 'e', COC_PASSWORD: 'p' };
  const portal = (keys) => {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (url.includes('ipify')) return new Response('1.2.3.4');
      const path = url.split('/api/')[1];
      const body = JSON.parse(init.body);
      calls.push({ path, body, cookie: init.headers.Cookie });
      if (path === 'login') return json({ temporaryAPIToken: login }, 200, { 'set-cookie': 'session=abc; Path=/; HttpOnly' });
      if (path === 'apikey/list') return json({ keys });
      if (path === 'apikey/revoke') keys.splice(keys.findIndex((k) => k.id === body.id), 1);
      if (path === 'apikey/create') keys.push({ id: 'n', name: body.name, key: 'NEW', cidrRanges: body.cidrRanges });
      return json(path === 'apikey/create' ? { key: { key: 'NEW' } } : {});
    }));
    return calls;
  };
  const get = () => getClashToken({ env, log: () => {}, wait: async () => {} });

  it('reuses its own key when the IP fits', async () => {
    const calls = portal([{ id: 'a', name: KEY_NAME, key: 'MINE', cidrRanges: ['1.2.3.4/32'] }]);
    expect(await get()).toBe('MINE');
    expect(calls.map((c) => c.path)).toEqual(['login', 'apikey/list']);
    expect(calls[1].cookie).toBe('session=abc');
  });

  it('revokes only keys with exactly its own name', async () => {
    const others = ['clash-war-bot', 'clash-site-engine-2', 'Clash-Site-Engine', ' clash-site-engine', 'clash-laravel']
      .map((name, i) => ({ id: `o${i}`, name, key: `K${i}`, cidrRanges: ['1.2.3.4'] }));
    const calls = portal([...others, { id: 'mine', name: KEY_NAME, key: 'OLD', cidrRanges: ['9.9.9.9'] }]);
    expect(await get()).toBe('NEW');
    expect(calls.filter((c) => c.path === 'apikey/revoke').map((c) => c.body.id)).toEqual(['mine']);
  });

  it('stops rather than touch other keys when the account is full', async () => {
    const calls = portal(Array.from({ length: 10 }, (_, i) => ({ id: `${i}`, name: 'clash-war-bot', key: 'k' })));
    await expect(get()).rejects.toThrow('already has 10 other keys');
    expect(calls.some((c) => /revoke|create/.test(c.path))).toBe(false);
  });

  it('masks only inside GitHub Actions', () => {
    const write = vi.fn();
    maskSecret('s', {}, write);
    expect(write).not.toHaveBeenCalled();
    maskSecret('s', { GITHUB_ACTIONS: 'true' }, write);
    expect(write).toHaveBeenCalledWith('::add-mask::s\n');
  });
});
