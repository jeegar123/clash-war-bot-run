// Clans a player joined and left. The Clash API has no such list; ClashKing records it
// by watching clans (public API, no login), so older or unwatched moves can be missing.
import { fetchJson } from './util.js';

const API = 'https://api.clashk.ing/v2/player';
const LIMIT = 500;

function time(raw) {
  const text = String(raw ?? '');
  const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(text) ? text : `${text}Z`);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Join and leave events -> stays, newest first: [{ clan, tag, joined, left, current }].
 * `joined` or `left` is null when that side was not recorded. `now` is the player's clan today.
 */
export function clanStays(items, now = null) {
  const events = (items || [])
    .map((e) => ({ type: e?.type, clan: e?.clan?.name || null, tag: e?.clan?.tag, at: time(e?.time) }))
    .filter((e) => e.tag && e.at && (e.type === 'join' || e.type === 'leave'))
    .sort((a, b) => a.at - b.at);
  // Clans are watched one by one, so the join to a new clan is often seen just
  // before the leave from the old one. A leave therefore closes the stay in its own clan.
  const stays = [];
  const openIn = (tag) => stays.findLast((s) => s.tag === tag && s.joined && !s.left);
  events.forEach(({ type, clan, tag, at }) => {
    const last = stays.at(-1);
    if (type === 'join') {
      if (last?.tag !== tag || last.left) stays.push({ clan, tag, joined: at, left: null }); // else seen twice
      return;
    }
    const open = openIn(tag);
    if (open) open.left = at;
    else if (last?.tag !== tag) stays.push({ clan, tag, joined: null, left: at });
  });
  if (now?.tag) {
    const name = now.name ?? null;
    let today = openIn(now.tag);
    if (!today || stays.slice(stays.indexOf(today) + 1).some((s) => !s.left)) {
      today = { clan: name, tag: now.tag, joined: null, left: null };
      stays.push(today);
    }
    Object.assign(today, { clan: name, current: true });
  }
  stays.sort((a, b) => Boolean(a.current) - Boolean(b.current) || (a.joined ?? a.left ?? 0) - (b.joined ?? b.left ?? 0));
  return stays.reverse();
}

/** The raw join and leave events of one player. */
export async function clanEvents(tag, options = {}) {
  const data = await fetchJson(`${API}/${encodeURIComponent(tag)}/join-leave?limit=${LIMIT}`, { label: 'Clan history', attempts: 2, ...options });
  return data?.items ?? [];
}
