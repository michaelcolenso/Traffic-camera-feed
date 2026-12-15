export type IncidentKind = 'collision' | 'closure' | 'incident' | 'roadwork' | 'scheduled';
export type IncidentSeverity = 'high' | 'moderate' | 'low';
export type IncidentSource = 'wsdot' | 'seattle911';

export type RoadIncident = {
  id: string;
  source: IncidentSource;
  sourceLabel: string;
  kind: IncidentKind;
  category: string;
  severity: IncidentSeverity;
  activeNow: boolean;
  road: string;
  direction?: string;
  title: string;
  detail: string;
  lat: number;
  lng: number;
  line?: Array<[number, number]>;
  reportedAt: number;
  url: string;
};

export type IncidentsResponse = {
  generatedAt: number;
  windowMinutes: number;
  activeCount: number;
  scheduledCount: number;
  sources: {
    wsdot: { ok: boolean; count: number };
    seattle911: { ok: boolean; count: number };
  };
  incidents: RoadIncident[];
};

export type WsdotAlertFeature = {
  attributes?: Record<string, unknown>;
  geometry?: {
    x?: number;
    y?: number;
    paths?: number[][][];
  } | null;
};

export type Seattle911Row = {
  address?: string;
  type?: string;
  datetime?: string;
  latitude?: string | number;
  longitude?: string | number;
  incident_number?: string;
  report_location?: { coordinates?: [number, number] };
};

export const WSDOT_ALERTS_BASE = 'https://data.wsdot.wa.gov/arcgis/rest/services/TravelInformation/TravelInfoRoadAlerts/FeatureServer';
export const SEATTLE_ALERTS_BBOX = '-122.50,47.40,-122.05,47.82';
export const SEATTLE_911_ENDPOINT = 'https://data.seattle.gov/resource/kzjm-xkqj.json';
export const INCIDENT_FETCH_TIMEOUT_MS = 7000;
export const DEFAULT_911_WINDOW_MINUTES = 90;

const WSDOT_OUT_FIELDS = [
  'OBJECTID',
  'TravelCenterPriorityId',
  'EventCategoryDescription',
  'EventCategoryTypeDescription',
  'EventPriorityID',
  'Road',
  'RoadDirection',
  'HeadlineMessage',
  'LastModifiedDate',
  'RoadClosedFlag',
].join(',');

const PACIFIC_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function pacificWallAsUtc(utcMs: number): number {
  const parts = PACIFIC_FORMATTER.formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  const hour = map.hour === 24 ? 0 : (map.hour || 0);
  return Date.UTC(map.year || 0, (map.month || 1) - 1, map.day || 1, hour, map.minute || 0, map.second || 0);
}

/**
 * Parses Socrata's timezone-less `America/Los_Angeles` wall-clock timestamps
 * (e.g. `"2026-12-14T09:02:00.000"`) into UTC epoch ms across PST/PDT.
 */
export function parsePacificLocalTimestamp(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = match[7] ? Number(match[7].padEnd(3, '0')) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const targetSecUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const checkDate = new Date(targetSecUtc);
  if (
    checkDate.getUTCFullYear() !== year
    || checkDate.getUTCMonth() !== month - 1
    || checkDate.getUTCDate() !== day
  ) {
    return null;
  }

  let guess = targetSecUtc + 8 * 3600_000;
  guess += targetSecUtc - pacificWallAsUtc(guess);
  guess += targetSecUtc - pacificWallAsUtc(guess);
  return guess + ms;
}

export function sanitizeHeadline(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

export function isTraffic911Type(type: string): boolean {
  if (typeof type !== 'string') return false;
  const trimmed = type.trim();
  if (!trimmed) return false;
  if (/alarm|aid response(?!.*(?:mvi|motor|freeway))|medic response(?!.*(?:mvi|motor|freeway))|elevator|lock in/i.test(trimmed)) {
    return false;
  }
  return /\bmvi\b|motor vehicle|freeway|car fire|vehicle fire|\bauto fire\b(?!\s+alarm)|bus\b|train\b|pedestrian|bicycle|motorcycle|tunnel|bridge|wires down|tree down|fuel spill|hazmat|extrication/i.test(trimmed);
}

function shortenDirection(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;
  if (value === 'northbound' || value === 'nb' || value === 'n') return 'NB';
  if (value === 'southbound' || value === 'sb' || value === 's') return 'SB';
  if (value === 'eastbound' || value === 'eb' || value === 'e') return 'EB';
  if (value === 'westbound' || value === 'wb' || value === 'w') return 'WB';
  if (value === 'both directions' || value === 'both') return 'Both';
  return raw.trim();
}

function downsampleLine(path: number[][], maxPoints = 24): Array<[number, number]> {
  const valid: Array<[number, number]> = [];
  for (const pt of path) {
    if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
      valid.push([Number(pt[0].toFixed(6)), Number(pt[1].toFixed(6))]);
    }
  }
  if (valid.length <= maxPoints) return valid;
  const out: Array<[number, number]> = [];
  const last = valid.length - 1;
  for (let i = 0; i < maxPoints; i += 1) {
    const idx = Math.round((i * last) / (maxPoints - 1));
    out.push(valid[idx]);
  }
  return out;
}

function extractWsdotGeometry(geometry: WsdotAlertFeature['geometry']): {
  lat: number;
  lng: number;
  line?: Array<[number, number]>;
} | null {
  if (!geometry) return null;
  if (Number.isFinite(geometry.x) && Number.isFinite(geometry.y)) {
    const lng = Number(geometry.x);
    const lat = Number(geometry.y);
    if (lat >= 45 && lat <= 50 && lng >= -125 && lng <= -116) {
      return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
    }
    return null;
  }
  if (Array.isArray(geometry.paths) && geometry.paths.length > 0) {
    let longest: number[][] = [];
    for (const path of geometry.paths) {
      if (Array.isArray(path) && path.length > longest.length) longest = path;
    }
    const line = downsampleLine(longest, 24);
    if (line.length < 2) return null;
    const mid = line[Math.floor(line.length / 2)];
    const lng = mid[0];
    const lat = mid[1];
    if (lat >= 45 && lat <= 50 && lng >= -125 && lng <= -116) {
      return { lat, lng, line };
    }
  }
  return null;
}

function classifyWsdotAlert(
  categoryDesc: string,
  categoryType: string,
  priority: number,
  closed: boolean,
  detail: string,
): { kind: IncidentKind; severity: IncidentSeverity; activeNow: boolean } {
  const catLower = categoryDesc.toLowerCase();
  const typeLower = categoryType.toLowerCase();

  if (closed || /\bclosure\b|\bclosed\b/.test(catLower)) {
    return { kind: 'closure', severity: 'high', activeNow: true };
  }
  if (typeLower === 'incident') {
    if (/collision|crash|accident/.test(catLower)) {
      return { kind: 'collision', severity: 'high', activeNow: true };
    }
    return { kind: 'incident', severity: priority <= 1 ? 'high' : 'moderate', activeNow: true };
  }
  if (typeLower === 'construction' || typeLower === 'maintenance') {
    const futureText = /\bwill close\b|\bwill be closed\b|\bstarting the night of\b|\bbeginning (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|at \d)/i.test(detail)
      && !/\bis closed\b|\bare closed\b|\bblocking\b|\bblocked\b/i.test(detail);
    if (futureText && priority >= 3 && !closed) {
      return { kind: 'scheduled', severity: 'low', activeNow: false };
    }
    return { kind: 'roadwork', severity: priority <= 2 ? 'moderate' : 'low', activeNow: true };
  }
  if (/collision|crash|accident/.test(catLower)) {
    return { kind: 'collision', severity: 'high', activeNow: true };
  }
  return {
    kind: 'incident',
    severity: priority <= 1 ? 'high' : priority <= 2 ? 'moderate' : 'low',
    activeNow: true,
  };
}

function parseWsdotFeature(feature: WsdotAlertFeature): { key: string; incident: RoadIncident; hasPoint: boolean } | null {
  const attrs = feature.attributes ?? {};
  const closed = Number(attrs.RoadClosedFlag) === 1;
  const categoryDesc = String(attrs.EventCategoryDescription || attrs.EventCategoryTypeDescription || 'Road alert').trim();
  const categoryType = String(attrs.EventCategoryTypeDescription || '').trim();
  if (/rest area|low tide|ferry/i.test(`${categoryType} ${categoryDesc}`) && !closed) {
    return null;
  }

  const geo = extractWsdotGeometry(feature.geometry);
  if (!geo) return null;

  const objectId = attrs.OBJECTID != null ? String(attrs.OBJECTID) : '';
  const road = String(attrs.Road || '').trim();
  const direction = shortenDirection(attrs.RoadDirection);
  const detail = sanitizeHeadline(String(attrs.HeadlineMessage || ''));
  const rawPriority = Number(attrs.EventPriorityID ?? attrs.TravelCenterPriorityId);
  const priority = Number.isFinite(rawPriority) ? rawPriority : 3;
  const lastModified = Number(attrs.LastModifiedDate);
  const reportedAt = Number.isFinite(lastModified) && lastModified > 0 ? lastModified : Date.now();
  const { kind, severity, activeNow } = classifyWsdotAlert(categoryDesc, categoryType, priority, closed, detail);

  const roadPart = [road, direction].filter(Boolean).join(' ');
  const title = roadPart ? `${roadPart} — ${categoryDesc}` : categoryDesc;
  const key = objectId || `${roadPart}:${categoryDesc}:${geo.lat.toFixed(3)},${geo.lng.toFixed(3)}`;

  return {
    key,
    hasPoint: Boolean(feature.geometry && Number.isFinite(feature.geometry.x) && Number.isFinite(feature.geometry.y)),
    incident: {
      id: `wsdot-${key.replace(/[^a-z0-9._-]+/gi, '-')}`,
      source: 'wsdot',
      sourceLabel: 'WSDOT',
      kind,
      category: categoryDesc,
      severity,
      activeNow,
      road: road || 'State Route',
      ...(direction ? { direction } : {}),
      title,
      detail: detail || title,
      lat: geo.lat,
      lng: geo.lng,
      ...(geo.line ? { line: geo.line } : {}),
      reportedAt,
      url: 'https://wsdot.com/travel/real-time/map/',
    },
  };
}

export function normalizeWsdotAlerts(
  pointFeatures: WsdotAlertFeature[] = [],
  lineFeatures: WsdotAlertFeature[] = [],
  closureFeatures: WsdotAlertFeature[] = [],
): RoadIncident[] {
  // Layer priority: closure (3) > point (2) > line (1), while preserving polyline geometry when present
  const layers: Array<{ priority: number; features: WsdotAlertFeature[] }> = [
    { priority: 3, features: closureFeatures },
    { priority: 2, features: pointFeatures },
    { priority: 1, features: lineFeatures },
  ];

  const byKey = new Map<string, { priority: number; hasPoint: boolean; incident: RoadIncident }>();
  for (const layer of layers) {
    for (const feature of layer.features) {
      const parsed = parseWsdotFeature(feature);
      if (!parsed) continue;
      const existing = byKey.get(parsed.key);
      if (!existing) {
        byKey.set(parsed.key, { priority: layer.priority, hasPoint: parsed.hasPoint, incident: parsed.incident });
        continue;
      }
      if (layer.priority > existing.priority) {
        const mergedLine = parsed.incident.line ?? existing.incident.line;
        byKey.set(parsed.key, {
          priority: layer.priority,
          hasPoint: parsed.hasPoint,
          incident: {
            ...parsed.incident,
            ...(mergedLine ? { line: mergedLine } : {}),
          },
        });
      } else {
        const mergedLine = existing.incident.line ?? parsed.incident.line;
        if (mergedLine && !existing.incident.line) {
          existing.incident.line = mergedLine;
        }
        if (!existing.hasPoint && parsed.hasPoint) {
          existing.incident.lat = parsed.incident.lat;
          existing.incident.lng = parsed.incident.lng;
          existing.hasPoint = true;
        }
      }
    }
  }

  return [...byKey.values()].map((entry) => entry.incident);
}

function clean911Category(type: string): string {
  const trimmed = type.trim();
  if (/^mvi\s*-\s*motor vehicle incident$/i.test(trimmed)) return 'Motor Vehicle Incident';
  if (/^mvi freeway$/i.test(trimmed)) return 'Freeway Collision';
  return trimmed;
}

export function normalizeSeattle911(
  rows: Seattle911Row[] = [],
  now = Date.now(),
  windowMinutes = DEFAULT_911_WINDOW_MINUTES,
): RoadIncident[] {
  const minTime = now - windowMinutes * 60_000;
  const maxTime = now + 5 * 60_000;
  const candidates: RoadIncident[] = [];

  for (const row of rows) {
    const rawType = String(row.type || '').trim();
    if (!isTraffic911Type(rawType)) continue;

    const reportedAt = row.datetime ? parsePacificLocalTimestamp(String(row.datetime)) : null;
    if (reportedAt === null || reportedAt < minTime || reportedAt > maxTime) continue;

    const lat = Number(row.latitude ?? row.report_location?.coordinates?.[1]);
    const lng = Number(row.longitude ?? row.report_location?.coordinates?.[0]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 47.45 || lat > 47.78 || lng < -122.46 || lng > -122.22) {
      continue;
    }

    const address = String(row.address || 'Seattle street').trim();
    const incidentNum = String(row.incident_number || '').trim();
    const category = clean911Category(rawType);
    const isCollision = /\bmvi\b|motor vehicle|extrication/i.test(rawType);
    const kind: IncidentKind = isCollision ? 'collision' : 'incident';
    const severity: IncidentSeverity = isCollision
      ? (/freeway|entrapment|extrication|medic|major/i.test(rawType) ? 'high' : 'moderate')
      : (/freeway|fire|hazmat/i.test(rawType) ? 'high' : 'moderate');

    candidates.push({
      id: `sfd-${(incidentNum || `${Math.round(lat * 10000)}-${Math.round(lng * 10000)}-${reportedAt}`).replace(/[^a-z0-9._-]+/gi, '-')}`,
      source: 'seattle911',
      sourceLabel: 'Seattle 911',
      kind,
      category,
      severity,
      activeNow: true,
      road: address,
      title: `${address} — ${category}`,
      detail: `${rawType} at ${address}${incidentNum ? ` (${incidentNum})` : ''}`,
      lat: Number(lat.toFixed(6)),
      lng: Number(lng.toFixed(6)),
      reportedAt,
      url: 'https://web.seattle.gov/sfd/realtime911/',
    });
  }

  candidates.sort((a, b) => b.reportedAt - a.reportedAt);

  const seenIds = new Set<string>();
  const seenKeyTimes = new Map<string, number[]>();
  const deduped: RoadIncident[] = [];
  for (const item of candidates) {
    if (seenIds.has(item.id)) continue;
    const addrTypeKey = `${item.road.toLowerCase()}|${item.category.toLowerCase()}`;
    const prevTimes = seenKeyTimes.get(addrTypeKey) ?? [];
    if (prevTimes.some((ts) => Math.abs(ts - item.reportedAt) <= 15 * 60_000)) {
      continue;
    }
    seenIds.add(item.id);
    prevTimes.push(item.reportedAt);
    seenKeyTimes.set(addrTypeKey, prevTimes);
    deduped.push(item);
  }

  return deduped;
}

const SEVERITY_RANK: Record<IncidentSeverity, number> = {
  high: 3,
  moderate: 2,
  low: 1,
};

function sortIncidents(items: RoadIncident[]): RoadIncident[] {
  return [...items].sort((a, b) => (
    (Number(b.activeNow) - Number(a.activeNow))
    || (SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])
    || (b.reportedAt - a.reportedAt)
  ));
}

async function fetchWsdotLayer(layer: number): Promise<WsdotAlertFeature[]> {
  const url = new URL(`${WSDOT_ALERTS_BASE}/${layer}/query`);
  url.searchParams.set('where', '1=1');
  url.searchParams.set('geometry', SEATTLE_ALERTS_BBOX);
  url.searchParams.set('geometryType', 'esriGeometryEnvelope');
  url.searchParams.set('inSR', '4326');
  url.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  url.searchParams.set('outFields', WSDOT_OUT_FIELDS);
  url.searchParams.set('outSR', '4326');
  url.searchParams.set('returnGeometry', 'true');
  url.searchParams.set('f', 'json');

  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(INCIDENT_FETCH_TIMEOUT_MS),
    cf: { cacheEverything: true, cacheTtl: 60 },
  } as RequestInit);
  if (!response.ok) throw new Error(`WSDOT alerts layer ${layer} returned ${response.status}`);
  const data = await response.json() as { features?: WsdotAlertFeature[]; error?: { message?: string } };
  if (data.error?.message) throw new Error(data.error.message);
  return Array.isArray(data.features) ? data.features : [];
}

async function fetchSeattle911(): Promise<Seattle911Row[]> {
  const url = new URL(SEATTLE_911_ENDPOINT);
  url.searchParams.set('$limit', '150');
  url.searchParams.set('$order', 'datetime DESC');

  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(INCIDENT_FETCH_TIMEOUT_MS),
    cf: { cacheEverything: true, cacheTtl: 60 },
  } as RequestInit);
  if (!response.ok) throw new Error(`Seattle 911 returned ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data)) throw new Error('Unexpected Seattle 911 payload');
  return data as Seattle911Row[];
}

function clampedNumber(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export async function handleIncidentsRequest(request: Request, url: URL): Promise<Response | null> {
  if (url.pathname !== '/api/incidents') return null;
  if (request.method !== 'GET') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
  }

  const windowMinutes = Math.floor(clampedNumber(url.searchParams.get('minutes'), DEFAULT_911_WINDOW_MINUTES, 15, 240));
  const now = Date.now();

  const [ptRes, lineRes, closureRes, sfdRes] = await Promise.allSettled([
    fetchWsdotLayer(0),
    fetchWsdotLayer(1),
    fetchWsdotLayer(2),
    fetchSeattle911(),
  ]);

  const wsdotOk = ptRes.status === 'fulfilled' || lineRes.status === 'fulfilled' || closureRes.status === 'fulfilled';
  if (!wsdotOk) {
    console.error(JSON.stringify({
      event: 'wsdot_alerts_error',
      message: ptRes.status === 'rejected' ? String(ptRes.reason) : 'All WSDOT alert layers failed',
    }));
  }
  const sfdOk = sfdRes.status === 'fulfilled';
  if (!sfdOk) {
    console.error(JSON.stringify({ event: 'seattle911_error', message: String(sfdRes.reason) }));
  }

  const wsdotIncidents = wsdotOk
    ? normalizeWsdotAlerts(
      ptRes.status === 'fulfilled' ? ptRes.value : [],
      lineRes.status === 'fulfilled' ? lineRes.value : [],
      closureRes.status === 'fulfilled' ? closureRes.value : [],
    )
    : [];
  const sfdIncidents = sfdOk ? normalizeSeattle911(sfdRes.value, now, windowMinutes) : [];
  const incidents = sortIncidents([...wsdotIncidents, ...sfdIncidents]);
  const activeCount = incidents.filter((item) => item.activeNow).length;
  const scheduledCount = incidents.length - activeCount;

  const body: IncidentsResponse = {
    generatedAt: now,
    windowMinutes,
    activeCount,
    scheduledCount,
    sources: {
      wsdot: { ok: wsdotOk, count: wsdotIncidents.length },
      seattle911: { ok: sfdOk, count: sfdIncidents.length },
    },
    incidents,
  };

  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=45, s-maxage=60, stale-while-revalidate=180',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
