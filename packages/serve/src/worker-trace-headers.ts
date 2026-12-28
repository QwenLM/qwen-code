/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// W3C Trace Context Level 1/2: version `00` has no trailing fields; future
// versions (`01`..`fe`) may carry optional `-<extra>` segments.
const TRACEPARENT_V00_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i;
const TRACEPARENT_FUTURE_RE =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}(?:-[\x21-\x7e]+)?$/i;
const TRACESTATE_RE = /^[\x20-\x7e]{1,512}$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';

/**
 * Lightweight, OTel-SDK-free W3C `traceparent`/`tracestate` validator for
 * Runtime Worker callbacks. Invalid headers are dropped silently so untrusted
 * or malformed inputs never cross internal worker-to-control-plane hops.
 */
export function extractWorkerTraceHeaders(
  headers?: Record<string, string | string[] | undefined>,
): Record<string, string> {
  if (!headers) return {};
  const rawParent = headers['traceparent'];
  const traceparent = Array.isArray(rawParent) ? rawParent[0] : rawParent;
  if (typeof traceparent !== 'string') return {};
  const trimmed = traceparent.trim();
  if (trimmed.length > 128) return {};
  const lower = trimmed.toLowerCase();
  let traceId: string;
  let spanId: string;
  if (lower.startsWith('00-')) {
    const match = TRACEPARENT_V00_RE.exec(lower);
    if (!match) return {};
    traceId = match[1]!;
    spanId = match[2]!;
  } else {
    const match = TRACEPARENT_FUTURE_RE.exec(lower);
    if (!match || match[1] === 'ff') return {};
    traceId = match[2]!;
    spanId = match[3]!;
  }
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return {};

  const result: Record<string, string> = { traceparent: lower };
  const rawState = headers['tracestate'];
  const tracestate = Array.isArray(rawState) ? rawState[0] : rawState;
  if (typeof tracestate === 'string') {
    const trimmedState = tracestate.trim();
    if (trimmedState && TRACESTATE_RE.test(trimmedState)) {
      result['tracestate'] = trimmedState;
    }
  }
  return result;
}
