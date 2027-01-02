/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  Agent,
  AgentSideConnection,
  LoadSessionRequest,
  LoadSessionResponse,
} from '@agentclientprotocol/sdk';
import type { SessionRestoreProjection } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SESSION_PROMPT_RECONCILIATION_META_KEY,
  type SessionPromptReconciliationResult,
  type SessionPromptReconciliationTarget,
} from '@qwen-code/qwen-code-core/services/session-prompt-reconciliation.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../config/config.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';

const transport = vi.hoisted(() => {
  const state = {
    agent: undefined as Agent | undefined,
    close: () => {},
    closed: Promise.resolve(),
    sessionUpdate: vi.fn().mockResolvedValue(undefined),
    extNotification: vi.fn().mockResolvedValue(undefined),
    reset() {
      state.agent = undefined;
      state.closed = new Promise<void>((resolve) => {
        state.close = resolve;
      });
    },
  };
  state.reset();
  return state;
});

vi.mock('@agentclientprotocol/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentclientprotocol/sdk')>()),
  AgentSideConnection: class {
    closed = transport.closed;
    sessionUpdate = transport.sessionUpdate;
    extNotification = transport.extNotification;

    constructor(factory: (connection: AgentSideConnection) => Agent) {
      transport.agent = factory(this as unknown as AgentSideConnection);
    }
  },
}));

vi.mock('./acp-output.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./acp-output.js')>()),
  createAcpOutput: () => ({
    stream: new WritableStream<Uint8Array>(),
    close: () => Promise.resolve(),
  }),
}));

vi.mock('@qwen-code/acp-bridge/ndJsonStream', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/acp-bridge/ndJsonStream')
  >()),
  ndJsonStream: vi.fn(),
}));

vi.mock('../utils/cleanup.js', () => ({
  runExitCleanup: vi.fn().mockResolvedValue(undefined),
  registerCleanup: vi.fn(),
}));

vi.mock('../peerMessaging/peer-messaging.js', () => ({
  PeerMessaging: { start: vi.fn() },
}));

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/settings/config/settings.js')
  >()),
  loadSettings: vi.fn(),
}));

vi.mock('../config/settings-cache.js', async () => {
  const settings = await import('@qwen-code/settings/config/settings.js');
  return {
    loadSettingsCached: (cwd: string) => settings.loadSettings(cwd),
  };
});

vi.mock(
  '@qwen-code/serve/support/config/config.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/config/config.js')
    >()),
    loadCliConfig: vi.fn(),
  }),
);

vi.mock('./session/Session.js', () => ({
  Session: vi.fn(),
  registerCreateSubSessionTool: vi.fn().mockResolvedValue(undefined),
}));

import { runAcpAgent } from './acpAgent.js';
import { loadCliConfig } from '../config/config.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { Session } from './session/Session.js';

const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const TARGET: SessionPromptReconciliationTarget = {
  v: 1,
  promptId: 'p1',
  at: 1_000,
  tailUuid: 'u1',
  latestOtherTerminalAt: 500,
  wedgedOtherTerminal: false,
};

const VERDICT: SessionPromptReconciliationResult = {
  ...TARGET,
  outcome: 'completed',
};

function makeProjection(
  promptReconciliation?: SessionPromptReconciliationResult,
): SessionRestoreProjection {
  return {
    sessionId: SESSION_ID,
    filePath: '/tmp/session.jsonl',
    startTime: '2026-01-01T00:00:00.000Z',
    lastUpdated: '2026-01-01T00:00:01.000Z',
    runtime: {
      apiHistory: [],
      uiTelemetryEvents: [],
      recording: {
        lastCompletedUuid: 'a1',
        turnParentUuids: [null],
      },
      goalRecords: [],
      initialTurn: 1,
      backgroundNotificationTaskIds: [],
    },
    ...(promptReconciliation ? { promptReconciliation } : {}),
  };
}

describe('QwenAgent loadSession — prompt reconciliation metadata', () => {
  const originalConsole = {
    log: console.log,
    info: console.info,
    debug: console.debug,
  };
  let workDir: string;
  let bootstrapConfig: Config;
  let agentPromise: Promise<void> | undefined;

  function makeSettings(dir: string): LoadedSettings {
    return {
      merged: { mcpServers: {}, agents: { crossSessionMessaging: false } },
      user: { path: join(dir, 'settings.json') },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
  }

  function makeInnerConfig(
    dir: string,
    projection: SessionRestoreProjection | undefined,
  ): Config {
    const mockSessionService = {
      findSessionIdIgnoringCase: vi.fn().mockResolvedValue(SESSION_ID),
      getWorktreeSessionPath: vi
        .fn()
        .mockReturnValue(join(dir, `${SESSION_ID}.worktree.json`)),
    };
    return {
      setArtifactSnapshotsEnabled: vi.fn(),
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      }),
      refreshAuth: vi.fn().mockResolvedValue(undefined),
      getModel: vi.fn().mockReturnValue('test-model'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getSessionId: vi.fn().mockReturnValue(SESSION_ID),
      getTargetDir: vi.fn().mockReturnValue(dir),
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
      getResumedSessionData: vi.fn().mockReturnValue(undefined),
      consumeSessionRestoreProjection: vi.fn().mockReturnValue(projection),
      loadPausedBackgroundAgents: vi.fn().mockResolvedValue(undefined),
      consumePendingRecoveredAgentsNotice: vi.fn().mockReturnValue(null),
      getSessionService: vi.fn().mockReturnValue(mockSessionService),
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: vi.fn().mockReturnValue([]),
        addDirectory: vi.fn(),
      }),
      getDebugMode: vi.fn().mockReturnValue(false),
      storage: { getProjectRoot: vi.fn().mockReturnValue(dir) },
      getMcpServers: vi.fn().mockReturnValue({}),
      setMcpBudgetEventCallback: vi.fn(),
    } as unknown as Config;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    transport.reset();
    workDir = await mkdtemp(join(tmpdir(), 'acp-prompt-reconcile-'));
    vi.stubEnv('QWEN_HOME', workDir);
    vi.stubEnv('QWEN_RUNTIME_DIR', workDir);
    vi.stubEnv('QWEN_SERVE_NO_MCP_POOL', '1');
    vi.spyOn(process, 'exit').mockImplementation(
      (() => undefined) as unknown as typeof process.exit,
    );
    vi.spyOn(process.stdin, 'destroy').mockImplementation(() => process.stdin);
    vi.spyOn(process.stdout, 'destroy').mockImplementation(
      () => process.stdout,
    );

    bootstrapConfig = new Config({
      sessionId: 'acp-bootstrap',
      cwd: workDir,
      targetDir: workDir,
      debugMode: false,
      model: 'test-model',
      trustedFolder: true,
      approvalMode: ApprovalMode.DEFAULT,
      chatRecording: false,
      usageStatisticsEnabled: false,
      telemetry: { enabled: false },
      overrideExtensions: [],
    });
    vi.spyOn(bootstrapConfig, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(SESSION_ID);
  });

  afterEach(async () => {
    transport.close();
    if (agentPromise) {
      await agentPromise;
      agentPromise = undefined;
    }
    await bootstrapConfig.shutdown({ shutdownTelemetry: false });
    Object.assign(console, originalConsole);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(workDir, { recursive: true, force: true });
  });

  async function bootAgent(projection: SessionRestoreProjection | undefined) {
    const readRestoreProjectionSpy = vi
      .spyOn(SessionService.prototype, 'readRestoreProjection')
      .mockResolvedValue(projection);

    vi.mocked(loadSettings).mockReturnValue(makeSettings(workDir));
    vi.mocked(loadCliConfig).mockImplementation(
      async (
        _settings,
        _argv,
        _cwd,
        _extensions,
        _hooks,
        _disabledSkills,
        _sessionMcp,
        _watcher,
        _allowDuplicate,
        extraOptions,
      ) => {
        const resolvedProjection =
          await extraOptions?.sessionRestore?.projectionSource?.(SESSION_ID);
        return makeInnerConfig(workDir, resolvedProjection);
      },
    );
    vi.mocked(Session).mockImplementation(
      (_id, config) =>
        ({
          getId: vi.fn().mockReturnValue(SESSION_ID),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(config),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          primeTurnState: vi.fn(),
          cumulativeUsage: {},
          primeRecoveredGoalPublication: vi.fn(),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          pendingWorktreeNotice: null,
        }) as unknown as InstanceType<typeof Session>,
    );

    agentPromise = runAcpAgent(
      bootstrapConfig,
      makeSettings(workDir),
      {} as CliArgs,
    );
    await vi.waitFor(() => expect(transport.agent).toBeDefined());
    return { agent: transport.agent!, readRestoreProjectionSpy };
  }

  it('forwards valid promptReconciliation target and returns verdict in response _meta', async () => {
    const { agent, readRestoreProjectionSpy } = await bootAgent(
      makeProjection(VERDICT),
    );

    const response = (await agent.loadSession!({
      sessionId: SESSION_ID,
      cwd: workDir,
      mcpServers: [],
      _meta: { [SESSION_PROMPT_RECONCILIATION_META_KEY]: TARGET },
    } as LoadSessionRequest)) as LoadSessionResponse;

    expect(readRestoreProjectionSpy).toHaveBeenCalledTimes(1);
    expect(readRestoreProjectionSpy).toHaveBeenCalledWith(
      SESSION_ID,
      expect.objectContaining({ promptReconciliation: TARGET }),
    );
    expect(response._meta?.[SESSION_PROMPT_RECONCILIATION_META_KEY]).toEqual(
      VERDICT,
    );
  });

  it('omits promptReconciliation from projection read and response _meta when target is malformed', async () => {
    const { agent, readRestoreProjectionSpy } = await bootAgent(
      makeProjection(undefined),
    );

    const response = (await agent.loadSession!({
      sessionId: SESSION_ID,
      cwd: workDir,
      mcpServers: [],
      _meta: {
        [SESSION_PROMPT_RECONCILIATION_META_KEY]: { v: 1, promptId: '' },
      },
    } as LoadSessionRequest)) as LoadSessionResponse;

    expect(readRestoreProjectionSpy).toHaveBeenCalledTimes(1);
    expect(readRestoreProjectionSpy.mock.calls[0]?.[1]).not.toHaveProperty(
      'promptReconciliation',
    );
    expect(response._meta).toBeUndefined();
  });

  it('omits promptReconciliation from response _meta when projection has no verdict', async () => {
    const { agent, readRestoreProjectionSpy } = await bootAgent(
      makeProjection(undefined),
    );

    const response = (await agent.loadSession!({
      sessionId: SESSION_ID,
      cwd: workDir,
      mcpServers: [],
      _meta: { [SESSION_PROMPT_RECONCILIATION_META_KEY]: TARGET },
    } as LoadSessionRequest)) as LoadSessionResponse;

    expect(readRestoreProjectionSpy).toHaveBeenCalledTimes(1);
    expect(readRestoreProjectionSpy).toHaveBeenCalledWith(
      SESSION_ID,
      expect.objectContaining({ promptReconciliation: TARGET }),
    );
    expect(response._meta).toBeUndefined();
  });
});
