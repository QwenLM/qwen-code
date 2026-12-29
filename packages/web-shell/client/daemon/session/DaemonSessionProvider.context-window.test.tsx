/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonEvent,
  DaemonSessionContextStatus,
} from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  type DaemonConnectionState,
  type DaemonSessionActions,
  type DaemonSessionProviderProps,
} from './DaemonSessionProvider.js';
import {
  createDeferred,
  reasoningConfigOptions,
} from '../../test/daemon-session-actions';

type MockSession = {
  sessionId: string;
  clientId: string;
  workspaceCwd: string;
  eventEpoch: string;
  lastEventId: number;
  replaySnapshotComplete: boolean;
  replaySnapshot: {
    compactedReplay: DaemonEvent[];
    liveJournal: DaemonEvent[];
  };
  session: {
    sessionId: string;
    workspaceCwd: string;
  };
  client: InstanceType<typeof sdkMocks.MockDaemonClient>;
  events: ReturnType<typeof vi.fn>;
  context: ReturnType<typeof vi.fn>;
  supportedCommands: ReturnType<typeof vi.fn>;
  setModel: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
  consumeReplaySnapshot: ReturnType<typeof vi.fn>;
  getReplayEvents: ReturnType<typeof vi.fn>;
};

const sdkMocks = vi.hoisted(() => {
  const capabilities = vi.fn();
  const workspaceProviders = vi.fn();
  const workspaceSkills = vi.fn();
  const workspaceGit = vi.fn();
  const sessions: MockSession[] = [];

  class MockDaemonClient {
    capabilities = capabilities;
    workspaceProviders = workspaceProviders;
    workspaceSkills = workspaceSkills;
    workspaceGit = workspaceGit;
    workspaceByCwd = vi.fn(() => this);
    dispose = vi.fn();
  }

  class MockDaemonSessionClient {
    static createOrAttach = vi.fn(async () => {
      const next = sessions.shift();
      if (!next) throw new Error('No mock session queued');
      return next;
    });
  }

  return {
    capabilities,
    workspaceProviders,
    workspaceSkills,
    workspaceGit,
    sessions,
    MockDaemonClient,
    MockDaemonSessionClient,
    reset() {
      sessions.length = 0;
      capabilities.mockReset();
      capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [],
      });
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
        workspaceCwd: '/mock-workspace',
        skills: [],
      });
      workspaceGit.mockReset();
      workspaceGit.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        branch: null,
      });
      MockDaemonSessionClient.createOrAttach.mockClear();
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

function createMockSession(contextImpl: ReturnType<typeof vi.fn>): MockSession {
  const client = new sdkMocks.MockDaemonClient();
  return {
    sessionId: 'lazy-session',
    clientId: 'client-1',
    workspaceCwd: '/mock-workspace',
    eventEpoch: 'epoch-1',
    lastEventId: 0,
    replaySnapshotComplete: true,
    replaySnapshot: {
      compactedReplay: [],
      liveJournal: [],
    },
    session: {
      sessionId: 'lazy-session',
      workspaceCwd: '/mock-workspace',
    },
    client,
    events: vi.fn((opts?: { signal?: AbortSignal }) => {
      const waitForAbort = () =>
        new Promise<IteratorResult<DaemonEvent>>((resolve) => {
          const finish = () => resolve({ done: true, value: undefined });
          if (opts?.signal?.aborted) {
            finish();
            return;
          }
          opts?.signal?.addEventListener('abort', finish, { once: true });
        });
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        next: waitForAbort,
        return: async () => ({ done: true as const, value: undefined }),
        throw: async (err: unknown) => {
          throw err;
        },
      };
    }),
    context: contextImpl,
    supportedCommands: vi.fn(async () => ({
      v: 1 as const,
      sessionId: 'lazy-session',
      availableCommands: [],
      availableSkills: [],
    })),
    setModel: vi.fn(async () => ({})),
    detach: vi.fn(async () => undefined),
    consumeReplaySnapshot: vi.fn(() => ({
      compactedReplay: [],
      liveJournal: [],
    })),
    getReplayEvents: vi.fn(() => []),
  };
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe('DaemonSessionProvider context window hydration', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    sdkMocks.reset();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
  });

  async function renderWithProvider(
    children: ReactNode,
    props: Partial<DaemonSessionProviderProps> = {},
  ) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          {...props}
        >
          {children}
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
  }

  it('hydrates contextWindow when first-prompt model selection supersedes attach metadata', async () => {
    const initialContext = createDeferred<DaemonSessionContextStatus>();
    const selectedContext: DaemonSessionContextStatus = {
      v: 1,
      sessionId: 'lazy-session',
      workspaceCwd: '/mock-workspace',
      state: {
        models: {
          currentModelId: 'qwen3.8-max',
          availableModels: [
            {
              modelId: 'qwen3.8-max',
              name: 'Qwen 3.8 Max',
              _meta: { contextLimit: 65_536 },
            },
          ],
        },
        configOptions: reasoningConfigOptions('medium'),
      },
    };
    const contextFn = vi
      .fn()
      .mockReturnValueOnce(initialContext.promise)
      .mockResolvedValue(selectedContext);
    sdkMocks.sessions.push(createMockSession(contextFn));

    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { sessionId: undefined });
    expect(actions).toBeDefined();
    await act(async () => {
      await actions!.createSession();
    });
    let attach: Promise<void> | undefined;
    act(() => {
      attach = actions!.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;
    expect(contextFn).toHaveBeenCalledOnce();

    await act(async () => {
      await actions!.setModel('qwen3.8-max');
      initialContext.resolve({
        ...selectedContext,
        state: { models: { currentModelId: 'old-model' } },
      });
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('qwen3.8-max');
    expect(connection?.reasoning?.effort).toBe('medium');
    expect(connection?.contextWindow).toBe(65_536);
  });
});
