// War reminders on the phones of players who asked for them on the website. Run by listen.js.
//
//   start   when battle day begins, to everybody in the lineup
//   attack  3 hours before the end, to everybody who still has an attack
//
// In the database, below admin_data/reminders:
//   phones/<id>  { players: { <playerKey>: true }, start, attack, seen }, written by the website's
//                server. id: the phone at Firebase Messaging. seen: when the site was last open there.
//   sent/<warId>_<kind>  when it was sent, so that a restart does not send it again
import { ACTIVE_WAR, apiTime } from './lib/playerLive.js';
import { managedClans } from './lib/mapping.js';
import { mapLimit, normalizeTag, tagToKey } from './lib/util.js';

export const REMINDERS = 'admin_data/reminders';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const LOOK_EVERY = 5 * MINUTE;
const KEEP_PHONE = 90 * DAY;
const KEEP_SENT = 7 * DAY;
const AT_ONCE = 5;
const TRIES = 6; // waits 2, 4, 6… minutes in between

// From when a reminder is sent, and until when it still helps if the bot was offline.
const KINDS = {
  start: { from: (war) => war.start, until: (war) => Math.min(war.start + 3 * HOUR, war.end - 3 * HOUR) },
  attack: { from: (war) => war.end - 3 * HOUR, until: (war) => war.end - 15 * MINUTE },
};
const isDue = (kind, war, now) => now >= KINDS[kind].from(war) && now < KINDS[kind].until(war);

const sameTag = (a, b) => normalizeTag(a) === normalizeTag(b);

/** One war from the game for one clan: { id, cwl, clan, start, end, players: [{ key, name, left }] }, or null. */
export function readWar(raw, tag, cwl) {
  const side = [raw?.clan, raw?.opponent].find((s) => s?.tag && sameTag(s.tag, tag));
  const [start, end] = [apiTime(raw?.startTime), apiTime(raw?.endTime)];
  if (!side || !start || !end || !ACTIVE_WAR.has(raw.state)) return null;
  const each = cwl ? 1 : Number(raw.attacksPerMember) || 2;
  return {
    id: `${tagToKey(tag)}_${start}`, // a clan has one war at a time
    cwl, start, end,
    clan: String(side.name ?? tag),
    players: (side.members || []).filter((m) => m?.tag).map((m) => (
      { key: tagToKey(m.tag), name: String(m.name ?? m.tag), left: Math.max(0, each - (m.attacks?.length ?? 0)) })),
  };
}

const attacks = (n) => `${n} attack${n === 1 ? '' : 's'}`;

/** '3 hours', '2 hours 20 minutes', '45 minutes' */
export function timeLeft(ms) {
  // To 5 minutes, so that one sent a minute late still says 3 hours.
  const minutes = Math.max(5, Math.round(ms / MINUTE / 5) * 5);
  const [h, m] = [Math.floor(minutes / 60), minutes % 60];
  return [h && `${h} hour${h === 1 ? '' : 's'}`, m && `${m} minutes`].filter(Boolean).join(' ');
}

export function noteFor(kind, war, player, now) {
  const name = war.cwl ? 'CWL war' : 'war';
  const tag = `${war.id}${player.key}`;
  return kind === 'start'
    ? { title: `${player.name}, your ${name} has started`, body: `${war.clan}: you have ${attacks(player.left)}.`, tag }
    : { title: `${player.name}, you have ${attacks(player.left)} left`, body: `${war.clan}: the ${name} ends in ${timeLeft(war.end - now)}.`, tag };
}

/**
 * Returns a function to call often. It reads the regular wars of our clans every 5 minutes, takes
 * the CWL wars that cwl-live.js has read from `cwlWars` (clanKey -> wars), and reads a war once
 * more right before it sends. While nobody asked for reminders it asks the game nothing.
 */
export function remindersWatch({ db, getClash, send, cwlWars = new Map(), now = Date.now }) {
  let looked = -Infinity;
  let phones = {};
  let sent = null; // read once, then remembered
  let regular = new Map(); // clan tag -> war
  let tags = [];
  const reached = new Map(); // what is being sent: id -> Set of `${phone} ${player}` that have it
  const notBefore = new Map(); // id -> when to try again
  const tries = new Map();

  async function warOf(clash, tag) {
    const ask = () => clash.war(tag).catch((err) => {
      if (err.status === 403 || err.status === 404) return { hidden: err.status === 403 };
      throw err;
    });
    let raw = await ask();
    if (raw?.hidden) {
      await clash.clan(tag); // throws when it is the key and not a private war log
      raw = await ask();
    }
    return readWar(raw, tag, false);
  }

  async function look() {
    phones = (await db.get(`${REMINDERS}/phones`)) || {};
    sent ??= (await db.get(`${REMINDERS}/sent`)) || {};
    const old = Object.keys(phones).filter((id) => !(phones[id]?.seen > now() - KEEP_PHONE));
    const past = Object.keys(sent).filter((id) => !(sent[id] > now() - KEEP_SENT));
    if (old.length || past.length) {
      await db.update(Object.fromEntries([...old.map((id) => [`${REMINDERS}/phones/${id}`, null]), ...past.map((id) => [`${REMINDERS}/sent/${id}`, null])]));
      old.forEach((id) => delete phones[id]);
      past.forEach((id) => delete sent[id]);
    }
    if (!Object.keys(phones).length) return;
    tags = [...new Set(managedClans(await db.get('admin/clans')).map((c) => normalizeTag(c.tag)).filter(Boolean))];
    const clash = await getClash();
    const wars = new Map();
    let problem = null;
    for (const tag of tags) {
      try {
        wars.set(tag, await warOf(clash, tag));
      } catch (err) {
        problem ??= err;
        wars.set(tag, regular.get(tag) ?? null); // its times are still right
      }
    }
    regular = wars;
    if (problem) throw problem;
  }

  // Every known war of our clans, with a way to read it again. CWL first: should the game give a
  // CWL war as the regular one too, it is the same id.
  function known() {
    const list = new Map();
    for (const tag of tags) {
      for (const [key, war] of Object.entries(cwlWars.get(tagToKey(tag)) ?? {})) {
        if (war.state === 'warEnded' || !war.start || !war.end || ![war.clan?.tag, war.opponent?.tag].some((t) => sameTag(t, tag))) continue;
        const id = `${tagToKey(tag)}_${war.start}`;
        list.set(id, { id, start: war.start, end: war.end, again: async (clash) => readWar(await clash.cwlWar(key.replace(/^_/, '#')), tag, true) });
      }
      const war = regular.get(tag);
      if (war && !list.has(war.id)) list.set(war.id, { ...war, again: (clash) => warOf(clash, tag) });
    }
    return [...list.values()];
  }

  async function remind(kind, war, id) {
    const has = reached.get(id) ?? new Set();
    reached.set(id, has);
    phones = (await db.get(`${REMINDERS}/phones`)) || {}; // somebody may just have switched it on or off
    const jobs = Object.entries(phones).filter(([, phone]) => phone?.[kind] === true).flatMap(([phone, { players }]) => (
      war.players.filter((p) => p.left > 0 && players?.[p.key] && !has.has(`${phone} ${p.key}`)).map((player) => ({ phone, player }))));
    const seconds = ((kind === 'start' ? war.end - 3 * HOUR : war.end) - now()) / 1000;
    const gone = new Set();
    let problem = null;
    await mapLimit(jobs, AT_ONCE, async ({ phone, player }) => {
      if (gone.has(phone)) return;
      try {
        if (!await send(phone, noteFor(kind, war, player, now()), seconds)) gone.add(phone);
        else has.add(`${phone} ${player.key}`);
      } catch (err) {
        problem ??= err; // the others still get theirs
      }
    });
    if (gone.size) {
      gone.forEach((phone) => delete phones[phone]);
      await db.update(Object.fromEntries([...gone].map((phone) => [`${REMINDERS}/phones/${phone}`, null])));
    }
    if (problem) throw problem;
  }

  return async () => {
    let problem = null;
    if (now() >= looked + LOOK_EVERY) {
      looked = now();
      await look().catch((err) => { problem = err; });
    }
    if (!sent || !Object.keys(phones).length) {
      if (problem) throw problem;
      return;
    }
    for (const found of known()) {
      for (const kind of Object.keys(KINDS)) {
        const id = `${found.id}_${kind}`;
        if (sent[id] || !isDue(kind, found, now()) || now() < (notBefore.get(id) ?? 0)) continue;
        try {
          const war = await found.again(await getClash());
          // A maintenance break moves the times. Then the next look has the new ones.
          if (!war || war.id !== found.id || !isDue(kind, war, now())) { notBefore.set(id, now() + MINUTE); continue; }
          const count = (tries.get(id) ?? 0) + 1;
          tries.set(id, count);
          notBefore.set(id, now() + 2 * count * MINUTE); // only matters after a problem
          await remind(kind, war, id).catch((err) => {
            problem ??= err;
            if (count < TRIES) throw err;
          });
          await db.update({ [`${REMINDERS}/sent/${id}`]: now() });
          sent[id] = now();
          [reached, tries, notBefore].forEach((map) => map.delete(id));
        } catch (err) {
          problem ??= err;
          if (!(now() < notBefore.get(id))) notBefore.set(id, now() + 2 * MINUTE); // the game could not be read
        }
      }
    }
    if (problem) throw problem;
  };
}
