/**
 * The reading nudge: deciding and sending. No database and no network of its
 * own: everything that touches either is handed in, so the rules can be
 * tested as they are.
 *
 * The order of work for one due nudge is the whole point:
 *
 *   1. move `nextDueAt` forward, and go on only if that write changed the row;
 *   2. decide (switched off, too late, nothing to say);
 *   3. ask the model for a line, once, within a time limit;
 *   4. send.
 *
 * A crash anywhere after step 1 loses that one nudge. Nothing can send it
 * twice, or ask the model twice for it, because the row has already moved.
 */

import type { Message } from "../notify/core";
import {
  TEASER_MIN_ITEMS,
  cleanTeaser,
  orderItems,
  plainMessage,
  teaserMessage,
  totalMinutes,
  type NudgeItem,
} from "./message";
import {
  DEFAULT_SCHEDULE,
  isFrequency,
  isTimeZone,
  nextDue,
  tooLate,
  windowStart,
  type Frequency,
  type Schedule,
} from "./schedule";

export type DueRow = {
  id: string;
  userId: string;
  frequency: string;
  weekday: number;
  minuteOfDay: number;
  timeZone: string;
  nextDueAt: Date;
  lastSentAt: Date | null;
};

/** sent | empty (nothing to mention) | late (too long after its time) | failed (no device took it) */
export type Outcome = "sent" | "empty" | "late" | "failed";
export type TeaserOutcome = "none" | "ok" | "fallback";

export type TeaserResult = {
  /** What the model returned, unchecked. Null when it returned nothing usable. */
  text: string | null;
  /** Why there is no text: a short code for the log. Never the model's words. */
  reason?: string | null;
  model: string;
  costUsd: number | null;
  ms: number;
};

export type NudgeEventInput = {
  userId: string;
  frequency: Frequency;
  dueAt: Date;
  decidedAt: Date;
  outcome: Outcome;
  itemCount: number;
  minutes: number;
  teaser: TeaserOutcome;
  teaserModel: string | null;
  teaserCostUsd: number | null;
  teaserMs: number | null;
};

export type NudgeDeps = {
  now(): Date;
  /** Schedules whose `nextDueAt` has passed. */
  due(now: Date): Promise<DueRow[]>;
  /**
   * Moves the row's `nextDueAt` from the value read to `next`.
   * @returns whether this call was the one that moved it.
   */
  claim(row: DueRow, next: Date): Promise<boolean>;
  /** Which of these users have the nudge switched on. */
  wanting(userIds: string[]): Promise<Set<string>>;
  /** Whether the user has any device to send to. */
  reachable(userId: string): Promise<boolean>;
  /** The user's own unread items saved after `since`. */
  items(userId: string, since: Date): Promise<NudgeItem[]>;
  /** Asks the model for a line. Null when it cannot be asked. May throw; may be slow. */
  teaser(ordered: NudgeItem[]): Promise<TeaserResult | null>;
  /** The most the model is waited for. */
  teaserTimeoutMs: number;
  /** Stores the decision. @returns its id, which the notification carries back on a tap. */
  record(event: NudgeEventInput): Promise<string | null>;
  /** Sends to the user's devices. @returns how many took it. */
  send(userId: string, message: Message): Promise<number>;
  /** Writes the result of the send back onto the decision and the schedule. */
  settle(input: {
    row: DueRow;
    eventId: string | null;
    outcome: Outcome;
    devices: number;
    at: Date;
  }): Promise<void>;
  log(line: string): void;
};

export type RunSummary = {
  due: number;
  sent: number;
  empty: number;
  late: number;
  failed: number;
  off: number;
  errors: number;
  teaserOk: number;
  teaserFallback: number;
  /** Why each fallback happened: reason code to count. */
  teaserWhy: Record<string, number>;
};

/** The stored row as a schedule. A value that is not valid falls to the default. */
export function scheduleOf(row: Pick<DueRow, "frequency" | "weekday" | "minuteOfDay" | "timeZone">): Schedule {
  return {
    frequency: isFrequency(row.frequency) ? row.frequency : DEFAULT_SCHEDULE.frequency,
    weekday: Number.isInteger(row.weekday) && row.weekday >= 0 && row.weekday <= 6 ? row.weekday : 0,
    minuteOfDay:
      Number.isInteger(row.minuteOfDay) && row.minuteOfDay >= 0 && row.minuteOfDay <= 1439
        ? row.minuteOfDay
        : DEFAULT_SCHEDULE.minuteOfDay,
    timeZone: isTimeZone(row.timeZone) ? row.timeZone : "UTC",
  };
}

type Settled<T> = { value: T } | { failed: "slow" | "threw" };

/** The promise's value, or why there is none: slower than the limit, or it rejected. */
async function within<T>(promise: Promise<T>, ms: number): Promise<Settled<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<Settled<T>>((resolve) => {
    timer = setTimeout(() => resolve({ failed: "slow" }), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        (value): Settled<T> => ({ value }),
        (): Settled<T> => ({ failed: "threw" })
      ),
      limit,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Only a short code of letters, digits and underscores reaches the log. */
function safeReason(raw: unknown): string {
  return typeof raw === "string" && /^[a-z0-9_]{1,32}$/.test(raw) ? raw : "unknown";
}

/**
 * Handles every nudge that has fallen due. Never throws: one user's failure
 * is counted and the rest go on.
 */
export async function runDueNudges(deps: NudgeDeps): Promise<RunSummary> {
  const summary: RunSummary = {
    due: 0, sent: 0, empty: 0, late: 0, failed: 0, off: 0, errors: 0, teaserOk: 0, teaserFallback: 0,
    teaserWhy: {},
  };
  try {
    const now = deps.now();
    const rows = await deps.due(now);
    summary.due = rows.length;
    if (rows.length === 0) return summary;

    const wanting = await deps.wanting([...new Set(rows.map((r) => r.userId))]);
    for (const row of rows) {
      try {
        await handle(deps, row, wanting.has(row.userId), summary);
      } catch {
        summary.errors++;
      }
    }
    deps.log(
      `[nudge] due=${summary.due} sent=${summary.sent} empty=${summary.empty} late=${summary.late} ` +
        `failed=${summary.failed} off=${summary.off} errors=${summary.errors} ` +
        `teaser_ok=${summary.teaserOk} teaser_fallback=${summary.teaserFallback}` +
        why(summary.teaserWhy)
    );
  } catch (err) {
    deps.log(`[nudge] error=${err instanceof Error ? err.name : "unknown"}`);
  }
  return summary;
}

/** ` teaser_why=timeout:2,stop_max_tokens:1`, or nothing when no line was missed. */
function why(counts: Record<string, number>): string {
  const parts = Object.keys(counts)
    .sort()
    .map((code) => `${code}:${counts[code]}`);
  return parts.length ? ` teaser_why=${parts.join(",")}` : "";
}

async function handle(deps: NudgeDeps, row: DueRow, wanted: boolean, summary: RunSummary) {
  const now = deps.now();
  const schedule = scheduleOf(row);

  // 1. Move the row first. Whatever happens next, this nudge cannot recur.
  if (!(await deps.claim(row, nextDue(schedule, now)))) return;

  // 2. Decide.
  if (!wanted) {
    summary.off++;
    return;
  }
  const event: NudgeEventInput = {
    userId: row.userId,
    frequency: schedule.frequency,
    dueAt: row.nextDueAt,
    decidedAt: now,
    outcome: "sent",
    itemCount: 0,
    minutes: 0,
    teaser: "none",
    teaserModel: null,
    teaserCostUsd: null,
    teaserMs: null,
  };
  const skip = async (outcome: "late" | "empty") => {
    summary[outcome]++;
    const eventId = await deps.record({ ...event, outcome });
    await deps.settle({ row, eventId, outcome, devices: 0, at: now });
  };

  if (tooLate(row.nextDueAt, now)) return skip("late");

  const ordered = orderItems(await deps.items(row.userId, windowStart(schedule.frequency, row.lastSentAt, now)));
  if (ordered.length === 0) return skip("empty");
  event.itemCount = ordered.length;
  event.minutes = totalMinutes(ordered);

  // Nobody to tell: say so in the record, and do not pay for a line.
  if (!(await deps.reachable(row.userId))) {
    summary.failed++;
    const eventId = await deps.record({ ...event, outcome: "failed" });
    await deps.settle({ row, eventId, outcome: "failed", devices: 0, at: now });
    return;
  }

  // 3. The model's line, if there is something to tie together. Any failure,
  // and running out of time, leaves the plain message.
  let line: string | null = null;
  if (ordered.length >= TEASER_MIN_ITEMS) {
    const asked = await within(Promise.resolve().then(() => deps.teaser(ordered)), deps.teaserTimeoutMs);
    let reason: string;
    if ("failed" in asked) {
      reason = asked.failed;
    } else if (!asked.value) {
      reason = "no_key";
    } else {
      const result = asked.value;
      // A call that was made is recorded with its cost, usable answer or not.
      event.teaserModel = result.model;
      event.teaserCostUsd = result.costUsd;
      event.teaserMs = result.ms;
      line = result.text === null ? null : cleanTeaser(result.text);
      reason = result.text === null ? safeReason(result.reason) : "unusable";
    }
    event.teaser = line ? "ok" : "fallback";
    if (line) {
      summary.teaserOk++;
    } else {
      summary.teaserFallback++;
      summary.teaserWhy[reason] = (summary.teaserWhy[reason] ?? 0) + 1;
    }
  }

  // 4. Send. The decision is stored first so the notification can carry its id.
  const eventId = await deps.record(event).catch(() => null);
  const plain = plainMessage(ordered, eventId ?? undefined);
  const devices = await deps.send(row.userId, line ? teaserMessage(plain, line) : plain).catch(() => 0);
  const outcome: Outcome = devices > 0 ? "sent" : "failed";
  summary[outcome]++;
  await deps.settle({ row, eventId, outcome, devices, at: now });
}
