import { auth } from "@/auth";
import { followTimeZone } from "@/lib/nudge";

export const dynamic = "force-dynamic";

/**
 * POST /api/push/nudge/zone { timeZone }
 *
 * A device with the nudge on says which time zone it is in, when that has
 * changed, so "09:00" stays 09:00 where the reader now is. Changes nothing
 * for a user with no nudge schedule.
 */
export async function POST(request: Request) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return new Response(null, { status: 401 });

  const body = await request.json().catch(() => null);
  await followTimeZone(userId, body?.timeZone);
  return new Response(null, { status: 204 });
}
