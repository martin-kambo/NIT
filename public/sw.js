/* eTaifa Link service worker — OFFLINE FALLBACK ONLY (Phase 4B.48).
 *
 * What it does:
 *   - Precaches exactly one file: /offline.html.
 *   - For top-level page navigations it asks the network first. Only if that request actually
 *     REJECTS (a real network failure) does it answer with the cached /offline.html.
 *
 * What it never does:
 *   - Never stores a navigation response, an API response, an upload, a script, an image or anything
 *     user-specific. The only cache write in this file is the /offline.html precache below.
 *   - Never handles (never calls respondWith for) non-GET requests, cross-origin requests, /api/*,
 *     /uploads/*, /admin*, anything that accepts text/event-stream, or any non-navigation request.
 *     For those the browser behaves exactly as if no service worker existed.
 *   - Never uses a timeout: a slow Render cold start is a slow response, not an offline condition.
 *   - Never reads, stores or changes cookies, Authorization or any request header values other than
 *     the Accept header needed to recognise an event stream.
 *
 * Updating: the browser re-fetches this file (registered with updateViaCache:'none'). If you change
 * /offline.html, ALSO bump CACHE_NAME so the new install re-precaches it and old caches are deleted.
 */
'use strict';

const CACHE_PREFIX = 'etaifa-';
const CACHE_NAME = 'etaifa-static-v1';
const OFFLINE_URL = '/offline.html';
const PRECACHE_ALLOWLIST = [OFFLINE_URL];            // the ONLY thing this worker ever caches

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    for (const path of PRECACHE_ALLOWLIST) {
      const response = await fetch(new Request(path, { cache: 'reload', credentials: 'omit' }));
      const cc = (response.headers.get('Cache-Control') || '').toLowerCase();
      // Only a same-origin, successful, non-opaque, non-no-store response may be cached.
      if (!response.ok || response.type !== 'basic' || cc.includes('no-store')) {
        throw new Error('precache refused for ' + path + ' (status ' + response.status + ', type ' + response.type + ')');
      }
      await cache.put(path, response);
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((n) => n.startsWith(CACHE_PREFIX) && n !== CACHE_NAME)   // only our own old caches
        .map((n) => caches.delete(n))
    );
    await self.clients.claim();
  })());
});

// Normalise a pathname so exclusion rules can't be dodged by case, %-encoding or doubled slashes.
function normalisedPath(url) {
  let p = url.pathname;
  try { p = decodeURIComponent(p); } catch (e) { /* keep raw path */ }
  return p.toLowerCase().replace(/\/{2,}/g, '/');
}

function isExcludedPath(p) {
  return p === '/api' || p.startsWith('/api/') ||
         p === '/uploads' || p.startsWith('/uploads/') ||
         p.startsWith('/admin');
}

self.addEventListener('fetch', (event) => {
  const request = event.request;

  if (request.method !== 'GET') return;                       // never touch POST/PUT/PATCH/DELETE
  if (request.mode !== 'navigate') return;                    // only top-level page navigations
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;            // never touch cross-origin
  if (isExcludedPath(normalisedPath(url))) return;           // API, uploads, admin
  if ((request.headers.get('accept') || '').includes('text/event-stream')) return;   // live updates (SSE)

  event.respondWith(networkFirstWithOfflineFallback(request));
});

async function networkFirstWithOfflineFallback(request) {
  try {
    return await fetch(request);            // network first; the response is returned untouched, never stored
  } catch (err) {
    // fetch() rejected = a genuine network failure. (HTTP 4xx/5xx responses do NOT land here.)
    const cache = await caches.open(CACHE_NAME);
    const offline = await cache.match(OFFLINE_URL);
    return offline || Response.error();
  }
}
