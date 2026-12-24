import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import sharp from 'sharp';
import { createApp } from './server.js';
import { openStore, setOwner } from './store.js';

const dataDir = mkdtempSync(join(tmpdir(), 'safelight-'));
const { app, db } = createApp({ dataDir, maxBytes: 1024 * 1024 });
let server, base, cookie;

const call = (path, { headers, ...options } = {}) => fetch(base + path, { ...options, headers: { origin: base, 'sec-fetch-site': 'same-origin', cookie: cookie ?? '', ...headers } });
const login = (body, headers) => call('/api/login', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ username: 'xav', pin: '482915', ...body }) });
const upload = (body, headers) => call('/api/images', { method: 'POST', body, headers });
const list = async () => (await call('/api/images')).json();
const picture = (options = {}) => sharp({ create: { width: 300, height: 200, channels: 3, background: options.color ?? 'red' } });
const filesOnDisk = () => ['originals', 'views', 'thumbs', 'tmp'].flatMap((dir) => readdirSync(join(dataDir, dir)));

before(async () => {
  setOwner(db, 'Xav', '482915');
  await new Promise((done) => { server = app.listen(0, '127.0.0.1', done); });
  base = `http://localhost:${server.address().port}`;
});
after(() => { server.close(); db.close(); rmSync(dataDir, { recursive: true, force: true }); });

test('weak PINs are refused and the PIN is stored hashed', () => {
  for (const pin of ['12345', '111111', '123456', '987654', 'abcdef']) assert.throws(() => setOwner(db, 'xav', pin));
  assert.ok(!readFileSync(join(dataDir, 'safelight.db')).includes('482915'));
});

test('nothing is reachable without a login', async () => {
  for (const [method, path] of [['GET', '/images'], ['POST', '/images'], ['GET', '/images/x/thumb'], ['GET', '/images/x/original'], ['DELETE', '/images/x'], ['GET', '/albums'], ['POST', '/albums'], ['DELETE', '/albums/x'], ['POST', '/logout']]) {
    assert.equal((await call(`/api${path}`, { method })).status, 401, `${method} ${path}`);
  }
});

test('plain http from another host is refused', async () => {
  const status = await new Promise((done) => request(base, { headers: { host: 'photos.example.com' } }, (res) => { res.resume(); done(res.statusCode); }).end());
  assert.equal(status, 403);
});

test('remembered login lasts exactly 14 days in a locked-down cookie', async () => {
  const res = await login({ remember: true });
  assert.equal(res.status, 204);
  const header = res.headers.get('set-cookie');
  for (const part of ['Max-Age=1209600', 'HttpOnly', 'Secure', 'SameSite=Strict']) assert.ok(header.includes(part), part);
  cookie = header.split(';')[0];
  assert.equal((await call('/api/images')).status, 200);
  db.prepare('UPDATE sessions SET expires = ?').run(Date.now() - 1);
  assert.equal((await call('/api/images')).status, 401, 'expired session must fail even if the browser keeps the cookie');
  const short = (await login({})).headers.get('set-cookie');
  assert.ok(!short.includes('Max-Age'));
  cookie = short.split(';')[0];
});

test('cross-site writes are blocked', async () => {
  assert.equal((await upload('x', { 'sec-fetch-site': 'cross-site' })).status, 403);
});

test('upload, view, download, delete', async () => {
  const body = await picture().withExif({ IFD0: { DateTime: '2024:05:06 07:08:09' } }).jpeg().toBuffer();
  assert.equal((await upload(body, { 'x-filename': encodeURIComponent('../é "a".jpg') })).status, 201);
  assert.equal((await (await upload(body)).json()).duplicate, true);
  const { images: [image], total } = await list();
  assert.equal(total, 1);
  assert.equal(image.taken, '2024-05-06T07:08:09');
  assert.equal((await call(`/api/images/${image.id}/thumb`)).headers.get('content-type'), 'image/webp');
  assert.equal((await call(`/api/images/${image.id}/view`)).status, 200);
  const original = await call(`/api/images/${image.id}/original`);
  assert.match(original.headers.get('content-disposition'), /^attachment/);
  assert.ok(Buffer.from(await original.arrayBuffer()).equals(body), 'original must be byte for byte');
  assert.equal((await call(`/api/images/${image.id}`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(filesOnDisk(), []);
});

test('sideways phone photos come out upright', async () => {
  await upload(await picture().withMetadata({ orientation: 6 }).jpeg().toBuffer());
  const { images: [image] } = await list();
  assert.ok(image.h > image.w);
  await call(`/api/images/${image.id}`, { method: 'DELETE' });
});

test('bad uploads are refused and leave nothing behind', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  assert.equal((await upload(svg, { 'x-filename': 'cat.png' })).status, 415);
  assert.equal((await upload('')).status, 415);
  assert.equal((await upload((await picture().png().toBuffer()).subarray(0, 60))).status, 422);
  assert.equal((await upload(Buffer.alloc(1024 * 1024 + 1))).status, 413);
  assert.deepEqual(filesOnDisk(), []);
});

test('every sort order pages through every image once, in order', async () => {
  const add = db.prepare("INSERT INTO images (id, sha, name, ext, bytes, w, h, taken, added) VALUES (?, ?, ?, 'jpg', ?, 1, 1, ?, ?)");
  // Few distinct values, so pages break in the middle of ties; mixed case checks that names ignore it.
  for (let i = 0; i < 250; i++) add.run(`id-${i}`, `sha-${i}`, `${i % 2 ? 'Pic' : 'pic'} ${i % 7}`, i % 3, `202${i % 2}-01-01T00:00:00`, `202${i % 5}-01-01T00:00:00.000Z`);
  for (const [sort, value] of [['taken', (i) => i.taken], ['added', (i) => i.added], ['name', (i) => i.name.toLowerCase()], ['size', (i) => i.bytes]]) {
    for (const order of ['asc', 'desc']) {
      const all = [];
      let cursor = '';
      do {
        const page = await (await call(`/api/images?sort=${sort}&order=${order}&cursor=${cursor}`)).json();
        all.push(...page.images);
        cursor = page.next;
      } while (cursor);
      assert.equal(new Set(all.map((i) => i.id)).size, 250, `${sort} ${order}`);
      assert.equal(all.length, 250);
      for (let i = 1; i < all.length; i++) assert.ok(order === 'asc' ? value(all[i - 1]) <= value(all[i]) : value(all[i - 1]) >= value(all[i]), `${sort} ${order}`);
    }
  }
  for (const bad of ['sort=id;DROP', 'sort=toString', 'order=up', 'cursor=junk', 'cursor=W10']) assert.equal((await call(`/api/images?${bad}`)).status, 400, bad);
  db.exec('DELETE FROM images');
});

test('albums: create, fill, upload into, remove from, rename, delete', async () => {
  const send = (method, path, body) => call(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const albums = async () => (await call('/api/albums')).json();
  const inAlbum = async (id) => (await (await call(`/api/images?album=${id}`)).json()).images.map((i) => i.id).sort();
  const [red, blue, green] = await Promise.all(['red', 'blue', 'green'].map((color) => picture({ color }).png().toBuffer()));
  const a = (await (await upload(red)).json()).id;
  const b = (await (await upload(blue)).json()).id;

  for (const name of ['', '   ', 'x'.repeat(101), 5]) assert.equal((await send('POST', '/api/albums', { name })).status, 400);
  assert.equal((await send('POST', '/api/albums', { name: 'x', ids: 'nope' })).status, 400);
  const { id } = await (await send('POST', '/api/albums', { name: ' Trip ', ids: [a, 'missing'] })).json();
  assert.deepEqual((({ name, count, cover }) => ({ name, count, cover }))((await albums())[0]), { name: 'Trip', count: 1, cover: a });

  await send('POST', `/api/albums/${id}/images`, { ids: [a, b] });
  assert.deepEqual(await inAlbum(id), [a, b].sort(), 'adding twice keeps one copy');
  await send('DELETE', `/api/albums/${id}/images`, { ids: [a] });
  assert.deepEqual(await inAlbum(id), [b]);
  assert.equal((await list()).total, 2, 'removing from an album keeps the image');
  const choosable = await (await call(`/api/images?exclude=${id}`)).json();
  assert.deepEqual([choosable.total, choosable.images.map((i) => i.id)], [1, [a]], 'choosing offers only images not in the album yet');

  await upload(red, { 'x-album': id });
  const c = (await (await upload(green, { 'x-album': id })).json()).id;
  assert.deepEqual(await inAlbum(id), [a, b, c].sort(), 'an image already in the library still joins the album');
  assert.equal((await upload(green, { 'x-album': 'missing' })).status, 404);

  await call(`/api/images/${c}`, { method: 'DELETE' });
  assert.equal((await albums())[0].count, 2, 'deleting an image takes it out of its albums');
  assert.equal((await send('PATCH', `/api/albums/${id}`, { name: 'Holiday' })).status, 204);
  assert.equal((await albums())[0].name, 'Holiday');
  assert.equal((await call(`/api/albums/${id}`, { method: 'DELETE' })).status, 204);
  assert.equal((await call(`/api/albums/${id}`, { method: 'DELETE' })).status, 404);
  assert.equal((await list()).total, 2, 'deleting an album keeps its images');
  for (const image of [a, b]) await call(`/api/images/${image}`, { method: 'DELETE' });
});

test('a library from the first beta is upgraded without losing anything', () => {
  const dir = mkdtempSync(join(tmpdir(), 'safelight-old-'));
  mkdirSync(join(dir, 'originals'));
  const old = new DatabaseSync(join(dir, 'safelight.db'));
  old.exec(`CREATE TABLE images (id TEXT PRIMARY KEY, sha TEXT NOT NULL UNIQUE, name TEXT NOT NULL, ext TEXT NOT NULL,
    bytes INTEGER NOT NULL, w INTEGER NOT NULL, h INTEGER NOT NULL, taken TEXT NOT NULL);
    INSERT INTO images VALUES ('one', 's1', 'n', 'jpg', 1, 1, 1, '2020-01-01T00:00:00'), ('two', 's2', 'n', 'jpg', 1, 1, 1, '2021-01-01T00:00:00');`);
  old.close();
  writeFileSync(join(dir, 'originals', 'one.jpg'), '');
  utimesSync(join(dir, 'originals', 'one.jpg'), new Date('2026-12-24T10:00:00Z'), new Date('2026-12-24T10:00:00Z'));
  openStore(dir).close();
  const upgraded = openStore(dir); // opening twice must not upgrade twice
  assert.deepEqual(upgraded.prepare('SELECT added FROM images ORDER BY id').all().map((r) => r.added), ['2026-12-24T10:00:00.000Z', '2021-01-01T00:00:00.000Z']);
  upgraded.close();
  rmSync(dir, { recursive: true, force: true });
});

test('logout ends the session on the server', async () => {
  assert.equal((await call('/api/logout', { method: 'POST' })).status, 204);
  assert.equal((await call('/api/images')).status, 401);
});

test('guessing is locked out per address, and overall across addresses', async () => {
  const from = (ip) => ({ 'x-forwarded-for': ip });
  const tries = await Promise.all(Array.from({ length: 12 }, () => login({ pin: '000001' }, from('1.1.1.1'))));
  assert.equal(tries.filter((r) => r.status === 401).length, 5);
  assert.equal((await login({}, from('1.1.1.1'))).status, 429, 'even the right PIN waits');
  assert.equal((await login({}, from('2.2.2.2'))).status, 204);
  for (let i = 0; i < 25; i++) await login({ username: 'nope' }, from(`3.3.3.${i}`));
  assert.equal((await login({}, from('4.4.4.4'))).status, 429);
  assert.ok(existsSync(join(dataDir, 'security.log')));
});
