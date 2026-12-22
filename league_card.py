"""Ranked league group: the player's rank in the group and a Battle Log picture.

Data: GET /leaguegroup/{currentLeagueGroupTag}/{currentLeagueSeasonId}?playerTag=...
(both ids come from /players/{tag}). It returns
  members      playerTag, playerName, clanTag, clanName, leagueTrophies,
               attackWinCount, attackLoseCount, defenseWinCount, defenseLoseCount
  attackLogs   this player's attacks this week: opponentName, stars,
  defenseLogs  destructionPercentage, trophies, creationTime

The picture is a grid like the in-game Battle Log: attacks on the left, defenses
on the right, one tile per battle with its trophies and stars. Three-star
attacks are gold; defenses that gave nothing (and attacks that won nothing)
are red.
"""

from __future__ import annotations

from io import BytesIO
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont

COLS = 6
MIN_SLOTS = 24
TILE_W, TILE_H, GAP = 104, 88, 10
PAD, MID = 22, 26
SIDE_W = COLS * TILE_W + (COLS - 1) * GAP
W = PAD * 2 + SIDE_W * 2 + MID

FRAME = (58, 40, 36)
PANEL = (233, 226, 214)
BAND = (122, 34, 46)
BAND_DARK = (92, 24, 34)
SUBBAND = (104, 28, 40)
TILE = (214, 207, 196)
TILE_EDGE = (190, 182, 170)
EMPTY = (225, 219, 209)
GOLD_TILE = (244, 196, 86)
GOLD_EDGE = (252, 222, 128)
RED_TILE = (232, 150, 140)
RED_EDGE = (244, 180, 170)
STAR_ON = (255, 255, 255)
STAR_OFF = (150, 144, 136)
STAR_LINE = (96, 88, 80)
TROPHY = (246, 192, 44)
TROPHY_DARK = (176, 120, 20)
WHITE = (255, 255, 255)
INK = (40, 30, 28)
MUTED_LIGHT = (236, 206, 210)

FONT_PATHS = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
)


def _font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for p in FONT_PATHS:
        if Path(p).exists():
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def norm_tag(tag: Any) -> str:
    t = str(tag or "").strip().upper()
    return t if t.startswith("#") else f"#{t}"


# ---------- data (tested) ----------

def _battles(rows: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    out = [{
        "stars": max(0, min(3, int(r.get("stars") or 0))),
        "pct": int(r.get("destructionPercentage") or 0),
        "trophies": int(r.get("trophies") or 0),
        "opponent": r.get("opponentName"),
        "time": str(r.get("creationTime") or ""),
    } for r in rows or []]
    return sorted(out, key=lambda b: b["time"])  # oldest first, like the game fills its slots


def group_info(group: dict[str, Any] | None, player_tag: str) -> dict[str, Any] | None:
    """Rank in the group (by league trophies), totals and the week's battles."""
    if not group:
        return None
    members = list(group.get("members") or [])
    ranked = sorted(members, key=lambda m: -int(m.get("leagueTrophies") or 0))  # stable: ties keep the API's order
    tag = norm_tag(player_tag)
    rank, me, above = None, None, None
    for i, m in enumerate(ranked, 1):
        if norm_tag(m.get("playerTag")) == tag:
            rank, me = i, m
            above = ranked[i - 2] if i > 1 else None
            break
    attacks, defenses = _battles(group.get("attackLogs")), _battles(group.get("defenseLogs"))
    atk_total = sum(b["trophies"] for b in attacks)
    def_total = sum(b["trophies"] for b in defenses)
    total = int(me["leagueTrophies"]) if me and me.get("leagueTrophies") is not None else atk_total + def_total
    return {
        "rank": rank, "size": len(members), "total": total,
        "attacks": attacks, "defenses": defenses, "atk_total": atk_total, "def_total": def_total,
        "name": (me or {}).get("playerName"),
        "above": {"name": above.get("playerName") or "?", "trophies": int(above.get("leagueTrophies") or 0)} if above else None,
        "leader": {"name": ranked[0].get("playerName") or "?", "trophies": int(ranked[0].get("leagueTrophies") or 0)} if ranked else None,
    }


def rank_text(info: dict[str, Any] | None) -> str:
    if not info or not info.get("rank"):
        return "Not in a group"
    return f"**#{info['rank']}** of {info['size']} · {info['total']:,} 🏆"


def standing_lines(info: dict[str, Any]) -> list[str]:
    """Text under the picture: battles and wins, and the gap to the next rank up."""
    atk, dfn = info["attacks"], info["defenses"]
    lines = [
        f"**Attacks:** {len(atk)} · {sum(1 for b in atk if b['stars'] == 3)} × 3★ · {trophy_label(info['atk_total'])} 🏆",
        f"**Defenses:** {len(dfn)} · {sum(1 for b in dfn if b['trophies'] <= 0)} lost · {trophy_label(info['def_total'])} 🏆",
    ]
    above, leader = info.get("above"), info.get("leader")
    if info.get("rank") == 1:
        lines.append("**Top of the group** 👑")
    elif above:
        gap = above["trophies"] - info["total"]
        lines.append(f"**Next up:** #{info['rank'] - 1} {above['name'][:20]} · {gap:,} 🏆 ahead")
    if leader and info.get("rank") and info["rank"] > 2:
        lines.append(f"**Leader:** {leader['name'][:20]} · {leader['trophies']:,} 🏆")
    return lines


def trophy_label(n: int) -> str:
    return f"+{n}" if n > 0 else str(n)


def tile_kind(b: dict[str, Any] | None, defense: bool) -> str:
    if b is None:
        return "empty"
    if b["trophies"] <= 0:
        return "red"
    if not defense and b["stars"] == 3:
        return "gold"
    return "plain"


# ---------- drawing ----------

def _star(d: ImageDraw.ImageDraw, cx: float, cy: float, r: float, on: bool) -> None:
    from math import cos, pi, sin
    pts = []
    for i in range(10):
        rr = r if i % 2 == 0 else r * 0.45
        a = -pi / 2 + i * pi / 5
        pts.append((cx + rr * cos(a), cy + rr * sin(a)))
    d.polygon(pts, fill=STAR_ON if on else STAR_OFF, outline=STAR_LINE, width=2)


def _trophy(d: ImageDraw.ImageDraw, x: float, y: float, s: float) -> None:
    """A small cup: bowl, handles, stem and base. (x, y) is the top-left."""
    w = s
    d.ellipse((x - w * 0.12, y + s * 0.05, x + w * 0.22, y + s * 0.42), outline=TROPHY_DARK, width=max(2, int(s / 10)))
    d.ellipse((x + w * 0.78, y + s * 0.05, x + w * 1.12, y + s * 0.42), outline=TROPHY_DARK, width=max(2, int(s / 10)))
    d.pieslice((x + w * 0.08, y - s * 0.45, x + w * 0.92, y + s * 0.55), 0, 180, fill=TROPHY, outline=TROPHY_DARK, width=2)
    d.rectangle((x + w * 0.08, y, x + w * 0.92, y + s * 0.05), fill=TROPHY)
    d.rectangle((x + w * 0.42, y + s * 0.5, x + w * 0.58, y + s * 0.72), fill=TROPHY_DARK)
    d.rounded_rectangle((x + w * 0.22, y + s * 0.72, x + w * 0.78, y + s * 0.88), radius=2, fill=TROPHY, outline=TROPHY_DARK)


def _outlined(d: ImageDraw.ImageDraw, xy, text: str, font, fill=WHITE, anchor="la", stroke=3) -> None:
    d.text(xy, text, font=font, fill=fill, anchor=anchor, stroke_width=stroke, stroke_fill=INK)


def _tile(d: ImageDraw.ImageDraw, x: int, y: int, b: dict[str, Any] | None, defense: bool, font) -> None:
    kind = tile_kind(b, defense)
    fill, edge = {"empty": (EMPTY, TILE_EDGE), "plain": (TILE, TILE_EDGE),
                  "gold": (GOLD_TILE, GOLD_EDGE), "red": (RED_TILE, RED_EDGE)}[kind]
    d.rounded_rectangle((x + 2, y + 4, x + TILE_W + 2, y + TILE_H + 4), radius=12, fill=(0, 0, 0, 40))
    d.rounded_rectangle((x, y, x + TILE_W, y + TILE_H), radius=12, fill=fill, outline=edge, width=3)
    if b is None:
        return
    label = trophy_label(b["trophies"])
    _outlined(d, (x + TILE_W - 36, y + 24), label, font, anchor="rm")
    _trophy(d, x + TILE_W - 30, y + 12, 20)
    for i in range(3):
        _star(d, x + TILE_W / 2 + (i - 1) * 30, y + TILE_H - 25, 14, i < b["stars"])


def render(info: dict[str, Any], player_name: str, league: str | None = None) -> bytes:
    """The Battle Log picture as PNG bytes."""
    n = max(len(info["attacks"]), len(info["defenses"]))
    rows = max(MIN_SLOTS, -(-n // COLS) * COLS) // COLS
    head_h, sub_h = 92, 50
    grid_top = PAD + head_h + sub_h + 18
    H = grid_top + rows * TILE_H + (rows - 1) * GAP + PAD + 10

    img = Image.new("RGBA", (W, H), FRAME)
    d = ImageDraw.Draw(img, "RGBA")
    d.rounded_rectangle((8, 8, W - 8, H - 8), radius=22, fill=PANEL)

    big, mid, small, tile_font = _font(40), _font(28), _font(20), _font(26)
    # header band
    bw, bh = W - 2 * PAD, head_h + sub_h + 6
    band = Image.new("RGBA", (bw, bh), BAND)
    bd = ImageDraw.Draw(band)
    for i in range(0, bw + bh, 46):  # diagonal texture, clipped to the band's rounded corners
        bd.line((i, 0, i - bh, bh), fill=BAND_DARK, width=10)
    mask = Image.new("L", (bw, bh), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, bw - 1, bh - 1), radius=16, fill=255)
    img.paste(band, (PAD, PAD), mask)
    rank = f"#{info['rank']} " if info.get("rank") else ""
    _outlined(d, (PAD + 24, PAD + head_h // 2), f"{rank}{player_name}"[:28], big, anchor="lm")
    total = f"Total: {info['total']:,}"
    _outlined(d, (W // 2 + 40, PAD + head_h // 2), total, big, anchor="mm")
    tw = d.textlength(total, font=big)
    _trophy(d, W // 2 + 40 + tw / 2 + 14, PAD + head_h // 2 - 18, 36)
    right = f"{league} · {info['size']} players" if league else f"{info['size']} players"
    d.text((W - PAD - 24, PAD + head_h // 2), right, font=small, fill=MUTED_LIGHT, anchor="rm")

    # Attacks / Defenses bands
    sy = PAD + head_h
    for side, (label, value) in enumerate((("Attacks", info["atk_total"]), ("Defenses", info["def_total"]))):
        x0 = PAD + 10 + side * (SIDE_W + MID)
        d.rounded_rectangle((x0, sy, x0 + SIDE_W - 20, sy + sub_h - 4), radius=10, fill=SUBBAND)
        _outlined(d, (x0 + 16, sy + sub_h // 2 - 2), label, mid, anchor="lm")
        _trophy(d, x0 + SIDE_W - 62, sy + 10, 26)
        _outlined(d, (x0 + SIDE_W - 72, sy + sub_h // 2 - 2), trophy_label(value), mid, anchor="rm")

    # tiles
    for side, (battles, defense) in enumerate(((info["attacks"], False), (info["defenses"], True))):
        x0 = PAD + side * (SIDE_W + MID)
        for slot in range(rows * COLS):
            r, c = divmod(slot, COLS)
            b = battles[slot] if slot < len(battles) else None
            _tile(d, x0 + c * (TILE_W + GAP), grid_top + r * (TILE_H + GAP), b, defense, tile_font)

    out = BytesIO()
    img.convert("RGB").save(out, "PNG", optimize=True)
    return out.getvalue()
