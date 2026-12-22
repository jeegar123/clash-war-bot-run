"""Unit names and icons for army codes, plus the bot's Discord emojis.

Names and icon paths come from ClashPerk's open unit catalog
(https://assets.clashperk.com/units.json, also shipped in the MIT-licensed
clashofclans.js). It is refreshed from the game files, so new troops and
equipment appear there soon after an update.

Each unit used in an army gets an application emoji named coc_<kind><id>
(see army.emoji_name). Application emojis belong to the bot itself, work in
every server it is in, and survive restarts, so each icon is uploaded once.
"""

from __future__ import annotations

import asyncio
import io
import logging
from typing import Any

import aiohttp

from army import EQUIPMENT_BASE, HERO_BASE, PET_BASE, SPELL_BASE, TROOP_BASE, emoji_name

log = logging.getLogger("units")

ASSETS = "https://assets.clashperk.com/"
CATALOG_URL = ASSETS + "units.json"
SECTIONS = ("troops", "spells", "heroes", "pets", "equipment")
EMOJI_SIZE = 96
FALLBACK_KIND = (
    (EQUIPMENT_BASE, "Equipment"), (PET_BASE, "Pet"), (HERO_BASE, "Hero"),
    (SPELL_BASE, "Spell"), (TROOP_BASE, "Troop"),
)


def parse_catalog(data: dict[str, Any]) -> dict[int, dict[str, str]]:
    """{global id: {name, icon}} for home-village units."""
    out: dict[int, dict[str, str]] = {}
    for section in SECTIONS:
        for item in data.get(section) or []:
            uid, name = item.get("id"), item.get("name")
            if not isinstance(uid, int) or not name:
                continue
            if item.get("village_type", "home") not in ("home", None):
                continue
            slug = item.get("slug")
            out[uid] = {"name": name, "icon": ASSETS + slug if slug else ""}
    return out


def fallback_name(uid: int) -> str:
    for base, kind in FALLBACK_KIND:
        if uid >= base:
            return f"{kind} {uid - base}"
    return str(uid)


def to_png(raw: bytes) -> bytes:
    from PIL import Image

    img = Image.open(io.BytesIO(raw)).convert("RGBA")
    img.thumbnail((EMOJI_SIZE, EMOJI_SIZE))
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


class Units:
    """Catalog plus emoji cache. `icon(uid)` never blocks; `ensure()` uploads."""

    def __init__(self) -> None:
        self.catalog: dict[int, dict[str, str]] = {}
        self.emojis: dict[str, str] = {}  # emoji name -> "<:name:id>"
        self._failed: set[int] = set()
        self._lock = asyncio.Lock()

    async def load(self, session: aiohttp.ClientSession, client) -> None:
        try:
            async with session.get(CATALOG_URL, timeout=aiohttp.ClientTimeout(total=60)) as resp:
                resp.raise_for_status()
                self.catalog = parse_catalog(await resp.json(content_type=None))
            log.info("unit catalog: %s units", len(self.catalog))
        except Exception as exc:  # names fall back to "Troop 188"
            log.warning("unit catalog unavailable: %s", exc)
        try:
            for emoji in await client.fetch_application_emojis():
                if emoji.name.startswith("coc_"):
                    self.emojis[emoji.name] = str(emoji)
            log.info("application emojis: %s", len(self.emojis))
        except Exception as exc:
            log.warning("could not list application emojis: %s", exc)

    def name(self, uid: int) -> str:
        unit = self.catalog.get(uid)
        return unit["name"] if unit else fallback_name(uid)

    def icon(self, uid: int) -> str:
        return self.emojis.get(emoji_name(uid)) or f"[{self.name(uid)}]"

    async def ensure(self, session: aiohttp.ClientSession, client, ids, budget: float = 20.0) -> None:
        """Upload missing emojis for `ids`, giving up on the rest after `budget` seconds."""
        missing = [
            uid for uid in sorted(ids)
            if emoji_name(uid) not in self.emojis and uid not in self._failed
            and (self.catalog.get(uid) or {}).get("icon")
        ]
        if not missing:
            return
        try:
            await asyncio.wait_for(self._upload_all(session, client, missing), timeout=budget)
        except asyncio.TimeoutError:
            log.info("emoji upload budget used; the rest come next time")

    async def _upload_all(self, session, client, ids) -> None:
        # Lock per icon, not per batch, so a /player request can slip its few
        # icons in between the background sync's uploads.
        for uid in ids:
            async with self._lock:
                if emoji_name(uid) in self.emojis or uid in self._failed:
                    continue
                await self._upload(session, client, uid)

    async def _upload(self, session, client, uid: int) -> None:
        name = emoji_name(uid)
        try:
            async with session.get(self.catalog[uid]["icon"], timeout=aiohttp.ClientTimeout(total=30)) as resp:
                resp.raise_for_status()
                png = to_png(await resp.read())
            emoji = await client.create_application_emoji(name=name, image=png)
            self.emojis[name] = str(emoji)
            log.info("uploaded emoji %s (%s)", name, self.name(uid))
        except Exception as exc:
            self._failed.add(uid)
            log.warning("emoji %s failed: %s", name, exc)

    async def sync_all(self, session, client) -> None:
        """Background: upload every home unit once, so most icons exist before first use."""
        await self.ensure(session, client, self.catalog.keys(), budget=3 * 3600)
