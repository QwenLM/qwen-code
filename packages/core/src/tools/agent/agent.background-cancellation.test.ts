/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ContextState,
  type AgentHeadless,
} from '../../agents/runtime/agent-headless.js';
import { AgentTerminateMode } from '../../agents/runtime/agent-types.js';
import { Config } from '../../config/config.js';
import { SubagentManager } from '../../subagents/subagent-manager.js';
import type { SubagentConfig } from '../../subagents/types.js';
import { AgentTool } from './agent.js';

vi.mock('../../subagents/subagent-manager.js');
vi.mock('../../agents/runtime/agent-headless.js');

const MockedSubagentManager = vi.mocked(SubagentManager);
const MockedContextState = vi.mocked(ContextState);

const definition: SubagentConfig = {
  name: 'file-search',
  description: 'Specialized agent for searching and analyzing files',
  systemPrompt: 'You are a file search specialist.',
  level: 'project',
  filePath: '/project/.qwen/agents/file-search.md',
};

const summary = {
  rounds: 1,
  totalDurationMs: 100,
  totalToolCalls: 1,
  successfulToolCalls: 1,
  failedToolCalls: 0,
  successRate: 100,
  inputTokens: 10,
  outputTokens: 5,
  totalTokens: 15,
  toolUsage: [],
};

/**
 * BackgroundTaskRegistry members the launch and turn paths call, as stubs:
 * slots are free. A missing member would surface as a throw inside the
 * turn, which the turn reports through `fail`, so a case that expects
 * another finalizer would go red rather than pass.
 */
function makeRegistry() {
  const slot = () => ({ id: Symbol('slot') });
  return {
    assertCanStartBackgroundAgent: vi.fn(),
    canStartBackgroundAgent: vi.fn().mockReturnValue(true),
    tryReserveBackgroundSlot: vi.fn().mockReturnValue(slot()),
    waitForBackgroundSlot: vi.fn().mockResolvedValue(slot()),
    releaseBackgroundSlot: vi.fn(),
    getQueuedCount: vi.fn().mockReturnValue(0),
    get: vi.fn(),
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
    restartCompletedAgent: vi.fn(),
    resolvePerModelCap: vi.fn().mockReturnValue(undefined),
    tryReserveForegroundModelSlot: vi.fn().mockReturnValue(slot()),
    waitForForegroundModelSlot: vi.fn().mockResolvedValue(slot()),
    getForegroundQueuedCount: vi.fn().mockReturnValue(0),
    getClaimedModelSlotCount: vi.fn().mockReturnValue(0),
    finalizeCancellationIfPending: vi.fn(),
    cancel: vi.fn(),
    getAll: vi.fn().mockReturnValue([]),
    queueMessage: vi.fn(),
    bridgeApprovalEvents: vi.fn().mockReturnValue(vi.fn()),
  };
}

type Registry = ReturnType<typeof makeRegistry>;

/** The tool registry of the parent, as the child config copies it. */
const stubToolRegistry = {
  copyDiscoveredToolsFrom: vi.fn(),
  registerFactory: vi.fn(),
  getAllTools: vi.fn().mockReturnValue([]),
  getAllToolNames: vi.fn().mockReturnValue([]),
  stop: vi.fn().mockResolvedValue(undefined),
};

/** A headless subagent whose run `execute` reports; `mode` is how it ended. */
function mockHeadless(mode: AgentTerminateMode, finalText: string) {
  return {
    execute: vi.fn<AgentHeadless['execute']>(),
    getCore: vi.fn().mockReturnValue({
      modelConfig: { model: 'subagent-model' },
      getEventEmitter: () => ({ on: vi.fn(), off: vi.fn() }),
    }),
    getFinalText: vi.fn().mockReturnValue(finalText),
    getExecutionSummary: vi.fn().mockReturnValue(summary),
    getTerminateMode: vi.fn().mockReturnValue(mode),
    getLastError: vi.fn().mockReturnValue(undefined),
    // The optional external-messaging hooks of a resident-capable agent.
    setExternalMessageProvider: vi.fn(),
    setExternalMessageWaiter: vi.fn(),
    setExternalMessageWaitPredicate: vi.fn(),
  } as unknown as AgentHeadless;
}

/** The stats the tool derives from `summary` for the registry. */
const stats = expect.objectContaining({
  durationMs: summary.totalDurationMs,
  totalTokens: summary.totalTokens,
});

/** Makes `agent.execute` pend until the test ends it. */
function holdExecute(agent: AgentHeadless) {
  let finish!: () => void;
  let crash!: (error: Error) => void;
  vi.mocked(agent.execute).mockImplementation(
    () =>
      new Promise<void>((resolve, reject) => {
        finish = resolve;
        crash = reject;
      }),
  );
  return { finish: () => finish(), crash: (error: Error) => crash(error) };
}

describe('how the tool finalizes a cancelled background agent', () => {
  let config: Config;
  let registry: Registry;
  let createAgentHeadless: ReturnType<typeof vi.fn>;
  let tool: AgentTool;
  let tempRoot: string;
  let projectDir: string;

  /** Points the agent's transcript at a directory the process can write. */
  const withWritableTranscript = () => {
    projectDir = path.join(tempRoot, 'project');
  };

  /** Launches `definition` in the background and waits until it is running. */
  const launch = async (agent: AgentHeadless) => {
    createAgentHeadless.mockResolvedValue({
      subagent: agent,
      dispose: vi.fn().mockResolvedValue(undefined),
    });
    const invocation = await tool.build({
      description: 'Search files',
      prompt: 'Find all TypeScript files',
      subagent_type: definition.name,
      run_in_background: true,
    });
    const execution = invocation.execute(new AbortController().signal);
    await vi.waitFor(() => expect(agent.execute).toHaveBeenCalledOnce());
    const registered = vi.mocked(registry.register).mock.calls[0]?.[0] as {
      agentId: string;
      abortController: AbortController;
    };
    return { execution, registered };
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    // The project directory is a regular file by default, so the agent's
    // transcript cannot be opened whoever runs the suite; a case that needs
    // a transcript that takes its records calls `withWritableTranscript`.
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tool-transcript-'));
    fs.writeFileSync(path.join(tempRoot, 'blocked'), 'not a directory');
    projectDir = path.join(tempRoot, 'blocked');
    registry = makeRegistry();
    createAgentHeadless = vi.fn();
    const subagentManager = {
      listSubagents: vi.fn().mockResolvedValue([definition]),
      loadSubagent: vi.fn().mockResolvedValue(definition),
      createAgentHeadless,
      resolveModelGrade: vi.fn().mockReturnValue(undefined),
      getAvailableModelGrades: vi.fn().mockReturnValue(new Map()),
      addChangeListener: () => () => {},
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
      getSubagentManager: vi.fn().mockReturnValue(subagentManager),
      getLlmClient: vi.fn().mockReturnValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getStopHookBlockingCap: vi.fn().mockReturnValue(8),
      getTranscriptPath: vi.fn().mockReturnValue('/test/transcript'),
      getTeamManager: vi.fn().mockReturnValue(undefined),
      isAgentTeamEnabled: vi.fn().mockReturnValue(false),
      isTodoWriteEnabled: vi.fn().mockReturnValue(true),
      getApprovalMode: vi.fn().mockReturnValue('default'),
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
      isInteractive: vi.fn().mockReturnValue(false),
      getExperimentalZedIntegration: vi.fn().mockReturnValue(true),
      getFileFilteringOptions: vi.fn().mockReturnValue({
        respectGitIgnore: true,
        respectQwenIgnore: true,
        customIgnoreFiles: ['.agentignore', '.aiignore'],
      }),
      getWorktreeSymlinkDirectories: vi.fn().mockReturnValue([]),
      getBackgroundTaskRegistry: vi.fn().mockReturnValue(registry),
      getMonitorRegistry: vi.fn().mockReturnValue({
        setAgentNotificationCallback: vi.fn(),
        setAgentLifecycleCallback: vi.fn(),
        cancelRunningForOwner: vi.fn(),
      }),
      getToolRegistry: vi.fn().mockReturnValue(stubToolRegistry),
      createToolRegistry: vi.fn().mockResolvedValue(stubToolRegistry),
      storage: {
        getProjectDir: () => projectDir,
      },
    } as unknown as Config;
    const values = new Map<string, unknown>();
    MockedContextState.mockImplementation(
      () =>
        ({
          set: vi.fn((key: string, value: unknown) => values.set(key, value)),
          get: (key: string) => values.get(key),
        }) as unknown as ContextState,
    );
    MockedSubagentManager.mockImplementation(() => subagentManager as never);
    tool = new AgentTool(config);
    await vi.runAllTimersAsync();
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('marks the text of an agent that threw after its cancellation landed as an error', async () => {
    const agent = mockHeadless(AgentTerminateMode.ERROR, '');
    const run = holdExecute(agent);
    const { execution, registered } = await launch(agent);
    registered.abortController.abort();
    run.crash(new Error('agent crashed after the abort'));
    await execution;
    await vi.runAllTimersAsync();

    expect(registry.finalizeCancelled).toHaveBeenCalledExactlyOnceWith(
      registered.agentId,
      'agent crashed after the abort',
      stats,
      { error: true },
    );
    expect(registry.fail).not.toHaveBeenCalled();
    expect(registry.complete).not.toHaveBeenCalled();
  });

  it('leaves the text of a clean cancellation unmarked', async () => {
    withWritableTranscript();
    const agent = mockHeadless(AgentTerminateMode.CANCELLED, 'Stopped midway');
    const run = holdExecute(agent);
    const { execution, registered } = await launch(agent);
    registered.abortController.abort();
    run.finish();
    await execution;
    await vi.runAllTimersAsync();

    expect(registry.finalizeCancelled).toHaveBeenCalledExactlyOnceWith(
      registered.agentId,
      'Stopped midway',
      stats,
      { transcriptFailed: false },
    );
    expect(registry.fail).not.toHaveBeenCalled();
    expect(registry.complete).not.toHaveBeenCalled();
  });

  it('tells the registry that the transcript took its records when the agent completes', async () => {
    withWritableTranscript();
    const agent = mockHeadless(AgentTerminateMode.GOAL, 'All done');
    const run = holdExecute(agent);
    const { execution, registered } = await launch(agent);
    run.finish();
    await execution;
    await vi.runAllTimersAsync();

    expect(registry.complete).toHaveBeenCalledExactlyOnceWith(
      registered.agentId,
      'All done',
      stats,
      { transcriptFailed: false },
    );
    expect(registry.finalizeCancelled).not.toHaveBeenCalled();
  });

  it('reports an agent that threw without a cancellation as failed', async () => {
    const agent = mockHeadless(AgentTerminateMode.ERROR, '');
    const run = holdExecute(agent);
    const { execution, registered } = await launch(agent);
    run.crash(new Error('agent crashed on its own'));
    await execution;
    await vi.runAllTimersAsync();

    expect(registry.fail).toHaveBeenCalledExactlyOnceWith(
      registered.agentId,
      'agent crashed on its own',
      stats,
    );
    expect(registry.finalizeCancelled).not.toHaveBeenCalled();
    expect(registered.abortController.signal.aborted).toBe(false);
  });

  it('tells the registry that no transcript could be opened when the agent completes', async () => {
    const agent = mockHeadless(AgentTerminateMode.GOAL, 'All done');
    const run = holdExecute(agent);
    const { execution, registered } = await launch(agent);
    run.finish();
    await execution;
    await vi.runAllTimersAsync();

    expect(registry.complete).toHaveBeenCalledExactlyOnceWith(
      registered.agentId,
      'All done',
      stats,
      { transcriptFailed: true },
    );
  });

  it('tells the registry that no transcript could be opened for a clean cancellation', async () => {
    const agent = mockHeadless(AgentTerminateMode.CANCELLED, 'Stopped midway');
    const run = holdExecute(agent);
    const { execution, registered } = await launch(agent);
    registered.abortController.abort();
    run.finish();
    await execution;
    await vi.runAllTimersAsync();

    expect(registry.finalizeCancelled).toHaveBeenCalledExactlyOnceWith(
      registered.agentId,
      'Stopped midway',
      stats,
      { transcriptFailed: true },
    );
  });
});
