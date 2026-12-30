/**
 * The reading nudge: when it is due. Pure: no database, no clock of its own.
 *
 * A user picks a local time, daily or on one weekday. The time is kept with
 * an IANA zone name rather than an offset, so "09:00" is 09:00 before and
 * after a daylight-saving change, and the instant is worked out here with
 * Intl, which carries the zone rules.
 */

export type Frequency = "daily" | "weekly";

export type Schedule = {
  frequency: Frequency;
  /** 0 (Sunday) to 6 (Saturday). Used only when weekly. */
  weekday: number;
  /** Minutes after local midnight. */
  minuteOfDay: number;
  timeZone: string;
};

export const DEFAULT_SCHEDULE: Schedule = {
  frequency: "weekly",
  weekday: 0,
  minuteOfDay: 9 * 60,
  timeZone: "UTC",
};

/** A nudge more than this long after its time is skipped, not sent late. */
export const LATE_AFTER_MS = 3 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

export function isFrequency(value: unknown): value is Frequency {
  return value === "daily" || value === "weekly";
}

/** Whether this runtime knows the zone. A name it does not know is refused. */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads what Settings sent. Returns null for anything that is not a complete,
 * valid schedule: nothing is guessed or clamped.
 */
export function parseSchedule(input: unknown): Schedule | null {
  if (!input || typeof input !== "object") return null;
  const { frequency, weekday, minuteOfDay, timeZone } = input as Record<string, unknown>;
  if (!isFrequency(frequency)) return null;
  if (!Number.isInteger(weekday) || (weekday as number) < 0 || (weekday as number) > 6) return null;
  if (!Number.isInteger(minuteOfDay) || (minuteOfDay as number) < 0 || (minuteOfDay as number) > 1439) {
    return null;
  }
  if (!isTimeZone(timeZone)) return null;
  return {
    frequency,
    weekday: weekday as number,
    minuteOfDay: minuteOfDay as number,
    timeZone,
  };
}

type Wall = { year: number; month: number; day: number; minute: number };

/** The wall-clock date and time in a zone at an instant. */
function wallClock(at: Date, timeZone: string): Wall {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: n("year"), month: n("month"), day: n("day"), minute: n("hour") * 60 + n("minute") };
}

/**
 * The instant at which a zone's clocks show the given date and time.
 *
 * Two corrections are enough: the first guess is off by the zone's offset,
 * and the second only matters when the guess and the answer sit on opposite
 * sides of a clock change. A time the clocks skip (02:30 on the night they go
 * forward) comes out an hour away; one they show twice comes out as one of
 * the two. Either is a nudge near the chosen time, once.
 */
function instantOf(wall: Wall, timeZone: string): Date {
  const want = Date.UTC(wall.year, wall.month - 1, wall.day, 0, wall.minute);
  let guess = want;
  for (let i = 0; i < 2; i++) {
    const shown = wallClock(new Date(guess), timeZone);
    const shownAsUtc = Date.UTC(shown.year, shown.month - 1, shown.day, 0, shown.minute);
    guess += want - shownAsUtc;
  }
  return new Date(guess);
}

/**
 * The first moment after `after` at which the schedule falls due.
 *
 * Walks calendar days in the user's zone, so a day that is 23 or 25 hours
 * long is still one day.
 */
export function nextDue(schedule: Schedule, after: Date): Date {
  const today = wallClock(after, schedule.timeZone);
  // Noon UTC of the local date: adding whole days to it never slips a date.
  const anchor = Date.UTC(today.year, today.month - 1, today.day, 12);
  for (let i = 0; i <= 8; i++) {
    const date = new Date(anchor + i * DAY_MS);
    if (schedule.frequency === "weekly" && date.getUTCDay() !== schedule.weekday) continue;
    const due = instantOf(
      {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        minute: schedule.minuteOfDay,
      },
      schedule.timeZone
    );
    if (due.getTime() > after.getTime()) return due;
  }
  // Unreachable for a valid schedule; a week on is the safe answer.
  return new Date(after.getTime() + 7 * DAY_MS);
}

/** One period of a schedule: a day or a week. */
export function periodMs(frequency: Frequency): number {
  return frequency === "daily" ? DAY_MS : 7 * DAY_MS;
}

/** A nudge never reaches further back than this many periods. */
export const MAX_WINDOW_PERIODS = 4;

/**
 * What a nudge covers: items saved after this moment.
 *
 * Since the last nudge that was sent, so a silent or skipped turn loses
 * nothing; one period back on the first. Never more than four periods: a
 * nudge switched back on after months is about what was saved lately, not an
 * announcement of the whole backlog.
 */
export function windowStart(frequency: Frequency, lastSentAt: Date | null, now: Date): Date {
  const period = periodMs(frequency);
  const first = now.getTime() - period;
  const floor = now.getTime() - MAX_WINDOW_PERIODS * period;
  return new Date(lastSentAt ? Math.max(lastSentAt.getTime(), floor) : first);
}

/** Whether a due nudge is still worth sending. */
export function tooLate(dueAt: Date, now: Date): boolean {
  return now.getTime() - dueAt.getTime() > LATE_AFTER_MS;
}

/** The start of the clock hour (UTC) an instant falls in. */
export function hourOf(at: Date): Date {
  return new Date(Math.floor(at.getTime() / 3_600_000) * 3_600_000);
}
