import app, { isSafeCameraImagePath } from './worker';
import { purgeHistory, type HistoryBindings } from './history';
import { type PulseBindings } from './pulse';
import { captureRawHistory, type RawHistoryBindings, type RawHistoryCamera } from './raw-history';

const CAMERA_HOST = 'www.seattle.gov';
const IMAGE_FETCH_TIMEOUT_MS = 8000;

export async function rawImage(request: Request, url: URL): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }

  const path = url.searchParams.get('path');
  if (!isSafeCameraImagePath(path)) {
    return new Response('Bad image path', { status: 400 });
  }

  const upstream = new URL(path, `https://${CAMERA_HOST}`);
  let response: Response;
  try {
    response = await fetch(upstream, {
      method: request.method,
      headers: { Accept: request.headers.get('Accept') || 'image/*,*/*;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
      cf: {
        cacheEverything: true,
        cacheTtl: 30,
      },
    } as RequestInit);
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return new Response(timedOut ? 'Camera image timed out' : 'Camera image unavailable', {
      status: timedOut ? 504 : 502,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Image-Processing': 'passthrough',
      },
    });
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return new Response('Camera image unavailable', {
      status: response.status >= 400 && response.status < 600 ? response.status : 502,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=15, s-maxage=30',
        'X-Content-Type-Options': 'nosniff',
        'X-Image-Processing': 'passthrough',
      },
    });
  }

  const mime = (response.headers.get('Content-Type') || '').toLowerCase().split(';')[0].trim();
  if (!mime.startsWith('image/')) {
    await response.body?.cancel().catch(() => {});
    return new Response('Upstream returned non-image response', {
      status: 502,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=60, s-maxage=120',
        'X-Content-Type-Options': 'nosniff',
        'X-Image-Processing': 'passthrough',
      },
    });
  }

  const headers = new Headers();
  for (const name of ['ETag', 'Last-Modified', 'Content-Length']) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('Content-Type', mime);
  headers.set('Cache-Control', 'public, max-age=15, s-maxage=30, stale-while-revalidate=60');
  headers.set('X-Image-Processing', 'passthrough');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  return new Response(response.body, { status: response.status, headers });
}

type RuntimeEnv = Env & HistoryBindings & PulseBindings & RawHistoryBindings;

type ExecutionContextLike = {
  waitUntil(promise: Promise<void>): void;
};

type ScheduledControllerLike = {
  scheduledTime: number;
};

export default {
  async fetch(request: Request, env: RuntimeEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/image') return rawImage(request, url);
    return app.fetch(request, env);
  },

  async scheduled(controller: ScheduledControllerLike, env: RuntimeEnv, ctx: ExecutionContextLike): Promise<void> {
    ctx.waitUntil((async () => {
      try {
        const cameraResponse = await app.fetch(new Request('https://cams.hoxel.dev/api/cameras?source=arcgis'), env);
        if (!cameraResponse.ok) throw new Error(`camera catalog ${cameraResponse.status}`);
        const cameras = await cameraResponse.json() as RawHistoryCamera[];
        if (!Array.isArray(cameras) || cameras.length === 0) throw new Error('camera catalog was empty');
        await captureRawHistory(env, cameras, controller.scheduledTime);
        await purgeHistory(env, controller.scheduledTime);
      } catch (error) {
        console.error(JSON.stringify({ event: 'raw_history_tick_error', message: error instanceof Error ? error.message : String(error) }));
      }
    })());
  },
};
