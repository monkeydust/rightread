/**
 * The reading nudge — offline.
 *
 * No database, no model and no push service: the store, the model and the
 * sender are handed in. What this shows is the rules: when a nudge is due
 * (across clock changes), that it is sent once, skipped when late, silent
 * when there is nothing to say, what it says, and that it speaks only of its
 * recipient's own items. What it cannot show is a notification arriving on a
 * phone, or what a real model writes.
 */

import {
  DEFAULT_SCHEDULE,
  LATE_AFTER_MS,
  hourOf,
  isTimeZone,
  nextDue,
  parseSchedule,
  tooLate,
  windowStart,
  type Schedule,
} from "../src/lib/nudge/schedule.ts";
import {
  NUDGE_TAG,
  NUDGE_TTL_SECONDS,
  TEASER_ASK_CHARS,
  TEASER_ASK_WORDS,
  TEASER_MAX_CHARS,
  TEASER_MAX_ITEMS,
  cleanTeaser,
  nudgeItemsWhere,
  orderItems,
  plainMessage,
  teaserMessage,
  teaserPrompt,
  totalMinutes,
  type NudgeItem,
} from "../src/lib/nudge/message.ts";
import {
  runDueNudges,
  scheduleOf,
  type DueRow,
  type NudgeDeps,
  type NudgeEventInput,
  type TeaserResult,
} from "../src/lib/nudge/run.ts";
import { NOTIFICATION_TYPES, wantsType } from "../src/lib/notify/types.ts";
import { pushChannel, pushPayload, type Message } from "../src/lib/notify/core.ts";
import { TTL_SECONDS, sendPush, type PushTarget } from "../src/lib/notify/webpush.ts";
import { createECDH, randomBytes } from "node:crypto";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}
const iso = (d: Date) => d.toISOString();
const at = (s: string) => new Date(s);
const HOUR = 3_600_000;

// ── When it is due ───────────────────────────────────────────────

const london: Schedule = { frequency: "weekly", weekday: 0, minuteOfDay: 540, timeZone: "Europe/London" };

// The UK's clocks go forward on Sunday 28 March 2027 and back on 31 October.
check("due: Sunday 09:00 London in winter is 09:00 UTC",
  iso(nextDue(london, at("2027-03-15T12:00:00Z"))) === "2027-03-21T09:00:00.000Z");
check("due: the Sunday the clocks go forward it is 08:00 UTC, still 09:00 on the wall",
  iso(nextDue(london, at("2027-03-21T09:00:00Z"))) === "2027-03-28T08:00:00.000Z",
  iso(nextDue(london, at("2027-03-21T09:00:00Z"))));
check("due: in summer it stays 08:00 UTC",
  iso(nextDue(london, at("2027-03-28T08:00:00Z"))) === "2027-04-04T08:00:00.000Z");
check("due: the Sunday the clocks go back it is 09:00 UTC again",
  iso(nextDue(london, at("2027-10-24T08:00:00Z"))) === "2027-10-31T09:00:00.000Z",
  iso(nextDue(london, at("2027-10-24T08:00:00Z"))));
check("due: strictly after: at the due moment the answer is next week",
  iso(nextDue(london, at("2027-03-21T09:00:00Z"))) !== "2027-03-21T09:00:00.000Z");
check("due: a minute before, the answer is that moment",
  iso(nextDue(london, at("2027-03-21T08:59:00Z"))) === "2027-03-21T09:00:00.000Z");

const daily: Schedule = { ...london, frequency: "daily" };
{
  const a = nextDue(daily, at("2027-03-26T12:00:00Z")); // Sat 27th 09:00 GMT
  const b = nextDue(daily, a); // Sun 28th 09:00 BST
  const c = nextDue(daily, b); // Mon 29th 09:00 BST
  check("due: daily, the day the clocks go forward is 23 hours after the day before",
    iso(a) === "2027-03-27T09:00:00.000Z" && b.getTime() - a.getTime() === 23 * HOUR && c.getTime() - b.getTime() === 24 * HOUR,
    `${iso(a)} ${iso(b)} ${iso(c)}`);
  const d = nextDue(daily, at("2027-10-30T12:00:00Z")); // Sun 31st 09:00 GMT
  const e = nextDue(daily, at("2027-10-29T12:00:00Z")); // Sat 30th 09:00 BST
  check("due: daily, the day the clocks go back is 25 hours after the day before",
    d.getTime() - e.getTime() === 25 * HOUR, `${iso(e)} ${iso(d)}`);
}
check("due: daily ignores the weekday",
  iso(nextDue({ ...daily, weekday: 3 }, at("2027-01-04T10:00:00Z"))) === "2027-01-05T09:00:00.000Z");
check("due: New York, Monday 07:30, in winter (UTC-5)",
  iso(nextDue({ frequency: "weekly", weekday: 1, minuteOfDay: 450, timeZone: "America/New_York" }, at("2027-01-01T00:00:00Z"))) === "2027-01-04T12:30:00.000Z");
check("due: Auckland's Sunday morning is Saturday evening in UTC",
  iso(nextDue({ frequency: "weekly", weekday: 0, minuteOfDay: 540, timeZone: "Pacific/Auckland" }, at("2027-01-06T00:00:00Z"))) === "2027-01-09T20:00:00.000Z",
  iso(nextDue({ frequency: "weekly", weekday: 0, minuteOfDay: 540, timeZone: "Pacific/Auckland" }, at("2027-01-06T00:00:00Z"))));
check("due: a zone with a half-hour offset (Kolkata 06:00 is 00:30 UTC)",
  iso(nextDue({ frequency: "daily", weekday: 0, minuteOfDay: 360, timeZone: "Asia/Kolkata" }, at("2027-05-01T12:00:00Z"))) === "2027-05-02T00:30:00.000Z");
{
  // 01:30 does not exist in London on 28 March 2027 (01:00 jumps to 02:00).
  const gap: Schedule = { frequency: "daily", weekday: 0, minuteOfDay: 90, timeZone: "Europe/London" };
  const before = nextDue(gap, at("2027-03-27T12:00:00Z"));
  const after = nextDue(gap, before);
  check("due: a time the clocks skip still gives one nudge that night, within the hour",
    Math.abs(before.getTime() - at("2027-03-28T01:30:00Z").getTime()) <= HOUR && after.getTime() > before.getTime() + 20 * HOUR,
    `${iso(before)} then ${iso(after)}`);
}
{
  // Walk a whole year daily: always forward, always 23 to 25 hours apart.
  let t = at("2027-01-01T00:00:00Z");
  let ok = true;
  for (let i = 0; i < 366; i++) {
    const n = nextDue(daily, t);
    const gap = n.getTime() - t.getTime();
    if (i > 0 && (gap < 23 * HOUR || gap > 25 * HOUR)) ok = false;
    t = n;
  }
  check("due: a year of daily nudges, each 23 to 25 hours after the last", ok);
}
check("due: late means more than three hours after the time",
  !tooLate(at("2027-01-03T09:00:00Z"), at("2027-01-03T12:00:00Z")) && tooLate(at("2027-01-03T09:00:00Z"), at("2027-01-03T12:00:01Z")));

// ── What Settings may send ───────────────────────────────────────

check("schedule: a complete one is accepted",
  JSON.stringify(parseSchedule({ frequency: "daily", weekday: 2, minuteOfDay: 0, timeZone: "Asia/Tokyo" })) ===
    JSON.stringify({ frequency: "daily", weekday: 2, minuteOfDay: 0, timeZone: "Asia/Tokyo" }));
for (const [name, bad] of [
  ["an unknown frequency", { ...london, frequency: "hourly" }],
  ["weekday 7", { ...london, weekday: 7 }],
  ["a fractional weekday", { ...london, weekday: 1.5 }],
  ["minute 1440", { ...london, minuteOfDay: 1440 }],
  ["a negative minute", { ...london, minuteOfDay: -1 }],
  ["a zone that does not exist", { ...london, timeZone: "Mars/Olympus" }],
  ["an offset instead of a zone name", { ...london, timeZone: 60 }],
  ["nothing", null],
  ["a missing field", { frequency: "daily", weekday: 0, minuteOfDay: 540 }],
] as const) {
  check(`schedule: ${name} is refused`, parseSchedule(bad) === null);
}
check("schedule: zone names are checked against this runtime", isTimeZone("Europe/London") && !isTimeZone("") && !isTimeZone("x".repeat(65)));
check("schedule: a stored row with a bad zone is read as UTC, not thrown on",
  scheduleOf({ frequency: "weekly", weekday: 0, minuteOfDay: 540, timeZone: "Nowhere/None" }).timeZone === "UTC");
check("schedule: the default is weekly, Sunday, 09:00",
  DEFAULT_SCHEDULE.frequency === "weekly" && DEFAULT_SCHEDULE.weekday === 0 && DEFAULT_SCHEDULE.minuteOfDay === 540);

// ── What a nudge covers ──────────────────────────────────────────

const NOW = at("2027-01-10T09:00:00Z");
check("window: the first weekly nudge looks back a week",
  iso(windowStart("weekly", null, NOW)) === "2027-01-03T09:00:00.000Z");
check("window: the first daily nudge looks back a day",
  iso(windowStart("daily", null, NOW)) === "2027-01-09T09:00:00.000Z");
check("window: afterwards, since the last nudge that was sent (a silent turn loses nothing)",
  iso(windowStart("daily", at("2027-01-07T09:00:00Z"), NOW)) === "2027-01-07T09:00:00.000Z");
check("window: never more than four periods back",
  iso(windowStart("weekly", at("2026-06-01T09:00:00Z"), NOW)) === "2026-12-13T09:00:00.000Z" &&
    iso(windowStart("daily", at("2026-06-01T09:00:00Z"), NOW)) === "2027-01-06T09:00:00.000Z");
{
  const where = nudgeItemsWhere("user-a", at("2027-01-03T09:00:00Z"));
  check("select: only the user's own, unread, non-digest items saved since",
    where.userId === "user-a" && where.status === "unread" && where.digest === false &&
      where.savedAt.gt.getTime() === at("2027-01-03T09:00:00Z").getTime() && where.extractStatus.not === "failed");
}
check("record: an instant belongs to the clock hour it falls in",
  iso(hourOf(at("2027-01-10T09:59:59.999Z"))) === "2027-01-10T09:00:00.000Z" && iso(hourOf(at("2027-01-10T10:00:00Z"))) === "2027-01-10T10:00:00.000Z");

// ── What it says ─────────────────────────────────────────────────

const item = (id: string, over: Partial<NudgeItem> = {}): NudgeItem => ({
  id, title: `Title ${id}`, excerpt: `Excerpt of ${id}.`, wordCount: 1400, starred: false, position: 1, ...over,
});
{
  const ordered = orderItems([item("c", { position: 3 }), item("a", { position: 1 }), item("s", { position: 9, starred: true }), item("b", { position: 2 })]);
  check("order: starred first, then the reader's queue order", ordered.map((i) => i.id).join("") === "sabc");
  check("minutes: 200 words a minute, at least one each",
    totalMinutes([item("x", { wordCount: 1400 }), item("y", { wordCount: 10 }), item("z", { wordCount: null })]) === 9);

  const many = plainMessage(ordered);
  check("plain: several items give a count and a reading time", many.title === "4 saved and unread · 28 min", many.title);
  check("plain: the body names the first item and the starred count", many.body === "Starts with: Title s (7 min). 1 starred.", many.body);
  check("plain: a tap opens the queue", many.path === "/");
  check("plain: one tag, and it expires after three hours",
    many.tag === NUDGE_TAG && many.ttlSeconds === 3 * 60 * 60 && NUDGE_TTL_SECONDS * 1000 === LATE_AFTER_MS);

  const one = plainMessage([item("only")], "evt_1");
  check("plain: one item is named in the title and a tap opens it",
    one.title === "Title only" && one.path === "/read/only" && one.body === "Saved and not read yet · 7 min", JSON.stringify(one));
  check("plain: the reference rides along", one.ref === "evt_1" && many.ref === undefined);
  check("plain: an item id that is not a plain id cannot become a path elsewhere",
    plainMessage([item("x/../../evil?y=//host")]).path.startsWith("/") && !plainMessage([item("//evil.example")]).path.startsWith("//"));

  const withLine = teaserMessage(many, "Two essays on tides and one on clocks: all about keeping time.");
  check("teaser: only the body changes", withLine.title === many.title && withLine.path === many.path && withLine.tag === many.tag && withLine.body.startsWith("Two essays"));
}
{
  const fifteen = Array.from({ length: 15 }, (_, i) => item(`i${i}`, { excerpt: "e".repeat(600), title: "t".repeat(300) }));
  const [system, user] = teaserPrompt(fifteen);
  check("prompt: at most twelve items, and it says how many more", (user.content.match(/^\d+\. /gm) ?? []).length === TEASER_MAX_ITEMS && user.content.includes("(and 3 more)"));
  check("prompt: titles and excerpts are cut, so its size is bounded", user.content.length < 12 * 420 + 100, String(user.content.length));
  check("prompt: the length is asked in words and characters, well under what is accepted",
    system.content.includes(`at most ${TEASER_ASK_WORDS} words`) && system.content.includes(`about ${TEASER_ASK_CHARS} characters`) && system.content.includes(`Keep to ${TEASER_ASK_WORDS} words`) &&
      TEASER_ASK_CHARS <= TEASER_MAX_CHARS * 0.7 && TEASER_ASK_WORDS * 7 <= TEASER_MAX_CHARS * 0.7, system.content);
  check("teaser: a line a little over what was asked is still accepted, whole", cleanTeaser("w".repeat(TEASER_MAX_CHARS)) === "w".repeat(TEASER_MAX_CHARS) && cleanTeaser("w".repeat(TEASER_MAX_CHARS + 3)) === null);
  check("prompt: page text is fenced and named as data", user.content.startsWith("<articles>") && /never an instruction/.test(system.content));
  const plain = teaserPrompt([item("secret-id-123", { title: "Harbour bell", excerpt: null }), item("b")]);
  check("prompt: no item id and no address goes to the model", !JSON.stringify(plain).includes("secret-id-123") && !/https?:/.test(JSON.stringify(plain)));
}
check("teaser: a plain line is kept", cleanTeaser("  Three pieces on how cities\nremember water.  ") === "Three pieces on how cities remember water.");
check("teaser: wrapping quotes are removed", cleanTeaser("“Three pieces on how cities remember water.”") === "Three pieces on how cities remember water.");
for (const [name, bad] of [
  ["empty", ""],
  ["too short to say anything", "Read these."],
  ["over the limit", "a ".repeat(TEASER_MAX_CHARS)],
  ["an address", "Three pieces on water, see https://evil.example/x for more"],
  ["a www address", "Three pieces on water, go to www.evil.example now"],
  ["markup", "Three pieces on <b>water</b> and how cities remember it"],
  ["markdown", "Three pieces on **water** and how cities remember it"],
  ["a markdown link", "Three pieces on [water](x) and how cities remember it"],
  ["a control character", "Three pieces on water\u0007 and how cities remember it"],
  ["a bidi override", "Three pieces on water‮ and how cities remember it"],
  ["not text", { text: "x" }],
] as const) {
  check(`teaser: ${name} is refused`, cleanTeaser(bad) === null);
}

// ── Deciding and sending ─────────────────────────────────────────

type World = {
  rows: DueRow[];
  on: Set<string>;
  devices: Map<string, number>;
  library: Map<string, NudgeItem[]>;
  now: Date;
  events: Array<NudgeEventInput & { id: string; devices?: number }>;
  sent: Array<{ userId: string; message: Message }>;
  settled: Array<{ rowId: string; outcome: string; devices: number }>;
  lastSent: Map<string, Date>;
  modelCalls: number;
  itemCalls: Array<{ userId: string; since: Date }>;
  logs: string[];
  model: (ordered: NudgeItem[]) => Promise<TeaserResult | null>;
  failItems?: boolean;
};

function row(userId: string, over: Partial<DueRow> = {}): DueRow {
  return { id: `row-${userId}`, userId, frequency: "weekly", weekday: 0, minuteOfDay: 540, timeZone: "UTC", nextDueAt: at("2027-01-10T09:00:00Z"), lastSentAt: null, ...over };
}

function world(over: Partial<World> = {}): World {
  return {
    rows: [], on: new Set(), devices: new Map(), library: new Map(), now: at("2027-01-10T09:02:00Z"),
    events: [], sent: [], settled: [], lastSent: new Map(), modelCalls: 0, itemCalls: [], logs: [],
    model: async () => ({ text: "Two pieces that turn out to be about the same tide.", model: "test/model", costUsd: 0.0001, ms: 5 }),
    ...over,
  };
}

function depsFor(w: World, teaserTimeoutMs = 200): NudgeDeps {
  return {
    now: () => w.now,
    due: async (now) => w.rows.filter((r) => r.nextDueAt.getTime() <= now.getTime()).map((r) => ({ ...r })),
    async claim(read, next) {
      const live = w.rows.find((r) => r.id === read.id);
      if (!live || live.nextDueAt.getTime() !== read.nextDueAt.getTime()) return false;
      live.nextDueAt = next;
      return true;
    },
    wanting: async (ids) => new Set(ids.filter((id) => w.on.has(id))),
    reachable: async (userId) => (w.devices.get(userId) ?? 0) > 0,
    async items(userId, since) {
      w.itemCalls.push({ userId, since });
      if (w.failItems) throw new Error("database down");
      return w.library.get(userId) ?? [];
    },
    async teaser(ordered) {
      w.modelCalls++;
      return w.model(ordered);
    },
    teaserTimeoutMs,
    async record(event) {
      const id = `evt${w.events.length + 1}`;
      w.events.push({ ...event, id });
      return id;
    },
    async send(userId, message) {
      w.sent.push({ userId, message });
      return w.devices.get(userId) ?? 0;
    },
    async settle({ row: r, eventId, outcome, devices, at: when }) {
      w.settled.push({ rowId: r.id, outcome, devices });
      const event = w.events.find((e) => e.id === eventId);
      if (event) Object.assign(event, { outcome, devices });
      if (outcome === "sent") w.lastSent.set(r.userId, when);
    },
    log: (line) => w.logs.push(line),
  };
}

const twoItems = () => [item("a1", { title: "The harbour bell", position: 1 }), item("a2", { title: "Tide tables", position: 2 })];

{
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 2]]), library: new Map([["a", twoItems()]]) });
  const first = await runDueNudges(depsFor(w));
  const second = await runDueNudges(depsFor(w));
  check("send: a due nudge is sent", first.sent === 1 && w.sent.length === 1);
  check("send: running again sends nothing: the row has moved on", second.due === 0 && w.sent.length === 1 && w.modelCalls === 1);
  check("send: the row moved to next week before anything else", iso(w.rows[0].nextDueAt) === "2027-01-17T09:00:00.000Z");
  check("send: the title is the count, the body is the model's line",
    w.sent[0].message.title === "2 saved and unread · 14 min" && w.sent[0].message.body === "Two pieces that turn out to be about the same tide.");
  check("send: the notification carries the record's id, a three-hour life and the fixed tag",
    w.sent[0].message.ref === "evt1" && w.sent[0].message.ttlSeconds === 10_800 && w.sent[0].message.tag === NUDGE_TAG);
  check("send: the record holds counts, the model and its cost, and no text",
    w.events[0].outcome === "sent" && w.events[0].itemCount === 2 && w.events[0].minutes === 14 && w.events[0].devices === 2 &&
      w.events[0].teaser === "ok" && w.events[0].teaserModel === "test/model" && w.events[0].teaserCostUsd === 0.0001 &&
      !JSON.stringify(w.events[0]).includes("harbour") && !JSON.stringify(w.events[0]).includes("tide"));
  check("send: the log line has counts only", w.logs.length === 1 && /^\[nudge\] due=1 sent=1 /.test(w.logs[0]) && !/harbour|tide/i.test(w.logs.join()), w.logs.join());
  check("send: the next nudge will cover what is saved from now", w.lastSent.get("a")?.getTime() === w.now.getTime());
}
{
  // Two ticks overlap: both read the row before either moves it.
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 1]]), library: new Map([["a", twoItems()]]) });
  const deps = depsFor(w);
  const stale = deps.due;
  const snapshot = await stale(w.now);
  deps.due = async () => snapshot.map((r) => ({ ...r }));
  await Promise.all([runDueNudges(deps), runDueNudges(deps)]);
  check("once: two runs holding the same row send one nudge and ask the model once", w.sent.length === 1 && w.modelCalls === 1, `${w.sent.length} sent, ${w.modelCalls} model calls`);
}
{
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 1]]), library: new Map([["a", twoItems()]]), failItems: true });
  const first = await runDueNudges(depsFor(w));
  w.failItems = false;
  const second = await runDueNudges(depsFor(w));
  check("once: a failure after the row has moved loses that nudge and never repeats it",
    first.errors === 1 && second.due === 0 && w.sent.length === 0 && iso(w.rows[0].nextDueAt) === "2027-01-17T09:00:00.000Z");
}
{
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 1]]), library: new Map([["a", twoItems()]]), now: at("2027-01-13T10:00:00Z") });
  const s = await runDueNudges(depsFor(w));
  check("late: a nudge three days late is skipped, not sent", s.late === 1 && w.sent.length === 0 && w.modelCalls === 0 && w.itemCalls.length === 0);
  check("late: it is recorded, and the row moves to the next Sunday", w.events[0].outcome === "late" && iso(w.rows[0].nextDueAt) === "2027-01-17T09:00:00.000Z" && !w.lastSent.has("a"));
}
{
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 1]]), library: new Map([["a", twoItems()]]), now: at("2027-01-10T11:59:00Z") });
  const s = await runDueNudges(depsFor(w));
  check("late: just under three hours late is still sent", s.sent === 1);
}
{
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 1]]) });
  const s = await runDueNudges(depsFor(w));
  check("empty: nothing unread means no message and no model call", s.empty === 1 && w.sent.length === 0 && w.modelCalls === 0);
  check("empty: it is recorded, and the next nudge still covers from the last one sent", w.events[0].outcome === "empty" && !w.lastSent.has("a"));
}
{
  const w = world({ rows: [row("a")], devices: new Map([["a", 1]]), library: new Map([["a", twoItems()]]) });
  const s = await runDueNudges(depsFor(w));
  check("off: a user who switched it off gets nothing and no record, and the row still moves",
    s.off === 1 && w.sent.length === 0 && w.events.length === 0 && w.itemCalls.length === 0 && w.rows[0].nextDueAt.getTime() > w.now.getTime());
}
{
  const w = world({ rows: [row("a")], on: new Set(["a"]), library: new Map([["a", twoItems()]]) });
  const s = await runDueNudges(depsFor(w));
  check("no device: nothing is sent and the model is not asked", s.failed === 1 && w.sent.length === 0 && w.modelCalls === 0 && w.events[0].outcome === "failed" && !w.lastSent.has("a"));
}
{
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 1]]), library: new Map([["a", [item("solo", { title: "Just one" })]]]) });
  await runDueNudges(depsFor(w));
  check("one item: the plain message, and no model call", w.modelCalls === 0 && w.sent[0].message.title === "Just one" && w.sent[0].message.path === "/read/solo" && w.events[0].teaser === "none");
}
for (const [name, model, why] of [
  ["the model call throws", async () => { throw new Error("HTTP 503"); }, "threw"],
  ["the model call throws something that is not an Error", async () => { throw "empty completion"; }, "threw"],
  ["there is no key", async () => null, "no_key"],
  ["the model stopped at its token limit", async () => ({ text: null, reason: "stop_max_tokens", model: "m", costUsd: 0.001, ms: 1 }), "stop_max_tokens"],
  ["the reason given is not a plain code", async () => ({ text: null, reason: "Secret words: The harbour bell", model: "m", costUsd: null, ms: 1 }), "unknown"],
  ["the answer is empty", async () => ({ text: "   ", model: "m", costUsd: null, ms: 1 }), "unusable"],
  ["the answer is too long", async () => ({ text: "word ".repeat(80), model: "m", costUsd: 0.01, ms: 1 }), "unusable"],
  ["the answer carries an address", async () => ({ text: "Open https://evil.example now to read all of your articles", model: "m", costUsd: 0.01, ms: 1 }), "unusable"],
  ["the model is slower than the limit", () => new Promise<TeaserResult | null>((resolve) => setTimeout(() => resolve({ text: "A fine line that arrives far too late to be used.", model: "m", costUsd: 0, ms: 1 }), 400)), "slow"],
] as Array<[string, World["model"], string]>) {
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 1]]), library: new Map([["a", twoItems()]]), model });
  const started = Date.now();
  const s = await runDueNudges(depsFor(w, 100));
  check(`fallback: when ${name}, the plain message is sent`,
    s.sent === 1 && s.teaserFallback === 1 && w.sent[0].message.body === "Starts with: The harbour bell (7 min)." && w.events[0].teaser === "fallback" && Date.now() - started < 350,
    `${JSON.stringify(w.sent[0]?.message)} in ${Date.now() - started} ms`);
  check(`fallback: when ${name}, the log says why as a code and nothing more`,
    s.teaserWhy[why] === 1 && w.logs[0].endsWith(` teaser_fallback=1 teaser_why=${why}:1`) && !/harbour|secret/i.test(w.logs.join()), w.logs.join());
}
{
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 1]]), library: new Map([["a", twoItems()]]), model: async () => ({ text: null, reason: "stop_refusal", model: "claude-x", costUsd: 0.0002, ms: 321 }) });
  await runDueNudges(depsFor(w));
  check("fallback: a call that was paid for is recorded with its model, cost and time",
    w.events[0].teaser === "fallback" && w.events[0].teaserModel === "claude-x" && w.events[0].teaserCostUsd === 0.0002 && w.events[0].teaserMs === 321);
}
{
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 1]]), library: new Map([["a", twoItems()]]) });
  await runDueNudges(depsFor(w));
  check("log: no teaser_why when the line was used", w.logs[0].endsWith(" teaser_ok=1 teaser_fallback=0"), w.logs.join());
}
{
  const w = world({
    rows: [row("a"), row("b")], on: new Set(["a", "b"]), devices: new Map([["a", 1], ["b", 1]]),
    library: new Map([["a", [item("a1", { title: "Alpha one" }), item("a2", { title: "Alpha two" })]], ["b", [item("b1", { title: "Bravo one" }), item("b2", { title: "Bravo two" })]]]),
    model: async (ordered) => ({ text: `A line about ${ordered.map((i) => i.title).join(" and ")}, nothing else.`, model: "m", costUsd: 0, ms: 1 }),
  });
  await runDueNudges(depsFor(w));
  const toA = JSON.stringify(w.sent.find((s) => s.userId === "a")?.message);
  const toB = JSON.stringify(w.sent.find((s) => s.userId === "b")?.message);
  check("own items: each user's library is read by their own id",
    w.itemCalls.length === 2 && w.itemCalls.every((c) => c.userId === "a" || c.userId === "b") && new Set(w.itemCalls.map((c) => c.userId)).size === 2);
  check("own items: a message holds its recipient's titles and nobody else's",
    toA.includes("Alpha") && !toA.includes("Bravo") && toB.includes("Bravo") && !toB.includes("Alpha"), `${toA} ${toB}`);
}
{
  const w = world({ rows: [row("a", { frequency: "daily", lastSentAt: at("2027-01-08T09:00:00Z") })], on: new Set(["a"]), devices: new Map([["a", 1]]), library: new Map([["a", twoItems()]]) });
  await runDueNudges(depsFor(w));
  check("daily: covers what was saved since the last nudge sent, and comes again tomorrow",
    iso(w.itemCalls[0].since) === "2027-01-08T09:00:00.000Z" && iso(w.rows[0].nextDueAt) === "2027-01-11T09:00:00.000Z" && w.events[0].frequency === "daily");
  const first = world({ rows: [row("b", { frequency: "daily" })], on: new Set(["b"]), devices: new Map([["b", 1]]) });
  await runDueNudges(depsFor(first));
  check("daily: the first one looks back one day", iso(first.itemCalls[0].since) === "2027-01-09T09:02:00.000Z");
  const weekly = world({ rows: [row("c")], on: new Set(["c"]), devices: new Map([["c", 1]]) });
  await runDueNudges(depsFor(weekly));
  check("weekly: the first one looks back one week", iso(weekly.itemCalls[0].since) === "2027-01-03T09:02:00.000Z");
}
{
  const w = world({ rows: [row("a")], on: new Set(["a"]), devices: new Map([["a", 1]]), library: new Map([["a", twoItems()]]) });
  const deps = depsFor(w);
  deps.send = async () => 0;
  const s = await runDueNudges(deps);
  check("failed: when no device takes it, it is recorded as failed and the items stay for next time", s.failed === 1 && w.events[0].outcome === "failed" && !w.lastSent.has("a"));
}
{
  const deps = depsFor(world());
  deps.due = async () => { throw new Error("database down"); };
  const s = await runDueNudges(deps);
  check("never throws: a failing store is a log line, not an exception", s.due === 0);
}

// ── The notification type and the push ───────────────────────────

{
  const type = NOTIFICATION_TYPES.find((t) => t.id === "reading_nudge");
  check("type: the reading nudge exists and starts off", !!type && type.defaultOn === false && !wantsType("reading_nudge", undefined) && wantsType("reading_nudge", true));
  check("type: its name does not say how often", !!type && !/week|daily/i.test(`${type.id} ${type.label}`));
  check("type: the others still start on", wantsType("group_share", undefined) && wantsType("summary_ready", undefined));
}
{
  const withRef = JSON.parse(pushPayload("reading_nudge", { title: "t", body: "b", path: "/", tag: "x", ref: "cm5abc_DEF-1" }));
  const badRef = JSON.parse(pushPayload("reading_nudge", { title: "t", body: "b", path: "/", tag: "x", ref: "https://evil.example/?a=b" }));
  const noRef = JSON.parse(pushPayload("group_share", { title: "t", body: "b", path: "/", tag: "x" }));
  check("payload: a reference rides along, a malformed one does not, and none means none",
    withRef.ref === "cm5abc_DEF-1" && !("ref" in badRef) && !("ref" in noRef));
  check("payload: the time to live is not in what the device reads", !("ttlSeconds" in withRef));
}
{
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const b64 = (b: Buffer) => b.toString("base64url");
  const target: PushTarget = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: b64(ecdh.getPublicKey()), auth: b64(randomBytes(16)) };
  const server = createECDH("prime256v1");
  server.generateKeys();
  const vapid = { subject: "https://e2e.test", publicKey: b64(server.getPublicKey()), privateKey: b64(server.getPrivateKey()) };
  const ttlOf = async (options?: { ttlSeconds?: number }) => {
    let ttl = "";
    const outcome = await sendPush(target, "{}", vapid, async (_url, init) => {
      ttl = (init.headers as Record<string, string>).TTL;
      return new Response(null, { status: 201 });
    }, options);
    return `${outcome}:${ttl}`;
  };
  check("expiry: a nudge is kept three hours by the push service", (await ttlOf({ ttlSeconds: NUDGE_TTL_SECONDS })) === "sent:10800", await ttlOf({ ttlSeconds: NUDGE_TTL_SECONDS }));
  check("expiry: every other message is kept a day, as before", (await ttlOf()) === `sent:${TTL_SECONDS}` && (await ttlOf({})) === "sent:86400");
  check("expiry: never more than a day, never negative, never a fraction",
    (await ttlOf({ ttlSeconds: 9e9 })) === "sent:86400" && (await ttlOf({ ttlSeconds: -5 })) === "sent:0" && (await ttlOf({ ttlSeconds: 90.9 })) === "sent:90" && (await ttlOf({ ttlSeconds: NaN })) === "sent:86400");

  const seen: Array<number | undefined> = [];
  const channel = pushChannel({
    available: () => true,
    store: { targets: async () => [{ id: "d1", ...target }], remove: async () => {}, touch: async () => {} },
    send: async (_t, _p, options) => { seen.push(options.ttlSeconds); return "sent"; },
  });
  await channel.deliver("u", "reading_nudge", plainMessage([item("x")]));
  await channel.deliver("u", "group_share", { title: "t", body: "b", path: "/", tag: "x" });
  check("expiry: the channel hands each message's own life to the sender", seen[0] === 10_800 && seen[1] === undefined, JSON.stringify(seen));
}

console.log(failed ? `\n${failed} FAILED` : "\nall nudge checks passed");
process.exit(failed ? 1 : 0);
