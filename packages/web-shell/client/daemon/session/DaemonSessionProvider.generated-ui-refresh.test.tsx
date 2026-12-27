/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useContext, type ContextType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  McpAppGeneratedUiContext,
  McpAppGeneratedUiOwnerContext,
} from '../../mcpAppHostContext.js';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  type DaemonConnectionState,
  type DaemonSessionActions,
} from './DaemonSessionProvider.js';
import { isGeneratedUiCurrent } from './generated-ui-policy.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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
        features: [],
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

async function flushPromises() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe('Generated UI policy ownership', () => {
  it('keeps current ownership for a separately allocated equivalent policy', () => {
    const captured = { version: 1 as const, enabled: true };
    const equivalentRefresh = { ...captured };

    expect(equivalentRefresh).not.toBe(captured);
    expect(isGeneratedUiCurrent(captured, equivalentRefresh)).toBe(true);
  });
});

describe('DaemonSessionProvider Generated UI context refreshes', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let cloneSdkContextResponses = false;
  let probe: {
    owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
    receipt: ContextType<typeof McpAppGeneratedUiContext>;
    actions: DaemonSessionActions;
    connection: DaemonConnectionState;
  } | null = null;

  beforeEach(() => {
    sdkMocks.reset();
    cloneSdkContextResponses = false;
    probe = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
  });

  afterEach(() => {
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
      owner: useContext(McpAppGeneratedUiOwnerContext),
      receipt: useContext(McpAppGeneratedUiContext),
      actions: useDaemonActions(),
      connection: useDaemonConnection(),
    };
    return null;
  }

  async function mountWithRealSdkContextReader(
    sessionContext: () => Promise<{
      v: 1;
      sessionId: string;
      workspaceCwd: string;
      state: Record<string, unknown>;
    }>,
  ) {
    const sdk = await vi.importActual<typeof import('@qwen-code/sdk/daemon')>(
      '@qwen-code/sdk/daemon',
    );
    const loadSession = async (client: unknown, sessionId: string) => {
      Object.assign(client as Record<string, unknown>, { sessionContext });
      const reader = new sdk.DaemonSessionClient({
        client: client as InstanceType<typeof sdk.DaemonClient>,
        session: {
          sessionId,
          workspaceCwd: '/mock-workspace',
          clientId: 'client-1',
          generatedUi: { version: 1, enabled: true },
        },
      });
      return {
        sessionId,
        workspaceCwd: '/mock-workspace',
        clientId: 'client-1',
        eventEpoch: 'epoch-1',
        state: {},
        replaySnapshot: { compactedReplay: [], liveJournal: [] },
        session: reader.session,
        client,
        lastEventId: 0,
        setLastEventId: vi.fn(),
        context: vi.fn(async () => {
          const context = await reader.context();
          if (cloneSdkContextResponses && reader.session.generatedUi) {
            reader.session.generatedUi = {
              ...reader.session.generatedUi,
            };
          }
          return cloneSdkContextResponses ? structuredClone(context) : context;
        }),
        subscribeGeneratedUiRevocation:
          reader.subscribeGeneratedUiRevocation.bind(reader),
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
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      };
    };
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
      await flushPromises();
    });
    expect(probe?.connection.error).toBeUndefined();
    expect(probe?.connection.status).toBe('connected');
  }

  it('keeps owner current across cloned but equivalent Generated Ui context refreshes', async () => {
    cloneSdkContextResponses = true;
    let reason = 'same-policy';
    const sessionContext = vi.fn(async () => ({
      v: 1 as const,
      sessionId: 'session-a',
      workspaceCwd: '/mock-workspace',
      state: {
        _meta: {
          generatedUi: { version: 1, enabled: true, reason },
        },
      },
    }));
    await mountWithRealSdkContextReader(sessionContext);
    await act(async () => {
      await probe!.actions.getContext();
    });
    const before = probe!.receipt?.status;
    expect(before?.enabled).toBe(true);
    const captured = probe!.owner!.source.captureOwner();
    expect(captured.isCurrent()).toBe(true);

    await act(async () => {
      await probe!.actions.getContext();
    });
    expect(sessionContext).toHaveBeenCalled();
    expect(probe!.receipt?.status).toMatchObject({
      version: 1,
      enabled: true,
      reason,
    });
    expect(probe!.receipt?.status).not.toBe(before);
    expect(captured.isCurrent()).toBe(true);

    reason = 'different-policy';
    await act(async () => {
      await probe!.actions.getContext();
    });
    expect(captured.isCurrent()).toBe(false);
  });

  it('keeps owner revoked across an enabled-disabled-enabled ABA policy flip', async () => {
    let enabled = true;
    const sessionContext = vi.fn(async () => ({
      v: 1 as const,
      sessionId: 'session-a',
      workspaceCwd: '/mock-workspace',
      state: {
        _meta: {
          generatedUi: { version: 1, enabled },
        },
      },
    }));
    await mountWithRealSdkContextReader(sessionContext);
    await act(async () => {
      await probe!.actions.getContext();
    });
    const captured = probe!.owner!.source.captureOwner();
    expect(captured.isCurrent()).toBe(true);

    enabled = false;
    await act(async () => {
      await probe!.actions.getContext();
    });
    expect(captured.isCurrent()).toBe(false);

    enabled = true;
    await act(async () => {
      await probe!.actions.getContext();
    });
    expect(probe!.receipt?.status).toMatchObject({
      version: 1,
      enabled: true,
    });
    expect(captured.isCurrent()).toBe(false);
  });
});
