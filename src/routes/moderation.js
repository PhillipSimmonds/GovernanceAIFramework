import config from '../config.js';
import { requireModerator, requireUser } from '../auth.js';
import { now, queryAll, queryOne, run } from '../db.js';
import { badRequest, forbidden, notFound } from '../http.js';
import { publish } from '../events.js';
import { evaluate } from '../moderation/botsignals.js';
import { publicUser } from '../social.js';

// Moderation is a human process with machine assistance, not the other way
// round. Every automated decision here is reviewable, every review is
// attributed, and every author can see and appeal what happened to their own
// content.

const SUBJECT_TABLES = { post: 'posts', comment: 'comments', message: 'messages' };

export default function register(router) {
  // --- Anyone -------------------------------------------------------------

  router.post('/api/reports', async (ctx) => {
    const user = requireUser(ctx);
    const subjectType = String(ctx.body.subjectType ?? '');
    if (!['post', 'comment', 'message', 'user'].includes(subjectType)) {
      throw badRequest('Unknown subject type');
    }
    const subjectId = Number.parseInt(ctx.body.subjectId, 10);
    if (!Number.isFinite(subjectId)) throw badRequest('Missing subject id');
    const reason = String(ctx.body.reason ?? '').trim().slice(0, 1000);
    if (reason.length < 3) throw badRequest('Say briefly what is wrong');

    run(
      `INSERT INTO reports (reporter_id, subject_type, subject_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (reporter_id, subject_type, subject_id) DO UPDATE SET reason = excluded.reason`,
      user.id,
      subjectType,
      subjectId,
      reason,
      now(),
    );
    return { ok: true };
  });

  /** What the filter did to your own content, and why. */
  router.get('/api/me/moderation', async (ctx) => {
    const user = requireUser(ctx);
    const rows = queryAll(
      `SELECT * FROM moderation_events
        WHERE author_id = ? AND decision <> 'allow'
        ORDER BY created_at DESC LIMIT 50`,
      user.id,
    );
    return { events: rows.map((row) => shapeEvent(row, { includeBody: true })) };
  });

  router.post('/api/me/moderation/:id/appeal', async (ctx) => {
    const user = requireUser(ctx);
    const event = queryOne(
      'SELECT * FROM moderation_events WHERE id = ?',
      Number.parseInt(ctx.params.id, 10),
    );
    if (!event) throw notFound('No such decision');
    if (event.author_id !== user.id) throw forbidden('That decision is not yours to appeal');
    if (event.review_state === 'open') throw badRequest('This is already waiting on a moderator');

    const note = String(ctx.body.note ?? '').trim().slice(0, 1000);
    run(
      `UPDATE moderation_events
          SET review_state = 'open', reviewer_note = ?, reviewed_by = NULL, reviewed_at = NULL
        WHERE id = ?`,
      note ? `appeal: ${note}` : 'appeal',
      event.id,
    );
    return { ok: true };
  });

  // --- Moderators ---------------------------------------------------------

  router.get('/api/moderation/queue', async (ctx) => {
    requireModerator(ctx);
    const events = queryAll(
      `SELECT * FROM moderation_events WHERE review_state = 'open'
        ORDER BY created_at ASC LIMIT 100`,
    );
    const reports = queryAll(
      `SELECT r.*, u.handle AS reporter_handle FROM reports r
         JOIN users u ON u.id = r.reporter_id
        WHERE r.state = 'open' ORDER BY r.created_at ASC LIMIT 100`,
    );
    return {
      events: events.map((row) => shapeEvent(row, { includeBody: true })),
      reports: reports.map((row) => ({
        id: row.id,
        reporter: row.reporter_handle,
        subjectType: row.subject_type,
        subjectId: row.subject_id,
        reason: row.reason,
        createdAt: row.created_at,
        subject: loadSubject(row.subject_type, row.subject_id),
      })),
    };
  });

  router.post('/api/moderation/events/:id/resolve', async (ctx) => {
    const moderator = requireModerator(ctx);
    const event = queryOne(
      'SELECT * FROM moderation_events WHERE id = ?',
      Number.parseInt(ctx.params.id, 10),
    );
    if (!event) throw notFound('No such decision');

    const outcome = String(ctx.body.outcome ?? '');
    if (!['upheld', 'overturned', 'dismissed'].includes(outcome)) {
      throw badRequest("Outcome must be 'upheld', 'overturned' or 'dismissed'");
    }
    const note = String(ctx.body.note ?? '').trim().slice(0, 1000);

    // Overturning publishes the content; upholding takes it down for good.
    const table = SUBJECT_TABLES[event.subject_type];
    if (outcome === 'overturned') {
      run(`UPDATE ${table} SET state = 'published' WHERE id = ?`, event.subject_id);
      publish([event.author_id], 'moderation', {
        subjectType: event.subject_type,
        subjectId: event.subject_id,
        outcome: 'published',
      });
    } else if (outcome === 'upheld') {
      run(`UPDATE ${table} SET state = 'blocked' WHERE id = ?`, event.subject_id);
      publish([event.author_id], 'moderation', {
        subjectType: event.subject_type,
        subjectId: event.subject_id,
        outcome: 'blocked',
      });
    }

    run(
      `UPDATE moderation_events
          SET review_state = ?, reviewed_by = ?, reviewed_at = ?, reviewer_note = ?
        WHERE id = ?`,
      outcome,
      moderator.id,
      now(),
      note,
      event.id,
    );
    return { ok: true };
  });

  router.post('/api/moderation/reports/:id/resolve', async (ctx) => {
    requireModerator(ctx);
    const outcome = String(ctx.body.outcome ?? '');
    if (!['actioned', 'dismissed'].includes(outcome)) {
      throw badRequest("Outcome must be 'actioned' or 'dismissed'");
    }
    const info = run(
      'UPDATE reports SET state = ? WHERE id = ?',
      outcome,
      Number.parseInt(ctx.params.id, 10),
    );
    if (info.changes === 0) throw notFound('No such report');
    return { ok: true };
  });

  // --- Automated-account review -------------------------------------------

  router.get('/api/moderation/accounts', async (ctx) => {
    requireModerator(ctx);
    if (!config.botDetection.enabled) return { enabled: false, accounts: [] };

    const rows = queryAll(
      `SELECT b.*, u.handle, u.display_name, u.bio, u.status, u.created_at AS joined
         FROM bot_signals b JOIN users u ON u.id = b.user_id
        WHERE b.review_state = 'queued'
        ORDER BY b.score DESC, b.updated_at ASC LIMIT 100`,
    );
    return {
      enabled: true,
      threshold: config.botDetection.reviewThreshold,
      accounts: rows.map((row) => ({
        user: publicUser({
          id: row.user_id,
          handle: row.handle,
          display_name: row.display_name,
          bio: row.bio,
          status: row.status,
          created_at: row.joined,
        }),
        score: row.score,
        signals: JSON.parse(row.signals),
        updatedAt: row.updated_at,
      })),
    };
  });

  router.get('/api/moderation/accounts/:handle', async (ctx) => {
    requireModerator(ctx);
    const user = queryOne('SELECT * FROM users WHERE handle = ?', ctx.params.handle);
    if (!user) throw notFound('No such person');
    const fresh = evaluate(user.id, { force: true });
    return {
      user: publicUser(user),
      score: fresh?.score ?? 0,
      signals: fresh?.signals ?? [],
      enabled: config.botDetection.enabled,
    };
  });

  router.post('/api/moderation/accounts/:handle/resolve', async (ctx) => {
    const moderator = requireModerator(ctx);
    const user = queryOne('SELECT * FROM users WHERE handle = ?', ctx.params.handle);
    if (!user) throw notFound('No such person');

    const outcome = String(ctx.body.outcome ?? '');
    if (!['cleared', 'confirmed'].includes(outcome)) {
      throw badRequest("Outcome must be 'cleared' or 'confirmed'");
    }
    const note = String(ctx.body.note ?? '').trim().slice(0, 1000);

    run(
      `INSERT INTO bot_signals (user_id, score, signals, updated_at, review_state, reviewed_by, reviewed_at, note)
       VALUES (?, 0, '[]', ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         review_state = excluded.review_state,
         reviewed_by = excluded.reviewed_by,
         reviewed_at = excluded.reviewed_at,
         note = excluded.note`,
      user.id,
      now(),
      outcome,
      moderator.id,
      now(),
      note,
    );

    // Suspension is a separate, explicit act by a moderator. The score alone
    // never suspends anyone.
    if (outcome === 'confirmed' && ctx.body.suspend === true) {
      run(`UPDATE users SET status = 'suspended' WHERE id = ?`, user.id);
      run('DELETE FROM sessions WHERE user_id = ?', user.id);
    }
    if (outcome === 'cleared' && user.status === 'suspended') {
      run(`UPDATE users SET status = 'active' WHERE id = ?`, user.id);
    }
    return { ok: true };
  });
}

function loadSubject(type, id) {
  const table = SUBJECT_TABLES[type];
  if (!table) {
    if (type !== 'user') return null;
    const user = queryOne('SELECT * FROM users WHERE id = ?', id);
    return user ? { type: 'user', user: publicUser(user) } : null;
  }
  const bodyColumn = 'body';
  const authorColumn = type === 'message' ? 'sender_id' : 'author_id';
  const row = queryOne(
    `SELECT t.id, t.${bodyColumn} AS body, t.state, t.created_at, u.handle
       FROM ${table} t JOIN users u ON u.id = t.${authorColumn} WHERE t.id = ?`,
    id,
  );
  if (!row) return null;
  return {
    type,
    id: row.id,
    author: row.handle,
    body: row.body,
    state: row.state,
    createdAt: row.created_at,
  };
}

function shapeEvent(row, { includeBody = false } = {}) {
  return {
    id: row.id,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    decision: row.decision,
    source: row.source,
    categories: JSON.parse(row.categories),
    rationale: row.rationale,
    model: row.model,
    latencyMs: row.latency_ms,
    createdAt: row.created_at,
    reviewState: row.review_state,
    reviewerNote: row.reviewer_note,
    ...(includeBody ? { subject: loadSubject(row.subject_type, row.subject_id) } : {}),
  };
}
