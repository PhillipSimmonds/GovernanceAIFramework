import config from '../config.js';
import { requireUser } from '../auth.js';
import { now, pairKey, queryAll, queryOne, run, transaction } from '../db.js';
import { badRequest, forbidden, notFound } from '../http.js';
import { enforce } from '../ratelimit.js';
import {
  areFriends,
  blockedIds,
  getUserByHandle,
  hasBlockEitherWay,
  publicUser,
} from '../social.js';

// Finding people is a search box and nothing else. There is no endpoint here
// that returns people you did not ask for — no "suggested friends", no "people
// you may know", no contact upload, no second-degree graph walk. If you want to
// find someone, you type their name.

export default function register(router) {
  router.get('/api/users/search', async (ctx) => {
    const user = requireUser(ctx);
    enforce(`read:${user.id}`, config.rateLimits.read);

    const q = String(ctx.query.get('q') ?? '').trim();
    if (q.length < 2) throw badRequest('Search for at least 2 characters');
    if (q.length > 64) throw badRequest('Search term is too long');

    const needle = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const excluded = new Set(blockedIds(user.id));

    const rows = queryAll(
      `SELECT id, handle, display_name, bio, status, created_at
         FROM users
        WHERE status = 'active'
          AND (handle LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')
        ORDER BY
          CASE WHEN handle = ? THEN 0
               WHEN handle LIKE ? ESCAPE '\\' THEN 1
               ELSE 2 END,
          handle COLLATE NOCASE
        LIMIT 25`,
      needle,
      needle,
      q.toLowerCase(),
      `${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`,
      );

    // Exact-handle first, then prefix, then substring. That is the whole ranking:
    // it is about matching what you typed, not about who we would like you to see.
    return {
      query: q,
      results: rows
        .filter((row) => !excluded.has(row.id))
        .map((row) => ({
          ...publicUser(row),
          relationship: relationshipTo(user.id, row.id),
        })),
    };
  });

  router.get('/api/users/:handle', async (ctx) => {
    const viewer = requireUser(ctx);
    const target = getUserByHandle(ctx.params.handle);
    if (!target) throw notFound('No such person');
    if (hasBlockEitherWay(viewer.id, target.id) && viewer.id !== target.id) {
      throw forbidden('This profile is unavailable');
    }

    const relationship = relationshipTo(viewer.id, target.id);
    const postCount = queryOne(
      `SELECT COUNT(*) AS n FROM posts
        WHERE author_id = ? AND deleted_at IS NULL AND state = 'published'`,
      target.id,
    );

    return {
      user: publicUser(target),
      relationship,
      postCount: postCount?.n ?? 0,
      // Posts themselves come from /api/posts?author=<handle>, which applies the
      // same friends-only visibility rule as the feed.
    };
  });

  router.post('/api/users/:handle/block', async (ctx) => {
    const user = requireUser(ctx);
    const target = getUserByHandle(ctx.params.handle);
    if (!target) throw notFound('No such person');
    if (target.id === user.id) throw badRequest('You cannot block yourself');

    transaction(() => {
      run(
        `INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT DO NOTHING`,
        user.id,
        target.id,
        now(),
      );
      // Blocking ends the friendship and clears anything pending in either direction.
      const [a, b] = pairKey(user.id, target.id);
      run('DELETE FROM friendships WHERE user_a_id = ? AND user_b_id = ?', a, b);
      run(
        `UPDATE friend_requests SET status = 'cancelled', responded_at = ?
          WHERE status = 'pending'
            AND ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))`,
        now(),
        user.id,
        target.id,
        target.id,
        user.id,
      );
    });

    return { ok: true, relationship: relationshipTo(user.id, target.id) };
  });

  router.delete('/api/users/:handle/block', async (ctx) => {
    const user = requireUser(ctx);
    const target = getUserByHandle(ctx.params.handle);
    if (!target) throw notFound('No such person');
    run('DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?', user.id, target.id);
    return { ok: true, relationship: relationshipTo(user.id, target.id) };
  });

  router.get('/api/blocks', async (ctx) => {
    const user = requireUser(ctx);
    const rows = queryAll(
      `SELECT u.id, u.handle, u.display_name, u.bio, u.status, u.created_at, b.created_at AS since
         FROM blocks b JOIN users u ON u.id = b.blocked_id
        WHERE b.blocker_id = ? ORDER BY b.created_at DESC`,
      user.id,
    );
    return { blocks: rows.map((row) => ({ ...publicUser(row), blockedAt: row.since })) };
  });
}

export function relationshipTo(viewerId, targetId) {
  if (viewerId === targetId) return { type: 'self' };
  if (
    queryOne('SELECT 1 AS ok FROM blocks WHERE blocker_id = ? AND blocked_id = ?', viewerId, targetId)
  ) {
    return { type: 'blocked' };
  }
  if (
    queryOne('SELECT 1 AS ok FROM blocks WHERE blocker_id = ? AND blocked_id = ?', targetId, viewerId)
  ) {
    return { type: 'unavailable' };
  }
  if (areFriends(viewerId, targetId)) return { type: 'friends' };

  const outgoing = queryOne(
    `SELECT id FROM friend_requests
      WHERE from_user_id = ? AND to_user_id = ? AND status = 'pending'`,
    viewerId,
    targetId,
  );
  if (outgoing) return { type: 'request_sent', requestId: outgoing.id };

  const incoming = queryOne(
    `SELECT id FROM friend_requests
      WHERE from_user_id = ? AND to_user_id = ? AND status = 'pending'`,
    targetId,
    viewerId,
  );
  if (incoming) return { type: 'request_received', requestId: incoming.id };

  return { type: 'none' };
}
