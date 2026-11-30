/* =========================================================
   BILLING — service-worker.js
   Cache First Strategy
   Safe Activation Handoff
   ========================================================= */

const CACHE_VERSION = "v3.2.1";
const CACHE_PREFIX = "jas-tech-billing-";
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;
const CLAIM_DELAY_MS = 2000;

const STATIC_ASSETS = [
  "./index.html",
  "./config.json",
  "./manifest.json",
  "./assets/icons/app-icon.png",
  "./assets/logo/logo.png",
  "./assets/logo/logo-qr.png",
  "./assets/logo/main-logo.png",
  "./assets/logo/horizontal-logo.png",
  "./assets/signature/signature.png",
  "./assets/icons/app-icon-maskable.png",
  "./assets/icons/pay-qr.png",
  "./payment.html",
];

const CDN_HOSTS = [
  "cdnjs.cloudflare.com",
  "cdn.jsdelivr.net",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
];

const CDN_SCRIPTS = [
  "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2",
  "https://cdn.jsdelivr.net/npm/qrcode@1.4.4/build/qrcode.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/cropperjs/1.6.2/cropper.min.js",
  "https://cdn.jsdelivr.net/npm/canvas-confetti@1.9.3/dist/confetti.browser.min.js"
];

const CDN_STYLESHEETS = [
  "https://cdnjs.cloudflare.com/ajax/libs/font-awesome/7.3.1/css/all.min.css",
  "https://fonts.googleapis.com/css2?family=Roboto:wght@400;500;600;700;750;800&display=swap",
  "https://cdnjs.cloudflare.com/ajax/libs/cropperjs/1.6.2/cropper.min.css"
];

// Files the app cannot start without. If any of these fail to download because
// of a network problem during install, the install must FAIL so the previous
// working version (and its cache) stays in use. Otherwise a half-filled new
// cache replaces the old one and the next app start has to wait on the network
// (the "loading... then Connection Trouble" problem). A 404 is skipped so a
// missing optional file can never block updates forever.
const CRITICAL_ASSETS = [
  "./index.html",
  "./config.json",
  "./invoice-engine.js",
  "./invoice-engine.css",
  "./manifest.json",
];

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

async function precacheCdn(cache) {
  await Promise.allSettled(
    CDN_SCRIPTS.map(async (url) => {
      const response = await fetch(
        new Request(url, { mode: "no-cors" })
      );
      await cache.put(url, response);
    })
  );

  await Promise.allSettled(
    CDN_STYLESHEETS.map(async (url) => {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const css = await response.clone().text();
      await cache.put(url, response);

      const fontUrls = new Set();

      for (const match of css.matchAll(
        /url\(\s*["']?([^"')]+)["']?\s*\)/g
      )) {
        const fontUrl = new URL(match[1], url).href;

        if (/\.woff2(\?|#|$)/i.test(fontUrl)) {
          fontUrls.add(fontUrl);
        }
      }

      await Promise.allSettled(
        [...fontUrls].map(async (fontUrl) => {
          const fontResponse = await fetch(fontUrl);

          if (fontResponse.ok) {
            await cache.put(fontUrl, fontResponse);
          }
        })
      );
    })
  );
}

self.addEventListener("message", (event) => {
  if (event.data?.type === "GET_VERSION") {
    event.source.postMessage(CACHE_VERSION);
  }
});

/* =========================================================
   WEB PUSH — reminders
   Payload (JSON) is sent by the heartbeat edge function:
   { title, body, tag, ids, url }
   One push per user per run. tag is always "reminders-<userId>", so the
   next run REPLACES the previous notification (renotify buzzes again).
   ========================================================= */
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }

  // Every notification is labelled as a reminder.
  const title = data.title ? `🔔 Reminder: ${data.title}` : "🔔 Reminder";
  const options = {
    body: data.body || "You have a reminder due.",
    icon: "./assets/icons/app-icon.png",
    badge: "./assets/logo/logo-qr.png",
    tag: data.tag || "reminder",
    renotify: true,
    data: {
      url: data.url || "./index.html?mode=reminders",
      ids: data.ids || [],
    },
    requireInteraction:true,
    vibrate:[200, 100, 200],
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  // Always open the Reminders tab, whatever URL the push payload carried.
  const targetUrl = new URL(
    event.notification.data?.url || "./index.html?mode=reminders",
    self.registration.scope
  );
  targetUrl.searchParams.set("mode", "reminders");
  const target = targetUrl.href;
  const ids = event.notification.data?.ids || [];

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      for (const client of windows) {
        if (client.url.startsWith(self.registration.scope)) {
          try {
            // The page switches to the Reminders tab (or remembers to do so
            // if it is still starting / logging in).
            client.postMessage({ type: "OPEN_REMINDERS", ids });
            await client.focus();
            return;
          } catch (error) {
            // fall through to opening a new window
          }
        }
      }

      await self.clients.openWindow(target);
    })()
  );
});

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Throws (aborting the install) if a core file could not be downloaded.
      await cacheCriticalAssets(cache);

      await Promise.allSettled(
        STATIC_ASSETS.map((asset) =>
          cache.add(asset).catch((error) => {
            console.warn(
              `Service worker failed to cache "${asset}":`,
              error
            );
          })
        )
      );

      await precacheCdn(cache).catch((error) => {
        console.warn(
          "Service worker failed to cache CDN files:",
          error
        );
      });

      // The app cannot log in without supabase-js. If it did not get cached,
      // abort the install so the old working cache is kept and the browser
      // retries the install later.
      if (!(await cache.match(CDN_SCRIPTS[0]))) {
        throw new Error("supabase-js was not cached; aborting install.");
      }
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
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(
        () =>
          new Promise((resolve) =>
            setTimeout(resolve, CLAIM_DELAY_MS)
          )
      )
      .then(() => self.clients.claim())
  );
});

/**
 * CACHE FIRST
 * 1. Check cache.
 * 2. Return cached response when available.
 * 3. Otherwise fetch from network.
 * 4. Cache successful or opaque responses.
 */
function cacheFirst(request) {
  return caches.open(CACHE_NAME).then(async (cache) => {
    const cached = await cache.match(request);

    if (cached) {
      return cached;
    }

    try {
      const response = await fetch(request);

      const isCacheable =
        response &&
        (response.ok || response.type === "opaque");

      if (isCacheable) {
        await cache.put(request, response.clone());
      }

      return response;
    } catch {
      return Response.error();
    }
  });
}

/**
 * PAYMENT PAGE — CACHE FIRST, ONE COPY ONLY
 * Only the page itself is cached. The amount, invoice number, etc. travel in the
 * URL query (payment.html?amount=...), so the cache ignores the query: every visit
 * gets the same cached page, and the page reads its own URL as normal.
 * The copy is stored under the plain "./payment.html" key, so a new amount can
 * never create a new cache entry. It is refreshed when CACHE_VERSION changes.
 */
const PAYMENT_PAGE = "./payment.html";

async function paymentPage(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(PAYMENT_PAGE, { ignoreSearch: true });
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response && response.ok && !response.redirected) {
      await cache.put(PAYMENT_PAGE, response.clone());
    }
    return response;
  } catch {
    return Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  if (
    event.request.headers.get("X-Bypass-SW") === "1"
  ) {
    return;
  }

  const url = new URL(event.request.url);

  // =========================================================
  // PUBLIC PROFILE AVATARS — CACHE FIRST
  // =========================================================
  // Only cache images from the public profile-avatars bucket.
  // Other Supabase requests remain network-only.
  if (
    (url.hostname === "supabase.co" ||
      url.hostname.endsWith(".supabase.co")) &&
    url.pathname.includes(
      "/storage/v1/object/public/profile-avatars/"
    ) &&
    (event.request.destination === "image" ||
      /\.(png|jpe?g|gif|svg|webp|ico)$/i.test(
        url.pathname
      ))
  ) {
    event.respondWith(cacheFirst(event.request));
    return;
  }

  // =========================================================
  // SUPABASE — OTHER REQUESTS NETWORK ONLY
  // =========================================================
  if (
    url.hostname === "supabase.co" ||
    url.hostname.endsWith(".supabase.co")
  ) {
    return;
  }

  // =========================================================
  // CDN SCRIPTS / STYLES / FONTS — CACHE FIRST
  // =========================================================
  if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith(cacheFirst(event.request));
    return;
  }

  // =========================================================
  // MANIFEST.JSON — CACHE FIRST
  // =========================================================
  if (url.pathname.endsWith("manifest.json")) {
    event.respondWith(cacheFirst(event.request));
    return;
  }

  // =========================================================
  // HTML + NAVIGATION + CONFIG — CACHE FIRST
  // =========================================================
  if (
    event.request.mode === "navigate" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith("config.json")
  ) {
    // invoice.html must NEVER be cached: its content is different every time.
    if (
      url.pathname.endsWith("/invoice.html") ||
      url.pathname === "/invoice.html"
    ) {
      event.respondWith(fetch(event.request));
      return;
    }

    // payment.html: only the page is cached (a single copy, see paymentPage()),
    // never one copy per ?amount= value.
    if (
      url.pathname.endsWith("/payment.html") ||
      url.pathname === "/payment.html"
    ) {
      event.respondWith(paymentPage(event.request));
      return;
    }

    event.respondWith(
      (async () => {
        // Navigations such as "/" or "index.html?mode=reminders" never match
        // the cached "./index.html" key exactly, so they used to go to the
        // network first and could hang on a weak connection. Serve the cached
        // app shell right away instead (the page reads its own URL params).
        if (event.request.mode === "navigate") {
          const shellCache = await caches.open(CACHE_NAME);
          const shell =
            (await shellCache.match(event.request, { ignoreSearch: true })) ||
            (await shellCache.match("./index.html"));
          if (shell) return shell;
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

        const cache = await caches.open(CACHE_NAME);

        return (
          (await cache.match("./index.html")) ||
          response
        );
      })
    );

    return;
  }

  // =========================================================
  // JAVASCRIPT + CSS — CACHE FIRST
  // =========================================================
  if (
    url.origin === self.location.origin &&
    (url.pathname.endsWith(".js") ||
      url.pathname.endsWith(".css") ||
      event.request.destination === "script" ||
      event.request.destination === "style")
  ) {
    event.respondWith(cacheFirst(event.request));
    return;
  }

  // =========================================================
  // FONTS — CACHE FIRST (SAME ORIGIN)
  // =========================================================
  if (
    url.origin === self.location.origin &&
    (event.request.destination === "font" ||
      /\.(woff2?|ttf|otf|eot)$/i.test(url.pathname))
  ) {
    event.respondWith(cacheFirst(event.request));
    return;
  }

  // =========================================================
  // IMAGES — CACHE FIRST
  // =========================================================
  if (
    event.request.destination === "image" ||
    /\.(png|jpg|jpeg|gif|svg|webp|ico)$/i.test(
      url.pathname
    )
  ) {
    event.respondWith(cacheFirst(event.request));
    return;
  }

  // =========================================================
  // EVERYTHING ELSE — NETWORK ONLY
  // =========================================================
  event.respondWith(
    fetch(event.request).catch(() => Response.error())
  );
});