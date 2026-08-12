import config from '../config.js';
import { now, queryAll, queryOne, run } from '../db.js';
import { contentFingerprint } from './heuristics.js';

// Automated-account detection.
//
// Scope, deliberately narrow: this looks at *behaviour on this service* — how
// fast an account posts, whether it repeats itself, whether it sprays friend
// requests. It does not look at what people say, who they are, how they write,
// or anything about them off this service. There is no identity verification
// and no device fingerprinting here, and adding either would be a different
// product decision than the one this module implements.
//
// The score never acts on its own. At the threshold an account is queued for a
// human moderator, who decides. Nothing here suspends anyone.

const DAY_MS = 24 * 60 * 60 * 1000;
const RECOMPUTE_INTERVAL_MS = 60 * 1000;

/** @typedef {{key: string, points: number, detail: string}} Signal */

function signupCluster(user) {
  if (!user.signup_ip_hash) return null;
  const row = queryOne(
    `SELECT COUNT(*) AS n FROM users
      WHERE signup_ip_hash = ? AND id <> ? AND ABS(created_at - ?) <= ?`,
    user.signup_ip_hash,
    user.id,
    user.created_at,
    DAY_MS,
  );
  const siblings = row?.n ?? 0;
  if (siblings < 3) return null;
  return {
    key: 'signup_cluster',
    points: Math.min(25, 5 * (siblings - 2)),
    detail: `${siblings} other accounts created from the same origin within 24h`,
  };
}

function duplication(userId) {
  const rows = queryAll(
    `SELECT body FROM posts WHERE author_id = ? ORDER BY created_at DESC LIMIT 30`,
    userId,
  );
  if (rows.length < 6) return null;
  const seen = new Map();
  for (const row of rows) {
    const fp = contentFingerprint(row.body);
    if (fp.length < 12) continue;
    seen.set(fp, (seen.get(fp) ?? 0) + 1);
  }
  const repeats = [...seen.values()].reduce((sum, n) => sum + (n > 1 ? n - 1 : 0), 0);
  const ratio = repeats / rows.length;
  if (ratio < 0.3) return null;
  return {
    key: 'content_duplication',
    points: Math.min(20, Math.round(ratio * 25)),
    detail: `${Math.round(ratio * 100)}% of recent posts repeat earlier ones`,
  };
}

/** Humans post irregularly. A very low spread of gaps suggests a timer. */
function cadenceRegularity(userId) {
  const rows = queryAll(
    `SELECT created_at FROM posts WHERE author_id = ? ORDER BY created_at DESC LIMIT 20`,
    userId,
  );
  if (rows.length < 10) return null;
  const gaps = [];
  for (let i = 1; i < rows.length; i += 1) {
    gaps.push(Math.abs(rows[i - 1].created_at - rows[i].created_at));
  }
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  if (mean === 0 || mean > 6 * 60 * 60 * 1000) return null;
  const variance = gaps.reduce((sum, g) => sum + (g - mean) ** 2, 0) / gaps.length;
  const cv = Math.sqrt(variance) / mean; // coefficient of variation
  if (cv > 0.15) return null;
  return {
    key: 'cadence_regularity',
    points: Math.min(20, Math.round((0.15 - cv) * 130)),
    detail: `posts arrive on a near-fixed ${Math.round(mean / 1000)}s interval`,
  };
}

function burst(userId) {
  const rows = queryAll(
    `SELECT created_at FROM posts WHERE author_id = ? AND created_at >= ? ORDER BY created_at`,
    userId,
    now() - DAY_MS,
  );
  if (rows.length < 5) return null;
  let worst = 0;
  let start = 0;
  for (let end = 0; end < rows.length; end += 1) {
    while (rows[end].created_at - rows[start].created_at > 60_000) start += 1;
    worst = Math.max(worst, end - start + 1);
  }
  if (worst < 8) return null;
  return {
    key: 'burst_posting',
    points: Math.min(15, (worst - 7) * 3),
    detail: `${worst} posts inside a single minute`,
  };
}

function friendRequestSpray(userId) {
  const row = queryOne(
    `SELECT
        COUNT(*) AS sent,
        SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
        SUM(CASE WHEN status = 'declined' THEN 1 ELSE 0 END) AS declined
       FROM friend_requests
      WHERE from_user_id = ? AND created_at >= ?`,
    userId,
    now() - DAY_MS,
  );
  const sent = row?.sent ?? 0;
  if (sent < 20) return null;
  const accepted = row?.accepted ?? 0;
  const acceptRate = accepted / sent;
  if (acceptRate > 0.25) return null;
  return {
    key: 'friend_request_spray',
    points: Math.min(20, Math.round((sent / 20) * 8 + (1 - acceptRate) * 8)),
    detail: `${sent} friend requests in 24h, ${Math.round(acceptRate * 100)}% accepted`,
  };
}

function linkRatio(userId) {
  const rows = queryAll(
    `SELECT body FROM posts WHERE author_id = ? ORDER BY created_at DESC LIMIT 25`,
    userId,
  );
  if (rows.length < 8) return null;
  const withLinks = rows.filter((row) => /https?:\/\//i.test(row.body)).length;
  const ratio = withLinks / rows.length;
  if (ratio < 0.8) return null;
  return {
    key: 'link_ratio',
    points: 10,
    detail: `${Math.round(ratio * 100)}% of recent posts contain links`,
  };
}

function newAccountVolume(user) {
  const age = now() - user.created_at;
  if (age > DAY_MS) return null;
  const row = queryOne('SELECT COUNT(*) AS n FROM posts WHERE author_id = ?', user.id);
  const posts = row?.n ?? 0;
  const hours = Math.max(age / (60 * 60 * 1000), 0.05);
  const perHour = posts / hours;
  if (posts < 20 || perHour < 20) return null;
  return {
    key: 'new_account_volume',
    points: Math.min(15, Math.round(perHour / 4)),
    detail: `${posts} posts in the first ${hours.toFixed(1)}h of the account`,
  };
}

const DETECTORS = [
  (user) => signupCluster(user),
  (user) => duplication(user.id),
  (user) => cadenceRegularity(user.id),
  (user) => burst(user.id),
  (user) => friendRequestSpray(user.id),
  (user) => linkRatio(user.id),
  (user) => newAccountVolume(user),
];

/**
 * Recompute an account's automation score.
 *
 * @param {number} userId
 * @param {{force?: boolean}} [options]
 * @returns {{score: number, signals: Signal[], queued: boolean}|null}
 */
export function evaluate(userId, { force = false } = {}) {
  if (!config.botDetection.enabled) return null;

  const user = queryOne('SELECT id, created_at, signup_ip_hash FROM users WHERE id = ?', userId);
  if (!user) return null;

  const existing = queryOne('SELECT * FROM bot_signals WHERE user_id = ?', userId);
  if (!force && existing && now() - existing.updated_at < RECOMPUTE_INTERVAL_MS) {
    return {
      score: existing.score,
      signals: JSON.parse(existing.signals),
      queued: existing.review_state === 'queued',
    };
  }

  const signals = DETECTORS.map((detect) => detect(user)).filter(Boolean);
  const score = Math.min(100, signals.reduce((sum, s) => sum + s.points, 0));

  // A moderator's verdict is sticky: once cleared or confirmed, a later
  // recompute updates the score but does not re-queue the account.
  const previousState = existing?.review_state ?? 'none';
  const shouldQueue = score >= config.botDetection.reviewThreshold && previousState === 'none';
  const reviewState = shouldQueue ? 'queued' : previousState;

  run(
    `INSERT INTO bot_signals (user_id, score, signals, updated_at, review_state)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       score = excluded.score,
       signals = excluded.signals,
       updated_at = excluded.updated_at,
       review_state = excluded.review_state`,
    userId,
    score,
    JSON.stringify(signals),
    now(),
    reviewState,
  );

  return { score, signals, queued: reviewState === 'queued' };
}

/** Fire-and-forget hook for write paths; never blocks or throws into a request. */
export function observe(userId) {
  try {
    evaluate(userId);
  } catch (err) {
    console.warn('[bot-signals] evaluation failed:', err.message);
  }
}
