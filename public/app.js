const $ = (id) => document.getElementById(id);
const viewer = $('viewer');
let images = [];
let total = 0;
let maxBytes = Infinity;
let more = false;
let loading = false;
let current = -1;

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
  images = [];
  $('months').replaceChildren();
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
    $('load-error').textContent = error.message;
  }
});

async function start() {
  await load(true);
  $('gallery').hidden = false;
  const login = $('login');
  if (!login.hidden) {
    login.addEventListener('animationend', () => { login.hidden = true; setThemeColor(); }, { once: true });
    login.classList.add('leaving');
  }
  setThemeColor();
}

// --- Gallery ---

const monthName = (taken) => new Date(taken).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
const describe = ({ taken }) => new Date(taken).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function tile(image) {
  const button = document.createElement('button');
  const aspect = image.w / image.h;
  button.style.flex = `${aspect} 1 calc(var(--row) * ${aspect})`;
  const img = new Image();
  img.loading = 'lazy';
  img.src = `/api/images/${image.id}/thumb`;
  img.alt = `${image.name}, ${describe(image)}`;
  button.append(img);
  button.addEventListener('click', () => openViewer(images.indexOf(image)));
  image.tile = button;
  return button;
}

function render(batch) {
  for (const image of batch) {
    const month = image.taken.slice(0, 7);
    let section = $('months').lastElementChild;
    if (section?.dataset.month !== month) {
      section = document.createElement('section');
      section.dataset.month = month;
      const heading = document.createElement('h2');
      heading.textContent = monthName(image.taken);
      const sheet = document.createElement('div');
      sheet.className = 'sheet';
      section.append(heading, sheet);
      $('months').append(section);
    }
    section.lastElementChild.append(tile(image));
  }
}

function updateCount() {
  $('count').textContent = total ? `${total.toLocaleString()} ${total === 1 ? 'image' : 'images'}` : '';
  $('empty').hidden = total > 0;
}

async function load(fresh = false) {
  if (loading) return;
  loading = true;
  try {
    const last = fresh ? null : images.at(-1);
    const page = await api(`/images${last ? `?before=${last.taken}_${last.id}` : ''}`);
    if (fresh) {
      images = [];
      $('months').replaceChildren();
    }
    ({ total, more, maxBytes } = page);
    images.push(...page.images);
    render(page.images);
    updateCount();
    $('load-error').textContent = '';
  } finally {
    loading = false;
  }
  // Re-observing makes the observer fire again if the page still isn't full.
  observer.unobserve($('sentinel'));
  observer.observe($('sentinel'));
}

const observer = new IntersectionObserver(([entry]) => {
  if (entry.isIntersecting && more) load().catch((error) => { $('load-error').textContent = error.message; });
}, { rootMargin: '1200px' });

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
  if (more && index > images.length - 10) load().then(() => { $('next').disabled = current === images.length - 1; }).catch(() => {});
}

function openViewer(index) {
  show(index);
  viewer.showModal();
  history.pushState('viewer', ''); // so the phone's back button closes the viewer
}

addEventListener('popstate', () => { if (viewer.open) viewer.close(); });
viewer.addEventListener('close', () => {
  if (history.state === 'viewer') history.back();
  $('picture').removeAttribute('src');
  images[current]?.tile.focus({ preventScroll: true });
  images[current]?.tile.scrollIntoView({ block: 'nearest' });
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
  if (images.length) show(Math.min(current, images.length - 1));
  else viewer.close();
});

// --- Uploads ---

const queue = [];
let batch = { done: 0, added: 0, duplicates: 0, failed: 0, size: 0 };
let uploading = false;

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
  queue.push(...picked);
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
    const file = queue.shift();
    $('upload-status').textContent = `Adding ${batch.done + 1} of ${batch.size}`;
    $('upload-progress').value = batch.done;
    try {
      if (file.size > maxBytes) throw new ApiError(`Larger than the ${maxBytes / 1024 / 1024} MB limit.`);
      const result = await api('/images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name), 'X-Taken': localTime(file.lastModified) },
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
  if (batch.added && !$('gallery').hidden) {
    if (viewer.open) viewer.close();
    await load(true).catch((error) => { $('load-error').textContent = error.message; });
  }
}

$('add').addEventListener('click', () => $('files').click());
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
