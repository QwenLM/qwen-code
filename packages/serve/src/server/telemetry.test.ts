/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';

const coreMocks = vi.hoisted(() => ({
  emitDaemonLog: vi.fn(),
  extractDaemonHttpTraceContext: vi.fn((): unknown => undefined),
  extractInboundTraceId: vi.fn((): string | undefined => undefined),
  hashDaemonWorkspace: vi.fn((workspace: string) => `hash:${workspace}`),
  isTelemetrySdkInitialized: vi.fn(() => true),
  recordDaemonError: vi.fn(),
  recordDaemonHttpRequest: vi.fn(),
  recordDaemonHttpResponse: vi.fn(),
  spanSetAttribute: vi.fn(),
  withDaemonRequestSpan: vi.fn(
    (_attrs: unknown, fn: (span: unknown) => Promise<void>) =>
      fn({ setAttribute: coreMocks.spanSetAttribute }),
  ),
}));

// The middleware only touches the core helpers stubbed below (the import
// list of telemetry.ts); keep this mock surface in sync with that list so
// the test stays a pure unit on the `recordRequest` seam.
// `withDaemonRequestSpan` just runs the wrapped fn (which registers the res
// listeners and calls next()).
vi.mock('@qwen-code/qwen-code-core/telemetry/daemon-metrics.js', () => ({
  recordDaemonHttpRequest: coreMocks.recordDaemonHttpRequest,
}));
vi.mock('@qwen-code/qwen-code-core/telemetry/daemon-tracing.js', () => ({
  emitDaemonLog: coreMocks.emitDaemonLog,
  extractDaemonHttpTraceContext: coreMocks.extractDaemonHttpTraceContext,
  extractInboundTraceId: coreMocks.extractInboundTraceId,
  hashDaemonWorkspace: coreMocks.hashDaemonWorkspace,
  recordDaemonError: coreMocks.recordDaemonError,
  recordDaemonHttpResponse: coreMocks.recordDaemonHttpResponse,
  withDaemonRequestSpan: coreMocks.withDaemonRequestSpan,
}));
vi.mock('@qwen-code/qwen-code-core/telemetry/sdk.js', () => ({
  isTelemetrySdkInitialized: coreMocks.isTelemetrySdkInitialized,
}));

import {
  daemonInboundTraceIdCaptureMiddleware,
  daemonTelemetryMiddleware,
  legacySessionTelemetryRoutes,
  resolveDaemonTelemetryRoute,
  setDaemonTelemetryWorkspace,
} from './telemetry.js';
import {
  createInFlightTrackingMiddleware,
  DaemonInFlightTracker,
} from './in-flight-tracker.js';
// Deliberately imported from the context module (not telemetry.ts's
// re-export): the middleware must write and this getter must read the SAME
// symbol — if either side ever declares its own, the readback tests below
// fail (the access log reads through this exact seam).
import { getDaemonTelemetryInboundTraceId } from './telemetry-context.js';
import {
  getDeferredRuntimeRequestTiming,
  MAX_CLIENT_ID_LENGTH,
  setDeferredRuntimeRequestTiming,
} from './request-helpers.js';

function mockReq(
  method: string,
  path: string,
  headers?: Record<string, unknown>,
): Request {
  return {
    method,
    path,
    headers,
    get: () => undefined,
  } as unknown as Request;
}

function mockRes(statusCode: number): Response & EventEmitter {
  const res = new EventEmitter() as Response & EventEmitter;
  (res as { statusCode: number }).statusCode = statusCode;
  Object.defineProperty(res, 'headersSent', { value: true, writable: true });
  return res;
}

describe('daemonTelemetryMiddleware — recordRequest seam', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    coreMocks.hashDaemonWorkspace.mockImplementation(
      (workspace: string) => `hash:${workspace}`,
    );
    coreMocks.spanSetAttribute.mockImplementation(() => undefined);
  });

  it('has no deferred timing for ordinary requests', () => {
    expect(getDeferredRuntimeRequestTiming(mockReq('GET', '/health'))).toBe(
      undefined,
    );
  });

  it('calls recordRequest with (durationMs, statusCode, route) once the response finishes on a matched route', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;

    mw(mockReq('GET', '/session/abc/artifacts'), res, next);
    // next runs synchronously; the record fires only when the response finishes.
    expect(next).toHaveBeenCalledTimes(1);
    expect(recordRequest).not.toHaveBeenCalled();

    res.emit('finish');
    expect(recordRequest).toHaveBeenCalledTimes(1);
    expect(recordRequest).toHaveBeenCalledWith(
      expect.any(Number),
      200,
      'GET /session/:id/artifacts',
    );
  });

  it('records the real status code (not just 200) on error responses', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(503);
    mw(
      mockReq('POST', '/session/abc/prompt'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');
    expect(recordRequest).toHaveBeenCalledWith(
      expect.any(Number),
      503,
      'POST /session/:id/prompt',
    );
  });

  it('collapses primary and workspace-qualified autofix-pr watches routes to one label', () => {
    expect(
      resolveDaemonTelemetryRoute(mockReq('GET', '/autofix-pr/watches')),
    ).toEqual({ route: 'GET /workspaces/:workspace/autofix-pr/watches' });
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('GET', '/workspaces/ws-123/autofix-pr/watches'),
      ),
    ).toEqual({ route: 'GET /workspaces/:workspace/autofix-pr/watches' });
    for (const path of [
      '/autofix-pr/watches',
      '/autofix-pr/watches/',
      '/AUTOFIX-PR/WATCHES',
    ]) {
      expect(resolveDaemonTelemetryRoute(mockReq('POST', path))).toEqual({
        route: 'POST /autofix-pr/watches',
      });
    }
    for (const path of [
      '/autofix-pr/fleet',
      '/AUTOFIX-PR/FLEET',
      '/autofix-pr/fleet/',
    ]) {
      expect(resolveDaemonTelemetryRoute(mockReq('GET', path))).toEqual({
        route: 'GET /autofix-pr/fleet',
      });
    }
    for (const path of [
      '/autofix-pr/watch-diagnostics',
      '/AUTOFIX-PR/WATCH-DIAGNOSTICS',
      '/autofix-pr/watch-diagnostics/',
    ]) {
      expect(resolveDaemonTelemetryRoute(mockReq('GET', path))).toEqual({
        route: 'GET /autofix-pr/watch-diagnostics',
      });
    }
    for (const path of [
      '/autofix-pr/fleet/pause',
      '/AUTOFIX-PR/FLEET/PAUSE',
      '/autofix-pr/fleet/pause/',
    ]) {
      expect(resolveDaemonTelemetryRoute(mockReq('POST', path))).toEqual({
        route: 'POST /autofix-pr/fleet/pause',
      });
    }
    for (const path of [
      '/autofix-pr/fleet/resume',
      '/autofix-pr/fleet/resume/',
    ]) {
      expect(resolveDaemonTelemetryRoute(mockReq('POST', path))).toEqual({
        route: 'POST /autofix-pr/fleet/resume',
      });
    }
    for (const path of [
      '/autofix-pr/fleet/audit',
      '/AUTOFIX-PR/FLEET/AUDIT',
      '/autofix-pr/fleet/audit/',
    ]) {
      expect(resolveDaemonTelemetryRoute(mockReq('POST', path))).toEqual({
        route: 'POST /autofix-pr/fleet/audit',
      });
    }
  });

  it('includes deferred runtime wait in the request span', () => {
    const req = mockReq('POST', '/session');
    const startedAt = new Date(Date.now() - 25);
    setDeferredRuntimeRequestTiming(req, {
      startedAt,
      path: 'joined',
      waitMs: 24.5,
    });
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      req,
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        startTime: startedAt,
        deferredRuntimeWaitMs: 24.5,
        deferredRuntimePath: 'joined',
      }),
      expect.any(Function),
    );
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
      expect.any(Number),
      'POST /session',
      200,
      'joined',
    );
  });

  it('links the request span to an inbound traceparent header when extraction succeeds', () => {
    const parentContext = { __remoteParent: true };
    coreMocks.extractDaemonHttpTraceContext.mockReturnValueOnce(parentContext);
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.extractDaemonHttpTraceContext).toHaveBeenCalledWith({
      traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
    });
    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({ parentContext }),
      expect.any(Function),
    );
  });

  it('omits the parent context when no valid traceparent header is present', () => {
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {}),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.extractDaemonHttpTraceContext).toHaveBeenCalledWith({});
    const options = coreMocks.withDaemonRequestSpan.mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect('parentContext' in options).toBe(false);
    expect(coreMocks.emitDaemonLog).not.toHaveBeenCalled();
  });

  it('skips span-context extraction when the telemetry SDK is not initialized', () => {
    coreMocks.isTelemetrySdkInitialized.mockReturnValueOnce(false);
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    // Telemetry off: no span parent and no breadcrumb. The access-log
    // trace id capture lives in daemonInboundTraceIdCaptureMiddleware, not
    // here.
    expect(coreMocks.extractDaemonHttpTraceContext).not.toHaveBeenCalled();
    expect(coreMocks.extractInboundTraceId).not.toHaveBeenCalled();
    const options = coreMocks.withDaemonRequestSpan.mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect('parentContext' in options).toBe(false);
    expect(coreMocks.emitDaemonLog).not.toHaveBeenCalled();
  });

  it('logs at debug severity when a present traceparent header is rejected', () => {
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', { traceparent: 'junk-header' }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.extractDaemonHttpTraceContext).toHaveBeenCalledWith({
      traceparent: 'junk-header',
    });
    expect(coreMocks.emitDaemonLog).toHaveBeenCalledWith(
      'Rejected invalid inbound traceparent header.',
      {
        'http.route': 'GET /daemon/status',
        'http.request.header.traceparent': 'junk-header',
      },
      {
        eventName: 'qwen-code.daemon.traceparent.invalid',
        severityNumber: 5,
      },
    );
    const options = coreMocks.withDaemonRequestSpan.mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect('parentContext' in options).toBe(false);
  });

  it('truncates the rejected traceparent header value in the breadcrumb', () => {
    const longHeader = 'x'.repeat(300);
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', { traceparent: longHeader }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.emitDaemonLog).toHaveBeenCalledWith(
      'Rejected invalid inbound traceparent header.',
      expect.objectContaining({
        'http.request.header.traceparent': 'x'.repeat(128),
      }),
      expect.objectContaining({
        eventName: 'qwen-code.daemon.traceparent.invalid',
      }),
    );
  });

  it('neutralizes control characters in the rejected traceparent breadcrumb', () => {
    const forgedHeader = 'junk\u0000\u001bheader\nvalue';
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', { traceparent: forgedHeader }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    // NUL and ESC collapse to spaces and the newline renders visibly, so a
    // crafted header cannot forge log line structure or inject ANSI codes.
    expect(coreMocks.emitDaemonLog).toHaveBeenCalledWith(
      'Rejected invalid inbound traceparent header.',
      expect.objectContaining({
        'http.request.header.traceparent': 'junk  header\\nvalue',
      }),
      expect.objectContaining({
        eventName: 'qwen-code.daemon.traceparent.invalid',
      }),
    );
  });

  it('rate-limits the rejected traceparent breadcrumb', () => {
    const mw = daemonTelemetryMiddleware(() => '/ws');
    for (let i = 0; i < 200; i += 1) {
      const res = mockRes(200);
      mw(
        mockReq('GET', '/daemon/status', { traceparent: 'junk-header' }),
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');
    }
    // The per-instance burst budget (60, +2/s refill) caps a flood of
    // invalid headers; the loop runs well under a second, so refill is
    // negligible.
    expect(coreMocks.emitDaemonLog.mock.calls.length).toBeGreaterThan(0);
    expect(coreMocks.emitDaemonLog.mock.calls.length).toBeLessThan(200);
  });

  it('fails closed and settles the request when header extraction throws', () => {
    coreMocks.extractDaemonHttpTraceContext.mockImplementationOnce(() => {
      throw new Error('extract failed');
    });
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;

    expect(() =>
      daemonTelemetryMiddleware(() => '/ws')(
        mockReq('GET', '/daemon/status', {
          traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
        }),
        res,
        next,
      ),
    ).not.toThrow();
    res.emit('finish');

    // The request still settles normally through the telemetry pipeline.
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
    const options = coreMocks.withDaemonRequestSpan.mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect('parentContext' in options).toBe(false);
    // Fail-closed extraction counts as rejected, so the breadcrumb still
    // fires for the present-but-unparsed header.
    expect(coreMocks.emitDaemonLog).toHaveBeenCalledTimes(1);
  });

  it('does not log when extraction succeeds, no header, or an array header is sent', () => {
    const parentContext = { __remoteParent: true };
    coreMocks.extractDaemonHttpTraceContext.mockReturnValueOnce(parentContext);
    const resA = mockRes(200);
    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      resA,
      vi.fn() as unknown as NextFunction,
    );
    resA.emit('finish');

    const resB = mockRes(200);
    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {}),
      resB,
      vi.fn() as unknown as NextFunction,
    );
    resB.emit('finish');

    // Array header values stay fail-closed (rejected) but are not the
    // "present-but-invalid string" breadcrumb case.
    const resC = mockRes(200);
    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {
        traceparent: [`00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`],
      }),
      resC,
      vi.fn() as unknown as NextFunction,
    );
    resC.emit('finish');

    expect(coreMocks.emitDaemonLog).not.toHaveBeenCalled();
  });

  it('fires exactly once even if both finish and close emit', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    mw(
      mockReq('GET', '/session/abc/artifacts'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');
    res.emit('close');
    expect(recordRequest).toHaveBeenCalledTimes(1);
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
    expect(coreMocks.recordDaemonHttpResponse).toHaveBeenCalledTimes(1);
  });

  it('does NOT call recordRequest for an unmatched route', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;
    mw(mockReq('GET', '/not-a-daemon-route'), res, next);
    expect(next).toHaveBeenCalledTimes(1);
    res.emit('finish');
    expect(recordRequest).not.toHaveBeenCalled();
  });

  it('maps plural workspace session listing to the existing route label', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspaces/ws-secondary/sessions'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(recordRequest).toHaveBeenCalledTimes(1);
    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspace/:id/sessions',
      }),
      expect.any(Function),
    );
  });

  it('maps the workspace live-state route to its own low-cardinality label', () => {
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('GET', '/workspaces/ws-secondary/sessions/live-state'),
      ),
    ).toEqual({ route: 'GET /workspaces/:workspace/sessions/live-state' });
  });

  it('maps the sessionless language route', () => {
    expect(resolveDaemonTelemetryRoute(mockReq('POST', '/language'))).toEqual({
      route: 'POST /language',
    });
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('POST', '/workspaces/ws-secondary/language'),
      ),
    ).toEqual({
      route: 'POST /workspaces/:workspace/language',
    });
  });

  it.each([
    [
      'GET',
      '/workspaces/ws/session/session%2F1/artifact-library',
      'GET /workspaces/:workspace/session/:id/artifact-library',
    ],
    [
      'DELETE',
      '/workspaces/ws/session/session%2F1/artifact-library/artifact-1',
      'DELETE /workspaces/:workspace/session/:id/artifact-library/:artifactId',
    ],
  ])('attributes %s artifact library requests', (method, path, route) => {
    expect(resolveDaemonTelemetryRoute(mockReq(method, path))).toEqual({
      route,
      sessionId: 'session/1',
    });
  });

  it.each([
    ['GET', ''],
    ['POST', '/query'],
    ['POST', '/delete'],
  ])('attributes %s workspace artifact library%s', (method, suffix) => {
    expect(
      resolveDaemonTelemetryRoute(
        mockReq(method, `/workspaces/ws/artifact-library${suffix}`),
      ),
    ).toEqual({
      route: `${method} /workspaces/:workspace/artifact-library${suffix}`,
    });
  });

  it('attributes workspace transcript reads to the target workspace and session', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspaces/ws-secondary/session/session%2F1/transcript'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspaces/:workspace/session/:id/transcript',
        sessionId: 'session/1',
        workspaceHash: 'hash:/workspace/secondary',
      }),
      expect.any(Function),
    );
  });

  it('attributes workspace turn-index reads to the target workspace and session', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspaces/ws-secondary/session/session%2F1/turn-index'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspaces/:workspace/session/:id/turn-index',
        sessionId: 'session/1',
        workspaceHash: 'hash:/workspace/secondary',
      }),
      expect.any(Function),
    );
  });

  it('attributes workspace bookmark mutations to the target workspace and decoded session', () => {
    for (const [method, route] of [
      ['PUT', 'PUT /workspaces/:workspace/session/:id/bookmarks/:turnId'],
      ['DELETE', 'DELETE /workspaces/:workspace/session/:id/bookmarks/:turnId'],
    ] as const) {
      const req = mockReq(
        method,
        '/workspaces/ws-secondary/session/session%2F1/bookmarks/turn-1',
      );
      expect(resolveDaemonTelemetryRoute(req)).toEqual({
        route,
        sessionId: 'session/1',
      });

      const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
      const res = mockRes(200);
      mw(req, res, vi.fn() as unknown as NextFunction);
      res.emit('finish');

      expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          method,
          route,
          sessionId: 'session/1',
          workspaceHash: 'hash:/workspace/secondary',
        }),
        expect.any(Function),
      );
    }
  });

  it('attributes Hook-page reads to a stable workspace route and decoded session', () => {
    expect(
      resolveDaemonTelemetryRoute(
        mockReq(
          'GET',
          '/workspaces/ws/session/session%2F1/turns/session%23%23%23%23%23%23%23%231/hooks',
        ),
      ),
    ).toEqual({
      route: 'GET /workspaces/:workspace/session/:id/turns/:promptId/hooks',
      sessionId: 'session/1',
    });
  });

  it('attributes tool-call reads to a stable workspace route and decoded session', () => {
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('GET', '/workspaces/ws/session/session%2F1/tool-calls'),
      ),
    ).toEqual({
      route: 'GET /workspaces/:workspace/session/:id/tool-calls',
      sessionId: 'session/1',
    });
  });

  it('attributes workspace session-info reads to the shared session-info route', () => {
    const mw = daemonTelemetryMiddleware(() => '/ws');
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspace/%2Fwork%2Fa/session-info'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspace/:id/session-info',
      }),
      expect.any(Function),
    );
  });

  it('attributes plural workspace session-info reads to the shared session-info route', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspaces/ws-secondary/session-info'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspace/:id/session-info',
      }),
      expect.any(Function),
    );
  });

  it('attributes workspace exports to the target workspace and session', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspaces/ws-secondary/session/session%2F1/export'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspaces/:workspace/session/:id/export',
        sessionId: 'session/1',
        workspaceHash: 'hash:/workspace/secondary',
      }),
      expect.any(Function),
    );
  });

  it('attributes workspace-qualified title suggestions to the target workspace and decoded session id', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);
    const req = mockReq(
      'POST',
      '/workspaces/%2Ftmp%2Fws/session/session%2F1/title/suggest',
    );

    expect(resolveDaemonTelemetryRoute(req)).toEqual({
      route: 'POST /workspaces/:workspace/session/:id/title/suggest',
      sessionId: 'session/1',
    });

    mw(req, res, vi.fn() as unknown as NextFunction);
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        route: 'POST /workspaces/:workspace/session/:id/title/suggest',
        sessionId: 'session/1',
        workspaceHash: 'hash:/workspace/secondary',
      }),
      expect.any(Function),
    );
  });

  it('attributes archived workspace exports to the target workspace and session', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);

    mw(
      mockReq(
        'GET',
        '/workspaces/ws-secondary/session/session%2F1/archive/export',
      ),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspaces/:workspace/session/:id/archive/export',
        sessionId: 'session/1',
        workspaceHash: 'hash:/workspace/secondary',
      }),
      expect.any(Function),
    );
  });

  it('attributes unqualified and qualified session runtime MCP and sub-session prepare routes (#19254)', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    for (const [method, path, route] of [
      ['POST', '/session/sess-1/mcp/servers', 'POST /session/:id/mcp/servers'],
      [
        'DELETE',
        '/session/sess-1/mcp/servers/browser',
        'DELETE /session/:id/mcp/servers/:name',
      ],
      [
        'POST',
        '/session/sess-1/sub-session-prepare',
        'POST /session/:id/sub-session-prepare',
      ],
      [
        'DELETE',
        '/session/sess-1/sub-session-prepare',
        'DELETE /session/:id/sub-session-prepare',
      ],
      [
        'POST',
        '/session/sess-1/sub-session-prepare/req-1',
        'POST /session/:id/sub-session-prepare/:requestId',
      ],
    ] as const) {
      const res = mockRes(200);
      mw(mockReq(method, path), res, vi.fn() as unknown as NextFunction);
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ workspaceHash: expect.anything() }),
        expect.any(Function),
      );
      setDaemonTelemetryWorkspace(res, '/workspace/secondary');
      res.emit('finish');
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({ method, route, sessionId: 'sess-1' }),
        expect.any(Function),
      );
    }

    const mwQualified = daemonTelemetryMiddleware(() => '/workspace/secondary');
    for (const [method, path, route] of [
      [
        'POST',
        '/workspaces/ws-2/session/sess-2/mcp/servers',
        'POST /workspaces/:workspace/session/:id/mcp/servers',
      ],
      [
        'DELETE',
        '/workspaces/ws-2/session/sess-2/mcp/servers/browser',
        'DELETE /workspaces/:workspace/session/:id/mcp/servers/:name',
      ],
      [
        'POST',
        '/workspaces/ws-2/session/sess-2/sub-session-prepare',
        'POST /workspaces/:workspace/session/:id/sub-session-prepare',
      ],
      [
        'DELETE',
        '/workspaces/ws-2/session/sess-2/sub-session-prepare',
        'DELETE /workspaces/:workspace/session/:id/sub-session-prepare',
      ],
      [
        'POST',
        '/workspaces/ws-2/session/sess-2/sub-session-prepare/req-2',
        'POST /workspaces/:workspace/session/:id/sub-session-prepare/:requestId',
      ],
    ] as const) {
      const res = mockRes(200);
      mwQualified(
        mockReq(method, path),
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method,
          route,
          sessionId: 'sess-2',
          workspaceHash: 'hash:/workspace/secondary',
        }),
        expect.any(Function),
      );
    }
  });

  it('defers singular owner-routed workspace attribution until the handler selects a runtime', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');

    for (const [method, path, route] of [
      [
        'GET',
        '/session/secondary-session/artifacts/saved-version/content',
        'GET /session/:id/artifacts/:artifactId/content',
      ],
      [
        'GET',
        '/session/secondary-session/rewind/snapshots',
        'GET /session/:id/rewind/snapshots',
      ],
      ['POST', '/session/secondary-session/rewind', 'POST /session/:id/rewind'],
      ['POST', '/session/secondary-session/shell', 'POST /session/:id/shell'],
    ] as const) {
      const res = mockRes(200);
      mw(mockReq(method, path), res, vi.fn() as unknown as NextFunction);
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ workspaceHash: expect.anything() }),
        expect.any(Function),
      );
      setDaemonTelemetryWorkspace(res, '/workspace/secondary');
      res.emit('finish');
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method,
          route,
          sessionId: 'secondary-session',
        }),
        expect.any(Function),
      );
      expect(coreMocks.spanSetAttribute).toHaveBeenLastCalledWith(
        'qwen-code.workspace.hash',
        'hash:/workspace/secondary',
      );
    }
  });

  it('decodes session ids before span attribution', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    const res = mockRes(200);

    mw(
      mockReq('POST', '/session/secondary%2Fsession/rewind'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'secondary/session' }),
      expect.any(Function),
    );
  });

  it('keeps malformed session id encodings without throwing', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    const res = mockRes(200);

    expect(() => {
      mw(
        mockReq('POST', '/session/bad%ZZ/rewind'),
        res,
        vi.fn() as unknown as NextFunction,
      );
    }).not.toThrow();
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'bad%ZZ' }),
      expect.any(Function),
    );
  });

  it('normalizes plural workspace agent routes to stable route labels', () => {
    const mw = daemonTelemetryMiddleware(() => '/ws');
    for (const [method, path, route] of [
      ['GET', '/workspaces/ws-secondary/agents', 'GET /workspace/agents'],
      [
        'GET',
        '/workspaces/ws-secondary/agents/reviewer',
        'GET /workspace/agents/:agentType',
      ],
      ['POST', '/workspaces/ws-secondary/agents', 'POST /workspace/agents'],
      [
        'POST',
        '/workspaces/ws-secondary/agents/reviewer',
        'POST /workspace/agents/:agentType',
      ],
      [
        'DELETE',
        '/workspaces/ws-secondary/agents/reviewer',
        'DELETE /workspace/agents/:agentType',
      ],
    ] as const) {
      const res = mockRes(200);
      mw(mockReq(method, path), res, vi.fn() as unknown as NextFunction);
      res.emit('finish');
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({ method, route }),
        expect.any(Function),
      );
    }
  });

  it.each(['upload', 'delete'])(
    'normalizes the plural workspace %s route to a stable route label',
    (operation) => {
      const mw = daemonTelemetryMiddleware(() => '/ws');
      const res = mockRes(200);
      mw(
        mockReq('POST', `/workspaces/ws-secondary/file/${operation}`),
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method: 'POST',
          route: `POST /workspace/file/${operation}`,
        }),
        expect.any(Function),
      );
    },
  );

  it.each([
    ['GET', 'runtime'],
    ['GET', 'RUNTIME'],
    ['HEAD', 'runtime'],
    ['GET', 'events'],
    ['GET', 'EVENTS/'],
    ['POST', 'usage'],
    ['POST', 'USAGE'],
  ])(
    'attributes %s of the local view to the selected workspace',
    (method, operation) => {
      const res = mockRes(200);
      daemonTelemetryMiddleware(() => '/workspace/secondary')(
        mockReq(method, `/workspaces/ws-secondary/generated-ui/${operation}`),
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method,
          route: `${method} /workspaces/:workspace/generated-ui/${operation.toLowerCase().replace(/\/$/, '')}`,
          workspaceHash: 'hash:/workspace/secondary',
        }),
        expect.any(Function),
      );
    },
  );

  it('attributes mixed-case workspace prefixes to the selected workspace', () => {
    const res = mockRes(200);
    daemonTelemetryMiddleware(() => '/workspace/secondary')(
      mockReq('GET', '/WORKSPACES/ws-secondary/generated-ui/RUNTIME'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');
    expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspaces/:workspace/generated-ui/runtime',
        workspaceHash: 'hash:/workspace/secondary',
      }),
      expect.any(Function),
    );
  });

  it('attributes plural workspace voice requests to the selected workspace', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    for (const [method, path, route] of [
      ['GET', '/workspaces/ws-secondary/voice', 'GET /workspace/voice'],
      ['POST', '/workspaces/ws-secondary/voice', 'POST /workspace/voice'],
      [
        'POST',
        '/workspaces/ws-secondary/voice/transcribe',
        'POST /workspace/voice/transcribe',
      ],
    ] as const) {
      const res = mockRes(200);
      mw(mockReq(method, path), res, vi.fn() as unknown as NextFunction);
      res.emit('finish');

      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method,
          route,
          workspaceHash: 'hash:/workspace/secondary',
        }),
        expect.any(Function),
      );
    }
  });

  it('excludes the dashboard status poll (GET /daemon/status) from recordRequest', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    // GET /daemon/status IS a matched telemetry route, but the metrics ring must
    // not count the dashboard's own 5s poll as request traffic.
    mw(
      mockReq('GET', '/daemon/status'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');
    expect(recordRequest).not.toHaveBeenCalled();
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
  });

  it('keeps heartbeat in OTel HTTP metrics but excludes it from the metrics ring', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);

    mw(
      mockReq('POST', '/session/abc/heartbeat'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, '/ws');
    res.emit('finish');

    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
      expect.any(Number),
      'POST /session/:id/heartbeat',
      200,
      undefined,
    );
    expect(recordRequest).not.toHaveBeenCalled();
  });

  it('does not record successful SSE connection lifetime as HTTP request latency', () => {
    // Both long-lived subscription streams: a swarm stream left open for hours
    // must not land in the latency histogram as one request sample.
    for (const url of ['/session/abc/events', '/session/abc/swarm/events']) {
      vi.clearAllMocks();
      const recordRequest = vi.fn();
      const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
      const res = mockRes(200);

      mw(mockReq('GET', url), res, vi.fn() as unknown as NextFunction);
      setDaemonTelemetryWorkspace(res, '/ws');
      res.emit('close');

      expect(coreMocks.recordDaemonHttpResponse).toHaveBeenCalledTimes(1);
      expect(coreMocks.recordDaemonHttpRequest).not.toHaveBeenCalled();
      expect(recordRequest).not.toHaveBeenCalled();
    }
  });

  it('records bounded request-scoped GET text/event-stream routes such as artifact-library in recordRequest and OTel (R3-3)', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    (res as unknown as { getHeader: (name: string) => string }).getHeader = (
      name: string,
    ) => (name.toLowerCase() === 'content-type' ? 'text/event-stream' : '');

    mw(
      mockReq('GET', '/workspaces/ws-1/artifact-library'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.recordDaemonHttpResponse).toHaveBeenCalledTimes(1);
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
    expect(recordRequest).toHaveBeenCalledWith(
      expect.any(Number),
      200,
      'GET /workspaces/:workspace/artifact-library',
    );
  });

  it('records request-scoped generation SSE duration as ordinary HTTP latency', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);

    mw(
      mockReq('POST', '/session/abc/generate'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, '/ws');
    res.emit('finish');

    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
      expect.any(Number),
      'POST /session/:id/generate',
      200,
      undefined,
    );
    expect(recordRequest).toHaveBeenCalledWith(
      expect.any(Number),
      200,
      'POST /session/:id/generate',
    );
  });

  it('counts a 200 SSE request that closes before response headers are sent', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    (res as unknown as { headersSent: boolean }).headersSent = false;

    mw(
      mockReq('GET', '/session/abc/events'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('close');

    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
      expect.any(Number),
      'GET /session/:id/events',
      200,
      undefined,
    );
    expect(recordRequest).toHaveBeenCalledWith(
      expect.any(Number),
      200,
      'GET /session/:id/events',
    );
  });

  it.each([400, 404, 429, 500])(
    'records an SSE handshake failure with status %s as an ordinary request',
    (statusCode) => {
      const recordRequest = vi.fn();
      const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
      const res = mockRes(statusCode);

      mw(
        mockReq('GET', '/session/abc/events'),
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');

      expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
        expect.any(Number),
        'GET /session/:id/events',
        statusCode,
        undefined,
      );
      expect(recordRequest).toHaveBeenCalledWith(
        expect.any(Number),
        statusCode,
        'GET /session/:id/events',
      );
    },
  );

  it('is a silent no-op when recordRequest is omitted (the optional-chaining path)', () => {
    const mw = daemonTelemetryMiddleware(() => '/ws');
    const res = mockRes(200);
    expect(() => {
      mw(
        mockReq('GET', '/session/abc/artifacts'),
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');
    }).not.toThrow();
  });

  it('settles normally when telemetry is disabled and no span is created', () => {
    const recordRequest = vi.fn();
    coreMocks.withDaemonRequestSpan.mockImplementationOnce(
      (_attrs: unknown, fn: (span: unknown) => Promise<void>) => fn(undefined),
    );
    const mw = daemonTelemetryMiddleware(
      () => '/workspace/primary',
      recordRequest,
    );
    const res = mockRes(200);

    mw(
      mockReq('POST', '/session/abc/prompt'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, '/workspace/secondary');
    expect(() => res.emit('finish')).not.toThrow();

    expect(coreMocks.hashDaemonWorkspace).not.toHaveBeenCalled();
    expect(coreMocks.recordDaemonHttpResponse).toHaveBeenCalledWith(
      undefined,
      200,
    );
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
    expect(recordRequest).toHaveBeenCalledTimes(1);
  });

  it('resolves workspace hash per request instead of closing over the primary workspace', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    const firstRes = mockRes(200);

    mw(
      mockReq('POST', '/session'),
      firstRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(firstRes, '/workspace/one');
    firstRes.emit('finish');

    const secondRes = mockRes(200);
    mw(
      mockReq('POST', '/session/abc/prompt'),
      secondRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(secondRes, '/workspace/two');
    secondRes.emit('finish');

    expect(coreMocks.hashDaemonWorkspace).toHaveBeenNthCalledWith(
      1,
      '/workspace/one',
    );
    expect(coreMocks.hashDaemonWorkspace).toHaveBeenNthCalledWith(
      2,
      '/workspace/two',
    );
    expect(coreMocks.spanSetAttribute).toHaveBeenNthCalledWith(
      1,
      'qwen-code.workspace.hash',
      'hash:/workspace/one',
    );
    expect(coreMocks.spanSetAttribute).toHaveBeenNthCalledWith(
      2,
      'qwen-code.workspace.hash',
      'hash:/workspace/two',
    );
  });

  it('memoizes workspace hashes by resolved workspace cwd', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/one');
    const firstRes = mockRes(200);
    const secondRes = mockRes(200);

    mw(
      mockReq('POST', '/session'),
      firstRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(firstRes, '/workspace/one');
    firstRes.emit('finish');
    mw(
      mockReq('POST', '/session/abc/prompt'),
      secondRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(secondRes, '/workspace/one');
    secondRes.emit('finish');

    expect(coreMocks.hashDaemonWorkspace).toHaveBeenCalledTimes(1);
    expect(coreMocks.hashDaemonWorkspace).toHaveBeenCalledWith(
      '/workspace/one',
    );
  });

  it('settles a published workspace after its runtime is removed', () => {
    const resolveWorkspaceCwd = vi.fn(() => '/workspace/primary');
    const mw = daemonTelemetryMiddleware(resolveWorkspaceCwd);
    const runtimes = new Map([
      ['secondary', { workspaceCwd: '/workspace/secondary' }],
    ]);
    const runtime = runtimes.get('secondary')!;
    const res = mockRes(200);

    mw(
      mockReq('POST', '/session/abc/prompt'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    runtimes.delete('secondary');
    res.emit('finish');

    expect(resolveWorkspaceCwd).not.toHaveBeenCalled();
    expect(coreMocks.spanSetAttribute).toHaveBeenCalledWith(
      'qwen-code.workspace.hash',
      'hash:/workspace/secondary',
    );
  });

  it('uses first-selection-wins and clears deferred context after settlement', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    const res = mockRes(200);
    mw(
      mockReq('POST', '/session/abc/prompt'),
      res,
      vi.fn() as unknown as NextFunction,
    );

    setDaemonTelemetryWorkspace(res, '/workspace/first');
    setDaemonTelemetryWorkspace(res, '/workspace/first');
    setDaemonTelemetryWorkspace(res, '/workspace/second');
    res.emit('finish');
    setDaemonTelemetryWorkspace(res, '/workspace/after-finish');

    expect(coreMocks.spanSetAttribute).toHaveBeenCalledTimes(1);
    expect(coreMocks.spanSetAttribute).toHaveBeenCalledWith(
      'qwen-code.workspace.hash',
      'hash:/workspace/first',
    );
  });

  it.each(['/sessions/catalog', '/sessions/catalog/', '/SESSIONS/CATALOG'])(
    'records batch catalog metrics without attributing %s to primary',
    (path) => {
      const resolveWorkspaceCwd = vi.fn(() => '/workspace/primary');
      const recordRequest = vi.fn();
      const res = mockRes(200);
      const req = mockReq('POST', path);
      expect(resolveDaemonTelemetryRoute(req)).toEqual({
        route: 'POST /sessions/catalog',
        attribution: 'handler_resolved',
      });

      daemonTelemetryMiddleware(resolveWorkspaceCwd, recordRequest)(
        req,
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');

      expect(recordRequest).toHaveBeenCalledWith(
        expect.any(Number),
        200,
        'POST /sessions/catalog',
      );
      expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
        expect.any(Number),
        'POST /sessions/catalog',
        200,
        undefined,
      );
      expect(resolveWorkspaceCwd).not.toHaveBeenCalled();
      expect(coreMocks.hashDaemonWorkspace).not.toHaveBeenCalled();
      expect(coreMocks.spanSetAttribute).not.toHaveBeenCalled();
    },
  );

  it.each([
    '/sessions/live-state',
    '/sessions/live-state/',
    '/SESSIONS/LIVE-STATE',
  ])('labels batch live-state without attributing %s to primary', (path) => {
    const resolveWorkspaceCwd = vi.fn(() => '/workspace/primary');
    const req = mockReq('POST', path);
    expect(resolveDaemonTelemetryRoute(req)).toEqual({
      route: 'POST /sessions/live-state',
      attribution: 'handler_resolved',
    });
    daemonTelemetryMiddleware(resolveWorkspaceCwd)(
      req,
      mockRes(200),
      vi.fn() as unknown as NextFunction,
    );
    expect(resolveWorkspaceCwd).not.toHaveBeenCalled();
  });

  it('omits workspace hash when a dynamic target is never resolved', () => {
    const resolveWorkspaceCwd = vi.fn(() => '/workspace/primary');
    const mw = daemonTelemetryMiddleware(resolveWorkspaceCwd);
    const res = mockRes(404);

    mw(
      mockReq('POST', '/session/missing/prompt'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(resolveWorkspaceCwd).not.toHaveBeenCalled();
    expect(coreMocks.hashDaemonWorkspace).not.toHaveBeenCalled();
    expect(coreMocks.spanSetAttribute).not.toHaveBeenCalled();
  });

  it('keeps pre-resolved resolver failures from affecting request settlement', () => {
    const recordRequest = vi.fn();
    const next = vi.fn() as unknown as NextFunction;
    const mw = daemonTelemetryMiddleware(() => {
      throw new Error('resolver failed');
    }, recordRequest);
    const res = mockRes(200);

    expect(() => mw(mockReq('GET', '/daemon/status'), res, next)).not.toThrow();
    res.emit('finish');

    expect(next).toHaveBeenCalledTimes(1);
    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.not.objectContaining({ workspaceHash: expect.anything() }),
      expect.any(Function),
    );
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
  });

  it('keeps late hash and span attribute failures from affecting metrics', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(
      () => '/workspace/primary',
      recordRequest,
    );
    const hashFailureRes = mockRes(200);
    coreMocks.hashDaemonWorkspace.mockImplementationOnce(() => {
      throw new Error('hash failed');
    });

    mw(
      mockReq('POST', '/session/abc/prompt'),
      hashFailureRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(hashFailureRes, '/workspace/secondary');
    expect(() => hashFailureRes.emit('finish')).not.toThrow();

    const attributeFailureRes = mockRes(200);
    coreMocks.spanSetAttribute.mockImplementationOnce(() => {
      throw new Error('attribute failed');
    });
    mw(
      mockReq('POST', '/session/def/prompt'),
      attributeFailureRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(attributeFailureRes, '/workspace/secondary');
    expect(() => attributeFailureRes.emit('finish')).not.toThrow();

    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(2);
    expect(recordRequest).toHaveBeenCalledTimes(2);
  });

  it('is a safe no-op when workspace selection is published without middleware context', () => {
    const res = mockRes(200);
    expect(() =>
      setDaemonTelemetryWorkspace(res, '/workspace/secondary'),
    ).not.toThrow();
    expect(coreMocks.spanSetAttribute).not.toHaveBeenCalled();
  });

  it('continues a dynamic request when its Response cannot store telemetry context', () => {
    const next = vi.fn() as unknown as NextFunction;
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    const res = Object.preventExtensions(mockRes(200));

    expect(() =>
      mw(mockReq('POST', '/session/abc/prompt'), res, next),
    ).not.toThrow();
    expect(() =>
      setDaemonTelemetryWorkspace(res, '/workspace/secondary'),
    ).not.toThrow();
    res.emit('finish');

    expect(next).toHaveBeenCalledTimes(1);
    expect(coreMocks.spanSetAttribute).not.toHaveBeenCalled();
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
  });
});

describe('legacy session telemetry route catalog', () => {
  // MCP App calls, attachment uploads, the batch live-state snapshot, Mod rows,
  // restart recovery snapshots, shell runtime, worktree, message group,
  // streaming search, title suggestion, chapter titles, turn bookmarks,
  // swarm, reports, Generated UI state and retirement routes resolve ownership
  // in the handler, preserving two pre-resolved routes.
  it('contains 129 unique routes with the audited 127/2 attribution split', () => {
    const keys = legacySessionTelemetryRoutes.map(
      ({ method, path }) => `${method} ${path}`,
    );
    expect(keys).toHaveLength(129);
    expect(new Set(keys).size).toBe(129);
    expect(
      legacySessionTelemetryRoutes.filter(
        ({ attribution }) => attribution === 'handler_resolved',
      ),
    ).toHaveLength(127);
    expect(
      legacySessionTelemetryRoutes.filter(
        ({ attribution }) => attribution === 'pre_resolved',
      ),
    ).toHaveLength(2);
    expect(
      legacySessionTelemetryRoutes
        .filter(({ attribution }) => attribution === 'pre_resolved')
        .map(({ method, path }) => `${method} ${path}`)
        .sort(),
    ).toEqual(
      ['POST /permission/:requestId', 'POST /session/:id/a2ui-action'].sort(),
    );
    for (const entry of legacySessionTelemetryRoutes) {
      expect(entry.route).toBe(`${entry.method} ${entry.path}`);
    }
  });

  it('matches every catalog entry with its declared canonical attribution', () => {
    for (const entry of legacySessionTelemetryRoutes) {
      const path = entry.path.replace(
        /:([A-Za-z][A-Za-z0-9_]*)/g,
        (_match, name: string) => {
          if (name === 'id') return 'session-1';
          if (name === 'requestId') return 'request-1';
          return `${name}-1`;
        },
      );

      expect(resolveDaemonTelemetryRoute(mockReq(entry.method, path))).toEqual({
        route: entry.route,
        attribution: entry.attribution,
        ...(entry.path.includes('/:id') ? { sessionId: 'session-1' } : {}),
        ...(entry.path.endsWith('/permission/:requestId')
          ? { permissionRequestId: 'request-1' }
          : {}),
      });
    }
  });

  it.each([
    ['POST', '/SeSsIoN/abc/PrOmPt/', 'POST /session/:id/prompt', 'abc'],
    [
      'POST',
      '/session/session%2Fchild/prompt',
      'POST /session/:id/prompt',
      'session/child',
    ],
    [
      'POST',
      '/session/session%252Fchild/prompt',
      'POST /session/:id/prompt',
      'session%2Fchild',
    ],
    [
      'GET',
      '/session/%E4%BD%A0%E5%A5%BD/status',
      'GET /session/:id/status',
      '你好',
    ],
    ['POST', '/session/bad%ZZ/rewind', 'POST /session/:id/rewind', 'bad%ZZ'],
  ])(
    'matches %s %s with a canonical label',
    (method, path, route, sessionId) => {
      expect(resolveDaemonTelemetryRoute(mockReq(method, path))).toMatchObject({
        route,
        sessionId,
      });
    },
  );

  it('does not label a BTW cancellation request as a permission request', () => {
    const route = resolveDaemonTelemetryRoute(
      mockReq('DELETE', '/session/session-1/btw/stream/btw-123'),
    );
    expect(route).toEqual({
      route: 'DELETE /session/:id/btw/stream/:requestId',
      attribution: 'handler_resolved',
      sessionId: 'session-1',
    });
    expect(route).not.toHaveProperty('permissionRequestId');
  });

  it('decodes and validates permission request ids after segment matching', () => {
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('POST', '/session/abc/permission/%72eq-1'),
      ),
    ).toMatchObject({
      route: 'POST /session/:id/permission/:requestId',
      sessionId: 'abc',
      permissionRequestId: 'req-1',
    });
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('POST', '/session/abc/permission/req%2F1'),
      ),
    ).not.toHaveProperty('permissionRequestId');
    expect(
      resolveDaemonTelemetryRoute(mockReq('POST', '/permission/bad%ZZ')),
    ).not.toHaveProperty('permissionRequestId');
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('POST', `/permission/${'a'.repeat(MAX_CLIENT_ID_LENGTH + 1)}`),
      ),
    ).not.toHaveProperty('permissionRequestId');
  });

  it.each([
    ['GET', '/session/abc/prompt'],
    ['POST', '/session/abc/prompt/extra'],
    ['POST', '/session/abc/prompt//'],
    ['POST', '/session//prompt'],
    ['HEAD', '/session/abc/status'],
  ])('does not match the wrong method or path: %s %s', (method, path) => {
    expect(resolveDaemonTelemetryRoute(mockReq(method, path))).toBeUndefined();
  });
});

describe('daemonInboundTraceIdCaptureMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('captures the caller trace id from a valid traceparent header', () => {
    coreMocks.extractInboundTraceId.mockReturnValueOnce('3'.repeat(32));
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;

    daemonInboundTraceIdCaptureMiddleware(
      mockReq('GET', '/session/abc/prompt', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      res,
      next,
    );

    expect(coreMocks.extractInboundTraceId).toHaveBeenCalledWith({
      traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
    });
    expect(getDaemonTelemetryInboundTraceId(res)).toBe('3'.repeat(32));
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('leaves the response untouched when no valid header parses', () => {
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;

    daemonInboundTraceIdCaptureMiddleware(
      mockReq('GET', '/session/abc/prompt', { traceparent: 'junk-header' }),
      res,
      next,
    );

    expect(getDaemonTelemetryInboundTraceId(res)).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('still calls next when extraction throws', () => {
    coreMocks.extractInboundTraceId.mockImplementationOnce(() => {
      throw new Error('extract failed');
    });
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;

    expect(() =>
      daemonInboundTraceIdCaptureMiddleware(
        mockReq('GET', '/anything', {}),
        res,
        next,
      ),
    ).not.toThrow();

    expect(getDaemonTelemetryInboundTraceId(res)).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('capturing the trace id does not open the workspace attribution gate', () => {
    // Regression: capture used to create the telemetry response context,
    // whose mere presence is the opt-in for handler-resolved workspace
    // attribution — so a caller merely sending a traceparent header changed
    // the span's workspace.hash. Capture now stores the id under its own
    // symbol, and setDaemonTelemetryWorkspace stays a no-op here.
    coreMocks.extractInboundTraceId.mockReturnValueOnce('3'.repeat(32));
    const res = mockRes(200);

    daemonInboundTraceIdCaptureMiddleware(
      mockReq('GET', '/daemon/status', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {}),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, '/ws');
    res.emit('finish');

    expect(coreMocks.spanSetAttribute).not.toHaveBeenCalledWith(
      'qwen-code.workspace.hash',
      expect.anything(),
    );
  });

  it('keeps the captured trace id when the telemetry middleware initializes the workspace context', () => {
    coreMocks.extractInboundTraceId.mockReturnValueOnce('3'.repeat(32));
    const res = mockRes(200);

    daemonInboundTraceIdCaptureMiddleware(
      mockReq('POST', '/session', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('POST', '/session', {}),
      res,
      vi.fn() as unknown as NextFunction,
    );

    // The handler_resolved branch initializes the workspace context; the
    // captured trace id lives under its own symbol and must survive.
    expect(getDaemonTelemetryInboundTraceId(res)).toBe('3'.repeat(32));

    res.emit('finish');
  });

  it('memoizes resolveDaemonTelemetryRoute per Request across middlewares and invalidates on path change', () => {
    let pathReads = 0;
    let currentPath = '/workspaces/%2Ftmp%2Frepo/sessions';
    const req = {
      method: 'GET',
      get path() {
        pathReads += 1;
        return currentPath;
      },
      headers: {},
    } as unknown as Request;

    const first = resolveDaemonTelemetryRoute(req);
    const readsAfterFirst = pathReads;
    const second = resolveDaemonTelemetryRoute(req);
    expect(first).toEqual({ route: 'GET /workspace/:id/sessions' });
    // Exact cached object returned without re-running the matcher body.
    expect(second).toBe(first);
    expect(pathReads).toBe(readsAfterFirst + 1);

    // Changing req.path invalidates the per-request memoized entry.
    currentPath = '/workspaces/%2Ftmp%2Frepo/git/branches';
    const missFirst = resolveDaemonTelemetryRoute(req);
    expect(missFirst).toBeUndefined();
    const readsAfterMiss = pathReads;
    const missSecond = resolveDaemonTelemetryRoute(req);
    expect(missSecond).toBeUndefined();
    expect(pathReads).toBe(readsAfterMiss + 1);
  });

  it('shares a single route match pass across in-flight tracking and telemetry middlewares', () => {
    const tracker = new DaemonInFlightTracker();
    const inFlightMw = createInFlightTrackingMiddleware(
      tracker,
      (r) => resolveDaemonTelemetryRoute(r)?.route,
    );
    const recorded: Array<{ route?: string; status: number }> = [];
    const telemetryMw = daemonTelemetryMiddleware(
      () => '/workspace/one',
      (_ms, status, route) => {
        recorded.push({ route, status });
      },
    );

    let pathReads = 0;
    const req = {
      method: 'GET',
      get path() {
        pathReads += 1;
        return '/workspaces/%2Ftmp%2Frepo/sessions';
      },
      headers: {},
      get: () => undefined,
    } as unknown as Request;
    const res = mockRes(200);

    let readsBeforeTelemetry = 0;
    let midFlightSnapshot: ReturnType<
      DaemonInFlightTracker['snapshot']
    > | null = null;
    inFlightMw(req, res, () => {
      readsBeforeTelemetry = pathReads;
      telemetryMw(req, res, () => {
        midFlightSnapshot = tracker.snapshot();
        res.emit('finish');
      });
    });

    // The telemetry middleware's resolveDaemonTelemetryRoute call only read
    // req.path once (for the cache key check) rather than re-running the
    // matcher's legacy + workspace branches (which read req.path multiple times).
    expect(pathReads).toBe(readsBeforeTelemetry + 1);
    expect(midFlightSnapshot).toEqual({
      inFlightRequests: 1,
      inFlightRoutes: 'GET /workspace/:id/sessions',
    });
    expect(recorded).toEqual([
      { route: 'GET /workspace/:id/sessions', status: 200 },
    ]);
    expect(tracker.snapshot()).toEqual({ inFlightRequests: 0 });
  });
});

describe('Hosted Harness telemetry routes', () => {
  it.each([
    [
      'POST',
      '/session/sess-1/lifecycle',
      'POST /session/:id/lifecycle',
      'sess-1',
    ],
    [
      'POST',
      '/session/sess-1/managed-runtime/continue',
      'POST /session/:id/managed-runtime/continue',
      'sess-1',
    ],
    [
      'POST',
      '/session/sess-1/managed-runtime/cancel',
      'POST /session/:id/managed-runtime/cancel',
      'sess-1',
    ],
    [
      'POST',
      '/session/sess-1/user-messages:send-now',
      'POST /session/:id/user-messages:send-now',
      'sess-1',
    ],
    [
      'POST',
      '/session/sess-1/actions/act-42/resolve',
      'POST /session/:id/actions/:requestId/resolve',
      'sess-1',
    ],
    [
      'POST',
      '/session/sess-1/events/push',
      'POST /session/:id/events/push',
      'sess-1',
    ],
    [
      'POST',
      '/session/sess-1/children/operations',
      'POST /session/:id/children/operations',
      'sess-1',
    ],
    [
      'POST',
      '/session/sess-1/automations/operations',
      'POST /session/:id/automations/operations',
      'sess-1',
    ],
    [
      'POST',
      '/session/sess-1/hooks/operations/op-9/cancel',
      'POST /session/:id/hooks/operations/:operationId/cancel',
      'sess-1',
    ],
    [
      'GET',
      '/session/sess-1/mcp/operations/op-9',
      'GET /session/:id/mcp/operations/:operationId',
      'sess-1',
    ],
    ['POST', '/side-queries', 'POST /side-queries', undefined],
    [
      'POST',
      '/side-queries/q-1/status',
      'POST /side-queries/:id/status',
      undefined,
    ],
    [
      'POST',
      '/side-queries/q-1/cancel',
      'POST /side-queries/:id/cancel',
      undefined,
    ],
    ['GET', '/daemon/logs', 'GET /daemon/logs', undefined],
    ['GET', '/daemon/cleanup', 'GET /daemon/cleanup', undefined],
    ['POST', '/daemon/cleanup', 'POST /daemon/cleanup', undefined],
    [
      'GET',
      '/daemon/storage/inventory',
      'GET /daemon/storage/inventory',
      undefined,
    ],
    [
      'POST',
      '/internal/hosted-harness/v1/instance:drain',
      'POST /internal/hosted-harness/v1/instance:drain',
      undefined,
    ],
    [
      'PATCH',
      '/workspace/hooks/state',
      'PATCH /workspace/hooks/state',
      undefined,
    ],
    [
      'PATCH',
      '/workspaces/ws/hooks/state',
      'PATCH /workspace/hooks/state',
      undefined,
    ],
    ['DELETE', '/workspace/hooks', 'DELETE /workspace/hooks', undefined],
    ['DELETE', '/workspaces/ws/hooks', 'DELETE /workspace/hooks', undefined],
    ['DELETE', '/workspace/settings', 'DELETE /workspace/settings', undefined],
    [
      'DELETE',
      '/workspaces/secondary/settings',
      'DELETE /workspace/settings',
      undefined,
    ],
    [
      'POST',
      '/internal/hosted-harness/v1/managed-packages/prepare',
      'POST /internal/hosted-harness/v1/managed-packages/prepare',
      undefined,
    ],
    [
      'POST',
      '/internal/hosted-harness/v1/managed-packages/inspect',
      'POST /internal/hosted-harness/v1/managed-packages/inspect',
      undefined,
    ],
    [
      'POST',
      '/internal/hosted-harness/v1/managed-packages/preview',
      'POST /internal/hosted-harness/v1/managed-packages/preview',
      undefined,
    ],
    [
      'POST',
      '/internal/hosted-harness/v1/managed-packages/linked/prepare',
      'POST /internal/hosted-harness/v1/managed-packages/linked/prepare',
      undefined,
    ],
    [
      'POST',
      '/internal/hosted-harness/v1/managed-packages/linked/inspect',
      'POST /internal/hosted-harness/v1/managed-packages/linked/inspect',
      undefined,
    ],
    [
      'POST',
      '/internal/hosted-harness/v1/managed-packages/linked/preview',
      'POST /internal/hosted-harness/v1/managed-packages/linked/preview',
      undefined,
    ],
    [
      'GET',
      '/internal/hosted-harness/v1/managed-packages/prep-1/archive',
      'GET /internal/hosted-harness/v1/managed-packages/:id/archive',
      undefined,
    ],
    [
      'DELETE',
      '/internal/hosted-harness/v1/managed-packages/prep-1',
      'DELETE /internal/hosted-harness/v1/managed-packages/:id',
      undefined,
    ],
    [
      'POST',
      '/workspaces/ws-1/managed-packages/prepare',
      'POST /workspaces/:workspace/managed-packages/prepare',
      undefined,
    ],
    [
      'GET',
      '/workspaces/ws-1/managed-packages/prep-1/archive',
      'GET /workspaces/:workspace/managed-packages/:id/archive',
      undefined,
    ],
  ])(
    'classifies %s %s to low-cardinality template %s',
    (method, path, expectedRoute, expectedSessionId) => {
      const resolved = resolveDaemonTelemetryRoute(mockReq(method, path));
      expect(resolved?.route).toBe(expectedRoute);
      expect(resolved?.sessionId).toBe(expectedSessionId);
    },
  );
});
