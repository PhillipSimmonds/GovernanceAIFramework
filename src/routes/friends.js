import config from '../config.js';
import { requireUser } from '../auth.js';
import { now, pairKey, queryAll, queryOne, run, transaction } from '../db.js';
import { badRequest, conflict, forbidden, notFound } from '../http.js';
import { publish } from '../events.js';
import { observe } from '../moderation/botsignals.js';
import { enforce } from '../ratelimit.js';
import { areFriends, friendList, getUserByHandle, hasBlockEitherWay, publicUser } from '../social.js';
import { relationshipTo } from './users.js';

// Friendship is mutual and requires consent from both sides. There are no
// followers, no asymmetric edges, and no way for a stranger's post to reach you.

export default function register(router) {
  router.get('/api/friends', async (ctx) => {
    const user = requireUser(ctx);
    return { friends: friendList(user.id) };
  });

  router.get('/api/friends/requests', async (ctx) => {
    const user = requireUser(ctx);
    const incoming = queryAll(
      `SELECT r.id, r.created_at, u.id AS uid, u.handle, u.display_name, u.bio, u.status, u.created_at AS joined
         FROM friend_requests r JOIN users u ON u.id = r.from_user_id
        WHERE r.to_user_id = ? AND r.status = 'pending'
        ORDER BY r.created_at ASC`,
      user.id,
    );
    const outgoing = queryAll(
      `SELECT r.id, r.created_at, u.id AS uid, u.handle, u.display_name, u.bio, u.status, u.created_at AS joined
         FROM friend_requests r JOIN users u ON u.id = r.to_user_id
        WHERE r.from_user_id = ? AND r.status = 'pending'
        ORDER BY r.created_at ASC`,
      user.id,
    );
    const shape = (row) => ({
      id: row.id,
      createdAt: row.created_at,
      user: publicUser({
        id: row.uid,
        handle: row.handle,
        display_name: row.display_name,
        bio: row.bio,
        status: row.status,
        created_at: row.joined,
      }),
    });
    return { incoming: incoming.map(shape), outgoing: outgoing.map(shape) };
  });

  router.post('/api/friends/requests', async (ctx) => {
    const user = requireUser(ctx);
    enforce(`write:${user.id}`, config.rateLimits.write);

    const target = getUserByHandle(String(ctx.body.handle ?? ''));
    if (!target) throw notFound('No such person');
    if (target.id === user.id) throw badRequest('You are already yourself');
    if (target.status === 'suspended') throw forbidden('That account is unavailable');
    if (hasBlockEitherWay(user.id, target.id)) throw forbidden('That account is unavailable');
    if (areFriends(user.id, target.id)) throw conflict('You are already friends');

    // If they already asked you, saying yes is the same as accepting.
    const incoming = queryOne(
      `SELECT id FROM friend_requests
        WHERE from_user_id = ? AND to_user_id = ? AND status = 'pending'`,
      target.id,
      user.id,
    );
    if (incoming) {
      acceptRequest(incoming.id, user.id);
      return { relationship: relationshipTo(user.id, target.id), autoAccepted: true };
    }

    const existing = queryOne(
      `SELECT id FROM friend_requests
        WHERE from_user_id = ? AND to_user_id = ? AND status = 'pending'`,
      user.id,
      target.id,
    );
    if (existing) throw conflict('You have already asked');

    run(
      `INSERT INTO friend_requests (from_user_id, to_user_id, status, created_at)
       VALUES (?, ?, 'pending', ?)`,
      user.id,
      target.id,
      now(),
    );

    observe(user.id);
    publish([target.id], 'friend_request', { from: publicUser(getUserByHandle(user.handle)) });
    return { relationship: relationshipTo(user.id, target.id) };
  });

  router.post('/api/friends/requests/:id/accept', async (ctx) => {
    const user = requireUser(ctx);
    const request = loadPending(ctx.params.id);
    if (request.to_user_id !== user.id) throw forbidden('That request is not yours to accept');
    acceptRequest(request.id, user.id);
    publish([request.from_user_id], 'friend_added', {
      user: publicUser(queryOne('SELECT * FROM users WHERE id = ?', user.id)),
    });
    return { relationship: relationshipTo(user.id, request.from_user_id) };
  });

  router.post('/api/friends/requests/:id/decline', async (ctx) => {
    const user = requireUser(ctx);
    const request = loadPending(ctx.params.id);
    if (request.to_user_id !== user.id) throw forbidden('That request is not yours to decline');
    run(
      `UPDATE friend_requests SET status = 'declined', responded_at = ? WHERE id = ?`,
      now(),
      request.id,
    );
    // The sender is not told they were declined; they simply see no pending request.
    return { relationship: relationshipTo(user.id, request.from_user_id) };
  });

  router.delete('/api/friends/requests/:id', async (ctx) => {
    const user = requireUser(ctx);
    const request = loadPending(ctx.params.id);
    if (request.from_user_id !== user.id) throw forbidden('That request is not yours to cancel');
    run(
      `UPDATE friend_requests SET status = 'cancelled', responded_at = ? WHERE id = ?`,
      now(),
      request.id,
    );
    return { relationship: relationshipTo(user.id, request.to_user_id) };
  });

  router.delete('/api/friends/:handle', async (ctx) => {
    const user = requireUser(ctx);
    const target = getUserByHandle(ctx.params.handle);
    if (!target) throw notFound('No such person');
    const [a, b] = pairKey(user.id, target.id);
    const info = run('DELETE FROM friendships WHERE user_a_id = ? AND user_b_id = ?', a, b);
    if (info.changes === 0) throw notFound('You are not friends');
    return { relationship: relationshipTo(user.id, target.id) };
  });
}

function loadPending(id) {
  const request = queryOne(
    `SELECT * FROM friend_requests WHERE id = ? AND status = 'pending'`,
    Number.parseInt(id, 10),
  );
  if (!request) throw notFound('No such pending request');
  return request;
}

function acceptRequest(requestId, accepterId) {
  transaction(() => {
    const request = queryOne(
      `SELECT * FROM friend_requests WHERE id = ? AND status = 'pending'`,
      requestId,
    );
    if (!request) throw notFound('No such pending request');
    if (request.to_user_id !== accepterId) throw forbidden('That request is not yours to accept');

    run(
      `UPDATE friend_requests SET status = 'accepted', responded_at = ? WHERE id = ?`,
      now(),
      requestId,
    );
    const [a, b] = pairKey(request.from_user_id, request.to_user_id);
    run(
      `INSERT INTO friendships (user_a_id, user_b_id, created_at) VALUES (?, ?, ?)
       ON CONFLICT DO NOTHING`,
      a,
      b,
      now(),
    );
  });
}
