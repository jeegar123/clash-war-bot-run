"""Rotate Clash of Clans API keys to the current GitHub Actions runner IP.

Official API keys are IP-locked. GitHub-hosted runners get a new IPv4 every job,
so a static token fails with 403. This module:

1. Logs into developer.clashofclans.com
2. Reads the IP Supercell actually sees (from the login JWT)
3. Reuses a key already bound to that IP, or
4. Revokes our old runner keys and creates a new one for this IP

Only keys named COC_KEY_NAME (default: clash-war-bot) are created or revoked.
Other keys on the developer account are left alone.

Account limit: 10 keys total.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import time
from datetime import datetime, timezone
from typing import Any

import requests

log = logging.getLogger("coc_ip_rotation")

DEV_BASE = "https://developer.clashofclans.com/api"
LOGIN_URL = f"{DEV_BASE}/login"
KEY_LIST_URL = f"{DEV_BASE}/apikey/list"
KEY_CREATE_URL = f"{DEV_BASE}/apikey/create"
KEY_REVOKE_URL = f"{DEV_BASE}/apikey/revoke"

MAX_KEYS = 10
DEFAULT_KEY_NAME = "clash-war-bot"
TIMEOUT = 30


class CocAuthError(RuntimeError):
    pass


def _b64url_decode(segment: str) -> bytes:
    pad = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + pad)


def ip_from_temporary_token(temporary_api_token: str) -> str:
    """IP Supercell bound to this login session (the one that must be whitelisted)."""
    try:
        payload = json.loads(_b64url_decode(temporary_api_token.split(".")[1]))
        cidr = payload["limits"][1]["cidrs"][0]
        return cidr.split("/")[0]
    except (IndexError, KeyError, ValueError, json.JSONDecodeError) as exc:
        raise CocAuthError(f"Could not read runner IP from developer login token: {exc}") from exc


def _require_ok(resp: requests.Response, action: str) -> dict[str, Any]:
    try:
        body = resp.json() if resp.content else {}
    except json.JSONDecodeError:
        body = {"raw": resp.text[:300]}
    if resp.status_code == 403:
        raise CocAuthError(f"{action} rejected (403). Check COC_EMAIL / COC_PASSWORD.")
    if not resp.ok:
        raise CocAuthError(f"{action} failed HTTP {resp.status_code}: {body}")
    if isinstance(body, dict) and str(body.get("error") or "").lower() not in ("", "null", "none"):
        raise CocAuthError(f"{action} error: {body}")
    return body if isinstance(body, dict) else {}


def login(session: requests.Session, email: str, password: str) -> str:
    resp = session.post(
        LOGIN_URL,
        json={"email": email, "password": password},
        timeout=TIMEOUT,
    )
    body = _require_ok(resp, "Developer login")
    token = body.get("temporaryAPIToken")
    if not token:
        raise CocAuthError("Developer login did not return temporaryAPIToken.")
    return token


def list_keys(session: requests.Session) -> list[dict[str, Any]]:
    resp = session.post(KEY_LIST_URL, json={}, timeout=TIMEOUT)
    body = _require_ok(resp, "List API keys")
    keys = body.get("keys") or []
    if isinstance(keys, dict):
        keys = list(keys.values())
    return list(keys)


def _extract_token(blob: Any) -> str | None:
    if isinstance(blob, str) and blob:
        return blob
    if isinstance(blob, dict):
        inner = blob.get("key")
        if isinstance(inner, str) and inner:
            return inner
        if isinstance(inner, dict) and isinstance(inner.get("key"), str):
            return inner["key"]
    return None


def public_ipv4() -> str | None:
    try:
        resp = requests.get("https://api.ipify.org", timeout=10)
        if resp.ok:
            ip = resp.text.strip()
            if ip.count(".") == 3:
                return ip
    except requests.RequestException:
        return None
    return None


def create_key(session: requests.Session, name: str, ips: list[str]) -> str:
    unique_ips = list(dict.fromkeys(ip for ip in ips if ip))
    resp = session.post(
        KEY_CREATE_URL,
        json={
            "name": name,
            "description": f"GitHub Actions {','.join(unique_ips)} @ {datetime.now(timezone.utc).isoformat()}",
            "cidrRanges": unique_ips,
            "scopes": ["clash"],
        },
        timeout=TIMEOUT,
    )
    body = _require_ok(resp, "Create API key")
    token = _extract_token(body) or _extract_token(body.get("created"))
    if not token:
        raise CocAuthError(f"Create API key returned no token: {body}")
    return token


def revoke_key(session: requests.Session, key_id: str) -> None:
    resp = session.post(KEY_REVOKE_URL, json={"id": key_id}, timeout=TIMEOUT)
    _require_ok(resp, f"Revoke API key {key_id}")


def _key_has_ip(key: dict[str, Any], ip: str) -> bool:
    ranges = key.get("cidrRanges") or key.get("cidr_ranges") or []
    for cidr in ranges:
        if str(cidr).split("/")[0] == ip:
            return True
    return False


def rotate_for_current_ip(
    email: str,
    password: str,
    key_name: str = DEFAULT_KEY_NAME,
) -> tuple[str, str]:
    """Return (api_token, runner_ip) valid for this machine's current public IP.

    Rotation policy:
    - Reuse an existing `key_name` key if it already allows this IP
    - Otherwise revoke stale `key_name` keys and create one for this IP
    - Never revoke keys with a different name
    """
    if not email or not password:
        raise CocAuthError("COC_EMAIL and COC_PASSWORD are required.")

    session = requests.Session()
    session.headers.update({"Accept": "application/json", "Content-Type": "application/json"})

    temp = login(session, email, password)
    ip = ip_from_temporary_token(temp)
    extra = public_ipv4()
    ips = [ip] + ([extra] if extra and extra != ip else [])
    log.info("Runner IP (as seen by CoC): %s extra=%s", ip, extra)

    keys = list_keys(session)
    ours = [k for k in keys if k.get("name") == key_name]
    others = [k for k in keys if k.get("name") != key_name]

    for key in ours:
        token = key.get("key")
        if token and any(_key_has_ip(key, candidate) for candidate in ips):
            log.info("Reusing existing key %s for IPs %s", key.get("id"), ips)
            return str(token), ip

    for key in ours:
        kid = key.get("id")
        if not kid:
            continue
        log.info("Revoking stale key %s (IPs=%s)", kid, key.get("cidrRanges"))
        revoke_key(session, str(kid))

    remaining = len(others)
    if remaining >= MAX_KEYS:
        raise CocAuthError(
            f"Developer account already has {MAX_KEYS} keys, none named {key_name!r}. "
            f"Delete an unused key at developer.clashofclans.com and re-run."
        )

    token = create_key(session, key_name, ips)
    time.sleep(2)
    keys = list_keys(session)
    for key in keys:
        listed = key.get("key")
        if listed and key.get("name") == key_name and any(_key_has_ip(key, candidate) for candidate in ips):
            log.info("Created key %s for IPs %s", key_name, ips)
            return str(listed), ip
    log.info("Created key %s for IPs %s (using create response)", key_name, ips)
    return token, ip


def token_from_env() -> str:
    email = os.environ.get("COC_EMAIL", "").strip()
    password = os.environ.get("COC_PASSWORD", "")
    key_name = os.environ.get("COC_KEY_NAME", DEFAULT_KEY_NAME).strip() or DEFAULT_KEY_NAME
    token, ip = rotate_for_current_ip(email, password, key_name=key_name)
    # Expose IP for logs/tests without printing the token
    os.environ["COC_RUNNER_IP"] = ip
    return token
