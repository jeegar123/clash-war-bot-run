// Army share codes from the battle log -> readable lists. Port of army.py and the
// name part of units.py. Ids in a code are Supercell global ids minus these bases.
import { fetchJson } from './util.js';

const CATALOG_URL = 'https://assets.clashperk.com/units.json';
const BASES = [
  [90_000_000, 'Equipment'], [73_000_000, 'Pet'], [28_000_000, 'Hero'], [26_000_000, 'Spell'], [4_000_000, 'Troop'],
];
const [EQUIPMENT, PET, HERO, SPELL, TROOP] = BASES.map(([base]) => base);
const SECTION = /h([^idus]+)|([idus])([\dx-]+)/g;
const HERO_ENTRY = /^(\d+)(?:m\d+)?(?:p(\d+))?(?:e(\d+)(?:_(\d+))?)?$/;

/** Map of global id -> name. Empty when the catalog is down: names become "Troop 59". */
export async function unitNames(options = {}) {
  const names = new Map();
  try {
    const data = await fetchJson(CATALOG_URL, { label: 'Unit names', attempts: 2, ...options });
    ['troops', 'spells', 'heroes', 'pets', 'equipment'].forEach((section) => (data[section] || []).forEach((unit) => {
      if (Number.isInteger(unit.id) && unit.name && ['home', undefined, null].includes(unit.village_type)) names.set(unit.id, unit.name);
    }));
  } catch { /* fallback names */ }
  return names;
}

/** [{ label, text }] such as { label: 'Troops', text: '6× Yeti, 2× Healer' }. */
export function describeArmy(code, names = new Map()) {
  const nameOf = (id) => {
    if (names.has(id)) return names.get(id);
    const [base, kind] = BASES.find(([b]) => id >= b) || [0, 'Unit'];
    return `${kind} ${id - base}`;
  };
  const lists = { heroes: [], u: [], s: [], cc: [] };
  for (const [, heroes, kind, items] of String(code || '').matchAll(SECTION)) {
    if (heroes) {
      heroes.split('-').forEach((entry) => {
        const m = entry.match(HERO_ENTRY);
        if (!m) return;
        const gear = [m[2] && PET + Number(m[2]), m[3] && EQUIPMENT + Number(m[3]), m[4] && EQUIPMENT + Number(m[4])]
          .filter(Boolean).map(nameOf);
        lists.heroes.push(nameOf(HERO + Number(m[1])) + (gear.length ? ` (${gear.join(', ')})` : ''));
      });
    } else {
      const base = kind === 'u' || kind === 'i' ? TROOP : SPELL;
      items.split('-').forEach((part) => {
        const m = part.match(/^(\d+)x(\d+)$/);
        if (m) lists[kind === 'i' || kind === 'd' ? 'cc' : kind].push(`${m[1]}× ${nameOf(base + Number(m[2]))}`);
      });
    }
  }
  return [['Heroes', lists.heroes], ['Troops', lists.u], ['Spells', lists.s], ['Clan castle', lists.cc]]
    .filter(([, list]) => list.length).map(([label, list]) => ({ label, text: list.join(', ') }));
}
