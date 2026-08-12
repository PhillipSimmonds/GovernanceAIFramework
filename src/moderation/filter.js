import config from '../config.js';
import { now, queryAll, run } from '../db.js';
import { classify, isConfigured } from './classifier.js';
import { contentFingerprint, normalise, screen } from './heuristics.js';

// The AI filter, end to end. Every post, comment and message goes through
// `review` before it becomes visible to anyone else.
//
// Three outcomes, and only three:
//   published — visible to the people it was addressed to
//   held      — visible to the author and moderators only, queued for review
//   blocked   — not delivered; the author is told, and can appeal
//
// A filter that fails silently is worse than no filter. Every hold and block
// writes a moderation_event with a rationale attached.

const RANK = { allow: 0, hold: 1, block: 2 };
const STATE = { allow: 'published', hold: 'held', block: 'blocked' };

const RECENT_WINDOW_MS = 60 * 60 * 1000;
const DUPLICATE_THRESHOLD = 3;

function strongest(...decisions) {
  return decisions.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'allow');
}

/** Has this author posted substantially the same thing several times in the last hour? */
function duplicateCount(surface, authorId, text) {
  const fingerprint = contentFingerprint(text);
  if (fingerprint.length < 12) return 0;
  const since = now() - RECENT_WINDOW_MS;

  const table = surface === 'message' ? 'messages' : surface === 'comment' ? 'comments' : 'posts';
  const authorColumn = surface === 'message' ? 'sender_id' : 'author_id';
  const rows = queryAll(
    `SELECT body FROM ${table} WHERE ${authorColumn} = ? AND created_at >= ?
      ORDER BY created_at DESC LIMIT 25`,
    authorId,
    since,
  );
  return rows.filter((row) => contentFingerprint(row.body) === fingerprint).length;
}

/**
 * @param {{surface: 'post'|'comment'|'message', text: string, authorId: number}} input
 * @returns {Promise<{state: string, decision: string, categories: string[],
 *   rationale: string, source: string, model: string|null, latencyMs: number|null}>}
 */
export async function review({ surface, text, authorId }) {
  const body = normalise(text);

  const local = screen(body);
  const categories = new Set(local.categories);
  const reasons = [...local.reasons];
  let decision = local.decision;
  let source = 'heuristics';
  let model = null;
  let latencyMs = null;

  const repeats = duplicateCount(surface, authorId, body);
  if (repeats >= DUPLICATE_THRESHOLD) {
    categories.add('spam');
    reasons.push(`posted ${repeats + 1} times in the last hour`);
    decision = strongest(decision, 'hold');
  }

  if (config.moderation.enabled && isConfigured() && body.length > 0) {
    try {
      const verdict = await classify({ surface, text: body });
      decision = strongest(decision, verdict.verdict);
      for (const category of verdict.categories) categories.add(category);
      if (verdict.rationale) reasons.push(verdict.rationale);
      source = 'model';
      model = verdict.model;
      latencyMs = verdict.latencyMs;
    } catch (err) {
      // The filter being down is our problem, not the author's. Depending on
      // configuration we either publish and queue for review, or hold.
      source = 'fallback';
      reasons.push(`filter unavailable (${err.code ?? err.name ?? 'error'})`);
      categories.add('unreviewed');
      if (config.moderation.failMode === 'hold') decision = strongest(decision, 'hold');
      else decision = strongest(decision, 'allow');
      console.warn('[filter] model pass failed:', err.message);
    }
  }

  return {
    state: STATE[decision],
    decision,
    categories: [...categories],
    rationale: reasons.join('; ').slice(0, 1000),
    source,
    model,
    latencyMs,
  };
}

/**
 * Persist the decision. Clean `allow`s from the heuristics path are not stored —
 * there is nothing to review and no reason to keep a record of ordinary speech.
 */
export function recordDecision({ subjectType, subjectId, authorId, result }) {
  const worthRecording = result.decision !== 'allow' || result.source === 'fallback';
  if (!worthRecording) return null;

  const info = run(
    `INSERT INTO moderation_events
       (subject_type, subject_id, author_id, decision, source, categories, rationale,
        model, latency_ms, created_at, review_state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    subjectType,
    subjectId,
    authorId,
    result.decision,
    result.source,
    JSON.stringify(result.categories),
    result.rationale,
    result.model,
    result.latencyMs,
    now(),
    result.decision === 'allow' ? 'dismissed' : 'open',
  );
  return Number(info.lastInsertRowid);
}

/** What the author is told when their content does not go straight out. */
export function authorNotice(result) {
  if (result.decision === 'allow') return null;
  if (result.decision === 'block') {
    return {
      state: 'blocked',
      message: 'This was blocked by the content filter and has not been posted.',
      rationale: result.rationale,
      appealable: true,
    };
  }
  return {
    state: 'held',
    message: 'This is waiting on a moderator. Only you can see it until then.',
    rationale: result.rationale,
    appealable: true,
  };
}
