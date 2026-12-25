// Clash of Clans API client.
import { fetchJson } from './util.js';

const API = 'https://api.clashofclans.com/v1';

export function clashClient(token, options = {}) {
  const get = (path, label) => fetchJson(`${API}/${path}`, {
    label,
    // A key made seconds ago can answer 403 for a moment.
    retryOn: [403],
    ...options,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  return {
    clan: (tag) => get(`clans/${encodeURIComponent(tag)}`, `Clan ${tag}`),
    async player(tag) {
      const player = await get(`players/${encodeURIComponent(tag)}`, `Player ${tag}`);
      if (player?.tag !== tag || !player.name) throw new Error(`Player ${tag}: unexpected answer from the Clash API`);
      return player;
    },
  };
}
