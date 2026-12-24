import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { join, resolve } from 'node:path';

export function readConfig(env = process.env) {
  const number = (name, fallback, max) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be a whole number from 1 to ${max}`);
    return value;
  };
  return {
    port: number('PORT', 4870, 65535),
    maxBytes: number('MAX_MB', 80, 2000) * 1024 * 1024,
    dataDir: resolve(env.DATA_DIR || join(import.meta.dirname, 'data')),
  };
}

export function openStore(dataDir) {
  for (const dir of ['originals', 'views', 'thumbs']) mkdirSync(join(dataDir, dir), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, 'safelight.db'), { timeout: 5000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK (id = 1), username TEXT NOT NULL, pin_hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS failures (at INTEGER NOT NULL, ip TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS images (
      id TEXT PRIMARY KEY, sha TEXT NOT NULL UNIQUE, name TEXT NOT NULL, ext TEXT NOT NULL,
      bytes INTEGER NOT NULL, w INTEGER NOT NULL, h INTEGER NOT NULL, taken TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS images_order ON images (taken DESC, id DESC);
  `);
  return db;
}

export const clearTemp = (dataDir) => {
  rmSync(join(dataDir, 'tmp'), { recursive: true, force: true });
  mkdirSync(join(dataDir, 'tmp'), { mode: 0o700 });
};

const scrypt = (pin, salt) => scryptSync(pin, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export function hashPin(pin) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scrypt(pin, salt).toString('hex')}`;
}

export function checkPin(pin, stored) {
  const [salt, hash] = stored.split(':').map((part) => Buffer.from(part, 'hex'));
  return timingSafeEqual(scrypt(pin, salt), hash);
}

export function setOwner(db, username, pin) {
  if (!/^[\w.-]{3,32}$/.test(username)) throw new Error('Username needs 3 to 32 letters, numbers, dots, dashes or underscores.');
  if (!/^\d{6,12}$/.test(pin)) throw new Error('PIN needs 6 to 12 digits.');
  if (/^(\d)\1+$/.test(pin) || '01234567890123'.includes(pin) || '98765432109876'.includes(pin)) throw new Error('That PIN is too easy to guess.');
  db.prepare('INSERT INTO owner VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET username = excluded.username, pin_hash = excluded.pin_hash').run(username.toLowerCase(), hashPin(pin));
  db.exec('DELETE FROM sessions; DELETE FROM failures;');
}
