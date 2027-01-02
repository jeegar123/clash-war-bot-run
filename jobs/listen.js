// Entry point for .github/workflows/site-runner.yml: stays online and starts the
// admin's jobs the moment a button is pressed. It also updates the live data of all
// clan players every hour, the CWL groups of our clans every 5 minutes while a CWL runs, and
// the war of the Side War page every 5 minutes while that page is on, and sends the war reminders.
// Ends at RUN_UNTIL (unix seconds).
import { clearLookups } from './clan-attacks.js';
import { CWL_LOOKUPS } from './clan-cwl.js';
import { cwlWatch } from './cwl-live.js';
import { createJobs } from './jobs.js';
import { clashClient } from './lib/clash.js';
import { getClashToken } from './lib/clashToken.js';
import { openDb } from './lib/db.js';
import { runJob } from './lib/progress.js';
import { pushSender } from './lib/push.js';
import { QUEUE, createRunner } from './lib/runner.js';
import { logLine, sleep } from './lib/util.js';
import { nextUpdate, playersLive } from './players-live.js';
import { remindersWatch } from './reminders.js';
import { sideWarWatch } from './side-war.js';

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

// One hour after the last update, also when that was done by an earlier run.
const hourly = (async () => {
  const stopped = () => end.signal.aborted;
  while (!stopped()) {
    const due = await db.get('admin_data/jobs/players-live').then(nextUpdate, () => Infinity); // unreadable: try again in a minute
    if (Date.now() >= due) {
      const run = async (progress) => playersLive({ db, clash: clashClient(await getToken()), progress, stopped });
      if (!await runJob({ name: 'players-live', db, log: logLine, run }).catch(() => false)) token = null;
    }
    await clearLookups(db).catch(() => {}); // tried again in a minute
    await clearLookups(db, Date.now(), CWL_LOOKUPS).catch(() => {});
    for (let i = 0; i < 30 && !stopped(); i++) await sleep(2000);
  }
})().catch((err) => logLine(err.message));

// Asks every 30 seconds whether something is due, so a change shows up soon.
const watching = async (name, watch) => {
  let used = null;
  const look = watch({ db, getClash: async () => clashClient(await (used = getToken())) });
  while (!end.signal.aborted) {
    await look().catch((err) => {
      logLine(`${name}: ${err.message}`);
      // The key was refused. Another loop may already have replaced it.
      if ((err.status === 401 || err.status === 403) && token === used) token = null;
    });
    for (let i = 0; i < 15 && !end.signal.aborted; i++) await sleep(2000);
  }
};
const sideWar = watching('Side war', sideWarWatch);
const cwlWars = new Map(); // so that the reminders need not read the same wars again
const cwl = watching('CWL', (o) => cwlWatch({ ...o, latest: cwlWars }));
const send = pushSender(process.env.FIREBASE_SERVICE_ACCOUNT);
const reminders = watching('Reminders', (o) => remindersWatch({ ...o, send, cwlWars }));

let turn = Promise.resolve();
const drain = () => { turn = turn.then(() => runner.drain()).catch((err) => logLine(err.message)); };
logLine('Online.');
while (!end.signal.aborted) {
  await db.follow(QUEUE, drain, end.signal).catch((err) => { if (!end.signal.aborted) logLine(`Connection lost: ${err.message}`); });
  if (!end.signal.aborted) await sleep(2000);
}
await turn;
await Promise.all([runner.close(), hourly, sideWar, cwl, reminders]);
logLine('Done.');
process.exit(0);
