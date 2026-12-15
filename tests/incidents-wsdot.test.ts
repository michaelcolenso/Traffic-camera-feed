import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  handleIncidentsRequest,
  isTraffic911Type,
  normalizeSeattle911,
  normalizeWsdotAlerts,
  parsePacificLocalTimestamp,
  sanitizeHeadline,
} from '../prototype/vanilla/incidents.ts';
import {
  classifyCamera,
  isSafeCameraImagePath,
  mergeCameras,
  normalizeWsdot,
  prioritizeHealthyCameras,
  resolveUpstreamCameraImageUrl,
  safeWsdotPath,
  type Camera,
} from '../prototype/vanilla/worker.ts';
import { rawImage } from '../prototype/vanilla/no-image-transform-worker.ts';
import { analyzePulseSnapshots, type SnapshotRow } from '../prototype/vanilla/pulse.ts';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeFingerprint(baseLuma: number, highPixels = 0, highVal = 240, offset = 0): string {
  const arr = new Uint8Array(144);
  for (let i = 0; i < 144; i += 1) arr[i] = Math.min(255, baseLuma + ((i + offset) % 7));
  for (let i = 0; i < Math.min(highPixels, 144); i += 1) {
    arr[(i + offset * 5) % 144] = highVal;
  }
  let raw = '';
  for (let i = 0; i < arr.length; i += 1) raw += String.fromCharCode(arr[i]);
  return btoa(raw);
}

function makeRows(
  cameraId: string,
  label: string,
  lat: number,
  lng: number,
  now: number,
  changedRecent: boolean,
  seed: number,
): SnapshotRow[] {
  const baseFp = makeFingerprint(70, 0, 240, seed);
  const changedFp = makeFingerprint(70, 48, 235, seed + 1);
  const rows: SnapshotRow[] = [];
  for (let i = 0; i < 7; i += 1) {
    const isRecentChanged = changedRecent && i >= 4;
    rows.push({
      camera_id: cameraId,
      camera_label: label,
      captured_at: now - (6 - i) * 5 * 60_000,
      r2_key: `frames/2026/12/14/${cameraId}/${i}.jpg`,
      sha256: isRecentChanged ? `${cameraId}-changed-${i}` : `${cameraId}-base`,
      is_duplicate: isRecentChanged || i === 0 ? 0 : 1,
      visual_fingerprint: isRecentChanged ? changedFp : baseFp,
      mean_luma: isRecentChanged ? 125 : 70,
      visual_contrast: isRecentChanged ? 78 : 12,
      latitude: lat,
      longitude: lng,
    });
  }
  return rows;
}

describe('Camera image path validation & WSDOT proxying', () => {
  it('accepts valid SDOT prefix paths and WSDOT region paths, and rejects unsafe paths', () => {
    const sdotPath = '/trafficcams/images/Airport_Lucile_EW.jpg';
    const sdotUrl = resolveUpstreamCameraImageUrl(sdotPath);
    assert.equal(sdotUrl?.href, 'https://www.seattle.gov/trafficcams/images/Airport_Lucile_EW.jpg');
    assert.equal(isSafeCameraImagePath(sdotPath), true);

    assert.equal(resolveUpstreamCameraImageUrl('Airport_Lucile_EW.jpg'), null);
    assert.equal(isSafeCameraImagePath('Airport_Lucile_EW.jpg'), false);

    const wsdotNwUrl = resolveUpstreamCameraImageUrl('/wsdot/nw/005vc15591.jpg');
    assert.equal(wsdotNwUrl?.href, 'https://images.wsdot.wa.gov/nw/005vc15591.jpg');
    assert.equal(isSafeCameraImagePath('/wsdot/nw/005vc15591.jpg'), true);

    const wsdotWsfUrl = resolveUpstreamCameraImageUrl('/wsdot/wsf/bainbridge/bainholding.jpg');
    assert.equal(wsdotWsfUrl?.href, 'https://images.wsdot.wa.gov/wsf/bainbridge/bainholding.jpg');
    assert.equal(isSafeCameraImagePath('/wsdot/wsf/bainbridge/bainholding.jpg'), true);

    // Reject disallowed WSDOT regions, traversal, encoded traversal, query strings, and absolute URLs
    assert.equal(resolveUpstreamCameraImageUrl('/wsdot/airports/renton.jpg'), null);
    assert.equal(isSafeCameraImagePath('/wsdot/airports/renton.jpg'), false);
    assert.equal(isSafeCameraImagePath('/wsdot/evil/cam.jpg'), false);
    assert.equal(isSafeCameraImagePath('/trafficcams/images/../etc/passwd'), false);
    assert.equal(isSafeCameraImagePath('/wsdot/nw/%2e%2e/secret.jpg'), false);
    assert.equal(isSafeCameraImagePath('/wsdot/nw/005vc15591.jpg?query=1'), false);
    assert.equal(isSafeCameraImagePath('/trafficcams/images/Airport_Lucile_EW.jpg?foo=bar'), false);
    assert.equal(isSafeCameraImagePath('https://images.wsdot.wa.gov/nw/005vc15591.jpg'), false);
    assert.equal(isSafeCameraImagePath(''), false);
    assert.equal(isSafeCameraImagePath(null), false);
  });

  it('safeWsdotPath converts allowed images.wsdot.wa.gov URLs and rejects others', () => {
    assert.equal(safeWsdotPath('https://images.wsdot.wa.gov/nw/005vc15591.jpg'), '/wsdot/nw/005vc15591.jpg');
    assert.equal(safeWsdotPath('http://images.wsdot.wa.gov/wsf/edmonds/edmonds.jpg'), '/wsdot/wsf/edmonds/edmonds.jpg');
    assert.equal(safeWsdotPath('https://images.wsdot.wa.gov/airports/renton.jpg'), null);
    assert.equal(safeWsdotPath('https://evil.example/nw/005vc15591.jpg'), null);
  });

  it('rawImage proxies WSDOT frames to images.wsdot.wa.gov and rejects HTML errors with 502', async () => {
    let seenUpstream = '';
    globalThis.fetch = async (input) => {
      seenUpstream = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      });
    };

    const reqUrl = new URL('https://cams.hoxel.dev/api/image?path=%2Fwsdot%2Fnw%2F005vc15591.jpg');
    const res = await rawImage(new Request(reqUrl), reqUrl);
    assert.equal(seenUpstream, 'https://images.wsdot.wa.gov/nw/005vc15591.jpg');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(res.headers.get('x-image-processing'), 'passthrough');

    globalThis.fetch = async () => new Response('<html>blocked</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
    const htmlRes = await rawImage(new Request(reqUrl), reqUrl);
    assert.equal(htmlRes.status, 502);
  });
});

describe('WSDOT normalization, merging, classification & health prioritization', () => {
  it('normalizes WSDOT cameras, skips disallowed paths, and classifies new freeway corridors cleanly', () => {
    const normalized = normalizeWsdot({
      features: [
        {
          attributes: {
            OBJECTID: 15591,
            CameraTitle: 'I-5 at MP 155.9: Tukwila',
            ImageURL: 'https://images.wsdot.wa.gov/nw/005vc15591.jpg',
            CompassDirection: 'N',
          },
          geometry: { x: -122.281, y: 47.462 },
        },
        {
          attributes: {
            OBJECTID: 99999,
            CameraTitle: 'Renton Airport',
            ImageURL: 'https://images.wsdot.wa.gov/airports/renton.jpg',
          },
          geometry: { x: -122.215, y: 47.493 },
        },
        {
          attributes: {
            OBJECTID: 10001,
            CameraTitle: 'I-90 at Rainier Ave',
            ImageURL: 'https://images.wsdot.wa.gov/nw/090vc00325.jpg',
          },
          geometry: { x: -122.299, y: 47.590 },
        },
      ],
    });

    assert.equal(normalized.length, 2);
    assert.equal(normalized[0].agency, 'wsdot');
    assert.equal(normalized[0].imagePath, '/wsdot/nw/005vc15591.jpg');
    assert.ok(normalized[0].collections.includes('wsdot'));
    assert.ok(normalized[0].collections.includes('i5'));
    assert.ok(normalized[1].collections.includes('i90'));

    assert.ok(classifyCamera('I-90 @ Rainier Ave S', 47.59, -122.299, 'wsdot').includes('i90'));
    assert.ok(classifyCamera('SR 520 @ Montlake', 47.641, -122.303, 'wsdot').includes('sr520'));
    assert.ok(classifyCamera('I-405 @ NE 8th St Bellevue', 47.617, -122.186, 'wsdot').includes('i405'));
    const ferryCols = classifyCamera('Seattle Ferry Terminal Colman Dock', 47.602, -122.338, 'wsdot');
    assert.ok(ferryCols.includes('waterfront'));
    assert.ok(ferryCols.includes('wsdot'));
    assert.ok(classifyCamera('Fremont Bridge Northbound', 47.648, -122.349, 'sdot').includes('bridges'));
    // Regression check: 35th Ave must not falsely trigger downtown/I-5 matching
    const ave35Cols = classifyCamera('35th Ave NE & NE 65th St', 47.675, -122.29, 'sdot');
    assert.equal(ave35Cols.includes('downtown'), false);
    assert.equal(ave35Cols.includes('i5'), false);
  });

  it('deduplicates SDOT cross-listed WSDOT cameras while keeping unique WSDOT feeds', () => {
    const sdotCrossListed: Camera = {
      id: 'sdot-wsdot-005vc15591',
      label: 'I-5 at Tukwila (SDOT)',
      lat: 47.462,
      lng: -122.281,
      imagePath: '/wsdot/nw/005vc15591.jpg',
      agency: 'sdot',
      collections: ['i5'],
    };
    const wsdotSame: Camera = {
      id: 'wsdot-15591',
      label: 'I-5 at MP 155.9: Tukwila',
      lat: 47.462,
      lng: -122.281,
      imagePath: '/wsdot/nw/005vc15591.jpg',
      agency: 'wsdot',
      collections: ['wsdot', 'i5'],
    };
    const wsdotUnique: Camera = {
      id: 'wsdot-520',
      label: 'SR 520 at Evergreen Point',
      lat: 47.641,
      lng: -122.256,
      imagePath: '/wsdot/nw/520vc00310.jpg',
      agency: 'wsdot',
      collections: ['wsdot', 'sr520'],
    };

    const merged = mergeCameras([sdotCrossListed], [wsdotSame, wsdotUnique]);
    assert.equal(merged.length, 2);
    assert.equal(merged.some((cam) => cam.id === 'sdot-wsdot-005vc15591'), true);
    assert.equal(merged.some((cam) => cam.id === 'wsdot-520'), true);
  });

  it('treats unseen WSDOT cameras as healthy when only SDOT cameras appear in seenIds', () => {
    const sdotHealthy: Camera = {
      id: 'sdot-ok',
      label: 'Mercer & 5th',
      lat: 47.624,
      lng: -122.347,
      imagePath: '/trafficcams/images/Mercer_5th_EW.jpg',
      agency: 'sdot',
      collections: ['mercer'],
    };
    const sdotUnseenStale: Camera = {
      id: 'sdot-unseen',
      label: 'Broken SDOT Cam',
      lat: 47.61,
      lng: -122.33,
      imagePath: '/trafficcams/images/Broken_EW.jpg',
      agency: 'sdot',
      collections: [],
    };
    const wsdotUnseen: Camera = {
      id: 'wsdot-unseen',
      label: 'I-90 at Island Crest Way',
      lat: 47.587,
      lng: -122.226,
      imagePath: '/wsdot/nw/090vc00710.jpg',
      agency: 'wsdot',
      collections: ['wsdot', 'i90'],
    };

    const ordered = prioritizeHealthyCameras(
      [sdotUnseenStale, wsdotUnseen, sdotHealthy],
      { seenIds: new Set(['sdot-ok']) },
    );

    const byId = new Map(ordered.map((cam) => [cam.id, cam]));
    assert.equal(byId.get('sdot-ok')?.status, undefined);
    assert.equal(byId.get('sdot-unseen')?.status, 'offline');
    assert.equal(byId.get('wsdot-unseen')?.status, undefined);
    assert.ok(
      ordered.findIndex((c) => c.id === 'wsdot-unseen') < ordered.findIndex((c) => c.id === 'sdot-unseen'),
    );
  });
});

describe('Incidents parsing, normalization & handler', () => {
  it('parses Seattle Pacific local timestamps accurately in winter PST and summer PDT', () => {
    assert.equal(parsePacificLocalTimestamp('2026-12-14T09:02:00.000'), Date.UTC(2026, 11, 14, 17, 2, 0));
    assert.equal(parsePacificLocalTimestamp('2026-07-14T09:02:00.000'), Date.UTC(2026, 6, 14, 16, 2, 0));
    assert.equal(parsePacificLocalTimestamp('2026-12-14T17:02:00.000Z'), Date.UTC(2026, 11, 14, 17, 2, 0));
    assert.equal(parsePacificLocalTimestamp('not-a-timestamp'), null);
  });

  it('sanitizes HTML tags, breaks, and entities from WSDOT headlines', () => {
    assert.equal(
      sanitizeHeadline('Right lane blocked.<br/>Expect delays&nbsp;&amp;&nbsp;detour <b>now</b>.'),
      'Right lane blocked. Expect delays & detour now.',
    );
  });

  it('whitelists Seattle 911 traffic dispatch types and rejects routine medical/alarm calls', () => {
    assert.equal(isTraffic911Type('MVI - Motor Vehicle Incident'), true);
    assert.equal(isTraffic911Type('MVI Freeway'), true);
    assert.equal(isTraffic911Type('Car Fire'), true);
    assert.equal(isTraffic911Type('Aid Response'), false);
    assert.equal(isTraffic911Type('Auto Fire Alarm'), false);
    assert.equal(isTraffic911Type('Medic Response'), false);
  });

  it('normalizes WSDOT point collisions, downsampled polylines, closures, future roadwork & deduplication', () => {
    const manyPts = Array.from({ length: 40 }, (_, i) => [-122.33 + i * 0.001, 47.55 + i * 0.001]);
    const alerts = normalizeWsdotAlerts(
      [
        {
          attributes: {
            OBJECTID: 101,
            EventCategoryDescription: 'Collision',
            EventCategoryTypeDescription: 'Incident',
            EventPriorityID: 1,
            Road: 'I-5',
            RoadDirection: 'Northbound',
            HeadlineMessage: 'Two left lanes blocked.<br/>Backup 2 miles.',
            LastModifiedDate: Date.UTC(2026, 11, 14, 16, 50, 0),
          },
          geometry: { x: -122.321, y: 47.612 },
        },
        {
          attributes: {
            OBJECTID: 202,
            EventCategoryDescription: 'Overnight Roadwork',
            EventCategoryTypeDescription: 'Construction',
            EventPriorityID: 3,
            Road: 'I-90',
            RoadDirection: 'Westbound',
            HeadlineMessage: 'Lanes will close starting the night of Monday at 10 PM.',
            LastModifiedDate: Date.UTC(2026, 11, 14, 15, 0, 0),
          },
          geometry: { x: -122.295, y: 47.589 },
        },
      ],
      [
        {
          attributes: {
            OBJECTID: 101,
            EventCategoryDescription: 'Collision',
            EventCategoryTypeDescription: 'Incident',
            EventPriorityID: 1,
            Road: 'I-5',
            RoadDirection: 'Northbound',
            HeadlineMessage: 'Two left lanes blocked.',
            LastModifiedDate: Date.UTC(2026, 11, 14, 16, 50, 0),
          },
          geometry: { paths: [manyPts] },
        },
        {
          attributes: {
            OBJECTID: 303,
            EventCategoryDescription: 'Queue Alert',
            EventCategoryTypeDescription: 'Incident',
            EventPriorityID: 2,
            Road: 'SR-520',
            RoadDirection: 'Eastbound',
            HeadlineMessage: 'Slow traffic across floating bridge.',
            LastModifiedDate: Date.UTC(2026, 11, 14, 16, 45, 0),
          },
          geometry: { paths: [manyPts] },
        },
      ],
      [
        {
          attributes: {
            OBJECTID: 404,
            EventCategoryDescription: 'Ramp Closure',
            EventCategoryTypeDescription: 'Construction',
            EventPriorityID: 2,
            Road: 'I-405',
            RoadDirection: 'Southbound',
            HeadlineMessage: 'NE 8th St off-ramp closed.',
            RoadClosedFlag: 1,
            LastModifiedDate: Date.UTC(2026, 11, 14, 16, 0, 0),
          },
          geometry: { x: -122.186, y: 47.617 },
        },
      ],
    );

    assert.equal(alerts.length, 4);

    const collision = alerts.find((a) => a.id === 'wsdot-101');
    assert.equal(collision?.kind, 'collision');
    assert.equal(collision?.severity, 'high');
    assert.equal(collision?.activeNow, true);
    assert.equal(collision?.direction, 'NB');
    assert.equal(collision?.lat, 47.612);
    assert.ok(collision?.line && collision.line.length <= 24);

    const lineOnly = alerts.find((a) => a.id === 'wsdot-303');
    assert.ok(lineOnly?.line && lineOnly.line.length === 24);
    assert.equal(lineOnly?.lat, lineOnly?.line[12][1]);
    assert.equal(lineOnly?.lng, lineOnly?.line[12][0]);

    const closure = alerts.find((a) => a.id === 'wsdot-404');
    assert.equal(closure?.kind, 'closure');
    assert.equal(closure?.severity, 'high');
    assert.equal(closure?.activeNow, true);

    const scheduled = alerts.find((a) => a.id === 'wsdot-202');
    assert.equal(scheduled?.kind, 'scheduled');
    assert.equal(scheduled?.activeNow, false);
  });

  it('normalizes Seattle 911 rows with traffic filter, time window, and 15-min address dedupe', () => {
    const now = Date.UTC(2026, 11, 14, 17, 10, 0);
    const items = normalizeSeattle911(
      [
        {
          incident_number: 'F260001',
          type: 'MVI - Motor Vehicle Incident',
          address: 'I5 Nb / Mercer St',
          datetime: '2026-12-14T09:02:00.000',
          latitude: '47.6245',
          longitude: '-122.3301',
        },
        {
          incident_number: 'F260002',
          type: 'MVI - Motor Vehicle Incident',
          address: 'I5 Nb / Mercer St',
          datetime: '2026-12-14T08:55:00.000',
          latitude: '47.6245',
          longitude: '-122.3301',
        },
        {
          incident_number: 'F260003',
          type: 'Aid Response',
          address: '1200 5th Ave',
          datetime: '2026-12-14T09:05:00.000',
          latitude: '47.6080',
          longitude: '-122.3330',
        },
        {
          incident_number: 'F260004',
          type: 'MVI Freeway',
          address: 'I5 Sb / Seneca St',
          datetime: '2026-12-14T07:00:00.000',
          latitude: '47.6095',
          longitude: '-122.3315',
        },
      ],
      now,
      90,
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'sfd-F260001');
    assert.equal(items[0].kind, 'collision');
    assert.equal(items[0].reportedAt, Date.UTC(2026, 11, 14, 17, 2, 0));
  });

  it('handleIncidentsRequest tolerates partial upstream failure and rejects non-GET requests', async () => {
    const postUrl = new URL('https://cams.hoxel.dev/api/incidents');
    const postRes = await handleIncidentsRequest(new Request(postUrl, { method: 'POST' }), postUrl);
    assert.equal(postRes?.status, 405);

    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('data.wsdot.wa.gov')) {
        return new Response('Upstream error', { status: 503 });
      }
      const nowLocal = new Date(Date.now() - 8 * 3600_000).toISOString().slice(0, 19);
      return new Response(
        JSON.stringify([
          {
            incident_number: 'F260099',
            type: 'MVI Freeway',
            address: 'I90 Eb / Rainier Ave S',
            datetime: nowLocal,
            latitude: '47.5900',
            longitude: '-122.2990',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const getUrl = new URL('https://cams.hoxel.dev/api/incidents');
    const res = await handleIncidentsRequest(new Request(getUrl), getUrl);
    assert.ok(res);
    assert.equal(res.status, 200);
    const body = await res.json() as {
      sources: { wsdot: { ok: boolean; count: number }; seattle911: { ok: boolean; count: number } };
      incidents: Array<{ id: string }>;
    };
    assert.equal(body.sources.wsdot.ok, false);
    assert.equal(body.sources.wsdot.count, 0);
    assert.equal(body.sources.seattle911.ok, true);
    assert.equal(body.sources.seattle911.count, 1);
    assert.equal(body.incidents[0].id, 'sfd-F260099');
  });
});

describe('Pulse freeway corridor tagging', () => {
  it('tags correlated events across I-90, SR-520, and I-405 corridors', () => {
    const now = Date.UTC(2026, 11, 14, 18, 0, 0);
    const grouped = new Map<string, SnapshotRow[]>();

    // 12 baseline ambient cameras so ambient normalization runs cleanly
    for (let s = 0; s < 12; s += 1) {
      grouped.set(`ambient-${s}`, makeRows(`ambient-${s}`, `Local Cam ${s}`, 47.66 + s * 0.005, -122.35, now, false, s + 10));
    }

    const corridors = [
      { id: 'wsdot-i90-1', label: 'I-90 at Rainier Ave', lat: 47.590, lng: -122.299, expected: 'I-90', seed: 1 },
      { id: 'wsdot-520-1', label: 'SR 520 at Montlake Blvd', lat: 47.641, lng: -122.303, expected: 'SR-520', seed: 2 },
      { id: 'wsdot-405-1', label: 'I-405 at NE 8th St', lat: 47.617, lng: -122.186, expected: 'I-405', seed: 3 },
    ];

    for (const c of corridors) {
      grouped.set(c.id, makeRows(c.id, c.label, c.lat, c.lng, now, true, c.seed));
    }

    const result = analyzePulseSnapshots(grouped, now, 60, 24);
    for (const c of corridors) {
      const item = result.items.find((entry) => entry.cameraId === c.id);
      assert.ok(item, `Expected pulse item for ${c.id}`);
      assert.equal(item.corridor, c.expected);
    }
  });
});
