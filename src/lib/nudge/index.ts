/**
 * The reading nudge — the part with a database, a model and a network in it.
 *
 * A reminder of what a user saved and has not read, pushed at a time they
 * chose, daily or weekly. Off unless they switch it on (it is an ordinary
 * notification type, `reading_nudge`). The rules are in `./run.ts`,
 * `./schedule.ts` and `./message.ts`; this file only wires them to Prisma,
 * OpenRouter and the notification sender.
 *
 * It also keeps two small records of behaviour, for a later decision about
 * what to do with them. Nothing reads them yet:
 *   - `NudgeEvent`: what was decided for each due nudge, and whether it was tapped;
 *   - `ReadingHour`: in which hours the user was reading.
 * Both hold times and counts only: no title, no address, no text.
 */

import { prisma } from "@/lib/db";
import { notificationsAvailable, notifyNow } from "@/lib/notify";
import { wantsType } from "@/lib/notify/types";
import { LLMUnavailableError, SUMMARY_MODEL, callModel } from "@/lib/openrouter";
import { nudgeItemsWhere, teaserPrompt, type NudgeItem } from "./message";
import { runDueNudges, scheduleOf, type DueRow, type NudgeDeps, type RunSummary } from "./run";
import { DEFAULT_SCHEDULE, hourOf, isTimeZone, nextDue, type Schedule } from "./schedule";

export const NUDGE_TYPE = "reading_nudge";

/** The model gets this long. A nudge waits for nothing longer. */
export const TEASER_TIMEOUT_MS = 20_000;
/** One attempt's own limit; `callModel` may retry a transient fault once. */
const TEASER_CALL_TIMEOUT_MS = 9_000;

/** More than a nudge could ever name; keeps one odd library from a huge read. */
const MAX_ITEMS = 200;

// ── Settings ─────────────────────────────────────────────────────

/** The user's schedule, or the default if they have never set one. */
export async function nudgeSchedule(userId: string): Promise<Schedule & { saved: boolean }> {
  const row = await prisma.nudgeSchedule.findUnique({
    where: { userId },
    select: { frequency: true, weekday: true, minuteOfDay: true, timeZone: true },
  });
  return row ? { ...scheduleOf(row), saved: true } : { ...DEFAULT_SCHEDULE, saved: false };
}

/** Stores the schedule and works out when it next falls due. */
export async function saveNudgeSchedule(userId: string, schedule: Schedule, now = new Date()): Promise<void> {
  const data = { ...schedule, nextDueAt: nextDue(schedule, now) };
  await prisma.nudgeSchedule.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
}

/**
 * The device says which zone it is in now. If that is not the zone the
 * schedule was set in, the nudge follows the device. Does nothing for a user
 * with no schedule. Never throws.
 */
export async function followTimeZone(userId: string, timeZone: unknown, now = new Date()): Promise<void> {
  if (!isTimeZone(timeZone)) return;
  try {
    const row = await prisma.nudgeSchedule.findUnique({
      where: { userId },
      select: { frequency: true, weekday: true, minuteOfDay: true, timeZone: true },
    });
    if (!row || row.timeZone === timeZone) return;
    const schedule = { ...scheduleOf(row), timeZone };
    await prisma.nudgeSchedule.update({
      where: { userId },
      data: { timeZone, nextDueAt: nextDue(schedule, now) },
    });
  } catch {
    // The nudge keeps its old zone until the next time the app opens.
  }
}

// ── The behaviour record ─────────────────────────────────────────

/**
 * Notes that the user was reading now. Called when the reader saves a scroll
 * position. Detached and silent: reading must never wait for it or fail by it.
 */
export function recordReading(userId: string, at = new Date()): void {
  const hour = hourOf(at);
  void prisma.readingHour
    .upsert({
      where: { userId_hour: { userId, hour } },
      create: { userId, hour, writes: 1 },
      update: { writes: { increment: 1 } },
    })
    .catch(() => {});
}

/** Notes that a nudge was tapped. Only the user's own, only once. Never throws. */
export async function recordTap(userId: string, ref: unknown, at = new Date()): Promise<void> {
  if (typeof ref !== "string" || !/^[\w-]{1,64}$/.test(ref)) return;
  await prisma.nudgeEvent
    .updateMany({ where: { id: ref, userId, tappedAt: null }, data: { tappedAt: at } })
    .catch(() => {});
}

// ── Sending ──────────────────────────────────────────────────────

/** One model call for one nudge. Null when there is no key to call with. */
async function askForTeaser(ordered: NudgeItem[]) {
  if (!process.env.OPENROUTER_API_KEY) return null;
  try {
    const result = await callModel(teaserPrompt(ordered), {
      maxTokens: 200,
      timeoutMs: TEASER_CALL_TIMEOUT_MS,
      model: SUMMARY_MODEL,
    });
    return { text: result.content, model: SUMMARY_MODEL, costUsd: result.costUsd, ms: result.durationMs };
  } catch (err) {
    if (!(err instanceof LLMUnavailableError)) throw err;
    return null;
  }
}

const deps: NudgeDeps = {
  now: () => new Date(),
  async due(now) {
    const rows = await prisma.nudgeSchedule.findMany({
      where: { nextDueAt: { lte: now } },
      select: {
        id: true,
        userId: true,
        frequency: true,
        weekday: true,
        minuteOfDay: true,
        timeZone: true,
        nextDueAt: true,
        lastSentAt: true,
      },
    });
    return rows.filter((r): r is DueRow => r.nextDueAt !== null);
  },
  async claim(row, next) {
    const { count } = await prisma.nudgeSchedule.updateMany({
      where: { id: row.id, nextDueAt: row.nextDueAt },
      data: { nextDueAt: next },
    });
    return count === 1;
  },
  async wanting(userIds) {
    const stored = await prisma.notificationPreference.findMany({
      where: { type: NUDGE_TYPE, userId: { in: userIds } },
      select: { userId: true, enabled: true },
    });
    const choice = new Map(stored.map((r) => [r.userId, r.enabled]));
    return new Set(userIds.filter((id) => wantsType(NUDGE_TYPE, choice.get(id))));
  },
  async reachable(userId) {
    return (await prisma.pushSubscription.count({ where: { userId } })) > 0;
  },
  items(userId, since) {
    return prisma.item.findMany({
      where: nudgeItemsWhere(userId, since),
      select: { id: true, title: true, excerpt: true, wordCount: true, starred: true, position: true },
      orderBy: { position: "asc" },
      take: MAX_ITEMS,
    });
  },
  teaser: askForTeaser,
  teaserTimeoutMs: TEASER_TIMEOUT_MS,
  async record(event) {
    const row = await prisma.nudgeEvent.create({ data: event, select: { id: true } });
    return row.id;
  },
  async send(userId, message) {
    return (await notifyNow(NUDGE_TYPE, [userId], message)).sent;
  },
  async settle({ row, eventId, outcome, devices, at }) {
    if (eventId) {
      await prisma.nudgeEvent
        .update({ where: { id: eventId }, data: { outcome, devices } })
        .catch(() => {});
    }
    await prisma.nudgeSchedule
      .update({
        where: { id: row.id },
        data: {
          lastOutcome: outcome,
          lastOutcomeAt: at,
          ...(outcome === "sent" ? { lastSentAt: at } : {}),
        },
      })
      .catch(() => {});
  },
  log: (line) => console.log(line),
};

let running = false;

/**
 * Sends every nudge that has fallen due. Called on a timer
 * (src/instrumentation.ts). Does nothing on a server that cannot send
 * notifications, and never overlaps itself. Never throws.
 */
export async function sendDueNudges(): Promise<RunSummary | null> {
  if (running || !notificationsAvailable()) return null;
  running = true;
  try {
    return await runDueNudges(deps);
  } finally {
    running = false;
  }
}
