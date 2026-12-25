// Clash API keys only work from one IP address, and every GitHub Actions run has
// a new one. Node port of scripts/coc_ip_rotation.py from the Laravel project:
// sign in to developer.clashofclans.com, reuse our key if it fits this IP, else
// replace it.
//
// The bots own other keys on the same account, and a key is only ever revoked when
// its name matches exactly. Machines that can be online together need a name each.
import { HttpError, logLine, sleep } from './util.js';

export const KEY_NAME = process.env.COC_KEY_NAME?.trim() || 'clash-site-engine';
const DEV_BASE = 'https://developer.clashofclans.com/api';
const MAX_KEYS = 10;

export function ipFromLoginToken(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    const ip = payload.limits[1].cidrs[0].split('/')[0];
    if (ip) return ip;
  } catch { /* reported below */ }
  throw new Error('Could not read this machine\'s IP from the Clash developer login.');
}

// Hides the value in GitHub Actions logs. Elsewhere it must not be printed.
export function maskSecret(value, env = process.env, write = (line) => process.stdout.write(line)) {
  if (value && env.GITHUB_ACTIONS === 'true') write(`::add-mask::${value}\n`);
}

const keyHasIp = (key, ips) => (key.cidrRanges || key.cidr_ranges || [])
  .some((cidr) => ips.includes(String(cidr).split('/')[0]));

function developerSession() {
  const cookies = new Map();
  return async (path, body, action) => {
    const response = await fetch(`${DEV_BASE}/${path}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(cookies.size && { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    response.headers.getSetCookie().forEach((line) => {
      const pair = line.split(';')[0];
      const cut = pair.indexOf('=');
      if (cut > 0) cookies.set(pair.slice(0, cut).trim(), pair.slice(cut + 1).trim());
    });
    // Error bodies are left out of messages: they can contain a key.
    if (response.status === 403) throw new HttpError(`${action} was rejected. Check COC_EMAIL and COC_PASSWORD.`, 403);
    if (!response.ok) throw new HttpError(`${action} failed: HTTP ${response.status}`, response.status);
    const data = await response.json().catch(() => ({}));
    if (data?.error && !['null', 'none'].includes(String(data.error).toLowerCase())) throw new Error(`${action} failed.`);
    return data || {};
  };
}

async function publicIpv4() {
  try {
    const response = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(10000) });
    const ip = (await response.text()).trim();
    return response.ok && /^\d+(\.\d+){3}$/.test(ip) ? ip : null;
  } catch {
    return null;
  }
}

const createdKey = (body) => [body.key, body.key?.key, body.created?.key, body.created]
  .find((v) => typeof v === 'string' && v) || null;

export async function getClashToken({ env = process.env, log = logLine, wait = sleep } = {}) {
  // A ready-made key for this machine, for running a job by hand.
  if (env.COC_TOKEN) return env.COC_TOKEN;
  const email = env.COC_EMAIL?.trim();
  const password = env.COC_PASSWORD;
  if (!email || !password) throw new Error('The secrets COC_EMAIL and COC_PASSWORD are missing.');

  const call = developerSession();
  const login = await call('login', { email, password }, 'Clash developer login');
  if (!login.temporaryAPIToken) throw new Error('Clash developer login returned no token.');
  maskSecret(login.temporaryAPIToken, env);
  const loginIp = ipFromLoginToken(login.temporaryAPIToken);
  const ips = [...new Set([loginIp, await publicIpv4()].filter(Boolean))];

  const list = async () => Object.values((await call('apikey/list', {}, 'Listing Clash API keys')).keys || {});
  const keys = await list();
  const ours = keys.filter((k) => k?.name === KEY_NAME);
  const use = (token) => { maskSecret(token, env); return token; };

  const fitting = ours.find((k) => k.key && keyHasIp(k, ips));
  if (fitting) {
    log(`Reusing the ${KEY_NAME} key.`);
    return use(fitting.key);
  }

  for (const key of ours) {
    if (key.id) await call('apikey/revoke', { id: String(key.id) }, `Revoking the old ${KEY_NAME} key`);
  }
  if (keys.length - ours.length >= MAX_KEYS) {
    throw new Error(`The Clash developer account already has ${MAX_KEYS} other keys. Delete an unused one at developer.clashofclans.com.`);
  }

  const created = createdKey(await call('apikey/create', {
    name: KEY_NAME,
    description: `Krazy Canucks site jobs @ ${new Date().toISOString()}`,
    cidrRanges: ips,
    scopes: ['clash'],
  }, 'Creating a Clash API key'));
  if (created) maskSecret(created, env);
  await wait(2000); // new keys need a moment before they work
  const listed = (await list()).find((k) => k?.name === KEY_NAME && k.key && keyHasIp(k, ips));
  if (!listed && !created) throw new Error('Creating a Clash API key returned no key.');
  log(`Created a new ${KEY_NAME} key for this machine.`);
  return use(listed?.key || created);
}
