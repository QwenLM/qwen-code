/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockRunManagedRememberByAgent,
  mockConnectionState,
  mockDebugLogger,
  mockRunManagedAutoMemoryDream,
} from './__tests__/acp-agent-mocks.js';
import {
  mockConfig,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  makeInnerConfig,
  type AgentSideConnectionLike,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { runAcpAgent } from './acpAgent.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { Session, buildAvailableCommandsSnapshot } from './session/Session.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import {
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
} from '@qwen-code/acp-bridge/externalToolGuard';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('runs workspace memory remember without requiring a session', async () => {
    const refreshHierarchicalMemory = vi.fn().mockResolvedValue(undefined);
    const refreshSystemInstruction = vi.fn().mockResolvedValue(undefined);
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      refreshHierarchicalMemory,
      getLlmClient: vi.fn().mockReturnValue({
        refreshSystemInstruction,
      }),
    });
    mockRunManagedRememberByAgent.mockResolvedValue({
      summary: 'saved',
      filesTouched: ['/mem/MEMORY.md'],
      touchedScopes: ['project'],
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: '  Remember the workspace uses vitest.  ',
        contextMode: 'clean',
        scope: 'project',
      }),
    ).resolves.toEqual({
      summary: 'saved',
      filesTouched: ['/mem/MEMORY.md'],
      touchedScopes: ['project'],
    });
    expect(mockRunManagedRememberByAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        config: mockConfig,
        projectRoot: '/workspace',
        content: 'Remember the workspace uses vitest.',
        contextMode: 'clean',
        scope: 'project',
        abortSignal: expect.any(AbortSignal),
      }),
    );
    expect(refreshHierarchicalMemory).not.toHaveBeenCalled();
    expect(refreshSystemInstruction).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('omits scope entirely from an unscoped workspace memory remember', async () => {
    const refreshHierarchicalMemory = vi.fn().mockResolvedValue(undefined);
    const refreshSystemInstruction = vi.fn().mockResolvedValue(undefined);
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      refreshHierarchicalMemory,
      getLlmClient: vi.fn().mockReturnValue({
        refreshSystemInstruction,
      }),
    });
    mockRunManagedRememberByAgent.mockResolvedValue({
      summary: 'saved',
      filesTouched: ['/mem/MEMORY.md'],
      touchedScopes: ['project'],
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'Remember the workspace uses vitest.',
      }),
    ).resolves.toEqual({
      summary: 'saved',
      filesTouched: ['/mem/MEMORY.md'],
      touchedScopes: ['project'],
    });
    // The scoped twin above asserts through `objectContaining`, which cannot
    // see an absent key — so the omitted arm of
    // `...(rawScope ? { scope: rawScope } : {})` had no pin at all. An
    // explicit `scope: undefined` reaching the helper reads as a requested
    // scope to `params.scope &&` further down, which is what selects the
    // mismatch guard over automatic scope routing.
    const [args] = mockRunManagedRememberByAgent.mock.calls.at(-1)!;
    expect(args).not.toHaveProperty('scope');
    expect(args).toMatchObject({
      config: mockConfig,
      projectRoot: '/workspace',
      content: 'Remember the workspace uses vitest.',
      contextMode: 'workspace',
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('refreshes live sessions after workspace memory remember', async () => {
    const sessionRefreshHierarchicalMemory = vi
      .fn()
      .mockResolvedValue(undefined);
    const sessionRefreshSystemInstruction = vi
      .fn()
      .mockResolvedValue(undefined);
    const innerConfig = {
      ...makeInnerConfig(),
      getSessionId: vi.fn().mockReturnValue('remember-session'),
      refreshHierarchicalMemory: sessionRefreshHierarchicalMemory,
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
        refreshSystemInstruction: sessionRefreshSystemInstruction,
      }),
    };
    vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('remember-session'),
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
    vi.mocked(buildAvailableCommandsSnapshot).mockResolvedValue({
      availableCommands: [],
      availableSkills: [],
    });

    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });
    mockRunManagedRememberByAgent.mockResolvedValue({
      summary: 'saved',
      filesTouched: ['/mem/MEMORY.md'],
      touchedScopes: ['project'],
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
    await agent.newSession({ cwd: '/workspace', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'Remember the workspace uses vitest.',
      }),
    ).resolves.toEqual({
      summary: 'saved',
      filesTouched: ['/mem/MEMORY.md'],
      touchedScopes: ['project'],
    });
    expect(sessionRefreshHierarchicalMemory).toHaveBeenCalledTimes(1);
    expect(sessionRefreshSystemInstruction).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not refresh live sessions when workspace memory remember writes nothing', async () => {
    const sessionRefreshHierarchicalMemory = vi
      .fn()
      .mockResolvedValue(undefined);
    const sessionRefreshSystemInstruction = vi
      .fn()
      .mockResolvedValue(undefined);
    const innerConfig = {
      ...makeInnerConfig(),
      getSessionId: vi.fn().mockReturnValue('remember-noop-session'),
      refreshHierarchicalMemory: sessionRefreshHierarchicalMemory,
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
        refreshSystemInstruction: sessionRefreshSystemInstruction,
      }),
    };
    vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('remember-noop-session'),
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
    vi.mocked(buildAvailableCommandsSnapshot).mockResolvedValue({
      availableCommands: [],
      availableSkills: [],
    });

    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });
    mockRunManagedRememberByAgent.mockResolvedValue({
      summary: 'No memory files updated.',
      filesTouched: [],
      touchedScopes: [],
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
    await agent.newSession({ cwd: '/workspace', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'Remember the workspace uses vitest.',
      }),
    ).resolves.toEqual({
      summary: 'No memory files updated.',
      filesTouched: [],
      touchedScopes: [],
    });
    expect(sessionRefreshHierarchicalMemory).not.toHaveBeenCalled();
    expect(sessionRefreshSystemInstruction).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps workspace memory remember successful when live session refresh fails', async () => {
    const sessionRefreshHierarchicalMemory = vi
      .fn()
      .mockRejectedValue(new Error('memory refresh failed'));
    const sessionRefreshSystemInstruction = vi
      .fn()
      .mockRejectedValue(new Error('system instruction refresh failed'));
    const innerConfig = {
      ...makeInnerConfig(),
      getSessionId: vi.fn().mockReturnValue('remember-fail-session'),
      refreshHierarchicalMemory: sessionRefreshHierarchicalMemory,
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
        refreshSystemInstruction: sessionRefreshSystemInstruction,
      }),
    };
    vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('remember-fail-session'),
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
    vi.mocked(buildAvailableCommandsSnapshot).mockResolvedValue({
      availableCommands: [],
      availableSkills: [],
    });

    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });
    mockRunManagedRememberByAgent.mockResolvedValue({
      summary: 'saved',
      filesTouched: ['/mem/MEMORY.md'],
      touchedScopes: ['project'],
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
    await agent.newSession({ cwd: '/workspace', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'Remember the workspace uses vitest.',
      }),
    ).resolves.toEqual({
      summary: 'saved',
      filesTouched: ['/mem/MEMORY.md'],
      touchedScopes: ['project'],
    });
    expect(sessionRefreshHierarchicalMemory).toHaveBeenCalledTimes(1);
    expect(sessionRefreshSystemInstruction).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects workspace memory remember with an invalid context mode', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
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

    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
          content: 'Remember me.',
          contextMode: 'thread',
        }),
      ).rejects.toThrow('Invalid contextMode');
      expect(mockRunManagedRememberByAgent).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('rejects workspace memory remember with an invalid scope', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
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

    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
          content: 'Remember me.',
          scope: 'global',
        }),
      ).rejects.toThrow('Invalid scope');
      expect(mockRunManagedRememberByAgent).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('rejects workspace memory remember when managed memory is unavailable', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(false),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'Remember me.',
      }),
    ).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'managed_memory_unavailable' },
    });
    expect(mockRunManagedRememberByAgent).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects workspace memory remember when the bridge reports managed memory unavailable', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });
    mockRunManagedRememberByAgent.mockRejectedValue({
      data: {
        errorKind: 'managed_memory_unavailable',
        details: 'memory service stopped',
      },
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

    let rejection: unknown;
    try {
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'Remember me.',
      });
    } catch (err) {
      rejection = err;
    }

    expect(rejection).toMatchObject({
      code: -32009,
      message: 'Managed memory is unavailable for this daemon workspace',
      data: { errorKind: 'managed_memory_unavailable' },
    });
    expect(
      (rejection as { data: Record<string, unknown> }).data,
    ).not.toHaveProperty('details');
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory remember failed:',
      expect.objectContaining({
        code: 'managed_memory_unavailable',
        details: 'memory service stopped',
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('includes details for workspace memory remember failures', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });
    mockRunManagedRememberByAgent.mockRejectedValue(
      new Error('remember agent stopped early'),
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'Remember me.',
      }),
    ).rejects.toMatchObject({
      code: -32099,
      message: 'Workspace memory remember failed',
      data: {
        errorKind: 'remember_failed',
        details: 'remember agent stopped early',
      },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('logs sanitized details for workspace memory failures', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });
    mockRunManagedRememberByAgent.mockRejectedValue(
      new Error('Authorization: Bearer secret-token-value'),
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'Remember me.',
      }),
    ).rejects.toMatchObject({
      code: -32099,
      message: 'Workspace memory remember failed',
      data: {
        errorKind: 'remember_failed',
        details: 'Authorization: <redacted>',
      },
    });

    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory remember failed:',
      expect.objectContaining({
        code: 'remember_failed',
        details: 'Authorization: <redacted>',
        stack: expect.stringContaining('Authorization: <redacted>'),
      }),
    );
    expect(JSON.stringify(mockDebugLogger.error.mock.calls)).not.toContain(
      'secret-token-value',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('falls back when workspace memory error code extraction throws', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });
    const err = new Proxy(
      {},
      {
        get() {
          throw new Error('code getter failed');
        },
      },
    );
    mockRunManagedRememberByAgent.mockRejectedValue(err);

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

    const error = await agent
      .extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'Remember me.',
      })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: -32099,
      message: 'Workspace memory remember failed',
      data: { errorKind: 'remember_failed' },
    });
    expect(
      (error as { data?: Record<string, unknown> }).data,
    ).not.toHaveProperty('details');
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      'Failed to extract workspace memory error code:',
      { extractionError: 'code getter failed' },
    );
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory remember failed:',
      expect.objectContaining({
        code: 'remember_failed',
        details: '<details unavailable>',
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('uses remember-specific error codes for workspace memory remember timeouts', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });
    mockRunManagedRememberByAgent.mockRejectedValue(new Error('late abort'));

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
    const controller = new AbortController();
    controller.abort();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(controller.signal);

    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
          content: 'Remember me.',
        }),
      ).rejects.toMatchObject({
        code: -32099,
        message: 'Workspace memory remember timed out',
        data: { errorKind: 'remember_timeout', details: 'late abort' },
      });
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Workspace memory remember timed out:',
        expect.objectContaining({
          code: 'remember_timeout',
          details: 'late abort',
          stack: expect.stringContaining('late abort'),
        }),
      );
    } finally {
      timeoutSpy.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('preserves timeout codes for timed out workspace memory remember unavailable errors', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });
    mockRunManagedRememberByAgent.mockRejectedValue({
      data: {
        errorKind: 'managed_memory_unavailable',
        details: 'memory service stopped',
      },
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
    const controller = new AbortController();
    controller.abort();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(controller.signal);

    try {
      const error = await agent
        .extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
          content: 'Remember me.',
        })
        .catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        code: -32099,
        message: 'Workspace memory remember timed out',
        data: {
          errorKind: 'remember_timeout',
          details: 'memory service stopped',
        },
      });
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Workspace memory remember timed out:',
        expect.objectContaining({
          code: 'remember_timeout',
          details: 'memory service stopped',
        }),
      );
    } finally {
      timeoutSpy.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('omits details for workspace memory failures without a detail source', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });
    mockRunManagedRememberByAgent.mockRejectedValue({
      code: 'remember_failed',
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

    const error = await agent
      .extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'Remember me.',
      })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: -32099,
      data: { errorKind: 'remember_failed' },
    });
    expect(
      (error as { data?: Record<string, unknown> }).data,
    ).not.toHaveProperty('details');
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory remember failed:',
      expect.objectContaining({ details: '<details unavailable>' }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([false, true])(
    'runs workspace memory forget without a session with availability %s',
    async (available) => {
      const forget = vi.fn().mockResolvedValue({
        systemMessage: 'Forgot 1 entry.',
        removedEntries: [
          {
            topic: 'project',
            summary: 'old preference',
            filePath: '/mem/project.md',
          },
        ],
        touchedTopics: ['project'],
        touchedScopes: ['project'],
      });
      Object.assign(mockConfig, {
        isManagedMemoryAvailable: vi.fn().mockReturnValue(available),
        getProjectRoot: vi.fn().mockReturnValue('/workspace'),
        getMemoryManager: vi.fn().mockReturnValue({ forget }),
        getChatRecordingService: vi.fn().mockReturnValue({
          recordUiTelemetryEvent: vi.fn(),
        }),
        getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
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

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
          query: '  old preference  ',
        }),
      ).resolves.toEqual({
        summary: 'Forgot 1 entry.',
        removedEntries: [
          {
            topic: 'project',
            summary: 'old preference',
            filePath: '/mem/project.md',
          },
        ],
        touchedTopics: ['project'],
        touchedScopes: ['project'],
      });
      expect(forget).toHaveBeenCalledWith('/workspace', 'old preference', {
        config: expect.objectContaining({
          getChatRecordingService: expect.any(Function),
          getTranscriptPath: expect.any(Function),
        }),
        abortSignal: expect.any(AbortSignal),
      });

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('forwards a scoped workspace memory forget to the memory manager', async () => {
    const forget = vi.fn().mockResolvedValue({
      systemMessage: 'Forgot 1 entry.',
      removedEntries: [
        {
          topic: 'user',
          summary: 'old preference',
          filePath: '/mem/user/shared.md',
        },
      ],
      touchedTopics: ['user'],
      touchedScopes: ['user'],
    });
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(false),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getMemoryManager: vi.fn().mockReturnValue({ forget }),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordUiTelemetryEvent: vi.fn(),
      }),
      getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
        query: 'old preference',
        scope: 'user',
      }),
    ).resolves.toMatchObject({
      summary: 'Forgot 1 entry.',
      touchedScopes: ['user'],
    });
    expect(forget).toHaveBeenCalledWith('/workspace', 'old preference', {
      config: expect.objectContaining({
        getChatRecordingService: expect.any(Function),
        getTranscriptPath: expect.any(Function),
      }),
      abortSignal: expect.any(AbortSignal),
      scope: 'user',
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('completes workspace memory forget with no matches while automatic memory is disabled', async () => {
    const forget = vi.fn().mockResolvedValue({
      removedEntries: [],
      touchedTopics: [],
      touchedScopes: [],
    });
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(false),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getMemoryManager: vi.fn().mockReturnValue({ forget }),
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
        query: 'missing',
      }),
    ).resolves.toEqual({
      summary: 'No managed auto-memory entries matched.',
      removedEntries: [],
      touchedTopics: [],
      touchedScopes: [],
    });
    expect(forget).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects workspace memory forget in bare mode', async () => {
    const forget = vi.fn();
    Object.assign(mockConfig, {
      getBareMode: vi.fn().mockReturnValue(true),
      getMemoryManager: vi.fn().mockReturnValue({ forget }),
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
        query: 'old preference',
      }),
    ).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'managed_memory_unavailable' },
    });
    expect(forget).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects workspace memory forget with an invalid scope', async () => {
    const forget = vi.fn();
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getMemoryManager: vi.fn().mockReturnValue({ forget }),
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
        query: 'old preference',
        scope: 'global',
      }),
    ).rejects.toThrow('Invalid scope');
    expect(forget).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects oversized workspace memory forget queries', async () => {
    const forget = vi.fn();
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getMemoryManager: vi.fn().mockReturnValue({ forget }),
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
        query: 'x'.repeat(64 * 1024 + 1),
      }),
    ).rejects.toThrow('Query exceeds maximum size');
    expect(forget).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('uses forget-specific error codes for workspace memory forget failures', async () => {
    const forget = vi.fn().mockRejectedValue(new Error('boom'));
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getMemoryManager: vi.fn().mockReturnValue({ forget }),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordUiTelemetryEvent: vi.fn(),
      }),
      getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
        query: 'old preference',
      }),
    ).rejects.toMatchObject({
      code: -32099,
      message: 'Workspace memory forget failed',
      data: { errorKind: 'forget_failed', details: 'boom' },
    });
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory forget failed:',
      expect.objectContaining({
        code: 'forget_failed',
        details: 'boom',
        stack: expect.stringContaining('boom'),
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects workspace memory forget when the bridge reports managed memory unavailable', async () => {
    const forget = vi.fn().mockRejectedValue({
      data: {
        errorKind: 'managed_memory_unavailable',
        details: 'memory service stopped',
      },
    });
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getMemoryManager: vi.fn().mockReturnValue({ forget }),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordUiTelemetryEvent: vi.fn(),
      }),
      getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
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

    const error = await agent
      .extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
        query: 'old preference',
      })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: -32009,
      message: 'Managed memory is unavailable for this daemon workspace',
      data: { errorKind: 'managed_memory_unavailable' },
    });
    expect(
      (error as { data?: Record<string, unknown> }).data,
    ).not.toHaveProperty('details');
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory forget failed:',
      expect.objectContaining({
        code: 'managed_memory_unavailable',
        details: 'memory service stopped',
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('uses forget-specific error codes for workspace memory forget timeouts', async () => {
    const forget = vi.fn().mockRejectedValue(new Error('late abort'));
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getMemoryManager: vi.fn().mockReturnValue({ forget }),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordUiTelemetryEvent: vi.fn(),
      }),
      getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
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
    const controller = new AbortController();
    controller.abort();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(controller.signal);

    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
          query: 'old preference',
        }),
      ).rejects.toMatchObject({
        code: -32099,
        message: 'Workspace memory forget timed out',
        data: { errorKind: 'forget_timeout', details: 'late abort' },
      });
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Workspace memory forget timed out:',
        expect.objectContaining({
          code: 'forget_timeout',
          details: 'late abort',
          stack: expect.stringContaining('late abort'),
        }),
      );
    } finally {
      timeoutSpy.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('preserves timeout codes for timed out workspace memory forget unavailable errors', async () => {
    const forget = vi.fn().mockRejectedValue({
      data: {
        errorKind: 'managed_memory_unavailable',
        details: 'memory service stopped',
      },
    });
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getMemoryManager: vi.fn().mockReturnValue({ forget }),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordUiTelemetryEvent: vi.fn(),
      }),
      getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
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
    const controller = new AbortController();
    controller.abort();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(controller.signal);

    try {
      const error = await agent
        .extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
          query: 'old preference',
        })
        .catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        code: -32099,
        message: 'Workspace memory forget timed out',
        data: {
          errorKind: 'forget_timeout',
          details: 'memory service stopped',
        },
      });
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Workspace memory forget timed out:',
        expect.objectContaining({
          code: 'forget_timeout',
          details: 'memory service stopped',
        }),
      );
    } finally {
      timeoutSpy.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('runs workspace memory dream without requiring a session', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordUiTelemetryEvent: vi.fn(),
      }),
      getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
    });
    mockRunManagedAutoMemoryDream.mockResolvedValue({
      systemMessage: 'Managed auto-memory dream completed.',
      touchedTopics: ['project'],
      dedupedEntries: 1,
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream, {}),
    ).resolves.toEqual({
      summary: 'Managed auto-memory dream completed.',
      touchedTopics: ['project'],
      dedupedEntries: 1,
    });
    expect(mockRunManagedAutoMemoryDream).toHaveBeenCalledWith(
      '/workspace',
      expect.any(Date),
      expect.objectContaining({
        getChatRecordingService: expect.any(Function),
        getTranscriptPath: expect.any(Function),
      }),
      expect.any(AbortSignal),
      {
        trigger: 'manual',
        recordMetadata: true,
        suppressChatRecording: true,
      },
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('uses dream-specific error codes for workspace memory dream failures', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordUiTelemetryEvent: vi.fn(),
      }),
      getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
    });
    mockRunManagedAutoMemoryDream.mockRejectedValue(new Error('boom'));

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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream, {}),
    ).rejects.toMatchObject({
      code: -32099,
      message: 'Workspace memory dream failed',
      data: { errorKind: 'dream_failed', details: 'boom' },
    });
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory dream failed:',
      expect.objectContaining({
        code: 'dream_failed',
        details: 'boom',
        stack: expect.stringContaining('boom'),
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects workspace memory dream when the bridge reports managed memory unavailable', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordUiTelemetryEvent: vi.fn(),
      }),
      getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
    });
    mockRunManagedAutoMemoryDream.mockRejectedValue({
      data: {
        errorKind: 'managed_memory_unavailable',
        details: 'memory service stopped',
      },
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

    const error = await agent
      .extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream, {})
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: -32009,
      message: 'Managed memory is unavailable for this daemon workspace',
      data: { errorKind: 'managed_memory_unavailable' },
    });
    expect(
      (error as { data?: Record<string, unknown> }).data,
    ).not.toHaveProperty('details');
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory dream failed:',
      expect.objectContaining({
        code: 'managed_memory_unavailable',
        details: 'memory service stopped',
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('uses dream-specific error codes for workspace memory dream timeouts', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordUiTelemetryEvent: vi.fn(),
      }),
      getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
    });
    mockRunManagedAutoMemoryDream.mockRejectedValue(new Error('late abort'));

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
    const controller = new AbortController();
    controller.abort();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(controller.signal);

    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream, {}),
      ).rejects.toMatchObject({
        code: -32099,
        message: 'Workspace memory dream timed out',
        data: { errorKind: 'dream_timeout', details: 'late abort' },
      });
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Workspace memory dream timed out:',
        expect.objectContaining({
          code: 'dream_timeout',
          details: 'late abort',
          stack: expect.stringContaining('late abort'),
        }),
      );
    } finally {
      timeoutSpy.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('preserves timeout codes for timed out workspace memory dream unavailable errors', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getChatRecordingService: vi.fn().mockReturnValue({
        recordUiTelemetryEvent: vi.fn(),
      }),
      getTranscriptPath: vi.fn().mockReturnValue('/tmp/transcript.jsonl'),
    });
    mockRunManagedAutoMemoryDream.mockRejectedValue({
      data: {
        errorKind: 'managed_memory_unavailable',
        details: 'memory service stopped',
      },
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
    const controller = new AbortController();
    controller.abort();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(controller.signal);

    try {
      const error = await agent
        .extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream, {})
        .catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        code: -32099,
        message: 'Workspace memory dream timed out',
        data: {
          errorKind: 'dream_timeout',
          details: 'memory service stopped',
        },
      });
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Workspace memory dream timed out:',
        expect.objectContaining({
          code: 'dream_timeout',
          details: 'memory service stopped',
        }),
      );
    } finally {
      timeoutSpy.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('reports workspace memory remember availability', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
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

    await expect(
      agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
        {},
      ),
    ).resolves.toEqual({ available: true });
    vi.mocked(mockConfig.isManagedMemoryAvailable).mockReturnValue(false);
    await expect(
      agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
        {},
      ),
    ).resolves.toEqual({ available: false });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects oversized workspace memory remember content before running the agent', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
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

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'x'.repeat(64 * 1024 + 1),
      }),
    ).rejects.toThrow('Content exceeds maximum size');
    expect(mockRunManagedRememberByAgent).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects workspace memory mutations when an external guard provider is attached', async () => {
    const forget = vi.fn();
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
      getMemoryManager: vi.fn().mockReturnValue({ forget }),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      {
        privateParentCapability: 'expected-capability',
        externalToolGuardRequired: true,
        externalToolGuardProviderAttached: true,
      },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      extMethod: vi.fn(),
      get closed() {
        return mockConnectionState.promise;
      },
    } as unknown as AgentSideConnectionLike) as AgentLike;
    const initializeResponse = (await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    })) as { _meta?: Record<string, unknown> };
    expect(initializeResponse._meta?.[EXTERNAL_TOOL_GUARD_READY_META_KEY]).toBe(
      EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
    );

    await expect(
      agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
        {},
      ),
    ).resolves.toEqual({ available: false });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember, {
        content: 'remember this',
      }),
    ).rejects.toThrow(
      'does not support agent-backed workspace memory remember',
    );
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryDream, {}),
    ).rejects.toThrow('does not support agent-backed workspace memory dream');
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget, {
        query: 'old preference',
      }),
    ).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'managed_memory_unavailable' },
    });
    expect(forget).not.toHaveBeenCalled();
    expect(mockRunManagedRememberByAgent).not.toHaveBeenCalled();
    expect(mockRunManagedAutoMemoryDream).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps agent-backed workspace memory available under the built-in guard alone', async () => {
    Object.assign(mockConfig, {
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/workspace'),
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      {
        privateParentCapability: 'expected-capability',
        externalToolGuardRequired: true,
      },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      extMethod: vi.fn(),
      get closed() {
        return mockConnectionState.promise;
      },
    } as unknown as AgentSideConnectionLike) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });

    await expect(
      agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
        {},
      ),
    ).resolves.toEqual({ available: true });

    mockConnectionState.resolve();
    await agentPromise;
  });
});
