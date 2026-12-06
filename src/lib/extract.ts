import { JSDOM, VirtualConsole } from "jsdom";
import { Readability, isProbablyReaderable } from "@mozilla/readability";
import { sanitizeArticleHtml } from "./sanitize";
import { tidyArticleHtml } from "./tidy";
import { prepareImages } from "./article-images";

export type Extracted = {
  title: string;
  siteName: string | null;
  byline: string | null;
  excerpt: string | null;
  leadImage: string | null;
  contentHtml: string;
  textContent: string;
  wordCount: number;
  resolvedUrl: string;
};

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 rightread/0.1";

const FETCH_TIMEOUT_MS = 20_000;

/**
 * Default ceiling, sized for an article page. Callers can raise it: a
 * full-content Atom feed carries every post a site has ever published and is
 * legitimately far larger than any single page — danluu.com's is several times
 * this, which silently made the site impossible to add as a source.
 */
const MAX_BYTES = 8 * 1024 * 1024;

/**
 * Finds a client-side redirect in a 200 response.
 *
 * Plenty of sites (GitHub Pages in particular) answer 200 with a page whose
 * only job is to bounce the browser elsewhere, so following HTTP 3xx alone
 * leaves you extracting a stub that says "Redirect". We honour <meta refresh>
 * with a short delay, and the very common `location.replace("…")` one-liner —
 * matched as text, since we never execute page scripts.
 */
function findClientRedirect(html: string, baseUrl: string): string | null {
  const head = html.slice(0, 4000);

  const meta = head.match(
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["']?\s*(\d+)\s*;\s*url=([^"'>\s]+)/i
  );
  if (meta && Number(meta[1]) <= 5) {
    try {
      return new URL(meta[2], baseUrl).toString();
    } catch {
      return null;
    }
  }

  const script = head.match(
    /(?:location\.replace|location\.href\s*=|location\.assign)\s*\(?\s*["'](https?:\/\/[^"']+)["']/i
  );
  if (script) {
    try {
      return new URL(script[1], baseUrl).toString();
    } catch {
      return null;
    }
  }

  return null;
}

/** Hosts that resolve to the machine itself or the local network. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (h === "metadata.google.internal") return true;

  // IPv6 arrives bracketed from URL.hostname. The WHATWG parser already folds
  // decimal / octal / hex / shorthand IPv4 back to dotted form, so those need
  // no special case here — but it leaves IPv6 literals alone, and three of
  // those reach private space. The dangerous one is ::ffff:127.0.0.1, an
  // IPv4-mapped loopback that hits 127.0.0.1 on any dual-stack host; the guard
  // used to wave it through.
  if (h.startsWith("[") && h.endsWith("]")) {
    const v6 = h.slice(1, -1);
    if (v6 === "::1" || v6 === "::") return true; // loopback / unspecified
    if (v6.startsWith("fe80")) return true; // link-local
    if (/^f[cd][0-9a-f]{0,2}:/.test(v6) || v6 === "fc00" || v6.startsWith("fc") || v6.startsWith("fd"))
      return true; // unique local, fc00::/7
    // IPv4-mapped/compatible written with a trailing dotted quad.
    const dotted = v6.match(/(?:^|:)(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return isPrivateHost(dotted[1]);
    // The same mapped address folded to pure hex, e.g. ::ffff:7f00:1.
    const hex = v6.match(/^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/);
    if (hex) {
      const octet = (parseInt(hex[1], 16) >> 8) & 0xff;
      // Conservative: refuse the mapped ranges we block in IPv4.
      if ([0, 10, 127, 169, 172, 192].includes(octet)) return true;
    }
    return false;
  }

  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a >= 224) return true;
  }
  return false;
}

/**
 * The site answered, and the answer was "not you".
 *
 * A bot wall is a different failure from a missing page or a dead server: the
 * page exists and a person can read it, but this machine never will, so a
 * retry is pointless and the useful next step is a different way in (the paste
 * path, or the fetch fallback in `lib/fetch-fallback/`). It gets its own error
 * class so callers can tell it apart without parsing a message, and a message
 * starting "Blocked:" so the stored `extractError` says what happened.
 */
export class BlockedError extends Error {
  readonly status: number;
  readonly host: string;

  constructor(host: string, status: number) {
    super(`Blocked: ${host} refuses requests from this server (HTTP ${status})`);
    this.name = "BlockedError";
    this.status = status;
    this.host = host;
  }
}

/** The statuses a bot wall answers with. Anything else is an ordinary failure. */
const BLOCK_STATUSES = new Set([403, 429, 503]);

/**
 * Phrases from Cloudflare's block and challenge pages. Matched against the
 * start of the body, lowercased. Deliberately narrow: a plain 403 from an
 * origin that simply forbids the path must stay a plain "Fetch failed".
 */
const BLOCK_BODY_MARKERS = [
  "sorry, you have been blocked",
  "attention required! | cloudflare",
  "just a moment...",
  "cf-error-details",
  "/cdn-cgi/challenge-platform/",
  "performing security verification",
];

/**
 * Whether a non-OK response is a bot wall rather than an ordinary error.
 *
 * `cf-mitigated` is the header Cloudflare sets on a challenge and is decisive
 * on its own. Otherwise the body has to say so: `server: cloudflare` alone
 * proves nothing, since Cloudflare fronts a large share of the web and relays
 * its origins' honest 403s and 503s under the same header.
 */
export function looksBlocked(
  status: number,
  headers: { get(name: string): string | null },
  bodyStart: string
): boolean {
  if (!BLOCK_STATUSES.has(status)) return false;
  if (headers.get("cf-mitigated")) return true;
  const body = bodyStart.slice(0, 20_000).toLowerCase();
  return BLOCK_BODY_MARKERS.some((marker) => body.includes(marker));
}

export type SafeFetchOptions = {
  /**
   * Content types this caller can actually use; anything else throws rather
   * than being handed to a parser that expects something different.
   */
  contentTypes: RegExp;
  /** The Accept header to send. */
  accept: string;
  /**
   * Follow <meta refresh> / location.replace bounces inside 200 responses.
   * Only meaningful for HTML — a feed is never a client-side redirect page.
   */
  followClientRedirects?: boolean;
  /** Overrides the default size ceiling. Still bounded — never unlimited. */
  maxBytes?: number;
};

/**
 * Fetches a user-supplied URL server-side, safely.
 *
 * Every fetch of a URL the user (or a feed the user subscribed to) provided is
 * an SSRF surface: we re-check the host on every redirect hop rather than
 * trusting the original, and refuse anything resolving to a private range.
 * This is the single hardened front door — article extraction and feed
 * fetching both come through here so the protections cannot drift apart.
 */
/**
 * The same path with its trailing slash flipped, or null when there is nothing
 * to flip (the site root, where "/" is not optional).
 */
export function slashVariant(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.pathname === "/") return null;
    u.pathname = u.pathname.endsWith("/")
      ? u.pathname.slice(0, -1)
      : `${u.pathname}/`;
    return u.toString();
  } catch {
    return null;
  }
}

/** How much of a 403/429/503 body is read to decide whether it is a bot wall. */
const BLOCK_SNIFF_BYTES = 64 * 1024;

/**
 * Reads a response body, stopping once more than `limit` bytes have arrived.
 *
 * `exceeded` is true when the body was longer than the limit; `bytes` then
 * holds what was read up to the point of stopping (at most one chunk past the
 * limit), and the rest of the stream is cancelled, never buffered. A body
 * within the limit comes back whole, exactly as `arrayBuffer()` would give it.
 */
async function readCapped(
  res: Response,
  limit: number
): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  // No stream to meter (an empty body). Nothing to cap.
  if (!res.body) return { bytes: new Uint8Array(await res.arrayBuffer()), exceeded: false };

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total > limit) {
        exceeded = true;
        break;
      }
    }
  } finally {
    // Tells the server we are done and releases the connection. Harmless
    // after a complete read; essential after an early stop.
    await reader.cancel().catch(() => {});
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded };
}

export async function safeFetch(
  url: string,
  opts: SafeFetchOptions
): Promise<{ body: string; finalUrl: string }> {
  let current = url;
  let triedSlashVariant = false;

  for (let hop = 0; hop < 5; hop++) {
    const parsed = new URL(current);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Only http and https URLs can be fetched");
    }
    if (isPrivateHost(parsed.hostname)) {
      throw new Error("Refusing to fetch a private or local address");
    }

    const res = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        "User-Agent": USER_AGENT,
        Accept: opts.accept,
        "Accept-Language": "en-GB,en;q=0.9",
      },
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`Redirect with no Location (${res.status})`);
      current = new URL(location, current).toString();
      continue;
    }

    /*
     * A 404 is worth one second look with the trailing slash flipped.
     *
     * Directory-style static hosts answer only one of `/post` and `/post/` and
     * 404 the other rather than redirecting, so a link that works in a browser
     * can 404 here purely because of which form we were handed. Trying the
     * other one costs a single request on a page that has already failed.
     *
     * Because `current` is what gets returned as `finalUrl`, a success here
     * also records the working address as the item's resolvedUrl — which is
     * what the reader offers as "Original ↗", so the outbound link is corrected
     * as a side effect rather than needing its own repair.
     */
    if (res.status === 404 && !triedSlashVariant) {
      const variant = slashVariant(current);
      if (variant) {
        triedSlashVariant = true;
        current = variant;
        continue;
      }
    }

    if (!res.ok) {
      // Only the three statuses a bot wall uses are worth reading a body for.
      if (BLOCK_STATUSES.has(res.status)) {
        // Capped: a server can answer 403 and then stream for ever, and the
        // timeout alone only stops that after everything sent has been
        // buffered. The markers are in the first few KB of a wall page.
        const bodyStart = await readCapped(res, BLOCK_SNIFF_BYTES)
          .then((r) => new TextDecoder("utf-8").decode(r.bytes))
          .catch(() => "");
        if (looksBlocked(res.status, res.headers, bodyStart)) {
          throw new BlockedError(parsed.hostname, res.status);
        }
      }
      throw new Error(`Fetch failed: HTTP ${res.status}`);
    }

    const type = res.headers.get("content-type") ?? "";
    if (!opts.contentTypes.test(type)) {
      throw new Error(`Unexpected content type (${type.split(";")[0] || "unknown type"})`);
    }

    const limit = opts.maxBytes ?? MAX_BYTES;
    const tooBig = (n: number) =>
      new Error(`Too large: ${Math.round(n / 1024 / 1024)}MB, limit ${Math.round(limit / 1024 / 1024)}MB`);

    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > limit) throw tooBig(declared);

    // content-length is optional and unverified, so the limit is enforced on
    // the bytes as they arrive: the read stops one byte past it rather than
    // buffering whatever the server chooses to send and measuring afterwards.
    const read = await readCapped(res, limit);
    if (read.exceeded) throw tooBig(read.bytes.byteLength);

    const body = new TextDecoder("utf-8").decode(read.bytes);

    // A 200 that is really a redirect. Re-enters the loop so the destination
    // gets the same private-address check as any other hop.
    if (opts.followClientRedirects) {
      const bounce = findClientRedirect(body, current);
      if (bounce && bounce !== current) {
        current = bounce;
        continue;
      }
    }

    return { body, finalUrl: current };
  }

  throw new Error("Too many redirects");
}

/** Fetches a page for article extraction. */
async function fetchArticle(url: string): Promise<{ html: string; finalUrl: string }> {
  const { body, finalUrl } = await safeFetch(url, {
    contentTypes: /text\/html|application\/xhtml/i,
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    followClientRedirects: true,
  });
  return { html: body, finalUrl };
}

function firstImage(doc: Document, baseUrl: string): string | null {
  const meta =
    doc.querySelector('meta[property="og:image"]')?.getAttribute("content") ??
    doc.querySelector('meta[name="twitter:image"]')?.getAttribute("content");
  const candidate = meta ?? doc.querySelector("article img")?.getAttribute("src");
  if (!candidate) return null;
  try {
    const resolved = new URL(candidate, baseUrl);
    // The reader draws this as an <img src>, so only a plain web address will
    // do (the fetch fallback's `safeImageUrl` applies the same rule).
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

/**
 * Fetches a URL and reduces it to clean, self-contained reader HTML.
 * Throws with a human-readable message when the page can't be turned into an
 * article — the caller stores that on the item as extractError.
 */
export async function extractArticle(url: string): Promise<Extracted> {
  const { html, finalUrl } = await fetchArticle(url);
  return extractFromHtml(html, finalUrl);
}

/**
 * Turns already-obtained HTML into clean reader content — the whole pipeline
 * after the fetch, so a fetch and a paste share one code path and one set of
 * guarantees.
 *
 * This is what makes the browser-sourced route safe: HTML pasted from the
 * user's own browser is arbitrary web content, exactly like HTML the server
 * fetched, and it passes through the identical sanitize gate (sanitizeArticleHtml)
 * before it is ever stored or rendered. The trust boundary does not move.
 *
 * `sourceUrl` is the page the HTML came from, used to resolve relative links
 * and as the base for og: lookups. For a paste it is the original article URL,
 * not the archive wrapper.
 */
export function extractFromHtml(html: string, sourceUrl: string): Extracted {
  const finalUrl = sourceUrl;

  // Remove <style> blocks before jsdom ever sees them.
  //
  // jsdom's CSS engine throws on some real-world stylesheets — a modern page's
  // `border: var(--border-width, 1px)` and the like have crashed extraction
  // deep inside cssstyle with "Cannot create property 'border-width' on
  // string". We discard all page CSS anyway: Readability works on structure and
  // text, and the sanitizer strips styles. So the stylesheet is pure liability,
  // and removing it is provably lossless — verified byte-identical extraction
  // with and without. Only literal <style> elements match; escaped `&lt;style&gt;`
  // in a code sample does not, so article text is never touched.
  const cleaned = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  // jsdom logs every CSS parse error on a real-world page otherwise.
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", () => {});

  let dom: JSDOM;
  try {
    dom = new JSDOM(cleaned, { url: finalUrl, virtualConsole });
  } catch (err) {
    // A page whose markup jsdom cannot parse at all. Better a clean, storable
    // message than an opaque internal stack surfaced to the user as its error.
    throw new Error(
      `This page's markup couldn't be parsed (${
        err instanceof Error ? err.message.slice(0, 80) : "unknown"
      })`
    );
  }
  const doc = dom.window.document;

  const siteName =
    doc.querySelector('meta[property="og:site_name"]')?.getAttribute("content") ??
    null;
  // Before Readability, which deletes an <img> that has no src of its own and
  // any <button> with what is inside it; and before the lead image is read, so
  // its fallback (the first image in the article) is a real picture rather
  // than an avatar. See lib/article-images.ts.
  prepareImages(doc, finalUrl);
  const leadImage = firstImage(doc, finalUrl);

  const readerable = isProbablyReaderable(doc);
  // Readability mutates the document, so clone before parsing. Guarded because
  // it too can throw from deep in jsdom on pathological markup — the same class
  // of failure the <style> strip above addresses, caught here so it degrades to
  // "couldn't extract" rather than an uncaught crash on the caller.
  let article: ReturnType<Readability["parse"]>;
  try {
    article = new Readability(doc.cloneNode(true) as Document, {
      charThreshold: readerable ? 500 : 100,
    }).parse();
  } catch (err) {
    dom.window.close();
    throw new Error(
      `This page couldn't be turned into an article (${
        err instanceof Error ? err.message.slice(0, 80) : "unknown"
      })`
    );
  }

  if (!article?.content) {
    dom.window.close();
    throw new Error("No readable article found on this page");
  }

  // Sanitize first (security gate), then tidy the structure it leaves behind.
  const contentHtml = tidyArticleHtml(
    dom.window,
    sanitizeArticleHtml(dom.window, article.content, finalUrl)
  );
  const textContent = (article.textContent ?? "").replace(/\s+/g, " ").trim();
  const wordCount = textContent ? textContent.split(" ").length : 0;

  const title =
    article.title?.trim() ||
    doc.querySelector("title")?.textContent?.trim() ||
    // A pasted selection often has no <title>, but its <h1> is a fine last
    // resort — far better than showing the bare hostname.
    doc.querySelector("h1")?.textContent?.trim() ||
    new URL(finalUrl).hostname;

  const result: Extracted = {
    title: title.slice(0, 300),
    siteName: (article.siteName ?? siteName)?.slice(0, 120) ?? null,
    byline: article.byline?.trim().slice(0, 200) ?? null,
    excerpt: article.excerpt?.trim().slice(0, 500) ?? null,
    leadImage,
    contentHtml,
    textContent,
    wordCount,
    resolvedUrl: finalUrl,
  };

  dom.window.close();
  return result;
}

/**
 * Elements whose text is interface, not content. The sanitizer would remove
 * the tags but keep what is inside them (KEEP_CONTENT), which turns a button
 * into a stray word in the middle of a post — so they go, contents and all,
 * before it runs.
 */
const NON_CONTENT_SELECTOR =
  "script, style, noscript, template, nav, form, button, select, textarea, " +
  "input, svg, dialog, iframe, [hidden], [aria-hidden='true']";

/**
 * Turns already-obtained HTML into reader content WITHOUT asking Readability
 * what the article is: everything in the body is kept, in order.
 *
 * Readability looks for one block of prose and treats the rest as clutter,
 * which is backwards for a discussion thread (see `lib/threads/types.ts` for
 * what it did to Hacker News). This is for HTML that something upstream has
 * already reduced to its content — today, the pages the fetch fallback
 * returns — where a second opinion about what to drop can only lose posts.
 *
 * The guarantees are the same as `extractFromHtml`: the result has been
 * through `sanitizeArticleHtml` and the tidy pass, and an input with no text
 * throws rather than storing an empty article.
 */
export function extractWholeFromHtml(html: string, sourceUrl: string): Extracted {
  const cleaned = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", () => {});

  let dom: JSDOM;
  try {
    dom = new JSDOM(cleaned, { url: sourceUrl, virtualConsole });
  } catch (err) {
    throw new Error(
      `This page's markup couldn't be parsed (${
        err instanceof Error ? err.message.slice(0, 80) : "unknown"
      })`
    );
  }

  try {
    const doc = dom.window.document;
    const siteName =
      doc.querySelector('meta[property="og:site_name"]')?.getAttribute("content") ??
      null;
    const leadImage = firstImage(doc, sourceUrl);
    const title =
      doc.querySelector("title")?.textContent?.trim() ||
      doc.querySelector("h1")?.textContent?.trim() ||
      new URL(sourceUrl).hostname;

    for (const el of [...doc.body.querySelectorAll(NON_CONTENT_SELECTOR)]) el.remove();

    const contentHtml = tidyArticleHtml(
      dom.window,
      sanitizeArticleHtml(dom.window, doc.body.innerHTML, sourceUrl)
    );

    // textContent runs blocks together ("…end.Next…"), so put a space at each
    // block boundary before reading it. The staging document is inert.
    const staging = doc.implementation.createHTMLDocument("text");
    staging.body.innerHTML = contentHtml.replace(
      /<\/(?:p|div|li|h[1-6]|blockquote|tr|td|th|pre|figcaption)>|<br\s*\/?>|<hr\s*\/?>/gi,
      "$& "
    );
    const textContent = (staging.body.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!textContent) throw new Error("No readable content found on this page");

    return {
      title: title.slice(0, 300),
      siteName: siteName?.slice(0, 120) ?? null,
      byline: null,
      excerpt: textContent.slice(0, 280),
      leadImage,
      contentHtml,
      textContent,
      wordCount: textContent.split(" ").length,
      resolvedUrl: sourceUrl,
    };
  } finally {
    dom.window.close();
  }
}

/** ~200 wpm, the usual reading-time figure. Always at least 1. */
export function readingMinutes(wordCount: number | null | undefined): number {
  return Math.max(1, Math.round((wordCount ?? 0) / 200));
}
