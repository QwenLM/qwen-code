/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  context as otelContext,
  createContextKey,
  propagation,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

vi.mock('./sdk-state.js', () => ({
  isTelemetrySdkInitialized: () => true,
}));
import {
  DAEMON_TRACEPARENT_META_KEY,
  DAEMON_TRACESTATE_META_KEY,
  addDaemonRequestAttribute,
  captureDaemonTelemetryContext,
  createDaemonBridgeTelemetry,
  extractDaemonHttpTraceContext,
  extractDaemonTraceContext,
  extractInboundTraceId,
  hashDaemonWorkspace,
  injectDaemonTraceContext,
  runWithDaemonTelemetryContext,
  setDaemonFallbackPropagator,
  withDaemonSpan,
  withDaemonRequestSpan,
  type DaemonRequestSpanOptions,
} from './daemon-tracing.js';
import { getSessionIdFromContext } from './session-context.js';

// Mirror the post-init state: `sdk-impl.ts` injects the W3C fallback
// propagator once the lazy SDK chunk assembles successfully (this suite
// mocks `isTelemetrySdkInitialized` as true above, so the holder must be
// populated the same way the real SDK would).
setDaemonFallbackPropagator(new W3CTraceContextPropagator());

// vitest transpiles without type-checking: this compile-time assertion keeps
// the optional parentContext field from silently disappearing (only `tsc`
// would notice), while the runtime suite guards the behavior it enables.
type DaemonRequestSpanOptionsExposesParentContext =
  DaemonRequestSpanOptions extends { parentContext?: Context } ? true : false;
const daemonRequestSpanOptionsExposesParentContext: DaemonRequestSpanOptionsExposesParentContext = true;

/** W3C traceparent header; ids default to all-3s / all-4s. */
const traceparent = ({
  version = '00',
  traceId = '3'.repeat(32),
  spanId = '4'.repeat(16),
  flags = '01',
} = {}) => `${version}-${traceId}-${spanId}-${flags}`;

/** Prompt `_meta` carrying a daemon traceparent with 1s / 2s ids. */
const metaWithParent = (flags = '01') => ({
  _meta: {
    [DAEMON_TRACEPARENT_META_KEY]: traceparent({
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      flags,
    }),
  },
});

const spanMethods = () => ({
  setStatus: vi.fn(),
  end: vi.fn(),
  setAttribute: vi.fn(),
  setAttributes: vi.fn(),
  recordException: vi.fn(),
});

const mockTracer = (tracer: object) =>
  vi.spyOn(trace, 'getTracer').mockReturnValue(tracer as unknown as Tracer);

const mockCurrentSpan = (span: object | undefined) =>
  vi.spyOn(trace, 'getSpan').mockReturnValue(span as Span | undefined);

describe('daemon-tracing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('injects traceparent from the active span without the global propagator', () => {
    const traceId = '1234567890abcdef1234567890abcdef';
    const spanId = 'abcdef1234567890';
    const activeSpan = {
      spanContext: () => ({
        traceId,
        spanId,
        traceFlags: 1,
      }),
    } as Span;
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(activeSpan);
    const injectSpy = vi.spyOn(propagation, 'inject');

    const injected = injectDaemonTraceContext({
      prompt: [],
      _meta: {
        keep: true,
        [DAEMON_TRACEPARENT_META_KEY]: 'client-spoof',
        [DAEMON_TRACESTATE_META_KEY]: 'client-state',
      },
    });

    const meta = injected._meta as Record<string, unknown>;
    expect(injectSpy).not.toHaveBeenCalled();
    expect(meta['keep']).toBe(true);
    expect(meta[DAEMON_TRACEPARENT_META_KEY]).toBe(
      `00-${traceId}-${spanId}-01`,
    );
    expect(meta[DAEMON_TRACESTATE_META_KEY]).toBeUndefined();
  });

  it('injects the active bridge span context through the bridge telemetry seam', async () => {
    const traceId = 'fedcba0987654321fedcba0987654321';
    const daemonSpan = {
      spanContext: () => ({
        traceId,
        spanId: '1111111111111111',
        traceFlags: 1,
      }),
    } as Span;
    const bridgeSpan = {
      spanContext: () => ({
        traceId,
        spanId: '2222222222222222',
        traceFlags: 1,
      }),
      ...spanMethods(),
    } as unknown as Span;
    let activeSpan: Span | undefined = daemonSpan;
    vi.spyOn(trace, 'getActiveSpan').mockImplementation(() => activeSpan);
    const startActiveSpan = vi.fn(
      async (
        _name: string,
        _opts: unknown,
        fn: (span: Span) => Promise<unknown>,
      ) => {
        activeSpan = bridgeSpan;
        try {
          return await fn(bridgeSpan);
        } finally {
          activeSpan = daemonSpan;
        }
      },
    );
    mockTracer({ startActiveSpan });

    const telemetry = createDaemonBridgeTelemetry();
    const captured = telemetry.captureContext();
    let injected: { _meta?: Record<string, unknown> } | undefined;
    await telemetry.runWithContext(captured, async () => {
      await telemetry.withSpan(
        'prompt.dispatch',
        { 'session.id': 'session-A' },
        async () => {
          injected = telemetry.injectPromptContext({
            prompt: [],
            _meta: {},
          });
        },
      );
    });

    const extracted = extractDaemonTraceContext(injected);
    expect(trace.getSpanContext(extracted!)?.traceId).toBe(traceId);
    expect(trace.getSpanContext(extracted!)?.spanId).toBe('2222222222222222');
    expect(startActiveSpan).toHaveBeenCalledWith(
      'qwen-code.daemon.bridge',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'qwen-code.daemon.operation': 'prompt.dispatch',
          'session.id': 'session-A',
        }),
      }),
      expect.any(Function),
    );
  });

  it('extracts daemon trace context from reserved prompt metadata keys', () => {
    const traceId = '1'.repeat(32);
    const spanId = '2'.repeat(16);
    const extracted = extractDaemonTraceContext({
      _meta: {
        [DAEMON_TRACEPARENT_META_KEY]: `00-${traceId}-${spanId}-01`,
        [DAEMON_TRACESTATE_META_KEY]: 'vendor=value',
      },
    });

    expect(extracted).toBeDefined();
    const spanContext = trace.getSpanContext(extracted!);
    expect(spanContext?.traceId).toBe(traceId);
    expect(spanContext?.spanId).toBe(spanId);
    expect(spanContext?.traceState?.get('vendor')).toBe('value');
  });

  it('extracts trace context from inbound HTTP traceparent headers', () => {
    const extracted = extractDaemonHttpTraceContext({
      traceparent: traceparent(),
    });

    expect(extracted).toBeDefined();
    const spanContext = trace.getSpanContext(extracted!);
    expect(spanContext?.traceId).toBe('3'.repeat(32));
    expect(spanContext?.spanId).toBe('4'.repeat(16));
    expect(spanContext?.isRemote).toBe(true);
  });

  it('rejects invalid inbound HTTP traceparent headers', () => {
    for (const headers of [
      undefined,
      {},
      { traceparent: 'not-a-traceparent' },
      { traceparent: traceparent({ traceId: '0'.repeat(32) }) },
      { traceparent: [traceparent()] },
    ]) {
      expect(extractDaemonHttpTraceContext(headers)).toBeUndefined();
    }
  });

  it('rejects traceparent headers the W3C propagator rejects', () => {
    for (const header of [
      // version ff is reserved for future use and always invalid
      traceparent({ version: 'ff' }),
      // version 00 must not carry the optional future-extension field
      `${traceparent()}-extra`,
    ]) {
      expect(
        extractDaemonHttpTraceContext({ traceparent: header }),
      ).toBeUndefined();
    }
  });

  it('extracts only the trace id for the telemetry-off log join', () => {
    for (const header of [
      traceparent(),
      traceparent({ version: '01' }),
      // Acceptance mirrors the vendored W3C propagator: a single optional
      // whitespace on either edge, and trailing extension fields above
      // version 00 — so a header joins on both paths or neither.
      ` ${traceparent()} `,
      `${traceparent({ version: '01' })}-future-field`,
    ]) {
      expect(extractInboundTraceId({ traceparent: header })).toBe(
        '3'.repeat(32),
      );
    }
  });

  it('rejects invalid headers on the telemetry-off trace id path', () => {
    for (const headers of [
      undefined,
      {},
      { traceparent: 'not-a-traceparent' },
      { traceparent: traceparent({ traceId: '0'.repeat(32) }) },
      { traceparent: traceparent({ spanId: '0'.repeat(16) }) },
      { traceparent: traceparent({ version: 'ff' }) },
      // version 00 must not carry extension fields — same as the propagator
      { traceparent: `${traceparent()}-extra` },
      { traceparent: [traceparent()] },
    ]) {
      expect(extractInboundTraceId(headers)).toBeUndefined();
    }
  });

  it('yields no parent context until the SDK chunk injects the fallback propagator', async () => {
    // Fresh module registry: daemon-tracing without the sdk-impl injection.
    // The global propagator stays a no-op in tests (nothing registers one),
    // so a valid traceparent resolves to nothing while the fallback holder
    // is empty — the telemetry-off / SDK-chunk-not-loaded state.
    vi.resetModules();
    const fresh = await import('./daemon-tracing.js');

    expect(
      fresh.extractDaemonHttpTraceContext({ traceparent: traceparent() }),
    ).toBeUndefined();
    // The telemetry-off trace id path needs no propagator — that is the
    // whole point of the plain regex parse.
    expect(fresh.extractInboundTraceId({ traceparent: traceparent() })).toBe(
      '3'.repeat(32),
    );
    expect(fresh.extractDaemonTraceContext(metaWithParent())).toBeUndefined();
  });

  it('accepts future traceparent versions like the registered W3C propagator', () => {
    const extracted = extractDaemonHttpTraceContext({
      traceparent: traceparent({ version: '01' }),
    });

    const spanContext = trace.getSpanContext(extracted!);
    expect(spanContext?.traceId).toBe('3'.repeat(32));
    expect(spanContext?.spanId).toBe('4'.repeat(16));
    expect(spanContext?.isRemote).toBe(true);
  });

  it('preserves inbound tracestate on the extracted HTTP context', () => {
    const extracted = extractDaemonHttpTraceContext({
      traceparent: traceparent(),
      tracestate: 'vendor=value',
    });

    expect(trace.getSpanContext(extracted!)?.traceState?.get('vendor')).toBe(
      'value',
    );
  });

  it('forces the sampled flag on inbound HTTP parents under the default sampler', () => {
    vi.stubEnv('OTEL_TRACES_SAMPLER', '');
    const forced = extractDaemonHttpTraceContext({
      traceparent: traceparent({ flags: '00' }),
    });
    const forcedContext = trace.getSpanContext(forced!);
    expect(forcedContext).toBeDefined();
    expect((forcedContext?.traceFlags ?? 0) & TraceFlags.SAMPLED).toBe(
      TraceFlags.SAMPLED,
    );
    expect(forcedContext?.isRemote).toBe(true);
    // already-sampled parents keep their flags
    const sampled = extractDaemonHttpTraceContext({
      traceparent: traceparent({
        traceId: '5'.repeat(32),
        spanId: '6'.repeat(16),
      }),
    });
    const sampledFlags = trace.getSpanContext(sampled!)?.traceFlags ?? 0;
    expect(sampledFlags & TraceFlags.SAMPLED).toBe(TraceFlags.SAMPLED);
  });

  it('keeps the caller flags when the sampler config opts out of forcing', () => {
    for (const sampler of ['parentbased_always_off', 'traceidratio']) {
      vi.stubEnv('OTEL_TRACES_SAMPLER', sampler);
      const extracted = extractDaemonHttpTraceContext({
        traceparent: traceparent({ flags: '00' }),
      });
      expect(trace.getSpanContext(extracted!)?.traceFlags).toBe(0);
    }
  });

  it('forces the sampled flag on _meta parents under the default sampler', () => {
    vi.stubEnv('OTEL_TRACES_SAMPLER', '');
    const extracted = extractDaemonTraceContext(metaWithParent('00'));
    expect(
      (trace.getSpanContext(extracted!)?.traceFlags ?? 0) & TraceFlags.SAMPLED,
    ).toBe(TraceFlags.SAMPLED);
  });

  it('keeps the caller flags on the _meta path when the sampler opts out', () => {
    vi.stubEnv('OTEL_TRACES_SAMPLER', 'parentbased_always_off');
    const extracted = extractDaemonTraceContext(metaWithParent('00'));
    expect(trace.getSpanContext(extracted!)?.traceFlags).toBe(0);
  });

  it('keeps parentContext on DaemonRequestSpanOptions (type-level guard)', () => {
    expect(daemonRequestSpanOptionsExposesParentContext).toBe(true);
  });

  // Tracer whose startActiveSpan takes the parent context as its third argument.
  const mockParentedTracer = () => {
    const span = spanMethods() as unknown as Span;
    const startActiveSpan = vi.fn(
      async (
        _name: string,
        _options: unknown,
        _parent: unknown,
        fn: (span: Span) => Promise<string>,
      ) => await fn(span),
    );
    mockTracer({ startActiveSpan });
    return { span, startActiveSpan };
  };

  it('starts a daemon span under an explicit remote parent context', async () => {
    const parentContext = extractDaemonTraceContext(metaWithParent());
    const { span, startActiveSpan } = mockParentedTracer();

    await expect(
      withDaemonSpan('child', {}, async () => 'ok', {
        parentContext: parentContext!,
      }),
    ).resolves.toBe('ok');

    expect(startActiveSpan).toHaveBeenCalledWith(
      'child',
      expect.objectContaining({ kind: expect.any(Number) }),
      parentContext!,
      expect.any(Function),
    );
    expect(span.end).toHaveBeenCalledOnce();
  });

  it('starts a daemon request span under an extracted HTTP parent context', async () => {
    const parentContext = extractDaemonHttpTraceContext({
      traceparent: traceparent({
        traceId: '5'.repeat(32),
        spanId: '6'.repeat(16),
      }),
    });
    const { span, startActiveSpan } = mockParentedTracer();

    await expect(
      withDaemonRequestSpan(
        {
          method: 'GET',
          route: 'GET /daemon/status',
          parentContext,
        },
        async () => 'ok',
      ),
    ).resolves.toBe('ok');

    expect(startActiveSpan).toHaveBeenCalledWith(
      'qwen-code.daemon.request',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'http.request.method': 'GET',
        }),
      }),
      parentContext!,
      expect.any(Function),
    );
    expect(span.end).toHaveBeenCalledOnce();
  });

  it('binds an explicit daemon session to the callback context', async () => {
    const span = {
      setStatus: vi.fn(),
      end: vi.fn(),
    } as unknown as Span;
    mockTracer({
      startActiveSpan: vi.fn(
        async (
          _name: string,
          _options: unknown,
          fn: (span: Span) => Promise<string>,
        ) => await fn(span),
      ),
    });
    let scopedSessionId: string | undefined;
    vi.spyOn(otelContext, 'with').mockImplementation(
      (ctx, fn: () => Promise<string>) => {
        scopedSessionId = getSessionIdFromContext(ctx);
        return fn();
      },
    );

    await withDaemonSpan(
      'daemon-session',
      { 'session.id': 'daemon-session-B' },
      async () => 'ok',
    );

    expect(scopedSessionId).toBe('daemon-session-B');
  });

  it('strips reserved metadata when no active daemon span exists', () => {
    const injected = injectDaemonTraceContext({
      prompt: [],
      _meta: {
        keep: true,
        [DAEMON_TRACEPARENT_META_KEY]: 'client-spoof',
      },
    });

    const meta = injected._meta as Record<string, unknown>;
    expect(meta['keep']).toBe(true);
    expect(meta[DAEMON_TRACEPARENT_META_KEY]).toBeUndefined();
    expect(meta[DAEMON_TRACESTATE_META_KEY]).toBeUndefined();
    expect(extractDaemonTraceContext(injected)).toBeUndefined();
  });

  it('hashes workspace paths without exposing the raw path', () => {
    const hash = hashDaemonWorkspace('/tmp/project');

    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).not.toContain('project');
  });

  it('emits bridge events as standalone spans without an active span', () => {
    const addEvent = vi.fn();
    const setStatus = vi.fn();
    const end = vi.fn();
    const startSpan = vi.fn(
      () => ({ addEvent, setStatus, end }) as unknown as Span,
    );
    mockCurrentSpan(undefined);
    mockTracer({ startSpan });

    createDaemonBridgeTelemetry().event('channel.exited', {
      'qwen-code.daemon.channel.session_count': 2,
    });

    expect(startSpan).toHaveBeenCalledWith(
      'qwen-code.daemon.bridge',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'event.name': 'channel.exited',
          'qwen-code.daemon.operation': 'event.channel.exited',
          'qwen-code.daemon.channel.session_count': 2,
        }),
      }),
    );
    expect(addEvent).toHaveBeenCalledWith('channel.exited', {
      'qwen-code.daemon.channel.session_count': 2,
    });
    expect(setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(end).toHaveBeenCalled();
  });

  function mockTracerStartActiveSpan() {
    const startActiveSpan = vi.fn(
      (_name: string, _opts: unknown, fn: (span: Span) => Promise<void>) =>
        fn(spanMethods() as unknown as Span),
    );
    mockTracer({ startActiveSpan });
    return startActiveSpan;
  }

  it('includes clientId and permissionRequestId in request span attributes', async () => {
    const startActiveSpan = mockTracerStartActiveSpan();
    const startTime = new Date('2026-07-15T00:00:00.000Z');

    await withDaemonRequestSpan(
      {
        method: 'POST',
        route: 'POST /session/:id/permission/:requestId',
        startTime,
        deferredRuntimeWaitMs: 42.5,
        deferredRuntimePath: 'joined',
        workspaceHash: 'abc123',
        sessionId: 'sess-1',
        clientId: 'client-42',
        permissionRequestId: 'perm-99',
      },
      async () => {},
    );

    expect(startActiveSpan).toHaveBeenCalledWith(
      'qwen-code.daemon.request',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'http.request.method': 'POST',
          'http.route': 'POST /session/:id/permission/:requestId',
          'session.id': 'sess-1',
          'qwen-code.client_id': 'client-42',
          'qwen-code.daemon.permission.request_id': 'perm-99',
          'qwen-code.daemon.runtime.wait_ms': 42.5,
          'qwen-code.daemon.runtime.path': 'joined',
        }),
        startTime,
      }),
      expect.any(Function),
    );
  });

  it('omits clientId and permissionRequestId when not provided', async () => {
    const startActiveSpan = mockTracerStartActiveSpan();

    await withDaemonRequestSpan(
      { method: 'POST', route: 'POST /session' },
      async () => {},
    );

    const attrs = (
      startActiveSpan.mock.calls[0]![1] as {
        attributes: Record<string, unknown>;
      }
    ).attributes;
    for (const key of [
      'qwen-code.client_id',
      'qwen-code.daemon.permission.request_id',
      'qwen-code.daemon.runtime.wait_ms',
      'qwen-code.daemon.runtime.path',
    ]) {
      expect(attrs).not.toHaveProperty(key);
    }
  });

  it('addDaemonRequestAttribute sets attribute on the active span', () => {
    const setAttribute = vi.fn();
    mockCurrentSpan({
      setAttribute,
    });

    addDaemonRequestAttribute('qwen-code.prompt_id', 'test-prompt-id');

    expect(setAttribute).toHaveBeenCalledWith(
      'qwen-code.prompt_id',
      'test-prompt-id',
    );
  });

  it('addDaemonRequestAttribute is a no-op without an active span', () => {
    mockCurrentSpan(undefined);
    expect(() =>
      addDaemonRequestAttribute('qwen-code.prompt_id', 'orphan'),
    ).not.toThrow();
  });

  it('runs deferred telemetry under the context captured by the request', async () => {
    const requestContext = ROOT_CONTEXT.setValue(
      createContextKey('daemon-sse-request'),
      'request',
    );
    const publisherContext = ROOT_CONTEXT.setValue(
      createContextKey('daemon-publisher'),
      'publisher',
    );
    let activeContext = requestContext;
    vi.spyOn(otelContext, 'active').mockImplementation(() => activeContext);
    const withSpy = vi.spyOn(otelContext, 'with');

    const captured = captureDaemonTelemetryContext();
    activeContext = publisherContext;
    await runWithDaemonTelemetryContext(captured, async () => undefined);

    expect(withSpy).toHaveBeenCalledWith(requestContext, expect.any(Function));
  });

  it('bridge telemetry sets attributes on the active span', () => {
    const setAttributes = vi.fn();
    mockCurrentSpan({
      setAttributes,
    });

    createDaemonBridgeTelemetry().setActiveSpanAttributes?.({
      'qwen-code.daemon.acp_startup.profile.version': 1,
    });

    expect(setAttributes).toHaveBeenCalledWith({
      'qwen-code.daemon.acp_startup.profile.version': 1,
    });
  });
});
