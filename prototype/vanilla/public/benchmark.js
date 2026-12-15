const bootstrapNode = document.getElementById('bootstrap-data');
let bootstrapData = null;
if (bootstrapNode?.textContent) {
  try { bootstrapData = JSON.parse(bootstrapNode.textContent); } catch {}
}
const DEFAULT_ARCGIS = bootstrapData?.defaultArcgis || window.__DEFAULT_ARCGIS__;
const PIN_STORAGE_KEY = 'stw:pinned:v1';
const WALL_DENSITY_KEY = 'stw:wall-density:v1';
const PACIFIC_TZ = 'America/Los_Angeles';
let cameras = Array.isArray(bootstrapData?.cameras) ? bootstrapData.cameras : (window.__CAMERAS__ || []);
const bootstrapCameraCount = Number(bootstrapData?.cameraCount || window.__CAMERA_COUNT__ || cameras.length);
window.__CAMERAS__ = cameras;
window.__CAMERA_COUNT__ = bootstrapCameraCount;
window.__DEFAULT_ARCGIS__ = DEFAULT_ARCGIS;
let catalogReady = cameras.length >= bootstrapCameraCount;
let filtered = cameras;
let visible = matchMedia('(min-width:768px)').matches ? 16 : 6;
let source = 'arcgis';
let featureService = DEFAULT_ARCGIS;
let view = 'grid';
let wallDensity = loadWallDensity();
let theaterActive = false;
let wallClockTimer = null;
let collectionMode = 'all';
let activeCollections = [];
let focusedId = null;
let lastSync = Date.now();
const health = new Map();
let healthRenderTimer = null;
let map = null;
let mapMarkers = [];
let clusterMarkers = [];
let mapSourceReady = false;
let selectedMapCameraId = null;
let mapReadyPromise = null;
let hls = null;
let hlsScriptPromise = null;
let liveGridEnabled = false;
const gridPlayers = new Map();
const visibleCards = new Set();
const MAX_AUTO_LIVE = 4;
let focusHistory = null;
let timeMachineMode = 'now';
let timelapseTimer = null;
let timelapseRunId = 0;
let pulse = null;
let pulseByCamera = new Map();
let activePulseEventId = null;
let pulseExpanded = false;
let incidents = [];
let incidentsMeta = null;
let incidentsByCamera = new Map();
let camerasByIncident = new Map();
let activeIncidentId = null;
let showScheduledIncidents = false;
let focusOpener = null;
let lastCollectionsHtml = '';
const PULSE_REFRESH_MS = 60000;
const INCIDENTS_REFRESH_MS = 60000;
const SEVERITY_RANK = { high: 3, moderate: 2, low: 1 };

function loadWallDensity() {
  try {
    const val = localStorage.getItem(WALL_DENSITY_KEY);
    return val === 's' || val === 'm' || val === 'l' ? val : 'm';
  } catch {
    return 'm';
  }
}
function saveWallDensity(val) {
  try { localStorage.setItem(WALL_DENSITY_KEY, val); } catch {}
}
function isTileView() { return view === 'grid' || view === 'wall'; }
function initialVisibleCount() {
  const desktop = matchMedia('(min-width:768px)').matches;
  if (view === 'wall') return desktop ? (wallDensity === 's' ? 48 : 36) : 16;
  return desktop ? 16 : 6;
}
function formatPacificClock() {
  const now = new Date();
  const time = now.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: PACIFIC_TZ,
  });
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: PACIFIC_TZ, timeZoneName: 'short' })
    .formatToParts(now)
    .find((part) => part.type === 'timeZoneName')?.value || 'PT';
  return `${time} ${zone}`;
}

function loadPinned() {
  try {
    const raw = JSON.parse(localStorage.getItem(PIN_STORAGE_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}
let sharedPinsMode = false;
let shareCopied = false;
let shareCopiedTimer = null;
let hasUrlDensity = false;
const pinnedIds = new Set(loadPinned());
function savePinned() {
  if (sharedPinsMode) return;
  try { localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify([...pinnedIds])); } catch {}
}
function buildShareWallUrl() {
  const params = new URLSearchParams();
  params.set('view', view === 'map' ? 'map' : 'wall');
  params.set('collections', 'pinned');
  if (pinnedIds.size) params.set('pinned', [...pinnedIds].join(','));
  if (wallDensity !== 'm') params.set('density', wallDensity);
  return `${location.origin}${location.pathname}?${params}`;
}
async function copyShareWallUrl() {
  const shareUrl = buildShareWallUrl();
  let copied = false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(shareUrl);
      copied = true;
    } catch {}
  }
  if (!copied) {
    try {
      const area = document.createElement('textarea');
      area.value = shareUrl;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      copied = true;
    } catch {}
  }
  if (copied) {
    shareCopied = true;
    clearTimeout(shareCopiedTimer);
    shareCopiedTimer = setTimeout(() => {
      shareCopied = false;
      renderCollections();
    }, 2000);
    renderCollections();
  }
}

const $ = (selector) => document.querySelector(selector);
const grid = $('#grid');
const mapEl = $('#map');
const search = $('#search');
const searchClear = $('#search-clear');
const sentinel = $('#sentinel');
const modal = $('#modal');
const modalBody = $('#modal-body');
const close = $('#close');
const empty = $('#empty');
const collectionsEl = $('#collections');
const diagnostics = $('#diagnostics');
const settings = $('#settings');
const statusLine = $('#status-line');
const visibleCount = $('#visible-count');
const sourceError = $('#source-error');
const pulseEl = $('#pulse');

const COLLECTIONS = [
  ['incidents', 'Near incidents', 'Cameras near active WSDOT road alerts or Seattle 911 traffic dispatches.'],
  ['pinned', 'Pinned', 'Your saved commute cameras (stored in this browser).'],
  ['unusual', 'Visual changes', 'Current server-observed visual changes relative to recent historical baselines.'],
  ['live', 'Live streams', 'Cameras with a playable video stream.'],
  ['wsdot', 'WSDOT Freeways', 'Washington State DOT freeway and ferry holding cameras (I-5, I-90, SR-520, I-405, SR-99).'],
  ['i5', 'I-5', 'Interstate 5 corridor cameras.'],
  ['i90', 'I-90', 'Interstate 90 corridor and floating bridge cameras.'],
  ['sr520', 'SR-520', 'State Route 520 and Evergreen Point bridge cameras.'],
  ['i405', 'I-405', 'Interstate 405 Eastside corridor cameras.'],
  ['aurora', 'Aurora / 99', 'Aurora Avenue and SR-99 cameras.'],
  ['bridges', 'Bridges', 'Bridge approaches and named bridge cameras.'],
  ['downtown', 'Downtown', 'Cameras canonically classified in the downtown core.'],
  ['waterfront', 'Waterfront', 'Alaskan Way, Elliott Ave, Western Ave, and ferry terminal cameras.'],
  ['mercer', 'Mercer / SLU', 'Mercer St, Denny Way, Fairview, Westlake, and South Lake Union cameras.'],
  ['issues', 'Signal issues', 'Cameras with recent image or stream failures.'],
];
const COLLECTION_LABELS = Object.fromEntries(COLLECTIONS.map(([id, label]) => [id, label]));
const CONDITIONAL_COLLECTIONS = new Set(['incidents', 'pinned', 'wsdot', 'i90', 'sr520', 'i405', 'downtown', 'bridges', 'i5', 'aurora', 'waterfront', 'mercer', 'issues']);

function prefersReducedMotion() {
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function highlightLabel(label, query) {
  const tokens = (query || '').trim().toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
  if (!tokens.length) return escapeHtml(label);
  const lower = label.toLowerCase();
  const marks = new Array(label.length).fill(false);
  for (const token of tokens) {
    let idx = lower.indexOf(token);
    while (idx !== -1) {
      for (let i = idx; i < idx + token.length; i++) marks[i] = true;
      idx = lower.indexOf(token, idx + token.length);
    }
  }
  let out = '';
  let i = 0;
  while (i < label.length) {
    const active = marks[i];
    let j = i + 1;
    while (j < label.length && marks[j] === active) j++;
    const chunk = escapeHtml(label.slice(i, j));
    out += active ? `<mark class="match-hl">${chunk}</mark>` : chunk;
    i = j;
  }
  return out;
}
function imageUrl(camera, _width = 480, fresh = false, exactNow = false) {
  const bucket = exactNow ? `&v=${Date.now()}` : fresh ? `&v=${Math.floor(Date.now() / 30000)}` : '';
  return `/api/image?path=${encodeURIComponent(camera.imagePath)}${bucket}`;
}
function cameraById(id) { return cameras.find((camera) => camera.id === id); }
function getHealth(camera) { return health.get(camera.id) || {}; }
function pulseObservation(camera) { return pulseByCamera.get(camera.id) || null; }
function isUnusual(camera) { return Boolean(pulseObservation(camera)); }
function baselineLearnedCount() { return Number(pulse?.camerasAnalyzed || 0); }

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (value) => (value * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const rLat1 = toRad(lat1);
  const rLat2 = toRad(lat2);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
function incidentDistanceKm(incident, lat, lng) {
  let best = haversineKm(incident.lat, incident.lng, lat, lng);
  if (Array.isArray(incident.line)) {
    for (const pt of incident.line) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const d = haversineKm(pt[1], pt[0], lat, lng);
      if (d < best) best = d;
    }
  }
  return best;
}
function formatMiles(distanceKm) {
  const mi = distanceKm * 0.621371;
  return mi < 0.1 ? '<0.1 mi' : `${mi.toFixed(1)} mi`;
}
function shortIncidentKind(kind) {
  if (kind === 'closure') return 'Closure';
  if (kind === 'collision') return 'Collision';
  if (kind === 'roadwork') return 'Roadwork';
  if (kind === 'scheduled') return 'Planned';
  return 'Incident';
}
function computeIncidentJoins() {
  incidentsByCamera = new Map();
  camerasByIncident = new Map();
  if (!incidents.length || !cameras.length) return;
  const geocoded = cameras.filter((camera) => Number.isFinite(camera.lat) && Number.isFinite(camera.lng));
  if (!geocoded.length) return;
  for (const incident of incidents) {
    if (!incident.activeNow) continue;
    const radiusKm = incident.source === 'wsdot' ? 1.5 : 1.2;
    const latPad = radiusKm / 110;
    const lngPad = radiusKm / 70;
    let minLat = Number.isFinite(incident.lat) ? incident.lat : Infinity;
    let maxLat = Number.isFinite(incident.lat) ? incident.lat : -Infinity;
    let minLng = Number.isFinite(incident.lng) ? incident.lng : Infinity;
    let maxLng = Number.isFinite(incident.lng) ? incident.lng : -Infinity;
    if (Array.isArray(incident.line)) {
      for (const pt of incident.line) {
        if (!Array.isArray(pt) || pt.length < 2) continue;
        if (pt[0] < minLng) minLng = pt[0];
        if (pt[0] > maxLng) maxLng = pt[0];
        if (pt[1] < minLat) minLat = pt[1];
        if (pt[1] > maxLat) maxLat = pt[1];
      }
    }
    if (!Number.isFinite(minLat) || !Number.isFinite(minLng)) continue;
    minLat -= latPad;
    maxLat += latPad;
    minLng -= lngPad;
    maxLng += lngPad;
    const nearby = [];
    for (const camera of geocoded) {
      if (camera.lat < minLat || camera.lat > maxLat || camera.lng < minLng || camera.lng > maxLng) continue;
      const distanceKm = incidentDistanceKm(incident, camera.lat, camera.lng);
      if (distanceKm <= radiusKm) nearby.push({ camera, distanceKm });
    }
    nearby.sort((a, b) => a.distanceKm - b.distanceKm);
    const nearestFour = nearby.slice(0, 4);
    camerasByIncident.set(incident.id, nearestFour);
    for (const entry of nearestFour) {
      const list = incidentsByCamera.get(entry.camera.id) || [];
      list.push({ incident, distanceKm: entry.distanceKm });
      incidentsByCamera.set(entry.camera.id, list);
    }
  }
  for (const list of incidentsByCamera.values()) {
    list.sort((a, b) => (
      (SEVERITY_RANK[b.incident.severity] || 0) - (SEVERITY_RANK[a.incident.severity] || 0)
      || a.distanceKm - b.distanceKm
    ));
  }
}

function syncPinButtons(id) {
  const pinned = pinnedIds.has(id);
  const label = cameraById(id)?.label || 'camera';
  document.querySelectorAll(`.camera-card[data-camera-id="${CSS.escape(id)}"]`).forEach((cardEl) => {
    cardEl.classList.toggle('is-pinned', pinned);
  });
  document.querySelectorAll(`[data-pin-camera="${CSS.escape(id)}"]`).forEach((btn) => {
    btn.classList.toggle('is-pinned', pinned);
    btn.setAttribute('aria-pressed', String(pinned));
    btn.setAttribute('aria-label', `${pinned ? 'Unpin' : 'Pin'} ${label}`);
    btn.title = pinned ? 'Unpin camera' : 'Pin camera';
    btn.textContent = btn.dataset.pinVerbose ? (pinned ? '★ Pinned' : '☆ Pin') : (pinned ? '★' : '☆');
  });
}

function togglePin(id) {
  if (!id) return;
  if (pinnedIds.has(id)) pinnedIds.delete(id);
  else pinnedIds.add(id);
  savePinned();
  syncPinButtons(id);
  if (activeCollections.includes('pinned')) refilter();
  else {
    renderCollections();
    if (sharedPinsMode) updateUrl();
    if (!settings.hidden) renderDiagnostics();
    if (view === 'map') renderMapMarkers();
  }
}

function scheduleHealthRender() {
  if (healthRenderTimer) return;
  healthRenderTimer = setTimeout(() => {
    healthRenderTimer = null;
    if (catalogReady) {
      renderCollections();
      updateCounts();
    }
    if (!settings.hidden) renderDiagnostics();
  }, 120);
}
function noteHealth(camera, kind) {
  const current = getHealth(camera);
  const hadError = Boolean(current.lastImageError || current.lastStreamError);
  if (kind === 'refresh') health.set(camera.id, { ...current, lastImageRefresh: Date.now(), lastImageError: undefined });
  if (kind === 'image-error') health.set(camera.id, { ...current, lastImageError: Date.now() });
  if (kind === 'stream-error') health.set(camera.id, { ...current, lastStreamError: Date.now() });
  if (kind !== 'refresh' || hadError || !settings.hidden) {
    scheduleHealthRender();
  }
}

function matchesCollection(camera, id) {
  const h = getHealth(camera);
  if (id === 'incidents') return (incidentsByCamera.get(camera.id)?.length || 0) > 0;
  if (id === 'pinned') return pinnedIds.has(camera.id);
  if (id === 'unusual') return isUnusual(camera);
  if (id === 'live') return Boolean(camera.videoUrl);
  if (id === 'wsdot') return camera.agency === 'wsdot' || (Array.isArray(camera.collections) && camera.collections.includes('wsdot'));
  if (id === 'issues') return Boolean(h.lastImageError || h.lastStreamError);
  return Array.isArray(camera.collections) && camera.collections.includes(id);
}
function matchesQuery(camera, query) {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  const nearIncidents = (incidentsByCamera.get(camera.id) || []).map((entry) => `${entry.incident.title} ${entry.incident.road}`);
  const searchable = [camera.label, camera.agency, camera.imagePath, camera.videoUrl, camera.webUrl, camera.lat, camera.lng, ...(camera.collections || []), ...nearIncidents].filter(Boolean).join(' ').toLowerCase();
  return normalized.split(/\s+/).every((token) => searchable.includes(token));
}

function renderEmptyState() {
  if (filtered.length !== 0 || view === 'map') {
    empty.hidden = true;
    return;
  }
  const query = search.value.trim();
  if (!catalogReady && (activeCollections.length || query)) {
    empty.innerHTML = '<strong>Loading cameras…</strong><p>Fetching full Seattle camera catalog.</p>';
    empty.hidden = false;
    return;
  }
  const labels = activeCollections.map((id) => COLLECTION_LABELS[id] || id);
  const parts = [];
  if (query) parts.push(`search "${query}"`);
  if (labels.length) parts.push(`${labels.join(' + ')} (${collectionMode === 'all' ? 'Match all' : 'Match any'})`);
  const detail = parts.length
    ? `Active filters: ${parts.join(' · ')}.`
    : 'No cameras are currently available from this source.';
  const actions = [];
  if (query) actions.push('<button type="button" class="chip" data-empty-clear-search>Clear search</button>');
  if (activeCollections.length > 1 && collectionMode === 'all') {
    actions.push('<button type="button" class="chip" data-empty-match-any>Switch to Match any</button>');
  }
  if (query || activeCollections.length) {
    actions.push('<button type="button" class="chip accent" data-empty-reset>Reset all filters</button>');
  }
  empty.innerHTML = `<strong>No matching cameras</strong><p>${escapeHtml(detail)}</p>${actions.length ? `<div class="empty-actions">${actions.join('')}</div>` : ''}`;
  empty.hidden = false;
}

function refilter() {
  const query = search.value;
  if (searchClear) searchClear.hidden = !query;
  filtered = cameras.filter((camera) => {
    if (!matchesQuery(camera, query)) return false;
    if (!activeCollections.length) return true;
    const values = activeCollections.map((id) => matchesCollection(camera, id));
    return collectionMode === 'all' ? values.every(Boolean) : values.some(Boolean);
  });
  if (activeCollections.includes('incidents')) {
    filtered.sort((a, b) => {
      const ea = incidentsByCamera.get(a.id)?.[0];
      const eb = incidentsByCamera.get(b.id)?.[0];
      const sevDiff = (SEVERITY_RANK[eb?.incident.severity] || 0) - (SEVERITY_RANK[ea?.incident.severity] || 0);
      if (sevDiff !== 0) return sevDiff;
      return (ea?.distanceKm ?? Infinity) - (eb?.distanceKm ?? Infinity);
    });
  } else if (activeCollections.includes('unusual')) {
    filtered.sort((a, b) => (pulseObservation(b)?.score || 0) - (pulseObservation(a)?.score || 0));
  } else if (pinnedIds.size > 0) {
    filtered.sort((a, b) => (pinnedIds.has(b.id) ? 1 : 0) - (pinnedIds.has(a.id) ? 1 : 0));
  }
  visible = initialVisibleCount();
  stopAllGridVideo();
  renderGrid(true);
  renderCollections();
  syncCollectionModeUi();
  updateCounts();
  updateUrl();
  if (view === 'map') renderMapMarkers();
  if (liveGridEnabled && isTileView()) queueMicrotask(syncLiveGrid);
}

function observationMeta(camera) {
  const observation = pulseObservation(camera);
  if (observation) {
    const headline = observation.display?.headline || observation.reason || 'Visual change';
    return { text: `Δ ${observation.score}`, title: headline, changed: true };
  }
  if (camera.videoUrl) return { text: 'Stream', title: '', changed: false };
  if (camera.agency === 'wsdot') {
    const dir = camera.direction && camera.direction !== 'B' ? ` · ${camera.direction}` : '';
    return { text: `WSDOT${dir}`, title: '', changed: false };
  }
  return { text: 'SDOT', title: '', changed: false };
}
function cardMetaHtml(camera) {
  const meta = observationMeta(camera);
  const dot = `<i class="card-dot ${camera.videoUrl ? 'is-stream' : ''}" aria-hidden="true"></i>`;
  return { html: `${dot}<span class="card-meta-text">${escapeHtml(meta.text)}</span>`, meta };
}
function cardIncidentHtml(camera) {
  const entry = incidentsByCamera.get(camera.id)?.[0];
  if (!entry) return '';
  const inc = entry.incident;
  const dist = formatMiles(entry.distanceKm);
  return `<span class="incident-badge" data-severity="${escapeHtml(inc.severity)}" title="${escapeHtml(inc.title)}">${escapeHtml(shortIncidentKind(inc.kind))} · ${dist}</span>`;
}
function card(camera, index) {
  const liveControl = camera.videoUrl
    ? `<button class="grid-play" type="button" data-grid-play="${escapeHtml(camera.id)}" aria-label="Play live video for ${escapeHtml(camera.label)}"><span class="play-icon" aria-hidden="true">▶</span><span class="play-label">Live</span></button>`
    : '';
  const pinned = pinnedIds.has(camera.id);
  const pinControl = `<button class="card-pin ${pinned ? 'is-pinned' : ''}" type="button" data-pin-camera="${escapeHtml(camera.id)}" aria-pressed="${pinned}" aria-label="${pinned ? 'Unpin' : 'Pin'} ${escapeHtml(camera.label)}" title="${pinned ? 'Unpin camera' : 'Pin camera'}">${pinned ? '★' : '☆'}</button>`;
  const { html, meta } = cardMetaHtml(camera);
  const titleHtml = highlightLabel(camera.label, search.value);
  const primaryIncident = incidentsByCamera.get(camera.id)?.[0]?.incident || null;
  const incidentBadge = cardIncidentHtml(camera);
  return `<article class="camera-card ${pinned ? 'is-pinned' : ''}${primaryIncident ? ' has-incident' : ''}" data-camera-id="${escapeHtml(camera.id)}"${primaryIncident ? ` data-incident-severity="${escapeHtml(primaryIncident.severity)}"` : ''}><div class="image-shell"><img src="${imageUrl(camera)}" alt="" width="480" height="270" ${index ? 'loading="lazy"' : 'fetchpriority="high"'} decoding="async">${liveControl}${incidentBadge}<span class="live-badge" hidden>LIVE</span></div><div class="card-copy"><h2><button class="camera-image-open" type="button" data-camera="${escapeHtml(camera.id)}">${titleHtml}</button></h2><span class="card-meta ${meta.changed ? 'is-changed' : ''}"${meta.title ? ` title="${escapeHtml(meta.title)}"` : ''}>${html}</span>${pinControl}</div></article>`;
}
function updateObservationBadges() {
  grid.querySelectorAll('.camera-card').forEach((cardEl) => {
    const camera = cameraById(cardEl.dataset.cameraId);
    const metaEl = cardEl.querySelector('.card-meta');
    if (!camera || !metaEl) return;
    const { html, meta } = cardMetaHtml(camera);
    metaEl.innerHTML = html;
    metaEl.classList.toggle('is-changed', meta.changed);
    if (meta.title) metaEl.title = meta.title;
    else metaEl.removeAttribute('title');

    const primaryIncident = incidentsByCamera.get(camera.id)?.[0]?.incident || null;
    cardEl.classList.toggle('has-incident', Boolean(primaryIncident));
    if (primaryIncident) cardEl.dataset.incidentSeverity = primaryIncident.severity;
    else delete cardEl.dataset.incidentSeverity;

    const shell = cardEl.querySelector('.image-shell');
    const existingBadge = shell?.querySelector('.incident-badge');
    if (primaryIncident && shell) {
      const nextHtml = cardIncidentHtml(camera);
      if (existingBadge) existingBadge.outerHTML = nextHtml;
      else shell.insertAdjacentHTML('beforeend', nextHtml);
    } else if (existingBadge) {
      existingBadge.remove();
    }
  });
}
function setCardOffline(cardEl, camera, offline) {
  if (!cardEl || !camera) return;
  if (!offline && !cardEl.classList.contains('is-offline')) return;
  const shell = cardEl.querySelector('.image-shell');
  const img = shell?.querySelector('img');
  cardEl.classList.toggle('is-offline', offline);
  if (!shell) return;
  let plate = shell.querySelector('.offline-plate');
  if (offline) {
    if (img && !gridPlayers.has(camera.id)) img.hidden = true;
    if (!plate) {
      shell.insertAdjacentHTML('beforeend', `<div class="offline-plate" role="status"><strong>Snapshot offline</strong><span>Feed did not respond</span><button type="button" class="chip offline-retry" data-retry-image="${escapeHtml(camera.id)}">Retry</button></div>`);
    } else {
      const retryBtn = plate.querySelector('[data-retry-image]');
      if (retryBtn) { retryBtn.textContent = 'Retry'; retryBtn.disabled = false; }
    }
  } else {
    plate?.remove();
    if (img && !gridPlayers.has(camera.id)) img.hidden = false;
  }
}
function bindImageHealth(root = grid) {
  root.querySelectorAll('.camera-card img').forEach((img) => {
    if (img.dataset.healthBound) return;
    img.dataset.healthBound = '1';
    const cardEl = img.closest('.camera-card');
    const camera = cameraById(cardEl?.dataset.cameraId);
    if (!camera || !cardEl) return;
    img.addEventListener('load', () => {
      setCardOffline(cardEl, camera, false);
      noteHealth(camera, 'refresh');
    });
    img.addEventListener('error', () => {
      setCardOffline(cardEl, camera, true);
      noteHealth(camera, 'image-error');
    });
    if (img.complete && img.naturalWidth === 0) {
      setCardOffline(cardEl, camera, true);
      noteHealth(camera, 'image-error');
    }
  });
}

const cardObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const cardEl = entry.target;
    const id = cardEl.dataset.cameraId;
    if (!id) continue;
    if (entry.isIntersecting && entry.intersectionRatio >= 0.05) visibleCards.add(id);
    else {
      visibleCards.delete(id);
      const player = gridPlayers.get(id);
      if (player?.mode === 'manual') stopGridVideo(id);
    }
  }
  if (liveGridEnabled && isTileView()) syncLiveGrid();
}, { threshold: [0, 0.05, 0.25, 0.6], rootMargin: '480px 0px' });

function observeCards(root = grid) {
  root.querySelectorAll('.camera-card').forEach((cardEl) => {
    if (cardEl.dataset.liveObserved) return;
    cardEl.dataset.liveObserved = '1';
    cardObserver.observe(cardEl);
  });
}

function renderGrid(reset = false) {
  if (reset) {
    grid.querySelectorAll('.camera-card').forEach((cardEl) => cardObserver.unobserve(cardEl));
    visibleCards.clear();
    grid.textContent = '';
  }
  const target = Math.min(visible, filtered.length);
  if (grid.children.length > target) {
    stopAllGridVideo();
    grid.textContent = '';
  }
  for (let i = grid.children.length; i < target; i++) grid.insertAdjacentHTML('beforeend', card(filtered[i], i));
  renderEmptyState();
  sentinel.hidden = view === 'map' || target >= filtered.length;
  bindImageHealth();
  observeCards();
}

function hydrateServerGrid() {
  if (search.value || activeCollections.length || !grid.children.length) return false;
  filtered = cameras;
  visible = matchMedia('(min-width:768px)').matches ? 16 : 6;
  // The Worker already rendered the first viewport and truthful city-wide counts.
  // Bind behavior in place; the full catalog will append/upgrade after first paint.
  empty.hidden = true;
  sentinel.hidden = true;
  for (const id of pinnedIds) syncPinButtons(id);
  bindImageHealth();
  observeCards();
  updateUrl();
  return true;
}

function renderCollections() {
  const counts = Object.create(null);
  for (const [id] of COLLECTIONS) counts[id] = 0;
  for (const camera of cameras) {
    const h = health.get(camera.id);
    if ((incidentsByCamera.get(camera.id)?.length || 0) > 0) counts.incidents += 1;
    if (pinnedIds.has(camera.id)) counts.pinned += 1;
    if (pulseByCamera.has(camera.id)) counts.unusual += 1;
    if (camera.videoUrl) counts.live += 1;
    const cols = Array.isArray(camera.collections) ? camera.collections : null;
    if (camera.agency === 'wsdot' || (cols && cols.includes('wsdot'))) counts.wsdot += 1;
    if (h && (h.lastImageError || h.lastStreamError)) counts.issues += 1;
    if (cols) {
      for (const colId of cols) {
        if (colId === 'incidents' || colId === 'pinned' || colId === 'unusual' || colId === 'live' || colId === 'wsdot' || colId === 'issues') continue;
        if (colId in counts) counts[colId] += 1;
      }
    }
  }
  const chips = COLLECTIONS.map(([id, label, description]) => {
    const count = counts[id] || 0;
    const active = activeCollections.includes(id);
    if (!count && CONDITIONAL_COLLECTIONS.has(id) && !active) return '';
    const prefix = id === 'pinned' ? '★ ' : '';
    let chipHtml = `<button class="chip ${active ? 'active' : ''}" type="button" data-collection="${id}" title="${escapeHtml(description)}" aria-pressed="${active}">${prefix}${escapeHtml(label)} <span>${count}</span></button>`;
    if (id === 'pinned' && pinnedIds.size > 0) {
      chipHtml += `<button class="chip share-pinned ${shareCopied ? 'is-copied' : ''}" type="button" data-share-pinned title="Copy a shareable Wall link for these pinned cameras">${shareCopied ? 'Copied!' : 'Share wall'}</button>`;
      if (sharedPinsMode) {
        chipHtml += '<button class="chip save-shared-pins" type="button" data-save-shared-pins title="Save these shared cameras as your pinned list in this browser">Save pins</button>';
      }
    }
    return chipHtml;
  }).join('');
  const nextHtml = chips
    + (activeCollections.length ? '<button class="chip" type="button" data-clear-collections>Clear all</button>' : '')
    + `<button class="chip live-grid-toggle ${liveGridEnabled ? 'active' : ''}" type="button" data-live-grid aria-pressed="${liveGridEnabled}" title="Autoplay up to ${MAX_AUTO_LIVE} visible live cameras, muted"><i class="rec-dot" aria-hidden="true"></i>${liveGridEnabled ? 'Live Grid on' : 'Live Grid'}</button>`;
  if (nextHtml === lastCollectionsHtml) return;
  lastCollectionsHtml = nextHtml;
  collectionsEl.innerHTML = nextHtml;
}

function issueCount() { return [...health.values()].filter((h) => h.lastImageError || h.lastStreamError).length; }
function unusualCount() { return pulseByCamera.size; }
function activeIncidentCount() { return incidents.filter((item) => item.activeNow).length; }
function updateCounts() {
  visibleCount.textContent = `${filtered.length} visible / ${cameras.length} total`;
  const unusual = unusualCount();
  const issues = issueCount();
  const incCount = activeIncidentCount();
  const sourceLabel = source === 'sdot'
    ? 'SDOT Socrata'
    : source === 'wsdot'
      ? 'WSDOT source'
      : featureService !== DEFAULT_ARCGIS
        ? 'ArcGIS source'
        : 'SDOT + WSDOT';
  statusLine.textContent = `${cameras.length} cameras · ${cameras.filter((c) => c.videoUrl).length} streams · ${sourceLabel}${incCount ? ` · ${incCount} incidents` : ''}${unusual ? ` · ${unusual} changed` : ''}`;
  const indicator = $('#issue-indicator');
  if (indicator) {
    indicator.hidden = issues === 0;
    indicator.textContent = `${issues} signal ${issues === 1 ? 'issue' : 'issues'}`;
  }
}

function renderDiagnostics() {
  if (!diagnostics) return;
  const wsdotCount = cameras.filter((c) => c.agency === 'wsdot' || c.collections?.includes('wsdot')).length;
  const sdotCount = cameras.length - wsdotCount;
  const incCount = activeIncidentCount();
  const incStatus = incidentsMeta
    ? `${incCount} (${incidentsMeta.wsdot?.ok ? 'WSDOT' : 'WSDOT err'} / ${incidentsMeta.seattle911?.ok ? '911' : '911 err'})`
    : `${incCount}`;
  diagnostics.innerHTML = `<div><span>Total cameras</span><strong>${cameras.length} (${sdotCount} SDOT · ${wsdotCount} WSDOT)</strong></div><div><span>Live streams</span><strong>${cameras.filter((c) => c.videoUrl).length}</strong></div><div><span>Active incidents</span><strong>${escapeHtml(incStatus)}</strong></div><div><span>Pinned</span><strong>${pinnedIds.size}</strong></div><div><span>Visual changes</span><strong>${unusualCount()}</strong></div><div><span>Signal issues · Sync</span><strong>${issueCount()} · ${new Date(lastSync).toLocaleTimeString()}</strong></div><div class="diagnostics-actions"><button id="refresh-feed" type="button" class="chip accent">Refresh feed</button><button id="refresh-pulse" type="button" class="chip">Refresh Pulse</button><button id="refresh-incidents" type="button" class="chip">Refresh incidents</button></div>`;
  $('#refresh-feed')?.addEventListener('click', () => loadCameras(true));
  $('#refresh-pulse')?.addEventListener('click', () => loadPulse(true));
  $('#refresh-incidents')?.addEventListener('click', () => loadIncidents(true));
}

function syncCollectionModeUi() {
  const isAll = collectionMode === 'all';
  const wrap = $('#match-toggle');
  if (wrap) wrap.hidden = activeCollections.length < 2;
  $('#match-all').classList.toggle('active', isAll);
  $('#match-all').setAttribute('aria-pressed', String(isAll));
  $('#match-any').classList.toggle('active', !isAll);
  $('#match-any').setAttribute('aria-pressed', String(!isAll));
}

function setSettingsOpen(open, scrollToTop = false) {
  settings.hidden = !open;
  $('#settings-toggle')?.setAttribute('aria-expanded', String(open));
  const mobileBtn = $('#mobile-settings');
  if (mobileBtn) {
    mobileBtn.setAttribute('aria-expanded', String(open));
    mobileBtn.classList.toggle('active', open);
  }
  if (open) {
    renderDiagnostics();
    if (scrollToTop) scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }
  if (view === 'map' && map) requestAnimationFrame(() => map?.resize());
}

function syncSourceControls() {
  const isArc = source === 'arcgis';
  const isWsdot = source === 'wsdot';
  const isSdot = source === 'sdot';
  $('#source-arcgis')?.classList.toggle('active', isArc);
  $('#source-arcgis')?.setAttribute('aria-pressed', String(isArc));
  $('#source-wsdot')?.classList.toggle('active', isWsdot);
  $('#source-wsdot')?.setAttribute('aria-pressed', String(isWsdot));
  $('#source-sdot')?.classList.toggle('active', isSdot);
  $('#source-sdot')?.setAttribute('aria-pressed', String(isSdot));
  const urlInput = $('#arcgis-url');
  if (urlInput) urlInput.disabled = !isArc;
}

function updateUrl() {
  const params = new URLSearchParams();
  if (search.value) params.set('q', search.value);
  if (activeCollections.length) params.set('collections', activeCollections.join(','));
  if (collectionMode === 'any') params.set('filterMode', 'any');
  if (pinnedIds.size > 0 && (sharedPinsMode || activeCollections.includes('pinned'))) {
    params.set('pinned', [...pinnedIds].join(','));
  }
  if (focusedId) params.set('camera', focusedId);
  if (view === 'map' || view === 'wall') params.set('view', view);
  if ((hasUrlDensity || sharedPinsMode) && view === 'wall' && wallDensity !== 'm') {
    params.set('density', wallDensity);
  }
  history.replaceState(null, '', `${location.pathname}${params.size ? `?${params}` : ''}`);
}
function hydrateUrl() {
  const params = new URLSearchParams(location.search);
  search.value = params.get('q') || '';
  if (searchClear) searchClear.hidden = !search.value;
  activeCollections = (params.get('collections') || '').split(',').filter((id) => COLLECTIONS.some(([known]) => known === id));
  const pinnedParam = params.get('pinned');
  if (pinnedParam) {
    const urlPins = [...new Set(pinnedParam.split(',').map((id) => id.trim()).filter(Boolean))].slice(0, 50);
    if (urlPins.length) {
      pinnedIds.clear();
      urlPins.forEach((id) => pinnedIds.add(id));
      sharedPinsMode = true;
      if (!params.has('collections')) activeCollections = ['pinned'];
    }
  }
  collectionMode = params.get('filterMode') === 'any' ? 'any' : 'all';
  focusedId = params.get('camera');
  const v = params.get('view');
  view = v === 'map' ? 'map' : v === 'wall' ? 'wall' : 'grid';
  const densityParam = params.get('density');
  if (densityParam === 's' || densityParam === 'm' || densityParam === 'l') {
    wallDensity = densityParam;
    hasUrlDensity = true;
  }
}

function updateWallClock() {
  const text = formatPacificClock();
  const c1 = $('#wall-clock');
  const c2 = $('#theater-clock');
  if (c1) c1.textContent = text;
  if (c2) c2.textContent = text;
}
function syncWallClock() {
  const shouldRun = view === 'wall' && !document.hidden;
  const clockEl = $('#wall-clock');
  if (clockEl) clockEl.hidden = view !== 'wall';
  if (shouldRun) {
    updateWallClock();
    if (!wallClockTimer) wallClockTimer = setInterval(updateWallClock, 1000);
  } else if (wallClockTimer) {
    clearInterval(wallClockTimer);
    wallClockTimer = null;
  }
}

function setWallDensity(next, persist = true) {
  if (next !== 's' && next !== 'm' && next !== 'l') return;
  wallDensity = next;
  if (persist) {
    hasUrlDensity = false;
    saveWallDensity(next);
  }
  document.body.dataset.wallDensity = next;
  document.querySelectorAll('button[data-wall-density]').forEach((btn) => {
    const active = btn.dataset.wallDensity === next;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  if (view === 'wall') {
    const target = initialVisibleCount();
    if (visible < target) {
      visible = target;
      renderGrid(false);
    }
    updateUrl();
  }
}

function setTheater(active, toggleFullscreen = true) {
  if (active && view !== 'wall') setView('wall');
  theaterActive = Boolean(active);
  document.body.classList.toggle('is-theater', theaterActive);
  const hud = $('#theater-hud');
  if (hud) hud.hidden = !theaterActive;
  const toggleBtn = $('#theater-toggle');
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-pressed', String(theaterActive));
    toggleBtn.classList.toggle('active', theaterActive);
  }
  if (theaterActive) {
    setSettingsOpen(false);
    updateWallClock();
    if (toggleFullscreen && !document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    }
  } else if (toggleFullscreen && document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  }
}

function catalogSignature(list) {
  return list
    .map((camera) => [
      camera.id,
      camera.label,
      camera.agency || '',
      camera.direction || '',
      camera.imagePath,
      camera.videoUrl || '',
      camera.directVideoUrl || '',
      camera.lat ?? '',
      camera.lng ?? '',
      camera.status || '',
      Array.isArray(camera.collections) ? camera.collections.join(',') : '',
    ].join('\t'))
    .join('\n');
}

async function loadCameras(force = false) {
  sourceError.textContent = '';
  const url = new URL('/api/cameras', location.origin);
  url.searchParams.set('source', source);
  if (source === 'arcgis' && featureService !== DEFAULT_ARCGIS) url.searchParams.set('arcgis', featureService);
  if (force) url.searchParams.set('_', Date.now());
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Feed returned ${response.status}`);
    const next = await response.json();
    if (!Array.isArray(next)) throw new Error('Unexpected camera payload');
    const upgradingBootstrap = !catalogReady && source === 'arcgis' && !force && featureService === DEFAULT_ARCGIS;
    const isBackgroundRefresh = catalogReady && !force;
    if (isBackgroundRefresh && catalogSignature(cameras) === catalogSignature(next)) {
      lastSync = Date.now();
      if (!settings.hidden) renderDiagnostics();
      return;
    }
    const prevVisible = visible;
    cameras = next;
    window.__CAMERAS__ = next;
    catalogReady = true;
    lastSync = Date.now();
    computeIncidentJoins();
    if (upgradingBootstrap && !search.value && !activeCollections.length && !pinnedIds.size && isTileView()) {
      filtered = cameras;
      visible = initialVisibleCount();
      renderGrid(false);
      renderCollections();
      updateCounts();
      updateObservationBadges();
      updateUrl();
    } else {
      refilter();
      if (isBackgroundRefresh && isTileView() && prevVisible > visible) {
        visible = Math.min(prevVisible, filtered.length);
        renderGrid(false);
        if (liveGridEnabled) queueMicrotask(syncLiveGrid);
      }
    }
    if (incidents.length) renderPulse();
    if (!settings.hidden) renderDiagnostics();
  } catch (error) {
    sourceError.textContent = error instanceof Error ? error.message : 'Camera feed unavailable';
  }
}

function setView(next) {
  if (next !== 'grid' && next !== 'wall' && next !== 'map') return;
  if (next !== 'wall' && theaterActive) setTheater(false, true);
  view = next;
  const isMap = view === 'map';
  const isWall = view === 'wall';
  if (isMap) stopAllGridVideo();
  document.body.classList.toggle('is-wall', isWall);
  document.body.dataset.wallDensity = wallDensity;
  const wallControls = $('#wall-controls');
  if (wallControls) wallControls.hidden = !isWall;
  syncWallClock();

  if (isWall) {
    const minWall = initialVisibleCount();
    if (visible < minWall && filtered.length > visible) {
      visible = minWall;
      renderGrid(false);
    }
  }

  grid.hidden = isMap;
  sentinel.hidden = isMap || visible >= filtered.length;
  mapEl.hidden = !isMap;
  renderEmptyState();
  $('#grid-view')?.classList.toggle('active', view === 'grid');
  $('#grid-view')?.setAttribute('aria-pressed', String(view === 'grid'));
  $('#wall-view')?.classList.toggle('active', isWall);
  $('#wall-view')?.setAttribute('aria-pressed', String(isWall));
  $('#map-view')?.classList.toggle('active', isMap);
  $('#map-view')?.setAttribute('aria-pressed', String(isMap));
  document.querySelectorAll('[data-mobile-view]').forEach((button) => {
    const active = button.dataset.mobileView === view;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  updateUrl();
  if (isMap) ensureMap();
  else if (liveGridEnabled) queueMicrotask(syncLiveGrid);
}

function loadScript(src, integrity = null) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    if (integrity) {
      s.crossOrigin = 'anonymous';
      s.integrity = integrity;
    }
    s.src = src;
    s.onload = resolve;
    s.onerror = reject;
    document.head.append(s);
  });
}
function loadStyle(href, integrity = null) {
  if ([...document.styleSheets].some((s) => s.href === new URL(href, location.href).href)) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  if (integrity) {
    link.crossOrigin = 'anonymous';
    link.integrity = integrity;
  }
  link.href = href;
  document.head.append(link);
}
function ensureHlsScript() {
  if (window.Hls) return Promise.resolve();
  if (!hlsScriptPromise) {
    hlsScriptPromise = loadScript(
      'https://cdn.jsdelivr.net/npm/hls.js@1.6.15/dist/hls.min.js',
      'sha384-iZBI1/lW9u8FcBjxuQ8nPTsU7TXhZNtzkV8H3gQHSTgz+VYQoKWqGlBHqhO84alJ',
    ).catch((error) => {
      hlsScriptPromise = null;
      throw error;
    });
  }
  return hlsScriptPromise;
}

const SEATTLE_CENTER = [-122.3321, 47.612];
const SEATTLE_ZOOM = 11.4;
const OPENFREEMAP_DARK_STYLE = 'https://tiles.openfreemap.org/styles/dark';
const FALLBACK_RASTER_STYLE = {
  version: 8,
  sources: {
    esriBase: {
      type: 'raster',
      tiles: ['https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}'],
      tileSize: 256,
      attribution: '© Esri, HERE, Garmin, OpenStreetMap contributors',
    },
    esriLabels: {
      type: 'raster',
      tiles: ['https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}'],
      tileSize: 256,
    },
  },
  layers: [
    { id: 'esri-base', type: 'raster', source: 'esriBase' },
    { id: 'esri-labels', type: 'raster', source: 'esriLabels' },
  ],
};
let mapEventsBound = false;
let usedFallbackStyle = false;
let incidentMarkers = [];

function moveMapTo(options) {
  if (!map) return;
  if (prefersReducedMotion()) map.jumpTo(options);
  else map.flyTo(options);
}

function tuneBasemapContrast() {
  if (!map) return;
  const paintOverrides = [
    ['background', 'background-color', '#14161a'],
    ['water', 'fill-color', '#090c11'],
    ['waterway', 'line-color', '#090c11'],
    ['landuse_park', 'fill-color', '#161d19'],
    ['building', 'fill-color', '#191c22'],
    ['building', 'fill-outline-color', '#22262e'],
    ['highway_motorway_casing', 'line-color', '#525a66'],
    ['highway_motorway_inner', 'line-color', '#2a303a'],
    ['highway_major_casing', 'line-color', '#3c424d'],
    ['highway_major_inner', 'line-color', '#21252c'],
    ['highway_minor', 'line-color', '#242830'],
    ['highway_name_motorway', 'text-color', '#a8b3c2'],
    ['highway_name_motorway', 'text-halo-color', '#0a0a0c'],
    ['highway_name_motorway', 'text-halo-width', 1.2],
    ['highway_name_other', 'text-color', '#8e95a3'],
    ['highway_name_other', 'text-halo-color', '#0a0a0c'],
    ['water_name', 'text-color', '#5d6b7e'],
    ['water_name', 'text-halo-color', '#090c11'],
  ];
  for (const id of ['place_other', 'place_suburb', 'place_village', 'place_town', 'place_city', 'place_city_large']) {
    paintOverrides.push([id, 'text-color', '#b4bac6']);
    paintOverrides.push([id, 'text-halo-color', '#0a0a0c']);
  }
  for (const [layerId, prop, value] of paintOverrides) {
    if (!map.getLayer(layerId)) continue;
    try { map.setPaintProperty(layerId, prop, value); } catch {}
  }
}

function buildCameraGeoJson(list) {
  return {
    type: 'FeatureCollection',
    features: list.map((camera) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [camera.lng, camera.lat] },
      properties: {
        id: camera.id,
        label: camera.label,
        live: Boolean(camera.videoUrl),
        changed: isUnusual(camera),
        issue: Boolean(getHealth(camera).lastImageError || getHealth(camera).lastStreamError),
      },
    })),
  };
}

function buildIncidentLinesGeoJson(list) {
  return {
    type: 'FeatureCollection',
    features: list
      .filter((inc) => inc.activeNow && Array.isArray(inc.line) && inc.line.length >= 2)
      .map((inc) => ({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: inc.line },
        properties: {
          id: inc.id,
          severity: inc.severity,
          activeIncident: inc.id === activeIncidentId,
        },
      })),
  };
}

function updateSelectedMapHalo() {
  if (!map || !mapSourceReady || !map.getLayer('camera-points-selected')) return;
  map.setFilter('camera-points-selected', ['==', ['get', 'id'], selectedMapCameraId || '']);
}

function closeMapPreview() {
  selectedMapCameraId = null;
  updateSelectedMapHalo();
  mapEl?.classList.remove('has-preview');
  const preview = $('#map-preview');
  if (preview) {
    preview.hidden = true;
    preview.innerHTML = '';
  }
}

function openMapPreview(id) {
  const camera = cameraById(id);
  if (!camera || !mapEl) return;
  selectedMapCameraId = id;
  updateSelectedMapHalo();
  mapEl.classList.add('has-preview');
  let preview = $('#map-preview');
  if (!preview) {
    mapEl.insertAdjacentHTML('beforeend', '<aside id="map-preview" class="map-preview" aria-label="Camera preview" hidden></aside>');
    preview = $('#map-preview');
  }
  const obs = pulseObservation(camera);
  const nearEntry = incidentsByCamera.get(camera.id)?.[0];
  const pinned = pinnedIds.has(camera.id);
  const metaText = obs
    ? `Visual change ${obs.score}/100 · ${obs.display?.headline || obs.reason || 'Observed change'}`
    : nearEntry
      ? `${shortIncidentKind(nearEntry.incident.kind)} (${formatMiles(nearEntry.distanceKm)}) · ${nearEntry.incident.title}`
      : camera.videoUrl
        ? 'Live HLS stream available'
        : camera.agency === 'wsdot'
          ? 'WSDOT highway camera'
          : 'SDOT snapshot camera';
  preview.hidden = false;
  preview.innerHTML = `<div class="map-preview-media"><img src="${imageUrl(camera, 480, true)}" alt="${escapeHtml(camera.label)}" width="480" height="270"><button type="button" class="map-preview-close" data-close-preview aria-label="Close camera preview">×</button></div><div class="map-preview-body"><div class="map-preview-head"><strong>${escapeHtml(camera.label)}</strong><button type="button" class="card-pin ${pinned ? 'is-pinned' : ''}" data-pin-camera="${escapeHtml(camera.id)}" aria-pressed="${pinned}" aria-label="${pinned ? 'Unpin' : 'Pin'} ${escapeHtml(camera.label)}" title="${pinned ? 'Unpin camera' : 'Pin camera'}">${pinned ? '★' : '☆'}</button></div><p class="map-preview-meta">${escapeHtml(metaText)}</p><div class="map-preview-actions"><button type="button" class="chip accent" data-preview-inspect="${escapeHtml(camera.id)}">Inspect &amp; Time Machine →</button></div></div>`;
  preview.querySelector('[data-close-preview]')?.addEventListener('click', closeMapPreview);
  preview.querySelector('[data-pin-camera]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    togglePin(camera.id);
  });
  preview.querySelector('[data-preview-inspect]')?.addEventListener('click', () => openFocus(camera.id));
  if (Number.isFinite(camera.lat) && Number.isFinite(camera.lng)) {
    moveMapTo({ center: [camera.lng, camera.lat], zoom: Math.max(map.getZoom(), 13) });
  }
}

let lastClusterSignature = '';
let clusterSyncQueued = false;

function scheduleClusterSync() {
  if (clusterSyncQueued) return;
  clusterSyncQueued = true;
  requestAnimationFrame(() => {
    clusterSyncQueued = false;
    syncClusterMarkers();
  });
}

function syncClusterMarkers(force = false) {
  if (!map || !mapSourceReady || !map.getLayer('camera-clusters')) return;
  const features = map.queryRenderedFeatures({ layers: ['camera-clusters'] });
  const clusters = [];
  const seen = new Set();
  for (const feature of features) {
    const props = feature.properties;
    if (!props?.cluster) continue;
    const clusterId = props.cluster_id;
    if (seen.has(clusterId)) continue;
    seen.add(clusterId);
    const changedCount = Number(props.changedCount || 0);
    clusters.push({
      clusterId,
      lng: feature.geometry.coordinates[0],
      lat: feature.geometry.coordinates[1],
      count: Number(props.point_count || 0),
      abbreviated: String(props.point_count_abbreviated || props.point_count || 0),
      changedCount,
      hasChanged: changedCount > 0,
    });
  }
  const signature = clusters.map((c) => `${c.clusterId}:${c.count}:${c.hasChanged ? 1 : 0}`).sort().join('|');
  if (!force && signature === lastClusterSignature) return;
  lastClusterSignature = signature;

  clusterMarkers.forEach((marker) => marker.remove());
  clusterMarkers = [];
  for (const cluster of clusters) {
    const el = document.createElement('button');
    el.type = 'button';
    const sizeClass = cluster.count >= 80 ? 'is-lg' : cluster.count >= 25 ? 'is-md' : '';
    el.className = `map-cluster ${sizeClass} ${cluster.hasChanged ? 'has-changed' : ''}`.trim();
    el.textContent = cluster.abbreviated;
    el.setAttribute('aria-label', `Zoom into cluster of ${cluster.count} cameras`);
    el.title = `${cluster.count} cameras${cluster.changedCount ? ` (${cluster.changedCount} changed)` : ''} — click to zoom in`;
    el.addEventListener('click', async (event) => {
      event.stopPropagation();
      const src = map.getSource('cameras');
      if (!src) return;
      try {
        const zoom = await src.getClusterExpansionZoom(cluster.clusterId);
        moveMapTo({ center: [cluster.lng, cluster.lat], zoom: Math.min(16, zoom + 0.5) });
      } catch {
        moveMapTo({ center: [cluster.lng, cluster.lat], zoom: Math.min(16, map.getZoom() + 2) });
      }
    });
    clusterMarkers.push(new maplibregl.Marker({ element: el }).setLngLat([cluster.lng, cluster.lat]).addTo(map));
  }
}

function setupMapLayers() {
  if (!map || map.getSource('cameras')) return;
  tuneBasemapContrast();
  map.addSource('incident-lines', {
    type: 'geojson',
    data: buildIncidentLinesGeoJson([]),
  });
  map.addLayer({
    id: 'incident-lines-layer',
    type: 'line',
    source: 'incident-lines',
    layout: {
      'line-cap': 'round',
      'line-join': 'round',
    },
    paint: {
      'line-width': ['case', ['==', ['get', 'activeIncident'], true], 5, 3],
      'line-color': ['case', ['==', ['get', 'severity'], 'high'], '#e5484d', '#e89c31'],
      'line-opacity': 0.84,
      'line-dasharray': [2, 1.5],
    },
  });
  map.addSource('cameras', {
    type: 'geojson',
    data: buildCameraGeoJson([]),
    cluster: true,
    clusterMaxZoom: 13,
    clusterRadius: 32,
    clusterProperties: {
      changedCount: ['+', ['case', ['get', 'changed'], 1, 0]],
    },
  });
  map.addLayer({
    id: 'camera-clusters',
    type: 'circle',
    source: 'cameras',
    filter: ['has', 'point_count'],
    paint: {
      'circle-radius': 18,
      'circle-opacity': 0.01,
    },
  });
  map.addLayer({
    id: 'camera-points',
    type: 'circle',
    source: 'cameras',
    filter: ['!', ['has', 'point_count']],
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 6, 14, 8],
      'circle-color': [
        'case',
        ['get', 'issue'], '#f26464',
        ['get', 'changed'], '#e89c31',
        ['get', 'live'], '#f2f2f5',
        '#0a0a0c',
      ],
      'circle-stroke-width': 2,
      'circle-stroke-color': [
        'case',
        ['get', 'issue'], '#f26464',
        ['get', 'changed'], '#e89c31',
        ['get', 'live'], '#0a0a0c',
        '#c8c8d2',
      ],
    },
  });
  map.addLayer({
    id: 'camera-points-selected',
    type: 'circle',
    source: 'cameras',
    filter: ['==', ['get', 'id'], ''],
    paint: {
      'circle-radius': 13,
      'circle-color': 'transparent',
      'circle-stroke-width': 3,
      'circle-stroke-color': '#68b5ff',
    },
  });

  if (!mapEventsBound) {
    mapEventsBound = true;
    map.on('mouseenter', 'camera-points', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'camera-points', () => { map.getCanvas().style.cursor = ''; });
    map.on('mouseenter', 'incident-lines-layer', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'incident-lines-layer', () => { map.getCanvas().style.cursor = ''; });
    map.on('click', 'camera-points', (event) => {
      const id = event.features?.[0]?.properties?.id;
      if (id) openMapPreview(id);
    });
    map.on('click', 'incident-lines-layer', (event) => {
      const id = event.features?.[0]?.properties?.id;
      if (id) openIncidentOnMap(id);
    });
    map.on('click', (event) => {
      const queryLayers = ['camera-points', 'camera-clusters', 'incident-lines-layer'].filter((id) => map.getLayer(id));
      const hit = queryLayers.length ? map.queryRenderedFeatures(event.point, { layers: queryLayers }) : [];
      if (!hit.length) closeMapPreview();
    });
    map.on('render', scheduleClusterSync);
    map.on('moveend', () => syncClusterMarkers(false));
    map.on('idle', () => syncClusterMarkers(false));
  }
  mapSourceReady = true;
  renderMapMarkers();
}

async function ensureMap() {
  if (map) {
    renderMapMarkers();
    requestAnimationFrame(() => map?.resize());
    return;
  }
  if (!mapReadyPromise) {
    mapReadyPromise = (async () => {
      mapEl.innerHTML = '<div class="map-loading">Loading map…</div>';
      loadStyle(
        'https://unpkg.com/maplibre-gl@5.19.0/dist/maplibre-gl.css',
        'sha384-MGCxhspF/+ufueUgol3FDkiAYQbpSNRhBT0VWHJt64U8qIy9qlnXWx8LAbj6niPH',
      );
      await loadScript(
        'https://unpkg.com/maplibre-gl@5.19.0/dist/maplibre-gl.js',
        'sha384-pEfbADcwebVj4NNOvWFLUkm+FiGTICE5bChpV647czG7OpSqcHNgxM8QawfAkbRO',
      );
      mapEl.innerHTML = '<div id="map-canvas"></div><div class="map-hud"><strong id="map-count"></strong><button id="fit-map" type="button" class="chip">Fit cameras</button><button id="seattle-map" type="button" class="chip">Seattle</button><button id="map-reset-filters" type="button" class="chip accent" hidden>Reset filters</button></div><div class="map-legend" aria-label="Map marker legend"><span><i class="legend-dot" aria-hidden="true"></i>Still</span><span><i class="legend-dot is-live" aria-hidden="true"></i>Stream</span><span><i class="legend-dot is-changed" aria-hidden="true"></i>Changed</span><span><i class="legend-dot is-issue" aria-hidden="true"></i>Issue</span><span><i class="legend-dot is-incident" aria-hidden="true"></i>Incident</span></div>';
      map = new maplibregl.Map({
        container: 'map-canvas',
        center: SEATTLE_CENTER,
        zoom: SEATTLE_ZOOM,
        minZoom: 8.5,
        maxZoom: 18,
        attributionControl: true,
        style: OPENFREEMAP_DARK_STYLE,
      });
      map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
      $('#fit-map').addEventListener('click', fitMap);
      $('#seattle-map').addEventListener('click', () => moveMapTo({ center: SEATTLE_CENTER, zoom: SEATTLE_ZOOM }));
      $('#map-reset-filters').addEventListener('click', () => {
        search.value = '';
        activeCollections = [];
        refilter();
      });
      map.on('style.load', setupMapLayers);
      map.on('error', () => {
        if (!usedFallbackStyle && !mapSourceReady) {
          usedFallbackStyle = true;
          mapSourceReady = false;
          map.setStyle(FALLBACK_RASTER_STYLE);
        }
      });
    })().catch((error) => {
      mapReadyPromise = null;
      mapEl.innerHTML = `<div class="empty"><strong>Map failed to load</strong><p>${escapeHtml(error.message || String(error))}</p></div>`;
    });
  }
  return mapReadyPromise;
}

function renderMapMarkers() {
  if (!map) return;
  mapMarkers.forEach((marker) => marker.remove());
  mapMarkers = [];
  incidentMarkers.forEach((marker) => marker.remove());
  incidentMarkers = [];

  const filteredMappable = filtered.filter((camera) => Number.isFinite(camera.lat) && Number.isFinite(camera.lng));
  const activeEvent = pulseEventById(activePulseEventId);
  const activeIncident = incidentById(activeIncidentId);
  const eventMembers = activeEvent
    ? pulseEventCameras(activeEvent)
    : activeIncident
      ? (camerasByIncident.get(activeIncident.id) || [])
        .map((entry) => entry.camera)
        .filter((camera) => Number.isFinite(camera.lat) && Number.isFinite(camera.lng))
      : [];
  const highlightedIds = new Set(eventMembers.map((c) => c.id));
  const hasHighlight = Boolean(activeEvent || activeIncident);
  const mappable = hasHighlight
    ? [...new Map([...filteredMappable, ...eventMembers].map((camera) => [camera.id, camera])).values()]
    : filteredMappable;
  const activeIncidents = incidents.filter((item) => item.activeNow);

  const countEl = $('#map-count');
  if (countEl) {
    if (activeEvent) {
      countEl.textContent = `${eventMembers.length} in active area · ${filteredMappable.length} filtered`;
    } else if (activeIncident) {
      countEl.textContent = `${eventMembers.length} near incident · ${activeIncidents.length} active incidents`;
    } else {
      countEl.textContent = `${mappable.length} cameras${activeIncidents.length ? ` · ${activeIncidents.length} active incidents` : ''}`;
    }
  }
  const resetBtn = $('#map-reset-filters');
  if (resetBtn) resetBtn.hidden = !(filtered.length === 0 && (search.value.trim() || activeCollections.length));

  if (selectedMapCameraId && !mappable.some((camera) => camera.id === selectedMapCameraId)) {
    closeMapPreview();
  }

  if (mapSourceReady) {
    const src = map.getSource('cameras');
    if (src) src.setData(buildCameraGeoJson(hasHighlight ? mappable.filter((c) => !highlightedIds.has(c.id)) : mappable));
    if (map.getLayer('camera-points')) {
      map.setPaintProperty('camera-points', 'circle-opacity', hasHighlight ? 0.28 : 1);
      map.setPaintProperty('camera-points', 'circle-stroke-opacity', hasHighlight ? 0.28 : 1);
    }
    const lineSrc = map.getSource('incident-lines');
    if (lineSrc) lineSrc.setData(buildIncidentLinesGeoJson(incidents));
    updateSelectedMapHalo();
    map.once('idle', syncClusterMarkers);
    syncClusterMarkers();
  }

  // Render active Pulse or Incident member cameras as high-priority DOM buttons above clusters
  for (const camera of eventMembers) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = `camera-marker ${camera.videoUrl ? 'live' : ''} ${getHealth(camera).lastImageError ? 'issue' : ''} ${isUnusual(camera) ? 'changed' : ''} event-active`;
    el.title = camera.label;
    el.setAttribute('aria-label', `${activeIncident ? 'Incident nearby camera' : 'Active area camera'}: ${camera.label}`);
    el.addEventListener('click', (event) => {
      event.stopPropagation();
      openMapPreview(camera.id);
    });
    mapMarkers.push(new maplibregl.Marker({ element: el }).setLngLat([camera.lng, camera.lat]).addTo(map));
  }

  // Render active road incident markers (WSDOT + Seattle 911)
  for (const incident of activeIncidents) {
    if (!Number.isFinite(incident.lat) || !Number.isFinite(incident.lng)) continue;
    const el = document.createElement('button');
    el.type = 'button';
    const isSelected = incident.id === activeIncidentId;
    el.className = `incident-marker${isSelected ? ' is-selected' : ''}`;
    el.dataset.severity = incident.severity;
    el.dataset.kind = incident.kind;
    el.title = `${incident.sourceLabel}: ${incident.title}`;
    el.setAttribute('aria-label', `${incident.sourceLabel} ${incident.category}: ${incident.title}`);
    el.innerHTML = '<span class="incident-diamond" aria-hidden="true">!</span>';
    el.addEventListener('click', (event) => {
      event.stopPropagation();
      openIncidentOnMap(incident.id);
    });
    incidentMarkers.push(new maplibregl.Marker({ element: el }).setLngLat([incident.lng, incident.lat]).addTo(map));
  }

  renderPulseEventHud();
  renderIncidentHud();
}

function fitMap() {
  if (!map) return;
  const points = filtered.filter((camera) => Number.isFinite(camera.lat) && Number.isFinite(camera.lng));
  if (!points.length) return;
  const bounds = new maplibregl.LngLatBounds();
  points.forEach((camera) => bounds.extend([camera.lng, camera.lat]));
  map.fitBounds(bounds, { padding: 72, maxZoom: 14, duration: prefersReducedMotion() ? 0 : 600 });
}

function nearest(camera, limit = 4) {
  if (!Number.isFinite(camera.lat) || !Number.isFinite(camera.lng)) return [];
  return cameras
    .filter((candidate) => candidate.id !== camera.id && Number.isFinite(candidate.lat) && Number.isFinite(candidate.lng))
    .map((candidate) => ({ candidate, d: Math.hypot(candidate.lat - camera.lat, candidate.lng - camera.lng) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map((item) => item.candidate);
}

function videoCandidates(camera) {
  const urls = [camera.directVideoUrl, camera.videoUrl].filter(Boolean);
  return [...new Set(urls)];
}
function withTimeout(promise, ms, message = 'Video connection timed out') {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
async function attachHls(video, camera, onFatal) {
  const sources = videoCandidates(camera);
  if (!sources.length) throw new Error('No video source');
  const canPlayNative = Boolean(video.canPlayType('application/vnd.apple.mpegurl'));
  if (!canPlayNative) {
    await ensureHlsScript();
    if (!window.Hls?.isSupported()) throw new Error('HLS playback is not supported');
  }

  let destroyed = false;
  let sourceIndex = 0;
  let instance = null;

  const onNativeError = () => {
    if (destroyed) return;
    if (sourceIndex + 1 < sources.length) {
      sourceIndex += 1;
      cleanupCurrent();
      attachCurrent();
      video.play().catch(() => {});
      return;
    }
    onFatal?.(new Error('Native HLS playback error'));
  };

  const cleanupCurrent = () => {
    if (instance) {
      try { instance.destroy(); } catch {}
      instance = null;
    }
    video.removeEventListener('error', onNativeError);
  };

  const attachCurrent = () => {
    if (destroyed) return;
    const streamSource = sources[sourceIndex];
    if (canPlayNative) {
      video.addEventListener('error', onNativeError);
      video.src = streamSource;
      return;
    }
    instance = new Hls({ enableWorker: true, lowLatencyMode: false });
    instance.loadSource(streamSource);
    instance.attachMedia(video);
    instance.on(Hls.Events.ERROR, (_event, data) => {
      if (destroyed || !data?.fatal) return;
      if (sourceIndex + 1 < sources.length) {
        sourceIndex += 1;
        cleanupCurrent();
        attachCurrent();
        video.play().catch(() => {});
        return;
      }
      onFatal?.(data);
    });
  };

  attachCurrent();

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cleanupCurrent();
      try { video.pause(); } catch {}
      video.removeAttribute('src');
      try { video.load(); } catch {}
    },
  };
}

function setFocusStreamStatus(message, isError = false, camera = null) {
  const banner = $('#focus-stream-status');
  if (!banner) return;
  if (!message) {
    banner.hidden = true;
    banner.innerHTML = '';
    return;
  }
  banner.classList.toggle('is-error', isError);
  banner.innerHTML = `<span>${escapeHtml(message)}</span>${isError && camera ? '<button id="retry-focus-stream" type="button" class="chip">Retry stream</button>' : ''}`;
  banner.hidden = false;
  if (isError && camera) {
    $('#retry-focus-stream')?.addEventListener('click', () => setupVideo(camera));
  }
}

async function setupVideo(camera) {
  if (!videoCandidates(camera).length) return;
  const video = $('#focus-video');
  const fallbackImg = $('#focus-snapshot-fallback');
  if (!video) return;
  destroyVideo();
  video.hidden = false;
  if (fallbackImg) fallbackImg.hidden = true;
  setFocusStreamStatus('Connecting live stream…', false);

  const handleFailure = () => {
    noteHealth(camera, 'stream-error');
    destroyVideo();
    if (focusedId !== camera.id || timeMachineMode !== 'now') return;
    video.hidden = true;
    if (fallbackImg) {
      fallbackImg.src = imageUrl(camera, 960, true, true);
      fallbackImg.hidden = false;
    }
    setFocusStreamStatus('Live stream offline — showing latest snapshot', true, camera);
  };

  video.onplaying = () => { if (focusedId === camera.id && timeMachineMode === 'now') setFocusStreamStatus('', false); };
  video.oncanplay = () => { if (focusedId === camera.id && timeMachineMode === 'now') setFocusStreamStatus('', false); };

  try {
    hls = await attachHls(video, camera, handleFailure);
    if (focusedId !== camera.id || timeMachineMode !== 'now') { destroyVideo(); return; }
    await withTimeout(video.play(), 8000);
    if (focusedId === camera.id && timeMachineMode === 'now') setFocusStreamStatus('', false);
  } catch (error) {
    if (focusedId !== camera.id || timeMachineMode !== 'now') return;
    if (error && error.name === 'NotAllowedError') {
      setFocusStreamStatus('Press play to start live stream', false);
      return;
    }
    handleFailure();
  }
}
function destroyVideo() {
  if (hls) {
    hls.destroy();
    hls = null;
  }
  const video = $('#focus-video');
  if (video) {
    video.onplaying = null;
    video.oncanplay = null;
    video.onerror = null;
    try { video.pause(); } catch {}
    video.removeAttribute('src');
    try { video.load(); } catch {}
  }
}

function updateGridPlayerUi(id, playing) {
  const cardEl = grid.querySelector(`.camera-card[data-camera-id="${CSS.escape(id)}"]`);
  if (!cardEl) return;
  cardEl.classList.toggle('is-live', playing);
  const button = cardEl.querySelector('[data-grid-play]');
  const badge = cardEl.querySelector('.live-badge');
  if (button) {
    button.classList.remove('is-connecting');
    button.classList.toggle('is-playing', playing);
    button.setAttribute('aria-label', `${playing ? 'Stop' : 'Play'} live video for ${cameraById(id)?.label || 'camera'}`);
    button.querySelector('.play-icon').textContent = playing ? '■' : '▶';
    button.querySelector('.play-label').textContent = playing ? 'Stop' : 'Live';
  }
  if (badge) badge.hidden = !playing;
}
function stopGridVideo(id) {
  const player = gridPlayers.get(id);
  if (!player) return;
  player.hls?.destroy();
  try { player.video.pause(); } catch {}
  player.video.removeAttribute('src');
  player.video.load();
  player.video.remove();
  const cardEl = grid.querySelector(`.camera-card[data-camera-id="${CSS.escape(id)}"]`);
  const img = cardEl?.querySelector('.image-shell img');
  if (img) img.hidden = false;
  gridPlayers.delete(id);
  updateGridPlayerUi(id, false);
}
function stopAllGridVideo() { [...gridPlayers.keys()].forEach(stopGridVideo); }
async function startGridVideo(id, mode = 'manual') {
  if (gridPlayers.has(id)) return;
  const camera = cameraById(id);
  const cardEl = grid.querySelector(`.camera-card[data-camera-id="${CSS.escape(id)}"]`);
  if (!camera || !videoCandidates(camera).length || !cardEl) return;
  const shell = cardEl.querySelector('.image-shell');
  const img = shell?.querySelector('img');
  if (!shell || !img) return;
  const video = document.createElement('video');
  video.className = 'grid-video';
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.preload = 'none';
  video.poster = imageUrl(camera, 480, true);
  video.setAttribute('aria-label', `Live video for ${camera.label}`);
  shell.insertBefore(video, shell.firstChild);
  const player = { video, hls: null, mode };
  gridPlayers.set(id, player);
  const button = cardEl.querySelector('[data-grid-play]');
  if (button) {
    button.classList.add('is-connecting');
    button.querySelector('.play-icon').textContent = '…';
    button.querySelector('.play-label').textContent = 'Loading';
    button.setAttribute('aria-label', `Connecting live video for ${camera.label}`);
  }
  try {
    const handle = await attachHls(video, camera, () => { noteHealth(camera, 'stream-error'); stopGridVideo(id); });
    if (!gridPlayers.has(id)) {
      handle.destroy();
      return;
    }
    player.hls = handle;
    await withTimeout(video.play(), 8000);
    if (!gridPlayers.has(id)) return;
    img.hidden = true;
    if (button) button.classList.remove('is-connecting');
    updateGridPlayerUi(id, true);
  } catch {
    noteHealth(camera, 'stream-error');
    stopGridVideo(id);
  }
}
function syncLiveGrid() {
  if (!liveGridEnabled || grid.hidden || document.hidden || modal.open) return;
  const nearViewport = [...grid.querySelectorAll('.camera-card')]
    .map((cardEl) => {
      const rect = cardEl.getBoundingClientRect();
      return rect.bottom >= -120 && rect.top <= innerHeight + 720 ? cameraById(cardEl.dataset.cameraId) : null;
    })
    .filter((camera) => camera && videoCandidates(camera).length);
  const candidates = [...visibleCards].map(cameraById).filter((camera) => camera && videoCandidates(camera).length).concat(nearViewport);
  const autoCandidates = [...new Map(candidates.map((camera) => [camera.id, camera])).values()].slice(0, MAX_AUTO_LIVE);
  const target = new Set(autoCandidates.map((camera) => camera.id));
  for (const [id, player] of gridPlayers) if (player.mode === 'auto' && !target.has(id)) stopGridVideo(id);
  for (const camera of autoCandidates) if (!gridPlayers.has(camera.id)) startGridVideo(camera.id, 'auto');
}
function setLiveGrid(enabled) {
  liveGridEnabled = enabled;
  if (!enabled) {
    for (const [id, player] of [...gridPlayers]) {
      if (player.mode === 'auto') stopGridVideo(id);
    }
  } else {
    queueMicrotask(syncLiveGrid);
    requestAnimationFrame(syncLiveGrid);
  }
  const theaterLive = $('#theater-live-grid');
  if (theaterLive) {
    theaterLive.classList.toggle('active', liveGridEnabled);
    theaterLive.setAttribute('aria-pressed', String(liveGridEnabled));
    theaterLive.innerHTML = `<i class="rec-dot" aria-hidden="true"></i>${liveGridEnabled ? 'Live Grid on' : 'Live Grid'}`;
  }
  renderCollections();
}

/* Traffic Time Machine */
function setTimeMachineMode(mode) {
  timeMachineMode = mode;
  const pairs = [
    ['#history-now', mode === 'now'],
    ['#history-compare', mode === 'compare'],
    ['#history-timelapse', mode === 'timelapse'],
  ];
  for (const [selector, active] of pairs) {
    const btn = $(selector);
    if (!btn) continue;
    btn.classList.toggle('active', active);
    btn.classList.toggle('accent', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

function stopTimelapse() {
  timelapseRunId += 1;
  if (timelapseTimer) { clearTimeout(timelapseTimer); timelapseTimer = null; }
  const overlay = historyOverlay();
  if (overlay) {
    overlay.onload = null;
    overlay.onerror = null;
  }
  const button = $('#history-timelapse');
  if (button) button.textContent = 'Timelapse';
}
function timeLabel(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
function historyOverlay() { return $('#history-frame'); }
function hideComparison() {
  $('#compare-stage')?.remove();
  $('#compare-scrubber')?.closest('.compare-control')?.remove();
}
function showCurrentFocus(camera) {
  stopTimelapse();
  hideComparison();
  setTimeMachineMode('now');
  const overlay = historyOverlay();
  if (overlay) overlay.hidden = true;
  const scrub = $('#history-scrubber');
  if (scrub && focusHistory?.frames?.length) scrub.value = String(focusHistory.frames.length);
  const label = $('#history-current-label');
  if (label) label.textContent = 'Now';
  setFocusStreamStatus('', false);
  if (camera.videoUrl) setupVideo(camera);
}
function showHistoryFrame(camera, index) {
  if (!focusHistory || focusHistory.cameraId !== camera.id || !focusHistory.frames.length) return;
  if (index >= focusHistory.frames.length) {
    showCurrentFocus(camera);
    return;
  }
  stopTimelapse();
  hideComparison();
  destroyVideo();
  setFocusStreamStatus('', false);
  const clamped = Math.max(0, Math.min(index, focusHistory.frames.length - 1));
  const frame = focusHistory.frames[clamped];
  focusHistory.index = clamped;
  setTimeMachineMode('history');
  const overlay = historyOverlay();
  if (!overlay) return;
  overlay.onload = () => {
    if (focusedId === camera.id && timeMachineMode === 'history') setFocusStreamStatus('', false);
  };
  overlay.onerror = () => {
    if (focusedId !== camera.id || timeMachineMode !== 'history') return;
    overlay.hidden = true;
    setFocusStreamStatus(`Historical frame unavailable for ${timeLabel(frame.capturedAt)}`, true);
  };
  overlay.src = frame.imageUrl;
  overlay.hidden = false;
  const scrub = $('#history-scrubber');
  if (scrub) scrub.value = String(clamped);
  const label = $('#history-current-label');
  if (label) label.textContent = timeLabel(frame.capturedAt);
}

function findFrameIndexNear(frames, targetTs) {
  let bestIndex = 0;
  let bestDist = Infinity;
  for (let i = 0; i < frames.length; i++) {
    const dist = Math.abs(frames[i].capturedAt - targetTs);
    if (dist < bestDist) { bestDist = dist; bestIndex = i; }
  }
  return bestIndex;
}

function pickComparisonIndex(camera, frames) {
  if (frames.length <= 1) return 0;
  if (timeMachineMode === 'history' && focusHistory.index < frames.length - 1) return focusHistory.index;
  const primaryIncident = incidentsByCamera.get(camera.id)?.[0]?.incident;
  if (primaryIncident && primaryIncident.reportedAt >= frames[0].capturedAt - 30 * 60 * 1000) {
    const idx = findFrameIndexNear(frames, primaryIncident.reportedAt - 10 * 60 * 1000);
    if (idx < frames.length - 1) return idx;
  }
  const obsBefore = pulseObservation(camera)?.evidence?.beforeCapturedAt;
  if (obsBefore) {
    const idx = findFrameIndexNear(frames, obsBefore);
    if (idx < frames.length - 1) return idx;
  }
  const target = frames[frames.length - 1].capturedAt - 45 * 60 * 1000;
  const idx = findFrameIndexNear(frames, target);
  return idx < frames.length - 1 ? idx : 0;
}

function showComparison(camera) {
  if (!focusHistory?.frames?.length) return;
  if (timeMachineMode === 'compare') {
    showCurrentFocus(camera);
    return;
  }
  stopTimelapse();
  destroyVideo();
  setFocusStreamStatus('', false);
  const idx = pickComparisonIndex(camera, focusHistory.frames);
  focusHistory.index = idx;
  const frame = focusHistory.frames[idx];
  const media = $('.focus-media');
  if (!media || !frame) return;
  const overlay = historyOverlay();
  if (overlay) overlay.hidden = true;
  hideComparison();
  setTimeMachineMode('compare');
  const scrub = $('#history-scrubber');
  if (scrub) scrub.value = String(idx);
  const label = $('#history-current-label');
  if (label) label.textContent = `Compare ${timeLabel(frame.capturedAt)} vs Now`;

  media.insertAdjacentHTML('beforeend', `<div id="compare-stage" class="compare-stage" style="--split:50%"><img class="compare-now-image" src="${imageUrl(camera, 960, true, true)}" alt="${escapeHtml(camera.label)} now"><img class="compare-before-image" src="${frame.imageUrl}" alt="${escapeHtml(camera.label)} at ${timeLabel(frame.capturedAt)}"><span class="compare-label before">${timeLabel(frame.capturedAt)}</span><span class="compare-label now">Now</span><span class="compare-divider" aria-hidden="true"></span></div>`);
  const tm = $('#time-machine');
  tm?.insertAdjacentHTML('beforeend', '<label class="compare-control">Drag photo or slider to compare Before / After <input id="compare-scrubber" type="range" min="5" max="95" value="50"></label>');
  const slider = $('#compare-scrubber');
  const stage = $('#compare-stage');
  const setSplit = (pct) => {
    const clamped = Math.max(5, Math.min(95, Math.round(pct)));
    stage?.style.setProperty('--split', `${clamped}%`);
    if (slider) slider.value = String(clamped);
  };
  slider?.addEventListener('input', () => setSplit(Number(slider.value)));

  // Direct pointer drag across the image divider
  let dragging = false;
  const updateFromPointer = (event) => {
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (!rect.width) return;
    setSplit(((event.clientX - rect.left) / rect.width) * 100);
  };
  stage?.addEventListener('pointerdown', (event) => {
    dragging = true;
    stage.setPointerCapture?.(event.pointerId);
    updateFromPointer(event);
  });
  stage?.addEventListener('pointermove', (event) => {
    if (dragging) updateFromPointer(event);
  });
  const endDrag = () => { dragging = false; };
  stage?.addEventListener('pointerup', endDrag);
  stage?.addEventListener('pointercancel', endDrag);
  setSplit(50);
}

function startTimelapse(camera) {
  if (!focusHistory?.frames?.length) return;
  if (timeMachineMode === 'timelapse') {
    stopTimelapse();
    setTimeMachineMode('history');
    return;
  }
  stopTimelapse();
  hideComparison();
  destroyVideo();
  setFocusStreamStatus('', false);
  setTimeMachineMode('timelapse');
  const runId = timelapseRunId;
  const frames = focusHistory.frames;
  let index = 0;
  const button = $('#history-timelapse');
  if (button) button.textContent = 'Stop timelapse';

  const step = () => {
    if (runId !== timelapseRunId || focusedId !== camera.id || timeMachineMode !== 'timelapse') return;
    const overlay = historyOverlay();
    const frame = frames[index];
    if (!overlay || !frame) { stopTimelapse(); setTimeMachineMode('history'); return; }
    const started = performance.now();
    let settled = false;
    const nextFrame = frames[index + 1];
    if (nextFrame) {
      const preload = new Image();
      preload.src = nextFrame.imageUrl;
    }

    const scheduleNext = () => {
      if (settled || runId !== timelapseRunId || focusedId !== camera.id || timeMachineMode !== 'timelapse') return;
      settled = true;
      if (timelapseTimer) { clearTimeout(timelapseTimer); timelapseTimer = null; }
      overlay.onload = null;
      overlay.onerror = null;
      index += 1;
      if (index >= frames.length) {
        stopTimelapse();
        setTimeMachineMode('history');
        return;
      }
      const elapsed = performance.now() - started;
      timelapseTimer = setTimeout(step, Math.max(0, 260 - elapsed));
    };

    overlay.onload = scheduleNext;
    overlay.onerror = scheduleNext;
    timelapseTimer = setTimeout(scheduleNext, 1500);
    overlay.src = frame.imageUrl;
    overlay.hidden = false;
    focusHistory.index = index;
    const scrub = $('#history-scrubber');
    if (scrub) scrub.value = String(index);
    const label = $('#history-current-label');
    if (label) label.textContent = timeLabel(frame.capturedAt);
    if (overlay.complete && overlay.naturalWidth > 0) scheduleNext();
  };

  step();
}

function renderTimeMachineView(camera) {
  const section = $('#time-machine');
  if (!section || !focusHistory || focusHistory.cameraId !== camera.id) return;
  const frames = focusHistory.frames;
  if (!frames.length) {
    section.innerHTML = '<div class="time-machine-empty"><strong>Traffic Time Machine</strong><span>History is warming up. New frames arrive about every five to six minutes.</span></div>';
    return;
  }
  const first = timeLabel(frames[0].capturedAt);
  const last = timeLabel(frames.at(-1).capturedAt);
  const spanMin = Math.round((frames.at(-1).capturedAt - frames[0].capturedAt) / 60000);
  const primaryIncident = incidentsByCamera.get(camera.id)?.[0]?.incident;
  const incidentRelevant = Boolean(primaryIncident && primaryIncident.reportedAt >= frames[0].capturedAt - 30 * 60 * 1000);
  const presets = [];
  if (incidentRelevant) {
    presets.push(`<button type="button" class="chip accent-incident" data-jump-before-incident title="Jump ~10 minutes before ${escapeHtml(primaryIncident.category)} (${timeLabel(primaryIncident.reportedAt)})">Before incident</button>`);
  }
  if (spanMin >= 15) presets.push('<button type="button" class="chip" data-jump-mins="15">-15m</button>');
  if (spanMin >= 55) presets.push('<button type="button" class="chip" data-jump-mins="60">-1h</button>');
  if (frames.length > 1) presets.push('<button type="button" class="chip" data-jump-earliest>Earliest</button>');

  section.innerHTML = `<div class="time-machine-head"><div><p class="focus-kicker">Traffic Time Machine</p><strong id="history-current-label">Now</strong></div><span>${frames.length} captures · ${first}–${last}${incidentRelevant ? ` · Incident ${timeLabel(primaryIncident.reportedAt)}` : ''}</span></div><input id="history-scrubber" class="history-scrubber" type="range" min="0" max="${frames.length}" value="${focusHistory.index}" aria-label="Historical camera time"><div class="time-machine-actions"><button id="history-now" type="button" class="chip ${timeMachineMode === 'now' ? 'active accent' : ''}" aria-pressed="${timeMachineMode === 'now'}">Now</button><button id="history-compare" type="button" class="chip ${timeMachineMode === 'compare' ? 'active accent' : ''}" aria-pressed="${timeMachineMode === 'compare'}">Before / After</button><button id="history-timelapse" type="button" class="chip ${timeMachineMode === 'timelapse' ? 'active accent' : ''}" aria-pressed="${timeMachineMode === 'timelapse'}">${timeMachineMode === 'timelapse' ? 'Stop timelapse' : 'Timelapse'}</button>${presets.length ? `<div class="time-machine-presets">${presets.join('')}</div>` : ''}</div>`;
  $('#history-scrubber')?.addEventListener('input', (event) => showHistoryFrame(camera, Number(event.target.value)));
  $('#history-now')?.addEventListener('click', () => showCurrentFocus(camera));
  $('#history-compare')?.addEventListener('click', () => showComparison(camera));
  $('#history-timelapse')?.addEventListener('click', () => startTimelapse(camera));
  section.querySelector('[data-jump-before-incident]')?.addEventListener('click', () => {
    if (!primaryIncident) return;
    const idx = findFrameIndexNear(frames, primaryIncident.reportedAt - 10 * 60 * 1000);
    showHistoryFrame(camera, idx);
  });
  section.querySelectorAll('[data-jump-mins]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mins = Number(btn.dataset.jumpMins);
      const idx = findFrameIndexNear(frames, frames.at(-1).capturedAt - mins * 60000);
      showHistoryFrame(camera, idx);
    });
  });
  section.querySelector('[data-jump-earliest]')?.addEventListener('click', () => showHistoryFrame(camera, 0));
}

async function loadTimeMachine(camera) {
  focusHistory = { cameraId: camera.id, frames: [], index: 0 };
  timeMachineMode = 'now';
  const section = $('#time-machine');
  if (!section) return;
  try {
    const response = await fetch(`/api/history?camera=${encodeURIComponent(camera.id)}&hours=6&limit=96`, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('history unavailable');
    const data = await response.json();
    const frames = Array.isArray(data.frames) ? data.frames : [];
    if (focusedId !== camera.id) return;
    focusHistory = { cameraId: camera.id, frames, index: frames.length };
    renderTimeMachineView(camera);
  } catch {
    if (focusedId === camera.id) {
      section.innerHTML = '<div class="time-machine-empty"><strong>Traffic Time Machine</strong><span>Historical frames are temporarily unavailable.</span></div>';
    }
  }
}

/* Seattle Pulse & Live Road Incidents */
function pulseCamera(item) { return cameraById(item.cameraId); }
function pulseEventById(id) {
  if (!id) return null;
  return (pulse?.events || []).find((event) => event.id === id) || null;
}
function pulseEventCameras(event) {
  return (event?.cameraIds || []).map(cameraById).filter((camera) => camera && Number.isFinite(camera.lat) && Number.isFinite(camera.lng));
}
function incidentById(id) {
  if (!id) return null;
  return incidents.find((item) => item.id === id) || null;
}
function renderPulseEventHud() {
  if (!mapEl) return;
  let hud = $('#pulse-event-hud');
  if (!hud) {
    mapEl.insertAdjacentHTML('beforeend', '<aside id="pulse-event-hud" class="pulse-event-hud" hidden></aside>');
    hud = $('#pulse-event-hud');
  }
  const event = pulseEventById(activePulseEventId);
  mapEl.classList.toggle('has-pulse-event', Boolean(event));
  if (!event) { hud.hidden = true; hud.innerHTML = ''; return; }
  const memberButtons = (event.cameraIds || []).map((id) => cameraById(id)).filter(Boolean)
    .map((camera) => `<button type="button" class="pulse-event-camera" data-event-camera="${escapeHtml(camera.id)}">${escapeHtml(camera.label)}</button>`).join('');
  hud.hidden = false;
  hud.innerHTML = `<div class="pulse-event-hud-head"><div><p class="focus-kicker">Active area</p><strong>${escapeHtml(event.title)}</strong><span>${event.cameraCount} cameras · ${escapeHtml(event.confidence)} confidence · ${pulseTime(event.lastObservedAt)}</span></div><button type="button" class="pulse-event-clear" data-clear-pulse-event aria-label="Clear active area">×</button></div><p>${escapeHtml(event.detail)}</p><div class="pulse-event-members">${memberButtons}</div><small>Correlated visual observations only. Open a camera for its evidence and time machine.</small>`;
  hud.querySelectorAll('[data-event-camera]').forEach((button) => button.addEventListener('click', () => openFocus(button.dataset.eventCamera)));
  hud.querySelector('[data-clear-pulse-event]')?.addEventListener('click', clearPulseEvent);
}
function renderIncidentHud() {
  if (!mapEl) return;
  let hud = $('#incident-hud');
  if (!hud) {
    mapEl.insertAdjacentHTML('beforeend', '<aside id="incident-hud" class="incident-hud" hidden></aside>');
    hud = $('#incident-hud');
  }
  const incident = incidentById(activeIncidentId);
  mapEl.classList.toggle('has-incident-hud', Boolean(incident));
  if (!incident) { hud.hidden = true; hud.innerHTML = ''; return; }
  hud.dataset.severity = incident.severity;
  const nearEntries = camerasByIncident.get(incident.id) || [];
  const memberButtons = nearEntries
    .map(({ camera, distanceKm }) => `<button type="button" class="pulse-event-camera" data-incident-hud-camera="${escapeHtml(camera.id)}">${escapeHtml(camera.label)} (${formatMiles(distanceKm)})</button>`)
    .join('');
  hud.hidden = false;
  hud.innerHTML = `<div class="pulse-event-hud-head"><div><p class="focus-kicker">${escapeHtml(incident.sourceLabel)} · ${escapeHtml(shortIncidentKind(incident.kind))}</p><strong>${escapeHtml(incident.title)}</strong><span>${timeLabel(incident.reportedAt)} · ${pulseTime(incident.reportedAt)}</span></div><button type="button" class="pulse-event-clear" data-clear-incident aria-label="Clear selected incident">×</button></div><p>${escapeHtml(incident.detail)}</p>${memberButtons ? `<div class="pulse-event-members">${memberButtons}</div>` : '<small>No geocoded cameras within 1.5 km.</small>'}<small>Open a nearby camera to inspect live feed and pre-incident Time Machine.</small>`;
  hud.querySelectorAll('[data-incident-hud-camera]').forEach((button) => button.addEventListener('click', () => openFocus(button.dataset.incidentHudCamera)));
  hud.querySelector('[data-clear-incident]')?.addEventListener('click', clearIncidentSelection);
}
function focusPulseEvent(event = pulseEventById(activePulseEventId)) {
  if (!map || !event) return;
  const members = pulseEventCameras(event);
  if (members.length === 1) {
    moveMapTo({ center: [members[0].lng, members[0].lat], zoom: 14 });
    return;
  }
  if (members.length > 1) {
    const bounds = new maplibregl.LngLatBounds();
    members.forEach((camera) => bounds.extend([camera.lng, camera.lat]));
    map.fitBounds(bounds, {
      padding: matchMedia('(max-width:640px)').matches ? 54 : 96,
      maxZoom: 14,
      duration: prefersReducedMotion() ? 0 : 600,
    });
    return;
  }
  if (event.center) moveMapTo({ center: [event.center.lng, event.center.lat], zoom: 13 });
}
function focusIncidentOnMap(incident = incidentById(activeIncidentId)) {
  if (!map || !incident) return;
  const members = (camerasByIncident.get(incident.id) || [])
    .map((entry) => entry.camera)
    .filter((camera) => Number.isFinite(camera.lat) && Number.isFinite(camera.lng));
  const bounds = new maplibregl.LngLatBounds();
  bounds.extend([incident.lng, incident.lat]);
  if (Array.isArray(incident.line)) {
    incident.line.forEach((pt) => { if (Array.isArray(pt) && pt.length >= 2) bounds.extend([pt[0], pt[1]]); });
  }
  members.forEach((camera) => bounds.extend([camera.lng, camera.lat]));
  if (!members.length && (!incident.line || !incident.line.length)) {
    moveMapTo({ center: [incident.lng, incident.lat], zoom: 13.5 });
    return;
  }
  map.fitBounds(bounds, {
    padding: matchMedia('(max-width:640px)').matches ? 60 : 104,
    maxZoom: 14.5,
    duration: prefersReducedMotion() ? 0 : 600,
  });
}
async function openPulseEvent(id) {
  const event = pulseEventById(id);
  if (!event) return;
  activeIncidentId = null;
  activePulseEventId = id;
  renderPulse();
  setView('map');
  await ensureMap();
  renderMapMarkers();
  focusPulseEvent(event);
}
async function openIncidentOnMap(id) {
  const incident = incidentById(id);
  if (!incident) return;
  activePulseEventId = null;
  activeIncidentId = id;
  selectedMapCameraId = null;
  renderPulse();
  setView('map');
  await ensureMap();
  renderMapMarkers();
  focusIncidentOnMap(incident);
}
function clearPulseEvent() {
  activePulseEventId = null;
  renderPulse();
  if (view === 'map') { renderMapMarkers(); fitMap(); }
}
function clearIncidentSelection() {
  activeIncidentId = null;
  renderPulse();
  if (view === 'map') { renderMapMarkers(); fitMap(); }
}
function pulseTime(value) {
  const minutes = Math.max(0, Math.round((Date.now() - value) / 60000));
  return minutes < 1 ? 'just now' : minutes === 1 ? '1 min ago' : `${minutes} min ago`;
}
function confidenceLabel(value) {
  return value === 'high' ? 'high confidence' : value === 'moderate' ? 'moderate confidence' : '';
}

function renderIncidentsSectionHtml(activeList, scheduledList) {
  if (!activeList.length && !scheduledList.length) return '';
  const activeCards = activeList.slice(0, 12).map((incident) => {
    const cams = (camerasByIncident.get(incident.id) || []).slice(0, 3);
    const camButtons = cams.map(({ camera, distanceKm }) => (
      `<button type="button" class="drawer-incident-cam" data-incident-camera="${escapeHtml(camera.id)}" title="${escapeHtml(camera.label)}">${escapeHtml(camera.label)} · ${formatMiles(distanceKm)}</button>`
    )).join('');
    return `<article class="drawer-incident-card" data-severity="${escapeHtml(incident.severity)}"><div class="drawer-incident-top"><span class="drawer-incident-meta">${escapeHtml(incident.sourceLabel)} · ${escapeHtml(shortIncidentKind(incident.kind))} · ${pulseTime(incident.reportedAt)}</span><button type="button" class="chip" data-incident-pill="${escapeHtml(incident.id)}">Map →</button></div><strong>${escapeHtml(incident.title)}</strong><p>${escapeHtml(incident.detail)}</p>${camButtons ? `<div class="drawer-incident-cams">${camButtons}</div>` : ''}</article>`;
  }).join('');

  const scheduledHtml = scheduledList.length
    ? `<div class="drawer-scheduled"><button type="button" class="chip" data-toggle-scheduled aria-expanded="${showScheduledIncidents}">Planned roadwork (${scheduledList.length})</button>${showScheduledIncidents ? `<div class="drawer-scheduled-list">${scheduledList.slice(0, 8).map((inc) => `<div class="drawer-scheduled-item"><strong>${escapeHtml(inc.title)}</strong><span>${escapeHtml(inc.detail)}</span></div>`).join('')}</div>` : ''}</div>`
    : '';

  return `<div class="drawer-incidents"><div class="drawer-incidents-head"><strong>Active road incidents (${activeList.length})</strong>${scheduledList.length ? `<span>+${scheduledList.length} planned</span>` : ''}</div>${activeCards ? `<div class="drawer-incident-grid">${activeCards}</div>` : '<div class="pulse-empty">No active incidents reported right now.</div>'}${scheduledHtml}</div>`;
}

function renderPulse() {
  if (!pulseEl) return;
  const activeList = incidents.filter((item) => item.activeNow);
  const scheduledList = incidents.filter((item) => !item.activeNow);
  const incidentPills = activeList.slice(0, 4).map((incident) => {
    const active = incident.id === activeIncidentId;
    return `<button type="button" class="incident-pill ${active ? 'active' : ''}" data-incident-pill="${escapeHtml(incident.id)}" data-severity="${escapeHtml(incident.severity)}" data-kind="${escapeHtml(incident.kind)}" aria-pressed="${active}"><span class="phase2-event-copy"><strong>${escapeHtml(incident.road)} · ${escapeHtml(shortIncidentKind(incident.kind))}</strong><span>${pulseTime(incident.reportedAt)}</span></span><span class="phase2-event-action">Map →</span></button>`;
  }).join('');

  if (!pulse) {
    const detailsCount = activeList.length;
    const incidentsDrawer = renderIncidentsSectionHtml(activeList, scheduledList);
    pulseEl.innerHTML = `<div class="pulse-bar pulse-loading" ${activeList.some((i) => i.severity === 'high') ? 'data-incident-alert="high"' : ''}><div class="pulse-summary"><span class="pulse-kicker">Pulse</span><strong>${activeList.length ? `${activeList.length} active` : 'Checking city activity…'}</strong>${incidentPills ? `<div class="phase2-incidents" aria-label="Active road incidents">${incidentPills}</div>` : ''}</div><div class="pulse-controls">${detailsCount ? `<button id="pulse-expand" type="button" class="chip ${pulseExpanded ? 'active' : ''}" aria-expanded="${pulseExpanded}" aria-controls="pulse-drawer" data-pulse-count="${detailsCount}">${pulseExpanded ? 'Hide feed' : `Details (${detailsCount})`}</button>` : ''}<button id="pulse-refresh" type="button" class="chip">Refresh</button></div></div>${incidentsDrawer ? `<div id="pulse-drawer" class="pulse-drawer" ${pulseExpanded ? '' : 'hidden'}>${incidentsDrawer}<p class="pulse-method">Live WSDOT road alerts and Seattle Fire 911 traffic dispatches. Visual activity baselines loading…</p></div>` : ''}`;
    return;
  }

  const items = (pulse.items || []).filter((item) => pulseCamera(item)).slice(0, 6);
  const events = (pulse.events || []).slice(0, 6).map((event) => {
    const active = event.id === activePulseEventId;
    return `<button type="button" class="phase2-event ${active ? 'active' : ''}" data-pulse-event="${escapeHtml(event.id)}" data-severity="${escapeHtml(event.severity)}" aria-pressed="${active}"><span class="phase2-event-copy"><strong>${escapeHtml(event.title)}</strong><span>${event.cameraCount} cams · ${pulseTime(event.lastObservedAt)}</span></span><span class="phase2-event-action">Map →</span></button>`;
  }).join('');
  const cards = items.map((item, index) => {
    const camera = pulseCamera(item);
    const headline = item.display?.headline || item.reason || 'Visual change';
    const detail = item.display?.detail || item.reason || '';
    const persistence = item.persistenceSamples >= 2 ? ` · ${item.persistenceSamples} captures` : '';
    const confidence = confidenceLabel(item.confidence);
    const nearEntry = incidentsByCamera.get(item.cameraId)?.[0];
    const corrBadge = nearEntry
      ? `<span class="pulse-corroboration">${escapeHtml(shortIncidentKind(nearEntry.incident.kind))} · ${formatMiles(nearEntry.distanceKm)}</span>`
      : '';
    return `<button type="button" class="pulse-card" data-pulse-camera="${escapeHtml(item.cameraId)}" data-observation-state="${escapeHtml(item.state || 'changing')}" data-observation-severity="${escapeHtml(item.severity || 'low')}"><span class="pulse-rank">#${index + 1}</span><span class="pulse-thumb"><img src="${imageUrl(camera, 480, true)}" alt="" width="160" height="90" loading="lazy"></span><span class="pulse-copy"><strong>${escapeHtml(camera.label)}</strong><small title="${escapeHtml(detail)}">${escapeHtml(headline)} · ${pulseTime(item.capturedAt)}${escapeHtml(persistence)}${confidence ? ` <span class="phase2-confidence">${escapeHtml(confidence)}</span>` : ''} · <span class="phase2-evidence">Inspect →</span></small>${corrBadge}</span><span class="pulse-score" title="${escapeHtml(detail)}">${item.score}</span></button>`;
  }).join('');

  const summaryBits = [
    activeList.length ? `${activeList.length} ${activeList.length === 1 ? 'incident' : 'incidents'}` : '',
    pulse.eventCount ? `${pulse.eventCount} active ${pulse.eventCount === 1 ? 'area' : 'areas'}` : '',
    `${pulse.activeCameras} active`,
    `${pulse.camerasAnalyzed} analyzed`,
  ].filter(Boolean).join(' · ');

  const totalDetails = activeList.length + items.length;
  const incidentsDrawer = renderIncidentsSectionHtml(activeList, scheduledList);

  pulseEl.innerHTML = `<div class="pulse-bar" data-state="${escapeHtml(pulse.state)}"${activeList.some((i) => i.severity === 'high') ? ' data-incident-alert="high"' : ''}><div class="pulse-summary"><span class="pulse-kicker">Pulse</span><strong>${escapeHtml(pulse.state)}</strong><span class="pulse-score-inline">${pulse.pulseScore}/100</span><span class="pulse-stats">${escapeHtml(summaryBits)}</span>${incidentPills ? `<div class="phase2-incidents" aria-label="Active road incidents">${incidentPills}</div>` : ''}${events ? `<div class="phase2-events" aria-label="Correlated active areas">${events}</div>` : ''}</div><div class="pulse-controls"><button id="pulse-expand" type="button" class="chip ${pulseExpanded ? 'active' : ''}" aria-expanded="${pulseExpanded}" aria-controls="pulse-drawer" data-pulse-count="${totalDetails}">${pulseExpanded ? 'Hide feed' : `Details${totalDetails ? ` (${totalDetails})` : ''}`}</button><button id="pulse-refresh" type="button" class="chip">Refresh</button></div></div><div id="pulse-drawer" class="pulse-drawer" ${pulseExpanded ? '' : 'hidden'}>${incidentsDrawer}<div class="pulse-rail">${cards || '<div class="pulse-empty">History is still warming up.</div>'}</div><p class="pulse-method">Visual activity from camera baselines, paired with live WSDOT road alerts and Seattle Fire 911 traffic dispatches.</p></div>`;
}

function commitActivityUi({ pulseChanged = false, incidentsChanged = false, pulseError = false } = {}) {
  if (pulseError && !pulse) {
    if (activeIncidentCount() > 0) renderPulse();
    else if (pulseEl) {
      pulseEl.innerHTML = '<div class="pulse-bar pulse-error"><div class="pulse-summary"><span class="pulse-kicker">Pulse</span><strong>Temporarily unavailable</strong></div><div class="pulse-controls"><button id="pulse-retry" type="button" class="chip">Retry</button></div></div>';
    }
  } else if (pulseChanged || incidentsChanged) {
    renderPulse();
  }

  if (!pulseChanged && !incidentsChanged) {
    if (pulseError && !settings.hidden) renderDiagnostics();
    return;
  }

  if ((pulseChanged && activeCollections.includes('unusual')) || (incidentsChanged && activeCollections.includes('incidents'))) {
    refilter();
  } else {
    renderCollections();
    updateCounts();
    updateObservationBadges();
    if (view === 'map') renderMapMarkers();
  }

  if (incidentsChanged && modal.open && focusedId) {
    const focusedCamera = cameraById(focusedId);
    const host = $('#focus-incidents-host');
    if (focusedCamera && host) host.innerHTML = renderFocusIncidentsHtml(focusedCamera);
    if (focusedCamera) renderTimeMachineView(focusedCamera);
  }
  if (!settings.hidden) renderDiagnostics();
}

async function loadPulse(force = false, deferUi = false) {
  if (!pulseEl || document.hidden) return { changed: false, error: false };
  const url = new URL('/api/pulse', location.origin);
  url.searchParams.set('window', '60');
  url.searchParams.set('limit', '24');
  if (force) url.searchParams.set('_', Date.now());
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Pulse returned ${response.status}`);
    const next = await response.json();
    if (!Array.isArray(next.items)) throw new Error('Unexpected Pulse payload');
    pulse = next;
    if (activePulseEventId && !pulseEventById(activePulseEventId)) activePulseEventId = null;
    const observationIndex = Array.isArray(next.observationIndex) ? next.observationIndex : next.items;
    pulseByCamera = new Map(observationIndex.map((item) => [item.cameraId, item]));
    if (!deferUi) commitActivityUi({ pulseChanged: true });
    return { changed: true, error: false };
  } catch {
    const error = !pulse;
    if (!deferUi && error) commitActivityUi({ pulseError: true });
    return { changed: false, error };
  }
}

async function loadIncidents(force = false, deferUi = false) {
  if (document.hidden) return { changed: false, error: false };
  const url = new URL('/api/incidents', location.origin);
  if (force) url.searchParams.set('_', Date.now());
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Incidents returned ${response.status}`);
    const next = await response.json();
    if (!Array.isArray(next.incidents)) throw new Error('Unexpected incidents payload');
    incidents = next.incidents;
    incidentsMeta = next.sources || null;
    if (activeIncidentId && !incidentById(activeIncidentId)) activeIncidentId = null;
    computeIncidentJoins();
    if (!deferUi) commitActivityUi({ incidentsChanged: true });
    return { changed: true, error: false };
  } catch {
    // Keep last known incidents on transient network error
    return { changed: false, error: true };
  }
}

function renderFocusIncidentsHtml(camera) {
  const list = incidentsByCamera.get(camera.id) || [];
  if (!list.length) return '';
  const itemsHtml = list.map(({ incident, distanceKm }) => (
    `<div class="focus-incident-item" data-severity="${escapeHtml(incident.severity)}"><div class="focus-incident-head"><strong>${escapeHtml(incident.sourceLabel)} · ${escapeHtml(incident.category)}</strong><span>${formatMiles(distanceKm)} away · ${timeLabel(incident.reportedAt)} (${pulseTime(incident.reportedAt)})</span></div><p>${escapeHtml(incident.detail)}</p><div class="focus-incident-actions"><button type="button" class="chip" data-focus-incident-map="${escapeHtml(incident.id)}">View on map →</button></div></div>`
  )).join('');
  return `<div class="focus-incidents">${itemsHtml}</div>`;
}

/* Focus Modal */
function openFocus(id, restoreFocusId = null) {
  const camera = cameraById(id);
  if (!camera) return;
  if (!modal.open) focusOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  stopAllGridVideo();
  stopTimelapse();
  destroyVideo();
  focusedId = id;
  updateUrl();

  const set = filtered.length ? filtered : cameras;
  const index = set.findIndex((candidate) => candidate.id === id);
  const prev = set[(index - 1 + set.length) % set.length];
  const next = set[(index + 1) % set.length];
  const nearby = nearest(camera)
    .map((candidate) => `<button type="button" class="nearby-camera" data-focus="${escapeHtml(candidate.id)}">${escapeHtml(candidate.label)}</button>`)
    .join('');
  const observation = pulseObservation(camera);
  const observationCopy = observation
    ? `<span class="focus-obs">Visual change ${observation.score}/100 · ${escapeHtml(observation.display?.headline || observation.reason || 'Observed change')}</span>`
    : '';
  const pinned = pinnedIds.has(camera.id);
  const initialUpdated = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const agencyLabel = camera.agency === 'wsdot' ? 'WSDOT' : 'SDOT';
  const extLabel = camera.agency === 'wsdot' ? 'WSDOT Travel Center ↗' : 'SDOT page ↗';
  const mediaHtml = camera.videoUrl
    ? `<video id="focus-video" controls muted playsinline autoplay poster="${imageUrl(camera)}"></video><img id="focus-snapshot-fallback" hidden alt="${escapeHtml(camera.label)}" width="960" height="540">`
    : `<img id="focus-snapshot" src="${imageUrl(camera)}" alt="${escapeHtml(camera.label)}" width="960" height="540">`;

  modalBody.innerHTML = `<div class="focus-head"><p class="focus-kicker">${agencyLabel} · Camera inspection · ${index >= 0 ? `${index + 1} / ${set.length}` : ''}</p><h2 id="focus-title">${escapeHtml(camera.label)}</h2><div class="focus-meta-row"><span id="focus-updated" class="focus-updated">Loaded ${initialUpdated}</span>${observationCopy}</div></div><div id="focus-incidents-host">${renderFocusIncidentsHtml(camera)}</div><div class="focus-media">${mediaHtml}<img id="history-frame" class="history-frame" hidden alt="Historical frame for ${escapeHtml(camera.label)}"><div id="focus-stream-status" class="stream-status" role="status" hidden></div></div><section id="time-machine" class="time-machine" aria-live="polite"><div class="time-machine-empty"><strong>Traffic Time Machine</strong><span>Loading recent history…</span></div></section><div class="focus-actions"><button id="focus-prev" type="button" class="chip" data-focus="${escapeHtml(prev?.id || id)}" data-nav="focus-prev">← Previous</button><button id="refresh-focus" type="button" class="chip">Refresh</button><button id="focus-pin" type="button" class="chip ${pinned ? 'is-pinned' : ''}" data-pin-camera="${escapeHtml(camera.id)}" data-pin-verbose="1" aria-pressed="${pinned}" aria-label="${pinned ? 'Unpin' : 'Pin'} ${escapeHtml(camera.label)}">${pinned ? '★ Pinned' : '☆ Pin'}</button><button id="focus-next" type="button" class="chip" data-focus="${escapeHtml(next?.id || id)}" data-nav="focus-next">Next →</button>${camera.webUrl ? `<a class="chip" href="${escapeHtml(camera.webUrl)}" target="_blank" rel="noopener noreferrer">${extLabel}</a>` : ''}<span class="focus-kbd-hint">←/→ switch · R refresh · Esc close</span></div>${nearby ? `<div class="nearby"><p>Nearby cameras</p><div class="nearby-list">${nearby}</div></div>` : ''}`;

  if (!modal.open) modal.showModal();
  if (restoreFocusId) $(`#${restoreFocusId}`)?.focus();
  else close?.focus();

  $('#refresh-focus')?.addEventListener('click', () => {
    const freshSrc = imageUrl(camera, 960, true, true);
    const snap = $('#focus-snapshot') || $('#focus-snapshot-fallback');
    const vid = $('#focus-video');
    if (timeMachineMode !== 'now') showCurrentFocus(camera);
    if (snap && !snap.hidden) snap.src = freshSrc;
    if (vid) {
      vid.poster = freshSrc;
      if (!vid.hidden) setupVideo(camera);
    }
    const updatedEl = $('#focus-updated');
    if (updatedEl) {
      updatedEl.textContent = `Updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`;
    }
  });

  if (camera.videoUrl) setupVideo(camera);
  loadTimeMachine(camera);
}

function closeFocus() {
  stopTimelapse();
  focusHistory = null;
  destroyVideo();
  focusedId = null;
  updateUrl();
  if (modal.open) modal.close();
}

/* Event wiring */
grid.addEventListener('click', (event) => {
  const play = event.target.closest('[data-grid-play]');
  if (play) {
    event.preventDefault();
    event.stopPropagation();
    const id = play.dataset.gridPlay;
    if (gridPlayers.has(id)) stopGridVideo(id);
    else startGridVideo(id, 'manual');
    return;
  }
  const retry = event.target.closest('[data-retry-image]');
  if (retry) {
    event.preventDefault();
    event.stopPropagation();
    const id = retry.dataset.retryImage;
    const camera = cameraById(id);
    const cardEl = retry.closest('.camera-card');
    const img = cardEl?.querySelector('.image-shell img');
    if (camera && cardEl && img) {
      retry.textContent = 'Retrying…';
      retry.disabled = true;
      img.src = imageUrl(camera, 480, true, true);
    }
    return;
  }
  const pin = event.target.closest('[data-pin-camera]');
  if (pin) {
    event.preventDefault();
    event.stopPropagation();
    togglePin(pin.dataset.pinCamera);
    return;
  }
  const target = event.target.closest('.camera-image-open, .camera-card');
  const id = target?.dataset.camera || target?.dataset.cameraId;
  if (id) openFocus(id);
});

empty.addEventListener('click', (event) => {
  if (event.target.closest('[data-empty-clear-search]')) {
    search.value = '';
    refilter();
    search.focus();
  } else if (event.target.closest('[data-empty-match-any]')) {
    collectionMode = 'any';
    syncCollectionModeUi();
    refilter();
  } else if (event.target.closest('[data-empty-reset]')) {
    search.value = '';
    activeCollections = [];
    refilter();
  }
});

pulseEl?.addEventListener('click', (event) => {
  if (event.target.closest('#pulse-refresh, #pulse-retry')) {
    loadPulse(true);
    loadIncidents(true);
    return;
  }
  const expandBtn = event.target.closest('#pulse-expand');
  if (expandBtn) {
    pulseExpanded = !pulseExpanded;
    const drawer = $('#pulse-drawer');
    if (drawer) drawer.hidden = !pulseExpanded;
    const count = Number(expandBtn.dataset.pulseCount || 0);
    expandBtn.classList.toggle('active', pulseExpanded);
    expandBtn.setAttribute('aria-expanded', String(pulseExpanded));
    expandBtn.textContent = pulseExpanded ? 'Hide feed' : `Details${count ? ` (${count})` : ''}`;
    return;
  }
  if (event.target.closest('[data-toggle-scheduled]')) {
    showScheduledIncidents = !showScheduledIncidents;
    renderPulse();
    return;
  }
  const incBtn = event.target.closest('[data-incident-pill]');
  if (incBtn) {
    openIncidentOnMap(incBtn.dataset.incidentPill);
    return;
  }
  const incCamBtn = event.target.closest('[data-incident-camera]');
  if (incCamBtn) {
    openFocus(incCamBtn.dataset.incidentCamera);
    return;
  }
  const eventBtn = event.target.closest('[data-pulse-event]');
  if (eventBtn) {
    openPulseEvent(eventBtn.dataset.pulseEvent);
    return;
  }
  const camBtn = event.target.closest('[data-pulse-camera]');
  if (camBtn) openFocus(camBtn.dataset.pulseCamera);
});

modalBody.addEventListener('click', (event) => {
  const incMap = event.target.closest('[data-focus-incident-map]');
  if (incMap) {
    const incId = incMap.dataset.focusIncidentMap;
    closeFocus();
    openIncidentOnMap(incId);
    return;
  }
  const pin = event.target.closest('[data-pin-camera]');
  if (pin) {
    togglePin(pin.dataset.pinCamera);
    return;
  }
  const button = event.target.closest('[data-focus]');
  if (button) openFocus(button.dataset.focus, button.dataset.nav || null);
});
close.addEventListener('click', closeFocus);
modal.addEventListener('click', (event) => { if (event.target === modal) closeFocus(); });
modal.addEventListener('close', () => {
  stopTimelapse();
  focusHistory = null;
  destroyVideo();
  focusedId = null;
  updateUrl();
  if (focusOpener && focusOpener.isConnected) focusOpener.focus();
  focusOpener = null;
  if (liveGridEnabled && isTileView()) queueMicrotask(syncLiveGrid);
});

document.addEventListener('keydown', (event) => {
  const tag = event.target?.tagName;
  const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if (modal.open) {
    if (inInput) return;
    if (event.key === 'ArrowLeft') {
      const prev = $('#focus-prev');
      if (prev) { event.preventDefault(); openFocus(prev.dataset.focus, 'focus-prev'); }
    } else if (event.key === 'ArrowRight') {
      const next = $('#focus-next');
      if (next) { event.preventDefault(); openFocus(next.dataset.focus, 'focus-next'); }
    } else if (event.key.toLowerCase() === 'r' && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      $('#refresh-focus')?.click();
    }
    return;
  }
  if (event.key === '/' && !inInput && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    search.focus();
    search.select();
  } else if (!inInput && !event.metaKey && !event.ctrlKey && event.key.toLowerCase() === 'w') {
    event.preventDefault();
    setView(view === 'wall' ? 'grid' : 'wall');
  } else if (!inInput && !event.metaKey && !event.ctrlKey && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    setTheater(!theaterActive, true);
  } else if (!inInput && view === 'wall' && event.key === '[') {
    event.preventDefault();
    setWallDensity(wallDensity === 'l' ? 'm' : 's');
  } else if (!inInput && view === 'wall' && event.key === ']') {
    event.preventDefault();
    setWallDensity(wallDensity === 's' ? 'm' : 'l');
  } else if (event.key === 'Escape' && document.activeElement === search && search.value) {
    search.value = '';
    refilter();
  } else if (event.key === 'Escape' && theaterActive) {
    setTheater(false, true);
  } else if (event.key === 'Escape' && view === 'map' && selectedMapCameraId) {
    closeMapPreview();
  } else if (event.key === 'Escape' && view === 'map' && activeIncidentId) {
    clearIncidentSelection();
  } else if (event.key === 'Escape' && view === 'map' && activePulseEventId) {
    clearPulseEvent();
  }
});

search.addEventListener('input', refilter);
searchClear?.addEventListener('click', () => {
  search.value = '';
  refilter();
  search.focus();
});
collectionsEl.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.sharePinned !== undefined) { copyShareWallUrl(); return; }
  if (button.dataset.saveSharedPins !== undefined) {
    sharedPinsMode = false;
    savePinned();
    updateUrl();
    renderCollections();
    return;
  }
  if (button.dataset.liveGrid !== undefined) { setLiveGrid(!liveGridEnabled); return; }
  if (button.dataset.clearCollections !== undefined) activeCollections = [];
  else if (button.dataset.collection) {
    const id = button.dataset.collection;
    activeCollections = activeCollections.includes(id)
      ? activeCollections.filter((item) => item !== id)
      : [...activeCollections, id];
  }
  refilter();
});

$('#match-all').addEventListener('click', () => { collectionMode = 'all'; syncCollectionModeUi(); refilter(); });
$('#match-any').addEventListener('click', () => { collectionMode = 'any'; syncCollectionModeUi(); refilter(); });
$('#issue-indicator')?.addEventListener('click', () => {
  if (!activeCollections.includes('issues')) activeCollections = [...activeCollections, 'issues'];
  refilter();
});
$('#grid-view').addEventListener('click', () => setView('grid'));
$('#wall-view')?.addEventListener('click', () => setView('wall'));
$('#map-view').addEventListener('click', () => setView('map'));
document.querySelectorAll('[data-mobile-view]').forEach((button) => button.addEventListener('click', () => setView(button.dataset.mobileView)));
document.querySelectorAll('button[data-wall-density]').forEach((button) => button.addEventListener('click', () => setWallDensity(button.dataset.wallDensity)));
$('#theater-toggle')?.addEventListener('click', () => setTheater(!theaterActive, true));
$('#exit-theater')?.addEventListener('click', () => setTheater(false, true));
$('#theater-live-grid')?.addEventListener('click', () => setLiveGrid(!liveGridEnabled));
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && theaterActive) setTheater(false, false);
});
$('#settings-toggle').addEventListener('click', () => setSettingsOpen(settings.hidden));
$('#mobile-settings').addEventListener('click', () => setSettingsOpen(settings.hidden, settings.hidden));
$('#source-arcgis').addEventListener('click', () => { source = 'arcgis'; syncSourceControls(); });
$('#source-wsdot')?.addEventListener('click', () => { source = 'wsdot'; syncSourceControls(); });
$('#source-sdot').addEventListener('click', () => { source = 'sdot'; syncSourceControls(); });
$('#restore-source').addEventListener('click', () => {
  $('#arcgis-url').value = DEFAULT_ARCGIS;
  featureService = DEFAULT_ARCGIS;
  sourceError.textContent = '';
});
$('#apply-source').addEventListener('click', async () => {
  featureService = $('#arcgis-url').value.trim() || DEFAULT_ARCGIS;
  await loadCameras(true);
  if (!sourceError.textContent) setSettingsOpen(false);
});

new IntersectionObserver(([entry]) => {
  if (entry.isIntersecting && isTileView() && visible < filtered.length) {
    visible += view === 'wall' ? 18 : 6;
    renderGrid();
    if (liveGridEnabled) queueMicrotask(syncLiveGrid);
  }
}, { rootMargin: '300px 0px' }).observe(sentinel);

document.addEventListener('visibilitychange', () => {
  syncWallClock();
  if (document.hidden) stopAllGridVideo();
  else {
    if (liveGridEnabled && isTileView()) syncLiveGrid();
    loadPulse(false);
    loadIncidents(false);
  }
});

// Refresh only visible cards on the 30s cadence instead of every scrolled-offscreen DOM image
setInterval(() => {
  if (document.hidden || !isTileView()) return;
  for (const id of visibleCards) {
    if (gridPlayers.has(id)) continue;
    const cardEl = grid.querySelector(`.camera-card[data-camera-id="${CSS.escape(id)}"]`);
    const img = cardEl?.querySelector('.image-shell img');
    const camera = cameraById(id);
    if (img && camera) img.src = imageUrl(camera, 480, true);
  }
}, 30000);

setInterval(() => {
  if (!document.hidden) loadCameras(false);
}, 5 * 60 * 1000);
setInterval(() => loadPulse(false), PULSE_REFRESH_MS);
setInterval(() => loadIncidents(false), INCIDENTS_REFRESH_MS);
setInterval(() => {
  if (activeCollections.includes('issues')) refilter();
  else { renderCollections(); updateCounts(); }
}, 30000);

hydrateUrl();
syncCollectionModeUi();
syncSourceControls();
setWallDensity(wallDensity, !hasUrlDensity);
const hydratedViewport = hydrateServerGrid();
if (!hydratedViewport) refilter();
setView(view);
const hydrateActivity = async () => {
  const [pulseRes, incRes] = await Promise.allSettled([
    loadPulse(false, true),
    loadIncidents(false, true),
  ]);
  const p = pulseRes.status === 'fulfilled' ? pulseRes.value : { changed: false, error: false };
  const inc = incRes.status === 'fulfilled' ? incRes.value : { changed: false, error: false };
  commitActivityUi({
    pulseChanged: Boolean(p?.changed),
    incidentsChanged: Boolean(inc?.changed),
    pulseError: Boolean(p?.error),
  });
};
const hydrateCatalog = async () => {
  if (!catalogReady) await loadCameras(false);
  if ('requestIdleCallback' in window) requestIdleCallback(hydrateActivity, { timeout: 2200 });
  else setTimeout(hydrateActivity, 700);
  if (focusedId) openFocus(focusedId);
};
if (catalogReady) {
  if ('requestIdleCallback' in window) requestIdleCallback(hydrateActivity, { timeout: 2200 });
  else setTimeout(hydrateActivity, 700);
  if (focusedId) queueMicrotask(() => openFocus(focusedId));
} else if ('requestIdleCallback' in window) {
  requestIdleCallback(() => hydrateCatalog(), { timeout: 900 });
} else {
  setTimeout(() => hydrateCatalog(), 500);
}
