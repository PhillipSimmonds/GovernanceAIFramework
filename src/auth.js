import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import config from './config.js';
import { now, queryOne, run } from './db.js';
import { badRequest, forbidden, parseCookies, serializeCookie, unauthorized } from './http.js';

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const SESSION_COOKIE = 'ps_session';

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');
  return { hash, salt };
}

export function verifyPassword(password, hash, salt) {
  const candidate = scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  const expected = Buffer.from(hash, 'hex');
  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
}

/**
 * IP addresses are hashed with a server secret before storage. We need to know
 * that two signups came from the same place; we never need to know where.
 */
export function hashIp(ip) {
  if (!ip) return null;
  return createHmac('sha256', config.ipHashSecret).update(ip).digest('hex').slice(0, 32);
}

export function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress ?? null;
}

function hashToken(token) {
  return createHmac('sha256', config.ipHashSecret).update(token).digest('hex');
}

export function createSession(userId) {
  const token = randomBytes(32).toString('base64url');
  const createdAt = now();
  const expiresAt = createdAt + config.sessionTtlDays * 24 * 60 * 60 * 1000;
  run(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    hashToken(token),
    userId,
    createdAt,
    expiresAt,
  );
  return { token, expiresAt };
}

export function destroySession(token) {
  if (!token) return;
  run('DELETE FROM sessions WHERE token_hash = ?', hashToken(token));
}

export function sessionCookie(token, expiresAt) {
  return serializeCookie(SESSION_COOKIE, token, {
    maxAge: Math.max(0, Math.floor((expiresAt - now()) / 1000)),
    secure: config.cookieSecure,
    sameSite: 'Lax',
  });
}

export function clearedSessionCookie() {
  return serializeCookie(SESSION_COOKIE, '', { maxAge: 0, secure: config.cookieSecure });
}

/** Resolve the signed-in user, or null. Expired sessions are cleaned up here. */
export function currentUser(req) {
  const token = parseCookies(req.headers.cookie ?? '')[SESSION_COOKIE];
  if (!token) return null;
  const tokenHash = hashToken(token);
  const row = queryOne(
    `SELECT u.id, u.handle, u.display_name, u.bio, u.role, u.status, u.created_at, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`,
    tokenHash,
  );
  if (!row) return null;
  if (row.expires_at <= now()) {
    run('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
    return null;
  }
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.display_name,
    bio: row.bio,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
    sessionToken: token,
  };
}

export function requireUser(ctx) {
  if (!ctx.user) throw unauthorized();
  if (ctx.user.status === 'suspended') throw forbidden('This account is suspended');
  return ctx.user;
}

export function requireModerator(ctx) {
  const user = requireUser(ctx);
  if (user.role !== 'moderator' && user.role !== 'admin') throw forbidden('Moderators only');
  return user;
}

const HANDLE_RE = /^[a-z0-9_]{3,24}$/;

export function normaliseHandle(input) {
  const handle = String(input ?? '').trim().toLowerCase();
  if (!HANDLE_RE.test(handle)) {
    throw badRequest('Handle must be 3-24 characters: lowercase letters, numbers, or underscore');
  }
  return handle;
}

export function validatePassword(password) {
  const value = String(password ?? '');
  if (value.length < 10) throw badRequest('Password must be at least 10 characters');
  if (value.length > 256) throw badRequest('Password must be at most 256 characters');
  return value;
}
