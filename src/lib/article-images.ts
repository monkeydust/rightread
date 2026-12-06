/**
 * Keeping an article's pictures through extraction.
 *
 * Images are stored as links to the original site (nothing here fetches one).
 * What this file fixes is pictures that never reached the stored HTML at all,
 * each found by running real pages through the pipeline on 2026-12-06:
 *
 *  - An `<img>` with no `src`. Medium writes
 *    `<picture><source srcset="…"><img alt width height></picture>`, and
 *    Readability deletes an `<img>` that has no source of its own, so every
 *    figure of the article lost its picture and kept its caption.
 *  - An `<img>` inside a `<button>` (a lightbox trigger). Readability deletes
 *    buttons, contents and all.
 *  - A figure in a wrapper Readability takes for clutter. Its clean-up pass
 *    deletes a `<div>` whose class or id looks like page furniture, and the
 *    words it looks for include `media`: on anthropic.com every figure sits in
 *    `<div class="…media-column">`, so an article with fifteen charts was stored
 *    with none (and without their captions). Readability never applies that
 *    pass to a `<figure>` itself, so a wrapper that holds nothing but figures,
 *    and that Readability would hold nothing against but that one word, is
 *    unwrapped and the figure is judged with the text around it.
 *  - The picture at the top of the page, which usually sits in a header beside
 *    the article body rather than in it. Readability keeps the body. The page's
 *    `og:image` was already stored as `leadImage`; `leadImageToShow` decides
 *    whether the reader should draw it.
 *
 * The sanitizer's allow list is unchanged, deliberately: `srcset`, `<picture>`
 * and `<source>` still never reach stored HTML. `prepareImages` runs BEFORE
 * Readability and the sanitizer and only ever writes a plain `src`, which the
 * sanitizer then checks like any other.
 */

/** The width, in CSS pixels, a stored picture should be nearest to. */
const TARGET_WIDTH = 1600;

/** A picture declared this small (either side) is an avatar, an icon or a tracking pixel. */
const TINY_PX = 64;

export type SrcsetCandidate = { url: string; width: number | null; density: number | null };

/**
 * Parses a `srcset` value.
 *
 * Follows the HTML algorithm's shape rather than splitting on commas, because
 * image CDNs put commas inside the address (`…/w_1456,c_limit,f_auto/…`): an
 * address runs to the next whitespace, and only then does a comma end the
 * candidate.
 */
export function parseSrcset(value: string): SrcsetCandidate[] {
  const out: SrcsetCandidate[] = [];
  const n = value.length;
  let i = 0;
  while (i < n) {
    while (i < n && /[\s,]/.test(value[i])) i++;
    if (i >= n) break;

    let start = i;
    while (i < n && !/\s/.test(value[i])) i++;
    let url = value.slice(start, i);
    let descriptor = "";
    if (url.endsWith(",")) {
      // "a.jpg, b.jpg": no descriptor, and the comma belongs to the list.
      url = url.replace(/,+$/, "");
    } else {
      start = i;
      while (i < n && value[i] !== ",") i++;
      descriptor = value.slice(start, i).trim();
    }
    if (!url) continue;

    const w = descriptor.match(/^(\d+)w$/);
    const x = descriptor.match(/^(\d+(?:\.\d+)?)x$/);
    out.push({
      url,
      width: w ? Number(w[1]) : null,
      density: x ? Number(x[1]) : null,
    });
  }
  return out;
}

/** An address the reader could show: absolute http(s) once resolved. */
function webUrl(raw: string | null | undefined, baseUrl: string): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim(), baseUrl);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * The candidate to store, or null when the list gives no reason to choose.
 *
 * With widths: the widest that is no wider than the target, else the narrowest
 * above it. A phone is around 1100 device pixels across and the reader's widest
 * figure is not much more, so anything past the target is bytes nobody sees
 * (the BBC's default `src` was a 3840px, 1.4 MB file).
 *
 * Without widths (`1x, 2x`, or bare addresses) there is nothing to measure, so
 * a choice is made only when `needed` says the image has no usable `src`.
 */
export function chooseCandidate(
  candidates: SrcsetCandidate[],
  baseUrl: string,
  needed: boolean
): string | null {
  const usable = candidates
    .map((c) => ({ ...c, url: webUrl(c.url, baseUrl) }))
    .filter((c): c is SrcsetCandidate => c.url !== null);
  if (usable.length === 0) return null;

  const sized = usable.filter((c) => c.width !== null && c.width > 0);
  if (sized.length > 0) {
    const within = sized
      .filter((c) => c.width! <= TARGET_WIDTH)
      .sort((a, b) => b.width! - a.width!)[0];
    const above = sized.sort((a, b) => a.width! - b.width!).find((c) => c.width! > TARGET_WIDTH);
    return (within ?? above)!.url;
  }

  if (!needed) return null;
  const dense = usable
    .filter((c) => c.density !== null && c.density <= 2)
    .sort((a, b) => b.density! - a.density!)[0];
  return (dense ?? usable[0]).url;
}

/** A `<source>` every browser can show comes before one only some can. */
function sourceRank(source: Element): number {
  const type = (source.getAttribute("type") ?? "").toLowerCase();
  if (type.includes("avif")) return 2;
  if (type.includes("webp")) return 1;
  return 0;
}

function declaredPx(el: Element, name: "width" | "height"): number | null {
  const m = (el.getAttribute(name) ?? "").trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
  return m ? Number(m[1]) : null;
}

/** Declared at 64px or less on either side. An undeclared or zero size says nothing. */
export function isTinyImage(img: Element): boolean {
  const w = declaredPx(img, "width");
  const h = declaredPx(img, "height");
  return (w !== null && w > 0 && w <= TINY_PX) || (h !== null && h > 0 && h <= TINY_PX);
}

export type PreparedImages = {
  /** Images that had no usable `src` and were given one. */
  filled: number;
  /** Images whose `src` was replaced by a better-sized `srcset` candidate. */
  resized: number;
  /** Buttons around a figure's image that were unwrapped. */
  unwrapped: number;
  /** Tiny images removed. */
  dropped: number;
  /** Wrappers named `media` that held nothing but picture figures and were unwrapped. */
  released: number;
};

/** Wrappers that are only nesting. Never `article`, `main`, a list item or a link. */
const RELEASABLE = new Set(["DIV", "SECTION", "SPAN"]);

/** How far up a figure is released. Real pages nest one or two deep. */
const MAX_RELEASE_DEPTH = 4;

/**
 * The one word whose presence in a wrapper's class or id is the fault being
 * fixed: Readability counts it against a block, and sites use it for exactly
 * the blocks that hold an article's figures (`media-column`, `post-media`).
 */
const FAULT_WORD = /media/gi;

/**
 * Every other reason Readability has to distrust a block by its name: its
 * `negative` and `unlikelyCandidates` lists (version 0.6.0), merged, with
 * `media` taken out. A wrapper matching any of these is left for Readability
 * to judge, because unwrapping it would throw away the very name Readability
 * judges it by: a `sponsored`, `related-posts` or `sidebar` block holding only
 * a figure would otherwise be stored as if it were part of the article.
 * tests/article-images.test.mts checks this against the installed lists.
 */
export const DISTRUSTED =
  /-ad-|hidden|^hid$| hid$| hid |^hid |banner|combx|comment|com-|contact|footer|gdpr|masthead|meta|outbrain|promo|related|scroll|share|shoutbox|sidebar|skyscraper|sponsor|shopping|tags|widget|ai2html|breadcrumbs|community|cover-wrap|disqus|extra|header|legends|menu|remark|replies|rss|social|supplemental|ad-break|agegate|pagination|pager|popup|yom-remote/i;

/** A `<figure>` that shows a picture: an `<img>` with an address, tiny ones being gone already. */
function isPictureFigure(el: Element): boolean {
  if (el.tagName !== "FIGURE") return false;
  return [...el.querySelectorAll("img")].some((img) => {
    const src = (img.getAttribute("src") ?? "").trim();
    return src !== "" && !/^data:/i.test(src);
  });
}

/** Whether an element holds picture figures and nothing else: no text, no other element. */
function holdsOnlyPictureFigures(el: Element): boolean {
  let figures = 0;
  for (const node of el.childNodes) {
    if (node.nodeType === 3) {
      if ((node.textContent ?? "").trim() !== "") return false;
    } else if (node.nodeType === 1) {
      if (!isPictureFigure(node as Element)) return false;
      figures++;
    }
    // Comments and the like say nothing either way.
  }
  return figures > 0;
}

/** The element says of itself that it is not shown. */
function saysHidden(el: Element): boolean {
  if (el.hasAttribute("hidden")) return true;
  if ((el.getAttribute("aria-hidden") ?? "").trim().toLowerCase() === "true") return true;
  const style = (el.getAttribute("style") ?? "").toLowerCase().replace(/\s+/g, "");
  return /(^|;)display:none/.test(style) || /(^|;)visibility:hidden/.test(style);
}

/**
 * Hidden, by its own word or any ancestor's. A page keeps lightbox copies and
 * no-script duplicates of its pictures in hidden blocks, and what a page does
 * not show its own readers is not part of the article.
 */
function isHidden(el: Element): boolean {
  for (let e: Element | null = el; e; e = e.parentElement) {
    if (saysHidden(e)) return true;
  }
  return false;
}

/**
 * Whether a wrapper's own name is the fault and nothing but the fault: its
 * class and id contain `media`, and with that word removed give Readability no
 * other reason to distrust it.
 *
 * Deliberately narrower than "holds only a figure". A wrapper with an innocent
 * name is not deleted for its name, so it needs no help; and when Readability
 * drops one for another reason (a figure whose caption is all link, say) the
 * same shape is as often a link to another story as a credited chart, and
 * this code cannot tell them apart.
 */
export function isMislabelledWrapper(el: Element): boolean {
  const name = `${el.getAttribute("class") ?? ""} ${el.getAttribute("id") ?? ""}`;
  FAULT_WORD.lastIndex = 0;
  if (!FAULT_WORD.test(name)) return false;
  return !DISTRUSTED.test(name.replace(FAULT_WORD, " "));
}

/**
 * Lifts picture figures out of a wrapper that Readability would delete for
 * being called `media`.
 *
 * A wrapper is unwrapped only when all of these hold, checked again at every
 * level on the way up:
 *   - it is a `<div>`, `<section>` or `<span>`;
 *   - it holds picture figures and nothing else (no text, no other element);
 *   - its name is the fault and only the fault (`isMislabelledWrapper`);
 *   - neither it nor anything above it is hidden.
 * It only ever removes the wrapper and leaves its children where it stood.
 */
function releaseFigures(doc: Document): number {
  let released = 0;
  for (const figure of [...doc.querySelectorAll("figure")]) {
    if (!isPictureFigure(figure) || isHidden(figure)) continue;
    for (let depth = 0; depth < MAX_RELEASE_DEPTH; depth++) {
      const wrapper = figure.parentElement;
      if (!wrapper || !RELEASABLE.has(wrapper.tagName) || !wrapper.parentElement) break;
      if (!holdsOnlyPictureFigures(wrapper) || !isMislabelledWrapper(wrapper)) break;
      wrapper.replaceWith(...wrapper.childNodes);
      released++;
    }
  }
  return released;
}

/**
 * Makes a page's images survivable, in place, before Readability sees it.
 *
 * Only ever sets `src`, unwraps a `<button>` or a mislabelled figure wrapper, or
 * removes an `<img>`. It adds no element and no other attribute, so it cannot widen what the sanitizer is
 * later asked to judge.
 */
export function prepareImages(doc: Document, baseUrl: string): PreparedImages {
  const done: PreparedImages = { filled: 0, resized: 0, unwrapped: 0, dropped: 0, released: 0 };

  for (const img of [...doc.querySelectorAll("img")]) {
    if (isTinyImage(img)) {
      img.remove();
      done.dropped++;
      continue;
    }

    const src = img.getAttribute("src");
    const current = src && !/^data:/i.test(src.trim()) ? webUrl(src, baseUrl) : null;

    const srcset = img.getAttribute("srcset") ?? img.getAttribute("data-srcset");
    let chosen = srcset ? chooseCandidate(parseSrcset(srcset), baseUrl, !current) : null;

    if (!chosen && !current) {
      const sources = [...(img.closest("picture")?.querySelectorAll("source") ?? [])].sort(
        (a, b) => sourceRank(a) - sourceRank(b)
      );
      for (const source of sources) {
        const value = source.getAttribute("srcset") ?? source.getAttribute("data-srcset");
        if (!value) continue;
        chosen = chooseCandidate(parseSrcset(value), baseUrl, true);
        if (chosen) break;
      }
    }

    if (!chosen || chosen === current) continue;
    img.setAttribute("src", chosen);
    if (current) done.resized++;
    else done.filled++;
  }

  for (const button of [...doc.querySelectorAll("figure button")]) {
    if (!button.querySelector("img")) continue;
    button.replaceWith(...button.childNodes);
    done.unwrapped++;
  }

  // Last: by now every picture that will have an address has one, and a
  // figure freed from its <button> counts as a picture figure.
  done.released = releaseFigures(doc);

  return done;
}

/**
 * What identifies a picture across the several addresses one site gives it:
 * the file name, without its extension and without a size suffix.
 *
 * `…/branded_news/1200/…/21cd1f00.jpg` and `…/standard/960/…/21cd1f00.jpg` are
 * one photograph. Substack's addresses end in the original's address,
 * percent-encoded, so the last segment is decoded and split again.
 */
export function pictureKey(url: string): string | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  let last = path.split("/").filter(Boolean).pop() ?? "";
  try {
    last = decodeURIComponent(last);
  } catch {
    // Not valid percent-encoding. The raw segment still identifies it.
  }
  last = last.split("/").filter(Boolean).pop() ?? "";
  const key = last
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[-_]\d{2,5}x\d{2,5}$/, "")
    .replace(/-scaled$/i, "")
    .replace(/@\dx$/i, "")
    .toLowerCase();
  return key || null;
}

/** Shortest file name trusted to identify a picture by itself ("image", "1" do not). */
const MIN_KEY = 6;
/** A shared beginning this long, covering most of the shorter name, is one picture cut two ways. */
const MIN_SHARED = 16;

/**
 * Whether two addresses are, as far as their names can show, the same picture.
 * Errs towards "different": a wrong "same" hides a picture, a wrong
 * "different" shows one twice.
 */
export function samePicture(a: string, b: string): boolean {
  if (a === b) return true;
  const ka = pictureKey(a);
  const kb = pictureKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return ka.length >= MIN_KEY;

  let shared = 0;
  while (shared < ka.length && shared < kb.length && ka[shared] === kb[shared]) shared++;
  const shorter = Math.min(ka.length, kb.length);
  if (shared < MIN_SHARED || shared / shorter < 0.7) return false;
  // What differs has to read as the name of a cut (`-social`, `-lede`), not as
  // a serial: `story-social` and `story-lede` are one picture, but
  // `file-20261204-62-6tuj6s` and `file-20261204-62-79lw2y` are two uploads
  // from one day, and `nicola-9` and `nicola-11` two of a series.
  const cut = /^[a-z_-]*$/;
  return cut.test(ka.slice(shared)) && cut.test(kb.slice(shared));
}

/** The `src` of every image in sanitized article HTML (attributes there are always double-quoted). */
export function imageSources(contentHtml: string): string[] {
  const out: string[] = [];
  for (const m of contentHtml.matchAll(/<img\b[^>]*?\ssrc="([^"]*)"/gi)) {
    out.push(m[1].replace(/&amp;/g, "&"));
  }
  return out;
}

/**
 * The picture to draw above the article, or null for none.
 *
 * Decided when the page is rendered, not when the article is stored, so it
 * also covers articles saved before this existed, and can be changed without
 * re-extracting anything.
 *
 * None when: there is no stored article yet; the address is not plain http(s)
 * (it becomes an `<img src>`, and rows written before `firstImage` checked the
 * scheme are still in the database); the item is a digest or a discussion (a
 * forum's `og:image` is its logo); or the body already holds the same picture.
 */
export function leadImageToShow(item: {
  leadImage: string | null;
  contentHtml: string | null;
  digest?: boolean;
  kind?: string;
}): string | null {
  if (!item.leadImage || !item.contentHtml) return null;
  if (item.digest || item.kind === "conversation") return null;

  let lead: string;
  try {
    const u = new URL(item.leadImage);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    lead = u.toString();
  } catch {
    return null;
  }

  for (const src of imageSources(item.contentHtml)) {
    if (samePicture(lead, src)) return null;
  }
  return lead;
}
