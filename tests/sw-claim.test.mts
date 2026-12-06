/**
 * When a page the service worker never claimed may be reloaded (lib/sw-claim.ts),
 * and the count of changing requests in flight that one of its guards reads
 * (lib/connectivity.ts). No browser: the browser tests in
 * tests/e2e/specs/worker-claim.spec.mjs cover the component that acts on this.
 */
import { claimDecision, type ClaimFacts } from "../src/lib/sw-claim.ts";
import { netFetch, writesInFlight } from "../src/lib/connectivity.ts";

let failed = 0;
let count = 0;
function check(name: string, ok: boolean, detail = "") {
  count++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}

/** The state the fault leaves: worker active, page uncontrolled, nothing in the way. */
const stuck: ClaimFacts = {
  supported: true,
  controlled: false,
  workerActivated: true,
  alreadyReloaded: false,
  canRemember: true,
  online: true,
  typing: false,
  writesInFlight: 0,
  path: "/",
};
const decide = (over: Partial<ClaimFacts>) => claimDecision({ ...stuck, ...over });

check("an uncontrolled page with an active worker and nothing in the way is reloaded", decide({}) === "reload");
check("the same on an article page", decide({ path: "/read/abc123" }) === "reload");

// Nothing to do, ever.
check("no service workers in this browser: nothing, ever", decide({ supported: false }) === "stop");
check("a controlled page: nothing", decide({ controlled: true }) === "stop");
check("already reloaded once in this tab: never again", decide({ alreadyReloaded: true }) === "stop");
check("the once-mark cannot be written: do nothing rather than risk a loop", decide({ canRemember: false }) === "stop");
check("/share is never reloaded (the page load is the save)", decide({ path: "/share" }) === "stop");
check("/login is never reloaded", decide({ path: "/login" }) === "stop" && decide({ path: "/login/verify" }) === "stop");
check("a path that only starts with the same letters is not excluded", decide({ path: "/shared-notes" }) === "reload");

// Not now.
check("the worker is still installing or activating: wait", decide({ workerActivated: false }) === "wait");
check("offline: wait (a reload would be the browser's error page)", decide({ online: false }) === "wait");
check("typing: wait", decide({ typing: true }) === "wait");
check("a save in flight: wait", decide({ writesInFlight: 1 }) === "wait");

// Order of the rules: "never" beats "not now", so a waiting page cannot reload later by mistake.
check("already reloaded and offline: stop, not wait", decide({ alreadyReloaded: true, online: false }) === "stop");
check("/share while typing: stop, not wait", decide({ path: "/share", typing: true }) === "stop");
check("controlled while offline: stop", decide({ controlled: true, online: false }) === "stop");
check("unsupported beats everything", decide({ supported: false, typing: true, online: false, writesInFlight: 3 }) === "stop");

// Every guard at once, then released one at a time: it reloads only when the last is gone.
{
  const all: Partial<ClaimFacts> = { workerActivated: false, online: false, typing: true, writesInFlight: 2 };
  const steps: Array<Partial<ClaimFacts>> = [{ workerActivated: true }, { online: true }, { typing: false }, { writesInFlight: 0 }];
  let facts = { ...stuck, ...all };
  const seen: string[] = [claimDecision(facts)];
  for (const s of steps) {
    facts = { ...facts, ...s };
    seen.push(claimDecision(facts));
  }
  check("guards released one by one: wait, wait, wait, wait, reload", seen.join(",") === "wait,wait,wait,wait,reload", seen.join(","));
}

// ── writesInFlight ───────────────────────────────────────────────────

{
  const realFetch = globalThis.fetch;
  const pending: Array<{ resolve: (r: Response) => void; reject: (e: unknown) => void }> = [];
  globalThis.fetch = (() => new Promise<Response>((resolve, reject) => pending.push({ resolve, reject }))) as typeof fetch;
  try {
    check("no requests: no writes in flight", writesInFlight() === 0);

    const get = netFetch("https://app.example/api/items");
    check("a GET is not a write", writesInFlight() === 0);

    const post = netFetch("https://app.example/api/capture", { method: "POST", body: "{}" });
    const patch = netFetch("https://app.example/api/items/1", { method: "patch", body: "{}" });
    check("a POST and a PATCH (any case) are two writes in flight", writesInFlight() === 2, String(writesInFlight()));

    const viaRequest = netFetch(new Request("https://app.example/api/items/2", { method: "DELETE" }));
    check("the method of a Request object is read", writesInFlight() === 3, String(writesInFlight()));

    pending[1].resolve(new Response("{}", { status: 201 }));
    await post;
    check("an answered write is no longer in flight", writesInFlight() === 2, String(writesInFlight()));

    pending[2].resolve(new Response("no", { status: 500 }));
    await patch;
    check("a write the server refused is no longer in flight", writesInFlight() === 1, String(writesInFlight()));

    pending[3].reject(new TypeError("network down"));
    await viaRequest.catch(() => {});
    check("a write that failed on the network is no longer in flight", writesInFlight() === 0, String(writesInFlight()));

    pending[0].resolve(new Response("{}"));
    await get;
    check("and the count never goes below zero", writesInFlight() === 0);
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log(failed ? `\n${failed} of ${count} FAILED` : `\nall ${count} passed`);
process.exit(failed ? 1 : 0);
