/**
 * A page the service worker never took charge of is reloaded, once, when that
 * is safe (src/lib/sw-claim.ts, src/components/ServiceWorker.tsx).
 *
 * The fault: a page that starts loading while the worker is installing for
 * the first time is not controlled when its navigation begins and does not
 * exist yet when the worker claims its pages, so nothing ever claims it.
 *
 * The first test drives that race for real. The others need the same state on
 * demand, and get it from a hard reload, which bypasses the worker by design
 * and leaves exactly the same thing behind: an active worker, and a page with
 * no controller.
 */

import { test, expect, devices } from "@playwright/test";
import { workerInControl } from "./support.mjs";

const controlled = (page) => page.evaluate(() => Boolean(navigator.serviceWorker.controller));

/**
 * Counts full loads of the page's own document from now on. The `load` event,
 * not `framenavigated`: the app's router also rewrites the address in place
 * after a load, which is a navigation but not a reload.
 */
function countLoads(page) {
  const seen = { loads: 0 };
  page.on("load", () => seen.loads++);
  return seen;
}

/** Reloads the way shift-reload does: the worker is bypassed and the page comes back uncontrolled. */
async function hardReload(page) {
  const cdp = await page.context().newCDPSession(page);
  await Promise.all([page.waitForEvent("load"), cdp.send("Page.reload", { ignoreCache: true })]);
  await cdp.detach();
}

/** Stays true for the whole period, or fails with the message. */
async function holds(check, ms, message) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    expect(await check(), message).toBe(true);
    await new Promise((r) => setTimeout(r, 250));
  }
}

test("a page that starts loading while the worker is installing ends up controlled", async ({ browser }) => {
  test.setTimeout(120_000);
  const cookie = {
    name: "authjs.session-token", value: process.env.E2E_SESSION_TOKEN, domain: "127.0.0.1",
    path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax",
  };
  let rescued = 0;
  // Four fresh installs, each navigating the moment sw.js is requested. How
  // often that loses the race depends on the machine (measured on 2026-12-06:
  // from one time in four to seven in eight), so this test alone does not
  // always catch a missing rescue. The three tests below do, every time.
  for (let attempt = 1; attempt <= 4; attempt++) {
    const context = await browser.newContext({
      ...devices["Pixel 7"], baseURL: "http://127.0.0.1:3000", serviceWorkers: "allow",
      storageState: { cookies: [cookie], origins: [] },
    });
    const page = await context.newPage();
    const workerRequested = new Promise((resolve) =>
      context.on("request", (r) => { if (r.url().endsWith("/sw.js")) resolve(); })
    );
    await page.goto("/archive");
    await workerRequested;
    await page.goto("/"); // 0 ms after registration began
    const seen = countLoads(page);

    await expect
      .poll(() => controlled(page).catch(() => false), { timeout: 20_000, message: `attempt ${attempt}: the page was never controlled` })
      .toBe(true);
    expect(seen.loads, `attempt ${attempt}: reloaded more than once`).toBeLessThanOrEqual(1);
    rescued += seen.loads;

    // And it stays put: no second reload once it is controlled.
    const before = seen.loads;
    await page.waitForTimeout(3000);
    expect(seen.loads, `attempt ${attempt}: reloaded again after being controlled`).toBe(before);
    await context.close();
  }
  test.info().annotations.push({ type: "race", description: `${rescued} of 4 pages were left uncontrolled and rescued by a reload` });
  console.log(`worker-claim: ${rescued} of 4 pages lost the race and were rescued`);
});

test("an uncontrolled page is reloaded once, and only once in a tab", async ({ page }) => {
  await page.goto("/");
  await workerInControl(page);

  await hardReload(page);
  expect(await controlled(page), "a hard reload should leave the page uncontrolled").toBe(false);
  const seen = countLoads(page);

  await expect.poll(() => controlled(page).catch(() => false), { timeout: 20_000, message: "the page was never rescued" }).toBe(true);
  expect(seen.loads).toBe(1);

  // The same thing again in the same tab: this time it is left alone.
  await hardReload(page);
  expect(await controlled(page)).toBe(false);
  const again = countLoads(page);
  await holds(async () => again.loads === 0 && !(await controlled(page)), 6000, "a second rescue reload happened in the same tab");
});

test("it waits while someone is typing, and reloads when they stop", async ({ page }) => {
  await page.goto("/");
  await workerInControl(page);
  await hardReload(page);
  const seen = countLoads(page);

  const box = page.getByPlaceholder("Search, or paste a link to save");
  await box.click();
  await box.pressSequentially("half a thought");
  await holds(async () => seen.loads === 0, 6000, "the page reloaded under the typing");
  await expect(box).toHaveValue("half a thought");
  expect(await controlled(page)).toBe(false);

  await box.fill("");
  await box.evaluate((el) => el.blur());
  await expect.poll(() => controlled(page).catch(() => false), { timeout: 20_000, message: "never rescued after typing stopped" }).toBe(true);
  expect(seen.loads).toBe(1);
});

test("it never reloads while offline, and reloads when the connection returns", async ({ page, context }) => {
  await page.goto("/");
  await workerInControl(page);
  await hardReload(page);
  await context.setOffline(true);
  const seen = countLoads(page);

  await holds(async () => seen.loads === 0, 6000, "the page reloaded while offline");
  // Still the app, not the browser's error page.
  await expect(page.getByPlaceholder("Search, or paste a link to save")).toBeVisible();

  await context.setOffline(false);
  await expect.poll(() => controlled(page).catch(() => false), { timeout: 20_000, message: "never rescued after coming back online" }).toBe(true);
  expect(seen.loads).toBe(1);
});
