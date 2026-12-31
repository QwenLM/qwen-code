/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockListSavedWorkflows,
  mockResolveSavedWorkflowScript,
  mockReadWorkflowSnapshot,
  mockReadWorkflowCheckpoint,
  mockClaimInterruptedWorkflowRun,
} from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  mockConfig,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  bootAcpAgent,
  lastSessionMock,
  makeInnerConfig,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { runAcpAgent } from './acpAgent.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import {
  AuthType,
  WorkflowCheckpointUnwritableError,
  WorkflowJournalUnavailableError,
  type Config,
  type WorkflowSnapshot,
} from '@qwen-code/qwen-code-core';
import { RequestError } from '@agentclientprotocol/sdk';
import { loadCliConfig } from '../config/config.js';
import { Session } from './session/Session.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('pauses and resumes a background workflow task', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const task = {
      id: 'wf-1',
      runId: 'wf-1',
      kind: 'workflow' as const,
      status: 'running' as 'running' | 'pausing' | 'paused',
      isBackgrounded: true,
    };
    const pause = vi.fn(() => {
      task.status = 'pausing';
      return true;
    });
    const resume = vi.fn(() => {
      task.status = 'running';
      return true;
    });
    Object.assign(innerConfig, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn(() => task),
        pause,
        resume,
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
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'wf-1',
        action: 'pause',
      }),
    ).resolves.toEqual({ changed: true, status: 'pausing' });
    expect(pause).toHaveBeenCalledWith('wf-1');

    task.status = 'paused';
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'wf-1',
        action: 'resume',
      }),
    ).resolves.toEqual({ changed: true, status: 'running' });
    expect(resume).toHaveBeenCalledWith('wf-1');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each(['supported-commands', 'run-saved'] as const)(
    'R1-1 contains failed workflow discovery for %s',
    async (surface) => {
      const sessionId = '11111111-1111-1111-1111-111111111111';
      const innerConfig = await setupSessionMocks(sessionId);
      const buildSessionOwnedBackground = vi.fn();
      Object.assign(innerConfig, {
        isWorkflowsEnabled: vi.fn().mockReturnValue(true),
        getWorkflowRunRegistry: vi.fn().mockReturnValue({ get: vi.fn() }),
        getToolRegistry: vi.fn().mockReturnValue({
          getTool: vi.fn().mockReturnValue({ buildSessionOwnedBackground }),
        }),
      });
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        const availableCommands = [
          { name: 'init', description: 'Initialize', input: null },
        ];
        lastSessionMock!.buildAvailableCommandsSnapshot.mockResolvedValue({
          availableCommands,
          availableSkills: ['review'],
        });
        mockListSavedWorkflows.mockRejectedValueOnce(
          new Error('workflow directory: EIO fixture'),
        );
        if (surface === 'supported-commands') {
          await expect(
            agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionSupportedCommands, {
              sessionId,
            }),
          ).resolves.toMatchObject({
            v: 1,
            sessionId,
            availableCommands,
            availableSkills: ['review'],
            workflowsEnabled: true,
            workflowToolFeatures: {
              runSavedArgs: true,
              runScript: true,
              retryHistorical: true,
            },
            savedWorkflows: [],
          });
        } else {
          await expect(
            agent.extMethod(
              SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
              {
                sessionId,
                taskId: 'deploy',
                action: 'run-saved',
              },
            ),
          ).resolves.toEqual({ changed: false });
        }
        expect(buildSessionOwnedBackground).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('H05 reads saved workflow source, path and body from one resolution', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const scriptPath = '/tmp/.qwen/workflows/deep-review.js';
    const script = [
      'export const meta = {',
      "  name: 'deep-review',",
      "  description: 'Review deeply',",
      "  phases: [{ title: 'Scan', detail: 'grep' }],",
      "  inputs: [{ name: 'dry', type: 'boolean', default: false }],",
      '}',
      "return await agent('go')",
      '',
    ].join('\n');
    mockResolveSavedWorkflowScript.mockResolvedValueOnce({
      name: 'deep-review',
      scriptPath,
      script,
      source: 'project',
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
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow, {
        sessionId,
        name: 'deep-review',
      }),
    ).resolves.toEqual({
      v: 1,
      sessionId,
      name: 'deep-review',
      workflow: {
        v: 1,
        sessionId,
        name: 'deep-review',
        source: 'project',
        scriptPath,
        script,
        inputs: [{ name: 'dry', type: 'boolean', default: false }],
        preview: {
          agentCallSites: 1,
          argsMaxDepth: 64,
          warningAgents: expect.any(Number),
          warningTokens: expect.any(Number),
          defaultModels: [],
        },
        meta: {
          name: 'deep-review',
          description: 'Review deeply',
          phases: [{ title: 'Scan', detail: 'grep' }],
        },
      },
    });
    expect(mockResolveSavedWorkflowScript).toHaveBeenCalledWith(
      'deep-review',
      expect.anything(),
    );
    expect(mockListSavedWorkflows).not.toHaveBeenCalled();

    // Unknown names and disabled Workflow controls both fail closed to null.
    mockResolveSavedWorkflowScript.mockRejectedValueOnce(new Error('missing'));
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow, {
        sessionId,
        name: 'missing',
      }),
    ).resolves.toEqual({ v: 1, sessionId, name: 'missing', workflow: null });
    innerConfig.isWorkflowsEnabled.mockReturnValue(false);
    mockListSavedWorkflows.mockClear();
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow, {
        sessionId,
        name: 'deep-review',
      }),
    ).resolves.toEqual({
      v: 1,
      sessionId,
      name: 'deep-review',
      workflow: null,
    });
    expect(mockListSavedWorkflows).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('uses the exact run id when a concurrent saved workflow uses the same script', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const tasks: Array<{
      runId: string;
      status: 'running';
      scriptPath: string;
    }> = [];
    const registry = {
      get: vi.fn((runId: string) =>
        tasks.find((candidate) => candidate.runId === runId),
      ),
    };
    const execute = vi.fn().mockImplementation(async () => {
      tasks.push({
        runId: 'wf_concurrent',
        status: 'running',
        scriptPath: '/tmp/.qwen/workflows/deep-review.js',
      });
      tasks.push({
        runId: 'wf_5678efab',
        status: 'running',
        scriptPath: '/tmp/.qwen/workflows/deep-review.js',
      });
      return { llmContent: 'started', workflowRunId: 'wf_5678efab' };
    });
    const buildSessionOwnedBackground = vi.fn().mockReturnValue({ execute });
    Object.assign(innerConfig, {
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow' ? { buildSessionOwnedBackground } : undefined,
        ),
      }),
    });
    mockListSavedWorkflows.mockResolvedValueOnce([
      {
        name: 'deep-review',
        source: 'project',
        scriptPath: '/tmp/.qwen/workflows/deep-review.js',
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'deep-review',
        action: 'run-saved',
      }),
    ).resolves.toEqual({
      changed: true,
      status: 'running',
      taskId: 'wf_5678efab',
    });
    expect(buildSessionOwnedBackground).toHaveBeenCalledWith(
      {
        scriptPath: '/tmp/.qwen/workflows/deep-review.js',
      },
      'deep-review',
    );
    expect(execute).toHaveBeenCalledOnce();

    const start = (budget: unknown) =>
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'deep-review',
        action: 'run-saved-with-budget',
        args: null,
        budget,
      });
    mockListSavedWorkflows.mockResolvedValue([
      {
        name: 'deep-review',
        source: 'project',
        scriptPath: '/tmp/.qwen/workflows/deep-review.js',
      },
    ]);
    const models = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      generationConfig: { model: 'small' },
      modelProvidersConfig: {
        openai: [
          { id: 'small' },
          { id: 'voice', voiceOnly: true },
          { id: 'image', imageOnly: true },
          { id: 'vision', visionOnly: true },
          { id: 'fast', fastOnly: true },
          { id: 'inherit' },
          { id: 'dup', baseUrl: 'https://a.invalid' },
          { id: 'dup', baseUrl: 'https://b.invalid' },
          { id: 'live', baseUrl: 'https://a.invalid', realtimeOnly: true },
          { id: 'live', baseUrl: 'https://b.invalid' },
          {
            id: 'video',
            baseUrl: 'https://a.invalid',
            videoOnly: true,
            videoProtocol: 'openai-videos',
          },
          { id: 'video', baseUrl: 'https://b.invalid' },
        ],
      },
    });
    innerConfig.getAvailableModels.mockReturnValue(models.getAvailableModels());
    innerConfig.getModelsConfig.mockReturnValue(models);
    mockResolveSavedWorkflowScript.mockResolvedValueOnce({
      name: 'deep-review',
      source: 'project',
      scriptPath: '/tmp/.qwen/workflows/deep-review.js',
      script: "return await agent('go')",
    });
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow, {
        sessionId,
        name: 'deep-review',
      }),
    ).resolves.toMatchObject({
      workflow: { preview: { defaultModels: ['openai:small'] } },
    });
    for (const invalid of [
      undefined,
      null,
      {},
      { maxAgents: 0 },
      { concurrency: 1.5 },
      { maxOutputTokens: '2' },
      { unknown: 1 },
      { defaultModel: 'openai:dup' },
      { defaultModel: 'openai:live' },
      { defaultModel: 'openai:video' },
      { defaultModel: 'openai:voice' },
      { defaultModel: 'openai:inherit' },
      { defaultModel: 'openai:missing' },
    ])
      await expect(start(invalid)).rejects.toMatchObject({
        errorKind: 'workflow_invalid_params',
      });
    expect(execute).toHaveBeenCalledOnce();
    const budget = {
      maxAgents: 1,
      concurrency: 1,
      maxOutputTokens: 42,
      defaultModel: 'openai:small',
    };
    await expect(start(budget)).resolves.toMatchObject({ changed: true });
    expect(buildSessionOwnedBackground).toHaveBeenLastCalledWith(
      { scriptPath: '/tmp/.qwen/workflows/deep-review.js', args: null },
      'deep-review',
      budget,
    );
    mockConnectionState.resolve();
    await agentPromise;
  });

  // A host that picked the definition also picks what it runs over, and needs
  // the run tied back to the definition revision it picked.
  it('starts a saved workflow with the args and sourceRef the caller sent', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const registry = {
      get: vi.fn(() => ({ runId: 'wf_5678efab', status: 'running' })),
    };
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'started',
      workflowRunId: 'wf_5678efab',
    });
    const buildSessionOwnedBackground = vi.fn().mockReturnValue({ execute });
    Object.assign(innerConfig, {
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow' ? { buildSessionOwnedBackground } : undefined,
        ),
      }),
    });
    mockListSavedWorkflows.mockResolvedValueOnce([
      {
        name: 'deep-review',
        source: 'project',
        scriptPath: '/tmp/.qwen/workflows/deep-review.js',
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
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'deep-review',
        action: 'run-saved',
        args: { question: 'which tables grew?' },
        sourceRef: { id: 'definition-7', revision: 'rev-3' },
      }),
    ).resolves.toEqual({
      changed: true,
      status: 'running',
      taskId: 'wf_5678efab',
    });
    expect(buildSessionOwnedBackground).toHaveBeenCalledWith(
      {
        args: { question: 'which tables grew?' },
        sourceRef: { id: 'definition-7', revision: 'rev-3' },
        scriptPath: '/tmp/.qwen/workflows/deep-review.js',
      },
      'deep-review',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  // The host route: it compiled the script itself, so there is no definition
  // on disk to name it by and no name to pass — the run is labelled by the
  // script's own meta.
  it('runs a script the caller supplied, under no definition name', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const registry = {
      get: vi.fn(() => ({ runId: 'wf_compiled1', status: 'running' })),
    };
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'started',
      workflowRunId: 'wf_compiled1',
    });
    const buildSessionOwnedBackground = vi.fn().mockReturnValue({ execute });
    Object.assign(innerConfig, {
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow' ? { buildSessionOwnedBackground } : undefined,
        ),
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
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'definition-7',
        action: 'run-script',
        script:
          "export const meta = { name: 'compiled', description: 'x' }\nreturn args.question",
        args: { question: 'which tables grew?' },
        sourceRef: { id: 'definition-7', revision: 'rev-3' },
      }),
    ).resolves.toEqual({
      changed: true,
      status: 'running',
      taskId: 'wf_compiled1',
    });
    expect(buildSessionOwnedBackground).toHaveBeenCalledWith(
      {
        args: { question: 'which tables grew?' },
        sourceRef: { id: 'definition-7', revision: 'rev-3' },
        script:
          "export const meta = { name: 'compiled', description: 'x' }\nreturn args.question",
      },
      undefined,
    );
    // The start key is the caller's, never read as a run id.
    expect(registry.get).toHaveBeenCalledWith('wf_compiled1');
    expect(registry.get).not.toHaveBeenCalledWith('definition-7');
    expect(mockListSavedWorkflows).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  // These refusals are the caller's request being wrong, not the daemon
  // failing: an internal error would send a host looking at daemon logs.
  it('reports workflow start validation and compile errors as parameter problems', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const sdk = await vi.importActual<
      typeof import('@agentclientprotocol/sdk')
    >('@agentclientprotocol/sdk');
    const { WorkflowRunRegistry } = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core')
    >('@qwen-code/qwen-code-core');
    const { WorkflowTool } = await import(
      '@qwen-code/qwen-code-core/tools/workflow/workflow.js'
    );
    const registry = new WorkflowRunRegistry();
    registry.setCompletionCallback(vi.fn());
    const workflowTool = new WorkflowTool({
      getWorkflowRunRegistry: () => registry,
    } as unknown as Config);
    const buildSessionOwnedBackground = vi.spyOn(
      workflowTool,
      'buildSessionOwnedBackground',
    );
    Object.assign(innerConfig, {
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow' ? workflowTool : undefined,
        ),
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
    vi.mocked(RequestError.invalidParams).mockImplementationOnce(
      sdk.RequestError.invalidParams,
    );
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'definition-7',
        action: 'run-script',
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'workflow_invalid_params' },
      message: expect.stringContaining('`script` is required'),
    });
    expect(buildSessionOwnedBackground).not.toHaveBeenCalled();

    for (const { input, message } of [
      {
        input: { script: 'return 1', sourceRef: { id: 'definition-7' } },
        message: 'sourceRef',
      },
      {
        input: { script: 'return (' },
        message: 'invalid and was not launched',
      },
      { input: { script: 'return Date.now()' }, message: 'Date.now' },
    ]) {
      vi.mocked(RequestError.invalidParams).mockImplementationOnce(
        sdk.RequestError.invalidParams,
      );
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
          sessionId,
          taskId: 'definition-7',
          action: 'run-script',
          ...input,
        }),
      ).rejects.toMatchObject({
        code: -32602,
        data: { errorKind: 'workflow_invalid_params' },
        message: expect.stringContaining(message),
      });
    }
    expect(registry.list()).toEqual([]);

    buildSessionOwnedBackground.mockReturnValueOnce({
      execute: vi.fn().mockResolvedValue({
        llmContent: 'Workflow was cancelled before it could start.',
        returnDisplay: 'Workflow cancelled.',
      }),
    } as unknown as ReturnType<
      typeof workflowTool.buildSessionOwnedBackground
    >);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'definition-7',
        action: 'run-script',
        script: 'return 1',
      }),
    ).resolves.toEqual({ changed: false });

    mockConnectionState.resolve();
    await agentPromise;
  });

  // Only overlapping starts share a claim; the key is released on return.
  it('starts one run when two run-script calls share a start key', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const registry = {
      get: vi.fn(() => ({ runId: 'wf_compiled1', status: 'running' })),
    };
    let releaseFirst: () => void = () => {};
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let inFlight = 0;
    const execute = vi.fn().mockImplementation(async () => {
      inFlight++;
      await firstStarted;
      return { llmContent: 'started', workflowRunId: 'wf_compiled1' };
    });
    const buildSessionOwnedBackground = vi.fn().mockReturnValue({ execute });
    Object.assign(innerConfig, {
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow' ? { buildSessionOwnedBackground } : undefined,
        ),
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
    const call = () =>
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'definition-7',
        action: 'run-script',
        script: 'return 1',
      });
    const first = call();
    await vi.waitFor(() => expect(inFlight).toBe(1));
    const second = await call();
    releaseFirst();

    expect(second).toEqual({ changed: false });
    await expect(first).resolves.toEqual({
      changed: true,
      status: 'running',
      taskId: 'wf_compiled1',
    });
    expect(execute).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('retries a failed workflow with its original script, args, and journal', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const task = {
      id: 'wf_1234abcd',
      runId: 'wf_1234abcd',
      kind: 'workflow' as const,
      status: 'failed' as 'failed' | 'running',
      workflowName: 'deep-review',
      script: 'return await agent(args.prompt)',
      scriptPath: '/tmp/.qwen/workflows/deep-review.js',
      args: { prompt: 'retry this path' },
    };
    const registry = {
      get: vi.fn(() => task),
      getHandle: vi.fn(() => undefined),
    };
    const execute = vi.fn().mockImplementation(async () => {
      task.status = 'running';
      return { llmContent: 'started', workflowRunId: task.runId };
    });
    const buildSessionOwnedBackground = vi.fn().mockReturnValue({ execute });
    mockResolveSavedWorkflowScript.mockRejectedValueOnce(new Error('ENOENT'));
    Object.assign(innerConfig, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow' ? { buildSessionOwnedBackground } : undefined,
        ),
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
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'wf_1234abcd',
        action: 'retry',
      }),
    ).resolves.toEqual({ changed: true, status: 'running' });
    expect(buildSessionOwnedBackground).toHaveBeenCalledWith(
      {
        script: task.script,
        args: task.args,
        resumeFromRunId: task.runId,
      },
      undefined,
    );
    expect(execute).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  // After a daemon restart the registry is empty and a run exists only as its
  // snapshot. `retry` and `rerun` used to answer `{changed: false}` for it, the
  // same shape as an unknown run id, so the host could not restart a run the
  // restart had interrupted.
  describe('retry and rerun of a run restored from history', () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const runId = 'wf_1234abcd';
    const historical = (overrides: Record<string, unknown> = {}) => ({
      runId,
      status: 'failed',
      workflowName: 'deep-review',
      script: 'return await agent(args.prompt)',
      scriptPath: '/tmp/.qwen/workflows/deep-review.js',
      args: { prompt: 'finish the review' },
      argsRecorded: true,
      sourceRef: { id: 'definition-7', revision: 'rev-3' },
      meta: null,
      phases: [],
      agentsDispatched: 2,
      agentsCompleted: 1,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
      error:
        'interrupted: the process running this workflow exited before it finished',
      ...overrides,
    });

    async function startDaemon(
      options: {
        execute?: (runs: Array<{ runId: string; status: string }>) => unknown;
      } = {},
    ) {
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.isWorkflowsEnabled.mockReturnValue(true);
      const runs: Array<{ runId: string; status: string }> = [];
      const registry = {
        get: vi.fn((id: string) => runs.find((run) => run.runId === id)),
        getHandle: vi.fn(() => undefined),
        isStarting: vi.fn(() => false),
        setLineage: vi.fn(),
      };
      const execute = vi.fn(async () => {
        if (options.execute) return options.execute(runs);
        const [params] = buildSessionOwnedBackground.mock.calls.at(-1)!;
        const resumed = params['resumeFromRunId'];
        const started = {
          runId: typeof resumed === 'string' ? resumed : 'wf_5678efab',
          status: 'running',
        };
        runs.push(started);
        return { llmContent: 'started', workflowRunId: started.runId };
      });
      const buildSessionOwnedBackground = vi.fn(
        (_params: Record<string, unknown>, _name?: string) => ({ execute }),
      );
      Object.assign(innerConfig, {
        getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
        getToolRegistry: vi.fn().mockReturnValue({
          getTool: vi.fn((name: string) =>
            name === 'workflow' ? { buildSessionOwnedBackground } : undefined,
          ),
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
      const act = (action: 'retry' | 'rerun', taskId = runId) =>
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
          sessionId,
          taskId,
          action,
        });
      const stop = async () => {
        mockConnectionState.resolve();
        await agentPromise;
      };
      return {
        agent,
        innerConfig,
        registry,
        runs,
        execute,
        buildSessionOwnedBackground,
        act,
        stop,
      };
    }

    const actualSdk = () =>
      vi.importActual<typeof import('@agentclientprotocol/sdk')>(
        '@agentclientprotocol/sdk',
      );

    afterEach(() => {
      mockReadWorkflowSnapshot.mockReset().mockResolvedValue(undefined);
      mockReadWorkflowCheckpoint.mockReset().mockResolvedValue(undefined);
      mockClaimInterruptedWorkflowRun.mockReset().mockResolvedValue(undefined);
    });

    it('retries a failed run from its snapshot, resuming its journal under the same run id', async () => {
      const daemon = await startDaemon();
      mockReadWorkflowSnapshot.mockResolvedValue(historical());

      await expect(daemon.act('retry')).resolves.toEqual({
        changed: true,
        status: 'running',
      });

      expect(daemon.buildSessionOwnedBackground).toHaveBeenCalledWith(
        {
          scriptPath: '/tmp/.qwen/workflows/deep-review.js',
          args: { prompt: 'finish the review' },
          sourceRef: { id: 'definition-7', revision: 'rev-3' },
          resumeFromRunId: runId,
        },
        'deep-review',
      );
      expect(daemon.execute).toHaveBeenCalledOnce();
      // The interrupted attempt is claimed first, so the snapshot read is
      // the one that attempt left, not an older one.
      expect(mockClaimInterruptedWorkflowRun).toHaveBeenCalledWith(
        daemon.innerConfig,
        runId,
      );
      expect(
        mockClaimInterruptedWorkflowRun.mock.invocationCallOrder[0],
      ).toBeLessThan(mockReadWorkflowSnapshot.mock.invocationCallOrder[0]!);
      await daemon.stop();
    });

    it('reruns a finished run from its snapshot under a new run id', async () => {
      const daemon = await startDaemon();
      mockReadWorkflowSnapshot.mockResolvedValue(
        historical({ status: 'completed' }),
      );

      await expect(daemon.act('rerun')).resolves.toEqual({
        changed: true,
        status: 'running',
        taskId: 'wf_5678efab',
      });

      expect(daemon.buildSessionOwnedBackground).toHaveBeenCalledWith(
        {
          scriptPath: '/tmp/.qwen/workflows/deep-review.js',
          args: { prompt: 'finish the review' },
          sourceRef: { id: 'definition-7', revision: 'rev-3' },
        },
        'deep-review',
      );
      expect(daemon.registry.setLineage).toHaveBeenCalledWith(
        'wf_5678efab',
        runId,
        'rerun',
      );
      await daemon.stop();
    });

    it('runs the snapshot script when the script path can no longer be read', async () => {
      const daemon = await startDaemon();
      mockReadWorkflowSnapshot.mockResolvedValue(historical());
      mockResolveSavedWorkflowScript.mockRejectedValueOnce(new Error('ENOENT'));

      await expect(daemon.act('retry')).resolves.toEqual({
        changed: true,
        status: 'running',
      });

      expect(daemon.buildSessionOwnedBackground).toHaveBeenCalledWith(
        {
          script: 'return await agent(args.prompt)',
          args: { prompt: 'finish the review' },
          sourceRef: { id: 'definition-7', revision: 'rev-3' },
          resumeFromRunId: runId,
        },
        undefined,
      );
      await daemon.stop();
    });

    // A run that had no args says so, so it restarts; the journal's key
    // chain is rooted in the same hash either way.
    it('restarts a run recorded as having no args', async () => {
      const daemon = await startDaemon();
      const noArgs = historical();
      delete (noArgs as { args?: unknown }).args;
      mockReadWorkflowSnapshot.mockResolvedValue(noArgs);

      await expect(daemon.act('retry')).resolves.toMatchObject({
        changed: true,
      });

      const [params] = daemon.buildSessionOwnedBackground.mock.calls[0]!;
      expect(params['args']).toBeUndefined();
      await daemon.stop();
    });

    // Before args were kept, "no args field" and "the run had none" look the
    // same. Starting such a run with none would replay nothing and
    // re-dispatch every agent while the script read `args` as undefined.
    it('refuses a snapshot written before args were kept, saying its history cannot name them', async () => {
      const sdk = await actualSdk();
      const daemon = await startDaemon();
      const legacy = historical();
      delete (legacy as { args?: unknown }).args;
      delete (legacy as { argsRecorded?: true }).argsRecorded;
      mockReadWorkflowSnapshot.mockResolvedValue(legacy);

      for (const action of ['retry', 'rerun'] as const) {
        vi.mocked(RequestError.invalidParams).mockImplementationOnce(
          sdk.RequestError.invalidParams,
        );
        await expect(daemon.act(action)).rejects.toMatchObject({
          code: -32602,
          data: { errorKind: 'workflow_args_unavailable' },
          message: expect.stringContaining('cannot say what they were'),
        });
      }
      expect(daemon.buildSessionOwnedBackground).not.toHaveBeenCalled();
      await daemon.stop();
    });

    it('refuses both actions with a named error when the snapshot could not keep the args', async () => {
      const sdk = await actualSdk();
      const daemon = await startDaemon();
      const omitted = historical({ argsOmitted: true });
      delete (omitted as { args?: unknown }).args;
      mockReadWorkflowSnapshot.mockResolvedValue(omitted);

      for (const action of ['retry', 'rerun'] as const) {
        vi.mocked(RequestError.invalidParams).mockImplementationOnce(
          sdk.RequestError.invalidParams,
        );
        await expect(daemon.act(action)).rejects.toMatchObject({
          code: -32602,
          data: { errorKind: 'workflow_args_unavailable' },
          message: expect.stringContaining('args too large to keep'),
        });
      }
      expect(daemon.buildSessionOwnedBackground).not.toHaveBeenCalled();
      await daemon.stop();
    });

    // This end of the contract: the refusal is `snapshotArgsUnavailable` and
    // nothing else. The other end -- that the projection puts the same
    // predicate on the wire as `argsUnavailable` -- is pinned in
    // `tasksSnapshot.test.ts` against the same exported function, because
    // this file's core mock lists its exports one by one and cannot import
    // the projection. Either end drifting fails its own suite.
    it.each([
      ['kept its args', {}, false],
      ['recorded that it had none', { args: undefined }, false],
      ['could not keep its args', { argsOmitted: true, args: undefined }, true],
      [
        'predates kept args',
        { argsRecorded: undefined, args: undefined },
        true,
      ],
    ])(
      'refuses a retry of a run that %s exactly when the predicate says its args are gone',
      async (_case, fields, refused) => {
        const sdk = await actualSdk();
        const daemon = await startDaemon();
        const snapshot = historical(fields);
        for (const [key, value] of Object.entries(fields)) {
          if (value === undefined) {
            delete (snapshot as Record<string, unknown>)[key];
          }
        }
        mockReadWorkflowSnapshot.mockResolvedValue(snapshot);

        const { snapshotArgsUnavailable } = await vi.importActual<
          typeof import('@qwen-code/qwen-code-core')
        >('@qwen-code/qwen-code-core');
        expect(
          snapshotArgsUnavailable(
            snapshot as Pick<
              WorkflowSnapshot,
              'args' | 'argsOmitted' | 'argsRecorded'
            >,
          ) !== undefined,
        ).toBe(refused);

        if (refused) {
          // Only the refusing rows build a RequestError; installed for the
          // others it would survive into whatever runs next.
          vi.mocked(RequestError.invalidParams).mockImplementationOnce(
            sdk.RequestError.invalidParams,
          );
          await expect(daemon.act('retry')).rejects.toMatchObject({
            data: { errorKind: 'workflow_args_unavailable' },
          });
          expect(daemon.buildSessionOwnedBackground).not.toHaveBeenCalled();
        } else {
          await expect(daemon.act('retry')).resolves.toMatchObject({
            changed: true,
          });
        }
        await daemon.stop();
      },
    );

    it('retries only a failed run, and reruns any finished one', async () => {
      const daemon = await startDaemon();
      mockReadWorkflowSnapshot.mockResolvedValue(
        historical({ status: 'completed' }),
      );

      await expect(daemon.act('retry')).resolves.toEqual({
        changed: false,
        status: 'completed',
      });
      expect(daemon.buildSessionOwnedBackground).not.toHaveBeenCalled();

      await expect(daemon.act('rerun')).resolves.toMatchObject({
        changed: true,
      });
      await daemon.stop();
    });

    // A checkpoint outlives the claim when its writer cannot be seen to
    // exit: another machine, or a pid a live process has reused. The refusal
    // has to say so — the run is otherwise indistinguishable from an unknown
    // id, and the way forward is a rerun.
    it('names the process a checkpoint records when it refuses a retry, and still allows a rerun', async () => {
      const sdk = await actualSdk();
      const daemon = await startDaemon();
      mockReadWorkflowSnapshot.mockResolvedValue(historical());
      mockReadWorkflowCheckpoint.mockResolvedValue({
        v: 1,
        runId,
        pid: 4242,
        hostname: 'builder-07',
      });

      vi.mocked(RequestError.invalidParams).mockImplementationOnce(
        sdk.RequestError.invalidParams,
      );
      await expect(daemon.act('retry')).rejects.toMatchObject({
        code: -32602,
        data: { errorKind: 'workflow_run_live_elsewhere' },
        message: expect.stringContaining('host builder-07, pid 4242'),
      });
      expect(daemon.buildSessionOwnedBackground).not.toHaveBeenCalled();

      // A rerun takes a new run id, so the live run's journal is not at risk.
      await expect(daemon.act('rerun')).resolves.toMatchObject({
        changed: true,
      });
      await daemon.stop();
    });

    // The entry check runs before the claim's await; the run can register
    // in that window, and a second runner under its id would share its
    // journal.
    it('does not start a retry for a run that registered while the claim ran', async () => {
      const daemon = await startDaemon();
      mockReadWorkflowSnapshot.mockResolvedValue(historical());
      mockClaimInterruptedWorkflowRun.mockImplementationOnce(async () => {
        daemon.runs.push({ runId, status: 'running' });
        return undefined;
      });

      await expect(daemon.act('retry')).resolves.toEqual({
        changed: false,
        status: 'running',
      });
      expect(daemon.buildSessionOwnedBackground).not.toHaveBeenCalled();
      await daemon.stop();
    });

    // A rerun cannot corrupt a live run — it takes a new id — but starting a
    // second full copy of work already in flight is not what the button
    // means, and the live path refuses it because a live entry is not
    // terminal.
    it.each(['retry', 'rerun'] as const)(
      'does not %s a run this session is already starting',
      async (action) => {
        const daemon = await startDaemon();
        mockReadWorkflowSnapshot.mockResolvedValue(historical());
        daemon.registry.isStarting.mockReturnValue(true);

        await expect(daemon.act(action)).resolves.toEqual({ changed: false });
        expect(daemon.buildSessionOwnedBackground).not.toHaveBeenCalled();
        await daemon.stop();
      },
    );

    it.each(['retry', 'rerun'] as const)(
      'does not %s a run this session still holds a handle for',
      async (action) => {
        const daemon = await startDaemon();
        mockReadWorkflowSnapshot.mockResolvedValue(historical());
        daemon.registry.getHandle.mockReturnValue({
          runId,
        } as unknown as ReturnType<typeof daemon.registry.getHandle>);

        await expect(daemon.act(action)).resolves.toEqual({ changed: false });
        expect(daemon.buildSessionOwnedBackground).not.toHaveBeenCalled();
        await daemon.stop();
      },
    );

    it('does not retry a run a sibling session is running', async () => {
      const siblingId = 'bbbbbbbb-2222-2222-2222-222222222222';
      const daemon = await startDaemon();
      mockReadWorkflowSnapshot.mockResolvedValue(historical());
      // Session B, created second, is running the run; the session that
      // asks has only its history.
      vi.mocked(loadCliConfig).mockResolvedValue({
        ...makeInnerConfig(),
        getSessionId: vi.fn().mockReturnValue(siblingId),
        isWorkflowsEnabled: vi.fn().mockReturnValue(true),
        getWorkflowRunRegistry: vi.fn().mockReturnValue({
          get: vi.fn((id: string) =>
            id === runId ? { runId, status: 'running' } : undefined,
          ),
          getHandle: vi.fn().mockReturnValue(undefined),
        }),
      } as unknown as Config);
      await daemon.agent.newSession({ cwd: '/tmp', mcpServers: [] });

      await expect(daemon.act('retry')).resolves.toEqual({ changed: false });
      // A rerun would start a second full copy of the run the sibling has.
      await expect(daemon.act('rerun')).resolves.toEqual({ changed: false });
      expect(daemon.buildSessionOwnedBackground).not.toHaveBeenCalled();
      await daemon.stop();
    });

    it('reads nothing from disk for a task id that is not a run id', async () => {
      const daemon = await startDaemon();

      for (const taskId of ['../../etc/passwd', 'wf_1234abcd/../x', 'wf_ZZ']) {
        for (const action of ['retry', 'rerun'] as const) {
          await expect(daemon.act(action, taskId)).resolves.toEqual({
            changed: false,
          });
        }
      }
      expect(mockClaimInterruptedWorkflowRun).not.toHaveBeenCalled();
      expect(mockReadWorkflowSnapshot).not.toHaveBeenCalled();
      expect(daemon.buildSessionOwnedBackground).not.toHaveBeenCalled();
      await daemon.stop();
    });

    it('answers a retry with no journal to resume with a named error the host can act on', async () => {
      const sdk = await actualSdk();
      const daemon = await startDaemon({
        execute: async () => {
          throw new WorkflowJournalUnavailableError(
            runId,
            'missing',
            `No journal found for workflow run ${runId}, so there is nothing to resume.`,
          );
        },
      });
      mockReadWorkflowSnapshot.mockResolvedValue(historical());
      vi.mocked(RequestError.invalidParams).mockImplementationOnce(
        sdk.RequestError.invalidParams,
      );

      await expect(daemon.act('retry')).rejects.toMatchObject({
        code: -32602,
        data: { errorKind: 'workflow_journal_unavailable' },
        message: expect.stringContaining(
          'rerun it to start it from the beginning',
        ),
      });
      await daemon.stop();
    });

    // The record that keeps a second runner off this journal is what failed,
    // so nothing started -- and that is the run's state, not a daemon fault.
    it('answers a retry that could not be recorded with a named error the host can act on', async () => {
      const sdk = await actualSdk();
      const daemon = await startDaemon({
        execute: async () => {
          throw new WorkflowCheckpointUnwritableError(runId);
        },
      });
      mockReadWorkflowSnapshot.mockResolvedValue(historical());
      vi.mocked(RequestError.invalidParams).mockImplementationOnce(
        sdk.RequestError.invalidParams,
      );

      await expect(daemon.act('retry')).rejects.toMatchObject({
        code: -32602,
        data: { errorKind: 'workflow_not_recorded' },
        message: expect.stringContaining('Nothing was started; try again.'),
      });
      await daemon.stop();
    });

    it('starts one retry when two arrive for the same run at once', async () => {
      const daemon = await startDaemon();
      let releaseRead: (() => void) | undefined;
      mockReadWorkflowSnapshot.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseRead = () => resolve(historical());
          }),
      );
      mockReadWorkflowSnapshot.mockResolvedValue(historical());

      const first = daemon.act('retry');
      await vi.waitFor(() => expect(releaseRead).toBeDefined());
      // The first retry holds the run's lock while it reads.
      await expect(daemon.act('retry')).resolves.toEqual({ changed: false });
      releaseRead!();
      await expect(first).resolves.toEqual({
        changed: true,
        status: 'running',
      });
      // Once the run is registered, a later retry sees it and does not
      // start it again.
      await expect(daemon.act('retry')).resolves.toEqual({
        changed: false,
        status: 'running',
      });
      expect(daemon.execute).toHaveBeenCalledOnce();
      await daemon.stop();
    });
  });

  it('reports a retry cancelled in its starting window as unchanged', async () => {
    // `execute()` reports a start that never registered — a session
    // dispose or `cancelStarting` landing while the journal was still
    // loading — by omitting `workflowRunId`. Answering `changed: true`
    // for that shape told the client a run existed that nothing would
    // ever progress.
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const task = {
      id: 'wf_1234abcd',
      runId: 'wf_1234abcd',
      kind: 'workflow' as const,
      status: 'failed' as const,
      script: 'return await agent(args.prompt)',
      scriptPath: '/runtime/workflows/generated/inline/wf_1234abcd.js',
      args: { prompt: 'retry this path' },
    };
    const registry = {
      get: vi.fn(() => task),
      getHandle: vi.fn(() => undefined),
    };
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'Workflow was cancelled before it could start.',
      returnDisplay: 'Workflow cancelled.',
    });
    const buildSessionOwnedBackground = vi.fn().mockReturnValue({ execute });
    Object.assign(innerConfig, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow' ? { buildSessionOwnedBackground } : undefined,
        ),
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
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'wf_1234abcd',
        action: 'retry',
      }),
    ).resolves.toEqual({ changed: false, status: 'failed' });
    expect(execute).toHaveBeenCalledOnce();
    expect(buildSessionOwnedBackground).toHaveBeenCalledWith(
      {
        scriptPath: task.scriptPath,
        args: task.args,
        resumeFromRunId: task.runId,
      },
      undefined,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each(['retry', 'rerun'] as const)(
    'admits only one overlapping %s request for a workflow task',
    async (action) => {
      const sessionId = '11111111-1111-1111-1111-111111111111';
      const innerConfig = await setupSessionMocks(sessionId);
      innerConfig.isWorkflowsEnabled.mockReturnValue(true);
      const task = {
        id: 'wf_1234abcd',
        runId: 'wf_1234abcd',
        kind: 'workflow' as const,
        status: 'failed' as 'failed' | 'running',
        script: 'return await agent(args.prompt)',
        args: { prompt: 'retry this path' },
      };
      const rerunTask = {
        ...task,
        id: 'wf_5678efab',
        runId: 'wf_5678efab',
        status: 'running' as const,
      };
      let releaseStart!: () => void;
      const startGate = new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      let rerunStarted = false;
      const registry = {
        get: vi.fn((runId: string) => {
          if (runId === task.runId) return task;
          if (rerunStarted && runId === rerunTask.runId) return rerunTask;
          return undefined;
        }),
        getHandle: vi.fn(() => undefined),
        setLineage: vi.fn().mockReturnValue(true),
      };
      const execute = vi.fn().mockImplementation(async () => {
        await startGate;
        if (action === 'retry') task.status = 'running';
        else rerunStarted = true;
        return {
          llmContent: 'started',
          workflowRunId: action === 'rerun' ? rerunTask.runId : task.runId,
        };
      });
      const buildSessionOwnedBackground = vi.fn().mockReturnValue({ execute });
      Object.assign(innerConfig, {
        getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
        getToolRegistry: vi.fn().mockReturnValue({
          getTool: vi.fn((name: string) =>
            name === 'workflow' ? { buildSessionOwnedBackground } : undefined,
          ),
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
      const first = agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
        { sessionId, taskId: task.runId, action },
      );
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
          sessionId,
          taskId: task.runId,
          action,
        }),
      ).resolves.toEqual({ changed: false, status: 'failed' });
      expect(execute).toHaveBeenCalledOnce();

      releaseStart();
      await expect(first).resolves.toEqual(
        action === 'retry'
          ? { changed: true, status: 'running' }
          : {
              changed: true,
              status: 'running',
              taskId: rerunTask.runId,
            },
      );

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('does not start a retry while deleting the same workflow history', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const task = {
      id: 'wf_1234abcd',
      runId: 'wf_1234abcd',
      kind: 'workflow' as const,
      status: 'failed' as const,
      script: 'return await agent(args.prompt)',
      args: { prompt: 'retry this path' },
    };
    const registry = {
      get: vi.fn(() => task),
      getHandle: vi.fn(() => undefined),
    };
    const execute = vi.fn().mockResolvedValue({ llmContent: 'started' });
    const buildSessionOwnedBackground = vi.fn().mockReturnValue({ execute });
    Object.assign(innerConfig, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow' ? { buildSessionOwnedBackground } : undefined,
        ),
      }),
    });
    let finishDeletion!: () => void;
    const deletionGate = new Promise<void>((resolve) => {
      finishDeletion = resolve;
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
    lastSessionMock!.deleteWorkflowHistory.mockImplementationOnce(async () => {
      await deletionGate;
      return true;
    });
    const deletion = agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
      { sessionId, taskId: task.runId, action: 'delete-history' },
    );
    await vi.waitFor(() =>
      expect(lastSessionMock!.deleteWorkflowHistory).toHaveBeenCalledOnce(),
    );

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: task.runId,
        action: 'retry',
      }),
    ).resolves.toEqual({ changed: false, status: 'failed' });
    expect(execute).not.toHaveBeenCalled();

    finishDeletion();
    await expect(deletion).resolves.toEqual({ changed: true });
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reruns a terminal workflow from scratch with a new run id', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const task = {
      id: 'wf_1234abcd',
      runId: 'wf_1234abcd',
      kind: 'workflow' as const,
      status: 'failed' as 'failed' | 'running',
      workflowName: 'deep-review',
      script: 'return await agent(args.prompt)',
      scriptPath: '/tmp/.qwen/workflows/deep-review.js',
      args: { prompt: 'rerun everything' },
    };
    const rerun = {
      ...task,
      id: 'wf_5678efab',
      runId: 'wf_5678efab',
      status: 'running' as const,
    };
    const concurrentRerun = {
      ...task,
      id: 'wf_concurrent',
      runId: 'wf_concurrent',
      status: 'running' as const,
    };
    const tasks = [task];
    const setLineage = vi.fn(
      (runId: string, sourceRunId: string, startMode: 'rerun') => {
        const entry = tasks.find((candidate) => candidate.runId === runId);
        if (!entry) return false;
        Object.assign(entry, { sourceRunId, startMode });
        return true;
      },
    );
    const registry = {
      get: vi.fn((runId: string) =>
        tasks.find((candidate) => candidate.runId === runId),
      ),
      getHandle: vi.fn(() => undefined),
      setLineage,
    };
    const execute = vi.fn().mockImplementation(async () => {
      tasks.push(concurrentRerun, rerun);
      return { llmContent: 'started', workflowRunId: rerun.runId };
    });
    const buildSessionOwnedBackground = vi.fn().mockReturnValue({ execute });
    Object.assign(innerConfig, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow' ? { buildSessionOwnedBackground } : undefined,
        ),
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
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: task.runId,
        action: 'rerun',
      }),
    ).resolves.toEqual({
      changed: true,
      status: 'running',
      taskId: rerun.runId,
    });
    expect(buildSessionOwnedBackground).toHaveBeenCalledWith(
      {
        scriptPath: task.scriptPath,
        args: task.args,
      },
      task.workflowName,
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(rerun).toMatchObject({
      sourceRunId: task.runId,
      startMode: 'rerun',
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('deletes a restored workflow from persistent session history', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.isWorkflowsEnabled.mockReturnValue(true);
    const { isWorkflowRunPersistenceActive } = await import(
      '@qwen-code/qwen-code-core/agents/workflow-run-registry.js'
    );
    mockClaimInterruptedWorkflowRun.mockImplementationOnce(
      async (config: Config, runId: string) => {
        expect(isWorkflowRunPersistenceActive(config, runId)).toBe(false);
      },
    );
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
    lastSessionMock!.deleteWorkflowHistory.mockResolvedValueOnce(true);

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'wf_abcd',
        action: 'delete-history',
      }),
    ).resolves.toEqual({ changed: true });
    expect(mockClaimInterruptedWorkflowRun).toHaveBeenCalledWith(
      innerConfig,
      'wf_abcd',
    );
    expect(lastSessionMock!.deleteWorkflowHistory).toHaveBeenCalledWith(
      'wf_abcd',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('still sees a live workflow run whose owning session was closed', async () => {
    // R7-10: the liveness gate iterated `this.sessions` only, but a run
    // outlives its session's removal — close/kill/shutdown use force
    // semantics and a background run owns a detached controller. Once
    // `removeStoredSessionEntry` deleted the session, a still-settling run
    // was invisible here and unreachable by the delete handler's sibling
    // `removeTerminal` loop, so a sibling delete-history removed the LIVE
    // run's journal and snapshot and answered `{changed: true}` — and the
    // orphan's settlement write recreated the file it had just deleted.
    const sessionIdA = 'aaaaaaaa-1111-1111-1111-111111111111';
    const sessionIdB = 'bbbbbbbb-2222-2222-2222-222222222222';
    const runId = 'wf_orphan1';
    const innerConfigA = await setupSessionMocks(sessionIdA);
    innerConfigA.isWorkflowsEnabled.mockReturnValue(true);
    Object.assign(innerConfigA, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({ runId, status: 'failed' }),
        getHandle: vi.fn().mockReturnValue(undefined),
        removeTerminal: vi.fn().mockReturnValue(true),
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
    const sessionMockA = lastSessionMock!;

    // Session B owns a run that is terminal but still settling: the
    // handle lives until the snapshot write lands.
    const entryB = { runId, status: 'failed' as const };
    const registryB = {
      get: vi.fn().mockReturnValue(entryB),
      getHandle: vi.fn().mockReturnValue({ completion: Promise.resolve() }),
      removeTerminal: vi.fn().mockReturnValue(false),
      hasRunningEntries: vi.fn().mockReturnValue(false),
      list: vi.fn().mockReturnValue([entryB]),
      abortAll: vi.fn(),
    };
    const innerConfigB = {
      ...makeInnerConfig(),
      getSessionId: vi.fn().mockReturnValue(sessionIdB),
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registryB),
    };
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfigB as unknown as Config,
    );
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const sessionCalls = vi.mocked(Session).mock.calls;
    const predicateA = sessionCalls[0][7] as (runId: string) => boolean;
    // While B is in the session map the gate already answered correctly.
    expect(predicateA(runId)).toBe(true);

    // Force-close B. Before the fix the registry vanished with the map
    // entry and the gate went blind for the rest of the settlement.
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
      sessionId: sessionIdB,
    });
    expect(predicateA(runId)).toBe(true);

    // A delete-history from A must refuse for as long as the handle lives.
    sessionMockA.deleteWorkflowHistory.mockResolvedValue(false);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId: sessionIdA,
        taskId: runId,
        action: 'delete-history',
      }),
    ).resolves.toEqual({ changed: false });

    // Once the orphan settles and releases its handle the retained
    // registry is pruned and the gate stops answering for it.
    registryB.getHandle.mockReturnValue(undefined);
    expect(predicateA(runId)).toBe(false);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('prunes drained registries of closed sessions when another session closes', async () => {
    // Retained registries were pruned only inside the delete-history
    // liveness check. A daemon that closes sessions mid-run but never
    // deletes history kept every one of them for its whole lifetime.
    const sessionIdA = 'aaaaaaaa-1111-1111-1111-111111111111';
    const sessionIdB = 'bbbbbbbb-2222-2222-2222-222222222222';
    const sessionIdC = 'cccccccc-3333-3333-3333-333333333333';
    const innerConfigA = await setupSessionMocks(sessionIdA);
    innerConfigA.isWorkflowsEnabled.mockReturnValue(true);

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

    const drainingRegistry = () => ({
      get: vi.fn().mockReturnValue(undefined),
      getHandle: vi.fn().mockReturnValue(undefined),
      removeTerminal: vi.fn().mockReturnValue(false),
      hasRunningEntries: vi.fn().mockReturnValue(true),
      list: vi.fn().mockReturnValue([]),
      abortAll: vi.fn(),
    });
    const openAndClose = async (sessionId: string, registry: unknown) => {
      vi.mocked(loadCliConfig).mockResolvedValue({
        ...makeInnerConfig(),
        getSessionId: vi.fn().mockReturnValue(sessionId),
        isWorkflowsEnabled: vi.fn().mockReturnValue(true),
        getWorkflowRunRegistry: vi.fn().mockReturnValue(registry),
      } as unknown as Config);
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId,
      });
    };
    const retained = (
      agent as unknown as { detachedWorkflowRegistries: Set<unknown> }
    ).detachedWorkflowRegistries;

    const registryB = drainingRegistry();
    await openAndClose(sessionIdB, registryB);
    expect([...retained]).toEqual([registryB]);

    // B's run settles. Nothing observes that directly — the next close
    // is where the retention set gets a chance to let go of it.
    registryB.hasRunningEntries.mockReturnValue(false);
    const registryC = drainingRegistry();
    await openAndClose(sessionIdC, registryC);
    expect([...retained]).toEqual([registryC]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('retains a closed session registry while a workflow is starting', async () => {
    const sessionIdA = 'aaaaaaaa-1111-1111-1111-111111111111';
    const sessionIdB = 'bbbbbbbb-2222-2222-2222-222222222222';
    const runId = 'wf_starting1';
    const innerConfigA = await setupSessionMocks(sessionIdA);
    innerConfigA.isWorkflowsEnabled.mockReturnValue(true);
    Object.assign(innerConfigA, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({ runId, status: 'failed' }),
        getHandle: vi.fn().mockReturnValue(undefined),
        isStarting: vi.fn().mockReturnValue(false),
        removeTerminal: vi.fn().mockReturnValue(true),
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

    let starting = true;
    const registryB = {
      get: vi.fn().mockReturnValue(undefined),
      getHandle: vi.fn().mockReturnValue(undefined),
      isStarting: vi.fn(() => starting),
      removeTerminal: vi.fn().mockReturnValue(false),
      hasRunningEntries: vi.fn(() => starting),
      list: vi.fn().mockReturnValue([]),
      abortAll: vi.fn(),
    };
    const innerConfigB = {
      ...makeInnerConfig(),
      getSessionId: vi.fn().mockReturnValue(sessionIdB),
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registryB),
    };
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfigB as unknown as Config,
    );
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const predicateA = vi.mocked(Session).mock.calls[0][7] as (
      candidateRunId: string,
    ) => boolean;
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
      sessionId: sessionIdB,
    });

    expect(predicateA(runId)).toBe(true);
    starting = false;
    expect(predicateA(runId)).toBe(false);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it("serializes a sibling session's retry against a history deletion", async () => {
    // R5-9: the mutual-exclusion claim used to be keyed `sessionId\0taskId`,
    // which serialized nothing that mattered — all sessions share one
    // snapshot store. A sibling's retry passes canStart (`failed`, no
    // handle), takes its own per-session claim, then awaits journal
    // load/compile before `register()`; a delete-history landing in that
    // structural window saw the run terminal and handle-less in every
    // registry, deleted the journal directory and snapshot, and answered
    // `{changed: true}` — after which the retry re-registered and its
    // settlement re-persisted the history the user was told was deleted.
    // With a task-global claim one of the two must refuse.
    const sessionIdA = 'aaaaaaaa-1111-1111-1111-111111111111';
    const sessionIdB = 'bbbbbbbb-2222-2222-2222-222222222222';
    const runId = 'wf_shared1';
    const innerConfigA = await setupSessionMocks(sessionIdA);
    innerConfigA.isWorkflowsEnabled.mockReturnValue(true);
    Object.assign(innerConfigA, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({ runId, status: 'failed' }),
        getHandle: vi.fn().mockReturnValue(undefined),
        removeTerminal: vi.fn().mockReturnValue(true),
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
    const sessionMockA = lastSessionMock!;

    // Session B parks its retry exactly where the race lived: past
    // canStart, inside the await that precedes `register()`.
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    const execute = vi.fn(async () => {
      await retryGate;
      return { llmContent: 'started', workflowRunId: runId };
    });
    const innerConfigB = {
      ...makeInnerConfig(),
      getSessionId: vi.fn().mockReturnValue(sessionIdB),
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({
          runId,
          status: 'failed',
          script: 'return await agent("x")',
          args: undefined,
        }),
        getHandle: vi.fn().mockReturnValue(undefined),
        removeTerminal: vi.fn().mockReturnValue(false),
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow'
            ? { buildSessionOwnedBackground: vi.fn(() => ({ execute })) }
            : undefined,
        ),
      }),
    };
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfigB as unknown as Config,
    );
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const retry = agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
      { sessionId: sessionIdB, taskId: runId, action: 'retry' },
    );
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());

    // Session A's deletion of the same run must refuse while B holds the
    // claim — and must not reach the store at all.
    sessionMockA.deleteWorkflowHistory.mockResolvedValue(true);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId: sessionIdA,
        taskId: runId,
        action: 'delete-history',
      }),
    ).resolves.toEqual({ changed: false });
    expect(sessionMockA.deleteWorkflowHistory).not.toHaveBeenCalled();

    releaseRetry();
    await expect(retry).resolves.toMatchObject({ changed: true });

    // Once the claim is released the deletion goes through normally.
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId: sessionIdA,
        taskId: runId,
        action: 'delete-history',
      }),
    ).resolves.toEqual({ changed: true });
    expect(sessionMockA.deleteWorkflowHistory).toHaveBeenCalledWith(runId);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('refuses a retry while a sibling session still runs the same runId', async () => {
    // R11-1: canStart used to consult only the requesting session's
    // private registry, and the task-global claim is released as soon as
    // the background start returns — while the run is still live. A
    // sibling whose registry still shows the run `failed` with no handle
    // therefore started a second runner under the same runId over the
    // shared journal and snapshot files.
    const sessionIdA = 'aaaaaaaa-1111-1111-1111-111111111111';
    const sessionIdB = 'bbbbbbbb-2222-2222-2222-222222222222';
    const runId = 'wf_live1';
    const innerConfigA = await setupSessionMocks(sessionIdA);
    innerConfigA.isWorkflowsEnabled.mockReturnValue(true);
    const registryA = {
      get: vi.fn().mockReturnValue({ runId, status: 'running' }),
      getHandle: vi.fn().mockReturnValue(undefined),
      removeTerminal: vi.fn().mockReturnValue(true),
    };
    Object.assign(innerConfigA, {
      getWorkflowRunRegistry: vi.fn().mockReturnValue(registryA),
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

    const execute = vi.fn(async () => ({
      llmContent: 'started',
      workflowRunId: runId,
    }));
    let bStarting = false;
    const innerConfigB = {
      ...makeInnerConfig(),
      getSessionId: vi.fn().mockReturnValue(sessionIdB),
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({
          runId,
          status: 'failed',
          script: 'return await agent("x")',
          args: undefined,
        }),
        getHandle: vi.fn().mockReturnValue(undefined),
        isStarting: vi.fn(() => bStarting),
        removeTerminal: vi.fn().mockReturnValue(false),
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn((name: string) =>
          name === 'workflow'
            ? { buildSessionOwnedBackground: vi.fn(() => ({ execute })) }
            : undefined,
        ),
      }),
    };
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfigB as unknown as Config,
    );
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const retry = () =>
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId: sessionIdB,
        taskId: runId,
        action: 'retry',
      });

    // Session A still runs it: B's retry must refuse without starting.
    await expect(retry()).resolves.toEqual({
      changed: false,
      status: 'failed',
    });
    expect(execute).not.toHaveBeenCalled();

    // A's run settled, but B's own earlier retry is still in its
    // starting window (reservation held, no entry yet): still refused.
    registryA.get.mockReturnValue({ runId, status: 'failed' });
    bStarting = true;
    await expect(retry()).resolves.toEqual({
      changed: false,
      status: 'failed',
    });
    expect(execute).not.toHaveBeenCalled();

    // Nothing live anywhere: the retry goes through.
    bStarting = false;
    await expect(retry()).resolves.toMatchObject({ changed: true });
    expect(execute).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });
});
