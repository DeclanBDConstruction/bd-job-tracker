// ---------- CAD Drawings ----------
// Standalone 2D drafting tool for admins/surveyors. Shares globals with app.js (state,
// api(), escapeHtml(), toast(), isAdmin(), isSurveyor()) - loaded after it, no imports.
//
// Scene JSON shape (stored verbatim server-side in cad_drawings.scene_data):
// {
//   version: 1,
//   units: 'mm',
//   scale: 50,                          // 1:N - drives dimension text + PDF page fit
//   page: { size: 'A3', orientation: 'landscape' },
//   layers: [{ id, name, color, visible, locked }, ...],
//   entities: [
//     { id, type: 'line',      layerId, x1, y1, x2, y2 },
//     { id, type: 'polyline',  layerId, points: [{x,y},...], closed },
//     { id, type: 'rectangle', layerId, x, y, width, height, rotation },
//     { id, type: 'circle',    layerId, cx, cy, radius },
//     { id, type: 'arc',       layerId, cx, cy, radius, startAngle, endAngle },
//     { id, type: 'text',      layerId, x, y, content, height, rotation },
//     { id, type: 'dimension', layerId, kind: 'linear', x1, y1, x2, y2, offset, text },
//   ],
// }
// All entity coordinates are real-world drawing units (per `units`), never screen pixels -
// the world<->screen transform below is a pure view concern and is never persisted.

const CAD_LAYER_PALETTE = ['#186a9c', '#b6402e', '#2f7a3a', '#b8720d', '#7a4fb0', '#009a8b', '#87156c', '#5b7a99'];
const CAD_MIN_ZOOM = 0.005;
const CAD_MAX_ZOOM = 40;
const CAD_DEFAULT_ZOOM = 0.2; // 1mm = 0.2px, so a 5m wall renders at 1000px

// Single source of truth for the drawing area's own colors - CSS can't reach into <canvas>
// pixels, so this is the dark-theme equivalent of the --cad-* custom properties in style.css
// (which theme the surrounding toolbar/panel chrome instead). AutoCAD-dark-theme-inspired:
// near-black model space, light grey crosshair/grid, cyan accents for snap/tracking feedback.
const CAD_CANVAS_THEME = {
  bg: '#1e1e1e',
  grid: '#3a3a3a',
  originCross: '#6b6b6b',
  selection: '#5ec26a',
  marqueeStroke: '#4da3ff',
  marqueeFill: 'rgba(77,163,255,0.12)',
  snapGrid: '#8a8a8a',
  snapOrtho: '#4da3ff',
  snapTrack: '#e0a030',
  toolPreview: '#4da3ff',
  measureBg: 'rgba(45,45,45,0.92)',
  measureText: '#ffffff',
  crosshair: 'rgba(255,255,255,0.35)',
  gripIdle: '#186a9c',
  gripHot: '#c0392b',
};

function cadClamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function cadGenId() {
  return (self.crypto && crypto.randomUUID) ? crypto.randomUUID() : `cad-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function cadMakeEmptyScene() {
  return {
    version: 1,
    units: 'mm',
    scale: 50,
    page: { size: 'A3', orientation: 'landscape' },
    layers: [{ id: cadGenId(), name: '0', color: CAD_LAYER_PALETTE[0], visible: true, locked: false }],
    entities: [],
  };
}

const cadState = {
  drawings: [],
  current: null, // { id, name, sceneData }
  view: { panX: 0, panY: 0, zoom: CAD_DEFAULT_ZOOM },
  activeLayerId: null,
  selection: [],
  tool: 'select',
  gridSnap: true,
  objectSnap: true,
  ortho: true,
  polar: false, // 45deg increment snap, independent of ortho - see cadComputeCursorPoint
  dirty: false,
  saving: false,
  spaceDown: false,
  panDrag: null, // { startScreenX, startScreenY, startPanX, startPanY }
};

let cadAutosaveTimer = null;
let cadDrawPoints = []; // in-progress points for whatever draw tool is active
let cadCursorPoint = null; // last computed { x, y, snapType, guides } cursor world position
let cadTypedLength = ''; // dynamic-input distance buffer (digits typed while a draw tool has an anchor point)
let cadCommandBuffer = ''; // AutoCAD-style typed command letters, only accumulated while idle (see keydown)
let cadLastCommand = null; // last executed command key (e.g. 'line', 'erase', 'zoom') - for empty-Enter/right-click repeat
let cadMoveDrag = null; // { anchor: {x,y}, entries: [{ id, before }] } while dragging a selection
let cadGripDrag = null; // { entityId, grip, before } while dragging a single resize grip
let cadMarquee = null; // { x1, y1, x2, y2 } screen-space rubber-band rectangle, while active
const cadHistory = { undo: [], redo: [] }; // command stack - see cadPushCommand/cadUndo/cadRedo

// ---------- List view ----------

async function loadCadDrawings() {
  try {
    cadState.drawings = await api('/api/cad-drawings');
    renderCadDrawings();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderCadDrawings() {
  const grid = document.getElementById('cadGrid');
  const empty = document.getElementById('cadGridEmpty');
  const drawings = cadState.drawings;
  empty.hidden = drawings.length > 0;
  grid.innerHTML = drawings.map((d) => `
    <div class="ra-card cad-card">
      <div class="cad-card-thumb">${d.thumbnailStoredName
        ? `<img src="/api/cad-drawings/${d.id}/thumbnail" alt="">`
        : `<span class="cad-card-thumb-placeholder">No preview yet</span>`}</div>
      <div class="ra-card-top">
        <h3>${escapeHtml(d.name)}</h3>
      </div>
      <p class="ra-card-summary">Updated ${new Date(d.updatedAt).toLocaleDateString('en-GB')}${d.updatedBy ? ' · ' + escapeHtml(d.updatedBy) : ''}</p>
      <div class="ra-card-actions">
        <button type="button" class="cad-open-btn" data-cad="${d.id}">Open</button>
        <button type="button" class="cad-duplicate-btn" data-cad="${d.id}">Duplicate</button>
        ${isAdmin() ? `<button type="button" class="danger cad-delete-btn" data-cad="${d.id}">Delete</button>` : ''}
      </div>
    </div>
  `).join('');
  grid.querySelectorAll('.cad-open-btn').forEach((btn) => btn.addEventListener('click', () => openCadDrawing(btn.dataset.cad)));
  grid.querySelectorAll('.cad-duplicate-btn').forEach((btn) => btn.addEventListener('click', () => duplicateCadDrawing(btn.dataset.cad)));
  grid.querySelectorAll('.cad-delete-btn').forEach((btn) => btn.addEventListener('click', () => confirmDeleteCadDrawing(btn.dataset.cad)));
}

document.getElementById('cadNewBtn').addEventListener('click', async () => {
  try {
    const drawing = await api('/api/cad-drawings', {
      method: 'POST',
      body: JSON.stringify({ name: 'Untitled Drawing', sceneData: cadMakeEmptyScene() }),
    });
    openCadEditor(drawing);
  } catch (err) {
    toast(err.message, 'error');
  }
});

async function openCadDrawing(id) {
  try {
    const drawing = await api(`/api/cad-drawings/${id}`);
    openCadEditor(drawing);
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function duplicateCadDrawing(id) {
  try {
    const full = await api(`/api/cad-drawings/${id}`);
    await api('/api/cad-drawings', {
      method: 'POST',
      body: JSON.stringify({ name: `${full.name} (copy)`, sceneData: full.sceneData }),
    });
    await loadCadDrawings();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function confirmDeleteCadDrawing(id) {
  if (!confirm('Delete this drawing? This cannot be undone.')) return;
  try {
    await api(`/api/cad-drawings/${id}`, { method: 'DELETE' });
    await loadCadDrawings();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------- Editor: open/close ----------

function openCadEditor(drawing) {
  const sceneData = (drawing.sceneData && drawing.sceneData.version) ? drawing.sceneData : cadMakeEmptyScene();
  cadState.current = { id: drawing.id, name: drawing.name, sceneData };
  cadState.view = { panX: 0, panY: 0, zoom: CAD_DEFAULT_ZOOM };
  cadState.activeLayerId = sceneData.layers[0] ? sceneData.layers[0].id : null;
  cadState.selection = [];
  cadState.tool = 'select';
  cadState.dirty = false;
  cadDrawPoints = [];
  cadCursorPoint = null;
  cadTypedLength = '';
  cadMoveDrag = null;
  cadMarquee = null;
  cadHistory.undo = [];
  cadHistory.redo = [];

  document.getElementById('cadNameInput').value = cadState.current.name;
  document.querySelectorAll('.cad-tool-btn').forEach((b) => b.classList.toggle('active', b.dataset.tool === 'select'));
  setCadSaveStatus('Saved');
  renderCadLayers();
  renderCadPropertiesPanel();
  document.getElementById('cadExportDxfLink').href = `/api/cad-drawings/${drawing.id}/export/dxf`;
  document.getElementById('cadExportPdfLink').href = `/api/cad-drawings/${drawing.id}/export/pdf`;

  document.getElementById('cadListView').hidden = true;
  document.getElementById('cadEditorView').hidden = false;

  cadWaitForCanvasSizeThenInit(drawing.id);
}

// The canvas only gets its real on-screen size once the browser has laid out the now-visible
// editor - a single requestAnimationFrame after unhiding it isn't reliably enough frames later
// for that layout to have settled (varies by browser/load), so a zoom-to-extents computed off
// a still-zero-size rect divides by ~0 and produces a near-invisible view - a blank canvas that
// never recovers until the window is manually resized. Retry every frame until the rect is real.
function cadWaitForCanvasSizeThenInit(drawingId) {
  if (!cadState.current || cadState.current.id !== drawingId || document.getElementById('cadEditorView').hidden) return;
  const canvas = document.getElementById('cadCanvas');
  const rect = canvas.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    resizeCadCanvas();
    cadZoomExtents();
  } else {
    requestAnimationFrame(() => cadWaitForCanvasSizeThenInit(drawingId));
  }
}

document.getElementById('cadBackBtn').addEventListener('click', async () => {
  await flushCadAutosave();
  document.getElementById('cadEditorView').hidden = true;
  document.getElementById('cadListView').hidden = false;
  cadState.current = null;
  await loadCadDrawings();
});

document.getElementById('cadNameInput').addEventListener('input', (e) => {
  if (!cadState.current) return;
  cadState.current.name = e.target.value;
  scheduleCadAutosave();
});

// ---------- Save / autosave ----------

function setCadSaveStatus(text) {
  const el = document.getElementById('cadSaveStatus');
  if (el) el.textContent = text;
}

function cadMarkDirty() {
  scheduleCadAutosave();
}

function scheduleCadAutosave() {
  if (!cadState.current) return;
  cadState.dirty = true;
  setCadSaveStatus('Unsaved changes');
  cadMirrorDraftToLocalStorage();
  clearTimeout(cadAutosaveTimer);
  cadAutosaveTimer = setTimeout(saveCadDrawing, 3000);
}

async function saveCadDrawing() {
  if (!cadState.current || cadState.saving) return;
  clearTimeout(cadAutosaveTimer);
  if (!cadState.current.name.trim()) return; // wait for a real name before saving
  cadState.saving = true;
  setCadSaveStatus('Saving…');
  try {
    await api(`/api/cad-drawings/${cadState.current.id}`, {
      method: 'PUT',
      body: JSON.stringify({ name: cadState.current.name, sceneData: cadState.current.sceneData }),
    });
    cadState.dirty = false;
    setCadSaveStatus('Saved');
    cadUploadThumbnail();
  } catch (err) {
    setCadSaveStatus('Save failed');
    toast(err.message, 'error');
  } finally {
    cadState.saving = false;
  }
}

// Fire-and-forget - a failed thumbnail upload shouldn't surface as a save error, the
// drawing itself already saved fine. Captures whatever's currently on screen rather than
// forcing a zoom-to-extents, so the view doesn't jump mid-edit every autosave tick.
function cadUploadThumbnail() {
  const canvas = document.getElementById('cadCanvas');
  const drawingId = cadState.current && cadState.current.id;
  if (!canvas || !drawingId) return;
  canvas.toBlob((blob) => {
    if (!blob) return;
    const formData = new FormData();
    formData.append('file', blob, 'thumbnail.png');
    fetch(`/api/cad-drawings/${drawingId}/thumbnail`, { method: 'POST', body: formData }).catch(() => {});
  }, 'image/png', 0.8);
}

async function flushCadAutosave() {
  if (cadState.dirty) await saveCadDrawing();
}

document.getElementById('cadSaveBtn').addEventListener('click', () => saveCadDrawing());

// DXF/PDF are generated server-side from the saved drawing, so flush any pending autosave
// first - otherwise a very recent edit could export stale geometry. PNG is a client-side
// canvas snapshot instead (see below), so it always reflects exactly what's on screen.
document.getElementById('cadExportDxfLink').addEventListener('click', async (e) => {
  if (!cadState.current) { e.preventDefault(); return; }
  e.preventDefault();
  await flushCadAutosave();
  window.location.href = `/api/cad-drawings/${cadState.current.id}/export/dxf`;
});
document.getElementById('cadExportPdfLink').addEventListener('click', async (e) => {
  if (!cadState.current) { e.preventDefault(); return; }
  e.preventDefault();
  await flushCadAutosave();
  window.location.href = `/api/cad-drawings/${cadState.current.id}/export/pdf`;
});
document.getElementById('cadExportPngBtn').addEventListener('click', () => {
  const canvas = document.getElementById('cadCanvas');
  if (!canvas || !cadState.current) return;
  const prevView = { ...cadState.view };
  cadZoomExtents();
  canvas.toBlob((blob) => {
    cadState.view = prevView;
    cadRender();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(cadState.current.name || 'drawing').replace(/[^a-zA-Z0-9_.\- ]/g, '_')}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, 'image/png');
});

document.addEventListener('keydown', (e) => {
  if (!cadState.current || document.getElementById('cadEditorView').hidden) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveCadDrawing();
  }
});

// Same-browser safety net only, never the source of truth - the server autosave above is.
// Recovers work if a tab closes between edits and the next debounced PUT landing.
function cadDraftStorageKey(id) {
  return `cadDraft:${id}`;
}

function cadMirrorDraftToLocalStorage() {
  if (!cadState.current) return;
  try {
    localStorage.setItem(cadDraftStorageKey(cadState.current.id), JSON.stringify({
      name: cadState.current.name,
      sceneData: cadState.current.sceneData,
      savedAt: Date.now(),
    }));
  } catch (err) { /* storage unavailable/full - not load-bearing, safe to ignore */ }
}

// ---------- Layers ----------

function cadNextLayerColor(layerCount) {
  return CAD_LAYER_PALETTE[layerCount % CAD_LAYER_PALETTE.length];
}

function renderCadLayers() {
  const list = document.getElementById('cadLayerList');
  const scene = cadState.current.sceneData;
  list.innerHTML = scene.layers.map((l) => `
    <div class="cad-layer-row ${l.id === cadState.activeLayerId ? 'active' : ''}" data-layer="${l.id}">
      <input type="checkbox" class="cad-layer-visible" title="Visible" ${l.visible ? 'checked' : ''}>
      <input type="color" class="cad-layer-color" value="${l.color}" title="Layer colour">
      <input type="text" class="cad-layer-name" value="${escapeHtml(l.name)}" title="Layer name">
      <button type="button" class="cad-layer-lock" title="${l.locked ? 'Unlock layer' : 'Lock layer'}">${l.locked ? '🔒' : '🔓'}</button>
      <button type="button" class="cad-layer-delete" title="Delete layer" ${scene.layers.length <= 1 ? 'disabled' : ''}>✕</button>
    </div>
  `).join('');

  list.querySelectorAll('.cad-layer-row').forEach((row) => {
    const id = row.dataset.layer;
    const layer = scene.layers.find((l) => l.id === id);

    row.addEventListener('click', (e) => {
      if (e.target.closest('input, button')) return;
      cadState.activeLayerId = id;
      renderCadLayers();
    });
    row.querySelector('.cad-layer-visible').addEventListener('change', (e) => {
      layer.visible = e.target.checked;
      cadMarkDirty();
      cadRender();
    });
    row.querySelector('.cad-layer-color').addEventListener('input', (e) => {
      layer.color = e.target.value;
      cadMarkDirty();
      cadRender();
    });
    row.querySelector('.cad-layer-name').addEventListener('change', (e) => {
      const name = e.target.value.trim();
      if (!name) { e.target.value = layer.name; return; }
      layer.name = name;
      cadMarkDirty();
    });
    row.querySelector('.cad-layer-lock').addEventListener('click', () => {
      layer.locked = !layer.locked;
      cadMarkDirty();
      renderCadLayers();
    });
    const deleteBtn = row.querySelector('.cad-layer-delete');
    if (deleteBtn) {
      deleteBtn.addEventListener('click', () => {
        if (scene.layers.length <= 1) return;
        if (!confirm(`Delete layer "${layer.name}"? Anything drawn on it goes too.`)) return;
        scene.entities = scene.entities.filter((ent) => ent.layerId !== id);
        scene.layers = scene.layers.filter((l) => l.id !== id);
        if (cadState.activeLayerId === id) cadState.activeLayerId = scene.layers[0].id;
        renderCadLayers();
        cadMarkDirty();
        cadRender();
      });
    }
  });
}

document.getElementById('cadAddLayerBtn').addEventListener('click', () => {
  if (!cadState.current) return;
  const scene = cadState.current.sceneData;
  const id = cadGenId();
  scene.layers.push({
    id,
    name: `Layer ${scene.layers.length + 1}`,
    color: cadNextLayerColor(scene.layers.length),
    visible: true,
    locked: false,
  });
  cadState.activeLayerId = id;
  renderCadLayers();
  cadMarkDirty();
});

// ---------- Properties panel ----------

function cadCommitPropertyEdit(entity, beforeClone) {
  cadPushCommand({ type: 'edit', changes: [{ id: entity.id, before: beforeClone, after: cadCloneEntity(entity) }] });
  cadMarkDirty();
  cadRender();
}

function renderCadPropertiesPanel() {
  const panel = document.getElementById('cadPropertiesPanel');
  if (!cadState.current || !cadState.selection.length) {
    panel.innerHTML = `<p class="empty-state">Nothing selected.</p>`;
    return;
  }
  if (cadState.selection.length > 1) {
    panel.innerHTML = `<p class="empty-state">${cadState.selection.length} items selected.</p><button type="button" id="cadDeleteSelectionBtn" class="danger">Delete Selected</button>`;
    document.getElementById('cadDeleteSelectionBtn').addEventListener('click', cadDeleteSelection);
    return;
  }

  const ent = cadFindEntityById(cadState.selection[0]);
  if (!ent) {
    panel.innerHTML = `<p class="empty-state">Nothing selected.</p>`;
    return;
  }
  const scene = cadState.current.sceneData;
  const layerOptions = scene.layers.map((l) => `<option value="${l.id}" ${l.id === ent.layerId ? 'selected' : ''}>${escapeHtml(l.name)}</option>`).join('');
  const num = (label, key, value) => `<label class="cad-prop-field">${escapeHtml(label)}<input type="number" step="any" data-key="${key}" value="${value}"></label>`;
  let fields = '';
  if (ent.type === 'line') {
    fields = num('X1', 'x1', ent.x1) + num('Y1', 'y1', ent.y1) + num('X2', 'x2', ent.x2) + num('Y2', 'y2', ent.y2);
  } else if (ent.type === 'rectangle') {
    fields = num('X', 'x', ent.x) + num('Y', 'y', ent.y) + num('Width', 'width', ent.width) + num('Height', 'height', ent.height);
  } else if (ent.type === 'circle') {
    fields = num('Centre X', 'cx', ent.cx) + num('Centre Y', 'cy', ent.cy) + num('Radius', 'radius', ent.radius);
  } else if (ent.type === 'arc') {
    fields = num('Centre X', 'cx', ent.cx) + num('Centre Y', 'cy', ent.cy) + num('Radius', 'radius', ent.radius)
      + num('Start °', '__startDeg', (ent.startAngle * 180 / Math.PI).toFixed(1)) + num('End °', '__endDeg', (ent.endAngle * 180 / Math.PI).toFixed(1));
  } else if (ent.type === 'text') {
    fields = `<label class="cad-prop-field">Text<input type="text" data-key="content" value="${escapeHtml(ent.content)}"></label>` + num('Height', 'height', ent.height);
  } else if (ent.type === 'dimension') {
    fields = `<label class="cad-prop-field">Override text<input type="text" data-key="text" value="${escapeHtml(ent.text || '')}" placeholder="Auto"></label>` + num('Offset', 'offset', ent.offset || 0);
  } else if (ent.type === 'polyline') {
    fields = `<p class="empty-state">${ent.points.length}-point polyline. Drag to move, or delete and redraw to change its points.</p>`;
  }

  panel.innerHTML = `
    <label class="cad-prop-field">Layer<select id="cadPropLayerSelect">${layerOptions}</select></label>
    ${fields}
    <button type="button" id="cadDeleteSelectionBtn" class="danger">Delete</button>
  `;

  document.getElementById('cadPropLayerSelect').addEventListener('change', (e) => {
    const before = cadCloneEntity(ent);
    ent.layerId = e.target.value;
    cadCommitPropertyEdit(ent, before);
  });
  panel.querySelectorAll('input[data-key]').forEach((input) => {
    input.addEventListener('change', (e) => {
      const before = cadCloneEntity(ent);
      const key = e.target.dataset.key;
      const raw = e.target.value;
      if (key === 'content' || key === 'text') {
        ent[key] = raw;
      } else if (key === '__startDeg') {
        ent.startAngle = (parseFloat(raw) || 0) * Math.PI / 180;
      } else if (key === '__endDeg') {
        ent.endAngle = (parseFloat(raw) || 0) * Math.PI / 180;
      } else {
        ent[key] = parseFloat(raw) || 0;
      }
      cadCommitPropertyEdit(ent, before);
    });
  });
  document.getElementById('cadDeleteSelectionBtn').addEventListener('click', cadDeleteSelection);
}

// ---------- Tools (draw behaviour wired in a later phase - this just tracks the active one) ----------

function cadSetTool(tool) {
  cadState.tool = tool;
  cadDrawPoints = [];
  cadTypedLength = '';
  // Covers both invocation paths (toolbar click and a typed command alias, which also routes
  // through this function) with one line, rather than setting cadLastCommand separately in
  // each - so right-click/empty-Enter "repeat last command" works no matter how a tool was
  // last picked.
  if (isCadDrawTool(tool)) cadLastCommand = tool;
  document.querySelectorAll('.cad-tool-btn').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  const canvas = document.getElementById('cadCanvas');
  // The OS cursor is hidden everywhere except Pan - cadDrawCrosshair draws a full-canvas
  // crosshair through cadCursorPoint instead (AutoCAD convention), for Select too since this
  // tool draws no pickbox of its own to distinguish it from a draw tool visually.
  canvas.style.cursor = tool === 'pan' ? 'grab' : 'none';
  cadRender();
}

document.querySelectorAll('.cad-tool-btn').forEach((btn) => {
  btn.addEventListener('click', () => cadSetTool(btn.dataset.tool));
});

function isCadDrawTool(tool) {
  return ['line', 'polyline', 'rectangle', 'circle', 'arc', 'text', 'dimension'].includes(tool);
}

// AutoCAD command aliases, resolved from the typed command-line buffer (see the keydown
// listener below) - mirrors the real product's shorthand for the actions this editor actually
// supports (no copy/array/trim/etc., since there's no data-model support for those here).
const CAD_COMMAND_ALIASES = {
  L: 'line', LINE: 'line',
  PL: 'polyline', POLYLINE: 'polyline',
  REC: 'rectangle', RECTANGLE: 'rectangle',
  C: 'circle', CIRCLE: 'circle',
  A: 'arc', ARC: 'arc',
  T: 'text', TEXT: 'text',
  DIM: 'dimension', DLI: 'dimension', DIMENSION: 'dimension',
  E: 'erase', ERASE: 'erase',
  Z: 'zoom', ZOOM: 'zoom',
  U: 'undo', UNDO: 'undo',
  R: 'redo', REDO: 'redo',
};

function cadExecuteCommand(cmd) {
  if (isCadDrawTool(cmd)) cadSetTool(cmd);
  else if (cmd === 'erase') cadDeleteSelection();
  else if (cmd === 'zoom') cadZoomExtents();
  else if (cmd === 'undo') cadUndo();
  else if (cmd === 'redo') cadRedo();
}

function cadExecuteAliasedCommand(raw) {
  const cmd = CAD_COMMAND_ALIASES[raw];
  if (!cmd) { toast(`Unknown command: ${raw}`, 'error'); return; }
  cadLastCommand = cmd;
  cadExecuteCommand(cmd);
}

// AutoCAD status-bar convention: toggle pills instead of checkboxes, kept in sync whether
// toggled by a click here or by the F8/F9/F3 shortcuts in the keydown listener below -
// cadSetPillState is the one place that updates a pill's visual state either way.
function cadSetPillState(id, on) {
  const el = document.getElementById(id);
  el.classList.toggle('active', on);
  el.setAttribute('aria-pressed', String(on));
}

document.getElementById('cadGridSnapPill').addEventListener('click', () => {
  cadState.gridSnap = !cadState.gridSnap;
  cadSetPillState('cadGridSnapPill', cadState.gridSnap);
});
document.getElementById('cadObjectSnapPill').addEventListener('click', () => {
  cadState.objectSnap = !cadState.objectSnap;
  cadSetPillState('cadObjectSnapPill', cadState.objectSnap);
});
document.getElementById('cadOrthoPill').addEventListener('click', () => {
  cadState.ortho = !cadState.ortho;
  cadSetPillState('cadOrthoPill', cadState.ortho);
});
document.getElementById('cadPolarPill').addEventListener('click', () => {
  cadState.polar = !cadState.polar;
  cadSetPillState('cadPolarPill', cadState.polar);
});

// ---------- Undo/redo command stack ----------
// Commands store minimal diffs (an added/removed entity, or a before/after clone of just the
// entities that changed), not full-scene snapshots - a drawing can hold hundreds of entities,
// so re-cloning the whole scene into history on every edit would add up fast.

function cadCloneEntity(ent) {
  return JSON.parse(JSON.stringify(ent));
}

function cadPushCommand(cmd) {
  cadHistory.undo.push(cmd);
  cadHistory.redo = [];
}

function cadApplyCommand(cmd) {
  const scene = cadState.current.sceneData;
  if (cmd.type === 'add') {
    scene.entities.push(cmd.entity);
  } else if (cmd.type === 'delete') {
    const ids = new Set(cmd.entities.map((e) => e.id));
    scene.entities = scene.entities.filter((e) => !ids.has(e.id));
  } else if (cmd.type === 'edit') {
    for (const c of cmd.changes) {
      const idx = scene.entities.findIndex((e) => e.id === c.id);
      if (idx !== -1) scene.entities[idx] = cadCloneEntity(c.after);
    }
  }
}

function cadRevertCommand(cmd) {
  const scene = cadState.current.sceneData;
  if (cmd.type === 'add') {
    scene.entities = scene.entities.filter((e) => e.id !== cmd.entity.id);
  } else if (cmd.type === 'delete') {
    scene.entities.push(...cmd.entities.map(cadCloneEntity));
  } else if (cmd.type === 'edit') {
    for (const c of cmd.changes) {
      const idx = scene.entities.findIndex((e) => e.id === c.id);
      if (idx !== -1) scene.entities[idx] = cadCloneEntity(c.before);
    }
  }
}

function cadUndo() {
  const cmd = cadHistory.undo.pop();
  if (!cmd || !cadState.current) return;
  cadRevertCommand(cmd);
  cadHistory.redo.push(cmd);
  cadState.selection = [];
  renderCadPropertiesPanel();
  cadMarkDirty();
  cadRender();
}

function cadRedo() {
  const cmd = cadHistory.redo.pop();
  if (!cmd || !cadState.current) return;
  cadApplyCommand(cmd);
  cadHistory.undo.push(cmd);
  cadState.selection = [];
  renderCadPropertiesPanel();
  cadMarkDirty();
  cadRender();
}

document.getElementById('cadUndoBtn').addEventListener('click', cadUndo);
document.getElementById('cadRedoBtn').addEventListener('click', cadRedo);

function cadIsTypingInField() {
  const tag = document.activeElement && document.activeElement.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA';
}

document.addEventListener('keydown', (e) => {
  if (!cadState.current || document.getElementById('cadEditorView').hidden) return;
  if (cadIsTypingInField()) return;

  // Dynamic-input distance entry (AutoCAD convention): with an anchor point placed, typing
  // digits sets an exact distance along whatever direction the mouse is currently pointing,
  // in place of clicking a point by eye. Handled before everything else below so it can't be
  // shadowed by the Escape/Enter handling those tools also bind (e.g. polyline's Enter-to-
  // finish, which only fires once there's no pending typed value to commit instead).
  if (cadTypedLengthApplicable() && /^[0-9.]$/.test(e.key)) {
    e.preventDefault();
    cadTypedLength += e.key;
    cadRender();
    return;
  }
  if (cadTypedLength && e.key === 'Backspace') {
    e.preventDefault();
    cadTypedLength = cadTypedLength.slice(0, -1);
    cadRender();
    return;
  }
  if (cadTypedLength && e.key === 'Enter') {
    e.preventDefault();
    cadCommitTypedLength();
    return;
  }
  if (cadTypedLength && e.key === 'Escape') {
    e.preventDefault();
    cadTypedLength = '';
    cadRender();
    return;
  }

  // AutoCAD-style command line: only while idle (no anchor point placed), so this can never
  // contend with the digit-entry block above for the same keystroke - cadTypedLengthApplicable
  // already requires cadDrawPoints.length > 0, the exact opposite of this block's guard.
  if (cadDrawPoints.length === 0) {
    const buffer = document.getElementById('cadCommandLineBuffer');
    if (/^[A-Za-z]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      cadCommandBuffer += e.key.toUpperCase();
      buffer.textContent = cadCommandBuffer;
      return;
    }
    if (cadCommandBuffer && e.key === 'Backspace') {
      e.preventDefault();
      cadCommandBuffer = cadCommandBuffer.slice(0, -1);
      buffer.textContent = cadCommandBuffer;
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (cadCommandBuffer) cadExecuteAliasedCommand(cadCommandBuffer);
      else if (cadLastCommand) cadExecuteCommand(cadLastCommand);
      cadCommandBuffer = '';
      buffer.textContent = '';
      return;
    }
    if (cadCommandBuffer && e.key === 'Escape') {
      e.preventDefault();
      cadCommandBuffer = '';
      buffer.textContent = '';
      return;
    }
  }

  if (e.key === ' ' && !cadState.spaceDown) {
    cadState.spaceDown = true;
    const canvas = document.getElementById('cadCanvas');
    if (cadState.tool !== 'pan') canvas.style.cursor = 'grab';
  } else if (e.key === 'Escape') {
    // Esc cancels whatever's in progress first (matches AutoCAD convention); only drops
    // back to the Select tool once there's nothing left to cancel.
    if (cadDrawPoints.length) {
      cadDrawPoints = [];
      cadRender();
    } else {
      cadSetTool('select');
    }
  } else if (e.key === 'Enter' && cadState.tool === 'polyline' && cadDrawPoints.length >= 2) {
    cadCommitPolyline();
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && cadState.selection.length) {
    e.preventDefault();
    cadDeleteSelection();
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    cadUndo();
  } else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
    e.preventDefault();
    cadRedo();
  } else if (e.key === 'F8') {
    e.preventDefault();
    cadState.ortho = !cadState.ortho;
    cadSetPillState('cadOrthoPill', cadState.ortho);
  } else if (e.key === 'F9') {
    e.preventDefault();
    cadState.gridSnap = !cadState.gridSnap;
    cadSetPillState('cadGridSnapPill', cadState.gridSnap);
  } else if (e.key === 'F3') {
    e.preventDefault();
    cadState.objectSnap = !cadState.objectSnap;
    cadSetPillState('cadObjectSnapPill', cadState.objectSnap);
  }
});
document.addEventListener('keyup', (e) => {
  if (e.key === ' ') {
    cadState.spaceDown = false;
    const canvas = document.getElementById('cadCanvas');
    if (canvas && cadState.tool !== 'pan') canvas.style.cursor = cadState.tool === 'select' ? 'default' : 'crosshair';
  }
});

// ---------- World <-> screen transform ----------
// World space: real drawing units (mm), y-up (standard drafting convention). Screen space:
// canvas CSS pixels, y-down. Pan/zoom is purely a view concern - never persisted.

function cadWorldToScreen(x, y) {
  const { panX, panY, zoom } = cadState.view;
  return { x: panX + x * zoom, y: panY - y * zoom };
}

function cadScreenToWorld(x, y) {
  const { panX, panY, zoom } = cadState.view;
  return { x: (x - panX) / zoom, y: (panY - y) / zoom };
}

// ---------- Canvas sizing + render loop ----------
// Redraw-on-change, not a continuous rAF loop - nothing here animates on its own.

function resizeCadCanvas() {
  const canvas = document.getElementById('cadCanvas');
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  cadRender();
}

window.addEventListener('resize', () => {
  if (cadState.current && !document.getElementById('cadEditorView').hidden) resizeCadCanvas();
});

// "Nice" grid spacing (1/2/5 sequence) so on-screen spacing stays readable at any zoom.
function cadNiceGridSpacing(zoom) {
  const targetPx = 60;
  const rawWorld = targetPx / zoom;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawWorld)));
  const steps = [1, 2, 5, 10];
  let best = magnitude * 10;
  for (const step of steps) {
    const candidate = magnitude * step;
    if (candidate >= rawWorld) { best = candidate; break; }
  }
  return best;
}

function cadDrawGrid(ctx, rect) {
  const { zoom } = cadState.view;
  const spacing = cadNiceGridSpacing(zoom);
  const topLeft = cadScreenToWorld(0, 0);
  const bottomRight = cadScreenToWorld(rect.width, rect.height);
  const startX = Math.floor(topLeft.x / spacing) * spacing;
  const endX = Math.ceil(bottomRight.x / spacing) * spacing;
  const startY = Math.floor(bottomRight.y / spacing) * spacing;
  const endY = Math.ceil(topLeft.y / spacing) * spacing;

  ctx.save();
  ctx.strokeStyle = CAD_CANVAS_THEME.grid;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = startX; x <= endX; x += spacing) {
    const s = cadWorldToScreen(x, 0);
    ctx.moveTo(s.x + 0.5, 0);
    ctx.lineTo(s.x + 0.5, rect.height);
  }
  for (let y = startY; y <= endY; y += spacing) {
    const s = cadWorldToScreen(0, y);
    ctx.moveTo(0, s.y + 0.5);
    ctx.lineTo(rect.width, s.y + 0.5);
  }
  ctx.stroke();

  // Origin cross, so there's always a fixed reference point to orient by.
  const origin = cadWorldToScreen(0, 0);
  ctx.strokeStyle = CAD_CANVAS_THEME.originCross;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(origin.x - 10, origin.y);
  ctx.lineTo(origin.x + 10, origin.y);
  ctx.moveTo(origin.x, origin.y - 10);
  ctx.lineTo(origin.x, origin.y + 10);
  ctx.stroke();
  ctx.restore();
}

function cadRender() {
  const canvas = document.getElementById('cadCanvas');
  if (!canvas || !cadState.current) return;
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  ctx.clearRect(0, 0, rect.width, rect.height);
  ctx.fillStyle = CAD_CANVAS_THEME.bg;
  ctx.fillRect(0, 0, rect.width, rect.height);
  cadDrawGrid(ctx, rect);
  cadDrawEntities(ctx);
  cadDrawSelectionHighlight(ctx);
  cadDrawGrips(ctx);
  cadDrawTrackingGuides(ctx);
  cadDrawToolPreview(ctx);
  cadDrawSnapMarker(ctx);
  cadDrawMarquee(ctx);
  cadDrawCrosshair(ctx, rect);
}

// Full-canvas crosshair through the current cursor point (AutoCAD convention) - drawn last so
// it's always on top. The OS cursor is set to 'none' everywhere except Pan (see cadSetTool/
// restCursor) specifically so this is the only cursor indicator visible over the canvas.
function cadDrawCrosshair(ctx, rect) {
  if (!cadCursorPoint || cadState.tool === 'pan' || cadState.spaceDown || cadState.panDrag) return;
  const s = cadWorldToScreen(cadCursorPoint.x, cadCursorPoint.y);
  ctx.save();
  ctx.strokeStyle = CAD_CANVAS_THEME.crosshair;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(s.x + 0.5, 0);
  ctx.lineTo(s.x + 0.5, rect.height);
  ctx.moveTo(0, s.y + 0.5);
  ctx.lineTo(rect.width, s.y + 0.5);
  ctx.stroke();
  ctx.restore();
}

function cadDrawEntities(ctx) {
  const scene = cadState.current.sceneData;
  const layerById = new Map(scene.layers.map((l) => [l.id, l]));
  for (const ent of scene.entities) {
    const layer = layerById.get(ent.layerId);
    if (!layer || !layer.visible) continue;
    cadDrawEntity(ctx, ent, layer.color);
  }
}

function cadDrawSelectionHighlight(ctx) {
  if (!cadState.selection.length || !cadState.current) return;
  const scene = cadState.current.sceneData;
  for (const id of cadState.selection) {
    const ent = scene.entities.find((e) => e.id === id);
    if (ent) cadDrawEntity(ctx, ent, CAD_CANVAS_THEME.selection, 3);
  }
}

function cadDrawMarquee(ctx) {
  if (!cadMarquee) return;
  const x = Math.min(cadMarquee.x1, cadMarquee.x2), y = Math.min(cadMarquee.y1, cadMarquee.y2);
  const w = Math.abs(cadMarquee.x2 - cadMarquee.x1), h = Math.abs(cadMarquee.y2 - cadMarquee.y1);
  ctx.save();
  ctx.strokeStyle = CAD_CANVAS_THEME.marqueeStroke;
  ctx.fillStyle = CAD_CANVAS_THEME.marqueeFill;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 3]);
  ctx.fillRect(x, y, w, h);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineDash([]);
  ctx.restore();
}

function cadDrawEntity(ctx, ent, color, lineWidth) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lineWidth || 1.5;
  if (ent.type === 'line') {
    const a = cadWorldToScreen(ent.x1, ent.y1);
    const b = cadWorldToScreen(ent.x2, ent.y2);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  } else if (ent.type === 'polyline') {
    if (ent.points.length) {
      ctx.beginPath();
      ent.points.forEach((p, i) => {
        const s = cadWorldToScreen(p.x, p.y);
        if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
      });
      if (ent.closed) ctx.closePath();
      ctx.stroke();
    }
  } else if (ent.type === 'rectangle') {
    const a = cadWorldToScreen(ent.x, ent.y + ent.height);
    const b = cadWorldToScreen(ent.x + ent.width, ent.y);
    ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
  } else if (ent.type === 'circle') {
    const c = cadWorldToScreen(ent.cx, ent.cy);
    ctx.beginPath();
    ctx.arc(c.x, c.y, ent.radius * cadState.view.zoom, 0, Math.PI * 2);
    ctx.stroke();
  } else if (ent.type === 'arc') {
    const c = cadWorldToScreen(ent.cx, ent.cy);
    ctx.beginPath();
    // World is y-up, canvas arc() is y-down, so angles flip sign here.
    ctx.arc(c.x, c.y, ent.radius * cadState.view.zoom, -ent.startAngle, -ent.endAngle, true);
    ctx.stroke();
  } else if (ent.type === 'text') {
    const p = cadWorldToScreen(ent.x, ent.y);
    ctx.font = `${Math.max(8, ent.height * cadState.view.zoom)}px "Segoe UI", sans-serif`;
    ctx.fillText(ent.content, p.x, p.y);
  } else if (ent.type === 'dimension') {
    cadDrawDimension(ctx, ent, color);
  }
  ctx.restore();
}

function cadDrawDimension(ctx, ent, color) {
  const dx = ent.x2 - ent.x1;
  const dy = ent.y2 - ent.y1;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len; // unit normal, for the offset extension lines
  const ny = dx / len;
  const off = ent.offset || 0;
  const p1 = { x: ent.x1 + nx * off, y: ent.y1 + ny * off };
  const p2 = { x: ent.x2 + nx * off, y: ent.y2 + ny * off };
  const s1 = cadWorldToScreen(ent.x1, ent.y1);
  const sp1 = cadWorldToScreen(p1.x, p1.y);
  const s2 = cadWorldToScreen(ent.x2, ent.y2);
  const sp2 = cadWorldToScreen(p2.x, p2.y);

  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(s1.x, s1.y); ctx.lineTo(sp1.x, sp1.y);
  ctx.moveTo(s2.x, s2.y); ctx.lineTo(sp2.x, sp2.y);
  ctx.moveTo(sp1.x, sp1.y); ctx.lineTo(sp2.x, sp2.y);
  ctx.stroke();

  const scene = cadState.current.sceneData;
  const worldLen = Math.hypot(ent.x2 - ent.x1, ent.y2 - ent.y1);
  const text = ent.text || cadFormatDimensionLength(worldLen, scene.units);
  const mid = { x: (sp1.x + sp2.x) / 2, y: (sp1.y + sp2.y) / 2 };
  ctx.font = '12px "Segoe UI", sans-serif';
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillText(text, mid.x, mid.y - 4);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

function cadFormatDimensionLength(worldLen, units) {
  if (units === 'm') return `${(worldLen / 1000).toFixed(2)}m`;
  if (units === 'ft') return `${(worldLen / 304.8).toFixed(2)}ft`;
  if (units === 'in') return `${(worldLen / 25.4).toFixed(1)}in`;
  return `${Math.round(worldLen)}mm`;
}

// ---------- Snap engine ----------
// Two layers, object snap takes priority when both are in range (matches AutoCAD's running
// osnap behaviour): grid snap (nearest grid intersection) and object snap (endpoints,
// midpoints, centers, quadrants of nearby entities).

const CAD_SNAP_PIXEL_RADIUS = 10;

// Candidate points to snap to, computed fresh each cursor move - fine at drawing sizes this
// tool is meant for (a floor plan is hundreds, not tens of thousands, of entities).
function cadCollectSnapCandidates() {
  const scene = cadState.current.sceneData;
  const layerById = new Map(scene.layers.map((l) => [l.id, l]));
  const pts = [];
  for (const ent of scene.entities) {
    const layer = layerById.get(ent.layerId);
    if (!layer || !layer.visible) continue;
    if (ent.type === 'line') {
      pts.push({ x: ent.x1, y: ent.y1, type: 'endpoint' });
      pts.push({ x: ent.x2, y: ent.y2, type: 'endpoint' });
      pts.push({ x: (ent.x1 + ent.x2) / 2, y: (ent.y1 + ent.y2) / 2, type: 'midpoint' });
    } else if (ent.type === 'polyline') {
      ent.points.forEach((p, i) => {
        pts.push({ x: p.x, y: p.y, type: 'endpoint' });
        const next = ent.points[i + 1];
        if (next) pts.push({ x: (p.x + next.x) / 2, y: (p.y + next.y) / 2, type: 'midpoint' });
      });
    } else if (ent.type === 'rectangle') {
      const corners = [
        { x: ent.x, y: ent.y }, { x: ent.x + ent.width, y: ent.y },
        { x: ent.x + ent.width, y: ent.y + ent.height }, { x: ent.x, y: ent.y + ent.height },
      ];
      corners.forEach((c) => pts.push({ x: c.x, y: c.y, type: 'endpoint' }));
      for (let i = 0; i < 4; i++) {
        const a = corners[i], b = corners[(i + 1) % 4];
        pts.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, type: 'midpoint' });
      }
    } else if (ent.type === 'circle') {
      pts.push({ x: ent.cx, y: ent.cy, type: 'center' });
      pts.push({ x: ent.cx + ent.radius, y: ent.cy, type: 'quadrant' });
      pts.push({ x: ent.cx - ent.radius, y: ent.cy, type: 'quadrant' });
      pts.push({ x: ent.cx, y: ent.cy + ent.radius, type: 'quadrant' });
      pts.push({ x: ent.cx, y: ent.cy - ent.radius, type: 'quadrant' });
    } else if (ent.type === 'arc') {
      pts.push({ x: ent.cx, y: ent.cy, type: 'center' });
      pts.push({ x: ent.cx + ent.radius * Math.cos(ent.startAngle), y: ent.cy + ent.radius * Math.sin(ent.startAngle), type: 'endpoint' });
      pts.push({ x: ent.cx + ent.radius * Math.cos(ent.endAngle), y: ent.cy + ent.radius * Math.sin(ent.endAngle), type: 'endpoint' });
    } else if (ent.type === 'text') {
      pts.push({ x: ent.x, y: ent.y, type: 'endpoint' });
    }
  }
  return pts;
}

function cadFindObjectSnap(screenX, screenY) {
  if (!cadState.objectSnap) return null;
  let best = null;
  let bestDist = CAD_SNAP_PIXEL_RADIUS;
  for (const c of cadCollectSnapCandidates()) {
    const s = cadWorldToScreen(c.x, c.y);
    const d = Math.hypot(s.x - screenX, s.y - screenY);
    if (d < bestDist) { bestDist = d; best = c; }
  }
  return best;
}

// Ortho mode (AutoCAD F8): while chaining points for line/polyline/dimension, locks the
// next point to a horizontal or vertical line through the last placed point, so dragging
// the mouse freely still produces a dead-straight segment instead of whatever angle the
// hand happens to move at. Independent of grid snap - either can be on, off, or both.
function cadOrthoAnchor() {
  if (!cadDrawPoints.length) return null;
  if (cadState.tool === 'line' || cadState.tool === 'polyline') return cadDrawPoints[cadDrawPoints.length - 1];
  if (cadState.tool === 'dimension' && cadDrawPoints.length === 1) return cadDrawPoints[0];
  return null;
}

// Alignment/object-snap tracking (AutoCAD's OTRACK): while drawing, if the cursor comes level
// - horizontally or vertically - with an existing snap point (or an earlier vertex of the
// polyline being drawn right now), pull it exactly onto that line and show a dashed guide
// through it, the same way Illustrator/Figma "smart guides" or SketchUp's inference lines
// work. Rides on the Object Snap toggle, same as AutoCAD ties OTRACK to OSNAP being on.
const CAD_TRACK_PIXEL_RADIUS = 6;

function cadCollectTrackingCandidates() {
  const pts = cadCollectSnapCandidates();
  // Earlier vertices of the polyline/line chain in progress - excludes the last one, which
  // is the ortho anchor and already handled below.
  for (let i = 0; i < cadDrawPoints.length - 1; i++) {
    pts.push({ x: cadDrawPoints[i].x, y: cadDrawPoints[i].y, type: 'endpoint' });
  }
  return pts;
}

function cadFindAlignmentGuides(screenX, screenY) {
  if (!cadState.objectSnap) return { x: null, y: null };
  let bestX = null, bestY = null;
  for (const c of cadCollectTrackingCandidates()) {
    const s = cadWorldToScreen(c.x, c.y);
    const dx = Math.abs(s.x - screenX);
    const dy = Math.abs(s.y - screenY);
    if (dx <= CAD_TRACK_PIXEL_RADIUS && (!bestX || dx < bestX.dist)) bestX = { axis: 'x', value: c.x, from: c, dist: dx };
    if (dy <= CAD_TRACK_PIXEL_RADIUS && (!bestY || dy < bestY.dist)) bestY = { axis: 'y', value: c.y, from: c, dist: dy };
  }
  return { x: bestX, y: bestY };
}

function cadComputeCursorPoint(screenX, screenY) {
  const objSnap = cadFindObjectSnap(screenX, screenY);
  if (objSnap) return { x: objSnap.x, y: objSnap.y, snapType: objSnap.type, guides: [] };
  let world = cadScreenToWorld(screenX, screenY);

  const guides = [];
  if (isCadDrawTool(cadState.tool)) {
    const track = cadFindAlignmentGuides(screenX, screenY);
    if (track.x) { world = { x: track.x.value, y: world.y }; guides.push(track.x); }
    if (track.y) { world = { x: world.x, y: track.y.value }; guides.push(track.y); }
  }
  const trackedAxes = new Set(guides.map((g) => g.axis));

  const anchor = cadState.ortho ? cadOrthoAnchor() : null;
  let lockedAxis = null; // axis held exactly at the anchor's coordinate, if ortho is constraining
  let polarLocked = false; // true once polar tracking has pinned the cursor to a 45deg increment
  if (anchor && !(trackedAxes.has('x') && trackedAxes.has('y'))) {
    if (trackedAxes.has('x')) {
      world = { x: world.x, y: anchor.y }; lockedAxis = 'y';
    } else if (trackedAxes.has('y')) {
      world = { x: anchor.x, y: world.y }; lockedAxis = 'x';
    } else {
      const dx = world.x - anchor.x, dy = world.y - anchor.y;
      if (Math.abs(dx) >= Math.abs(dy)) { world = { x: world.x, y: anchor.y }; lockedAxis = 'y'; }
      else { world = { x: anchor.x, y: world.y }; lockedAxis = 'x'; }
    }
  } else if (!cadState.ortho && cadState.polar && !(trackedAxes.has('x') && trackedAxes.has('y'))) {
    // Polar tracking (AutoCAD convention): snaps the angle from the last anchor to the
    // nearest 45deg increment, rather than ortho's horizontal/vertical-only lock - mutually
    // exclusive with ortho (only engages when ortho is off), reusing the same cadOrthoAnchor
    // "what's the anchor for angle-relative logic" lookup rather than a second one.
    const polarAnchor = cadOrthoAnchor();
    if (polarAnchor) {
      const rawAngle = Math.atan2(world.y - polarAnchor.y, world.x - polarAnchor.x);
      const step = Math.PI / 4;
      const snappedAngle = Math.round(rawAngle / step) * step;
      const dist = Math.hypot(world.x - polarAnchor.x, world.y - polarAnchor.y);
      world = { x: polarAnchor.x + Math.cos(snappedAngle) * dist, y: polarAnchor.y + Math.sin(snappedAngle) * dist };
      polarLocked = true;
    }
  }
  if (lockedAxis) trackedAxes.add(lockedAxis);

  const snapType = guides.length ? 'track' : (lockedAxis ? 'ortho' : (polarLocked ? 'polar' : null));
  if (cadState.gridSnap) {
    const spacing = cadNiceGridSpacing(cadState.view.zoom);
    // Only round axes that aren't already pinned exactly by tracking/ortho/polar - rounding
    // those too could nudge them off the point/angle they're aligned to.
    const x = (trackedAxes.has('x') || polarLocked) ? world.x : Math.round(world.x / spacing) * spacing;
    const y = (trackedAxes.has('y') || polarLocked) ? world.y : Math.round(world.y / spacing) * spacing;
    return { x, y, snapType: snapType || 'grid', guides };
  }
  return { x: world.x, y: world.y, snapType, guides };
}

function cadDrawSnapMarker(ctx) {
  if (!cadCursorPoint || !cadCursorPoint.snapType || !isCadDrawTool(cadState.tool)) return;
  const s = cadWorldToScreen(cadCursorPoint.x, cadCursorPoint.y);
  const type = cadCursorPoint.snapType;
  ctx.save();
  if (type === 'grid') {
    ctx.fillStyle = CAD_CANVAS_THEME.snapGrid;
    ctx.beginPath();
    ctx.arc(s.x, s.y, 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }
  if (type === 'ortho' || type === 'polar') {
    ctx.strokeStyle = CAD_CANVAS_THEME.snapOrtho;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(s.x - 6, s.y); ctx.lineTo(s.x + 6, s.y);
    ctx.moveTo(s.x, s.y - 6); ctx.lineTo(s.x, s.y + 6);
    ctx.stroke();
    ctx.restore();
    return;
  }
  if (type === 'track') {
    ctx.strokeStyle = CAD_CANVAS_THEME.snapTrack;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(s.x - 6, s.y - 6); ctx.lineTo(s.x + 6, s.y + 6);
    ctx.moveTo(s.x - 6, s.y + 6); ctx.lineTo(s.x + 6, s.y - 6);
    ctx.stroke();
    ctx.restore();
    return;
  }
  ctx.strokeStyle = CAD_CANVAS_THEME.snapTrack;
  ctx.lineWidth = 1.5;
  const sz = 6;
  if (type === 'endpoint') {
    ctx.strokeRect(s.x - sz, s.y - sz, sz * 2, sz * 2);
  } else if (type === 'midpoint') {
    ctx.beginPath();
    ctx.moveTo(s.x, s.y - sz); ctx.lineTo(s.x + sz, s.y + sz); ctx.lineTo(s.x - sz, s.y + sz); ctx.closePath();
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(s.x, s.y, sz, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

// Full-canvas dashed lines through whatever point(s) the cursor is currently tracking-aligned
// with, plus a small dot at the source point - so it's obvious *what* it lined up with, not
// just that it did.
function cadDrawTrackingGuides(ctx) {
  if (!cadCursorPoint || !cadCursorPoint.guides || !cadCursorPoint.guides.length || !isCadDrawTool(cadState.tool)) return;
  const canvas = document.getElementById('cadCanvas');
  const rect = canvas.getBoundingClientRect();
  ctx.save();
  ctx.strokeStyle = CAD_CANVAS_THEME.snapTrack;
  ctx.lineWidth = 1;
  ctx.setLineDash([6, 4]);
  for (const g of cadCursorPoint.guides) {
    ctx.beginPath();
    if (g.axis === 'x') {
      const sx = cadWorldToScreen(g.value, 0).x;
      ctx.moveTo(sx + 0.5, 0);
      ctx.lineTo(sx + 0.5, rect.height);
    } else {
      const sy = cadWorldToScreen(0, g.value).y;
      ctx.moveTo(0, sy + 0.5);
      ctx.lineTo(rect.width, sy + 0.5);
    }
    ctx.stroke();
    const s = cadWorldToScreen(g.from.x, g.from.y);
    ctx.beginPath();
    ctx.arc(s.x, s.y, 3, 0, Math.PI * 2);
    ctx.fillStyle = CAD_CANVAS_THEME.snapTrack;
    ctx.fill();
  }
  ctx.setLineDash([]);
  ctx.restore();
}

// ---------- Draw tools ----------
// Each tool is a small click-state-machine: cadDrawPoints accumulates clicked (snapped)
// points until there are enough to commit an entity, then clears (or, for line, chains
// into the next segment - matches AutoCAD's LINE command).

function cadActiveLayerIdOrDefault() {
  const scene = cadState.current.sceneData;
  if (cadState.activeLayerId && scene.layers.some((l) => l.id === cadState.activeLayerId)) return cadState.activeLayerId;
  return scene.layers[0].id;
}

function cadAddEntity(entity) {
  cadState.current.sceneData.entities.push(entity);
  cadPushCommand({ type: 'add', entity: cadCloneEntity(entity) });
  cadMarkDirty();
  cadRender();
}

function cadFindEntityById(id) {
  return cadState.current.sceneData.entities.find((e) => e.id === id);
}

function cadDeleteSelection() {
  if (!cadState.selection.length || !cadState.current) return;
  const scene = cadState.current.sceneData;
  const ids = new Set(cadState.selection);
  const deleted = scene.entities.filter((e) => ids.has(e.id));
  if (!deleted.length) return;
  scene.entities = scene.entities.filter((e) => !ids.has(e.id));
  cadPushCommand({ type: 'delete', entities: deleted.map(cadCloneEntity) });
  cadState.selection = [];
  renderCadPropertiesPanel();
  cadMarkDirty();
  cadRender();
}

function cadHandleDrawClick(pt) {
  if (!pt) return;
  cadTypedLength = ''; // an actual click always takes precedence over a half-typed distance
  const scene = cadState.current.sceneData;
  const layer = scene.layers.find((l) => l.id === cadActiveLayerIdOrDefault());
  if (layer && layer.locked) { toast('The active layer is locked - unlock it or pick another layer first.', 'error'); return; }
  const tool = cadState.tool;
  if (tool === 'line') cadHandleLineClick(pt);
  else if (tool === 'polyline') cadHandlePolylineClick(pt);
  else if (tool === 'rectangle') cadHandleRectangleClick(pt);
  else if (tool === 'circle') cadHandleCircleClick(pt);
  else if (tool === 'arc') cadHandleArcClick(pt);
  else if (tool === 'text') cadHandleTextClick(pt);
  else if (tool === 'dimension') cadHandleDimensionClick(pt);
}

// ---------- Dynamic-input distance entry ----------
// Applies to any tool where the next click is "some distance from the last anchor point"
// (a straight line/segment, or a radius) - not rectangle, where a single typed number would
// be ambiguous between width and height.
function cadTypedLengthApplicable() {
  if (!cadDrawPoints.length) return false;
  const tool = cadState.tool;
  if (tool === 'line' || tool === 'polyline') return true;
  if ((tool === 'circle' || tool === 'arc') && cadDrawPoints.length === 1) return true;
  if (tool === 'dimension' && cadDrawPoints.length === 1) return true;
  return false;
}

function cadUnitSuffix(units) {
  if (units === 'm') return 'm';
  if (units === 'ft') return 'ft';
  if (units === 'in') return 'in';
  return 'mm';
}

// Status-bar coordinate readout (AutoCAD convention) - same per-axis unit conversion as
// cadFormatDimensionLength, but signed (a coordinate, not a distance) and applied to both x/y.
function cadFormatCoordReadout(pt) {
  if (!pt || !cadState.current) return '';
  const units = cadState.current.sceneData.units;
  const toDisplay = (v) => {
    if (units === 'm') return (v / 1000).toFixed(2);
    if (units === 'ft') return (v / 304.8).toFixed(2);
    if (units === 'in') return (v / 25.4).toFixed(1);
    return Math.round(v);
  };
  return `${toDisplay(pt.x)}, ${toDisplay(pt.y)} ${cadUnitSuffix(units)}`;
}

// Inverse of cadFormatDimensionLength - entities are always stored in mm regardless of the
// scene's display unit, so a typed value in "current display unit" has to be converted up
// front before it's usable as world-space geometry.
function cadParseTypedLength(str, units) {
  const n = parseFloat(str);
  if (!isFinite(n) || n <= 0) return null;
  if (units === 'm') return n * 1000;
  if (units === 'ft') return n * 304.8;
  if (units === 'in') return n * 25.4;
  return n;
}

// The point at the typed distance from the current anchor, along whatever direction the
// mouse is currently pointing - direction comes from the mouse, magnitude from the keyboard.
function cadTypedLengthPoint() {
  if (!cadTypedLength || !cadState.current || !cadDrawPoints.length) return null;
  const len = cadParseTypedLength(cadTypedLength, cadState.current.sceneData.units);
  if (len === null) return null;
  const anchor = cadDrawPoints[cadDrawPoints.length - 1];
  const cursor = cadCursorPoint || anchor;
  let dx = cursor.x - anchor.x, dy = cursor.y - anchor.y;
  const mag = Math.hypot(dx, dy);
  if (mag < 1e-9) { dx = 1; dy = 0; } else { dx /= mag; dy /= mag; }
  return { x: anchor.x + dx * len, y: anchor.y + dy * len, snapType: null };
}

// What the tool preview and measurement label should actually draw to - the typed-distance
// point while one's being entered, otherwise the real (snapped/tracked/ortho'd) cursor point.
function cadEffectiveCursorPoint() {
  return cadTypedLengthPoint() || cadCursorPoint;
}

function cadCommitTypedLength() {
  const pt = cadTypedLengthPoint();
  cadTypedLength = '';
  if (pt) cadHandleDrawClick(pt);
  else cadRender();
}

function cadHandleLineClick(pt) {
  cadDrawPoints.push(pt);
  if (cadDrawPoints.length === 2) {
    const [a, b] = cadDrawPoints;
    cadAddEntity({ id: cadGenId(), type: 'line', layerId: cadActiveLayerIdOrDefault(), x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    cadDrawPoints = [b]; // chain into the next segment, Esc ends the chain
  }
  cadRender();
}

function cadHandlePolylineClick(pt) {
  cadDrawPoints.push(pt);
  cadRender();
}

function cadCommitPolyline() {
  if (cadDrawPoints.length >= 2) {
    cadAddEntity({ id: cadGenId(), type: 'polyline', layerId: cadActiveLayerIdOrDefault(), points: cadDrawPoints.map((p) => ({ x: p.x, y: p.y })), closed: false });
  }
  cadDrawPoints = [];
  cadRender();
}

function cadHandleRectangleClick(pt) {
  cadDrawPoints.push(pt);
  if (cadDrawPoints.length === 2) {
    const [a, b] = cadDrawPoints;
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    const width = Math.abs(b.x - a.x), height = Math.abs(b.y - a.y);
    if (width > 0 && height > 0) {
      cadAddEntity({ id: cadGenId(), type: 'rectangle', layerId: cadActiveLayerIdOrDefault(), x, y, width, height, rotation: 0 });
    }
    cadDrawPoints = [];
  }
  cadRender();
}

function cadHandleCircleClick(pt) {
  cadDrawPoints.push(pt);
  if (cadDrawPoints.length === 2) {
    const [c, r] = cadDrawPoints;
    const radius = Math.hypot(r.x - c.x, r.y - c.y);
    if (radius > 0) cadAddEntity({ id: cadGenId(), type: 'circle', layerId: cadActiveLayerIdOrDefault(), cx: c.x, cy: c.y, radius });
    cadDrawPoints = [];
  }
  cadRender();
}

function cadHandleArcClick(pt) {
  cadDrawPoints.push(pt);
  if (cadDrawPoints.length === 3) {
    const [c, s, e] = cadDrawPoints;
    const radius = Math.hypot(s.x - c.x, s.y - c.y);
    // Always CCW from start to end angle in world space, matching DXF's ARC convention -
    // see cadDrawEntity's arc branch for how that's rendered back through the y-flip.
    const startAngle = Math.atan2(s.y - c.y, s.x - c.x);
    const endAngle = Math.atan2(e.y - c.y, e.x - c.x);
    if (radius > 0) cadAddEntity({ id: cadGenId(), type: 'arc', layerId: cadActiveLayerIdOrDefault(), cx: c.x, cy: c.y, radius, startAngle, endAngle });
    cadDrawPoints = [];
  }
  cadRender();
}

function cadHandleTextClick(pt) {
  const content = window.prompt('Text:', '');
  cadDrawPoints = [];
  if (content === null || !content.trim()) return;
  cadAddEntity({ id: cadGenId(), type: 'text', layerId: cadActiveLayerIdOrDefault(), x: pt.x, y: pt.y, content: content.trim(), height: 150, rotation: 0 });
}

function cadHandleDimensionClick(pt) {
  cadDrawPoints.push(pt);
  if (cadDrawPoints.length === 3) {
    const [p1, p2, p3] = cadDrawPoints;
    const dx = p2.x - p1.x, dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len, ny = dx / len;
    const offset = (p3.x - p1.x) * nx + (p3.y - p1.y) * ny; // signed distance of p3 from the line
    cadAddEntity({ id: cadGenId(), type: 'dimension', layerId: cadActiveLayerIdOrDefault(), kind: 'linear', x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, offset, text: null });
    cadDrawPoints = [];
  }
  cadRender();
}

// Dynamic input, AutoCAD-style: a small live readout of length/angle (or width x height,
// or radius) next to the cursor while a draw tool has at least one point placed, so you can
// see the size you're drawing to before committing the click.
function cadComputeToolMeasurementText(scene) {
  const tool = cadState.tool;
  if (cadTypedLength && cadTypedLengthApplicable()) return `${cadTypedLength}${cadUnitSuffix(scene.units)}_`;
  const cp = cadCursorPoint;
  if (!cp || !cadDrawPoints.length) return null;
  const fmt = (len) => cadFormatDimensionLength(len, scene.units);
  const deg = (rad) => (((rad * 180 / Math.PI) % 360) + 360) % 360;

  if (tool === 'line' || tool === 'polyline' || (tool === 'dimension' && cadDrawPoints.length === 1)) {
    const last = cadDrawPoints[cadDrawPoints.length - 1];
    const dx = cp.x - last.x, dy = cp.y - last.y;
    return `${fmt(Math.hypot(dx, dy))}  ∠${deg(Math.atan2(dy, dx)).toFixed(1)}°`;
  }
  if (tool === 'rectangle' && cadDrawPoints.length === 1) {
    const a = cadDrawPoints[0];
    return `${fmt(Math.abs(cp.x - a.x))} × ${fmt(Math.abs(cp.y - a.y))}`;
  }
  if (tool === 'circle' && cadDrawPoints.length === 1) {
    const c = cadDrawPoints[0];
    return `R ${fmt(Math.hypot(cp.x - c.x, cp.y - c.y))}`;
  }
  if (tool === 'arc' && cadDrawPoints.length === 1) {
    const c = cadDrawPoints[0];
    return `R ${fmt(Math.hypot(cp.x - c.x, cp.y - c.y))}`;
  }
  if (tool === 'arc' && cadDrawPoints.length === 2) {
    const [c, sp] = cadDrawPoints;
    const r = Math.hypot(sp.x - c.x, sp.y - c.y);
    const startAngle = Math.atan2(sp.y - c.y, sp.x - c.x);
    const endAngle = Math.atan2(cp.y - c.y, cp.x - c.x);
    return `R ${fmt(r)}  ∠${deg(endAngle - startAngle).toFixed(1)}°`;
  }
  return null;
}

function cadDrawMeasurementLabel(ctx, screenX, screenY, text) {
  ctx.save();
  ctx.font = '12px "Segoe UI", sans-serif';
  ctx.textBaseline = 'top';
  const paddingX = 6, paddingY = 4;
  const boxW = ctx.measureText(text).width + paddingX * 2;
  const boxH = 16 + paddingY;
  const x = screenX + 14, y = screenY + 14;
  ctx.fillStyle = CAD_CANVAS_THEME.measureBg;
  ctx.fillRect(x, y, boxW, boxH);
  ctx.fillStyle = CAD_CANVAS_THEME.measureText;
  ctx.fillText(text, x + paddingX, y + paddingY - 1);
  ctx.restore();
}

function cadDrawToolPreview(ctx) {
  if (!cadCursorPoint || !cadState.current) return;
  const tool = cadState.tool;
  if (!isCadDrawTool(tool) || !cadDrawPoints.length) return;
  const zoom = cadState.view.zoom;
  const cp = cadEffectiveCursorPoint(); // typed-distance point while one's being entered, else the real cursor
  ctx.save();
  ctx.strokeStyle = CAD_CANVAS_THEME.toolPreview;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([5, 4]);

  if (tool === 'rectangle' && cadDrawPoints.length === 1) {
    const a = cadDrawPoints[0], b = cp;
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
    const s1 = cadWorldToScreen(x, y + h);
    const s2 = cadWorldToScreen(x + w, y);
    ctx.strokeRect(s1.x, s1.y, s2.x - s1.x, s2.y - s1.y);
  } else if (tool === 'circle' && cadDrawPoints.length === 1) {
    const c = cadDrawPoints[0];
    const r = Math.hypot(cp.x - c.x, cp.y - c.y);
    const s = cadWorldToScreen(c.x, c.y);
    ctx.beginPath();
    ctx.arc(s.x, s.y, r * zoom, 0, Math.PI * 2);
    ctx.stroke();
  } else if (tool === 'arc' && cadDrawPoints.length === 1) {
    const c = cadDrawPoints[0];
    const r = Math.hypot(cp.x - c.x, cp.y - c.y);
    const s = cadWorldToScreen(c.x, c.y);
    ctx.beginPath();
    ctx.arc(s.x, s.y, r * zoom, 0, Math.PI * 2);
    ctx.stroke();
  } else if (tool === 'arc' && cadDrawPoints.length === 2) {
    const [c, sp] = cadDrawPoints;
    const radius = Math.hypot(sp.x - c.x, sp.y - c.y);
    const startAngle = Math.atan2(sp.y - c.y, sp.x - c.x);
    const endAngle = Math.atan2(cp.y - c.y, cp.x - c.x);
    const s = cadWorldToScreen(c.x, c.y);
    ctx.beginPath();
    ctx.arc(s.x, s.y, radius * zoom, -startAngle, -endAngle, true);
    ctx.stroke();
  } else if (tool === 'line' || tool === 'polyline' || tool === 'dimension') {
    ctx.beginPath();
    cadDrawPoints.forEach((p, i) => {
      const s = cadWorldToScreen(p.x, p.y);
      if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
    });
    const s = cadWorldToScreen(cp.x, cp.y);
    ctx.lineTo(s.x, s.y);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.restore();

  const text = cadComputeToolMeasurementText(cadState.current.sceneData);
  if (text) {
    const labelPos = cadWorldToScreen(cadCursorPoint.x, cadCursorPoint.y);
    cadDrawMeasurementLabel(ctx, labelPos.x, labelPos.y, text);
  }
}

// ---------- Bounds (used by Zoom Extents) ----------

function cadEntityBounds(ent) {
  if (ent.type === 'line' || ent.type === 'dimension') {
    return { minX: Math.min(ent.x1, ent.x2), maxX: Math.max(ent.x1, ent.x2), minY: Math.min(ent.y1, ent.y2), maxY: Math.max(ent.y1, ent.y2) };
  }
  if (ent.type === 'polyline') {
    if (!ent.points.length) return null;
    const xs = ent.points.map((p) => p.x), ys = ent.points.map((p) => p.y);
    return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
  }
  if (ent.type === 'rectangle') {
    return { minX: ent.x, maxX: ent.x + ent.width, minY: ent.y, maxY: ent.y + ent.height };
  }
  if (ent.type === 'circle' || ent.type === 'arc') {
    return { minX: ent.cx - ent.radius, maxX: ent.cx + ent.radius, minY: ent.cy - ent.radius, maxY: ent.cy + ent.radius };
  }
  if (ent.type === 'text') {
    const w = (ent.content ? ent.content.length : 1) * ent.height * 0.6;
    return { minX: ent.x, maxX: ent.x + w, minY: ent.y, maxY: ent.y + ent.height };
  }
  return null;
}

function cadComputeSceneBounds(scene) {
  const layerById = new Map(scene.layers.map((l) => [l.id, l]));
  let bounds = null;
  for (const ent of scene.entities) {
    const layer = layerById.get(ent.layerId);
    if (!layer || !layer.visible) continue;
    const b = cadEntityBounds(ent);
    if (!b) continue;
    bounds = bounds
      ? { minX: Math.min(bounds.minX, b.minX), maxX: Math.max(bounds.maxX, b.maxX), minY: Math.min(bounds.minY, b.minY), maxY: Math.max(bounds.maxY, b.maxY) }
      : b;
  }
  return bounds;
}

// ---------- Selection, hit-testing, move ----------

function cadPointToSegmentDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq ? ((px - x1) * dx + (py - y1) * dy) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function cadAngleWithinArc(angle, start, end) {
  const TWO_PI = Math.PI * 2;
  const norm = (a) => ((a % TWO_PI) + TWO_PI) % TWO_PI;
  angle = norm(angle); start = norm(start); end = norm(end);
  return start <= end ? (angle >= start && angle <= end) : (angle >= start || angle <= end);
}

// Screen-space pixel tolerance, converted to world units per the current zoom so hit-testing
// feels consistent whether zoomed in tight or looking at the whole drawing.
function cadHitTestEntity(ent, worldX, worldY, worldTolerance) {
  if (ent.type === 'line') {
    return cadPointToSegmentDist(worldX, worldY, ent.x1, ent.y1, ent.x2, ent.y2) <= worldTolerance;
  }
  if (ent.type === 'polyline') {
    for (let i = 0; i < ent.points.length - 1; i++) {
      const a = ent.points[i], b = ent.points[i + 1];
      if (cadPointToSegmentDist(worldX, worldY, a.x, a.y, b.x, b.y) <= worldTolerance) return true;
    }
    if (ent.closed && ent.points.length > 2) {
      const a = ent.points[ent.points.length - 1], b = ent.points[0];
      if (cadPointToSegmentDist(worldX, worldY, a.x, a.y, b.x, b.y) <= worldTolerance) return true;
    }
    return false;
  }
  if (ent.type === 'rectangle') {
    const corners = [
      { x: ent.x, y: ent.y }, { x: ent.x + ent.width, y: ent.y },
      { x: ent.x + ent.width, y: ent.y + ent.height }, { x: ent.x, y: ent.y + ent.height },
    ];
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4];
      if (cadPointToSegmentDist(worldX, worldY, a.x, a.y, b.x, b.y) <= worldTolerance) return true;
    }
    return false;
  }
  if (ent.type === 'circle') {
    return Math.abs(Math.hypot(worldX - ent.cx, worldY - ent.cy) - ent.radius) <= worldTolerance;
  }
  if (ent.type === 'arc') {
    const dist = Math.hypot(worldX - ent.cx, worldY - ent.cy);
    if (Math.abs(dist - ent.radius) > worldTolerance) return false;
    return cadAngleWithinArc(Math.atan2(worldY - ent.cy, worldX - ent.cx), ent.startAngle, ent.endAngle);
  }
  if (ent.type === 'text') {
    const w = (ent.content ? ent.content.length : 1) * ent.height * 0.6;
    return worldX >= ent.x - worldTolerance && worldX <= ent.x + w + worldTolerance
      && worldY >= ent.y - worldTolerance && worldY <= ent.y + ent.height + worldTolerance;
  }
  if (ent.type === 'dimension') {
    const dx = ent.x2 - ent.x1, dy = ent.y2 - ent.y1;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len, ny = dx / len;
    const off = ent.offset || 0;
    return cadPointToSegmentDist(worldX, worldY, ent.x1 + nx * off, ent.y1 + ny * off, ent.x2 + nx * off, ent.y2 + ny * off) <= worldTolerance;
  }
  return false;
}

// AutoCAD-style resize grips: one descriptor per editable control point, each carrying its
// own mutator so dragging it can recompute the entity's stored fields correctly (a rectangle
// corner isn't a free point - it has to recompute x/y/width/height from the fixed opposite
// corner; a circle/arc quadrant mutates radius, not a raw coordinate). Deliberately excludes
// text and polyline, matching the Properties panel's own stance that polyline reshaping isn't
// supported (see renderCadPropertiesPanel) - text has nothing meaningful to grip-resize either.
function cadEntityGrips(ent) {
  if (ent.type === 'line' || ent.type === 'dimension') {
    return [
      { x: ent.x1, y: ent.y1, apply: (e, p) => { e.x1 = p.x; e.y1 = p.y; return e; } },
      { x: ent.x2, y: ent.y2, apply: (e, p) => { e.x2 = p.x; e.y2 = p.y; return e; } },
    ];
  }
  if (ent.type === 'rectangle') {
    const corners = [[ent.x, ent.y], [ent.x + ent.width, ent.y], [ent.x + ent.width, ent.y + ent.height], [ent.x, ent.y + ent.height]];
    return corners.map((c, i) => ({
      x: c[0], y: c[1],
      apply: (e, p) => {
        const opp = corners[(i + 2) % 4];
        e.x = Math.min(opp[0], p.x); e.y = Math.min(opp[1], p.y);
        e.width = Math.abs(p.x - opp[0]); e.height = Math.abs(p.y - opp[1]);
        return e;
      },
    }));
  }
  if (ent.type === 'circle') {
    return [
      { x: ent.cx, y: ent.cy, apply: (e, p) => { e.cx = p.x; e.cy = p.y; return e; } },
      ...[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dy]) => ({
        x: ent.cx + dx * ent.radius, y: ent.cy + dy * ent.radius,
        apply: (e, p) => { e.radius = Math.max(1, Math.hypot(p.x - e.cx, p.y - e.cy)); return e; },
      })),
    ];
  }
  if (ent.type === 'arc') {
    return [
      { x: ent.cx, y: ent.cy, apply: (e, p) => { e.cx = p.x; e.cy = p.y; return e; } },
      { x: ent.cx + ent.radius * Math.cos(ent.startAngle), y: ent.cy + ent.radius * Math.sin(ent.startAngle),
        apply: (e, p) => { e.radius = Math.hypot(p.x - e.cx, p.y - e.cy); e.startAngle = Math.atan2(p.y - e.cy, p.x - e.cx); return e; } },
      { x: ent.cx + ent.radius * Math.cos(ent.endAngle), y: ent.cy + ent.radius * Math.sin(ent.endAngle),
        apply: (e, p) => { e.radius = Math.hypot(p.x - e.cx, p.y - e.cy); e.endAngle = Math.atan2(p.y - e.cy, p.x - e.cx); return e; } },
    ];
  }
  return [];
}

const CAD_GRIP_PIXEL_RADIUS = 8;

// Nearest grip within CAD_GRIP_PIXEL_RADIUS screen pixels, or null - checked ahead of the
// whole-entity drag in the Select tool's pointerdown so a click right on a grip edits just
// that point instead of moving the whole shape.
function cadFindGripAt(ent, screenX, screenY) {
  let best = null, bestDist = CAD_GRIP_PIXEL_RADIUS;
  for (const grip of cadEntityGrips(ent)) {
    const s = cadWorldToScreen(grip.x, grip.y);
    const dist = Math.hypot(s.x - screenX, s.y - screenY);
    if (dist <= bestDist) { best = grip; bestDist = dist; }
  }
  return best;
}

function cadDrawGrips(ctx) {
  if (!cadState.current || cadState.selection.length !== 1) return;
  const ent = cadFindEntityById(cadState.selection[0]);
  if (!ent) return;
  const sz = 4;
  ctx.save();
  for (const grip of cadEntityGrips(ent)) {
    const s = cadWorldToScreen(grip.x, grip.y);
    ctx.fillStyle = (cadGripDrag && cadGripDrag.grip === grip) ? CAD_CANVAS_THEME.gripHot : CAD_CANVAS_THEME.gripIdle;
    ctx.fillRect(s.x - sz, s.y - sz, sz * 2, sz * 2);
  }
  ctx.restore();
}

function cadFindEntityAt(screenX, screenY) {
  const scene = cadState.current.sceneData;
  const layerById = new Map(scene.layers.map((l) => [l.id, l]));
  const world = cadScreenToWorld(screenX, screenY);
  const tolerance = 6 / cadState.view.zoom;
  for (let i = scene.entities.length - 1; i >= 0; i--) {
    const ent = scene.entities[i];
    const layer = layerById.get(ent.layerId);
    if (!layer || !layer.visible || layer.locked) continue;
    if (cadHitTestEntity(ent, world.x, world.y, tolerance)) return ent;
  }
  return null;
}

function cadRectsIntersect(a, b) {
  return !(b.minX > a.maxX || b.maxX < a.minX || b.minY > a.maxY || b.maxY < a.minY);
}

// Any-intersect marquee (not AutoCAD's direction-sensitive fully-inside-vs-crossing
// distinction) - simpler, and bounding-box-based rather than exact geometry, both
// reasonable v1 simplifications for a rubber-band select.
function cadEntitiesInMarquee(screenRect) {
  const scene = cadState.current.sceneData;
  const layerById = new Map(scene.layers.map((l) => [l.id, l]));
  const c1 = cadScreenToWorld(screenRect.x1, screenRect.y1);
  const c2 = cadScreenToWorld(screenRect.x2, screenRect.y2);
  const worldRect = { minX: Math.min(c1.x, c2.x), maxX: Math.max(c1.x, c2.x), minY: Math.min(c1.y, c2.y), maxY: Math.max(c1.y, c2.y) };
  const ids = [];
  for (const ent of scene.entities) {
    const layer = layerById.get(ent.layerId);
    if (!layer || !layer.visible || layer.locked) continue;
    const b = cadEntityBounds(ent);
    if (b && cadRectsIntersect(worldRect, b)) ids.push(ent.id);
  }
  return ids;
}

function cadTranslateEntityGeometry(ent, dx, dy) {
  const t = cadCloneEntity(ent);
  if (t.type === 'line' || t.type === 'dimension') {
    t.x1 += dx; t.y1 += dy; t.x2 += dx; t.y2 += dy;
  } else if (t.type === 'polyline') {
    t.points = t.points.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  } else if (t.type === 'rectangle') {
    t.x += dx; t.y += dy;
  } else if (t.type === 'circle' || t.type === 'arc') {
    t.cx += dx; t.cy += dy;
  } else if (t.type === 'text') {
    t.x += dx; t.y += dy;
  }
  return t;
}

function cadZoomExtents() {
  const canvas = document.getElementById('cadCanvas');
  if (!canvas || !cadState.current) return;
  const rect = canvas.getBoundingClientRect();
  const bounds = cadComputeSceneBounds(cadState.current.sceneData);
  if (bounds) {
    const w = Math.max(bounds.maxX - bounds.minX, 1);
    const h = Math.max(bounds.maxY - bounds.minY, 1);
    const zoom = cadClamp(Math.min((rect.width - 80) / w, (rect.height - 80) / h), CAD_MIN_ZOOM, CAD_MAX_ZOOM);
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cy = (bounds.minY + bounds.maxY) / 2;
    cadState.view.zoom = zoom;
    cadState.view.panX = rect.width / 2 - cx * zoom;
    cadState.view.panY = rect.height / 2 + cy * zoom;
  } else {
    cadState.view.zoom = CAD_DEFAULT_ZOOM;
    cadState.view.panX = rect.width / 2;
    cadState.view.panY = rect.height / 2;
  }
  cadRender();
}

document.getElementById('cadZoomExtentsBtn').addEventListener('click', cadZoomExtents);

// ---------- Pan + zoom interaction ----------
// Pointer Events (not mouse-only events) so this works the same for mouse, touch and pen -
// a plain mousedown/mouseup pair never fires for a tap on a touchscreen once the canvas has
// `touch-action: none` (needed to stop the page itself panning/zooming while drawing), so
// mouse-only handling here would leave the whole tool unresponsive on any touch device.
// setPointerCapture keeps every event for a gesture routed to the canvas even if the pointer
// strays outside it mid-drag, so everything lives on one element instead of split
// canvas/window listeners.

(function setupCadCanvasInteraction() {
  const canvas = document.getElementById('cadCanvas');

  canvas.addEventListener('wheel', (e) => {
    if (!cadState.current) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const worldBefore = cadScreenToWorld(mx, my);
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    cadState.view.zoom = cadClamp(cadState.view.zoom * factor, CAD_MIN_ZOOM, CAD_MAX_ZOOM);
    cadState.view.panX = mx - worldBefore.x * cadState.view.zoom;
    cadState.view.panY = my + worldBefore.y * cadState.view.zoom;
    cadRender();
  }, { passive: false });

  function shouldPan(e) {
    return e.button === 1 || cadState.tool === 'pan' || (e.button === 0 && cadState.spaceDown);
  }

  function restCursor() {
    canvas.style.cursor = cadState.tool === 'pan' ? 'grab' : 'none';
  }

  let cadPointerDownPos = null;

  canvas.addEventListener('pointerdown', (e) => {
    if (!cadState.current || !e.isPrimary) return;
    if (shouldPan(e)) {
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      cadState.panDrag = { startScreenX: e.clientX, startScreenY: e.clientY, startPanX: cadState.view.panX, startPanY: cadState.view.panY };
      canvas.style.cursor = 'grabbing';
      return;
    }
    if (e.button !== 0) return;

    if (cadState.tool === 'select') {
      canvas.setPointerCapture(e.pointerId);
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left, sy = e.clientY - rect.top;

      // Grips pre-empt the whole-entity drag below: only ever checked with exactly one
      // entity already selected, and only within a tight pixel radius of one of its grips -
      // any other click (0/2+ selected, or outside grip radius) falls through unchanged to
      // cadFindEntityAt, so today's whole-entity move is unaffected.
      if (cadState.selection.length === 1) {
        const selected = cadFindEntityById(cadState.selection[0]);
        const grip = selected && cadFindGripAt(selected, sx, sy);
        if (grip) {
          cadGripDrag = { entityId: selected.id, grip, before: cadCloneEntity(selected) };
          cadRender();
          return;
        }
      }

      const hit = cadFindEntityAt(sx, sy);
      if (hit) {
        if (!cadState.selection.includes(hit.id)) {
          cadState.selection = e.shiftKey ? [...cadState.selection, hit.id] : [hit.id];
        } else if (e.shiftKey) {
          cadState.selection = cadState.selection.filter((id) => id !== hit.id);
        }
        renderCadPropertiesPanel();
        if (cadState.selection.length) {
          cadMoveDrag = {
            anchor: cadScreenToWorld(sx, sy),
            entries: cadState.selection.map((id) => ({ id, before: cadCloneEntity(cadFindEntityById(id)) })),
          };
        }
      } else {
        if (!e.shiftKey) { cadState.selection = []; renderCadPropertiesPanel(); }
        cadMarquee = { x1: sx, y1: sy, x2: sx, y2: sy };
      }
      cadRender();
      return;
    }

    canvas.setPointerCapture(e.pointerId);
    cadPointerDownPos = { x: e.clientX, y: e.clientY };
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!cadState.current) return;

    // Cursor/snap tracking, hoisted ahead of the pan/move/marquee branches below (each of
    // which used to `return` before this ever ran) so the status-bar coordinate readout - and
    // the crosshair that tracks cadCursorPoint - stay live no matter what's being dragged.
    const rect = canvas.getBoundingClientRect();
    cadCursorPoint = cadComputeCursorPoint(e.clientX - rect.left, e.clientY - rect.top);
    document.getElementById('cadCoordReadout').textContent = cadFormatCoordReadout(cadCursorPoint);

    if (cadState.panDrag) {
      cadState.view.panX = cadState.panDrag.startPanX + (e.clientX - cadState.panDrag.startScreenX);
      cadState.view.panY = cadState.panDrag.startPanY + (e.clientY - cadState.panDrag.startScreenY);
      cadRender();
      return;
    }

    if (cadGripDrag) {
      // Always recompute from the original `before` clone plus the current (snapped) cursor
      // point, never mutate cumulatively - same idiom cadMoveDrag already uses below, so a
      // grip drag can't drift from repeated incremental application. Reuses the full snap
      // engine (cadCursorPoint, computed above) so a dragged grip can snap to another
      // entity's endpoint, same as placing a point with a draw tool.
      const scene = cadState.current.sceneData;
      const idx = scene.entities.findIndex((ent) => ent.id === cadGripDrag.entityId);
      if (idx !== -1) scene.entities[idx] = cadGripDrag.grip.apply(cadCloneEntity(cadGripDrag.before), cadCursorPoint);
      cadRender();
      return;
    }

    if (cadMoveDrag) {
      const world = cadScreenToWorld(e.clientX - rect.left, e.clientY - rect.top);
      const dx = world.x - cadMoveDrag.anchor.x, dy = world.y - cadMoveDrag.anchor.y;
      const scene = cadState.current.sceneData;
      for (const entry of cadMoveDrag.entries) {
        const idx = scene.entities.findIndex((ent) => ent.id === entry.id);
        if (idx !== -1) scene.entities[idx] = cadTranslateEntityGeometry(entry.before, dx, dy);
      }
      cadRender();
      return;
    }

    if (cadMarquee) {
      cadMarquee.x2 = e.clientX - rect.left;
      cadMarquee.y2 = e.clientY - rect.top;
      cadRender();
      return;
    }

    // Renders on every move now (not just while a draw tool is active) so the crosshair
    // tracks the mouse in Select/Pan too - a deliberate change from "render on demand" to
    // "render on every mouse move," acceptable given scenes are hundreds, not tens of
    // thousands, of entities (see the sizing note on cadCollectSnapCandidates).
    cadRender();
  });

  // A tap/click that didn't move (beyond a small jitter tolerance) commits a draw-tool
  // point; one that did was a pan/select-drag, not a click. Deliberately not using the
  // native 'click' event, since that alone can't tell those two apart.
  function finishPointer(e) {
    if (cadState.panDrag) {
      cadState.panDrag = null;
      restCursor();
      cadPointerDownPos = null;
      return;
    }

    if (cadGripDrag) {
      const rect = canvas.getBoundingClientRect();
      const finalPoint = cadComputeCursorPoint(e.clientX - rect.left, e.clientY - rect.top);
      const scene = cadState.current.sceneData;
      const idx = scene.entities.findIndex((ent) => ent.id === cadGripDrag.entityId);
      if (idx !== -1) {
        const after = cadGripDrag.grip.apply(cadCloneEntity(cadGripDrag.before), finalPoint);
        scene.entities[idx] = after;
        // Same commit shape cadCommitPropertyEdit already produces for a Properties-panel
        // edit, so undo/redo needs no changes at all for this new way of editing geometry.
        cadPushCommand({ type: 'edit', changes: [{ id: cadGripDrag.entityId, before: cadGripDrag.before, after }] });
        cadMarkDirty();
      }
      cadGripDrag = null;
      renderCadPropertiesPanel();
      cadRender();
      return;
    }

    if (cadMoveDrag) {
      const rect = canvas.getBoundingClientRect();
      const world = cadScreenToWorld(e.clientX - rect.left, e.clientY - rect.top);
      const dx = world.x - cadMoveDrag.anchor.x, dy = world.y - cadMoveDrag.anchor.y;
      if (Math.hypot(dx, dy) > 1e-6) {
        const changes = cadMoveDrag.entries.map((entry) => ({ id: entry.id, before: entry.before, after: cadTranslateEntityGeometry(entry.before, dx, dy) }));
        cadPushCommand({ type: 'edit', changes });
        cadMarkDirty();
      }
      cadMoveDrag = null;
      cadRender();
      return;
    }

    if (cadMarquee) {
      const ids = cadEntitiesInMarquee(cadMarquee);
      cadState.selection = e.shiftKey ? [...new Set([...cadState.selection, ...ids])] : ids;
      cadMarquee = null;
      renderCadPropertiesPanel();
      cadRender();
      return;
    }

    if (e.button !== 0 || !cadPointerDownPos) return;
    const moved = Math.hypot(e.clientX - cadPointerDownPos.x, e.clientY - cadPointerDownPos.y) > 3;
    cadPointerDownPos = null;
    if (moved || !cadState.current || !isCadDrawTool(cadState.tool)) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
    if (sx < 0 || sy < 0 || sx > rect.width || sy > rect.height) return;
    cadHandleDrawClick(cadComputeCursorPoint(sx, sy));
  }

  canvas.addEventListener('pointerup', (e) => {
    if (!e.isPrimary) return;
    finishPointer(e);
  });
  // A touch gesture (or pen) can be cancelled by the browser mid-interaction (e.g. an
  // incoming call, a system gesture) - clean up the same as a normal release rather than
  // leaving a stale drag/marquee behind with nothing left listening to end it.
  canvas.addEventListener('pointercancel', (e) => {
    if (!e.isPrimary) return;
    cadState.panDrag = null;
    cadMoveDrag = null;
    cadGripDrag = null;
    cadMarquee = null;
    cadPointerDownPos = null;
    restCursor();
    cadRender();
  });

  // The crosshair/coordinate-readout should disappear rather than freeze at a stale position
  // once the mouse actually leaves the canvas - pointer capture during an active pan/move/
  // marquee drag keeps events targeting this element regardless, so this never fires mid-drag.
  canvas.addEventListener('pointerleave', () => {
    cadCursorPoint = null;
    document.getElementById('cadCoordReadout').textContent = '';
    cadRender();
  });

  canvas.addEventListener('dblclick', () => {
    if (cadState.tool === 'polyline' && cadDrawPoints.length) cadCommitPolyline();
  });

  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (cadState.tool === 'polyline' && cadDrawPoints.length) cadCommitPolyline();
    // AutoCAD convention: right-click when idle repeats whatever ran last, same as an
    // empty-Enter on the command line - mutually exclusive with the polyline-finish case
    // above since that only applies when cadDrawPoints.length is non-zero.
    else if (cadDrawPoints.length === 0 && cadLastCommand) cadExecuteCommand(cadLastCommand);
  });
})();
