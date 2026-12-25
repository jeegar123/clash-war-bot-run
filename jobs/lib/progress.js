// Runs a job and keeps admin_data/jobs/<name> up to date, whatever happens.
import { logLine } from './util.js';

export async function runJob({ name, db, run, now = Date.now, log = logLine }) {
  const path = `admin_data/jobs/${name}`;
  let state = { message: 'Starting', done: 0, total: 0 };
  const report = async (status, patch, error = null) => {
    state = { ...state, ...patch };
    await db.update({ [path]: { ...state, message: state.message.slice(0, 1000), status, error, updated_at: now() } });
  };
  try {
    await report('running');
    const result = await run((patch) => report('running', patch));
    await report('completed', result);
    log(`Job ${name} completed.`); // the message can hold names, and the log is public
    return true;
  } catch (err) {
    const message = String(err?.message || err).slice(0, 500);
    log(`Job ${name} failed: ${message}`);
    await report('failed', { message }, message);
    return false;
  }
}
