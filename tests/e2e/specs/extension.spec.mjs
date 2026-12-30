import { test, expect, chromium } from "@playwright/test";
import { NEWS, waitForItem, extracted } from "./support.mjs";

/**
 * The browser extension, loaded unpacked from the repo's extension/ folder
 * (run.sh mounts it at /extension) into desktop Chromium.
 *
 * What this is here to hold: the manifest asks for no site access at all.
 * The settings check and the save both reach the server only because
 * /api/capture answers cross-origin requests, and the toolbar button learns
 * the page's address only through activeTab.
 */

const EXT = "/extension";
const SERVER = "http://127.0.0.1:3000";

// An extension needs a browser profile of its own; the phone context the
// other specs use cannot load one.
let ext;

test.beforeEach(async () => {
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      // Lets the test press the toolbar button (Extensions.triggerAction).
      "--enable-unsafe-extension-debugging",
    ],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  ext = { context, worker, id: new URL(worker.url()).host };
});

test.afterEach(async () => {
  await ext?.context.close();
  ext = undefined;
});

async function newToken(request) {
  const res = await request.post("/api/tokens", { data: { name: "e2e extension" } });
  expect(res.status(), "POST /api/tokens").toBe(201);
  return (await res.json()).token;
}

async function openOptions() {
  const page = await ext.context.newPage();
  await page.goto(`chrome-extension://${ext.id}/options.html`);
  return page;
}

/** Presses the extension's toolbar button on the tab showing `url`. */
async function pressToolbarButton(url) {
  const cdp = await ext.context.browser().newBrowserCDPSession();
  const { targetInfos } = await cdp.send("Target.getTargets", { filter: [{ type: "tab" }] });
  const tab = targetInfos.find((t) => t.url === url);
  expect(tab, `a tab showing ${url}`).toBeTruthy();
  await cdp.send("Extensions.triggerAction", { id: ext.id, targetId: tab.targetId });
}

test("the extension holds no site access, and its settings page checks the token", async ({ request }) => {
  const granted = await ext.worker.evaluate(() => chrome.permissions.getAll());
  expect(granted.origins).toEqual([]);
  expect(granted.permissions.sort()).toEqual(["activeTab", "contextMenus", "notifications", "storage"]);

  const options = await openOptions();
  await options.fill("#serverUrl", SERVER);
  await options.fill("#token", "rr_not-a-token");
  await options.click("#save");
  await expect(options.locator("#status")).toHaveText("Couldn't verify: Token rejected");
  expect(await ext.worker.evaluate(() => chrome.storage.sync.get(["serverUrl", "token"]))).toEqual({});

  await options.fill("#token", await newToken(request));
  await options.click("#save");
  await expect(options.locator("#status")).toHaveText("Saved and verified.");
});

test("the toolbar button saves the page in the current tab", async ({ request }) => {
  const options = await openOptions();
  await options.fill("#serverUrl", `${SERVER}/`);
  await options.fill("#token", await newToken(request));
  await options.click("#save");
  await expect(options.locator("#status")).toHaveText("Saved and verified.");

  const link = `${NEWS}/articles/saved-by-the-extension`;
  const page = await ext.context.newPage();
  await page.goto(link);
  await page.bringToFront();
  await pressToolbarButton(link);

  const item = await waitForItem({ request }, link, extracted);
  expect(item.title).toContain("Saved by the extension");
  await expect
    .poll(() => ext.worker.evaluate(() => chrome.action.getBadgeText({})), { timeout: 5_000, intervals: [100] })
    .toBe("✓");
});

test("with no settings, the toolbar button opens the settings page and saves nothing", async ({ request }) => {
  const link = `${NEWS}/articles/not-saved-without-settings`;
  const page = await ext.context.newPage();
  await page.goto(link);
  await page.bringToFront();
  const opened = ext.context.waitForEvent("page");
  await pressToolbarButton(link);
  await expect(await opened).toHaveURL(`chrome-extension://${ext.id}/options.html`);
  const res = await request.get("/api/items?status=unread");
  expect((await res.json()).items.filter((i) => i.url === link)).toHaveLength(0);
});
