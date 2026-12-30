/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  headers,
  listeners,
  settleTimeoutMs,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import {
  BOOT_ID_2,
  CALL,
  FILE_PROFILE,
  replacementHeaders,
  storeFor,
  useRuntimeTakeover,
} from './hosted-harness-session-takeover.test-helper.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  context as otelContext,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type ContextManager,
  type Link,
  type Span,
  type SpanContext,
  type SpanOptions,
  type SpanStatus,
  type TextMapPropagator,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';
import * as telemetrySdk from '@qwen-code/qwen-code-core/telemetry/sdk-state.js';
import { getInternalTracePropagationHeaders } from '@qwen-code/qwen-code-core/telemetry/trace-context.js';
import {
  withInteractionSpan,
  endAllInteractionSpans,
} from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  createHostedHarnessContract,
  installHostedHarnessContractMiddleware,
} from './hosted-harness-contract.js';
import { registerHostedHarnessSessionRoutes } from './hosted-harness-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import { HostedToolSpanTracker } from './hosted-workspace-tool-tracing.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import { daemonTelemetryMiddleware } from './server/telemetry.js';

interface RecordedSpan {
  readonly name: string;
  readonly kind: SpanKind;
  readonly spanContext: SpanContext;
  readonly parentSpanId?: string;
  readonly links: Link[];
  readonly attributes: Record<string, unknown>;
  status: SpanStatus;
  ended: boolean;
}

class AlsContextManager implements ContextManager {
  private readonly als = new AsyncLocalStorage<Context>();

  active(): Context {
    return this.als.getStore() ?? ROOT_CONTEXT;
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    context: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.als.run(context, () => fn.apply(thisArg, args));
  }

  bind<T>(context: Context, target: T): T {
    if (typeof target === 'function') {
      const bound = (...args: unknown[]) =>
        this.als.run(context, () =>
          (target as (...a: unknown[]) => unknown)(...args),
        );
      return bound as unknown as T;
    }
    return target;
  }

  enable(): this {
    return this;
  }

  disable(): this {
    this.als.disable();
    return this;
  }
}

function createInMemoryOtel() {
  const spans: RecordedSpan[] = [];
  const contextManager = new AlsContextManager();

  const makeSpan = (
    name: string,
    options: SpanOptions | undefined,
    parentContext: Context | undefined,
  ): Span => {
    const parentSpan =
      options?.root === true
        ? undefined
        : trace.getSpan(parentContext ?? otelContext.active());
    const parentCtx = parentSpan?.spanContext();
    const traceId =
      parentCtx && parentCtx.traceId !== '0'.repeat(32)
        ? parentCtx.traceId
        : randomBytes(16).toString('hex');
    const spanId = randomBytes(8).toString('hex');
    const record: RecordedSpan = {
      name,
      kind: options?.kind ?? SpanKind.INTERNAL,
      spanContext: {
        traceId,
        spanId,
        traceFlags: 1,
        ...(parentCtx?.traceState ? { traceState: parentCtx.traceState } : {}),
      },
      ...(parentCtx && parentCtx.spanId !== '0'.repeat(16)
        ? { parentSpanId: parentCtx.spanId }
        : {}),
      links: [...(options?.links ?? [])],
      attributes: { ...(options?.attributes ?? {}) },
      status: { code: SpanStatusCode.UNSET },
      ended: false,
    };
    spans.push(record);

    const span: Span = {
      spanContext: () => record.spanContext,
      setAttribute(key: string, value: unknown) {
        record.attributes[key] = value;
        return this;
      },
      setAttributes(attrs: Attributes) {
        for (const [k, v] of Object.entries(attrs)) {
          record.attributes[k] = v;
        }
        return this;
      },
      addEvent() {
        return this;
      },
      addLink(link: Link) {
        record.links.push(link);
        return this;
      },
      addLinks(links: Link[]) {
        record.links.push(...links);
        return this;
      },
      setStatus(status: SpanStatus) {
        record.status = status;
        return this;
      },
      updateName() {
        return this;
      },
      end() {
        record.ended = true;
      },
      isRecording: () => !record.ended,
      recordException() {},
    };
    return span;
  };

  const tracer: Tracer = {
    startSpan(name, options, context) {
      return makeSpan(name, options, context);
    },
    startActiveSpan<F extends (span: Span) => unknown>(
      name: string,
      arg2: unknown,
      arg3?: unknown,
      arg4?: unknown,
    ): ReturnType<F> {
      let options: SpanOptions | undefined;
      let ctx: Context | undefined;
      let fn: F;
      if (typeof arg2 === 'function') {
        fn = arg2 as F;
      } else if (typeof arg3 === 'function') {
        options = arg2 as SpanOptions;
        fn = arg3 as F;
      } else {
        options = arg2 as SpanOptions;
        ctx = arg3 as Context;
        fn = arg4 as F;
      }
      const parent = ctx ?? otelContext.active();
      const span = makeSpan(name, options, parent);
      return otelContext.with(trace.setSpan(parent, span), () =>
        fn(span),
      ) as ReturnType<F>;
    },
  };

  const provider: TracerProvider = {
    getTracer: () => tracer,
  };

  const w3cPropagator: TextMapPropagator = {
    fields: () => ['traceparent', 'tracestate'],
    inject(ctx, carrier, setter) {
      const sc = trace.getSpanContext(ctx);
      if (!sc || sc.traceId === '0'.repeat(32) || sc.spanId === '0'.repeat(16))
        return;
      const flags = (sc.traceFlags & 1).toString(16).padStart(2, '0');
      setter.set(
        carrier,
        'traceparent',
        `00-${sc.traceId}-${sc.spanId}-${flags}`,
      );
      const ts = sc.traceState?.serialize();
      if (ts) setter.set(carrier, 'tracestate', ts);
    },
    extract(ctx, carrier, getter) {
      const raw = getter.get(carrier, 'traceparent');
      const header = Array.isArray(raw) ? raw[0] : raw;
      if (typeof header !== 'string') return ctx;
      const match =
        /^\s*([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})\s*$/u.exec(
          header,
        );
      if (!match || match[1] === 'ff') return ctx;
      const traceId = match[2]!;
      const spanId = match[3]!;
      if (traceId === '0'.repeat(32) || spanId === '0'.repeat(16)) return ctx;
      return trace.setSpanContext(ctx, {
        traceId,
        spanId,
        traceFlags: Number.parseInt(match[4]!, 16),
        isRemote: true,
      });
    },
  };

  return {
    spans,
    install() {
      otelContext.disable();
      trace.disable();
      propagation.disable();
      otelContext.setGlobalContextManager(contextManager.enable());
      trace.setGlobalTracerProvider(provider);
      propagation.setGlobalPropagator(w3cPropagator);
    },
    uninstall() {
      endAllInteractionSpans('cancelled');
      propagation.disable();
      trace.disable();
      otelContext.disable();
    },
  };
}

async function tracedApp(bootId: string, withBroker = true) {
  const result = express();
  result.use(express.json());
  result.use(daemonTelemetryMiddleware(() => undefined));
  const contract = createHostedHarnessContract(
    `sha256:${'a'.repeat(64)}`,
    bootId,
  );
  installHostedHarnessContractMiddleware(result, contract);
  const registration = registerHostedHarnessSessionRoutes(
    result,
    contract,
    state.root,
    withBroker ? { baseUrl: 'http://127.0.0.1:1', token: 'test' } : undefined,
  );
  const listener = createServer(result);
  (
    listener as Server & { harnessRegistration?: typeof registration }
  ).harnessRegistration = registration;
  listeners.add(listener);
  await new Promise<void>((resolve) =>
    listener.listen(0, '127.0.0.1', resolve),
  );
  return listener;
}

describe('Hosted Harness route-level and real-span OpenTelemetry tracing', () => {
  useRuntimeTakeover();

  let otel: ReturnType<typeof createInMemoryOtel>;

  beforeEach(() => {
    otel = createInMemoryOtel();
    otel.install();
    vi.spyOn(telemetrySdk, 'isTelemetrySdkInitialized').mockReturnValue(true);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
  });

  afterEach(() => {
    otel.uninstall();
  });

  it('parents /prompt interaction and nested tool spans under inbound traceparent and records ok, error, and cancelled statuses', async () => {
    const server = await tracedApp(BOOT_ID);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: FILE_PROFILE,
      approvalMode: 'default',
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;

    // 1. Happy path with tool execution nested under interaction span.
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      'exec-prompt-1',
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'file contents' }],
    });
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'acknowledge',
    ).mockResolvedValue();

    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const toolCall = {
        name: 'read_file',
        callId: 'call-prompt-read-1',
        args: { file_path: 'README.md' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [toolCall],
        [
          {
            functionCall: {
              id: toolCall.callId,
              name: toolCall.name,
              args: toolCall.args,
            },
          },
        ],
        'qwen-prompt-model',
        signal,
      );
      return { text: 'done', model: 'qwen-prompt-model' };
    });

    const traceId = '11111111111111111111111111111111';
    const inboundSpanId = '2222222222222222';
    const prompt = [{ type: 'text', text: 'read readme' }];
    const digest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
    const res = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .set('traceparent', `00-${traceId}-${inboundSpanId}-01`)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: digest,
        approvalSelection: { mode: 'auto-edit', revision: 1 },
        modelSelection: { modelId: 'qwen-prompt-model', revision: 1 },
      });
    expect(res.status).toBe(202);

    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );

    const httpSpan = otel.spans.find(
      (s) =>
        s.spanContext.traceId === traceId && s.parentSpanId === inboundSpanId,
    );
    expect(httpSpan).toBeDefined();
    const interaction = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.interaction' &&
        s.attributes['qwen-code.prompt_id'] === PROMPT_ID,
    );
    expect(interaction).toBeDefined();
    expect(interaction!.ended).toBe(true);
    expect(interaction!.spanContext.traceId).toBe(traceId);
    expect(interaction!.parentSpanId).toBe(httpSpan!.spanContext.spanId);
    expect(interaction!.attributes['qwen-code.approval_mode']).toBe(
      'auto-edit',
    );
    expect(interaction!.attributes['qwen-code.model']).toBe(
      'qwen-prompt-model',
    );
    expect(interaction!.attributes['qwen-code.turn_status']).toBe('ok');

    const toolSpan = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-prompt-read-1',
    );
    expect(toolSpan).toBeDefined();
    expect(toolSpan!.spanContext.traceId).toBe(traceId);
    expect(toolSpan!.parentSpanId).toBe(interaction!.spanContext.spanId);

    const execSpan = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.tool.execution' &&
        s.attributes['tool.call_id'] === 'call-prompt-read-1',
    );
    expect(execSpan).toBeDefined();
    expect(execSpan!.parentSpanId).toBe(toolSpan!.spanContext.spanId);

    // 2. Errored prompt records turn_status:'error'.
    const errorPromptId = '44444444-4444-4444-8444-444444444444';
    state.model.mockRejectedValueOnce(new Error('upstream model failed'));
    const errPrompt = [{ type: 'text', text: 'fail' }];
    const errRes = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .set(
        'traceparent',
        '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
      )
      .send({
        prompt: errPrompt,
        promptId: errorPromptId,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(errPrompt)).digest('hex')}`,
      });
    expect(errRes.status).toBe(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    const errorInteraction = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.interaction' &&
        s.attributes['qwen-code.prompt_id'] === errorPromptId,
    );
    expect(errorInteraction).toBeDefined();
    expect(errorInteraction!.attributes['qwen-code.turn_status']).toBe('error');

    // 3. Cancelled prompt records turn_status:'cancelled'.
    const cancelPromptId = '55555555-5555-4555-8555-555555555555';
    let modelStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      modelStarted = r;
    });
    state.model.mockImplementationOnce(async ({ signal }) => {
      modelStarted();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
      return { text: '', model: 'test-model' };
    });
    const cancelPrompt = [{ type: 'text', text: 'wait and cancel' }];
    const cancelRes = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .set(
        'traceparent',
        '00-cccccccccccccccccccccccccccccccc-dddddddddddddddd-01',
      )
      .send({
        prompt: cancelPrompt,
        promptId: cancelPromptId,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(cancelPrompt)).digest('hex')}`,
      });
    expect(cancelRes.status).toBe(202);
    await startedPromise;
    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    const cancelInteraction = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.interaction' &&
        s.attributes['qwen-code.prompt_id'] === cancelPromptId,
    );
    expect(cancelInteraction).toBeDefined();
    expect(cancelInteraction!.attributes['qwen-code.turn_status']).toBe(
      'cancelled',
    );
  });

  it('parents startHostedRecoveredTurn (/load) interaction and nested tool spans under the load traceparent with per-turn selections', async () => {
    // Park a turn at results_ready (tool_result committed, crash before final answer)
    // with per-turn selections on a session pinned at default, so bare POST /load
    // drives startHostedRecoveredTurn directly.
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare')
      .mockResolvedValueOnce('exec-rec-pre-1')
      .mockResolvedValue('exec-rec-1');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'recovered file' }],
    });
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'acknowledge',
    ).mockResolvedValue();

    const firstServer = await tracedApp(BOOT_ID);
    const created = await headers(supertest(firstServer).post('/session')).send(
      {
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: FILE_PROFILE,
        approvalMode: 'default',
      },
    );
    expect(created.status).toBe(200);
    const firstClientId = created.body.clientId as string;

    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const preCall = {
        name: 'write_file',
        callId: 'call-rec-pre-1',
        args: { file_path: 'pre.txt', content: 'pre' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [preCall],
        [
          {
            functionCall: {
              id: preCall.callId,
              name: preCall.name,
              args: preCall.args,
            },
          },
        ],
        'qwen-recovered-model',
        signal,
      );
      throw new HostedToolRecoveryRequiredError(new Error('crash after tool'));
    });
    const recoverPrompt = [{ type: 'text', text: 'recover me' }];
    await headers(supertest(firstServer).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', firstClientId)
      .send({
        prompt: recoverPrompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(recoverPrompt)).digest('hex')}`,
        approvalSelection: { mode: 'auto-edit', revision: 2 },
        modelSelection: { modelId: 'qwen-recovered-model', revision: 1 },
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(firstServer).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', firstClientId);
        expect(status.body.recoveryBlocked).toBe(true);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(
      supertest(firstServer).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    otel.spans.length = 0;

    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      await toolTurn!.consumeResults();
      const toolCall = {
        name: 'read_file',
        callId: 'call-rec-read-1',
        args: { file_path: 'a.txt' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [toolCall],
        [
          {
            functionCall: {
              id: toolCall.callId,
              name: toolCall.name,
              args: toolCall.args,
            },
          },
        ],
        'qwen-recovered-model',
        signal,
      );
      return { text: 'recovered ok', model: 'qwen-recovered-model' };
    });

    const loadTraceId = '33333333333333333333333333333333';
    const loadParentId = '4444444444444444';
    const server = await tracedApp(BOOT_ID_2);
    const loaded = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .set('traceparent', `00-${loadTraceId}-${loadParentId}-01`)
      .send({
        managedSessionStore: storeFor(BOOT_ID_2),
        toolProfile: FILE_PROFILE,
        approvalMode: 'default',
      });
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;

    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );

    const loadHttpSpan = otel.spans.find(
      (s) =>
        s.spanContext.traceId === loadTraceId &&
        s.parentSpanId === loadParentId,
    );
    expect(loadHttpSpan).toBeDefined();
    const interaction = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.interaction' &&
        s.attributes['qwen-code.prompt_id'] === PROMPT_ID,
    );
    expect(interaction).toBeDefined();
    expect(interaction!.spanContext.traceId).toBe(loadTraceId);
    expect(interaction!.parentSpanId).toBe(loadHttpSpan!.spanContext.spanId);
    expect(interaction!.attributes['qwen-code.approval_mode']).toBe(
      'auto-edit',
    );
    expect(interaction!.attributes['qwen-code.model']).toBe(
      'qwen-recovered-model',
    );
    expect(interaction!.attributes['qwen-code.turn_status']).toBe('ok');

    const toolSpan = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-rec-read-1',
    );
    expect(toolSpan).toBeDefined();
    expect(toolSpan!.spanContext.traceId).toBe(loadTraceId);
    expect(toolSpan!.parentSpanId).toBe(interaction!.spanContext.spanId);
  });

  async function parkTurnWithPerTurnSelections() {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      '66666666-6666-4666-8666-666666666666',
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockImplementation((_id, _payload, signal) =>
        signal?.aborted
          ? Promise.reject(new Error('aborted'))
          : new Promise((_, reject) =>
              signal?.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true },
              ),
            ),
      );
    const server = await tracedApp(BOOT_ID);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: FILE_PROFILE,
      approvalMode: 'default',
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;

    state.model.mockImplementationOnce(
      async ({ toolTurn, signal }) =>
        toolTurn!.execute(
          [CALL],
          [
            {
              functionCall: {
                id: CALL.callId,
                name: CALL.name,
                args: CALL.args,
              },
            },
          ],
          'qwen-takeover-model',
          signal,
        ) as never,
    );
    const prompt = [{ type: 'text', text: 'write a.txt' }];
    const admitted = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        approvalSelection: { mode: 'yolo', revision: 2 },
        modelSelection: { modelId: 'qwen-takeover-model', revision: 1 },
      });
    expect(admitted.status).toBe(202);
    await vi.waitFor(() => expect(execute).toHaveBeenCalled(), {
      timeout: settleTimeoutMs(),
    });
    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
    execute.mockRestore();
  }

  it('records per-turn approval_mode, model, parent context, and nested tools on /managed-runtime/continue', async () => {
    await parkTurnWithPerTurnSelections();
    otel.spans.length = 0;

    // 1. Happy continuation: session is pinned at default, turn admission pinned yolo + qwen-takeover-model.
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      'exec-continue-1',
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'continued read' }],
    });
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'acknowledge',
    ).mockResolvedValue();

    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      await toolTurn!.consumeResults();
      const followUp = {
        name: 'read_file',
        callId: 'call-continue-read-1',
        args: { file_path: 'a.txt' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [followUp],
        [
          {
            functionCall: {
              id: followUp.callId,
              name: followUp.name,
              args: followUp.args,
            },
          },
        ],
        'qwen-takeover-model',
        signal,
      );
      return { text: 'continued ok', model: 'qwen-takeover-model' };
    });

    const server = await tracedApp(BOOT_ID_2);
    const loaded = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      approvalMode: 'default',
      driveRuntimeRecovery: true,
    });
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    expect(recovery).toBeDefined();

    const continueTraceId = '55555555555555555555555555555555';
    const continueParentId = '6666666666666666';
    const continued = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .set('traceparent', `00-${continueTraceId}-${continueParentId}-01`)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);

    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );

    const continueHttpSpan = otel.spans.find(
      (s) =>
        s.spanContext.traceId === continueTraceId &&
        s.parentSpanId === continueParentId,
    );
    expect(continueHttpSpan).toBeDefined();
    const interaction = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.interaction' &&
        s.spanContext.traceId === continueTraceId,
    );
    expect(interaction).toBeDefined();
    expect(interaction!.parentSpanId).toBe(
      continueHttpSpan!.spanContext.spanId,
    );
    // R2-4 witness: session is 'default', turn admission pinned { mode: 'yolo', revision: 2 }.
    expect(interaction!.attributes['qwen-code.approval_mode']).toBe('yolo');
    expect(interaction!.attributes['qwen-code.model']).toBe(
      'qwen-takeover-model',
    );
    expect(interaction!.attributes['qwen-code.turn_status']).toBe('ok');

    const toolSpan = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.tool' &&
        s.attributes['tool.call_id'] === 'call-continue-read-1',
    );
    expect(toolSpan).toBeDefined();
    expect(toolSpan!.spanContext.traceId).toBe(continueTraceId);
    expect(toolSpan!.parentSpanId).toBe(interaction!.spanContext.spanId);
  });

  it('records error and cancelled turn_status on /managed-runtime/continue failure and abort paths', async () => {
    // 1. HostedToolRecoveryRequiredError -> turn_status:'error'.
    await parkTurnWithPerTurnSelections();
    otel.spans.length = 0;

    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'ok' }],
    });
    state.model.mockRejectedValueOnce(
      new HostedToolRecoveryRequiredError(new Error('broker lost')),
    );
    const server1 = await tracedApp(BOOT_ID_2);
    const loaded1 = await replacementHeaders(
      supertest(server1).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      approvalMode: 'default',
      driveRuntimeRecovery: true,
    });
    expect(loaded1.status).toBe(200);
    const clientId1 = loaded1.body.clientId as string;
    const recovery1 = loaded1.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };

    const errTraceId = '77777777777777777777777777777777';
    await replacementHeaders(
      supertest(server1).post(
        `/session/${SESSION_ID}/managed-runtime/continue`,
      ),
    )
      .set('X-Qwen-Client-Id', clientId1)
      .set('traceparent', `00-${errTraceId}-8888888888888888-01`)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery1.checkpointId,
        activationId: recovery1.activationId,
      })
      .expect(200);

    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server1).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId1);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    const recoveryErrInteraction = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.interaction' &&
        s.spanContext.traceId === errTraceId,
    );
    expect(recoveryErrInteraction).toBeDefined();
    expect(recoveryErrInteraction!.attributes['qwen-code.turn_status']).toBe(
      'error',
    );
    await replacementHeaders(
      supertest(server1).delete(`/session/${SESSION_ID}`),
    ).expect(204);

    // 2. Model failure on continue -> turn_status:'error'.
    otel.spans.length = 0;
    state.model.mockRejectedValueOnce(new Error('model exploded'));
    const server2 = await tracedApp(BOOT_ID_2);
    const loaded2 = await replacementHeaders(
      supertest(server2).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      approvalMode: 'default',
      driveRuntimeRecovery: true,
    });
    expect(loaded2.status).toBe(200);
    const clientId2 = loaded2.body.clientId as string;
    const recovery2 = loaded2.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };

    const modelErrTraceId = '99999999999999999999999999999999';
    await replacementHeaders(
      supertest(server2).post(
        `/session/${SESSION_ID}/managed-runtime/continue`,
      ),
    )
      .set('X-Qwen-Client-Id', clientId2)
      .set('traceparent', `00-${modelErrTraceId}-1212121212121212-01`)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery2.checkpointId,
        activationId: recovery2.activationId,
      })
      .expect(200);

    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server2).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId2);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    const modelErrInteraction = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.interaction' &&
        s.spanContext.traceId === modelErrTraceId,
    );
    expect(modelErrInteraction).toBeDefined();
    expect(modelErrInteraction!.attributes['qwen-code.turn_status']).toBe(
      'error',
    );
    await replacementHeaders(
      supertest(server2).delete(`/session/${SESSION_ID}`),
    ).expect(204);

    // 3. Cancelled continuation -> turn_status:'cancelled'.
    const cancelContinuePromptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      '77777777-7777-4777-8777-777777777771',
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const parkExec = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockImplementation((_id, _payload, signal) =>
        signal?.aborted
          ? Promise.reject(new Error('aborted'))
          : new Promise((_, reject) =>
              signal?.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true },
              ),
            ),
      );
    const serverPark = await tracedApp(BOOT_ID);
    const loadedPark = await headers(
      supertest(serverPark).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: FILE_PROFILE,
      approvalMode: 'default',
    });
    expect(loadedPark.status).toBe(200);
    const parkClientId = loadedPark.body.clientId as string;
    state.model.mockImplementationOnce(
      async ({ toolTurn, signal }) =>
        toolTurn!.execute(
          [
            {
              ...CALL,
              callId: 'call-park-cancel',
              prompt_id: cancelContinuePromptId,
            },
          ],
          [
            {
              functionCall: {
                id: 'call-park-cancel',
                name: CALL.name,
                args: CALL.args,
              },
            },
          ],
          'qwen-takeover-model',
          signal,
        ) as never,
    );
    const parkPrompt = [{ type: 'text', text: 'park before cancel continue' }];
    await headers(supertest(serverPark).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', parkClientId)
      .send({
        prompt: parkPrompt,
        promptId: cancelContinuePromptId,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(parkPrompt)).digest('hex')}`,
        approvalSelection: { mode: 'yolo', revision: 3 },
      })
      .expect(202);
    await vi.waitFor(() => expect(parkExec).toHaveBeenCalled(), {
      timeout: settleTimeoutMs(),
    });
    await headers(
      supertest(serverPark).post(`/session/${SESSION_ID}/cancel`),
    ).set('X-Qwen-Client-Id', parkClientId);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(serverPark).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', parkClientId);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(
      supertest(serverPark).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    parkExec.mockRestore();

    otel.spans.length = 0;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'ok' }],
    });
    let continueStarted!: () => void;
    const continueStartedPromise = new Promise<void>((r) => {
      continueStarted = r;
    });
    state.model.mockImplementationOnce(async ({ signal }) => {
      continueStarted();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
      return { text: '', model: 'qwen-takeover-model' };
    });
    const server3 = await tracedApp(BOOT_ID_2);
    const loaded3 = await replacementHeaders(
      supertest(server3).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      approvalMode: 'default',
      driveRuntimeRecovery: true,
    });
    expect(loaded3.status).toBe(200);
    const clientId3 = loaded3.body.clientId as string;
    const recovery3 = loaded3.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };

    const cancelContinueTraceId = 'abababababababababababababababab';
    await replacementHeaders(
      supertest(server3).post(
        `/session/${SESSION_ID}/managed-runtime/continue`,
      ),
    )
      .set('X-Qwen-Client-Id', clientId3)
      .set('traceparent', `00-${cancelContinueTraceId}-3434343434343434-01`)
      .send({
        promptId: cancelContinuePromptId,
        checkpointId: recovery3.checkpointId,
        activationId: recovery3.activationId,
      })
      .expect(200);
    await continueStartedPromise;
    await replacementHeaders(
      supertest(server3).post(`/session/${SESSION_ID}/cancel`),
    ).set('X-Qwen-Client-Id', clientId3);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server3).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId3);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    const cancelContinueInteraction = otel.spans.find(
      (s) =>
        s.name === 'qwen-code.interaction' &&
        s.spanContext.traceId === cancelContinueTraceId,
    );
    expect(cancelContinueInteraction).toBeDefined();
    expect(cancelContinueInteraction!.attributes['qwen-code.turn_status']).toBe(
      'cancelled',
    );
  });

  it('parents foreground and background subagent outbound Java calls under qwen-code.subagent and records all terminal statuses', async () => {
    const tracker = new HostedToolSpanTracker(() => 'prompt-sub-1');
    const baseOpts = {
      childRunId: 'child-run-1',
      subagentName: 'explorer',
      description: 'Inspect code',
      isBuiltIn: true,
      depth: 0,
      sessionId: SESSION_ID,
    };

    // Foreground: prepareWait (admit + commitAwaitAgent) and awaitResult both inherit subagentSpan.
    for (const scenario of [
      { childState: 'settled', abort: false, expected: 'completed' },
      { childState: 'cancelled', abort: false, expected: 'cancelled' },
      { childState: 'failed', abort: false, expected: 'failed' },
      { childState: 'settled', abort: true, expected: 'aborted' },
    ] as const) {
      otel.spans.length = 0;
      const controller = new AbortController();
      let prepareTraceparent: string | undefined;
      let awaitTraceparent: string | undefined;

      await withInteractionSpan(
        { getSessionId: () => SESSION_ID, getApprovalMode: () => 'yolo' },
        {
          promptId: 'prompt-sub-1',
          model: 'test-model',
          messageType: 'userQuery',
        },
        async () => {
          await tracker.runExecution(
            {
              callId: `call-sub-${scenario.expected}`,
              name: 'agent',
              args: {},
              isClientInitiated: false,
              prompt_id: 'prompt-sub-1',
            },
            controller.signal,
            async () => {
              await tracker.traceForegroundSubagent(
                { ...baseOpts, childRunId: `child-${scenario.expected}` },
                controller.signal,
                async () => {
                  prepareTraceparent =
                    getInternalTracePropagationHeaders()['traceparent'];
                },
                async () => {
                  awaitTraceparent =
                    getInternalTracePropagationHeaders()['traceparent'];
                  if (scenario.abort) controller.abort();
                  return 'done';
                },
                () => scenario.childState,
              );
            },
            () => [],
          );
        },
      );

      const execSpan = otel.spans.find(
        (s) => s.name === 'qwen-code.tool.execution',
      )!;
      const subagentSpan = otel.spans.find(
        (s) => s.name === 'qwen-code.subagent',
      )!;
      expect(subagentSpan).toBeDefined();
      expect(subagentSpan.parentSpanId).toBe(execSpan.spanContext.spanId);
      const expectedSubagentTp = `00-${subagentSpan.spanContext.traceId}-${subagentSpan.spanContext.spanId}-01`;
      // R2-10 witness: prepareWait (admit + commitAwaitAgent) carries subagentSpan, NOT execSpan.
      expect(prepareTraceparent).toBe(expectedSubagentTp);
      expect(awaitTraceparent).toBe(expectedSubagentTp);
      expect(subagentSpan.attributes['qwen-code.subagent.status']).toBe(
        scenario.expected,
      );
      expect(subagentSpan.status.code).toBe(
        scenario.expected === 'failed'
          ? SpanStatusCode.ERROR
          : SpanStatusCode.UNSET,
      );
    }

    // Background: dispatch (children.admit) runs inside the linked-root background subagent span.
    otel.spans.length = 0;
    let bgAdmitTraceparent: string | undefined;
    await withInteractionSpan(
      { getSessionId: () => SESSION_ID, getApprovalMode: () => 'yolo' },
      {
        promptId: 'prompt-sub-bg',
        model: 'test-model',
        messageType: 'userQuery',
      },
      async () => {
        await tracker.runExecution(
          {
            callId: 'call-sub-bg',
            name: 'agent',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-sub-bg',
          },
          new AbortController().signal,
          async () => {
            await tracker.traceBackgroundSubagent(
              { ...baseOpts, childRunId: 'child-bg-1' },
              new AbortController().signal,
              async () => {
                bgAdmitTraceparent =
                  getInternalTracePropagationHeaders()['traceparent'];
                return { inputRef: 'ref-1' };
              },
            );
          },
          () => [],
        );
      },
    );

    const bgExecSpan = otel.spans.find(
      (s) => s.name === 'qwen-code.tool.execution',
    )!;
    const bgSubagent = otel.spans.find((s) => s.name === 'qwen-code.subagent')!;
    expect(bgSubagent).toBeDefined();
    expect(bgSubagent.spanContext.traceId).not.toBe(
      bgExecSpan.spanContext.traceId,
    );
    expect(bgSubagent.links[0]?.context.spanId).toBe(
      bgExecSpan.spanContext.spanId,
    );
    expect(bgAdmitTraceparent).toBe(
      `00-${bgSubagent.spanContext.traceId}-${bgSubagent.spanContext.spanId}-01`,
    );
    expect(bgSubagent.attributes['qwen-code.subagent.status']).toBe(
      'completed',
    );
    expect(bgSubagent.attributes['qwen-code.subagent.terminate_reason']).toBe(
      'background_dispatched',
    );

    // Background failure records failed status and ERROR code.
    otel.spans.length = 0;
    await expect(
      tracker.traceBackgroundSubagent(
        { ...baseOpts, childRunId: 'child-bg-fail' },
        new AbortController().signal,
        async () => {
          throw new Error('admit failed');
        },
      ),
    ).rejects.toThrow('admit failed');
    const failedBg = otel.spans.find((s) => s.name === 'qwen-code.subagent')!;
    expect(failedBg.attributes['qwen-code.subagent.status']).toBe('failed');
    expect(failedBg.status.code).toBe(SpanStatusCode.ERROR);
  });

  it('excludes post-decision delay from real tool.blocked_on_user duration_ms and records source:user', async () => {
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      cwd: state.root,
      transcriptPath: `${state.root}/${SESSION_ID}-dur.jsonl`,
      sessionId: SESSION_ID,
      sessionKey,
      version: 'test',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from('{}'),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from('{}'),
        ),
        createdBy: 'test',
      },
    });
    try {
      const content = Buffer.from(
        JSON.stringify([{ type: 'text', text: 'write a.txt' }]),
      );
      await managed.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: PROMPT_ID,
          sessionKey,
          contentDigest: createHash('sha256').update(content).digest('hex'),
        },
        {
          inputId: PROMPT_ID,
          turnId: PROMPT_ID,
          source: 'hosted-harness',
          contentRef: await resources.publish('managed-input', content),
          admissionRef: await resources.publish(
            'managed-admission',
            Buffer.from(JSON.stringify({ promptId: PROMPT_ID })),
          ),
          deadline: null,
          wakeReason: 'input',
        },
      );
      const harness = createManagedHarnessHandle(managed);
      await harness.ensureRunnable();
      const requestId = 'req-dur-1';
      const options = {
        v: 3 as const,
        requestId,
        turnId: PROMPT_ID,
        functionCallId: 'call-dur-1',
        toolName: 'write_file',
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        inputRevision: 1,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        options: [
          { id: 'allow', label: 'Allow' },
          { id: 'deny', label: 'Deny' },
        ],
      };
      const optionsRef = await resources.publish(
        'managed-action-options',
        Buffer.from(JSON.stringify(options)),
      );
      await harness.commitDurableWait(
        {
          requestId,
          kind: 'permission',
          source: 'tool_call',
          optionsRef,
          inputRevision: '1',
          invocationRef: optionsRef,
          attemptId: 'attempt-dur-1',
          routeRef: optionsRef,
        },
        { turnId: PROMPT_ID, promptId: PROMPT_ID },
      );
      const waiters = new HostedApprovalWaiters();
      const tracker = new HostedToolSpanTracker(() => PROMPT_ID);
      const call = { name: 'write_file', callId: 'call-dur-1' };

      const waitStartMs = Date.now();
      const waitPromise = tracker.runApprovalWait({
        call,
        session: managed,
        waiters,
        requestId,
        options,
        signal: new AbortController().signal,
        onFinally: () => undefined,
      });
      await resolveHostedAction(managed, waiters, requestId, {
        optionId: 'allow',
        inputRevision: 1,
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      });
      await waitPromise;
      const waitElapsedMs = Date.now() - waitStartMs;

      const blockedSpan = otel.spans.find(
        (s) => s.name === 'qwen-code.tool.blocked_on_user',
      )!;
      expect(blockedSpan).toBeDefined();
      expect(blockedSpan.ended).toBe(true);
      expect(blockedSpan.attributes['decision']).toBe('proceed_once');
      expect(blockedSpan.attributes['source']).toBe('user');
      const recordedDuration = blockedSpan.attributes['duration_ms'] as number;
      expect(recordedDuration).toBeGreaterThanOrEqual(0);
      expect(recordedDuration).toBeLessThanOrEqual(waitElapsedMs + 5);

      // Post-decision broker acquire work runs AFTER the blocked span has already closed.
      await new Promise((r) => setTimeout(r, 120));
      const totalElapsedMs = Date.now() - waitStartMs;
      expect(blockedSpan.attributes['duration_ms']).toBe(recordedDuration);
      expect(recordedDuration).toBeLessThan(totalElapsedMs - 80);
      tracker.finishToolSpan(call.callId, { success: true, cancelled: false });
    } finally {
      await managed.close();
    }
  });
});
