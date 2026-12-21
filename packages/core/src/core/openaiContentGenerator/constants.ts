export const DEFAULT_TIMEOUT = 120000;
/**
 * Sentinel request timeout (ms) representing a *disabled* timeout.
 *
 * The OpenAI and Anthropic SDKs treat `timeout: 0` as an immediate abort rather
 * than "no timeout", so a configured `0` (disable — matching the
 * `QWEN_STREAM_IDLE_TIMEOUT_MS=0` convention) is mapped to the maximum JS timer
 * delay (2^31 − 1 ms ≈ 24.8 days). `setTimeout` silently compresses larger
 * delays to 1ms, so this is the effective ceiling.
 */
export const DISABLED_REQUEST_TIMEOUT_MS = 2_147_483_647;

/**
 * Resolve the request timeout (ms) to pass to a provider SDK client.
 *
 * - `undefined` / `null` → {@link DEFAULT_TIMEOUT}
 * - `0` or negative → disabled ({@link DISABLED_REQUEST_TIMEOUT_MS})
 * - otherwise → the configured value
 */
export function resolveRequestTimeout(
  timeout: number | null | undefined,
): number {
  if (timeout === undefined || timeout === null) {
    return DEFAULT_TIMEOUT;
  }
  return timeout <= 0 ? DISABLED_REQUEST_TIMEOUT_MS : timeout;
}
// Inactivity (no-chunk) timeout for streaming responses. The SDK `timeout`
// only bounds connect + first response, so a stream that returns 200 then
// goes silent is otherwise unbounded. The 4-minute default gives large-prompt
// ingest and long thinking phases room while staying below
// LoggingContentGenerator's stream-span idle timer, so this watchdog fires first.
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 240000;
// Env override (deployment knob) for the streaming inactivity timeout, so a
// daemon deployment can tune it without code — the same way the QWEN_SERVE_*
// params are set. An explicit ContentGeneratorConfig.streamIdleTimeoutMs still
// takes precedence; a malformed value is ignored (falls back to the default).
export const QWEN_STREAM_IDLE_TIMEOUT_MS_ENV = 'QWEN_STREAM_IDLE_TIMEOUT_MS';
// Maximum JS timer delay (~24.8 days). setTimeout silently compresses larger
// delays to 1ms, which would make a watchdog fire almost immediately, so a
// stream-guard timeout above this is treated as invalid.
export const MAX_STREAM_GUARD_TIMEOUT_MS = 2_147_483_647;

// Ceiling on a single streaming response's accumulated upstream wait, NOT
// refreshed by chunk arrival. The idle watchdog above cannot see a drip-fed
// stream — an upstream delivering one tiny chunk per window keeps resetting it
// while the message never completes (issue #8597: CI review runs burned
// 2.5–4.5 h on such a stream and died by the outer kill). On Chat Completions
// the progress window below cuts such a stream much sooner, so the ceiling only
// has to stop a stream that keeps producing content: 30 minutes leaves a slow,
// oversized single response room to finish. A text-only generation cut by it
// resumes via the transport-continuation recovery, while a turn that already
// streamed a functionCall (where continuation is excluded and replay needs no
// prior content) ends in a classified ETIMEDOUT the caller sees and can retry.
// The ceiling bounds ONE attempt — each replay/continuation the recovery earns
// gets a fresh stream (TRANSPORT_STREAM_RETRY_CONFIG), so a pathological
// upstream's wall-clock bound per request is a small multiple of this value.
export const DEFAULT_STREAM_MAX_LIFETIME_MS = 1_800_000;
// Progress window on Chat Completions streams: every 3000 characters of new
// content (text, reasoning, tool names and arguments) must arrive within
// 15 minutes of upstream wait, about 3.3 per second. Content-less chunks or a
// #8597-style drip are cut 15 minutes after the last progress; a steadily
// producing model, even a very slow local one, passes until the ceiling. The
// window is as long as the old 15-minute cap, so no stream that completed
// under that cap is cut by it. Off when the ceiling is off.
export const STREAM_PROGRESS_WINDOW_MS = 900_000;
export const STREAM_PROGRESS_MIN_CHARS = 3000;
// Env override (deployment knob) for the stream lifetime cap — same
// conventions as QWEN_STREAM_IDLE_TIMEOUT_MS: an explicit
// ContentGeneratorConfig.streamMaxLifetimeMs wins, `0` disables, a malformed
// value falls back to the default with a warning.
export const QWEN_STREAM_MAX_LIFETIME_MS_ENV = 'QWEN_STREAM_MAX_LIFETIME_MS';
export const DEFAULT_MAX_RETRIES = 3;

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_DASHSCOPE_BASE_URL =
  'https://dashscope.aliyuncs.com/compatible-mode/v1';
export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';
export const DEFAULT_OPEN_ROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
/**
 * Read at call time, not at module load: `.env` files and `settings.env` are
 * applied after this module is imported, and the CLI keeps running in the same
 * process when those files only hold values that are read per request.
 */
export function getDashscopeProxyBaseUrl(): string | undefined {
  return process.env['DASHSCOPE_PROXY_BASE_URL'];
}

export function resolveResponsesBaseUrl(baseUrl?: string): string | undefined {
  return baseUrl || getDashscopeProxyBaseUrl();
}

/**
 * Normalize an OpenAI-family baseUrl to the origin the Responses wire dials:
 * the pipeline strips any trailing `/v1` and appends `/v1/responses` itself,
 * so a bare origin, a `/v1`-suffixed URL, and an unset/default URL are the
 * same endpoint. ModelsConfig's credential-reuse comparison imports this so
 * the wire and the credential-carry decision can never drift apart on what
 * "same origin" means. It lives in this dependency-free leaf (not the
 * streaming pipeline module) so config/model modules can import it without
 * dragging the Responses pipeline's SDK imports into their static closure.
 */
export function normalizeOpenAiWireBaseUrl(
  baseUrl: string | undefined,
): string {
  return (baseUrl || DEFAULT_OPENAI_BASE_URL)
    .replace(/\/v1\/?$/, '')
    .replace(/\/$/, '');
}
