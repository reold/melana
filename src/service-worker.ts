/// <reference types="@sveltejs/kit" />
import { build, files, version } from "$service-worker";

// Melana PWA service worker.
//
// Strategy, deliberately conservative so playback/auth never break:
// - Precache the app shell (hashed build assets + static files, incl.
//   manifest/icons) under a versioned cache; old versions deleted on
//   activate.
// - Navigations: network-first (fresh catalog prefill + auth gate HTML),
//   falling back to the cached shell when offline.
// - Same-origin static assets: cache-first (they are content-hashed).
// - TMDB poster images: stale-while-revalidate, capped.
// - NEVER intercepted: non-GET, range requests, HLS/streaming media
//   (.m3u8/.ts/.mp4/.vtt/.srt...), and every cross-origin request other
//   than TMDB images — that leaves auth.reold.top, the proxier, the
//   fast proxy and the TMDB API completely untouched.
// - Updates wait: a new worker only takes over when the page sends
//   SKIP_WAITING (user tapped Reload on the update banner), so a
//   deploy never swaps code mid-watch.

const CACHE = `melana-shell-${version}`;
const IMAGE_CACHE = "melana-images-v1";
const IMAGE_CACHE_MAX = 300;
const SHELL = [...build, ...files];
const MEDIA_RE = /\.(m3u8|ts|m4s|mp4|webm|mkv|mov|vtt|srt|ass|aac|mp3|opus)$/i;

const sw = self as unknown as ServiceWorkerGlobalScope;

sw.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => {
        // A single missing asset must not block installability; the
        // runtime cache-first path fills gaps on first use.
      }),
  );
});

sw.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key !== CACHE && key !== IMAGE_CACHE) await caches.delete(key);
      }
      await sw.clients.claim();
    })(),
  );
});

sw.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") void sw.skipWaiting();
});

async function trimImageCache() {
  const cache = await caches.open(IMAGE_CACHE);
  const keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - IMAGE_CACHE_MAX))) {
    await cache.delete(key);
  }
}

sw.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  if (request.headers.has("range")) return;

  const url = new URL(request.url);
  if (MEDIA_RE.test(url.pathname)) return;

  // Poster/backdrop images only; all other cross-origin traffic
  // (auth, proxier, fast proxy, TMDB API) goes straight to network.
  if (url.origin !== sw.location.origin) {
    if (url.hostname !== "image.tmdb.org") return;
    event.respondWith(
      (async () => {
        const cache = await caches.open(IMAGE_CACHE);
        const cached = await cache.match(request);
        const network = fetch(request)
          .then(async (response) => {
            if (response.ok) {
              await cache.put(request, response.clone());
              void trimImageCache();
            }
            return response;
          })
          .catch(() => cached);
        return cached ?? (await network) ?? Response.error();
      })(),
    );
    return;
  }

  // Page navigations: fresh HTML when online (catalog prefill, gate),
  // cached shell when offline so the installed app still opens.
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (response.ok) {
            const cache = await caches.open(CACHE);
            void cache.put(request, response.clone());
          }
          return response;
        } catch {
          const cache = await caches.open(CACHE);
          return (
            (await cache.match(request)) ??
            (await cache.match("/browse/")) ??
            Response.error()
          );
        }
      })(),
    );
    return;
  }

  // Same-origin assets (hashed JS/CSS, icons, manifest): cache-first.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) void cache.put(request, response.clone());
      return response;
    })(),
  );
});
