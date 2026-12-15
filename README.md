# Seattle Traffic Watch

Edge-rendered Seattle traffic camera dashboard and visual activity monitor running on Cloudflare Workers, D1, and R2 ([cams.hoxel.dev](https://cams.hoxel.dev)).

## Features

- **Merged SDOT + WSDOT Camera Network:** Combines Seattle DOT arterial & live-stream cameras with WSDOT freeway & Washington State Ferries terminal cameras (`I-5`, `I-90`, `SR-520`, `I-405`, `SR-99`, WSF) deduplicated at the edge, proxied safely via `/api/image`, and filterable by source (`SDOT + WSDOT`, `WSDOT`, `SDOT`).
- **Live Road Incidents:** Combines WSDOT Travel Alerts (point incidents, corridor queue polylines, closures, and scheduled construction) with Seattle Fire Real-Time 911 traffic dispatches via `/api/incidents`, spatially joined to nearby cameras across the Pulse bar/drawer, Map View (markers, corridor lines, incident HUD), camera cards, Focus modal, and Traffic Time Machine (`Before incident`).
- **Grid, Wall, Theater, and Map views:** Operator-dense camera monitor grid (`Grid` / `Wall` / `Theater` fullscreen mode with Pacific clock and `S` / `M` / `L` density controls) alongside a clustered MapLibre overview.
- **Seattle Pulse:** Cron-driven JPEG DC visual fingerprinting stored in D1/R2 (`prototype/vanilla/visual-fingerprint.ts`, `prototype/vanilla/pulse.ts`) with citywide ambient normalization to surface localized visual shifts and nearby correlated areas without external AI inference.
- **Traffic Time Machine:** 1-hour to 6-hour historical snapshot scrubbing, animated timelapse playback, and interactive Before/After wipe comparison per camera.
- **In-grid Live Streams & Shareable Commute Walls:** HLS live video playback via `/api/video`, `localStorage` camera pinning, and shareable `?pinned=...&view=wall` links.

## Architecture

- [`wrangler.jsonc`](./wrangler.jsonc): Production Worker configuration (`hoxel-traffic-camera-feed`), static asset directory (`prototype/vanilla/public`), D1 binding (`HISTORY_DB`), R2 binding (`HISTORY_BUCKET`), and 1-minute cron schedule.
- [`prototype/vanilla/`](./prototype/vanilla): Worker entrypoint (`no-image-transform-worker.ts`), SSR HTML/API router (`worker.ts`), live incidents aggregator (`incidents.ts`), Pulse analyzer (`pulse.ts`), R2/D1 history store (`raw-history.ts`, `history.ts`), JPEG fingerprint extractor (`visual-fingerprint.ts`), and static frontend (`public/benchmark.js`, `public/benchmark.css`, `public/evidence.css`).
- [`migrations/`](./migrations): D1 schema migrations for historical snapshot metadata and visual fingerprints.

## Development & Verification

Prerequisites: Node.js 22+

```bash
npm install
npm run lint        # TypeScript check (tsc --noEmit)
npm run build       # Lint + browser module syntax check
npm run dev         # Local Cloudflare Worker via wrangler dev
npm run types       # Generate Worker binding types from wrangler.jsonc
npm run deploy      # Build check + wrangler deploy
```
