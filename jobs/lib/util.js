// Small helpers shared by the server jobs. No dependencies.

// Same result as tagToKey in src/admin/adminData.js.
export const tagToKey = (tag) => (tag || '').replace(/[#.[\]$/]/g, '_');

// '#abc' / 'ABC' -> '#ABC'. Clash tags have no letter O, so O means zero.
// Returns null when the text cannot be a tag.
export function normalizeTag(value) {
  const tag = `#${String(value ?? '').trim().replace(/^#+/, '').toUpperCase().replace(/O/g, '0')}`;
  return /^#[0289PYLQGRJCUV]{3,14}$/.test(tag) ? tag : null;
}

export const periodKey = ({ year, month, occurrence = 1 }) =>
  occurrence > 1 ? `${year}_${month}_${occurrence}` : `${year}_${month}`;

export const PERIOD_RE = /^20\d{2}_(?:[1-9]|1[0-2])(?:_(?:[2-9]|[1-9]\d))?$/;

// Firebase returns nodes with number keys as arrays with holes, or as objects.
export const toList = (node) => Object.values(node || {}).filter((v) => v !== null && v !== undefined);

export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// Runs fn over items, at most `limit` at a time. fn handles its own expected
// errors; anything it throws stops the run.
export async function mapLimit(items, limit, fn) {
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && next < items.length) {
      const index = next++;
      try {
        await fn(items[index], index);
      } catch (err) {
        stopped = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// GET/POST JSON. Retries 429, 5xx, timeouts and network errors with growing
// waits. `label` is used in errors instead of the URL.
export async function fetchJson(url, {
  label = 'Request', attempts = 5, baseDelay = 1000, timeout = 30000, wait = sleep, retryOn = [], ...init
} = {}) {
  for (let attempt = 1; ; attempt++) {
    let response;
    let error;
    let retryAfter = 0;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
      if (response.status === 204) return null;
      if (response.ok) return await response.json();
    } catch (err) {
      error = new HttpError(`${label} failed: ${err.name === 'TimeoutError' ? 'timed out' : 'no usable answer'}`, 0);
    }
    if (!error) {
      const { status } = response;
      const body = await response.json().catch(() => null);
      const detail = body?.message || body?.error?.message || body?.reason || '';
      error = new HttpError(`${label} failed: HTTP ${status}${detail ? ` (${String(detail).slice(0, 200)})` : ''}`, status);
      error.code = [body?.error?.details].flat().find((d) => d?.errorCode)?.errorCode; // Firebase Messaging says why here
      if (status !== 429 && status < 500 && !retryOn.includes(status)) throw error;
      retryAfter = Math.min(Number(response.headers.get('retry-after')) || 0, 60);
    }
    if (attempt >= attempts) throw error;
    await wait(Math.max(retryAfter * 1000, baseDelay * 2 ** (attempt - 1) + Math.random() * 250));
  }
}

// This repo's Actions logs are public. Details go to the admin page; the log only
// gets this version, without tags, links, sheet ids or quoted names.
export const redact = (text) => String(text)
  .replace(/[\r\n]+/g, ' ')
  .replace(/https?:\/\/\S+/g, '<link>')
  .replace(/#[0289PYLQGRJCUVO]{3,}/gi, '<tag>')
  .replace(/"[^"]*"/g, '"…"')
  .replace(/[\w-]{25,}/g, '<id>');

// The prefix keeps outside text from passing for an Actions command ("::...").
export const logLine = (text) => console.log(`- ${redact(text)}`);
