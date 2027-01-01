/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockPrepareFileWatchersForProcessExit,
  mockDebugLogger,
  mockRunExitCleanup,
  mockMcpPoolDrainAll,
} from './__tests__/acp-agent-mocks.js';
import {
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
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as path from 'node:path';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { Storage } from '@qwen-code/qwen-code-core';
import { Session } from './session/Session.js';
import {
  SERVE_STATUS_EXT_METHODS,
  PREPARE_SHUTDOWN_EXT_METHOD,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_LEGACY_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_LIVENESS_VERSION,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  CHANNEL_STARTUP_PROFILE_VERSION,
  SESSION_INITIALIZATION_DEADLINE_META_KEY,
  SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { initializeAcpStartupProfiler } from '../utils/acp-startup-profiler.js';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('initialize response includes mcpCapabilities with sse and http', async () => {
    const mockSettings = {
      merged: { mcpServers: {} },
    } as unknown as LoadedSettings;
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const fakeConn = {
      get closed() {
        return mockConnectionState.promise;
      },
    } as AgentSideConnectionLike;

    const agent = capturedAgentFactory!(fakeConn) as AgentLike;
    const response = await agent.initialize({ clientCapabilities: {} });

    expect(response).toMatchObject({
      agentCapabilities: {
        mcpCapabilities: {
          sse: true,
          http: true,
        },
        _meta: {
          imageCapability: {
            autoHandlesWrongModel: true,
            maxBytes: 10380902,
            maxImagesPerTurn: 4,
          },
        },
      },
    });
    expect(response).not.toHaveProperty('_meta');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    { label: 'missing', capability: undefined },
    { label: 'non-string', capability: 42 },
    { label: 'different-length', capability: 'short' },
    { label: 'equal-length mismatch', capability: 'rejected-capability' },
  ])(
    'permanently rejects a $label private capability',
    async ({ capability }) => {
      const agentPromise = runAcpAgent(
        mockConfig,
        makeSessionSettings(),
        mockArgv,
        { privateParentCapability: 'expected-capability' },
      );
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;

      await expect(
        agent.initialize({
          clientCapabilities: {},
          _meta: {
            'qwen-code/private-parent-capability': capability,
          },
        }),
      ).rejects.toThrow('Invalid private ACP parent capability');
      await expect(
        agent.initialize({
          clientCapabilities: {},
          _meta: {
            'qwen-code/private-parent-capability': 'expected-capability',
          },
        }),
      ).rejects.toThrow('Invalid private ACP parent capability');

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('returns Generated UI state from the actual owning session Config', async () => {
    const innerConfig = await setupSessionMocks('ui-owner-session');
    const generatedUi = { version: 1 as const, enabled: true };
    let effectiveGeneratedUi: {
      version: 1;
      enabled: boolean;
      reason?: string;
    } = generatedUi;
    Object.assign(innerConfig, {
      getBundledGeneratedUiStatus: () => effectiveGeneratedUi,
      getSessionRuntimeBaseDir: () => Storage.getRuntimeBaseDir(),
    });
    Object.assign(mockConfig, {
      getBundledGeneratedUiStatus: () => ({ version: 1, enabled: false }),
    });
    const experimental = { generatedUi: true };
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings({ mcpServers: {}, experimental }),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });
    try {
      const created = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      expect(created).toMatchObject({
        sessionId: 'ui-owner-session',
        _meta: { generatedUi },
      });
      const context = () =>
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionContext, {
          sessionId: 'ui-owner-session',
        });
      experimental.generatedUi = false;
      await expect(context()).resolves.toMatchObject({
        sessionId: 'ui-owner-session',
        state: { _meta: { generatedUi } },
      });
      effectiveGeneratedUi = {
        version: 1,
        enabled: false,
        reason: 'policy-disabled',
      };
      await expect(context()).resolves.toMatchObject({
        sessionId: 'ui-owner-session',
        state: { _meta: { generatedUi: effectiveGeneratedUi } },
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('passes trusted invocation context out of band and strips reserved metadata', async () => {
    const innerConfig = await setupSessionMocks('trusted-session');
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      { privateParentCapability: 'expected-capability' },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: { _meta: { 'qwen.asyncUserQuestions': true } },
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    expect(innerConfig.setAsyncUserQuestionHostSupported).toHaveBeenCalledWith(
      true,
    );
    const invocation = {
      version: 1,
      sessionId: 'trusted-session',
      promptId: 'trusted-prompt',
      originatorClientId: 'trusted-client',
    };

    await agent.prompt({
      sessionId: 'trusted-session',
      prompt: [{ type: 'text', text: 'hello' }],
      _meta: {
        keep: true,
        'qwen-code/invocation': invocation,
        'qwen-code/private-parent-capability': 'must-not-propagate',
        'qwen.daemon.modelPrompt': 'trusted model-only prompt',
        'qwen.daemon.expectedApprovalMode': 'default',
        'qwen.daemon.approvalModeBeforeStart': 'yolo',
        'qwen.daemon.promptDisplayText': 'trusted display text',
        'qwen.daemon.promptSource': { sessionId: 'sender', workspaceCwd: '/a' },
        'qwen.channel.prompt': true,
        'qwen.goalProposalApproval': true,
        'qwen.daemon.channelDelivery': {
          deliveryId: 'delivery-trusted',
          target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
        },
      },
    });

    expect(lastSessionMock?.prompt).toHaveBeenCalledWith(
      {
        sessionId: 'trusted-session',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: {
          keep: true,
          'qwen.daemon.expectedApprovalMode': 'default',
          'qwen.daemon.approvalModeBeforeStart': 'yolo',
          'qwen.daemon.promptDisplayText': 'trusted display text',
          'qwen.daemon.promptSource': {
            sessionId: 'sender',
            workspaceCwd: '/a',
          },
          'qwen.channel.prompt': true,
          'qwen.goalProposalApproval': true,
          'qwen.daemon.channelDelivery': {
            deliveryId: 'delivery-trusted',
            target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
          },
        },
      },
      invocation,
      expect.any(AbortSignal),
      'trusted model-only prompt',
    );
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('forwards clientCapabilities including elicitation.form to Session', async () => {
    await setupSessionMocks('elicit-session');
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
    const clientCapabilities = { elicitation: { form: {} } };
    await agent.initialize({ clientCapabilities });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    expect(vi.mocked(Session).mock.calls.at(-1)?.[11]).toEqual(
      clientCapabilities,
    );
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('aborts trusted session initialization at the bridge deadline', async () => {
    const innerConfig = await setupSessionMocks('deadline-session');
    vi.mocked(innerConfig.initialize).mockImplementationOnce(
      async (options) => {
        const signal = options?.signal;
        expect(signal).toBeInstanceOf(AbortSignal);
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        });
      },
    );
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'expected-capability',
    );

    await expect(
      agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
        _meta: {
          [SESSION_INITIALIZATION_DEADLINE_META_KEY]: Date.now() + 20,
        },
      }),
    ).rejects.toMatchObject({
      code: -32603,
      data: { errorKind: SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND },
    });
    expect(vi.mocked(Session)).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    ['non-positive', () => 0],
    ['non-integer', () => Date.now() + 0.5],
    ['non-safe', () => Number.MAX_SAFE_INTEGER + 1],
    ['beyond the timer range', () => Number.MAX_SAFE_INTEGER],
  ])(
    'rejects a %s trusted session initialization deadline before creating state',
    async (_label, deadline) => {
      await setupSessionMocks('invalid-deadline-session');
      const { agent, agentPromise } = await bootInitializedAcpAgent(
        makeSessionSettings(),
        'expected-capability',
      );

      await expect(
        agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: {
            [SESSION_INITIALIZATION_DEADLINE_META_KEY]: deadline(),
          },
        }),
      ).rejects.toMatchObject({
        errorKind: 'invalid_session_initialization_deadline',
      });
      expect(vi.mocked(Session)).not.toHaveBeenCalled();

      await expect(
        agent.newSession({ cwd: '/tmp', mcpServers: [] }),
      ).resolves.toMatchObject({ sessionId: 'invalid-deadline-session' });
      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('ignores a forged session initialization deadline from an untrusted parent', async () => {
    await setupSessionMocks('untrusted-deadline-session');
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
    );

    await expect(
      agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
        _meta: {
          [SESSION_INITIALIZATION_DEADLINE_META_KEY]: Date.now() - 1,
        },
      }),
    ).resolves.toMatchObject({ sessionId: 'untrusted-deadline-session' });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('strips channel classification from untrusted callers', async () => {
    // `qwen.channel.prompt` marks a turn as a channel turn, opting it out
    // of loop-detected rejection and the repeated-failure guard, and
    // `qwen.daemon.channelDelivery` schedules the response delivery. Only
    // trusted parents (the channel bridges and the daemon bridge) may set
    // them; an untrusted client marking its own prompt must not reach the
    // session. A plain `qwen --acp` child has no expected capability and
    // initializes untrusted.
    await setupSessionMocks('untrusted-session');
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
    await agent.initialize({ clientCapabilities: {} });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await agent.prompt({
      sessionId: 'untrusted-session',
      prompt: [{ type: 'text', text: 'hello' }],
      _meta: {
        keep: true,
        'qwen.channel.attendance': ['a'.repeat(64)],
        'qwen.channel.prompt': true,
        'qwen.channel.outputMode': 'per_task',
        'qwen.channel.workflowOrigin': {
          channelName: 'telegram',
          chatId: 'launch-chat',
          senderId: 'launch-user',
          userInitiated: true,
        },
        'qwen.goalProposalApproval': true,
        'qwen.asyncUserQuestions': true,
        'qwen.daemon.channelDelivery': {
          deliveryId: 'delivery-forged',
          target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
        },
      },
    });

    expect(lastSessionMock?.prompt).toHaveBeenCalledWith(
      {
        sessionId: 'untrusted-session',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: { keep: true },
      },
      undefined,
      expect.any(AbortSignal),
      undefined,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([true, false])(
    'accepts attendance, output mode and workflow origin only for a trusted channel prompt: %s',
    async (channelPrompt) => {
      const attendanceKeys = ['a'.repeat(64)];
      const workflowOrigin = {
        channelName: 'telegram',
        chatId: 'launch-chat',
        senderId: 'launch-user',
        userInitiated: true,
      };
      await setupSessionMocks('trusted-output-session');
      const { agent, agentPromise } = await bootInitializedAcpAgent(
        makeSessionSettings(),
        'expected-capability',
      );
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await agent.prompt({
        sessionId: 'trusted-output-session',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: {
          keep: true,
          'qwen.channel.attendance': attendanceKeys,
          'qwen.channel.prompt': channelPrompt,
          'qwen.channel.outputMode': 'per_task',
          'qwen.channel.workflowOrigin': workflowOrigin,
        },
      });
      expect(lastSessionMock?.prompt).toHaveBeenCalledWith(
        {
          sessionId: 'trusted-output-session',
          prompt: [{ type: 'text', text: 'hello' }],
          _meta: {
            keep: true,
            ...(channelPrompt
              ? {
                  'qwen.channel.attendance': attendanceKeys,
                  'qwen.channel.prompt': true,
                  'qwen.channel.outputMode': 'per_task',
                  'qwen.channel.workflowOrigin': workflowOrigin,
                }
              : {}),
          },
        },
        undefined,
        expect.any(AbortSignal),
        undefined,
      );
      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it.each([
    ['stops', true],
    ['fails to stop', false],
  ])(
    'closes managed writers before resource shutdown on connection EOF when the Runtime %s',
    async (_label, stops) => {
      const innerConfig = await setupSessionMocks('managed-session');
      const order: string[] = [];
      // A Managed session's Runtime worker stops before its log is handed off,
      // and a stop that fails still lets the handoff happen.
      Object.assign(innerConfig, {
        getSessionExecutionEngine: vi.fn().mockReturnValue('managed'),
        // A slow stop: the handoff must wait for it.
        closeManagedRuntime: vi.fn(async () => {
          order.push('runtime-start');
          await new Promise((resolve) => setTimeout(resolve, 50));
          order.push('runtime');
          if (!stops) throw new Error('process groups survived');
        }),
      });
      vi.mocked(innerConfig.closeSessionWriter).mockImplementation(async () => {
        expect(mockPrepareFileWatchersForProcessExit).toHaveBeenCalledOnce();
        order.push('writer');
      });
      vi.mocked(mockConfig.closeSessionWriter).mockImplementation(async () => {
        order.push('host-writer');
      });
      vi.mocked(innerConfig.shutdown).mockImplementation(async (options) => {
        expect(options).toMatchObject({
          skipSessionWriter: true,
          strictResourceCleanup: true,
        });
        order.push('resources');
      });
      const agentPromise = runAcpAgent(
        mockConfig,
        makeSessionSettings(),
        mockArgv,
        { privateParentCapability: 'expected-capability' },
      );
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;
      await agent.initialize({
        clientCapabilities: {},
        _meta: {
          'qwen-code/private-parent-capability': 'expected-capability',
        },
      });
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });

      expect(mockPrepareFileWatchersForProcessExit).not.toHaveBeenCalled();
      mockConnectionState.resolve();
      await agentPromise;

      expect(innerConfig.setSessionWriterReclaimPolicy).toHaveBeenCalledWith(
        'never',
      );
      expect(innerConfig.setSessionWriterTakeoverPolicy).toHaveBeenCalledWith(
        'certified',
      );
      expect(innerConfig.closeSessionWriter).toHaveBeenCalledWith({
        handoff: true,
      });
      // The host's own Config has no Runtime: its writer is handed off at
      // once, before the session's Runtime starts to stop.
      expect(mockConfig.closeSessionWriter).toHaveBeenCalledWith({
        handoff: true,
      });
      expect(order).toEqual([
        'host-writer',
        'runtime-start',
        'runtime',
        'writer',
        'resources',
      ]);
      // A stop that failed is on record.
      const logged = mockDebugLogger.error.mock.calls.filter(
        ([message]) =>
          message === '[ACP] Managed Runtime worker shutdown error:',
      );
      expect(logged).toEqual(
        stops
          ? []
          : [[expect.any(String), new Error('process groups survived')]],
      );
      expect(mockRunExitCleanup).toHaveBeenCalledOnce();
    },
  );

  it('maps new-session rejection after managed shutdown begins', async () => {
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      { privateParentCapability: 'expected-capability' },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });

    await expect(
      agent.extMethod(PREPARE_SHUTDOWN_EXT_METHOD, {}),
    ).resolves.toEqual({});
    await agent.beginManagedShutdown().writerShutdown;
    await expect(
      agent.newSession({ cwd: '/tmp', mcpServers: [] }),
    ).rejects.toMatchObject({
      code: -32023,
      data: { errorKind: 'session_writer_unavailable' },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('waits for an initializing managed Config after closing its writer', async () => {
    const innerConfig = await setupSessionMocks('managed-initializing-session');
    let releaseInitialization!: () => void;
    const initializationGate = new Promise<void>((resolve) => {
      releaseInitialization = resolve;
    });
    vi.mocked(innerConfig.initialize).mockReturnValue(initializationGate);
    vi.mocked(innerConfig.shutdown).mockImplementation(
      async () => initializationGate,
    );
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      { privateParentCapability: 'expected-capability' },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });
    const newSessionResult = agent
      .newSession({ cwd: '/tmp', mcpServers: [] })
      .catch((error: unknown) => error);
    await vi.waitFor(() =>
      expect(innerConfig.initialize).toHaveBeenCalledOnce(),
    );

    mockConnectionState.resolve();
    await vi.waitFor(() =>
      expect(innerConfig.closeSessionWriter).toHaveBeenCalledOnce(),
    );
    let agentSettled = false;
    void agentPromise.then(
      () => {
        agentSettled = true;
      },
      () => {
        agentSettled = true;
      },
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(agentSettled).toBe(false);
    expect(innerConfig.shutdown).toHaveBeenCalled();

    releaseInitialization();
    await expect(newSessionResult).resolves.toMatchObject({
      code: -32023,
      data: { errorKind: 'session_writer_unavailable' },
    });
    await expect(agentPromise).resolves.toBeUndefined();
    expect(mockRunExitCleanup).toHaveBeenCalledOnce();
  });

  it('keeps managed EOF unclean after writer failure while finishing resources', async () => {
    const innerConfig = await setupSessionMocks('managed-writer-failure');
    const order: string[] = [];
    vi.mocked(innerConfig.closeSessionWriter).mockImplementation(async () => {
      order.push('writer');
      throw new Error('writer terminal failed');
    });
    vi.mocked(innerConfig.shutdown).mockImplementation(async () => {
      order.push('resources');
    });
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      { privateParentCapability: 'expected-capability' },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mockConnectionState.resolve();
    try {
      await expect(agentPromise).rejects.toThrow('Managed ACP shutdown failed');
      expect(order).toEqual(['writer', 'resources']);
      expect(process.exitCode).toBe(1);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(
          'Verify that no previous writer is running before manual cleanup.',
        ),
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(
          path.join(
            '/runtime-a',
            'tmp',
            'session-writer-locks',
            'managed-writer-failure.lock',
          ),
        ),
      );
    } finally {
      process.exitCode = undefined;
      stderr.mockRestore();
    }
  });

  it('reports managed MCP pool drain failure as an unclean EOF shutdown', async () => {
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      { privateParentCapability: 'expected-capability' },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });
    mockMcpPoolDrainAll.mockRejectedValueOnce(new Error('pool stuck'));

    mockConnectionState.resolve();
    try {
      await expect(agentPromise).rejects.toThrow('Managed ACP shutdown failed');
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
    }
  });

  it('rejects malformed invocation context from a trusted ACP client', async () => {
    await setupSessionMocks('trusted-session');
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      { privateParentCapability: 'expected-capability' },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.prompt({
        sessionId: 'trusted-session',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: {
          'qwen-code/invocation': {
            version: 2,
            sessionId: 'trusted-session',
            promptId: 'trusted-prompt',
          },
        },
      }),
    ).rejects.toThrow('Invalid trusted ACP invocation context');
    expect(lastSessionMock?.prompt).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects malformed model-only prompt from a trusted ACP client', async () => {
    await setupSessionMocks('trusted-session');
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      { privateParentCapability: 'expected-capability' },
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.initialize({
      clientCapabilities: {},
      _meta: {
        'qwen-code/private-parent-capability': 'expected-capability',
      },
    });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.prompt({
        sessionId: 'trusted-session',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: {
          'qwen-code/invocation': {
            version: 1,
            sessionId: 'trusted-session',
            promptId: 'trusted-prompt',
          },
          'qwen.daemon.modelPrompt': { forged: true },
        },
      }),
    ).rejects.toThrow('Invalid trusted ACP model prompt');
    expect(lastSessionMock?.prompt).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('strips forged invocation metadata from an untrusted ACP client', async () => {
    await setupSessionMocks('untrusted-session');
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
    await agent.initialize({ clientCapabilities: {} });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await agent.prompt({
      sessionId: 'untrusted-session',
      prompt: [{ type: 'text', text: 'hello' }],
      _meta: {
        keep: true,
        'qwen-code/invocation': {
          version: 1,
          sessionId: 'forged-session',
          promptId: 'forged-prompt',
        },
        'qwen-code/private-parent-capability': 'forged-capability',
        'qwen.daemon.modelPrompt': 'forged model-only prompt',
        'qwen.daemon.expectedApprovalMode': 'plan',
        'qwen.daemon.approvalModeBeforeStart': 'default',
        'qwen.daemon.promptDisplayText': 'forged display text',
        'qwen.daemon.submittedPrompt': 'forged submission',
        'qwen.daemon.promptSource': { sessionId: 'forged', workspaceCwd: '/' },
      },
    });

    expect(lastSessionMock?.prompt).toHaveBeenCalledWith(
      {
        sessionId: 'untrusted-session',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: { keep: true },
      },
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('admits an explicit public submission without trusting private ACP metadata', async () => {
    await setupSessionMocks('untrusted-session');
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
    await agent.initialize({ clientCapabilities: {} });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await agent.prompt({
      sessionId: 'untrusted-session',
      prompt: [{ type: 'text', text: 'hello' }],
      _meta: {
        keep: true,
        'qwen.submittedPrompt': ' original question\n',
        'qwen-code/invocation': {
          version: 1,
          sessionId: 'forged-session',
          promptId: 'forged-prompt',
        },
        'qwen-code/private-parent-capability': 'forged-capability',
        'qwen.daemon.modelPrompt': 'forged model-only prompt',
        'qwen.daemon.promptDisplayText': 'forged display text',
        'qwen.daemon.submittedPrompt': 'forged submission',
      },
    });

    expect(lastSessionMock?.prompt).toHaveBeenCalledWith(
      {
        sessionId: 'untrusted-session',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: {
          keep: true,
          'qwen.daemon.submittedPrompt': ' original question\n',
        },
      },
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('returns the startup profile only when initialize metadata requests v1', async () => {
    initializeAcpStartupProfiler();
    const mockSettings = {
      merged: { mcpServers: {} },
    } as unknown as LoadedSettings;
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const fakeConn = {
      get closed() {
        return mockConnectionState.promise;
      },
    } as AgentSideConnectionLike;
    const agent = capturedAgentFactory!(fakeConn) as AgentLike;

    const response = (await agent.initialize({
      clientCapabilities: {},
      _meta: {
        [CHANNEL_STARTUP_PROFILE_META_KEY]: {
          v: CHANNEL_STARTUP_PROFILE_VERSION,
        },
      },
    })) as Record<string, unknown>;

    expect(response['_meta']).toMatchObject({
      [CHANNEL_STARTUP_PROFILE_META_KEY]: {
        v: CHANNEL_STARTUP_PROFILE_VERSION,
        complete: false,
        phases: expect.any(Object),
        config: expect.any(Object),
      },
    });
    expect(JSON.stringify(response['_meta']).length).toBeLessThan(2048);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('merges active-work negotiation and enables Session reporting', async () => {
    await setupSessionMocks('active-work-session');
    initializeAcpStartupProfiler();
    let blockActiveWorkSnapshot = false;
    let markActiveWorkSnapshotStarted!: () => void;
    const activeWorkSnapshotStarted = new Promise<void>((resolve) => {
      markActiveWorkSnapshotStarted = resolve;
    });
    let releaseActiveWorkSnapshot!: () => void;
    const activeWorkSnapshotGate = new Promise<void>((resolve) => {
      releaseActiveWorkSnapshot = resolve;
    });
    const extNotification = vi.fn(
      async (method: string, _params: Record<string, unknown>) => {
        if (
          blockActiveWorkSnapshot &&
          method === ACTIVE_WORK_NOTIFICATION_METHOD
        ) {
          markActiveWorkSnapshotStarted();
          await activeWorkSnapshotGate;
        }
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
      extNotification,
    }) as AgentLike;

    const response = (await agent.initialize({
      clientCapabilities: {},
      _meta: {
        [CHANNEL_STARTUP_PROFILE_META_KEY]: {
          v: CHANNEL_STARTUP_PROFILE_VERSION,
        },
        [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
          v: ACTIVE_WORK_HEARTBEAT_VERSION,
          // Absurd cadence: the child must answer with the clamped value it
          // will actually use, not echo this back.
          intervalMs: 1,
          categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
        },
      },
    })) as { _meta?: Record<string, unknown> };

    expect(response._meta).toMatchObject({
      [CHANNEL_STARTUP_PROFILE_META_KEY]: {
        v: CHANNEL_STARTUP_PROFILE_VERSION,
      },
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
      },
    });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    // The Session gets a change callback, not a cadence: one reporter per
    // channel owns the timing.
    expect(typeof vi.mocked(Session).mock.calls.at(-1)?.[4]).toBe('function');

    lastSessionMock?.collectActiveWorkHolds.mockReturnValue([
      { category: 'shell', id: 'background-shells' },
    ]);
    blockActiveWorkSnapshot = true;
    let promptSettled = false;
    const prompt = agent
      .prompt({
        sessionId: 'active-work-session',
        prompt: [{ type: 'text', text: 'start a shell' }],
      })
      .finally(() => {
        promptSettled = true;
      });
    await activeWorkSnapshotStarted;
    expect(promptSettled).toBe(false);
    releaseActiveWorkSnapshot();
    await expect(prompt).resolves.toEqual({ stopReason: 'end_turn' });
    const snapshots = extNotification.mock.calls.filter(
      ([method]) => method === ACTIVE_WORK_NOTIFICATION_METHOD,
    );
    expect(snapshots.at(-1)?.[1]).toMatchObject({
      sessions: [
        {
          sessionId: 'active-work-session',
          holds: [{ category: 'shell', id: 'background-shells' }],
        },
      ],
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('negotiates and answers channel liveness without a Session', async () => {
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

    const response = (await agent.initialize({
      clientCapabilities: {},
      _meta: {
        [CHANNEL_LIVENESS_META_KEY]: { v: CHANNEL_LIVENESS_VERSION },
      },
    })) as { _meta?: Record<string, unknown> };

    expect(response._meta).toMatchObject({
      [CHANNEL_LIVENESS_META_KEY]: { v: CHANNEL_LIVENESS_VERSION },
    });
    expect(response._meta?.[PREPARE_SHUTDOWN_EXT_METHOD]).toBeUndefined();
    await expect(
      agent.extMethod(PREPARE_SHUTDOWN_EXT_METHOD, {}),
    ).rejects.toThrow('trusted private ACP parent');
    await expect(
      agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
        { sessionId: 'sess-1' },
      ),
    ).rejects.toThrow('trusted private ACP parent');
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.channelPing, {
        v: CHANNEL_LIVENESS_VERSION,
        nonce: 42,
      }),
    ).resolves.toEqual({ v: CHANNEL_LIVENESS_VERSION, nonce: 42 });
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.channelPing, {
        v: CHANNEL_LIVENESS_VERSION,
        nonce: -1,
      }),
    ).rejects.toThrow('Invalid channel liveness ping');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not acknowledge an unrequested channel liveness capability', async () => {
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

    const response = (await agent.initialize({
      clientCapabilities: {},
    })) as { _meta?: Record<string, unknown> };

    expect(response._meta?.[CHANNEL_LIVENESS_META_KEY]).toBeUndefined();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('uses the pre-category v1 baseline when initialize omits categories', async () => {
    await setupSessionMocks('legacy-active-work-session');
    const extNotification = vi.fn().mockResolvedValue(undefined);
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
      extNotification,
    }) as AgentLike;

    const response = (await agent.initialize({
      clientCapabilities: {},
      _meta: {
        [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
          v: ACTIVE_WORK_HEARTBEAT_VERSION,
          intervalMs: 15_000,
        },
      },
    })) as { _meta?: Record<string, unknown> };

    expect(response._meta).toMatchObject({
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        categories: [...ACTIVE_WORK_LEGACY_HOLD_CATEGORIES],
      },
    });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock?.collectActiveWorkHolds.mockReturnValue([
      { category: 'shell', id: 'background-shells' },
    ]);

    await agent.prompt({
      sessionId: 'legacy-active-work-session',
      prompt: [{ type: 'text', text: 'start a shell' }],
    });
    const snapshots = extNotification.mock.calls.filter(
      ([method]) => method === ACTIVE_WORK_NOTIFICATION_METHOD,
    );
    expect(snapshots.at(-1)?.[1]).toMatchObject({
      sessions: [{ sessionId: 'legacy-active-work-session', holds: [] }],
    });
    const closeGateHeld = trackCloseGateHeld();
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: 'legacy-active-work-session',
        onlyIfUnheld: true,
      }),
    ).resolves.toEqual({
      sessionId: 'legacy-active-work-session',
      closed: false,
      holds: [{ category: 'shell', id: 'background-shells' }],
    });
    expect(lastSessionMock?.waitForActiveTurnsToSettle).not.toHaveBeenCalled();
    expect(lastSessionMock?.cancelPendingPrompt).not.toHaveBeenCalled();
    expect(lastSessionMock?.cancelMcpAppCalls).not.toHaveBeenCalled();
    expect(closeGateHeld()).toBe(false);

    mockConnectionState.resolve();
    await agentPromise;
  });
});
