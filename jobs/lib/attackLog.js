// When a player last attacked, from the game's battle log: their last 50 battles, defenses
// included, each with its time. It works for every clan, so clans can be compared with it.
import { apiTime } from './playerLive.js';

const WEEK = 7 * 24 * 60 * 60 * 1000;
const LOG_SIZE = 50;

/**
 * last: time of the newest attack, or null. week: attacks in the last 7 days.
 * since: set when the log is full. Nothing is known about the time before it, so week
 * can then be too low, and a missing attack is no proof. at: when the log was read.
 */
export function attackSummary(battles, now) {
  const rows = (battles || []).map((b) => ({ attack: Boolean(b?.attack), time: apiTime(b?.battleTimestamp) })).filter((b) => b.time);
  const attacks = rows.filter((b) => b.attack).map((b) => b.time);
  return {
    last: attacks.length ? Math.max(...attacks) : null,
    week: attacks.filter((time) => time > now - WEEK).length,
    since: rows.length >= LOG_SIZE ? Math.min(...rows.map((b) => b.time)) : null,
    at: now,
  };
}
