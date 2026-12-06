/**
 * An article's pictures through extraction. Offline: every page here is
 * invented, in the shapes real sites were found to use on 2026-12-06 (a Medium
 * figure, a lightbox button, a hero in the page header, an author avatar).
 *
 * What is pinned:
 *  - a picture whose <img> has no src reaches the stored HTML with one;
 *  - the stored address is the srcset candidate nearest 1600px wide;
 *  - a figure's image inside a <button> survives Readability;
 *  - a figure in a wrapper Readability takes for clutter (a class containing
 *    "media") survives, with its caption, and a promo card does not ride along;
 *  - avatars and pixels (declared 64px or less) do not;
 *  - none of it widens what is stored: no srcset, <picture>, <source> or
 *    <button>, and no address that is not plain http(s);
 *  - the top picture is offered to the reader only when the body lacks it.
 */
import { JSDOM } from "jsdom";
import { extractFromHtml } from "../src/lib/extract.ts";
import {
  parseSrcset,
  chooseCandidate,
  prepareImages,
  isTinyImage,
  pictureKey,
  samePicture,
  imageSources,
  leadImageToShow,
  isMislabelledWrapper,
  DISTRUSTED,
} from "../src/lib/article-images.ts";
import { Readability } from "@mozilla/readability";

let failed = 0;
let count = 0;
function check(name: string, ok: boolean, detail = "") {
  count++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}

const BASE = "https://gazette.example/stories/the-tide-mill";
const doc = (body: string) => new JSDOM(`<!doctype html><body>${body}</body>`, { url: BASE }).window.document;
const srcOf = (d: Document, sel = "img") => d.querySelector(sel)?.getAttribute("src") ?? null;

// ── parseSrcset ──────────────────────────────────────────────────────

{
  const c = parseSrcset("a.jpg 424w, b.jpg 848w, c.jpg 1456w");
  check("srcset: widths are read", c.length === 3 && c[2].url === "c.jpg" && c[2].width === 1456, JSON.stringify(c));
}
{
  // An image CDN's address has commas in it; only whitespace ends an address.
  const c = parseSrcset(
    "https://cdn.example/fetch/w_424,c_limit,f_auto/one.png 424w, https://cdn.example/fetch/w_848,c_limit,f_auto/one.png 848w"
  );
  check(
    "srcset: commas inside an address do not split it",
    c.length === 2 && c[0].url === "https://cdn.example/fetch/w_424,c_limit,f_auto/one.png" && c[1].width === 848,
    JSON.stringify(c)
  );
}
{
  const c = parseSrcset("a.jpg 1x,b.jpg 2x");
  check("srcset: no space after the comma", c.length === 2 && c[1].url === "b.jpg" && c[1].density === 2, JSON.stringify(c));
}
{
  const c = parseSrcset("a.jpg, b.jpg");
  check("srcset: no descriptors", c.length === 2 && c[0].url === "a.jpg" && c[0].width === null && c[1].url === "b.jpg", JSON.stringify(c));
}
check("srcset: empty and junk give nothing", parseSrcset("").length === 0 && parseSrcset(" , ,").length === 0);

// ── chooseCandidate ──────────────────────────────────────────────────

const pick = (s: string, needed = false) => chooseCandidate(parseSrcset(s), BASE, needed);

check(
  "choose: the widest that is no wider than 1600",
  pick("/i/424.jpg 424w, /i/1456.jpg 1456w, /i/2560.jpg 2560w, /i/3840.jpg 3840w") === "https://gazette.example/i/1456.jpg"
);
check("choose: exactly 1600 counts", pick("/i/800.jpg 800w, /i/1600.jpg 1600w, /i/2400.jpg 2400w") === "https://gazette.example/i/1600.jpg");
check("choose: all wider, the narrowest", pick("/i/3840.jpg 3840w, /i/2000.jpg 2000w") === "https://gazette.example/i/2000.jpg");
check("choose: only small ones, the widest of them", pick("/i/320.jpg 320w, /i/640.jpg 640w") === "https://gazette.example/i/640.jpg");
check("choose: densities alone are no reason to replace a src", pick("/i/a.jpg 1x, /i/a@2x.jpg 2x") === null);
check("choose: densities, when a src is needed, up to 2x", pick("/i/a.jpg 1x, /i/a@2x.jpg 2x, /i/a@3x.jpg 3x", true) === "https://gazette.example/i/a@2x.jpg");
check("choose: bare addresses, when needed, the first", pick("/i/a.jpg, /i/b.jpg", true) === "https://gazette.example/i/a.jpg");
check(
  "choose: an address that is not http(s) is never chosen",
  pick("javascript:steal() 1456w, data:image/png;base64,AAAA 1200w, /i/ok.jpg 640w") === "https://gazette.example/i/ok.jpg"
);
check("choose: nothing usable, nothing chosen", pick("javascript:steal() 1456w", true) === null);

// ── isTinyImage ──────────────────────────────────────────────────────

const img = (attrs: string) => doc(`<img ${attrs}>`).querySelector("img")!;
check("tiny: a 32px avatar", isTinyImage(img('src="/a.jpg" width="32" height="32"')));
check("tiny: a 1px-high pixel strip", isTinyImage(img('src="/a.gif" width="600" height="1"')));
check("tiny: 64 is tiny, 65 is not", isTinyImage(img('src="/a.jpg" width="64"')) && !isTinyImage(img('src="/a.jpg" width="65"')));
check("tiny: px suffix is read", isTinyImage(img('src="/a.jpg" width="40px"')));
check("tiny: no declared size is not tiny", !isTinyImage(img('src="/a.jpg"')));
check("tiny: a zero height (set later by script) is not a size", !isTinyImage(img('src="/a.jpg" width="1024" height="0"')));
check("tiny: a percentage is not a size", !isTinyImage(img('src="/a.jpg" width="100%"')));

// ── prepareImages ────────────────────────────────────────────────────

{
  // The shape Medium serves: sources carry the addresses, the <img> none.
  const d = doc(`<figure><picture>
    <source type="image/webp" srcset="https://img.example/fit:640/format:webp/mill.png 640w, https://img.example/fit:1400/format:webp/mill.png 1400w">
    <source srcset="https://img.example/fit:640/mill.png 640w, https://img.example/fit:1400/mill.png 1400w">
    <img alt="The mill" width="700" height="394" loading="eager" role="presentation">
  </picture><figcaption>The mill at low water.</figcaption></figure>`);
  const done = prepareImages(d, BASE);
  check("prepare: a src-less <img> in <picture> gets one from <source>", done.filled === 1, JSON.stringify(done));
  check("prepare: the source every browser can show is preferred to webp", srcOf(d) === "https://img.example/fit:1400/mill.png", String(srcOf(d)));
}
{
  const d = doc(`<picture><source type="image/avif" srcset="/m.avif 800w"><source type="image/webp" srcset="/m.webp 800w"><img alt=""></picture>`);
  prepareImages(d, BASE);
  check("prepare: webp before avif when there is nothing plainer", srcOf(d) === "https://gazette.example/m.webp", String(srcOf(d)));
}
{
  const d = doc(`<img alt="" srcset="/i/600.jpg 600w, /i/1200.jpg 1200w, /i/2400.jpg 2400w">`);
  const done = prepareImages(d, BASE);
  check("prepare: a srcset-only <img> gets a src", done.filled === 1 && srcOf(d) === "https://gazette.example/i/1200.jpg", String(srcOf(d)));
}
{
  const d = doc(`<img src="/i/3840.jpg" srcset="/i/960.jpg 960w, /i/1536.jpg 1536w, /i/3840.jpg 3840w" width="3840" height="2160">`);
  const done = prepareImages(d, BASE);
  check("prepare: an oversized src is replaced by the candidate nearest 1600", done.resized === 1 && srcOf(d) === "https://gazette.example/i/1536.jpg", String(srcOf(d)));
  check("prepare: the declared proportions are left alone", d.querySelector("img")!.getAttribute("width") === "3840");
}
{
  const d = doc(`<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-srcset="/i/700.jpg 700w, /i/1400.jpg 1400w">`);
  prepareImages(d, BASE);
  check("prepare: a placeholder src gives way to a lazy srcset", srcOf(d) === "https://gazette.example/i/1400.jpg", String(srcOf(d)));
}
{
  const d = doc(`<img src="/i/photo.jpg" srcset="/i/photo.jpg 1x, /i/photo@2x.jpg 2x">`);
  const done = prepareImages(d, BASE);
  check("prepare: a src with only densities beside it is kept", done.resized === 0 && srcOf(d) === "/i/photo.jpg", String(srcOf(d)));
}
{
  const d = doc(`<img src="/i/plain.jpg" alt="plain">`);
  const before = d.body.innerHTML;
  prepareImages(d, BASE);
  check("prepare: an ordinary image is untouched", d.body.innerHTML === before);
}
{
  const d = doc(`<img alt="nothing to go on">`);
  const done = prepareImages(d, BASE);
  check("prepare: no address anywhere, nothing invented", done.filled === 0 && !d.querySelector("img")!.hasAttribute("src"));
}
{
  const d = doc(`<img alt="" srcset="javascript:steal() 1200w">`);
  prepareImages(d, BASE);
  check("prepare: a script address in srcset never becomes the src", !d.querySelector("img")!.hasAttribute("src"));
}
{
  const d = doc(`<figure><button class="lightbox"><img src="/i/sluice.jpg" alt="Sluice"></button><figcaption>The sluice gate.</figcaption></figure>
    <button id="menu">Menu</button><button id="share"><img src="/icons/share.png" alt=""></button>`);
  const done = prepareImages(d, BASE);
  check("prepare: the <button> round a figure's image is unwrapped", done.unwrapped === 1 && d.querySelector("figure > img") !== null && !d.querySelector("figure button"));
  check("prepare: buttons that are not a figure's image stay buttons", d.querySelector("#menu") !== null && d.querySelector("#share img") !== null);
}
{
  const d = doc(`<img src="/avatars/rowan.jpg" width="32" height="32"><picture><source srcset="/a.webp"><img alt="" width="48" height="48"></picture><img src="/i/real.jpg" width="900" height="600">`);
  const done = prepareImages(d, BASE);
  check("prepare: tiny images are removed, real ones kept", done.dropped === 2 && d.querySelectorAll("img").length === 1 && srcOf(d) === "/i/real.jpg", JSON.stringify(done));
}

// ── prepareImages: figures in wrappers that hold nothing else ────────

{
  // The shape anthropic.com serves: Readability deletes a <div> whose class
  // contains "media", and the figure with it.
  const d = doc(`<p>Before.</p><div class="post_media-column" data-type="image" data-width="full-width"><figure class="imageWithCaption"><img src="/i/chart.png" alt="A chart"><figcaption>What the chart shows.</figcaption></figure></div><p>After.</p>`);
  const done = prepareImages(d, BASE);
  check("release: a wrapper holding only a picture figure is unwrapped", done.released === 1 && d.querySelector("body > figure > img") !== null && !d.querySelector("div"), d.body.innerHTML.slice(0, 200));
  check("release: the figure itself, its class and its caption are untouched", d.querySelector("figure")!.getAttribute("class") === "imageWithCaption" && /What the chart shows/.test(d.querySelector("figcaption")!.textContent ?? ""));
}
{
  const d = doc(`<section class="media"><div id="media-inner"><figure><img src="/i/a.png"></figure></div></section>`);
  const done = prepareImages(d, BASE);
  check("release: nested wrappers come off one after another, by class or by id", done.released === 2 && d.querySelector("body > figure") !== null, `${done.released} ${d.body.innerHTML}`);
}
{
  // A wrapper with an innocent name is not deleted for its name, so it is not touched.
  const d = doc(`<div class="figure-wrap"><figure><img src="/i/a.png"></figure></div><div><figure><img src="/i/b.png"></figure></div>`);
  const done = prepareImages(d, BASE);
  check("release: a wrapper not called 'media' is left alone", done.released === 0 && d.querySelectorAll("div > figure").length === 2);
}
{
  const d = doc(`<div class="media-gallery">\n  <figure><img src="/i/a.png"></figure>\n  <!-- two up -->\n  <figure><img src="/i/b.png"></figure>\n</div>`);
  const done = prepareImages(d, BASE);
  check("release: a wrapper of several picture figures, whitespace and comments", done.released === 1 && d.querySelectorAll("body > figure").length === 2, d.body.innerHTML);
}
{
  const d = doc(`<div class="related-media"><figure><img src="/i/promo.png"></figure><h3>More from the Gazette</h3></div>`);
  const done = prepareImages(d, BASE);
  check("release: a wrapper with anything else in it is left alone", done.released === 0 && d.querySelector("div.related-media > figure") !== null);
}
{
  const names: Array<[string, boolean]> = [
    ["post_media-column", true],
    ["media", true],
    ["entry-media figure-block", true],
    ["figure-wrap", false], // not the fault
    ["", false],
    ["social-media", false],
    ["media sponsored", false],
    ["related-media", false],
    ["media-sidebar", false],
    ["promo-media", false],
    ["media-ad-slot", false],
    ["media hidden", false],
    ["media-share", false],
    ["comment-media", false],
    ["media-widget", false],
    ["media-banner", false],
    ["media-footer", false],
    ["media-meta", false],
  ];
  const wrong = names.filter(([cls, want]) => isMislabelledWrapper(doc(`<div class="${cls}"></div>`).querySelector("div")!) !== want);
  check("mislabelled: 'media' alone is the fault; any other distrusted word is not ours to overrule", wrong.length === 0, JSON.stringify(wrong));
  check("mislabelled: an id is read like a class", isMislabelledWrapper(doc(`<div id="media-1"></div>`).querySelector("div")!) && !isMislabelledWrapper(doc(`<div class="media" id="sidebar"></div>`).querySelector("div")!));
  check("mislabelled: asked twice, answers the same (the pattern keeps no position)", [1, 2, 3].every(() => isMislabelledWrapper(doc(`<div class="media-column"></div>`).querySelector("div")!)));
}
{
  // The copied word lists must not fall behind the Readability that is installed.
  const lists = (Readability.prototype as unknown as { REGEXPS: Record<string, RegExp> }).REGEXPS;
  const words = [...lists.negative.source.split("|"), ...lists.unlikelyCandidates.source.split("|")].filter((w) => w !== "media");
  const ours = new Set(DISTRUSTED.source.split("|"));
  const missing = words.filter((w) => !ours.has(w));
  check("distrusted: holds every negative and unlikely word of the installed Readability, bar 'media'", words.length > 40 && missing.length === 0, JSON.stringify(missing));
  check("distrusted: and does not hold 'media'", !ours.has("media") && !DISTRUSTED.test("media"));
}
{
  const d = doc(`<div class="media">Sponsored <figure><img src="/i/ad.png"></figure></div>`);
  check("release: loose text beside the figure keeps the wrapper", prepareImages(d, BASE).released === 0 && d.querySelector("div.media") !== null);
}
{
  const d = doc(`<ul><li><a href="/x"><figure><img src="/i/thumb.png"></figure></a></li></ul><article><figure><img src="/i/in-article.png"></figure></article>`);
  const done = prepareImages(d, BASE);
  check("release: a link, a list item and <article> are never unwrapped", done.released === 0 && d.querySelector("li > a > figure") !== null && d.querySelector("article > figure") !== null);
}
{
  const d = doc(`<div class="media"><figure><figcaption>A caption with no picture.</figcaption></figure></div><div class="media"><figure><img alt="no address"></figure></div><div class="media"><figure><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></figure></div><div class="media"><figure><img src="/a.png" width="24" height="24"></figure></div>`);
  const done = prepareImages(d, BASE);
  check("release: a figure with no real picture frees nothing", done.released === 0 && d.querySelectorAll("div.media").length === 4, `${done.released}`);
}
{
  const d = doc(`<div class="media-column"><figure><button class="zoom"><img src="/i/sluice.jpg"></button></figure></div>`);
  const done = prepareImages(d, BASE);
  check("release: works on a figure whose picture was first freed from a button", done.unwrapped === 1 && done.released === 1 && d.querySelector("body > figure > img") !== null);
}
{
  const d = doc(`<div class="media-column"><figure><picture><source srcset="/i/a-800.png 800w"><img alt=""></picture></figure></div>`);
  const done = prepareImages(d, BASE);
  check("release: and on one whose <img> was first given its address", done.filled === 1 && done.released === 1, JSON.stringify(done));
}

// ── The whole pipeline, on a page with every fault at once ───────────

const prose = [
  "The tide mill at Low Fennick ground its last sack of barley in the year the railway came, and stood empty for most of the century that followed.",
  "It works by holding the sea. A pond behind the building fills through a gate as the tide rises, the gate swings shut under the weight of the water when it turns, and the miller lets the pond out through the wheel.",
  "That gives about five hours of milling in every twelve, at times of day that move on by fifty minutes with each tide, so a tide miller kept the hours of a fisherman and not those of a farmer.",
  "The restoration began with the pond wall, which had been breached in three places, and took eleven summers because the work could only be done at low water on spring tides.",
  "The wheel is new oak on the old iron shaft. The stones are the original French burrs, dressed by a millwright who had never cut a tide mill's stones before and has since cut four.",
  "Everything in this account is invented for a test, including the mill, the village and the millwright.",
].map((p) => `<p>${p}</p>`).join("\n");

const page = (opts: { og?: string; extra?: string } = {}) => `<!doctype html><html lang="en"><head>
<title>The tide mill turns again | The Fennick Gazette</title>
<meta property="og:site_name" content="The Fennick Gazette">
${opts.og === undefined ? "" : `<meta property="og:image" content="${opts.og}">`}
</head><body>
<header class="masthead"><a href="/">The Fennick Gazette</a>
  <div class="hero"><img src="https://img.gazette.example/hero/tide-mill-wide-1200x675.jpg" srcset="https://img.gazette.example/hero/tide-mill-wide-640x360.jpg 640w, https://img.gazette.example/hero/tide-mill-wide-1200x675.jpg 1200w" alt="The mill from the saltings"></div>
</header>
<main><article>
<h1>The tide mill turns again</h1>
<div class="byline"><img src="https://img.gazette.example/avatars/rowan-ashdown.jpg" width="32" height="32" alt="Rowan Ashdown"> By Rowan Ashdown</div>
${prose.split("\n").slice(0, 2).join("\n")}
<figure><picture>
  <source type="image/webp" srcset="https://img.gazette.example/fit:640/format:webp/pond-wall.png 640w, https://img.gazette.example/fit:1400/format:webp/pond-wall.png 1400w">
  <source srcset="https://img.gazette.example/fit:640/pond-wall.png 640w, https://img.gazette.example/fit:1400/pond-wall.png 1400w, https://img.gazette.example/fit:2800/pond-wall.png 2800w">
  <img alt="The pond wall" width="700" height="394" role="presentation">
</picture><figcaption>The pond wall after the second summer.</figcaption></figure>
${prose.split("\n").slice(2, 4).join("\n")}
<figure class="wp-block-image"><button class="lightbox-trigger" type="button"><img src="https://img.gazette.example/uploads/new-wheel.jpg" alt="The new wheel"></button><figcaption>New oak on the old shaft.</figcaption></figure>
${prose.split("\n").slice(4).join("\n")}
${opts.extra ?? ""}
</article></main>
<footer><p>The Fennick Gazette is not a real newspaper.</p></footer>
</body></html>`;

{
  const out = extractFromHtml(page({ og: "https://img.gazette.example/social/tide-mill-card.jpg" }), BASE);
  const stored = imageSources(out.contentHtml);
  check("pipeline: the article still extracts", out.wordCount > 150 && /tide mill/i.test(out.title), `${out.wordCount} words`);
  check(
    "pipeline: the <picture> figure is stored with a src, the widest within 1600, not webp",
    stored.includes("https://img.gazette.example/fit:1400/pond-wall.png"),
    JSON.stringify(stored)
  );
  check("pipeline: the button-wrapped figure is stored", stored.includes("https://img.gazette.example/uploads/new-wheel.jpg"), JSON.stringify(stored));
  check("pipeline: both captions are still under their pictures", /pond wall after the second summer/.test(out.contentHtml) && /New oak on the old shaft/.test(out.contentHtml));
  check("pipeline: the avatar is not stored", !stored.some((s) => /avatars/.test(s)), JSON.stringify(stored));
  check("pipeline: exactly the two pictures", stored.length === 2, JSON.stringify(stored));
  check(
    "pipeline: the allow list did not widen (no srcset, picture, source, button)",
    !/srcset|<picture|<source|<button/i.test(out.contentHtml),
    out.contentHtml.slice(0, 300)
  );
  check("pipeline: leadImage is the page's og:image", out.leadImage === "https://img.gazette.example/social/tide-mill-card.jpg", String(out.leadImage));
  check(
    "pipeline: the reader is offered the top picture, which the body lacks",
    leadImageToShow({ leadImage: out.leadImage, contentHtml: out.contentHtml }) === "https://img.gazette.example/social/tide-mill-card.jpg"
  );
}
{
  // The og:image is another cut of a picture the body already has.
  const out = extractFromHtml(page({ og: "https://img.gazette.example/fit:1200/pond-wall.png" }), BASE);
  check("pipeline: no top picture when the body already holds it", leadImageToShow({ leadImage: out.leadImage, contentHtml: out.contentHtml }) === null);
}
{
  const bad = extractFromHtml(page({ og: "javascript:alert(1)" }), BASE);
  check("lead: a script address is not stored as leadImage", bad.leadImage === null, String(bad.leadImage));
  const data = extractFromHtml(page({ og: "data:image/png;base64,iVBORw0KGgo=" }), BASE);
  check("lead: a data: address is not stored as leadImage", data.leadImage === null, String(data.leadImage));
  const relative = extractFromHtml(page({ og: "/social/card.jpg" }), BASE);
  check("lead: a relative address is resolved against the page", relative.leadImage === "https://gazette.example/social/card.jpg", String(relative.leadImage));
}
{
  // No og:image: the fallback is the first image in the article, which must
  // now be a real picture and not the 32px avatar that precedes it.
  const out = extractFromHtml(page(), BASE);
  check("lead: without og:image, the first real article picture, not the avatar", out.leadImage === "https://img.gazette.example/fit:1400/pond-wall.png", String(out.leadImage));
}
{
  // What the sanitizer refuses is still refused when the pre-pass put it there.
  const out = extractFromHtml(
    page({ extra: `<figure><img alt="trap" srcset="javascript:steal() 1200w"><figcaption>Not a picture.</figcaption></figure><p><img src="x" onerror="steal()" srcset="https://img.gazette.example/ok.jpg 800w"></p>` }),
    BASE
  );
  check("pipeline: no script address and no handler reaches stored HTML", !/javascript:|onerror/i.test(out.contentHtml), out.contentHtml.slice(-400));
}

{
  // Figures between the paragraphs, each in a wrapper whose class says "media",
  // and a promo card after the text that must not ride in with them.
  const charts = ["tide-heights", "milling-hours"].map(
    (name, i) =>
      `<div class="gz_media-column" data-type="image" data-width="full-width"><figure class="gz_imageWithCaption"><img alt="Chart ${i + 1}" src="https://img.gazette.example/charts/${name}-2880.png" srcset="https://img.gazette.example/charts/${name}-720.png 720w, https://img.gazette.example/charts/${name}-1440.png 1440w, https://img.gazette.example/charts/${name}-2880.png 2880w"><figcaption>Caption of chart ${i + 1}, which Readability used to delete with its picture.</figcaption></figure></div>`
  );
  const paragraphs = prose.split("\n");
  const html = `<!doctype html><html lang="en"><head><title>Five hours in twelve | The Fennick Gazette</title></head><body>
<main><article><h1>Five hours in twelve</h1>
<div class="gz_body">
${paragraphs.slice(0, 2).join("\n")}
${charts[0]}
${paragraphs.slice(2, 4).join("\n")}
${charts[1]}
${paragraphs.slice(4).join("\n")}
</div>
<div class="related-media"><a href="/stories/another"><figure><img src="https://img.gazette.example/promos/another-story.jpg" alt=""></figure><h3>More from the Gazette</h3></a></div>
</article></main></body></html>`;
  const out = extractFromHtml(html, BASE);
  const stored = imageSources(out.contentHtml);
  check(
    "pipeline: figures in a 'media' wrapper are stored, at the 1440 candidate",
    stored.length === 2 &&
      stored[0] === "https://img.gazette.example/charts/tide-heights-1440.png" &&
      stored[1] === "https://img.gazette.example/charts/milling-hours-1440.png",
    JSON.stringify(stored)
  );
  check("pipeline: their captions come back with them", /Caption of chart 1/.test(out.contentHtml) && /Caption of chart 2/.test(out.contentHtml));
  check("pipeline: each chart is still between the paragraphs it sat between", out.contentHtml.indexOf("tide-heights") < out.contentHtml.indexOf("five hours of milling") && out.contentHtml.indexOf("five hours of milling") < out.contentHtml.indexOf("milling-hours"));
  check("pipeline: the promo card does not ride in", !stored.some((x) => /promos/.test(x)) && !/More from the Gazette/.test(out.contentHtml), JSON.stringify(stored));
  check("pipeline: still nothing the allow list forbids", !/srcset|data-type|data-width/i.test(out.contentHtml));
}

// ── What a release must never let in (RELEASE's review, 2026-12-06) ──

{
  // One block in the middle of an otherwise plain article, through the whole pipeline.
  const paragraphs = prose.split("\n");
  const articleWith = (block: string) =>
    extractFromHtml(
      `<!doctype html><html lang="en"><head><title>Five hours in twelve | The Fennick Gazette</title></head><body><main><article><h1>Five hours in twelve</h1>
${paragraphs.slice(0, 3).join("\n")}
${block}
${paragraphs.slice(3).join("\n")}
</article></main></body></html>`,
      BASE
    );
  const fig = (name: string, caption = "") =>
    `<figure><img src="https://img.gazette.example/blocks/${name}.jpg" alt="">${caption ? `<figcaption>${caption}</figcaption>` : ""}</figure>`;
  const kept = (block: string) => imageSources(articleWith(block).contentHtml).length;

  check("block: the fault itself, a figure in a 'media' wrapper, is stored", kept(`<div class="media-column">${fig("chart", "What the chart shows.")}</div>`) === 1);

  const never: Array<[string, string, RegExp?]> = [
    ["a hidden wrapper", `<div hidden>${fig("hidden")}</div>`],
    ["a display:none wrapper", `<div style="display:none">${fig("display-none")}</div>`],
    ["an aria-hidden wrapper", `<div aria-hidden="true">${fig("aria-hidden")}</div>`],
    ["a sponsored wrapper, picture or caption", `<div class="sponsored">${fig("boots", "Sponsored: buy boots")}</div>`, /buy boots/],
    ["a related-posts wrapper, picture or link text", `<div class="related-posts">${fig("other-story", `<a href="/stories/another">Read next: the lifeboat that never launched</a>`)}</div>`, /lifeboat that never launched/],
    ["a sidebar holding a promo", `<div class="sidebar"><div class="promo">${fig("promo")}</div></div>`],
    // The same six, each also called "media": the name must not buy them in.
    ["a hidden 'media' wrapper", `<div class="media-column" hidden>${fig("hidden-media")}</div>`],
    ["a 'media' wrapper styled display: none", `<div class="media-column" style="margin:0; display: none">${fig("display-none-media")}</div>`],
    ["a 'media' wrapper styled visibility:hidden", `<div class="media-column" style="visibility:hidden">${fig("visibility-hidden-media")}</div>`],
    ["an aria-hidden 'media' wrapper", `<div class="media-column" aria-hidden="true">${fig("aria-hidden-media")}</div>`],
    ["a 'media' wrapper inside a hidden block", `<div hidden><div class="media-column">${fig("hidden-ancestor")}</div></div>`],
    ["a 'media' wrapper inside a display:none block", `<div style="display:none"><div class="media-column">${fig("display-none-ancestor")}</div></div>`],
    ["a 'sponsored media' wrapper", `<div class="sponsored media">${fig("boots-media", "Sponsored: buy boots")}</div>`, /buy boots/],
    ["a 'related-media' wrapper", `<div class="related-media">${fig("other-story-media", `<a href="/stories/another">Read next: the lifeboat that never launched</a>`)}</div>`, /lifeboat that never launched/],
    ["a sidebar holding a 'media' wrapper", `<div class="sidebar"><div class="media">${fig("sidebar-media")}</div></div>`],
    ["a 'social-media' wrapper", `<div class="social-media">${fig("social")}</div>`],
    ["a hidden figure in a 'media' wrapper", `<div class="media-column"><figure hidden><img src="https://img.gazette.example/blocks/hidden-figure.jpg" alt=""></figure></div>`],
  ];
  for (const [name, block, text] of never) {
    const out = articleWith(block);
    const stored = imageSources(out.contentHtml);
    check(`block: never stored: ${name}`, stored.length === 0 && !(text && text.test(out.contentHtml)), `${JSON.stringify(stored)} ${text && text.test(out.contentHtml) ? "(text stored)" : ""}`);
  }
  check("block: the article around a refused block is whole", articleWith(never[0][1]).wordCount === articleWith("").wordCount);
}

// ── pictureKey / samePicture ─────────────────────────────────────────

check("key: extension and size suffix are dropped", pictureKey("https://x.example/wp/tombs1-1152x648.jpg") === "tombs1");
check("key: -scaled is dropped", pictureKey("https://x.example/wp/Lede-scaled.webp") === "lede");
check(
  "key: an address ending in an encoded address uses the inner file name",
  pictureKey("https://cdn.example/image/fetch/w_1200,h_675,c_fill/https%3A%2F%2Fmedia.example%2Fpublic%2Fimages%2F7c1e9a52-chart_1456x1670.png") === "7c1e9a52-chart"
);
check("key: not an address at all", pictureKey("not a url") === null);

check(
  "same: one photograph under two size paths",
  samePicture(
    "https://ichef.example/ace/branded_news/1200/cpsprodpb/92cf/live/21cd1f00-ed7a-11f1.jpg",
    "https://ichef.example/ace/standard/960/cpsprodpb/92cf/live/21cd1f00-ed7a-11f1.jpg"
  )
);
check(
  "same: a social cut and a lede cut of one picture",
  samePicture(
    "https://mag.example/uploads/ColdResistance-crOlgaAleksandrova-Social.jpg",
    "https://mag.example/uploads/ColdResistance-crOlgaAleksandrova-Lede-scaled.webp"
  )
);
check("same: numbered pictures of one series are different pictures", !samePicture("https://blog.example/uploads/nicola-9.jpeg", "https://blog.example/uploads/nicola-11.jpeg"));
check(
  "same: two uploads from one day, named by serial, are different pictures",
  !samePicture(
    "https://images.example/files/776264/original/file-20261204-62-6tuj6s.jpg?rect=0%2C299",
    "https://images.example/files/776265/original/file-20261204-62-79lw2y.jpg?w=754"
  )
);
check("same: a short common name on two sites proves nothing", !samePicture("https://a.example/img/image.jpg", "https://b.example/img/image.jpg"));
check("same: identical addresses, however short the name", samePicture("https://a.example/1.jpg", "https://a.example/1.jpg"));
check("same: unrelated pictures", !samePicture("https://media.example/photos/GettyImages-1245691514.jpg", "https://media.example/photos/Tidal%20Music.jpg"));
check("same: query strings do not make a different picture", samePicture("https://img.example/essay-nn11525145.jpg?width=1200", "https://img.example/essay-nn11525145.jpg?width=3840&quality=75"));

// ── imageSources / leadImageToShow ───────────────────────────────────

check(
  "sources: reads every src, entities decoded",
  JSON.stringify(imageSources(`<p><img alt="a" src="https://x.example/a.jpg?w=1&amp;h=2" loading="lazy"></p><img src="https://x.example/b.png">`)) ===
    JSON.stringify(["https://x.example/a.jpg?w=1&h=2", "https://x.example/b.png"])
);

const body = `<p>Text.</p><img src="https://x.example/body-picture-one.jpg">`;
const lead = "https://x.example/the-hero-picture.jpg";
check("show: a lead the body lacks", leadImageToShow({ leadImage: lead, contentHtml: body }) === lead);
check("show: an article with no images at all still gets its lead", leadImageToShow({ leadImage: lead, contentHtml: "<p>Text only.</p>" }) === lead);
check("show: nothing while there is no article", leadImageToShow({ leadImage: lead, contentHtml: null }) === null);
check("show: nothing without a lead", leadImageToShow({ leadImage: null, contentHtml: body }) === null);
check("show: never on a digest", leadImageToShow({ leadImage: lead, contentHtml: body, digest: true }) === null);
check("show: never on a discussion (a forum's og:image is its logo)", leadImageToShow({ leadImage: lead, contentHtml: body, kind: "conversation" }) === null);
check("show: on an ordinary article kind", leadImageToShow({ leadImage: lead, contentHtml: body, kind: "article", digest: false }) === lead);
check(
  "show: a stored lead that is not http(s) is never drawn (rows from before the scheme check)",
  leadImageToShow({ leadImage: "javascript:alert(1)", contentHtml: body }) === null &&
    leadImageToShow({ leadImage: "data:image/png;base64,AAAA", contentHtml: body }) === null &&
    leadImageToShow({ leadImage: "/relative.jpg", contentHtml: body }) === null
);
check(
  "show: a video card, whose body already shows its thumbnail",
  leadImageToShow({
    leadImage: "https://i.ytimg.example/vi/abc123defgh/hqdefault.jpg",
    contentHtml: `<p><a href="https://video.example/watch"><img src="https://i.ytimg.example/vi/abc123defgh/hqdefault.jpg" alt="Video thumbnail"></a></p>`,
  }) === null
);

console.log(failed ? `\n${failed} of ${count} FAILED` : `\nall ${count} passed`);
process.exit(failed ? 1 : 0);
