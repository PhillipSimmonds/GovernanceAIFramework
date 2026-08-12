import { randomBytes } from 'node:crypto';

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

const env = process.env;

export const config = {
  port: int(env.PORT, 3000),
  host: env.HOST ?? '0.0.0.0',
  databasePath: env.DATABASE_PATH ?? 'data/plainsquare.db',

  // Secret used to hash IP addresses before they are stored. Raw IPs are never
  // written to disk. A generated value means IP-derived signals reset on restart,
  // which is the safe default for a dev box.
  ipHashSecret: env.IP_HASH_SECRET ?? randomBytes(32).toString('hex'),

  sessionTtlDays: int(env.SESSION_TTL_DAYS, 30),
  cookieSecure: bool(env.COOKIE_SECURE, false),

  // The feed is strictly chronological. This only chooses which end you start at.
  feedOrder: env.FEED_ORDER === 'oldest' ? 'oldest' : 'newest',

  limits: {
    postBody: int(env.MAX_POST_LENGTH, 5000),
    commentBody: int(env.MAX_COMMENT_LENGTH, 2000),
    messageBody: int(env.MAX_MESSAGE_LENGTH, 4000),
    bioLength: 400,
    displayName: 60,
    handle: 24,
    pageSize: 50,
  },

  moderation: {
    // The AI filter. Heuristics always run; the model pass runs when a key exists.
    enabled: bool(env.AI_FILTER_ENABLED, true),
    model: env.AI_FILTER_MODEL ?? 'claude-opus-5',
    effort: env.AI_FILTER_EFFORT ?? 'low',
    timeoutMs: int(env.AI_FILTER_TIMEOUT_MS, 6000),
    // What to do when the model is unreachable or errors out: 'publish' keeps the
    // post visible and queues it for human review, 'hold' hides it until reviewed.
    failMode: env.AI_FILTER_FAIL_MODE === 'hold' ? 'hold' : 'publish',
    apiKey: env.ANTHROPIC_API_KEY ?? null,
  },

  botDetection: {
    enabled: bool(env.BOT_DETECTION_ENABLED, true),
    // Accounts at or above this score are queued for a human moderator.
    // Nothing is ever auto-suspended by the scorer.
    reviewThreshold: int(env.BOT_REVIEW_THRESHOLD, 65),
  },

  rateLimits: {
    // requests per window, window in ms
    auth: { max: int(env.RL_AUTH, 20), windowMs: 15 * 60 * 1000 },
    write: { max: int(env.RL_WRITE, 60), windowMs: 60 * 1000 },
    read: { max: int(env.RL_READ, 600), windowMs: 60 * 1000 },
  },
};

export default config;
