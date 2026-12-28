// Clash of Clans API client.
import { fetchJson } from './util.js';

const API = 'https://api.clashofclans.com/v1';

export function clashClient(token, options = {}) {
  const get = (path, label, more) => fetchJson(`${API}/${path}`, {
    label,
    // A key made seconds ago can answer 403 for a moment.
    retryOn: [403],
    ...options,
    ...more,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const enc = encodeURIComponent;
  // Here a 403 is an answer (a private war log), so it is not tried again.
  const once = { retryOn: [], attempts: 3 };
  return {
    battleLog: (tag) => get(`players/${enc(tag)}/battlelog`, 'Battle log', once),
    leagueGroup: (player) => get(
      `leaguegroup/${enc(player.currentLeagueGroupTag)}/${enc(player.currentLeagueSeasonId)}?playerTag=${enc(player.tag)}`, 'League group', once,
    ),
    leagueHistory: (tag) => get(`players/${enc(tag)}/leaguehistory`, 'League history', once),
    leagueTiers: () => get('leaguetiers', 'League names', once),
    war: (tag) => get(`clans/${enc(tag)}/currentwar`, 'Current war', once),
    cwlGroup: (tag) => get(`clans/${enc(tag)}/currentwar/leaguegroup`, 'CWL group', once),
    cwlWar: (tag) => get(`clanwarleagues/wars/${enc(tag)}`, 'CWL war', once),
    clan: (tag) => get(`clans/${encodeURIComponent(tag)}`, `Clan ${tag}`),
    async player(tag) {
      const player = await get(`players/${encodeURIComponent(tag)}`, `Player ${tag}`);
      if (player?.tag !== tag || !player.name) throw new Error(`Player ${tag}: unexpected answer from the Clash API`);
      return player;
    },
  };
}
