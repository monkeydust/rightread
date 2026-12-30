import { auth } from "@/auth";
import { saveNudgeSchedule } from "@/lib/nudge";
import { parseSchedule } from "@/lib/nudge/schedule";

export const dynamic = "force-dynamic";

/**
 * PUT /api/push/nudge { frequency, weekday, minuteOfDay, timeZone }
 *
 * When the reading nudge arrives. Whether it is on is the ordinary
 * notification switch (PUT /api/push/preferences); this is only the time.
 */
export async function PUT(request: Request) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const schedule = parseSchedule(await request.json().catch(() => null));
  if (!schedule) return Response.json({ error: "That is not a time we can use" }, { status: 400 });

  await saveNudgeSchedule(userId, schedule);
  return Response.json({ ok: true });
}
