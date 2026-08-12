import config from './config.js';
import { now, pairKey, queryAll, queryOne, run } from './db.js';
import { badRequest, forbidden, notFound } from './http.js';

// Shared relationship logic. The visibility rule for the whole product is here
// and nowhere else: you see a post if you wrote it, or if you and the author
// are friends and neither of you has blocked the other.

export function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.display_name,
    bio: row.bio ?? '',
    createdAt: row.created_at,
    ...(row.status === 'suspended' ? { suspended: true } : {}),
  };
}

export function getUserById(id) {
  return queryOne(
    'SELECT id, handle, display_name, bio, status, created_at FROM users WHERE id = ?',
    id,
  );
}

export function getUserByHandle(handle) {
  return queryOne(
    'SELECT id, handle, display_name, bio, status, created_at FROM users WHERE handle = ?',
    handle,
  );
}

export function requireUserById(id) {
  const user = getUserById(id);
  if (!user) throw notFound('No such person');
  return user;
}

export function areFriends(a, b) {
  if (a === b) return true;
  const [x, y] = pairKey(a, b);
  return Boolean(
    queryOne('SELECT 1 AS ok FROM friendships WHERE user_a_id = ? AND user_b_id = ?', x, y),
  );
}

export function friendIds(userId) {
  const rows = queryAll(
    `SELECT user_b_id AS id FROM friendships WHERE user_a_id = ?
     UNION
     SELECT user_a_id AS id FROM friendships WHERE user_b_id = ?`,
    userId,
    userId,
  );
  return rows.map((row) => row.id);
}

export function friendList(userId) {
  return queryAll(
    `SELECT u.id, u.handle, u.display_name, u.bio, u.status, u.created_at, f.created_at AS since
       FROM friendships f
       JOIN users u ON u.id = CASE WHEN f.user_a_id = ? THEN f.user_b_id ELSE f.user_a_id END
      WHERE f.user_a_id = ? OR f.user_b_id = ?
      ORDER BY u.handle COLLATE NOCASE ASC`,
    userId,
    userId,
    userId,
  ).map((row) => ({ ...publicUser(row), friendsSince: row.since }));
}

export function hasBlockEitherWay(a, b) {
  return Boolean(
    queryOne(
      `SELECT 1 AS ok FROM blocks
        WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)`,
      a,
      b,
      b,
      a,
    ),
  );
}

export function blockedIds(userId) {
  const rows = queryAll(
    `SELECT blocked_id AS id FROM blocks WHERE blocker_id = ?
     UNION
     SELECT blocker_id AS id FROM blocks WHERE blocked_id = ?`,
    userId,
    userId,
  );
  return rows.map((row) => row.id);
}

/** Everyone whose posts belong in this person's feed: themselves plus friends. */
export function feedAudience(userId) {
  const blocked = new Set(blockedIds(userId));
  return [userId, ...friendIds(userId).filter((id) => !blocked.has(id))];
}

export function isModerator(user) {
  return user?.role === 'moderator' || user?.role === 'admin';
}

/**
 * Visibility, in one place.
 *
 * - published: the author, and friends who have not blocked them
 * - held:      the author (so they know it exists) and moderators
 * - blocked:   moderators only. The author is told it was refused and can
 *              appeal from their own moderation page, but it never appears
 *              in a timeline as though it had been posted.
 */
export function canSeePost(viewer, post) {
  if (post.deleted_at) return false;
  if (isModerator(viewer)) return true;
  if (!viewer) return false;
  if (post.author_id === viewer.id) return post.state !== 'blocked';
  if (post.state !== 'published') return false;
  if (hasBlockEitherWay(viewer.id, post.author_id)) return false;
  return areFriends(viewer.id, post.author_id);
}

/** SQL fragment matching the rule above, for list queries. Binds one param: the viewer id. */
export const VISIBLE_STATE_SQL = (alias, authorColumn = 'author_id') =>
  `(${alias}.state = 'published' OR (${alias}.state = 'held' AND ${alias}.${authorColumn} = ?))`;

export function getConversation(a, b, { create = false } = {}) {
  const [x, y] = pairKey(a, b);
  let row = queryOne(
    'SELECT * FROM conversations WHERE user_a_id = ? AND user_b_id = ?',
    x,
    y,
  );
  if (!row && create) {
    run(
      'INSERT INTO conversations (user_a_id, user_b_id, created_at) VALUES (?, ?, ?)',
      x,
      y,
      now(),
    );
    row = queryOne('SELECT * FROM conversations WHERE user_a_id = ? AND user_b_id = ?', x, y);
  }
  return row;
}

export function conversationPartner(conversation, userId) {
  return conversation.user_a_id === userId ? conversation.user_b_id : conversation.user_a_id;
}

export function requireConversationMember(conversation, userId) {
  if (!conversation) throw notFound('No such conversation');
  if (conversation.user_a_id !== userId && conversation.user_b_id !== userId) {
    throw forbidden('This conversation is not yours');
  }
  return conversation;
}

export function requireText(value, { field, max, min = 1 }) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (text.length < min) throw badRequest(`${field} cannot be empty`);
  if (text.length > max) throw badRequest(`${field} must be at most ${max} characters`);
  return text;
}

export function parseLimit(value, fallback = 25, max = config.limits.pageSize) {
  const n = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(n) || n < 1) return Math.min(fallback, max);
  return Math.min(n, max);
}

export function parseCursor(value) {
  if (value === undefined || value === null || value === '') return null;
  const [createdAt, id] = String(value).split('.').map((part) => Number.parseInt(part, 10));
  if (!Number.isFinite(createdAt) || !Number.isFinite(id)) throw badRequest('Malformed cursor');
  return { createdAt, id };
}

export function makeCursor(row) {
  return `${row.created_at}.${row.id}`;
}
