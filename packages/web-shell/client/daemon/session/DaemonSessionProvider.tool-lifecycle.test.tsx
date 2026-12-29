/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonSessionProvider,
  useDaemonConnection,
  useDaemonPromptStatus,
  type DaemonConnectionState,
  type DaemonPromptStatus,
} from './DaemonSessionProvider.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface FakeEventStream {
  push: (event: Record<string, unknown>) => void;
  close: () => void;
  iterate: (opts?: {
    signal?: AbortSignal;
  }) => AsyncGenerator<Record<string, unknown>, void, unknown>;
}

function createFakeEventStream(): FakeEventStream {
  const queue: Array<Record<string, unknown>> = [];
  let closed = false;
  let notify: (() => void) | null = null;

  const wake = () => {
    const fn = notify;
    notify = null;
    fn?.();
  };

  return {
    push(event) {
      queue.push(event);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    async *iterate({ signal }: { signal?: AbortSignal } = {}) {
      const onAbort = () => wake();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        while (!signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          if (closed) return;
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}

const sdkMocks = vi.hoisted(() => {
  const load = vi.fn();
  const resume = vi.fn();
  const createOrAttach = vi.fn();
  const capabilities = vi.fn();
  const brand = vi.fn();
  const workspaceProviders = vi.fn();
  const workspaceSkills = vi.fn();
  const workspaceConfigSkills = vi.fn();
  const workspaceRuntimeSkills = vi.fn();
  const workspaceMcp = vi.fn();
  const workspaceGit = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const workspaceByCwd = vi.fn();
  const getPendingPrompts = vi.fn();
  const getSessionTranscriptPage = vi.fn();

  class MockDaemonClient {
    capabilities = capabilities;
    brand = brand;
    workspaceProviders = workspaceProviders;
    workspaceSkills = workspaceSkills;
    workspaceConfigSkills = workspaceConfigSkills;
    workspaceRuntimeSkills = workspaceRuntimeSkills;
    workspaceMcp = workspaceMcp;
    workspaceGit = workspaceGit;
    listWorkspaceSessions = listWorkspaceSessions;
    workspaceByCwd = workspaceByCwd;
    getPendingPrompts = getPendingPrompts;
    getSessionTranscriptPage = getSessionTranscriptPage;
    dispose = vi.fn();
  }

  class MockDaemonSessionClient {
    static load = load;
    static resume = resume;
    static createOrAttach = createOrAttach;
  }

  return {
    load,
    resume,
    createOrAttach,
    capabilities,
    brand,
    workspaceProviders,
    workspaceByCwd,
    getPendingPrompts,
    MockDaemonClient,
    MockDaemonSessionClient,
    reset() {
      load.mockReset();
      resume.mockReset();
      createOrAttach.mockReset();
      capabilities.mockReset();
      capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_recovery'],
      });
      brand.mockReset();
      brand.mockResolvedValue({});
      workspaceProviders.mockReset();
      workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
      workspaceSkills.mockReset();
      workspaceSkills.mockResolvedValue({
        v: 1,
        initialized: true,
        skills: [],
      });
      workspaceConfigSkills.mockReset();
      workspaceConfigSkills.mockResolvedValue({
        v: 1,
        initialized: true,
        skills: [],
      });
      workspaceRuntimeSkills.mockReset();
      workspaceRuntimeSkills.mockResolvedValue({
        v: 1,
        initialized: true,
        skills: [],
      });
      workspaceMcp.mockReset();
      workspaceMcp.mockResolvedValue({ v: 1, servers: [] });
      workspaceGit.mockReset();
      workspaceGit.mockResolvedValue({ v: 2, branch: 'main' });
      listWorkspaceSessions.mockReset();
      listWorkspaceSessions.mockResolvedValue([]);
      workspaceByCwd.mockReset();
      workspaceByCwd.mockImplementation(() => ({
        workspaceProviders,
        workspaceSkills,
        workspaceConfigSkills,
        workspaceRuntimeSkills,
        workspaceGit,
        workspaceMcp,
        listWorkspaceSessions,
      }));
      getPendingPrompts.mockReset();
      getPendingPrompts.mockResolvedValue({ prompts: [] });
      getSessionTranscriptPage.mockReset();
      getSessionTranscriptPage.mockResolvedValue({
        events: [],
        hasMore: false,
      });
    },
  };
});

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/sdk/daemon')>();
  return {
    ...actual,
    DaemonClient: sdkMocks.MockDaemonClient,
    DaemonSessionClient: sdkMocks.MockDaemonSessionClient,
  };
});

async function flush() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function validLifecycleEnvelope(opts: {
  id: number;
  callId: string;
  toolName: string;
  subagentId?: string;
}) {
  return {
    id: opts.id,
    v: 1,
    type: 'session_update',
    sessionId: 'session-a',
    data: {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: opts.callId,
        _meta: {
          toolLifecycle: {
            v: 1,
            kind: 'tool',
            sessionId: 'session-a',
            executionId: `exec-${opts.id}`,
            callId: opts.callId,
            toolName: opts.toolName,
            ...(opts.subagentId ? { subagentId: opts.subagentId } : {}),
            phase: 'ended',
            executionStatus: 'success',
            startedAt: 100,
            endedAt: 120,
            executionDurationMs: 20,
            outcome: 'success',
          },
        },
      },
    },
  };
}

describe('DaemonSessionProvider nameOnly tool lifecycle handling (#16442)', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let stream: FakeEventStream;
  let probe: {
    promptStatus: DaemonPromptStatus;
    connection: DaemonConnectionState;
  } | null = null;

  beforeEach(() => {
    sdkMocks.reset();
    probe = null;
    stream = createFakeEventStream();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
  });

  afterEach(() => {
    stream.close();
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    vi.unstubAllGlobals();
  });

  function Probe() {
    probe = {
      promptStatus: useDaemonPromptStatus(),
      connection: useDaemonConnection(),
    };
    return null;
  }

  async function mountSession(opts: { canContinue?: boolean } = {}) {
    const loadSession = async (client: unknown, sessionId: string) => ({
      sessionId,
      workspaceCwd: '/mock-workspace',
      clientId: 'client-1',
      eventEpoch: 'epoch-1',
      state: {},
      replaySnapshot: { compactedReplay: [], liveJournal: [] },
      session: {
        sessionId,
        workspaceCwd: '/mock-workspace',
        clientId: 'client-1',
      },
      client,
      lastEventId: 0,
      setLastEventId: vi.fn(),
      context: vi.fn().mockResolvedValue({
        v: 1,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        ...(opts.canContinue
          ? {
              recovery: {
                kind: 'interrupted_prompt' as const,
                canContinue: true,
              },
            }
          : {}),
      }),
      subscribeGeneratedUiRevocation: vi.fn(() => () => {}),
      supportedCommands: vi.fn().mockResolvedValue({
        v: 1,
        sessionId,
        availableCommands: [],
        availableSkills: [],
      }),
      goal: vi.fn().mockResolvedValue({ v: 1, goal: null }),
      getTranscriptPage: vi.fn().mockResolvedValue({
        events: [],
        hasMore: false,
      }),
      getTurnIndexPage: vi.fn().mockResolvedValue({
        v: 1,
        sessionId,
        snapshot: 'snap-1',
        entries: [],
        hasMore: false,
      }),
      detach: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      events: (args?: { signal?: AbortSignal }) => stream.iterate(args),
    });

    sdkMocks.load.mockImplementation(loadSession);
    sdkMocks.resume.mockImplementation(loadSession);
    sdkMocks.createOrAttach.mockImplementation(loadSession);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          token="token-a"
          sessionId="session-a"
          workspaceCwd="/mock-workspace"
          autoConnect
          autoReconnect={false}
        >
          <Probe />
        </DaemonSessionProvider>,
      );
    });

    await act(async () => {
      stream.push({
        id: 1,
        v: 1,
        type: 'replay_complete',
        sessionId: 'session-a',
        data: { replayedCount: 0 },
      });
      await flush();
    });
  }

  it('ignores schema-valid nameOnly lifecycle frames after turn_complete while real tool updates still flip to streaming', async () => {
    await mountSession();

    await act(async () => {
      stream.push({
        id: 2,
        v: 1,
        type: 'session_update',
        sessionId: 'session-a',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Working' },
          },
        },
      });
      await flush();
    });
    expect(probe?.promptStatus).toBe('streaming');

    await act(async () => {
      stream.push({
        id: 3,
        v: 1,
        type: 'turn_complete',
        sessionId: 'session-a',
        data: { stopReason: 'end_turn' },
      });
      await flush();
    });
    expect(probe?.promptStatus).toBe('idle');

    // Schema-valid nameOnly lifecycle frames (main + background subagent) must leave promptStatus idle.
    await act(async () => {
      stream.push(
        validLifecycleEnvelope({
          id: 4,
          callId: 'call-main',
          toolName: 'read_file',
        }),
      );
      stream.push(
        validLifecycleEnvelope({
          id: 5,
          callId: 'call-sub',
          toolName: 'grep_search',
          subagentId: 'subagent-bg',
        }),
      );
      await flush();
    });
    expect(probe?.promptStatus).toBe('idle');

    // Positive control: a real status-bearing tool update still flips idle -> streaming.
    await act(async () => {
      stream.push({
        id: 6,
        v: 1,
        type: 'session_update',
        sessionId: 'session-a',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-real',
            status: 'in_progress',
            _meta: { toolName: 'read_file' },
          },
        },
      });
      await flush();
    });
    expect(probe?.promptStatus).toBe('streaming');
  });

  it('does not clear recovery.canContinue on a stray nameOnly lifecycle frame', async () => {
    await mountSession({ canContinue: true });
    expect(probe?.connection.context?.recovery?.canContinue).toBe(true);

    await act(async () => {
      stream.push(
        validLifecycleEnvelope({
          id: 2,
          callId: 'call-stray',
          toolName: 'read_file',
          subagentId: 'subagent-bg',
        }),
      );
      await flush();
    });
    expect(probe?.connection.context?.recovery?.canContinue).toBe(true);

    // Positive control: a real tool activity event still clears recovery.canContinue.
    await act(async () => {
      stream.push({
        id: 3,
        v: 1,
        type: 'session_update',
        sessionId: 'session-a',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-real',
            status: 'in_progress',
            _meta: { toolName: 'read_file' },
          },
        },
      });
      await flush();
    });
    expect(probe?.connection.context?.recovery?.canContinue).toBe(false);
  });
});
