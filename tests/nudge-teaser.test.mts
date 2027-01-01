/**
 * The reading nudge's model call — offline.
 *
 * No request leaves the machine: the HTTP call is handed in. What this shows
 * is what the code sends and what it makes of each kind of answer. What it
 * cannot show is what the real model answers.
 */

import { askForTeaser, reasonCode } from "../src/lib/nudge/teaser.ts";
import { cleanTeaser, teaserPrompt } from "../src/lib/nudge/message.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok && detail) console.log(`      ${detail}`);
}

const prompt = teaserPrompt([
  { id: "i1", title: "The harbour bell", excerpt: "A bell that rang for every ship.", wordCount: 1400, starred: false, position: 1 },
  { id: "i2", title: "Tide tables", excerpt: "How a port learned to predict water.", wordCount: 1400, starred: false, position: 2 },
]);

type Call = { url: string; init: RequestInit };
function server(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const message = (over: Record<string, unknown> = {}) => ({
  id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5",
  content: [{ type: "text", text: JSON.stringify({ line: "Two pieces on how a harbour keeps time: one by bell, one by table." }) }],
  stop_reason: "end_turn",
  usage: { input_tokens: 400, output_tokens: 60 },
  ...over,
});
const LINE = "Two pieces on how a harbour keeps time: one by bell, one by table.";
const field = (value: unknown) => [{ type: "text", text: JSON.stringify(value) }];
const opts = (fetchImpl: typeof fetch, over: Record<string, unknown> = {}) => ({ apiKey: "test-key", model: "claude-haiku-5-5", timeoutMs: 1000, fetchImpl, ...over });

// ── A good answer, and what was sent for it ──────────────────────
{
  const s = server(() => json(message({ content: [{ type: "thinking", thinking: "" }, ...field({ line: LINE })] })));
  const a = await askForTeaser(prompt, opts(s.fetchImpl));
  check("good: the text of the answer is returned", a?.text === LINE && a.reason === null && a.model === "claude-haiku-5-5", JSON.stringify(a));
  check("good: the checked line is the model's", cleanTeaser(a?.text ?? "") === LINE);
  check("good: the cost comes from the token counts", Math.abs((a?.costUsd ?? 0) - (400 * 0.1 + 60 * 0.5) / 1_000_000) < 1e-12, String(a?.costUsd));
  check("good: one call, and only one", s.calls.length === 1);
  const { url, init } = s.calls[0];
  const headers = init.headers as Record<string, string>;
  const body = JSON.parse(String(init.body));
  check("request: goes to Anthropic's Messages API", url === "https://api.anthropic.com/v1/messages" && init.method === "POST");
  check("request: carries the key and a version, and no bearer token", headers["x-api-key"] === "test-key" && /^\d{4}-\d{2}-\d{2}$/.test(headers["anthropic-version"]) && !("Authorization" in headers));
  check("request: can give up", init.signal instanceof AbortSignal);
  check("request: the instruction is the system text, the items are the one user message",
    typeof body.system === "string" && body.system.length > 50 && body.messages.length === 1 && body.messages[0].role === "user" && body.messages[0].content.includes("The harbour bell"));
  check("request: leaves room for thinking, and lets the model think", body.max_tokens >= 1000 && body.output_config?.effort === "medium");
  const format = body.output_config?.format;
  check("request: asks for one string field, line, and nothing else",
    format?.type === "json_schema" && format.schema.type === "object" && JSON.stringify(Object.keys(format.schema.properties)) === '["line"]' &&
      format.schema.properties.line.type === "string" && JSON.stringify(format.schema.required) === '["line"]' && format.schema.additionalProperties === false,
    JSON.stringify(format));
  check("request: the schema uses no keyword the API refuses", !/minLength|maxLength|minimum|maximum|nullable/.test(JSON.stringify(format)));
  check("request: the prompt names the field and asks for no draft", /`line` field/.test(body.system) && /no draft/.test(body.system) && !/thrown away/.test(body.system));
  check("request: sets nothing a current model refuses", !("temperature" in body) && !("top_p" in body) && !("thinking" in body) && !("fallbacks" in body));
  check("request: holds no id of an item", !String(init.body).includes("i1") || !/"i1"/.test(String(init.body)));
}
{
  const s = server(() => json(message()));
  const a = await askForTeaser(prompt, opts(s.fetchImpl, { model: "claude-some-other" }));
  check("cost: unknown for a model whose price is not listed", a?.text === LINE && a.costUsd === null && JSON.parse(String(s.calls[0].init.body)).model === "claude-some-other");
}

{
  const s = server(() => json(message({ content: [{ type: "text", text: "Draft: something long about harbours." }, ...field({ line: LINE, note: "ignored" })] })));
  const a = await askForTeaser(prompt, opts(s.fetchImpl));
  check("good: only the line field of the last text block is used", a?.text === LINE, JSON.stringify(a));
}

// ── No key: no call ──────────────────────────────────────────────
for (const key of ["", "   "]) {
  const s = server(() => json(message()));
  const a = await askForTeaser(prompt, opts(s.fetchImpl, { apiKey: key }));
  check(`blank key (${JSON.stringify(key)}): no call is made`, a === null && s.calls.length === 0);
}

// ── Every way of having no answer ────────────────────────────────
const cases: Array<[string, () => Response | Promise<Response>, string, boolean]> = [
  ["an empty answer", () => json(message({ content: [] })), "empty", true],
  ["an answer of thinking only", () => json(message({ content: [{ type: "thinking", thinking: "" }] })), "empty", true],
  ["an answer of blank text", () => json(message({ content: [{ type: "text", text: "  \n " }] })), "empty", true],
  ["a blank line field", () => json(message({ content: field({ line: "   " }) })), "empty", true],
  ["free text where the field should be", () => json(message({ content: [{ type: "text", text: "The harbour bell and the tide. (Too long.) Shorter version: The harbour keeps time." }] })), "bad_line", true],
  ["JSON that is cut short", () => json(message({ content: [{ type: "text", text: '{"line": "The harbour bell and' }] })), "bad_line", true],
  ["an answer with no line field", () => json(message({ content: field({ text: "The harbour bell keeps time for the port." }) })), "bad_line", true],
  ["a line field that is not a string", () => json(message({ content: field({ line: ["The harbour bell keeps time for the port."] }) })), "bad_line", true],
  ["JSON that is not an object", () => json(message({ content: field("The harbour bell keeps time for the port.") })), "bad_line", true],
  ["an answer the schema could not hold", () => json(message({ content: [], stop_reason: "schema_enforcement_failed" })), "stop_schema_enforcement_failed", true],
  ["a stop at the token limit", () => json(message({ content: [{ type: "text", text: '{"line": "Two pieces on how a harb' }], stop_reason: "max_tokens" })), "stop_max_tokens", true],
  ["a refusal", () => json(message({ content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "general_harms", explanation: "The harbour bell" } })), "stop_refusal", true],
  ["a stop reason of an unknown kind", () => json(message({ stop_reason: "Something New!" })), "stop_something_new", true],
  ["no stop reason", () => json(message({ stop_reason: null })), "stop_unknown", true],
  ["a wrong key", () => json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, 401), "http_401", false],
  ["a rate limit", () => json({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }, 429), "http_429", false],
  ["an overloaded service", () => json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, 529), "http_529", false],
  ["a body that is not JSON", () => new Response("<html>bad gateway</html>", { status: 200 }), "bad_json", false],
  ["a JSON body that is not an object", () => json("hello"), "bad_json", false],
  ["a network failure", () => { throw new TypeError("fetch failed"); }, "network", false],
  ["a thrown value that is not an Error", () => { throw "empty completion"; }, "network", false],
];
for (const [name, respond, reason, priced] of cases) {
  const s = server(respond);
  const a = await askForTeaser(prompt, opts(s.fetchImpl));
  check(`no answer: ${name} gives the code ${reason}`, a !== null && a.text === null && a.reason === reason, JSON.stringify(a));
  check(`no answer: ${name} is asked once, never again`, s.calls.length === 1);
  check(`no answer: ${name} ${priced ? "still records its cost" : "has no cost"}`, priced ? typeof a?.costUsd === "number" : a?.costUsd === null);
  check(`no answer: ${name} returns none of the provider's words`, !/harbour|slow down|invalid|Overloaded|gateway/i.test(JSON.stringify(a)));
}

// ── The time limit ───────────────────────────────────────────────
{
  const s = server(({ init }) => new Promise<Response>((_, reject) => {
    // The limit's own timer does not keep Node alive; a server would.
    const alive = setInterval(() => {}, 10);
    init.signal?.addEventListener("abort", () => {
      clearInterval(alive);
      reject(init.signal?.reason);
    });
  }));
  const started = Date.now();
  const a = await askForTeaser(prompt, opts(s.fetchImpl, { timeoutMs: 60 }));
  check("timeout: a call that never answers ends at the limit", a?.text === null && a.reason === "timeout" && Date.now() - started < 600, `${JSON.stringify(a)} in ${Date.now() - started} ms`);
  check("timeout: it is not tried again", s.calls.length === 1);
}

// ── Reason codes are safe to log ─────────────────────────────────
check("code: plain codes pass through", reasonCode("stop_max_tokens") === "stop_max_tokens" && reasonCode("http_429") === "http_429");
check("code: anything else is reduced to letters, digits and underscores", /^[a-z0-9_]{1,32}$/.test(reasonCode("The harbour bell\n<b>x</b> ".repeat(5))));
check("code: nothing gives unknown", reasonCode("") === "unknown" && reasonCode(null) === "unknown" && reasonCode("!!!") === "unknown");

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
