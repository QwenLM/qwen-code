/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockDebugLogger,
  mockListSavedWorkflows,
  mockListWorkflowSnapshots,
  mockClaimInterruptedWorkflowRuns,
} from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  mockConfig,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  lastSessionMock,
  bootAcpAgent,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import type { UsageHistory } from '@qwen-code/qwen-code-core/telemetry/usage-history.js';
import { runAcpAgent } from './acpAgent.js';
import { APPROVAL_MODES, uiTelemetryService } from '@qwen-code/qwen-code-core';
import { SESSION_SOURCE_META_KEY } from '@qwen-code/acp-bridge';
import { buildAvailableCommandsSnapshot } from './session/Session.js';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-bridge/status';

import { readContextUsageItem } from '../ui/commands/context-inspector.js';
import { readContextUsageMessages } from '../ui/commands/context-messages.js';

vi.mock('../ui/commands/context-inspector.js', () => ({
  readContextUsageItem: vi.fn(),
}));

vi.mock('../ui/commands/context-messages.js', () => ({
  readContextUsageMessages: vi.fn(),
}));

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('validates context item reads and keeps private failures out of ACP', async () => {
    mockDebugLogger.warn.mockClear();
    const sessionId = 'session-item';
    const config = await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    const read = vi.mocked(readContextUsageItem);
    const method = SERVE_STATUS_EXT_METHODS.sessionContextUsageItem;
    const params = {
      sessionId,
      category: 'skills',
      itemKey: 'foo',
      part: 'body',
    };
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await expect(
        agent.extMethod(method, { ...params, maxBytes: '1' }),
      ).rejects.toThrow('Invalid context item parameters');
      await expect(
        agent.extMethod(method, { ...params, maxbytes: 1024 }),
      ).rejects.toThrow('Invalid context item parameters');
      Object.assign(config, { isTrustedFolder: () => false });
      await expect(agent.extMethod(method, params)).rejects.toMatchObject({
        data: { errorKind: 'untrusted_workspace' },
      });
      expect(read).not.toHaveBeenCalled();
      Object.assign(config, { isTrustedFolder: () => true });
      read
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('private body'));
      await expect(agent.extMethod(method, params)).rejects.toMatchObject({
        data: { errorKind: 'context_usage_item_not_found' },
      });
      await expect(agent.extMethod(method, params)).rejects.toThrow(
        'Context item read failed',
      );
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('private body'),
      );
      read.mockResolvedValueOnce({
        category: 'skills',
        itemKey: 'foo',
        part: 'body',
        title: 'foo',
        format: 'text',
        content: 'abc',
        byteLength: 3,
        totalBytes: 3,
        estimatedTokens: 1,
        truncated: false,
      });
      await expect(agent.extMethod(method, params)).resolves.toMatchObject({
        v: 1,
        sessionId,
        workspaceCwd: '/tmp',
        item: { content: 'abc' },
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
  it('validates context message window reads and keeps failures private', async () => {
    const sessionId = 'session-messages';
    const config = await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    const read = vi.mocked(readContextUsageMessages);
    const method = SERVE_STATUS_EXT_METHODS.sessionContextUsageMessages;
    const params = { sessionId, offset: 0, limit: 10 };
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await expect(
        agent.extMethod(method, { ...params, limit: '10' }),
      ).rejects.toThrow('Invalid context messages parameters');
      Object.assign(config, { isTrustedFolder: () => false });
      await expect(agent.extMethod(method, params)).rejects.toMatchObject({
        data: { errorKind: 'untrusted_workspace' },
      });
      expect(read).not.toHaveBeenCalled();
      Object.assign(config, { isTrustedFolder: () => true });
      read.mockRejectedValueOnce(new Error('private history'));
      await expect(agent.extMethod(method, params)).rejects.toThrow(
        'Context messages read failed',
      );
      read.mockResolvedValueOnce({
        snapshotRevision: 'v1:1:1:1:0',
        totalEntries: 1,
        filteredEntries: 1,
        offset: 0,
        limit: 50,
        hasMore: false,
        totalEstimatedTokens: 12,
        compressedPrefixCount: 0,
        entries: [],
      });
      await expect(agent.extMethod(method, params)).resolves.toMatchObject({
        v: 1,
        sessionId,
        workspaceCwd: '/tmp',
        totalEntries: 1,
        entries: [],
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
  it('stores ACP session source metadata on the session config', async () => {
    const innerConfig = await setupSessionMocks('session-source');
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
    }) as AgentLike;

    try {
      await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
        _meta: {
          [SESSION_SOURCE_META_KEY]: {
            sourceType: 'channel',
            sourceId: 'feishu-main',
          },
        },
      });

      expect(innerConfig.setSessionSource).toHaveBeenCalledWith(
        'channel',
        'feishu-main',
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('session model selectors distinguish the same model id on different endpoints', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      getModel: vi.fn().mockReturnValue('shared-model'),
      getAuthType: vi.fn().mockReturnValue('api-key'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        authType: 'api-key',
        model: 'shared-model',
        baseUrl: 'https://two.example/v1',
      }),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://two.example/v1'),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'shared-model',
          label: 'Provider One',
          authType: 'api-key',
          baseUrl: 'https://one.example/v1',
          registryBaseUrl: 'https://one.example/v1',
        },
        {
          id: 'shared-model',
          label: 'Provider Two',
          authType: 'api-key',
          baseUrl: 'https://two.example/v1',
          registryBaseUrl: 'https://two.example/v1',
        },
      ]),
    });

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
    }) as AgentLike;

    const session = (await agent.newSession({
      cwd: '/tmp',
      mcpServers: [],
    })) as {
      models: {
        currentModelId: string;
        availableModels: Array<{ modelId: string }>;
      };
      configOptions: Array<{
        id: string;
        currentValue: string;
        options: Array<{ value: string }>;
      }>;
    };
    const context = (await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionContext,
      { sessionId },
    )) as {
      state: {
        models: {
          currentModelId: string;
          availableModels: Array<{ modelId: string }>;
        };
      };
    };
    const modelIds = session.models.availableModels.map(
      (model) => model.modelId,
    );
    const modelOption = session.configOptions.find(
      (option) => option.id === 'model',
    );

    expect(new Set(modelIds)).toHaveLength(2);
    expect(modelIds).toEqual([
      expect.stringMatching(/^qwen-route:v1:/),
      expect.stringMatching(/^qwen-route:v1:/),
    ]);
    expect(modelOption?.options.map((option) => option.value)).toEqual(
      modelIds,
    );
    expect(session.models.currentModelId).toBe(modelIds[1]);
    expect(modelOption?.currentValue).toBe(modelIds[1]);
    expect(
      context.state.models.availableModels.map((model) => model.modelId),
    ).toEqual(modelIds);
    expect(context.state.models.currentModelId).toBe(modelIds[1]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('status ext methods expose live session context and supported commands', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(5_000);
    Object.assign(innerConfig, {
      getChatRecordingService: () => ({ getContextSummaryCount: () => 10 }),
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        list: vi.fn().mockReturnValue([]),
      }),
      getBackgroundTaskRegistry: vi.fn().mockReturnValue({
        getAll: vi.fn().mockReturnValue([
          {
            kind: 'agent',
            id: 'agent-1',
            agentId: 'agent-1',
            description: 'Investigate streaming',
            status: 'paused',
            startTime: 1_000,
            outputFile: '/tmp/agent-1.jsonl',
            outputOffset: 12,
            notified: false,
            abortController: new AbortController(),
            subagentType: 'reviewer',
            isBackgrounded: true,
            resumeBlockedReason: 'approval required',
            pendingMessages: ['secret queue'],
          },
        ]),
      }),
      getBackgroundShellRegistry: vi.fn().mockReturnValue({
        getAll: vi.fn().mockReturnValue([
          {
            kind: 'shell',
            id: 'shell-1',
            shellId: 'shell-1',
            description: 'npm test',
            status: 'completed',
            startTime: 3_000,
            endTime: 4_500,
            outputFile: '/tmp/shell-1.log',
            outputPath: '/tmp/shell-1.log',
            outputOffset: 8,
            notified: true,
            abortController: new AbortController(),
            command: 'npm test',
            cwd: '/tmp',
            pid: 123,
            exitCode: 0,
          },
        ]),
      }),
      getMonitorRegistry: vi.fn().mockReturnValue({
        getAll: vi.fn().mockReturnValue([
          {
            kind: 'monitor',
            id: 'monitor-1',
            monitorId: 'monitor-1',
            description: 'watch logs',
            status: 'failed',
            startTime: 2_000,
            endTime: 2_500,
            outputFile: '/tmp/monitor-1.log',
            outputOffset: 0,
            notified: false,
            abortController: new AbortController(),
            command: 'tail -f app.log',
            pid: 456,
            eventCount: 3,
            lastEventTime: 2_400,
            droppedLines: 1,
            error: 'boom',
            ownerAgentId: 'agent-1',
            idleTimer: {},
          },
        ]),
      }),
      getLspStatusSnapshot: vi.fn().mockReturnValue({
        enabled: true,
        configuredServers: 1,
        readyServers: 1,
        failedServers: 0,
        inProgressServers: 0,
        notStartedServers: 0,
        servers: [
          {
            name: 'typescript',
            status: 'READY',
            languages: ['typescript'],
            transport: 'stdio',
            command: 'typescript-language-server',
            args: ['--stdio'],
            pid: 1234,
            stderrTail: 'hidden',
            rootUri: 'file:///tmp',
            workspaceFolder: '/tmp',
          },
        ],
      }),
    });
    vi.mocked(buildAvailableCommandsSnapshot).mockResolvedValueOnce({
      availableCommands: [
        {
          name: 'init',
          description: 'Initialize',
          input: null,
        },
      ],
      availableSkills: ['review'],
    });
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    mockListSavedWorkflows.mockResolvedValueOnce([
      {
        name: 'deep-review',
        source: 'project',
        scriptPath: '/tmp/.qwen/workflows/deep-review.js',
      },
      {
        name: 'release-check',
        source: 'user',
        scriptPath: '/home/test/.qwen/workflows/release-check.js',
      },
      {
        name: 'gcp:audit',
        source: 'extension',
        scriptPath: '/home/test/.qwen/extensions/gcp/workflows/audit.js',
        extensionName: 'gcp',
        description: 'Audits the project',
      },
    ]);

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
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock!.getRecoveryStatusForClient.mockReturnValue({
      kind: 'interrupted_prompt',
      canContinue: true,
      cancellationConfirmationId: 'record-uuid',
    });
    const context = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionContext,
      { sessionId },
    );
    const supportedCommands = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionSupportedCommands,
      { sessionId },
    );
    const tasks = await agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTasks, {
      sessionId,
    });
    const agents = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionAgents,
      { sessionId },
    );
    // Distinguish the admission root from the live target dir so the
    // workspaceRoot producer is pinned: a relocated session keeps its
    // admission root while the live cwd moves. Applied after the context
    // status read above so that assertion still sees the original cwd.
    vi.mocked(innerConfig.storage.getProjectRoot).mockReturnValue('/repo');
    vi.mocked(innerConfig.getTargetDir).mockReturnValue('/repo/sub');
    const contextUsage = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionContextUsage,
      { sessionId, detail: true },
    );
    // Restore the live cwd so the later LSP status assertion still sees /tmp.
    vi.mocked(innerConfig.getTargetDir).mockReturnValue('/tmp');
    const lsp = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionLspStatus,
      {
        sessionId,
      },
    );

    expect(context).toMatchObject({
      v: 1,
      sessionId,
      workspaceCwd: '/tmp',
      recovery: {
        kind: 'interrupted_prompt',
        canContinue: true,
        cancellationConfirmationId: 'record-uuid',
      },
      state: {
        _meta: { contextSummaryCount: 10 },
        models: { currentModelId: 'm(api-key)', availableModels: [] },
        modes: {
          currentModeId: 'default',
          availableModes: APPROVAL_MODES.map((id) => ({ id })),
        },
      },
    });
    expect(supportedCommands).toEqual({
      v: 1,
      sessionId,
      availableCommands: [
        {
          name: 'init',
          description: 'Initialize',
          input: null,
        },
      ],
      availableSkills: ['review'],
      workflowsEnabled: true,
      workflowToolFeatures: {
        sourceRef: true,
        agentStepId: true,
        workflowStepId: true,
        runSavedArgs: true,
        runSavedBudget: true,
        runScript: true,
        nameOnly: false,
        retryHistorical: true,
      },
      savedWorkflows: [
        { name: 'deep-review', source: 'project' },
        { name: 'release-check', source: 'user' },
        { name: 'gcp:audit', source: 'extension' },
      ],
    });
    expect(tasks).toEqual({
      v: 1,
      sessionId,
      now: 5_000,
      scheduledTasks: [],
      tasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'reviewer: Investigate streaming',
          description: 'Investigate streaming',
          status: 'paused',
          startTime: 1_000,
          runtimeMs: 4_000,
          outputFile: '/tmp/agent-1.jsonl',
          subagentType: 'reviewer',
          isBackgrounded: true,
          isIdle: false,
          resumeBlockedReason: 'approval required',
        },
        {
          kind: 'monitor',
          id: 'monitor-1',
          label: 'watch logs',
          description: 'watch logs',
          status: 'failed',
          startTime: 2_000,
          endTime: 2_500,
          runtimeMs: 500,
          command: 'tail -f app.log',
          pid: 456,
          eventCount: 3,
          lastEventTime: 2_400,
          droppedLines: 1,
          error: 'boom',
          ownerAgentId: 'agent-1',
        },
        {
          kind: 'shell',
          isBackgrounded: true,
          id: 'shell-1',
          label: 'npm test',
          description: 'npm test',
          status: 'completed',
          startTime: 3_000,
          endTime: 4_500,
          runtimeMs: 1_500,
          outputFile: '/tmp/shell-1.log',
          command: 'npm test',
          cwd: '/tmp',
          pid: 123,
          exitCode: 0,
        },
      ],
    });
    expect(JSON.stringify(tasks)).not.toContain('abortController');
    expect(agents).toMatchObject({
      v: 1,
      sessionId,
      tasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          status: 'paused',
        },
      ],
    });
    expect(JSON.stringify(tasks)).not.toContain('outputOffset');
    expect(JSON.stringify(tasks)).not.toContain('pendingMessages');
    expect(JSON.stringify(tasks)).not.toContain('idleTimer');
    expect(contextUsage).toMatchObject({
      v: 1,
      sessionId,
      workspaceCwd: '/repo/sub',
      workspaceRoot: '/repo',
      usage: {
        modelName: 'm',
        showDetails: true,
        breakdown: { instructionFiles: 30, memoryFiles: 20 },
        instructionFiles: [{ path: 'QWEN.md', tokens: 30 }],
        skillToolDefinitionTokens: 8,
        startupContextItems: [
          { key: 'environment', kind: 'environment', tokens: 4 },
        ],
      },
      formattedText: expect.stringContaining('## Context Usage'),
    });
    const { collectContextData } = await import(
      '../ui/commands/contextCommand.js'
    );
    vi.mocked(collectContextData).mockRejectedValueOnce(
      new Error('Context not initialized'),
    );
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionContextUsage, {
        sessionId,
      }),
    ).resolves.toMatchObject({
      usage: {
        breakdown: { instructionFiles: 0, memoryFiles: 0 },
        instructionFiles: [],
        memoryFiles: [],
        isEstimated: true,
      },
    });
    expect(lsp).toEqual({
      v: 1,
      sessionId,
      workspaceCwd: '/tmp',
      enabled: true,
      configuredServers: 1,
      readyServers: 1,
      failedServers: 0,
      inProgressServers: 0,
      notStartedServers: 0,
      servers: [
        {
          name: 'typescript',
          status: 'READY',
          languages: ['typescript'],
          transport: 'stdio',
          command: 'typescript-language-server',
        },
      ],
    });
    expect(JSON.stringify(lsp)).not.toContain('--stdio');
    expect(JSON.stringify(lsp)).not.toContain('hidden');
    expect(JSON.stringify(lsp)).not.toContain('pid');
    expect(JSON.stringify(lsp)).not.toContain('rootUri');
    expect(JSON.stringify(lsp)).not.toContain('workspaceFolder');
    expect(
      lastSessionMock?.buildAvailableCommandsSnapshot,
    ).toHaveBeenCalledOnce();
    expect(buildAvailableCommandsSnapshot).toHaveBeenCalledWith(innerConfig);

    // A host reads the lock from here to know the model is restricted while
    // its own run-script still starts runs.
    Object.assign(innerConfig, { isWorkflowNameOnly: () => true });
    mockListSavedWorkflows.mockResolvedValueOnce([]);
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionSupportedCommands, {
        sessionId,
      }),
    ).resolves.toMatchObject({
      workflowToolFeatures: { runScript: true, nameOnly: true },
    });

    dateNowSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('recovers workflow history only on the first workflow-inclusive tasks request', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const siblingSessionId = '22222222-2222-2222-2222-222222222222';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const taskRegistries = {
      getBackgroundTaskRegistry: vi.fn().mockReturnValue({
        getAll: vi.fn().mockReturnValue([]),
      }),
      getBackgroundShellRegistry: vi.fn().mockReturnValue({
        getAll: vi.fn().mockReturnValue([]),
      }),
      getMonitorRegistry: vi.fn().mockReturnValue({
        getAll: vi.fn().mockReturnValue([]),
      }),
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        list: vi.fn().mockReturnValue([]),
      }),
    };
    Object.assign(innerConfig, taskRegistries);
    const persistedSnapshot = {
      runId: 'wf_saved',
      description: 'Review and fix',
      meta: { name: 'review-and-fix', description: 'Review and fix' },
      status: 'completed',
      script: 'return 1;',
      phases: ['Inspect'],
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 1,
      agentsCompleted: 1,
      tokensSpent: 500,
      tokenBudgetTotal: 2_000,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    mockListWorkflowSnapshots
      .mockResolvedValueOnce([persistedSnapshot])
      .mockResolvedValueOnce([persistedSnapshot])
      .mockResolvedValueOnce([]);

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
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const siblingConfig = await setupSessionMocks(siblingSessionId);
    siblingConfig.isWorkflowsEnabled.mockReturnValue(true);
    Object.assign(siblingConfig, taskRegistries);
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    expect(mockClaimInterruptedWorkflowRuns).not.toHaveBeenCalled();
    expect(mockListWorkflowSnapshots).not.toHaveBeenCalled();
    const legacyTasks = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionTasks,
      { sessionId },
    );
    expect(legacyTasks).toMatchObject({ sessionId, tasks: [] });
    expect(mockClaimInterruptedWorkflowRuns).not.toHaveBeenCalled();
    expect(mockListWorkflowSnapshots).not.toHaveBeenCalled();

    const readWorkflowTasks = (id = sessionId) =>
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionTasks, {
        sessionId: id,
        includeWorkflows: true,
      });
    innerConfig.isWorkflowsEnabled.mockReturnValue(false);
    await expect(readWorkflowTasks()).resolves.toMatchObject({
      sessionId,
      tasks: [],
    });
    expect(mockClaimInterruptedWorkflowRuns).not.toHaveBeenCalled();
    expect(mockListWorkflowSnapshots).not.toHaveBeenCalled();
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);

    let finishRecovery!: () => void;
    mockClaimInterruptedWorkflowRuns.mockImplementationOnce(
      () =>
        new Promise<[]>((resolve) => {
          finishRecovery = () => resolve([]);
        }),
    );
    const first = readWorkflowTasks();
    const concurrent = readWorkflowTasks(siblingSessionId);
    expect(mockClaimInterruptedWorkflowRuns).toHaveBeenCalledOnce();
    expect(mockListWorkflowSnapshots).not.toHaveBeenCalled();
    finishRecovery();
    const workflowTasks = {
      sessionId,
      tasks: [
        {
          kind: 'workflow',
          id: 'wf_saved',
          label: 'review-and-fix',
          status: 'completed',
          isHistorical: true,
        },
      ],
    };
    await expect(first).resolves.toMatchObject(workflowTasks);
    await expect(concurrent).resolves.toMatchObject({
      ...workflowTasks,
      sessionId: siblingSessionId,
    });
    await expect(readWorkflowTasks()).resolves.toMatchObject({
      sessionId,
      tasks: [],
    });
    expect(mockListWorkflowSnapshots).toHaveBeenCalledTimes(3);
    expect(mockClaimInterruptedWorkflowRuns).toHaveBeenCalledOnce();
    expect(mockClaimInterruptedWorkflowRuns).toHaveBeenCalledWith(innerConfig);
    expect(
      mockClaimInterruptedWorkflowRuns.mock.invocationCallOrder[0],
    ).toBeLessThan(mockListWorkflowSnapshots.mock.invocationCallOrder[0]!);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('aggregates subagent token usage into session stats sources', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    vi.mocked(uiTelemetryService.getMetricsForSession).mockReturnValue({
      models: {
        'model-a': {
          api: { totalRequests: 3, totalErrors: 1, totalLatencyMs: 100 },
          tokens: {
            prompt: 300,
            candidates: 150,
            total: 450,
            cached: 60,
            thoughts: 10,
          },
          bySource: {
            main: {
              api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 60 },
              tokens: {
                prompt: 200,
                candidates: 100,
                total: 300,
                cached: 40,
                thoughts: 5,
              },
            },
            'general-purpose': {
              api: { totalRequests: 1, totalErrors: 1, totalLatencyMs: 40 },
              tokens: {
                prompt: 100,
                candidates: 50,
                total: 150,
                cached: 20,
                thoughts: 5,
              },
            },
          },
        },
        'model-b': {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 20 },
          tokens: {
            prompt: 50,
            candidates: 25,
            total: 75,
            cached: 10,
            thoughts: 2,
          },
          bySource: {
            'general-purpose': {
              api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 20 },
              tokens: {
                prompt: 50,
                candidates: 25,
                total: 75,
                cached: 10,
                thoughts: 2,
              },
            },
          },
        },
      },
      statsModels: {
        'model-a': {
          api: { totalRequests: 3, totalErrors: 1, totalLatencyMs: 100 },
          tokens: {
            prompt: 333,
            candidates: 150,
            total: 483,
            cached: 60,
            thoughts: 10,
          },
        },
      },
      sourceMeta: {
        'agent-id-echoer': { name: 'echoer', type: 'general-purpose' },
      },
      sourceMetrics: {
        'agent-id-echoer': {
          api: { totalRequests: 2, totalErrors: 1, totalLatencyMs: 60 },
          tokens: {
            prompt: 150,
            candidates: 75,
            total: 225,
            cached: 30,
            thoughts: 7,
          },
        },
      },
      tools: {
        totalCalls: 2,
        totalSuccess: 2,
        totalFail: 0,
        totalDurationMs: 240_000,
        byName: {
          agent: {
            count: 2,
            success: 2,
            fail: 0,
            durationMs: 240_000,
            timing: { attributedMs: 120_000, overlapMs: 0 },
            decisions: { accept: 0, reject: 0, modify: 0, auto_accept: 2 },
          },
        },
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    } as never);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    (
      lastSessionMock as unknown as { usageHistory: UsageHistory }
    ).usageHistory.request(
      1_700_000_000_000,
      42,
      'p-1',
      false,
      undefined,
      undefined,
      'model-a',
    );
    try {
      const stats = await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionStats,
        { sessionId },
      );
      expect(stats).toMatchObject({
        usageHistory: { minutes: [{ requests: 1 }] },
        executionSpans: [{ kind: 'model', label: 'model-a' }],
        executionSpansTruncated: false,
      });
      // Sources use invocation metrics while legacy bySource remains keyed by
      // stable subagent names.
      expect(stats).toMatchObject({
        models: {
          'model-a': {
            tokens: { prompt: 333, total: 483 },
          },
          'model-b': {
            tokens: { prompt: 50, total: 75 },
          },
        },
        sources: [
          {
            id: 'agent-id-echoer',
            type: 'general-purpose',
            name: 'echoer',
            tokens: {
              prompt: 150,
              candidates: 75,
              total: 225,
              cached: 30,
              thoughts: 7,
            },
          },
        ],
        tools: {
          totalDurationMs: 240_000,
          byName: {
            agent: {
              durationMs: 240_000,
              timing: { attributedMs: 120_000, overlapMs: 0 },
            },
          },
        },
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('exposes per-model generation timing in session stats', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    const api = { totalRequests: 2, totalErrors: 0, totalLatencyMs: 900 };
    const tokens = {
      prompt: 10,
      candidates: 40,
      total: 50,
      cached: 0,
      thoughts: 0,
    };
    vi.mocked(uiTelemetryService.getMetricsForSession).mockReturnValue({
      models: {
        'model-a': { api, tokens, bySource: {} },
        'model-b': { api, tokens, bySource: {} },
      },
      statsModels: {
        'model-a': {
          api,
          tokens,
          generation: {
            timedRequests: 2,
            totalTtftMs: 500,
            totalGenerationDurationMs: 400,
            totalThroughputOutputTokens: 40,
            totalTimedGenerationDurationMs: 400,
            totalOutputSpeedTokens: 40,
            totalOutputSpeedDurationMs: 900,
            last: {
              model: 'model-a',
              ttftMs: 200,
              generationDurationMs: 0,
              outputTokens: 0,
            },
          },
        },
        'model-b': { api, tokens },
      },
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    } as never);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    try {
      const stats = (await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionStats,
        { sessionId },
      )) as { models: Record<string, Record<string, unknown>> };
      expect(stats.models['model-a']['generation']).toEqual({
        timedRequests: 2,
        totalTtftMs: 500,
        totalGenerationDurationMs: 400,
        totalThroughputOutputTokens: 40,
        totalTimedGenerationDurationMs: 400,
        totalOutputSpeedTokens: 40,
        totalOutputSpeedDurationMs: 900,
      });
      expect(stats.models['model-b']).not.toHaveProperty('generation');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('exposes per-model timing samples and failures in session stats', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    const api = { totalRequests: 3, totalErrors: 1, totalLatencyMs: 900 };
    const tokens = {
      prompt: 10,
      candidates: 40,
      total: 50,
      cached: 0,
      thoughts: 0,
    };
    const byKind = Object.assign(
      Object.create(null) as Record<string, number>,
      {
        '429': 1,
      },
    );
    vi.mocked(uiTelemetryService.getMetricsForSession).mockReturnValue({
      models: {
        'model-a': { api, tokens, bySource: {} },
        'model-b': { api, tokens, bySource: {} },
      },
      statsModels: {
        'model-a': {
          api,
          tokens,
          timingSamples: [
            { at: 1_000, ttftMs: 200, generationMs: 400, outputTokens: 40 },
            {
              at: 2_000,
              ttftMs: 300,
              generationMs: 0,
              outputTokens: 5,
              source: 'explorer',
            },
          ],
          failures: {
            byKind,
            recent: [{ at: 1_500, kind: '429', source: 'explorer' }],
          },
        },
        'model-b': { api, tokens, timingSamples: [] },
      },
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    } as never);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    try {
      const stats = (await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionStats,
        { sessionId },
      )) as { models: Record<string, Record<string, unknown>> };
      expect(JSON.parse(JSON.stringify(stats.models['model-a']))).toMatchObject(
        {
          timingSamples: [
            { at: 1_000, ttftMs: 200, generationMs: 400, outputTokens: 40 },
            {
              at: 2_000,
              ttftMs: 300,
              generationMs: 0,
              outputTokens: 5,
              source: 'explorer',
            },
          ],
          failures: {
            byKind: { '429': 1 },
            recent: [{ at: 1_500, kind: '429', source: 'explorer' }],
          },
        },
      );
      expect(stats.models['model-b']).not.toHaveProperty('timingSamples');
      expect(stats.models['model-b']).not.toHaveProperty('failures');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('status ext method returns disabled LSP status', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      getLspStatusSnapshot: vi.fn().mockReturnValue({
        enabled: false,
        configuredServers: 0,
        readyServers: 0,
        failedServers: 0,
        inProgressServers: 0,
        notStartedServers: 0,
        servers: [],
      }),
    });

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
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionLspStatus, {
        sessionId,
      }),
    ).resolves.toEqual({
      v: 1,
      sessionId,
      workspaceCwd: '/tmp',
      enabled: false,
      configuredServers: 0,
      readyServers: 0,
      failedServers: 0,
      inProgressServers: 0,
      notStartedServers: 0,
      servers: [],
    });
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionLspStatus, {}),
    ).rejects.toThrow('Invalid or missing sessionId');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('status ext method returns unavailable LSP status', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      getLspStatusSnapshot: vi.fn().mockReturnValue({
        enabled: true,
        configuredServers: 0,
        readyServers: 0,
        failedServers: 0,
        inProgressServers: 0,
        notStartedServers: 0,
        servers: [],
        statusUnavailable: true,
        initializationError: 'client failed',
      }),
    });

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
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionLspStatus, {
        sessionId,
      }),
    ).resolves.toEqual({
      v: 1,
      sessionId,
      workspaceCwd: '/tmp',
      enabled: true,
      configuredServers: 0,
      readyServers: 0,
      failedServers: 0,
      inProgressServers: 0,
      notStartedServers: 0,
      statusUnavailable: true,
      initializationError: 'client failed',
      servers: [],
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('includes error field for FAILED server while stripping debug internals', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      getLspStatusSnapshot: vi.fn().mockReturnValue({
        enabled: true,
        configuredServers: 1,
        readyServers: 0,
        failedServers: 1,
        inProgressServers: 0,
        notStartedServers: 0,
        servers: [
          {
            name: 'typescript',
            status: 'FAILED',
            languages: ['typescript'],
            transport: 'stdio',
            command: 'typescript-language-server',
            error: 'connection refused',
            args: ['--stdio'],
            pid: 5678,
            stderrTail: 'ECONNREFUSED',
            exitCode: 1,
            rootUri: 'file:///tmp',
            workspaceFolder: '/tmp',
          },
        ],
      }),
    });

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
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const lsp = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionLspStatus,
      { sessionId },
    );

    expect(lsp).toEqual({
      v: 1,
      sessionId,
      workspaceCwd: '/tmp',
      enabled: true,
      configuredServers: 1,
      readyServers: 0,
      failedServers: 1,
      inProgressServers: 0,
      notStartedServers: 0,
      servers: [
        {
          name: 'typescript',
          status: 'FAILED',
          languages: ['typescript'],
          transport: 'stdio',
          command: 'typescript-language-server',
          error: 'connection refused',
        },
      ],
    });
    const lspStr = JSON.stringify(lsp);
    expect(lspStr).not.toContain('--stdio');
    expect(lspStr).not.toContain('5678');
    expect(lspStr).not.toContain('ECONNREFUSED');
    expect(lspStr).not.toContain('exitCode');
    expect(lspStr).not.toContain('rootUri');
    expect(lspStr).not.toContain('workspaceFolder');

    mockConnectionState.resolve();
    await agentPromise;
  });
});
