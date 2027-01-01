// The running CWL of any clan, for the search on the Current CWL page. Nothing is kept: the
// page deletes the answer when it has read it, and what a closed page leaves behind is deleted
// by listen.js. Runs only in the Site runner.
import { clearLookups } from './clan-attacks.js';
import { readCwl } from './lib/cwlGroup.js';
import { normalizeTag, tagToKey } from './lib/util.js';

export const CWL_LOOKUPS = 'admin_data/cwl_lookup';

// No tag or name in the messages: they stay in admin_data/jobs.
export async function clanCwl({ db, clash, inputs, now = Date.now }) {
  const tag = normalizeTag(inputs.tag);
  if (!tag) throw new Error('That is not a valid clan tag.');
  await clearLookups(db, now(), CWL_LOOKUPS);
  const path = `${CWL_LOOKUPS}/${tagToKey(tag)}`;
  const answer = (value) => db.update({ [path]: { ...value, at: now() } });
  try {
    await answer({ status: 'running' });
    const api = await clash;
    let clan;
    try {
      clan = await api.clan(tag);
    } catch (err) {
      if (err.status !== 404) throw err;
      const message = 'The game knows no clan with this tag.'; // a typo, not a failed job
      await answer({ status: 'failed', message });
      return { message, done: 0, total: 0 };
    }
    const { state, group = null, wars = null, missing = 0 } = await readCwl({ clash: api, tag, now: now() });
    await answer({
      status: 'completed',
      clan: {
        tag, name: String(clan.name ?? tag), badge: clan.badgeUrls?.small ?? null,
        league: clan.warLeague ? { id: clan.warLeague.id ?? null, name: clan.warLeague.name ?? null } : null,
      },
      cwl: { status: { state, checked_at: now(), missing }, group, wars },
    });
    return { message: 'Read the CWL group of a clan.', done: 1, total: 1 };
  } catch (err) {
    await answer({ status: 'failed', message: 'The game did not answer.' });
    throw err;
  }
}
