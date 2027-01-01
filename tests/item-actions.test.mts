/**
 * The core actions on an item: one definition for the row and the reader.
 *
 * The rule (2027-01-01): inside an article the reader offers what the
 * article's row offers in the list: share, star, tick, delete. This holds the
 * definition, the sending and queueing both places share, how a change waiting
 * in the outbox is shown, and, by reading the source, that neither place draws
 * a button of its own.
 */

import { readFileSync, readdirSync } from "node:fs";
import {
  itemActions,
  patchFor,
  listFor,
  isQueueable,
  sendPatch,
  sendDelete,
  withPending,
  listWithPending,
  type ActionDeps,
  type ItemActionState,
} from "../src/lib/item-actions.ts";
import type { OutboxOp } from "../src/lib/outbox.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const state = (over: Partial<ItemActionState> = {}): ItemActionState => ({
  digest: false,
  status: "unread",
  starred: false,
  ...over,
});
const ids = (s: ItemActionState) => itemActions(s, "T").map((a) => a.id);
const labels = (s: ItemActionState) => itemActions(s, "T").map((a) => a.label);
const icons = (s: ItemActionState) => itemActions(s, "T").map((a) => a.icon);

// ── What an item offers ───────────────────────────────────────────
check("an unread article: share, star, tick, delete, in that order",
  same(ids(state()), ["share", "star", "tick", "delete"]));
check("its wording",
  same(labels(state()), ["Share “T” with a group", "Star", "Mark as done", "Delete"]),
  JSON.stringify(labels(state())));
check("its icons", same(icons(state()), ["people", "star", "check", "trash"]));
check("a starred article offers to remove the star, and shows it on",
  labels(state({ starred: true }))[1] === "Remove star" &&
    itemActions(state({ starred: true }), "T")[1].active === true &&
    itemActions(state(), "T")[1].active === false);
check("an archived article offers the way back, with the undo icon",
  labels(state({ status: "archived" }))[2] === "Move back to queue" &&
    icons(state({ status: "archived" }))[2] === "undo");
check("an archived article still has all four",
  same(ids(state({ status: "archived" })), ["share", "star", "tick", "delete"]));
check("a digest has no share, and keeps star, tick, delete",
  same(ids(state({ digest: true })), ["star", "tick", "delete"]));
check("an archived, starred digest likewise",
  same(ids(state({ digest: true, status: "archived", starred: true })), ["star", "tick", "delete"]));
for (const s of [state(), state({ starred: true }), state({ status: "archived" }), state({ digest: true })]) {
  const actions = itemActions(s, "T");
  check(`only delete asks first, and it asks "Delete?" (${JSON.stringify(s)})`,
    actions.every((a) => (a.id === "delete" ? a.confirm === "Delete?" && a.danger : a.confirm === null && !a.danger)));
}

// ── What star and tick ask for ────────────────────────────────────
check("star asks for the opposite, as an absolute value",
  same(patchFor("star", state()), { starred: true }) &&
    same(patchFor("star", state({ starred: true })), { starred: false }));
check("tick archives an unread article and requeues an archived one",
  same(patchFor("tick", state()), { status: "archived" }) &&
    same(patchFor("tick", state({ status: "archived" })), { status: "unread" }));
check("both can be queued offline", isQueueable(patchFor("star", state())) && isQueueable(patchFor("tick", state())));
check("a move and a retry cannot", !isQueueable({ move: "up" }) && !isQueueable({ retry: true }));
check("after tick or delete the reader goes to the list the article was in",
  listFor("unread") === "/" && listFor("archived") === "/archive");

// ── Sending, and queueing when there is no connection ─────────────
type Sent = { url: string; init: RequestInit };
function deps(over: {
  online?: boolean;
  respond?: (sent: Sent) => Promise<Response> | Response;
} = {}): ActionDeps & { sent: Sent[]; queued: OutboxOp[] } {
  const sent: Sent[] = [];
  const queued: OutboxOp[] = [];
  return {
    sent,
    queued,
    online: () => over.online ?? true,
    send: async (url, init) => {
      sent.push({ url, init });
      return over.respond ? over.respond({ url, init }) : Response.json({ ok: true });
    },
    enqueue: async (op) => {
      queued.push(op);
    },
    isNetworkError: (err) => err instanceof TypeError,
  };
}
const networkDown = () => {
  throw new TypeError("Failed to fetch");
};

{
  const d = deps();
  const r = await sendPatch(d, "a1", { starred: true });
  check("online: one PATCH to the item, and it is done",
    r.outcome === "done" && d.sent.length === 1 && d.sent[0].url === "/api/items/a1" &&
      d.sent[0].init.method === "PATCH" && d.sent[0].init.body === JSON.stringify({ starred: true }) &&
      d.queued.length === 0);
}
{
  const d = deps({ online: false });
  const r = await sendPatch(d, "a1", { status: "archived" });
  check("known offline: queued at once, nothing sent",
    r.outcome === "queued" && d.sent.length === 0 &&
      same(d.queued, [{ kind: "patch-item", itemId: "a1", body: { status: "archived" } }]));
}
{
  const d = deps({ online: false });
  const r = await sendPatch(d, "a1", { move: "up" });
  check("known offline, not queueable: says it needs a connection, queues nothing",
    r.outcome === "error" && /needs a connection/.test(r.message) && d.queued.length === 0 && d.sent.length === 0);
}
{
  const d = deps({ respond: networkDown });
  const r = await sendPatch(d, "a1", { starred: false });
  check("the network fails mid-request: queued",
    r.outcome === "queued" && same(d.queued, [{ kind: "patch-item", itemId: "a1", body: { starred: false } }]));
}
{
  const d = deps({ respond: networkDown });
  const r = await sendPatch(d, "a1", { retry: true });
  check("the network fails mid-request, not queueable: an error, nothing queued",
    r.outcome === "error" && /offline/.test(r.message) && d.queued.length === 0);
}
{
  const d = deps({ respond: () => Response.json({ error: "Not found" }, { status: 404 }) });
  const r = await sendPatch(d, "a1", { starred: true });
  check("a server refusal is an error with the server's words, never queued",
    r.outcome === "error" && r.message === "Not found" && d.queued.length === 0);
}
{
  const d = deps({ respond: () => new Response("<html>", { status: 500 }) });
  const r = await sendPatch(d, "a1", { starred: true });
  check("a refusal with no readable body still ends as an error",
    r.outcome === "error" && r.message === "Something went wrong" && d.queued.length === 0);
}
{
  const d = deps({ respond: () => { throw new Error("boom"); } });
  const r = await sendPatch(d, "a1", { starred: true });
  check("an unexpected failure is an error, not a throw", r.outcome === "error" && r.message === "boom");
}
{
  const d = deps();
  const r = await sendDelete(d, "a1");
  check("delete online: one DELETE to the item",
    r.outcome === "done" && d.sent.length === 1 && d.sent[0].url === "/api/items/a1" && d.sent[0].init.method === "DELETE");
}
{
  const d = deps({ online: false });
  const r = await sendDelete(d, "a1");
  check("delete offline: queued, nothing sent",
    r.outcome === "queued" && d.sent.length === 0 && same(d.queued, [{ kind: "delete-item", itemId: "a1" }]));
}
{
  const d = deps({ respond: networkDown });
  const r = await sendDelete(d, "a1");
  check("delete when the network fails mid-request: queued", r.outcome === "queued" && d.queued.length === 1);
}
{
  const d = deps({ respond: () => Response.json({ error: "Not found" }, { status: 404 }) });
  const r = await sendDelete(d, "a1");
  check("delete refused by the server: an error, never queued",
    r.outcome === "error" && r.message === "Could not delete" && d.queued.length === 0);
}

// ── Changes waiting in the outbox, shown as done ──────────────────
const star = (itemId: string, starred: boolean): OutboxOp => ({ kind: "patch-item", itemId, body: { starred } });
const status = (itemId: string, s: string): OutboxOp => ({ kind: "patch-item", itemId, body: { status: s } });
const del = (itemId: string): OutboxOp => ({ kind: "delete-item", itemId });
const base = { status: "unread", starred: false };

check("nothing waiting: unchanged", same(withPending(base, [], "a"), { ...base, deleted: false }));
check("a waiting star shows", withPending(base, [star("a", true)], "a").starred === true);
check("a waiting tick shows", withPending(base, [status("a", "archived")], "a").status === "archived");
check("a waiting delete shows", withPending(base, [del("a")], "a").deleted === true);
check("the last of several wins",
  withPending(base, [star("a", true), star("a", false), status("a", "archived"), status("a", "unread")], "a").starred === false &&
    withPending(base, [status("a", "archived"), status("a", "unread")], "a").status === "unread");
check("another item's changes are ignored",
  same(withPending(base, [star("b", true), del("b"), status("b", "archived")], "a"), { ...base, deleted: false }));
check("a waiting capture and a waiting progress change nothing here",
  same(withPending(base, [{ kind: "capture", url: "https://x.test/" }, { kind: "patch-item", itemId: "a", body: { progress: 0.5 } }], "a"),
    { ...base, deleted: false }));
check("a status that is not one of the two is ignored",
  withPending(base, [status("a", "gone")], "a").status === "unread");
check("the input is not changed", base.starred === false && base.status === "unread");

{
  const list = [
    { id: "a", title: "A", status: "unread", starred: false },
    { id: "b", title: "B", status: "unread", starred: false },
    { id: "c", title: "C", status: "unread", starred: false },
    { id: "d", title: "D", status: "unread", starred: false },
  ];
  const shown = listWithPending(list, [del("a"), status("b", "archived"), star("c", true)], "unread");
  check("the queue: a deleted row and a ticked row are gone, a starred row shows its star",
    same(shown.map((i) => i.id), ["c", "d"]) && shown[0].starred === true && shown[1].starred === false);
  check("rows keep their other fields and gain none",
    same(shown[0], { id: "c", title: "C", status: "unread", starred: true }));
  check("nothing waiting: the same rows", same(listWithPending(list, [], "unread"), list));
  check("ticked and ticked back: still in the queue",
    same(listWithPending(list, [status("b", "archived"), status("b", "unread")], "unread").map((i) => i.id), ["a", "b", "c", "d"]));
  const archive = [{ id: "x", title: "X", status: "archived", starred: true }];
  check("the archive: a row moved back to the queue is gone from it",
    listWithPending(archive, [status("x", "unread")], "archived").length === 0);
  check("the list given is not changed", list.length === 4 && list[2].starred === false);
}

// ── Neither place draws its own buttons ───────────────────────────
const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const row = src("components/ItemRow.tsx");
const readerPage = src("app/read/[id]/page.tsx");
const readerControls = src("components/ReaderControls.tsx");
const readerActions = src("components/ReaderActions.tsx");
const shared = src("components/ItemActions.tsx");
const share = src("components/ShareToGroup.tsx");

check("the shared component draws what the definition returns", /itemActions\(item, item\.title\)\.map\(/.test(shared));
check("the row draws the shared component", /<ItemActions\b/.test(row));
check("the reader draws the shared component", /<ItemActions\b/.test(readerActions) && /<ReaderActions \/>/.test(readerPage));
check("the reader shows them twice: in the bar and at the end of the article",
  (readerPage.match(/<ReaderActions \/>/g) ?? []).length === 2);

const OWN_BUTTON = /\b(Star|Check|Undo|Trash|People)\b[^\n]*from "@\/components\/icons"|ShareToGroup|Mark as done|Move back to queue|Remove star|aria-label="Delete"|"Delete\?"|Requeue/;
for (const [name, text] of [
  ["ItemRow.tsx", row],
  ["read/[id]/page.tsx", readerPage],
  ["ReaderControls.tsx", readerControls],
  ["ReaderActions.tsx", readerActions],
] as const) {
  const hit = text.match(OWN_BUTTON);
  check(`${name} has no action button, icon or wording of its own`, !hit, hit?.[0]);
}

// Every component is read, so a new place that grows its own copy is caught.
{
  const dir = new URL("../src/components/", import.meta.url);
  const users = readdirSync(dir)
    .filter((f) => f.endsWith(".tsx") && f !== "ShareToGroup.tsx")
    .filter((f) => /\bShareToGroup\b/.test(readFileSync(new URL(f, dir), "utf8")));
  check("only the shared component opens the share panel", same(users, ["ItemActions.tsx"]), users.join(", "));
}

check("the check above would catch a hand-written button",
  OWN_BUTTON.test('import { Star } from "@/components/icons";') && OWN_BUTTON.test('label="Mark as done"') &&
    OWN_BUTTON.test("<ShareToGroup url={u} />"));

// ── Sharing can give up, and says when it needs a connection ──────
check("the share panel never uses a bare fetch", !/(?<![A-Za-z])fetch\(/.test(share), share.match(/.*(?<![A-Za-z])fetch\(.*/)?.[0]);
check("it sends through netFetch, twice", (share.match(/\bnetFetch\(/g) ?? []).length === 2);
check("offline it says sharing needs a connection",
  /SHARE_OFFLINE = "Sharing needs a connection\."/.test(share) && /isNetworkError\(err\) \? "offline"/.test(share));
check("the reader's own code sends only through the shared functions",
  !/(?<![A-Za-z])fetch\(/.test(readerActions.replace(/netFetch\(/g, "")) && /sendPatch\(actionDeps/.test(readerActions) &&
    /sendDelete\(actionDeps/.test(readerActions));

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
