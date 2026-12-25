// Pure parsing of the CWL Google Sheets. Port of GoogleSheetController.php with
// three fixes: "Sept" is September, unknown months are reported instead of being
// filed under January, and "85%" and "1,234" are read as numbers.
import { normalizeTag, periodKey } from './util.js';

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  january: 1, february: 2, march: 3, april: 4, june: 6, july: 7, august: 8,
  september: 9, october: 10, november: 11, december: 12,
};

// Clan tabs are named "Clan Name (#TAG)". Returns [{ title, clanTag, clanId }] for
// the clans that have a tab, in clan order; where a player is in two tabs, the
// later clan wins.
export function clanTabs(titles, clans) {
  const tagOf = (title) => normalizeTag(String(title).match(/\((#[^)]+)\)\s*$/)?.[1]);
  return [...clans]
    .filter((c) => normalizeTag(c.tag))
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id)
    .map((c) => ({ title: titles.find((t) => tagOf(t) === normalizeTag(c.tag)), clanTag: c.tag, clanId: c.id }))
    .filter((t) => t.title !== undefined);
}

// [field, sheet header, default]; `int` columns were whole numbers in MySQL.
const int = true;
const COLUMNS = [
  ['town_hall', 'Town Hall', null, int],
  ['wars_participated', 'Wars Participated', 0, int],
  ['attacks_count', 'Number of Attacks', 0, int],
  ['attack_percentage', 'Attack Percentage', 0],
  ['stars', 'Total Stars', 0, int],
  ['avg_stars', 'Avg. Stars', 0],
  ['true_stars', 'True Stars', 0, int],
  ['avg_true_stars', 'Avg. True Stars', 0],
  ['destruction', 'Total Dest', 0],
  ['avg_destruction', 'Avg Dest', 0],
  ['three_stars', 'Three Stars', 0, int],
  ['two_stars', 'Two Stars', 0, int],
  ['one_stars', 'One Stars', 0, int],
  ['zero_stars', 'Zero Stars', 0, int],
  ['missed', 'Missed', 0, int],
  ['defenses_count', 'Total Defenses', 0, int],
  ['defensive_stars', 'Defensive Stars', 0, int],
  ['avg_defensive_stars', 'Avg. Defensive Stars', 0],
  ['defensive_destruction', 'Total Defensive Destruction', 0],
  ['avg_defensive_destruction', 'Avg Defensive Destruction', 0],
  ['dips', 'Lower TH Hits (Dips)', 0, int],
  ['reaches', 'Upper TH Hits (Reaches)', 0, int],
  ['avg_target_position', 'Avg. Target Position', 0],
  ['avg_target_distance', 'Avg. Target Distance', 0],
];

const text = (value) => String(value ?? '').trim();
const isBlank = (row) => !(row || []).some((cell) => text(cell) !== '');
const headerKey = (value) => text(value).toLowerCase();

// "May", "May-2", "May 2", "May (2)", "June -2", "May 2026-2".
// Returns { month, occurrence }, or null when the month is not recognised.
export function parseMonthLabel(label) {
  const clean = text(label).replace(/\s+\d{4}/, '').replace(/\s*[-_]\s*/g, '-').trim();
  const match = clean.match(/^([a-z]+)\.?(?:[-_\s(]*(\d{1,2})\)?)?$/i);
  const month = match && MONTHS[match[1].toLowerCase()];
  return month ? { month, occurrence: Math.max(Number(match[2] || 1), 1) } : null;
}

// Rows of the index sheet (A: link, B: month, with "2025" separator rows).
// Entries keep the sheet's order, oldest first.
export function parseIndex(values, currentYear = new Date().getFullYear()) {
  const entries = [];
  const skipped = [];
  let year = null;
  (values || []).slice(1).forEach((row) => {
    const link = text(row?.[0]);
    const label = text(row?.[1]);
    if (!label && /^20\d{2}$/.test(link)) {
      year = Number(link);
      return;
    }
    if (!link || !label) return;
    const sheetId = link.match(/\/d\/([a-zA-Z0-9-_]+)/)?.[1];
    const parsed = parseMonthLabel(label);
    if (!sheetId) skipped.push(`"${label}": the link is not a Google Sheets link`);
    else if (!parsed) skipped.push(`"${label}": unknown month`);
    else {
      const entry = {
        sheet_id: sheetId,
        month_label: label,
        year: year ?? (Number(label.match(/\b(20\d{2})\b/)?.[1]) || currentYear),
        ...parsed,
      };
      const period = periodKey(entry);
      if (entries.some((e) => periodKey(e) === period)) skipped.push(`"${label}": ${period} is listed twice, the first one is used`);
      else entries.push(entry);
    }
  });
  return { entries, skipped };
}

// Number from a formatted cell, or the default when it is not one.
export function parseNumber(value, fallback = 0) {
  let clean = text(value).replace(/\s*%$/, '');
  if (/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(clean)) clean = clean.replace(/,/g, '');
  return /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(clean) ? Number(clean) : fallback;
}

// One clan tab -> CWL rows without player_id.
export function parseTab(values, { clanId = null, year, month, occurrence }) {
  const [headers = [], ...rows] = values || [];
  const columns = {};
  headers.forEach((h, i) => { columns[headerKey(h)] = i; });
  const out = [];
  rows.forEach((row) => {
    if (isBlank(row)) return;
    const rawTag = text(row[columns.tag ?? 1]);
    const tag = rawTag.startsWith('#') ? normalizeTag(rawTag) : null;
    if (!tag) return;
    const record = {
      player_tag: tag,
      player_name: text(row[columns.name ?? 0]) || 'Unknown',
      clan_id: clanId,
      year,
      month,
      occurrence,
    };
    COLUMNS.forEach(([field, header, fallback, whole]) => {
      const number = parseNumber(row[columns[headerKey(header)]], fallback);
      record[field] = whole && number !== null ? Math.round(number) : number;
    });
    out.push(record);
  });
  return out;
}

// The tabs kept for the raw sheet page: the clan tabs, then others up to three.
export function tabsToCache(titles, clans) {
  const first = clanTabs(titles, clans).map((t) => t.title);
  return [...first, ...titles.filter((t) => !first.includes(t))].slice(0, Math.max(3, first.length));
}

// Raw tab as shown on the sheet page: no blank rows, short rows padded.
export function rawTab(title, values) {
  const [headers = [], ...rows] = values || [];
  return {
    title,
    headers: headers.map((h) => String(h ?? '')),
    rows: rows.filter((r) => !isBlank(r)).map((r) => {
      const width = Math.max(headers.length, r.length);
      return Array.from({ length: width }, (_, i) => r[i] ?? '');
    }),
  };
}
