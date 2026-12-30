"use client";

import { useEffect } from "react";
import { netFetch } from "@/lib/connectivity";

/** Where Settings notes the zone the reading nudge was last set in, on this device. */
export const NUDGE_ZONE_KEY = "rightread:nudge-zone";

/**
 * Keeps the reading nudge on the reader's own clock when they travel.
 *
 * The nudge is "09:00" in a named time zone. If this device set it and is now
 * in another zone, it tells the server once, and the nudge follows. A device
 * that never set the nudge has no note and says nothing. Renders nothing.
 */
export function NudgeZone() {
  useEffect(() => {
    let cancelled = false;
    let noted: string | null;
    let zone: string;
    try {
      noted = localStorage.getItem(NUDGE_ZONE_KEY);
      zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      return;
    }
    if (!noted || !zone || noted === zone) return;

    void netFetch("/api/push/nudge/zone", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeZone: zone }),
    })
      .then((res) => {
        if (cancelled || !res.ok) return;
        try {
          localStorage.setItem(NUDGE_ZONE_KEY, zone);
        } catch {
          // Asked again next time; the server ignores a zone it already has.
        }
      })
      .catch(() => {
        // Offline or timed out: the next page load tries again.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return null;
}
