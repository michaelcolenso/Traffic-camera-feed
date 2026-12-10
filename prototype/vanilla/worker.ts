import { captureHistory, handleHistoryRequest, purgeHistory, type HistoryBindings } from './history';
import { handlePulseRequest, type PulseBindings } from './pulse';

// Traffic_Cameras_CDL was taken private by SDOT (HTTP 200 + ArcGIS 499 "Token
// Required"), which 503'd the whole site. StormResponse_TrafficCameras is the
// public SDOT layer that still exposes NAME/LOCATION/URL/STREAM_NAME/SERVSTAT
// (~305 seattle.gov cameras + streams as of 2026-12). The legacy URL stays in
// the fallback chain in case it is restored; SDOT Socrata is the last resort.
const DEFAULT_FEATURE_SERVICE = 'https://services.arcgis.com/ZOyb2t4B0UYuYNYH/ArcGIS/rest/services/StormResponse_TrafficCameras/FeatureServer/0';
const FALLBACK_FEATURE_SERVICES = [
  'https://services.arcgis.com/ZOyb2t4B0UYuYNYH/ArcGIS/rest/services/Traffic_Cameras_CDL/FeatureServer/0',
];
const SDOT_ENDPOINT = 'https://data.seattle.gov/resource/65fc-btcc.json';
const VIDEO_SERVER = '61e0c5d388c2e.streamlock.net';
const VIDEO_ORIGIN = `https://${VIDEO_SERVER}:443`;
const VIDEO_FETCH_TIMEOUT_MS = 7000;
const CAMERA_HOST = 'www.seattle.gov';
const CAMERA_PREFIX = '/trafficcams/images/';
const CATALOG_FETCH_TIMEOUT_MS = 8000;
const HEALTH_HINTS_TTL_MS = 5 * 60_000;
const HEALTH_LOOKBACK_MS = 30 * 60_000;
const HEALTH_MIN_DB_CAMERAS = 100;
const SHARED_PLACEHOLDER_THRESHOLD = 3;

const DOWNTOWN_BOUNDS = {
  south: 47.593,
  north: 47.6235,
  west: -122.356,
  east: -122.323,
};

export type Camera = {
  id: string;
  label: string;
  imagePath: string;
  collections: string[];
  status?: 'maintenance' | 'offline';
  stream?: string;
  videoUrl?: string;
  directVideoUrl?: string;
  webUrl?: string;
  lat?: number;
  lng?: number;
};

type ArcFeature = {
  geometry?: { x?: number; y?: number } | null;
  attributes?: Record<string, unknown>;
};
type ArcResponse = { features?: ArcFeature[]; error?: { message?: string } };

type SdotCamera = {
  cameralabel?: string;
  imageurl?: { url?: string };
  video_url?: { url?: string };
  web_url?: { url?: string };
  location?: { latitude?: string; longitude?: string };
  x_coord?: string;
  y_coord?: string;
};

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
}

function cameraId(raw: string): string {
  return encodeURIComponent(raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || raw);
}

export function isSafeCameraImagePath(path: string | null): path is string {
  if (typeof path !== 'string' || !path.startsWith(CAMERA_PREFIX)) return false;
  const rel = path.slice(CAMERA_PREFIX.length);
  if (!rel || rel.length > 200 || /[\\?#%\x00-\x1f\x7f]/.test(rel)) return false;
  if (rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return false;
  try {
    const url = new URL(path, `https://${CAMERA_HOST}`);
    return url.hostname === CAMERA_HOST && url.pathname.startsWith(CAMERA_PREFIX) && url.search === '';
  } catch {
    return false;
  }
}

export function hasMalformedImagePath(imagePath: string): boolean {
  if (!/\.(?:jpe?g|png|webp|gif)$/i.test(imagePath)) return true;
  if (/\.(?:jpe?g|png|webp|gif)\.(?:jpe?g|png|webp|gif)$/i.test(imagePath)) return true;
  return false;
}

function safeCameraPath(rawUrl: string): string | null {
  if (!rawUrl) return null;
  try {
    const url = new URL(rawUrl.replace(/^http:/, 'https:'));
    return url.hostname === CAMERA_HOST && isSafeCameraImagePath(url.pathname) ? url.pathname : null;
  } catch {
    return null;
  }
}

function isDowntownCoordinate(lat: number, lng: number): boolean {
  return Number.isFinite(lat)
    && Number.isFinite(lng)
    && lat >= DOWNTOWN_BOUNDS.south
    && lat <= DOWNTOWN_BOUNDS.north
    && lng >= DOWNTOWN_BOUNDS.west
    && lng <= DOWNTOWN_BOUNDS.east;
}

export function safeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function classifyCamera(label: string, lat: number, lng: number): string[] {
  const value = label
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/[.,/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const collections: string[] = [];

  const downtownStreet = /\b(?:1st|2nd|3rd|4th|5th|6th|7th|8th|9th)\s+(?:ave|avenue)\b|\b(?:pike|pine|union|university|seneca|spring|madison|marion|columbia|cherry|james|yesler)\s+(?:st|street)\b/;
  if (value.includes('downtown') || (isDowntownCoordinate(lat, lng) && downtownStreet.test(value))) collections.push('downtown');

  if (/\bbridge\b|\bfremont\b|\bballard\b|\bmontlake\b|\buniversity bridge\b|\bspokane st(?:reet)?\b|\bwest seattle bridge\b/.test(value)) collections.push('bridges');
  if (/\b(?:i-?5|interstate\s*5)\b/.test(value)) collections.push('i5');
  if (/\b(?:aurora(?: ave(?:nue)?)?|sr-?\s*99|state route\s*99|highway\s*99|hwy\s*99|99)\b/.test(value)) collections.push('aurora');
  if (/\balaskan way\b|\belliott ave(?:nue)?\b|\bwestern ave(?:nue)?\b|\bwaterfront\b|\bferry\b|\bcolman\b/.test(value)) collections.push('waterfront');
  if (/\bmercer(?:\s+st(?:reet)?)?\b|\bdenny way\b|\bfairview ave(?:nue)?\b|\bwestlake ave(?:nue)?\b|\bterry ave(?:nue)?\b|\bsouth lake union\b|\bslu\b/.test(value)) collections.push('mercer');

  return collections;
}

function normalizeArcGIS(data: ArcResponse): Camera[] {
  if (data.error?.message) throw new Error(data.error.message);
  const cameras: Camera[] = [];
  for (const feature of data.features ?? []) {
    const attrs = feature.attributes ?? {};
    const status = String(attrs.SERVSTAT ?? '').toUpperCase();
    if (status === 'INACT' || status === 'INACTIVE') continue;
    const imagePath = safeCameraPath(String(attrs.URL ?? ''));
    if (!imagePath) continue;
    const label = String(attrs.LOCATION || attrs.NAME || 'Seattle traffic camera');
    const stream = attrs.STREAM_NAME ? String(attrs.STREAM_NAME).trim() : undefined;
    const lat = Number(feature.geometry?.y);
    const lng = Number(feature.geometry?.x);
    cameras.push({
      id: cameraId(String(attrs.NAME || imagePath)),
      label,
      imagePath,
      collections: classifyCamera(label, lat, lng),
      stream,
      videoUrl: stream ? `/api/video?url=${encodeURIComponent(`/live/${stream}.stream/playlist.m3u8`)}` : undefined,
      directVideoUrl: stream ? `${VIDEO_ORIGIN}/live/${encodeURIComponent(stream)}.stream/playlist.m3u8` : undefined,
      webUrl: 'https://web.seattle.gov/Travelers/',
      ...(Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : {}),
    });
  }
  return cameras;
}

export function normalizeSdot(rows: SdotCamera[]): Camera[] {
  const cameras: Camera[] = [];
  for (const row of rows) {
    const imagePath = safeCameraPath(String(row.imageurl?.url ?? ''));
    if (!imagePath) continue;
    const label = String(row.cameralabel || imagePath);
    const lat = Number(row.location?.latitude ?? row.y_coord);
    const lng = Number(row.location?.longitude ?? row.x_coord);
    const videoUrl = safeHttpUrl(row.video_url?.url);
    const webUrl = safeHttpUrl(row.web_url?.url);
    cameras.push({
      id: cameraId(String(webUrl || videoUrl || row.imageurl?.url || label)),
      label,
      imagePath,
      collections: classifyCamera(label, lat, lng),
      videoUrl,
      directVideoUrl: videoUrl,
      webUrl,
      ...(Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : {}),
    });
  }
  return cameras;
}

function validatedFeatureService(raw: string | null): string {
  if (!raw) return DEFAULT_FEATURE_SERVICE;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || !url.pathname.toLowerCase().includes('featureserver')) {
    throw new Error('Invalid ArcGIS FeatureServer URL');
  }
  const host = url.hostname.toLowerCase();
  if (!(host === 'services.arcgis.com' || host.endsWith('.arcgis.com'))) {
    throw new Error('ArcGIS FeatureServer host is not allowed');
  }
  return url.toString().replace(/\/$/, '');
}

async function getArcGISCameras(featureService = DEFAULT_FEATURE_SERVICE): Promise<Camera[]> {
  const query = new URL(`${featureService}/query`);
  query.searchParams.set('where', '1=1');
  query.searchParams.set('outFields', 'NAME,LOCATION,URL,STREAM_NAME,SERVSTAT');
  query.searchParams.set('outSR', '4326');
  query.searchParams.set('returnGeometry', 'true');
  query.searchParams.set('f', 'json');
  const response = await fetch(query, {
    cf: { cacheEverything: true, cacheTtl: 300 },
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`ArcGIS ${response.status}`);
  return normalizeArcGIS(await response.json() as ArcResponse);
}

async function getSdotCameras(): Promise<Camera[]> {
  const response = await fetch(SDOT_ENDPOINT, {
    cf: { cacheEverything: true, cacheTtl: 300 },
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`SDOT ${response.status}`);
  return normalizeSdot(await response.json() as SdotCamera[]);
}

// Tries the default ArcGIS layer, then legacy/replacement layers, then the
// SDOT Socrata mirror. Any single source dying must not 503 the site again.
async function getCamerasWithFallback(): Promise<Camera[]> {
  let lastError: unknown = new Error('No camera source configured');
  for (const service of [DEFAULT_FEATURE_SERVICE, ...FALLBACK_FEATURE_SERVICES]) {
    try {
      const cameras = await getArcGISCameras(service);
      if (cameras.length > 0) return cameras;
      lastError = new Error(`${service} returned 0 cameras`);
    } catch (error) {
      lastError = error;
      console.error(JSON.stringify({ event: 'arcgis_source_error', service, message: error instanceof Error ? error.message : String(error) }));
    }
  }
  try {
    const cameras = await getSdotCameras();
    if (cameras.length > 0) return cameras;
    lastError = new Error('SDOT Socrata returned 0 cameras');
  } catch (error) {
    lastError = error;
    console.error(JSON.stringify({ event: 'sdot_source_error', message: error instanceof Error ? error.message : String(error) }));
  }
  throw lastError instanceof Error ? lastError : new Error('All camera sources failed');
}

export type CameraHealthHints = {
  seenIds?: Set<string>;
  maintenanceIds?: Set<string>;
};

type HealthHintRow = {
  camera_id: string;
  sha256: string;
  visual_fingerprint: string | null;
  latest_at: number;
};

let cachedHealthHints: { expiresAt: number; seenIds: Set<string>; maintenanceIds: Set<string> } | null = null;

async function getCameraHealthHints(env: PulseBindings): Promise<CameraHealthHints> {
  if (!env.HISTORY_DB) return { seenIds: new Set(), maintenanceIds: new Set() };
  const now = Date.now();
  if (cachedHealthHints && cachedHealthHints.expiresAt > now) {
    return { seenIds: cachedHealthHints.seenIds, maintenanceIds: cachedHealthHints.maintenanceIds };
  }
  try {
    const cutoff = now - HEALTH_LOOKBACK_MS;
    const result = await env.HISTORY_DB.prepare(
      `SELECT camera_id, sha256, visual_fingerprint, MAX(captured_at) AS latest_at
         FROM camera_snapshots
        WHERE captured_at >= ?
        GROUP BY camera_id`,
    ).bind(cutoff).all<HealthHintRow>();
    const rows = result.results ?? [];
    if (rows.length < HEALTH_MIN_DB_CAMERAS) {
      return { seenIds: new Set(), maintenanceIds: new Set() };
    }
    const shaCounts = new Map<string, number>();
    const fpCounts = new Map<string, number>();
    const seenIds = new Set<string>();
    for (const row of rows) {
      seenIds.add(row.camera_id);
      if (row.sha256) shaCounts.set(row.sha256, (shaCounts.get(row.sha256) ?? 0) + 1);
      if (row.visual_fingerprint) fpCounts.set(row.visual_fingerprint, (fpCounts.get(row.visual_fingerprint) ?? 0) + 1);
    }
    const sharedSha = new Set([...shaCounts.entries()].filter(([, n]) => n >= SHARED_PLACEHOLDER_THRESHOLD).map(([k]) => k));
    const sharedFp = new Set([...fpCounts.entries()].filter(([, n]) => n >= SHARED_PLACEHOLDER_THRESHOLD).map(([k]) => k));
    const maintenanceIds = new Set<string>();
    for (const row of rows) {
      if (sharedSha.has(row.sha256) || (row.visual_fingerprint && sharedFp.has(row.visual_fingerprint))) {
        maintenanceIds.add(row.camera_id);
      }
    }
    cachedHealthHints = { expiresAt: now + HEALTH_HINTS_TTL_MS, seenIds, maintenanceIds };
    return { seenIds, maintenanceIds };
  } catch {
    return { seenIds: new Set(), maintenanceIds: new Set() };
  }
}

export function prioritizeHealthyCameras(cameras: Camera[], hints?: CameraHealthHints): Camera[] {
  const seenIds = hints?.seenIds;
  const maintenanceIds = hints?.maintenanceIds;
  const hasSeenCoverage = Boolean(seenIds && seenIds.size > 0);
  const healthy: Camera[] = [];
  const maintenance: Camera[] = [];
  const offline: Camera[] = [];
  for (const camera of cameras) {
    if (hasMalformedImagePath(camera.imagePath)) {
      offline.push({ ...camera, status: 'offline' });
    } else if (maintenanceIds?.has(camera.id)) {
      maintenance.push({ ...camera, status: 'maintenance' });
    } else if (hasSeenCoverage && !seenIds!.has(camera.id)) {
      offline.push({ ...camera, status: 'offline' });
    } else {
      healthy.push(camera);
    }
  }
  return [...healthy, ...maintenance, ...offline];
}

function card(camera: Camera, index: number): string {
  const img = `/api/image?path=${encodeURIComponent(camera.imagePath)}`;
  const liveControl = camera.videoUrl
    ? `<button class="grid-play" type="button" data-grid-play="${esc(camera.id)}" aria-label="Play live video for ${esc(camera.label)}"><span class="play-icon" aria-hidden="true">▶</span><span class="play-label">Live</span></button>`
    : '';
  const statusDot = camera.videoUrl ? '<i class="card-dot is-stream" aria-hidden="true"></i>' : '<i class="card-dot" aria-hidden="true"></i>';
  const pinControl = `<button class="card-pin" type="button" data-pin-camera="${esc(camera.id)}" aria-pressed="false" aria-label="Pin ${esc(camera.label)}" title="Pin camera">☆</button>`;
  return `<article class="camera-card" data-camera-id="${esc(camera.id)}"><div class="image-shell"><img src="${img}" alt="" width="480" height="270" ${index === 0 ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async">${liveControl}<span class="live-badge" hidden>LIVE</span></div><div class="card-copy"><h2><button class="camera-image-open" type="button" data-camera="${esc(camera.id)}">${esc(camera.label)}</button></h2><span class="card-meta">${statusDot}<span class="card-meta-text">${camera.videoUrl ? 'Stream' : 'Still'}</span></span>${pinControl}</div></article>`;
}

const INITIAL_COLLECTIONS: Array<[string, string]> = [
  ['live', 'Live streams'],
  ['downtown', 'Downtown'],
  ['bridges', 'Bridges'],
  ['i5', 'I-5'],
  ['aurora', 'Aurora / 99'],
  ['waterfront', 'Waterfront'],
  ['mercer', 'Mercer / SLU'],
];

function initialCollectionCount(cameras: Camera[], id: string): number {
  if (id === 'live') return cameras.filter((camera) => Boolean(camera.videoUrl)).length;
  return cameras.filter((camera) => camera.collections.includes(id)).length;
}

function initialCollectionButtons(cameras: Camera[]): string {
  const chips = INITIAL_COLLECTIONS.flatMap(([id, label]) => {
    const count = initialCollectionCount(cameras, id);
    if (!count && id !== 'live') return [];
    return [`<button class="chip" type="button" data-collection="${id}" aria-pressed="false">${esc(label)} <span>${count}</span></button>`];
  }).join('');
  return `${chips}<button class="chip live-grid-toggle" type="button" data-live-grid aria-pressed="false" title="Autoplay up to 4 visible live cameras, muted"><i class="rec-dot" aria-hidden="true"></i>Live Grid</button>`;
}

function page(cameras: Camera[]): Response {
  const first = cameras.slice(0, 6);
  const liveCount = cameras.filter((camera) => Boolean(camera.videoUrl)).length;
  const lcpPreload = first[0]
    ? `<link rel="preload" as="image" href="/api/image?path=${encodeURIComponent(first[0].imagePath)}" fetchpriority="high">`
    : '';
  // Keep the critical HTML small: bootstrap only the viewport cameras. The full
  // catalog is fetched after first paint and upgrades window.__CAMERAS__ in place.
  const bootstrapPayload = JSON.stringify({
    cameras: first,
    cameraCount: cameras.length,
    defaultArcgis: DEFAULT_FEATURE_SERVICE,
  }).replace(/</g, '\\u003c');
  const html = `<!doctype html><html lang="en"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
    <meta name="theme-color" content="#0a0a0c">
    <title>Seattle Traffic Watch</title>
    <meta name="description" content="Fast, filterable Seattle traffic camera snapshots and live feeds.">
    <link rel="icon" href="/favicon.svg" type="image/svg+xml">
    <link rel="icon" href="/favicon.ico" sizes="16x16">
    ${lcpPreload}
    <link rel="stylesheet" href="/benchmark.css">
    <link rel="stylesheet" href="/evidence.css">
  </head><body>
    <header class="topbar">
      <div class="brand">
        <div class="brand-line"><h1>Seattle Traffic Watch</h1><span class="brand-tag">SDOT</span><time id="wall-clock" class="wall-clock" hidden></time></div>
        <p id="status-line" class="sub">${cameras.length} cameras · ${liveCount} streams · ArcGIS source</p>
      </div>
      <div class="header-actions">
        <label class="search-wrap"><span class="sr-only">Search cameras</span><input id="search" type="search" placeholder="Filter intersection, corridor, or coordinate (/)" autocomplete="off"><button id="search-clear" type="button" class="search-clear" aria-label="Clear search" hidden>×</button></label>
        <div class="view-toggle" role="group" aria-label="View mode"><button id="grid-view" type="button" class="active" aria-pressed="true">Grid</button><button id="wall-view" type="button" aria-pressed="false" title="Dense monitor wall (W)">Wall</button><button id="map-view" type="button" aria-pressed="false">Map</button></div>
        <div id="wall-controls" class="wall-controls" hidden>
          <div class="density-toggle" role="group" aria-label="Wall tile density"><button type="button" data-wall-density="s" aria-pressed="false" title="Compact tiles ([)">S</button><button type="button" data-wall-density="m" class="active" aria-pressed="true" title="Standard wall tiles">M</button><button type="button" data-wall-density="l" aria-pressed="false" title="Large tiles (])">L</button></div>
          <button id="theater-toggle" type="button" class="icon-button" aria-pressed="false" title="Fullscreen theater wall (F)">Theater</button>
        </div>
        <button id="settings-toggle" type="button" class="icon-button" aria-expanded="false" aria-controls="settings">Settings</button>
      </div>
    </header>
    <div id="theater-hud" class="theater-hud" role="toolbar" aria-label="Theater controls" hidden>
      <time id="theater-clock" class="wall-clock"></time>
      <div class="density-toggle" role="group" aria-label="Theater tile density"><button type="button" data-wall-density="s" aria-pressed="false">S</button><button type="button" data-wall-density="m" class="active" aria-pressed="true">M</button><button type="button" data-wall-density="l" aria-pressed="false">L</button></div>
      <button id="theater-live-grid" type="button" class="chip" aria-pressed="false"><i class="rec-dot" aria-hidden="true"></i>Live Grid</button>
      <button id="exit-theater" type="button" class="chip accent">Exit Theater</button>
    </div>
    <section id="settings" class="settings" aria-label="Data source and diagnostics" hidden>
      <div class="settings-source-row">
        <div class="settings-copy"><strong>Data source</strong><p>Switch camera catalogs or point at an ArcGIS FeatureServer endpoint.</p></div>
        <div class="settings-sources" role="group" aria-label="Catalog provider"><button id="source-arcgis" type="button" class="chip active" aria-pressed="true">ArcGIS</button><button id="source-sdot" type="button" class="chip" aria-pressed="false">SDOT Socrata</button></div>
        <input id="arcgis-url" type="url" value="${esc(DEFAULT_FEATURE_SERVICE)}" aria-label="ArcGIS FeatureServer URL">
        <div class="settings-actions"><button id="apply-source" type="button" class="chip accent">Apply source</button><button id="restore-source" type="button" class="chip">Restore default</button></div>
        <p id="source-error" class="error" role="alert"></p>
      </div>
      <div id="diagnostics" class="diagnostics" aria-label="Feed diagnostics"></div>
    </section>
    <section id="pulse" class="pulse" aria-label="Seattle Pulse"><div class="pulse-bar pulse-loading"><div class="pulse-summary"><span class="pulse-kicker">Pulse</span><strong>Checking city activity…</strong></div><div class="pulse-controls"><button id="pulse-refresh" type="button" class="chip">Refresh</button></div></div></section>
    <section class="toolbar" aria-label="Camera filters">
      <div id="collections" class="collections" aria-label="Camera collections">${initialCollectionButtons(cameras)}</div>
      <div class="toolbar-row"><p id="visible-count">${cameras.length} visible / ${cameras.length} total</p><div class="toolbar-tools"><div id="match-toggle" class="match-toggle" role="group" aria-label="Filter match mode" hidden><button id="match-all" type="button" class="active" aria-pressed="true">Match all</button><button id="match-any" type="button" aria-pressed="false">Match any</button></div><button id="issue-indicator" type="button" class="chip issue-indicator" hidden>0 signal issues</button></div></div>
    </section>
    <main id="main"><div id="grid" class="grid">${first.map(card).join('')}</div><div id="map" class="map-shell" hidden></div><div id="empty" class="empty" role="status" hidden></div><div id="sentinel" aria-hidden="true"></div></main>
    <dialog id="modal" aria-labelledby="focus-title"><button id="close" type="button" class="modal-close" aria-label="Close camera focus">×</button><div id="modal-body"></div></dialog>
    <nav class="mobile-dock" aria-label="Primary navigation"><button type="button" data-mobile-view="grid" class="active" aria-pressed="true">Grid</button><button type="button" data-mobile-view="wall" aria-pressed="false">Wall</button><button type="button" data-mobile-view="map" aria-pressed="false">Map</button><button id="mobile-settings" type="button" aria-expanded="false" aria-controls="settings">Source</button></nav>
    <script id="bootstrap-data" type="application/json">${bootstrapPayload}</script><script type="module" src="/benchmark.js"></script>
  </body></html>`;
  return new Response(html, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=30, s-maxage=120, stale-while-revalidate=300, stale-if-error=86400',
    'Content-Security-Policy': "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; img-src 'self' data: blob: https://tiles.openfreemap.org https://services.arcgisonline.com; media-src 'self' blob: https://61e0c5d388c2e.streamlock.net; style-src 'self' 'unsafe-inline' https://unpkg.com; script-src 'self' https://cdn.jsdelivr.net https://unpkg.com https://static.cloudflareinsights.com; connect-src 'self' https://61e0c5d388c2e.streamlock.net https://tiles.openfreemap.org https://services.arcgisonline.com https://unpkg.com https://cdn.jsdelivr.net https://cloudflareinsights.com https://static.cloudflareinsights.com; worker-src 'self' blob:;",
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
  } });
}

function clampedNumber(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

async function image(request: Request, url: URL): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  const path = url.searchParams.get('path');
  if (!isSafeCameraImagePath(path)) return new Response('Bad image path', { status: 400 });
  const upstream = new URL(path, `https://${CAMERA_HOST}`);
  const accept = request.headers.get('Accept') || '';
  const format = accept.includes('image/avif') ? 'avif' : accept.includes('image/webp') ? 'webp' : undefined;
  const width = Math.round(clampedNumber(url.searchParams.get('w'), 480, 240, 960));
  const response = await fetch(upstream, {
    method: request.method,
    headers: { Accept: accept || 'image/avif,image/webp,image/*,*/*;q=0.8' },
    cf: { image: { width, fit: 'scale-down', quality: width > 480 ? 76 : 68, ...(format ? { format } : {}) }, cacheEverything: true, cacheTtl: 60 },
  } as RequestInit);
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=120');
  headers.set('Vary', 'Accept');
  headers.delete('Set-Cookie');
  return new Response(response.body, { status: response.status, headers });
}

function proxyVideoUrl(requestUrl: URL, upstreamUrl: URL): string {
  return `${requestUrl.origin}/api/video?url=${encodeURIComponent(`${upstreamUrl.pathname}${upstreamUrl.search}`)}`;
}

function rewritePlaylist(playlist: string, requestUrl: URL, upstreamUrl: URL): string {
  return playlist.split('\n').map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    try {
      const resolved = new URL(trimmed, upstreamUrl);
      return resolved.hostname === VIDEO_SERVER ? proxyVideoUrl(requestUrl, resolved) : line;
    } catch { return line; }
  }).join('\n');
}

async function video(request: Request, requestUrl: URL): Promise<Response> {
  const origin = request.headers.get('Origin');
  if (origin && origin !== requestUrl.origin) {
    return new Response('Forbidden', { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { Allow: 'GET, HEAD, OPTIONS', Vary: 'Origin' } });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
  const targetPath = requestUrl.searchParams.get('url');
  if (!targetPath || !targetPath.startsWith('/live/') || /[\\#%@\x00-\x1f\x7f]/.test(targetPath) || targetPath.includes('..')) {
    return new Response('Invalid video path', { status: 400 });
  }
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(`${VIDEO_ORIGIN}${targetPath}`);
  } catch {
    return new Response('Invalid video path', { status: 400 });
  }
  if (upstreamUrl.hostname !== VIDEO_SERVER || !upstreamUrl.pathname.startsWith('/live/')) {
    return new Response('Invalid video path', { status: 400 });
  }
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers: { Accept: request.headers.get('Accept') || '*/*' },
      redirect: 'follow',
      signal: AbortSignal.timeout(VIDEO_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return new Response(timedOut ? 'Video upstream timed out' : 'Video upstream unavailable', {
      status: timedOut ? 504 : 502,
      headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  const contentType = upstream.headers.get('Content-Type') || '';
  const isPlaylist = contentType.includes('mpegurl') || upstreamUrl.pathname.endsWith('.m3u8');
  const headers = new Headers(upstream.headers);
  headers.delete('Set-Cookie');
  headers.delete('Access-Control-Allow-Origin');
  headers.set('X-Content-Type-Options', 'nosniff');
  if (isPlaylist && request.method !== 'HEAD') {
    const text = await upstream.text();
    headers.set('Content-Type', 'application/vnd.apple.mpegurl');
    headers.delete('Content-Length');
    return new Response(rewritePlaylist(text, requestUrl, upstreamUrl), { status: upstream.status, headers });
  }
  if (upstreamUrl.pathname.endsWith('.ts')) headers.set('Content-Type', 'video/mp2t');
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  async fetch(request: Request, env: Env & HistoryBindings & PulseBindings): Promise<Response> {
    const url = new URL(request.url);
    const historyResponse = await handleHistoryRequest(request, url, env);
    if (historyResponse) return historyResponse;
    const pulseResponse = await handlePulseRequest(request, url, env);
    if (pulseResponse) return pulseResponse;
    if (url.pathname === '/') {
      try {
        const [rawCameras, hints] = await Promise.all([getCamerasWithFallback(), getCameraHealthHints(env)]);
        return page(prioritizeHealthyCameras(rawCameras, hints));
      } catch (error) {
        console.error(JSON.stringify({ event: 'home_data_error', message: error instanceof Error ? error.message : String(error) }));
        return new Response('Camera data temporarily unavailable', { status: 503 });
      }
    }
    if (url.pathname === '/api/cameras') {
      try {
        const source = url.searchParams.get('source') === 'sdot' ? 'sdot' : 'arcgis';
        const explicitService = url.searchParams.get('arcgis');
        // An explicitly requested source stays strict; the default catalog is resilient.
        const [rawCameras, hints] = await Promise.all([
          source === 'sdot'
            ? getSdotCameras()
            : explicitService
              ? getArcGISCameras(validatedFeatureService(explicitService))
              : getCamerasWithFallback(),
          getCameraHealthHints(env),
        ]);
        const cameras = prioritizeHealthyCameras(rawCameras, hints);
        return Response.json(cameras, { headers: { 'Cache-Control': 'public, max-age=30, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400' } });
      } catch (error) {
        console.error(JSON.stringify({ event: 'camera_api_error', message: error instanceof Error ? error.message : String(error) }));
        return Response.json({ error: 'Camera data unavailable' }, { status: 503 });
      }
    }
    if (url.pathname === '/api/image') return image(request, url);
    if (url.pathname === '/api/video') {
      try { return await video(request, url); }
      catch (error) {
        console.error(JSON.stringify({ event: 'video_proxy_error', message: error instanceof Error ? error.message : String(error) }));
        return new Response('Video upstream unavailable', { status: 502 });
      }
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(controller: { scheduledTime: number }, env: Env & HistoryBindings, ctx: { waitUntil(promise: Promise<void>): void }): Promise<void> {
    ctx.waitUntil((async () => {
      try {
        const cameras = await getCamerasWithFallback();
        await captureHistory(env, cameras, controller.scheduledTime);
        await purgeHistory(env, controller.scheduledTime);
      } catch (error) {
        console.error(JSON.stringify({ event: 'history_tick_error', message: error instanceof Error ? error.message : String(error) }));
      }
    })());
  },
};
