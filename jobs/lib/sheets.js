// Google Sheets client, read-only.
import { getAccessToken, parseServiceAccount } from './googleAuth.js';
import { fetchJson } from './util.js';

const API = 'https://sheets.googleapis.com/v4/spreadsheets';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const quoteTitle = (title) => `'${title.replace(/'/g, "''")}'`;

export async function sheetsClient(env = process.env, options = {}) {
  const account = parseServiceAccount(env.GOOGLE_SHEETS_SERVICE_ACCOUNT, 'GOOGLE_SHEETS_SERVICE_ACCOUNT');
  const token = await getAccessToken(account, [SCOPE], options);
  const get = (path, label) => fetchJson(`${API}/${path}`, {
    label, baseDelay: 5000, ...options, headers: { Authorization: `Bearer ${token}` },
  });
  return {
    // [{ sheetId, title }]
    async tabs(id) {
      const body = await get(`${id}?fields=sheets.properties(sheetId,title)`, 'Opening the spreadsheet');
      return (body.sheets || []).map((s) => s.properties);
    },
    // Cell values for each range, in the order given.
    async values(id, ranges) {
      const query = ranges.map((r) => `ranges=${encodeURIComponent(r)}`).join('&');
      const body = await get(`${id}/values:batchGet?${query}`, 'Reading the spreadsheet');
      return ranges.map((_, i) => body.valueRanges?.[i]?.values || []);
    },
    range: (title, columns) => quoteTitle(title) + (columns ? `!${columns}` : ''),
  };
}
