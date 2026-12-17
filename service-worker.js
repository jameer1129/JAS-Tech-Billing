/* =========================================================
   BILLING — service-worker.js
   Cache First Strategy
   One worker for all pages; Billing files only for Billing
   Safe Activation Handoff
   + 30-day sliding image cache (products and avatars)
   ========================================================= */

const CACHE_VERSION = "v3.4.55555555";
const CACHE_PREFIX = "jas-tech-billing-";
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

const DB_VERSION = 1;
const DB_NAME = CACHE_PREFIX + "image-timestamps";
const STORE_NAME = "timestamps";

// ── Shared image cache (persistent across SW updates) ───────
const IMAGE_CACHE = CACHE_PREFIX + "images";
const DAY = 24 * 60 * 60 * 1000;
const EXPIRY = 30 * DAY;

// One service worker and one cache serve every page (Billing, Store, Payment, Invoice).
// COMMON_ASSETS is all a public visitor ever downloads at install.
// Anything else is cached the first time a page asks for it, then reused by every page.
const COMMON_ASSETS = ["./config.json"];

// Billing-only files. Billing itself asks for them (PREPARE_BILLING message), and an
// update re-downloads them only for people who already have Billing cached.
// invoice-engine.js/.css are loaded by index.html at startup (the engine also does the
// bill totals maths), so they stay here. logo-qr.webp is the push-notification badge.
const BILLING_ASSETS = [
  "./index.html",
  "./manifest.json",
  "./invoice-engine.js",
  "./invoice-engine.css",
  "./assets/icons/app-icon.webp",
  "./assets/icons/app-icon-maskable.webp",
  "./assets/logo/logo.webp",
  "./assets/logo/logo-qr.webp",
];

const CDN_HOSTS = [
  "cdnjs.cloudflare.com",
  "cdn.jsdelivr.net",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
];

// The billing entry point: the scope root and index.html share ONE cached copy.
const SCOPE_URL = self.registration.scope;
const INDEX_URL = new URL("index.html", SCOPE_URL).href;
const isBillingEntry = (url) => {
  const key = url.origin + url.pathname;
  return key === SCOPE_URL || key === INDEX_URL;
};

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

// One lock per image URL. An operation may call hold(promise) to keep the lock until
// its background cache writes finish, so a second request or the daily cleanup can
// never run in the middle of a write (and never downloads the same image twice).
const imageTasks = new Map();
function withImageKey(key, operation) {
  const previous = imageTasks.get(key) || Promise.resolve();
  let background = Promise.resolve();
  const task = previous.then(() => operation((promise) => { background = promise; }));
  const lock = task.catch(() => {}).then(() => background).catch(() => {});
  imageTasks.set(key, lock);
  lock.then(() => {
    if (imageTasks.get(key) === lock) imageTasks.delete(key);
  });
  return task;
}

function cachedImage(request, event) {
  const key = stableImageKey(request.url);
  return withImageKey(key, (hold) => readImage(request, key, event, hold));
}

// Runs a cache/timestamp write in the background. It never rejects.
function backgroundWrite(event, hold, write) {
  const done = Promise.resolve().then(write).catch((err) => {
    console.warn("Image cache write failed:", err);
  });
  hold(done);
  event.waitUntil(done);
}

async function readImage(request, key, event, hold) {
  const now = Date.now();
  let cache;
  let cached;
  try {
    cache = await caches.open(IMAGE_CACHE);
    cached = await cache.match(key);
    const lastUsed = await getTimestamp(key);
    if (cached && lastUsed && now - lastUsed < EXPIRY) {
      if (now - lastUsed >= DAY) {
        backgroundWrite(event, hold, () => setTimestamp(key, now));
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
      backgroundWrite(event, hold, () => setTimestamp(key, now));
      return cached;
    }
    if (request.mode !== "no-cors") throw err;
    return fetch(new Request(request, { credentials: "omit" }));
  }
  if (cache && response.ok) {
    // Return the image now; save it and its timestamp in the background.
    const copy = response.clone();
    backgroundWrite(event, hold, async () => {
      await cache.put(key, copy);
      await setTimestamp(key, Date.now());
    });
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

// Downloads a list of files into the cache. Any failure rejects, so an incomplete set
// is never reported as installed. fresh=true bypasses the browser HTTP cache (updates);
// fresh=false reuses what the page just downloaded (first visit, no duplicate request).
// Files already cached are skipped when skipExisting is true.
async function precache(cache, assets, { fresh, skipExisting }) {
  await Promise.all(
    assets.map(async (asset) => {
      if (skipExisting && await cache.match(asset)) return;
      const response = await fetch(new Request(asset, { cache: fresh ? "reload" : "default" }));
      if (!response.ok || response.redirected) {
        throw new Error(`HTTP ${response.status} for ${asset}`);
      }
      await cache.put(asset, response);
    })
  );
}

// True when an older version of this app already stored the Billing page.
async function hadBillingCache() {
  const keys = await caches.keys();
  for (const key of keys) {
    if (!key.startsWith(CACHE_PREFIX) || key === CACHE_NAME || key === IMAGE_CACHE) continue;
    const old = await caches.open(key);
    if (await old.match(INDEX_URL)) return true;
  }
  return false;
}

// Called by Billing (index.html) once the worker is ready. Safe to call on every start:
// files that are already cached are not downloaded again.
async function prepareBilling() {
  const cache = await caches.open(CACHE_NAME);
  await precache(cache, BILLING_ASSETS, { fresh: false, skipExisting: true });
}

self.addEventListener("message", (event) => {
  if (event.data?.type === "GET_VERSION") {
    event.source.postMessage(CACHE_VERSION);
  }
  // Optional: request daily cleanup
  if (event.data?.type === "CLEAN_IMAGE_CACHE") {
    event.waitUntil(maybeCleanImageCache());
  }
  // Billing prepares its own files (first visit, evicted cache, or after an update).
  if (event.data?.type === "PREPARE_BILLING") {
    event.waitUntil(prepareBilling().catch((err) => {
      console.warn("Billing cache preparation failed:", err);
    }));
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
    SCOPE_URL
  ).href;

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      // Only the billing window understands OPEN_REMINDERS (not store/payment/invoice).
      for (const client of windows) {
        if (isBillingEntry(new URL(client.url))) {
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
  event.waitUntil((async () => {
    const billingUser = await hadBillingCache();
    const cache = await caches.open(CACHE_NAME);
    // Everyone: config.json only. Billing users also get the new Billing files, so an
    // update never leaves them with an incomplete Billing cache; if any download
    // fails the install fails and the previous working version stays in charge.
    const assets = billingUser ? [...COMMON_ASSETS, ...BILLING_ASSETS] : COMMON_ASSETS;
    // Updates (an older cache exists) must bypass the HTTP cache; a first visit reuses
    // the copy the page just downloaded.
    const hasOldCache = (await caches.keys()).some(
      (key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME && key !== IMAGE_CACHE
    );
    await precache(cache, assets, { fresh: hasOldCache, skipExisting: false });
    // Only now, with every file downloaded, does this version take over (the update
    // popup in index.html then reloads the page). A failed download above rejects the
    // install, so the previous complete version stays active instead.
    self.skipWaiting();
  })());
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
async function cacheFirst(requestOrUrl, staticPage = false, event = null) {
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
      const copy = response.clone();
      const write = cache.put(request, copy).catch((err) => {
        console.warn("Cache write failed:", err);
      });
      if (event) event.waitUntil(write);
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
    // A signed URL without its token was never issued by the app: let the server answer it.
    if (url.pathname.includes("/object/sign/") && !url.searchParams.has("token")) return;
    if ((/^\/storage\/v1\/object\/(sign|public)\/store-product-images\//.test(url.pathname) ||
        url.pathname.startsWith("/storage/v1/object/public/profile-avatars/")) &&
      (event.request.destination === "image" || /\.(png|jpe?g|gif|svg|webp|ico)$/i.test(url.pathname))) {
      const image = cachedImage(event.request, event);
      event.respondWith(image);
      event.waitUntil(image.catch(() => {}).then(maybeCleanImageCache));
    }
    return;
  }

  // CDN resources and manifest — cache first
  if (CDN_HOSTS.includes(url.hostname) ||
      (url.origin === self.location.origin && url.pathname.endsWith("/manifest.json"))) {
    event.respondWith(cacheFirst(event.request, false, event));
    return;
  }

  // HTML, navigation and config — cache first
  if (
    event.request.mode === "navigate" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith("config.json")
  ) {
    // Scope root and index.html share one cached template.
    const pageKey = isBillingEntry(url) ? INDEX_URL : url.origin + url.pathname;
    if (pageKey === INDEX_URL || SINGLE_COPY_URLS.has(pageKey)) {
      event.respondWith(cacheFirst(pageKey, true, event));
      return;
    }

    // Other pages (e.g. admin.html) use their own cached copy, or fail honestly.
    // They are never replaced with the billing page.
    event.respondWith(cacheFirst(event.request, false, event));
    return;
  }

  // Local scripts, styles, fonts and images — cache first.
  // Other websites' images are left to the browser and are not stored.
  if (url.origin === self.location.origin &&
      (["script", "style", "font", "image"].includes(event.request.destination) ||
        /\.(js|css|woff2?|ttf|otf|eot|png|jpe?g|gif|svg|webp|ico)$/i.test(url.pathname))) {
    event.respondWith(cacheFirst(event.request, false, event));
  }
  // Everything else: the browser handles it normally.
});