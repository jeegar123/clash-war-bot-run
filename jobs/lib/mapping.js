// Permanent player ids (admin/players_mapping). Rosters and stats point at
// these ids, so an id is never changed, reused or removed.
import { toList } from './util.js';

export async function loadMapping(db) {
  const byTag = new Map();
  let maxId = 0;
  Object.entries((await db.get('admin/players_mapping')) || {}).forEach(([key, row]) => {
    if (!row) return;
    const id = Number(row.id ?? key);
    if (!Number.isInteger(id)) return;
    maxId = Math.max(maxId, id);
    // Lowest id wins if a tag was ever stored twice.
    const tag = String(row.player_tag || '').toUpperCase();
    if (tag && !(byTag.get(tag)?.id < id)) byTag.set(tag, { id, name: row.name });
  });

  let queue = Promise.resolve();

  const create = async (tag, name) => {
    const known = byTag.get(tag);
    if (known) return known.id;
    // The admin pages can add players at the same time, so claim the id in the
    // database and move on to the next one if somebody else got it.
    for (let id = maxId + 1; ; id++) {
      const stored = await db.create(`admin/players_mapping/${id}`, { id, player_tag: tag, name });
      maxId = id;
      if (stored?.player_tag) byTag.set(stored.player_tag.toUpperCase(), { id, name: stored.name });
      if (stored?.player_tag === tag) return id;
    }
  };

  return {
    // Existing id, or a new one (highest id + 1). One at a time.
    resolve(tag, name) {
      const result = queue.then(() => create(tag, name || 'Unknown'));
      queue = result.catch(() => {});
      return result;
    },
    // Multi-path update that renames an existing entry; empty when unchanged.
    rename(tag, name) {
      const entry = byTag.get(tag);
      if (!entry || !name || entry.name === name) return {};
      entry.name = name;
      return { [`admin/players_mapping/${entry.id}/name`]: name };
    },
  };
}

export const managedClans = (node) => toList(node)
  .filter((c) => c.is_active && c.tag)
  .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id);
