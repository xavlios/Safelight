import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, rmSync, statSync } from 'node:fs';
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
  if (db.prepare('PRAGMA user_version').get().user_version < 1) addAlbums(db, dataDir);
  return db;
}

// Version 1: albums, and the date each image was added.
function addAlbums(db, dataDir) {
  db.exec("BEGIN IMMEDIATE; ALTER TABLE images ADD COLUMN added TEXT NOT NULL DEFAULT ''");
  try {
    const update = db.prepare('UPDATE images SET added = ? WHERE id = ?');
    for (const { id, ext, taken } of db.prepare('SELECT id, ext, taken FROM images').all()) {
      // The stored file was last written when it was uploaded.
      const stored = statSync(join(dataDir, 'originals', `${id}.${ext}`), { throwIfNoEntry: false });
      update.run(stored ? stored.mtime.toISOString() : `${taken}.000Z`, id);
    }
    db.exec(`
      CREATE TABLE albums (id TEXT PRIMARY KEY, name TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE album_images (
        album_id TEXT NOT NULL REFERENCES albums (id) ON DELETE CASCADE,
        image_id TEXT NOT NULL REFERENCES images (id) ON DELETE CASCADE,
        added TEXT NOT NULL,
        PRIMARY KEY (album_id, image_id)
      );
      CREATE INDEX album_images_image ON album_images (image_id);
      PRAGMA user_version = 1;
      COMMIT;
    `);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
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
