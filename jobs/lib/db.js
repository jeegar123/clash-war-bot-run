// The database calls the jobs need, over Firebase's REST API with no packages.
// Tests use an in-memory object with the same methods.
//
// FIREBASE_SERVICE_ACCOUNT is optional, as in site_sync.py: with it every call
// is signed in, without it the database rules must allow the write.
import { getAccessToken, parseServiceAccount } from './googleAuth.js';
import { HttpError, fetchJson } from './util.js';

const SCOPES = ['https://www.googleapis.com/auth/firebase.database', 'https://www.googleapis.com/auth/userinfo.email'];

export async function openDb(env = process.env) {
  const url = new URL(env.FIREBASE_DATABASE_URL?.trim() || 'missing:');
  if (!/^https?:$/.test(url.protocol)) throw new Error('The secret FIREBASE_DATABASE_URL is missing.');
  const headers = { 'Content-Type': 'application/json' };
  if (env.FIREBASE_SERVICE_ACCOUNT?.trim()) {
    const account = parseServiceAccount(env.FIREBASE_SERVICE_ACCOUNT, 'FIREBASE_SERVICE_ACCOUNT');
    headers.Authorization = `Bearer ${await getAccessToken(account, SCOPES)}`;
  }
  const at = (path) => `${url.origin}/${path.split('/').map(encodeURIComponent).join('/')}.json${url.search}`;

  const get = (path) => fetchJson(at(path), { label: 'Reading the database', headers });
  return {
    get,
    // Multi-path update: { 'a/b': value, 'c/d': null }. All of it lands, or none.
    update: async (updates) => {
      await fetchJson(at(''), { label: 'Writing to the database', method: 'PATCH', headers, body: JSON.stringify(updates) });
    },
    // Creates path only if it is empty. Returns what is stored there afterwards.
    create: async (path, value) => {
      const empty = await fetch(at(path), { headers: { ...headers, 'X-Firebase-ETag': 'true' }, signal: AbortSignal.timeout(30000) });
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
  };
}
