/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import type { Application, RequestHandler } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLogContext, DaemonLogger } from '../daemon-logger.js';

const telemetryMocks = vi.hoisted(() => ({
  getDaemonTelemetryInboundTraceId: vi.fn((): string | undefined => undefined),
}));

// The access log reads the caller trace id through this seam; mocking it
// keeps the suite off the real telemetry module (and its core import graph).
vi.mock('./telemetry-context.js', () => ({
  getDaemonTelemetryInboundTraceId:
    telemetryMocks.getDaemonTelemetryInboundTraceId,
}));

import {
  ACCESS_LOG_ERROR_CODE_LOCAL,
  ACCESS_LOG_ERROR_REASON_LOCAL,
  ACCESS_LOG_REJECT_LOCAL,
  installAccessLogMiddleware,
} from './access-log.js';

afterEach(() => {
  vi.restoreAllMocks();
  telemetryMocks.getDaemonTelemetryInboundTraceId.mockReset();
});

function fakeLogger(): DaemonLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    raw: vi.fn(),
    setPort: vi.fn(),
    getLogPath: () => '',
    getDaemonId: () => 'daemon:test',
    getStatus: () => ({
      runId: '00000000000000000000000000000000',
      mode: 'stderr-only',
      health: 'ok',
      issues: [],
      droppedRecords: 0,
      droppedBytes: 0,
    }),
    flush: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
}

function harness() {
  let middleware: RequestHandler | undefined;
  const app = {
    locals: {},
    use: vi.fn((handler: RequestHandler) => {
      middleware = handler;
    }),
  } as unknown as Application;
  const logger = fakeLogger();
  let now = 1_000;
  const controller = installAccessLogMiddleware(app, logger, () => now);

  const begin = (
    input: {
      path?: string;
      method?: string;
      status?: number;
      rawHeaders?: string[];
      locals?: Record<string, unknown>;
    } = {},
  ) => {
    if (!middleware) throw new Error('Access middleware was not installed');
    const response = new EventEmitter() as EventEmitter & {
      statusCode: number;
      locals: Record<string, unknown>;
    };
    response.statusCode = input.status ?? 200;
    response.locals = input.locals ?? {};
    const next = vi.fn();
    middleware(
      {
        method: input.method ?? 'GET',
        path: input.path ?? '/test',
        rawHeaders: input.rawHeaders ?? [],
      } as never,
      response as never,
      next,
    );
    return { response, next };
  };

  return {
    logger,
    controller,
    begin,
    setNow: (value: number) => {
      now = value;
    },
  };
}

describe('installAccessLogMiddleware', () => {
  it('preserves exclusions and never changes HTTP admission', () => {
    const h = harness();
    for (const request of [
      { method: 'GET', path: '/health', status: 200 },
      { method: 'POST', path: '/session/s/heartbeat', status: 204 },
      { method: 'GET', path: '/session/s/events', status: 200 },
    ]) {
      const { response, next } = h.begin(request);
      expect(next).toHaveBeenCalledOnce();
      response.emit('finish');
    }
    expect(h.logger.info).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  it('routes non-error responses to info and errors to warn', () => {
    const h = harness();
    h.begin({ path: '/success', status: 399 }).response.emit('finish');
    h.begin({ path: '/failure', status: 400 }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /success', status: 399 }),
      { accessLog: true },
    );
    expect(h.logger.warn).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /failure', status: 400 }),
    );
  });

  it('logs the rejecting branch code and reason on error responses', () => {
    const h = harness();
    h.begin({
      path: '/conflict',
      status: 409,
      locals: {
        [ACCESS_LOG_ERROR_CODE_LOCAL]: 'hosted_turn_recovery_required',
        [ACCESS_LOG_ERROR_REASON_LOCAL]: 'restore_blocked',
      },
    }).response.emit('finish');

    expect(h.logger.warn).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({
        route: 'GET /conflict',
        status: 409,
        code: 'hosted_turn_recovery_required',
        reason: 'restore_blocked',
      }),
    );

    h.begin({
      path: '/conflict-without-branch',
      status: 409,
      locals: {
        [ACCESS_LOG_ERROR_CODE_LOCAL]: 'hosted_turn_active',
      },
    }).response.emit('finish');
    const codeOnly = vi.mocked(h.logger.warn).mock.calls.at(-1)?.[1] as
      | DaemonLogContext
      | undefined;
    expect(codeOnly).toMatchObject({ code: 'hosted_turn_active' });
    expect('reason' in (codeOnly ?? {})).toBe(false);

    h.begin({
      path: '/success',
      status: 200,
      locals: {
        [ACCESS_LOG_ERROR_CODE_LOCAL]: 'never_logged',
        [ACCESS_LOG_ERROR_REASON_LOCAL]: 'never_logged',
      },
    }).response.emit('finish');
    const success = vi.mocked(h.logger.info).mock.calls.at(-1)?.[1] as
      | DaemonLogContext
      | undefined;
    expect(success).toMatchObject({ route: 'GET /success', status: 200 });
    expect('code' in (success ?? {})).toBe(false);
    expect('reason' in (success ?? {})).toBe(false);
  });

  it('joins the request log line to the caller trace when telemetry is off', () => {
    telemetryMocks.getDaemonTelemetryInboundTraceId.mockReturnValueOnce(
      '3'.repeat(32),
    );
    const h = harness();
    h.begin({ path: '/traced' }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ traceId: '3'.repeat(32) }),
      { accessLog: true },
    );
  });

  it('omits the traceId field when no inbound trace id was captured', () => {
    const h = harness();
    h.begin({ path: '/untraced' }).response.emit('finish');

    const context = vi.mocked(h.logger.info).mock.calls[0]?.[1] as
      | DaemonLogContext
      | undefined;
    expect(context).toBeDefined();
    expect('traceId' in (context ?? {})).toBe(false);
  });

  it('caps UTF-8 fields, uses the first raw client header, and tolerates clock retreat', () => {
    const h = harness();
    const sessionId = '你'.repeat(100);
    const routeSuffix = '界'.repeat(900);
    const firstClientId = '客'.repeat(100);
    const { response } = h.begin({
      path: `/session/${sessionId}/${routeSuffix}`,
      rawHeaders: [
        'X-Qwen-Client-Id',
        firstClientId,
        'x-qwen-client-id',
        'second-client',
      ],
    });
    h.setNow(900);
    response.emit('finish');

    const context = vi.mocked(h.logger.info).mock.calls[0]?.[1] as
      | DaemonLogContext
      | undefined;
    expect(context).toBeDefined();
    expect(
      Buffer.byteLength(String(context?.route), 'utf8'),
    ).toBeLessThanOrEqual(2 * 1024);
    expect(context?.['routeOriginalBytes']).toBeGreaterThan(2 * 1024);
    expect(
      Buffer.byteLength(String(context?.sessionId), 'utf8'),
    ).toBeLessThanOrEqual(256);
    expect(context?.['sessionIdOriginalBytes']).toBe(300);
    expect(
      Buffer.byteLength(String(context?.clientId), 'utf8'),
    ).toBeLessThanOrEqual(256);
    expect(context?.['clientIdOriginalBytes']).toBe(300);
    expect(context?.clientId).not.toBe('second-client');
    expect(context?.['durationMs']).toBe(0);
  });

  it('bounds bursts, emits summaries before individual records, and keeps fixed status buckets', () => {
    const h = harness();
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/burst/${i}` }).response.emit('finish');
    }
    for (const status of [201, 302, 404, 503, 700]) {
      h.begin({ path: `/suppressed/${status}`, status }).response.emit(
        'finish',
      );
    }
    expect(h.logger.info).toHaveBeenCalledTimes(60);

    h.setNow(1_500);
    h.begin({ path: '/summary-priority', status: 204 }).response.emit('finish');
    expect(h.logger.warn).toHaveBeenCalledWith('access logs suppressed', {
      suppressed: 5,
      status2xx: 1,
      status3xx: 1,
      status4xx: 1,
      status5xx: 1,
      statusOther: 1,
    });
    expect(h.logger.info).toHaveBeenCalledTimes(60);

    h.controller.sealAndFlushSuppressed();
    h.controller.sealAndFlushSuppressed();
    expect(h.logger.warn).toHaveBeenLastCalledWith('access logs suppressed', {
      suppressed: 1,
      status2xx: 1,
      status3xx: 0,
      status4xx: 0,
      status5xx: 0,
      statusOther: 0,
    });
    expect(h.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('flushes aggregate summaries in root context before the current request', () => {
    const withContext = vi.spyOn(context, 'with');
    const h = harness();
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/burst/${i}` }).response.emit('finish');
    }
    h.begin({ path: '/suppressed' }).response.emit('finish');

    h.setNow(2_000);
    h.begin({ path: '/current' }).response.emit('finish');

    expect(withContext).toHaveBeenCalledWith(
      ROOT_CONTEXT,
      expect.any(Function),
    );
    expect(h.logger.warn).toHaveBeenCalledWith(
      'access logs suppressed',
      expect.objectContaining({ suppressed: 1 }),
    );
    expect(h.logger.info).toHaveBeenLastCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /current' }),
      { accessLog: true },
    );
    expect(
      vi.mocked(h.logger.warn).mock.invocationCallOrder.at(-1),
    ).toBeLessThan(vi.mocked(h.logger.info).mock.invocationCallOrder.at(-1)!);
  });

  it('does not add access records for response close without finish', () => {
    const h = harness();
    h.begin({ path: '/aborted', status: 500 }).response.emit('close');
    expect(h.logger.info).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  it('does not move the token refill baseline backward with the clock', () => {
    const h = harness();
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/burst/${i}` }).response.emit('finish');
    }

    h.setNow(0);
    h.begin({ path: '/clock-retreat' }).response.emit('finish');
    h.setNow(1_200);
    h.begin({ path: '/small-forward-step' }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledTimes(60);
    expect(h.logger.warn).not.toHaveBeenCalled();
    h.controller.sealAndFlushSuppressed();
    expect(h.logger.warn).toHaveBeenCalledWith('access logs suppressed', {
      suppressed: 2,
      status2xx: 2,
      status3xx: 0,
      status4xx: 0,
      status5xx: 0,
      statusOther: 0,
    });
  });

  it('ignores finish callbacks that arrive after sealing', () => {
    const h = harness();
    const pending = h.begin({ path: '/late', status: 500 });
    h.controller.sealAndFlushSuppressed();
    pending.response.emit('finish');
    expect(h.logger.info).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  it('charges pre-auth gate rejects to their own budget, never the operator one', () => {
    const h = harness();
    // 92 marked rejects: past the reject burst (30) AND past the point where
    // a shared-suppressed flush would have drained the operator's burst
    // entirely — a 65-request burst was not far enough to see that cliff.
    for (let i = 0; i < 92; i += 1) {
      const { response } = h.begin({
        method: 'POST',
        path: '/session',
        status: 403,
        locals: { [ACCESS_LOG_REJECT_LOCAL]: true },
      });
      response.emit('finish');
    }
    expect(
      vi
        .mocked(h.logger.warn)
        .mock.calls.filter(([message]) => message === 'request completed'),
    ).toHaveLength(30);
    // The operator's own line is untouched by the flood.
    const { response } = h.begin({ path: '/capabilities', status: 200 });
    response.emit('finish');
    expect(h.logger.info).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /capabilities', status: 200 }),
      { accessLog: true },
    );
    // The reject flood's overflow surfaces at seal, counted on the reject
    // side only — the flush spends nothing from the operator budget.
    h.controller.sealAndFlushSuppressed();
    expect(h.logger.warn).toHaveBeenCalledWith(
      'access logs suppressed',
      expect.objectContaining({ suppressed: 62 }),
    );
  });

  it('aggregates 304 polls per route and flushes on the next window', () => {
    const h = harness();
    for (let i = 0; i < 3; i += 1) {
      h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    }
    for (let i = 0; i < 2; i += 1) {
      h.begin({ path: '/daemon/status', status: 304 }).response.emit('finish');
    }
    // Nothing per request while the window is open.
    expect(h.logger.info).not.toHaveBeenCalled();

    h.setNow(1_000 + 60_000);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledTimes(2);
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({
        route: 'GET /capabilities',
        polls: 3,
        status: 304,
        windowMs: 60_000,
      }),
      { accessLog: true },
    );
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: 'GET /daemon/status', polls: 2 }),
      { accessLog: true },
    );

    // The triggering poll belongs to the new window, not the flushed one.
    h.controller.sealAndFlushSuppressed();
    expect(h.logger.info).toHaveBeenLastCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: 'GET /capabilities', polls: 1 }),
      { accessLog: true },
    );
  });

  it('never spends the operator budget or counts suppression for 304s', () => {
    const h = harness();
    for (let i = 0; i < 80; i += 1) {
      h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    }
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/operator/${i}`, status: 200 }).response.emit('finish');
    }

    expect(h.logger.info).toHaveBeenCalledTimes(60);
    expect(h.logger.info).toHaveBeenLastCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /operator/59', status: 200 }),
      { accessLog: true },
    );
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  it('flushes the open 304 window once at seal', () => {
    const h = harness();
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    h.setNow(1_000 + 5_000);

    h.controller.sealAndFlushSuppressed();
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({
        route: 'GET /capabilities',
        polls: 1,
        windowMs: 5_000,
      }),
      { accessLog: true },
    );

    h.controller.sealAndFlushSuppressed();
    expect(h.logger.info).toHaveBeenCalledTimes(1);
  });

  it('anchors windowMs at the first poll, excluding idle time after mount', () => {
    const h = harness();
    h.setNow(41_000);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    h.setNow(46_000);

    h.controller.sealAndFlushSuppressed();
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ polls: 1, windowMs: 5_000 }),
      { accessLog: true },
    );
  });

  it('bounds distinct 304 routes and folds the rest into one overflow line', () => {
    const h = harness();
    for (let i = 0; i < 40; i += 1) {
      h.begin({ path: `/r${i}`, status: 304 }).response.emit('finish');
    }
    h.setNow(1_000 + 60_000);
    h.begin({ path: '/trigger', status: 304 }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledTimes(33);
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: '(other routes)', polls: 8 }),
      { accessLog: true },
    );
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: 'GET /r8', polls: 1 }),
      { accessLog: true },
    );
  });

  it('evicts the least-polled route into overflow when the map is full', () => {
    const h = harness();
    for (let i = 0; i < 32; i += 1) {
      h.begin({ path: `/r${i}`, status: 304 }).response.emit('finish');
    }
    h.begin({ path: '/r0', status: 304 }).response.emit('finish');
    h.begin({ path: '/r32', status: 304 }).response.emit('finish');
    h.setNow(1_000 + 60_000);
    h.begin({ path: '/trigger', status: 304 }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledTimes(33);
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: 'GET /r0', polls: 2 }),
      { accessLog: true },
    );
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: 'GET /r32', polls: 1 }),
      { accessLog: true },
    );
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: '(other routes)', polls: 1 }),
      { accessLog: true },
    );
  });

  it('keeps counting a tracked route when the full map has overflow', () => {
    const h = harness();
    for (let i = 0; i < 33; i += 1) {
      h.begin({ path: `/r${i}`, status: 304 }).response.emit('finish');
    }
    for (let i = 0; i < 2; i += 1) {
      h.begin({ path: '/r1', status: 304 }).response.emit('finish');
    }
    h.setNow(1_000 + 60_000);
    h.begin({ path: '/trigger', status: 304 }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledTimes(33);
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: 'GET /r1', polls: 3 }),
      { accessLog: true },
    );
    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: '(other routes)', polls: 1 }),
      { accessLog: true },
    );
  });

  it('truncates and merges aggregate route keys and refreshes their original byte length', () => {
    const h = harness();
    const sharedPrefix = `/long/${'界'.repeat(700)}`;
    const firstRoute = `${sharedPrefix}/a`;
    const secondRoute = `${sharedPrefix}/longer`;
    const firstFullRoute = `GET ${firstRoute}`;
    const secondFullRoute = `GET ${secondRoute}`;
    const firstOriginalBytes = Buffer.byteLength(firstFullRoute, 'utf8');
    const secondOriginalBytes = Buffer.byteLength(secondFullRoute, 'utf8');
    expect(firstOriginalBytes).toBeGreaterThan(2 * 1024);
    expect(secondOriginalBytes).toBeGreaterThan(firstOriginalBytes);

    h.begin({ path: firstRoute, status: 304 }).response.emit('finish');
    h.begin({ path: secondRoute, status: 304 }).response.emit('finish');
    h.controller.sealAndFlushSuppressed();

    const aggregates = vi
      .mocked(h.logger.info)
      .mock.calls.filter(([message]) => message === 'access polls aggregated');
    expect(aggregates).toHaveLength(1);
    const emitted = aggregates[0]?.[1] as
      | { route: string; polls: number; routeOriginalBytes: number }
      | undefined;
    expect(emitted).toBeDefined();
    expect(Buffer.byteLength(emitted!.route, 'utf8')).toBeLessThanOrEqual(
      2 * 1024,
    );
    expect(firstFullRoute.startsWith(emitted!.route)).toBe(true);
    expect(secondFullRoute.startsWith(emitted!.route)).toBe(true);
    expect(emitted).toEqual(
      expect.objectContaining({
        polls: 2,
        routeOriginalBytes: secondOriginalBytes,
      }),
    );
  });

  it('still logs non-304 redirects per request', () => {
    const h = harness();
    h.begin({ path: '/redirect', status: 302 }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /redirect', status: 302 }),
      { accessLog: true },
    );
  });

  it('releases a pending loss summary on a 304-only tail', () => {
    const h = harness();
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/burst/${i}` }).response.emit('finish');
    }
    for (let i = 0; i < 5; i += 1) {
      h.begin({ path: `/dropped/${i}`, status: 503 }).response.emit('finish');
    }
    expect(h.logger.warn).not.toHaveBeenCalled();

    // The client settles into conditional polling. The summary must not wait
    // for a non-304 request that may never come.
    h.setNow(1_500);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');

    expect(h.logger.warn).toHaveBeenCalledWith(
      'access logs suppressed',
      expect.objectContaining({ suppressed: 5 }),
    );
    // The poll itself still costs nothing and records nothing.
    expect(h.logger.info).toHaveBeenCalledTimes(60);
  });

  it('releases a pending reject summary on a 304-only tail without touching the operator budget', () => {
    const h = harness();
    for (let i = 0; i < 40; i += 1) {
      h.begin({
        method: 'POST',
        path: '/session',
        status: 403,
        locals: { [ACCESS_LOG_REJECT_LOCAL]: true },
      }).response.emit('finish');
    }
    expect(h.logger.warn).toHaveBeenCalledTimes(30);

    // The reject budget refills at 1/s, so a full second is needed.
    h.setNow(2_000);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');

    // The reject overflow surfaces from the poll path, on the reject budget.
    expect(h.logger.warn).toHaveBeenLastCalledWith(
      'access logs suppressed',
      expect.objectContaining({ suppressed: 10 }),
    );
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/operator/${i}`, status: 200 }).response.emit('finish');
    }
    expect(h.logger.info).toHaveBeenCalledTimes(60);
    expect(h.logger.info).toHaveBeenLastCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /operator/59', status: 200 }),
      { accessLog: true },
    );
  });

  it.each(['operator', 'reject', 'both'] as const)(
    'flushes the poll window at seal when a pending %s suppression summary throws',
    (pending) => {
      const h = harness();
      if (pending !== 'reject') {
        for (let i = 0; i < 60; i += 1) {
          h.begin({ path: `/burst/${i}` }).response.emit('finish');
        }
        h.begin({ path: '/dropped', status: 503 }).response.emit('finish');
      }
      if (pending !== 'operator') {
        for (let i = 0; i < 40; i += 1) {
          h.begin({
            method: 'POST',
            path: '/session',
            status: 403,
            locals: { [ACCESS_LOG_REJECT_LOCAL]: true },
          }).response.emit('finish');
        }
      }
      h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
      vi.mocked(h.logger.warn).mockImplementation(() => {
        throw new Error('stderr failed');
      });
      h.setNow(6_000);

      h.controller.sealAndFlushSuppressed();

      expect(h.logger.info).toHaveBeenCalledWith(
        'access polls aggregated',
        expect.objectContaining({
          route: 'GET /capabilities',
          polls: 1,
          windowMs: 5_000,
        }),
        { accessLog: true },
      );
      expect(
        vi
          .mocked(h.logger.warn)
          .mock.calls.filter(
            ([message]) => message === 'access logs suppressed',
          ),
      ).toHaveLength(pending === 'both' ? 2 : 1);
    },
  );

  it.each(['operator', 'reject', 'both'] as const)(
    'counts every 304 when releasing a pending %s suppression summary throws',
    (pending) => {
      const h = harness();
      if (pending !== 'reject') {
        for (let i = 0; i < 60; i += 1) {
          h.begin({ path: `/burst/${i}` }).response.emit('finish');
        }
        h.begin({ path: '/dropped', status: 503 }).response.emit('finish');
      }
      if (pending !== 'operator') {
        for (let i = 0; i < 40; i += 1) {
          h.begin({
            method: 'POST',
            path: '/session',
            status: 403,
            locals: { [ACCESS_LOG_REJECT_LOCAL]: true },
          }).response.emit('finish');
        }
      }
      h.setNow(pending === 'operator' ? 1_500 : 2_000);
      vi.mocked(h.logger.warn).mockImplementation(() => {
        throw new Error('stderr failed');
      });

      h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
      h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
      h.controller.sealAndFlushSuppressed();

      const aggregates = vi
        .mocked(h.logger.info)
        .mock.calls.filter(
          ([message]) => message === 'access polls aggregated',
        );
      expect(aggregates).toHaveLength(1);
      expect(aggregates[0]?.[1]).toEqual(
        expect.objectContaining({ route: 'GET /capabilities', polls: 2 }),
      );
      expect(
        vi
          .mocked(h.logger.warn)
          .mock.calls.filter(
            ([message]) => message === 'access logs suppressed',
          ),
      ).toHaveLength(pending === 'both' ? 5 : 2);
    },
  );

  it('rolls over and counts the triggering 304 after suppression releases throw', () => {
    const h = harness();
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/burst/${i}` }).response.emit('finish');
    }
    h.begin({ path: '/dropped', status: 503 }).response.emit('finish');
    for (let i = 0; i < 40; i += 1) {
      h.begin({
        method: 'POST',
        path: '/session',
        status: 403,
        locals: { [ACCESS_LOG_REJECT_LOCAL]: true },
      }).response.emit('finish');
    }
    vi.mocked(h.logger.warn).mockImplementation(() => {
      throw new Error('stderr failed');
    });

    h.setNow(1_500);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    h.setNow(61_500);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ polls: 1, windowMs: 60_000 }),
      { accessLog: true },
    );
    h.controller.sealAndFlushSuppressed();
    const aggregates = vi
      .mocked(h.logger.info)
      .mock.calls.filter(([message]) => message === 'access polls aggregated');
    expect(aggregates).toHaveLength(2);
    expect(aggregates[1]?.[1]).toEqual(
      expect.objectContaining({ polls: 1, windowMs: 0 }),
    );
  });

  it('counts the trigger after a WARN release when aggregate INFO throws', () => {
    const h = harness();
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/burst/${i}` }).response.emit('finish');
    }
    h.begin({ path: '/dropped', status: 503 }).response.emit('finish');
    h.setNow(1_500);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    expect(h.logger.warn).toHaveBeenCalledWith(
      'access logs suppressed',
      expect.objectContaining({ suppressed: 1 }),
    );

    h.setNow(61_500);
    vi.mocked(h.logger.info).mockImplementationOnce(() => {
      throw new Error('aggregate sink failed');
    });
    h.begin({ path: '/trigger', status: 304 }).response.emit('finish');

    h.controller.sealAndFlushSuppressed();
    const aggregates = vi
      .mocked(h.logger.info)
      .mock.calls.filter(([message]) => message === 'access polls aggregated');
    expect(aggregates).toHaveLength(2);
    expect(aggregates[1]?.[1]).toEqual(
      expect.objectContaining({ route: 'GET /trigger', polls: 1 }),
    );
  });

  it('reports elapsed window age when a rollover flush is late', () => {
    const h = harness();
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    h.setNow(1_000 + 90_000);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ polls: 1, windowMs: 90_000 }),
      { accessLog: true },
    );
  });

  it('reports overflow per window, not cumulatively', () => {
    const h = harness();
    for (let i = 0; i < 40; i += 1) {
      h.begin({ path: `/a${i}`, status: 304 }).response.emit('finish');
    }
    h.setNow(1_000 + 60_000);
    h.begin({ path: '/a0', status: 304 }).response.emit('finish');
    for (let i = 0; i < 35; i += 1) {
      h.begin({ path: `/b${i}`, status: 304 }).response.emit('finish');
    }
    h.setNow(1_000 + 120_000);
    h.begin({ path: '/b0', status: 304 }).response.emit('finish');

    const overflow = vi
      .mocked(h.logger.info)
      .mock.calls.filter(
        ([message, ctx]) =>
          message === 'access polls aggregated' &&
          (ctx as { route?: string }).route === '(other routes)',
      );
    expect(overflow).toHaveLength(2);
    expect((overflow[0][1] as { polls: number }).polls).toBe(8);
    expect((overflow[1][1] as { polls: number }).polls).toBe(4);
  });

  it('does not re-flush until the next window elapses', () => {
    const h = harness();
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    h.setNow(1_000 + 60_000);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    expect(h.logger.info).toHaveBeenCalledTimes(1);

    h.setNow(1_000 + 61_000);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    expect(h.logger.info).toHaveBeenCalledTimes(1);

    h.controller.sealAndFlushSuppressed();
    expect(h.logger.info).toHaveBeenCalledTimes(2);
    expect(h.logger.info).toHaveBeenLastCalledWith(
      'access polls aggregated',
      expect.objectContaining({ polls: 2 }),
      { accessLog: true },
    );
  });

  it('does not flush the poll window on non-304 traffic', () => {
    const h = harness();
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    h.setNow(1_000 + 60_000);
    h.begin({ path: '/operator', status: 200 }).response.emit('finish');

    expect(
      vi
        .mocked(h.logger.info)
        .mock.calls.filter(
          ([message]) => message === 'access polls aggregated',
        ),
    ).toHaveLength(0);
    expect(h.logger.info).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /operator' }),
      { accessLog: true },
    );

    h.controller.sealAndFlushSuppressed();
    expect(h.logger.info).toHaveBeenLastCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: 'GET /capabilities', polls: 1 }),
      { accessLog: true },
    );
  });

  it('emits the poll summary in the root context', () => {
    const withContext = vi.spyOn(context, 'with');
    const h = harness();
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    h.setNow(1_000 + 60_000);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');

    // A 304-only run: no suppression summary can satisfy this vacuously.
    expect(withContext).toHaveBeenCalledTimes(1);
    expect(withContext).toHaveBeenCalledWith(
      ROOT_CONTEXT,
      expect.any(Function),
    );
  });

  it.each([2, 33])(
    'does not replay a window when aggregate emission %i throws',
    (failingCall) => {
      const h = harness();
      const routeCount = failingCall === 33 ? 33 : 3;
      for (let i = 0; i < routeCount; i += 1) {
        h.begin({ path: `/r${i}`, status: 304 }).response.emit('finish');
      }
      const info = vi.mocked(h.logger.info);
      for (let i = 1; i < failingCall; i += 1) {
        info.mockImplementationOnce(() => {});
      }
      info.mockImplementationOnce(() => {
        throw new Error('aggregate sink failed');
      });

      h.setNow(1_000 + 60_000);
      h.begin({ path: '/new', status: 304 }).response.emit('finish');
      expect(info).toHaveBeenCalledTimes(failingCall);

      h.setNow(1_000 + 61_000);
      h.begin({ path: '/later', status: 304 }).response.emit('finish');
      expect(info).toHaveBeenCalledTimes(failingCall);

      h.controller.sealAndFlushSuppressed();
      expect(info).toHaveBeenCalledTimes(failingCall + 2);
      expect(
        info.mock.calls
          .slice(failingCall)
          .map(([, ctx]) => (ctx as DaemonLogContext).route),
      ).toEqual(['GET /new', 'GET /later']);
      expect(info).toHaveBeenNthCalledWith(
        failingCall + 1,
        'access polls aggregated',
        expect.objectContaining({ polls: 1, windowMs: 1_000 }),
        { accessLog: true },
      );
    },
  );

  it('keeps pending poll counts across an interleaved operator request', () => {
    const h = harness();
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    h.begin({ path: '/operator', status: 200 }).response.emit('finish');
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');
    h.setNow(1_000 + 60_000);
    h.begin({ path: '/capabilities', status: 304 }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledWith(
      'access polls aggregated',
      expect.objectContaining({ route: 'GET /capabilities', polls: 2 }),
      { accessLog: true },
    );
  });
});
