"""Clan rank and war attacks for /player. Pure helpers, no Discord or network.

Where the numbers come from (official Clash of Clans API):
  clan rank   /clans/{tag} memberList[].clanRank and previousClanRank. The rank
              is the player's place in the clan by trophies; previousClanRank is
              where they were at the last season reset (0 = joined since).
  role        /players/{tag} role (member, admin = Elder, coLeader, leader).
  war attacks /clans/{tag}/currentwar members[].attacks with attacksPerMember.
              Needs the clan's war log to be public. During Clan War League the
              war comes from /clanwarleagues/wars/{warTag} (one attack a day).
  attack wins /players/{tag} attackWins: multiplayer wins this season.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

ROLE_NAMES = {"leader": "Leader", "coLeader": "Co-Leader", "admin": "Elder", "member": "Member"}
ACTIVE_STATES = {"preparation", "inWar", "warEnded"}


def norm_tag(tag: Any) -> str:
    t = str(tag or "").strip().upper()
    return t if t.startswith("#") else f"#{t}"


def role_name(role: Any) -> str | None:
    return ROLE_NAMES.get(str(role or ""))


def api_time(raw: Any) -> datetime | None:
    try:
        return datetime.strptime(str(raw), "%Y%m%dT%H%M%S.%fZ").replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def relative(raw: Any) -> str:
    """Discord's live "in 3 hours" / "2 hours ago" timestamp, or ""."""
    when = api_time(raw)
    return f"<t:{int(when.timestamp())}:R>" if when else ""


def stars(n: Any) -> str:
    n = max(0, min(3, int(n or 0)))
    return "★" * n + "☆" * (3 - n)


# ---------- clan rank ----------

def clan_rank(clan: dict[str, Any] | None, player_tag: str) -> dict[str, Any] | None:
    """The player's row in the clan's member list, or None if not found."""
    members = (clan or {}).get("memberList") or []
    want = norm_tag(player_tag)
    for m in members:
        if norm_tag(m.get("tag")) == want:
            return {
                "rank": int(m.get("clanRank") or 0),
                "previous": int(m.get("previousClanRank") or 0),
                "size": int((clan or {}).get("members") or len(members)),
                "trophies": int(m.get("trophies") or 0),
            }
    return None


def rank_movement(rank: int, previous: int) -> str:
    """▲2 when the player moved up since the season reset, ▼1 when down."""
    if not rank or not previous or rank == previous:
        return ""
    return f" ▲{previous - rank}" if previous > rank else f" ▼{rank - previous}"


def rank_text(info: dict[str, Any] | None, in_clan: bool = True) -> str:
    if not in_clan:
        return "Not in a clan"
    if not info or not info.get("rank"):
        return "Not available"
    medal = {1: "🥇 ", 2: "🥈 ", 3: "🥉 "}.get(info["rank"], "")
    return f"{medal}**#{info['rank']}** of {info['size']}{rank_movement(info['rank'], info['previous'])}"


# ---------- war attacks ----------

def _side_with(war: dict[str, Any], tag: str) -> tuple[dict[str, Any], dict[str, Any]] | None:
    """(the side the player is on, the other side)."""
    clan, opp = war.get("clan") or {}, war.get("opponent") or {}
    for side, other in ((clan, opp), (opp, clan)):
        if any(norm_tag(m.get("tag")) == tag for m in side.get("members") or []):
            return side, other
    return None


def war_attacks(war: dict[str, Any] | None, player_tag: str, clan_tag: str | None = None) -> dict[str, Any] | None:
    """What the player has done in the clan's current war, or None if there is none."""
    if not war or war.get("state") not in ACTIVE_STATES:
        return None
    tag = norm_tag(player_tag)
    cwl = bool(war.get("_cwl") or war.get("warTag"))
    allowed = int(war.get("attacksPerMember") or (1 if cwl else 2))
    found = _side_with(war, tag)
    info: dict[str, Any] = {
        "state": war["state"], "cwl": cwl, "allowed": allowed, "in_lineup": bool(found),
        "start": war.get("startTime"), "end": war.get("endTime"),
    }
    if not found:
        ours = norm_tag(clan_tag) if clan_tag else None
        clan, opp = war.get("clan") or {}, war.get("opponent") or {}
        other = opp if not ours or norm_tag(clan.get("tag")) == ours else clan
        info["opponent"] = other.get("name") or "?"
        return info
    side, other = found
    info["opponent"] = other.get("name") or "?"
    defenders = {norm_tag(m.get("tag")): m for m in other.get("members") or []}
    me = next(m for m in side.get("members") or [] if norm_tag(m.get("tag")) == tag)
    attacks = []
    for a in sorted(me.get("attacks") or [], key=lambda a: int(a.get("order") or 0)):
        d = defenders.get(norm_tag(a.get("defenderTag"))) or {}
        attacks.append({
            "stars": int(a.get("stars") or 0),
            "pct": int(a.get("destructionPercentage") or 0),
            "target_pos": d.get("mapPosition"),
            "target_th": d.get("townhallLevel"),
            "target": d.get("name"),
        })
    info.update({
        "position": me.get("mapPosition"),
        "attacks": attacks,
        "used": len(attacks),
        "stars": sum(a["stars"] for a in attacks),
        "pct": sum(a["pct"] for a in attacks),
    })
    return info


def attacks_text(info: dict[str, Any] | None) -> str:
    """Short value for the inline field: "1/2 used"."""
    if not info:
        return "No war right now"
    if not info["in_lineup"]:
        return "Not in this war"
    if info["state"] == "preparation":
        return f"0/{info['allowed']} · prep day"
    left = info["allowed"] - info["used"]
    tick = " ✅" if left <= 0 else ""
    return f"**{info['used']}/{info['allowed']}** used{tick}"


def war_title(info: dict[str, Any]) -> str:
    kind = "CWL war" if info["cwl"] else "War"
    stage = {"preparation": "preparation day", "inWar": "battle day", "warEnded": "ended"}[info["state"]]
    return f"{kind} vs {info['opponent']} · {stage}"[:256]


def war_lines(info: dict[str, Any]) -> str:
    """The war field: each attack, then what's left and when the war ends."""
    state = info["state"]
    if not info["in_lineup"]:
        line = "Not in the war lineup."
        if state == "preparation" and info.get("start"):
            line += f" Battle day starts {relative(info['start'])}."
        return line
    pos = f"Lineup **#{info['position']}**" if info.get("position") else "In the lineup"
    if state == "preparation":
        when = f" · battle day starts {relative(info['start'])}" if info.get("start") else ""
        return f"{pos}{when}\n{info['allowed']} attack{'s' if info['allowed'] != 1 else ''} to use."
    lines = [f"{pos} · **{info['stars']}★** earned"]
    for n, a in enumerate(info["attacks"], 1):
        target = f" → #{a['target_pos']}" if a.get("target_pos") else ""
        th = f" TH{a['target_th']}" if a.get("target_th") else ""
        name = f" {a['target'][:18]}" if a.get("target") else ""
        lines.append(f"`{n}` {stars(a['stars'])} `{a['pct']:>3}%`{target}{name}{th}")
    left = info["allowed"] - info["used"]
    if state == "inWar":
        ends = f" · war ends {relative(info['end'])}" if info.get("end") else ""
        lines.append((f"**{left} attack{'s' if left != 1 else ''} left**" if left > 0 else "All attacks used") + ends)
    elif left > 0:
        lines.append(f"{left} attack{'s' if left != 1 else ''} missed")
    return "\n".join(lines)[:1024]


def pick_cwl_war(wars_by_round: list[list[dict[str, Any]]], clan_tag: str) -> dict[str, Any] | None:
    """From CWL rounds, newest first, the clan's war in battle (or ended), else in preparation.

    The newest round is usually tomorrow's war still in preparation, so a war
    in battle one round earlier wins over it.
    """
    ours = norm_tag(clan_tag)
    fallback = None
    for wars in wars_by_round:
        for war in wars:
            clan, opp = war.get("clan") or {}, war.get("opponent") or {}
            if ours not in {norm_tag(clan.get("tag")), norm_tag(opp.get("tag"))}:
                continue
            war = dict(war, _cwl=True)
            if norm_tag(opp.get("tag")) == ours:
                war["clan"], war["opponent"] = opp, clan
            if war.get("state") in {"inWar", "warEnded"}:
                return war
            fallback = fallback or war
    return fallback
