/**
 * A page the service worker never took charge of.
 *
 * The worker claims open pages when it activates (`clients.claim()` in
 * public/sw.js). A page that started loading while the worker was still
 * installing falls between two stools: it was not controlled when its
 * navigation began, and it did not exist yet when the claim ran. Nothing
 * claims it afterwards. It then runs for as long as it stays open with an
 * active worker and no controller: nothing it opens is cached, and offline its
 * taps fail instead of reaching the downloaded copy. The app navigates without
 * full page loads, so that can be a whole first session.
 *
 * Found on 2026-12-06 from a browser test that navigated 14 ms after the
 * worker's install began; reproduced in 7 of 8 tries at that timing. It can
 * only happen on a device's first install of the worker, never on a deploy
 * (pages then already have the old worker). A hard reload produces the same
 * state on purpose.
 *
 * The cure is one ordinary reload: the worker is active by then, so the
 * reloaded page is controlled from its first byte. This file decides when that
 * reload is safe. It is pure so the rules can be tested without a browser;
 * components/ServiceWorker.tsx gathers the facts and acts.
 */

export type ClaimFacts = {
  /** The browser has service workers at all. */
  supported: boolean;
  /** This page already has a controller. */
  controlled: boolean;
  /** The registration's worker has finished activating. */
  workerActivated: boolean;
  /** This tab has already been reloaded for this reason. */
  alreadyReloaded: boolean;
  /** The reload-once mark can be written. Without it "once" cannot be promised. */
  canRemember: boolean;
  /** The app can reach its server (lib/connectivity.ts, the pessimistic reading). */
  online: boolean;
  /** The person is typing in a field. */
  typing: boolean;
  /** Requests that change something on the server are in flight. */
  writesInFlight: number;
  /** `location.pathname`. */
  path: string;
};

export type ClaimDecision =
  /** Reload now. */
  | "reload"
  /** Not now; look again when something changes. */
  | "wait"
  /** Nothing to do, now or later, on this page. */
  | "stop";

/**
 * Pages a reload would harm more than an absent worker does. The worker never
 * caches either of them.
 *   /share  rendering it IS the save; a reload would run the save again and
 *           turn "Saved" into "Already saved".
 *   /login  someone is partway through signing in.
 */
const NEVER_RELOAD = ["/share", "/login"];

export function claimDecision(facts: ClaimFacts): ClaimDecision {
  if (!facts.supported) return "stop";
  if (facts.controlled) return "stop";
  // At most one reload per tab, whatever else is true. If a reload did not
  // bring a controller, a second will not either, and a loop is far worse than
  // the fault.
  if (facts.alreadyReloaded || !facts.canRemember) return "stop";
  if (NEVER_RELOAD.some((p) => facts.path === p || facts.path.startsWith(`${p}/`))) return "stop";

  // Still installing or activating: the claim may yet arrive.
  if (!facts.workerActivated) return "wait";
  // Offline, a reload of a page with no worker is the browser's error page.
  if (!facts.online) return "wait";
  // Never out from under someone typing, and never across a change that has
  // been sent and not yet answered.
  if (facts.typing) return "wait";
  if (facts.writesInFlight > 0) return "wait";

  return "reload";
}

/** sessionStorage key. Per tab, and survives the reload it records. */
export const CLAIM_RELOAD_MARK = "rr:sw-claim-reload";

/**
 * How long after the worker reports itself activated before an uncontrolled
 * page is believed. The claim is made during activation and lands as a
 * `controllerchange` a moment later; this is that moment, with room.
 */
export const CLAIM_GRACE_MS = 1500;

/** How often a waiting page looks again, on top of the events it listens for. */
export const CLAIM_RECHECK_MS = 2000;

/** After this long without a safe moment the page is left as it is. */
export const CLAIM_GIVE_UP_MS = 120_000;
