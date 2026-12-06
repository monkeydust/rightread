/**
 * An article's pictures, in the reader. The page and its pictures are
 * fixtures (fixtures/server.mjs, /pictures/… and /img/…) in the shapes real
 * sites use and the reader used to lose.
 *
 * The pictures are links to the "original site", as they are in production:
 * nothing here is fetched or stored by the app's server.
 */

import { test, expect } from "@playwright/test";
import { NEWS, share, waitForItem, extracted, reader, fixtureHits } from "./support.mjs";

/** Whether an <img> has actually been decoded, not merely placed. */
const drawn = (img) => img.evaluate((el) => el.complete && el.naturalWidth > 0);

test("pictures that used to be lost are in the reader, and the avatar is not", async ({ page }) => {
  const path = "/pictures/the-tide-mill-turns-again";
  const link = `${NEWS}${path}`;
  expect(await share(page, link)).toBe("Saved to rightread");
  const item = await waitForItem(page, link, extracted);

  // Saving and extracting fetched the page and no picture: the app's server
  // stores links to pictures, not pictures.
  const whileSaving = (await fixtureHits()).filter((h) => h.path.startsWith("/img/"));
  expect(whileSaving, "pictures requested before the reader was opened").toEqual([]);

  await page.goto(`/read/${item.id}`);
  const body = reader(page);
  await expect(body).toContainText(`Marker sentence for ${path}.`);

  // Three pictures in the body: the one whose <img> had no src (now the widest
  // candidate within 1600, from the source every browser can show), the one
  // that sat inside a <button>, and the one in a wrapper whose class says
  // "media", which Readability would delete with its caption.
  const images = body.locator("img");
  await expect(images).toHaveCount(3);
  await expect(images.nth(0)).toHaveAttribute("src", `${NEWS}/img/fit-1400/pond-wall.png`);
  await expect(images.nth(1)).toHaveAttribute("src", `${NEWS}/img/new-wheel.png`);
  await expect(images.nth(2)).toHaveAttribute("src", `${NEWS}/img/fit-1440/milling-hours.png`);
  await expect(body).toContainText("The pond wall after the second summer.");
  await expect(body).toContainText("New oak on the old shaft.");
  await expect(body).toContainText("Five hours of milling in every twelve.");
  await expect(body.locator("button, picture, source")).toHaveCount(0);

  // They are lazy, so bring each into view before asking whether it drew.
  for (const img of await images.all()) {
    await img.scrollIntoViewIfNeeded();
    await expect.poll(() => drawn(img), { message: "a body picture never loaded" }).toBe(true);
  }

  // The page's top picture is above the article, and drew.
  const lead = page.locator("img.reader-lead");
  await expect(lead).toHaveCount(1);
  await expect(lead).toHaveAttribute("src", `${NEWS}/img/hero-no-referrer.png`);
  await expect.poll(() => drawn(lead), { message: "the top picture never loaded" }).toBe(true);
  expect(
    await lead.evaluate((el) => {
      const text = document.querySelector(".prose-reader");
      return Boolean(text && el.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING);
    }),
    "the top picture comes before the article text"
  ).toBe(true);

  // That picture refuses any request that says which page it is for.
  const hits = await fixtureHits();
  const heroHits = hits.filter((h) => h.host === "news.e2e.test" && h.path === "/img/hero-no-referrer.png");
  expect(heroHits.length, "the top picture was requested").toBeGreaterThan(0);
  expect(heroHits.every((h) => !h.referer), "the top picture was requested without a referrer").toBe(true);

  // The avatar is not in the article, so nothing asked for it.
  expect(hits.some((h) => h.path.includes("avatar")), "the avatar was requested").toBe(false);
});

test("a top picture that does not load leaves no broken box", async ({ page }) => {
  const path = "/pictures/broken-hero-on-the-saltings";
  const link = `${NEWS}${path}`;
  expect(await share(page, link)).toBe("Saved to rightread");
  const item = await waitForItem(page, link, extracted);

  await page.goto(`/read/${item.id}`);
  await expect(reader(page)).toContainText(`Marker sentence for ${path}.`);
  await expect(reader(page).locator("img")).toHaveCount(3);
  // The server offered it (the address is in the stored item)…
  expect(item.leadImage).toBe(`${NEWS}/img/hero-missing.png`);
  // …the picture answered 404, and the reader took it away.
  await expect(page.locator("img.reader-lead")).toHaveCount(0);
});

test("an ordinary article with no pictures gets none", async ({ page }) => {
  const link = `${NEWS}/articles/no-pictures-here`;
  expect(await share(page, link)).toBe("Saved to rightread");
  const item = await waitForItem(page, link, extracted);
  await page.goto(`/read/${item.id}`);
  await expect(reader(page)).toContainText("paid for in herring");
  await expect(page.locator("img.reader-lead")).toHaveCount(0);
  await expect(reader(page).locator("img")).toHaveCount(0);
});
