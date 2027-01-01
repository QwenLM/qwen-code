/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { mapDomainErrorToErrorKind } from '@qwen-code/acp-bridge';
import {
  SubscriberLimitExceededError,
  type BridgeEvent,
  type EventBusSubscriberDiagnostic,
} from '@qwen-code/acp-bridge/eventBus';
import {
  addDaemonRequestAttribute,
  captureDaemonTelemetryContext,
  emitDaemonLog,
  runWithDaemonTelemetryContext,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import type { Application, Request, Response } from 'express';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import { resolveWriterIdleBudgetMs } from '../daemon-status.js';
import { errorMessage } from '../server/error-response.js';
import {
  parseLastEventId,
  parseMaxQueuedQuery,
} from '../server/request-helpers.js';
import { setDaemonTelemetryWorkspace } from '../server/telemetry.js';
import { checkSseAdmission, countSseStream } from '../sse-occupancy.js';
import { parseEventEpochHeader } from '../sse-last-event-id.js';
import { parseVirtualSubagentSessionId } from '../virtual-subagent-sessions.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  MAX_SELECTOR_CHARS,
  resolveWorkspaceEntryBySelector,
  sendConversationRuntimeUnavailable,
  sendDaemonDrainingError,
  sendUntrustedWorkspaceResponse,
  sendWorkspaceMismatch,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import { markAccessAuditClose } from '../server/access-audit.js';
import { requireSessionRuntime } from './session-runtime.js';
import {
  boundedDiagnosticString,
  forceCloseSseResponse,
  parsePreviousSseStreamId,
  parseSseClientId,
  parseSseConnectReason,
  prepareSseEventPayload,
  SSE_STREAM_ID_HEADER,
  type RegisterSseEventsRoutesDeps,
} from './sse-events.js';
import { createSseDeltaCoalescer } from './sse-delta-coalescer.js';

export const MUX_STREAM_TOKEN_HEADER = 'X-Qwen-Mux-Stream-Token';
export const MAX_SUBSCRIPTIONS_PER_MUX_STREAM = 64;

export const SUBSCRIPTION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const WRITER_IDLE_FORCE_CLOSE_GRACE_MS = 5_000;

interface ActiveMuxSubscription {
  readonly subscriptionId: string;
  readonly sessionId: string;
  readonly abort: AbortController;
  readonly workspaceTrusted: boolean;
}

interface PendingMuxSubscription {
  readonly subscriptionId: string;
  readonly abort: AbortController;
  cancelled: boolean;
}

interface ServerMuxStream {
  readonly streamId: string;
  readonly streamToken: string;
  readonly res: Response;
  readonly subscriptions: Map<string, ActiveMuxSubscription>;
  readonly pendingSubscriptions: Map<string, PendingMuxSubscription>;
  closed: boolean;
  write(
    frame: string,
    countEventFrame?: boolean,
    signal?: AbortSignal,
  ): Promise<'settled' | 'closed'>;
  emitDiagnostic(
    diagnostic: EventBusSubscriberDiagnostic,
    context: {
      subscriptionId: string;
      sessionId: string;
      clientId?: string;
    },
  ): boolean;
  cleanup(reason?: string): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatMuxFrame(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function verifyStreamToken(
  expected: string,
  actual: string | undefined,
): boolean {
  if (!actual || actual.length !== expected.length) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function resolveSelectedWorkspaceRuntime(
  workspaceRegistry: WorkspaceRegistry,
  selector: string,
  sessionId: string,
  res: Response,
): WorkspaceRuntime | null {
  if (
    typeof workspaceRegistry.getManagedEntryByWorkspaceId === 'function' &&
    typeof workspaceRegistry.getManagedEntryByWorkspaceCwd === 'function'
  ) {
    const managed =
      workspaceRegistry.getManagedEntryByWorkspaceId(selector) ??
      workspaceRegistry.getManagedEntryByWorkspaceCwd(selector);
    if (managed?.internal) {
      const runtime =
        managed.state === 'active' ? managed.current?.runtime : undefined;
      if (!runtime) {
        sendConversationRuntimeUnavailable(res);
        return null;
      }
      return runtime;
    }
  }

  const entry = resolveWorkspaceEntryBySelector(workspaceRegistry, selector);
  if (!entry) {
    sendWorkspaceMismatch(res, workspaceRegistry);
    return null;
  }
  const runtime = entry.state === 'active' ? entry.current?.runtime : undefined;
  if (!runtime) {
    sendWorkspaceRuntimeUnavailable(res, entry);
    return null;
  }
  // Never fall back to primary or expose untrusted secondary workspaces.
  // Primary untrusted workspaces remain subscribable with workflow redaction
  // applied on emitted frames, matching `GET /session/:id/events`.
  if (!runtime.primary && !runtime.trusted) {
    sendUntrustedWorkspaceResponse(res, {
      sessionId,
      workspaceCwd: entry.workspaceCwd,
      workspaceId: entry.workspaceId,
    });
    return null;
  }
  return runtime;
}

function readMuxTokenHeader(req: Request): string | undefined {
  const raw = req.headers[MUX_STREAM_TOKEN_HEADER.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  return undefined;
}

/**
 * Registers multiplexed REST SSE endpoints behind the daemon's standard auth
 * middleware:
 *   - `GET /events/multiplex` (ownership: process-global)
 *   - `POST /events/multiplex/:streamId/subscriptions` (ownership:
 *     process-global stream lookup + per-subscription selected-runtime or
 *     live-session-owner)
 *   - `DELETE /events/multiplex/:streamId/subscriptions/:subscriptionId`
 *     (ownership: process-global)
 */
export function registerSseMultiplexRoutes(
  app: Application,
  deps: RegisterSseEventsRoutesDeps,
): void {
  const {
    workspaceRegistry,
    daemonLog,
    sendBridgeError,
    writerIdleTimeoutMs,
    admissionCaps,
  } = deps;
  const streams = new Map<string, ServerMuxStream>();

  // Ownership: process-global. Opens one physical HTTP/1.1 SSE stream counted
  // as a single `restEvents` slot in shared SSE occupancy.
  app.get('/events/multiplex', (req, res) => {
    if (
      !checkSseAdmission({
        surface: 'restEvents',
        req,
        res,
        caps: admissionCaps,
        daemonLog,
        logContext: { route: 'GET /events/multiplex' },
      })
    ) {
      return;
    }

    const streamId = randomUUID();
    const streamToken = randomBytes(32).toString('hex');
    const openedAtMs = performance.now();
    const telemetryContext = captureDaemonTelemetryContext();
    const subscriptions = new Map<string, ActiveMuxSubscription>();
    const pendingSubscriptions = new Map<string, PendingMuxSubscription>();
    let closed = false;
    let closeReason: string | undefined;
    let releaseSseCount: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let idleTimer: ReturnType<typeof setInterval> | undefined;
    let writeChain: Promise<void> = Promise.resolve();
    let activeDrainStartedAt: number | undefined;
    let backpressureCount = 0;
    let maxDrainWaitMs = 0;
    let slowWarningCount = 0;
    let eventFramesWriteSettled = 0;

    const emitMuxTelemetry = (
      eventName: string,
      body: string,
      attributes: Record<string, string | number | boolean>,
    ) => {
      try {
        void runWithDaemonTelemetryContext(telemetryContext, async () => {
          emitDaemonLog(body, attributes, { eventName });
        });
      } catch {
        /* telemetry must never disrupt SSE delivery */
      }
    };

    try {
      addDaemonRequestAttribute('qwen-code.daemon.sse.stream_id', streamId);
    } catch {
      /* ignore */
    }

    const cleanup = (reason?: string) => {
      if (closed) return;
      closed = true;
      if (reason && !closeReason) closeReason = reason;
      streams.delete(streamId);
      activeDrainStartedAt = undefined;
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      if (idleTimer !== undefined) {
        clearInterval(idleTimer);
        idleTimer = undefined;
      }
      const subscriptionsClosed = subscriptions.size;
      for (const sub of subscriptions.values()) {
        sub.abort.abort();
      }
      subscriptions.clear();
      for (const pending of pendingSubscriptions.values()) {
        pending.cancelled = true;
        pending.abort.abort();
      }
      pendingSubscriptions.clear();
      releaseSseCount?.();
      releaseSseCount = undefined;
      const durationMs = Math.round(performance.now() - openedAtMs);
      const effectiveCloseReason = closeReason ?? 'client_disconnect';
      try {
        daemonLog?.info('Multiplexed SSE stream closed', {
          streamId,
          closeReason: effectiveCloseReason,
          subscriptionsClosed,
          backpressureCount,
          maxDrainWaitMs: Math.round(maxDrainWaitMs),
          slowWarningCount,
          eventFramesWriteSettled,
          durationMs,
        });
      } catch {
        /* diagnostics must not interfere with teardown */
      }
      emitMuxTelemetry(
        'qwen-code.daemon.sse.closed',
        'Daemon multiplexed SSE stream closed.',
        {
          'qwen-code.daemon.sse.stream_id': streamId,
          'qwen-code.daemon.sse.multiplex': true,
          'qwen-code.daemon.sse.close_reason': effectiveCloseReason,
          'qwen-code.daemon.sse.subscriptions_closed': subscriptionsClosed,
          'qwen-code.daemon.sse.backpressure_count': backpressureCount,
          'qwen-code.daemon.sse.max_drain_wait_ms': Math.round(maxDrainWaitMs),
          'qwen-code.daemon.sse.slow_warning_count': slowWarningCount,
          'qwen-code.daemon.sse.event_frames_write_settled':
            eventFramesWriteSettled,
          'qwen-code.daemon.sse.duration_ms': durationMs,
        },
      );
    };

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader(SSE_STREAM_ID_HEADER, streamId);
    res.setHeader(MUX_STREAM_TOKEN_HEADER, streamToken);

    res.prependOnceListener('finish', () => cleanup('stream_finish'));
    res.prependOnceListener('close', () => cleanup('client_disconnect'));
    releaseSseCount = countSseStream('restEvents', req, res);

    try {
      res.flushHeaders();
    } catch {
      cleanup('socket_error');
      try {
        if (!res.writableEnded) res.end();
      } catch {
        /* socket unusable */
      }
      return;
    }

    if (closed || res.destroyed || res.writableEnded) {
      cleanup('client_disconnect');
      return;
    }

    const doWrite = (
      chunk: string,
      countEventFrame: boolean,
      signal?: AbortSignal,
    ): Promise<'settled' | 'closed'> =>
      new Promise((resolve, reject) => {
        if (closed || signal?.aborted || res.writableEnded || res.destroyed) {
          resolve('closed');
          return;
        }
        let ok: boolean;
        try {
          ok = res.write(chunk);
        } catch (err) {
          if (!closeReason) closeReason = 'socket_error';
          reject(err);
          return;
        }
        if (ok) {
          if (countEventFrame) eventFramesWriteSettled += 1;
          resolve('settled');
          return;
        }
        backpressureCount += 1;
        const drainStartedAt = performance.now();
        activeDrainStartedAt = drainStartedAt;
        const settle = (outcome: 'settled' | 'closed') => {
          const waitedMs = performance.now() - drainStartedAt;
          if (waitedMs > maxDrainWaitMs) maxDrainWaitMs = waitedMs;
          activeDrainStartedAt = undefined;
          res.off('drain', onDrain);
          res.off('close', onClose);
          res.off('error', onError);
          if (outcome === 'settled' && countEventFrame) {
            eventFramesWriteSettled += 1;
          }
          resolve(outcome);
        };
        const onDrain = () => settle('settled');
        const onClose = () => settle('closed');
        const onError = (err: Error) => {
          activeDrainStartedAt = undefined;
          if (!closeReason) closeReason = 'socket_error';
          res.off('drain', onDrain);
          res.off('close', onClose);
          res.off('error', onError);
          reject(err);
        };
        res.once('drain', onDrain);
        res.once('close', onClose);
        res.once('error', onError);
      });

    const write = (
      chunk: string,
      countEventFrame = false,
      signal?: AbortSignal,
    ): Promise<'settled' | 'closed'> => {
      const next = writeChain.then(() =>
        doWrite(chunk, countEventFrame, signal),
      );
      writeChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const emitDiagnostic: ServerMuxStream['emitDiagnostic'] = (
      diagnostic,
      context,
    ): boolean => {
      const triggerEventType = boundedDiagnosticString(
        diagnostic.data.triggerEventType,
      );
      const common = {
        queueSize: diagnostic.data.queueSize,
        maxQueued: diagnostic.data.maxQueued,
        queuedBytes: diagnostic.data.queuedBytes,
        maxQueuedBytes: diagnostic.data.maxQueuedBytes,
        triggerEventType,
        triggerEventBytes: diagnostic.data.triggerEventBytes,
      };
      const telemetryCommon: Record<string, string | number | boolean> = {
        'qwen-code.daemon.sse.stream_id': streamId,
        'qwen-code.daemon.sse.multiplex': true,
        'qwen-code.daemon.sse.subscription_id': context.subscriptionId,
        'qwen-code.session_id': context.sessionId,
        ...(context.clientId
          ? { 'qwen-code.daemon.client_id': context.clientId }
          : {}),
        'qwen-code.daemon.sse.queue_size': common.queueSize,
        'qwen-code.daemon.sse.max_queued': common.maxQueued,
        'qwen-code.daemon.sse.queued_bytes': common.queuedBytes,
        'qwen-code.daemon.sse.max_queued_bytes': common.maxQueuedBytes,
        'qwen-code.daemon.sse.trigger_event_type': common.triggerEventType,
        'qwen-code.daemon.sse.trigger_event_bytes': common.triggerEventBytes,
      };
      let handled = false;
      if (diagnostic.type === 'slow_client_warning') {
        slowWarningCount += 1;
        const logContext = {
          streamId,
          subscriptionId: context.subscriptionId,
          sessionId: context.sessionId,
          ...(context.clientId ? { clientId: context.clientId } : {}),
          ...common,
          threshold: diagnostic.data.threshold,
          lastEventId: diagnostic.data.lastEventId,
        };
        try {
          if (daemonLog) {
            daemonLog.warn('Multiplexed SSE slow client warning', logContext);
          } else {
            writeStderrLine(
              `qwen serve: Multiplexed SSE slow client warning ${JSON.stringify(logContext)}`,
            );
          }
          handled = true;
        } catch {
          handled = false;
        }
        emitMuxTelemetry(
          'qwen-code.daemon.sse.slow_client_warning',
          'Daemon multiplexed SSE slow client warning.',
          {
            ...telemetryCommon,
            'qwen-code.daemon.sse.threshold': diagnostic.data.threshold,
            'qwen-code.daemon.sse.last_event_id': diagnostic.data.lastEventId,
          },
        );
      } else {
        const reason = boundedDiagnosticString(diagnostic.data.reason);
        const threshold =
          diagnostic.data.reason === 'queue_bytes_overflow'
            ? 'bytes'
            : 'frames';
        const logContext = {
          streamId,
          subscriptionId: context.subscriptionId,
          sessionId: context.sessionId,
          ...(context.clientId ? { clientId: context.clientId } : {}),
          ...common,
          threshold,
          reason,
          droppedAfter: diagnostic.data.droppedAfter,
          ...(diagnostic.data.eventBytes !== undefined
            ? { eventBytes: diagnostic.data.eventBytes }
            : {}),
        };
        try {
          if (daemonLog) {
            daemonLog.warn('Multiplexed SSE client evicted', logContext);
          } else {
            writeStderrLine(
              `qwen serve: Multiplexed SSE client evicted ${JSON.stringify(logContext)}`,
            );
          }
          handled = true;
        } catch {
          handled = false;
        }
        emitMuxTelemetry(
          'qwen-code.daemon.sse.client_evicted',
          'Daemon multiplexed SSE client evicted.',
          {
            ...telemetryCommon,
            'qwen-code.daemon.sse.threshold': threshold,
            'qwen-code.daemon.sse.event_bus_eviction_reason': reason,
            'qwen-code.daemon.sse.dropped_after_event_id':
              diagnostic.data.droppedAfter,
            ...(diagnostic.data.eventBytes !== undefined
              ? {
                  'qwen-code.daemon.sse.rejected_event_bytes':
                    diagnostic.data.eventBytes,
                }
              : {}),
          },
        );
      }
      return handled;
    };

    const streamRecord: ServerMuxStream = {
      streamId,
      streamToken,
      res,
      subscriptions,
      pendingSubscriptions,
      get closed() {
        return closed;
      },
      set closed(val: boolean) {
        closed = val;
      },
      write,
      emitDiagnostic,
      cleanup,
    };
    streams.set(streamId, streamRecord);

    res.on('error', (err) => {
      try {
        daemonLog?.error('Multiplexed SSE socket error', err, { streamId });
      } catch {
        /* ignore */
      }
      cleanup('socket_error');
    });

    // Flush the handshake frame immediately so reverse proxies and fetch
    // consumers receive the stream credentials even if custom headers are
    // stripped by an intermediary.
    void write(
      formatMuxFrame({
        v: 1,
        type: 'mux_ready',
        data: { streamId, streamToken },
      }),
    ).catch(() => {
      cleanup('socket_error');
    });

    heartbeat = setInterval(() => {
      if (closed || res.writableEnded || activeDrainStartedAt !== undefined) {
        return;
      }
      void write(': heartbeat\n\n').catch(() => {
        cleanup('socket_error');
      });
    }, deps.muxHeartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();

    const writerIdleBudgetMs = resolveWriterIdleBudgetMs(writerIdleTimeoutMs);
    if (writerIdleBudgetMs > 0) {
      const checkIntervalMs = Math.max(
        250,
        Math.min(5_000, Math.floor(writerIdleBudgetMs / 4)),
      );
      idleTimer = setInterval(() => {
        if (closed || res.writableEnded || activeDrainStartedAt === undefined) {
          return;
        }
        const idleForMs = performance.now() - activeDrainStartedAt;
        if (idleForMs < writerIdleBudgetMs) return;
        closeReason = 'writer_idle_timeout';
        let evictionFramesQueued = true;
        for (const sub of subscriptions.values()) {
          try {
            res.write(
              formatMuxFrame({
                v: 1,
                type: 'mux_event',
                subscriptionId: sub.subscriptionId,
                sessionId: sub.sessionId,
                event: prepareSseEventPayload(
                  {
                    v: 1,
                    type: 'client_evicted',
                    data: {
                      reason: 'writer_idle_timeout',
                      errorKind: 'writer_idle_timeout',
                      idleForMs,
                      timeoutMs: writerIdleBudgetMs,
                    },
                  },
                  sub.workspaceTrusted,
                ),
              }),
            );
          } catch {
            evictionFramesQueued = false;
            break;
          }
        }
        try {
          daemonLog?.warn('Multiplexed SSE writer idle timeout', {
            streamId,
            idleForMs,
            timeoutMs: writerIdleBudgetMs,
            activeSubscriptions: subscriptions.size,
          });
        } catch {
          /* ignore */
        }
        cleanup('writer_idle_timeout');
        // Mirror single-session sse-events.ts: prefer graceful FIN via res.end()
        // so the queued eviction frames reach a recovering reader, with a 5s
        // forced-close backstop if the peer never drains.
        if (evictionFramesQueued && !res.destroyed && !res.writableEnded) {
          try {
            const forceCloseTimer = setTimeout(() => {
              forceCloseSseResponse(res, closeReason ?? 'writer_idle_timeout');
            }, WRITER_IDLE_FORCE_CLOSE_GRACE_MS);
            forceCloseTimer.unref();
            const cancelForceClose = () => clearTimeout(forceCloseTimer);
            res.once('close', cancelForceClose);
            res.once('finish', cancelForceClose);
            markAccessAuditClose(res, closeReason ?? 'writer_idle_timeout');
            res.end();
            if (res.destroyed || res.writableFinished) {
              clearTimeout(forceCloseTimer);
            }
          } catch {
            forceCloseSseResponse(res, closeReason ?? 'writer_idle_timeout');
          }
        } else {
          forceCloseSseResponse(res, closeReason ?? 'writer_idle_timeout');
        }
      }, checkIntervalMs);
      idleTimer.unref();
    }

    try {
      daemonLog?.info('Multiplexed SSE stream opened', { streamId });
    } catch {
      /* ignore */
    }
    emitMuxTelemetry(
      'qwen-code.daemon.sse.opened',
      'Daemon multiplexed SSE stream opened.',
      {
        'qwen-code.daemon.sse.stream_id': streamId,
        'qwen-code.daemon.sse.multiplex': true,
      },
    );
  });

  // Ownership: process-global stream lookup + per-subscription selected-runtime
  // (when `workspace` is supplied) or live-session-owner (when omitted).
  app.post('/events/multiplex/:streamId/subscriptions', async (req, res) => {
    const streamId = req.params['streamId'];
    const stream = streams.get(streamId);
    if (!stream || stream.closed || stream.res.writableEnded) {
      res.status(404).json({
        error: 'Multiplexed SSE stream not found or already closed',
        code: 'mux_stream_not_found',
      });
      return;
    }

    if (!verifyStreamToken(stream.streamToken, readMuxTokenHeader(req))) {
      res.status(403).json({
        error: 'Invalid multiplexed SSE stream token',
        code: 'invalid_mux_stream_token',
      });
      return;
    }

    const body = req.body;
    if (!isRecord(body)) {
      res.status(400).json({
        error: 'Request body must be a JSON object',
        code: 'invalid_request',
      });
      return;
    }

    const subscriptionId = body['subscriptionId'];
    if (
      typeof subscriptionId !== 'string' ||
      !SUBSCRIPTION_ID_RE.test(subscriptionId)
    ) {
      res.status(400).json({
        error: 'Invalid or missing subscriptionId',
        code: 'invalid_subscription_id',
      });
      return;
    }

    if (
      stream.subscriptions.has(subscriptionId) ||
      stream.pendingSubscriptions.has(subscriptionId)
    ) {
      res.status(409).json({
        error: 'Subscription id already active on this stream',
        code: 'duplicate_subscription_id',
      });
      return;
    }

    if (
      stream.subscriptions.size + stream.pendingSubscriptions.size >=
      MAX_SUBSCRIPTIONS_PER_MUX_STREAM
    ) {
      res.status(429).json({
        error: `Multiplexed stream subscription limit (${MAX_SUBSCRIPTIONS_PER_MUX_STREAM}) reached`,
        code: 'mux_subscription_limit_exceeded',
        maxSubscriptions: MAX_SUBSCRIPTIONS_PER_MUX_STREAM,
      });
      return;
    }

    const sessionId = body['sessionId'];
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      res.status(400).json({
        error: 'Invalid or missing sessionId',
        code: 'invalid_session_id',
      });
      return;
    }

    const rawWorkspace = body['workspace'];
    if (rawWorkspace !== undefined) {
      if (
        typeof rawWorkspace !== 'string' ||
        rawWorkspace.length === 0 ||
        rawWorkspace.length > MAX_SELECTOR_CHARS
      ) {
        res.status(400).json({
          error: 'Invalid workspace selector',
          code: 'invalid_workspace_selector',
        });
        return;
      }
    }

    let lastEventId: number | undefined;
    if (body['lastEventId'] !== undefined) {
      const rawLast = body['lastEventId'];
      if (
        (typeof rawLast !== 'number' && typeof rawLast !== 'string') ||
        (typeof rawLast === 'number' &&
          (!Number.isSafeInteger(rawLast) || rawLast < 0))
      ) {
        res.status(400).json({
          error: 'Invalid lastEventId',
          code: 'invalid_last_event_id',
        });
        return;
      }
      const parsed = parseLastEventId(String(rawLast));
      if (parsed === undefined) {
        res.status(400).json({
          error: 'Invalid lastEventId',
          code: 'invalid_last_event_id',
        });
        return;
      }
      lastEventId = parsed;
    }

    let clientEpoch: string | undefined;
    if (body['epoch'] !== undefined) {
      if (typeof body['epoch'] !== 'string') {
        res.status(400).json({
          error: 'Invalid event epoch',
          code: 'invalid_event_epoch',
        });
        return;
      }
      clientEpoch = parseEventEpochHeader(body['epoch']);
    }

    let maxQueued: number | undefined;
    if (body['maxQueued'] !== undefined) {
      const parsedMaxQueued = parseMaxQueuedQuery(
        String(body['maxQueued']),
        res,
      );
      if (parsedMaxQueued === null) return;
      maxQueued = parsedMaxQueued;
    }

    const snapshot = body['snapshot'] === true;
    const clientId = parseSseClientId(body['clientId']);
    const connectReason = parseSseConnectReason(body['connectReason']);
    const previousStreamId = parsePreviousSseStreamId(body['previousStreamId']);
    const virtualSubagentKey = parseVirtualSubagentSessionId(sessionId);
    const routeLabel = 'POST /events/multiplex/:streamId/subscriptions';
    const diagnosticSessionId = boundedDiagnosticString(sessionId);

    const subAbort = new AbortController();
    const pending: PendingMuxSubscription = {
      subscriptionId,
      abort: subAbort,
      cancelled: false,
    };
    // Reserve the subscription id before any await so concurrent DELETE or
    // duplicate POST requests observe this in-flight attach deterministically.
    stream.pendingSubscriptions.set(subscriptionId, pending);

    let activeRuntime: WorkspaceRuntime | undefined;
    let iter: AsyncIterator<BridgeEvent>;
    let eventEpoch: string | undefined;

    try {
      if (rawWorkspace !== undefined) {
        // Selected-runtime path: strictly resolves the requested workspace and
        // never falls back to the primary runtime.
        activeRuntime =
          resolveSelectedWorkspaceRuntime(
            workspaceRegistry,
            rawWorkspace,
            sessionId,
            res,
          ) ?? undefined;
      } else if (virtualSubagentKey) {
        activeRuntime = await deps.resolveSubagentSessionRuntime(
          res,
          routeLabel,
          virtualSubagentKey.parentSessionId,
        );
      } else {
        activeRuntime = requireSessionRuntime({
          sessionId,
          route: routeLabel,
          res,
          workspaceRegistry,
          daemonLog,
        });
      }
      if (!activeRuntime) {
        subAbort.abort();
        return;
      }

      setDaemonTelemetryWorkspace(res, activeRuntime.workspaceCwd);

      if (pending.cancelled || stream.closed || stream.res.writableEnded) {
        subAbort.abort();
        if (stream.closed || stream.res.writableEnded) {
          res.status(404).json({
            error: 'Multiplexed SSE stream closed during subscribe',
            code: 'mux_stream_not_found',
          });
        } else {
          res.status(404).json({
            error: 'Subscription cancelled before attach completed',
            code: 'mux_subscription_cancelled',
          });
        }
        return;
      }

      const resolvedRuntime = activeRuntime;
      const onSubscriberDiagnostic = (
        diagnostic: EventBusSubscriberDiagnostic,
      ): boolean =>
        stream.emitDiagnostic(diagnostic, {
          subscriptionId,
          sessionId: diagnosticSessionId,
          clientId,
        });

      const openSubscription = async (): Promise<
        { iter: AsyncIterator<BridgeEvent>; busEpoch?: string } | undefined
      > => {
        const iterable = virtualSubagentKey
          ? await deps.virtualSubagentSessions?.subscribe(
              resolvedRuntime,
              sessionId,
              {
                lastEventId,
                signal: subAbort.signal,
                ...(clientId !== undefined ? { clientId } : {}),
                ...(maxQueued !== undefined ? { maxQueued } : {}),
                onSubscriberDiagnostic,
              },
            )
          : resolvedRuntime.bridge.subscribeEvents(sessionId, {
              lastEventId,
              signal: subAbort.signal,
              ...(clientId !== undefined ? { clientId } : {}),
              ...(clientEpoch !== undefined ? { epoch: clientEpoch } : {}),
              ...(maxQueued !== undefined ? { maxQueued } : {}),
              ...(snapshot ? { snapshot: true } : {}),
              onSubscriberDiagnostic,
            });
        if (!iterable) return undefined;
        const opened = { iter: iterable[Symbol.asyncIterator]() };
        if (!virtualSubagentKey) {
          try {
            return {
              ...opened,
              busEpoch: resolvedRuntime.bridge.getSessionEventEpoch(sessionId),
            };
          } catch {
            // Session torn down mid-handshake degrades to epochless stream.
          }
        }
        return opened;
      };

      const internalRuntime = isInternalWorkspaceRuntime(resolvedRuntime);
      if (internalRuntime && !deps.conversationRuntimeActivity) {
        subAbort.abort();
        sendConversationRuntimeUnavailable(res);
        return;
      }
      const opened = internalRuntime
        ? await deps.conversationRuntimeActivity!.run(openSubscription)
        : await openSubscription();
      if (!opened) {
        subAbort.abort();
        res.status(404).json({
          error: 'Subagent session not found',
          code: 'session_not_found',
          sessionId,
        });
        return;
      }
      iter = opened.iter;
      eventEpoch = opened.busEpoch;
    } catch (err) {
      subAbort.abort();
      if (res.headersSent) return;
      if (stream.closed || stream.res.writableEnded) {
        res.status(404).json({
          error: 'Multiplexed SSE stream closed during subscribe',
          code: 'mux_stream_not_found',
        });
        return;
      }
      if (pending.cancelled) {
        res.status(404).json({
          error: 'Subscription cancelled before attach completed',
          code: 'mux_subscription_cancelled',
        });
        return;
      }
      if (sendDaemonDrainingError(res, err)) return;
      if (err instanceof SubscriberLimitExceededError) {
        res.setHeader('Retry-After', '5');
        res.status(429).json({
          error: err.message,
          code: 'subscriber_limit_exceeded',
          limit: err.limit,
        });
        return;
      }
      sendBridgeError(res, err, { route: routeLabel, sessionId });
      return;
    } finally {
      if (stream.pendingSubscriptions.get(subscriptionId) === pending) {
        stream.pendingSubscriptions.delete(subscriptionId);
      }
    }

    // Re-check stream liveness, concurrent DELETE cancellation, and client
    // request liveness after the async subscription open so neither a closed
    // stream nor a DELETE arriving mid-attach can register an orphan subscriber.
    if (res.destroyed || res.writableEnded) {
      subAbort.abort();
      return;
    }
    if (stream.closed || stream.res.writableEnded) {
      subAbort.abort();
      res.status(404).json({
        error: 'Multiplexed SSE stream closed during subscribe',
        code: 'mux_stream_not_found',
      });
      return;
    }
    if (pending.cancelled) {
      subAbort.abort();
      res.status(404).json({
        error: 'Subscription cancelled before attach completed',
        code: 'mux_subscription_cancelled',
      });
      return;
    }

    if (stream.subscriptions.has(subscriptionId)) {
      subAbort.abort();
      res.status(409).json({
        error: 'Subscription id already active on this stream',
        code: 'duplicate_subscription_id',
      });
      return;
    }

    if (stream.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_MUX_STREAM) {
      subAbort.abort();
      res.status(429).json({
        error: `Multiplexed stream subscription limit (${MAX_SUBSCRIPTIONS_PER_MUX_STREAM}) reached`,
        code: 'mux_subscription_limit_exceeded',
        maxSubscriptions: MAX_SUBSCRIPTIONS_PER_MUX_STREAM,
      });
      return;
    }

    const workspaceTrusted = activeRuntime.trusted;
    const activeSub: ActiveMuxSubscription = {
      subscriptionId,
      sessionId,
      abort: subAbort,
      workspaceTrusted,
    };
    stream.subscriptions.set(subscriptionId, activeSub);
    const prepare = deps.subSessionPrepare;
    if (
      prepare &&
      !virtualSubagentKey &&
      clientId &&
      activeRuntime.bridge.isKnownClientId?.(sessionId, clientId)
    ) {
      const { workspaceCwd } = activeRuntime;
      prepare.activeStreamConnect(workspaceCwd, sessionId, clientId);
      subAbort.signal.addEventListener(
        'abort',
        () => prepare.activeStreamDisconnect(workspaceCwd, sessionId, clientId),
        { once: true },
      );
    }

    try {
      daemonLog?.info('Multiplexed SSE subscription attached', {
        streamId,
        subscriptionId,
        sessionId: diagnosticSessionId,
        clientId,
        connectReason,
        previousStreamId,
        lastEventId,
        activeSubscriptions: stream.subscriptions.size,
      });
    } catch {
      /* ignore */
    }

    res.status(200).json({
      subscriptionId,
      sessionId,
      streamId,
      ...(eventEpoch ? { eventEpoch } : {}),
    });

    void (async () => {
      let closeReason = 'source_complete';
      let errorText: string | undefined;
      const handleWriteFailure = () => {
        if (!subAbort.signal.aborted && !stream.closed) {
          stream.cleanup('socket_error');
        }
        return 'closed' as const;
      };
      const coalescer = createSseDeltaCoalescer({
        windowMs: deps.sseCoalesceWindowMs,
        maxCoalescedBytes: deps.sseCoalesceMaxBytes,
        emit: async (event) => {
          if (stream.closed || subAbort.signal.aborted) return 'closed';
          return stream
            .write(
              formatMuxFrame({
                v: 1,
                type: 'mux_event',
                subscriptionId,
                sessionId,
                event: prepareSseEventPayload(event, workspaceTrusted),
              }),
              true,
              subAbort.signal,
            )
            .catch(handleWriteFailure);
        },
        onBackgroundClosed: () => {
          coalescer.dispose();
          if (
            !stream.closed &&
            (stream.res.writableEnded || stream.res.destroyed)
          ) {
            stream.cleanup('socket_error');
          }
        },
        onBackgroundError: () => {
          coalescer.dispose();
          if (!subAbort.signal.aborted && !stream.closed) {
            stream.cleanup('socket_error');
          }
        },
      });
      const onSubAbort = () => coalescer.dispose();
      subAbort.signal.addEventListener('abort', onSubAbort, { once: true });
      if (subAbort.signal.aborted || stream.closed) {
        coalescer.dispose();
      }
      try {
        while (!stream.closed && !subAbort.signal.aborted) {
          const next = await iter.next();
          if (next.done) {
            if (!stream.closed && !subAbort.signal.aborted) {
              await coalescer.flush().catch(() => 'closed' as const);
            }
            break;
          }
          if (stream.closed || subAbort.signal.aborted) break;
          if (next.value.type === 'client_evicted') {
            closeReason = 'event_bus_evicted';
          } else if (
            next.value.type === 'session_closed' ||
            next.value.type === 'session_died'
          ) {
            closeReason = 'session_terminal';
          }
          const outcome = await coalescer
            .push(next.value)
            .catch(() => 'closed' as const);
          if (outcome === 'closed') break;
        }
      } catch (err) {
        if (!subAbort.signal.aborted && !stream.closed) {
          const flushOutcome = await coalescer
            .flush()
            .catch(() => 'closed' as const);
          if (
            flushOutcome === 'closed' ||
            subAbort.signal.aborted ||
            stream.closed
          ) {
            return;
          }
          closeReason = 'iterator_error';
          errorText = errorMessage(err);
          const errorKind = mapDomainErrorToErrorKind(err);
          writeStderrLine(
            `qwen serve: multiplexed bridge iterator error (session ${diagnosticSessionId}): ` +
              `${errorText}${errorKind ? ` [${errorKind}]` : ''}`,
          );
          await stream
            .write(
              formatMuxFrame({
                v: 1,
                type: 'mux_event',
                subscriptionId,
                sessionId,
                event: prepareSseEventPayload(
                  {
                    v: 1,
                    type: 'stream_error',
                    data: {
                      error: errorText,
                      ...(errorKind ? { errorKind } : {}),
                    },
                  },
                  workspaceTrusted,
                ),
              }),
            )
            .catch(() => undefined);
        }
      } finally {
        subAbort.signal.removeEventListener('abort', onSubAbort);
        coalescer.dispose();
        const wasActive =
          stream.subscriptions.get(subscriptionId) === activeSub;
        if (wasActive) {
          stream.subscriptions.delete(subscriptionId);
        }
        const clientUnsubscribed = subAbort.signal.aborted;
        if (!clientUnsubscribed) {
          subAbort.abort();
        }
        if (!stream.closed && !clientUnsubscribed && wasActive) {
          await stream
            .write(
              formatMuxFrame({
                v: 1,
                type: 'mux_subscription_closed',
                subscriptionId,
                sessionId,
                reason: closeReason,
                ...(errorText ? { error: errorText } : {}),
              }),
            )
            .catch(() => undefined);
        }
      }
    })();
  });

  // Ownership: process-global. Idempotently removes one logical subscription
  // from an open multiplexed stream and aborts its EventBus subscriber.
  app.delete(
    '/events/multiplex/:streamId/subscriptions/:subscriptionId',
    (req, res) => {
      const streamId = req.params['streamId'];
      const stream = streams.get(streamId);
      if (!stream || stream.closed || stream.res.writableEnded) {
        res.status(404).json({
          error: 'Multiplexed SSE stream not found or already closed',
          code: 'mux_stream_not_found',
        });
        return;
      }

      if (!verifyStreamToken(stream.streamToken, readMuxTokenHeader(req))) {
        res.status(403).json({
          error: 'Invalid multiplexed SSE stream token',
          code: 'invalid_mux_stream_token',
        });
        return;
      }

      const subscriptionId = req.params['subscriptionId'];
      const sub = stream.subscriptions.get(subscriptionId);
      if (sub) {
        stream.subscriptions.delete(subscriptionId);
        sub.abort.abort();
        res.status(200).json({
          removed: true,
          subscriptionId,
        });
        return;
      }
      const pending = stream.pendingSubscriptions.get(subscriptionId);
      if (pending) {
        pending.cancelled = true;
        pending.abort.abort();
        stream.pendingSubscriptions.delete(subscriptionId);
        res.status(200).json({
          removed: true,
          subscriptionId,
        });
        return;
      }
      res.status(200).json({
        removed: false,
        subscriptionId,
      });
    },
  );
}
