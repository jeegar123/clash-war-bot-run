"""Discord bot: ranked league, ranked attacks and defenses, Copy Army links.

Commands:
  /player   tag                      profile, league group rank, clan rank, war attacks, ranked summary, last ranked attacks
  /rank     tag                      this week's ranked league group: rank, totals and a Battle Log picture
  /attacks  tag [count] [mode]       up to 24 attacks with armies, paged
  /defenses tag [count] [mode]       up to 24 defenses (attacker's army), paged
  /ranked   tag                      ranked stats, then every offense + defense, one line each
  /help                              commands, options and the KC clan tags

Battles come from /players/{tag}/battlelog. battleType "ranked" is a ranked
league battle and "legend" is a Legend League battle; both count as ranked.
"homeVillage" is a regular multiplayer battle.

Runs inside a GitHub Actions job (see .github/workflows/player-bot.yml) for up
to RUN_SECONDS, then logs out just before GitHub's 6-hour job limit; the
workflow then starts the next run, so the bot stays online. The Clash API key is
rotated onto the runner's IP at startup under its own key name, so it never
revokes the war bot's key.

Env:
  DISCORD_BOT_TOKEN   bot token (required)
  COC_EMAIL / COC_PASSWORD   developer.clashofclans.com login (required)
  COC_KEY_NAME        default clash-player-bot
  DISCORD_GUILD_ID    optional: register commands in this server instantly
  RUN_SECONDS         default 21000 (5h50m, under the 6h job limit)
  LOGO_URL            embed logo, default the KC logo
  FIREBASE_DATABASE_URL  optional: clan names in /help (admin/clan_live)
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
from io import BytesIO
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.parse import quote

import aiohttp
import discord
from discord import app_commands

import army as armies
import clan_info as ci
import league_card as lc
from coc_ip_rotation import rotate_for_current_ip
from units import Units

import utils.transport
import utils.session
log = logging.getLogger("player_bot")

API = "https://api.clashofclans.com/v1"
DEFAULT_KEY_NAME = "clash-player-bot"
DEFAULT_LOGO = "https://krazy-canucks.cleardraft-cnsw.workers.dev/img/kc.png"
BRAND = "Krazy Canucks"
PLAYER_RECENT = 3
PAGE_SIZE = 4
MAX_COUNT = 24
FIELD_LIMIT = 1024
EMBED_LIMIT = 5800  # Discord caps the whole embed at 6000 characters
PROFILE_LINK = "https://link.clashofclans.com/en?action=OpenPlayerProfile&tag="
MODES = {"ranked": "ranked", "regular": "regular", "all": "all"}
MODE_LABEL = {"ranked": "ranked", "regular": "regular", "all": ""}


# ---------- pure helpers (tested) ----------

def normalize_tag(raw: str) -> str | None:
    tag = re.sub(r"[^0-9A-Z]", "", (raw or "").upper().replace("O", "0"))
    return f"#{tag}" if 3 <= len(tag) <= 12 else None


def battle_time(b: dict[str, Any]) -> datetime | None:
    try:
        return datetime.strptime(b["battleTimestamp"], "%Y%m%dT%H%M%S.%fZ").replace(tzinfo=timezone.utc)
    except (KeyError, TypeError, ValueError):
        return None


# Legend League players' battles come back as "legend", not "ranked".
RANKED_TYPES = {"ranked", "legend"}


def is_ranked(b: dict[str, Any]) -> bool:
    return str(b.get("battleType") or "").lower() in RANKED_TYPES


def mode_matches(b: dict[str, Any], mode: str) -> bool:
    kind = b.get("battleType")
    if kind == "builderBase":
        return False
    if mode == "ranked":
        return is_ranked(b)
    if mode == "regular":
        return not is_ranked(b)
    return True


def pick_battles(items: list[dict[str, Any]], defenses: bool = False, mode: str = "ranked", limit: int | None = 5) -> list[dict[str, Any]]:
    """Newest first: the player's attacks, or defenses (the attacker's army)."""
    want_attack = not defenses
    rows = [b for b in items or [] if bool(b.get("attack")) == want_attack and mode_matches(b, mode)]
    rows.sort(key=lambda b: battle_time(b) or datetime.min.replace(tzinfo=timezone.utc), reverse=True)
    return rows if limit is None else rows[:limit]


def summary(battles: list[dict[str, Any]]) -> dict[str, Any]:
    n = len(battles)
    total = sum(int(b.get("stars") or 0) for b in battles)
    return {
        "count": n,
        "stars": total,
        "triples": sum(1 for b in battles if int(b.get("stars") or 0) == 3),
        "avg_stars": total / n if n else 0.0,
        "avg_pct": sum(int(b.get("destructionPercentage") or 0) for b in battles) / n if n else 0.0,
    }


def summary_line(s: dict[str, Any], defenses: bool = False) -> str:
    if not s["count"]:
        return "none in the battle log"
    stars_word = "stars given up" if defenses else "stars"
    return (f"**{s['count']}** battles · **{s['stars']}** {stars_word} (avg {s['avg_stars']:.2f}) · "
            f"**{s['triples']}** × 3★ · avg **{s['avg_pct']:.0f}%**")


def stars(n: Any) -> str:
    n = max(0, min(3, int(n or 0)))
    return "★" * n + "☆" * (3 - n)


def battle_title(b: dict[str, Any], index: int, defenses: bool) -> str:
    who = b.get("opponentName") or b.get("opponentPlayerTag") or "?"
    th = b.get("opponentTownHallLevel")
    vs = "by" if defenses else "vs"
    th_txt = f" (TH{th})" if th else ""
    kind = " · ranked" if is_ranked(b) else " · regular"
    return f"#{index} {stars(b.get('stars'))} {b.get('destructionPercentage', 0)}% {vs} {who}{th_txt}{kind}"[:256]


def compact_line(b: dict[str, Any], defenses: bool) -> str:
    when = battle_time(b)
    ts = f" · <t:{int(when.timestamp())}:R>" if when else ""
    who = (b.get("opponentName") or "?")[:20]
    th = b.get("opponentTownHallLevel")
    vs = "by" if defenses else "vs"
    return f"{stars(b.get('stars'))} `{int(b.get('destructionPercentage') or 0):>3}%` {vs} {who}{f' TH{th}' if th else ''}{ts}"


def battle_value(b: dict[str, Any], icon: Callable[[int], str]) -> str:
    when = battle_time(b)
    head = f"<t:{int(when.timestamp())}:R>" if when else ""
    parsed = armies.parse(b.get("armyShareCode"))
    if parsed.empty:
        return (head + "\nArmy not available").strip()
    head = f"{head} · [Copy army]({parsed.link})".lstrip(" ·")
    for show_cc in (True, False):
        text = f"{head}\n{armies.render(parsed, icon, show_cc=show_cc)}"
        if len(text) <= FIELD_LIMIT:
            return text
    return text[: FIELD_LIMIT - 1] + "…"


def league_of(player: dict[str, Any]) -> tuple[str, str | None]:
    tier = player.get("leagueTier") or {}
    icons = tier.get("iconUrls") or {}
    return tier.get("name") or "Unranked", icons.get("large") or icons.get("small")


def chunk_lines(lines: list[str], limit: int = FIELD_LIMIT) -> list[str]:
    chunks, cur = [], ""
    for line in lines:
        if cur and len(cur) + 1 + len(line) > limit:
            chunks.append(cur)
            cur = line
        else:
            cur = f"{cur}\n{line}" if cur else line
    if cur:
        chunks.append(cur)
    return chunks


def base_embed(player: dict[str, Any], logo: str | None) -> discord.Embed:
    league, league_icon = league_of(player)
    tag = player.get("tag", "")
    embed = discord.Embed(
        title=f"{player.get('name', '?')} {tag}",
        url=PROFILE_LINK + quote(tag.lstrip("#")),
        colour=discord.Colour.gold(),
    )
    if logo:
        embed.set_author(name=BRAND, icon_url=logo)
    if league_icon:
        embed.set_thumbnail(url=league_icon)
    clan = player.get("clan") or {}
    lines = [
        f"**League:** {league}",
        f"**Trophies:** {player.get('trophies', 0):,} (best {player.get('bestTrophies', 0):,}) · **TH** {player.get('townHallLevel', '?')}",
    ]
    if clan.get("name"):
        role = ci.role_name(player.get("role"))
        lines.insert(1, f"**Clan:** {clan['name']} {clan.get('tag', '')}" + (f" · {role}" if role else ""))
    embed.description = "\n".join(lines)
    return embed


def footer(embed: discord.Embed, text: str, logo: str | None) -> discord.Embed:
    embed.set_footer(text=text, icon_url=logo or None)
    return embed


def add_battle_fields(embed: discord.Embed, battles: list[dict[str, Any]], icon, defenses: bool, start: int = 1) -> None:
    for i, b in enumerate(battles, start):
        name, value = battle_title(b, i, defenses), battle_value(b, icon)
        if len(embed) + len(name) + len(value) > EMBED_LIMIT:
            break
        embed.add_field(name=name, value=value, inline=False)


def add_clan_fields(embed: discord.Embed, player: dict[str, Any], ctx: dict[str, Any]) -> None:
    """League group rank, clan rank and war attacks side by side, then the war itself."""
    clan_tag = (player.get("clan") or {}).get("tag")
    rank = ci.clan_rank(ctx.get("clan"), player.get("tag", ""))
    war = ci.war_attacks(ctx.get("war"), player.get("tag", ""), clan_tag)
    if not clan_tag:
        attacks = "Not in a clan"
    elif war:
        attacks = ci.attacks_text(war)
    else:
        attacks = ctx.get("war_note") or ci.attacks_text(None)
    embed.add_field(name="🏆 League group", value=lc.rank_text(ctx.get("league")), inline=True)
    embed.add_field(name="🏅 Clan rank", value=ci.rank_text(rank, in_clan=bool(clan_tag)), inline=True)
    embed.add_field(name="⚔️ War attacks", value=attacks, inline=True)
    if war:
        embed.add_field(name=ci.war_title(war), value=ci.war_lines(war), inline=False)


def player_embed(player: dict[str, Any], items: list[dict[str, Any]], icon, logo: str | None = None,
                 ctx: dict[str, Any] | None = None) -> discord.Embed:
    embed = base_embed(player, logo)
    if ctx is not None:
        add_clan_fields(embed, player, ctx)
    off = pick_battles(items, mode="ranked", limit=None)
    dfn = pick_battles(items, defenses=True, mode="ranked", limit=None)
    embed.add_field(name="Ranked offense", value=summary_line(summary(off)), inline=False)
    embed.add_field(name="Ranked defense", value=summary_line(summary(dfn), defenses=True), inline=False)
    recent = off[:PLAYER_RECENT]
    if recent:
        add_battle_fields(embed, recent, icon, defenses=False)
    else:
        embed.add_field(name="Recent ranked attacks", value="No ranked attacks in the battle log.", inline=False)
    return footer(embed, "/rank · /attacks · /defenses · /ranked for more", logo)


def battles_embed(player, battles, icon, defenses: bool, mode: str, page: int, logo: str | None = None) -> discord.Embed:
    embed = base_embed(player, logo)
    label = f"{MODE_LABEL[mode]} {'defenses' if defenses else 'attacks'}".strip()
    pages = max(1, -(-len(battles) // PAGE_SIZE))
    page = max(0, min(page, pages - 1))
    chunk = battles[page * PAGE_SIZE:(page + 1) * PAGE_SIZE]
    if not chunk:
        embed.add_field(name=f"Last {label}", value=f"No {label} in the battle log.", inline=False)
    else:
        embed.add_field(name=f"Last {len(battles)} {label}", value=summary_line(summary(battles), defenses), inline=False)
        add_battle_fields(embed, chunk, icon, defenses, start=page * PAGE_SIZE + 1)
    text = f"Page {page + 1}/{pages}" + (" · army = what the attacker used" if defenses else "")
    return footer(embed, text, logo)


def season_lines(player: dict[str, Any]) -> list[str]:
    """Ranked numbers from the player profile, shown even when the battle log has none."""
    lines = [f"**Attack wins:** {player.get('attackWins', 0)} · **Defense wins:** {player.get('defenseWins', 0)} (this season)"]
    legend = player.get("legendStatistics") or {}
    if legend.get("legendTrophies") is not None:
        lines.append(f"**Legend trophies:** {legend['legendTrophies']:,}")
    for key, label in (("currentSeason", "This season"), ("previousSeason", "Last season"), ("bestSeason", "Best season")):
        season = legend.get(key) or {}
        if season.get("trophies") is None:
            continue
        rank = f" · rank {season['rank']:,}" if season.get("rank") else ""
        sid = f" ({season['id']})" if season.get("id") else ""
        lines.append(f"**{label}{sid}:** {season['trophies']:,} trophies{rank}")
    return lines


def log_breakdown(items: list[dict[str, Any]]) -> str:
    """Why a ranked list is empty: what the battle log holds instead."""
    if not items:
        return "The battle log is empty right now."
    counts: dict[str, int] = {}
    for b in items:
        kind = str(b.get("battleType") or "unknown")
        counts[kind] = counts.get(kind, 0) + 1
    parts = ", ".join(f"{n} {kind}" for kind, n in sorted(counts.items(), key=lambda kv: -kv[1]))
    return f"No ranked battles. The battle log has {len(items)}: {parts}."


def ranked_embed(player: dict[str, Any], items: list[dict[str, Any]], logo: str | None = None) -> discord.Embed:
    embed = base_embed(player, logo)
    embed.add_field(name="Ranked stats", value="\n".join(season_lines(player))[:FIELD_LIMIT], inline=False)
    if not any(is_ranked(b) for b in items or []):
        embed.add_field(name="Battle log", value=log_breakdown(items)[:FIELD_LIMIT], inline=False)
    for defenses, title in ((False, "Offense"), (True, "Defense")):
        rows = pick_battles(items, defenses=defenses, mode="ranked", limit=None)
        embed.add_field(name=f"Ranked {title.lower()} — summary", value=summary_line(summary(rows), defenses), inline=False)
        chunks = chunk_lines([compact_line(b, defenses) for b in rows])
        for n, chunk in enumerate(chunks):
            name = title if n == 0 else f"{title} (cont.)"
            if len(embed) + len(name) + len(chunk) > EMBED_LIMIT:
                break
            embed.add_field(name=name, value=chunk, inline=False)
    return footer(embed, "Current ranked battles in the battle log, newest first", logo)


def rank_embed(player: dict[str, Any], info: dict[str, Any] | None, logo: str | None = None) -> discord.Embed:
    """This week's ranked league group. The Battle Log picture is attached by the command."""
    embed = base_embed(player, logo)
    if not info:
        embed.add_field(name="League group", value="Not in a ranked league group this week.", inline=False)
        return footer(embed, "Ranked league group · this week", logo)
    embed.add_field(name="🏆 Group rank", value=f"**#{info['rank']}** of {info['size']}" if info.get("rank") else "Not found", inline=True)
    embed.add_field(name="Total", value=f"**{info['total']:,}** 🏆", inline=True)
    embed.add_field(name="Battles", value=f"**{len(info['attacks'])}** attacks · **{len(info['defenses'])}** defenses", inline=True)
    embed.add_field(name="This week", value="\n".join(lc.standing_lines(info))[:FIELD_LIMIT], inline=False)
    return footer(embed, "Ranked league group · this week · gold = 3★ attack, red = no trophies", logo)


def help_embed(clans: list[dict[str, str]], logo: str | None = None) -> discord.Embed:
    embed = discord.Embed(title="Player Bot — help", colour=discord.Colour.gold())
    if logo:
        embed.set_author(name=BRAND, icon_url=logo)
        embed.set_thumbnail(url=logo)
    embed.description = (
        "**/player** `tag` — league group rank, clan rank, war attacks, ranked summary, last 3 ranked attacks with armies\n"
        "**/rank** `tag` — this week's ranked league group: your rank, totals and a Battle Log picture\n"
        "**/attacks** `tag` `[count]` `[mode]` — last attacks with the army used and Copy Army buttons\n"
        "**/defenses** `tag` `[count]` `[mode]` — last defenses, with the army the attacker used\n"
        "**/ranked** `tag` — season stats, every ranked offense and defense, one line each, with totals\n"
        "**/help** — this message"
    )
    embed.add_field(
        name="Options",
        value=(
            "`tag` — player tag, e.g. `#2PP` (the # is optional)\n"
            f"`count` — how many battles, 1–{MAX_COUNT} (default 5)\n"
            "`mode` — `ranked` (default), `regular` (normal multiplayer) or `all`"
        ),
        inline=False,
    )
    if clans:
        embed.add_field(name="Krazy Canucks clans", value="\n".join(f"**{c['name']}** `{c['tag']}`" for c in clans)[:FIELD_LIMIT], inline=False)
    return footer(embed, "Copy army opens the army in Clash of Clans", logo)


def copy_buttons(battles: list[dict[str, Any]], start: int = 1, row: int | None = None) -> list[discord.ui.Button]:
    out = []
    for i, b in enumerate(battles, start):
        parsed = armies.parse(b.get("armyShareCode"))
        if not parsed.empty:
            out.append(discord.ui.Button(label=f"Copy army #{i}", url=parsed.link, style=discord.ButtonStyle.link, row=row))
    return out[:5]


# Clans left out of /help. #YUURVP2R is Feed The Legion, which the site sync no
# longer updates; its old entry may still be in Firebase.
HELP_HIDDEN_TAGS = {"#YUURVP2R"}


def clans_from_firebase(data: Any) -> list[dict[str, str]]:
    out = []
    for c in (data or {}).values() if isinstance(data, dict) else []:
        if isinstance(c, dict) and c.get("tag") and str(c["tag"]).upper() not in HELP_HIDDEN_TAGS:
            out.append({"name": c.get("name") or c["tag"], "tag": c["tag"]})
    return sorted(out, key=lambda c: c["name"].lower())


# ---------- Clash API ----------

class CocError(RuntimeError):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class Coc:
    def __init__(self, session: aiohttp.ClientSession, email: str, password: str, key_name: str):
        self.session, self.email, self.password, self.key_name = session, email, password, key_name
        self.token: str | None = None

    async def rotate(self) -> None:
        self.token, ip = await asyncio.to_thread(rotate_for_current_ip, self.email, self.password, self.key_name)
        log.info("Clash API key ready for %s", ip)

    async def get(self, path: str, retry: bool = True) -> Any:
        if not self.token:
            await self.rotate()
        headers = {"Authorization": f"Bearer {self.token}", "Accept": "application/json"}
        async with self.session.get(f"{API}/{path}", headers=headers, timeout=aiohttp.ClientTimeout(total=20)) as resp:
            if resp.status == 403 and retry:
                await self.rotate()
                return await self.get(path, retry=False)
            if resp.status != 200:
                body = await resp.json(content_type=None) if resp.content_type == "application/json" else {}
                raise CocError(resp.status, (body or {}).get("message") or resp.reason or "error")
            return await resp.json(content_type=None)

    async def player(self, tag: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        enc = quote(tag, safe="")
        player, battlelog = await asyncio.gather(self.get(f"players/{enc}"), self.get(f"players/{enc}/battlelog"))
        return player, (battlelog or {}).get("items") or []

    async def league_group(self, player: dict[str, Any]) -> dict[str, Any] | None:
        """This week's ranked league group, scoped to the player (their attack and defense logs)."""
        group, season = player.get("currentLeagueGroupTag"), player.get("currentLeagueSeasonId")
        if not group or not season:
            return None
        path = (f"leaguegroup/{quote(str(group), safe='')}/{quote(str(season), safe='')}"
                f"?playerTag={quote(player.get('tag', ''), safe='')}")
        return await self.get(path, retry=False)

    async def clan(self, tag: str) -> dict[str, Any]:
        return await self.get(f"clans/{quote(tag, safe='')}")

    async def war(self, tag: str) -> tuple[dict[str, Any] | None, str | None]:
        """(the clan's current war or CWL war, a note when there's none to show)."""
        private = False
        try:
            # No key rotation here: a 403 means the war log is private, and the
            # player lookup just before has already checked the key.
            war = await self.get(f"clans/{quote(tag, safe='')}/currentwar", retry=False)
            if (war or {}).get("state") in ci.ACTIVE_STATES:
                return war, None
        except CocError as exc:
            if exc.status not in (403, 404):
                raise
            private = exc.status == 403
        cwl = await self.cwl_war(tag)
        if cwl:
            return cwl, None
        return None, ("War log is private" if private else None)

    async def cwl_war(self, tag: str) -> dict[str, Any] | None:
        try:
            group = await self.get(f"clans/{quote(tag, safe='')}/currentwar/leaguegroup", retry=False)
        except CocError:
            return None
        if (group or {}).get("state") == "ended":
            return None
        rounds = [[t for t in r.get("warTags") or [] if t and t not in ("#0", "0")] for r in group.get("rounds") or []]
        wars_by_round = []
        for tags in [r for r in rounds if r][::-1][:2]:  # the newest two rounds: tomorrow's prep and today's battle
            got = await asyncio.gather(*(self.get(f"clanwarleagues/wars/{quote(t, safe='')}", retry=False) for t in tags),
                                       return_exceptions=True)
            wars_by_round.append([w for w in got if isinstance(w, dict)])
        return ci.pick_cwl_war(wars_by_round, tag)


# ---------- bot ----------

class PlayerBot(discord.Client):
    def __init__(self) -> None:
        super().__init__(intents=discord.Intents.none())
        self.tree = app_commands.CommandTree(self)
        self.units = Units()
        self.session: aiohttp.ClientSession | None = None
        self.coc: Coc | None = None
        self.logo = os.environ.get("LOGO_URL", "").strip() or DEFAULT_LOGO
        self.clans: list[dict[str, str]] = []

    async def setup_hook(self) -> None:
        self.session = aiohttp.ClientSession()
        self.coc = Coc(
            self.session,
            os.environ.get("COC_EMAIL", "").strip(),
            os.environ.get("COC_PASSWORD", ""),
            os.environ.get("COC_KEY_NAME", "").strip() or DEFAULT_KEY_NAME,
        )
        await self.coc.rotate()
        await self.units.load(self.session, self)
        await self.load_clans()
        self.loop.create_task(self.units.sync_all(self.session, self))

        guild_id = os.environ.get("DISCORD_GUILD_ID", "").strip()
        if guild_id.isdigit():
            guild = discord.Object(id=int(guild_id))
            self.tree.copy_global_to(guild=guild)
            await self.tree.sync(guild=guild)
            log.info("commands synced to guild %s", guild_id)
        else:
            await self.tree.sync()
            log.info("commands synced globally")

        run_seconds = int(os.environ.get("RUN_SECONDS", "21000") or 21000)
        self.loop.create_task(self._stop_after(run_seconds))

    async def load_clans(self) -> None:
        base = os.environ.get("FIREBASE_DATABASE_URL", "").strip().rstrip("/")
        if not base:
            log.info("FIREBASE_DATABASE_URL not set: /help shows no clan list")
            return
        try:
            async with self.session.get(f"{base}/admin/clan_live/clans.json", timeout=aiohttp.ClientTimeout(total=20)) as resp:
                self.clans = clans_from_firebase(await resp.json(content_type=None)) if resp.status == 200 else []
            log.info("clans for /help: %s", len(self.clans))
        except Exception as exc:
            log.warning("clan list unavailable: %s", exc)

    async def _stop_after(self, seconds: int) -> None:
        await asyncio.sleep(seconds)
        log.info("run time over (%ss), going offline", seconds)
        await self.close()

    async def close(self) -> None:
        if self.session and not self.session.closed:
            await self.session.close()
        await super().close()

    async def on_ready(self) -> None:
        log.info("online as %s", self.user)
        await self.change_presence(activity=discord.Game(name="/help"))


bot = PlayerBot()


class Pager(discord.ui.View):
    """◀ ▶ through battles, with Copy Army buttons for the battles on screen."""

    def __init__(self, player, battles, defenses: bool, mode: str):
        super().__init__(timeout=900)
        self.player, self.battles, self.defenses, self.mode = player, battles, defenses, mode
        self.page = 0
        self.pages = max(1, -(-len(battles) // PAGE_SIZE))
        self.rebuild()

    def embed(self) -> discord.Embed:
        return battles_embed(self.player, self.battles, bot.units.icon, self.defenses, self.mode, self.page, bot.logo)

    def rebuild(self) -> None:
        self.clear_items()
        if self.pages > 1:
            prev = discord.ui.Button(label="◀", style=discord.ButtonStyle.secondary, disabled=self.page == 0, row=0)
            nxt = discord.ui.Button(label="▶", style=discord.ButtonStyle.secondary, disabled=self.page >= self.pages - 1, row=0)
            prev.callback = self._go(-1)
            nxt.callback = self._go(1)
            self.add_item(prev)
            self.add_item(nxt)
        start = self.page * PAGE_SIZE
        for b in copy_buttons(self.battles[start:start + PAGE_SIZE], start=start + 1, row=1):
            self.add_item(b)

    def _go(self, step: int):
        async def callback(interaction: discord.Interaction) -> None:
            self.page = max(0, min(self.pages - 1, self.page + step))
            self.rebuild()
            await interaction.response.edit_message(embed=self.embed(), view=self)
        return callback


async def lookup(interaction: discord.Interaction, tag: str):
    """Validate, defer and fetch. Returns (player, battlelog) or None after replying."""
    norm = normalize_tag(tag)
    if not norm:
        await interaction.response.send_message("That doesn't look like a player tag. Example: `#2PP`", ephemeral=True)
        return None
    await interaction.response.defer(thinking=True)
    try:
        return await bot.coc.player(norm)
    except CocError as exc:
        msg = {404: f"No player found with tag `{norm}`.", 503: "Clash of Clans is in maintenance. Try again later."}
        await interaction.followup.send(msg.get(exc.status, f"Clash API error {exc.status}: {exc}"))
    except Exception:
        log.exception("player lookup failed")
        await interaction.followup.send("Couldn't reach the Clash API. Try again in a minute.")
    return None


async def ensure_icons(battles) -> None:
    ids: set[int] = set()
    for b in battles:
        ids |= armies.all_ids(armies.parse(b.get("armyShareCode")))
    await bot.units.ensure(bot.session, bot, ids)


MODE_CHOICES = [app_commands.Choice(name=n, value=v) for n, v in (("ranked", "ranked"), ("regular", "regular"), ("all", "all"))]
TAG_HELP = "Player tag, e.g. #2PP"


async def _none() -> None:
    return None


async def clan_context(player: dict[str, Any]) -> dict[str, Any]:
    """League group, clan and current war. Never fails /player: missing parts just show as unavailable."""
    tag = (player.get("clan") or {}).get("tag")
    league, clan, war = await asyncio.gather(
        bot.coc.league_group(player),
        bot.coc.clan(tag) if tag else _none(),
        bot.coc.war(tag) if tag else _none(),
        return_exceptions=True,
    )
    ctx: dict[str, Any] = {}
    if isinstance(league, dict):
        ctx["league"] = lc.group_info(league, player.get("tag", ""))
    elif isinstance(league, BaseException):
        log.warning("league group lookup failed for %s: %s", player.get("tag"), league)
    if not tag:
        return ctx
    if isinstance(clan, dict):
        ctx["clan"] = clan
    else:
        log.warning("clan lookup failed for %s: %s", tag, clan)
    if isinstance(war, tuple):
        ctx["war"], ctx["war_note"] = war
    else:
        log.warning("war lookup failed for %s: %s", tag, war)
        ctx["war_note"] = "Not available"
    return ctx


@bot.tree.command(name="player", description="League group rank, clan rank, war attacks and last ranked attacks")
@app_commands.describe(tag=TAG_HELP)
async def player_cmd(interaction: discord.Interaction, tag: str) -> None:
    got = await lookup(interaction, tag)
    if not got:
        return
    player, items = got
    recent = pick_battles(items, mode="ranked", limit=PLAYER_RECENT)
    ctx, _ = await asyncio.gather(clan_context(player), ensure_icons(recent))
    embed = player_embed(player, items, bot.units.icon, bot.logo, ctx=ctx)
    send: dict[str, Any] = {"embed": embed}
    buttons = copy_buttons(recent)
    if buttons:
        view = discord.ui.View(timeout=None)
        for b in buttons:
            view.add_item(b)
        send["view"] = view
    await interaction.followup.send(**send)


async def battles_command(interaction: discord.Interaction, tag: str, count: int, mode: str, defenses: bool) -> None:
    got = await lookup(interaction, tag)
    if not got:
        return
    player, items = got
    battles = pick_battles(items, defenses=defenses, mode=mode, limit=count)
    await ensure_icons(battles)
    pager = Pager(player, battles, defenses, mode)
    if pager.children:
        await interaction.followup.send(embed=pager.embed(), view=pager)
    else:
        await interaction.followup.send(embed=pager.embed())


@bot.tree.command(name="attacks", description="Last attacks with the army used and Copy Army buttons")
@app_commands.describe(tag=TAG_HELP, count=f"How many attacks, 1–{MAX_COUNT} (default 5)", mode="ranked (default), regular or all")
@app_commands.choices(mode=MODE_CHOICES)
async def attacks_cmd(interaction: discord.Interaction, tag: str, count: app_commands.Range[int, 1, MAX_COUNT] = 5,
                      mode: app_commands.Choice[str] | None = None) -> None:
    await battles_command(interaction, tag, count, mode.value if mode else "ranked", defenses=False)


@bot.tree.command(name="defenses", description="Last defenses, with the army the attacker used")
@app_commands.describe(tag=TAG_HELP, count=f"How many defenses, 1–{MAX_COUNT} (default 5)", mode="ranked (default), regular or all")
@app_commands.choices(mode=MODE_CHOICES)
async def defenses_cmd(interaction: discord.Interaction, tag: str, count: app_commands.Range[int, 1, MAX_COUNT] = 5,
                       mode: app_commands.Choice[str] | None = None) -> None:
    await battles_command(interaction, tag, count, mode.value if mode else "ranked", defenses=True)


@bot.tree.command(name="ranked", description="Ranked history: every offense and defense, one line each, with totals")
@app_commands.describe(tag=TAG_HELP)
async def ranked_cmd(interaction: discord.Interaction, tag: str) -> None:
    got = await lookup(interaction, tag)
    if got:
        player, items = got
        await interaction.followup.send(embed=ranked_embed(player, items, bot.logo))


@bot.tree.command(name="rank", description="This week's ranked league group: rank, totals and a Battle Log picture")
@app_commands.describe(tag=TAG_HELP)
async def rank_cmd(interaction: discord.Interaction, tag: str) -> None:
    norm = normalize_tag(tag)
    if not norm:
        await interaction.response.send_message("That doesn't look like a player tag. Example: `#2PP`", ephemeral=True)
        return
    await interaction.response.defer(thinking=True)
    try:
        player = await bot.coc.get(f"players/{quote(norm, safe='')}")
    except CocError as exc:
        msg = {404: f"No player found with tag `{norm}`.", 503: "Clash of Clans is in maintenance. Try again later."}
        await interaction.followup.send(msg.get(exc.status, f"Clash API error {exc.status}: {exc}"))
        return
    except Exception:
        log.exception("player lookup failed")
        await interaction.followup.send("Couldn't reach the Clash API. Try again in a minute.")
        return
    info = None
    try:
        group = await bot.coc.league_group(player)
        info = lc.group_info(group, player.get("tag", "")) if group else None
    except Exception as exc:
        log.warning("league group lookup failed for %s: %s", norm, exc)
    embed = rank_embed(player, info, bot.logo)
    send: dict[str, Any] = {"embed": embed}
    if info:
        try:
            png = await asyncio.to_thread(lc.render, info, player.get("name", "?"), league_of(player)[0])
            send["file"] = discord.File(BytesIO(png), filename="battle-log.png")
            embed.set_image(url="attachment://battle-log.png")
        except Exception:
            log.exception("battle log picture failed")
    await interaction.followup.send(**send)


@bot.tree.command(name="help", description="All commands, options and the Krazy Canucks clan tags")
async def help_cmd(interaction: discord.Interaction) -> None:
    await interaction.response.send_message(embed=help_embed(bot.clans, bot.logo))


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    token = os.environ.get("DISCORD_BOT_TOKEN", "").strip()
    if not token:
        raise SystemExit("DISCORD_BOT_TOKEN is required")
    bot.run(token, log_handler=None)


if __name__ == "__main__":
    main()
