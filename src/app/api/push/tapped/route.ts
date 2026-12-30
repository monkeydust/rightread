import { auth } from "@/auth";
import { recordTap } from "@/lib/nudge";

export const dynamic = "force-dynamic";

/**
 * POST /api/push/tapped { ref }
 *
 * The service worker says a notification carrying a reference was tapped.
 * Only a time is recorded, only on the caller's own record, and an unknown
 * reference is ignored: the answer is the same either way.
 */
export async function POST(request: Request) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return new Response(null, { status: 401 });

  const body = await request.json().catch(() => null);
  await recordTap(userId, body?.ref);
  return new Response(null, { status: 204 });
}
