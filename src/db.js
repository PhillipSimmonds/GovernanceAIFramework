import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import config from './config.js';

const here = dirname(fileURLToPath(import.meta.url));

let db = null;

export function getDb() {
  if (db) return db;
  db = open(config.databasePath);
  return db;
}

export function open(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const handle = new DatabaseSync(path);
  handle.exec(readFileSync(join(here, 'schema.sql'), 'utf8'));
  return handle;
}

/** Swap in a different handle. Used by the tests, which run against :memory:. */
export function setDb(handle) {
  db = handle;
}

export function now() {
  return Date.now();
}

/** Run `fn` inside a transaction, rolling back if it throws. */
export function transaction(fn) {
  const handle = getDb();
  handle.exec('BEGIN');
  try {
    const result = fn(handle);
    handle.exec('COMMIT');
    return result;
  } catch (err) {
    handle.exec('ROLLBACK');
    throw err;
  }
}

export function queryAll(sql, ...params) {
  return getDb().prepare(sql).all(...params);
}

export function queryOne(sql, ...params) {
  return getDb().prepare(sql).get(...params) ?? null;
}

export function run(sql, ...params) {
  return getDb().prepare(sql).run(...params);
}

/** Friendship rows are stored with the lower id first; normalise before use. */
export function pairKey(a, b) {
  return a < b ? [a, b] : [b, a];
}
