/**
 * Inside an article, the reader offers what the article's row offers in the
 * list: share, star, tick, delete. Each is done here from inside an article,
 * online and with the network off, and the buttons of a row and of the reader
 * are compared for the same article.
 *
 * A digest is not covered here (making one needs week-old items); its set is
 * held by tests/item-actions.test.mts.
 */

import { mkdirSync } from "node:fs";
import { test, expect } from "@playwright/test";
import {
  NEWS, share, waitForItem, extracted, row, reader, workerInControl, serverItem,
} from "./support.mjs";

const SHOTS = `${process.env.E2E_OUT ?? "."}/shots`;
const SHARE = /^Share “.+” with a group$/;

async function save(page, slug) {
  const link = `${NEWS}/articles/${slug}`;
  if (!(await serverItem(page, link))) await share(page, link);
  return waitForItem(page, link, extracted);
}

/** The names of the action buttons in one place, in the order drawn. */
async function names(scope) {
  const buttons = scope.locator("[data-item-actions]").first().getByRole("button");
  await expect(buttons.first()).toBeVisible();
  return buttons.evaluateAll((all) => all.map((b) => b.getAttribute("aria-label") ?? b.textContent.trim()));
}

const bar = (page) => page.locator("header");
const ending = (page) => page.locator("article");

async function openArticle(page, item, marker) {
  await page.goto(`/read/${item.id}`);
  await expect(reader(page)).toContainText(marker);
}

async function patch(page, item, body) {
  const res = await page.request.patch(`/api/items/${item.id}`, { data: body });
  expect(res.status(), `PATCH ${JSON.stringify(body)}`).toBe(200);
}

test("a row and the reader offer the same actions for the same article", async ({ page }) => {
  const item = await save(page, "same-actions-inside-and-out");
  const title = /Same actions inside and out/;
  const marker = "Marker sentence for /articles/same-actions-inside-and-out.";

  const compare = async (list, expected) => {
    await page.goto(list);
    const onRow = await names(row(page, title));
    await openArticle(page, item, marker);
    // The page may be the worker's copy from before the change; the reader
    // asks the server and corrects itself, so wait for the expected set.
    await expect.poll(() => names(bar(page))).toEqual(onRow);
    await expect.poll(() => names(ending(page))).toEqual(onRow);
    // The share button is named after the article, whatever its stored title.
    expect(onRow[0]).toMatch(SHARE);
    expect(onRow.slice(1)).toEqual(expected);
  };

  await compare("/", ["Star", "Mark as done", "Delete"]);

  await patch(page, item, { starred: true });
  await compare("/", ["Remove star", "Mark as done", "Delete"]);

  await patch(page, item, { status: "archived" });
  await compare("/archive", ["Remove star", "Move back to queue", "Delete"]);
  await expect(page.getByRole("link", { name: "← Archive" })).toBeVisible();
});

test("star inside an article: it stays on the page and reaches the server", async ({ page }) => {
  const item = await save(page, "starred-from-inside");
  const marker = "Marker sentence for /articles/starred-from-inside.";
  await openArticle(page, item, marker);

  await bar(page).getByRole("button", { name: "Star", exact: true }).click();
  // Both sets on the page agree at once.
  await expect(bar(page).getByRole("button", { name: "Remove star" })).toBeVisible();
  await expect(ending(page).getByRole("button", { name: "Remove star" })).toBeVisible();
  await expect(reader(page)).toContainText(marker);
  await waitForItem(page, item.url, (i) => i.starred === true);

  // Opened again, from whatever copy the worker holds, it is still starred.
  await openArticle(page, item, marker);
  await expect(bar(page).getByRole("button", { name: "Remove star" })).toBeVisible();

  // And off again, from the set at the end of the article.
  await ending(page).getByRole("button", { name: "Remove star" }).click();
  await expect(bar(page).getByRole("button", { name: "Star", exact: true })).toBeVisible();
  await waitForItem(page, item.url, (i) => i.starred === false);
});

test("tick inside an article goes back to the list it was in, both ways", async ({ page }) => {
  const item = await save(page, "ticked-from-inside");
  const title = /Ticked from inside/;
  const marker = "Marker sentence for /articles/ticked-from-inside.";

  await openArticle(page, item, marker);
  await expect(page.getByRole("link", { name: "← Queue" })).toBeVisible();
  await ending(page).getByRole("button", { name: "Mark as done" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByPlaceholder("Search, or paste a link to save")).toBeVisible();
  await expect(row(page, title)).toHaveCount(0);
  await waitForItem(page, item.url, (i) => i.status === "archived");

  // From the archive, the way back: it leaves the archive, and so does the reader.
  await page.goto("/archive");
  await row(page, title).getByRole("link", { name: title }).click();
  await expect(reader(page)).toContainText(marker);
  await expect(page.getByRole("link", { name: "← Archive" })).toBeVisible();
  await bar(page).getByRole("button", { name: "Move back to queue" }).click();
  await expect(page).toHaveURL(/\/archive$/);
  await expect(row(page, title)).toHaveCount(0);
  await waitForItem(page, item.url, (i) => i.status === "unread");
  await page.goto("/");
  await expect(row(page, title)).toBeVisible();
});

test("delete inside an article asks first, then leaves no dead page", async ({ page }) => {
  const item = await save(page, "deleted-from-inside");
  const title = /Deleted from inside/;
  const marker = "Marker sentence for /articles/deleted-from-inside.";
  await openArticle(page, item, marker);

  // The first tap only asks; tapping elsewhere takes the question away.
  await bar(page).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(bar(page).getByRole("button", { name: "Delete?" })).toBeVisible();
  await reader(page).click({ position: { x: 5, y: 5 } });
  await expect(bar(page).getByRole("button", { name: "Delete?" })).toHaveCount(0);
  expect(await serverItem(page, item.url), "a cancelled delete deleted").not.toBeNull();

  await bar(page).getByRole("button", { name: "Delete", exact: true }).click();
  await bar(page).getByRole("button", { name: "Delete?" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByPlaceholder("Search, or paste a link to save")).toBeVisible();
  await expect(row(page, title)).toHaveCount(0);
  await expect.poll(() => serverItem(page, item.url)).toBeNull();

  // The worker keeps no copy of the deleted article to serve.
  const res = await page.goto(`/read/${item.id}`);
  expect(res.status(), "the deleted article's page").toBe(404);
});

test("share inside an article puts it on a group's shelf, and the panel fits a phone", async ({ page }) => {
  const item = await save(page, "shared-from-inside");
  const marker = "Marker sentence for /articles/shared-from-inside.";
  const made = await page.request.post("/api/groups", { data: { name: "Plane readers" } });
  expect(made.status(), "create a group").toBe(201);
  const { group } = await made.json();

  await openArticle(page, item, marker);
  await bar(page).getByRole("button", { name: SHARE }).click();
  const choice = page.getByRole("button", { name: /Plane readers/ });
  await expect(choice).toBeVisible();

  // The whole panel is on the screen, not hanging off its left edge.
  const box = await choice.boundingBox();
  const width = page.viewportSize().width;
  expect(box.x, "panel left edge").toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, "panel right edge").toBeLessThanOrEqual(width);

  await choice.click();
  await expect(choice).toContainText("Shared ✓");
  const shelf = await page.request.get(`/api/groups/${group.id}/shares`);
  expect(shelf.status()).toBe(200);
  expect(JSON.stringify(await shelf.json())).toContain(item.url);
});

test("with the network off: star, tick and delete inside an article apply at once and land later; share says it needs a connection", async ({ page, context }) => {
  const starred = await save(page, "offline-star-inside");
  const ticked = await save(page, "offline-tick-inside");
  const deleted = await save(page, "offline-delete-inside");
  const open = (item) => openArticle(page, item, `Marker sentence for ${new URL(item.url).pathname}.`);

  // Online once: the queue downloads every article, and each is opened so the
  // worker holds its page.
  await page.goto("/");
  await workerInControl(page);
  for (const item of [starred, ticked, deleted]) await open(item);
  await page.goto("/");
  await expect(row(page, /Offline star inside/)).toBeVisible();

  await context.setOffline(true);

  // Star: stays on the page, and is still on when the cached page is reopened.
  await open(starred);
  await bar(page).getByRole("button", { name: "Star", exact: true }).click();
  await expect(bar(page).getByRole("button", { name: "Remove star" })).toBeVisible();
  await open(starred);
  await expect(bar(page).getByRole("button", { name: "Remove star" })).toBeVisible();

  // Share needs a connection and says so.
  await bar(page).getByRole("button", { name: SHARE }).click();
  await expect(page.getByText("Sharing needs a connection.")).toBeVisible();
  await page.keyboard.press("Escape");

  // Tick: back to the queue, where the article is no longer listed.
  await open(ticked);
  await bar(page).getByRole("button", { name: "Mark as done" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(row(page, /Offline star inside/)).toBeVisible();
  await expect(row(page, /Offline tick inside/)).toHaveCount(0);
  // The star made inside the article shows on its row.
  await expect(row(page, /Offline star inside/).getByRole("button", { name: "Remove star" })).toBeVisible();

  // Delete: back to the queue, gone from it.
  await open(deleted);
  await bar(page).getByRole("button", { name: "Delete", exact: true }).click();
  await bar(page).getByRole("button", { name: "Delete?" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(row(page, /Offline star inside/)).toBeVisible();
  await expect(row(page, /Offline delete inside/)).toHaveCount(0);

  // Still so after the cached queue is loaded afresh.
  await page.reload();
  await expect(row(page, /Offline star inside/)).toBeVisible();
  await expect(row(page, /Offline tick inside/)).toHaveCount(0);
  await expect(row(page, /Offline delete inside/)).toHaveCount(0);

  // The server has heard nothing yet.
  expect((await serverItem(page, starred.url)).starred).toBe(false);
  expect((await serverItem(page, ticked.url)).status).toBe("unread");
  expect(await serverItem(page, deleted.url)).not.toBeNull();

  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));

  await waitForItem(page, starred.url, (i) => i.starred === true, 30_000);
  await waitForItem(page, ticked.url, (i) => i.status === "archived", 30_000);
  await expect.poll(() => serverItem(page, deleted.url), { timeout: 30_000 }).toBeNull();
});

test("the reader's bar fits a phone (screenshots for a person to look at)", async ({ page }) => {
  mkdirSync(SHOTS, { recursive: true });
  const item = await save(page, "the-bar-on-a-phone");
  const marker = "Marker sentence for /articles/the-bar-on-a-phone.";

  const fits = async (label) => {
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow, `${label}: the page scrolls sideways`).toBeLessThanOrEqual(0);
    const width = page.viewportSize().width;
    for (const button of await bar(page).getByRole("button").all()) {
      const box = await button.boundingBox();
      expect(box.x, `${label}: a bar button is off the left edge`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${label}: a bar button is off the right edge`).toBeLessThanOrEqual(width);
    }
  };

  // The phone the suite emulates, then the narrowest common one (360 wide).
  for (const [name, size] of [["pixel7", null], ["360", { width: 360, height: 740 }]]) {
    if (size) await page.setViewportSize(size);
    await openArticle(page, item, marker);
    await fits(`${name} unread`);
    await page.screenshot({ path: `${SHOTS}/reader-bar-${name}.png` });

    await bar(page).getByRole("button", { name: "Delete", exact: true }).click();
    await expect(bar(page).getByRole("button", { name: "Delete?" })).toBeVisible();
    await fits(`${name} delete question`);
    await page.screenshot({ path: `${SHOTS}/reader-bar-${name}-delete.png` });
    await reader(page).click({ position: { x: 5, y: 5 } });

    await bar(page).getByRole("button", { name: "Display settings" }).click();
    await expect(page.getByRole("button", { name: /Copy/ })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/reader-bar-${name}-display.png` });
    await page.keyboard.press("Escape");

    await ending(page).locator("[data-item-actions]").last().scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/reader-end-${name}.png` });
  }

  // Archived: the longer back link and the delete question together.
  await patch(page, item, { status: "archived" });
  await openArticle(page, item, marker);
  await expect(page.getByRole("link", { name: "← Archive" })).toBeVisible();
  await bar(page).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(bar(page).getByRole("button", { name: "Delete?" })).toBeVisible();
  await fits("360 archived delete question");
  await page.screenshot({ path: `${SHOTS}/reader-bar-360-archived-delete.png` });
});
