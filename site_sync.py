"""Copy live clan data from the official CoC API into the site's Firebase RTDB.

Runs on its own schedule (.github/workflows/site-sync.yml) and rotates its own
Clash API key onto the runner IP. Writes one bot-owned node:

    admin/clan_live/updated_at            epoch ms of the last successful write
    admin/clan_live/clans/<clanKey>       level, war league, members, war record...
    admin/clan_live/members/<clanKey>/<playerKey>   ranked league, trophies, TH...
    admin/clan_live/daily/<clanKey>       start-of-day donation counts (bot's own
                                          bookkeeping for "donated today")

Keys are tags with '#' replaced by '_' (same as the site's tagToKey).

The site's Laravel "Sync to Firebase" button rewrites admin/clans, so this data
lives in its own node and is never touched by that sync.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sys
import time
from datetime import datetime
from typing import Any
from urllib.parse import quote
from zoneinfo import ZoneInfo

import requests

from coc_ip_rotation import CocAuthError, token_from_env

log = logging.getLogger("site_sync")

API = "https://api.clashofclans.com/v1"
NODE = "admin/clan_live"
TIMEOUT = 30
# Krazy Canucks, Krazy Legends, Krazy Feeders, Krazy Dominion
DEFAULT_TAGS = "#R0RL9UC,#2LGGYCY8R,#Y9L29VLY,#2J9GGYVPP"


def norm(tag: str) -> str:
    tag = (tag or "").strip().upper()
    return tag if not tag or tag.startswith("#") else f"#{tag}"


def tag_key(tag: str) -> str:
    """Firebase-safe key for a tag: '#R0RL9UC' -> '_R0RL9UC'."""
    return re.sub(r"[.#$\[\]/]", "_", tag or "")


CLANS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "clans.txt")
TAG_RE = re.compile(r"^#?[0289PYLQGRJCUV]{3,12}$")  # letters Clash tags use


def tags_from_file(path: str = CLANS_FILE) -> list[str]:
    """Clan tags from clans.txt: the first word of each line is the tag.

    Anything after the tag (like the clan's name) is ignored, and so are blank
    lines and lines that start with "# " or "//".
    """
    try:
        lines = open(path, encoding="utf-8").read().splitlines()
    except OSError:
        return []
    out: list[str] = []
    for line in lines:
        first = (line.split() or [""])[0].upper()
        if TAG_RE.match(first):
            out.append(first)
    return out


def site_tags() -> list[str]:
    """SITE_CLAN_TAGS if set, else clans.txt, else the built-in list."""
    env = os.environ.get("SITE_CLAN_TAGS", "").strip()
    parts = re.split(r"[,;\s]+", env) if env else (tags_from_file() or re.split(r"[,;\s]+", DEFAULT_TAGS))
    out: list[str] = []
    for part in parts:
        tag = norm(part)
        if tag and tag != "#" and tag not in out:
            out.append(tag)
    return out


def prune(value: Any) -> Any:
    """Drop None values (Firebase would delete them anyway) from nested dicts."""
    if isinstance(value, dict):
        return {k: prune(v) for k, v in value.items() if v is not None}
    return value


def named(blob: Any) -> dict[str, Any] | None:
    """{id, name} for warLeague / capitalLeague style objects."""
    if not isinstance(blob, dict) or not blob.get("name"):
        return None
    return {"id": blob.get("id"), "name": blob.get("name")}


def league_tier(blob: Any) -> dict[str, Any] | None:
    """Ranked league of a member: {id, name, icon}."""
    if not isinstance(blob, dict) or not blob.get("name"):
        return None
    icons = blob.get("iconUrls") or {}
    return {
        "id": blob.get("id"),
        "name": blob.get("name"),
        "icon": icons.get("small") or icons.get("large") or icons.get("medium"),
    }


def fetch_league_icons(token: str) -> dict[str, str]:
    """{league name: icon url} from /leagues. The war-league object on a clan has
    no picture, but these share names with the CWL leagues (e.g. "Gold League I").
    Best effort: an empty map just means the site falls back to its own badges."""
    try:
        resp = requests.get(
            f"{API}/leagues?limit=200",
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            timeout=TIMEOUT,
        )
        items = resp.json().get("items") or [] if resp.ok else []
    except (requests.RequestException, ValueError) as exc:
        log.warning("league icons unavailable: %s", exc)
        return {}
    icons = {}
    for item in items:
        urls = item.get("iconUrls") or {}
        url = urls.get("medium") or urls.get("small") or urls.get("tiny") or urls.get("large")
        if item.get("name") and url:
            icons[item["name"].strip().lower()] = url
    log.info("league icons: %s", len(icons))
    return icons


def clan_doc(data: dict[str, Any], league_icons: dict[str, str] | None = None) -> dict[str, Any]:
    badges = data.get("badgeUrls") or {}
    capital = data.get("clanCapital") or {}
    war_league = named(data.get("warLeague"))
    if war_league and league_icons:
        war_league["icon"] = league_icons.get(war_league["name"].strip().lower())
    return prune({
        "tag": data.get("tag"),
        "name": data.get("name"),
        "badge": badges.get("medium") or badges.get("large") or badges.get("small"),
        "level": data.get("clanLevel"),
        "members": data.get("members"),
        "type": data.get("type"),
        "war_league": war_league,
        "capital_league": named(data.get("capitalLeague")),
        "capital_hall_level": capital.get("capitalHallLevel"),
        "clan_points": data.get("clanPoints"),
        "clan_capital_points": data.get("clanCapitalPoints"),
        "required_th": data.get("requiredTownhallLevel"),
        "required_trophies": data.get("requiredTrophies"),
        "war_frequency": data.get("warFrequency"),
        "war_win_streak": data.get("warWinStreak"),
        "war_wins": data.get("warWins"),
        "war_ties": data.get("warTies"),
        "war_losses": data.get("warLosses"),
        "is_war_log_public": data.get("isWarLogPublic"),
    })


def member_docs(data: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for m in data.get("memberList") or []:
        tag = m.get("tag")
        if not tag:
            continue
        out[tag_key(tag)] = prune({
            "tag": tag,
            "name": m.get("name"),
            "role": m.get("role"),
            "th": m.get("townHallLevel"),
            "exp": m.get("expLevel"),
            "trophies": m.get("trophies"),
            "league_tier": league_tier(m.get("leagueTier")),
            "donations": m.get("donations"),
            "donations_received": m.get("donationsReceived"),
            "clan_rank": m.get("clanRank"),
        })
    return out


def donation_stats(members: dict[str, Any], prev: Any, today: str) -> tuple[int, int, dict[str, Any]]:
    """(donated this season, donated today, baseline to store).

    The API only gives each member's running season total, so "today" is the
    growth since the first run of the day. The baseline holds every member's
    count at that point; a member who joins mid-day starts from their current
    count, and a season reset (count drops) restarts them from zero.
    """
    current = {key: int(m.get("donations") or 0) for key, m in members.items()}
    same_day = isinstance(prev, dict) and prev.get("date") == today
    old = (prev.get("base") or {}) if same_day else {}
    base: dict[str, int] = {}
    today_total = 0
    for key, now in current.items():
        start = old.get(key, now)
        if now < start:
            start = 0
        base[key] = start
        today_total += now - start
    return sum(current.values()), today_total, {"date": today, "base": base}


def fetch_daily(base_url: str) -> dict[str, Any]:
    """Stored start-of-day baselines; empty if unreadable (today then starts at 0)."""
    if not base_url:
        return {}
    try:
        resp = requests.get(f"{base_url.rstrip('/')}/{NODE}/daily.json", timeout=TIMEOUT)
        data = resp.json() if resp.ok else None
    except (requests.RequestException, ValueError) as exc:
        log.warning("Could not read donation baseline: %s", exc)
        return {}
    return data if isinstance(data, dict) else {}


def local_today() -> str:
    try:
        tz = ZoneInfo(os.environ.get("TIMEZONE", "Asia/Kolkata"))
    except Exception:
        tz = ZoneInfo("UTC")
    return datetime.now(tz).strftime("%Y-%m-%d")


def fetch_clan(token: str, tag: str) -> dict[str, Any]:
    resp = requests.get(
        f"{API}/clans/{quote(tag, safe='')}",
        headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
        timeout=TIMEOUT,
    )
    if not resp.ok:
        raise RuntimeError(f"CoC /clans {resp.status_code}: {resp.text[:200]}")
    return resp.json()


def build_update(
    token: str, tags: list[str], daily: dict[str, Any] | None = None, today: str | None = None,
    league_icons: dict[str, str] | None = None,
) -> tuple[dict[str, Any], int]:
    """Multi-path update for NODE covering every clan that fetched OK."""
    update: dict[str, Any] = {}
    failed = 0
    daily = daily or {}
    today = today or local_today()
    league_icons = league_icons if league_icons is not None else {}
    for i, tag in enumerate(tags):
        try:
            data = fetch_clan(token, tag)
        except Exception as exc:  # one clan failing must not stop the others
            failed += 1
            log.error("%s failed: %s", tag, exc)
            continue
        if i == 0:
            first = (data.get("memberList") or [{}])[0]
            log.info("clan keys: %s", sorted(data.keys()))
            log.info("member keys: %s", sorted(first.keys()))
        key = tag_key(norm(data.get("tag") or tag))
        clan = clan_doc(data, league_icons)
        members = member_docs(data)
        season, donated_today, baseline = donation_stats(members, daily.get(key), today)
        clan["donations_season"] = season
        clan["donations_today"] = donated_today
        update[f"daily/{key}"] = baseline
        update[f"clans/{key}"] = clan
        # Replaced whole, so players who left the clan disappear.
        update[f"members/{key}"] = members or None
        log.info(
            "%s %s: level %s, %s, %s members",
            tag, clan.get("name"), clan.get("level"),
            (clan.get("war_league") or {}).get("name") or "no war league", len(members),
        )
    if update:
        update["updated_at"] = int(time.time() * 1000)
    return update, failed


def push(base_url: str, update: dict[str, Any]) -> None:
    url = f"{base_url.rstrip('/')}/{NODE}.json"
    resp = requests.patch(url, data=json.dumps(update), headers={"Content-Type": "application/json"}, timeout=60)
    if not resp.ok:
        raise RuntimeError(f"Firebase PATCH {resp.status_code}: {resp.text[:300]}")


def run(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dry-run", action="store_true", help="print the update, write nothing")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")

    base_url = os.environ.get("FIREBASE_DATABASE_URL", "").strip()
    if not base_url and not args.dry_run:
        log.error("FIREBASE_DATABASE_URL missing.")
        return 1

    # COC_TOKEN: a ready-made key for this machine's IP (local testing). Otherwise
    # rotate a key onto the current IP exactly like the war step does.
    token = os.environ.get("COC_TOKEN", "").strip()
    if not token:
        try:
            token = token_from_env()
        except CocAuthError as exc:
            log.error("IP rotation failed: %s", exc)
            return 1

    tags = site_tags()
    update, failed = build_update(token, tags, fetch_daily(base_url), league_icons=fetch_league_icons(token))
    if not update:
        log.error("No clan data fetched (%s/%s failed).", failed, len(tags))
        return 1
    if args.dry_run:
        print(json.dumps(update, indent=2, ensure_ascii=False))
    else:
        push(base_url, update)
    log.info("Done clans=%s fail=%s dry_run=%s", len(tags) - failed, failed, args.dry_run)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(run())
    except Exception as exc:
        log.exception("Fatal: %s", exc)
        sys.exit(1)
