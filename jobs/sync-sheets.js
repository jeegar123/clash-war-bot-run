// Imports CWL stats from the monthly Google Sheets listed in the index sheet.
// Port of GoogleSheetController@syncAllData; with a `period` it does one sheet,
// and with the period `new` only the sheets that were never imported.
// Rows are only ever added or replaced. A sheet without usable rows changes
// nothing, so stats already stored for that month stay.
import { loadMapping } from './lib/mapping.js';
import {
  clanTabs, parseIndex, parseTab, rawTab, tabsToCache,
} from './lib/sheetParse.js';
import {
  PERIOD_RE, chunk, logLine, periodKey, sleep, tagToKey, toList,
} from './lib/util.js';

const PAUSE_MS = 10000; // stays under Google's limit of 60 reads a minute
const BATCH = 100;

async function readIndex(sheets, env) {
  const id = env.INDEX_SPREADSHEET_ID?.trim();
  if (!id) throw new Error('The secret INDEX_SPREADSHEET_ID is missing.');
  const gid = env.INDEX_SPREADSHEET_GID?.trim();
  const tabs = await sheets.tabs(id);
  const tab = tabs.find((t) => String(t.sheetId) === gid) || tabs[0];
  if (!tab) throw new Error('The index spreadsheet has no tabs.');
  const [values] = await sheets.values(id, [sheets.range(tab.title, 'A:B')]);
  if (!values.length) throw new Error(`The index tab "${tab.title}" is empty.`);
  return parseIndex(values);
}

async function importSheet({ db, sheets, entry, clans, mapping, rename }) {
  const period = periodKey(entry);
  const titles = (await sheets.tabs(entry.sheet_id)).map((t) => t.title);
  const cached = tabsToCache(titles, clans);
  if (!cached.length) throw new Error('the spreadsheet has no tabs');
  const values = await sheets.values(entry.sheet_id, cached.map((t) => sheets.range(t)));

  // A player listed in two clan tabs ends up with the last one, as before.
  const rows = new Map();
  clanTabs(titles, clans).forEach(({ title, clanId }) => {
    parseTab(values[cached.indexOf(title)], { ...entry, clanId })
      .forEach((row) => rows.set(row.player_tag, row));
  });

  const updates = {};
  for (const row of rows.values()) {
    row.player_id = await mapping.resolve(row.player_tag, row.player_name);
    updates[`admin/cwl_stats/${period}/${tagToKey(row.player_tag)}`] = row;
    if (rename && row.player_name !== 'Unknown') Object.assign(updates, mapping.rename(row.player_tag, row.player_name));
  }
  if (rows.size) updates[`admin_data/cwl_periods/${period}`] = true;
  for (const part of chunk(Object.entries(updates), BATCH)) await db.update(Object.fromEntries(part));

  const raw = cached.map((title, i) => rawTab(title, values[i]));
  if (raw.some((t) => t.headers.length)) await db.update({ [`admin_data/sheets/data/${period}`]: raw });
  return rows.size;
}

export async function syncSheets({
  db, sheets, inputs = {}, progress, env = process.env, wait = sleep, now = Date.now, log = logLine,
}) {
  const only = String(inputs.period || '').trim();
  const onlyNew = only === 'new';
  if (only && !onlyNew && !PERIOD_RE.test(only)) throw new Error('That is not a valid period.');
  await progress({ message: 'Reading the index sheet', done: 0, total: 0 });

  const { entries, skipped } = await readIndex(sheets, env);
  if (!entries.length) throw new Error('The index sheet lists no monthly sheets.');
  skipped.forEach((line) => log(`Skipped ${line}`));

  // Cached list, newest first. synced_at carries over for the same sheet.
  const before = new Map(toList(await db.get('admin_data/sheets/index')).map((e) => [periodKey(e), e]));
  const index = [...entries]
    .sort((a, b) => b.year - a.year || b.month - a.month || b.occurrence - a.occurrence)
    .map((e) => {
      const old = before.get(periodKey(e));
      return { ...e, synced_at: old?.sheet_id === e.sheet_id ? old.synced_at ?? null : null };
    });
  await db.update({ 'admin_data/sheets/index': index });

  const done = new Set(index.filter((e) => e.synced_at).map(periodKey));
  let todo = entries;
  if (onlyNew) todo = entries.filter((e) => !done.has(periodKey(e)));
  else if (only) todo = entries.filter((e) => periodKey(e) === only);
  if (onlyNew && !todo.length) {
    const notes = skipped.map((s) => ` Skipped ${s}.`).join('');
    return { message: `No new sheets. All ${entries.length} are already imported.${notes}`, done: 0, total: 0 };
  }
  if (!todo.length) throw new Error(`The index sheet has no sheet for ${only}.`);

  const clans = toList(await db.get('admin/clans'));
  if (!clans.length) throw new Error('No clans are stored.');
  const mapping = await loadMapping(db);
  const newest = periodKey(index[0]);
  const problems = [];
  let imported = 0;
  let synced = 0;

  for (const [i, entry] of todo.entries()) {
    const period = periodKey(entry);
    if (i > 0) await wait(PAUSE_MS);
    await progress({ message: `Importing ${entry.month_label} ${entry.year}`, done: i, total: todo.length });
    try {
      // Only the newest sheet may rename players: older ones hold old names.
      const count = await importSheet({ db, sheets, entry, clans, mapping, rename: period === newest });
      if (!count) {
        problems.push(`${period}: no player rows found, nothing changed`);
      } else {
        imported += count;
        synced += 1;
        const position = index.findIndex((e) => periodKey(e) === period);
        await db.update({ [`admin_data/sheets/index/${position}/synced_at`]: now() });
      }
      log(`${period}: ${count} rows`);
    } catch (err) {
      log(`${period}: ${err.message}`);
      problems.push(`${period}: ${err.message}`);
    }
  }
  if (!synced) throw new Error(`Nothing was imported. ${problems[0]}`);

  const notes = [...skipped.map((s) => `Skipped ${s}`), ...problems];
  return {
    message: `Imported ${imported} rows from ${synced} of ${todo.length} sheets.${notes.length ? ` Notes: ${notes.join('; ')}` : ''}`,
    done: todo.length,
    total: todo.length,
  };
}
