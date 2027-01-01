/**
 * The reading nudge's one model call: a line that ties the unread items
 * together, asked of Anthropic's Messages API.
 *
 * It is the only thing in the app that calls Anthropic; everything else that
 * uses a model goes through `../openrouter`. A blank `ANTHROPIC_API_KEY` means
 * no call, and the nudge goes out with its plain message.
 *
 * Rules:
 *   - one attempt, never a retry: a failed line must not cost two calls, and
 *     the nudge is sent either way;
 *   - the answer is one structured field, `line`; free text is never parsed
 *     for a sentence;
 *   - never throws: every failure is a short reason code (`http_429`,
 *     `stop_max_tokens`, `timeout`), which is what the log shows;
 *   - the answer's text, the prompt and the provider's error text are never
 *     logged and never stored.
 */

import type { LLMMessage } from "../openrouter";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2026-10-21";

/** A small fast model is enough for one line. Override per deploy. */
// `|| default`, not `?? default`: Compose turns a declared-but-unset variable
// into the empty string.
export const NUDGE_MODEL = process.env.ANTHROPIC_NUDGE_MODEL?.trim() || "claude-haiku-5-5";

/**
 * Room for the answer AND for the thinking the model does before it. The line
 * itself is about 40 tokens; a cap that small lets thinking use it all and
 * leaves no answer. The cap is a ceiling, not a spend.
 */
const MAX_TOKENS = 2000;

/**
 * The answer is one field, not free text. Asked for free text, the model
 * wrote a draft, a note that it was too long and a second version, all into
 * the answer. A field has room for the sentence and nothing else.
 */
const LINE_FORMAT = {
  type: "json_schema",
  schema: {
    type: "object",
    properties: { line: { type: "string" } },
    required: ["line"],
    additionalProperties: false,
  },
} as const;

/**
 * `medium`, the model's own default. At `low` it did no thinking at all (two
 * real answers, zero thinking tokens each), so it counted words in the answer
 * itself and broke two of the prompt's rules. Thinking is where a draft belongs.
 */
const EFFORT = "medium";

/**
 * US dollars per million tokens (input, output), for prompts of 100,000
 * tokens or fewer; a nudge prompt is under 2,000. Only models whose price is
 * known are listed: for any other model the cost is recorded as unknown.
 */
const PRICE_PER_MILLION: Record<string, readonly [number, number]> = {
  "claude-haiku-5-5": [0.1, 0.5],
};

export type TeaserAnswer = {
  /** What the model wrote, unchecked. Null when there is nothing usable. */
  text: string | null;
  /** Why there is no text: a short code, never the provider's words. */
  reason: string | null;
  model: string;
  costUsd: number | null;
  ms: number;
};

export type TeaserOptions = {
  apiKey?: string;
  model?: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
};

/** A reason code is safe to log: lower case, digits and underscores only. */
export function reasonCode(raw: unknown): string {
  const code = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return code || "unknown";
}

function costOf(model: string, usage: unknown): number | null {
  const price = PRICE_PER_MILLION[model];
  if (!price || !usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  const input = u.input_tokens;
  const output = u.output_tokens;
  if (typeof input !== "number" || typeof output !== "number") return null;
  // Nothing here asks for caching; a response that reports cached tokens was
  // priced by a rule this table does not hold.
  if (u.cache_creation_input_tokens || u.cache_read_input_tokens) return null;
  return (input * price[0] + output * price[1]) / 1_000_000;
}

/**
 * Asks once. Null when there is no key (no call was made). Otherwise an
 * answer, with either the model's text or the reason there is none.
 */
export async function askForTeaser(
  prompt: LLMMessage[],
  options: TeaserOptions
): Promise<TeaserAnswer | null> {
  const apiKey = (options.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "").trim();
  if (!apiKey) return null;

  const model = options.model ?? NUDGE_MODEL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const started = Date.now();
  const failed = (reason: string, costUsd: number | null = null): TeaserAnswer => ({
    text: null,
    reason: reasonCode(reason),
    model,
    costUsd,
    ms: Date.now() - started,
  });

  const system = prompt
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const messages = prompt
    .filter((m) => m.role === "user")
    .map((m) => ({ role: "user" as const, content: m.content }));

  let res: Response;
  try {
    res = await fetchImpl(ANTHROPIC_URL, {
      method: "POST",
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: MAX_TOKENS,
        ...(system ? { system } : {}),
        messages,
        output_config: { effort: EFFORT, format: LINE_FORMAT },
      }),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return failed(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
  }

  if (!res.ok) return failed(`http_${res.status}`);

  let data: unknown;
  try {
    data = await res.json();
  } catch (err) {
    // The body is read under the same time limit as the request.
    const name = err instanceof Error ? err.name : "";
    return failed(name === "TimeoutError" || name === "AbortError" ? "timeout" : "bad_json");
  }
  if (!data || typeof data !== "object") return failed("bad_json");
  const body = data as Record<string, unknown>;
  const costUsd = costOf(model, body.usage);

  // Anything but a finished turn (a refusal, the token cap) is not an answer,
  // even if some text came with it.
  if (body.stop_reason !== "end_turn") {
    return failed(`stop_${typeof body.stop_reason === "string" ? body.stop_reason : "unknown"}`, costUsd);
  }

  // The JSON is in the last text block. Only its `line` is read; whatever
  // else the answer holds is never used.
  const blocks = Array.isArray(body.content)
    ? body.content.filter(
        (b): b is { type: "text"; text: string } =>
          !!b && typeof b === "object" && (b as { type?: unknown }).type === "text" &&
          typeof (b as { text?: unknown }).text === "string"
      )
    : [];
  const raw = blocks.length ? blocks[blocks.length - 1].text : "";
  if (!raw.trim()) return failed("empty", costUsd);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return failed("bad_line", costUsd);
  }
  const line =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).line
      : undefined;
  if (typeof line !== "string") return failed("bad_line", costUsd);
  if (!line.trim()) return failed("empty", costUsd);

  return { text: line, reason: null, model, costUsd, ms: Date.now() - started };
}
