"""Army share codes from the battle log -> structured armies, links and text.

The battle log's `armyShareCode` is the same payload the game puts in a
"Copy Army" link:

    h<hero>[m<n>][p<pet>][e<eq1>[_<eq2>]]-...   heroes with pet and equipment
    u<count>x<id>-...                           troops
    s<count>x<id>-...                           spells
    i<count>x<id>-...                           clan castle troops
    d<count>x<id>-...                           clan castle spells

Ids are Supercell GlobalIDs minus the category base (troop 59 = 4000059).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from urllib.parse import quote

LINK = "https://link.clashofclans.com/en?action=CopyArmy&army="

TROOP_BASE = 4_000_000
SPELL_BASE = 26_000_000
HERO_BASE = 28_000_000
PET_BASE = 73_000_000
EQUIPMENT_BASE = 90_000_000

SECTION = re.compile(r"h(?P<heroes>[^idus]+)|(?P<kind>[idus])(?P<items>[\dx-]+)")
HERO = re.compile(r"(?P<hero>\d+)(?:m\d+)?(?:p(?P<pet>\d+))?(?:e(?P<eq1>\d+)(?:_(?P<eq2>\d+))?)?")
KIND_BASE = {"u": TROOP_BASE, "i": TROOP_BASE, "s": SPELL_BASE, "d": SPELL_BASE}


@dataclass
class Hero:
    hero: int
    pet: int | None = None
    equipment: list[int] = field(default_factory=list)


@dataclass
class Army:
    code: str
    heroes: list[Hero] = field(default_factory=list)
    troops: list[tuple[int, int]] = field(default_factory=list)  # (global id, count)
    spells: list[tuple[int, int]] = field(default_factory=list)
    cc_troops: list[tuple[int, int]] = field(default_factory=list)
    cc_spells: list[tuple[int, int]] = field(default_factory=list)

    @property
    def link(self) -> str:
        return army_link(self.code)

    @property
    def empty(self) -> bool:
        return not (self.heroes or self.troops or self.spells or self.cc_troops or self.cc_spells)


def army_link(code: str) -> str:
    return LINK + quote(code, safe="-_x")


def parse(code: str | None) -> Army:
    army = Army(code=code or "")
    for match in SECTION.finditer(army.code):
        if match.group("heroes"):
            for entry in match.group("heroes").split("-"):
                m = HERO.fullmatch(entry)
                if not m:
                    continue
                army.heroes.append(Hero(
                    hero=HERO_BASE + int(m.group("hero")),
                    pet=PET_BASE + int(m.group("pet")) if m.group("pet") else None,
                    equipment=[EQUIPMENT_BASE + int(e) for e in (m.group("eq1"), m.group("eq2")) if e],
                ))
            continue
        kind, base = match.group("kind"), KIND_BASE[match.group("kind")]
        target = {"u": army.troops, "s": army.spells, "i": army.cc_troops, "d": army.cc_spells}[kind]
        for part in match.group("items").split("-"):
            count, _, uid = part.partition("x")
            if count.isdigit() and uid.isdigit():
                target.append((base + int(uid), int(count)))
    return army


def all_ids(army: Army) -> set[int]:
    ids: set[int] = set()
    for h in army.heroes:
        ids.add(h.hero)
        if h.pet:
            ids.add(h.pet)
        ids.update(h.equipment)
    for group in (army.troops, army.spells, army.cc_troops, army.cc_spells):
        ids.update(uid for uid, _ in group)
    return ids


def emoji_name(uid: int) -> str:
    """Stable Discord emoji name for a unit: t188, s5, h7, p3, e52."""
    for base, prefix in ((EQUIPMENT_BASE, "e"), (PET_BASE, "p"), (HERO_BASE, "h"), (SPELL_BASE, "s"), (TROOP_BASE, "t")):
        if uid >= base:
            return f"coc_{prefix}{uid - base}"
    return f"coc_{uid}"


def render(army: Army, icon, *, show_cc: bool = True) -> str:
    """Army as Discord text. `icon(uid)` returns an emoji string or a short name."""
    lines = []
    if army.heroes:
        heroes = []
        for h in army.heroes:
            gear = "".join(icon(e) for e in h.equipment)
            pet = icon(h.pet) if h.pet else ""
            heroes.append(f"{icon(h.hero)}{pet}{gear}")
        lines.append("  ".join(heroes))
    if army.troops:
        lines.append(" ".join(f"{icon(uid)}`{n}`" for uid, n in army.troops))
    if army.spells:
        lines.append(" ".join(f"{icon(uid)}`{n}`" for uid, n in army.spells))
    if show_cc and (army.cc_troops or army.cc_spells):
        cc = " ".join(f"{icon(uid)}`{n}`" for uid, n in army.cc_troops + army.cc_spells)
        lines.append(f"CC: {cc}")
    return "\n".join(lines)
