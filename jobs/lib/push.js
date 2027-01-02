// Sends phone notifications through Firebase Cloud Messaging, with the same key as the database.
import { getAccessToken, parseServiceAccount } from './googleAuth.js';
import { fetchJson } from './util.js';

const SCOPES = ['https://www.googleapis.com/auth/firebase.messaging'];
const TOKEN_MS = 45 * 60 * 1000; // Google's tokens last an hour

/**
 * Returns send(phone, note, seconds). note: { title, body, tag }, all text. A later note with the
 * same tag takes the place of the earlier one on the phone. seconds: how long it is worth
 * delivering to a phone that is off now.
 * Resolves to false when that phone no longer takes messages, throws for anything else.
 */
export function pushSender(rawAccount, { request = fetchJson, accessToken = getAccessToken, now = Date.now } = {}) {
  const account = parseServiceAccount(rawAccount, 'FIREBASE_SERVICE_ACCOUNT');
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`;
  let token = null;
  let signedAt = -Infinity;

  return async (phone, note, seconds) => {
    const message = {
      fid: phone,
      data: note,
      webpush: { headers: { TTL: String(Math.max(0, Math.floor(seconds))), Urgency: 'high' } },
    };
    try {
      if (now() - signedAt > TOKEN_MS) {
        token = await accessToken(account, SCOPES);
        signedAt = now();
      }
      await request(url, {
        label: 'Sending a reminder', method: 'POST', attempts: 3,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message }),
      });
      return true;
    } catch (err) {
      if (err.status === 401) signedAt = -Infinity; // sign in again next time
      // A 404 alone could also be a wrong project, and that must not remove anybody.
      if (err.code === 'UNREGISTERED') return false;
      throw new Error(err.message); // without the status: listen.js reads a 403 as a refused Clash key
    }
  };
}
