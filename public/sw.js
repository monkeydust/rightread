/*
 * rightread service worker.
 *
 * The point is offline reading, so the strategy is deliberately narrow:
 *  - /read/<id> pages   → stale-while-revalidate while the copy is from this
 *                          build; network-first once a deploy has passed it
 *                          (see "Which build is a cached page from?" below).
 *                          Once read, readable offline either way.
 *  - the top of the queue → precached ahead of time, readable before ever opened
 *  - other navigations  → network-first, falling back to cache, then /offline
 *  - static assets      → cache-first
 *  - anything /api/ or auth-related → never cached
 *
 * Article pages are server-rendered per user. Caches are per-device and
 * per-origin, so that is fine here, but SIGN OUT CLEARS THEM (see the message
 * handler at the bottom) — otherwise the next user on the device could read
 * them from cache.
 */

// Bump on any change to styling or markup: cached article HTML references
// hashed CSS/font URLs, and stale HTML pointing at deleted chunks renders
// unstyled. Activation deletes every shell/asset cache not matching this.
const VERSION = "v38";

/*
 * Downloaded articles are versioned SEPARATELY, and this is the whole point.
 *
 * They used to share VERSION, which meant every deploy — every styling tweak —
 * deleted the reader's offline library, because activation drops any cache not
 * matching the current suffix. That is precisely backwards: a CSS change is the
 * cheapest possible reason to throw away the megabyte someone downloaded
 * specifically so they could read it on a plane.
 *
 * Bump this ONLY if what is stored changes shape — a different cache key, a
 * different set of things stored per article. Never for a UI change.
 */
const DATA_VERSION = "d1";
const SHELL_CACHE = `rr-shell-${VERSION}`;
const ARTICLE_CACHE = `rr-articles-${DATA_VERSION}`;
const ASSET_CACHE = `rr-assets-${VERSION}`;

/*
 * Articles pulled down before they are opened, so the queue you can SEE
 * offline is the queue you can READ offline. Kept apart from ARTICLE_CACHE
 * because the two are pruned on completely different rules: this one is
 * synced to mirror the top of the queue exactly, and anything that falls out
 * of the top is dropped, whereas an article you deliberately opened stays
 * until you sign out. Merging them would mean a reorder silently evicting
 * something you had already read.
 */
const PRECACHE = `rr-precache-${DATA_VERSION}`;

const OFFLINE_URL = "/offline";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll([OFFLINE_URL, "/manifest.webmanifest"]))
      .then(() => self.skipWaiting())
  );
});

/*
 * Carry already-downloaded articles across the version split.
 *
 * Without this, the very deploy that stops articles being deleted would delete
 * them one last time: they live under the old VERSION suffix, which no longer
 * matches either live name. Copying them over first means nobody has to
 * re-download a library to gain the fix that stops it being thrown away.
 *
 * A no-op on every subsequent boot, since the old caches are gone by then.
 */
async function adoptLegacyArticleCaches() {
  const keys = await caches.keys();
  const legacy = keys.filter(
    (key) => /^rr-(articles|precache)-/.test(key) && key !== ARTICLE_CACHE && key !== PRECACHE
  );
  for (const key of legacy) {
    try {
      const from = await caches.open(key);
      const to = await caches.open(key.startsWith("rr-articles") ? ARTICLE_CACHE : PRECACHE);
      for (const request of await from.keys()) {
        // Never overwrite something already stored under the new name: a fresh
        // copy beats a carried-over one.
        if (await to.match(request)) continue;
        const response = await from.match(request);
        if (response) await to.put(request, response);
      }
    } catch {
      // A failed migration costs a re-download, not correctness.
    }
  }
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    adoptLegacyArticleCaches()
      .then(() => caches.keys())
      .then((keys) =>
        Promise.all(
          keys
            // Two live suffixes now. A cache is stale only if it matches
            // neither — otherwise a deploy would take the articles with it.
            .filter((key) => !key.endsWith(VERSION) && !key.endsWith(DATA_VERSION))
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
      // After claiming, not before: pages should not wait on this.
      .then(() => healStaleArticles())
  );
});

/*
 * ── Which build is a cached page from? ─────────────────────────────
 *
 * Articles are cached under DATA_VERSION so a deploy does not delete the
 * offline library. But a cached article page is not just text: it is the
 * HTML (or router payload) of the build it was saved under, and it names that
 * build's script chunks. Served after a deploy it runs the previous build's
 * code — or 404s on chunks that no longer exist. In practice that meant every
 * fix shipped to the reader was invisible on any article already opened once:
 * the page came from the cache, and the cache was a fossil.
 *
 * Next writes its build id into every page and payload ("b":"<id>"), and the
 * /offline page precached at install carries the current one. So the worker
 * can tell a cached article from this build (serve it at once, as before)
 * from one saved under an older build (go to the network first, keep the
 * copy only as the offline fallback). The id is also re-learned from any
 * fresh page the worker stores, so it tracks the server even when a deploy
 * did not change this file.
 */
const BUILD_KEY = "/__rr_build";
let knownBuild = null;

function buildIdIn(text) {
  // Escaped inside the HTML's inline script, bare in a flight payload.
  const m = text.match(/\\?"b\\?":\\?"([A-Za-z0-9_-]+)\\?"/);
  return m ? m[1] : null;
}

async function buildIdOf(response) {
  try {
    return buildIdIn(await response.clone().text());
  } catch {
    return null;
  }
}

async function currentBuild() {
  if (knownBuild) return knownBuild;
  try {
    const shell = await caches.open(SHELL_CACHE);
    const stored = await shell.match(BUILD_KEY);
    if (stored) knownBuild = (await stored.text()) || null;
    if (!knownBuild) {
      const offline = await shell.match(OFFLINE_URL);
      if (offline) knownBuild = await buildIdOf(offline);
      if (knownBuild) await shell.put(BUILD_KEY, new Response(knownBuild));
    }
  } catch {
    // Unknown is a safe answer: it means "cannot tell", and cached is served.
  }
  return knownBuild;
}

/** Learns the build from a page the worker just fetched fresh. */
async function noteBuild(response) {
  const id = await buildIdOf(response);
  if (!id || id === knownBuild) return;
  knownBuild = id;
  try {
    const shell = await caches.open(SHELL_CACHE);
    await shell.put(BUILD_KEY, new Response(id));
  } catch {
    // Memory still has it for this worker's lifetime.
  }
}

/** False only when both sides are known and differ. */
async function isCurrentBuild(cached) {
  const [current, own] = await Promise.all([currentBuild(), buildIdOf(cached)]);
  return !current || !own || current === own;
}

/**
 * Re-fetches offline articles saved under an older build, so the library is
 * readable after a deploy rather than a set of pages pointing at chunks that
 * are gone. Runs once per activation, sequentially, capped, and not on a
 * connection the person has marked as metered.
 */
async function healStaleArticles() {
  try {
    if (self.navigator && self.navigator.connection && self.navigator.connection.saveData) return;
    let budget = 40;
    for (const name of [ARTICLE_CACHE, PRECACHE]) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        if (budget <= 0) return;
        const url = new URL(request.url);
        if (!isArticle(url) || url.search) continue; // documents only; the payload follows
        const cached = await cache.match(request);
        if (!cached || (await isCurrentBuild(cached))) continue;
        budget--;
        await precacheOne(cache, url.pathname);
      }
    }
  } catch {
    // Best-effort. A page left stale is served network-first on open anyway.
  }
}

function isArticle(url) {
  return url.pathname.startsWith("/read/");
}

/**
 * Whether this is the client router asking for a flight payload.
 *
 * Tapping an article in the queue does NOT request a document — next/link
 * navigates client-side and fetches `/read/<id>?_rsc=<hash>` instead. That
 * request is not `mode: "navigate"`, so it misses the article handler below
 * entirely and goes straight to the network. Offline that is a dead end, which
 * is why a precached document alone still left a tap on the queue failing.
 */
function isRscRequest(request, url) {
  return request.headers.get("RSC") === "1" || url.searchParams.has("_rsc");
}

/**
 * Cache key for an article's flight payload.
 *
 * The router appends a per-build `_rsc` hash to the URL, so the request URL is
 * useless as a key — it changes on every deploy and would never hit. Normalise
 * to the path, and keep it distinct from the document, which has no query.
 */
function rscKey(url) {
  return `${url.pathname}?__rr_rsc=1`;
}

/*
 * A fetch that is guaranteed to settle.
 *
 * This is the fix for the bug that made the app unusable on a plane. Aeroplane
 * wi-fi associates, so navigator.onLine is true and the browser believes it is
 * online, but nothing routes: the TCP connection is accepted and then
 * black-holed. A bare fetch() in that state neither resolves NOR rejects for
 * the OS timeout, which can run to minutes. Every caller below awaits the
 * network before falling back, so an unsettled fetch means respondWith never
 * settles, the tap produces nothing at all, and the router never gets the
 * failure it needs to try a plain navigation. The cached article sits there,
 * perfectly readable, behind a promise that never comes back.
 *
 * Five seconds is far longer than a working request needs and far shorter than
 * a person will wait before deciding the app is broken.
 */
const NETWORK_TIMEOUT_MS = 5000;

function timedFetch(request) {
  // AbortSignal.timeout would be neater but is not in every browser that runs
  // this worker; a controller plus a timer is available everywhere.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
  return fetch(request, { signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

/**
 * Whether this is the router speculatively warming a link rather than a real
 * navigation.
 *
 * It matters because a prefetch answer is not always the whole page, and it
 * would be stored under the same key precacheOne uses — so a speculative,
 * content-free payload can shadow the complete one downloaded for offline use.
 * Prefetches are served from cache like anything else; they are just never
 * allowed to WRITE.
 */
function isPrefetch(request) {
  return (
    request.headers.get("Next-Router-Prefetch") === "1" ||
    request.headers.get("Purpose") === "prefetch" ||
    request.headers.get("Sec-Purpose") === "prefetch"
  );
}

function isNeverCached(url) {
  return (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/share") ||
    url.pathname.startsWith("/login") ||
    url.pathname.startsWith("/settings") ||
    // A group shelf is other people's links and other people's email
    // addresses, and it changes when they act rather than when you do. Caching
    // it would write their data to this device and then serve a stale shelf
    // offline, where Save cannot work anyway.
    url.pathname.startsWith("/groups")
  );
}

function isStaticAsset(url) {
  return (
    url.pathname.startsWith("/_next/static/") ||
    /\.(?:png|jpg|jpeg|svg|webp|avif|ico|woff2?)$/.test(url.pathname)
  );
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isNeverCached(url)) {
    // Still never stored — these are API calls and other people's data. But a
    // NAVIGATION to one, offline, used to fall through to the browser's own
    // error page, which looks like the app is broken rather than like the
    // network is. Answer with the offline page instead; nothing is written.
    if (request.mode === "navigate") {
      event.respondWith(
        timedFetch(request).catch(() => caches.match(OFFLINE_URL))
      );
    }
    return;
  }

  // The flight payload for an article, i.e. a tap on the queue. Same
  // stale-while-revalidate shape as the document below, keyed on the path.
  if (isArticle(url) && isRscRequest(request, url)) {
    event.respondWith(
      (async () => {
        const key = rscKey(url);
        const articles = await caches.open(ARTICLE_CACHE);
        const precache = await caches.open(PRECACHE);
        const cached = (await articles.match(key)) ?? (await precache.match(key));

        const network = timedFetch(request)
          .then((response) => {
            if (
              response.ok &&
              response.type === "basic" &&
              !response.redirected &&
              !isPrefetch(request)
            ) {
              articles.put(key, response.clone());
              event.waitUntil(noteBuild(response.clone()));
            }
            return response;
          })
          .catch(() => null);

        // A copy from this build is served at once. One from an older build
        // is a fossil: it would run code the server has since replaced, so
        // the network goes first and the copy is only the offline fallback.
        if (cached && (await isCurrentBuild(cached))) {
          event.waitUntil(network);
          return cached;
        }
        if (cached) return (await network) ?? cached;

        // Nothing held and nothing to fetch. A network error is the honest
        // answer, and it is also the useful one: the router responds to a
        // failed flight fetch by falling back to a browser navigation, which
        // the document handler below can still serve from the precache.
        return (await network) ?? Response.error();
      })()
    );
    return;
  }

  /*
   * The flight payload for an ordinary app route — the queue, the archive.
   *
   * These matched nothing at all and fell off the end of this listener, so
   * offline they went straight to the network with no cache and no fallback:
   * tapping "← Queue" from an article, or any tab in the header, did nothing.
   *
   * NETWORK-FIRST, unlike the article branch above, and the difference is the
   * whole point. An extracted article is finished: serving a cached copy
   * instantly and refreshing behind it is exactly right. A queue is not
   * content, it is *state* — its entire job is to show what you just saved —
   * so answering from cache means saving a page and not seeing it, which is
   * precisely what stale-while-revalidate here caused. Cache is the fallback
   * for when there is no network, not the fast path.
   */
  if (isRscRequest(request, url)) {
    event.respondWith(
      (async () => {
        const key = rscKey(url);
        const shell = await caches.open(SHELL_CACHE);

        const fresh = await timedFetch(request).catch(() => null);
        if (fresh?.ok && fresh.type === "basic" && !fresh.redirected) {
          // Kept only so the list is there at all offline; never preferred
          // while a network exists.
          if (!isPrefetch(request)) shell.put(key, fresh.clone());
          event.waitUntil(noteBuild(fresh.clone()));
          return fresh;
        }
        // Anything the server did answer that we would not cache — a redirect
        // to /login, say — is still the truthful reply.
        if (fresh) return fresh;

        const cached = await shell.match(key);
        // A network error tells the router to fall back to a full navigation,
        // which the handler below can still serve from the cache.
        return cached ?? Response.error();
      })()
    );
    return;
  }

  // Article pages: serve cache immediately, refresh in the background.
  if (isArticle(url) && request.mode === "navigate") {
    event.respondWith(
      caches.open(ARTICLE_CACHE).then(async (cache) => {
        // Precache is the fallback, not the preference: an entry in
        // ARTICLE_CACHE was fetched when you actually opened the page, so it
        // is never older than the precached copy.
        const cached =
          (await cache.match(request)) ??
          (await caches.open(PRECACHE).then((p) => p.match(request)));

        const network = timedFetch(request)
          .then((response) => {
            // Don't cache redirects to /login — that would pin a signed-out
            // page in place of the article.
            if (response.ok && response.type === "basic" && !response.redirected) {
              cache.put(request, response.clone());
              event.waitUntil(noteBuild(response.clone()));
            }
            return response;
          })
          .catch(() => null);

        // Same rule as the payload branch: this build's copy at once, an
        // older build's copy only when the network cannot answer.
        if (cached && (await isCurrentBuild(cached))) {
          event.waitUntil(network);
          return cached;
        }
        if (cached) return (await network) ?? cached;
        return (await network) ?? caches.match(OFFLINE_URL);
      })
    );
    return;
  }

  if (isStaticAsset(url)) {
    event.respondWith(
      caches.open(ASSET_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        // Had no catch: offline, the rejection propagated out of respondWith as
        // a hard network error for that subresource, and a missing JS chunk
        // means the served HTML never hydrates and the router never boots.
        const response = await timedFetch(request).catch(() => null);
        if (response?.ok) cache.put(request, response.clone());
        return response ?? Response.error();
      })
    );
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      timedFetch(request)
        .then((response) => {
          if (response.ok && !response.redirected) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
            event.waitUntil(noteBuild(response.clone()));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(request);
          return cached ?? caches.match(OFFLINE_URL);
        })
    );
  }
});

/**
 * Takes the assets a precached page points at.
 *
 * Without this the precache half-works in the worst way: the HTML is there and
 * the article text renders, but the hashed CSS and JS it references were never
 * fetched — because you never opened that page — so it arrives unstyled. A
 * page you have not visited has not pulled its own chunks.
 */
async function cacheReferencedAssets(html) {
  const cache = await caches.open(ASSET_CACHE);
  const paths = new Set(html.match(/\/_next\/static\/[^"'\\\s>]+/g) ?? []);

  await Promise.all(
    [...paths].map(async (path) => {
      if (await cache.match(path)) return;
      try {
        const response = await fetch(path);
        if (response.ok) await cache.put(path, response);
      } catch {
        // Opportunistic — a miss here just means it is fetched on demand later.
      }
    })
  );
}

async function precacheOne(cache, path) {
  try {
    // Same-origin fetch sends the session cookie, so this is the real article
    // rather than a sign-in page.
    const response = await fetch(path);

    // A redirect means the session lapsed and we were sent to /login. Caching
    // that would pin a sign-in page where an article should be — the exact bug
    // the navigation handler guards against above.
    if (!response.ok || response.redirected || response.type !== "basic") return;

    const html = await response.clone().text();
    await cache.put(path, response);
    await cacheReferencedAssets(html);

    // The document only covers a hard navigation — typing the URL, a reload,
    // or opening the PWA straight at it. Tapping the article in the queue goes
    // through the client router, which wants the flight payload instead, so
    // both have to be here or offline works from one direction only.
    const flight = await fetch(path, { headers: { RSC: "1" } });
    if (flight.ok && !flight.redirected && flight.type === "basic") {
      await cache.put(rscKey(new URL(path, self.location.origin)), flight);
    }
  } catch {
    // Offline or the fetch failed. Precaching is best-effort by definition.
  }
}

/**
 * Mirrors the top of the reading queue into the precache.
 *
 * `paths` arrives already in queue order, so this follows a reorder as well as
 * a new save: promote an old article into the top slice and it gets pulled
 * down on the next sync, exactly like a freshly captured one.
 */
async function syncPrecache(paths) {
  const cache = await caches.open(PRECACHE);
  const wanted = new Set(paths);

  // Prune before fetching, so an article pushed out of the top frees its
  // space before its replacement takes any.
  for (const request of await cache.keys()) {
    if (!wanted.has(new URL(request.url).pathname)) await cache.delete(request);
  }

  // Sequential on purpose: this runs in the background while you are reading,
  // and twenty parallel article fetches would compete with the page you are
  // actually looking at.
  for (const path of paths) {
    // Both forms have to be present to skip. Checking only the document would
    // permanently strand anything cached before the flight payload was stored
    // alongside it.
    const url = new URL(path, self.location.origin);
    const held = (await cache.match(path)) && (await cache.match(rscKey(url)));
    if (held) continue;
    await precacheOne(cache, path);
  }
}

self.addEventListener("message", (event) => {
  /** The app posts this on sign-out so cached articles don't outlive the session. */
  if (event.data?.type === "CLEAR_CACHES") {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
    );
    return;
  }

  if (event.data?.type === "PRECACHE_ARTICLES") {
    const paths = Array.isArray(event.data.paths) ? event.data.paths : [];
    // Only ever our own article URLs — a message handler is reachable from any
    // script on the page, and this one causes network fetches.
    const safe = paths.filter((p) => typeof p === "string" && /^\/read\/[\w-]+$/.test(p));
    event.waitUntil(syncPrecache(safe));
    return;
  }

  /*
   * The page tells us an article has changed on the server.
   *
   * Articles are cache-first because an extracted page is finished — until
   * the reader presses Summarise, which re-fetches the thread and adds a
   * summary to the page itself. Without this, the refresh after that press
   * was answered from the cache with the page as it was, and the router was
   * handed a payload cached from a *navigation* in reply to a *refresh*,
   * which it could not reconcile: the summary appeared only after the app was
   * restarted, and "← Queue" stopped working until then.
   *
   * Drops both stored forms (document and flight payload) from both caches,
   * then acks on the reply port so the page can reload knowing the next
   * request will reach the network. The page never waits on the ack for long
   * — a worker that has gone away must not hold the reload hostage.
   */
  if (event.data?.type === "INVALIDATE_ARTICLE") {
    const path = event.data.path;
    const port = event.ports && event.ports[0];
    if (typeof path !== "string" || !/^\/read\/[\w-]+$/.test(path)) {
      if (port) port.postMessage({ ok: false });
      return;
    }
    const url = new URL(path, self.location.origin);
    const work = Promise.all(
      [ARTICLE_CACHE, PRECACHE].map(async (name) => {
        const cache = await caches.open(name);
        await cache.delete(path);
        await cache.delete(rscKey(url));
      })
    )
      .catch(() => {})
      .then(() => {
        if (port) port.postMessage({ ok: true });
      });
    event.waitUntil(work);
  }
});

/*
 * ── Notifications ────────────────────────────────────────────────
 *
 * Web Push. The server (src/lib/notify) sends a small encrypted JSON message:
 *   { v: 1, type, title, body, path, tag, ref? }
 * `ref`, when present, is handed back to the server if the notification is
 * tapped (POST /api/push/tapped), so that a tap can be counted. It names a
 * record on the server; it is not an address and holds nothing readable.
 * Nothing here touches a cache, and the fetch rules above are unchanged.
 *
 * Chrome requires every push to end in a visible notification, and withdraws
 * the subscription from an origin that keeps failing to show one. So a push
 * whose payload is missing, unreadable or of a version this worker does not
 * know still shows a plain notification that opens the queue.
 */
const FALLBACK_NOTICE = { title: "rightread", body: "Something new on rightread", path: "/", tag: "rightread" };

/** Only ever a path inside this app: a notification must not open another site. */
function noticePath(value) {
  return typeof value === "string" && /^\/(?!\/)[\w\-./?=&%]*$/.test(value) ? value : "/";
}

function readNotice(event) {
  try {
    const data = event.data ? event.data.json() : null;
    if (!data || data.v !== 1 || typeof data.title !== "string" || !data.title) {
      return FALLBACK_NOTICE;
    }
    return {
      title: data.title.slice(0, 80),
      body: typeof data.body === "string" ? data.body.slice(0, 300) : "",
      path: noticePath(data.path),
      tag: typeof data.tag === "string" && data.tag ? data.tag.slice(0, 64) : "rightread",
      ref: typeof data.ref === "string" && /^[\w-]{1,64}$/.test(data.ref) ? data.ref : null,
    };
  } catch {
    return FALLBACK_NOTICE;
  }
}

self.addEventListener("push", (event) => {
  const notice = readNotice(event);
  event.waitUntil(
    self.registration.showNotification(notice.title, {
      body: notice.body,
      icon: "/icon-192.png",
      // The status-bar mark. Android draws only its alpha channel, so it has
      // to be a shape on transparent; the app icon there shows as a square.
      badge: "/badge-96.png",
      // Same tag replaces the earlier notification (a link shared twice);
      // renotify makes the replacement audible like any other.
      tag: notice.tag,
      renotify: true,
      data: { path: notice.path, ref: notice.ref || null },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = noticePath(event.notification.data && event.notification.data.path);
  const target = new URL(path, self.location.origin).href;
  const ref = event.notification.data && event.notification.data.ref;

  // Say that it was tapped, if it asked to be told. Its own waitUntil, so the
  // window below never waits for it; timedFetch, so it gives up by itself.
  if (typeof ref === "string" && ref) {
    event.waitUntil(
      timedFetch(
        new Request("/api/push/tapped", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ref }),
        })
      ).catch(() => {})
    );
  }

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      // Prefer a window that is already there: the installed app, if open.
      const existing = windows.find((c) => new URL(c.url).origin === self.location.origin);
      if (existing) {
        await existing.focus().catch(() => {});
        if (existing.url !== target && "navigate" in existing) {
          // navigate() rejects for a window this worker does not control yet.
          const moved = await existing.navigate(target).catch(() => null);
          if (moved) return;
        } else {
          return;
        }
      }
      // An in-scope URL opens in the installed PWA when there is one.
      await self.clients.openWindow(target);
    })()
  );
});
