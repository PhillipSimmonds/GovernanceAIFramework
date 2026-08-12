-- PlainSquare schema.
--
-- Deliberately absent: ad tables, impression logs, view counters, engagement
-- scores, recommendation edges, tracking pixels, follow graphs with asymmetric
-- reach. There is nothing here that ranks anything.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  handle         TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  display_name   TEXT    NOT NULL,
  bio            TEXT    NOT NULL DEFAULT '',
  password_hash  TEXT    NOT NULL,
  password_salt  TEXT    NOT NULL,
  role           TEXT    NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'moderator', 'admin')),
  status         TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  signup_ip_hash TEXT,
  created_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_signup_ip ON users (signup_ip_hash, created_at);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS friend_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  from_user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  to_user_id   INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  status       TEXT    NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
  created_at   INTEGER NOT NULL,
  responded_at INTEGER,
  CHECK (from_user_id <> to_user_id)
);

-- At most one live request per direction. Resolved rows may accumulate as history.
CREATE UNIQUE INDEX IF NOT EXISTS idx_friend_requests_pending
  ON friend_requests (from_user_id, to_user_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_friend_requests_inbox ON friend_requests (to_user_id, status);
CREATE INDEX IF NOT EXISTS idx_friend_requests_outbox ON friend_requests (from_user_id, status);

-- Friendship is mutual and stored once, with user_a < user_b by convention.
CREATE TABLE IF NOT EXISTS friendships (
  user_a_id  INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  user_b_id  INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_a_id, user_b_id),
  CHECK (user_a_id < user_b_id)
);

CREATE INDEX IF NOT EXISTS idx_friendships_b ON friendships (user_b_id);

CREATE TABLE IF NOT EXISTS blocks (
  blocker_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  blocked_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);

CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks (blocked_id);

CREATE TABLE IF NOT EXISTS posts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id   INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  body        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  edited_at   INTEGER,
  deleted_at  INTEGER,
  -- 'published' is visible to friends, 'held' only to the author and moderators,
  -- 'blocked' to moderators only.
  state       TEXT    NOT NULL DEFAULT 'published'
                      CHECK (state IN ('published', 'held', 'blocked'))
);

-- The only ordering the feed ever uses.
CREATE INDEX IF NOT EXISTS idx_posts_author_time ON posts (author_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_posts_time ON posts (created_at, id);

CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id    INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
  author_id  INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  body       TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  state      TEXT    NOT NULL DEFAULT 'published'
                     CHECK (state IN ('published', 'held', 'blocked'))
);

-- Comments are always read oldest-first; every comment on a post is returned.
CREATE INDEX IF NOT EXISTS idx_comments_post_time ON comments (post_id, created_at, id);

CREATE TABLE IF NOT EXISTS conversations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_a_id  INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  user_b_id  INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  UNIQUE (user_a_id, user_b_id),
  CHECK (user_a_id < user_b_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  sender_id       INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  body            TEXT    NOT NULL,
  created_at      INTEGER NOT NULL,
  state           TEXT    NOT NULL DEFAULT 'published'
                          CHECK (state IN ('published', 'held', 'blocked'))
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_time ON messages (conversation_id, created_at, id);

-- Your own read position, used to show your unread count. It is never exposed
-- to the other person: there are no read receipts here.
CREATE TABLE IF NOT EXISTS conversation_reads (
  conversation_id INTEGER NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  last_read_at    INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, user_id)
);

-- One row per filter decision, so every hold or block can be explained and appealed.
CREATE TABLE IF NOT EXISTS moderation_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_type   TEXT    NOT NULL CHECK (subject_type IN ('post', 'comment', 'message')),
  subject_id     INTEGER NOT NULL,
  author_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  decision       TEXT    NOT NULL CHECK (decision IN ('allow', 'hold', 'block')),
  source         TEXT    NOT NULL CHECK (source IN ('heuristics', 'model', 'fallback', 'report')),
  categories     TEXT    NOT NULL DEFAULT '[]',
  rationale      TEXT    NOT NULL DEFAULT '',
  model          TEXT,
  latency_ms     INTEGER,
  created_at     INTEGER NOT NULL,
  review_state   TEXT    NOT NULL DEFAULT 'open'
                         CHECK (review_state IN ('open', 'upheld', 'overturned', 'dismissed')),
  reviewed_by    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  reviewed_at    INTEGER,
  reviewer_note  TEXT
);

CREATE INDEX IF NOT EXISTS idx_moderation_queue ON moderation_events (review_state, created_at);
CREATE INDEX IF NOT EXISTS idx_moderation_subject ON moderation_events (subject_type, subject_id);

CREATE TABLE IF NOT EXISTS reports (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id  INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  subject_type TEXT    NOT NULL CHECK (subject_type IN ('post', 'comment', 'message', 'user')),
  subject_id   INTEGER NOT NULL,
  reason       TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  state        TEXT    NOT NULL DEFAULT 'open'
                       CHECK (state IN ('open', 'actioned', 'dismissed')),
  UNIQUE (reporter_id, subject_type, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_reports_state ON reports (state, created_at);

-- Automated-account signals. This scores behaviour, never content or identity,
-- and only ever produces a queue entry for a human to look at.
CREATE TABLE IF NOT EXISTS bot_signals (
  user_id      INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  score        INTEGER NOT NULL DEFAULT 0,
  signals      TEXT    NOT NULL DEFAULT '[]',
  updated_at   INTEGER NOT NULL,
  review_state TEXT    NOT NULL DEFAULT 'none'
                       CHECK (review_state IN ('none', 'queued', 'cleared', 'confirmed')),
  reviewed_by  INTEGER REFERENCES users (id) ON DELETE SET NULL,
  reviewed_at  INTEGER,
  note         TEXT
);

CREATE INDEX IF NOT EXISTS idx_bot_signals_queue ON bot_signals (review_state, score);
