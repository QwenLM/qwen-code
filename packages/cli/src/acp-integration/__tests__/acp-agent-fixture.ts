/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockExtractDaemonTraceContext,
  mockMcpApprovals,
  mockConnectionState,
  mockRunExitCleanup,
  mockMcpPoolDrainAll,
  mockMcpPoolGetSnapshot,
  mockExtensionManagerState,
  mockRunManagedAutoMemoryDream,
  mockRunManagedRememberByAgent,
  mockExecuteGeneration,
  mockExecuteBtwGeneration,
  mockHistoryPendingToolCalls,
  userSettingsPath,
  mockListWorkflowSnapshots,
} from './acp-agent-mocks.js';
import { expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { UsageHistory } from '@qwen-code/qwen-code-core/telemetry/usage-history.js';
import { getDefaultReasoningConfig } from '@qwen-code/serve/support/acp-integration/model-configuration.js';
import { getConversationDirectoryName } from '../../utils/conversation-directory-identity.js';
import { runAcpAgent } from '../acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import type { CliArgs } from '../../config/config.js';
import {
  SessionService,
  Storage,
  mcpServerRequiresOAuth,
  type Config,
} from '@qwen-code/qwen-code-core';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { resetTrustedFoldersForTesting } from '@qwen-code/settings/config/trustedFolders.js';
import { loadCliConfig } from '../../config/config.js';
import { AcpFileSystemService } from '../service/filesystem.js';
import { Session, buildAvailableCommandsSnapshot } from '../session/Session.js';

// We need to capture the agent factory from AgentSideConnection constructor
let capturedAgentFactory:
  | ((conn: AgentSideConnectionLike) => AgentLike)
  | undefined;

type AgentSideConnectionLike = {
  closed: Promise<void>;
  extNotification?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<void>;
};
type AgentLike = {
  initialize: (args: Record<string, unknown>) => Promise<unknown>;
  authenticate: (args: { methodId: string }) => Promise<void>;
  newSession: (args: Record<string, unknown>) => Promise<unknown>;
  loadSession: (args: Record<string, unknown>) => Promise<unknown>;
  resumeSession: (args: Record<string, unknown>) => Promise<unknown>;
  setSessionConfigOption: (args: Record<string, unknown>) => Promise<unknown>;
  beginManagedShutdown: () => {
    configs: Config[];
    writerShutdown: Promise<void>;
  };
  prompt: (args: Record<string, unknown>) => Promise<unknown>;
  cancel: (args: { sessionId: string }) => Promise<void>;
  extMethod: (
    method: string,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
};

let mockConfig: Config;
let lastSessionMock:
  | {
      getConfig: () => Config;
      captureHistorySnapshot: ReturnType<typeof vi.fn>;
      emitGoalStatus: ReturnType<typeof vi.fn>;
      renderLegacyGoalSupersession: ReturnType<typeof vi.fn>;
      restoreHistory: ReturnType<typeof vi.fn>;
      rewindToTurn: ReturnType<typeof vi.fn>;
      beginHistoryMutation: ReturnType<typeof vi.fn>;
      getRewindCutPoint: ReturnType<typeof vi.fn>;
      getRewindDaemonPromptId: ReturnType<typeof vi.fn>;
      clearActiveTodoPlanRevision: ReturnType<typeof vi.fn>;
      getDefaultReasoningConfig: ReturnType<typeof vi.fn>;
      getSettings: ReturnType<typeof vi.fn>;
      getRecoveryStatusForClient: ReturnType<typeof vi.fn>;
      reloadReasoningSelection: ReturnType<typeof vi.fn>;
      reloadReasoningForModelChange: ReturnType<typeof vi.fn>;
      persistReasoningSelection: ReturnType<typeof vi.fn>;
      persistModelReasoningPreference: ReturnType<typeof vi.fn>;
      setSessionReasoningSelection: ReturnType<typeof vi.fn>;
      restoreSessionReasoningSelection: ReturnType<typeof vi.fn>;
      getSessionReasoningSelection: ReturnType<typeof vi.fn>;
      beginClose: ReturnType<typeof vi.fn>;
      beginCloseIfAvailable: ReturnType<typeof vi.fn>;
      releaseAutomaticWorkAfterCwdRestore: ReturnType<typeof vi.fn>;
      waitForActiveTurnsToSettle: ReturnType<typeof vi.fn>;
      cancelMcpAppCalls: ReturnType<typeof vi.fn>;
      cancelPendingPrompt: ReturnType<typeof vi.fn>;
      cancelPromptAdmission: ReturnType<typeof vi.fn>;
      enqueueBackgroundNotification: ReturnType<typeof vi.fn>;
      enqueuePeerMessage: ReturnType<typeof vi.fn>;
      takeQueuedPeerDeliveries: ReturnType<typeof vi.fn>;
      appendExternalRecord: ReturnType<typeof vi.fn>;
      enableLiveScreenContext: ReturnType<typeof vi.fn>;
      buildAvailableCommandsSnapshot: ReturnType<typeof vi.fn>;
      installManagedConversationActivation: ReturnType<typeof vi.fn>;
      installPendingManagedConversationBinding: ReturnType<typeof vi.fn>;
      commitManagedConversationBinding: ReturnType<typeof vi.fn>;
      releaseManagedConversationBinding: ReturnType<typeof vi.fn>;
      appendLiveConversationTranscript: ReturnType<typeof vi.fn>;
      collectActiveWorkHolds: ReturnType<typeof vi.fn>;
      hasStandaloneRelocationBlockers: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
      prompt: ReturnType<typeof vi.fn>;
      sendMidTurnInputNow: ReturnType<typeof vi.fn>;
      refreshWorkflowHistory: ReturnType<typeof vi.fn>;
      deleteWorkflowHistory: ReturnType<typeof vi.fn>;
      noteExternalWorkflowDeletion: ReturnType<typeof vi.fn>;
      isIdle: ReturnType<typeof vi.fn>;
      isTurnIdle: ReturnType<typeof vi.fn>;
      getCreatedAt: ReturnType<typeof vi.fn>;
      getTurnCount: ReturnType<typeof vi.fn>;
    }
  | undefined;
let processExitSpy: MockInstance<typeof process.exit>;
let stdinDestroySpy: MockInstance<typeof process.stdin.destroy>;
let stdoutDestroySpy: MockInstance<typeof process.stdout.destroy>;

const mockArgv = {} as CliArgs;
const acpLocalReadRootsEnv = 'QWEN_ACP_LOCAL_READ_ROOTS';

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env['QWEN_CODE_PRIVATE_ACP_CAPABILITY'];
  delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
  delete process.env['QWEN_SERVE_MCP_BUDGET_MODE'];
  mockExtractDaemonTraceContext.mockReturnValue(undefined);
  mockMcpApprovals.getState.mockReturnValue('approved');
  mockMcpApprovals.setState.mockResolvedValue(undefined);
  mockConnectionState.reset();
  mockRunExitCleanup.mockResolvedValue(undefined);
  mockMcpPoolDrainAll
    .mockReset()
    .mockResolvedValue({ drained: 0, forced: 0, errors: [] });
  mockMcpPoolGetSnapshot.mockReset().mockReturnValue({
    total: 0,
    subprocessCount: 0,
    byName: {},
  });
  mockExtensionManagerState.extensions = [];
  mockExtensionManagerState.refreshCache.mockResolvedValue(undefined);
  mockRunManagedAutoMemoryDream.mockReset();
  mockRunManagedRememberByAgent.mockReset();
  mockExecuteGeneration.mockReset();
  mockExecuteBtwGeneration.mockReset();
  mcpServerRequiresOAuth.clear();
  mockHistoryPendingToolCalls.mockReturnValue([]);
  lastSessionMock = undefined;
  capturedAgentFactory = undefined;

  // Override AgentSideConnection mock to capture factory
  vi.mocked(AgentSideConnection).mockImplementation((factory: unknown) => {
    capturedAgentFactory = factory as typeof capturedAgentFactory;
    return {
      get closed() {
        return mockConnectionState.promise;
      },
    } as unknown as InstanceType<typeof AgentSideConnection>;
  });

  mockConfig = {
    storage: {
      getProjectRoot: vi.fn().mockReturnValue('/tmp'),
      getProjectDir: vi.fn().mockReturnValue('/tmp'),
    },
    initialize: vi.fn().mockResolvedValue(undefined),
    closeSessionWriter: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    getHookSystem: vi.fn().mockReturnValue(undefined),
    getDisableAllHooks: vi.fn().mockReturnValue(false),
    hasHooksForEvent: vi.fn().mockReturnValue(false),
    getModel: vi.fn().mockReturnValue('test-model'),
    getTargetDir: vi.fn().mockReturnValue('/tmp'),
    getModelsConfig: vi.fn().mockReturnValue({
      getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      syncAfterAuthRefresh: vi.fn(),
      getGenerationConfig: vi.fn().mockReturnValue({}),
    }),
    reloadModelProvidersConfig: vi.fn(),
    syncModelSelection: vi.fn(),
    getModelProvidersConfig: vi.fn(),
    getProviderProtocolConfig: vi.fn().mockReturnValue({}),
    getBareMode: vi.fn().mockReturnValue(false),
    getShellExecutionSandbox: vi.fn().mockReturnValue(undefined),
    setFastModel: vi.fn(),
    setCompactionModel: vi.fn(),
    setVisionModel: vi.fn(),
    setImageModel: vi.fn(),
    refreshAuth: vi.fn().mockResolvedValue(undefined),
    getWorkspaceContext: vi.fn().mockReturnValue({}),
    getDebugMode: vi.fn().mockReturnValue(false),
    getToolRegistry: vi.fn().mockReturnValue(undefined),
  } as unknown as Config;
  vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());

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
  delete process.env['QWEN_CODE_PRIVATE_ACP_CAPABILITY'];
  delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
  delete process.env['QWEN_SERVE_MCP_BUDGET_MODE'];
  processExitSpy.mockRestore();
  stdinDestroySpy.mockRestore();
  stdoutDestroySpy.mockRestore();
});

/** Installs a beginClose mock that tracks gate hold state; the returned
 *  getter is asserted false after refusal/timeout paths to pin that the
 *  close gate is always released. */
const trackCloseGateHeld = (): (() => boolean) => {
  let held = false;
  lastSessionMock?.beginClose.mockImplementation(() => {
    held = true;
    return () => {
      held = false;
    };
  });
  return () => held;
};

function makeInnerConfig() {
  let providers: ReturnType<Config['getModelProvidersConfig']>;
  let protocols: ReturnType<Config['getProviderProtocolConfig']> = {};
  return {
    isWorkflowModeSupported: vi.fn(() => false),
    getWorkflowMode: vi.fn<Config['getWorkflowMode']>(() => ({
      requested: false,
      available: false,
      effective: false,
    })),
    initialize: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    closeSessionWriter: vi.fn().mockResolvedValue(undefined),
    setSessionWriterReclaimPolicy: vi.fn(),
    setSessionWriterTakeoverPolicy: vi.fn(),
    setSessionSource: vi.fn(),
    setArtifactSnapshotsEnabled: vi.fn(),
    setGoalProposalHostSupported: vi.fn(),
    setAsyncUserQuestionHostSupported: vi.fn(),
    setMcpAppHostSupported: vi.fn(),
    setSessionSourceServiceFactory: vi.fn(),
    setGeneratedUiStateServiceFactory: vi.fn(),
    registerSessionSourceTool: vi.fn().mockResolvedValue(undefined),
    getSessionSourceService: vi.fn(),
    getCronScheduler: vi.fn(),
    getSessionSourceType: vi.fn().mockReturnValue(undefined),
    waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    getModelsConfig: vi.fn().mockReturnValue({
      getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      syncAfterAuthRefresh: vi.fn(),
    }),
    getModelProvidersConfig: vi.fn(() => providers),
    getProviderProtocolConfig: vi.fn(() => protocols),
    reloadModelProvidersConfig: vi.fn<Config['reloadModelProvidersConfig']>(
      (next, mapping) => {
        providers = next;
        protocols = mapping ?? protocols;
      },
    ),
    setFastModel: vi.fn(),
    setCompactionModel: vi.fn(),
    setVisionModel: vi.fn(),
    setImageModel: vi.fn(),
    refreshAuth: vi.fn().mockResolvedValue(undefined),
    getModel: vi.fn().mockReturnValue('m'),
    storage: {
      getProjectRoot: vi.fn().mockReturnValue('/tmp'),
      getProjectDir: vi.fn().mockReturnValue('/tmp'),
      getProjectTempDir: vi.fn().mockReturnValue('/tmp/qwen-test-project-tmp'),
      getWorkflowRunsDir: vi.fn().mockReturnValue('/tmp/workflows'),
    },
    getProjectRoot: vi.fn().mockReturnValue('/tmp'),
    getTargetDir: vi.fn().mockReturnValue('/tmp'),
    // The session-registry seams. A hosted session registers a record of
    // its own when cross-session messaging is on; with it off none of
    // these is called, which is the state most of this suite runs in.
    getCliVersion: vi.fn().mockReturnValue('9.9.9'),
    trackSessionRegistration: vi.fn(),
    updateSessionRegistryIpcPath: vi.fn().mockResolvedValue(undefined),
    unregisterSessionRegistry: vi.fn().mockResolvedValue(undefined),
    reassertSessionRegistryRecord: vi.fn().mockResolvedValue(undefined),
    // Per-session folder-trust flag (security.folderTrust.enabled of the
    // admission workspace), bound once at Config construction. Default off;
    // bootRelocatableSession overrides it to reflect the fed workspace.
    getFolderTrust: vi.fn().mockReturnValue(false),
    isRestrictiveSandbox: vi.fn().mockReturnValue(false),
    relocateWorkingDirectory: vi.fn().mockResolvedValue({}),
    getContentGeneratorConfig: vi.fn().mockReturnValue({}),
    getAvailableModels: vi.fn().mockReturnValue([]),
    getModes: vi.fn().mockReturnValue([]),
    getApprovalMode: vi.fn().mockReturnValue('default'),
    setSessionWorkflowEnabledProvider: vi.fn(),
    getReasoningEffort: vi.fn().mockReturnValue(undefined),
    getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
    setReasoningEffort: vi.fn(),
    getSessionId: vi.fn().mockReturnValue('test-session-id'),
    getAuthType: vi.fn().mockReturnValue('api-key'),
    getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
    getAllConfiguredModels: vi.fn().mockReturnValue([]),
    getLlmClient: vi.fn().mockReturnValue({
      setTools: vi.fn().mockResolvedValue(undefined),
      refreshStartupContextReminder: vi.fn().mockResolvedValue(undefined),
      isInitialized: vi.fn().mockReturnValue(true),
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    }),
    getFileSystemService: vi.fn().mockReturnValue(undefined),
    getFileHistoryService: vi.fn(),
    getChatRecordingService: vi.fn().mockReturnValue({
      recordSessionModel: vi.fn().mockResolvedValue(true),
      flush: vi.fn().mockResolvedValue(undefined),
      finalize: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      hasWriteOwnership: vi.fn().mockReturnValue(false),
      runWithWriteBarrier: vi.fn(
        async <T>(operation: () => Promise<T>): Promise<T> => operation(),
      ),
    }),
    getSessionService: vi.fn(() => new SessionService('/tmp')),
    hasSessionWriteOwnership: vi.fn().mockReturnValue(false),
    getSessionRuntimeBaseDir: vi.fn().mockReturnValue('/runtime-a'),
    getPlansDir: vi.fn().mockReturnValue('/home/test/.qwen/plans'),
    activateProvisionalWorkspace: vi.fn().mockResolvedValue(undefined),
    setFileSystemService: vi.fn(),
    getHookSystem: vi.fn().mockReturnValue(undefined),
    getDisableAllHooks: vi.fn().mockReturnValue(true),
    hasHooksForEvent: vi.fn().mockReturnValue(false),
    isWorkflowsEnabled: vi.fn().mockReturnValue(false),
    applyWorkflowsEnabledSetting: vi.fn(),
    setWorkflowKeywordTriggerEnabled: vi.fn(),
    isSafeMode: vi.fn().mockReturnValue(false),
    getBareMode: vi.fn().mockReturnValue(false),
    getFolderTrustFeature: vi.fn().mockReturnValue(false),
    isTrustedFolder: vi.fn().mockReturnValue(true),
  };
}

function expectedDefaultAcpLocalReadRoots(
  runtimeBaseDir = '/runtime-a',
): string[] {
  return [
    '/project/.qwen/tmp',
    path.join('/project', 'subagents'),
    path.join(runtimeBaseDir, 'tmp'),
    '/project/.qwen/memory',
    '/tmp/user-memory',
    '/home/test/.qwen/skills',
    '/tmp/qwen-extensions',
    '/home/test/.qwen/plans',
    Storage.getUserWorkflowsDir(),
    '/runtime/workflow-runs-sentinel',
    ...(process.platform === 'win32' ? [] : ['/tmp']),
  ];
}

function restoreOptionalEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

async function expectAcpLocalReadRoots(
  sessionId: string,
  expectedLocalReadRoots: string[],
  runtimeBaseDir = '/runtime-a',
  validatedSkillRoot?: string,
): Promise<void> {
  const fsCapabilities = { readTextFile: true, writeTextFile: true };
  const fallbackFileSystem: Record<string, never> = {};
  const innerConfig = {
    ...makeInnerConfig(),
    getTargetDir: vi.fn().mockReturnValue('/project'),
    getSessionId: vi.fn().mockReturnValue(sessionId),
    getSessionRuntimeBaseDir: vi.fn().mockReturnValue(runtimeBaseDir),
    getProjectAutoMemoryRoot: vi.fn().mockReturnValue('/project/.qwen/memory'),
    getFileSystemService: vi.fn().mockReturnValue(fallbackFileSystem),
    setFileSystemService: vi.fn(),
    // Opt-in: one discovery-validated user skill, so the mirrored
    // validated-skill root in the ACP local-read list is pinned. Without
    // it the helper returns [] and dropping that spread stays green.
    ...(validatedSkillRoot
      ? {
          isSkillEnabled: vi.fn().mockReturnValue(true),
          getSkillManager: vi.fn().mockReturnValue({
            getCachedSkills: (level?: string) =>
              level === undefined || level === 'user'
                ? [
                    {
                      level: 'user',
                      name: 'demo-skill',
                      skillRoot: validatedSkillRoot,
                      filePath: path.join(validatedSkillRoot, 'SKILL.md'),
                    },
                  ]
                : [],
          }),
        }
      : {}),
    storage: {
      getProjectRoot: vi.fn().mockReturnValue('/project'),
      getProjectTempDir: vi.fn().mockReturnValue('/project/.qwen/tmp'),
      getProjectDir: vi.fn().mockReturnValue('/project'),
      getWorkflowRunsDir: vi
        .fn()
        .mockReturnValue('/runtime/workflow-runs-sentinel'),
      getUserSkillsDirs: vi.fn().mockReturnValue(['/home/test/.qwen/skills']),
    },
  };
  vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
  vi.mocked(loadCliConfig).mockResolvedValue(innerConfig as unknown as Config);
  vi.mocked(Session).mockImplementation(
    () =>
      ({
        getDefaultReasoningConfig: vi.fn(),
        getId: vi.fn().mockReturnValue(sessionId),
        shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
        getConfig: vi.fn().mockReturnValue(innerConfig),
        sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
        replayHistory: vi.fn().mockResolvedValue(undefined),
        installMods: vi.fn(),
        startCronScheduler: vi.fn(),
        dispose: vi.fn(),
        takeQueuedPeerDeliveries: () => [],
      }) as unknown as InstanceType<typeof Session>,
  );

  const agentPromise = runAcpAgent(mockConfig, makeSessionSettings(), mockArgv);
  await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined(), {
    interval: 5,
  });

  try {
    const fakeConn = {
      get closed() {
        return mockConnectionState.promise;
      },
    } as AgentSideConnectionLike;
    const agent = capturedAgentFactory!(fakeConn) as AgentLike;

    await agent.initialize({ clientCapabilities: { fs: fsCapabilities } });
    await agent.newSession({ cwd: '/project', mcpServers: [] });

    expect(AcpFileSystemService).toHaveBeenCalledWith(
      fakeConn,
      sessionId,
      fsCapabilities,
      fallbackFileSystem,
      {
        localReadRoots: expect.any(Function),
      },
    );
    const localReadRoots = vi
      .mocked(AcpFileSystemService)
      .mock.calls.at(-1)?.[4]?.localReadRoots;
    if (typeof localReadRoots !== 'function') {
      throw new Error('Expected a session-scoped read root resolver.');
    }
    expect(localReadRoots()).toEqual(expectedLocalReadRoots);
    expect(Storage.runWithResolvedRuntimeBaseDir).toHaveBeenCalledWith(
      runtimeBaseDir,
      expect.any(Function),
    );
    innerConfig.getProjectAutoMemoryRoot.mockReturnValue('/next/memory');
    expect(localReadRoots()).toContain('/next/memory');
    expect(localReadRoots()).not.toContain('/project/.qwen/memory');
    expect(innerConfig.setFileSystemService).toHaveBeenCalled();
  } finally {
    mockConnectionState.resolve();
    await agentPromise;
  }
}

// Messaging is on by default, and on it binds an inbox and registers
// every new session through mocks most suites here do not stage. The
// default settings turn it off; the daemon-session suite says on or off
// explicitly, which is the only place the switch is under test.
function makeSessionSettings(
  merged: Record<string, unknown> = {
    mcpServers: {},
    agents: { crossSessionMessaging: false },
  },
) {
  return {
    merged,
    user: { path: userSettingsPath, settings: {}, originalSettings: {} },
    reloadScopeFromDisk: vi.fn(),
    reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
    forScope: vi.fn().mockReturnValue({ settings: { mcpServers: {} } }),
    getSystemHooks: vi.fn().mockReturnValue(undefined),
    getUserHooks: vi.fn().mockReturnValue({}),
    getProjectHooks: vi.fn().mockReturnValue({}),
  } as unknown as LoadedSettings;
}

function makeMemorySettings(
  memory: Record<string, unknown> = {},
  mergedMemory: Record<string, unknown> = memory,
) {
  const user = {
    path: '/home/test/.qwen/settings.json',
    settings: { memory },
  };
  const merged = { mcpServers: {}, memory: { ...mergedMemory } };
  const settings = {
    merged,
    user,
    getSystemHooks: vi.fn().mockReturnValue(undefined),
    getUserHooks: vi.fn().mockReturnValue({}),
    getProjectHooks: vi.fn().mockReturnValue({}),
    setValue: vi.fn((_scope: string, key: string, value: unknown) => {
      const [, memoryKey] = key.split('.');
      if (memoryKey) {
        user.settings.memory[memoryKey] = value;
        merged.memory[memoryKey] = value;
      }
    }),
  };
  return settings as unknown as LoadedSettings;
}

function makeCoreSettings(outputLanguage = 'English') {
  type PermissionRules = { allow: string[]; ask: string[]; deny: string[] };

  const userGeneral = { outputLanguage };
  const mergedGeneral = { outputLanguage };
  const userSettings: Record<string, unknown> = { general: userGeneral };
  const workspaceSettings: Record<string, unknown> = {};
  const mergedSettings: Record<string, unknown> = { general: mergedGeneral };
  const emptyRules = (): PermissionRules => ({
    allow: [],
    ask: [],
    deny: [],
  });
  const readPermissionRules = (
    settings: Record<string, unknown>,
  ): PermissionRules => {
    const permissions = settings['permissions'];
    if (
      typeof permissions !== 'object' ||
      permissions === null ||
      Array.isArray(permissions)
    ) {
      return emptyRules();
    }
    const permissionRecord = permissions as Record<string, unknown>;
    const readList = (key: keyof PermissionRules) =>
      Array.isArray(permissionRecord[key])
        ? permissionRecord[key].filter(
            (value): value is string => typeof value === 'string',
          )
        : [];
    return {
      allow: readList('allow'),
      ask: readList('ask'),
      deny: readList('deny'),
    };
  };
  const updateMergedPermissions = () => {
    const userRules = readPermissionRules(userSettings);
    const workspaceRules = readPermissionRules(workspaceSettings);
    mergedSettings['permissions'] = {
      allow: [...userRules.allow, ...workspaceRules.allow],
      ask: [...userRules.ask, ...workspaceRules.ask],
      deny: [...userRules.deny, ...workspaceRules.deny],
    };
  };
  const setValue = vi.fn((_scope: string, key: string, value: unknown) => {
    const target = _scope === 'Workspace' ? workspaceSettings : userSettings;
    if (key.startsWith('permissions.')) {
      const ruleType = key.slice('permissions.'.length);
      if (ruleType !== 'allow' && ruleType !== 'ask' && ruleType !== 'deny') {
        return;
      }
      const existing = target['permissions'];
      const permissions =
        typeof existing === 'object' &&
        existing !== null &&
        !Array.isArray(existing)
          ? { ...(existing as Record<string, unknown>) }
          : {};
      permissions[ruleType] = value;
      target['permissions'] = permissions;
      updateMergedPermissions();
      return;
    }
    if (key !== 'general.outputLanguage') return;
    userGeneral.outputLanguage = value as string;
    mergedGeneral.outputLanguage = value as string;
  });
  const user = {
    path: '/home/test/.qwen/settings.json',
    settings: userSettings,
    originalSettings: userSettings,
  };
  const workspace = {
    path: '/work/.qwen/settings.json',
    settings: workspaceSettings,
    originalSettings: workspaceSettings,
  };
  return {
    merged: mergedSettings,
    user,
    workspace,
    isTrusted: true,
    getSystemHooks: vi.fn().mockReturnValue(undefined),
    getUserHooks: vi.fn().mockReturnValue({}),
    getProjectHooks: vi.fn().mockReturnValue({}),
    forScope: vi.fn((scope: string) =>
      scope === 'Workspace' ? workspace : user,
    ),
    reloadScopeFromDisk: vi.fn().mockReturnValue(true),
    setValue,
  } as unknown as LoadedSettings;
}

async function setupSessionMocks(sessionId: string) {
  const innerConfig = makeInnerConfig();
  innerConfig.getSessionId = vi.fn().mockReturnValue(sessionId);
  vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
  vi.mocked(loadCliConfig).mockResolvedValue(innerConfig as unknown as Config);
  vi.mocked(Session).mockImplementation(
    (
      createdSessionId,
      createdConfig,
      _client,
      _settings,
      _runExclusiveAutomaticHistoryMutation,
      _onActiveWorkChanged,
      workflowHistory = [],
    ) => {
      const sessionMock = {
        sessionId: createdSessionId,
        getRecoveryStatusForClient: vi.fn().mockReturnValue({
          kind: 'clean',
          canContinue: false,
        }),
        getId: vi.fn().mockReturnValue(createdSessionId),
        shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
        getConfig: vi.fn().mockReturnValue(createdConfig),
        getWorkflowHistory: vi.fn().mockReturnValue(workflowHistory),
        refreshWorkflowHistory: vi.fn(() =>
          mockListWorkflowSnapshots(createdConfig),
        ),
        deleteWorkflowHistory: vi.fn().mockResolvedValue(false),
        noteExternalWorkflowDeletion: vi.fn(),
        sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
        replayHistory: vi.fn().mockResolvedValue(undefined),
        installMods: vi.fn(),
        startCronScheduler: vi.fn(),
        beginClose: vi.fn().mockReturnValue(vi.fn()),
        beginCloseIfAvailable: vi.fn().mockReturnValue(vi.fn()),
        releaseAutomaticWorkAfterCwdRestore: vi.fn(),
        waitForCloseGateToRelease: vi.fn().mockResolvedValue(undefined),
        waitForActiveTurnsToSettle: vi.fn().mockResolvedValue(undefined),
        cancelMcpAppCalls: vi.fn(),
        cancelPendingPrompt: vi.fn().mockResolvedValue(undefined),
        cancelPromptAdmission: vi.fn(
          (controller: AbortController, reason: string) =>
            controller.abort(reason),
        ),
        enqueueBackgroundNotification: vi
          .fn()
          .mockResolvedValue({ accepted: true }),
        appendExternalRecord: vi
          .fn()
          .mockResolvedValue({ recordId: 'record-1', created: true }),
        enableLiveScreenContext: vi.fn().mockResolvedValue(undefined),
        buildAvailableCommandsSnapshot: vi.fn(() =>
          buildAvailableCommandsSnapshot(createdConfig),
        ),
        installManagedConversationActivation: vi.fn(),
        installPendingManagedConversationBinding: vi.fn(),
        commitManagedConversationBinding: vi.fn().mockResolvedValue(undefined),
        releaseManagedConversationBinding: vi.fn().mockResolvedValue(undefined),
        appendLiveConversationTranscript: vi.fn().mockResolvedValue(undefined),
        collectActiveWorkHolds: vi.fn().mockReturnValue([]),
        hasStandaloneRelocationBlockers: vi.fn().mockReturnValue(false),
        recoverMessageDeletionContext: vi.fn().mockResolvedValue(undefined),
        assertCanStartTurn: vi.fn().mockResolvedValue(undefined),
        askModRow: vi.fn().mockResolvedValue({ status: 'answered' }),
        dispose: vi.fn(),
        getSettings: vi.fn().mockReturnValue(_settings),
        enqueuePeerMessage: vi.fn().mockReturnValue(true),
        takeQueuedPeerDeliveries: vi.fn().mockReturnValue([]),
        emitGoalStatus: vi.fn(),
        renderLegacyGoalSupersession: vi.fn().mockReturnValue([]),
        captureHistorySnapshot: vi
          .fn()
          .mockReturnValue([{ role: 'user', parts: [{ text: 'before' }] }]),
        restoreHistory: vi.fn(),
        rewindToTurn: vi
          .fn()
          .mockReturnValue({ targetTurnIndex: 1, apiTruncateIndex: 2 }),
        beginHistoryMutation: vi.fn().mockImplementation(() => vi.fn()),
        getRewindCutPoint: vi.fn().mockReturnValue(0),
        getRewindDaemonPromptId: vi.fn(),
        clearActiveTodoPlanRevision: vi.fn(),
        getDefaultReasoningConfig: vi.fn(() =>
          getDefaultReasoningConfig(createdConfig, _settings),
        ),
        reloadReasoningSelection: vi.fn(),
        reloadReasoningForModelChange: vi.fn(),
        persistReasoningSelection: vi.fn(),
        persistModelReasoningPreference: vi.fn(() => ({
          persisted: true,
          scope: 'user',
        })),
        setSessionReasoningSelection: vi.fn(),
        restoreSessionReasoningSelection: vi.fn(),
        getSessionReasoningSelection: vi.fn(),
        sendMidTurnInputNow: vi.fn(),
        isIdle: vi.fn().mockReturnValue(true),
        isTurnIdle: vi.fn().mockReturnValue(true),
        getCreatedAt: vi.fn().mockReturnValue(1_700_000_000_000),
        getTurnCount: vi.fn().mockReturnValue(3),
        usageHistory: new UsageHistory(createdConfig, createdSessionId),
        prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
      };
      lastSessionMock = sessionMock;
      return sessionMock as unknown as InstanceType<typeof Session>;
    },
  );
  return innerConfig;
}

async function bootAcpAgent(
  options?: Parameters<typeof runAcpAgent>[3],
  extMethod?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>,
) {
  const agentPromise = runAcpAgent(
    mockConfig,
    makeSessionSettings(),
    mockArgv,
    options,
  );
  await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined(), {
    interval: 5,
  });
  let connectionReady = false;
  const agent = capturedAgentFactory!({
    ...(extMethod ? { extMethod } : {}),
    get closed() {
      if (!connectionReady) {
        throw new Error(
          'ACP connection is not initialized during agent construction',
        );
      }
      return mockConnectionState.promise;
    },
  }) as AgentLike;
  connectionReady = true;
  return { agent, agentPromise };
}

async function bootInitializedAcpAgent(
  settings: LoadedSettings,
  privateParentCapability?: string,
  mcpAppHost = false,
) {
  const agentPromise = privateParentCapability
    ? runAcpAgent(mockConfig, settings, mockArgv, {
        privateParentCapability,
      })
    : runAcpAgent(mockConfig, settings, mockArgv);
  await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined(), {
    interval: 5,
  });
  const agent = capturedAgentFactory!({
    get closed() {
      return mockConnectionState.promise;
    },
  }) as AgentLike;
  await agent.initialize({
    clientCapabilities: mcpAppHost
      ? { _meta: { 'qwen.mcpAppHost': true } }
      : {},
    ...(privateParentCapability
      ? {
          _meta: {
            'qwen-code/private-parent-capability': privateParentCapability,
          },
        }
      : {}),
  });
  return { agent, agentPromise };
}

async function withEmptyTrustedFolders<T>(
  run: (directory: string) => Promise<T>,
): Promise<T> {
  const previousPath = process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-acp-managed-cd-'),
  );
  const trustedFoldersPath = path.join(directory, 'trusted-folders.json');
  await fs.writeFile(trustedFoldersPath, '{}', 'utf8');
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = trustedFoldersPath;
  resetTrustedFoldersForTesting();
  try {
    return await run(directory);
  } finally {
    if (previousPath === undefined) {
      delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    } else {
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = previousPath;
    }
    resetTrustedFoldersForTesting();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function bootRelocatableSession(
  settings: LoadedSettings,
  privateParentCapability?: string,
) {
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';
  const innerConfig = await setupSessionMocks(sessionId);
  Object.assign(innerConfig, {
    getTargetDir: vi.fn().mockReturnValue('/tmp'),
    isRestrictiveSandbox: vi.fn().mockReturnValue(false),
    relocateWorkingDirectory: vi.fn().mockResolvedValue({}),
    // The gate reads config.getFolderTrust() (admission-workspace flag),
    // so mirror the fed workspace's security.folderTrust.enabled here.
    getFolderTrust: vi
      .fn()
      .mockReturnValue(settings.merged.security?.folderTrust?.enabled ?? false),
  });
  Object.assign(innerConfig.getLlmClient(), {
    addWorkingDirectoryChangedContext: vi.fn().mockResolvedValue(undefined),
  });
  vi.mocked(loadSettings).mockReturnValue(settings);
  const running = await bootInitializedAcpAgent(
    settings,
    privateParentCapability,
  );
  await running.agent.newSession({ cwd: '/tmp', mcpServers: [] });
  return { ...running, sessionId, innerConfig };
}

async function managedConversationExpectation(root: string, sessionId: string) {
  const canonicalRoot = await fs.realpath(root);
  const name = getConversationDirectoryName(sessionId);
  const canonicalChild = await fs.realpath(path.join(canonicalRoot, name));
  const rootStats = await fs.lstat(canonicalRoot);
  const childStats = await fs.lstat(canonicalChild);
  const normalizedInode = (inode: number) =>
    Number.isSafeInteger(inode) && inode > 0 ? inode : 0;
  return {
    canonicalSessionId: sessionId,
    root: {
      canonicalPath: canonicalRoot,
      device: rootStats.dev,
      inode: normalizedInode(rootStats.ino),
    },
    child: {
      name,
      canonicalPath: canonicalChild,
      device: childStats.dev,
      inode: normalizedInode(childStats.ino),
    },
  };
}

async function setupSourceMocks(sessionId: string) {
  const innerConfig = await setupSessionMocks(sessionId);
  const recording = {
    flush: vi.fn().mockResolvedValue(undefined),
    recordSessionSourcesSnapshot: vi.fn().mockResolvedValue(undefined),
  };
  innerConfig.getChatRecordingService = vi.fn().mockReturnValue(recording);
  innerConfig.getSessionService = vi
    .fn()
    .mockReturnValue({ readSessionSources: vi.fn().mockResolvedValue({}) });
  let service:
    | import('@qwen-code/qwen-code-core').SessionSourceService
    | undefined;
  innerConfig.setSessionSourceServiceFactory.mockImplementation(
    (
      factory: () => import('@qwen-code/qwen-code-core').SessionSourceService,
    ) => {
      service = factory();
    },
  );
  innerConfig.getSessionSourceService.mockImplementation(() => service);
  return { innerConfig, recording };
}

// Shared boot helper for the qwen/settings/* handler tests below.
async function bootCoreSettingsAgent(settings: LoadedSettings) {
  vi.mocked(loadSettings).mockReturnValue(settings);
  const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);
  await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined(), {
    interval: 5,
  });
  const agent = capturedAgentFactory!({
    get closed() {
      return mockConnectionState.promise;
    },
  }) as AgentLike;
  return { agent, agentPromise };
}

const VALID_SESSION_ID = '12345678-1234-1234-1234-1234567890ab';

function mockSessionServiceLoad(result: unknown, onRead?: () => void) {
  vi.mocked(SessionService).mockImplementation(
    () =>
      ({
        loadSession: vi.fn().mockImplementation(async () => {
          onRead?.();
          return result;
        }),
      }) as unknown as InstanceType<typeof SessionService>,
  );
}
export function setMockConfig(config: Config) {
  mockConfig = config;
}
export function resetAgentFactory() {
  capturedAgentFactory = undefined;
}
export {
  mockConfig,
  mockArgv,
  capturedAgentFactory,
  type AgentSideConnectionLike,
  type AgentLike,
  makeSessionSettings,
  setupSessionMocks,
  lastSessionMock,
  bootInitializedAcpAgent,
  trackCloseGateHeld,
  acpLocalReadRootsEnv,
  expectAcpLocalReadRoots,
  expectedDefaultAcpLocalReadRoots,
  restoreOptionalEnv,
  makeInnerConfig,
  bootAcpAgent,
  VALID_SESSION_ID,
  setupSourceMocks,
  withEmptyTrustedFolders,
  bootRelocatableSession,
  managedConversationExpectation,
  bootCoreSettingsAgent,
  makeCoreSettings,
  makeMemorySettings,
  mockSessionServiceLoad,
};
