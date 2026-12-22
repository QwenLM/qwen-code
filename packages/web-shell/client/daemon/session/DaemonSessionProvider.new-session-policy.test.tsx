/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceProvidersStatus } from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonConnection,
  type DaemonConnectionState,
  type DaemonSessionProviderProps,
} from './DaemonSessionProvider.js';

const sdkMocks = vi.hoisted(() => {
  const capabilities = vi.fn();
  const workspaceProviders = vi.fn();
  const scopedWorkspaceProviders = vi.fn();
  const workspaceByCwd = vi.fn();
  const getStandaloneSessionOptions = vi.fn();
  const loadSession = vi.fn();

  class MockDaemonClient {
    capabilities = capabilities;
    workspaceProviders = workspaceProviders;
    workspaceByCwd = workspaceByCwd;
    getStandaloneSessionOptions = getStandaloneSessionOptions;
    dispose = vi.fn();
  }

  class MockDaemonSessionClient {
    static load = loadSession;
  }

  return {
    capabilities,
    workspaceProviders,
    scopedWorkspaceProviders,
    workspaceByCwd,
    getStandaloneSessionOptions,
    loadSession,
    MockDaemonClient,
    MockDaemonSessionClient,
    reset() {
      capabilities.mockReset();
      capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['standalone_session_options_v1'],
      });
      workspaceProviders.mockReset();
      workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
      scopedWorkspaceProviders.mockReset();
      scopedWorkspaceProviders.mockResolvedValue({
        v: 1,
        initialized: true,
        providers: [],
      });
      workspaceByCwd.mockReset();
      workspaceByCwd.mockImplementation(() => ({
        workspaceProviders: scopedWorkspaceProviders,
      }));
      getStandaloneSessionOptions.mockReset();
      getStandaloneSessionOptions.mockResolvedValue({
        v: 1,
        initialized: true,
        current: { modelId: 'alpha(openai)' },
        providers: [
          {
            kind: 'model_provider',
            status: 'ok',
            authType: 'openai',
            current: true,
            models: [
              {
                modelId: 'alpha(openai)',
                baseModelId: 'alpha',
                name: 'Alpha',
                isCurrent: true,
              },
            ],
          },
        ],
      });
      loadSession.mockReset();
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

function makeProvidersWithPolicy(
  newSessionPolicy?: DaemonWorkspaceProvidersStatus['newSessionPolicy'],
): DaemonWorkspaceProvidersStatus {
  return {
    v: 1,
    workspaceCwd: '/mock-workspace',
    initialized: true,
    current: { modelId: 'alpha(openai)' },
    ...(newSessionPolicy ? { newSessionPolicy } : {}),
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'alpha(openai)',
            baseModelId: 'alpha',
            name: 'Alpha',
            isCurrent: true,
            contextLimit: 128_000,
          },
          {
            modelId: 'beta(openai)',
            baseModelId: 'beta',
            name: 'Beta',
            isCurrent: false,
            contextLimit: 512_000,
          },
        ],
      },
    ],
  };
}

describe('DaemonSessionProvider newSessionPolicy', () => {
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
          autoConnect
          prefetchGitBranch={false}
          prefetchSkills={false}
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

  it('aligns welcome currentModel and contextWindow to pinned newSessionPolicy without mutating providers.current', async () => {
    const policy = {
      modelMode: 'pinned' as const,
      modelId: 'beta(openai)',
      modelScope: 'workspace' as const,
      effortMode: 'high' as const,
      reasoningEffort: 'high' as const,
      effortScope: 'workspace' as const,
    };
    sdkMocks.workspaceProviders.mockResolvedValue(
      makeProvidersWithPolicy(policy),
    );

    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      sessionId: undefined,
      workspaceCwd: '/mock-workspace',
    });

    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.currentModel).toBe('beta(openai)');
    expect(connection?.contextWindow).toBe(512_000);
    expect(connection?.newSessionPolicy).toEqual(policy);
    expect(connection?.providers?.current?.modelId).toBe('alpha(openai)');
    expect(
      connection?.providers?.providers[0]?.models.find(
        (m) => m.modelId === 'alpha(openai)',
      )?.isCurrent,
    ).toBe(true);
    expect(
      connection?.providers?.providers[0]?.models.find(
        (m) => m.modelId === 'beta(openai)',
      )?.isCurrent,
    ).toBe(false);
  });

  it('falls back to providers.current when pinned policy model is not in the available list', async () => {
    const policy = {
      modelMode: 'pinned' as const,
      modelId: 'missing(openai)',
      modelScope: 'workspace' as const,
      effortMode: 'default' as const,
    };
    sdkMocks.workspaceProviders.mockResolvedValue(
      makeProvidersWithPolicy(policy),
    );

    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      sessionId: undefined,
      workspaceCwd: '/mock-workspace',
    });

    expect(connection?.currentModel).toBe('alpha(openai)');
    expect(connection?.contextWindow).toBe(128_000);
    expect(connection?.newSessionPolicy).toEqual(policy);
  });

  it('clears newSessionPolicy when switching welcome draft to standalone', async () => {
    const policy = {
      modelMode: 'pinned' as const,
      modelId: 'beta(openai)',
      modelScope: 'workspace' as const,
      effortMode: 'default' as const,
    };
    sdkMocks.workspaceProviders.mockResolvedValue(
      makeProvidersWithPolicy(policy),
    );

    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      sessionId: undefined,
      workspaceCwd: '/mock-workspace',
    });
    expect(connection?.newSessionPolicy).toEqual(policy);
    expect(connection?.currentModel).toBe('beta(openai)');

    await act(async () => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionContext={{ kind: 'standalone' }}
          prefetchGitBranch={false}
          prefetchSkills={false}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
      await flushPromises();
    });

    expect(connection?.newSessionPolicy).toBeUndefined();
    expect(connection?.currentModel).toBe('alpha(openai)');
  });

  it('does not override an existing session currentModel with newSessionPolicy', async () => {
    const policy = {
      modelMode: 'pinned' as const,
      modelId: 'beta(openai)',
      modelScope: 'workspace' as const,
      effortMode: 'high' as const,
      reasoningEffort: 'high' as const,
      effortScope: 'workspace' as const,
    };
    sdkMocks.workspaceProviders.mockResolvedValue(
      makeProvidersWithPolicy(policy),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    try {
      sdkMocks.loadSession.mockImplementation(
        async (client: unknown, sessionId: string) => ({
          sessionId,
          workspaceCwd: '/mock-workspace',
          clientId: 'client-1',
          eventEpoch: 'epoch-1',
          state: {},
          replaySnapshot: { compactedReplay: [], liveJournal: [] },
          session: { sessionId, workspaceCwd: '/mock-workspace' },
          client,
          lastEventId: 0,
          setLastEventId: vi.fn(),
          subscribeGeneratedUiRevocation: () => () => {},
          context: vi.fn().mockResolvedValue({
            v: 1,
            sessionId,
            workspaceCwd: '/mock-workspace',
            state: {
              models: {
                currentModelId: 'alpha(openai)',
                availableModels: [
                  { modelId: 'alpha(openai)', name: 'Alpha' },
                  { modelId: 'beta(openai)', name: 'Beta' },
                ],
              },
            },
          }),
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
          async *events({ signal }: { signal?: AbortSignal } = {}) {
            yield {
              id: 1,
              type: 'replay_complete',
              sessionId,
              data: { replayedCount: 0 },
            };
            await new Promise<void>((resolve) => {
              if (signal?.aborted) {
                resolve();
                return;
              }
              signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
          },
          detach: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
        }),
      );

      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, {
        sessionId: 'existing-session',
        workspaceCwd: '/mock-workspace',
      });

      expect(connection?.sessionId).toBe('existing-session');
      expect(connection?.currentModel).toBe('alpha(openai)');
      expect(connection?.newSessionPolicy).toEqual(policy);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}
