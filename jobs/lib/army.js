// Army share codes from the battle log -> readable lists. Port of army.py and the
// name part of units.py. Ids in a code are Supercell global ids minus these bases.
import { fetchJson } from './util.js';

const ASSETS = 'https://assets.clashperk.com/';
const SECTIONS = ['troops', 'spells', 'heroes', 'pets', 'equipment'];
const BASES = [
  [90_000_000, 'Equipment'], [73_000_000, 'Pet'], [28_000_000, 'Hero'], [26_000_000, 'Spell'], [4_000_000, 'Troop'],
];
const [EQUIPMENT, PET, HERO, SPELL, TROOP] = BASES.map(([base]) => base);
const SECTION = /h([^idus]+)|([idus])([\dx-]+)/g;
const HERO_ENTRY = /^(\d+)(?:m\d+)?(?:p(\d+))?(?:e(\d+)(?:_(\d+))?)?$/;

/**
 * Home-village units: { names: Map(global id -> name), pictures: [{ name, kind, icon }] }.
 * Both are empty when the catalog is down: names then become "Troop 59".
 */
export function readCatalog(data) {
  const names = new Map();
  const pictures = [];
  SECTIONS.forEach((kind) => (data?.[kind] || []).forEach((unit) => {
    if (!Number.isInteger(unit.id) || !unit.name || !['home', undefined, null].includes(unit.village_type)) return;
    names.set(unit.id, unit.name);
    if (unit.slug) pictures.push({ name: unit.name, kind, icon: ASSETS + unit.slug });
  }));
  return { names, pictures };
}

export const unitCatalog = (options = {}) => fetchJson(`${ASSETS}units.json`, { label: 'Unit names', attempts: 2, ...options })
  .catch(() => null).then(readCatalog);

/** [{ label, items: [{ name, count, gear }] }]; gear is a hero's pet and equipment. */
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
        lists.heroes.push({ name: nameOf(HERO + Number(m[1])), gear });
      });
    } else {
      const base = kind === 'u' || kind === 'i' ? TROOP : SPELL;
      items.split('-').forEach((part) => {
        const m = part.match(/^(\d+)x(\d+)$/);
        if (m) lists[kind === 'i' || kind === 'd' ? 'cc' : kind].push({ name: nameOf(base + Number(m[2])), count: Number(m[1]) });
      });
    }
  }
  return [['Heroes', lists.heroes], ['Troops', lists.u], ['Spells', lists.s], ['Clan castle', lists.cc]]
    .filter(([, list]) => list.length).map(([label, items]) => ({ label, items }));
}
