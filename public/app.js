const $ = (id) => document.getElementById(id);
const viewer = $('viewer');
let images = [];
let total = 0;
let maxBytes = Infinity;
let next = null; // where the following page starts, or null at the end
let loading = false;
let current = -1;
let view = { type: 'photos' }; // or 'albums', or 'album' and 'pick' (choosing images for it) with an id and name
let visit = 0; // goes up whenever the list restarts, so late answers for an old view are dropped

class ApiError extends Error {}

async function api(path, options) {
  let res;
  try {
    res = await fetch(`/api${path}`, options);
  } catch {
    throw new ApiError('Can\'t reach the server. Check your connection.');
  }
  if (res.ok) return res.status === 204 ? null : res.json();
  const { error } = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') showLogin();
  throw new ApiError(error ?? `The server answered with an error (${res.status}).`);
}

function setThemeColor() {
  document.querySelector('meta[name=theme-color]').content = $('login').hidden ? getComputedStyle(document.documentElement).getPropertyValue('--paper').trim() : '#74140b';
}

function showLogin() {
  if (viewer.open) viewer.close();
  for (const panel of [$('picker'), $('namer')]) panel.close();
  stopSelecting();
  visit += 1;
  images = [];
  $('content').replaceChildren();
  $('gallery').hidden = true;
  $('login').classList.remove('leaving');
  $('login').hidden = false;
  setThemeColor();
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector('button');
  $('login-error').textContent = '';
  button.disabled = true;
  try {
    await api('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: form.username.value, pin: form.pin.value, remember: form.remember.checked }),
    });
    form.pin.value = '';
    form.pin.blur();
    await start();
  } catch (error) {
    $('login-error').textContent = error.message;
    form.pin.select();
  } finally {
    button.disabled = false;
  }
});

$('logout').addEventListener('click', async () => {
  try {
    await api('/logout', { method: 'POST' });
    showLogin();
  } catch (error) {
    report(error);
  }
});

async function start() {
  await openView();
  $('gallery').hidden = false;
  const login = $('login');
  if (!login.hidden) {
    login.addEventListener('animationend', () => { login.hidden = true; setThemeColor(); }, { once: true });
    login.classList.add('leaving');
  }
  setThemeColor();
}

const report = (error) => { $('load-error').textContent = error.message; };
const sendJson = (method, path, body) => api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

// --- Views and sorting ---

const IMAGE_SORTS = {
  'taken-desc': 'Newest taken',
  'taken-asc': 'Oldest taken',
  'added-desc': 'Recently added',
  'added-asc': 'First added',
  'name-asc': 'Name, A to Z',
  'name-desc': 'Name, Z to A',
  'size-desc': 'Largest file',
  'size-asc': 'Smallest file',
};
const ALBUM_SORTS = {
  'changed-desc': 'Last changed',
  'name-asc': 'Name, A to Z',
  'name-desc': 'Name, Z to A',
  'count-desc': 'Most images',
};

// Each kind of view remembers its own sort and grouping on this device.
const choices = {};
function choice(name, options, fallback) {
  const key = `${view.type}-${name}`;
  let value = choices[key];
  try { value ??= localStorage.getItem(key); } catch { /* storage is off: use the default */ }
  return options.includes(value) ? value : fallback;
}
function remember(name, value) {
  choices[`${view.type}-${name}`] = value;
  try { localStorage.setItem(`${view.type}-${name}`, value); } catch { /* kept for this visit only */ }
}

const sorts = () => (view.type === 'albums' ? ALBUM_SORTS : IMAGE_SORTS);
const currentSort = () => choice('sort', Object.keys(sorts()), Object.keys(sorts())[0]);
const currentGroup = () => (/^(taken|added)/.test(currentSort()) ? choice('group', ['day', 'month', 'year', 'none'], 'month') : 'none');

async function openView() {
  const [, page, id, action] = location.hash.split('/');
  const type = page === 'album' && id ? (action === 'add' ? 'pick' : 'album') : page === 'albums' ? 'albums' : 'photos';
  view = { type, id, fromAlbum: view.type === 'album' && view.id === id };
  stopSelecting();
  if (type === 'pick') startSelecting();
  await refresh();
}

function drawToolbar() {
  const { type, name } = view;
  for (const link of document.querySelectorAll('nav a')) link.setAttribute('aria-current', link.hash === (type === 'photos' ? '#/' : '#/albums') ? 'page' : 'false');
  $('heading').textContent = { photos: 'Photos', albums: 'Albums', album: name, pick: `Add to ${name}` }[type];
  $('album-new').hidden = type !== 'albums';
  $('album-upload').hidden = $('album-rename').hidden = $('album-delete').hidden = type !== 'album';
  $('add').hidden = type === 'pick';
  $('add').textContent = type === 'album' ? 'Add from Photos' : 'Add images';
  $('select').hidden = type === 'albums' || type === 'pick' || !total;
  $('sort').replaceChildren(...Object.entries(sorts()).map(([value, label]) => new Option(label, value)));
  $('sort').value = currentSort();
  $('group').value = currentGroup();
  $('group-label').hidden = type === 'albums' || !/^(taken|added)/.test(currentSort());
  $('content').dataset.group = type === 'albums' ? 'none' : currentGroup();
}

function updateCount() {
  $('count').textContent = total ? plural(total, view.type === 'albums' ? 'album' : 'image') : '';
  $('empty').hidden = total > 0;
  $('empty').textContent = {
    photos: 'No images yet. Add some from this device, drop them on the page, or paste a screenshot.',
    albums: 'No albums yet. Make one, then choose which of your images go in it.',
    album: 'This album is empty. Choose Add from Photos to fill it with images you already have.',
    pick: 'Nothing left to add. Every image in Photos is already in this album.',
  }[view.type];
}

const refresh = () => load(true);

addEventListener('hashchange', () => {
  if ($('gallery').hidden) return;
  scrollTo(0, 0);
  openView().catch(report);
});
$('sort').addEventListener('change', (event) => { remember('sort', event.target.value); refresh().catch(report); });
$('group').addEventListener('change', (event) => { remember('group', event.target.value); refresh().catch(report); });

async function load(fresh = false) {
  if (loading && !fresh) return;
  if (fresh) {
    visit += 1;
    stale = false;
  }
  const mine = visit;
  loading = true;
  try {
    if (view.type === 'albums') {
      const albums = await api('/albums');
      if (mine === visit) drawAlbums(albums);
      return;
    }
    const [sort, order] = currentSort().split('-');
    const query = new URLSearchParams({ sort, order });
    if (view.type === 'album') query.set('album', view.id);
    if (view.type === 'pick') query.set('exclude', view.id);
    if (!fresh) query.set('cursor', next);
    const [page, albums] = await Promise.all([api(`/images?${query}`), fresh && view.id ? api('/albums') : null]);
    if (mine !== visit) return;
    if (albums) {
      const album = albums.find(({ id }) => id === view.id);
      if (!album) {
        history.replaceState(null, '', '#/albums');
        return await openView();
      }
      view.name = album.name;
    }
    if (fresh) {
      images = [];
      $('content').replaceChildren();
    }
    ({ total, next, maxBytes } = page);
    if (fresh) drawToolbar();
    images.push(...page.images);
    drawImages(page.images);
    updateCount();
    $('load-error').textContent = '';
  } finally {
    if (mine === visit) loading = false;
  }
  // Re-observing makes the observer fire again if the page still isn't full.
  observer.unobserve($('sentinel'));
  observer.observe($('sentinel'));
}

const observer = new IntersectionObserver(([entry]) => {
  if (entry.isIntersecting && next) load().catch(report);
}, { rootMargin: '1200px' });

// --- Image grid ---

const describe = ({ taken }) => new Date(taken).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const GROUPS = {
  day: { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' },
  month: { month: 'long', year: 'numeric' },
  year: { year: 'numeric' },
};
function groupName(image) {
  const group = currentGroup();
  return group === 'none' ? '' : new Date(image[currentSort().split('-')[0]]).toLocaleDateString(undefined, GROUPS[group]);
}

function tile(image) {
  const button = document.createElement('button');
  const aspect = image.w / image.h;
  button.style.flex = `${aspect} 1 calc(var(--row) * ${aspect})`;
  const img = new Image();
  img.loading = 'lazy';
  img.src = `/api/images/${image.id}/thumb`;
  img.alt = `${image.name}, ${describe(image)}`;
  button.append(img);
  button.addEventListener('click', (event) => {
    if (event.shiftKey || event.ctrlKey || event.metaKey) startSelecting();
    if (selection) toggle(image, event.shiftKey);
    else openViewer(images.indexOf(image));
  });
  image.tile = button;
  if (selection) button.setAttribute('aria-pressed', selection.has(image.id));
  return button;
}

function drawImages(batch) {
  for (const image of batch) {
    const name = groupName(image);
    let section = $('content').lastElementChild;
    if (!section || section.dataset.name !== name) {
      section = document.createElement('section');
      section.dataset.name = name;
      if (name) {
        const bar = document.createElement('div');
        bar.className = 'group';
        const heading = document.createElement('h3');
        heading.textContent = name;
        const all = document.createElement('button');
        all.className = 'quiet';
        all.textContent = 'Select group';
        all.addEventListener('click', () => selectGroup(section));
        bar.append(heading, all);
        section.append(bar);
      }
      const sheet = document.createElement('div');
      sheet.className = 'sheet';
      section.append(sheet);
      $('content').append(section);
    }
    section.lastElementChild.append(tile(image));
  }
}

// --- Selecting ---

let selection = null; // a Set of image ids while selecting, so it survives a change of sort
let anchor = null;

function drawSelection() {
  $('gallery').classList.toggle('selecting', Boolean(selection));
  $('selection').hidden = !selection;
  $('select').textContent = selection ? 'Done' : 'Select';
  if (!selection) return;
  $('selected').textContent = selection.size ? `${selection.size.toLocaleString()} selected` : 'Tap images to select them';
  $('selection-remove').hidden = view.type !== 'album';
  $('selection-delete').hidden = view.type === 'pick';
  for (const id of ['selection-add', 'selection-remove', 'selection-delete']) $(id).disabled = !selection.size;
}

function startSelecting() {
  if (selection) return;
  selection = new Set();
  anchor = null;
  for (const image of images) image.tile.setAttribute('aria-pressed', 'false');
  drawSelection();
}

function stopSelecting() {
  selection = null;
  for (const image of images) image.tile.removeAttribute('aria-pressed');
  drawSelection();
}

function mark(image, on) {
  selection[on ? 'add' : 'delete'](image.id);
  image.tile.setAttribute('aria-pressed', on);
}

function toggle(image, range) {
  const on = !selection.has(image.id);
  if (range && images.includes(anchor)) {
    const [from, to] = [images.indexOf(anchor), images.indexOf(image)].sort((a, b) => a - b);
    for (const each of images.slice(from, to + 1)) mark(each, true);
  } else {
    mark(image, on);
  }
  anchor = image;
  drawSelection();
}

async function selectGroup(section) {
  try {
    // The last group on the page may have more images that haven't loaded yet.
    while (next && section === $('content').lastElementChild) {
      if (loading) await new Promise((done) => { setTimeout(done, 50); });
      else await load();
    }
  } catch (error) {
    report(error);
    return;
  }
  if (!selection || !section.isConnected) return;
  const group = images.filter((image) => section.contains(image.tile));
  const on = group.some((image) => !selection.has(image.id));
  for (const image of group) mark(image, on);
  drawSelection();
}

$('select').addEventListener('click', () => (selection ? stopSelecting() : startSelecting()));
function cancelSelecting() {
  if (view.type === 'pick') leavePicking();
  else stopSelecting();
}
function leavePicking() {
  if (view.fromAlbum) history.back();
  else location.replace(`#/album/${view.id}`);
}
$('selection-cancel').addEventListener('click', cancelSelecting);
addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && selection && !document.querySelector('dialog[open]')) cancelSelecting();
});

// Touch and hold starts selecting, as in a phone's own photo app.
let hold = null;
let held = false;
$('content').addEventListener('pointerdown', (event) => {
  held = false;
  const image = event.pointerType === 'touch' && images.find(({ tile: button }) => button.contains(event.target));
  if (!image) return;
  hold = setTimeout(() => {
    held = true;
    startSelecting();
    toggle(image);
  }, 450);
});
for (const type of ['pointerup', 'pointercancel', 'pointerleave']) $('content').addEventListener(type, () => clearTimeout(hold));
$('content').addEventListener('scroll', () => clearTimeout(hold));
$('content').addEventListener('contextmenu', (event) => { if (event.pointerType === 'touch') event.preventDefault(); });
$('content').addEventListener('click', (event) => {
  if (!held) return;
  held = false; // this click is the finger lifting after a hold
  event.stopPropagation();
  event.preventDefault();
}, true);

$('selection-add').addEventListener('click', async () => {
  if (view.type !== 'pick') return openPicker([...selection]);
  $('selection-add').disabled = true;
  try {
    await sendJson('POST', `/albums/${view.id}/images`, { ids: [...selection] });
    leavePicking();
  } catch (error) {
    report(error);
    drawSelection();
  }
});
$('selection-remove').addEventListener('click', async () => {
  try {
    await sendJson('DELETE', `/albums/${view.id}/images`, { ids: [...selection] });
    stopSelecting();
    await refresh();
  } catch (error) {
    report(error);
  }
});
$('selection-delete').addEventListener('click', async () => {
  const ids = [...selection];
  if (!confirm(`Delete ${plural(ids.length, 'image')} from your server? This can't be undone.`)) return;
  $('selection-delete').disabled = true;
  let problem;
  try {
    for (const id of ids) await api(`/images/${id}`, { method: 'DELETE' });
  } catch (error) {
    problem = error;
  }
  if ($('gallery').hidden) return;
  stopSelecting();
  await refresh().catch((error) => { problem ??= error; });
  if (problem) report(problem);
});

// --- Albums ---

function cover(album) {
  if (!album.cover) {
    const blank = document.createElement('div');
    blank.className = 'cover';
    return blank;
  }
  const img = new Image();
  img.className = 'cover';
  img.loading = 'lazy';
  img.src = `/api/images/${album.cover}/thumb`;
  img.alt = '';
  return img;
}

function sortAlbums(albums, sort) {
  const [key, order] = sort.split('-');
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
  const compare = {
    name: byName,
    count: (a, b) => a.count - b.count,
    changed: (a, b) => a.changed.localeCompare(b.changed),
  }[key];
  return albums.sort((a, b) => (order === 'desc' ? compare(b, a) : compare(a, b)) || byName(a, b));
}

function drawAlbums(albums) {
  images = [];
  next = null;
  total = albums.length;
  drawToolbar();
  const listing = document.createElement('ul');
  listing.className = 'albums';
  for (const album of sortAlbums(albums, currentSort())) {
    const link = document.createElement('a');
    link.href = `#/album/${album.id}`;
    const name = document.createElement('strong');
    name.textContent = album.name;
    const size = document.createElement('span');
    size.textContent = plural(album.count, 'image');
    link.append(cover(album), name, size);
    const item = document.createElement('li');
    item.append(link);
    listing.append(item);
  }
  $('content').replaceChildren(listing);
  updateCount();
  $('load-error').textContent = '';
}

let nameAction = null;
function askName(title, button, value, action) {
  $('namer-title').textContent = title;
  $('namer-save').textContent = button;
  $('namer-name').value = value;
  $('namer-error').textContent = '';
  nameAction = action;
  $('namer').showModal();
  $('namer-name').select();
}
$('namer-close').addEventListener('click', () => $('namer').close());
$('namer-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('namer-save').disabled = true;
  try {
    await nameAction($('namer-name').value);
    $('namer').close();
  } catch (error) {
    $('namer-error').textContent = error.message;
  } finally {
    $('namer-save').disabled = false;
  }
});

$('album-new').addEventListener('click', () => askName('New album', 'Create', '', async (name) => {
  const { id } = await sendJson('POST', '/albums', { name });
  location.hash = `#/album/${id}/add`;
}));
$('album-rename').addEventListener('click', () => askName('Rename album', 'Rename', view.name, async (name) => {
  await sendJson('PATCH', `/albums/${view.id}`, { name });
  await refresh();
}));
$('album-delete').addEventListener('click', async () => {
  if (!confirm(`Delete the album "${view.name}"? Its images stay in Photos.`)) return;
  try {
    await api(`/albums/${view.id}`, { method: 'DELETE' });
    location.replace('#/albums');
  } catch (error) {
    report(error);
  }
});

let picking = [];
async function openPicker(ids) {
  picking = ids;
  $('picker-title').textContent = `Add ${plural(ids.length, 'image')} to album`;
  $('picker-error').textContent = '';
  $('picker-name').value = '';
  $('picker-list').replaceChildren();
  $('picker').showModal();
  try {
    for (const album of sortAlbums(await api('/albums'), 'changed-desc')) {
      const button = document.createElement('button');
      button.append(cover(album), album.name);
      button.addEventListener('click', () => pick(() => sendJson('POST', `/albums/${album.id}/images`, { ids: picking })));
      const item = document.createElement('li');
      item.append(button);
      $('picker-list').append(item);
    }
  } catch (error) {
    $('picker-error').textContent = error.message;
  }
}
async function pick(save) {
  try {
    await save();
    $('picker').close();
    stopSelecting();
  } catch (error) {
    $('picker-error').textContent = error.message;
  }
}
$('picker-close').addEventListener('click', () => $('picker').close());
$('picker-new').addEventListener('submit', (event) => {
  event.preventDefault();
  pick(() => sendJson('POST', '/albums', { name: $('picker-name').value, ids: picking }));
});

// --- Viewer ---

function show(index) {
  const image = images[index];
  if (!image) return;
  current = index;
  // The thumbnail is already here, so show it while the large version loads.
  $('picture').src = `/api/images/${image.id}/thumb`;
  const large = new Image();
  large.onload = () => { if (images[current] === image) $('picture').src = large.src; };
  large.src = `/api/images/${image.id}/view`;
  $('picture').alt = image.name;
  $('caption').textContent = `${describe(image)}, ${image.name}`;
  $('download').href = `/api/images/${image.id}/original`;
  $('prev').disabled = index === 0;
  $('next').disabled = index === images.length - 1;
  if (next && index > images.length - 10) load().then(() => { $('next').disabled = current === images.length - 1; }).catch(() => {});
}

function openViewer(index) {
  show(index);
  viewer.showModal();
  history.pushState('viewer', ''); // so the phone's back button closes the viewer
}

addEventListener('popstate', () => {
  $('picker').close();
  if (viewer.open) viewer.close();
});
$('to-album').addEventListener('click', () => openPicker([images[current].id]));
viewer.addEventListener('close', () => {
  if (history.state === 'viewer') history.back();
  $('picture').removeAttribute('src');
  images[current]?.tile.focus({ preventScroll: true });
  images[current]?.tile.scrollIntoView({ block: 'nearest' });
  if (stale) refresh().catch(report);
});
$('close').addEventListener('click', () => viewer.close());
$('prev').addEventListener('click', () => show(current - 1));
$('next').addEventListener('click', () => show(current + 1));
viewer.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowLeft') show(current - 1);
  if (event.key === 'ArrowRight') show(current + 1);
});

let swipe = null;
$('stage').addEventListener('touchstart', ({ touches }) => {
  const zoomed = (window.visualViewport?.scale ?? 1) > 1.05;
  swipe = touches.length === 1 && !zoomed ? { x: touches[0].clientX, y: touches[0].clientY } : null;
}, { passive: true });
$('stage').addEventListener('touchend', ({ changedTouches: [touch] }) => {
  if (!swipe) return;
  const dx = touch.clientX - swipe.x;
  const dy = touch.clientY - swipe.y;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) show(current + (dx < 0 ? 1 : -1));
  else if (dy > 90) viewer.close();
}, { passive: true });

$('delete').addEventListener('click', async () => {
  const image = images[current];
  if (!confirm('Delete this image from your server? This can\'t be undone.')) return;
  try {
    await api(`/images/${image.id}`, { method: 'DELETE' });
  } catch (error) {
    $('caption').textContent = error.message;
    return;
  }
  images.splice(images.indexOf(image), 1);
  total -= 1;
  updateCount();
  const section = image.tile.closest('section');
  image.tile.remove();
  if (!section.querySelector('.sheet button')) section.remove();
  $('select').hidden = !total;
  if (images.length) show(Math.min(current, images.length - 1));
  else viewer.close();
});

// --- Uploads ---

const queue = [];
let batch = { done: 0, added: 0, duplicates: 0, failed: 0, size: 0 };
let uploading = false;
let stale = false; // new images arrived while the page couldn't be redrawn

const localTime = (ms) => {
  const date = new Date(ms);
  return new Date(ms - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
};

function fail(file, reason) {
  batch.failed += 1;
  const item = document.createElement('li');
  item.textContent = `${file.name}: ${reason}`;
  $('upload-errors').append(item);
}

async function addFiles(files) {
  const picked = [...files];
  if (!picked.length || $('gallery').hidden) return;
  // Images go to the album that's open now, even if you leave it while they upload.
  const album = view.id ?? null;
  queue.push(...picked.map((file) => ({ file, album })));
  if (!uploading) {
    batch = { done: 0, added: 0, duplicates: 0, failed: 0, size: 0 };
    $('upload-errors').replaceChildren();
  }
  batch.size += picked.length;
  $('upload-progress').max = batch.size;
  if (uploading) return;

  uploading = true;
  $('uploads').hidden = false;
  $('upload-progress').hidden = false;
  $('upload-close').hidden = true;
  while (queue.length) {
    const { file, album } = queue.shift();
    $('upload-status').textContent = `Adding ${batch.done + 1} of ${batch.size}`;
    $('upload-progress').value = batch.done;
    try {
      if (file.size > maxBytes) throw new ApiError(`Larger than the ${maxBytes / 1024 / 1024} MB limit.`);
      const result = await api('/images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name), 'X-Taken': localTime(file.lastModified), ...(album && { 'X-Album': album }) },
        body: file,
      });
      batch[result.duplicate ? 'duplicates' : 'added'] += 1;
    } catch (error) {
      fail(file, error.message);
      if ($('gallery').hidden) queue.length = 0; // signed out part way through
    }
    batch.done += 1;
  }
  uploading = false;
  const parts = [`${batch.added} added`];
  if (batch.duplicates) parts.push(`${batch.duplicates} already here`);
  if (batch.failed) parts.push(`${batch.failed} failed`);
  $('upload-status').textContent = parts.join(', ');
  $('upload-progress').hidden = true;
  $('upload-close').hidden = false;
  if (!batch.failed) setTimeout(() => { if (!uploading) $('uploads').hidden = true; }, 4000);
  if (batch.added + batch.duplicates && !$('gallery').hidden) {
    // Don't pull the page out from under someone who is viewing, picking or selecting.
    if (selection || document.querySelector('dialog[open]')) stale = true;
    else await refresh().catch(report);
  }
}

$('add').addEventListener('click', () => {
  if (view.type === 'album') location.hash = `#/album/${view.id}/add`;
  else $('files').click();
});
$('album-upload').addEventListener('click', () => $('files').click());
$('files').addEventListener('change', (event) => {
  addFiles(event.target.files);
  event.target.value = '';
});
$('upload-close').addEventListener('click', () => { $('uploads').hidden = true; });
addEventListener('paste', (event) => { if (event.clipboardData.files.length) addFiles(event.clipboardData.files); });
addEventListener('dragover', (event) => { event.preventDefault(); $('gallery').classList.add('dropping'); });
addEventListener('dragleave', (event) => { if (!event.relatedTarget) $('gallery').classList.remove('dropping'); });
addEventListener('drop', (event) => {
  event.preventDefault();
  $('gallery').classList.remove('dropping');
  addFiles(event.dataTransfer.files);
});
addEventListener('beforeunload', (event) => { if (uploading) event.preventDefault(); });

start().catch((error) => {
  showLogin();
  if (!error.message.startsWith('Sign in')) $('login-error').textContent = error.message;
});
