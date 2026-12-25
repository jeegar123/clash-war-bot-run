// Last step of the workflow when anything before it failed or was cancelled:
// makes sure the admin page does not wait for a job that is gone.
import { openDb } from './lib/db.js';

const { JOB: name } = process.env;
if (!['refresh-clans', 'sync-sheets', 'add-player', 'player-live'].includes(name)) process.exit(0);
try {
  const db = await openDb();
  const path = `admin_data/jobs/${name}`;
  if ((await db.get(path))?.status !== 'failed') {
    const message = 'The job stopped before it finished. See the GitHub Actions log.';
    await db.update({
      [`${path}/status`]: 'failed', [`${path}/message`]: message, [`${path}/error`]: message, [`${path}/updated_at`]: Date.now(),
    });
  }
} catch (err) {
  console.error(err.message);
}
