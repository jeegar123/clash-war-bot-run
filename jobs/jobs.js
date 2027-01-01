// Every server job and what it needs. Used by run.js (one job, then exit) and
// listen.js (stays online).
import { addPlayer } from './add-player.js';
import { clanAttacks } from './clan-attacks.js';
import { clanCwl } from './clan-cwl.js';
import { clashClient } from './lib/clash.js';
import { getClashToken } from './lib/clashToken.js';
import { sheetsClient } from './lib/sheets.js';
import { playerLive } from './player-live.js';
import { refreshClans } from './refresh-clans.js';
import { syncSheets } from './sync-sheets.js';

// getToken: a runner that stays online keeps its Clash key between jobs.
export const createJobs = (getToken = getClashToken) => ({
  'refresh-clans': async (context) => refreshClans({ ...context, clash: clashClient(await getToken()) }),
  'add-player': async (context) => addPlayer({ ...context, clash: clashClient(await getToken()) }),
  'player-live': async (context) => playerLive({ ...context, clash: getToken().then((token) => clashClient(token)) }),
  'clan-attacks': async (context) => clanAttacks({ ...context, clash: getToken().then((token) => clashClient(token)) }),
  'clan-cwl': async (context) => clanCwl({ ...context, clash: getToken().then((token) => clashClient(token)) }),
  'sync-sheets': async (context) => syncSheets({ ...context, sheets: await sheetsClient() }),
});
