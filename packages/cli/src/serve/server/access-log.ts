/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import type { Application, Response } from 'express';
import type { DaemonLogContext, DaemonLogger } from '../daemon-logger.js';
import { getDaemonTelemetryInboundTraceId } from './telemetry-context.js';

const SESSION_ID_RE = /\/session\/([^/]+)/;
const ACCESS_LOG_BURST = 60;
const ACCESS_LOG_REFILL_PER_SECOND = 2;
// Gate rejects rejected before authentication (Host allowlist, the CORS
// wall, the remote same-origin credential check) draw from a separate,
// smaller budget AND count suppression into a separate accumulator. They
// share this middleware only because the walls moved above it; without the
// split a credential-less host sustaining >2 req/s of rejected traffic
// drains the burst in ~30 s and holds the OPERATOR's own authenticated
// lines suppressed behind the aggregate warning. bearerAuth's 401s are
// deliberately NOT marked: they were charged below the access log
// pre-change too, so a no-Origin flood starves the operator budget exactly
// as before — the split covers only the reject classes this reorder moved.
const ACCESS_LOG_REJECT_BURST = 30;
const ACCESS_LOG_REJECT_REFILL_PER_SECOND = 1;
const ROUTE_MAX_BYTES = 2 * 1024;
const SESSION_ID_MAX_BYTES = 256;
const CLIENT_ID_MAX_BYTES = 256;
// Steady-state conditional polling is aggregated instead of logged per
// request: an idle Web Shell revalidates the same handful of routes every
// few seconds, and one record per poll consumes the rotating log's retained
// window without adding diagnostics. The window is flushed lazily by the
// next poll after it elapses, so no timer is added to the daemon, and the
// seal flushes whatever is left.
const NOT_MODIFIED_WINDOW_MS = 60_000;
// Distinct routes tracked per window. At saturation a new route evicts the
// smallest counter into one overflow line, so unbounded paths cannot grow it.
const NOT_MODIFIED_MAX_ROUTES = 32;
const NOT_MODIFIED_OVERFLOW_ROUTE = '(other routes)';

export const ACCESS_LOG_CONTROLLER_LOCAL = 'accessLogController';

/** res.locals key the pre-auth gates set on their reject path. */
export const ACCESS_LOG_REJECT_LOCAL = 'accessLogPreAuthReject';

/**
 * res.locals keys an entity that rejects a request with an `{error, code}`
 * body — a route helper's `error()` or app-level middleware such as the
 * Hosted Harness contract gate: without these the access log records the
 * status but never the branch that produced it.
 */
export const ACCESS_LOG_ERROR_CODE_LOCAL = 'accessLogErrorCode';
export const ACCESS_LOG_ERROR_REASON_LOCAL = 'accessLogErrorReason';

/**
 * Records the rejecting branch of an `{error, code}` refusal so the access
 * log can attribute every status >= 400: every emitter calls this, never
 * each wires the locals itself.
 */
export function markAccessLogError(
  res: Response,
  code: string,
  reason?: string,
): void {
  const locals = res.locals as Record<string, unknown> | undefined;
  if (!locals) return;
  locals[ACCESS_LOG_ERROR_CODE_LOCAL] = code;
  if (reason !== undefined) locals[ACCESS_LOG_ERROR_REASON_LOCAL] = reason;
}

export interface AccessLogController {
  /** Seals the middleware and flushes every pending access-log aggregate. */
  sealAndFlushSuppressed(): void;
}

export interface AccessLogAppLocals {
  [ACCESS_LOG_CONTROLLER_LOCAL]?: AccessLogController;
}

interface SuppressedCounts extends DaemonLogContext {
  suppressed: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  statusOther: number;
}

function emptySuppressedCounts(): SuppressedCounts {
  return {
    suppressed: 0,
    status2xx: 0,
    status3xx: 0,
    status4xx: 0,
    status5xx: 0,
    statusOther: 0,
  };
}

function countSuppressed(counts: SuppressedCounts, status: number): void {
  counts.suppressed += 1;
  if (status >= 200 && status < 300) counts.status2xx += 1;
  else if (status >= 300 && status < 400) counts.status3xx += 1;
  else if (status >= 400 && status < 500) counts.status4xx += 1;
  else if (status >= 500 && status < 600) counts.status5xx += 1;
  else counts.statusOther += 1;
}

function firstRawHeader(
  rawHeaders: readonly string[],
  targetName: string,
): string | undefined {
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === targetName) return rawHeaders[i + 1];
  }
  return undefined;
}

function truncateUtf8(
  value: string,
  maxBytes: number,
): { value: string; originalBytes?: number } {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return { value };
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return {
    value: bytes.subarray(0, end).toString('utf8'),
    originalBytes: bytes.length,
  };
}

export function installAccessLogMiddleware(
  app: Application,
  daemonLog: DaemonLogger | undefined,
  monotonicNow: () => number = () => performance.now(),
): AccessLogController {
  let sealed = false;
  let tokens = ACCESS_LOG_BURST;
  let refillBaseline = monotonicNow();
  let rejectTokens = ACCESS_LOG_REJECT_BURST;
  let rejectRefillBaseline = refillBaseline;
  const suppressed = emptySuppressedCounts();
  const suppressedRejects = emptySuppressedCounts();
  const notModified = new Map<
    string,
    { polls: number; originalBytes?: number }
  >();
  let notModifiedOverflow = 0;
  let notModifiedWindowStart: number | undefined;

  const refill = (): void => {
    const now = Math.max(monotonicNow(), refillBaseline);
    tokens = Math.min(
      ACCESS_LOG_BURST,
      tokens + ((now - refillBaseline) / 1_000) * ACCESS_LOG_REFILL_PER_SECOND,
    );
    refillBaseline = now;
  };

  const refillReject = (): void => {
    const now = Math.max(monotonicNow(), rejectRefillBaseline);
    rejectTokens = Math.min(
      ACCESS_LOG_REJECT_BURST,
      rejectTokens +
        ((now - rejectRefillBaseline) / 1_000) *
          ACCESS_LOG_REJECT_REFILL_PER_SECOND,
    );
    rejectRefillBaseline = now;
  };

  const flushSuppressed = (counts: SuppressedCounts): boolean => {
    if (!daemonLog || counts.suppressed === 0) return false;
    context.with(ROOT_CONTEXT, () => {
      // Snapshot before reset: the logger may read the bag asynchronously.
      daemonLog.warn('access logs suppressed', { ...counts });
    });
    Object.assign(counts, emptySuppressedCounts());
    return true;
  };

  // A restored summary keeps charging its own budget's token, as the
  // stable-rotation design requires; only the record that triggered the
  // flush is free. The two budgets stay separate: releasing a reject summary
  // must never spend an operator token.
  const flushPendingSuppressed = (): void => {
    if (suppressed.suppressed > 0 && tokens >= 1) {
      tokens -= 1;
      flushSuppressed(suppressed);
    }
  };

  const flushPendingRejects = (): void => {
    if (suppressedRejects.suppressed > 0 && rejectTokens >= 1) {
      rejectTokens -= 1;
      flushSuppressed(suppressedRejects);
    }
  };

  const flushNotModified = (windowMs: number): void => {
    if (!daemonLog || (notModified.size === 0 && notModifiedOverflow === 0)) {
      return;
    }
    // Detach counts before emission so a logger throw cannot replay them.
    const pending = [...notModified];
    const pendingOverflow = notModifiedOverflow;
    notModified.clear();
    notModifiedOverflow = 0;
    context.with(ROOT_CONTEXT, () => {
      for (const [route, { polls, originalBytes }] of pending) {
        daemonLog.info(
          'access polls aggregated',
          {
            route,
            ...(originalBytes !== undefined
              ? { routeOriginalBytes: originalBytes }
              : {}),
            polls,
            status: 304,
            windowMs,
          },
          { accessLog: true },
        );
      }
      if (pendingOverflow > 0) {
        daemonLog.info(
          'access polls aggregated',
          {
            route: NOT_MODIFIED_OVERFLOW_ROUTE,
            polls: pendingOverflow,
            status: 304,
            windowMs,
          },
          { accessLog: true },
        );
      }
    });
  };

  const controller: AccessLogController = {
    sealAndFlushSuppressed: () => {
      if (sealed) return;
      sealed = true;
      try {
        flushSuppressed(suppressed);
      } catch {
        // Diagnostic logging must not prevent daemon shutdown.
      }
      try {
        flushSuppressed(suppressedRejects);
      } catch {
        // Diagnostic logging must not prevent daemon shutdown.
      }
      try {
        flushNotModified(
          notModifiedWindowStart === undefined
            ? 0
            : Math.max(0, Math.round(monotonicNow() - notModifiedWindowStart)),
        );
      } catch {
        // Diagnostic logging must not prevent daemon shutdown.
      }
    },
  };
  (app.locals as AccessLogAppLocals)[ACCESS_LOG_CONTROLLER_LOCAL] = controller;

  if (!daemonLog) return controller;

  app.use((req, res, next) => {
    const { method, path: reqPath } = req;
    if (
      (method === 'GET' && reqPath === '/health') ||
      (method === 'POST' && reqPath.endsWith('/heartbeat'))
    ) {
      return next();
    }
    const startMs = monotonicNow();
    res.on('finish', () => {
      try {
        if (sealed) return;
        const status = res.statusCode;
        if (method === 'GET' && reqPath.endsWith('/events') && status === 200) {
          return;
        }
        if (status === 304) {
          // A revalidation is not a diagnostic the operator competes for, so
          // it spends no token and is not counted as suppression. It still
          // releases an already-pending loss summary: a client that drains
          // the operator budget and then settles into conditional polling
          // must not hide the dropped records for the rest of the run.
          refill();
          refillReject();
          try {
            flushPendingSuppressed();
          } catch {
            // A failed release must not skip the other diagnostics or count.
          }
          try {
            flushPendingRejects();
          } catch {
            // A failed release must not skip the aggregate or its count.
          }
          const now = monotonicNow();
          const elapsed =
            notModifiedWindowStart === undefined
              ? 0
              : now - notModifiedWindowStart;
          if (elapsed >= NOT_MODIFIED_WINDOW_MS) {
            notModifiedWindowStart = now;
            try {
              flushNotModified(Math.round(elapsed));
            } catch {
              // The old counts are already reset; count the triggering poll.
            }
          } else if (notModifiedWindowStart === undefined) {
            notModifiedWindowStart = now;
          }
          const pollRoute = truncateUtf8(
            `${method} ${reqPath}`,
            ROUTE_MAX_BYTES,
          );
          const seen = notModified.get(pollRoute.value);
          if (seen !== undefined) {
            seen.polls += 1;
            if (pollRoute.originalBytes !== undefined) {
              seen.originalBytes = pollRoute.originalBytes;
            }
          } else {
            if (notModified.size >= NOT_MODIFIED_MAX_ROUTES) {
              // Keep frequent routes against one-shot paths; evicted counts
              // join the existing overflow rather than a second record.
              let victim:
                | [string, { polls: number; originalBytes?: number }]
                | undefined;
              for (const entry of notModified) {
                if (victim === undefined || entry[1].polls < victim[1].polls) {
                  victim = entry;
                }
              }
              if (victim !== undefined) {
                notModified.delete(victim[0]);
                notModifiedOverflow += victim[1].polls;
              }
            }
            notModified.set(pollRoute.value, {
              polls: 1,
              ...(pollRoute.originalBytes !== undefined
                ? { originalBytes: pollRoute.originalBytes }
                : {}),
            });
          }
          return;
        }
        refill();
        refillReject();
        const isPreAuthReject = Boolean(
          (res.locals as Record<string, unknown> | undefined)?.[
            ACCESS_LOG_REJECT_LOCAL
          ],
        );
        // Select the accumulator and the budget BEFORE flushing: a reject
        // flood must never spend an operator token, not even on the flush.
        if (isPreAuthReject) {
          flushPendingRejects();
          if (rejectTokens < 1) {
            countSuppressed(suppressedRejects, status);
            return;
          }
          rejectTokens -= 1;
        } else {
          flushPendingSuppressed();
          if (tokens < 1) {
            countSuppressed(suppressed, status);
            return;
          }
          tokens -= 1;
        }

        const route = truncateUtf8(`${method} ${reqPath}`, ROUTE_MAX_BYTES);
        const sessionMatch = reqPath.match(SESSION_ID_RE);
        const sessionId = sessionMatch?.[1]
          ? truncateUtf8(sessionMatch[1], SESSION_ID_MAX_BYTES)
          : undefined;
        const rawClientId = firstRawHeader(req.rawHeaders, 'x-qwen-client-id');
        const clientId = rawClientId
          ? truncateUtf8(rawClientId, CLIENT_ID_MAX_BYTES)
          : undefined;
        // With telemetry on, the daemon request span stamps the trace prefix
        // on this line already; this field covers telemetry-off deployments,
        // where it is the only traceId link between a daemon log line and the
        // caller that sent the traceparent header.
        const inboundTraceId = getDaemonTelemetryInboundTraceId(res);
        const locals = res.locals as Record<string, unknown> | undefined;
        const errorCode =
          status >= 400 &&
          typeof locals?.[ACCESS_LOG_ERROR_CODE_LOCAL] === 'string'
            ? (locals[ACCESS_LOG_ERROR_CODE_LOCAL] as string)
            : undefined;
        const errorReason =
          status >= 400 &&
          typeof locals?.[ACCESS_LOG_ERROR_REASON_LOCAL] === 'string'
            ? (locals[ACCESS_LOG_ERROR_REASON_LOCAL] as string)
            : undefined;
        const ctx = {
          route: route.value,
          ...(route.originalBytes
            ? { routeOriginalBytes: route.originalBytes }
            : {}),
          ...(sessionId
            ? {
                sessionId: sessionId.value,
                ...(sessionId.originalBytes
                  ? { sessionIdOriginalBytes: sessionId.originalBytes }
                  : {}),
              }
            : {}),
          ...(clientId
            ? {
                clientId: clientId.value,
                ...(clientId.originalBytes
                  ? { clientIdOriginalBytes: clientId.originalBytes }
                  : {}),
              }
            : {}),
          ...(inboundTraceId ? { traceId: inboundTraceId } : {}),
          ...(errorCode ? { code: errorCode } : {}),
          ...(errorReason ? { reason: errorReason } : {}),
          status,
          durationMs: Math.max(0, Math.round(monotonicNow() - startMs)),
        };
        if (status >= 400) daemonLog.warn('request completed', ctx);
        else daemonLog.info('request completed', ctx, { accessLog: true });
      } catch {
        // Logging failure must not affect the request.
      }
    });
    next();
  });

  return controller;
}
