// Entry point for .github/workflows/site-jobs.yml. Reads JOB and the inputs from
// the environment. By hand: JOB=refresh-clans node jobs/run.js
import { createJobs } from './jobs.js';
import { openDb } from './lib/db.js';
import { runJob } from './lib/progress.js';

const JOBS = createJobs();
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
