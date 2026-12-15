export type PulseD1Statement = {
  bind: (...values: unknown[]) => PulseD1Statement;
  all: <T>() => Promise<{ results?: T[] }>;
};

type PulseD1Database = {
  prepare: (query: string) => PulseD1Statement;
};

export type PulseBindings = { HISTORY_DB?: PulseD1Database };

export type SnapshotRow = {
  camera_id: string;
  camera_label: string;
  captured_at: number;
  r2_key: string;
  sha256: string;
  is_duplicate: number;
  visual_fingerprint: string | null;
  mean_luma: number | null;
  visual_contrast: number | null;
  latitude: number | null;
  longitude: number | null;
};

type ConfidenceBand = 'low' | 'moderate' | 'high';
type Severity = 'low' | 'moderate' | 'high';
type ObservationState = 'insufficient_data' | 'baseline' | 'changing' | 'persistent' | 'recovering';
type ChangeType = 'scene_shift' | 'brightness_shift' | 'visibility_shift' | 'high_visual_activity' | 'persistent_change' | 'stable';

type RawFrameMetrics = {
  spatialDifference: number;
  brightnessDelta: number;
  contrastDelta: number;
};

type AmbientOffsets = RawFrameMetrics;

type FrameMetrics = {
  pixelDifference: number;
  brightnessDelta: number;
  contrastDelta: number;
};

type BaselineData = {
  pixels: number[];
  mean: number;
  contrast: number;
  row: SnapshotRow;
};

type PreparedCamera = {
  rows: SnapshotRow[];
  baseline: BaselineData | null;
  rawComparisons: Array<{ row: SnapshotRow; raw: RawFrameMetrics | null }>;
};

type Observation = {
  cameraId: string;
  label: string;
  observedAt: number;
  capturedAt: number;
  changeType: ChangeType;
  direction?: 'up' | 'down' | 'recovering';
  severity: Severity;
  confidence: ConfidenceBand;
  confidenceScore: number;
  state: ObservationState;
  baselineWindowMinutes: number;
  sampleCount: number;
  persistenceSamples: number;
  transitions: number;
  uniqueScenes: number;
  transitionRate: number;
  score: number;
  reason: string;
  corridor: string | null;
  latitude: number | null;
  longitude: number | null;
  metrics: FrameMetrics & { sceneDiversity: number; transitionRate: number };
  evidence: {
    beforeCapturedAt: number | null;
    afterCapturedAt: number;
    beforeImageUrl: string | null;
    afterImageUrl: string;
    firstObservedAt: number | null;
    lastObservedAt: number;
  };
  display: { headline: string; detail: string };
};

type CorrelatedEvent = {
  id: string;
  title: string;
  cameraIds: string[];
  cameraCount: number;
  firstObservedAt: number;
  lastObservedAt: number;
  severity: Severity;
  confidence: ConfidenceBand;
  center: { lat: number; lng: number } | null;
  detail: string;
};

const DEFAULT_WINDOW_MINUTES = 60;
const MAX_WINDOW_MINUTES = 360;
const MAX_LIMIT = 24;
const MIN_SURFACED_SCORE = 40;
const MIN_ACTIVE_SCORE = 45;
const MIN_CORRELATE_SCORE = 48;
const MIN_AMBIENT_CAMERAS = 10;
const MAX_AMBIENT_SPATIAL_OFFSET = 0.05;
const RECENT_SLOTS = 4;
const CORRELATION_RADIUS_KM = 1.4;
const CORRELATION_WINDOW_MS = 10 * 60 * 1000;
const ZERO_AMBIENT: AmbientOffsets = { spatialDifference: 0, brightnessDelta: 0, contrastDelta: 0 };

function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'public, max-age=20, s-maxage=45, stale-while-revalidate=90');
  return new Response(JSON.stringify(data), { ...init, headers });
}

function historyImageUrl(key: string | null): string | null {
  return key ? `/api/history/image?key=${encodeURIComponent(key)}` : null;
}

function corridorWeight(label: string): { weight: number; corridor: string | null } {
  const value = label.toLowerCase();
  const groups: Array<[string, RegExp[], number]> = [
    ['I-5', [/\bi-?5\b/, /\binterstate 5\b/], 4],
    ['I-90', [/\bi-?90\b/, /\binterstate 90\b/], 4],
    ['SR-520', [/\bsr[ -]?520\b/, /\bstate route 520\b/, /\b520 bridge\b/], 4],
    ['I-405', [/\bi-?405\b/, /\binterstate 405\b/], 3],
    ['Aurora / SR-99', [/\baurora(?: ave(?:nue)?)?\b/, /\bsr[ -]?99\b/], 4],
    ['West Seattle', [/\bwest seattle\b/, /\bspokane (?:st|street)\b/], 4],
    ['Major bridge', [/\bbridge\b/, /\bfremont\b/, /\bballard\b/, /\bmontlake\b/, /\buniversity bridge\b/], 3],
    ['Downtown core', [/\b1st ave(?:nue)?\b/, /\b2nd ave(?:nue)?\b/, /\b3rd ave(?:nue)?\b/, /\b4th ave(?:nue)?\b/, /\b5th ave(?:nue)?\b/, /\b6th ave(?:nue)?\b/, /\bpike(?: st(?:reet)?)?\b/, /\bpine(?: st(?:reet)?)?\b/, /\bmadison(?: st(?:reet)?)?\b/, /\byesler(?: way)?\b/, /\bjackson(?: st(?:reet)?)?\b/], 2],
  ];
  for (const [corridor, patterns, weight] of groups) {
    if (patterns.some((pattern) => pattern.test(value))) return { weight, corridor };
  }
  return { weight: 0, corridor: null };
}

function decodeFingerprint(value: string | null): number[] | null {
  if (!value) return null;
  try {
    const raw = atob(value);
    const result = Array.from(raw, (char) => char.charCodeAt(0));
    return result.length ? result : null;
  } catch {
    return null;
  }
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function meanOf(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function baselineFingerprint(rows: SnapshotRow[]): BaselineData | null {
  const usable = rows.map((row) => ({ row, pixels: decodeFingerprint(row.visual_fingerprint) })).filter((item): item is { row: SnapshotRow; pixels: number[] } => Boolean(item.pixels));
  if (usable.length < 3) return null;
  const length = usable[0].pixels.length;
  if (!length || usable.some((item) => item.pixels.length !== length)) return null;
  const pixels = Array.from({ length }, (_, index) => median(usable.map((item) => item.pixels[index])));
  const mean = median(usable.map((item) => Number(item.row.mean_luma) || 0));
  const contrast = median(usable.map((item) => Number(item.row.visual_contrast) || 0));
  const representative = usable.reduce((best, item) => {
    const distance = item.pixels.reduce((sum, value, index) => sum + Math.abs(value - pixels[index]), 0);
    return !best || distance < best.distance ? { row: item.row, distance } : best;
  }, null as { row: SnapshotRow; distance: number } | null);
  return {
    pixels,
    mean,
    contrast,
    row: representative?.row ?? usable[0].row,
  };
}

function compareFrame(row: SnapshotRow, baseline: BaselineData): RawFrameMetrics | null {
  const pixels = decodeFingerprint(row.visual_fingerprint);
  if (!pixels || pixels.length !== baseline.pixels.length) return null;
  const rowMean = meanOf(pixels);
  const baseMean = meanOf(baseline.pixels);
  const spatialDifference = pixels.reduce((sum, value, index) => {
    const centeredRow = value - rowMean;
    const centeredBase = baseline.pixels[index] - baseMean;
    return sum + Math.abs(centeredRow - centeredBase);
  }, 0) / (pixels.length * 255);
  const brightnessDelta = ((Number(row.mean_luma) || 0) - baseline.mean) / 255;
  const contrastDelta = ((Number(row.visual_contrast) || 0) - baseline.contrast) / 128;
  return {
    spatialDifference,
    brightnessDelta,
    contrastDelta,
  };
}

function normalizeFrameMetrics(raw: RawFrameMetrics | null, ambient: AmbientOffsets): FrameMetrics | null {
  if (!raw) return null;
  return {
    pixelDifference: Number(Math.max(0, raw.spatialDifference - ambient.spatialDifference).toFixed(4)),
    brightnessDelta: Number((raw.brightnessDelta - ambient.brightnessDelta).toFixed(4)),
    contrastDelta: Number((raw.contrastDelta - ambient.contrastDelta).toFixed(4)),
  };
}

function prepareCamera(rows: SnapshotRow[]): PreparedCamera | null {
  if (rows.length < 2) return null;
  const visualRows = rows.filter((row) => row.visual_fingerprint);
  const recentCount = Math.min(RECENT_SLOTS, Math.max(0, visualRows.length - 3));
  const baselineRows = recentCount > 0 ? visualRows.slice(0, -recentCount) : visualRows;
  const recent = recentCount > 0 ? visualRows.slice(-recentCount) : [];
  const baseline = baselineFingerprint(baselineRows);
  const rawComparisons = baseline ? recent.map((row) => ({ row, raw: compareFrame(row, baseline) })) : [];
  return { rows, baseline, rawComparisons };
}

function computeAmbientBySlot(prepared: PreparedCamera[]): AmbientOffsets[] {
  const slots = Array.from({ length: RECENT_SLOTS }, () => ({
    spatial: [] as number[],
    brightness: [] as number[],
    contrast: [] as number[],
  }));

  for (const entry of prepared) {
    if (!entry.baseline || !entry.rawComparisons.length) continue;
    const count = entry.rawComparisons.length;
    for (let index = 0; index < count; index += 1) {
      const offsetFromEnd = count - 1 - index;
      const raw = entry.rawComparisons[index].raw;
      if (!raw || offsetFromEnd < 0 || offsetFromEnd >= RECENT_SLOTS) continue;
      slots[offsetFromEnd].spatial.push(raw.spatialDifference);
      slots[offsetFromEnd].brightness.push(raw.brightnessDelta);
      slots[offsetFromEnd].contrast.push(raw.contrastDelta);
    }
  }

  return slots.map((slot) => {
    if (slot.brightness.length < MIN_AMBIENT_CAMERAS) return ZERO_AMBIENT;
    return {
      spatialDifference: Math.min(MAX_AMBIENT_SPATIAL_OFFSET, Math.max(0, median(slot.spatial))),
      brightnessDelta: median(slot.brightness),
      contrastDelta: median(slot.contrast),
    };
  });
}

function isMeaningfulChange(metrics: FrameMetrics | null): boolean {
  return Boolean(metrics && (metrics.pixelDifference >= 0.09 || Math.abs(metrics.brightnessDelta) >= 0.16 || metrics.contrastDelta <= -0.2));
}

function confidenceBand(value: number): ConfidenceBand {
  if (value >= 0.76) return 'high';
  if (value >= 0.48) return 'moderate';
  return 'low';
}

function severityBand(value: number): Severity {
  if (value >= 0.66) return 'high';
  if (value >= 0.34) return 'moderate';
  return 'low';
}

function deriveObservation(
  entry: PreparedCamera,
  now: number,
  windowMinutes: number,
  ambientBySlot: AmbientOffsets[],
  hasVisualCoverage: boolean,
): Observation | null {
  const { rows, baseline, rawComparisons } = entry;
  if (rows.length < 2) return null;
  const latest = rows[rows.length - 1];
  const transitions = rows.slice(1).reduce((sum, row, index) => sum + (row.sha256 !== rows[index].sha256 ? 1 : 0), 0);
  const uniqueScenes = new Set(rows.map((row) => row.sha256)).size;
  const transitionRate = rows.length ? transitions / rows.length : 0;
  const corridor = corridorWeight(latest.camera_label || '');
  const ageMinutes = Math.max(0, (now - latest.captured_at) / 60000);
  const freshness = Math.max(0, 1 - ageMinutes / 20);

  if (!baseline) {
    // When visual fingerprints exist across the catalog, suppress un-fingerprinted SHA-256 timestamp churn.
    if (hasVisualCoverage) return null;
    const confidenceScore = Math.min(0.72, rows.length / 10);
    const confidence = confidenceBand(confidenceScore);
    if (confidence === 'low' || transitions < 2 || uniqueScenes < 2) return null;
    const score = Math.round(Math.min(64, transitions * 7 + transitionRate * 24 + freshness * 8 + corridor.weight));
    if (score < MIN_SURFACED_SCORE) return null;
    const headline = transitions >= 5 ? 'Repeated scene changes' : 'Recent visual change';
    return {
      cameraId: latest.camera_id,
      label: latest.camera_label,
      observedAt: now,
      capturedAt: latest.captured_at,
      changeType: transitions >= 5 ? 'high_visual_activity' : 'scene_shift',
      severity: severityBand(score / 100),
      confidence,
      confidenceScore: Number(confidenceScore.toFixed(2)),
      state: 'changing',
      baselineWindowMinutes: windowMinutes,
      sampleCount: rows.length,
      persistenceSamples: 1,
      transitions,
      uniqueScenes,
      transitionRate: Number(transitionRate.toFixed(3)),
      score,
      reason: headline,
      corridor: corridor.corridor,
      latitude: latest.latitude,
      longitude: latest.longitude,
      metrics: { pixelDifference: 0, brightnessDelta: 0, contrastDelta: 0, sceneDiversity: uniqueScenes, transitionRate: Number(transitionRate.toFixed(3)) },
      evidence: {
        beforeCapturedAt: rows[0]?.captured_at ?? null,
        afterCapturedAt: latest.captured_at,
        beforeImageUrl: historyImageUrl(rows[0]?.r2_key ?? null),
        afterImageUrl: historyImageUrl(latest.r2_key)!,
        firstObservedAt: rows[Math.max(0, rows.length - Math.min(transitions, rows.length))]?.captured_at ?? null,
        lastObservedAt: latest.captured_at,
      },
      display: { headline, detail: `${transitions} meaningful scene transitions in the recent window` },
    };
  }

  const visualRows = rows.filter((row) => row.visual_fingerprint);
  const comparisonCount = rawComparisons.length;
  const comparisons = rawComparisons.map((item, index) => {
    const offsetFromEnd = comparisonCount - 1 - index;
    const ambient = ambientBySlot[offsetFromEnd] ?? ZERO_AMBIENT;
    return { row: item.row, metrics: normalizeFrameMetrics(item.raw, ambient) };
  });
  const changed = comparisons.map((item) => isMeaningfulChange(item.metrics));
  let persistenceSamples = 0;
  for (let index = changed.length - 1; index >= 0 && changed[index]; index -= 1) persistenceSamples += 1;
  const latestMetrics = comparisons[comparisons.length - 1]?.metrics ?? null;
  const latestChanged = isMeaningfulChange(latestMetrics);
  const previousChanged = changed.slice(0, -1).some(Boolean);
  let state: ObservationState = 'baseline';
  if (latestChanged && persistenceSamples >= 3) state = 'persistent';
  else if (latestChanged) state = 'changing';
  else if (previousChanged) state = 'recovering';

  // Only surface cameras actively exhibiting visual change in the newest capture.
  if (state !== 'changing' && state !== 'persistent') return null;

  const sampleConfidence = Math.min(1, visualRows.length / 8);
  const persistenceConfidence = Math.min(1, Math.max(1, persistenceSamples) / 3);
  const confidenceScore = Math.min(1, sampleConfidence * (0.72 + persistenceConfidence * 0.28));
  const confidence = confidenceBand(confidenceScore);
  if (confidence === 'low') return null;

  const pixel = latestMetrics?.pixelDifference ?? 0;
  const brightness = latestMetrics?.brightnessDelta ?? 0;
  const contrast = latestMetrics?.contrastDelta ?? 0;
  const magnitude = Math.max(pixel / 0.18, Math.abs(brightness) / 0.28, Math.max(0, -contrast) / 0.32);
  const severity = severityBand(Math.min(1, magnitude));

  let changeType: ChangeType;
  let direction: Observation['direction'];
  let headline: string;
  let detail: string;

  if (state === 'persistent') {
    changeType = 'persistent_change';
    headline = 'Persistent visual change';
    detail = `Different from baseline across ${persistenceSamples} consecutive captures`;
  } else if (pixel >= 0.09) {
    changeType = 'scene_shift';
    headline = pixel >= 0.16 ? 'Large visual change' : 'Scene shifted from recent baseline';
    detail = `Visual difference is ${Math.round(pixel * 100)}% from the recent baseline`;
  } else if (Math.abs(brightness) >= 0.16) {
    changeType = 'brightness_shift';
    direction = brightness > 0 ? 'up' : 'down';
    headline = brightness > 0 ? 'Scene became materially brighter' : 'Scene became materially darker';
    detail = `Brightness shifted ${Math.round(Math.abs(brightness) * 100)}% beyond ambient lighting`;
  } else if (contrast <= -0.2) {
    changeType = 'visibility_shift';
    direction = 'down';
    headline = 'Visibility or contrast dropped';
    detail = `Contrast is ${Math.round(Math.abs(contrast) * 100)}% below recent ambient conditions`;
  } else {
    return null;
  }

  const stateBoost = state === 'persistent' ? 22 : 12;
  const severityBoost = severity === 'high' ? 28 : severity === 'moderate' ? 18 : 8;
  const persistenceBoost = Math.min(18, persistenceSamples * 6);
  const confidenceBoost = confidence === 'high' ? 16 : 10;
  const score = Math.round(Math.min(100, stateBoost + severityBoost + persistenceBoost + confidenceBoost + freshness * 8 + corridor.weight));
  if (score < MIN_SURFACED_SCORE) return null;

  let firstObservedAt: number | null = null;
  for (let index = changed.length - persistenceSamples; index < changed.length; index += 1) {
    if (index >= 0 && changed[index]) { firstObservedAt = comparisons[index].row.captured_at; break; }
  }

  return {
    cameraId: latest.camera_id,
    label: latest.camera_label,
    observedAt: now,
    capturedAt: latest.captured_at,
    changeType,
    ...(direction ? { direction } : {}),
    severity,
    confidence,
    confidenceScore: Number(confidenceScore.toFixed(2)),
    state,
    baselineWindowMinutes: windowMinutes,
    sampleCount: rows.length,
    persistenceSamples,
    transitions,
    uniqueScenes,
    transitionRate: Number(transitionRate.toFixed(3)),
    score,
    reason: headline,
    corridor: corridor.corridor,
    latitude: latest.latitude,
    longitude: latest.longitude,
    metrics: {
      pixelDifference: Number(pixel.toFixed(4)),
      brightnessDelta: Number(brightness.toFixed(4)),
      contrastDelta: Number(contrast.toFixed(4)),
      sceneDiversity: uniqueScenes,
      transitionRate: Number(transitionRate.toFixed(3)),
    },
    evidence: {
      beforeCapturedAt: baseline.row.captured_at,
      afterCapturedAt: latest.captured_at,
      beforeImageUrl: historyImageUrl(baseline.row.r2_key),
      afterImageUrl: historyImageUrl(latest.r2_key)!,
      firstObservedAt,
      lastObservedAt: latest.captured_at,
    },
    display: { headline, detail },
  };
}

function haversineKm(a: Observation, b: Observation): number {
  if (a.latitude == null || a.longitude == null || b.latitude == null || b.longitude == null) return Infinity;
  const toRad = (value: number) => value * Math.PI / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function shortCameraLabel(label: string): string {
  const compact = label
    .replace(/\bAvenue\b/gi, 'Ave')
    .replace(/\bStreet\b/gi, 'St')
    .replace(/\bBoulevard\b/gi, 'Blvd')
    .replace(/\s+(?:NS|EW|NB|SB|EB|WB)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return compact.length <= 24 ? compact : `${compact.slice(0, 23).trimEnd()}…`;
}

function clampedNumber(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

const SHARED_PLACEHOLDER_THRESHOLD = 3;

function detectSharedPlaceholders(grouped: Map<string, SnapshotRow[]>) {
  const shaCounts = new Map<string, number>();
  const fpCounts = new Map<string, number>();
  for (const rows of grouped.values()) {
    const latest = rows[rows.length - 1];
    if (!latest) continue;
    if (latest.sha256) shaCounts.set(latest.sha256, (shaCounts.get(latest.sha256) ?? 0) + 1);
    if (latest.visual_fingerprint) {
      fpCounts.set(latest.visual_fingerprint, (fpCounts.get(latest.visual_fingerprint) ?? 0) + 1);
    }
  }
  const sharedSha = new Set(
    [...shaCounts.entries()].filter(([, count]) => count >= SHARED_PLACEHOLDER_THRESHOLD).map(([sha]) => sha),
  );
  const sharedFp = new Set(
    [...fpCounts.entries()].filter(([, count]) => count >= SHARED_PLACEHOLDER_THRESHOLD).map(([fp]) => fp),
  );
  return { sharedSha, sharedFp };
}

function correlate(items: Observation[]): CorrelatedEvent[] {
  const eligible = items.filter((item) => (
    item.latitude != null
    && item.longitude != null
    && item.confidence !== 'low'
    && item.score >= MIN_CORRELATE_SCORE
    && (item.persistenceSamples >= 2 || item.severity !== 'low')
  ));
  const used = new Set<string>();
  const cellCounts = new Map<string, number>();
  const drafts: Array<CorrelatedEvent & { corridor: string | null; anchorLabel: string; baseTitle: string }> = [];
  for (const anchor of eligible) {
    if (used.has(anchor.cameraId)) continue;
    const group = eligible.filter((candidate) => !used.has(candidate.cameraId) && Math.abs(candidate.capturedAt - anchor.capturedAt) <= CORRELATION_WINDOW_MS && haversineKm(anchor, candidate) <= CORRELATION_RADIUS_KM);
    if (group.length < 2) continue;
    group.forEach((item) => used.add(item.cameraId));
    const lat = group.reduce((sum, item) => sum + Number(item.latitude), 0) / group.length;
    const lng = group.reduce((sum, item) => sum + Number(item.longitude), 0) / group.length;
    const highCount = group.filter((item) => item.severity === 'high').length;
    const highConfidence = group.filter((item) => item.confidence === 'high').length;
    const corridorCounts = new Map<string, number>();
    for (const item of group) {
      if (item.corridor) corridorCounts.set(item.corridor, (corridorCounts.get(item.corridor) ?? 0) + 1);
    }
    let corridor: string | null = null;
    let bestCount = 0;
    for (const [name, count] of corridorCounts) {
      if (count > bestCount) {
        corridor = name;
        bestCount = count;
      }
    }
    const baseTitle = corridor ? `${corridor} area changing` : 'Nearby cameras changing';
    const slug = (corridor || 'area').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'area';
    const baseId = `event-${slug}-${Math.round(lat * 100)}-${Math.round(lng * 100)}`;
    const seenCount = (cellCounts.get(baseId) ?? 0) + 1;
    cellCounts.set(baseId, seenCount);
    const id = seenCount === 1 ? baseId : `${baseId}-${seenCount}`;
    drafts.push({
      id,
      title: baseTitle,
      baseTitle,
      corridor,
      anchorLabel: anchor.label,
      cameraIds: group.map((item) => item.cameraId),
      cameraCount: group.length,
      firstObservedAt: Math.min(...group.map((item) => item.evidence.firstObservedAt || item.capturedAt)),
      lastObservedAt: Math.max(...group.map((item) => item.capturedAt)),
      severity: highCount ? 'high' : group.some((item) => item.severity === 'moderate') ? 'moderate' : 'low',
      confidence: highConfidence >= Math.ceil(group.length / 2) ? 'high' : 'moderate',
      center: { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) },
      detail: `${group.length} nearby cameras changed within ${Math.round(CORRELATION_WINDOW_MS / 60000)} minutes`,
    });
  }

  const topDrafts = drafts
    .sort((a, b) => b.cameraCount - a.cameraCount || b.lastObservedAt - a.lastObservedAt)
    .slice(0, 8);
  const titleCounts = new Map<string, number>();
  for (const draft of topDrafts) {
    titleCounts.set(draft.baseTitle, (titleCounts.get(draft.baseTitle) ?? 0) + 1);
  }
  return topDrafts.map(({ corridor, anchorLabel, baseTitle, ...event }) => {
    if ((titleCounts.get(baseTitle) ?? 0) <= 1) return event;
    const qualifier = shortCameraLabel(anchorLabel);
    const title = corridor ? `${corridor} (${qualifier}) changing` : `${qualifier} area changing`;
    return { ...event, title };
  });
}

export function analyzePulseSnapshots(
  grouped: Map<string, SnapshotRow[]>,
  now: number,
  windowMinutes = DEFAULT_WINDOW_MINUTES,
  limit = 12,
) {
  const { sharedSha, sharedFp } = detectSharedPlaceholders(grouped);
  const isPlaceholder = (row: SnapshotRow) => (
    sharedSha.has(row.sha256) || Boolean(row.visual_fingerprint && sharedFp.has(row.visual_fingerprint))
  );

  const prepared: PreparedCamera[] = [];
  for (const rows of grouped.values()) {
    const latest = rows[rows.length - 1];
    if (!latest || isPlaceholder(latest)) continue;
    const cleaned = rows.filter((row) => !isPlaceholder(row));
    const entry = prepareCamera(cleaned);
    if (entry) prepared.push(entry);
  }
  const ambientBySlot = computeAmbientBySlot(prepared);
  const hasVisualCoverage = prepared.some((entry) => entry.baseline !== null);

  const all = prepared
    .map((entry) => deriveObservation(entry, now, windowMinutes, ambientBySlot, hasVisualCoverage))
    .filter((item): item is Observation => Boolean(item))
    .sort((a, b) => b.score - a.score || b.persistenceSamples - a.persistenceSamples || b.capturedAt - a.capturedAt);
  const items = all.slice(0, limit);
  const events = correlate(all);
  const active = all.filter((item) => item.score >= MIN_ACTIVE_SCORE).length;
  const top = all.slice(0, Math.min(10, all.length));
  const pulseScore = top.length ? Math.round(top.reduce((sum, item) => sum + item.score, 0) / top.length) : 0;
  const state = events.length >= 3 || pulseScore >= 65 ? 'high activity' : events.length || pulseScore >= 40 ? 'active' : pulseScore >= 20 ? 'some movement' : 'quiet';
  const observationIndex = all.map((item) => ({
    cameraId: item.cameraId,
    capturedAt: item.capturedAt,
    score: item.score,
    reason: item.reason,
    state: item.state,
    severity: item.severity,
    confidence: item.confidence,
    display: item.display,
  }));

  return {
    generatedAt: now,
    windowMinutes,
    pulseScore,
    state,
    activeCameras: active,
    camerasAnalyzed: grouped.size,
    observationCount: all.length,
    eventCount: events.length,
    ambientBrightnessDelta: Number((ambientBySlot[0]?.brightnessDelta ?? 0).toFixed(4)),
    methodology: 'Ranks deterministic visual observations using recent camera baselines normalized against citywide ambient lighting shifts, plus persistence, severity, confidence and freshness. Nearby qualifying observations may be correlated. It does not infer crashes, congestion, weather, incidents or causes.',
    observationIndex,
    events,
    items,
  };
}

export async function handlePulseRequest(request: Request, url: URL, env: PulseBindings): Promise<Response | null> {
  if (url.pathname !== '/api/pulse') return null;
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
  if (!env.HISTORY_DB) return json({ error: 'Pulse history is not configured' }, { status: 503 });
  const windowMinutes = Math.floor(clampedNumber(url.searchParams.get('window'), DEFAULT_WINDOW_MINUTES, 15, MAX_WINDOW_MINUTES));
  const limit = Math.floor(clampedNumber(url.searchParams.get('limit'), 12, 1, MAX_LIMIT));
  const now = Date.now();
  const cutoff = now - windowMinutes * 60000;
  const result = await env.HISTORY_DB.prepare(`
    SELECT camera_id, camera_label, captured_at, r2_key, sha256, is_duplicate,
           visual_fingerprint, mean_luma, visual_contrast, latitude, longitude
      FROM camera_snapshots
     WHERE captured_at >= ?
     ORDER BY captured_at ASC
  `).bind(cutoff).all<SnapshotRow>();

  const grouped = new Map<string, SnapshotRow[]>();
  for (const row of result.results ?? []) {
    const rows = grouped.get(row.camera_id) ?? [];
    rows.push(row);
    grouped.set(row.camera_id, rows);
  }

  return json(analyzePulseSnapshots(grouped, now, windowMinutes, limit));
}
