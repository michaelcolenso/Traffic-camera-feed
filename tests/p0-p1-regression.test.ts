import assert from 'node:assert/strict';
import test from 'node:test';

import { handleHistoryRequest, purgeHistory, type HistoryBindings } from '../prototype/vanilla/history.ts';
import { rawImage } from '../prototype/vanilla/no-image-transform-worker.ts';
import { analyzePulseSnapshots, handlePulseRequest, type SnapshotRow } from '../prototype/vanilla/pulse.ts';
import app, {
  hasMalformedImagePath,
  isSafeCameraImagePath,
  prioritizeHealthyCameras,
  type Camera,
} from '../prototype/vanilla/worker.ts';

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
      r2_key: `frames/2026/12/10/${cameraId}/${i}.jpg`,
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

test('P0-1: rawImage validates paths strictly and blocks non-image XSS payloads', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  assert.equal(isSafeCameraImagePath('/trafficcams/images/4_Denny_EW.jpg'), true);
  assert.equal(isSafeCameraImagePath('/trafficcams/images/../secret.html'), false);
  assert.equal(isSafeCameraImagePath('/trafficcams/images/%2e%2e/secret.html'), false);
  assert.equal(isSafeCameraImagePath('/trafficcams/images/foo.jpg?x=1'), false);
  assert.equal(isSafeCameraImagePath('/trafficcams/images/foo\\bar.jpg'), false);

  const missing = await rawImage(
    new Request('https://cams.hoxel.dev/api/image'),
    new URL('https://cams.hoxel.dev/api/image'),
  );
  assert.equal(missing.status, 400);
  assert.equal(await missing.text(), 'Bad image path');

  for (const bad of ['../etc/passwd', '%2e%2e/etc/passwd', 'a\\b.jpg', 'a.jpg?foo=1']) {
    const res = await rawImage(
      new Request(`https://cams.hoxel.dev/api/image?path=${encodeURIComponent(`/trafficcams/images/${bad}`)}`),
      new URL(`https://cams.hoxel.dev/api/image?path=${encodeURIComponent(`/trafficcams/images/${bad}`)}`),
    );
    assert.equal(res.status, 400, `expected 400 for ${bad}`);
  }

  // Upstream HTML 200 (broken SDOT camera returning error webpage) must be rejected with 502 text/plain + nosniff
  globalThis.fetch = async () => new Response('<html><script>alert(1)</script></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 's=1' },
  });
  const htmlBlocked = await rawImage(
    new Request('https://cams.hoxel.dev/api/image?path=%2Ftrafficcams%2Fimages%2F15_NE_80_NS.jpg.jpg'),
    new URL('https://cams.hoxel.dev/api/image?path=%2Ftrafficcams%2Fimages%2F15_NE_80_NS.jpg.jpg'),
  );
  assert.equal(htmlBlocked.status, 502);
  assert.equal(htmlBlocked.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  assert.equal(htmlBlocked.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(htmlBlocked.headers.get('Set-Cookie'), null);

  // Valid upstream JPEG returns whitelisted safe headers, sandbox CSP, nosniff, and no Set-Cookie
  globalThis.fetch = async () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
    status: 200,
    headers: {
      'Content-Type': 'image/jpeg',
      ETag: '"abc"',
      'Set-Cookie': 'session=leak',
      'X-Weird-Upstream': 'drop-me',
    },
  });
  const okRes = await rawImage(
    new Request('https://cams.hoxel.dev/api/image?path=%2Ftrafficcams%2Fimages%2F4_Denny_EW.jpg&w=480'),
    new URL('https://cams.hoxel.dev/api/image?path=%2Ftrafficcams%2Fimages%2F4_Denny_EW.jpg&w=480'),
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(okRes.headers.get('ETag'), '"abc"');
  assert.equal(okRes.headers.get('X-Image-Processing'), 'passthrough');
  assert.equal(okRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(okRes.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
  assert.equal(okRes.headers.get('Set-Cookie'), null);
  assert.equal(okRes.headers.get('X-Weird-Upstream'), null);

  // Timeout returns 504
  globalThis.fetch = async () => {
    const err = new Error('timed out');
    err.name = 'TimeoutError';
    throw err;
  };
  const timeoutRes = await rawImage(
    new Request('https://cams.hoxel.dev/api/image?path=%2Ftrafficcams%2Fimages%2F4_Denny_EW.jpg'),
    new URL('https://cams.hoxel.dev/api/image?path=%2Ftrafficcams%2Fimages%2F4_Denny_EW.jpg'),
  );
  assert.equal(timeoutRes.status, 504);
  assert.equal(timeoutRes.headers.get('X-Content-Type-Options'), 'nosniff');
});

test('P1: /api/video restricts cross-origin access, validates paths, and drops ACAO wildcard', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  const env = { ASSETS: { fetch: async () => new Response('ok') } };

  const missing = await app.fetch(new Request('https://cams.hoxel.dev/api/video'), env);
  assert.equal(missing.status, 400);
  assert.equal(await missing.text(), 'Invalid video path');

  for (const bad of ['/etc/passwd', '/live/../admin.m3u8', '/live/%2e%2e/admin.m3u8', '/live/@evil.com/x.m3u8']) {
    const badRes = await app.fetch(
      new Request(`https://cams.hoxel.dev/api/video?url=${encodeURIComponent(bad)}`),
      env,
    );
    assert.equal(badRes.status, 400, `expected 400 for ${bad}`);
  }

  const crossOrigin = await app.fetch(
    new Request('https://cams.hoxel.dev/api/video?url=%2Flive%2Fcam.stream%2Fplaylist.m3u8', {
      headers: { Origin: 'https://evil.example' },
    }),
    env,
  );
  assert.equal(crossOrigin.status, 403);

  globalThis.fetch = async () => new Response('#EXTM3U\nchunklist_1.m3u8\n', {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Access-Control-Allow-Origin': '*',
      'Set-Cookie': 'wowza=1',
    },
  });
  const okVideo = await app.fetch(
    new Request('https://cams.hoxel.dev/api/video?url=%2Flive%2Fcam.stream%2Fplaylist.m3u8', {
      headers: { Origin: 'https://cams.hoxel.dev' },
    }),
    env,
  );
  assert.equal(okVideo.status, 200);
  assert.equal(okVideo.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(okVideo.headers.get('Set-Cookie'), null);
  assert.equal(okVideo.headers.get('X-Content-Type-Options'), 'nosniff');
  const body = await okVideo.text();
  assert.match(body, /https:\/\/cams\.hoxel\.dev\/api\/video\?url=/);
});

test('P1: Pulse excludes shared maintenance placeholders, stabilizes event IDs, and disambiguates duplicate corridors', async () => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const grouped = new Map<string, SnapshotRow[]>();

  // 4 shared maintenance placard cameras (same sha256 + fingerprint) that would otherwise look changed or skew ambient
  const maintFp = makeFingerprint(220, 40, 30, 99);
  for (let m = 0; m < 4; m += 1) {
    const id = `maint-${m}`;
    const priorFp = makeFingerprint(60, 0, 240, m + 1);
    grouped.set(id, [
      {
        camera_id: id, camera_label: `Maintenance Cam ${m}`, captured_at: now - 30 * 60_000,
        r2_key: `frames/m-${m}-0.jpg`, sha256: `old-${m}`, is_duplicate: 0,
        visual_fingerprint: priorFp, mean_luma: 60, visual_contrast: 15, latitude: 47.61, longitude: -122.33,
      },
      {
        camera_id: id, camera_label: `Maintenance Cam ${m}`, captured_at: now - 20 * 60_000,
        r2_key: `frames/m-${m}-1.jpg`, sha256: `old-${m}`, is_duplicate: 1,
        visual_fingerprint: priorFp, mean_luma: 60, visual_contrast: 15, latitude: 47.61, longitude: -122.33,
      },
      {
        camera_id: id, camera_label: `Maintenance Cam ${m}`, captured_at: now - 10 * 60_000,
        r2_key: `frames/m-${m}-2.jpg`, sha256: `old-${m}`, is_duplicate: 1,
        visual_fingerprint: priorFp, mean_luma: 60, visual_contrast: 15, latitude: 47.61, longitude: -122.33,
      },
      {
        camera_id: id, camera_label: `Maintenance Cam ${m}`, captured_at: now,
        r2_key: `frames/m-${m}-3.jpg`, sha256: 'shared-maint-sha', is_duplicate: 0,
        visual_fingerprint: maintFp, mean_luma: 205, visual_contrast: 45, latitude: 47.61, longitude: -122.33,
      },
    ]);
  }

  // 12 baseline stable cameras so ambient normalization has > MIN_AMBIENT_CAMERAS
  for (let s = 0; s < 12; s += 1) {
    grouped.set(`stable-${s}`, makeRows(`stable-${s}`, `Stable Cam ${s}`, 47.65 + s * 0.005, -122.30, now, false, s + 10));
  }

  // Two geographically separate Downtown core clusters (> 1.4 km apart)
  grouped.set('dt-north-1', makeRows('dt-north-1', '1st Ave & Pike St', 47.618, -122.345, now, true, 1));
  grouped.set('dt-north-2', makeRows('dt-north-2', '2nd Ave & Pine St', 47.6185, -122.3445, now, true, 2));
  grouped.set('dt-south-1', makeRows('dt-south-1', '4th Ave & Yesler Way', 47.600, -122.330, now, true, 3));
  grouped.set('dt-south-2', makeRows('dt-south-2', '3rd Ave & James St', 47.6005, -122.3295, now, true, 4));

  const res1 = analyzePulseSnapshots(grouped, now, 60, 24);
  // None of the 4 maintenance cameras may be surfaced
  assert.equal(res1.items.some((i) => i.cameraId.startsWith('maint-')), false);
  // Both downtown clusters must exist and have distinct disambiguated titles
  assert.equal(res1.events.length, 2);
  assert.notEqual(res1.events[0].title, res1.events[1].title);
  assert.match(res1.events[0].title, /^Downtown core \(.+\) changing$/);
  assert.match(res1.events[1].title, /^Downtown core \(.+\) changing$/);

  // Shift timestamps forward 5 minutes: correlated event IDs must remain identical
  const later = now + 5 * 60_000;
  const shifted = new Map<string, SnapshotRow[]>();
  for (const [k, rows] of grouped) {
    shifted.set(k, rows.map((r) => ({ ...r, captured_at: r.captured_at + 5 * 60_000 })));
  }
  const res2 = analyzePulseSnapshots(shifted, later, 60, 24);
  assert.deepEqual(
    res2.events.map((e) => e.id).sort(),
    res1.events.map((e) => e.id).sort(),
  );

  // Verify handlePulseRequest NaN guard & ORDER BY captured_at ASC (no temp camera_id sort)
  const seenSql: string[] = [];
  const seenBinds: unknown[][] = [];
  const pulseRes = await handlePulseRequest(
    new Request('https://cams.hoxel.dev/api/pulse?window=abc&limit=xyz'),
    new URL('https://cams.hoxel.dev/api/pulse?window=abc&limit=xyz'),
    {
      HISTORY_DB: {
        prepare(query: string) {
          seenSql.push(query);
          return {
            bind(...values: unknown[]) {
              seenBinds.push(values);
              return this;
            },
            async all<T>() {
              return { results: [] as T[] };
            },
          };
        },
      },
    },
  );
  assert.ok(pulseRes);
  assert.equal(pulseRes.status, 200);
  const pulseJson = await pulseRes.json() as { windowMinutes: number };
  assert.equal(pulseJson.windowMinutes, 60);
  assert.equal(typeof seenBinds[0][0], 'number');
  assert.equal(Number.isFinite(seenBinds[0][0]), true);
  assert.match(seenSql[0], /ORDER BY captured_at ASC/);
  assert.doesNotMatch(seenSql[0], /ORDER BY camera_id/);
});

test('P1: purgeHistory batches D1 r2_key checks and handleHistoryRequest guards NaN', async () => {
  const selectQueries: string[] = [];
  const deletedKeys: string[] = [];
  const deletedSql: string[] = [];
  let batchCall = 0;

  const env: HistoryBindings = {
    HISTORY_DB: {
      prepare(query: string) {
        let bound: unknown[] = [];
        return {
          bind(...values: unknown[]) {
            bound = values;
            return this;
          },
          async first<T>() {
            return null as T | null;
          },
          async all<T>() {
            if (query.includes('SELECT id, r2_key FROM camera_snapshots')) {
              batchCall += 1;
              if (batchCall > 1) return { results: [] as T[] };
              return {
                results: [
                  { id: 1, r2_key: 'frames/k1.jpg' },
                  { id: 2, r2_key: 'frames/k2.jpg' },
                  { id: 3, r2_key: 'frames/k3.jpg' },
                  { id: 4, r2_key: 'frames/k4.jpg' },
                ] as T[],
              };
            }
            if (query.includes('SELECT DISTINCT r2_key FROM camera_snapshots WHERE r2_key IN')) {
              selectQueries.push(query);
              assert.equal(bound.length, 5); // 4 keys + 1 cutoff
              return { results: [{ r2_key: 'frames/k2.jpg' }] as T[] };
            }
            return { results: [] as T[] };
          },
          async run() {
            if (query.startsWith('DELETE FROM camera_snapshots')) {
              deletedSql.push(`${query}:${bound.join(',')}`);
            }
            return {};
          },
        };
      },
    },
    HISTORY_BUCKET: {
      async put() {},
      async get() { return null; },
      async delete(keys: string | string[]) {
        deletedKeys.push(...(Array.isArray(keys) ? keys : [keys]));
      },
    },
  };

  await purgeHistory(env, Date.UTC(2026, 11, 10, 12, 0, 0));
  assert.equal(selectQueries.length, 1); // 1 batched query instead of 4 sequential N+1 queries
  assert.deepEqual(deletedKeys, ['frames/k1.jpg', 'frames/k3.jpg', 'frames/k4.jpg']);
  assert.equal(deletedSql.length, 1);

  // NaN guard in handleHistoryRequest
  let historyBinds: unknown[] = [];
  const histRes = await handleHistoryRequest(
    new Request('https://cams.hoxel.dev/api/history?camera=cam-1&hours=nope&limit=bad'),
    new URL('https://cams.hoxel.dev/api/history?camera=cam-1&hours=nope&limit=bad'),
    {
      HISTORY_DB: {
        prepare() {
          return {
            bind(...values: unknown[]) {
              historyBinds = values;
              return this;
            },
            async first<T>() { return null as T | null; },
            async all<T>() { return { results: [] as T[] }; },
            async run() { return {}; },
          };
        },
      },
      HISTORY_BUCKET: env.HISTORY_BUCKET,
    },
  );
  assert.ok(histRes);
  assert.equal(histRes.status, 200);
  const histJson = await histRes.json() as { hours: number };
  assert.equal(histJson.hours, 6);
  assert.equal(Number.isFinite(historyBinds[1]), true);
  assert.equal(historyBinds[2], 96);
});

test('P1: prioritizeHealthyCameras demotes malformed, maintenance, and offline cameras stably', () => {
  assert.equal(hasMalformedImagePath('/trafficcams/images/15_NE_80_NS.jpg.jpg'), true);
  assert.equal(hasMalformedImagePath('/trafficcams/images/4_Cherry_NSjpg'), true);
  assert.equal(hasMalformedImagePath('/trafficcams/images/4_Denny_EW.jpg'), false);

  const cameras: Camera[] = [
    { id: 'bad-ext', label: 'Bad Ext', imagePath: '/trafficcams/images/4_Cherry_NSjpg', collections: [] },
    { id: 'maint-1', label: 'Maint 1', imagePath: '/trafficcams/images/m1.jpg', collections: [] },
    { id: 'ok-1', label: 'OK 1', imagePath: '/trafficcams/images/ok1.jpg', collections: [] },
    { id: 'unseen-1', label: 'Unseen 1', imagePath: '/trafficcams/images/u1.jpg', collections: [] },
    { id: 'ok-2', label: 'OK 2', imagePath: '/trafficcams/images/ok2.jpg', collections: [] },
  ];

  const sorted = prioritizeHealthyCameras(cameras, {
    seenIds: new Set(['maint-1', 'ok-1', 'ok-2']),
    maintenanceIds: new Set(['maint-1']),
  });

  assert.deepEqual(
    sorted.map((c) => [c.id, c.status ?? 'healthy']),
    [
      ['ok-1', 'healthy'],
      ['ok-2', 'healthy'],
      ['maint-1', 'maintenance'],
      ['bad-ext', 'offline'],
      ['unseen-1', 'offline'],
    ],
  );
  assert.equal(sorted.length, cameras.length);
});
