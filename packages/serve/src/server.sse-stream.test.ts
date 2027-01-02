/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeDaemonLog,
  deferred,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import type { ServerResponse } from 'node:http';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { trace, type Span } from '@opentelemetry/api';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import { SessionNotFoundError } from './acp-session-bridge.js';
import type {
  BridgeEvent,
  SubscribeOptions,
} from '@qwen-code/acp-bridge/eventBus';
import { createWorkspaceRegistry } from './workspace-registry.js';
import {
  createVirtualSubagentSessionId,
  VirtualSubagentSessions,
} from './virtual-subagent-sessions.js';
import { getActiveSseCount } from './routes/sse-events.js';
import { expectSseSlotReleased } from './__tests__/server-sse-fixture.js';
import { createAccessAuditSink } from './server/access-audit.js';

describe('GET /session/:id/events (SSE)', () => {
  let handle: RunHandle | undefined;

  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = undefined;
    }
  });

  async function readSseFrames(
    body: ReadableStream<Uint8Array>,
    minFrames: number,
  ): Promise<Array<{ id?: string; event?: string; data?: string }>> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const frames: Array<{ id?: string; event?: string; data?: string }> = [];
    while (frames.length < minFrames) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (!raw || raw.startsWith(':') || raw.startsWith('retry:')) continue;
        const frame: { id?: string; event?: string; data?: string } = {};
        for (const line of raw.split('\n')) {
          if (line.startsWith('id: ')) frame.id = line.slice(4);
          else if (line.startsWith('event: ')) frame.event = line.slice(7);
          else if (line.startsWith('data: ')) frame.data = line.slice(6);
        }
        frames.push(frame);
      }
    }
    await reader.cancel();
    return frames;
  }

  it('streams events from the bridge as SSE frames', async () => {
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          promptId: 'prompt-1',
          data: { foo: 'bar' },
        };
        yield { id: 2, v: 1, type: 'session_update', data: { foo: 'baz' } };
        // No more events; the stream stays open until the caller aborts.
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const frames = await readSseFrames(res.body!, 2);

    expect(frames).toHaveLength(2);
    expect(frames[0]?.id).toBe('1');
    expect(frames[0]?.event).toBe('session_update');
    // `toMatchObject` rather than `toEqual` because the SSE write
    // boundary stamps `_meta.serverTimestamp` (#4175 F4 prereq);
    // a dedicated test below pins that field's shape.
    expect(JSON.parse(frames[0]!.data!)).toMatchObject({
      id: 1,
      v: 1,
      type: 'session_update',
      promptId: 'prompt-1',
      data: { foo: 'bar' },
    });
    expect(frames[1]?.id).toBe('2');
    expect(JSON.parse(frames[1]!.data!)).not.toHaveProperty('promptId');
  });

  it('omits skill bodies from available_commands_update frames (#9234)', async () => {
    // The daemon-side snapshot embeds every skill's full SKILL.md body for
    // ACP clients; the SSE surface must strip it while keeping the command
    // entries and the skill name list.
    const sharedUpdate = {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'help', description: 'Help' },
        { name: 'workflows', description: 'Manage workflows' },
      ],
      _meta: {
        availableSkills: ['bugfix'],
        availableSkillDetails: [
          {
            name: 'bugfix',
            description: 'Fix a bug',
            body: 'x'.repeat(600_000),
            filePath: '/skills/bugfix/SKILL.md',
            level: 'project',
            modelInvocable: true,
          },
        ],
      },
    };
    const bridge = fakeBridge({
      summaryImpl: (sessionId) => ({
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-08-26T00:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      }),
      async *subscribeImpl() {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: { sessionId: 'sess-A', update: sharedUpdate },
        };
        yield {
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'sess-A',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'hi' },
            },
          },
        };
      },
    });
    const app = createServeApp(
      { ...baseOpts, workspace: WS_BOUND },
      undefined,
      {
        bridge,
        workspaceRegistry: createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary-id',
            workspaceCwd: WS_BOUND,
            primary: true,
            trusted: true,
            bridge,
          }),
        ]),
      },
    );

    const res = await request(app)
      .get('/session/sess-A/events')
      .set('Host', `127.0.0.1:${baseOpts.port}`);

    expect(res.status).toBe(200);
    const payloads = res.text
      .split('\n\n')
      .map((raw) => {
        const dataLine = raw
          .split('\n')
          .find((line) => line.startsWith('data: '));
        // Skip non-frame prelude lines such as `retry: 3000`.
        if (!dataLine) return undefined;
        return JSON.parse(dataLine.slice('data: '.length)) as {
          id?: number;
          data?: { update?: Record<string, unknown> };
        };
      })
      .filter(
        (
          payload,
        ): payload is {
          id?: number;
          data?: { update?: Record<string, unknown> };
        } => payload !== undefined,
      );
    expect(payloads).toHaveLength(2);
    // Pin the envelope the reshape must preserve (SSE id line, schema
    // version, session attribution) — review R3-2 mutant M1.
    expect(payloads[0]).toMatchObject({
      id: 1,
      v: 1,
      type: 'session_update',
      data: { sessionId: 'sess-A' },
    });
    const commandsUpdate = payloads[0]!.data!.update!;
    expect(commandsUpdate['sessionUpdate']).toBe('available_commands_update');
    expect(commandsUpdate['availableCommands']).toEqual([
      { name: 'help', description: 'Help' },
      { name: 'workflows', description: 'Manage workflows' },
    ]);
    const meta = commandsUpdate['_meta'] as Record<string, unknown>;
    expect(meta['availableSkills']).toEqual(['bugfix']);
    expect(meta).not.toHaveProperty('availableSkillDetails');
    expect(payloads[1]!.data!.update).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hi' },
    });
    expect(res.text).not.toContain('x'.repeat(64));
    // Bus events are shared with other subscribers (e.g. the /acp pump);
    // the strip must reshape immutably, never mutate the source event.
    expect(sharedUpdate._meta).toHaveProperty('availableSkillDetails');
  });

  it('drops an available_commands_update _meta left empty by skill-detail stripping (#9234)', async () => {
    const bridge = fakeBridge({
      async *subscribeImpl() {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'sess-A',
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [{ name: 'help', description: 'Help' }],
              _meta: {
                availableSkillDetails: [{ name: 'bugfix', body: 'body' }],
              },
            },
          },
        };
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge });

    const res = await request(app)
      .get('/session/sess-A/events')
      .set('Host', `127.0.0.1:${baseOpts.port}`);

    expect(res.status).toBe(200);
    const dataLine = res.text
      .split('\n')
      .find((line) => line.startsWith('data: '));
    expect(dataLine).toBeDefined();
    const payload = JSON.parse(dataLine!.slice('data: '.length)) as {
      data?: { update?: Record<string, unknown> };
    };
    expect(payload.data!.update).not.toHaveProperty('_meta');
  });

  it('redacts workflows from untrusted SSE frames', async () => {
    const sharedUpdate = {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'help', description: 'Help' },
        { name: 'workflows', description: 'Manage workflows' },
      ],
    };
    const bridge = fakeBridge({
      summaryImpl: (sessionId) => ({
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-08-26T00:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      }),
      async *subscribeImpl() {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: { sessionId: 'sess-A', update: sharedUpdate },
        };
      },
    });
    const app = createServeApp(
      { ...baseOpts, workspace: WS_BOUND },
      undefined,
      {
        bridge,
        workspaceRegistry: createWorkspaceRegistry([
          makeWorkspaceRuntimeForTest({
            workspaceId: 'primary-id',
            workspaceCwd: WS_BOUND,
            primary: true,
            trusted: false,
            bridge,
          }),
        ]),
      },
    );

    const res = await request(app)
      .get('/session/sess-A/events')
      .set('Host', `127.0.0.1:${baseOpts.port}`);

    expect(res.status).toBe(200);
    const payload = res.text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map(
        (line) =>
          JSON.parse(line.slice('data: '.length)) as {
            type?: string;
            data?: {
              update?: {
                sessionUpdate?: string;
                availableCommands?: unknown[];
              };
            };
          },
      )
      .find(
        (candidate) =>
          candidate.type === 'session_update' &&
          candidate.data?.update?.sessionUpdate === 'available_commands_update',
      );
    expect(payload).toBeDefined();
    expect(payload!.data!.update!.availableCommands).toEqual([
      { name: 'help', description: 'Help' },
    ]);
    expect(sharedUpdate.availableCommands).toHaveLength(2);
  });

  it('correlates the SSE response, daemon lifecycle log, and request span', async () => {
    const predecessor = '019535d9-3df7-7a61-8f6d-6f37c39c5f19';
    const setAttribute = vi.fn();
    const getSpanSpy = vi.spyOn(trace, 'getSpan').mockReturnValue({
      setAttribute,
      spanContext: () => ({
        traceId: '1'.repeat(32),
        spanId: '2'.repeat(16),
        traceFlags: 1,
      }),
    } as unknown as Span);
    const daemonLog = fakeDaemonLog();
    const bridge = fakeBridge({
      async *subscribeImpl() {
        yield { id: 1, v: 1, type: 'session_update', data: 'done' };
      },
    });
    const beforeActive = getActiveSseCount();
    const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });

    try {
      const res = await request(app)
        .get(
          `/session/sess-A/events?connectReason=prompt_restart&previousStreamId=${predecessor}`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1');

      expect(res.status).toBe(200);
      const streamId = res.headers['x-qwen-sse-stream-id'];
      expect(streamId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(daemonLog.info).toHaveBeenCalledWith(
        'SSE stream opened',
        expect.objectContaining({
          sessionId: 'sess-A',
          clientId: 'client-1',
          streamId,
          connectReason: 'prompt_restart',
          previousStreamId: predecessor,
        }),
      );
      expect(daemonLog.info).toHaveBeenCalledWith(
        'SSE stream closed',
        expect.objectContaining({
          streamId,
          closeReason: 'source_complete',
          eventFramesWriteSettled: 1,
          lastEventIdWritten: 1,
        }),
      );
      expect(
        vi
          .mocked(daemonLog.info)
          .mock.calls.filter(([message]) => message === 'SSE stream closed'),
      ).toHaveLength(1);
      expect(setAttribute).toHaveBeenCalledWith(
        'qwen-code.daemon.sse.stream_id',
        streamId,
      );
      expect(setAttribute).toHaveBeenCalledWith(
        'qwen-code.daemon.sse.close_reason',
        'source_complete',
      );
      expect(setAttribute).toHaveBeenCalledWith(
        'qwen-code.daemon.sse.event_frames_write_settled',
        1,
      );
      expect(setAttribute).toHaveBeenCalledWith(
        'qwen-code.daemon.sse.duration_ms',
        expect.any(Number),
      );
      expect(
        setAttribute.mock.calls.some(([key]) => key === 'duration_ms'),
      ).toBe(false);
      const attributeKeys = setAttribute.mock.calls.map(([key]) => key);
      for (const bareKey of [
        'event_frames_write_settled',
        'last_event_id_written',
        'backpressure_count',
        'max_drain_wait_ms',
        'max_live_publish_to_write_settled_ms',
        'slow_warning_count',
        'event_bus_eviction_reason',
        'terminal_event_type',
        'close_reason',
      ]) {
        expect(attributeKeys).not.toContain(bareKey);
      }
      expect(getActiveSseCount()).toBe(beforeActive);
    } finally {
      getSpanSpy.mockRestore();
    }
  });

  it('does not attach stream identity when the subscription is rejected', async () => {
    const setAttribute = vi.fn();
    const getSpanSpy = vi.spyOn(trace, 'getSpan').mockReturnValue({
      setAttribute,
      spanContext: () => ({
        traceId: '1'.repeat(32),
        spanId: '2'.repeat(16),
        traceFlags: 1,
      }),
    } as unknown as Span);
    const bridge = fakeBridge({
      subscribeImpl: (sessionId) => {
        throw new SessionNotFoundError(sessionId);
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge });

    try {
      const res = await request(app)
        .get('/session/missing/events?connectReason=initial')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(404);
      expect(
        setAttribute.mock.calls.some(
          ([key]) => key === 'qwen-code.daemon.sse.stream_id',
        ),
      ).toBe(false);
    } finally {
      getSpanSpy.mockRestore();
    }
  });

  it('normalizes invalid client-reported diagnostics without rejecting or logging them', async () => {
    const daemonLog = fakeDaemonLog();
    const bridge = fakeBridge({
      async *subscribeImpl() {
        yield { id: 1, v: 1, type: 'session_update', data: 'done' };
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });

    const res = await request(app)
      .get(
        '/session/sess-A/events?connectReason=%0Aforged&previousStreamId=not-a-uuid',
      )
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', 'invalid client id');

    expect(res.status).toBe(200);
    expect(daemonLog.info).toHaveBeenCalledWith(
      'SSE stream opened',
      expect.objectContaining({
        connectReason: 'unknown',
        clientId: undefined,
        previousStreamId: undefined,
      }),
    );
    expect(JSON.stringify(vi.mocked(daemonLog.info).mock.calls)).not.toContain(
      'forged',
    );
    expect(JSON.stringify(vi.mocked(daemonLog.info).mock.calls)).not.toContain(
      'invalid client id',
    );
  });

  it('adds stream identity to EventBus warning and eviction diagnostics', async () => {
    const release = deferred<void>();
    let subscribeOptions: SubscribeOptions | undefined;
    const daemonLog = fakeDaemonLog();
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, opts) {
        subscribeOptions = opts;
        yield { id: 1, v: 1, type: 'session_update', data: 'first' };
        await release.promise;
      },
    });
    const beforeActive = getActiveSseCount();
    const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });
    const responsePromise = request(app)
      .get('/session/sess-%E2%80%A8A/events?connectReason=resume')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .then(
        (response) => response,
        (error: Error) => error,
      );

    await vi.waitFor(() => {
      expect(subscribeOptions?.onSubscriberDiagnostic).toBeTypeOf('function');
      expect(getActiveSseCount()).toBe(beforeActive + 1);
    });
    const opened = vi
      .mocked(daemonLog.info)
      .mock.calls.find(([message]) => message === 'SSE stream opened');
    const streamId = (opened?.[1] as { streamId?: string } | undefined)
      ?.streamId;
    expect(streamId).toBeDefined();

    const warningHandled = subscribeOptions!.onSubscriberDiagnostic?.({
      type: 'slow_client_warning',
      data: {
        queueSize: 12,
        maxQueued: 16,
        lastEventId: 9,
        queuedBytes: 2048,
        maxQueuedBytes: 4096,
        threshold: 'frames',
        triggerEventType: `tool\n\u2028result${'x'.repeat(10_000)}`,
        triggerEventBytes: 512,
      },
    });
    const evictionHandled = subscribeOptions!.onSubscriberDiagnostic?.({
      type: 'client_evicted',
      data: {
        reason: 'queue_bytes_overflow',
        droppedAfter: 10,
        queueSize: 13,
        maxQueued: 16,
        queuedBytes: 4608,
        maxQueuedBytes: 4096,
        eventBytes: 2560,
        triggerEventType: 'tool_result',
        triggerEventBytes: 2560,
      },
    });
    expect(warningHandled).toBe(true);
    expect(evictionHandled).toBe(true);
    expect(daemonLog.warn).toHaveBeenCalledWith(
      'SSE slow client warning',
      expect.objectContaining({
        sessionId: 'sess- A',
        clientId: 'client-1',
        streamId,
        threshold: 'frames',
        triggerEventType: `tool  result${'x'.repeat(116)}`,
        triggerEventBytes: 512,
      }),
    );
    expect(daemonLog.warn).toHaveBeenCalledWith(
      'SSE client evicted',
      expect.objectContaining({
        streamId,
        threshold: 'bytes',
        reason: 'queue_bytes_overflow',
        triggerEventBytes: 2560,
      }),
    );

    release.resolve();
    const res = await responsePromise;
    expect(res).toBeInstanceOf(Error);
    // `res.destroy()` tears the client socket down before the server-side
    // 'close' listener runs, so the active-stream counter settles a tick
    // after the request promise rejects.
    await vi.waitFor(() => {
      expect(getActiveSseCount()).toBe(beforeActive);
    });
  });

  it('starts live lag measurement only after replay_complete settles', async () => {
    const daemonLog = fakeDaemonLog();
    const bridge = fakeBridge({
      async *subscribeImpl() {
        yield {
          id: 2,
          v: 1,
          type: 'session_update',
          data: 'historical',
          _meta: { serverTimestamp: 1 },
        };
        yield {
          v: 1,
          type: 'replay_complete',
          data: {},
          _meta: { serverTimestamp: 1 },
        };
        yield {
          id: 3,
          v: 1,
          type: 'session_update',
          data: 'live',
          _meta: { serverTimestamp: Date.now() },
        };
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });

    const res = await request(app)
      .get('/session/sess-A/events')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Last-Event-ID', '1');

    expect(res.status).toBe(200);
    expect(daemonLog.info).toHaveBeenCalledWith(
      'SSE stream closed',
      expect.objectContaining({
        closeReason: 'source_complete',
        eventFramesWriteSettled: 3,
        lastEventIdWritten: 3,
        maxLivePublishToWriteSettledMs: expect.any(Number),
      }),
    );
    const closed = vi
      .mocked(daemonLog.info)
      .mock.calls.find(([message]) => message === 'SSE stream closed');
    expect(
      (closed?.[1] as { maxLivePublishToWriteSettledMs: number })
        .maxLivePublishToWriteSettledMs,
    ).toBeLessThan(10_000);
  });

  it.each([
    {
      event: {
        v: 1,
        type: 'client_evicted',
        data: { reason: 'queue_bytes_overflow' },
      } satisfies BridgeEvent,
      closeReason: 'event_bus_evicted',
      terminalEventType: 'client_evicted',
    },
    {
      event: {
        v: 1,
        type: 'session_closed',
        data: { reason: 'idle' },
      } satisfies BridgeEvent,
      closeReason: 'session_terminal',
      terminalEventType: 'session_closed',
    },
  ])(
    'uses $closeReason when $terminalEventType ends normally',
    async ({ event, closeReason, terminalEventType }) => {
      const daemonLog = fakeDaemonLog();
      const bridge = fakeBridge({
        async *subscribeImpl() {
          yield event;
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });

      const res = await request(app)
        .get('/session/sess-A/events')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(daemonLog.info).toHaveBeenCalledWith(
        'SSE stream closed',
        expect.objectContaining({ closeReason, terminalEventType }),
      );
    },
  );

  it('records a socket error without letting iterator cleanup overwrite it', async () => {
    const http = await import('node:http');
    type WriteCallback = (error?: Error | null) => void;
    const originalWrite = http.ServerResponse.prototype.write as unknown as (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ) => boolean;
    const writeSpy = vi.spyOn(http.ServerResponse.prototype, 'write');
    let injected = false;
    writeSpy.mockImplementation(function (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ): boolean {
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      if (!injected && text.includes('event: session_update')) {
        injected = true;
        throw new Error('socket reset');
      }
      const wrote =
        typeof encodingOrCb === 'function'
          ? originalWrite.call(this, chunk, encodingOrCb)
          : originalWrite.call(this, chunk, encodingOrCb, cb);
      return wrote;
    });

    try {
      const daemonLog = fakeDaemonLog();
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, opts) {
          yield { id: 1, v: 1, type: 'session_update', data: 'first' };
          if (!opts?.signal?.aborted) {
            await new Promise<void>((resolve) => {
              opts?.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
          }
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });

      const res = await request(app)
        .get('/session/sess-A/events')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(injected).toBe(true);
      expect(daemonLog.info).toHaveBeenCalledWith(
        'SSE stream closed',
        expect.objectContaining({ closeReason: 'socket_error' }),
      );
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('records iterator errors without changing the terminal SSE frame contract', async () => {
    const daemonLog = fakeDaemonLog();
    const bridge = fakeBridge({
      async *subscribeImpl() {
        yield { id: 1, v: 1, type: 'session_update', data: 'first' };
        throw new Error('iterator failed');
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });

    const res = await request(app)
      .get('/session/sess-A/events')
      .set('Host', `127.0.0.1:${baseOpts.port}`);

    expect(res.status).toBe(200);
    expect(res.text).toContain('event: stream_error');
    expect(daemonLog.info).toHaveBeenCalledWith(
      'SSE stream closed',
      expect.objectContaining({
        closeReason: 'iterator_error',
        eventFramesWriteSettled: 2,
      }),
    );
  });

  it('does not let a terminal candidate hide a later iterator error', async () => {
    const daemonLog = fakeDaemonLog();
    const bridge = fakeBridge({
      async *subscribeImpl() {
        yield {
          v: 1,
          type: 'session_closed',
          data: { reason: 'idle' },
        };
        throw new Error('iterator failed after terminal event');
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });

    const res = await request(app)
      .get('/session/sess-A/events')
      .set('Host', `127.0.0.1:${baseOpts.port}`);

    expect(res.status).toBe(200);
    expect(daemonLog.info).toHaveBeenCalledWith(
      'SSE stream closed',
      expect.objectContaining({
        closeReason: 'iterator_error',
        terminalEventType: 'session_closed',
      }),
    );
  });

  it('records an unfinished drain when writer idle eviction closes the stream', async () => {
    const http = await import('node:http');
    type WriteCallback = (error?: Error | null) => void;
    const originalWrite = http.ServerResponse.prototype.write as unknown as (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ) => boolean;
    const writeSpy = vi.spyOn(http.ServerResponse.prototype, 'write');
    let forcedBackpressure = false;
    writeSpy.mockImplementation(function (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ): boolean {
      const wrote =
        typeof encodingOrCb === 'function'
          ? originalWrite.call(this, chunk, encodingOrCb)
          : originalWrite.call(this, chunk, encodingOrCb, cb);
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      if (!forcedBackpressure && text.includes('event: session_update')) {
        forcedBackpressure = true;
        return false;
      }
      return wrote;
    });

    try {
      const beforeActive = getActiveSseCount();
      const daemonLog = fakeDaemonLog();
      const bridge = fakeBridge({
        async *subscribeImpl() {
          yield { id: 1, v: 1, type: 'session_update', data: 'first' };
          await new Promise(() => {});
        },
      });
      const accessAudit = createAccessAuditSink('private/daemon.log', {
        maxPendingBytes: 0,
      });
      const app = createServeApp(
        { ...baseOpts, writerIdleTimeoutMs: 200 },
        undefined,
        { bridge, daemonLog, accessAudit },
      );

      const res = await request(app)
        .get('/session/sess-A/events')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(forcedBackpressure).toBe(true);
      expect(daemonLog.info).toHaveBeenCalledWith(
        'SSE stream closed',
        expect.objectContaining({
          closeReason: 'writer_idle_timeout',
          backpressureCount: 1,
          eventFramesWriteSettled: 1,
          maxDrainWaitMs: expect.any(Number),
        }),
      );
      const closed = vi
        .mocked(daemonLog.info)
        .mock.calls.find(([message]) => message === 'SSE stream closed');
      expect(
        (closed?.[1] as { maxDrainWaitMs: number }).maxDrainWaitMs,
      ).toBeGreaterThan(0);
      await vi.waitFor(() =>
        expect(accessAudit.recent()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              transport: 'sse',
              outcome: 'closed',
              closeReason: 'writer_idle_timeout',
            }),
          ]),
        ),
      );
      // The eviction must also free the shared occupancy slot
      // (issue #17554 follow-up 4).
      await expectSseSlotReleased(beforeActive);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('streams virtual subagent events without subscribing to the parent session', async () => {
    const bridge = fakeBridge({
      summaryImpl: (sessionId) => ({
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      }),
      subscribeImpl: () => {
        throw new Error('parent bridge must not be subscribed');
      },
    });
    const subscribeSpy = vi
      .spyOn(VirtualSubagentSessions.prototype, 'subscribe')
      .mockResolvedValue(
        (async function* () {
          yield {
            id: 1,
            v: 1,
            type: 'session_update',
            data: { source: 'subagent' },
          } satisfies BridgeEvent;
          await new Promise(() => {});
        })(),
      );
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const sessionId = createVirtualSubagentSessionId('parent-1', 'agent-1');

    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/session/${sessionId}/events?maxQueued=32`,
        { headers: { 'Last-Event-ID': '7' } },
      );
      expect(res.status).toBe(200);

      const frames = await readSseFrames(res.body!, 1);

      expect(JSON.parse(frames[0]!.data!)).toMatchObject({
        id: 1,
        data: { source: 'subagent' },
      });
      expect(subscribeSpy).toHaveBeenCalledTimes(1);
      expect(subscribeSpy.mock.calls[0]?.[1]).toBe(sessionId);
      expect(subscribeSpy.mock.calls[0]?.[2]).toMatchObject({
        lastEventId: 7,
        maxQueued: 32,
        onSubscriberDiagnostic: expect.any(Function),
      });
    } finally {
      subscribeSpy.mockRestore();
    }
  });

  it('does not look up the bus epoch for virtual subagent SSE streams', async () => {
    // Virtual subagent sessions ride their own bus and their compound ids
    // (parent::agent) are not in the bridge's byId map, so a direct
    // getSessionEventEpoch lookup throws SessionNotFoundError. The route
    // must skip the epoch lookup for the virtual path entirely; letting it
    // throw aborts the subscription and breaks the subagent event stream.
    const epochLookups: string[] = [];
    const bridge = fakeBridge({
      summaryImpl: (sessionId) => ({
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      }),
      getSessionEventEpochImpl: (sessionId) => {
        epochLookups.push(sessionId);
        throw new Error(`Session not found: ${sessionId}`);
      },
    });
    const subscribeSpy = vi
      .spyOn(VirtualSubagentSessions.prototype, 'subscribe')
      .mockResolvedValue(
        (async function* () {
          yield {
            id: 1,
            v: 1,
            type: 'session_update',
            data: { source: 'subagent' },
          } satisfies BridgeEvent;
          await new Promise(() => {});
        })(),
      );
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const sessionId = createVirtualSubagentSessionId('parent-1', 'agent-1');

    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/session/${sessionId}/events`,
      );
      expect(res.status).toBe(200);
      const frames = await readSseFrames(res.body!, 1);
      expect(JSON.parse(frames[0]!.data!)).toMatchObject({
        id: 1,
        data: { source: 'subagent' },
      });
      // The epoch lookup must be skipped for the virtual path — before the
      // fix this throw aborted the subscription into an error response.
      expect(epochLookups).not.toContain(sessionId);
    } finally {
      subscribeSpy.mockRestore();
    }
  });

  it('stamps _meta.serverTimestamp on every SSE frame (#4175 F4 prereq, chiga0 #19 P0)', async () => {
    // The daemon stamps `_meta.serverTimestamp` so multi-client UIs
    // use the server clock for transcript ordering / "X minutes ago"
    // instead of each client's drifting local clock. The chiga0 SDK
    // PR #4353 reads this via a 3-
    // location probe (`event.serverTimestamp` / `event._meta.
    // serverTimestamp` / `event.data._meta.serverTimestamp`); we
    // pick `_meta.serverTimestamp` (Anthropic convention) so the
    // top-level event type stays unpolluted.
    const before = Date.now();
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: { foo: 'bar' },
        };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    const frames = await readSseFrames(res.body!, 1);
    const after = Date.now();

    const parsed = JSON.parse(frames[0]!.data!);
    expect(parsed._meta).toBeDefined();
    expect(typeof parsed._meta.serverTimestamp).toBe('number');
    // Server clock at stamp time must fall within the test's
    // before/after wall-clock window.
    expect(parsed._meta.serverTimestamp).toBeGreaterThanOrEqual(before);
    expect(parsed._meta.serverTimestamp).toBeLessThanOrEqual(after);
  });

  it('preserves pre-existing _meta keys when stamping serverTimestamp', async () => {
    // ToolCallEmitter (and other emitters) attach `_meta.toolName` etc.
    // The SSE boundary stamp must MERGE (not overwrite) so downstream
    // consumers keep both fields. `BridgeEvent` doesn't type `_meta`
    // explicitly (it's a wire-only escape hatch) so we cast the yield.
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: { sessionUpdate: 'tool_call', toolCallId: 't1' },
          // Pre-existing _meta on the event (mimics ToolCallEmitter).
          _meta: { toolName: 'Read', timestamp: 1234567890 },
        } as unknown as { id: 1; v: 1; type: 'session_update'; data: unknown };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    const frames = await readSseFrames(res.body!, 1);

    const parsed = JSON.parse(frames[0]!.data!);
    // Both the pre-existing _meta keys AND serverTimestamp must survive.
    expect(parsed._meta.toolName).toBe('Read');
    expect(parsed._meta.timestamp).toBe(1234567890);
    expect(typeof parsed._meta.serverTimestamp).toBe('number');
  });

  it('preserves pre-existing _meta.serverTimestamp on SSE frames', async () => {
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: { foo: 'bar' },
          _meta: { serverTimestamp: 1234567890 },
        };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    const frames = await readSseFrames(res.body!, 1);

    const parsed = JSON.parse(frames[0]!.data!);
    expect(parsed._meta.serverTimestamp).toBe(1234567890);
  });

  it('forwards Last-Event-ID to the bridge', async () => {
    const seen: number[] = [];
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, opts) {
        seen.push(opts?.lastEventId ?? -1);
        yield { id: 42, v: 1, type: 'session_update', data: 'replay' };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`, {
      headers: { 'Last-Event-ID': '17' },
    });
    const frames = await readSseFrames(res.body!, 1);

    expect(seen).toEqual([17]);
    expect(frames[0]?.id).toBe('42');
  });

  it('forwards a valid X-Qwen-Event-Epoch header to the bridge as the epoch option', async () => {
    const seen: Array<string | undefined> = [];
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, opts) {
        seen.push(opts?.epoch);
        yield { id: 1, v: 1, type: 'session_update', data: 'x' };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`, {
      headers: {
        'Last-Event-ID': '17',
        'X-Qwen-Event-Epoch': 'epoch-abc',
      },
    });
    await readSseFrames(res.body!, 1);
    expect(seen).toEqual(['epoch-abc']);
  });

  it('degrades an invalid X-Qwen-Event-Epoch header to "not provided"', async () => {
    // Invalid tokens must NOT abort the subscription — the bus just falls
    // back to the numeric stale-cursor heuristic.
    const seen: Array<string | undefined> = [];
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, opts) {
        seen.push(opts?.epoch);
        yield { id: 1, v: 1, type: 'session_update', data: 'x' };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`, {
      headers: {
        'Last-Event-ID': '17',
        'X-Qwen-Event-Epoch': 'not a valid token!',
      },
    });
    await readSseFrames(res.body!, 1);
    expect(seen).toEqual([undefined]);
  });

  it('advertises the bus epoch on the SSE response headers (even without a cursor)', async () => {
    const bridge = fakeBridge({
      getSessionEventEpochImpl: () => 'epoch-xyz',
      async *subscribeImpl(_sessionId, _opts) {
        yield { id: 1, v: 1, type: 'session_update', data: 'x' };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.headers.get('x-qwen-event-epoch')).toBe('epoch-xyz');
    await readSseFrames(res.body!, 1);
  });

  it('forwards ?maxQueued=N to the bridge when in [16, 2048]', async () => {
    const seen: Array<number | undefined> = [];
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, opts) {
        seen.push(opts?.maxQueued);
        yield { id: 1, v: 1, type: 'session_update', data: 'x' };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(
      `http://127.0.0.1:${port}/session/sess-A/events?maxQueued=512`,
    );
    await readSseFrames(res.body!, 1);
    expect(seen).toEqual([512]);
  });

  it('omits maxQueued from the bridge call when the query param is absent', async () => {
    const seen: Array<number | undefined> = [];
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, opts) {
        seen.push(opts?.maxQueued);
        yield { id: 1, v: 1, type: 'session_update', data: 'x' };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    await readSseFrames(res.body!, 1);
    // Empty param ≡ missing — bridge sees `undefined` so the bus
    // applies its default cap (256).
    expect(seen).toEqual([undefined]);
  });

  it('400s a present-but-empty ?maxQueued= before opening the SSE stream', async () => {
    // `?maxQueued=` (typed explicitly without a value) is malformed
    // and must fail-CLOSED, not silently fall back to the default
    // queue cap. Symmetric to non-decimal / out-of-range rejection.
    const bridge = fakeBridge({
      subscribeImpl: () => {
        throw new Error('bridge must not be touched');
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(
      `http://127.0.0.1:${port}/session/sess-A/events?maxQueued=`,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_max_queued' });
  });

  it('400s a non-decimal ?maxQueued before opening the SSE stream', async () => {
    const bridge = fakeBridge({
      subscribeImpl: () => {
        throw new Error('bridge must not be touched');
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(
      `http://127.0.0.1:${port}/session/sess-A/events?maxQueued=abc`,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_max_queued' });
  });

  it('400s an out-of-range ?maxQueued before opening the SSE stream', async () => {
    const bridge = fakeBridge({
      subscribeImpl: () => {
        throw new Error('bridge must not be touched');
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    for (const bad of ['0', '15', '2049', '9999']) {
      const res = await fetch(
        `http://127.0.0.1:${port}/session/sess-A/events?maxQueued=${bad}`,
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_max_queued' });
    }
  });

  it('returns 404 when the bridge reports unknown session', async () => {
    const bridge = fakeBridge({
      subscribeImpl: (sessionId) => {
        throw new SessionNotFoundError(sessionId);
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/missing/events`);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.sessionId).toBe('missing');
  });

  it('aborts the bridge subscription when the client disconnects', async () => {
    const aborted = { value: false };
    const daemonLog = fakeDaemonLog();
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, opts) {
        opts?.signal?.addEventListener(
          'abort',
          () => {
            aborted.value = true;
          },
          { once: true },
        );
        yield { id: 1, v: 1, type: 'session_update', data: 'first' };
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    let port = baseOpts.port;
    const app = createServeApp(baseOpts, () => port, { bridge, daemonLog });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    port = (server.address() as { port: number }).port;

    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/session/sess-A/events`,
        { headers: { Host: `127.0.0.1:${port}` } },
      );
      expect(res.status).toBe(200);
      const frames = await readSseFrames(res.body!, 1);
      expect(frames).toHaveLength(1);
      // readSseFrames calls reader.cancel() once the requested frame count is
      // reached, which severs the underlying connection — the daemon's
      // `req.on('close')` handler then aborts the bridge subscription.
      await vi.waitFor(() => {
        expect(aborted.value).toBe(true);
        expect(daemonLog.info).toHaveBeenCalledWith(
          'SSE stream closed',
          expect.objectContaining({ closeReason: 'client_disconnect' }),
        );
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('emits a stream_error frame when the bridge iterator throws mid-stream', async () => {
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield { id: 1, v: 1, type: 'session_update', data: 'first' };
        throw new Error('agent died');
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    const frames = await readSseFrames(res.body!, 2);
    expect(frames).toHaveLength(2);
    expect(frames[0]?.event).toBe('session_update');
    expect(frames[0]?.id).toBe('1');
    expect(frames[1]?.event).toBe('stream_error');
    // The terminal `stream_error` frame deliberately has no `id:` line so
    // it doesn't pollute the per-session monotonic sequence used for
    // Last-Event-ID resume.
    expect(frames[1]?.id).toBeUndefined();
    // `Error('agent died')` isn't classified by `mapDomainErrorToErrorKind`
    // (no Bridge*Error class, no errno code, no special name), so no
    // `errorKind` is stamped — only `error`. The next test covers the
    // classified-error path.
    expect(JSON.parse(frames[1]!.data!).data).toEqual({ error: 'agent died' });
  });

  it('stamps errorKind on stream_error when the thrown error is classified (#4175 F4 prereq, chiga0 #19 P0)', async () => {
    // BridgeTimeoutError → `init_timeout` per mapDomainErrorToErrorKind.
    // UI consumers can render "retry" on init_timeout vs "show stack
    // trace" on unknown errors, without regex-matching the message
    // string.
    const { BridgeTimeoutError } = await import('@qwen-code/acp-bridge');
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield { id: 1, v: 1, type: 'session_update', data: 'first' };
        // `BridgeTimeoutError(label, timeoutMs)` — 2 positional args
        // (wenshao #4360 review). The resulting message is
        // `"AcpSessionBridge initialize timed out after 5000ms"` which
        // satisfies the `.toContain('timed out')` assertion below.
        throw new BridgeTimeoutError('initialize', 5000);
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    const frames = await readSseFrames(res.body!, 2);
    expect(frames[1]?.event).toBe('stream_error');
    const parsed = JSON.parse(frames[1]!.data!);
    expect(parsed.data.errorKind).toBe('init_timeout');
    expect(parsed.data.error).toContain('timed out');
  });

  it('writes a daemon-side stderr log on SSE ring eviction (#4360 wenshao observability fold-in)', async () => {
    // The SSE write loop detects `state_resync_required` frames and
    // emits a stderr breadcrumb so operators can grep daemon logs for
    // ring-eviction events. Test covers:
    //   - the `writeStderrLine` actually fires
    //   - the `gap` arithmetic (earliestAvailableId - lastDeliveredId - 1)
    //   - all four data fields (lastEventId / earliestInRing / gap / reason)
    //   - the sessionId is included
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield {
            v: 1,
            type: 'state_resync_required',
            data: {
              reason: 'ring_evicted',
              lastDeliveredId: 5,
              earliestAvailableId: 12,
            },
          };
          await new Promise(() => {});
        },
      });
      handle = await runQwenServe(
        { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
      await readSseFrames(res.body!, 1);

      const stderrLines = stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((s) => s.includes('SSE ring eviction detected'));
      expect(stderrLines.length).toBeGreaterThanOrEqual(1);
      const line = stderrLines[0]!;
      expect(line).toContain('sessionId=sess-A');
      expect(line).toContain('lastEventId=5');
      expect(line).toContain('earliestInRing=12');
      // gap = 12 - 5 - 1 = 6 events
      expect(line).toContain('gap=6');
      expect(line).toContain('reason=ring_evicted');
      expect(line).toContain('loadSession');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('logs a bounded unknown reason when state_resync_required data is partial', async () => {
    // Defensive: malformed future/partial data must not crash the diagnostic
    // path or inject undefined numeric values into the structured daemon log.
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield {
            v: 1,
            type: 'state_resync_required',
            // Intentionally missing all numeric fields + reason —
            // exercises every `?? '?'` branch.
            data: {} as unknown as {
              reason: string;
              lastDeliveredId: number;
              earliestAvailableId: number;
            },
          };
          await new Promise(() => {});
        },
      });
      handle = await runQwenServe(
        { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;
      await fetch(`http://127.0.0.1:${port}/session/sess-A/events`).then((r) =>
        readSseFrames(r.body!, 1),
      );

      const stderrLines = stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((s) => s.includes('SSE ring eviction detected'));
      expect(stderrLines.length).toBeGreaterThanOrEqual(1);
      const line = stderrLines[0]!;
      expect(line).toContain('sessionId=sess-A');
      expect(line).toContain('reason=unknown');
      expect(line).toContain('streamId=');
      expect(line).not.toContain('lastEventId=');
      expect(line).not.toContain('earliestInRing=');
      expect(line).not.toContain('gap=');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('writes a daemon-side stderr log on bridge iterator error (#4360 wenshao observability fold-in)', async () => {
    // The bridge-iterator-catch block in the SSE handler now emits a
    // `writeStderrLine` BEFORE sending the `stream_error` SSE frame so
    // operators can distinguish "subprocess OOM-killed" from "protocol
    // bug" via `grep "bridge iterator error"`. Test covers:
    //   - the log fires with the error message
    //   - the sessionId is included
    //   - NO `[errorKind]` suffix for unclassified errors (plain Error)
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield { id: 1, v: 1, type: 'session_update', data: 'first' };
          throw new Error('agent died');
        },
      });
      handle = await runQwenServe(
        { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;
      await fetch(`http://127.0.0.1:${port}/session/sess-A/events`).then((r) =>
        readSseFrames(r.body!, 2),
      );

      const stderrLines = stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((s) => s.includes('bridge iterator error'));
      expect(stderrLines.length).toBeGreaterThanOrEqual(1);
      const line = stderrLines[0]!;
      expect(line).toContain('session sess-A');
      expect(line).toContain('agent died');
      // Plain Error → mapDomainErrorToErrorKind returns undefined →
      // suffix branch must NOT add `[...]`.
      expect(line).not.toMatch(/\[.*?\]/);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('includes [errorKind] suffix in bridge iterator error log when classified (#4360 wenshao observability fold-in)', async () => {
    // BridgeTimeoutError → classified as `init_timeout`. The log line
    // must include `[init_timeout]` so operators can `grep '\[init_'`
    // for that specific failure class.
    const { BridgeTimeoutError } = await import('@qwen-code/acp-bridge');
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield { id: 1, v: 1, type: 'session_update', data: 'first' };
          throw new BridgeTimeoutError('initialize', 5000);
        },
      });
      handle = await runQwenServe(
        { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;
      await fetch(`http://127.0.0.1:${port}/session/sess-A/events`).then((r) =>
        readSseFrames(r.body!, 2),
      );

      const stderrLines = stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((s) => s.includes('bridge iterator error'));
      expect(stderrLines.length).toBeGreaterThanOrEqual(1);
      const line = stderrLines[0]!;
      expect(line).toContain('session sess-A');
      expect(line).toContain('timed out');
      expect(line).toContain('[init_timeout]');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('forwards numeric Last-Event-ID even when supplied as a string', async () => {
    let seen: number | undefined;
    const bridge = fakeBridge({
      subscribeImpl: (_sessionId, opts) => {
        seen = opts?.lastEventId;
        // Empty stream — close immediately so the test doesn't hang.
        return (async function* () {
          /* no events */
        })();
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`, {
      headers: { 'Last-Event-ID': '17' },
    });
    // Drain the empty response so the connection closes.
    await res.body?.cancel();
    expect(seen).toBe(17);
  });

  it('drops malformed Last-Event-ID values (non-numeric, negative)', async () => {
    const seen: Array<number | undefined> = [];
    const bridge = fakeBridge({
      subscribeImpl: (_sessionId, opts) => {
        seen.push(opts?.lastEventId);
        return (async function* () {
          /* no events */
        })();
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    for (const value of ['abc', '-1', '1.5e10z']) {
      const res = await fetch(
        `http://127.0.0.1:${port}/session/sess-A/events`,
        { headers: { 'Last-Event-ID': value } },
      );
      await res.body?.cancel();
    }
    // None of these should pass through as a parsed lastEventId.
    expect(seen).toEqual([undefined, undefined, undefined]);
  });
});
