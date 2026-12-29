// Photo gallery: one timeline of every photo, oldest first, grouped by day in justified rows.
// Only the rows near the screen are in the page at any time, so thousands of photos scroll
// smoothly. A date scrubber on the right jumps through the years, and clicking a photo opens
// it full screen.

const MANIFEST_URL = '/img/photos.json';
const GAP = 4; // px between photos
const HEADER_H = 52; // day header height
const SECTION_GAP = 16; // space after each day's last row
const OVERSCAN = 1; // screens of rows kept rendered above and below the view
const MIN_LABEL_SPACING = 18; // px between year labels on the scrubber
const MIN_MONTH_SPACING = 14; // px a month label needs from its neighbours
const MIN_TICK_SPACING = 5; // px between month ticks when there's no room for a label
const TICK_LABEL_CLEARANCE = 9; // px a tick keeps from any label so it doesn't cut through the text
const MIN_PILL_SPACING = 36; // phones: px between the year bubbles shown while dragging the handle

// Phones get a different scrubber: a round handle that appears while scrolling, and year
// bubbles while you drag it.
const phoneLayout = window.matchMedia('(max-width: 640px)');

const $ = (id) => document.getElementById(id);
const els = {
  grid: $('grid'),
  status: $('status'),
  count: $('count'),
  scrubber: $('scrubber'),
  scrubLabels: $('scrub-labels'),
  scrubMarker: $('scrub-marker'),
  scrubTip: $('scrub-tip'),
  lightbox: $('lightbox'),
  lbStage: $('lb-stage'),
  lbImg: $('lb-img'),
  lbDate: $('lb-date'),
  lbTime: $('lb-time'),
  lbDownload: $('lb-download'),
  lbPrev: $('lb-prev'),
  lbNext: $('lb-next'),
  lbClose: $('lb-close'),
};

const fmt = {
  day: new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }),
  month: new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' }),
  monthName: new Intl.DateTimeFormat(undefined, { month: 'short' }),
  long: new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
  time: new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }),
  count: new Intl.NumberFormat(),
};

const state = {
  allPhotos: [],
  photos: [], // what the timeline shows: every photo, or a filtered subset
  filtered: false,
  indexById: new Map(),
  layout: null,
  gridWidth: 0,
  gridTop: 0,
  rendered: new Map(), // block index -> element
  current: -1, // photo open in the lightbox, or -1
  openedViaPush: false,
  loadToken: 0,
  dragging: false,
};

// Extension points for the editing tools, which the Worker serves only to admins.
const hooks = {
  decorateTile: null, // (tile element, photo) => void
  photoShown: null, // (photo) => void, when the full-screen view shows a photo
  imageTurn: null, // (photo) => clockwise degrees to preview the full-screen photo at
  keydown: null, // (event, photo) => true if it handled the key
};

// ---------- Startup ----------

init();

async function init() {
  let manifest;
  try {
    const res = await fetch(MANIFEST_URL, { cache: 'no-cache', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    manifest = await res.json();
  } catch {
    showError("Couldn't load your photos. Your login may have expired.");
    return;
  }

  // Oldest first, the whole way through.
  const sorted = manifest.photos.slice().sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  state.allPhotos = sorted.map((p) => {
    const [d, t = '00:00:00'] = p.date.split('T');
    const [y, mo, da] = d.split('-').map(Number);
    const [h, mi, s] = t.split(':').map(Number);
    return { ...p, day: d, when: new Date(y, mo - 1, da, h, mi, s) };
  });
  showPhotos(state.allPhotos);
  if (!state.photos.length) {
    els.status.textContent = 'No photos yet.';
    return;
  }
  els.status.hidden = true;
  els.scrubber.hidden = false;

  relayout();
  bindGrid();
  bindScrubber();
  bindLightbox();

  const id = photoIdFromHash();
  if (id && state.indexById.has(id)) openPhoto(state.indexById.get(id), { push: false });

  loadAdminTools();
}

function showPhotos(photos) {
  state.photos = photos;
  state.indexById = new Map(photos.map((p, i) => [p.id, i]));
  els.count.textContent = state.filtered
    ? `${fmt.count.format(photos.length)} of ${fmt.count.format(state.allPhotos.length)} photos`
    : `${fmt.count.format(photos.length)} photos`;
}

// Shows only the photos matching keep (or every photo again for null), from the top.
function setFilter(keep) {
  const photos = keep ? state.allPhotos.filter(keep) : state.allPhotos;
  if (!photos.length) return false;
  if (state.current >= 0) closeLightbox();
  state.filtered = Boolean(keep);
  showPhotos(photos);
  state.layout = null; // the old layout's photo indexes don't apply to the new list
  window.scrollTo(0, 0);
  relayout();
  return true;
}

// Re-runs decorateTile on the tiles currently on screen, after an edit changes.
function refreshTiles() {
  if (!hooks.decorateTile) return;
  for (const a of els.grid.querySelectorAll('a.tile')) hooks.decorateTile(a, state.photos[a.dataset.index]);
}

function refreshLightbox() {
  if (state.current < 0) return;
  hooks.photoShown?.(state.photos[state.current]);
  sizeLightboxImage();
}

async function loadAdminTools() {
  try {
    const res = await fetch('/api/me', { credentials: 'same-origin' });
    if (!res.ok || !(await res.json()).admin) return;
    const admin = await import('/admin/admin.js');
    admin.init({ state, els, hooks, fmt, setFilter, refreshTiles, refreshLightbox, openPhoto });
  } catch (err) {
    console.warn('Editing tools did not load', err);
  }
}

function showError(message) {
  els.status.textContent = message;
  const button = document.createElement('button');
  button.textContent = 'Reload';
  button.addEventListener('click', () => location.reload());
  els.status.append(document.createElement('br'), button);
}

// ---------- Layout ----------

function targetRowHeight(width) {
  if (width < 500) return 120;
  if (width < 900) return 170;
  return 230;
}

// Lays every photo out once. Returns blocks (day headers and rows) sorted by top, plus
// where each photo and each year lands, so rendering and scrubbing are just lookups.
function buildLayout(photos, width) {
  const target = targetRowHeight(width);
  const blocks = [];
  const blockOfPhoto = new Array(photos.length);
  const years = [];
  const months = [];
  let y = 0;

  const aspect = (p) => Math.min(Math.max(p.w / p.h, 0.25), 6);

  const pushRow = (start, end, height, justify) => {
    const tiles = [];
    let x = 0;
    for (let k = start; k < end; k++) {
      let w = aspect(photos[k]) * height;
      if (justify && k === end - 1) w = width - x; // absorb rounding so rows end flush
      tiles.push({ i: k, x, w });
      blockOfPhoto[k] = blocks.length;
      x += w + GAP;
    }
    blocks.push({ type: 'row', top: y, height, tiles, first: start });
    y += height + GAP;
  };

  let i = 0;
  while (i < photos.length) {
    const day = photos[i].day;
    let j = i;
    while (j < photos.length && photos[j].day === day) j++;

    const year = day.slice(0, 4);
    if (!years.length || years[years.length - 1].year !== year) years.push({ year, top: y });
    const month = day.slice(0, 7);
    if (!months.length || months[months.length - 1].month !== month) months.push({ month, top: y });

    blocks.push({ type: 'header', top: y, height: HEADER_H, first: i, count: j - i });
    y += HEADER_H;

    // Greedy justified rows: add photos until the row is wider than the column, then close
    // it with or without the last photo, whichever keeps its height nearer the target.
    let start = i;
    let sum = 0;
    for (let k = i; k < j; k++) {
      const a = aspect(photos[k]);
      sum += a;
      const n = k - start + 1;
      if (sum * target + (n - 1) * GAP < width) continue;

      const hWith = (width - (n - 1) * GAP) / sum;
      const hWithout = n > 1 ? (width - (n - 2) * GAP) / (sum - a) : Infinity;
      if (Math.abs(hWithout - target) < Math.abs(hWith - target)) {
        pushRow(start, k, hWithout, true);
        start = k;
        sum = a;
      } else {
        pushRow(start, k + 1, hWith, true);
        start = k + 1;
        sum = 0;
      }
    }
    if (start < j) pushRow(start, j, target, false);

    y += SECTION_GAP - GAP;
    i = j;
  }

  return { blocks, blockOfPhoto, years, months, height: Math.ceil(y) };
}

function relayout() {
  const width = els.grid.clientWidth;
  if (!width) return;

  // Keep whatever is at the top of the screen in place across the relayout.
  const anchor = state.layout ? firstVisiblePhoto() : -1;

  state.gridWidth = width;
  state.layout = buildLayout(state.photos, width);
  els.grid.style.height = `${state.layout.height}px`;
  state.gridTop = els.grid.getBoundingClientRect().top + window.scrollY;

  for (const el of state.rendered.values()) el.remove();
  state.rendered.clear();

  if (anchor >= 0) {
    const block = state.layout.blocks[state.layout.blockOfPhoto[anchor]];
    window.scrollTo(0, state.gridTop + block.top - topbarHeight());
  }

  buildScrubberLabels();
  render();
}

// First block whose bottom is at or below y.
function blockAt(y) {
  const { blocks } = state.layout;
  let lo = 0;
  let hi = blocks.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].top + blocks[mid].height < y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function viewTop() {
  return window.scrollY + topbarHeight() - state.gridTop;
}

function firstVisiblePhoto() {
  return state.layout.blocks[blockAt(viewTop())].first;
}

function topbarHeight() {
  return document.querySelector('.topbar').offsetHeight;
}

// ---------- Rendering ----------

function render() {
  const { blocks } = state.layout;
  const top = viewTop();
  const screen = window.innerHeight;
  const from = top - screen * OVERSCAN;
  const to = top + screen * (1 + OVERSCAN);

  const keep = new Set();
  for (let b = blockAt(from); b < blocks.length && blocks[b].top <= to; b++) {
    keep.add(b);
    if (!state.rendered.has(b)) {
      const el = makeBlock(blocks[b]);
      els.grid.append(el);
      state.rendered.set(b, el);
    }
  }
  for (const [b, el] of state.rendered) {
    if (!keep.has(b)) {
      el.remove();
      state.rendered.delete(b);
    }
  }
  updateScrubberMarker();
}

function makeBlock(block) {
  const el = document.createElement('div');
  el.style.top = `${block.top}px`;
  el.style.height = `${block.height}px`;

  if (block.type === 'header') {
    el.className = 'day-header';
    const photo = state.photos[block.first];
    el.textContent = fmt.day.format(photo.when);
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = block.count === 1 ? '1 photo' : `${block.count} photos`;
    el.append(n);
    return el;
  }

  el.className = 'row';
  for (const t of block.tiles) {
    const p = state.photos[t.i];
    const a = document.createElement('a');
    a.className = 'tile';
    a.href = `#photo=${encodeURIComponent(p.id)}`;
    a.dataset.index = t.i;
    a.style.left = `${t.x}px`;
    a.style.width = `${t.w}px`;
    a.style.height = `${block.height}px`;
    a.style.background = p.color;

    const img = document.createElement('img');
    img.decoding = 'async';
    img.alt = `Photo from ${fmt.long.format(p.when)}`;
    img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
    img.src = imageUrl(p.thumb);
    a.append(img);
    hooks.decorateTile?.(a, p);
    el.append(a);
  }
  return el;
}

function imageUrl(key) {
  return `/img/${key.split('/').map(encodeURIComponent).join('/')}`;
}

function bindGrid() {
  let frame = 0;
  const schedule = (fn) => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      fn();
    });
  };

  window.addEventListener('scroll', () => {
    schedule(render);
    showScrollTip();
  }, { passive: true });

  window.addEventListener('resize', () => {
    schedule(() => {
      if (els.grid.clientWidth !== state.gridWidth) relayout();
      else render();
      if (state.current >= 0) sizeLightboxImage();
    });
  });

  els.grid.addEventListener('click', (e) => {
    const tile = e.target.closest('a.tile');
    if (!tile || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    openPhoto(Number(tile.dataset.index));
  });
}

// ---------- Date scrubber ----------

function maxScroll() {
  return Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
}

function scrubberTrack() {
  const r = els.scrubLabels.getBoundingClientRect();
  return { top: r.top, height: r.height };
}

// Scroll position (0..1) at which a point of the grid reaches the top of the view.
function fractionForGridY(y) {
  return Math.min(1, Math.max(0, (state.gridTop + y - topbarHeight()) / maxScroll()));
}

function photoAtFraction(f) {
  const y = f * maxScroll() + topbarHeight() - state.gridTop;
  return state.photos[state.layout.blocks[blockAt(y)].first];
}

function buildScrubberLabels() {
  els.scrubLabels.textContent = '';
  const { height } = scrubberTrack();
  let lastY = -Infinity;
  const placed = []; // y of every label, so months keep clear of them
  const phone = phoneLayout.matches;
  for (const { year, top } of state.layout.years) {
    const y = fractionForGridY(top) * height;
    if (y - lastY < (phone ? MIN_PILL_SPACING : MIN_LABEL_SPACING)) {
      if (phone) continue; // bubbles that would overlap are left out
      // Too close to the previous label to read: a dot still marks where the year starts.
      const dot = document.createElement('div');
      dot.className = 'scrub-dot';
      dot.style.top = `${y}px`;
      dot.title = year;
      els.scrubLabels.append(dot);
      placed.push(y);
      continue;
    }
    const label = document.createElement('div');
    label.className = 'scrub-year';
    label.style.top = `${y}px`;
    label.textContent = year;
    els.scrubLabels.append(label);
    lastY = y;
    placed.push(y);
  }

  if (phone) return; // no room for months beside the bubbles

  // Months fill the space between years: a label where there's room, otherwise a tick.
  // The first month of each year shares the year's spot, so the year label stands for it.
  const yearTops = new Set(state.layout.years.map((yr) => yr.top));
  const clearance = (y) => placed.reduce((d, p) => Math.min(d, Math.abs(p - y)), Infinity);
  let lastTick = -Infinity;
  for (const { month, top } of state.layout.months) {
    if (yearTops.has(top)) continue;
    const y = fractionForGridY(top) * height;
    const [yr, mo] = month.split('-').map(Number);
    const name = fmt.monthName.format(new Date(yr, mo - 1, 1));
    if (clearance(y) >= MIN_MONTH_SPACING) {
      const label = document.createElement('div');
      label.className = 'scrub-month';
      label.style.top = `${y}px`;
      label.textContent = name;
      els.scrubLabels.append(label);
      placed.push(y);
    } else if (y - lastTick >= MIN_TICK_SPACING && clearance(y) >= TICK_LABEL_CLEARANCE) {
      const tick = document.createElement('div');
      tick.className = 'scrub-tick';
      tick.style.top = `${y}px`;
      tick.title = `${name} ${yr}`;
      els.scrubLabels.append(tick);
      lastTick = y;
    }
  }
}

function updateScrubberMarker() {
  const { top, height } = scrubberTrack();
  const scrubberTop = els.scrubber.getBoundingClientRect().top;
  const f = Math.min(1, window.scrollY / maxScroll());
  els.scrubMarker.style.top = `${top - scrubberTop + f * height}px`;
}

function showTip(text, clientY) {
  const scrubberTop = els.scrubber.getBoundingClientRect().top;
  els.scrubTip.textContent = text;
  els.scrubTip.style.top = `${clientY - scrubberTop}px`;
  els.scrubTip.hidden = false;
}

let tipTimer = 0;
let hovering = false;
function showScrollTip() {
  if (hovering || state.dragging || state.current >= 0) return;
  els.scrubber.classList.add('active');
  // On phones scrolling only brings up the handle; the date shows once you grab it.
  if (!phoneLayout.matches) {
    const marker = els.scrubMarker.getBoundingClientRect();
    showTip(fmt.month.format(state.photos[firstVisiblePhoto()].when), marker.top + marker.height / 2);
  }
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => {
    if (!hovering && !state.dragging) {
      els.scrubTip.hidden = true;
      els.scrubber.classList.remove('active');
    }
  }, 1200);
}

function bindScrubber() {
  const fractionAt = (clientY) => {
    const { top, height } = scrubberTrack();
    return Math.min(1, Math.max(0, (clientY - top) / height));
  };

  const scrubTo = (clientY) => {
    const f = fractionAt(clientY);
    window.scrollTo(0, f * maxScroll());
    showTip(fmt.month.format(photoAtFraction(f).when), clientY);
  };

  els.scrubber.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    state.dragging = true;
    els.scrubber.setPointerCapture(e.pointerId);
    els.scrubber.classList.add('active', 'dragging');
    clearTimeout(tipTimer);
    scrubTo(e.clientY);
  });

  els.scrubber.addEventListener('pointermove', (e) => {
    if (state.dragging) {
      scrubTo(e.clientY);
    } else if (e.pointerType === 'mouse') {
      hovering = true;
      showTip(fmt.month.format(photoAtFraction(fractionAt(e.clientY)).when), e.clientY);
    }
  });

  const end = () => {
    state.dragging = false;
    els.scrubber.classList.remove('dragging');
    if (!hovering) {
      els.scrubTip.hidden = true;
      // Phones: leave the handle up a moment after letting go, as after scrolling.
      if (phoneLayout.matches) showScrollTip();
      else els.scrubber.classList.remove('active');
    }
  };
  els.scrubber.addEventListener('pointerup', end);
  els.scrubber.addEventListener('pointercancel', end);

  els.scrubber.addEventListener('pointerleave', () => {
    hovering = false;
    if (!state.dragging) els.scrubTip.hidden = true;
  });
}

// ---------- Lightbox ----------

function photoIdFromHash() {
  const m = /^#photo=(.+)$/.exec(location.hash);
  return m ? decodeURIComponent(m[1]) : null;
}

function openPhoto(i, { push = true } = {}) {
  if (i < 0 || i >= state.photos.length) return;
  const wasOpen = state.current >= 0;
  state.current = i;
  const p = state.photos[i];
  const hash = `#photo=${encodeURIComponent(p.id)}`;

  if (!wasOpen) {
    // Opening adds a history entry, so the browser's Back button closes the photo.
    if (push) {
      history.pushState({ photo: p.id }, '', hash);
      state.openedViaPush = true;
    }
    els.lightbox.hidden = false;
    els.scrubTip.hidden = true;
    els.lbClose.focus({ preventScroll: true });
  } else if (location.hash !== hash) {
    history.replaceState({ photo: p.id }, '', hash);
  }

  els.lbDate.textContent = fmt.long.format(p.when);
  els.lbTime.textContent = fmt.time.format(p.when);
  els.lbPrev.hidden = i === 0;
  els.lbNext.hidden = i === state.photos.length - 1;

  if (p.original) {
    els.lbDownload.hidden = false;
    els.lbDownload.href = imageUrl(p.original);
    els.lbDownload.download = `${p.id}${p.original.slice(p.original.lastIndexOf('.'))}`;
    els.lbDownload.title = p.originalBytes ? `Download original (${formatBytes(p.originalBytes)})` : 'Download original';
  } else {
    els.lbDownload.hidden = true;
  }

  // Show the thumbnail (already loaded in the grid) scaled up straight away, then swap in
  // the full-size copy once it has decoded.
  const token = ++state.loadToken;
  els.lbImg.alt = `Photo from ${fmt.long.format(p.when)}`;
  els.lbImg.src = imageUrl(p.thumb);
  hooks.photoShown?.(p); // first, since what it adds to the view can change the room left
  sizeLightboxImage();
  const full = new Image();
  full.src = imageUrl(p.display);
  full
    .decode()
    .then(() => {
      if (token === state.loadToken) els.lbImg.src = full.src;
    })
    .catch(() => {});

  // Preload the neighbours so arrowing through is instant.
  for (const n of [i - 1, i + 1]) {
    if (n >= 0 && n < state.photos.length) new Image().src = imageUrl(state.photos[n].display);
  }
}

function sizeLightboxImage() {
  const p = state.photos[state.current];
  if (!p) return;
  const stage = els.lbStage.getBoundingClientRect();
  // A quarter turn (an edit's preview) swaps which side has to fit which way.
  const turn = hooks.imageTurn?.(p) ?? 0;
  const sideways = turn % 180 !== 0;
  const scale = sideways
    ? Math.min(stage.width / p.h, stage.height / p.w, 1)
    : Math.min(stage.width / p.w, stage.height / p.h, 1);
  els.lbImg.style.width = `${Math.round(p.w * scale)}px`;
  els.lbImg.style.height = `${Math.round(p.h * scale)}px`;
  zoom.turn = turn;
  resetZoom();
}

// ---------- Zooming the full-screen photo ----------
//
// Pinch (or Ctrl/trackpad-pinch on a computer) zooms around your fingers; drag pans while
// zoomed in; double-tap zooms in on that spot, or back out. Swiping to the next photo only
// happens at normal size, so it can't be set off while you look around a zoomed photo.

const MAX_ZOOM = 5;
const DOUBLE_TAP_ZOOM = 2.5;
const zoom = { scale: 1, x: 0, y: 0, turn: 0 };

function applyZoom({ animate = false } = {}) {
  els.lbImg.classList.toggle('zoom-animate', animate);
  els.lbImg.style.transform =
    `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})` + (zoom.turn ? ` rotate(${zoom.turn}deg)` : '');
  els.lbStage.classList.toggle('zoomed', zoom.scale > 1);
}

function resetZoom(options) {
  zoom.scale = 1;
  zoom.x = 0;
  zoom.y = 0;
  applyZoom(options);
}

// The photo's centre at normal size, which is the middle of the stage.
function stageCentre() {
  const r = els.lbStage.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
}

// Keeps the zoomed photo covering the stage: no panning past its edges.
function clampPan() {
  const { width, height } = stageCentre();
  const sideways = zoom.turn % 180 !== 0;
  const w = (sideways ? els.lbImg.offsetHeight : els.lbImg.offsetWidth) * zoom.scale;
  const h = (sideways ? els.lbImg.offsetWidth : els.lbImg.offsetHeight) * zoom.scale;
  const maxX = Math.max(0, (w - width) / 2);
  const maxY = Math.max(0, (h - height) / 2);
  zoom.x = Math.min(maxX, Math.max(-maxX, zoom.x));
  zoom.y = Math.min(maxY, Math.max(-maxY, zoom.y));
}

// Zooms to scale, keeping the point of the photo under (px, py) on screen where it is.
function zoomAround(scale, px, py, options) {
  const c = stageCentre();
  const next = Math.min(MAX_ZOOM, Math.max(1, scale));
  const ux = (px - c.x - zoom.x) / zoom.scale;
  const uy = (py - c.y - zoom.y) / zoom.scale;
  zoom.scale = next;
  zoom.x = px - c.x - next * ux;
  zoom.y = py - c.y - next * uy;
  if (next === 1) {
    zoom.x = 0;
    zoom.y = 0;
  }
  clampPan();
  applyZoom(options);
}

function closeLightbox({ fromHistory = false } = {}) {
  if (state.current < 0) return;
  const i = state.current;
  state.current = -1;
  state.loadToken++;
  els.lightbox.hidden = true;
  els.lbImg.removeAttribute('src');

  if (!fromHistory) {
    if (state.openedViaPush) history.back();
    else history.replaceState(null, '', location.pathname + location.search);
  }
  state.openedViaPush = false;
  revealPhoto(i);
}

// After closing, make sure the photo you were last looking at is on screen.
function revealPhoto(i) {
  const block = state.layout.blocks[state.layout.blockOfPhoto[i]];
  const top = state.gridTop + block.top;
  const viewStart = window.scrollY + topbarHeight();
  const viewEnd = window.scrollY + window.innerHeight;
  if (top < viewStart || top + block.height > viewEnd) {
    window.scrollTo(0, top - topbarHeight() - (window.innerHeight - topbarHeight() - block.height) / 2);
  }
  requestAnimationFrame(() => {
    const tile = els.grid.querySelector(`a.tile[data-index="${i}"]`);
    tile?.focus({ preventScroll: true });
  });
}

function bindLightbox() {
  els.lbClose.addEventListener('click', () => closeLightbox());
  els.lbPrev.addEventListener('click', () => openPhoto(state.current - 1));
  els.lbNext.addEventListener('click', () => openPhoto(state.current + 1));

  document.addEventListener('keydown', (e) => {
    if (state.current < 0 || e.altKey || e.metaKey || e.ctrlKey) return;
    if (e.target.closest?.('input, textarea, select')) return;
    if (hooks.keydown?.(e, state.photos[state.current])) {
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowLeft') openPhoto(state.current - 1);
    else if (e.key === 'ArrowRight') openPhoto(state.current + 1);
    else return;
    e.preventDefault();
  });

  window.addEventListener('popstate', () => {
    const id = photoIdFromHash();
    if (id && state.indexById.has(id)) openPhoto(state.indexById.get(id), { push: false });
    else closeLightbox({ fromHistory: true });
  });

  // The wheel never scrolls the timeline behind the photo. Ctrl+wheel (which is also what a
  // trackpad pinch sends) zooms; a plain wheel or two-finger scroll pans a zoomed photo.
  els.lightbox.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (state.current < 0 || !els.lbStage.contains(e.target)) return;
    if (e.ctrlKey) {
      zoomAround(zoom.scale * Math.exp(-e.deltaY * 0.006), e.clientX, e.clientY);
    } else if (zoom.scale > 1) {
      zoom.x -= e.deltaX;
      zoom.y -= e.deltaY;
      clampPan();
      applyZoom();
    }
  }, { passive: false });

  bindStageGestures();
}

function bindStageGestures() {
  const pointers = new Map(); // pointerId -> { x, y }
  let gesture = null; // what the fingers on the stage are doing
  let lastTap = null; // { time, x, y }, to spot a double-tap

  const midpoint = () => {
    const [a, b] = [...pointers.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, dist: Math.hypot(a.x - b.x, a.y - b.y) };
  };

  // (Re)starts the gesture from the fingers now down, so adding or lifting one mid-gesture
  // carries on smoothly instead of jumping.
  const begin = (e) => {
    if (pointers.size >= 2) {
      const m = midpoint();
      gesture = { kind: 'pinch', startDist: m.dist || 1, startScale: zoom.scale, lastX: m.x, lastY: m.y, moved: true };
    } else if (pointers.size === 1) {
      const [p] = pointers.values();
      // After a pinch, the finger left behind only pans: it never swipes to another photo.
      const afterPinch = gesture?.kind === 'pinch' || gesture?.afterPinch;
      gesture = {
        kind: zoom.scale > 1 || afterPinch ? 'pan' : 'swipe',
        afterPinch,
        startX: p.x,
        startY: p.y,
        lastX: p.x,
        lastY: p.y,
        startTime: e.timeStamp,
        moved: gesture?.moved ?? false, // a pinch that drops to one finger is still not a tap
      };
    } else {
      gesture = null;
    }
  };

  els.lbStage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button') || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.pointerType === 'mouse') e.preventDefault(); // no image dragging or text selection
    els.lbStage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    begin(e);
  });

  els.lbStage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId) || !gesture) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (gesture.kind === 'pinch' && pointers.size >= 2) {
      const m = midpoint();
      // Pan with the fingers' midpoint, then zoom around it.
      zoom.x += m.x - gesture.lastX;
      zoom.y += m.y - gesture.lastY;
      gesture.lastX = m.x;
      gesture.lastY = m.y;
      zoomAround(gesture.startScale * (m.dist / gesture.startDist), m.x, m.y);
    } else if (gesture.kind === 'pan') {
      zoom.x += e.clientX - gesture.lastX;
      zoom.y += e.clientY - gesture.lastY;
      gesture.lastX = e.clientX;
      gesture.lastY = e.clientY;
      clampPan();
      applyZoom();
    }
    if (Math.hypot(e.clientX - gesture.startX, e.clientY - gesture.startY) > 10) gesture.moved = true;
  });

  const end = (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    const g = gesture;
    if (pointers.size > 0) {
      begin(e); // still fingers down: carry on
      return;
    }
    gesture = null;
    if (!g || e.type === 'pointercancel') return;

    if (g.kind === 'swipe' && zoom.scale === 1) {
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      if (e.pointerType !== 'mouse' && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        openPhoto(state.current + (dx < 0 ? 1 : -1));
        return;
      }
    }

    // A quick tap that didn't move: two in a row zoom in on that spot, or back out.
    if (!g.moved && g.kind !== 'pinch' && e.timeStamp - g.startTime < 300) {
      if (lastTap && e.timeStamp - lastTap.time < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
        lastTap = null;
        if (zoom.scale > 1) resetZoom({ animate: true });
        else zoomAround(DOUBLE_TAP_ZOOM, e.clientX, e.clientY, { animate: true });
      } else {
        lastTap = { time: e.timeStamp, x: e.clientX, y: e.clientY };
      }
    }
  };
  els.lbStage.addEventListener('pointerup', end);
  els.lbStage.addEventListener('pointercancel', end);
}

function formatBytes(n) {
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
