/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
} from 'vitest';

const { mockRunExitCleanup, mockRegisterCleanup } = vi.hoisted(() => ({
  mockRunExitCleanup: vi.fn().mockResolvedValue(undefined),
  mockRegisterCleanup: vi.fn(),
}));
vi.mock('../utils/cleanup.js', () => ({
  runExitCleanup: mockRunExitCleanup,
  registerCleanup: mockRegisterCleanup,
}));

const { mockConnectionState } = vi.hoisted(() => {
  const state = {
    resolve: () => {},
    promise: null as unknown as Promise<void>,
    reset() {
      state.promise = new Promise<void>((r) => {
        state.resolve = r;
      });
    },
  };
  state.reset();
  return { mockConnectionState: state };
});

vi.mock('@agentclientprotocol/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentclientprotocol/sdk')>()),
  AgentSideConnection: vi.fn().mockImplementation(() => ({
    get closed() {
      return mockConnectionState.promise;
    },
  })),
  PROTOCOL_VERSION: '1.0.0',
}));

vi.mock('./acp-output.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./acp-output.js')>()),
  createAcpOutput: () => ({
    stream: new WritableStream<Uint8Array>(),
    close: () => Promise.resolve(),
  }),
}));

vi.mock('@qwen-code/acp-bridge/ndJsonStream', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/acp-bridge/ndJsonStream')>();
  return {
    ...actual,
    ndJsonStream: vi.fn().mockReturnValue({}),
  };
});

vi.mock('node:stream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:stream')>();
  return {
    ...actual,
    Writable: { ...actual.Writable, toWeb: vi.fn().mockReturnValue({}) },
    Readable: { ...actual.Readable, toWeb: vi.fn().mockReturnValue({}) },
  };
});

vi.mock('../peerMessaging/peer-messaging.js', () => ({
  PeerMessaging: { start: vi.fn() },
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  registerSession: vi.fn(),
  createDebugLogger: () => ({
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  }),
  SessionService: vi.fn(),
  Storage: {
    getRuntimeBaseDir: vi.fn(() => '/tmp/qwen-runtime-test'),
  },
}));

vi.mock('./runtimeOutputDirContext.js', () => ({
  runWithAcpRuntimeOutputDir: vi.fn(
    async <T>(
      _settings: unknown,
      _cwd: string,
      fn: () => T | Promise<T>,
    ): Promise<T> => fn(),
  ),
}));

vi.mock('./service/filesystem.js', () => ({
  AcpFileSystemService: vi.fn(),
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  getOperatorTrustSettings: vi.fn(() => ({})),
  SettingScope: {},
  loadSettings: vi.fn(),
  reloadEnvironment: vi.fn(() => ({ updatedKeys: [], removedKeys: [] })),
}));

vi.mock('../config/settings-cache.js', async () => {
  const settings = await import('@qwen-code/settings/config/settings.js');
  return {
    loadSettingsCached: (cwd: string) => settings.loadSettings(cwd),
  };
});

vi.mock('@qwen-code/serve/support/config/config.js', () => ({
  loadCliConfig: vi.fn(),
  buildDisabledSkillNamesProvider: vi.fn(() => () => new Set<string>()),
  buildEnabledSkillNamesProvider: vi.fn(() => () => new Set<string>()),
  SessionIdConflictError: class SessionIdConflictError extends Error {},
}));

vi.mock('./session/Session.js', () => ({
  Session: vi.fn(),
  registerCreateSubSessionTool: vi.fn().mockResolvedValue(undefined),
}));

import { runAcpAgent } from './acpAgent.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { SessionService } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import type { CliArgs } from '@qwen-code/serve/support/config/config.js';
import { loadCliConfig } from '@qwen-code/serve/support/config/config.js';
import {
  AgentSideConnection,
  type AgentSideConnection as AgentSideConnectionType,
} from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { Session } from './session/Session.js';

describe('QwenAgent unattached sub-session shell lifetime (#19252)', () => {
  type AgentLike = {
    newSession: (args: Record<string, unknown>) => Promise<unknown>;
    extMethod: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
  };

  let capturedAgentFactory:
    | ((conn: AgentSideConnectionType) => AgentLike)
    | undefined;
  let mockConfig: Config;
  let lastSessionMock:
    | {
        collectActiveWorkHolds: ReturnType<typeof vi.fn>;
        getConfig: ReturnType<typeof vi.fn>;
        flushDeferredExternalRecords?: () => Promise<void>;
      }
    | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let processExitSpy: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let stdinDestroySpy: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let stdoutDestroySpy: any;

  const mockArgv = {} as CliArgs;

  function makeSessionSettings() {
    return {
      merged: { mcpServers: {}, agents: { crossSessionMessaging: false } },
      user: { path: '/home/test/.qwen/settings.json' },
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
  }

  function makeInnerConfig(sessionId: string) {
    const mockSessionService = {
      sessionExists: vi.fn().mockResolvedValue(false),
    };
    vi.mocked(SessionService).mockImplementation(
      () =>
        mockSessionService as unknown as InstanceType<typeof SessionService>,
    );

    return {
      setArtifactSnapshotsEnabled: vi.fn(),
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      }),
      refreshAuth: vi.fn().mockResolvedValue(undefined),
      getModel: vi.fn().mockReturnValue('m'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      getSessionId: vi.fn().mockReturnValue(sessionId),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getAuthType: vi.fn().mockReturnValue('api-key'),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      setImageModel: vi.fn().mockResolvedValue(undefined),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      }),
      getFileSystemService: vi.fn().mockReturnValue(undefined),
      setFileSystemService: vi.fn(),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(true),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getSessionService: vi.fn().mockReturnValue(mockSessionService),
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: vi.fn().mockReturnValue([]),
        addDirectory: vi.fn(),
      }),
      getDebugMode: vi.fn().mockReturnValue(false),
      storage: { getProjectRoot: vi.fn().mockReturnValue('/tmp') },
      getMcpServers: vi.fn().mockReturnValue({}),
      setMcpBudgetEventCallback: vi.fn(),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnectionState.reset();
    capturedAgentFactory = undefined;
    lastSessionMock = undefined;

    vi.mocked(AgentSideConnection).mockImplementation((factory: unknown) => {
      capturedAgentFactory = factory as typeof capturedAgentFactory;
      return {
        get closed() {
          return mockConnectionState.promise;
        },
      } as unknown as InstanceType<typeof AgentSideConnection>;
    });

    mockConfig = {
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue('test-model'),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      }),
      refreshAuth: vi.fn().mockResolvedValue(undefined),
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: vi.fn().mockReturnValue([]),
        addDirectory: vi.fn(),
      }),
      getDebugMode: vi.fn().mockReturnValue(false),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      storage: { getProjectRoot: vi.fn().mockReturnValue('/tmp') },
      getMcpServers: vi.fn().mockReturnValue({}),
      setMcpBudgetEventCallback: vi.fn(),
    } as unknown as Config;

    processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    stdinDestroySpy = vi
      .spyOn(process.stdin, 'destroy')
      .mockImplementation(() => process.stdin);
    stdoutDestroySpy = vi
      .spyOn(process.stdout, 'destroy')
      .mockImplementation(() => process.stdout);
  });

  afterEach(() => {
    processExitSpy.mockRestore();
    stdinDestroySpy.mockRestore();
    stdoutDestroySpy.mockRestore();
    vi.clearAllMocks();
  });

  afterAll(() => {
    mockConnectionState.resolve();
  });

  it('closes shell-only holds only when allowShellOnlyHolds is true while preserving non-shell/notification holds and rejecting strict retirement (#19252)', async () => {
    const sessionId = 'shell-only-close-session';
    const innerConfig = makeInnerConfig(sessionId);
    vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementation((createdSessionId, createdConfig) => {
      const mock = {
        getId: vi.fn().mockReturnValue(createdSessionId),
        shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
        getConfig: vi.fn().mockReturnValue(createdConfig),
        sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
        buildAvailableCommandsSnapshot: vi.fn().mockReturnValue([]),
        getDefaultReasoningConfig: vi.fn().mockReturnValue(undefined),
        getSessionReasoningSelection: vi.fn(),
        takeQueuedPeerDeliveries: vi.fn().mockReturnValue([]),
        cancelMcpAppCalls: vi.fn(),
        cancelPromptAdmission: vi.fn(),
        installMods: vi.fn(),
        startCronScheduler: vi.fn(),
        beginClose: vi.fn().mockReturnValue(vi.fn()),
        beginCloseIfAvailable: vi.fn().mockReturnValue(vi.fn()),
        waitForCloseGateToRelease: vi.fn().mockResolvedValue(undefined),
        waitForActiveTurnsToSettle: vi.fn().mockResolvedValue(undefined),
        cancelPendingPrompt: vi.fn().mockResolvedValue(undefined),
        collectActiveWorkHolds: vi.fn().mockReturnValue([]),
        dispose: vi.fn(),
      };
      lastSessionMock = mock;
      return mock as unknown as InstanceType<typeof Session>;
    });

    const order: string[] = [];
    const mockRecorder = {
      flush: vi.fn(async () => {
        order.push('recorder.flush');
      }),
      finalize: vi.fn(() => {
        order.push('recorder.finalize');
      }),
      close: vi.fn(async () => {
        order.push('recorder.close');
      }),
      hasWriteOwnership: vi.fn().mockReturnValue(false),
    };

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
      sessionUpdate: vi.fn().mockResolvedValue(undefined),
      extNotification: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSideConnectionType);

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const sessionConfig = (
      lastSessionMock as unknown as {
        getConfig(): {
          getChatRecordingService: () => typeof mockRecorder;
          shutdown: () => Promise<void>;
        };
      }
    ).getConfig();
    sessionConfig.getChatRecordingService = vi
      .fn()
      .mockReturnValue(mockRecorder);
    sessionConfig.shutdown = vi.fn(async () => {
      order.push('config.shutdown');
    });
    let hasQueuedShellNotification = false;
    lastSessionMock!.flushDeferredExternalRecords = vi.fn(async () => {
      order.push('flushDeferredExternalRecords');
    });
    lastSessionMock!.collectActiveWorkHolds.mockImplementation(
      (options?: { ignoreRunningBackgroundShells?: boolean }) => {
        if (hasQueuedShellNotification) {
          return [{ category: 'shell', id: 'background-shells' }];
        }
        return options?.ignoreRunningBackgroundShells === true
          ? []
          : [{ category: 'shell', id: 'background-shells' }];
      },
    );

    // Without allowShellOnlyHolds, a running background shell refuses close.
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId,
        onlyIfUnheld: true,
      }),
    ).resolves.toEqual({
      sessionId,
      closed: false,
      holds: [{ category: 'shell', id: 'background-shells' }],
    });

    // Strict retirement rejects allowShellOnlyHolds.
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId,
        onlyIfUnheld: true,
        allowShellOnlyHolds: true,
        requireFlush: true,
        retirementOperationId: '11111111-2222-3333-4444-555555555555',
      }),
    ).rejects.toThrow(/Invalid strict retirement request/);

    // Queued shell notification still refuses even when allowShellOnlyHolds is true.
    hasQueuedShellNotification = true;
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId,
        onlyIfUnheld: true,
        allowShellOnlyHolds: true,
      }),
    ).resolves.toEqual({
      sessionId,
      closed: false,
      holds: [{ category: 'shell', id: 'background-shells' }],
    });

    // Once only the running background shell remains, allowShellOnlyHolds closes
    // the session and flushes/closes the recorder before Config.shutdown().
    hasQueuedShellNotification = false;
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId,
        onlyIfUnheld: true,
        allowShellOnlyHolds: true,
      }),
    ).resolves.toEqual({
      sessionId,
      closed: true,
    });
    expect(order.indexOf('flushDeferredExternalRecords')).toBeGreaterThan(-1);
    expect(order.indexOf('recorder.close')).toBeGreaterThan(
      order.indexOf('flushDeferredExternalRecords'),
    );
    expect(order.indexOf('config.shutdown')).toBeGreaterThan(
      order.indexOf('recorder.close'),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });
});
