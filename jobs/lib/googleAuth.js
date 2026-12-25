// Google service account -> short-lived access token, using only node:crypto.
import { createSign } from 'node:crypto';
import { fetchJson } from './util.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const b64url = (value) => Buffer.from(value).toString('base64url');

export function parseServiceAccount(raw, name) {
  if (!raw?.trim()) throw new Error(`The secret ${name} is missing.`);
  let account;
  try {
    account = JSON.parse(raw);
  } catch {
    account = null; // never echo the value
  }
  if (!account?.client_email || !account?.private_key) {
    throw new Error(`The secret ${name} is not a service account JSON key.`);
  }
  return account;
}

export function buildAssertion(account, scopes, nowSeconds = Math.floor(Date.now() / 1000)) {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: account.private_key_id }));
  const claims = b64url(JSON.stringify({
    iss: account.client_email, scope: scopes.join(' '), aud: TOKEN_URL, iat: nowSeconds, exp: nowSeconds + 3600,
  }));
  const signature = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(account.private_key, 'base64url');
  return `${head}.${claims}.${signature}`;
}

export async function getAccessToken(account, scopes, options = {}) {
  const body = await fetchJson(TOKEN_URL, {
    label: 'Google sign-in',
    ...options,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: buildAssertion(account, scopes),
    }).toString(),
  });
  if (!body.access_token) throw new Error('Google sign-in returned no access token.');
  return body.access_token;
}
