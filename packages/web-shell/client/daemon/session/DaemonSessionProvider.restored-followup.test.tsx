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
  getRestoredFollowupSuggestion,
  publishRestoredFollowupSuggestion,
} from '../followupSidechannel.js';
import {
  DaemonSessionProvider,
  useDaemonConnection,
  type DaemonConnectionState,
} from './DaemonSessionProvider.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sidechannelSpies = vi.hoisted(() => ({
  publishRestored: vi.fn(),
  clear: vi.fn(),
}));

vi.mock('../followupSidechannel.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../followupSidechannel.js')>();
  return {
    ...actual,
    publishRestoredFollowupSuggestion: (
      ...args: Parameters<typeof actual.publishRestoredFollowupSuggestion>
    ) => {
      sidechannelSpies.publishRestored(...args);
      actual.publishRestoredFollowupSuggestion(...args);
    },
    clearSidechannelFollowupSuggestion: (
      ...args: Parameters<typeof actual.clearSidechannelFollowupSuggestion>
    ) => {
      sidechannelSpies.clear(...args);
      actual.clearSidechannelFollowupSuggestion(...args);
    },
  };
});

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
      const empty = { v: 1, initialized: true, skills: [] };
      workspaceProviders.mockReset();
      workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
      workspaceSkills.mockReset();
      workspaceSkills.mockResolvedValue(empty);
      workspaceConfigSkills.mockReset();
      workspaceConfigSkills.mockResolvedValue(empty);
      workspaceRuntimeSkills.mockReset();
      workspaceRuntimeSkills.mockResolvedValue(empty);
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

const RESTORED = {
  sessionId: 'session-a',
  promptId: 'session-a########3',
  daemonPromptId: 'dp-3',
  suggestion: '',
  suggestions: ['Run the tests', 'Open a PR'],
};

describe('DaemonSessionProvider restored follow-up suggestion', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let connection: DaemonConnectionState | null = null;

  beforeEach(() => {
    sdkMocks.reset();
    sidechannelSpies.publishRestored.mockClear();
    sidechannelSpies.clear.mockClear();
    connection = null;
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
    connection = useDaemonConnection();
    return null;
  }

  async function mount(session: {
    hasActivePrompt?: boolean;
    restoredFollowupSuggestion?: typeof RESTORED;
  }) {
    const loadSession = async (client: unknown, sessionId: string) => ({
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
      ...session,
      context: vi.fn(async () => ({
        v: 1,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
      })),
      subscribeGeneratedUiRevocation: () => () => {},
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
      await flushPromises();
    });
    expect(connection?.error).toBeUndefined();
    expect(connection?.status).toBe('connected');
  }

  function unmount() {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
  }

  it('publishes the restored suggestion once for an idle restored session', async () => {
    await mount({ restoredFollowupSuggestion: RESTORED });

    expect(sidechannelSpies.publishRestored).toHaveBeenCalledTimes(1);
    const [published, owner] = sidechannelSpies.publishRestored.mock.calls[0]!;
    expect(published).toEqual(RESTORED);
    expect(typeof owner).toBe('string');
    expect(getRestoredFollowupSuggestion(owner as string)).toMatchObject({
      sessionId: 'session-a',
      daemonPromptId: 'dp-3',
    });
  });

  it('does not publish a restored suggestion keyed to another session', async () => {
    await mount({
      restoredFollowupSuggestion: { ...RESTORED, sessionId: 'session-b' },
    });

    expect(sidechannelSpies.publishRestored).not.toHaveBeenCalled();
  });

  it('skips publishing and clears restored state when the restored session has an active prompt', async () => {
    await mount({ restoredFollowupSuggestion: RESTORED });
    const owner = sidechannelSpies.publishRestored.mock.calls[0]![1] as string;
    unmount();
    publishRestoredFollowupSuggestion(RESTORED, owner);
    expect(getRestoredFollowupSuggestion(owner)).toBeDefined();
    sidechannelSpies.publishRestored.mockClear();
    sidechannelSpies.clear.mockClear();

    await mount({
      hasActivePrompt: true,
      restoredFollowupSuggestion: RESTORED,
    });

    expect(sidechannelSpies.publishRestored).not.toHaveBeenCalled();
    expect(sidechannelSpies.clear).toHaveBeenCalledWith(owner);
    expect(getRestoredFollowupSuggestion(owner)).toBeUndefined();
  });
});
