/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AcpSessionBridge,
  BridgePendingInteraction,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { SessionListItem } from '@qwen-code/qwen-code-core';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  LIVE_SESSION_SOURCE_PREFIX,
  LiveSessionCoordinator,
  type LiveSessionHostControl,
} from './live-session-coordinator.js';
import {
  QwenRealtimeError,
  type QwenRealtimeCallbacks,
  type QwenRealtimeSession,
  type RealtimeTranscriptEntry,
} from './qwen-realtime-session.js';
import { LiveHostCoordinator } from './live-host-coordinator.js';
import {
  LIVE_HOST_PROTOCOL_VERSION,
  LIVE_WEB_HOST_BUNDLE_ID,
} from './types.js';

const readPersistedParentSessionId = vi.hoisted(() => vi.fn());
const buildRealtimeStartupContext = vi.hoisted(() =>
  vi.fn(async () => '<startup_context>test context</startup_context>'),
);

vi.mock(
  '@qwen-code/qwen-code-core/services/sessionService.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/sessionService.js')
      >();
    return {
      ...actual,
      SessionService: class {
        async listSessions() {
          return { items: [], hasMore: false };
        }

        async removeSession() {
          return true;
        }

        readParentSessionId(sessionId: string) {
          return readPersistedParentSessionId(sessionId);
        }
      },
    };
  },
);

vi.mock('./realtime-startup-context.js', () => ({
  buildRealtimeStartupContext,
}));

interface Subscriber {
  queue: BridgeEvent[];
  wake?: () => void;
}

interface PendingTurn {
  promptId: string;
  resolve: () => void;
}

type FakeRealtimeSession = QwenRealtimeSession & {
  pushAudio: ReturnType<typeof vi.fn>;
  pushImage: ReturnType<typeof vi.fn>;
  commitInputAudio: ReturnType<typeof vi.fn>;
  clearInputAudio: ReturnType<typeof vi.fn>;
  cancelResponse: ReturnType<typeof vi.fn>;
  sendHandoffUpdate: ReturnType<typeof vi.fn>;
  completeHandoff: ReturnType<typeof vi.fn>;
  sendBackendContext: ReturnType<typeof vi.fn>;
  speakToUser: ReturnType<typeof vi.fn>;
  takeTranscriptTail: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

function waitFor(assertion: () => void): Promise<void> {
  return vi.waitFor(assertion, { timeout: 2_000 });
}

function makeHarness(
  options: {
    recent?: SessionListItem[];
    enqueueAccepted?: boolean;
    providerError?: unknown;
    transcriptTail?: RealtimeTranscriptEntry[];
    transcriptPersistenceError?: Error;
    pendingInteractions?: BridgePendingInteraction[];
    gracefulStopDrainMs?: number;
    voice?: string;
  } = {},
) {
  const subscribers = new Set<Subscriber>();
  const pendingTurns: PendingTurn[] = [];
  const promptRequests: Array<{
    sessionId: string;
    prompt: string;
    modelPrompt?: string;
    deadlineMs?: number;
  }> = [];
  let settleQueuedMidTurn: (() => void) | undefined;
  const publish = (event: Omit<BridgeEvent, 'v'>) => {
    for (const subscriber of subscribers) {
      subscriber.queue.push({ v: 1, ...event });
      subscriber.wake?.();
      subscriber.wake = undefined;
    }
  };

  const bridge = {
    spawnOrAttach: vi.fn(async () => ({
      sessionId: 'live-new',
      attached: false,
      sourcePersisted: true,
    })),
    resumeSession: vi.fn(async () => ({
      sessionId: 'live-old',
      attached: false,
    })),
    updateSessionMetadata: vi.fn(),
    setSessionLiveConversationActive: vi.fn(async () => undefined),
    recordSessionModelUsage: vi.fn(async () => undefined),
    appendSessionLiveTranscript: vi.fn(async () => {
      if (options.transcriptPersistenceError) {
        throw options.transcriptPersistenceError;
      }
    }),
    changeSessionCwd: vi.fn(
      async (sessionId: string, request: { path: string }) => ({
        sessionId,
        previousCwd: '/conversations',
        newCwd: request.path,
        warnings: [],
      }),
    ),
    killSession: vi.fn(async () => true),
    detachClient: vi.fn(async () => undefined),
    // Present so a rollback mark cannot fail silently inside its swallowing
    // catch — the production bridge always implements it.
    markSessionCatalogChanged: vi.fn(),
    getSessionCurrentCwd: vi.fn(() => '/project'),
    getSessionLastEventId: vi.fn(() => 0),
    getSessionSummary: vi.fn(() => ({
      pendingInteractions: options.pendingInteractions ?? [],
    })),
    enqueueMidTurnMessage: vi.fn(
      (
        _sessionId: string,
        _message: string,
        _context: unknown,
        _messageId: string | undefined,
        enqueueOptions?: { onSettledWithoutDrain?: () => void },
      ) => {
        settleQueuedMidTurn = enqueueOptions?.onSettledWithoutDrain;
        return {
          accepted: options.enqueueAccepted ?? true,
          queued: options.enqueueAccepted ?? true,
        };
      },
    ),
    async *subscribeEvents(
      _sessionId: string,
      request?: { signal?: AbortSignal },
    ) {
      const subscriber: Subscriber = { queue: [] };
      subscribers.add(subscriber);
      const onAbort = () => {
        subscriber.wake?.();
        subscriber.wake = undefined;
      };
      request?.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        while (!request?.signal?.aborted) {
          const next = subscriber.queue.shift();
          if (next) {
            yield next;
            continue;
          }
          await new Promise<void>((resolve) => {
            subscriber.wake = resolve;
          });
        }
      } finally {
        request?.signal?.removeEventListener('abort', onAbort);
        subscribers.delete(subscriber);
      }
    },
    sendPrompt: vi.fn(
      async (
        sessionId: string,
        request: { prompt: Array<{ text?: string }> },
        _signal: AbortSignal,
        context: {
          promptId: string;
          modelPrompt?: string;
          deadlineMs?: number;
          onPromptAdmitted?: () => void;
        },
      ) => {
        promptRequests.push({
          sessionId,
          prompt: request.prompt.map((part) => part.text ?? '').join(''),
          modelPrompt: context.modelPrompt,
          deadlineMs: context.deadlineMs,
        });
        context.onPromptAdmitted?.();
        await new Promise<void>((resolve) => {
          pendingTurns.push({ promptId: context.promptId, resolve });
        });
        return { stopReason: 'end_turn' };
      },
    ),
  } as unknown as AcpSessionBridge;

  const runtime = {
    workspaceId: 'conversations-workspace',
    workspaceCwd: '/conversations',
    bridge,
  } as WorkspaceRuntime;
  const projectRuntime = {
    workspaceId: 'project-workspace',
    workspaceCwd: '/project',
    trusted: true,
    bridge,
  } as WorkspaceRuntime;
  const workspaceRegistry = {
    list: () => [runtime, projectRuntime],
    resolveLiveSessionOwner: (id: string) =>
      id === 'project-chat'
        ? { kind: 'found', runtime: projectRuntime }
        : { kind: 'not_found' },
  } as unknown as WorkspaceRegistry;
  const host = {
    setScreenFeedState: vi.fn(() => true),
    setCallState: vi.fn<LiveSessionHostControl['setCallState']>(() => true),
    setCoordinator: vi.fn<LiveSessionHostControl['setCoordinator']>(() => true),
    setPendingPermission: vi.fn(() => true),
    setWorkers: vi.fn(() => true),
    sendOutputAudio: vi.fn(() => true),
    clearOutput: vi.fn(),
    failCall: vi.fn<LiveSessionHostControl['failCall']>(() => true),
    setProviderReachability:
      vi.fn<LiveSessionHostControl['setProviderReachability']>(),
    setTranscript: vi.fn(() => true),
    setCaption: vi.fn(() => true),
    setStatusText: vi.fn(() => true),
  } satisfies LiveSessionHostControl;
  let callbacks: QwenRealtimeCallbacks | undefined;
  let resolveClosed!: (value: { reason: 'client' }) => void;
  const realtime = {
    callEpoch: 1,
    closed: new Promise<{ reason: 'client' }>((resolve) => {
      resolveClosed = resolve;
    }),
    pushAudio: vi.fn(() => true),
    pushImage: vi.fn(() => true),
    commitInputAudio: vi.fn(() => true),
    clearInputAudio: vi.fn(() => true),
    cancelResponse: vi.fn(() => true),
    sendHandoffUpdate: vi.fn(() => true),
    completeHandoff: vi.fn(() => true),
    sendBackendContext: vi.fn(() => true),
    speakToUser: vi.fn(() => true),
    takeTranscriptTail: vi.fn(() => options.transcriptTail ?? []),
    close: vi.fn(() => resolveClosed({ reason: 'client' })),
  } satisfies FakeRealtimeSession;
  const openRealtimeSession = vi.fn(
    async (
      _config: unknown,
      nextCallbacks: QwenRealtimeCallbacks,
    ): Promise<QwenRealtimeSession> => {
      if (options.providerError) throw options.providerError;
      callbacks = nextCallbacks;
      nextCallbacks.onReady?.({ callEpoch: 1, sessionId: 'realtime-1' });
      return realtime;
    },
  );
  const coordinator = new LiveSessionCoordinator({
    host,
    ensureConversationRuntime: vi.fn(async () => runtime),
    workspaceRegistry,
    getProviderCredential: vi.fn(
      () =>
        ({
          endpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
          apiKey: 'secret',
          realtimeModel: 'qwen3.5-omni-plus-realtime',
          voice: options.voice ?? 'Tina',
        }) as never,
    ),
    openRealtimeSession: openRealtimeSession as never,
    materializeConversationDirectory: vi.fn(
      async (sessionId: string) => '/conversations/conversation-' + sessionId,
    ),
    discardEmptyConversationDirectory: vi.fn(async () => true),
    listRecentSessions: vi.fn(async () => options.recent ?? []),
    gracefulStopDrainMs: options.gracefulStopDrainMs,
  });

  const finishTurn = async (
    index: number,
    events: Array<
      | { type: 'message'; text: string }
      | { type: 'tool'; title: string }
      | {
          type: 'tool_update';
          rawOutput: string;
          toolName: string;
          taskId?: string;
        }
    >,
  ) => {
    const turn = pendingTurns[index];
    if (!turn) throw new Error('No pending turn at index ' + index);
    for (const event of events) {
      if (event.type === 'message') {
        publish({
          type: 'session_update',
          promptId: turn.promptId,
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { text: event.text },
            },
          },
        });
      } else if (event.type === 'tool') {
        publish({
          type: 'session_update',
          promptId: turn.promptId,
          data: {
            update: { sessionUpdate: 'tool_call', title: event.title },
          },
        });
      } else {
        publish({
          type: 'session_update',
          promptId: turn.promptId,
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              status: 'completed',
              rawOutput: event.rawOutput,
              _meta: {
                source: 'builtin',
                toolName: event.toolName,
                ...(event.taskId
                  ? { backgroundTask: { taskId: event.taskId } }
                  : {}),
                provenance: 'builtin',
              },
            },
          },
        });
      }
    }
    publish({
      type: 'turn_complete',
      promptId: turn.promptId,
      data: { promptId: turn.promptId, stopReason: 'end_turn' },
    });
    turn.resolve();
    await Promise.resolve();
  };

  return {
    coordinator,
    bridge,
    host,
    realtime,
    openRealtimeSession,
    promptRequests,
    pendingTurns,
    settleQueuedMidTurn: () => settleQueuedMidTurn?.(),
    publish,
    get callbacks() {
      if (!callbacks) throw new Error('Realtime callbacks are unavailable.');
      return callbacks;
    },
    finishTurn,
  };
}

const liveHosts: LiveHostCoordinator[] = [];

function connectLiveHost(harness: ReturnType<typeof makeHarness>) {
  let starting: Promise<void> | undefined;
  const onStop = vi.fn((call: { epoch: number; callId: string }) =>
    harness.coordinator.stop(call),
  );
  const liveHost = new LiveHostCoordinator({
    getProviderReadiness: () => ({ state: 'ready' }),
    handlers: {
      onStart: (call) => (starting = harness.coordinator.start(call)),
      onStop,
    },
  });
  liveHosts.push(liveHost);
  harness.host.failCall.mockImplementation(liveHost.failCall.bind(liveHost));
  harness.host.setCallState.mockImplementation(
    liveHost.setCallState.bind(liveHost),
  );
  harness.host.setCoordinator.mockImplementation(
    liveHost.setCoordinator.bind(liveHost),
  );
  harness.host.setProviderReachability.mockImplementation(
    liveHost.setProviderReachability.bind(liveHost),
  );
  liveHost.setAppshotReadiness({ state: 'ready' });
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    send: vi.fn(),
    close(this: EventEmitter & { readyState: number }) {
      this.readyState = WebSocket.CLOSED;
      this.emit('close');
    },
  });
  liveHost.attachBrowserHost(socket as unknown as WebSocket);
  socket.emit(
    'message',
    Buffer.from(
      JSON.stringify({
        type: 'host.hello',
        kind: 'browser',
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        hostVersion: '1.0.0',
        bundleId: LIVE_WEB_HOST_BUNDLE_ID,
        instanceNonce: 'host_instance_nonce_0001',
        permissions: {
          microphone: 'granted',
        },
        selfChecks: {
          audioInput: true,
          audioOutput: true,
        },
      }),
    ),
    false,
  );
  expect(liveHost.getStatus().requirements).toMatchObject({
    microphone: 'ready',
    audioInput: 'ready',
    audioOutput: 'ready',
  });
  expect(liveHost.getStatus().requirements).not.toHaveProperty('accessibility');
  return {
    liveHost,
    onStop,
    async start() {
      const call = liveHost.start('new');
      await starting;
      return call;
    },
  };
}

afterEach(() => {
  for (const liveHost of liveHosts.splice(0)) liveHost.dispose();
  vi.useRealTimers();
  readPersistedParentSessionId.mockReset();
});

describe('LiveSessionCoordinator', () => {
  it('attaches Realtime to a persistent projectless Live session before direct conversation', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.openRealtimeSession).toHaveBeenCalledOnce();
    expect(harness.bridge.spawnOrAttach).toHaveBeenCalledOnce();
    expect(harness.host.setCoordinator).toHaveBeenCalledWith(1, {
      workspaceCwd: '/conversations',
      workspaceId: 'conversations-workspace',
      sessionId: 'live-new',
    });
    expect(harness.bridge.updateSessionMetadata).toHaveBeenCalledWith(
      'live-new',
      { displayName: 'Voice chat', titleSource: 'auto' },
    );
    expect(harness.host.setCallState).toHaveBeenLastCalledWith(1, 'listening');

    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-1',
      authority: 'direct',
    });
    harness.callbacks.onOutputTextDone?.({
      callEpoch: 1,
      responseId: 'direct-1',
      text: '直接回答',
      source: 'audio_transcript',
    });
    harness.callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'direct-1',
      audio: new Uint8Array([1, 0]),
    });

    expect(harness.host.setCaption).toHaveBeenLastCalledWith(1, '直接回答');
    expect(harness.host.sendOutputAudio).toHaveBeenCalledWith(
      1,
      new Uint8Array([1, 0]),
    );
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
  });

  it('rolls back a fresh coordinator session and marks the catalog when the setup aborts before admission', async () => {
    // The coordinator session is spawned fresh, then the host admission step
    // rejects. The rollback kills the unattached session, removes its
    // transcript (mocked removal resolves true), and the removal must advance
    // the catalog clock. `start()` converts the abort into a call failure
    // rather than rejecting.
    const harness = makeHarness();
    harness.host.setCoordinator.mockReturnValueOnce(false);

    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.host.failCall).toHaveBeenCalledWith(
      1,
      expect.stringContaining('Live call ended.'),
    );
    expect(harness.bridge.killSession).toHaveBeenCalledWith('live-new', {
      requireZeroAttaches: true,
    });
    expect(harness.bridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps an established voice session when the user stops before speaking', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    await harness.coordinator.stop({ epoch: 1, callId: 'call-1' });

    expect(harness.bridge.killSession).not.toHaveBeenCalled();
  });

  it('releases completed input and delegation tracking during a long call', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    const active = (
      harness.coordinator as unknown as {
        active?: {
          completedInputTranscripts: Map<string, string>;
          delegateAdmissions: Map<string, unknown>;
        };
      }
    ).active;

    harness.callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'input-direct',
      text: '直接回答这个问题',
    });
    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'response-direct',
      inputItemId: 'input-direct',
      authority: 'direct',
    });
    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'response-direct',
      inputItemId: 'input-direct',
      status: 'completed',
    });

    expect(active?.completedInputTranscripts.size).toBe(0);

    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-handoff',
      inputItemId: 'input-handoff',
      callId: 'handoff-1',
      request: '检查仓库',
      activeTranscript: [{ role: 'user', text: '检查仓库' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    await harness.finishTurn(0, [{ type: 'message', text: '检查完成。' }]);
    await waitFor(() => expect(active?.delegateAdmissions.size).toBe(0));
  });

  it('ignores completion from an interrupted response after its replacement starts', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    harness.callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-first',
    });
    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'response-first',
      inputItemId: 'input-first',
      authority: 'direct',
    });
    harness.callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-second',
    });
    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'response-second',
      inputItemId: 'input-second',
      authority: 'direct',
    });
    const stateUpdatesBeforeStaleCompletion =
      harness.host.setCallState.mock.calls.length;

    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'response-first',
      inputItemId: 'input-first',
      status: 'cancelled',
    });

    expect(harness.host.setCallState).toHaveBeenCalledTimes(
      stateUpdatesBeforeStaleCompletion,
    );
    harness.callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'response-second',
      audio: new Uint8Array([2, 0]),
    });
    expect(harness.host.setCallState).toHaveBeenLastCalledWith(1, 'speaking');

    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'response-second',
      inputItemId: 'input-second',
      status: 'completed',
    });
    expect(harness.host.setCallState).toHaveBeenLastCalledWith(1, 'listening');
    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toBeUndefined();
  });

  it('keeps newer speech pending when a cancelled input transcript arrives late', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onInputCommitted?.({ callEpoch: 1, itemId: 'old' });
    harness.callbacks.onSpeechStarted?.({ callEpoch: 1, itemId: 'current' });
    harness.callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'old',
      text: 'Cancelled words',
    });
    harness.callbacks.onInputCancelled?.({ callEpoch: 1, itemId: 'old' });
    let stopped = false;
    const stopping = harness.coordinator
      .stop({ epoch: 1, callId: 'call-1' })
      .then(() => {
        stopped = true;
      });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(harness.realtime.commitInputAudio).toHaveBeenCalledOnce();
    harness.callbacks.onInputCommitted?.({ callEpoch: 1, itemId: 'current' });
    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'current-response',
      inputItemId: 'current',
      status: 'completed',
    });
    await stopping;
  });

  it('retires only the cancelled input and drains the remaining turn before stopping', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onInputCommitted?.({ callEpoch: 1, itemId: 'old' });
    harness.callbacks.onInputCommitted?.({ callEpoch: 1, itemId: 'current' });
    let stopped = false;
    const stopping = harness.coordinator
      .stop({ epoch: 1, callId: 'call-1' })
      .then(() => {
        stopped = true;
      });
    harness.callbacks.onInputCancelled?.({ callEpoch: 1, itemId: 'old' });
    await Promise.resolve();
    expect(stopped).toBe(false);
    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'current-response',
      inputItemId: 'current',
      status: 'completed',
    });
    await stopping;
    expect(stopped).toBe(true);
  });

  it('stops without waiting for response.done after a handoff is admitted', async () => {
    const harness = makeHarness({ gracefulStopDrainMs: 5 });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-handoff',
    });
    harness.callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'input-handoff',
      text: '创建一个新任务',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-handoff',
      inputItemId: 'input-handoff',
      callId: 'handoff-1',
      request: '创建一个新任务',
      activeTranscript: [{ role: 'user', text: '创建一个新任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toBeUndefined();
    expect(harness.realtime.close).toHaveBeenCalledWith();
    expect(harness.realtime.close).not.toHaveBeenCalledWith({
      discardPendingInput: true,
    });

    await harness.finishTurn(0, []);
  });

  it('dispatches to the pinned project chat without spawning or relocating it', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
      target: { sessionId: 'project-chat' },
    });
    expect(harness.host.setCoordinator).toHaveBeenCalledWith(1, {
      projectSession: true,
      workspaceCwd: '/project',
      workspaceId: 'project-workspace',
      sessionId: 'project-chat',
    });
    expect(harness.bridge.spawnOrAttach).not.toHaveBeenCalled();
    expect(harness.bridge.changeSessionCwd).not.toHaveBeenCalled();
    expect(
      harness.bridge.setSessionLiveConversationActive,
    ).not.toHaveBeenCalled();
    harness.callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'project-input',
      text: '接着上面说的做',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      inputItemId: 'project-input',
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '继续刚才的任务',
      activeTranscript: [],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    expect(harness.promptRequests[0]?.sessionId).toBe('project-chat');
    await harness.finishTurn(0, [{ type: 'message', text: '完成。' }]);
    await waitFor(() =>
      expect(harness.realtime.completeHandoff).toHaveBeenCalledOnce(),
    );
    expect(harness.realtime.sendHandoffUpdate).toHaveBeenCalledWith({
      callEpoch: 1,
      callId: 'handoff-1',
      output: '完成。',
    });
    expect(harness.realtime.speakToUser).toHaveBeenCalledWith('完成。');
    await harness.coordinator.stop({ epoch: 1, callId: 'call-1' });
    expect(harness.bridge.appendSessionLiveTranscript).not.toHaveBeenCalled();
    expect(
      harness.bridge.setSessionLiveConversationActive,
    ).not.toHaveBeenCalled();
  });

  it('rejects a mismatched target without falling back to a separate call', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
      target: {
        workspaceId: 'conversations-workspace',
        sessionId: 'project-chat',
      },
    });
    expect(harness.host.failCall).toHaveBeenCalled();
    expect(harness.openRealtimeSession).not.toHaveBeenCalled();
    expect(harness.bridge.spawnOrAttach).not.toHaveBeenCalled();
  });

  it('uses the attached Live session and sends the exact delegation envelope', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '检查 <repo> & tests',
      activeTranscript: [
        { role: 'user', text: '先聊一下' },
        { role: 'assistant', text: '好的。' },
        { role: 'user', text: '检查 <repo> & tests' },
      ],
    });

    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    expect(harness.bridge.spawnOrAttach).toHaveBeenCalledWith({
      workspaceCwd: '/conversations',
      sessionScope: 'thread',
      sourceType: 'default',
      sourceId: LIVE_SESSION_SOURCE_PREFIX + 'call-1',
    });
    expect(harness.promptRequests[0]).toEqual({
      sessionId: 'live-new',
      prompt: '检查 <repo> & tests',
      modelPrompt:
        '<realtime_delegation>\n  <input>检查 &lt;repo&gt; &amp; tests</input>\n  <transcript_delta>user: 先聊一下\nassistant: 好的。\nuser: 检查 &lt;repo&gt; &amp; tests</transcript_delta>\n</realtime_delegation>',
      deadlineMs: 10 * 60_000,
    });
    expect(harness.bridge.changeSessionCwd).toHaveBeenCalledWith('live-new', {
      path: '/conversations/conversation-live-new',
      allowedRoots: ['/conversations'],
      managedRelocation: 'live-conversation',
    });

    await harness.finishTurn(0, [{ type: 'message', text: '检查完成。' }]);
    await waitFor(() =>
      expect(harness.realtime.completeHandoff).toHaveBeenCalledOnce(),
    );
    expect(harness.realtime.sendHandoffUpdate).toHaveBeenCalledWith({
      callEpoch: 1,
      callId: 'handoff-1',
      output: '检查完成。',
    });
    expect(harness.realtime.completeHandoff).toHaveBeenCalledWith({
      callEpoch: 1,
      callId: 'handoff-1',
    });
  });

  it('records realtime usage on the coordinator session', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    vi.mocked(harness.bridge.recordSessionModelUsage).mockRejectedValueOnce(
      new Error('session closed'),
    );
    const usage = {
      inputTokens: 485,
      outputTokens: 184,
      cachedTokens: 0,
      totalTokens: 669,
    };

    harness.callbacks.onUsage?.({ usage, durationMs: 2306 });
    harness.callbacks.onUsage?.({ usage, durationMs: 10 });

    await waitFor(() =>
      expect(harness.bridge.recordSessionModelUsage).toHaveBeenCalledTimes(2),
    );
    expect(harness.bridge.recordSessionModelUsage).toHaveBeenNthCalledWith(
      1,
      'live-new',
      {
        model: 'qwen3.5-omni-plus-realtime',
        source: 'live',
        ...usage,
        durationMs: 2306,
      },
    );
  });

  it('persists direct dialogue before admitting a following backend handoff', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    harness.callbacks.onDirectTranscript?.({
      callEpoch: 1,
      entries: [
        { role: 'user', text: '先聊一下' },
        { role: 'assistant', text: '好的。' },
      ],
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '现在检查仓库',
      activeTranscript: [{ role: 'user', text: '现在检查仓库' }],
    });

    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    expect(harness.bridge.appendSessionLiveTranscript).toHaveBeenCalledWith(
      'live-new',
      [
        { role: 'user', text: '先聊一下' },
        { role: 'assistant', text: '好的。' },
      ],
      'qwen3.5-omni-plus-realtime',
    );
    expect(
      vi.mocked(harness.bridge.appendSessionLiveTranscript).mock
        .invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(harness.bridge.sendPrompt).mock.invocationCallOrder[0] ?? 0,
    );

    await harness.finishTurn(0, [{ type: 'message', text: '检查完成。' }]);
  });

  it('returns completed Agent messages at message boundaries before completing the handoff', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '执行任务',
      activeTranscript: [{ role: 'user', text: '执行任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    await harness.finishTurn(0, [
      { type: 'message', text: '正在检查。' },
      { type: 'tool', title: '运行测试' },
      { type: 'message', text: '测试通过。' },
    ]);
    await waitFor(() =>
      expect(harness.realtime.sendHandoffUpdate).toHaveBeenCalledTimes(2),
    );

    expect(harness.realtime.sendHandoffUpdate.mock.calls).toEqual([
      [
        {
          callEpoch: 1,
          callId: 'handoff-1',
          output: '正在检查。',
        },
      ],
      [
        {
          callEpoch: 1,
          callId: 'handoff-1',
          output: '测试通过。',
        },
      ],
    ]);
    expect(
      harness.realtime.sendHandoffUpdate.mock.invocationCallOrder[1],
    ).toBeLessThan(
      harness.realtime.completeHandoff.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('completes the handoff when the backend turn ends without ordinary text', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '执行任务',
      activeTranscript: [{ role: 'user', text: '执行任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    await harness.finishTurn(0, []);

    await waitFor(() =>
      expect(harness.realtime.completeHandoff).toHaveBeenCalledWith({
        callEpoch: 1,
        callId: 'handoff-1',
      }),
    );
    expect(harness.realtime.sendHandoffUpdate).not.toHaveBeenCalled();
  });

  it('routes a second handoff into the active backend turn', async () => {
    const harness = makeHarness({ enqueueAccepted: true });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '开始检查',
      activeTranscript: [{ role: 'user', text: '开始检查' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-2',
      callId: 'handoff-steer',
      request: '只检查测试目录',
      activeTranscript: [{ role: 'user', text: '只检查测试目录' }],
    });
    await waitFor(() =>
      expect(harness.bridge.enqueueMidTurnMessage).toHaveBeenCalledWith(
        'live-new',
        '<realtime_delegation>\n  <input>只检查测试目录</input>\n  <transcript_delta>user: 只检查测试目录</transcript_delta>\n</realtime_delegation>',
        undefined,
        undefined,
        expect.objectContaining({
          queueOnly: true,
          onSettledWithoutDrain: expect.any(Function),
        }),
      ),
    );
    expect(harness.bridge.sendPrompt).toHaveBeenCalledTimes(1);
    expect(vi.mocked(harness.bridge.sendPrompt).mock.calls[0][1]).toMatchObject(
      {
        _meta: { 'qwen.daemon.followupSuggestionCount': 0 },
      },
    );

    await harness.finishTurn(0, [{ type: 'message', text: '已完成。' }]);
    await waitFor(() =>
      expect(harness.realtime.completeHandoff).toHaveBeenCalledWith({
        callEpoch: 1,
        callId: 'handoff-1',
      }),
    );
  });

  it('starts the steering request as the next turn on the same session if the first turn just settled', async () => {
    const harness = makeHarness({ enqueueAccepted: false });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '第一步',
      activeTranscript: [{ role: 'user', text: '第一步' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-2',
      callId: 'handoff-steer',
      request: '第二步',
      activeTranscript: [{ role: 'user', text: '第二步' }],
    });

    await harness.finishTurn(0, [{ type: 'message', text: '第一步完成。' }]);
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(2));
    expect(harness.promptRequests[1]).toMatchObject({
      sessionId: 'live-new',
      prompt: '第二步',
      deadlineMs: 10 * 60_000,
    });
    expect(harness.bridge.spawnOrAttach).toHaveBeenCalledTimes(1);
    // Steering opts out of idle promotion: a promoted steering prompt would
    // run without backend-context forwarding or a turn deadline, so the
    // bridge hands the idle case back to the coordinator.
    expect(harness.bridge.enqueueMidTurnMessage).toHaveBeenCalledWith(
      'live-new',
      expect.stringContaining('第二步'),
      undefined,
      undefined,
      expect.objectContaining({
        queueOnly: true,
        onSettledWithoutDrain: expect.any(Function),
      }),
    );

    await harness.finishTurn(1, [{ type: 'message', text: '第二步完成。' }]);
    await waitFor(() =>
      expect(harness.realtime.sendBackendContext).toHaveBeenCalledWith(
        '第二步完成。',
      ),
    );
  });

  it('excludes inline-consumed background status from the coordinator answer', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '执行任务',
      activeTranscript: [{ role: 'user', text: '执行任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    const promptId = harness.pendingTurns[0]!.promptId;

    harness.publish({
      type: 'session_update',
      promptId,
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: 'answer' },
        },
      },
    });
    // A same-turn background result consumed inline rides the live RPC's
    // promptId; the discrete marker is what keeps it out of the answer.
    harness.publish({
      type: 'session_update',
      promptId,
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: 'Background agent "worker" completed.' },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: { taskId: 'worker-1' },
          },
        },
      },
    });
    await harness.finishTurn(0, [{ type: 'message', text: ' tail' }]);

    await waitFor(() =>
      expect(harness.realtime.sendHandoffUpdate).toHaveBeenLastCalledWith({
        callEpoch: 1,
        callId: 'handoff-1',
        output: 'answer tail',
      }),
    );
  });

  it('starts an accepted steering request as the next turn when it misses the final drain', async () => {
    const harness = makeHarness({ enqueueAccepted: true });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '第一步',
      activeTranscript: [{ role: 'user', text: '第一步' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-2',
      callId: 'handoff-steer',
      request: '第二步',
      activeTranscript: [{ role: 'user', text: '第二步' }],
    });
    await waitFor(() =>
      expect(harness.bridge.enqueueMidTurnMessage).toHaveBeenCalledOnce(),
    );

    harness.settleQueuedMidTurn();
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(2));
    expect(harness.promptRequests[1]).toMatchObject({
      sessionId: 'live-new',
      prompt: '第二步',
      deadlineMs: 10 * 60_000,
    });

    await harness.finishTurn(0, [{ type: 'message', text: '第一步完成。' }]);
    await harness.finishTurn(1, [{ type: 'message', text: '第二步完成。' }]);
    await waitFor(() =>
      expect(harness.realtime.sendBackendContext).toHaveBeenCalledWith(
        '第二步完成。',
      ),
    );
  });

  it('streams backend message deltas into silent context on the Codex cadence', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '执行任务',
      activeTranscript: [{ role: 'user', text: '执行任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    const promptId = harness.pendingTurns[0]!.promptId;

    harness.publish({
      type: 'session_update',
      promptId,
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: '增量进度' },
        },
      },
    });

    await waitFor(() =>
      expect(harness.realtime.sendHandoffUpdate).toHaveBeenCalledWith({
        callEpoch: 1,
        callId: 'handoff-1',
        output: '增量进度',
      }),
    );
  });

  it('routes backend speak_to_user to the owning Realtime conversation', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    await expect(
      harness.coordinator.speakToUser('live-new', '正在检查，请稍等。'),
    ).resolves.toBe(true);

    expect(harness.realtime.speakToUser).toHaveBeenCalledWith(
      '正在检查，请稍等。',
    );
    await expect(
      harness.coordinator.speakToUser('another-session', '错误路由'),
    ).rejects.toThrow(/No active Live conversation owns/u);

    await harness.coordinator.stop({ epoch: 1, callId: 'call-1' });
    await expect(
      harness.coordinator.speakToUser('live-new', '刷新后继续的任务'),
    ).resolves.toBe(false);
    await expect(
      harness.coordinator.speakToUser('another-session', '错误路由'),
    ).rejects.toThrow(/No active Live conversation owns/u);
  });

  it('resumes only a compatible projectless Live session', async () => {
    const harness = makeHarness({
      recent: [
        {
          sessionId: 'ordinary',
          sourceType: 'default',
          sourceId: 'web-shell',
        } as SessionListItem,
        {
          sessionId: 'live-old',
          sourceType: 'default',
          sourceId: LIVE_SESSION_SOURCE_PREFIX + 'previous',
        } as SessionListItem,
      ],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'resume',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '继续',
      activeTranscript: [{ role: 'user', text: '继续' }],
    });

    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    expect(harness.bridge.resumeSession).toHaveBeenCalledWith({
      sessionId: 'live-old',
      workspaceCwd: '/conversations',
      sourceType: 'default',
      sourceId: LIVE_SESSION_SOURCE_PREFIX + 'previous',
    });
    expect(harness.bridge.spawnOrAttach).not.toHaveBeenCalled();
    await harness.finishTurn(0, [{ type: 'message', text: '继续完成。' }]);
  });

  it('registers a mixed-case resumed Live session by its canonical id', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    const persistedSessionId = sessionId.toUpperCase();
    const sourceId = LIVE_SESSION_SOURCE_PREFIX + 'mixed-case';
    const harness = makeHarness({
      recent: [
        {
          sessionId: persistedSessionId,
          sourceType: 'default',
          sourceId,
        } as SessionListItem,
      ],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'resume',
    });

    expect(harness.bridge.resumeSession).toHaveBeenCalledWith({
      sessionId,
      workspaceCwd: '/conversations',
      sourceType: 'default',
      sourceId,
    });
    expect(harness.bridge.resumeSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: persistedSessionId }),
    );
  });

  it('tracks a task session only from a completed built-in create_sub_session result', async () => {
    readPersistedParentSessionId.mockResolvedValue('live-new');
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '创建任务',
      activeTranscript: [{ role: 'user', text: '创建任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    await harness.finishTurn(0, [
      {
        type: 'tool_update',
        toolName: 'create_sub_session',
        rawOutput: '[worker-1](qwen-session://worker-1) started',
      },
      { type: 'message', text: '任务已创建。' },
    ]);
    await waitFor(() =>
      expect(harness.host.setWorkers).toHaveBeenCalledWith(1, [
        {
          workspaceCwd: '/conversations',
          workspaceId: 'conversations-workspace',
          sessionId: 'worker-1',
        },
      ]),
    );
  });

  it('forwards both an overflow summary and its surviving worker notification', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    const active = (
      harness.coordinator as unknown as {
        active?: { workerIds: Set<string> };
      }
    ).active;
    active?.workerIds.add('worker-1');

    harness.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            text: 'Dropped 1 background notification (queue full).',
          },
          _meta: {
            source: 'background_notification',
            backgroundTask: { kind: 'queue', status: 'dropped' },
          },
        },
      },
    });
    harness.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: 'Worker completed.' },
          _meta: {
            source: 'background_notification',
            backgroundTask: {
              taskId: 'worker-1',
              kind: 'agent',
              status: 'completed',
            },
          },
        },
      },
    });
    harness.publish({
      type: 'background_notification_turn_complete',
      data: { sessionId: 'live-new', reason: 'end_turn' },
    });

    await waitFor(() =>
      expect(harness.realtime.sendBackendContext).toHaveBeenCalledOnce(),
    );
    const spoken = (
      harness.realtime.sendBackendContext.mock.calls as unknown as Array<
        [string]
      >
    )[0]?.[0];
    expect(spoken).toContain('Dropped 1 background notification');
    expect(spoken).toContain('Worker completed.');
  });

  it('keeps the executing turn reply when a second result is consumed inline', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    const active = (
      harness.coordinator as unknown as {
        active?: { workerIds: Set<string> };
      }
    ).active;
    active?.workerIds.add('worker-1');

    const chunk = (
      text: string,
      meta: Record<string, unknown>,
    ): Omit<BridgeEvent, 'v'> => ({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text },
          _meta: meta,
        },
      },
    });
    // The executing turn's own announcement, its first reply segment, then
    // a same-execution inline consumption of a task that is NOT a tracked
    // worker, then the remaining reply.
    harness.publish(
      chunk('Background agent "worker-1" completed.', {
        source: 'background_notification',
        backgroundTask: { taskId: 'worker-1', kind: 'agent' },
      }),
    );
    harness.publish(
      chunk('First half. ', { source: 'background_notification_response' }),
    );
    harness.publish(
      chunk('Background agent "worker-2" completed.', {
        source: 'background_notification',
        backgroundTask: { taskId: 'worker-2', kind: 'agent' },
      }),
    );
    harness.publish(
      chunk('Second half.', { source: 'background_notification_response' }),
    );
    harness.publish({
      type: 'background_notification_turn_complete',
      data: { sessionId: 'live-new', reason: 'end_turn' },
    });

    await waitFor(() =>
      expect(harness.realtime.sendBackendContext).toHaveBeenCalledOnce(),
    );
    // The inline consumption must not reset the accumulated reply nor re-key
    // the worker gate to the untracked task.
    expect(harness.realtime.sendBackendContext).toHaveBeenCalledWith(
      'First half. Second half.',
    );
  });

  it.each([undefined, { sessionId: 'project-chat' }])(
    'keeps Live usable while approved and denied tool permissions resolve (target: %j)',
    async (target) => {
      const harness = makeHarness();
      await harness.coordinator.start({
        target,
        epoch: 1,
        callId: 'call-1',
        mode: 'new',
      });

      harness.publish({
        type: 'permission_request',
        data: { requestId: 'permission-1', toolCall: { title: 'Run command' } },
      });
      harness.publish({
        type: 'permission_request',
        data: { requestId: 'permission-2', toolCall: { title: 'Write file' } },
      });
      await waitFor(() =>
        expect(harness.host.setPendingPermission).toHaveBeenLastCalledWith(
          1,
          true,
        ),
      );

      harness.publish({
        type: 'permission_resolved',
        data: {
          requestId: 'permission-1',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      });
      await Promise.resolve();
      expect(harness.host.setPendingPermission).toHaveBeenLastCalledWith(
        1,
        true,
      );

      harness.publish({
        type: 'permission_resolved',
        data: {
          requestId: 'permission-2',
          outcome: { outcome: 'cancelled' },
        },
      });
      await waitFor(() =>
        expect(harness.host.setPendingPermission).toHaveBeenLastCalledWith(
          1,
          false,
        ),
      );

      harness.publish({
        type: 'permission_request',
        data: {
          requestId: 'question-1',
          toolCall: {
            _meta: { qwenInteractionKind: 'user_question' },
          },
        },
      });
      await Promise.resolve();
      expect(harness.host.setPendingPermission).toHaveBeenLastCalledWith(
        1,
        false,
      );
      expect(harness.realtime.close).not.toHaveBeenCalled();
      expect(harness.host.failCall).not.toHaveBeenCalled();

      harness.callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'after-permission',
        authority: 'direct',
      });
      harness.callbacks.onOutputAudioDelta?.({
        callEpoch: 1,
        responseId: 'after-permission',
        audio: new Uint8Array([7, 0]),
      });
      expect(harness.host.sendOutputAudio).toHaveBeenLastCalledWith(
        1,
        new Uint8Array([7, 0]),
      );
    },
  );

  it('shows a permission already pending when a Live session resumes', async () => {
    const harness = makeHarness({
      pendingInteractions: [
        {
          requestId: 'permission-existing',
          kind: 'permission',
          createdAt: '2026-07-31T00:00:00.000Z',
          action: { title: 'Run command' },
          options: [],
        },
      ],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.host.setPendingPermission).toHaveBeenCalledWith(1, true);
  });

  it('persists the remaining realtime transcript without a backend turn on stop', async () => {
    const harness = makeHarness({
      transcriptTail: [
        { role: 'user', text: '最后一个问题' },
        { role: 'assistant', text: '最后一个回答' },
      ],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    const stopped = harness.coordinator.stop({ epoch: 1, callId: 'call-1' });
    await expect(stopped).resolves.toBeUndefined();

    expect(harness.bridge.appendSessionLiveTranscript).toHaveBeenCalledWith(
      'live-new',
      [
        { role: 'user', text: '最后一个问题' },
        { role: 'assistant', text: '最后一个回答' },
      ],
      'qwen3.5-omni-plus-realtime',
    );
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
    expect(harness.pendingTurns).toHaveLength(0);
    expect(harness.bridge.spawnOrAttach).toHaveBeenCalledTimes(1);
    expect(harness.bridge.killSession).not.toHaveBeenCalled();
  });

  it('waits for the provider final before closing a just-finished utterance', async () => {
    vi.useFakeTimers();
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onSpeechStarted?.({
      callEpoch: 1,
      itemId: 'input-final',
    });

    let stopped = false;
    const stop = harness.coordinator
      .stop({ epoch: 1, callId: 'call-1' })
      .then((result) => {
        stopped = true;
        return result;
      });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(harness.realtime.commitInputAudio).toHaveBeenCalledOnce();
    expect(harness.realtime.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_500);
    expect(stopped).toBe(false);
    expect(harness.realtime.close).not.toHaveBeenCalled();

    harness.callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-final',
    });
    harness.callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'input-final',
      text: '最后一个问题',
    });
    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'response-final',
      inputItemId: 'input-final',
      authority: 'direct',
    });
    harness.callbacks.onDirectTranscript?.({
      callEpoch: 1,
      entries: [
        { role: 'user', text: '最后一个问题' },
        { role: 'assistant', text: '最后一个回答' },
      ],
    });
    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'response-final',
      inputItemId: 'input-final',
      status: 'completed',
    });

    await expect(stop).resolves.toBeUndefined();
    expect(harness.bridge.appendSessionLiveTranscript).toHaveBeenCalledWith(
      'live-new',
      [
        { role: 'user', text: '最后一个问题' },
        { role: 'assistant', text: '最后一个回答' },
      ],
      'qwen3.5-omni-plus-realtime',
    );
    expect(harness.realtime.close).toHaveBeenCalledWith();
  });

  it('reports a bounded stop failure when the provider final never arrives', async () => {
    const harness = makeHarness({ gracefulStopDrainMs: 5 });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onSpeechStarted?.({
      callEpoch: 1,
      itemId: 'input-final',
    });
    harness.callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-final',
    });

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toEqual({
      error:
        'Live Voice could not confirm the final spoken input before the stop deadline.',
    });
    expect(harness.realtime.close).toHaveBeenCalledWith({
      discardPendingInput: true,
    });
  });

  it('settles the real host stop when the drain deadline fires after a fatal teardown', async () => {
    vi.useFakeTimers();
    const harness = makeHarness({ gracefulStopDrainMs: 50 });
    const { liveHost, onStop, start } = connectLiveHost(harness);
    const call = await start();
    harness.callbacks.onSpeechStarted?.({
      callEpoch: call.epoch,
      itemId: 'input-final',
    });

    harness.callbacks.onError?.(
      new QwenRealtimeError(
        'Realtime connection ended.',
        'connection_closed',
        true,
      ),
    );
    expect(onStop).toHaveBeenCalledOnce();
    expect(harness.realtime.commitInputAudio).toHaveBeenCalledOnce();
    expect(liveHost.getStatus().state).toBe('stopping');
    let settled = false;
    let outcome: unknown;
    void onStop.mock.results[0].value.then(
      (result: void | { error: string }) => {
        settled = true;
        outcome = result;
      },
    );
    await vi.advanceTimersByTimeAsync(50);

    expect.soft(settled).toBe(true);
    expect.soft(outcome).toEqual({
      error:
        'Live Voice could not confirm the final spoken input before the stop deadline.',
    });
    expect(liveHost.getStatus()).toMatchObject({
      available: true,
      state: 'error',
      message: expect.any(String),
    });
  });

  it('drains ordinary pending input and returns the real host to idle', async () => {
    vi.useFakeTimers();
    const harness = makeHarness({ gracefulStopDrainMs: 50 });
    const { liveHost, onStop, start } = connectLiveHost(harness);
    const call = await start();
    harness.callbacks.onSpeechStarted?.({
      callEpoch: call.epoch,
      itemId: 'input-final',
    });
    liveHost.stop();
    expect(liveHost.getStatus().state).toBe('stopping');
    expect(harness.realtime.commitInputAudio).toHaveBeenCalledOnce();
    harness.callbacks.onInputCommitted?.({
      callEpoch: call.epoch,
      itemId: 'input-final',
    });
    harness.callbacks.onResponseDone?.({
      callEpoch: call.epoch,
      responseId: 'response-final',
      inputItemId: 'input-final',
      status: 'completed',
    });
    await expect(onStop.mock.results[0].value).resolves.toBeUndefined();
    expect(liveHost.getStatus()).toMatchObject({
      available: true,
      state: 'idle',
    });
    expect(harness.realtime.close).toHaveBeenCalledOnce();
  });

  it.each(['no pending input', 'rejected final commit'] as const)(
    'settles reentrant stop after inactive transcript persistence (%s)',
    async (inputState) => {
      vi.useFakeTimers();
      const harness = makeHarness({
        gracefulStopDrainMs: 50,
        transcriptTail: [{ role: 'user', text: '最后一句' }],
      });
      let finishPersistence!: () => void;
      vi.spyOn(
        harness.bridge,
        'appendSessionLiveTranscript',
      ).mockImplementation(
        () => new Promise<void>((resolve) => (finishPersistence = resolve)),
      );
      const rejectedCommit = inputState === 'rejected final commit';
      harness.realtime.commitInputAudio.mockReturnValue(!rejectedCommit);
      const { liveHost, onStop, start } = connectLiveHost(harness);
      const call = await start();
      if (rejectedCommit) {
        harness.callbacks.onSpeechStarted?.({
          callEpoch: call.epoch,
          itemId: 'input-final',
        });
      }
      harness.callbacks.onError?.(
        new QwenRealtimeError(
          'Realtime connection ended.',
          'connection_closed',
          true,
        ),
      );
      let settled = false;
      void onStop.mock.results[0].value.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.bridge.appendSessionLiveTranscript).toHaveBeenCalledOnce();
      expect(harness.realtime.commitInputAudio).toHaveBeenCalledTimes(
        rejectedCommit ? 1 : 0,
      );
      expect(
        harness.bridge.setSessionLiveConversationActive,
      ).toHaveBeenLastCalledWith('live-new', false);

      finishPersistence();
      await vi.advanceTimersByTimeAsync(0);

      expect.soft(settled).toBe(true);
      expect(liveHost.getStatus()).toMatchObject({
        available: true,
        state: 'error',
        message: expect.any(String),
      });
    },
  );

  it('keeps a replacement call active when an inactive stop deadline fires', async () => {
    vi.useFakeTimers();
    const harness = makeHarness({ gracefulStopDrainMs: 50 });
    const call = { epoch: 1, callId: 'call-1', mode: 'new' as const };
    let oldStop: ReturnType<LiveSessionCoordinator['stop']> | undefined;
    harness.host.failCall.mockImplementation(() => {
      oldStop = harness.coordinator.stop(call);
      return true;
    });
    const markers = new Map<string, boolean>();
    const setActive = vi.spyOn(
      harness.bridge,
      'setSessionLiveConversationActive',
    );
    setActive.mockImplementation(async (sessionId, active) => {
      markers.set(sessionId, active);
    });
    await harness.coordinator.start(call);
    harness.callbacks.onSpeechStarted?.({
      callEpoch: 1,
      itemId: 'input-final',
    });
    harness.callbacks.onError?.(
      new QwenRealtimeError(
        'Realtime connection ended.',
        'connection_closed',
        true,
      ),
    );
    let settled = false;
    void oldStop?.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    const nextRealtime = {
      ...harness.realtime,
      callEpoch: 2,
      closed: new Promise<never>(() => undefined),
      close: vi.fn(),
    };
    harness.openRealtimeSession.mockResolvedValueOnce(nextRealtime);
    const nextCall = { epoch: 2, callId: 'call-2', mode: 'new' as const };
    await harness.coordinator.start(nextCall);
    expect(markers.get('live-new')).toBe(true);
    const markerWrites = setActive.mock.calls.length;

    await vi.advanceTimersByTimeAsync(50);

    expect.soft(settled).toBe(true);
    expect(markers.get('live-new')).toBe(true);
    expect(setActive.mock.calls.slice(markerWrites)).toEqual([]);
    expect(nextRealtime.close).not.toHaveBeenCalled();
    expect(
      harness.coordinator.pushAudio({
        ...nextCall,
        pcm16: Buffer.from([0, 0]),
      }),
    ).toBe(true);
    expect(harness.host.setCallState).toHaveBeenLastCalledWith(2, 'listening');
    harness.coordinator.dispose();
  });

  it('keeps a later call active when old transcript persistence resumes after its deadline', async () => {
    vi.useFakeTimers();
    const options = {
      gracefulStopDrainMs: 50,
      voice: 'Tina',
      transcriptTail: [{ role: 'user' as const, text: '最后一句' }],
    };
    const harness = makeHarness(options);
    let finishPersistence!: () => void;
    vi.spyOn(
      harness.bridge,
      'appendSessionLiveTranscript',
    ).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishPersistence = resolve)),
    );
    const markers = new Map<string, boolean>();
    const setActive = vi.spyOn(
      harness.bridge,
      'setSessionLiveConversationActive',
    );
    setActive.mockImplementation(async (sessionId, active) => {
      markers.set(sessionId, active);
    });
    const { liveHost, onStop, start } = connectLiveHost(harness);
    await start();
    harness.callbacks.onError?.(
      new QwenRealtimeError(
        'Realtime connection ended.',
        'connection_closed',
        true,
      ),
    );
    let settled = false;
    void onStop.mock.results[0].value.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(true);
    expect(liveHost.getStatus().state).toBe('error');

    const nextRealtime = {
      ...harness.realtime,
      closed: new Promise<never>(() => undefined),
      close: vi.fn(),
    };
    harness.openRealtimeSession.mockResolvedValueOnce(nextRealtime);
    options.voice = 'Cherry';
    const nextCall = await start();
    expect(harness.openRealtimeSession.mock.lastCall?.[0]).toMatchObject({
      voice: 'Cherry',
    });
    expect(markers.get('live-new')).toBe(true);
    const markerWrites = setActive.mock.calls.length;

    finishPersistence();
    await vi.advanceTimersByTimeAsync(0);

    expect(markers.get('live-new')).toBe(true);
    expect(setActive.mock.calls.slice(markerWrites)).toEqual([]);
    expect(nextRealtime.close).not.toHaveBeenCalled();
    expect(
      harness.coordinator.pushAudio({
        ...nextCall,
        pcm16: Buffer.from([0, 0]),
      }),
    ).toBe(true);
    expect(liveHost.getStatus().state).toBe('listening');
  });

  it('cancels the Live coordinator turn while preserving the final realtime tail', async () => {
    const harness = makeHarness({
      transcriptTail: [{ role: 'user', text: '先停下语音' }],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '执行长任务',
      activeTranscript: [{ role: 'user', text: '执行长任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    const turnSignal = vi.mocked(harness.bridge.sendPrompt).mock.calls[0][2];
    if (!turnSignal) throw new Error('Expected a Live turn signal.');
    expect(turnSignal.aborted).toBe(false);

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toBeUndefined();

    expect(turnSignal.aborted).toBe(true);
    expect(harness.bridge.appendSessionLiveTranscript).toHaveBeenCalledWith(
      'live-new',
      [{ role: 'user', text: '先停下语音' }],
      'qwen3.5-omni-plus-realtime',
    );
    expect(harness.pendingTurns).toHaveLength(1);
    expect(harness.realtime.close).toHaveBeenCalledOnce();

    await harness.finishTurn(0, []);
  });

  it('reports a final transcript persistence failure while stopping', async () => {
    const harness = makeHarness({
      transcriptTail: [{ role: 'user', text: '最后一句' }],
      transcriptPersistenceError: new Error('disk unavailable'),
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toEqual({
      error: 'Live Voice could not persist the final transcript.',
    });
  });

  it('finishes stopping when final transcript persistence never settles', async () => {
    const harness = makeHarness({
      gracefulStopDrainMs: 5,
      transcriptTail: [{ role: 'user', text: '最后一句' }],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    vi.spyOn(harness.bridge, 'appendSessionLiveTranscript').mockImplementation(
      () => new Promise<void>(() => undefined),
    );

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toEqual({
      error: 'Live Voice could not finish stopping before the stop deadline.',
    });
    expect(harness.realtime.close).toHaveBeenCalledOnce();
  });

  it('clears the retained session marker when transcript persistence outlasts the stop deadline', async () => {
    const harness = makeHarness({
      gracefulStopDrainMs: 5,
      transcriptTail: [{ role: 'user', text: '最后一句' }],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    let finishPersistence!: () => void;
    vi.spyOn(harness.bridge, 'appendSessionLiveTranscript').mockImplementation(
      () => new Promise<void>((resolve) => (finishPersistence = resolve)),
    );
    expect(
      harness.bridge.setSessionLiveConversationActive,
    ).toHaveBeenCalledWith('live-new', true);

    vi.spyOn(
      harness.bridge,
      'setSessionLiveConversationActive',
    ).mockImplementation(() => new Promise<void>(() => undefined));

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toEqual({
      error: 'Live Voice could not finish stopping before the stop deadline.',
    });
    expect(
      harness.bridge.setSessionLiveConversationActive,
    ).toHaveBeenCalledWith('live-new', false);
    finishPersistence();
    await waitFor(() =>
      expect(
        harness.bridge.setSessionLiveConversationActive,
      ).toHaveBeenCalledWith('live-new', false),
    );
    expect(harness.bridge.killSession).not.toHaveBeenCalled();
    expect(harness.realtime.close).toHaveBeenCalledOnce();
  });

  it('clears provider checking when a call stops during preparation', async () => {
    let finishPreparation: (() => void) | undefined;
    buildRealtimeStartupContext.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishPreparation = () =>
            resolve('<startup_context>ready</startup_context>');
        }),
    );
    const harness = makeHarness();
    const initialCalls = buildRealtimeStartupContext.mock.calls.length;
    const starting = harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    await waitFor(() =>
      expect(buildRealtimeStartupContext.mock.calls.length).toBe(
        initialCalls + 1,
      ),
    );
    expect(harness.host.setProviderReachability).toHaveBeenLastCalledWith({
      state: 'checking',
    });

    await harness.coordinator.stop({ epoch: 1, callId: 'call-1' });
    expect(harness.host.setProviderReachability).toHaveBeenLastCalledWith(
      undefined,
    );
    finishPreparation?.();
    await starting;

    await harness.coordinator.start({
      epoch: 2,
      callId: 'call-2',
      mode: 'new',
    });
    expect(harness.host.setCallState).toHaveBeenCalledWith(2, 'listening');
  });

  it('finishes stopping when clearing the Live session marker never settles', async () => {
    const harness = makeHarness({ gracefulStopDrainMs: 5 });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    vi.spyOn(
      harness.bridge,
      'setSessionLiveConversationActive',
    ).mockImplementation(() => new Promise<void>(() => undefined));

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toEqual({
      error: 'Live Voice could not finish stopping before the stop deadline.',
    });
    expect(harness.realtime.close).toHaveBeenCalledOnce();
  });

  it('reports the message of a rejection that is not an Error', async () => {
    const harness = makeHarness({
      providerError: {
        code: -32000,
        message: 'Authentication required: authenticate first.',
      },
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.host.failCall).toHaveBeenCalledWith(
      1,
      'Live Voice failed to start: Authentication required: authenticate first.',
    );
  });

  it('describes a rejection that carries no message at all', async () => {
    const harness = makeHarness({ providerError: { code: -32603 } });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.host.failCall).toHaveBeenCalledWith(
      1,
      'Live Voice failed to start: {"code":-32603}',
    );
  });

  it('reports provider configuration failures without retrying', async () => {
    const harness = makeHarness({
      providerError: new QwenRealtimeError(
        'Invalid API key.',
        'invalid_api_key',
        true,
        { kind: 'configuration' },
      ),
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.openRealtimeSession).toHaveBeenCalledOnce();
    expect(harness.host.failCall).toHaveBeenCalledWith(
      1,
      'Live Voice failed to start: Invalid API key.',
    );
    expect(harness.host.setProviderReachability).toHaveBeenLastCalledWith({
      state: 'unavailable',
      blocker: 'provider_config',
      message: 'Live Voice failed to start: Invalid API key.',
    });
  });
});

describe('Live screen feed call lifecycle', () => {
  const call = { epoch: 1, callId: 'call-1', mode: 'new' as const };
  const start = {
    type: 'host.screen_feed_start' as const,
    epoch: 1,
    feedId: 'feed-1',
  };
  const frame = (image: string, feedId = 'feed-1') => ({
    type: 'host.screen_feed_frame' as const,
    epoch: 1,
    feedId,
    image,
  });
  const audio = { epoch: 1, callId: 'call-1', pcm16: Buffer.alloc(4) };

  it('uses the voice connection, retaining only the latest frame until audio starts', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    harness.coordinator.handleScreenFeed({ ...start, epoch: 0 });
    expect(harness.host.setScreenFeedState).not.toHaveBeenCalled();
    harness.coordinator.handleScreenFeed(start);
    expect(harness.host.setScreenFeedState).toHaveBeenLastCalledWith(
      1,
      'feed-1',
      'starting',
    );
    harness.coordinator.handleScreenFeed(frame('old'));
    harness.coordinator.handleScreenFeed(frame('latest'));
    expect(harness.realtime.pushImage).not.toHaveBeenCalled();
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledExactlyOnceWith(
      'latest',
    );
    expect(harness.host.setScreenFeedState).toHaveBeenLastCalledWith(
      1,
      'feed-1',
      'streaming',
    );
    expect(harness.openRealtimeSession).toHaveBeenCalledOnce();
    expect(harness.realtime.speakToUser).not.toHaveBeenCalled();
    expect(harness.realtime.commitInputAudio).not.toHaveBeenCalled();
    harness.coordinator.dispose();
  });

  it('discards pending frames on replacement, explicit stop and call stop', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    harness.coordinator.handleScreenFeed(start);
    harness.coordinator.handleScreenFeed(frame('old'));
    harness.coordinator.handleScreenFeed({ ...start, feedId: 'feed-2' });
    harness.coordinator.handleScreenFeed(frame('stale'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).not.toHaveBeenCalled();
    harness.coordinator.handleScreenFeed(frame('current', 'feed-2'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledExactlyOnceWith(
      'current',
    );
    harness.coordinator.handleScreenFeed({
      type: 'host.screen_feed_stop',
      epoch: 1,
      feedId: 'feed-2',
    });
    expect(harness.realtime.sendBackendContext).toHaveBeenLastCalledWith(
      expect.stringContaining('historical'),
    );
    harness.coordinator.handleScreenFeed(frame('after-stop', 'feed-2'));
    expect(harness.realtime.pushImage).toHaveBeenCalledOnce();
    harness.coordinator.handleScreenFeed({ ...start, feedId: 'feed-3' });
    const stopping = harness.coordinator.stop(call);
    harness.coordinator.handleScreenFeed(frame('after-call', 'feed-3'));
    expect(harness.realtime.pushImage).toHaveBeenCalledOnce();
    await stopping;
  });

  it('bounds burst traffic and continues static frames without requesting speech', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    vi.useFakeTimers();
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(start);
    harness.coordinator.handleScreenFeed(frame('same'));
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(frame('burst'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    harness.coordinator.handleScreenFeed(frame('same'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledTimes(2);
    expect(harness.realtime.speakToUser).not.toHaveBeenCalled();
    harness.coordinator.dispose();
  });

  it('waits for fresh audio even after earlier audio and keeps only the latest paused frame', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(start);
    harness.coordinator.handleScreenFeed(frame('old'));
    harness.coordinator.handleScreenFeed(frame('latest'));
    expect(harness.realtime.pushImage).not.toHaveBeenCalled();
    harness.realtime.pushAudio.mockReturnValueOnce(false);
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).not.toHaveBeenCalled();
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledExactlyOnceWith(
      'latest',
    );
    const audioOrder =
      harness.realtime.pushAudio.mock.invocationCallOrder.at(-1)!;
    expect(
      harness.realtime.pushImage.mock.invocationCallOrder[0],
    ).toBeGreaterThan(audioOrder);
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledOnce();
    harness.coordinator.dispose();
  });

  it('retains the latest rate-limited frame until eligible audio arrives', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    vi.useFakeTimers();
    harness.coordinator.handleScreenFeed(start);
    harness.coordinator.handleScreenFeed(frame('first'));
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(frame('superseded'));
    harness.coordinator.pushAudio(audio);
    await vi.advanceTimersByTimeAsync(500);
    harness.coordinator.handleScreenFeed(frame('latest'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledExactlyOnceWith('first');
    await vi.advanceTimersByTimeAsync(400);
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage.mock.calls).toEqual([
      ['first'],
      ['latest'],
    ]);
    harness.coordinator.handleScreenFeed(frame('stopped'));
    harness.coordinator.handleScreenFeed({
      type: 'host.screen_feed_stop',
      epoch: 1,
      feedId: 'feed-1',
    });
    await vi.advanceTimersByTimeAsync(1000);
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledTimes(2);
    harness.coordinator.dispose();
  });

  it('clears queued image when no more frames arrive', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    vi.useFakeTimers();
    harness.coordinator.handleScreenFeed(start);
    harness.coordinator.handleScreenFeed(frame('abandoned'));
    await vi.advanceTimersByTimeAsync(15000);
    expect(harness.host.setScreenFeedState).toHaveBeenLastCalledWith(
      1,
      'feed-1',
      'error',
      expect.stringContaining('stopped arriving'),
    );
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).not.toHaveBeenCalled();
    expect(harness.host.failCall).not.toHaveBeenCalled();
    harness.coordinator.dispose();
  });

  it('does not retain a provider-rejected frame for later replay', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(start);
    harness.realtime.pushImage.mockReturnValueOnce(false);
    harness.coordinator.handleScreenFeed(frame('dropped'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledExactlyOnceWith(
      'dropped',
    );
    expect(harness.host.failCall).not.toHaveBeenCalled();
    harness.coordinator.dispose();
  });

  it('stops only the feed when image transport throws', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(start);
    harness.realtime.pushImage.mockImplementation(() => {
      throw new Error('socket');
    });
    harness.coordinator.handleScreenFeed(frame('rejected'));
    expect(() => harness.coordinator.pushAudio(audio)).not.toThrow();
    expect(harness.host.setScreenFeedState).toHaveBeenLastCalledWith(
      1,
      'feed-1',
      'error',
      expect.any(String),
    );
    expect(harness.host.failCall).not.toHaveBeenCalled();
    harness.coordinator.dispose();
  });
});
