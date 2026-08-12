import config from '../config.js';
import { requireUser } from '../auth.js';
import { now, queryAll, queryOne, run } from '../db.js';
import { badRequest, forbidden, notFound } from '../http.js';
import { publish } from '../events.js';
import { observe } from '../moderation/botsignals.js';
import { authorNotice, recordDecision, review } from '../moderation/filter.js';
import { enforce } from '../ratelimit.js';
import {
  areFriends,
  getConversation,
  getUserByHandle,
  hasBlockEitherWay,
  publicUser,
  requireText,
  VISIBLE_STATE_SQL,
} from '../social.js';

// Direct messages between friends, in the order they were sent.
//
// No read receipts, no typing indicators, no "last active". Your own read
// position is stored so you can see what is new; it is never shown to anyone
// else. Messages go through the same filter as posts, with more latitude for
// private conversation.

export default function register(router) {
  router.get('/api/chat', async (ctx) => {
    const user = requireUser(ctx);
    const rows = queryAll(
      `SELECT c.id,
              CASE WHEN c.user_a_id = ? THEN c.user_b_id ELSE c.user_a_id END AS partner_id,
              (SELECT body FROM messages m
                WHERE m.conversation_id = c.id AND m.state = 'published'
                ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_body,
              (SELECT created_at FROM messages m
                WHERE m.conversation_id = c.id AND m.state = 'published'
                ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_at,
              (SELECT COUNT(*) FROM messages m
                WHERE m.conversation_id = c.id AND m.state = 'published' AND m.sender_id <> ?
                  AND m.created_at > COALESCE(
                    (SELECT last_read_at FROM conversation_reads r
                      WHERE r.conversation_id = c.id AND r.user_id = ?), 0)) AS unread
         FROM conversations c
        WHERE c.user_a_id = ? OR c.user_b_id = ?`,
      user.id,
      user.id,
      user.id,
      user.id,
      user.id,
    );

    const conversations = rows
      .map((row) => {
        const partner = queryOne(
          'SELECT id, handle, display_name, bio, status, created_at FROM users WHERE id = ?',
          row.partner_id,
        );
        if (!partner) return null;
        return {
          id: row.id,
          partner: publicUser(partner),
          lastMessage: row.last_body
            ? { preview: row.last_body.slice(0, 140), createdAt: row.last_at }
            : null,
          unread: row.unread ?? 0,
        };
      })
      .filter(Boolean)
      // Most recent conversation first. That is recency, not ranking: no
      // conversation is ever promoted above a newer one.
      .sort((a, b) => (b.lastMessage?.createdAt ?? 0) - (a.lastMessage?.createdAt ?? 0));

    return { conversations };
  });

  router.get('/api/chat/:handle/messages', async (ctx) => {
    const user = requireUser(ctx);
    const partner = requirePartner(user, ctx.params.handle);
    const conversation = getConversation(user.id, partner.id);
    if (!conversation) return { partner: publicUser(partner), items: [], olderCursor: null };

    const limit = parseInt(ctx.query.get('limit') ?? '50', 10);
    const size = Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 100) : 50;
    const before = ctx.query.get('before');

    const params = [conversation.id, user.id];
    let where = `m.conversation_id = ? AND ${VISIBLE_STATE_SQL('m', 'sender_id')}`;
    if (before) {
      const [createdAt, id] = String(before).split('.').map((n) => Number.parseInt(n, 10));
      if (!Number.isFinite(createdAt) || !Number.isFinite(id)) throw badRequest('Malformed cursor');
      where += ' AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))';
      params.push(createdAt, createdAt, id);
    }

    // Fetch newest-first for the window, then hand it back oldest-first so the
    // transcript always reads top to bottom in the order it was written.
    const rows = queryAll(
      `SELECT m.* FROM messages m
        WHERE ${where}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT ?`,
      ...params,
      size + 1,
    );

    const hasOlder = rows.length > size;
    const window = rows.slice(0, size).reverse();

    markRead(conversation.id, user.id);

    return {
      partner: publicUser(partner),
      items: window.map((row) => shapeMessage(row, user)),
      olderCursor: hasOlder && window.length ? `${window[0].created_at}.${window[0].id}` : null,
    };
  });

  router.post('/api/chat/:handle/messages', async (ctx) => {
    const user = requireUser(ctx);
    enforce(`write:${user.id}`, config.rateLimits.write);

    const partner = requirePartner(user, ctx.params.handle);
    const body = requireText(ctx.body.body, { field: 'Message', max: config.limits.messageBody });
    const result = await review({ surface: 'message', text: body, authorId: user.id });
    const conversation = getConversation(user.id, partner.id, { create: true });

    const info = run(
      'INSERT INTO messages (conversation_id, sender_id, body, created_at, state) VALUES (?, ?, ?, ?, ?)',
      conversation.id,
      user.id,
      body,
      now(),
      result.state,
    );
    const messageId = Number(info.lastInsertRowid);
    recordDecision({
      subjectType: 'message',
      subjectId: messageId,
      authorId: user.id,
      result,
    });
    observe(user.id);

    const row = queryOne('SELECT * FROM messages WHERE id = ?', messageId);
    const message = shapeMessage(row, user);

    if (result.state === 'published') {
      publish([partner.id], 'message', {
        conversationId: conversation.id,
        from: publicUser(lookup(user.id)),
        // The recipient's copy: `mine` is always false for them.
        message: { ...message, mine: false },
      });
    }
    return { message: result.decision === 'block' ? null : message, moderation: authorNotice(result) };
  });

  router.post('/api/chat/:handle/read', async (ctx) => {
    const user = requireUser(ctx);
    const partner = requirePartner(user, ctx.params.handle);
    const conversation = getConversation(user.id, partner.id);
    if (conversation) markRead(conversation.id, user.id);
    return { ok: true };
  });
}

function lookup(id) {
  return queryOne(
    'SELECT id, handle, display_name, bio, status, created_at FROM users WHERE id = ?',
    id,
  );
}

function requirePartner(user, handle) {
  const partner = getUserByHandle(handle);
  if (!partner) throw notFound('No such person');
  if (partner.id === user.id) throw badRequest('You cannot message yourself');
  if (hasBlockEitherWay(user.id, partner.id)) throw forbidden('This conversation is unavailable');
  if (!areFriends(user.id, partner.id)) throw forbidden('You can only message friends');
  return partner;
}

function markRead(conversationId, userId) {
  run(
    `INSERT INTO conversation_reads (conversation_id, user_id, last_read_at) VALUES (?, ?, ?)
     ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_read_at = excluded.last_read_at`,
    conversationId,
    userId,
    now(),
  );
}

function shapeMessage(row, viewer) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    mine: row.sender_id === viewer.id,
    body: row.body,
    createdAt: row.created_at,
    ...(row.state !== 'published' ? { state: row.state } : {}),
  };
}
