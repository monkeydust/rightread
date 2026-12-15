/**
 * The referrer policy every page of the app is served with (next.config.ts).
 * No browser: tests/e2e/specs/pictures.spec.mjs shows a picture that refuses a
 * referrer loading in the reader; the rest of that suite (sign-in, saving,
 * starring) runs under the same policy.
 */
import nextConfig, { REFERRER_POLICY } from "../next.config.ts";

let failed = 0;
let count = 0;
function check(name: string, ok: boolean, detail = "") {
  count++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}

const rules = (await nextConfig.headers?.()) ?? [];
const policyRules = rules.filter((rule) =>
  rule.headers.some((h) => h.key.toLowerCase() === "referrer-policy")
);

check("one rule sets Referrer-Policy", policyRules.length === 1, JSON.stringify(rules));

const rule = policyRules[0];
check(
  "it covers every path, because the router reaches an article without a new document",
  rule?.source === "/:path*",
  String(rule?.source)
);
check("it is not narrowed by a `has` or `missing` condition", !rule?.has && !rule?.missing);

const value = rule?.headers.find((h) => h.key.toLowerCase() === "referrer-policy")?.value;
check("the value is the exported policy", value === REFERRER_POLICY, String(value));

// Policies that tell another site nothing about this app.
const SILENT_ABROAD = ["same-origin", "no-referrer"];
check(
  "another site is told nothing (a picture host that refuses hotlinking gets no referrer)",
  SILENT_ABROAD.includes(REFERRER_POLICY),
  REFERRER_POLICY
);

// "no-referrer" would also change the app's requests to itself: no Referer for
// Auth.js to return a sign-in to, and `Origin: null` on its POSTs, which
// Server Actions and /api/capture compare with the host.
check(
  "the app's own requests are left as they were (not no-referrer)",
  REFERRER_POLICY !== "no-referrer",
  REFERRER_POLICY
);

console.log(`\n${count - failed}/${count} passed`);
if (failed) process.exit(1);
