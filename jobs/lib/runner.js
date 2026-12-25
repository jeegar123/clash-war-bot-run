// Takes the admin's requests from the database and runs them. No network here.
import { runJob } from './progress.js';

export const QUEUE = 'admin_data/runner/queue';
// The admin page waits a few seconds for a request to be taken, then starts the job
// through GitHub instead. An older one was left by a page that was closed.
const MAX_AGE_MS = 60 * 1000;

const TAG = /^#?[0289PYLQGRJCUVO]{3,14}$/i;
const INPUTS = {
  'refresh-clans': {},
  'sync-sheets': { period: /^(?:|new|20\d{2}_\d{1,2}(?:_\d{1,2})?)$/ },
  'add-player': { tag: TAG, clan_id: /^[1-9]\d{0,8}$/ },
  'player-live': { tag: TAG },
};

/** { name, inputs }, or null when it is not a request we know. */
export function readRequest(value) {
  const name = value?.job;
  if (typeof name !== 'string' || !Object.hasOwn(INPUTS, name)) return null;
  const inputs = {};
  for (const [key, pattern] of Object.entries(INPUTS[name])) {
    inputs[key] = String(value.inputs?.[key] ?? '').trim();
    if (!pattern.test(inputs[key])) return null;
  }
  return { name, inputs };
}

// Lookups only write their own player, so they never wait. The other jobs change the
// same lists and run one after another.
const laneOf = (name) => (name === 'player-live' ? 'lookups' : 'changes');

export function createRunner({ db, jobs, onFailed = () => {}, now = Date.now, log }) {
  const lanes = { lookups: [], changes: [] };
  const working = {};
  let closed = false;

  async function work(lane) {
    if (working[lane]) return;
    working[lane] = true;
    while (lanes[lane].length) {
      const { name, inputs } = lanes[lane][0];
      // runJob reports a failed job itself. It only throws when the database is out of reach.
      const ok = await runJob({ name, db, log, run: (progress) => jobs[name]({ db, progress, inputs }) }).catch(() => false);
      if (!ok) onFailed(name);
      lanes[lane].shift();
    }
    working[lane] = false;
  }

  return {
    // Takes everything that waits in the queue.
    async drain() {
      if (closed) return;
      const ids = Object.keys(await db.get(QUEUE) || {}).sort();
      for (const id of ids) {
        const value = await db.take(`${QUEUE}/${id}`);
        const request = readRequest(value);
        if (!request || !(now() - value.at < MAX_AGE_MS)) continue;
        const lane = laneOf(request.name);
        const same = (other) => JSON.stringify(other) === JSON.stringify(request);
        if (lanes[lane].some(same)) continue;
        lanes[lane].push(request);
        if (lanes[lane].length > 1 && lanes[lane][0].name !== request.name) {
          await db.update({ [`admin_data/jobs/${request.name}`]: {
            status: 'queued', message: 'Waiting for another job to finish', done: 0, total: 0, updated_at: now(),
          } });
        }
        work(lane);
      }
    },
    // Takes no more requests. Resolves when the running jobs are done.
    async close() {
      closed = true;
      while (working.lookups || working.changes) await new Promise((resolve) => { setTimeout(resolve, 200); });
    },
  };
}
