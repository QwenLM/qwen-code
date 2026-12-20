/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment node

import { afterEach, describe, it, expect, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import { createVoiceWsConnectionHandler, encodeWav } from './voice-ws.js';
import { WorkspaceVoiceCoordinator } from './workspace-voice-coordinator.js';
import type { DaemonVoiceContext } from './resolve-voice-config.js';
import type {
  VoiceStreamCallbacks,
  VoiceStreamSession,
} from '@qwen-code/serve/support/ui/voice/voice-stream-session.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

// The daemon defaults (defaultOpenStream/defaultTranscribe) pass the resolved
// config into resolveVoiceBaseUrlNetworkAllowed; the default-wiring tests below
// drive them without injected openStream/transcribe, so the upstream `ws`
// module is swapped for a dial-recording fake to keep the tests offline.
const { FakeUpstreamSocket, dnsLookupPromiseMock } = vi.hoisted(() => {
  class FakeUpstreamSocket {
    static instances: FakeUpstreamSocket[] = [];
    readonly OPEN = 1;
    readyState = this.OPEN;
    readonly url: string;
    readonly options:
      | {
          headers?: Record<string, string>;
          lookup?: (
            hostname: string,
            options: unknown,
            cb: (err: Error | null, address: unknown, family?: number) => void,
          ) => void;
        }
      | undefined;
    readonly sent: Array<string | Uint8Array> = [];
    private readonly handlers = new Map<
      string,
      Array<(...args: unknown[]) => void>
    >();

    constructor(
      url: string,
      options?: {
        headers?: Record<string, string>;
        lookup?: (
          hostname: string,
          options: unknown,
          cb: (err: Error | null, address: unknown, family?: number) => void,
        ) => void;
      },
    ) {
      this.url = url;
      this.options = options;
      FakeUpstreamSocket.instances.push(this);
    }

    send(data: string | Uint8Array): void {
      this.sent.push(data);
    }

    close(): void {
      this.readyState = 3;
    }

    on(event: string, cb: (...args: unknown[]) => void): void {
      const list = this.handlers.get(event) ?? [];
      list.push(cb);
      this.handlers.set(event, list);
    }

    emit(event: string, ...args: unknown[]): void {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(...args);
      }
    }
  }
  return { FakeUpstreamSocket, dnsLookupPromiseMock: vi.fn() };
});

vi.mock('ws', () => ({ default: FakeUpstreamSocket }));
vi.mock('node:dns/promises', () => ({ lookup: dnsLookupPromiseMock }));

/** Minimal stand-in for a `ws` WebSocket the handler attaches to. */
class FakeWs {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Array<string | 'binary'> = [];
  closeCode: number | undefined;
  closeReason: string | undefined;
  private handlers: Record<string, Array<(...args: unknown[]) => void>> = {};

  constructor(private readonly emitCloseOnClose = true) {}

  on(event: string, cb: (...args: unknown[]) => void): this {
    (this.handlers[event] ??= []).push(cb);
    return this;
  }
  send(data: string | Uint8Array): void {
    this.sent.push(typeof data === 'string' ? data : 'binary');
  }
  close(code?: number, reason?: string): void {
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = 3;
    if (this.emitCloseOnClose) this.emit('close');
  }
  emit(event: string, ...args: unknown[]): void {
    (this.handlers[event] ?? []).forEach((cb) => cb(...args));
  }

  // ── test drivers ──
  text(obj: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(obj)), false);
  }
  binary(bytes: number[]): void {
    this.emit('message', Buffer.from(bytes), true);
  }
  binaryBuffer(buffer: Buffer): void {
    this.emit('message', buffer, true);
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent
      .filter((s): s is string => s !== 'binary')
      .map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function streamingCtx(): DaemonVoiceContext {
  return {
    settings: {} as DaemonVoiceContext['settings'],
    models: { getAllConfiguredModels: () => [] },
    voiceModel: 'paraformer-realtime-v2',
    streaming: true,
  };
}

function batchCtx(): DaemonVoiceContext {
  return {
    settings: {} as DaemonVoiceContext['settings'],
    models: { getAllConfiguredModels: () => [] },
    voiceModel: 'qwen3-asr-flash',
    streaming: false,
  };
}

describe('createVoiceWsConnectionHandler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('streams audio to the upstream session and returns the final transcript', async () => {
    const pushed: Uint8Array[] = [];
    let onInterim: ((t: string) => void) | undefined;
    const session: VoiceStreamSession = {
      pushAudio: (pcm) => pushed.push(pcm),
      finish: vi.fn(async () => 'hello world'),
      abort: vi.fn(),
    };
    const openStream = vi.fn(async (_ctx, callbacks) => {
      onInterim = callbacks.onInterim;
      return session;
    });
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    expect(openStream).toHaveBeenCalledOnce();
    expect(ws.frames()[0]).toMatchObject({ type: 'ready', streaming: true });

    ws.binary([1, 2, 3, 4]);
    await tick();
    expect(pushed).toHaveLength(1);

    onInterim?.('hel');
    expect(
      ws.frames().some((f) => f['type'] === 'interim' && f['text'] === 'hel'),
    ).toBe(true);

    ws.text({ type: 'stop' });
    await tick();
    expect(session.finish).toHaveBeenCalledOnce();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'final',
      text: 'hello world',
    });
    expect(ws.closeCode).toBe(1000);
  });

  it('lazily starts on the first audio frame', async () => {
    const loadContext = vi.fn(() => streamingCtx());
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => ''),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext,
      openStream: async () => session,
    });
    handler(ws as never, {} as never);

    ws.binary([9, 9]);
    await tick();
    expect(loadContext).toHaveBeenCalledOnce();
    expect(session.pushAudio).toHaveBeenCalledOnce();
  });

  it('buffers audio and batch-transcribes non-streaming models on stop', async () => {
    const transcribe = vi.fn(
      async (_ctx, pcm: Uint8Array) => `batched:${pcm.byteLength}`,
    );
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => batchCtx(),
      transcribe,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.binary([1, 2, 3]);
    ws.binary([4, 5]);
    await tick();
    ws.text({ type: 'stop' });
    await tick();

    expect(transcribe).toHaveBeenCalledOnce();
    // The two 3- and 2-byte frames concatenate to 5 bytes.
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'final',
      text: 'batched:5',
    });
  });

  it('adds streamed segment usage to the session named by stop', async () => {
    let callbacks: VoiceStreamCallbacks | undefined;
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => {
        callbacks?.onUsage?.(
          {
            inputTokens: 44,
            outputTokens: 16,
            cachedTokens: 0,
            totalTokens: 60,
          },
          'qwen3-asr-flash-realtime',
        );
        callbacks?.onUsage?.(
          { inputTokens: 6, outputTokens: 4, cachedTokens: 1, totalTokens: 10 },
          'qwen3-asr-flash-realtime',
        );
        return 'hello';
      }),
      abort: vi.fn(),
    };
    const recordUsage = vi.fn(async () => undefined);
    const ws = new FakeWs();
    createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async (_ctx, streamCallbacks) => {
        callbacks = streamCallbacks;
        return session;
      },
      recordUsage,
    })(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.text({ type: 'stop', sessionId: 'session-1' });
    await tick();

    expect(ws.frames().at(-1)).toMatchObject({ type: 'final', text: 'hello' });
    expect(recordUsage).toHaveBeenCalledWith('session-1', {
      model: 'qwen3-asr-flash-realtime',
      source: 'voice',
      inputTokens: 50,
      outputTokens: 20,
      cachedTokens: 1,
      totalTokens: 70,
      durationMs: expect.any(Number),
    });
  });

  it('records batch usage and skips a stop without a session', async () => {
    const usage = {
      inputTokens: 60,
      outputTokens: 16,
      cachedTokens: 0,
      totalTokens: 76,
    };
    const transcribe = vi.fn(
      async (
        _ctx: DaemonVoiceContext,
        _pcm: Uint8Array,
        _signal?: AbortSignal,
        onUsage?: (value: typeof usage, model: string) => void,
      ) => {
        onUsage?.(usage, 'qwen3-asr-flash');
        return 'text';
      },
    );
    const recordUsage = vi.fn(async () => {
      throw new Error('session gone');
    });
    const run = async (stop: Record<string, unknown>) => {
      const ws = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => batchCtx(),
        transcribe,
        recordUsage,
      })(ws as never, {} as never);
      ws.text({ type: 'start' });
      await tick();
      ws.binary([1, 2]);
      await tick();
      ws.text(stop);
      await tick();
      return ws;
    };

    await run({ type: 'stop' });
    await run({ type: 'stop', sessionId: 42 });
    expect(recordUsage).not.toHaveBeenCalled();

    const ws = await run({ type: 'stop', sessionId: 'session-2' });
    expect(ws.frames().at(-1)).toMatchObject({ type: 'final', text: 'text' });
    expect(recordUsage).toHaveBeenCalledWith(
      'session-2',
      expect.objectContaining({ model: 'qwen3-asr-flash', ...usage }),
    );
  });

  it('reports no-model voice config errors to the client', async () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => {
        throw new Error('No voice model is configured for this workspace.');
      },
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'No voice model is configured for this workspace.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  it('keeps unexpected voice config errors generic', async () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => {
        throw new Error('DASHSCOPE_API_KEY from /private/config is invalid');
      },
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Voice transcription failed. Please try again.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  it('preserves the sign-in action after subscription logout', async () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => {
        throw new SubscriptionOAuthError('session_changed', 401);
      },
    });
    handler(ws as never, {} as never);
    ws.text({ type: 'start' });
    await tick();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE,
    });
    expect(ws.closeCode).toBe(1011);
  });

  it('reports a generic error frame when streaming finalization fails', async () => {
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => {
        throw new Error('upstream private endpoint failed');
      }),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => session,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.text({ type: 'stop' });
    await tick();

    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Voice transcription failed. Please try again.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  it('aborts the upstream session on abort', async () => {
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => ''),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => session,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.text({ type: 'abort' });
    await tick();
    expect(session.abort).toHaveBeenCalledOnce();
    expect(ws.closeCode).toBe(1000);
  });

  it('lets abort preempt a pending streaming start', async () => {
    const sessionReady = deferred<VoiceStreamSession>();
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => ''),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => sessionReady.promise,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.text({ type: 'abort' });
    await tick();
    sessionReady.resolve(session);
    await tick();

    expect(ws.closeCode).toBe(1000);
    expect(session.abort).toHaveBeenCalledOnce();
  });

  it('does not finalize after abort closes a pending streaming start', async () => {
    const sessionReady = deferred<VoiceStreamSession>();
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => 'late final'),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => sessionReady.promise,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'stop' });
    await tick();
    ws.text({ type: 'abort' });
    await tick();
    sessionReady.resolve(session);
    await tick();

    expect(session.abort).toHaveBeenCalledOnce();
    expect(session.finish).not.toHaveBeenCalled();
    expect(ws.frames().some((frame) => frame['type'] === 'final')).toBe(false);
  });

  it('aborts a streaming session that resolves after the socket closed', async () => {
    const sessionReady = deferred<VoiceStreamSession>();
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => ''),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => sessionReady.promise,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.close();
    sessionReady.resolve(session);
    await tick();

    expect(session.abort).toHaveBeenCalledOnce();
  });

  it('aborts an in-flight upstream open and releases the lease on disconnect', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const runtime = { workspaceId: 'secondary' } as WorkspaceRuntime;
    let openSignal: AbortSignal | undefined;
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      acquireVoiceLease: () => coordinator.acquire(runtime),
      openStream: async (_ctx, _callbacks, abortSignal) => {
        openSignal = abortSignal;
        return await new Promise<VoiceStreamSession>((_resolve, reject) => {
          abortSignal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          );
        });
      },
    });
    handler(ws as never, {} as never);
    ws.text({ type: 'start' });
    await tick();
    expect(coordinator.getWorkspaceActivity(runtime)).toBe(1);

    ws.close();
    await tick();
    await tick();

    expect(openSignal?.aborted).toBe(true);
    expect(coordinator.getWorkspaceActivity(runtime)).toBe(0);
  });

  it('aborts the streaming session if finalization times out', async () => {
    vi.useFakeTimers();
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(() => new Promise<string>(() => {})),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => session,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await vi.runAllTicks();
    ws.text({ type: 'stop' });
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(6 * 60_000);

    expect(session.abort).toHaveBeenCalledOnce();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Voice session exceeded the time limit.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  it('fails oversized batch audio before buffering it', async () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => batchCtx(),
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.binaryBuffer(Buffer.alloc(10 * 1024 * 1024 + 1));
    await tick();

    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Recording is too long for transcription (max ~5 minutes).',
    });
    expect(ws.closeCode).toBe(1011);
  });

  it('rejects queued audio while streaming start is pending', async () => {
    const sessionReady = deferred<VoiceStreamSession>();
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => sessionReady.promise,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.binaryBuffer(Buffer.alloc(20 * 1024 * 1024 + 1));
    await tick();

    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Queued voice audio exceeded the memory limit.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  it('fails and cleans up when the hard timer fires', async () => {
    vi.useFakeTimers();
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => ''),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => session,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(6 * 60_000);

    expect(session.abort).toHaveBeenCalledOnce();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Voice session exceeded the time limit.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  it('frees a voice slot when a failed socket ignores close', async () => {
    vi.useFakeTimers();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => ({
        pushAudio: vi.fn(),
        finish: vi.fn(async () => ''),
        abort: vi.fn(),
      }),
    });
    const open = Array.from({ length: 8 }, () => new FakeWs(false));
    for (const ws of open) handler(ws as never, {} as never);

    await vi.advanceTimersByTimeAsync(6 * 60_000);

    const next = new FakeWs();
    handler(next as never, {} as never);
    expect(next.closeCode).not.toBe(1013);
  });

  it('rejects connections past the concurrency cap and frees slots on close', async () => {
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => ({
        pushAudio: vi.fn(),
        finish: vi.fn(async () => ''),
        abort: vi.fn(),
      }),
    });
    // Open the cap (8) and hold them; the 9th must be refused with 1013.
    const open = Array.from({ length: 8 }, () => new FakeWs());
    for (const ws of open) handler(ws as never, {} as never);
    const overflow = new FakeWs();
    handler(overflow as never, {} as never);
    expect(overflow.closeCode).toBe(1013);
    expect(overflow.frames().at(-1)).toMatchObject({ type: 'error' });

    // Closing one frees a slot for a new connection.
    open[0].close();
    const next = new FakeWs();
    handler(next as never, {} as never);
    expect(next.closeCode).not.toBe(1013);
  });

  it('releases a finalized session even when the socket never emits close', async () => {
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => ({
        pushAudio: vi.fn(),
        finish: vi.fn(async () => 'done'),
        abort: vi.fn(),
      }),
    });
    const finalized = new FakeWs(false);
    handler(finalized as never, {} as never);
    finalized.text({ type: 'stop' });
    await tick();
    await tick();
    expect(finalized.closeCode).toBe(1000);

    const next = Array.from({ length: 8 }, () => new FakeWs());
    for (const ws of next) handler(ws as never, {} as never);
    expect(next.every((ws) => ws.closeCode !== 1013)).toBe(true);
  });

  it('closes with restart semantics when the target runtime is draining', () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => ({ kind: 'rejected', reason: 'draining' }),
    });

    handler(ws as never, {} as never);

    expect(ws.closeCode).toBe(1012);
    expect(ws.frames()).toEqual([]);
  });

  it('closes with busy semantics when Voice capacity is exhausted', () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => ({ kind: 'rejected', reason: 'capacity' }),
    });

    handler(ws as never, {} as never);

    expect(ws.closeCode).toBe(1013);
    expect(ws.frames()).toEqual([expect.objectContaining({ type: 'error' })]);
  });

  it('closes only the disposed runtime session and releases its lease', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const runtime = { workspaceId: 'secondary' } as WorkspaceRuntime;
    const ws = new FakeWs(false);
    const handler = createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => coordinator.acquire(runtime),
    });
    handler(ws as never, {} as never);
    expect(coordinator.getWorkspaceActivity(runtime)).toBe(1);

    await coordinator.disposeRuntime(runtime, 'workspace_removed');

    expect(ws.closeCode).toBe(1012);
    expect(ws.closeReason).toBe('Workspace removed');
    expect(coordinator.getWorkspaceActivity(runtime)).toBe(0);
  });

  it('reports trust reconfiguration when replacing a runtime', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const runtime = { workspaceId: 'primary' } as WorkspaceRuntime;
    const ws = new FakeWs(false);
    const handler = createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => coordinator.acquire(runtime),
    });
    handler(ws as never, {} as never);

    await coordinator.disposeRuntime(runtime, 'trust_reconfigured');

    expect(ws.closeCode).toBe(1012);
    expect(ws.closeReason).toBe('Workspace trust reconfigured');
  });

  it('reports daemon shutdown when its runtime lease is aborted on shutdown', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const runtime = { workspaceId: 'primary' } as WorkspaceRuntime;
    const ws = new FakeWs(false);
    const handler = createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => coordinator.acquire(runtime),
    });
    handler(ws as never, {} as never);

    await coordinator.disposeRuntime(runtime, 'daemon_shutdown');

    expect(ws.closeCode).toBe(1012);
    expect(ws.closeReason).toBe('Server shutting down');
  });
});

// These tests drive the production defaults (no injected openStream/transcribe)
// so a revert that drops allowInsecureBaseUrl from the default guard wiring
// fails instead of staying green (CLI analogue of the desktop
// voice-ws-handler.isolated.ts default-wiring tests).
describe('daemon default guard wiring', () => {
  const PRIVATE_BASE_URL = 'http://10.0.0.8/v1';

  function allowlistedCtx(
    voiceModel: string,
    streaming: boolean,
  ): DaemonVoiceContext {
    return {
      settings: {
        merged: {
          security: { allowedInsecureVoiceBaseUrls: [PRIVATE_BASE_URL] },
        },
      } as unknown as DaemonVoiceContext['settings'],
      models: {
        getAllConfiguredModels: () => [
          {
            id: voiceModel,
            label: 'Private ASR',
            authType: AuthType.USE_OPENAI,
            baseUrl: PRIVATE_BASE_URL,
          },
        ],
      },
      voiceModel,
      streaming,
    };
  }

  it('reaches the default batch transport when the private-network opt-in is set', async () => {
    const fetchedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: unknown) => {
      fetchedUrls.push(String(input));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'hello gateway' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const ws = new FakeWs();
      const handler = createVoiceWsConnectionHandler('/ws', {
        loadContext: () => allowlistedCtx('qwen3-asr-flash', false),
      });
      handler(ws as never, {} as never);

      ws.text({ type: 'start' });
      await tick();
      ws.binary([1, 2, 3, 4]);
      await tick();
      ws.text({ type: 'stop' });
      await tick();

      expect(fetchedUrls).toContain('http://10.0.0.8/v1/chat/completions');
      expect(ws.frames()).toContainEqual({
        type: 'final',
        text: 'hello gateway',
      });
      expect(ws.frames().some((f) => f['type'] === 'error')).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('blocks the default batch transport for a private gateway without the opt-in', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn() as typeof fetch;

    try {
      const ws = new FakeWs();
      const handler = createVoiceWsConnectionHandler('/ws', {
        loadContext: () =>
          ({
            settings: {
              merged: {},
            } as unknown as DaemonVoiceContext['settings'],
            models: {
              getAllConfiguredModels: () => [
                {
                  id: 'qwen3-asr-flash',
                  label: 'Private ASR',
                  authType: AuthType.USE_OPENAI,
                  baseUrl: 'https://10.0.0.8/v1',
                },
              ],
            },
            voiceModel: 'qwen3-asr-flash',
            streaming: false,
          }) satisfies DaemonVoiceContext,
      });
      handler(ws as never, {} as never);

      ws.text({ type: 'start' });
      await tick();
      ws.binary([1, 2, 3, 4]);
      await tick();
      ws.text({ type: 'stop' });
      await tick();

      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(ws.frames().some((f) => f['type'] === 'error')).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reaches the default streaming transport when the private-network opt-in is set', async () => {
    FakeUpstreamSocket.instances.length = 0;
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => allowlistedCtx('qwen3-asr-flash-realtime', true),
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();

    // The guard let the allowlisted gateway through: the production default
    // dialed the upstream realtime socket instead of rejecting.
    const upstream = FakeUpstreamSocket.instances.at(-1);
    expect(upstream?.url).toBe(
      'ws://10.0.0.8/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    );
    expect(ws.frames().some((f) => f['type'] === 'error')).toBe(false);
  });

  it('forwards the pinned DNS lookup into upstream sockets for both default streaming transports', async () => {
    dnsLookupPromiseMock.mockReset();
    dnsLookupPromiseMock.mockResolvedValue([{ address: '93.184.216.34' }]);
    for (const voiceModel of [
      'qwen3-asr-flash-realtime',
      'paraformer-realtime-v2',
    ]) {
      FakeUpstreamSocket.instances.length = 0;
      const ws = new FakeWs();
      const handler = createVoiceWsConnectionHandler('/ws', {
        loadContext: () =>
          ({
            settings: {
              merged: { env: { VOICE_KEY: 'sk-test' } },
            } as unknown as DaemonVoiceContext['settings'],
            models: {
              getAllConfiguredModels: () => [
                {
                  id: voiceModel,
                  label: 'Public ASR',
                  authType: AuthType.USE_OPENAI,
                  baseUrl: 'https://public-asr.example/v1',
                  envKey: 'VOICE_KEY',
                },
              ],
            },
            voiceModel,
            streaming: true,
          }) satisfies DaemonVoiceContext,
      });
      handler(ws as never, {} as never);
      ws.text({ type: 'start' });
      await tick();

      const upstream = FakeUpstreamSocket.instances.at(-1);
      expect(upstream?.options?.lookup).toBeTypeOf('function');
      const resolved = await new Promise<unknown>((resolve, reject) => {
        upstream!.options!.lookup!(
          'public-asr.example',
          { all: true },
          (err, addr) => (err ? reject(err) : resolve(addr)),
        );
      });
      expect(resolved).toEqual([{ address: '93.184.216.34', family: 4 }]);
    }
  });

  it('encodes multi-chunk default batch audio into a valid WAV payload', async () => {
    let requestBody = '';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      requestBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const concatSpy = vi.spyOn(Buffer, 'concat');
    try {
      const ws = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => allowlistedCtx('qwen3-asr-flash', false),
      })(ws as never, {} as never);
      const chunk1 = Buffer.from([1, 2, 3]);
      const chunk2 = Buffer.from([4, 5]);
      ws.text({ type: 'start' });
      await tick();
      ws.binaryBuffer(chunk1);
      ws.binaryBuffer(chunk2);
      await tick();
      ws.text({ type: 'stop' });
      await tick();

      const match = /data:audio\/wav;base64,([A-Za-z0-9+/=]+)/.exec(
        requestBody,
      );
      expect(match).not.toBeNull();
      const wav = Buffer.from(match![1], 'base64');
      expect(wav.byteLength).toBe(49);
      expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(wav.readUInt32LE(4)).toBe(41);
      expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
      expect(wav.subarray(12, 16).toString('ascii')).toBe('fmt ');
      expect(wav.subarray(36, 40).toString('ascii')).toBe('data');
      expect(wav.readUInt32LE(40)).toBe(5);
      expect([...wav.subarray(44)]).toEqual([1, 2, 3, 4, 5]);

      // Chunks must reach the final WAV allocation by reference, without an
      // extra per-chunk Buffer.from copy.
      const wavAllocation = concatSpy.mock.calls.find(
        ([parts, totalLength]) =>
          Array.isArray(parts) &&
          totalLength === 49 &&
          parts.includes(chunk1) &&
          parts.includes(chunk2),
      );
      expect(wavAllocation).toBeDefined();
    } finally {
      concatSpy.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });
});

describe('WAV encoding and structured timing summaries', () => {
  const captureStderr = () => {
    const lines: string[] = [];
    const spy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        lines.push(String(chunk));
        return true;
      });
    const summaries = () =>
      lines
        .join('')
        .split('\n')
        .filter((l) => l.startsWith('qwen serve: voice websocket summary '));
    return { lines, summaries, restore: () => spy.mockRestore() };
  };

  it('encodes a Uint8Array subarray without copying wrong offsets and passes single chunk directly', async () => {
    const backing = Uint8Array.from([99, 99, 99, 99, 10, 20, 30, 40, 50, 60]);
    const wav = Buffer.from(encodeWav(backing.subarray(4, 10)));
    expect(wav.byteLength).toBe(50);
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(42);
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.subarray(12, 16).toString('ascii')).toBe('fmt ');
    expect(wav.readUInt16LE(20)).toBe(1);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(28)).toBe(32_000);
    expect(wav.readUInt16LE(32)).toBe(2);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.subarray(36, 40).toString('ascii')).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(6);
    expect([...wav.subarray(44)]).toEqual([10, 20, 30, 40, 50, 60]);

    let received: Uint8Array | undefined;
    const singleChunk = Buffer.from([1, 2, 3, 4]);
    const ws = new FakeWs();
    createVoiceWsConnectionHandler('/ws', {
      loadContext: () => batchCtx(),
      transcribe: async (_ctx, pcm) => {
        received = pcm;
        return 'ok';
      },
    })(ws as never, {} as never);
    ws.binaryBuffer(singleChunk);
    await tick();
    ws.text({ type: 'stop' });
    await tick();
    expect(received).toBe(singleChunk);
  });

  it('does not count a rejected oversized batch frame in the failure summary', async () => {
    const cap = captureStderr();
    try {
      const ws = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => batchCtx(),
      })(ws as never, {} as never);
      ws.text({ type: 'start' });
      await tick();
      ws.binaryBuffer(Buffer.alloc(10 * 1024 * 1024 + 1));
      await tick();
      expect(cap.summaries()).toHaveLength(1);
      expect(cap.summaries()[0]).toContain('outcome=failed');
      expect(cap.summaries()[0]).toContain('audioMs=0');
      expect(cap.summaries()[0]).toContain('audioBytes=0');
    } finally {
      cap.restore();
    }
  });

  it('logs batch and streaming timing summaries without leaking transcripts', async () => {
    vi.useFakeTimers();
    const cap = captureStderr();
    try {
      const batchWs = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => {
          vi.advanceTimersByTime(5);
          return batchCtx();
        },
        transcribe: async () => {
          vi.advanceTimersByTime(25);
          return 'SECRET_BATCH_TRANSCRIPT';
        },
      })(batchWs as never, {} as never);
      batchWs.binaryBuffer(Buffer.alloc(3200));
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(10);
      batchWs.text({ type: 'stop' });
      await vi.advanceTimersByTimeAsync(0);

      const streamWs = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => {
          vi.advanceTimersByTime(7);
          return streamingCtx();
        },
        openStream: async () => {
          vi.advanceTimersByTime(12);
          return {
            pushAudio: vi.fn(),
            finish: async () => {
              vi.advanceTimersByTime(30);
              return 'SECRET_STREAM_TRANSCRIPT';
            },
            abort: vi.fn(),
          };
        },
      })(streamWs as never, {} as never);
      streamWs.text({ type: 'start' });
      await vi.advanceTimersByTimeAsync(0);
      streamWs.binaryBuffer(Buffer.alloc(3200));
      streamWs.binaryBuffer(Buffer.alloc(3200));
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(15);
      streamWs.text({ type: 'stop' });
      await vi.advanceTimersByTimeAsync(0);

      const raw = cap.lines.join('');
      expect(raw).toContain(
        'qwen serve: voice websocket finalized successfully',
      );
      expect(raw).not.toContain('SECRET_BATCH_TRANSCRIPT');
      expect(raw).not.toContain('SECRET_STREAM_TRANSCRIPT');

      const [batchSummary, streamSummary] = cap.summaries();
      expect(batchSummary).toMatch(
        /ts=\d{4}-\d{2}-\d{2}T.* outcome=finalized streaming=false model=qwen3-asr-flash audioMs=100 audioBytes=3200 contextMs=5 finalizeMs=25 totalMs=40/,
      );
      expect(batchSummary).not.toContain('streamOpenMs=');
      expect(streamSummary).toMatch(
        /ts=\d{4}-\d{2}-\d{2}T.* outcome=finalized streaming=true model=paraformer-realtime-v2 audioMs=200 audioBytes=6400 contextMs=7 streamOpenMs=12 finalizeMs=30 totalMs=64/,
      );
    } finally {
      cap.restore();
      vi.useRealTimers();
    }
  });

  it('logs structured summaries for failed, aborted, and closed outcomes', async () => {
    const cap = captureStderr();
    try {
      const failWs = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => batchCtx(),
        transcribe: async () => {
          throw new Error('sk-secret-key-leak');
        },
      })(failWs as never, {} as never);
      failWs.binaryBuffer(Buffer.alloc(1600));
      await tick();
      failWs.text({ type: 'stop' });
      await tick();

      const streamFailWs = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => streamingCtx(),
        openStream: async () => ({
          pushAudio: vi.fn(),
          finish: async () => {
            throw new Error('upstream-secret-token');
          },
          abort: vi.fn(),
        }),
      })(streamFailWs as never, {} as never);
      streamFailWs.binaryBuffer(Buffer.alloc(3200));
      await tick();
      streamFailWs.text({ type: 'stop' });
      await tick();

      const abortWs = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => streamingCtx(),
        openStream: async () => ({
          pushAudio: vi.fn(),
          finish: vi.fn(async () => 'NEVER_LOGGED'),
          abort: vi.fn(),
        }),
      })(abortWs as never, {} as never);
      abortWs.binaryBuffer(Buffer.alloc(1600));
      await tick();
      abortWs.text({ type: 'abort' });
      await tick();

      const abortFinalize = deferred<string>();
      const abortFinWs = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => streamingCtx(),
        openStream: async () => ({
          pushAudio: vi.fn(),
          finish: () => abortFinalize.promise,
          abort: vi.fn(),
        }),
      })(abortFinWs as never, {} as never);
      abortFinWs.binaryBuffer(Buffer.alloc(3200));
      await tick();
      abortFinWs.text({ type: 'stop' });
      await tick();
      abortFinWs.text({ type: 'abort' });
      abortFinalize.resolve('LATE_SECRET');
      await tick();

      const closeWs = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => batchCtx(),
      })(closeWs as never, {} as never);
      closeWs.close();

      const raw = cap.lines.join('');
      expect(raw).not.toContain('sk-secret-key-leak');
      expect(raw).not.toContain('upstream-secret-token');
      expect(raw).not.toContain('LATE_SECRET');
      expect(raw).toContain('qwen serve: voice websocket failed:');
      expect(raw).toContain('qwen serve: voice websocket abort received');

      const [failSum, streamFailSum, abortSum, abortFinSum, closeSum] =
        cap.summaries();
      expect(cap.summaries()).toHaveLength(5);
      expect(failSum).toMatch(
        /outcome=failed streaming=false model=qwen3-asr-flash audioMs=50 audioBytes=1600 contextMs=\d+ finalizeMs=\d+ totalMs=\d+/,
      );
      expect(streamFailSum).toMatch(
        /outcome=failed streaming=true model=paraformer-realtime-v2 audioMs=100 audioBytes=3200 contextMs=\d+ streamOpenMs=\d+ finalizeMs=\d+ totalMs=\d+/,
      );
      expect(abortSum).toMatch(
        /outcome=aborted streaming=true model=paraformer-realtime-v2 audioMs=50 audioBytes=1600 contextMs=\d+ streamOpenMs=\d+ totalMs=\d+/,
      );
      expect(abortSum).not.toContain('finalizeMs=');
      expect(abortFinSum).toMatch(
        /outcome=aborted streaming=true model=paraformer-realtime-v2 audioMs=100 audioBytes=3200 contextMs=\d+ streamOpenMs=\d+ finalizeMs=\d+ totalMs=\d+/,
      );
      expect(closeSum).toMatch(
        /outcome=closed audioMs=0 audioBytes=0 totalMs=\d+/,
      );
    } finally {
      cap.restore();
    }
  });

  it('sanitizes ANSI, control characters, and whitespace in the summary model field', async () => {
    const cap = captureStderr();
    try {
      const hostile: DaemonVoiceContext = {
        ...batchCtx(),
        voiceModel: 'weird\u001b[31m model\nnext',
      };
      const hostileWs = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => hostile,
      })(hostileWs as never, {} as never);
      hostileWs.text({ type: 'start' });
      await tick();
      hostileWs.close();

      const spaced: DaemonVoiceContext = {
        ...batchCtx(),
        voiceModel: 'my voice model',
      };
      const spacedWs = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => spaced,
      })(spacedWs as never, {} as never);
      spacedWs.text({ type: 'start' });
      await tick();
      spacedWs.close();

      const raw = cap.lines.join('');
      expect(raw).not.toContain('\u001b');
      const [hostileSum, spacedSum] = cap.summaries();
      expect(cap.summaries()).toHaveLength(2);
      expect(hostileSum).toContain('model=weird_modelnext');
      expect(hostileSum.split('\n')).toHaveLength(1);
      expect(spacedSum).toContain('model=my_voice_model');
    } finally {
      cap.restore();
    }
  });

  it('releases the lease when the summary stderr write throws synchronously', () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const runtime = { workspaceId: 'primary' } as WorkspaceRuntime;
    const ws = new FakeWs();
    createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => coordinator.acquire(runtime),
      loadContext: () => batchCtx(),
    })(ws as never, {} as never);
    expect(coordinator.getWorkspaceActivity(runtime)).toBe(1);

    const spy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        if (String(chunk).includes('qwen serve: voice websocket summary ')) {
          throw new Error('simulated stderr EPIPE');
        }
        return true;
      });
    try {
      expect(() => ws.close()).not.toThrow();
      expect(coordinator.getWorkspaceActivity(runtime)).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('suppresses late final logs and usage recording when aborted mid-transcription', async () => {
    const cap = captureStderr();
    const pending = deferred<string>();
    const recordUsage = vi.fn(async () => undefined);
    try {
      const ws = new FakeWs();
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => batchCtx(),
        transcribe: async (_ctx, _pcm, _signal, onUsage) => {
          onUsage?.(
            {
              inputTokens: 1,
              outputTokens: 1,
              cachedTokens: 0,
              totalTokens: 2,
            },
            'qwen3-asr-flash',
          );
          return pending.promise;
        },
        recordUsage,
      })(ws as never, {} as never);

      ws.binaryBuffer(Buffer.alloc(1600));
      await tick();
      ws.text({ type: 'stop', sessionId: 'session-1' });
      await tick();
      ws.text({ type: 'abort' });
      pending.resolve('LATE_TRANSCRIPT');
      await tick();

      const raw = cap.lines.join('');
      expect(raw).not.toContain('LATE_TRANSCRIPT');
      expect(raw).not.toContain('finalized successfully');
      expect(recordUsage).not.toHaveBeenCalled();
      expect(ws.frames().some((f) => f['type'] === 'final')).toBe(false);
      expect(cap.summaries()).toHaveLength(1);
      expect(cap.summaries()[0]).toContain('outcome=aborted');
    } finally {
      cap.restore();
    }
  });

  it('logs summaries for lease aborts and socket errors', async () => {
    const cap = captureStderr();
    try {
      const coordinator = new WorkspaceVoiceCoordinator();
      const runtime = { workspaceId: 'primary' } as WorkspaceRuntime;
      const leaseWs = new FakeWs(false);
      createVoiceWsConnectionHandler('/ws', {
        acquireVoiceLease: () => coordinator.acquire(runtime),
        loadContext: () => streamingCtx(),
      })(leaseWs as never, {} as never);
      await coordinator.disposeRuntime(runtime, 'daemon_shutdown');

      const errWs = new FakeWs(false);
      createVoiceWsConnectionHandler('/ws', {
        loadContext: () => batchCtx(),
      })(errWs as never, {} as never);
      errWs.emit('error', new Error('boom'));

      expect(cap.summaries()).toHaveLength(2);
      expect(cap.summaries()[0]).toContain('outcome=closed');
      expect(cap.summaries()[1]).toContain('outcome=closed');
      expect(cap.lines.join('')).not.toContain('boom');
    } finally {
      cap.restore();
    }
  });
});
