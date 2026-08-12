import config from '../config.js';
import { now, queryOne, run } from '../db.js';
import {
  clearedSessionCookie,
  clientIp,
  createSession,
  destroySession,
  hashIp,
  hashPassword,
  normaliseHandle,
  requireUser,
  sessionCookie,
  validatePassword,
  verifyPassword,
} from '../auth.js';
import { badRequest, conflict, unauthorized } from '../http.js';
import { evaluate } from '../moderation/botsignals.js';
import { publicUser, requireText } from '../social.js';
import { enforce } from '../ratelimit.js';

export default function register(router) {
  router.post('/api/auth/register', async (ctx) => {
    enforce(`auth:${ctx.ip}`, config.rateLimits.auth);

    const handle = normaliseHandle(ctx.body.handle);
    const password = validatePassword(ctx.body.password);
    const displayName = requireText(ctx.body.displayName ?? handle, {
      field: 'Display name',
      max: config.limits.displayName,
    });

    if (queryOne('SELECT 1 AS ok FROM users WHERE handle = ?', handle)) {
      throw conflict('That handle is taken');
    }

    const { hash, salt } = hashPassword(password);
    const info = run(
      `INSERT INTO users (handle, display_name, password_hash, password_salt, signup_ip_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      handle,
      displayName,
      hash,
      salt,
      hashIp(ctx.ip),
      now(),
    );
    const userId = Number(info.lastInsertRowid);

    // Registration is the first behavioural datapoint an account has.
    evaluate(userId, { force: true });

    const session = createSession(userId);
    ctx.res.setHeader('set-cookie', sessionCookie(session.token, session.expiresAt));
    return { user: publicUser(queryOne('SELECT * FROM users WHERE id = ?', userId)) };
  });

  router.post('/api/auth/login', async (ctx) => {
    enforce(`auth:${ctx.ip}`, config.rateLimits.auth);

    const handle = String(ctx.body.handle ?? '').trim().toLowerCase();
    const password = String(ctx.body.password ?? '');
    const row = queryOne('SELECT * FROM users WHERE handle = ?', handle);

    // Same failure for "no such handle" and "wrong password", and the same work
    // either way, so the response does not reveal which accounts exist.
    const ok = row
      ? verifyPassword(password, row.password_hash, row.password_salt)
      : verifyPassword(password, hashPassword('placeholder').hash, 'placeholder');

    if (!row || !ok) throw unauthorized('Handle or password is incorrect');

    const session = createSession(row.id);
    ctx.res.setHeader('set-cookie', sessionCookie(session.token, session.expiresAt));
    return { user: publicUser(row) };
  });

  router.post('/api/auth/logout', async (ctx) => {
    if (ctx.user) destroySession(ctx.user.sessionToken);
    ctx.res.setHeader('set-cookie', clearedSessionCookie());
    return { ok: true };
  });

  router.get('/api/me', async (ctx) => {
    const user = requireUser(ctx);
    const row = queryOne('SELECT * FROM users WHERE id = ?', user.id);
    return {
      user: { ...publicUser(row), role: row.role },
      config: {
        feedOrder: config.feedOrder,
        limits: config.limits,
        aiFilter: config.moderation.enabled,
      },
    };
  });

  router.patch('/api/me', async (ctx) => {
    const user = requireUser(ctx);
    const updates = [];
    const params = [];

    if (ctx.body.displayName !== undefined) {
      updates.push('display_name = ?');
      params.push(
        requireText(ctx.body.displayName, {
          field: 'Display name',
          max: config.limits.displayName,
        }),
      );
    }
    if (ctx.body.bio !== undefined) {
      updates.push('bio = ?');
      params.push(
        requireText(ctx.body.bio, { field: 'Bio', max: config.limits.bioLength, min: 0 }),
      );
    }
    if (updates.length === 0) throw badRequest('Nothing to update');

    params.push(user.id);
    run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, ...params);
    return { user: publicUser(queryOne('SELECT * FROM users WHERE id = ?', user.id)) };
  });

  router.post('/api/me/password', async (ctx) => {
    const user = requireUser(ctx);
    enforce(`auth:${ctx.ip}`, config.rateLimits.auth);

    const row = queryOne('SELECT * FROM users WHERE id = ?', user.id);
    if (!verifyPassword(String(ctx.body.currentPassword ?? ''), row.password_hash, row.password_salt)) {
      throw unauthorized('Current password is incorrect');
    }
    const next = validatePassword(ctx.body.newPassword);
    const { hash, salt } = hashPassword(next);
    run('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?', hash, salt, user.id);

    // Changing a password ends every other session.
    run('DELETE FROM sessions WHERE user_id = ?', user.id);
    const session = createSession(user.id);
    ctx.res.setHeader('set-cookie', sessionCookie(session.token, session.expiresAt));
    return { ok: true };
  });
}
