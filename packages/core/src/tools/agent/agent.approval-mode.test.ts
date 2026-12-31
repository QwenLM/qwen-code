/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTool, type AgentParams } from './agent.js';
import type { ToolResultDisplay } from '../tools.js';
import { SendMessageTool } from '../send-message.js';
import type { ResidentBackgroundAgent } from '../../agents/background-tasks.js';
import { ApprovalMode, Config } from '../../config/config.js';
import { SubagentManager } from '../../subagents/subagent-manager.js';
import type { SubagentConfig } from '../../subagents/types.js';
import { AgentTerminateMode } from '../../agents/runtime/agent-types.js';
import type { AgentHeadless } from '../../agents/runtime/agent-headless.js';
import { ContextState } from '../../agents/runtime/agent-headless.js';
import type { PartListUnion } from '@google/genai';

vi.mock('../../subagents/subagent-manager.js');
vi.mock('../../agents/runtime/agent-headless.js');

const MockedSubagentManager = vi.mocked(SubagentManager);
const MockedContextState = vi.mocked(ContextState);

type AgentToolWithProtectedMethods = AgentTool & {
  createInvocation: (params: AgentParams) => {
    execute: (
      signal?: AbortSignal,
      updateOutput?: (output: ToolResultDisplay) => void,
    ) => Promise<{
      llmContent: PartListUnion;
      returnDisplay: ToolResultDisplay;
    }>;
  };
};

const { DEFAULT, AUTO } = ApprovalMode;

function makeRegistry() {
  const restartedEntry = { status: 'running' };
  return {
    assertCanStartBackgroundAgent: vi.fn(),
    canStartBackgroundAgent: vi.fn().mockReturnValue(true),
    tryReserveBackgroundSlot: vi
      .fn()
      .mockReturnValue({ id: Symbol('background-slot') }),
    waitForBackgroundSlot: vi
      .fn()
      .mockResolvedValue({ id: Symbol('background-slot') }),
    releaseBackgroundSlot: vi.fn(),
    getQueuedCount: vi.fn().mockReturnValue(0),
    get: vi.fn().mockReturnValue(restartedEntry),
    register: vi.fn(),
    unregisterForeground: vi.fn(),
    trackInlineApprovals: vi.fn().mockReturnValue(vi.fn()),
    clearInlineApproval: vi.fn(),
    complete: vi.fn(),
    fail: vi.fn(),
    finalizeCancelled: vi.fn(),
    drainMessages: vi.fn().mockReturnValue([]),
    beginFinishing: vi.fn().mockReturnValue(true),
    waitForMessages: vi.fn().mockResolvedValue([]),
    queueExternalInput: vi.fn(),
    wakeExternalInputWaiters: vi.fn(),
    appendActivity: vi.fn(),
    clearPendingToolActivity: vi.fn(),
    registerResidentAgent: vi.fn(),
    unregisterResidentAgent: vi.fn().mockReturnValue(true),
    restartCompletedAgent: vi.fn().mockReturnValue(restartedEntry),
    resolvePerModelCap: vi.fn().mockReturnValue(undefined),
    tryReserveForegroundModelSlot: vi
      .fn()
      .mockReturnValue({ id: Symbol('background-slot') }),
    waitForForegroundModelSlot: vi
      .fn()
      .mockResolvedValue({ id: Symbol('background-slot') }),
    getForegroundQueuedCount: vi.fn().mockReturnValue(0),
    getClaimedModelSlotCount: vi.fn().mockReturnValue(0),
    finalizeCancellationIfPending: vi.fn(),
    cancel: vi.fn(),
    getAll: vi.fn().mockReturnValue([]),
    queueMessage: vi.fn(),
    bridgeApprovalEvents: vi.fn().mockReturnValue(vi.fn()),
  };
}

function holdExecute(agent: AgentHeadless) {
  let release: (() => void) | undefined;
  vi.mocked(agent.execute).mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  return () => release?.();
}

describe('AgentTool resident approval-mode lease', () => {
  let config: Config;
  let agentTool: AgentTool;
  let mockSubagentManager: SubagentManager;
  let mockAgent: AgentHeadless;
  let mockSubagentDispose: ReturnType<typeof vi.fn>;
  let mockRegistry: ReturnType<typeof makeRegistry>;

  const bgSubagent: SubagentConfig = {
    name: 'monitor',
    description: 'Background monitor agent',
    systemPrompt: 'You are a monitor.',
    level: 'project',
    filePath: '/project/.qwen/agents/monitor.md',
    background: true,
  };

  const classifiedWork = {
    description: 'Run classified work',
    prompt: 'Inspect the helper',
  };

  const launch = (extra: Partial<AgentParams> = {}) =>
    (agentTool as AgentToolWithProtectedMethods)
      .createInvocation({
        description: 'Start monitor',
        prompt: 'Watch for changes',
        subagent_type: 'monitor',
        ...extra,
      })
      .execute(undefined, undefined);

  const loadAs = (extra: Partial<SubagentConfig>) =>
    vi
      .mocked(mockSubagentManager.loadSubagent)
      .mockResolvedValue({ ...bgSubagent, ...extra });

  const untilCompleted = (times: number) =>
    vi.waitFor(() => {
      expect(mockRegistry.complete).toHaveBeenCalledTimes(times);
    });

  const resident = () =>
    mockRegistry.registerResidentAgent.mock.calls[0]?.[1] as
      | ResidentBackgroundAgent
      | undefined;

  beforeEach(async () => {
    vi.useFakeTimers();

    mockRegistry = makeRegistry();
    const stubMonitorRegistry = {
      setAgentNotificationCallback: vi.fn(),
      setAgentLifecycleCallback: vi.fn(),
      cancelRunningForOwner: vi.fn(),
    };
    const stubToolRegistry = {
      copyDiscoveredToolsFrom: vi.fn(),
      registerFactory: vi.fn(),
      getAllTools: vi.fn().mockReturnValue([]),
      getAllToolNames: vi.fn().mockReturnValue([]),
      stop: vi.fn().mockResolvedValue(undefined),
    };

    config = {
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      getProjectMemoryOwner: () => ({
        cwd: '/test/project',
        memoryBaseDir: '/test/runtime',
      }),
      getTargetDir: vi.fn().mockReturnValue('/test/project'),
      getCwd: vi.fn().mockReturnValue('/test/project'),
      getWorkingDir: vi.fn().mockReturnValue('/test/project'),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getCliVersion: vi.fn().mockReturnValue('test-version'),
      getSubagentManager: vi.fn(),
      getLlmClient: vi.fn().mockReturnValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getStopHookBlockingCap: vi.fn().mockReturnValue(8),
      getTranscriptPath: vi.fn().mockReturnValue('/test/transcript'),
      getTeamManager: vi.fn().mockReturnValue(undefined),
      isAgentTeamEnabled: vi.fn().mockReturnValue(false),
      isTodoWriteEnabled: vi.fn().mockReturnValue(true),
      getApprovalMode: vi.fn().mockReturnValue(DEFAULT),
      getSessionApprovalMode: Config.prototype.getSessionApprovalMode,
      getSessionWorkflowPlanRevision: vi.fn().mockReturnValue(undefined),
      getModel: vi.fn().mockReturnValue('parent-model'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: 'parent-model',
        authType: 'openai',
      }),
      getBareMode: vi.fn().mockReturnValue(false),
      isSafeMode: vi.fn().mockReturnValue(false),
      getSandbox: vi.fn().mockReturnValue(undefined),
      getScreenReader: vi.fn().mockReturnValue(false),
      getMaxSessionTurns: vi.fn().mockReturnValue(-1),
      getMaxSubagentDepth: vi.fn().mockReturnValue(5),
      getMaxToolCalls: vi.fn().mockReturnValue(-1),
      getAgentsSettings: vi.fn().mockReturnValue({}),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      isInteractive: vi.fn().mockReturnValue(true),
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      getFileFilteringOptions: vi.fn().mockReturnValue({
        respectGitIgnore: true,
        respectQwenIgnore: true,
        customIgnoreFiles: ['.agentignore', '.aiignore'],
      }),
      getWorktreeSymlinkDirectories: vi.fn().mockReturnValue([]),
      getBackgroundTaskRegistry: vi.fn().mockReturnValue(mockRegistry),
      getMonitorRegistry: vi.fn().mockReturnValue(stubMonitorRegistry),
      getToolRegistry: vi.fn().mockReturnValue(stubToolRegistry),
      createToolRegistry: vi.fn().mockResolvedValue(stubToolRegistry),
      storage: {
        getProjectDir: () => '/tmp/qwen-test',
      },
    } as unknown as Config;

    mockAgent = {
      execute: vi.fn().mockResolvedValue(undefined),
      executeExternalInputs: vi.fn().mockResolvedValue(undefined),
      getCore: vi.fn().mockReturnValue({
        modelConfig: { model: 'subagent-model' },
        getEventEmitter: () => ({ on: vi.fn(), off: vi.fn() }),
      }),
      getFinalText: vi.fn().mockReturnValue('Monitor done'),
      getExecutionSummary: vi.fn().mockReturnValue({}),
      getTerminateMode: vi.fn().mockReturnValue(AgentTerminateMode.GOAL),
      getLastError: vi.fn().mockReturnValue(undefined),
      setExternalMessageProvider: vi.fn(),
      setExternalMessageWaiter: vi.fn(),
      setExternalMessageWaitPredicate: vi.fn(),
    } as unknown as AgentHeadless;

    const values = new Map<string, unknown>();
    MockedContextState.mockImplementation(
      () =>
        ({
          set: vi.fn((key: string, value: unknown) => values.set(key, value)),
          get: (key: string) => values.get(key),
        }) as unknown as ContextState,
    );

    mockSubagentDispose = vi.fn().mockResolvedValue(undefined);
    mockSubagentManager = {
      listSubagents: vi.fn().mockResolvedValue([bgSubagent]),
      loadSubagent: vi.fn().mockResolvedValue(bgSubagent),
      createAgentHeadless: vi.fn().mockResolvedValue({
        subagent: mockAgent,
        dispose: mockSubagentDispose,
      }),
      resolveModelGrade: vi.fn().mockReturnValue(undefined),
      getAvailableModelGrades: vi.fn().mockReturnValue(new Map()),
      addChangeListener: vi.fn(() => () => {}),
    } as unknown as SubagentManager;

    MockedSubagentManager.mockImplementation(() => mockSubagentManager);
    vi.mocked(config.getSubagentManager).mockReturnValue(mockSubagentManager);

    agentTool = new AgentTool(config);
    await vi.runAllTimersAsync();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps an external background agent resident under a DEFAULT parent for send_message follow-ups', async () => {
    // A trusted DEFAULT parent resolves the external child to AUTO, but
    // external executors never acquire the parent's AUTO rule-strip lease
    // (`createApprovalModeOverride` passes acquire → false), so residency
    // must not be withheld: otherwise follow-ups take the revive path,
    // which refuses every external executor permanently (R1-7).
    vi.mocked(config.getApprovalMode).mockReturnValue(DEFAULT);
    loadAs({ executor: { kind: 'acp', command: 'claude' } });
    await launch({
      description: 'External task',
      prompt: 'Do the task',
      run_in_background: true,
    });
    await untilCompleted(1);

    const residentRuntime = resident();
    expect(residentRuntime).toBeDefined();
    expect(residentRuntime!.continue('Continue externally')).toBe('continued');
    await vi.waitFor(() => expect(mockAgent.execute).toHaveBeenCalledTimes(2));
    expect(mockSubagentManager.createAgentHeadless).toHaveBeenCalledTimes(1);

    // A later send_message must continue on that resident runtime rather
    // than falling into the external-executor revive refusal (R1-7).
    const sendMessage = new SendMessageTool({
      getBackgroundTaskRegistry: () => ({
        get: (id: string) =>
          id === 'external-task'
            ? {
                status: 'completed',
                description: 'External task',
              }
            : undefined,
        continueResidentAgent: (id: string, message: string) =>
          id === 'external-task'
            ? residentRuntime!.continue(message)
            : 'fallback',
      }),
      getTeamManager: () => null,
      getToolRegistry: () => ({
        getAllToolNames: () => [],
      }),
      getApprovalMode: () => DEFAULT,
    } as unknown as Config);
    const sent = await sendMessage
      .build({
        task_id: 'external-task',
        message: 'Continue externally',
      })
      .execute(new AbortController().signal);
    expect(sent.error).toBeUndefined();
    expect(sent.llmContent).toContain('continued on its existing runtime');
    await vi.waitFor(() => expect(mockAgent.execute).toHaveBeenCalledTimes(3));

    const missed = await sendMessage
      .build({
        task_id: 'missing-task',
        message: 'Continue externally',
      })
      .execute(new AbortController().signal);
    expect(missed.error).toBeDefined();
    expect(mockAgent.execute).toHaveBeenCalledTimes(3);
  });

  it('retains an in-process AUTO child and re-acquires its rule strip per turn', async () => {
    const strip = vi.fn();
    const restore = vi.fn();
    Object.assign(config, {
      getPermissionManager: () => ({
        stripDangerousRulesForAutoMode: strip,
        restoreDangerousRules: restore,
      }),
    });
    const releaseExecution = holdExecute(mockAgent);
    loadAs({ approvalMode: 'auto' });
    await launch(classifiedWork);
    // Creation acquires the first turn's lease; the turn's finally releases
    // it so the idle runtime does not hold the parent's rules stripped.
    expect(strip).toHaveBeenCalledTimes(1);
    const owner = strip.mock.calls[0]![0];
    expect(owner).toBeDefined();
    releaseExecution();
    await untilCompleted(1);
    const idle = resident();
    expect(idle).toBeDefined();
    expect(mockRegistry.registerResidentAgent).toHaveBeenCalled();
    expect(mockSubagentDispose).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith(owner);

    // A hot continuation re-acquires the lease for its own turn and gives
    // it back afterwards: residency is kept without withholding the strip
    // for the runtime's whole idle lifetime (R1-7).
    expect(idle?.continue('Continue')).toBe('continued');
    await vi.waitFor(() => expect(strip).toHaveBeenCalledTimes(2));
    expect(restore).toHaveBeenCalledTimes(1);
    releaseExecution();
    await untilCompleted(2);
    expect(strip).toHaveBeenCalledTimes(2);
    expect(restore).toHaveBeenCalledTimes(2);
    expect(restore).toHaveBeenLastCalledWith(owner);
  });

  it('keeps an idle AUTO resident when the parent leaves AUTO and re-leases on continue', async () => {
    const strip = vi.fn();
    const restore = vi.fn();
    Object.assign(config, {
      getPermissionManager: () => ({
        stripDangerousRulesForAutoMode: strip,
        restoreDangerousRules: restore,
      }),
    });
    vi.mocked(config.getApprovalMode).mockReturnValue(AUTO);
    loadAs({ approvalMode: 'auto' });
    await launch(classifiedWork);
    await untilCompleted(1);
    const idle = resident();
    expect(idle).toBeDefined();
    expect(mockSubagentDispose).not.toHaveBeenCalled();

    vi.mocked(config.getApprovalMode).mockReturnValue(DEFAULT);
    expect(idle?.continue('Continue')).toBe('continued');
    await untilCompleted(2);
    expect(mockRegistry.unregisterResidentAgent).not.toHaveBeenCalled();
    expect(mockSubagentDispose).not.toHaveBeenCalled();
    // One lease per turn: creation for turn 1, re-acquired for turn 2.
    expect(strip).toHaveBeenCalledTimes(2);
    expect(restore).toHaveBeenCalledTimes(2);
  });
});
