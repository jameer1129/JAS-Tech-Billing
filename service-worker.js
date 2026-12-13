/* =========================================================
   BILLING — service-worker.js
   Cache First Strategy
   Safe Activation Handoff
   + 30-day sliding image cache (products and avatars)
   ========================================================= */

const CACHE_VERSION = "v3.3.9";
const CACHE_PREFIX = "jas-tech-billing-";
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

const DB_VERSION = 1;
const DB_NAME = CACHE_PREFIX + "image-timestamps";
const STORE_NAME = "timestamps";

// ── Shared image cache (persistent across SW updates) ───────
const IMAGE_CACHE = CACHE_PREFIX + "images";
const DAY = 24 * 60 * 60 * 1000;
const EXPIRY = 30 * DAY;

// Static assets and demand-cached CDN hosts
const STATIC_ASSETS = [
  "./assets/icons/app-icon.webp",
  "./assets/logo/logo.webp",
  "./assets/logo/logo-qr.webp",
  "./assets/logo/main-logo.webp",
  "./assets/logo/horizontal-logo.webp",
  "./assets/signature/signature.webp",
  "./assets/icons/app-icon-maskable.webp",
  "./assets/icons/pay-qr.webp",
  "./assets/icons/whatsapp-qr.webp",
];

const CDN_HOSTS = [
  "cdnjs.cloudflare.com",
  "cdn.jsdelivr.net",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
];

const CRITICAL_ASSETS = [
  "./index.html",
  "./config.json",
  "./invoice-engine.js",
  "./invoice-engine.css",
  "./manifest.json",
];

// IndexedDB helpers for image timestamps
let timestampDB;
let cleanupTask;
let lastCleanup = 0;

function openTimestampDB() {
  if (!timestampDB) {
    timestampDB = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); timestampDB = null; };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    }).catch(err => { timestampDB = null; throw err; });
  }
  return timestampDB;
}

async function timestampOperation(mode, operation) {
  const db = await openTimestampDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode);
    const req = operation(tx.objectStore(STORE_NAME));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = tx.onerror = () => reject(tx.error || req.error);
  });
}

const getTimestamp = key => timestampOperation("readonly", s => s.get(key));
const setTimestamp = (key, value) => timestampOperation("readwrite", s => s.put(value, key));
const deleteTimestamp = key => timestampOperation("readwrite", s => s.delete(key));

function stableImageKey(url) {
  const u = new URL(url);
  return u.origin + u.pathname;
}

const imageTasks = new Map();
function withImageKey(key, operation) {
  const previous = imageTasks.get(key) || Promise.resolve();
  const task = previous.catch(() => {}).then(operation);
  imageTasks.set(key, task);
  return task.finally(() => {
    if (imageTasks.get(key) === task) imageTasks.delete(key);
  });
}

function cachedImage(request) {
  const key = stableImageKey(request.url);
  return withImageKey(key, () => readImage(request, key));
}

async function readImage(request, key) {
  const now = Date.now();
  let cache;
  let cached;
  try {
    cache = await caches.open(IMAGE_CACHE);
    cached = await cache.match(key);
    const lastUsed = await getTimestamp(key);
    if (cached && lastUsed && now - lastUsed < EXPIRY) {
      if (now - lastUsed >= DAY) {
        await setTimestamp(key, now).catch(() => {});
      }
      return cached;
    }
  } catch (err) {
    console.warn("Image cache read failed:", err);
  }

  // Request a readable response so failed opaque images are not cached.
  let response;
  try {
    response = await fetch(new Request(request, {
      mode: "cors", credentials: "omit"
    }));
  } catch (err) {
    // Offline or network failure: show the saved copy, even if it is old.
    if (cached) {
      await setTimestamp(key, now).catch(() => {});
      return cached;
    }
    if (request.mode !== "no-cors") throw err;
    return fetch(new Request(request, { credentials: "omit" }));
  }
  if (cache && response.ok) {
    try {
      await cache.put(key, response.clone());
      await setTimestamp(key, now);
    } catch (err) {
      console.warn("Image cache write failed:", err);
    }
  }
  return response;
}

async function cleanImageCache() {
  const cache = await caches.open(IMAGE_CACHE);
  const now = Date.now();
  for (const request of await cache.keys()) {
    await withImageKey(request.url, async () => {
      const lastUsed = await getTimestamp(request.url);
      if (!lastUsed || now - lastUsed >= EXPIRY) {
        await cache.delete(request);
        await deleteTimestamp(request.url);
      }
    });
  }
}

function maybeCleanImageCache() {
  if (cleanupTask) return cleanupTask;
  // Do not delete saved images while offline; they cannot be downloaded again.
  if (!self.navigator.onLine) return Promise.resolve();
  if (Date.now() - lastCleanup < DAY) return Promise.resolve();
  cleanupTask = (async () => {
    lastCleanup = await getTimestamp("__last_cleanup__") || 0;
    if (Date.now() - lastCleanup < DAY) return;
    await cleanImageCache();
    lastCleanup = Date.now();
    await setTimestamp("__last_cleanup__", lastCleanup);
  })().catch(err => console.warn("Image cache cleanup failed:", err))
    .finally(() => { cleanupTask = null; });
  return cleanupTask;
}

// Critical asset installation
async function cacheCriticalAssets(cache) {
  await Promise.all(
    CRITICAL_ASSETS.map(async (asset) => {
      const response = await fetch(new Request(asset, { cache: "reload" }));
      if (response.ok) {
        await cache.put(asset, response);
        return;
      }
      if (response.status === 404) {
        console.warn(`Service worker: "${asset}" not found (404), skipping.`);
        return;
      }
      throw new Error(`HTTP ${response.status} for ${asset}`);
    })
  );
}

self.addEventListener("message", (event) => {
  if (event.data?.type === "GET_VERSION") {
    event.source.postMessage(CACHE_VERSION);
  }
  // Optional: request daily cleanup
  if (event.data?.type === "CLEAN_IMAGE_CACHE") {
    event.waitUntil(maybeCleanImageCache());
  }
});

// Web Push reminders
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }

  const title = data.title ? `🔔 Reminder: ${data.title}` : "🔔 Reminder";
  const options = {
    body: data.body || "You have a reminder due.",
    icon: "./assets/icons/app-icon.webp",
    badge: "./assets/logo/logo-qr.webp",
    tag: data.tag || "reminder",
    renotify: true,
    data: {
      url: data.url || "./index.html?mode=reminders",
      ids: data.ids || [],
    },
    requireInteraction: true,
    vibrate: [200, 100, 200],
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const target = new URL(
    event.notification.data?.url || "./index.html?mode=reminders",
    self.registration.scope
  ).href;

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      for (const client of windows) {
        if (client.url.startsWith(self.registration.scope)) {
          await client.focus().catch(() => {});
          client.postMessage({
            type: "OPEN_REMINDERS",
            ids: event.notification.data?.ids || [],
          });
          return;
        }
      }

      await self.clients.openWindow(target);
    })()
  );
});

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cacheCriticalAssets(cache);

      await Promise.allSettled(
        STATIC_ASSETS.map((asset) =>
          cache.add(asset).catch((error) => {
            console.warn(`Service worker failed to cache "${asset}":`, error);
          })
        )
      );
    })
  );

  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME && key !== IMAGE_CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

// Cache failures must not prevent successful network responses.
async function cacheFirst(requestOrUrl, staticPage = false) {
  const request = typeof requestOrUrl === "string"
    ? new Request(requestOrUrl) : requestOrUrl;
  let cache;
  try {
    cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;
  } catch (err) {
    console.warn("Cache read failed:", err);
  }
  try {
    const response = await fetch(request);
    if (cache && (staticPage ? response.ok && !response.redirected :
      response.ok || response.type === "opaque")) {
      try {
        await cache.put(request, response.clone());
      } catch (err) {
        console.warn("Cache write failed:", err);
      }
    }
    return response;
  } catch {
    return Response.error();
  }
}

// One static template per page; query parameters stay in the browser URL.
const SINGLE_COPY_PAGES = ["payment.html", "invoice.html", "store.html"];
const SINGLE_COPY_URLS = new Set(SINGLE_COPY_PAGES.map(
  page => new URL(page, self.registration.scope).href
));

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  if (event.request.headers.get("X-Bypass-SW") === "1") {
    return;
  }

  const url = new URL(event.request.url);

  // Supabase: cache only managed images; all other requests use the network.
  if (url.hostname === "supabase.co" || url.hostname.endsWith(".supabase.co")) {
    if ((/^\/storage\/v1\/object\/(sign|public)\/store-product-images\//.test(url.pathname) ||
        url.pathname.startsWith("/storage/v1/object/public/profile-avatars/")) &&
      (event.request.destination === "image" || /\.(png|jpe?g|gif|svg|webp|ico)$/i.test(url.pathname))) {
      const image = cachedImage(event.request);
      event.respondWith(image);
      event.waitUntil(image.catch(() => {}).then(maybeCleanImageCache));
    }
    return;
  }

  // CDN resources and manifest — cache first
  if (CDN_HOSTS.includes(url.hostname) ||
      (url.origin === self.location.origin && url.pathname.endsWith("/manifest.json"))) {
    event.respondWith(cacheFirst(event.request));
    return;
  }

  // HTML, navigation and config — cache first
  if (
    event.request.mode === "navigate" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith("config.json")
  ) {
    const pageKey = url.origin + url.pathname;
    if (SINGLE_COPY_URLS.has(pageKey)) {
      event.respondWith(cacheFirst(pageKey, true));
      return;
    }

    event.respondWith(
      (async () => {
        if (event.request.mode === "navigate") {
          const shellCache = await caches.open(CACHE_NAME).catch(() => null);
          const shell =
            (await shellCache?.match(event.request, { ignoreSearch: true }).catch(() => null));
          if (shell) return shell;
          if (!url.pathname.endsWith(".html")) {
            const index = await shellCache?.match("./index.html").catch(() => null);
            if (index) return index;
          }
        }
        return cacheFirst(event.request);
      })().then(async (response) => {
        if (response && response.ok) {
          return response;
        }

        const isNavigationOrHtml =
          event.request.mode === "navigate" ||
          url.pathname.endsWith(".html");

        if (!isNavigationOrHtml) {
          return response;
        }

        const cache = await caches.open(CACHE_NAME).catch(() => null);
        return (await cache?.match("./index.html").catch(() => null)) || response;
      })
    );

    return;
  }

  // Local scripts, styles, fonts and regular images — cache first.
  const destination = event.request.destination;
  if ((url.origin === self.location.origin &&
      (["script", "style", "font"].includes(destination) ||
        (/\.(js|css)$/.test(url.pathname) || /\.(woff2?|ttf|otf|eot)$/i.test(url.pathname)))) ||
      destination === "image" || /\.(png|jpe?g|gif|svg|webp|ico)$/i.test(url.pathname)) {
    event.respondWith(cacheFirst(event.request));
    return;
  }

  // Everything else — network only
  event.respondWith(fetch(event.request).catch(() => Response.error()));
});