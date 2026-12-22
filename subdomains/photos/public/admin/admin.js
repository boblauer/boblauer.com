// Editing tools for the gallery's owner. The Worker serves this file only to admins.
//
// From the bar that appears when you hover over a photo in the grid, or in the full-screen
// view, you can mark a photo to be turned, deleted, or given a new date and time (which
// renames the file). Edits are saved in this browser's localStorage. Nothing
// changes on the site: "Export edits" downloads them as a JSON file for
// scripts/apply-photo-edits.js to apply to the picture folder, after which you rebuild and
// upload as usual.

const STORAGE_KEY = 'photo-edits:v1';

const ICONS = {
  rotateLeft: '<path d="M4 4v5h5" /><path d="M4.6 15a8 8 0 1 0 1.8-8.3L4 9" />',
  rotateRight: '<path d="M20 4v5h-5" /><path d="M19.4 15a8 8 0 1 1-1.8-8.3L20 9" />',
  calendar: '<rect x="4" y="5" width="16" height="15" rx="2" /><path d="M4 10h16M9 3v4M15 3v4" />',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />',
};
const svg = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

let app;
let edits = load();
const ui = {};

export function init(api) {
  app = api;

  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = '/admin/admin.css';
  document.head.append(css);

  buildTopbarControls();
  buildDatePanel();
  buildLightboxControls();
  bindTileTools();

  app.hooks.decorateTile = decorateTile;
  app.hooks.photoShown = showEditsFor;
  app.hooks.imageTurn = (p) => edits[p.id]?.rotate ?? 0;
  app.hooks.keydown = onKey;

  updateSummary();
  app.refreshTiles();
  app.refreshLightbox();

  // Another tab may edit too: stay in step with it.
  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY) return;
    edits = load();
    changed();
  });
}

// ---------- Storage ----------

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    return saved && typeof saved.edits === 'object' ? saved.edits : {};
  } catch {
    return {};
  }
}

function save() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, edits }));
}

// The original's key is original/<id>.<hash><ext>: the file name, plus the start of its
// SHA-256, which the apply script uses to make sure the file hasn't changed since.
function sourceOf(p) {
  const m = /^original\/(.+)\.([0-9a-f]{10})(\.[^./]+)$/.exec(p.original ?? '');
  return m ? { file: `${m[1]}${m[3]}`, sha: m[2] } : null;
}

// Applies change to the photo's edit, dropping the edit once nothing is left in it.
function edit(p, change) {
  const source = sourceOf(p);
  if (!source) return;
  const next = { ...edits[p.id], ...source, ...change };
  if (!next.rotate) delete next.rotate;
  if (!next.delete) delete next.delete;
  if (!next.date || next.date === p.date) delete next.date;

  if (next.rotate || next.delete || next.date) {
    next.editedAt = new Date().toISOString();
    edits[p.id] = next;
  } else {
    delete edits[p.id];
  }
  save();
  changed();
}

function changed() {
  updateSummary();
  app.refreshTiles();
  app.refreshLightbox();
}

const hasEdit = (p) => Boolean(edits[p.id]);

// ---------- Top bar: count, filter, export ----------

function buildTopbarControls() {
  const bar = document.createElement('div');
  bar.className = 'edit-bar';
  bar.innerHTML = `
    <span class="edit-count"></span>
    <button type="button" class="edit-btn" data-act="filter" aria-pressed="false">Edited only</button>
    <button type="button" class="edit-btn primary" data-act="export">Export edits</button>`;
  document.querySelector('.topbar').append(bar);
  ui.count = bar.querySelector('.edit-count');
  ui.filter = bar.querySelector('[data-act="filter"]');
  ui.export = bar.querySelector('[data-act="export"]');

  ui.filter.addEventListener('click', () => {
    if (app.state.filtered) app.setFilter(null);
    else if (!app.setFilter(hasEdit)) alert('None of your edited photos are on the site.');
    updateSummary();
  });
  ui.export.addEventListener('click', exportEdits);
}

function updateSummary() {
  const n = Object.keys(edits).length;
  ui.count.textContent = n === 1 ? '1 edit' : `${n} edits`;
  ui.export.disabled = n === 0;
  ui.filter.disabled = n === 0 && !app.state.filtered;
  ui.filter.setAttribute('aria-pressed', String(app.state.filtered));
}

function exportEdits() {
  const list = Object.values(edits)
    .map(({ file, sha, rotate, delete: del, date }) => ({
      file,
      sha,
      ...(del ? { delete: true } : {}),
      ...(rotate ? { rotate } : {}),
      ...(date ? { date } : {}),
    }))
    .sort((a, b) => a.file.localeCompare(b.file));
  if (!list.length) return;

  const data = { exportedAt: new Date().toISOString(), count: list.length, edits: list };
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'photo-edits.json';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);

  // Give the download a moment to start before the dialog blocks the page.
  setTimeout(() => {
    const n = list.length;
    if (!confirm(`Exported ${n === 1 ? '1 edit' : `${n} edits`} to photo-edits.json.\n\nClear your edits from this browser?`)) return;
    edits = {};
    save();
    if (app.state.filtered) app.setFilter(null);
    changed();
  }, 300);
}

// ---------- Grid: badges, turned previews and the hover bar ----------

const TOOL_BUTTONS = `
  <button type="button" data-act="left" title="Turn left" aria-label="Turn left">${svg('rotateLeft')}</button>
  <button type="button" data-act="right" title="Turn right" aria-label="Turn right">${svg('rotateRight')}</button>
  <button type="button" data-act="date" title="Change date and time" aria-label="Change date and time">${svg('calendar')}</button>
  <button type="button" data-act="delete" title="Mark for deletion" aria-label="Mark for deletion">${svg('trash')}</button>`;

function decorateTile(a, p) {
  const e = edits[p.id];
  a.classList.toggle('marked-delete', Boolean(e?.delete));
  previewTurn(a, e?.rotate ?? 0);

  if (sourceOf(p)) {
    let tools = a.querySelector('.tile-tools');
    if (!tools) {
      tools = document.createElement('span');
      tools.className = 'tile-tools';
      tools.innerHTML = TOOL_BUTTONS;
      a.append(tools);
    }
    tools.querySelector('[data-act="delete"]').classList.toggle('on', Boolean(e?.delete));
    tools.querySelector('[data-act="date"]').classList.toggle('on', Boolean(e?.date));
  }

  a.querySelector('.edit-badges')?.remove();
  if (!e) return;

  const badges = document.createElement('span');
  badges.className = 'edit-badges';
  if (e.delete) badges.insertAdjacentHTML('beforeend', `<span title="Delete">${svg('trash')}</span>`);
  if (e.rotate) badges.insertAdjacentHTML('beforeend', `<span title="Turn ${e.rotate}° clockwise">${svg('rotateRight')}</span>`);
  if (e.date) badges.insertAdjacentHTML('beforeend', `<span title="New date: ${formatDate(e.date)}">${svg('calendar')}</span>`);
  a.append(badges);
}

// Shows the thumbnail turned, still filling its tile.
function previewTurn(a, degrees) {
  const img = a.querySelector('img');
  if (!degrees) {
    img.style.cssText = '';
    return;
  }
  const w = parseFloat(a.style.width);
  const h = parseFloat(a.style.height);
  const sideways = degrees % 180 !== 0;
  img.style.position = 'absolute';
  img.style.left = '50%';
  img.style.top = '50%';
  img.style.width = `${sideways ? h : w}px`;
  img.style.height = `${sideways ? w : h}px`;
  img.style.transform = `translate(-50%, -50%) rotate(${degrees}deg)`;
}

function bindTileTools() {
  // Capture, so the click is handled here before the grid opens the photo.
  app.els.grid.addEventListener('click', (e) => {
    const button = e.target.closest('.tile-tools button');
    if (!button) return;
    e.preventDefault();
    e.stopPropagation();
    const tile = button.closest('a.tile');
    const p = app.state.photos[tile.dataset.index];
    const act = button.dataset.act;
    if (act === 'left') turn(p, -90);
    else if (act === 'right') turn(p, 90);
    else if (act === 'delete') edit(p, { delete: !edits[p.id]?.delete });
    else if (act === 'date') openDatePanel(p, tile.getBoundingClientRect());
  }, true);
}

// ---------- Full-screen view ----------

function buildLightboxControls() {
  const tools = document.createElement('div');
  tools.className = 'edit-tools';
  tools.innerHTML = `
    <button type="button" class="lb-icon" data-act="left" title="Turn left (Shift+R)" aria-label="Turn left">${svg('rotateLeft')}</button>
    <button type="button" class="lb-icon" data-act="right" title="Turn right (R)" aria-label="Turn right">${svg('rotateRight')}</button>
    <button type="button" class="lb-icon" data-act="date" title="Change date and time (T)" aria-label="Change date and time">${svg('calendar')}</button>
    <button type="button" class="lb-icon" data-act="delete" title="Mark for deletion (D)" aria-label="Mark for deletion">${svg('trash')}</button>`;
  app.els.lbDownload.before(tools);
  ui.tools = tools;
  ui.delete = tools.querySelector('[data-act="delete"]');
  ui.dateBtn = tools.querySelector('[data-act="date"]');

  tools.addEventListener('click', (e) => {
    const act = e.target.closest('button')?.dataset.act;
    const p = current();
    if (!act || !p) return;
    if (act === 'left') turn(p, -90);
    else if (act === 'right') turn(p, 90);
    else if (act === 'delete') edit(p, { delete: !edits[p.id]?.delete });
    else if (act === 'date') toggleDatePanel(p);
  });

  // What's marked on this photo, under the bar.
  ui.summary = document.createElement('div');
  ui.summary.className = 'edit-summary';
  ui.summary.hidden = true;
  app.els.lbStage.before(ui.summary);
}

function current() {
  return app.state.current >= 0 ? app.state.photos[app.state.current] : null;
}

function turn(p, degrees) {
  edit(p, { rotate: (((edits[p.id]?.rotate ?? 0) + degrees) % 360 + 360) % 360 });
}

function onKey(e, p) {
  if (e.key === 'r' || e.key === 'R') turn(p, e.shiftKey ? -90 : 90);
  else if (e.key === 'd' || e.key === 'D') edit(p, { delete: !edits[p.id]?.delete });
  else if (e.key === 't' || e.key === 'T') toggleDatePanel(p);
  else if (e.key === 'Escape' && !ui.panel.hidden) closeDatePanel();
  else return false;
  return true;
}

function showEditsFor(p) {
  // Moving to another photo closes the picker, which belonged to the last one.
  if (ui.panelPhoto && ui.panelPhoto.id !== p.id) closeDatePanel();

  const e = edits[p.id];
  ui.delete.classList.toggle('on', Boolean(e?.delete));
  ui.dateBtn.classList.toggle('on', Boolean(e?.date));
  app.els.lbImg.classList.toggle('marked-delete', Boolean(e?.delete));

  const parts = [];
  if (e?.delete) parts.push('Will be deleted');
  if (e?.rotate) parts.push(e.rotate === 180 ? 'Turn upside down' : `Turn ${e.rotate === 90 ? 'right' : 'left'}`);
  if (e?.date) parts.push(`New date: ${formatDate(e.date)}`);
  ui.summary.textContent = parts.join(' · ');
  ui.summary.hidden = parts.length === 0;
  if (!sourceOf(p)) {
    ui.summary.textContent = "This photo can't be edited here (no original on the site).";
    ui.summary.hidden = false;
  }

  const when = e?.date ? toDate(e.date) : p.when;
  app.els.lbDate.textContent = app.fmt.long.format(when);
  app.els.lbTime.textContent = app.fmt.time.format(when) + (e?.date ? ' (edited)' : '');
}

// ---------- Date and time picker ----------

// One picker, used from both the grid and the full-screen view. It floats above everything,
// next to the tile it was opened from, or at the top right of the full-screen view.
function buildDatePanel() {
  const panel = document.createElement('form');
  panel.className = 'date-panel';
  panel.hidden = true;
  panel.innerHTML = `
    <label>New date and time <input type="datetime-local" step="1" required /></label>
    <div class="date-actions">
      <button type="button" class="edit-btn" data-act="reset">Use original</button>
      <button type="button" class="edit-btn" data-act="cancel">Cancel</button>
      <button type="submit" class="edit-btn primary">Save</button>
    </div>
    <p class="date-note">The file will be renamed to this timestamp.</p>`;
  document.body.append(panel);
  ui.panel = panel;
  ui.dateInput = panel.querySelector('input');

  panel.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = normalizeDate(ui.dateInput.value);
    if (!ui.panelPhoto || !value) return;
    edit(ui.panelPhoto, { date: value });
    closeDatePanel();
  });
  panel.querySelector('[data-act="reset"]').addEventListener('click', () => {
    if (ui.panelPhoto) edit(ui.panelPhoto, { date: null });
    closeDatePanel();
  });
  panel.querySelector('[data-act="cancel"]').addEventListener('click', closeDatePanel);
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeDatePanel();
    }
  });

  // Clicking elsewhere closes it; so does scrolling away from the tile it belongs to.
  document.addEventListener('pointerdown', (e) => {
    if (!panel.hidden && !panel.contains(e.target) && !e.target.closest('[data-act="date"]')) closeDatePanel();
  });
  window.addEventListener('scroll', () => {
    if (!panel.hidden && app.state.current < 0) closeDatePanel();
  }, { passive: true });
}

function toggleDatePanel(p) {
  if (ui.panel.hidden) openDatePanel(p);
  else closeDatePanel();
}

// anchor: the tile's rect when opened from the grid; none in the full-screen view.
function openDatePanel(p, anchor) {
  if (!p || !sourceOf(p)) return;
  if (ui.panelPhoto?.id === p.id && !ui.panel.hidden) {
    closeDatePanel();
    return;
  }
  ui.dateInput.value = edits[p.id]?.date ?? p.date;
  ui.panelPhoto = p;
  ui.panel.hidden = false;

  const s = ui.panel.style;
  s.left = s.top = s.right = '';
  if (anchor) {
    const { width, height } = ui.panel.getBoundingClientRect();
    const left = Math.min(Math.max(8, anchor.left + (anchor.width - width) / 2), window.innerWidth - width - 8);
    const below = anchor.bottom + 8;
    const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, anchor.top - height - 8);
    s.left = `${left}px`;
    s.top = `${top}px`;
  } else {
    s.right = '12px';
    s.top = '76px';
  }
  ui.dateInput.focus({ preventScroll: true });
}

function closeDatePanel() {
  ui.panel.hidden = true;
  ui.panelPhoto = null;
}

// datetime-local leaves the seconds off when they're zero.
function normalizeDate(value) {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return `${value}:00`;
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value) ? value : null;
}

function toDate(value) {
  const [d, t] = value.split('T');
  const [y, mo, da] = d.split('-').map(Number);
  const [h, mi, s] = t.split(':').map(Number);
  return new Date(y, mo - 1, da, h, mi, s);
}

function formatDate(value) {
  const d = toDate(value);
  return `${app.fmt.day.format(d)}, ${app.fmt.time.format(d)}`;
}
