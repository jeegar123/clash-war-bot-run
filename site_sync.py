"""Copy live clan data from the official CoC API into the site's Firebase RTDB.

Runs on its own schedule (.github/workflows/site-sync.yml) and rotates its own
Clash API key onto the runner IP. Writes one bot-owned node:

    admin/clan_live/updated_at            epoch ms of the last successful write
    admin/clan_live/clans/<clanKey>       level, war league, members, war record...
    admin/clan_live/members/<clanKey>/<playerKey>   ranked league, trophies, TH...
    admin/clan_live/daily/<clanKey>       start-of-day donation counts (bot's own
                                          bookkeeping for "donated today")

Keys are tags with '#' replaced by '_' (same as the site's tagToKey).

Which clans: the site's own clan list (admin/clans), the ones that are switched on.
The SITE_CLAN_TAGS secret is only the backup for when that list cannot be read.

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
FIREBASE_SCOPES = [
    "https://www.googleapis.com/auth/firebase.database",
    "https://www.googleapis.com/auth/userinfo.email",
]


def norm(tag: str) -> str:
    tag = (tag or "").strip().upper()
    return tag if not tag or tag.startswith("#") else f"#{tag}"


def tag_key(tag: str) -> str:
    """Firebase-safe key for a tag: '#ABC123' -> '_ABC123'."""
    return re.sub(r"[.#$\[\]/]", "_", tag or "")


def site_tags() -> list[str]:
    """Clan tags from the SITE_CLAN_TAGS secret: commas, spaces or new lines."""
    raw = os.environ.get("SITE_CLAN_TAGS", "").strip()
    out: list[str] = []
    for part in re.split(r"[,;\s]+", raw):
        tag = norm(part)
        if tag and tag != "#" and tag not in out:
            out.append(tag)
    return out


# A list this long is a mistake, and every clan is one more call to the game.
MAX_CLANS = 30


def tags_from_list(node: Any) -> list[str]:
    """Tags of the clans that are switched on in admin/clans, in the site's order.

    Firebase returns the rows as a list with holes or as an object. The tags end up
    in URLs, database paths and log masks, so anything that is not a tag is left out.
    """
    rows = node.values() if isinstance(node, dict) else node if isinstance(node, list) else []
    rows = [row for row in rows if isinstance(row, dict) and row.get("is_active")]
    rows.sort(key=lambda row: (row.get("sort_order") or 0, row.get("id") or 0))
    out: list[str] = []
    for row in rows:
        # The game never uses the letter O: the site reads it as zero too.
        tag = norm(str(row.get("tag") or "")).replace("O", "0")
        if re.fullmatch(r"#[A-Z0-9]{3,15}", tag) and tag not in out:
            out.append(tag)
    if len(out) > MAX_CLANS:
        log.warning("%s clans in the site's list, only the first %s are updated", len(out), MAX_CLANS)
    return out[:MAX_CLANS]


def fetch_json(base_url: str, path: str) -> Any:
    """A public part of the database, or None when it cannot be read."""
    if not base_url:
        return None
    try:
        resp = requests.get(f"{base_url.rstrip('/')}/{path}.json", timeout=TIMEOUT)
        return resp.json() if resp.ok else None
    except (requests.RequestException, ValueError) as exc:
        log.warning("Could not read %s: %s", path, type(exc).__name__)
        return None


def switched_off(stored: Any, tags: list[str]) -> dict[str, None]:
    """Removes what is stored of clans that left the list, so no page takes old numbers
    or an old member list for the current ones. A clan that only failed now stays."""
    wanted = {tag_key(tag) for tag in tags}
    gone = [key for key in (stored if isinstance(stored, dict) else {}) if key not in wanted]
    return {f"{part}/{key}": None for key in gone for part in ("clans", "members")}


def mask_tags(tags: list[str]) -> None:
    """Hide each tag, in every form it could take, from the public Actions log."""
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return
    for tag in tags:
        bare = tag.lstrip("#")
        for form in (tag, bare, quote(tag, safe=""), tag_key(tag)):
            print(f"::add-mask::{form}", flush=True)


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
    data = fetch_json(base_url, f"{NODE}/daily")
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
            log.error("clan %s failed: %s", i + 1, exc)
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
            "clan %s: level %s, %s, %s members",
            i + 1, clan.get("level"),
            (clan.get("war_league") or {}).get("name") or "no war league", len(members),
        )
    if update:
        update["updated_at"] = int(time.time() * 1000)
    return update, failed


def firebase_token() -> str | None:
    """Access token for the database, or None when no service account is set.

    A secret that is set but broken is an error, not a reason to write
    anonymously. The messages never contain the secret.
    """
    raw = os.environ.get("FIREBASE_SERVICE_ACCOUNT", "").strip()
    if not raw:
        return None
    # Imported here so nothing changes for a setup without the secret.
    from google.auth.exceptions import GoogleAuthError
    from google.auth.transport.requests import Request
    from google.oauth2 import service_account

    try:
        creds = service_account.Credentials.from_service_account_info(json.loads(raw), scopes=FIREBASE_SCOPES)
    except (ValueError, TypeError, KeyError, AttributeError):
        raise RuntimeError("FIREBASE_SERVICE_ACCOUNT is not a service account JSON key") from None
    try:
        creds.refresh(Request())
    except GoogleAuthError as exc:
        raise RuntimeError(f"Firebase sign-in failed ({type(exc).__name__})") from None
    return creds.token


def push(base_url: str, update: dict[str, Any], token: str | None = None) -> None:
    url = f"{base_url.rstrip('/')}/{NODE}.json"
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    resp = requests.patch(url, data=json.dumps(update), headers=headers, timeout=60)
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

    listed = tags_from_list(fetch_json(base_url, "admin/clans"))
    tags = listed or site_tags()
    if not tags:
        log.error("No clans: the site's clan list could not be read, and there is no SITE_CLAN_TAGS secret as a backup.")
        return 1
    mask_tags(tags)
    log.info("clans from %s: %s", "the site's list" if listed else "the SITE_CLAN_TAGS backup", len(tags))
    update, failed = build_update(token, tags, fetch_daily(base_url), league_icons=fetch_league_icons(token))
    if not update:
        log.error("No clan data fetched (%s/%s failed).", failed, len(tags))
        return 1
    if listed:
        update.update(switched_off(fetch_json(base_url, f"{NODE}/clans"), tags))
    if args.dry_run:
        print(json.dumps(update, indent=2, ensure_ascii=False))
    else:
        push(base_url, update, firebase_token())
    log.info("Done clans=%s fail=%s dry_run=%s", len(tags) - failed, failed, args.dry_run)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(run())
    except Exception as exc:
        log.exception("Fatal: %s", exc)
        sys.exit(1)
