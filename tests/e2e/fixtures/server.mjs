/**
 * The whole outside world, as far as the app under test can tell.
 *
 * One process, answering on port 80 (http) and 443 (https, with a certificate
 * `run.sh` makes for this run). It is reached under several names on the
 * test's own Docker network, and behaves by the name it was called:
 *
 *   news.e2e.test           pages to save. Each path has a mode (below).
 *                           /pictures/… is an article with pictures in the
 *                           shapes that used to be lost, and /img/… the
 *                           pictures themselves.
 *   forum.e2e.test          a forum behind a bot wall: every request gets a
 *                           Cloudflare-style 403.
 *   api.fetch.tinyfish.ai   a fake of TinyFish's Fetch API, answering in the
 *                           shape recorded from the real one on 2026-11-13.
 *   openrouter.ai           always 503, so classification and embeddings
 *                           fail soft exactly as they would with a bad key.
 *   control.e2e.test        the tests' own handle: set a page's mode, release
 *                           a held page, read what was requested.
 *
 * Every poster, post and article here is invented.
 *
 * No dependencies: node's own http, https and fs.
 */

import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import { readFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";

const TINYFISH_HOST = "api.fetch.tinyfish.ai";
const THREAD_PAGES = 3;

/**
 * Modes a page on news.e2e.test can be in:
 *   ok     the article
 *   error  HTTP 500
 *   wall   a Cloudflare-style 403
 *   hold   say nothing until released (then the article)
 * The default comes from the first path segment, so a test picks the starting
 * behaviour by the URL it saves and changes it later through the control host.
 */
const DEFAULT_MODE = { articles: "ok", flaky: "error", slow: "hold", walled: "wall", pictures: "pictures" };
const modes = new Map();
const held = new Map(); // path -> [() => void]
const hits = []; // { host, method, path, apiKey?, urls? }

function modeOf(path) {
  return modes.get(path) ?? DEFAULT_MODE[path.split("/")[1]] ?? "missing";
}

function titleOf(path) {
  const slug = path.split("/").filter(Boolean).pop() ?? "untitled";
  const words = slug.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Long enough, and article-shaped enough, for Readability to take it whole. */
function articleHtml(path) {
  const title = titleOf(path);
  const marker = `Marker sentence for ${path}.`;
  const paragraphs = [
    marker,
    "The harbour at Low Fennick empties twice a day, and for an hour the boats sit on the mud like dropped toys. Children walk out between them to look for crabs, and the harbour master rings a bell when the water turns.",
    "Nobody in the village agrees on when the bell was first hung. The oldest account is a line in a ledger, written by a clerk who was mostly interested in the price of rope, and it says only that the bell was paid for in herring.",
    "What everybody does agree on is the sound. It carries across the flats further than a voice, and it has brought in more than one walker who had stopped to watch the birds and forgotten the sea behind them.",
    "The tide table pinned to the lifeboat station door is printed a year ahead. It is right to the minute in calm weather, and the crew will tell you that it has never once been right in a gale.",
    "In the spring the channel moves. A sandbank that sat to the north of the marker posts all winter is found one morning to the south of them, and the first boat out takes the long way round until somebody has walked it at low water.",
    "This is an invented place, written for a test. If you are reading it in the reader view of the app, the extraction worked.",
  ];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title} | The Fennick Gazette</title>
<meta property="og:site_name" content="The Fennick Gazette">
<meta name="author" content="Rowan Ashdown">
</head>
<body>
<header><nav><a href="/">Home</a> <a href="/articles/">Articles</a></nav></header>
<main>
<article>
<h1>${title}</h1>
<p class="byline">By Rowan Ashdown</p>
${paragraphs.map((p) => `<p>${p}</p>`).join("\n")}
</article>
</main>
<footer><p>The Fennick Gazette is not a real newspaper.</p></footer>
</body>
</html>`;
}

function wall(res) {
  res.writeHead(403, {
    "content-type": "text/html; charset=utf-8",
    "cf-mitigated": "challenge",
    server: "cloudflare",
  });
  res.end(
    "<!doctype html><html><head><title>Just a moment...</title></head>" +
      '<body><div id="cf-error-details">Performing security verification</div></body></html>'
  );
}

function sendArticle(res, path) {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(articleHtml(path));
}

// ── Pictures ─────────────────────────────────────────────────────────

/** A real PNG of one flat colour, so the browser has something to decode. */
function png(width, height, [r, g, b]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits a channel, RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([r, g, b]))]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * /img/<anything>.png on news.e2e.test. The name decides the behaviour:
 *   …missing…          404
 *   …no-referrer…      403 if the request names the page it came from, the way
 *                      a site that refuses hotlinking does
 *   anything else      a picture, 320 wide if the name says 640 and so on
 */
function image(req, res, path) {
  if (path.includes("missing")) {
    res.writeHead(404, { "content-type": "text/plain" });
    return void res.end("fixture: no such picture");
  }
  if (path.includes("no-referrer") && req.headers.referer) {
    res.writeHead(403, { "content-type": "text/plain" });
    return void res.end("fixture: this picture refuses to be shown on other sites");
  }
  const width = Number(path.match(/fit-(\d+)/)?.[1] ?? 600);
  const colour = path.includes("hero") ? [38, 84, 124] : path.includes("avatar") ? [200, 60, 60] : [120, 150, 110];
  res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
  res.end(png(Math.round(width / 10), Math.round(width / 16), colour));
}

/**
 * An article whose pictures are in the shapes real sites use and the reader
 * used to lose (see src/lib/article-images.ts): a hero in the page header, a
 * <picture> whose <img> has no src, a figure's image inside a <button>, a
 * figure in a wrapper whose class says "media" (Readability deletes those),
 * a figure whose picture refuses any request that carries a referrer (a site
 * with hotlink protection), and an author avatar that is not a picture of
 * anything.
 *
 * A path containing "broken-hero" names an og:image that does not exist.
 */
function pictureArticleHtml(path) {
  const title = titleOf(path);
  const hero = path.includes("broken-hero") ? "/img/hero-missing.png" : "/img/hero-no-referrer.png";
  const p = [
    `Marker sentence for ${path}.`,
    "The tide mill at Low Fennick ground its last sack of barley in the year the railway came, and stood empty for most of the century that followed.",
    "It works by holding the sea. A pond behind the building fills through a gate as the tide rises, the gate swings shut under the weight of the water when it turns, and the miller lets the pond out through the wheel.",
    "That gives about five hours of milling in every twelve, at times of day that move on by fifty minutes with each tide, so a tide miller kept the hours of a fisherman and not those of a farmer.",
    "The restoration began with the pond wall, which had been breached in three places, and took eleven summers because the work could only be done at low water on spring tides.",
    "The wheel is new oak on the old iron shaft. The stones are the original French burrs, dressed by a millwright who had never cut a tide mill's stones before and has since cut four.",
    "Everything in this account is invented for a test, including the mill, the village and the millwright.",
  ].map((text) => `<p>${text}</p>`);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title} | The Fennick Gazette</title>
<meta property="og:site_name" content="The Fennick Gazette">
<meta property="og:image" content="${hero}">
</head>
<body>
<header><nav><a href="/">Home</a></nav>
<div class="hero"><img src="${hero}" alt="The mill from the saltings"></div>
</header>
<main>
<article>
<h1>${title}</h1>
<p class="byline"><img src="/img/avatar-rowan.png" width="32" height="32" alt="Rowan Ashdown"> By Rowan Ashdown</p>
${p.slice(0, 3).join("\n")}
<figure><picture>
<source type="image/webp" srcset="/img/webp/fit-640/pond-wall.png 640w, /img/webp/fit-1400/pond-wall.png 1400w">
<source srcset="/img/fit-640/pond-wall.png 640w, /img/fit-1400/pond-wall.png 1400w, /img/fit-2800/pond-wall.png 2800w">
<img alt="The pond wall" width="700" height="394" role="presentation">
</picture><figcaption>The pond wall after the second summer.</figcaption></figure>
${p.slice(3, 5).join("\n")}
<figure><button type="button" class="lightbox"><img src="/img/new-wheel.png" alt="The new wheel"></button><figcaption>New oak on the old shaft.</figcaption></figure>
<div class="gz_media-column" data-type="image"><figure class="gz_imageWithCaption"><img src="/img/fit-2880/milling-hours.png" srcset="/img/fit-720/milling-hours.png 720w, /img/fit-1440/milling-hours.png 1440w, /img/fit-2880/milling-hours.png 2880w" alt="Milling hours"><figcaption>Five hours of milling in every twelve.</figcaption></figure></div>
${p.slice(5, 6).join("\n")}
<figure><img src="/img/fit-900/burr-stones-no-referrer.png" alt="The burr stones"><figcaption>The French burrs, newly dressed.</figcaption></figure>
${p.slice(6).join("\n")}
</article>
</main>
<footer><p>The Fennick Gazette is not a real newspaper.</p></footer>
</body>
</html>`;
}

function news(req, res, path) {
  if (path.startsWith("/img/")) return image(req, res, path);
  const mode = modeOf(path);
  if (mode === "ok") return sendArticle(res, path);
  if (mode === "pictures") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return void res.end(pictureArticleHtml(path));
  }
  if (mode === "wall") return wall(res);
  if (mode === "error") {
    res.writeHead(500, { "content-type": "text/plain" });
    return void res.end("fixture: this page is set to fail");
  }
  if (mode === "hold") {
    const waiting = held.get(path) ?? [];
    waiting.push(() => sendArticle(res, path));
    held.set(path, waiting);
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("fixture: no such page");
}

// ── The forum, as the fake TinyFish reports it ───────────────────────

const POSTERS = ["HeronOnTheWeir", "SaltmarshSue", "TwoKettles", "MrsBarnacle", "QuietTuesday", "LowTideLen"];

function threadPosts(slug, page) {
  const posts = [];
  for (let i = 0; i < 4; i++) {
    const n = (page - 1) * 4 + i + 1;
    const poster = POSTERS[(n - 1) % POSTERS.length];
    posts.push(
      `<div class="post"><p>${poster} · ${10 + n}/11/2026 09:${String(n).padStart(2, "0")}</p>` +
        `<p>Reply ${n} of the ${slug} thread, on page ${page}. ${
          n === 1
            ? "Does anyone else find the harbour bell is rung later every year? We nearly got cut off on the flats on Sunday."
            : "I walked out past the second marker post and the water was already in the channel behind me, so I would not trust the printed table in this wind."
        }</p></div>`
    );
  }
  return posts.join("\n");
}

function threadPage(threadUrl, page) {
  const base = new URL(threadUrl);
  base.search = "";
  const slug = base.pathname.split("/").filter(Boolean).pop();
  const pageUrl = (n) => (n === 1 ? base.toString() : `${base}?page=${n}`);
  const links = [
    `${base.origin}/`,
    `${base.origin}/login`,
    ...Array.from({ length: THREAD_PAGES }, (_, i) => pageUrl(i + 1)),
    `${base.origin}/thread/another-thread`,
  ];
  return {
    url: pageUrl(page),
    final_url: pageUrl(page),
    title: `Is the harbour bell late this year? | Fennick Forum`,
    description: "A thread on the Fennick Forum.",
    language: "en",
    text:
      `<h1>Is the harbour bell late this year?</h1>\n` +
      `<nav><a href="/login">Log in</a></nav>\n` +
      threadPosts(slug, page),
    author: null,
    published_date: "2026-11-11T09:01:00Z",
    links,
    latency_ms: 812,
    format: "html",
    page_metadata: {
      og: { site_name: "Fennick Forum" },
      other: { "page-number": String(page), "page-total": String(THREAD_PAGES) },
    },
  };
}

function tinyfish(req, res, body) {
  const json = (status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (!req.headers["x-api-key"]) return json(401, { error: "missing_api_key" });

  let urls;
  try {
    urls = JSON.parse(body).urls;
  } catch {
    return json(400, { error: "bad_json" });
  }
  hits[hits.length - 1].urls = urls;
  const asked = Array.isArray(urls) && typeof urls[0] === "string" ? urls[0] : "";

  let target;
  try {
    target = new URL(asked);
  } catch {
    return json(200, { results: [], errors: [{ url: asked, error: "invalid_url" }] });
  }

  // The fake only knows the forum. Anything else is a URL the app should
  // never have sent, and is answered as a failure the tests will notice.
  if (target.hostname !== "forum.e2e.test" || !target.pathname.startsWith("/thread/")) {
    return json(200, { results: [], errors: [{ url: asked, error: "not_a_fixture" }] });
  }
  if (target.pathname === "/thread/refused") {
    return json(200, { results: [], errors: [{ url: asked, error: "bot_blocked", status: 403 }] });
  }

  const page = Number.parseInt(target.searchParams.get("page") ?? "1", 10) || 1;
  if (page < 1 || page > THREAD_PAGES) {
    return json(200, { results: [], errors: [{ url: asked, error: "not_found", status: 404 }] });
  }
  return json(200, { results: [threadPage(asked, page)], errors: [] });
}

// ── The tests' handle ────────────────────────────────────────────────

function control(req, res, path, body) {
  const json = (status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  let data = {};
  try {
    data = body ? JSON.parse(body) : {};
  } catch {
    return json(400, { error: "bad json" });
  }

  if (path === "/health") return json(200, { ok: true });
  if (path === "/hits") return json(200, { hits });
  if (path === "/mode" && req.method === "POST") {
    modes.set(data.path, data.mode);
    return json(200, { ok: true });
  }
  if (path === "/release" && req.method === "POST") {
    // From now on the page answers at once, and anyone waiting gets it.
    modes.set(data.path, "ok");
    const waiting = held.get(data.path) ?? [];
    held.delete(data.path);
    for (const send of waiting) send();
    return json(200, { ok: true, released: waiting.length });
  }
  return json(404, { error: "no such control" });
}

// ── One handler for both ports ───────────────────────────────────────

function handle(req, res) {
  const host = (req.headers.host ?? "").split(":")[0].toLowerCase();
  const url = new URL(req.url ?? "/", "http://placeholder");
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (host !== "control.e2e.test") {
      hits.push({
        host,
        method: req.method,
        path: url.pathname + url.search,
        apiKey: Boolean(req.headers["x-api-key"]) || undefined,
        referer: req.headers.referer || undefined,
      });
    }
    try {
      if (host === "control.e2e.test") return control(req, res, url.pathname, body);
      if (host === TINYFISH_HOST) return tinyfish(req, res, body);
      if (host === "openrouter.ai") {
        res.writeHead(503, { "content-type": "application/json" });
        return void res.end('{"error":{"message":"fixture: OpenRouter is not available in tests"}}');
      }
      if (host === "forum.e2e.test") return wall(res);
      if (host === "news.e2e.test") return news(req, res, url.pathname);
      res.writeHead(421, { "content-type": "text/plain" });
      res.end(`fixture: unknown host ${host}`);
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`fixture error: ${err instanceof Error ? err.message : err}`);
    }
  });
}

createHttp(handle).listen(80, () => console.log("fixtures: http on 80"));
createHttps(
  { key: readFileSync(process.env.E2E_TLS_KEY), cert: readFileSync(process.env.E2E_TLS_CERT) },
  handle
).listen(443, () => console.log("fixtures: https on 443"));
