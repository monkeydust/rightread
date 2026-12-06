"use client";

import { useEffect } from "react";
import { invalidateArticleCache } from "@/lib/sw-invalidate";
import { isOnline, writesInFlight } from "@/lib/connectivity";
import {
  claimDecision,
  CLAIM_RELOAD_MARK,
  CLAIM_GRACE_MS,
  CLAIM_RECHECK_MS,
  CLAIM_GIVE_UP_MS,
} from "@/lib/sw-claim";

function typing(): boolean {
  const el = document.activeElement;
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLElement && el.isContentEditable)
  );
}

/**
 * Watches a page that loaded with no controller, and reloads it once if the
 * worker finishes activating and still has not taken it (lib/sw-claim.ts says
 * why that happens and when a reload is safe). Returns its own cleanup.
 */
function watchForMissedClaim(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activatedAt: number | null = null;
  const startedAt = Date.now();
  const sw = navigator.serviceWorker;

  // sessionStorage can throw (blocked site data). Then "once" cannot be
  // promised, and the decision is to do nothing.
  const read = (): { canRemember: boolean; alreadyReloaded: boolean } => {
    try {
      return { canRemember: true, alreadyReloaded: sessionStorage.getItem(CLAIM_RELOAD_MARK) !== null };
    } catch {
      return { canRemember: false, alreadyReloaded: false };
    }
  };

  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    sw.removeEventListener("controllerchange", stop);
    window.removeEventListener("online", look);
    document.removeEventListener("visibilitychange", look);
    document.removeEventListener("focusout", look);
  };

  const again = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(look, ms);
  };

  async function look() {
    if (stopped) return;
    if (Date.now() - startedAt > CLAIM_GIVE_UP_MS) return stop();

    const registration = await sw.getRegistration().catch(() => undefined);
    if (stopped) return;
    const workerActivated = registration?.active?.state === "activated";
    if (workerActivated && activatedAt === null) activatedAt = Date.now();
    // Believe "activated and still no controller" only after the claim has
    // had its moment to arrive.
    const settled = activatedAt !== null && Date.now() - activatedAt >= CLAIM_GRACE_MS;

    const decision = claimDecision({
      supported: true,
      controlled: Boolean(sw.controller),
      workerActivated: workerActivated && settled,
      ...read(),
      online: isOnline(),
      typing: typing(),
      writesInFlight: writesInFlight(),
      path: location.pathname,
    });

    if (decision === "stop") return stop();
    if (decision === "wait") return again(workerActivated && !settled ? CLAIM_GRACE_MS : CLAIM_RECHECK_MS);

    try {
      sessionStorage.setItem(CLAIM_RELOAD_MARK, String(Date.now()));
    } catch {
      return stop(); // Could not record it, so do not do it.
    }
    stop();
    location.reload();
  }

  // The claim arriving late is the good ending: nothing to do.
  sw.addEventListener("controllerchange", stop);
  // Each of these can end a reason to wait.
  window.addEventListener("online", look);
  document.addEventListener("visibilitychange", look);
  document.addEventListener("focusout", look);
  void look();

  return stop;
}

/**
 * Registers the offline reader service worker. No-op where unsupported.
 *
 * Also picks up a deploy. The worker uses skipWaiting + clients.claim, so a
 * new version takes over the caches within a second of the first open after
 * a deploy — but the page that triggered it is already running the previous
 * build's JavaScript, and keeps running it until something reloads. That was
 * the "close and reopen the app" step after every deploy. So: when a new
 * worker replaces an existing one, reload once. Never on first install (there
 * is nothing to replace), and never out from under someone typing — then it
 * waits until they leave and come back.
 *
 * And it rescues a page the worker missed: one that loaded while the worker
 * was installing for the first time is never claimed, and is reloaded once
 * (watchForMissedClaim above).
 */
export function ServiceWorker() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production") return;

    // Captured before registering: a controller here means a worker was
    // already in charge of this page, so any change is an update, not a
    // first install.
    const hadController = Boolean(navigator.serviceWorker.controller);

    const register = () => {
      navigator.serviceWorker
        .register("/sw.js", { scope: "/" })
        .catch((err) => console.error("[rightread] SW registration failed", err));
    };

    // Registering after load keeps it off the critical path.
    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });

    // No controller: either a first install is under way, or the worker
    // missed this page. Not an update, so none of what follows applies.
    if (!hadController) return watchForMissedClaim();

    const reload = async () => {
      // An article page is cache-first, and the cached document belongs to
      // the build that just went away. Forget it so the reload reaches the
      // server rather than reviving markup that points at deleted chunks.
      if (location.pathname.startsWith("/read/")) {
        await invalidateArticleCache(location.pathname);
      }
      location.reload();
    };

    let pending = false;
    const onVisible = () => {
      if (document.visibilityState === "visible" && pending && !typing()) {
        pending = false;
        void reload();
      }
    };

    const onControllerChange = () => {
      if (typing()) {
        // Come back to it when they return to the app.
        pending = true;
        document.addEventListener("visibilitychange", onVisible);
        return;
      }
      void reload();
    };

    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return null;
}
