// The database calls the jobs need, over Firebase's REST API with no packages.
// Tests use an in-memory object with the same methods.
//
// FIREBASE_SERVICE_ACCOUNT is optional, as in site_sync.py: with it every call
// is signed in, without it the database rules must allow the write.
import { getAccessToken, parseServiceAccount } from './googleAuth.js';
import { HttpError, fetchJson } from './util.js';

const SCOPES = ['https://www.googleapis.com/auth/firebase.database', 'https://www.googleapis.com/auth/userinfo.email'];

// Google's tokens last an hour. A runner stays online longer than that.
const TOKEN_MS = 45 * 60 * 1000;

export async function openDb(env = process.env) {
  const url = new URL(env.FIREBASE_DATABASE_URL?.trim() || 'missing:');
  if (!/^https?:$/.test(url.protocol)) throw new Error('The secret FIREBASE_DATABASE_URL is missing.');
  const account = env.FIREBASE_SERVICE_ACCOUNT?.trim()
    ? parseServiceAccount(env.FIREBASE_SERVICE_ACCOUNT, 'FIREBASE_SERVICE_ACCOUNT') : null;
  const headers = { 'Content-Type': 'application/json' };
  let signedAt = -Infinity;
  const signed = async () => {
    if (account && Date.now() - signedAt > TOKEN_MS) {
      headers.Authorization = `Bearer ${await getAccessToken(account, SCOPES)}`;
      signedAt = Date.now();
    }
    return headers;
  };
  await signed(); // a bad key shows up here, not halfway through a job
  const at = (path) => `${url.origin}/${path.split('/').map(encodeURIComponent).join('/')}.json${url.search}`;

  const get = async (path) => fetchJson(at(path), { label: 'Reading the database', headers: await signed() });
  return {
    get,
    // Multi-path update: { 'a/b': value, 'c/d': null }. All of it lands, or none.
    // Without print=silent Firebase sends everything back, which counts as download.
    update: async (updates) => {
      await fetchJson(`${at('')}${url.search ? '&' : '?'}print=silent`, { label: 'Writing to the database', method: 'PATCH', headers: await signed(), body: JSON.stringify(updates) });
    },
    // Creates path only if it is empty. Returns what is stored there afterwards.
    create: async (path, value) => {
      const empty = await fetch(at(path), { headers: { ...await signed(), 'X-Firebase-ETag': 'true' }, signal: AbortSignal.timeout(30000) });
      if (!empty.ok) throw new HttpError(`Reading the database failed: HTTP ${empty.status}`, empty.status);
      const current = await empty.json();
      if (current !== null) return current;
      try {
        return await fetchJson(at(path), {
          label: 'Writing to the database', method: 'PUT', body: JSON.stringify(value),
          headers: { ...headers, 'if-match': empty.headers.get('etag') },
        });
      } catch (err) {
        if (err.status !== 412) throw err; // 412: somebody else got there first
        return get(path);
      }
    },
    // Reads path and deletes it in one step. Null if it was empty or somebody else got there first.
    take: async (path) => {
      const found = await fetch(at(path), { headers: { ...await signed(), 'X-Firebase-ETag': 'true' }, signal: AbortSignal.timeout(30000) });
      if (!found.ok) throw new HttpError(`Reading the database failed: HTTP ${found.status}`, found.status);
      const value = await found.json();
      if (value === null) return null;
      const gone = await fetch(at(path), {
        method: 'DELETE', headers: { ...headers, 'if-match': found.headers.get('etag') }, signal: AbortSignal.timeout(30000),
      });
      if (gone.status === 412) return null;
      if (!gone.ok) throw new HttpError(`Writing to the database failed: HTTP ${gone.status}`, gone.status);
      return value;
    },
    // Calls onChange() now and after every change below path. Ends when the connection does.
    follow: async (path, onChange, signal) => {
      let url = at(path);
      const quiet = new AbortController();
      let timer;
      // Firebase sends a sign of life every 30 seconds.
      const alive = () => { clearTimeout(timer); timer = setTimeout(() => quiet.abort(), 90000); };
      const open = async () => fetch(url, {
        headers: { ...await signed(), Accept: 'text/event-stream' }, redirect: 'manual', signal: AbortSignal.any([signal, quiet.signal]),
      });
      alive();
      try {
        let response = await open();
        // Firebase may name another server. fetch would drop the sign-in on the way there.
        for (let hops = 0; hops < 3 && response.status >= 300 && response.status < 400; hops++) {
          const next = new URL(response.headers.get('location'), url);
          if (next.protocol !== 'https:' || !/\.(firebaseio\.com|firebasedatabase\.app)$/.test(next.hostname)) break;
          url = next.href;
          response = await open();
        }
        if (!response.ok) throw new HttpError(`Following the database failed: HTTP ${response.status}`, response.status);
        const text = response.body.pipeThrough(new TextDecoderStream());
        let rest = '';
        for await (const chunk of text) {
          alive();
          const lines = (rest + chunk).split('\n');
          rest = lines.pop();
          for (const line of lines) {
            const event = line.startsWith('event:') && line.slice(6).trim();
            if (event === 'put' || event === 'patch') onChange();
            if (event === 'cancel' || event === 'auth_revoked') return;
          }
        }
      } finally {
        clearTimeout(timer);
        quiet.abort();
      }
    },
  };
}
