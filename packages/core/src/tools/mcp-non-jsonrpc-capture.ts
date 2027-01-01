/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Leaf module (R2-9): the non-JSON-RPC capture store, its bound, the in-flight
 * POST gauge, and `improveMcpNonJsonRpcError` live here so that `mcp-tool.ts`
 * and `mcp-client.ts` can both import them without forming an import cycle
 * (`mcp-client` needs `DiscoveredMCPTool` as a value from `mcp-tool`).
 */

import type { MCPServerConfig } from '../config/config.js';

/**
 * A non-JSON-RPC body captured from a streamable-HTTP POST response.
 *
 * Some gateways answer a JSON-RPC POST with HTTP 200 + application/json and a
 * proprietary error object (e.g. an auth rejection) instead of a JSON-RPC
 * message or a 4xx status. The SDK parses that body with JSONRPCMessageSchema
 * and surfaces a Zod `invalid_union` issue array that names none of the
 * server's actual response. The ZodError carries no `input` (probed on zod
 * 3.25.76 and 4.x), so any safe response code must be recovered at the fetch
 * boundary — see `createStreamableHttpCompatibilityFetch`.
 */
export interface NonJsonRpcResponseCapture {
  status: number;
  contentType: string;
  code?: string;
  /** The reader actually cut the body at the classification bound. */
  truncated?: boolean;
  /** The body could not be read at all (stalled/failed stream), so no code was read. */
  unreadable?: boolean;
  /** A JSON array body carried no `jsonrpc` key anywhere; its length is metadata. */
  items?: number;
  /**
   * The capture was produced during a burst of overlapping POSTs (R1-2): the
   * SDK's ZodError boundary carries no request identity, so a capture stored
   * while sibling POSTs were in flight cannot be attributed to the failure
   * reading it. Ambiguous captures are consumed but never surfaced.
   */
  ambiguous?: boolean;
}

const nonJsonRpcResponseCaptures = new Map<string, NonJsonRpcResponseCapture>();
// Bound the store so long-running sessions cycling many servers cannot grow
// it without limit; entries are also overwritten per server and cleared at
// the start of every POST.
const NON_JSON_RPC_CAPTURE_MAX_ENTRIES = 64;

function nonJsonRpcCaptureKey(
  serverName: string,
  serverConfig?: MCPServerConfig,
): string {
  return `${serverName}\u0000${serverConfig?.httpUrl ?? serverConfig?.url ?? ''}`;
}

/**
 * Consume the capture that belongs to this failure: one read, one capture.
 * The connect/discovery carriers know the server config and match the exact
 * key. In-session carriers (tools/call, resources/read) only know the server
 * name; every POST clears that server's previous capture first, so the newest
 * capture under the server's key prefix is the response that produced the
 * parse failure. Iterate newest-first, and delete on read so a second,
 * unrelated failure cannot reuse the same metadata.
 */
function consumeNonJsonRpcCapture(
  serverName: string,
  serverConfig?: MCPServerConfig,
): NonJsonRpcResponseCapture | undefined {
  const exactKey = nonJsonRpcCaptureKey(serverName, serverConfig);
  const exact = nonJsonRpcResponseCaptures.get(exactKey);
  if (exact) {
    nonJsonRpcResponseCaptures.delete(exactKey);
    return exact;
  }
  const prefix = `${serverName}\u0000`;
  const keys = Array.from(nonJsonRpcResponseCaptures.keys());
  for (let index = keys.length - 1; index >= 0; index--) {
    const key = keys[index];
    if (!key.startsWith(prefix)) continue;
    const capture = nonJsonRpcResponseCaptures.get(key);
    nonJsonRpcResponseCaptures.delete(key);
    return capture;
  }
  return undefined;
}

/**
 * One failure is observed by more than one carrier (the transport `onerror`
 * callback and the rejected request both carry it). The shared store is
 * consumed once, but the same error chain may improve the same failure again;
 * remember the match per error object so every carrier surfaces the capture
 * without letting a different failure reuse it.
 */
const nonJsonRpcCaptureByError = new WeakMap<
  object,
  NonJsonRpcResponseCapture
>();

function errorChain(value: unknown): object[] {
  const chain: object[] = [];
  let current: unknown = value;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    if (typeof current === 'object' && current !== null) chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function findNonJsonRpcCapture(
  serverName: string,
  error: unknown,
  serverConfig?: MCPServerConfig,
): NonJsonRpcResponseCapture | undefined {
  const chain = errorChain(error);
  for (const node of chain) {
    const cached = nonJsonRpcCaptureByError.get(node);
    if (cached) return cached;
  }
  const capture = consumeNonJsonRpcCapture(serverName, serverConfig);
  if (!capture) return undefined;
  for (const node of chain) {
    nonJsonRpcCaptureByError.set(node, capture);
  }
  return capture;
}

/** Drop every capture for a server at a disconnect/reconfiguration boundary. */
export function clearNonJsonRpcCaptures(serverName: string): void {
  const prefix = `${serverName}\u0000`;
  for (const key of nonJsonRpcResponseCaptures.keys()) {
    if (key.startsWith(prefix)) nonJsonRpcResponseCaptures.delete(key);
  }
}

/** Test-only: seed a capture as the compatibility fetch would. */
export function _setNonJsonRpcCaptureForTest(
  serverName: string,
  capture: NonJsonRpcResponseCapture,
  serverConfig?: MCPServerConfig,
): void {
  nonJsonRpcResponseCaptures.set(
    nonJsonRpcCaptureKey(serverName, serverConfig),
    capture,
  );
}

/** Test-only: drop all captured non-JSON-RPC responses. */
export function _resetNonJsonRpcCapturesForTest(): void {
  nonJsonRpcResponseCaptures.clear();
}

function isZodParseError(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as { issues?: unknown; name?: unknown };
  // `issues` is the durable check (the name can be lost across realm or
  // bundling boundaries); it is present on both zod 3 and zod 4 errors.
  return Array.isArray(record.issues) || record.name === 'ZodError';
}

export function safeNonJsonRpcCode(value: unknown): string | undefined {
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    Math.abs(value) <= 999_999_999
  ) {
    return String(value);
  }
  // Only HTTP-shaped string codes (e.g. "401") are machine codes. Free-form
  // strings — and digit-only strings long enough to be account/phone ids —
  // are response content and may themselves be credentials or PII.
  if (typeof value === 'string' && /^[1-5]\d{2}$/.test(value)) return value;
  return undefined;
}

/**
 * Replace an opaque Zod parse failure with safe response metadata when the
 * compatibility fetch captured a non-JSON-RPC body for this server. The raw
 * body is never retained or surfaced: it may contain credentials or PII.
 * The improved error keeps a cause for chain shape, but the cause is
 * redacted — `getErrorMessage` appends cause details into discovery logs
 * and status surfaces, so the original parse failure's message and issues
 * (which can embed received body values) must not survive.
 * Returns the original error untouched when no capture applies, so success
 * paths and unrelated failures keep their existing behavior.
 */
export function improveMcpNonJsonRpcError<T>(
  serverName: string,
  error: T,
  serverConfig?: MCPServerConfig,
): T | Error {
  // The SDK may wrap the parse failure; walk a depth-limited cause chain.
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    if (isZodParseError(current)) {
      // Consume only when a Zod failure is actually present: an unrelated
      // error must not delete the capture that the next parse failure needs.
      const capture = findNonJsonRpcCapture(serverName, error, serverConfig);
      if (!capture) return error;
      if (capture.ambiguous) {
        // Stored during an overlapping-POST burst; this failure may be the
        // other request's. Consumed (so nothing can reuse it), but the
        // original failure is surfaced untouched rather than quoting a
        // sibling endpoint's status or code (R1-2).
        return error;
      }
      const code = capture.code === undefined ? '' : `, code=${capture.code}`;
      const truncated = capture.truncated ? ', body truncated' : '';
      const unreadable = capture.unreadable ? ', body unreadable' : '';
      const items =
        capture.items === undefined ? '' : `, items=${capture.items}`;
      // Only the machine-generated error name crosses into the cause; the
      // message and issues are response-derived and stay behind.
      const originalName =
        typeof error === 'object' && error !== null
          ? (error as { name?: unknown }).name
          : undefined;
      const causeName =
        typeof originalName === 'string' && originalName
          ? originalName
          : 'Error';
      return new Error(
        `MCP server '${serverName}' returned a non-JSON-RPC response ` +
          `(HTTP ${capture.status}, ${capture.contentType}${code}${items}${truncated}${unreadable}) — ` +
          `the endpoint or its gateway rejected the request; check ` +
          `credentials or retry later.`,
        { cause: new Error(`${causeName} (response details redacted)`) },
      );
    }
    current = (current as { cause?: unknown }).cause;
  }
  return error;
}

/**
 * Store a capture, replacing any previous one for the same server+endpoint.
 * Bounded so long-running sessions cycling many servers cannot grow the store
 * without limit.
 *
 * Storage is suppressed while two or more POSTs for one server are in flight
 * (R1-2): the parse failure of either request can surface after the slot holds
 * the sibling's response, and the SDK's ZodError boundary carries no request
 * identity to tell them apart. Storing nothing during the burst degrades both
 * failures to their raw shape — never to a sibling's status or code.
 */
export function storeNonJsonRpcCapture(
  serverName: string,
  serverConfig: MCPServerConfig | undefined,
  capture: NonJsonRpcResponseCapture,
): void {
  if (nonJsonRpcPostBursts.has(serverName)) return;
  const key = nonJsonRpcCaptureKey(serverName, serverConfig);
  if (
    !nonJsonRpcResponseCaptures.has(key) &&
    nonJsonRpcResponseCaptures.size >= NON_JSON_RPC_CAPTURE_MAX_ENTRIES
  ) {
    const oldest = nonJsonRpcResponseCaptures.keys().next().value;
    if (oldest !== undefined) nonJsonRpcResponseCaptures.delete(oldest);
  }
  nonJsonRpcResponseCaptures.set(key, capture);
}

/** Delete the capture for one server+endpoint (the POST-start stale clear). */
export function deleteNonJsonRpcCapture(
  serverName: string,
  serverConfig: MCPServerConfig | undefined,
): void {
  nonJsonRpcResponseCaptures.delete(
    nonJsonRpcCaptureKey(serverName, serverConfig),
  );
}

/**
 * Number of POSTs currently in flight per server. Two or more overlapping
 * POSTs suspend capture storage; see storeNonJsonRpcCapture (R1-2).
 */
const nonJsonRpcPostsInFlight = new Map<string, number>();
// Set when two POSTs for one server overlap; stays set until the whole burst
// finishes, so the last member of the burst does not store a capture a
// sibling's late failure could still consume (R1-2).
const nonJsonRpcPostBursts = new Set<string>();

export function beginNonJsonRpcPost(serverName: string): void {
  const next = (nonJsonRpcPostsInFlight.get(serverName) ?? 0) + 1;
  nonJsonRpcPostsInFlight.set(serverName, next);
  if (next > 1) nonJsonRpcPostBursts.add(serverName);
}

export function endNonJsonRpcPost(serverName: string): void {
  const next = (nonJsonRpcPostsInFlight.get(serverName) ?? 0) - 1;
  if (next <= 0) {
    nonJsonRpcPostsInFlight.delete(serverName);
    nonJsonRpcPostBursts.delete(serverName);
  } else {
    nonJsonRpcPostsInFlight.set(serverName, next);
  }
}

/**
 * Whether a connect-phase failure is a genuine transport error worth the
 * concise "server may be down" message (R2-8).
 *
 * Classification must never consume response-derived text: a parse failure's
 * message can embed values from the received body, so a gateway that answers
 * 200 + JSON mentioning ECONNREFUSED must not be downgraded to the transport
 * path. Zod failures are excluded outright, and an already-improved
 * non-JSON-RPC message is by construction safe metadata — it stays on the
 * detailed path. Genuine transport errors (which never carry a capture, since
 * captures require a 2xx response) keep their concise message.
 */
export function isNetworkTransportFailure(error: unknown): boolean {
  for (const node of errorChain(error)) {
    if (isZodParseError(node)) return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('returned a non-JSON-RPC response')) return false;
  return message.includes('ENOTFOUND') || message.includes('ECONNREFUSED');
}
