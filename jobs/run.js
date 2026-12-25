// Entry point for .github/workflows/site-jobs.yml. Reads JOB and the inputs from
// the environment. By hand: JOB=refresh-clans node jobs/run.js
import { addPlayer } from './add-player.js';
import { clashClient } from './lib/clash.js';
import { getClashToken } from './lib/clashToken.js';
import { openDb } from './lib/db.js';
import { runJob } from './lib/progress.js';
import { sheetsClient } from './lib/sheets.js';
import { playerLive } from './player-live.js';
import { refreshClans } from './refresh-clans.js';
import { syncSheets } from './sync-sheets.js';

const JOBS = {
  'refresh-clans': async (context) => refreshClans({ ...context, clash: clashClient(await getClashToken()) }),
  'add-player': async (context) => addPlayer({ ...context, clash: clashClient(await getClashToken()) }),
  'player-live': async (context) => playerLive({ ...context, clash: getClashToken().then((token) => clashClient(token)) }),
  'sync-sheets': async (context) => syncSheets({ ...context, sheets: await sheetsClient() }),
};

const { JOB: name, PERIOD: period, TAG: tag, CLAN_ID: clan_id } = process.env;
if (!Object.hasOwn(JOBS, name ?? '')) {
  console.error('Unknown job. Use one of:', Object.keys(JOBS).join(', '));
  process.exit(1);
}

let ok = false;
try {
  const db = await openDb();
  ok = await runJob({ name, db, run: (progress) => JOBS[name]({ db, progress, inputs: { period, tag, clan_id } }) });
} catch (err) {
  console.error(err.message);
}
process.exit(ok ? 0 : 1);
