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
  canSeePost,
  feedAudience,
  friendIds,
  getUserByHandle,
  hasBlockEitherWay,
  isModerator,
  makeCursor,
  parseCursor,
  parseLimit,
  publicUser,
  requireText,
  VISIBLE_STATE_SQL,
} from '../social.js';

// The feed.
//
// It is a list of posts by you and your friends, in the order they were
// written. There is no scoring function in this file, because there is no
// scoring function in this product. The only choice a reader has is which end
// of the timeline to start from.
//
// Nothing here reads engagement, dwell time, or any signal about the reader.
// There is nothing to read: none of it is recorded.

export default function register(router) {
  router.get('/api/feed', async (ctx) => {
    const user = requireUser(ctx);
    enforce(`read:${user.id}`, config.rateLimits.read);

    const order = ctx.query.get('order') === 'oldest' ? 'oldest' : config.feedOrder;
    const limit = parseLimit(ctx.query.get('limit'));
    const cursor = parseCursor(ctx.query.get('cursor'));
    const audience = feedAudience(user.id);

    const page = fetchPosts({ viewer: user, authorIds: audience, order, limit, cursor });
    return { order, ...page };
  });

  router.get('/api/posts', async (ctx) => {
    const user = requireUser(ctx);
    enforce(`read:${user.id}`, config.rateLimits.read);

    const handle = ctx.query.get('author');
    if (!handle) throw badRequest('Specify an author handle');
    const author = getUserByHandle(handle);
    if (!author) throw notFound('No such person');
    if (hasBlockEitherWay(user.id, author.id) && author.id !== user.id) {
      throw forbidden('Those posts are unavailable');
    }
    if (author.id !== user.id && !areFriends(user.id, author.id) && !isModerator(user)) {
      return { order: config.feedOrder, items: [], nextCursor: null, restricted: true };
    }

    const order = ctx.query.get('order') === 'oldest' ? 'oldest' : config.feedOrder;
    const page = fetchPosts({
      viewer: user,
      authorIds: [author.id],
      order,
      limit: parseLimit(ctx.query.get('limit')),
      cursor: parseCursor(ctx.query.get('cursor')),
    });
    return { order, ...page };
  });

  router.post('/api/posts', async (ctx) => {
    const user = requireUser(ctx);
    enforce(`write:${user.id}`, config.rateLimits.write);

    const body = requireText(ctx.body.body, { field: 'Post', max: config.limits.postBody });
    const result = await review({ surface: 'post', text: body, authorId: user.id });

    if (result.decision === 'block') {
      // Blocked content is still written down, so the author can appeal it and a
      // moderator can see exactly what was refused.
      const info = run(
        `INSERT INTO posts (author_id, body, created_at, state) VALUES (?, ?, ?, 'blocked')`,
        user.id,
        body,
        now(),
      );
      recordDecision({
        subjectType: 'post',
        subjectId: Number(info.lastInsertRowid),
        authorId: user.id,
        result,
      });
      return { post: null, moderation: authorNotice(result) };
    }

    const info = run(
      'INSERT INTO posts (author_id, body, created_at, state) VALUES (?, ?, ?, ?)',
      user.id,
      body,
      now(),
      result.state,
    );
    const postId = Number(info.lastInsertRowid);
    recordDecision({ subjectType: 'post', subjectId: postId, authorId: user.id, result });
    observe(user.id);

    const post = loadPost(postId, user);
    if (result.state === 'published') {
      publish(friendIds(user.id), 'post', { post });
    }
    return { post, moderation: authorNotice(result) };
  });

  router.get('/api/posts/:id', async (ctx) => {
    const user = requireUser(ctx);
    const post = loadPost(Number.parseInt(ctx.params.id, 10), user);
    if (!post) throw notFound('No such post');
    return { post };
  });

  router.delete('/api/posts/:id', async (ctx) => {
    const user = requireUser(ctx);
    const row = queryOne('SELECT * FROM posts WHERE id = ?', Number.parseInt(ctx.params.id, 10));
    if (!row || row.deleted_at) throw notFound('No such post');
    if (row.author_id !== user.id && !isModerator(user)) throw forbidden('Not your post');
    run('UPDATE posts SET deleted_at = ? WHERE id = ?', now(), row.id);
    return { ok: true };
  });

  // Comments: every comment on a post, oldest first, shown to everyone who can
  // see the post. No collapsing, no "top comment", no hidden replies.
  router.get('/api/posts/:id/comments', async (ctx) => {
    const user = requireUser(ctx);
    const postId = Number.parseInt(ctx.params.id, 10);
    const post = queryOne('SELECT * FROM posts WHERE id = ?', postId);
    if (!post || !canSeePost(user, post)) throw notFound('No such post');

    const limit = parseLimit(ctx.query.get('limit'), 200, 200);
    const cursor = parseCursor(ctx.query.get('cursor'));
    const params = [postId, user.id];
    let where = `c.post_id = ? AND c.deleted_at IS NULL AND ${VISIBLE_STATE_SQL('c')}`;
    if (cursor) {
      where += ' AND (c.created_at > ? OR (c.created_at = ? AND c.id > ?))';
      params.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }

    const rows = queryAll(
      `SELECT c.*, u.handle, u.display_name, u.bio, u.status, u.created_at AS author_created
         FROM comments c JOIN users u ON u.id = c.author_id
        WHERE ${where}
        ORDER BY c.created_at ASC, c.id ASC
        LIMIT ?`,
      ...params,
      limit + 1,
    );

    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => shapeComment(row, user));
    return {
      items,
      nextCursor: hasMore ? makeCursor(rows[limit - 1]) : null,
    };
  });

  router.post('/api/posts/:id/comments', async (ctx) => {
    const user = requireUser(ctx);
    enforce(`write:${user.id}`, config.rateLimits.write);

    const postId = Number.parseInt(ctx.params.id, 10);
    const post = queryOne('SELECT * FROM posts WHERE id = ?', postId);
    if (!post || !canSeePost(user, post)) throw notFound('No such post');
    if (post.state !== 'published') throw forbidden('This post is not open for comments');

    const body = requireText(ctx.body.body, { field: 'Comment', max: config.limits.commentBody });
    const result = await review({ surface: 'comment', text: body, authorId: user.id });

    if (result.decision === 'block') {
      const info = run(
        `INSERT INTO comments (post_id, author_id, body, created_at, state)
         VALUES (?, ?, ?, ?, 'blocked')`,
        postId,
        user.id,
        body,
        now(),
      );
      recordDecision({
        subjectType: 'comment',
        subjectId: Number(info.lastInsertRowid),
        authorId: user.id,
        result,
      });
      return { comment: null, moderation: authorNotice(result) };
    }

    const info = run(
      'INSERT INTO comments (post_id, author_id, body, created_at, state) VALUES (?, ?, ?, ?, ?)',
      postId,
      user.id,
      body,
      now(),
      result.state,
    );
    const commentId = Number(info.lastInsertRowid);
    recordDecision({ subjectType: 'comment', subjectId: commentId, authorId: user.id, result });
    observe(user.id);

    const row = queryOne(
      `SELECT c.*, u.handle, u.display_name, u.bio, u.status, u.created_at AS author_created
         FROM comments c JOIN users u ON u.id = c.author_id WHERE c.id = ?`,
      commentId,
    );
    const comment = shapeComment(row, user);

    if (result.state === 'published') {
      // Everyone who can see the post hears about the comment.
      const audience = new Set([post.author_id, ...friendIds(post.author_id)]);
      audience.delete(user.id);
      publish([...audience], 'comment', { postId, comment });
    }
    return { comment, moderation: authorNotice(result) };
  });

  router.delete('/api/comments/:id', async (ctx) => {
    const user = requireUser(ctx);
    const row = queryOne('SELECT * FROM comments WHERE id = ?', Number.parseInt(ctx.params.id, 10));
    if (!row || row.deleted_at) throw notFound('No such comment');
    if (row.author_id !== user.id && !isModerator(user)) throw forbidden('Not your comment');
    run('UPDATE comments SET deleted_at = ? WHERE id = ?', now(), row.id);
    return { ok: true };
  });

  // Search over posts you can already see. Same visibility rule as the feed —
  // this finds things you had access to anyway, it does not widen your reach.
  router.get('/api/search/posts', async (ctx) => {
    const user = requireUser(ctx);
    enforce(`read:${user.id}`, config.rateLimits.read);

    const q = String(ctx.query.get('q') ?? '').trim();
    if (q.length < 2) throw badRequest('Search for at least 2 characters');

    const audience = feedAudience(user.id);
    const placeholders = audience.map(() => '?').join(',');
    const needle = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

    const rows = queryAll(
      `SELECT p.*, u.handle, u.display_name, u.bio, u.status, u.created_at AS author_created
         FROM posts p JOIN users u ON u.id = p.author_id
        WHERE p.author_id IN (${placeholders})
          AND p.deleted_at IS NULL
          AND ${VISIBLE_STATE_SQL('p')}
          AND p.body LIKE ? ESCAPE '\\'
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT ?`,
      ...audience,
      user.id,
      needle,
      parseLimit(ctx.query.get('limit')),
    );
    return { query: q, items: rows.map((row) => shapePost(row, user)) };
  });
}

function fetchPosts({ viewer, authorIds, order, limit, cursor }) {
  if (authorIds.length === 0) return { items: [], nextCursor: null };

  const placeholders = authorIds.map(() => '?').join(',');
  const params = [...authorIds, viewer.id];
  let where = `p.author_id IN (${placeholders}) AND p.deleted_at IS NULL
               AND ${VISIBLE_STATE_SQL('p')}`;

  if (cursor) {
    where +=
      order === 'oldest'
        ? ' AND (p.created_at > ? OR (p.created_at = ? AND p.id > ?))'
        : ' AND (p.created_at < ? OR (p.created_at = ? AND p.id < ?))';
    params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }

  const direction = order === 'oldest' ? 'ASC' : 'DESC';
  const rows = queryAll(
    `SELECT p.*, u.handle, u.display_name, u.bio, u.status, u.created_at AS author_created,
            (SELECT COUNT(*) FROM comments c
              WHERE c.post_id = p.id AND c.deleted_at IS NULL AND c.state = 'published')
              AS comment_count
       FROM posts p JOIN users u ON u.id = p.author_id
      WHERE ${where}
      ORDER BY p.created_at ${direction}, p.id ${direction}
      LIMIT ?`,
    ...params,
    limit + 1,
  );

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => shapePost(row, viewer)),
    nextCursor: hasMore ? makeCursor(page[page.length - 1]) : null,
  };
}

export function loadPost(id, viewer) {
  const row = queryOne(
    `SELECT p.*, u.handle, u.display_name, u.bio, u.status, u.created_at AS author_created,
            (SELECT COUNT(*) FROM comments c
              WHERE c.post_id = p.id AND c.deleted_at IS NULL AND c.state = 'published')
              AS comment_count
       FROM posts p JOIN users u ON u.id = p.author_id WHERE p.id = ?`,
    id,
  );
  if (!row || !canSeePost(viewer, row)) return null;
  return shapePost(row, viewer);
}

function author(row) {
  return publicUser({
    id: row.author_id,
    handle: row.handle,
    display_name: row.display_name,
    bio: row.bio,
    status: row.status,
    created_at: row.author_created,
  });
}

function shapePost(row, viewer) {
  const mine = viewer?.id === row.author_id;
  return {
    id: row.id,
    author: author(row),
    body: row.body,
    createdAt: row.created_at,
    editedAt: row.edited_at,
    commentCount: row.comment_count ?? 0,
    ...(row.state !== 'published' && (mine || isModerator(viewer)) ? { state: row.state } : {}),
  };
}

function shapeComment(row, viewer) {
  const mine = viewer?.id === row.author_id;
  return {
    id: row.id,
    postId: row.post_id,
    author: author(row),
    body: row.body,
    createdAt: row.created_at,
    ...(row.state !== 'published' && (mine || isModerator(viewer)) ? { state: row.state } : {}),
  };
}
