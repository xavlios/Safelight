import express from 'express';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, createWriteStream } from 'node:fs';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import heicConvert from 'heic-convert';
import { checkPin, clearTemp, hashPin, openStore, readConfig } from './store.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REMEMBER = 14 * DAY;
const COOKIE = '__Host-safelight';
const PAGE = 100;
const SORTS = { taken: 'i.taken', added: 'i.added', name: 'i.name COLLATE NOCASE', size: 'i.bytes' };
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });

// Decide the type from the file's own bytes, never from its name or the browser's claim.
function sniff(head) {
  const text = head.toString('latin1');
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg';
  if (text.startsWith('\x89PNG')) return 'png';
  if (text.startsWith('GIF8')) return 'gif';
  if (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP') return 'webp';
  if (text.startsWith('II*\0') || text.startsWith('MM\0*')) return 'tif';
  if (text.slice(4, 8) === 'ftyp') {
    const brands = text.slice(8, Math.min(head.readUInt32BE(0), 64));
    if (/avi[fs]/.test(brands)) return 'avif';
    if (/hei[cxms]|hev[cx]|mif1|msf1/.test(brands)) return 'heic';
  }
  return null;
}

async function readHead(file) {
  const handle = await open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(64), 0, 64, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const LOCAL_TIME = /^(19|20)\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

// shortcut: takes the earliest date in the EXIF block as the capture time, swap in an EXIF parser if dates come out wrong.
function exifDate(exif) {
  const dates = exif?.toString('latin1').match(/\d{4}:\d\d:\d\d \d\d:\d\d:\d\d/g) ?? [];
  return dates.map((d) => d.replace(/^(\d+):(\d+):(\d+) /, '$1-$2-$3T')).filter((d) => LOCAL_TIME.test(d)).sort()[0];
}

function cleanName(raw) {
  let name = '';
  try { name = decodeURIComponent(raw ?? ''); } catch { /* unreadable name: use the fallback */ }
  return name.replace(/[\p{C}/\\:*?"<>|]/gu, '_').slice(-150).trim() || 'image';
}

function albumName(body) {
  const name = typeof body?.name === 'string' ? body.name.replace(/\p{C}/gu, '').trim() : '';
  if (!name || name.length > 100) throw httpError(400, 'Album names need 1 to 100 characters.');
  return name;
}

function imageIds(body) {
  const ids = body?.ids ?? [];
  if (!Array.isArray(ids) || ids.length > 10_000 || ids.some((id) => typeof id !== 'string')) throw httpError(400, 'That list of images can\'t be read.');
  return ids;
}

function readCursor(raw) {
  try {
    const cursor = JSON.parse(Buffer.from(raw, 'base64url'));
    if (cursor.length === 2 && cursor.every((part) => ['string', 'number'].includes(typeof part))) return cursor;
  } catch { /* fall through */ }
  throw httpError(400, 'Reload the page and try again.');
}

export function createApp({ dataDir, maxBytes }) {
  const db = openStore(dataDir);
  clearTemp(dataDir);
  const file = (kind, id, ext = 'webp') => join(dataDir, kind, `${id}.${ext}`);
  const removeFiles = ({ id, ext }) => Promise.all([file('originals', id, ext), file('views', id), file('thumbs', id)].map((path) => rm(path, { force: true })));
  const audit = (event, ip) => {
    const line = `${new Date().toISOString()} ${event} ${ip}`;
    console.warn(line);
    appendFileSync(join(dataDir, 'security.log'), `${line}\n`);
  };
  const decoyHash = hashPin('0');

  const app = express();
  app.disable('x-powered-by');
  // The server only listens on this machine, so the only caller is your own HTTPS proxy.
  app.set('trust proxy', 'loopback');

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Robots-Tag': 'noindex, nofollow',
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    else if (!['localhost', '127.0.0.1'].includes(req.hostname)) return res.status(403).send('Open Safelight over HTTPS.');
    if (!['GET', 'HEAD'].includes(req.method)) {
      const site = req.get('sec-fetch-site');
      const sameOrigin = site ? site === 'same-origin' : req.get('origin') === `${req.protocol}://${req.get('host')}`;
      if (!sameOrigin) {
        audit('blocked-cross-site-request', req.ip);
        return res.status(403).json({ error: 'Request blocked.' });
      }
    }
    next();
  });

  app.use(express.static(join(import.meta.dirname, 'public')));

  const api = express.Router();
  app.use('/api', api);
  api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const cookieOptions = { httpOnly: true, secure: true, sameSite: 'strict', path: '/' };
  const sessionToken = (req) => req.get('cookie')?.match(/(?:^|; )__Host-safelight=([\w-]{43})(?:;|$)/)?.[1];

  api.post('/login', express.json({ limit: '2kb' }), (req, res) => {
    const { username, pin, remember } = req.body ?? {};
    if (typeof username !== 'string' || typeof pin !== 'string' || username.length > 64 || pin.length > 64) throw httpError(400, 'Enter your username and PIN.');
    const owner = db.prepare('SELECT username, pin_hash FROM owner').get();
    if (!owner) throw httpError(503, 'No login exists yet. Run "npm run setup" on the server.');

    const now = Date.now();
    db.prepare('DELETE FROM failures WHERE at < ?').run(now - 60 * MINUTE);
    const { mine } = db.prepare('SELECT count(*) AS mine FROM failures WHERE ip = ? AND at > ?').get(req.ip, now - 15 * MINUTE);
    const { all } = db.prepare('SELECT count(*) AS "all" FROM failures').get();
    // The second limit covers someone guessing from many addresses at once.
    if (mine >= 5 || all >= 30) throw httpError(429, `Too many wrong tries. Wait ${mine >= 5 ? '15 minutes' : 'an hour'} and try again.`);

    const nameOk = username.trim().toLowerCase() === owner.username;
    // The PIN check is synchronous on purpose: parallel guesses can't slip past the limit above.
    const pinOk = checkPin(pin, nameOk ? owner.pin_hash : decoyHash);
    if (!nameOk || !pinOk) {
      db.prepare('INSERT INTO failures VALUES (?, ?)').run(now, req.ip);
      audit(mine === 4 ? 'login-failed-now-locked' : 'login-failed', req.ip);
      throw httpError(401, 'Wrong username or PIN.');
    }

    const token = randomBytes(32).toString('base64url');
    const life = remember === true ? REMEMBER : DAY / 2;
    db.prepare('DELETE FROM sessions WHERE expires < ?').run(now);
    db.prepare('INSERT INTO sessions VALUES (?, ?)').run(sha256(token), now + life);
    db.prepare('DELETE FROM failures WHERE ip = ?').run(req.ip);
    audit('login-ok', req.ip);
    res.cookie(COOKIE, token, remember === true ? { ...cookieOptions, maxAge: life } : cookieOptions);
    res.status(204).end();
  });

  // Everything below this line needs a login.
  api.use((req, res, next) => {
    const token = sessionToken(req);
    const session = token && db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires > ?').get(sha256(token), Date.now());
    if (!session) throw httpError(401, 'Sign in first.');
    next();
  });

  api.post('/logout', (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(sessionToken(req)));
    res.clearCookie(COOKIE, cookieOptions).set('Clear-Site-Data', '"cache"').status(204).end();
  });

  api.get('/images', (req, res) => {
    const { sort = 'taken', order = 'desc', album, exclude, cursor } = req.query;
    if (!Object.hasOwn(SORTS, sort) || !['asc', 'desc'].includes(order)) throw httpError(400, 'Unknown sort order.');
    const key = SORTS[sort];
    // Either the images in one album, or every image that isn't in it yet.
    const scope = album || exclude ? `i.id ${album ? '' : 'NOT '}IN (SELECT image_id FROM album_images WHERE album_id = ?)` : 'true';
    const inScope = album || exclude ? [String(album || exclude)] : [];
    const after = cursor ? readCursor(String(cursor)) : [];
    const images = db.prepare(`
      SELECT i.id, i.name, i.bytes, i.w, i.h, i.taken, i.added FROM images i WHERE ${scope}
      ${cursor ? `AND (${key}, i.id) ${order === 'asc' ? '>' : '<'} (?, ?)` : ''}
      ORDER BY ${key} ${order}, i.id ${order} LIMIT ${PAGE}`).all(...inScope, ...after);
    const { total } = db.prepare(`SELECT count(*) AS total FROM images i WHERE ${scope}`).get(...inScope);
    const last = images.length === PAGE && images.at(-1);
    const next = last ? Buffer.from(JSON.stringify([last[sort === 'size' ? 'bytes' : sort], last.id])).toString('base64url') : null;
    res.json({ images, total, maxBytes, next });
  });

  const json = express.json({ limit: '1mb' });
  const addToAlbum = (album, ids) => {
    const add = db.prepare('INSERT OR IGNORE INTO album_images SELECT ?, id, ? FROM images WHERE id = ?');
    const now = new Date().toISOString();
    db.exec('BEGIN');
    try {
      for (const id of ids) add.run(album, now, id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  api.param('album', (req, res, next, id) => {
    req.album = db.prepare('SELECT * FROM albums WHERE id = ?').get(id);
    next(req.album ? undefined : httpError(404, 'That album no longer exists.'));
  });
  api.get('/albums', (req, res) => {
    res.json(db.prepare(`
      SELECT b.id, b.name, count(a.image_id) AS count, coalesce(max(a.added), b.created) AS changed,
        (SELECT image_id FROM album_images WHERE album_id = b.id ORDER BY added DESC, rowid DESC LIMIT 1) AS cover
      FROM albums b LEFT JOIN album_images a ON a.album_id = b.id GROUP BY b.id`).all());
  });
  api.post('/albums', json, (req, res) => {
    const name = albumName(req.body);
    const ids = imageIds(req.body);
    const id = randomUUID();
    db.prepare('INSERT INTO albums VALUES (?, ?, ?)').run(id, name, new Date().toISOString());
    addToAlbum(id, ids);
    res.status(201).json({ id, name });
  });
  api.patch('/albums/:album', json, (req, res) => {
    db.prepare('UPDATE albums SET name = ? WHERE id = ?').run(albumName(req.body), req.album.id);
    res.status(204).end();
  });
  api.delete('/albums/:album', (req, res) => {
    db.prepare('DELETE FROM albums WHERE id = ?').run(req.album.id);
    res.status(204).end();
  });
  api.post('/albums/:album/images', json, (req, res) => {
    addToAlbum(req.album.id, imageIds(req.body));
    res.status(204).end();
  });
  api.delete('/albums/:album/images', json, (req, res) => {
    const remove = db.prepare('DELETE FROM album_images WHERE album_id = ? AND image_id = ?');
    for (const id of imageIds(req.body)) remove.run(req.album.id, id);
    res.status(204).end();
  });

  api.post('/images', async (req, res) => {
    const tooBig = () => httpError(413, `Larger than the ${maxBytes / 1024 / 1024} MB limit.`);
    if (Number(req.get('content-length')) > maxBytes) throw tooBig();
    const album = req.get('x-album');
    if (album && !db.prepare('SELECT 1 FROM albums WHERE id = ?').get(album)) throw httpError(404, 'That album no longer exists.');

    const id = randomUUID();
    const temp = join(dataDir, 'tmp', id);
    const hash = createHash('sha256');
    let bytes = 0;
    let ext;
    try {
      await pipeline(req, async function* (source) {
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > maxBytes) throw tooBig();
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));

      const sha = hash.digest('hex');
      const existing = db.prepare('SELECT id FROM images WHERE sha = ?').get(sha);
      if (existing) {
        if (album) addToAlbum(album, [existing.id]);
        return res.json({ id: existing.id, duplicate: true });
      }
      ext = sniff(await readHead(temp));
      if (!ext) throw httpError(415, 'Not a supported image type.');

      let thumb;
      let taken;
      try {
        // Buffers, not paths: sharp keeps files open, which blocks the rename on Windows.
        const original = await readFile(temp);
        const { exif } = await sharp(original).metadata();
        const source = ext === 'heic' ? Buffer.from(await heicConvert({ buffer: original, format: 'JPEG', quality: 0.95 })) : original;
        thumb = await sharp(source, { failOn: 'error' }).autoOrient().resize({ width: 1600, height: 480, fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(file('thumbs', id));
        await sharp(source, { failOn: 'error', animated: ext === 'gif' || ext === 'webp' }).autoOrient().resize({ width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true }).webp({ quality: 86 }).toFile(file('views', id));
        taken = exifDate(exif);
      } catch (error) {
        console.error('image decode failed:', error.message);
        throw httpError(422, 'This image is damaged or can\'t be read.');
      }
      const claimed = req.get('x-taken');
      taken ??= LOCAL_TIME.test(claimed) ? claimed : new Date().toISOString().slice(0, 19);

      await rename(temp, file('originals', id, ext));
      db.prepare('INSERT INTO images (id, sha, name, ext, bytes, w, h, taken, added) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, sha, cleanName(req.get('x-filename')), ext, bytes, thumb.width, thumb.height, taken, new Date().toISOString());
    } catch (error) {
      if (ext) await removeFiles({ id, ext });
      throw error;
    } finally {
      await rm(temp, { force: true });
    }
    if (album) addToAlbum(album, [id]);
    res.status(201).json({ id });
  });

  api.param('id', (req, res, next, id) => {
    req.image = db.prepare('SELECT * FROM images WHERE id = ?').get(id);
    next(req.image ? undefined : httpError(404, 'That image no longer exists.'));
  });

  const cached = { root: dataDir, cacheControl: false, headers: { 'Cache-Control': 'private, max-age=31536000, immutable' } };
  api.get('/images/:id/thumb', (req, res) => res.sendFile(`thumbs/${req.image.id}.webp`, cached));
  api.get('/images/:id/view', (req, res) => res.sendFile(`views/${req.image.id}.webp`, cached));
  api.get('/images/:id/original', (req, res) => {
    const { id, ext, name } = req.image;
    res.download(`originals/${id}.${ext}`, `${name.replace(/\.[^.]*$/, '')}.${ext}`, { root: dataDir });
  });
  api.delete('/images/:id', async (req, res) => {
    db.prepare('DELETE FROM images WHERE id = ?').run(req.image.id);
    await removeFiles(req.image);
    res.status(204).end();
  });

  app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status ?? 500;
    if (status >= 500 && !error.expose) console.error(error);
    res.status(status).json({ error: error.expose ? error.message : 'Something went wrong on the server.' });
  });
  return { app, db };
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const config = readConfig();
  const { app, db } = createApp(config);
  if (!db.prepare('SELECT 1 FROM owner').get()) console.warn('No login yet. Run "npm run setup" first.');
  const server = app.listen(config.port, '127.0.0.1', (error) => {
    if (error) throw error;
    console.log(`Safelight is on http://localhost:${config.port}, images in ${config.dataDir}`);
  });
  server.requestTimeout = 30 * MINUTE; // big uploads over slow phone data
}
