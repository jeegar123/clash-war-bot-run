// Entry point for .github/workflows/site-runner.yml: stays online and starts the
// admin's jobs the moment a button is pressed. Ends at RUN_UNTIL (unix seconds).
import { createJobs } from './jobs.js';
import { getClashToken } from './lib/clashToken.js';
import { openDb } from './lib/db.js';
import { QUEUE, createRunner } from './lib/runner.js';
import { logLine, sleep } from './lib/util.js';

// While the database is open to everybody, anybody could start jobs here.
if (!process.env.FIREBASE_SERVICE_ACCOUNT?.trim()) {
  console.error('The secret FIREBASE_SERVICE_ACCOUNT is missing.');
  process.exit(1);
}

// The IP address stays the same for the whole run, and so does the key.
let token = null;
const getToken = () => {
  token ??= getClashToken().catch((err) => { token = null; throw err; });
  return token;
};

const db = await openDb();
const runner = createRunner({ db, jobs: createJobs(getToken), log: logLine, onFailed: () => { token = null; } });
const end = new AbortController();
const stop = () => end.abort();
if (process.env.RUN_UNTIL) setTimeout(stop, Math.max(0, process.env.RUN_UNTIL * 1000 - Date.now()));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

// Signs in before the first button is pressed.
getToken().catch((err) => logLine(err.message));

let turn = Promise.resolve();
const drain = () => { turn = turn.then(() => runner.drain()).catch((err) => logLine(err.message)); };
logLine('Online.');
while (!end.signal.aborted) {
  await db.follow(QUEUE, drain, end.signal).catch((err) => { if (!end.signal.aborted) logLine(`Connection lost: ${err.message}`); });
  if (!end.signal.aborted) await sleep(2000);
}
await turn;
await runner.close();
logLine('Done.');
process.exit(0);
