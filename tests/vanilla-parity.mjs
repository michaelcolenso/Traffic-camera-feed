import fs from 'node:fs';
import { chromium } from 'playwright';

const base = process.env.VANILLA_URL;
if (!base) throw new Error('VANILLA_URL is required');
fs.mkdirSync('test-artifacts', { recursive: true });

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const failures = [];
const check = (condition, message) => { if (!condition) failures.push(message); };

await page.addInitScript(() => {
  class HlsStub {
    static Events = { ERROR: 'error' };
    static isSupported() { return true; }
    loadSource() {}
    attachMedia() {}
    on() {}
    destroy() {}
  }
  window.Hls = HlsStub;
  HTMLMediaElement.prototype.play = function play() { return Promise.resolve(); };
  HTMLMediaElement.prototype.pause = function pause() {};
  HTMLMediaElement.prototype.load = function load() {};
});

try {
  await page.goto(base, { waitUntil: 'networkidle' });
  check(await page.locator('.camera-card').count() >= 6, 'initial camera cards missing');
  check(await page.locator('#collections [data-collection]').count() >= 6, 'camera collections missing');
  check(await page.locator('[data-live-grid]').count() === 1, 'Live Grid toggle missing');
  check(!(await page.locator('#settings-toggle').isVisible()), 'desktop Settings control should be hidden on mobile');
  check(await page.locator('#mobile-settings').isVisible(), 'mobile Source control missing');
  await page.screenshot({ path: 'test-artifacts/mobile-grid.png', fullPage: true });

  const bootstrap = await page.evaluate(() => window.__CAMERAS__ || []);
  check(bootstrap.length > 0, 'bootstrap camera data missing');
  check(bootstrap.every((camera) => Array.isArray(camera.collections)), 'canonical camera collections missing from bootstrap payload');
  check(!bootstrap.some((camera) => /\b35th\b/i.test(camera.label) && camera.collections.includes('downtown')), '35th camera misclassified as Downtown');
  const i5Count = bootstrap.filter((camera) => camera.collections.includes('i5')).length;
  check((await page.locator('[data-collection="i5"]').count() > 0) === (i5Count > 0), 'I-5 collection visibility does not match canonical camera data');

  await page.locator('#search').fill('bridge');
  await page.waitForTimeout(150);
  check(new URL(page.url()).searchParams.get('q') === 'bridge', 'search URL state missing');

  await page.locator('[data-collection="live"]').click();
  check((new URL(page.url()).searchParams.get('collections') || '').includes('live'), 'collection URL state missing');

  await page.locator('#search').fill('');
  await page.locator('[data-clear-collections]').click();

  const manualPlay = page.locator('[data-grid-play]').first();
  if (await manualPlay.count()) {
    await manualPlay.click();
    await page.waitForTimeout(50);
    check(await page.locator('.camera-card.is-live .grid-video').count() === 1, 'manual in-grid live playback did not start');
    check(await manualPlay.getAttribute('aria-label')?.then((value) => value?.startsWith('Stop')), 'manual live button did not switch to stop state');
    await manualPlay.click();
    await page.waitForTimeout(20);
    check(await page.locator('.camera-card.is-live .grid-video').count() === 0, 'manual in-grid live playback did not stop');
  } else {
    failures.push('no live-capable grid card available for manual playback test');
  }

  await page.locator('[data-collection="live"]').click();
  await page.waitForTimeout(100);
  const firstLiveCard = page.locator('.camera-card').first();
  await firstLiveCard.scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  await page.locator('[data-live-grid]').click();
  await page.waitForTimeout(350);
  const autoVideos = page.locator('.camera-card.is-live .grid-video');
  const autoCount = await autoVideos.count();
  check(autoCount > 0, 'Live Grid did not start streams as live cameras entered view');
  check(autoCount <= 4, `Live Grid exceeded four-stream cap (${autoCount})`);
  check(await page.locator('[data-live-grid]').getAttribute('aria-pressed') === 'true', 'Live Grid pressed state missing');
  if (autoCount) {
    check(await autoVideos.first().evaluate((video) => video.muted && video.playsInline), 'Live Grid video is not muted and inline');
    check(await autoVideos.first().evaluate((video) => (video.closest('.camera-card')?.getBoundingClientRect().top ?? Infinity) <= innerHeight + 720), 'Live Grid started outside viewport prewarm window');
  }
  await page.locator('[data-live-grid]').click();
  await page.waitForTimeout(30);
  check(await page.locator('.camera-card.is-live .grid-video').count() === 0, 'Live Grid auto streams did not stop when disabled');
  await page.locator('[data-clear-collections]').click();

  await page.locator('[data-mobile-view="wall"]').click();
  check(new URL(page.url()).searchParams.get('view') === 'wall', 'wall URL state missing');
  check(await page.evaluate(() => document.body.classList.contains('is-wall') && !document.body.hasAttribute('aria-pressed')), 'mobile wall mode missing or set aria-pressed on body');
  await page.locator('[data-mobile-view="grid"]').click();

  const firstPin = page.locator('#grid [data-pin-camera]').first();
  await firstPin.click();
  check(await firstPin.getAttribute('aria-pressed') === 'true', 'pin button did not update aria-pressed');
  check(await page.locator('[data-collection="pinned"]').count() === 1, 'Pinned collection chip did not appear');
  check(await page.locator('[data-share-pinned]').count() === 1, 'Share wall chip did not appear');
  await firstPin.click();
  check(await firstPin.getAttribute('aria-pressed') === 'false', 'unpin did not clear aria-pressed');

  await page.route('**/api/history**', async (route) => {
    const now = Date.now();
    const imgUrl = bootstrap[0]?.imagePath ? `/api/image?path=${encodeURIComponent(bootstrap[0].imagePath)}` : '/favicon.svg';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        cameraId: bootstrap[0]?.id || 'cam',
        hours: 6,
        frames: [
          { capturedAt: now - 30 * 60000, imageUrl: imgUrl, sha256: 'a', bytes: 1000, duplicate: false, visual: null },
          { capturedAt: now - 15 * 60000, imageUrl: imgUrl, sha256: 'b', bytes: 1000, duplicate: false, visual: null },
          { capturedAt: now - 5 * 60000, imageUrl: imgUrl, sha256: 'c', bytes: 1000, duplicate: false, visual: null },
        ],
      }),
    });
  });

  await page.locator('.camera-image-open').first().click();
  check(await page.locator('#modal[open]').count() === 1, 'camera image did not open focus modal');
  await page.locator('#history-scrubber').waitFor({ state: 'visible', timeout: 5000 });
  check(await page.locator('#history-compare').isVisible(), 'Time Machine Before / After control missing');
  check(await page.locator('#history-timelapse').isVisible(), 'Time Machine Timelapse control missing');
  await page.locator('#history-compare').click();
  check(await page.locator('#compare-stage').isVisible(), 'Before / After compare stage did not open');
  await page.locator('#history-now').click();
  check(await page.locator('#compare-stage').count() === 0, 'Before / After compare stage did not close on Now');
  const firstFocused = new URL(page.url()).searchParams.get('camera');
  await page.screenshot({ path: 'test-artifacts/mobile-focus.png', fullPage: true });
  await page.locator('#modal [data-focus]').filter({ hasText: 'Next' }).click();
  const nextFocused = new URL(page.url()).searchParams.get('camera');
  check(await page.locator('#modal[open]').count() === 1, 'focus modal closed during next-camera navigation');
  check(Boolean(nextFocused) && nextFocused !== firstFocused, 'next-camera navigation did not update focus URL state');
  await page.locator('#close').click();
  await page.unroute('**/api/history**');

  const eventCameras = bootstrap.filter((camera) => Number.isFinite(camera.lat) && Number.isFinite(camera.lng)).slice(0, 2);
  if (eventCameras.length === 2) {
    const now = Date.now();
    await page.route('**/api/pulse**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          generatedAt: now,
          windowMinutes: 60,
          pulseScore: 64,
          state: 'active',
          activeCameras: 2,
          camerasAnalyzed: bootstrap.length,
          observationCount: 2,
          eventCount: 1,
          methodology: 'test fixture',
          observationIndex: eventCameras.map((camera, index) => ({ cameraId: camera.id, capturedAt: now - index * 60000, score: 70 - index, reason: 'Test visual change', state: 'changing', severity: 'moderate', confidence: 'high', display: { headline: 'Test visual change', detail: 'Parity fixture' } })),
          events: [{ id: 'parity-active-area', title: 'Parity active area', cameraIds: eventCameras.map((camera) => camera.id), cameraCount: 2, firstObservedAt: now - 120000, lastObservedAt: now, severity: 'moderate', confidence: 'high', center: { lat: (eventCameras[0].lat + eventCameras[1].lat) / 2, lng: (eventCameras[0].lng + eventCameras[1].lng) / 2 }, detail: '2 nearby cameras changed within 10 minutes' }],
          items: [],
        }),
      });
    });
    if (await page.locator('#pulse-refresh').count()) await page.locator('#pulse-refresh').click();
    else await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(120);
    const activeArea = page.locator('[data-pulse-event="parity-active-area"]');
    check(await activeArea.count() === 1, 'Pulse active-area control missing');
    await activeArea.click();
    await page.waitForTimeout(900);
    check(new URL(page.url()).searchParams.get('view') === 'map', 'Pulse active area did not switch to map view');
    check(await page.locator('#pulse-event-hud').isVisible(), 'Pulse active-area map HUD missing');
    check(await page.locator('.camera-marker.event-active').count() === 2, 'Pulse event member cameras were not highlighted');
    check(await page.locator('#pulse-event-hud [data-event-camera]').count() === 2, 'Pulse active-area member controls missing');
    await page.locator('#pulse-event-hud [data-event-camera]').first().click();
    check(await page.locator('#modal[open]').count() === 1, 'Pulse active-area camera did not open evidence focus');
    await page.locator('#close').click();
    await page.locator('[data-clear-pulse-event]').click();
    check(!(await page.locator('#pulse-event-hud').isVisible()), 'Pulse active area did not clear');
    await page.unroute('**/api/pulse**');
    await page.locator('[data-mobile-view="grid"]').click();
  } else {
    failures.push('not enough geocoded cameras for Pulse event map test');
  }

  await page.locator('[data-mobile-view="map"]').click();
  check(new URL(page.url()).searchParams.get('view') === 'map', 'map URL state missing');
  check(await page.locator('#map').isVisible(), 'map shell missing');
  await page.waitForTimeout(800);
  await page.screenshot({ path: 'test-artifacts/mobile-map.png', fullPage: true });
  await page.locator('[data-mobile-view="grid"]').click();

  await page.locator('#mobile-settings').click();
  check(await page.locator('#settings').isVisible(), 'source settings missing');
  check(await page.locator('#settings-toggle').getAttribute('aria-expanded') === 'true', 'settings expanded state missing');

  await page.route('**/api/cameras?source=sdot**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(bootstrap.slice(0, Math.max(6, Math.min(bootstrap.length, 12)))),
    });
  });
  await page.locator('#source-sdot').click();
  await page.locator('#apply-source').click();
  await page.waitForTimeout(100);
  check((await page.locator('#status-line').textContent())?.includes('SDOT Socrata'), 'SDOT source switch did not update the app');
  check(await page.locator('#settings-toggle').getAttribute('aria-expanded') === 'false', 'settings expanded state not cleared after apply');

  if (bootstrap[0]?.imagePath) {
    const image = await page.request.get(`${base}/api/image?path=${encodeURIComponent(bootstrap[0].imagePath)}&w=480`);
    check(image.status() !== 400, 'image proxy rejected a bootstrap camera path');
  } else {
    failures.push('bootstrap camera image path missing');
  }

  await page.unroute('**/api/cameras?source=sdot**');
  const realSdot = await page.request.get(`${base}/api/cameras?source=sdot`);
  check([200, 503].includes(realSdot.status()), `unexpected SDOT route status ${realSdot.status()}`);

  const desktop = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await desktop.goto(base, { waitUntil: 'networkidle' });
  check(await desktop.locator('#settings-toggle').isVisible(), 'desktop Settings control missing');
  check(await desktop.locator('#grid-view').isVisible(), 'desktop view toggle missing');
  await desktop.locator('#wall-view').click();
  await desktop.locator('#wall-controls button[data-wall-density="s"]').click();
  check(await desktop.evaluate(() => document.body.dataset.wallDensity === 's' && !document.body.hasAttribute('aria-pressed')), 'desktop wall density toggle failed or set aria-pressed on body');
  await desktop.locator('#theater-toggle').click();
  check(await desktop.evaluate(() => document.body.classList.contains('is-theater')) && await desktop.locator('#theater-hud').isVisible(), 'theater mode did not activate');
  await desktop.locator('#exit-theater').click();
  check(await desktop.evaluate(() => !document.body.classList.contains('is-theater')), 'theater mode did not exit');
  await desktop.locator('#grid-view').click();
  await desktop.screenshot({ path: 'test-artifacts/desktop-grid.png', fullPage: true });
  await desktop.close();
} finally {
  await browser.close();
}

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log('Feature parity checks passed');