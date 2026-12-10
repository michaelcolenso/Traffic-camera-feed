import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { measureRawVisual } from '../prototype/vanilla/visual-fingerprint.ts';
import app, { classifyCamera, normalizeSdot, safeHttpUrl } from '../prototype/vanilla/worker.ts';

function encodeBits(bits: number[]): number[] {
  const bytes: number[] = [];
  let current = 0;
  let count = 0;
  for (const bit of bits) {
    current = (current << 1) | (bit & 1);
    count += 1;
    if (count === 8) {
      bytes.push(current);
      if (current === 0xff) bytes.push(0x00); // JPEG byte stuffing
      current = 0;
      count = 0;
    }
  }
  if (count > 0) {
    bytes.push(current << (8 - count));
  }
  return bytes;
}

function pushBits(out: number[], value: number, len: number): void {
  for (let i = len - 1; i >= 0; i -= 1) {
    out.push((value >> i) & 1);
  }
}

/**
 * Synthesizes a valid minimal 16x16 grayscale baseline JPEG (4 8x8 blocks)
 * using DC diffs encoded via length-1 sym=0 and length-2 sym=7, plus EOB=0.
 */
function buildSyntheticJpeg(blockDiffs: [number, number, number, number]): ArrayBuffer {
  const bytes: number[] = [0xff, 0xd8]; // SOI

  // DQT: table 0, precision 0, dcQuant=8 (so decoded pixel = clamp(dc + 128))
  const dqt = [0xff, 0xdb, 0x00, 67, 0x00, 8, ...new Array(63).fill(1)];
  bytes.push(...dqt);

  // SOF0: 16x16, 1 component (Y, id=1, 1x1, qTable=0)
  bytes.push(0xff, 0xc0, 0x00, 11, 8, 0, 16, 0, 16, 1, 1, 0x11, 0);

  // DHT DC table 0: 1 symbol of len 1 (0), 1 symbol of len 2 (7)
  bytes.push(0xff, 0xc4, 0x00, 21, 0x00, 1, 1, ...new Array(14).fill(0), 0, 7);

  // DHT AC table 0: 1 symbol of len 1 (0x00 = EOB)
  bytes.push(0xff, 0xc4, 0x00, 20, 0x10, 1, ...new Array(15).fill(0), 0x00);

  // SOS: 1 component (id=1, dc=0, ac=0), ss=0, se=63, ah/al=0
  bytes.push(0xff, 0xda, 0x00, 8, 1, 1, 0x00, 0, 63, 0);

  const scanBits: number[] = [];
  for (const diff of blockDiffs) {
    if (diff === 0) {
      scanBits.push(0); // DC Huffman sym=0 (len 1, code 0)
    } else {
      scanBits.push(1, 0); // DC Huffman sym=7 (len 2, code 0b10)
      const encoded = diff > 0 ? diff : diff + 127;
      pushBits(scanBits, encoded, 7);
    }
    scanBits.push(0); // AC EOB (len 1, code 0)
  }
  bytes.push(...encodeBits(scanBits));
  bytes.push(0xff, 0xd9); // EOI
  return new Uint8Array(bytes).buffer;
}

test('P2: measureRawVisual decodes synthetic baseline JPEGs and handles invalid inputs safely', () => {
  const darkJpeg = buildSyntheticJpeg([-100, 0, 0, 0]); // all 4 blocks => 28 luma
  const brightJpeg = buildSyntheticJpeg([100, 0, 0, 0]); // all 4 blocks => 228 luma
  const splitJpeg = buildSyntheticJpeg([-80, 0, 120, 0]); // top row 48, bottom row 168

  const dark = measureRawVisual(darkJpeg, 'image/jpeg');
  const bright = measureRawVisual(brightJpeg, 'image/jpeg');
  const split = measureRawVisual(splitJpeg, 'image/jpeg');

  assert.ok(dark && bright && split);
  assert.equal(atob(dark.fingerprint).length, 144);
  assert.equal(dark.meanLuma, 28);
  assert.equal(dark.contrast, 0);
  assert.equal(bright.meanLuma, 228);
  assert.ok(bright.meanLuma > dark.meanLuma);
  assert.equal(split.meanLuma, 101.333);
  assert.ok(split.contrast > 50);

  assert.equal(measureRawVisual(darkJpeg, 'image/png'), null);
  assert.equal(measureRawVisual(new Uint8Array([0x00, 0x01, 0x02]).buffer, 'image/jpeg'), null);
  assert.equal(measureRawVisual(new Uint8Array([0xff, 0xd8, 0xff, 0xc0]).buffer, 'image/jpeg'), null);
});

test('P2: safeHttpUrl and normalizeSdot reject unsafe URLs; classifyCamera avoids 35th Ave regression', () => {
  assert.equal(safeHttpUrl('javascript:alert(1)'), undefined);
  assert.equal(safeHttpUrl('data:text/html,<h1>x</h1>'), undefined);
  assert.equal(safeHttpUrl('https://web.seattle.gov/Travelers/'), 'https://web.seattle.gov/Travelers/');

  const normalized = normalizeSdot([
    {
      cameralabel: '4th Ave & Pike St',
      imageurl: { url: 'http://www.seattle.gov/trafficcams/images/4_Pike_NS.jpg' },
      video_url: { url: 'javascript:alert(1)' },
      web_url: { url: 'data:text/html,xss' },
      location: { latitude: '47.6105', longitude: '-122.337' },
    },
    {
      cameralabel: '35th Ave NE & NE 65th St',
      imageurl: { url: 'https://www.seattle.gov/trafficcams/images/35_NE_65_NS.jpg' },
      video_url: { url: 'https://61e0c5d388c2e.streamlock.net/live/35_NE_65_NS.stream/playlist.m3u8' },
      web_url: { url: 'https://web.seattle.gov/Travelers/' },
      location: { latitude: '47.675', longitude: '-122.290' },
    },
  ]);

  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].videoUrl, undefined);
  assert.equal(normalized[0].directVideoUrl, undefined);
  assert.equal(normalized[0].webUrl, undefined);
  assert.ok(normalized[0].collections.includes('downtown'));

  assert.equal(normalized[1].videoUrl, 'https://61e0c5d388c2e.streamlock.net/live/35_NE_65_NS.stream/playlist.m3u8');
  assert.equal(normalized[1].webUrl, 'https://web.seattle.gov/Travelers/');
  assert.equal(normalized[1].collections.includes('downtown'), false);

  assert.deepEqual(classifyCamera('I-5 & Mercer St', 47.624, -122.328).sort(), ['i5', 'mercer']);
  assert.deepEqual(classifyCamera('Aurora Ave N & Bridge Way', 47.65, -122.347).sort(), ['aurora', 'bridges']);
  assert.ok(classifyCamera('Alaskan Way & Colman Dock', 47.602, -122.338).includes('waterfront'));
});

test('P2: SSR HTML uses non-executable JSON bootstrap, favicon links, and hardened CSP', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  globalThis.fetch = async () => new Response(JSON.stringify({
    features: [{
      geometry: { x: -122.337, y: 47.6105 },
      attributes: {
        NAME: '4_Pike_NS',
        LOCATION: '4th Ave & Pike St',
        URL: 'https://www.seattle.gov/trafficcams/images/4_Pike_NS.jpg',
        STREAM_NAME: '4_Pike_NS',
        SERVSTAT: 'ACT',
      },
    }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  const env = { ASSETS: { fetch: async () => new Response('ok') } };
  const res = await app.fetch(new Request('https://cams.hoxel.dev/'), env);
  assert.equal(res.status, 200);
  const html = await res.text();
  const csp = res.headers.get('Content-Security-Policy') || '';

  assert.match(html, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/);
  assert.match(html, /<link rel="icon" href="\/favicon\.ico" sizes="16x16">/);
  assert.match(html, /<script id="bootstrap-data" type="application\/json">/);
  assert.doesNotMatch(html, /window\.__CAMERAS__=/);
  assert.doesNotMatch(html, /\/api\/image\?path=[^"]*?&amp;w=480/);

  assert.match(csp, /base-uri 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /script-src 'self' https:\/\/cdn\.jsdelivr\.net https:\/\/unpkg\.com https:\/\/static\.cloudflareinsights\.com;/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
});

test('P2: favicon assets exist and favicon.ico has valid ICO header', () => {
  const svg = fs.readFileSync('prototype/vanilla/public/favicon.svg', 'utf8');
  assert.match(svg, /<svg\b/);
  const ico = fs.readFileSync('prototype/vanilla/public/favicon.ico');
  assert.ok(ico.length > 64);
  assert.equal(ico.readUInt16LE(0), 0); // reserved
  assert.equal(ico.readUInt16LE(2), 1); // type 1 = ICO
  assert.ok(ico.readUInt16LE(4) >= 1); // image count
});
