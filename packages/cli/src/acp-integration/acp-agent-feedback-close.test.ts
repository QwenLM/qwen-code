/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockExecuteGeneration,
  mockExtractDaemonTraceContext,
  mockWithDaemonSpan,
  mockSessionStartSpan,
  mockStartNonInteractiveOpenAILogHousekeeping,
} from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  mockConfig,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  trackCloseGateHeld,
  lastSessionMock,
  type AgentSideConnectionLike,
  acpLocalReadRootsEnv,
  expectAcpLocalReadRoots,
  expectedDefaultAcpLocalReadRoots,
  restoreOptionalEnv,
  makeInnerConfig,
  bootAcpAgent,
  resetAgentFactory,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SESSION_EXECUTION_ENGINE_META_KEY } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { logUserFeedback } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { sessionIdContext, type Config } from '@qwen-code/qwen-code-core';
import { SESSION_SOURCE_META_KEY } from '@qwen-code/acp-bridge';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { AcpFileSystemService } from './service/filesystem.js';
import { Session } from './session/Session.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  describe('sessionFeedback ext method', () => {
    async function startFeedbackAgent(sessionId: string) {
      await setupSessionMocks(sessionId);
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
      return { agent, agentPromise };
    }

    it('skips env loading when the session lives in a foreign worktree', async () => {
      // Every other fixture here opens at the daemon root, so the foreign
      // branch of this read was unexercised.
      const innerConfig = await setupSessionMocks('feedback-foreign');
      innerConfig.storage.getProjectRoot = vi
        .fn()
        .mockReturnValue('/work/foreign-feedback');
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
      vi.mocked(loadSettings).mockClear();

      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionFeedback, {
        sessionId: 'feedback-foreign',
        promptId: 'prompt-foreign',
        rating: 'up',
      });

      expect(loadSettings).toHaveBeenCalledWith('/work/foreign-feedback', {
        skipLoadEnvironment: true,
      });

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('maps up to GOOD(3) and emits with the session Config identity', async () => {
      const { agent, agentPromise } = await startFeedbackAgent('feedback-up');

      const result = await agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionFeedback,
        { sessionId: 'feedback-up', promptId: 'prompt-1', rating: 'up' },
      );

      expect(result).toEqual({ recorded: true });
      expect(logUserFeedback).toHaveBeenCalledTimes(1);
      const [, event] = vi.mocked(logUserFeedback).mock.calls[0];
      expect(event).toMatchObject({
        'event.name': 'user_feedback',
        session_id: 'feedback-up',
        rating: 3,
        model: 'm',
        approval_mode: 'default',
        prompt_id: 'prompt-1',
      });

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('maps down to BAD(1)', async () => {
      const { agent, agentPromise } = await startFeedbackAgent('feedback-down');

      const result = await agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionFeedback,
        { sessionId: 'feedback-down', promptId: 'prompt-2', rating: 'down' },
      );

      expect(result).toEqual({ recorded: true });
      expect(logUserFeedback).toHaveBeenCalledTimes(1);
      const [, event] = vi.mocked(logUserFeedback).mock.calls[0];
      expect(event).toMatchObject({ rating: 1, prompt_id: 'prompt-2' });

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('skips emission when ui.enableUserFeedback is false', async () => {
      const { agent, agentPromise } = await startFeedbackAgent(
        'feedback-suppressed',
      );
      vi.mocked(loadSettings).mockReturnValue(
        makeSessionSettings({
          mcpServers: {},
          ui: { enableUserFeedback: false },
        }),
      );

      const result = await agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionFeedback,
        {
          sessionId: 'feedback-suppressed',
          promptId: 'prompt-3',
          rating: 'up',
        },
      );

      expect(result).toEqual({ recorded: false });
      expect(logUserFeedback).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('rejects invalid payloads without emitting', async () => {
      const { agent, agentPromise } =
        await startFeedbackAgent('feedback-invalid');
      const invalid: Array<{
        payload: Record<string, unknown>;
        message: string;
      }> = [
        { payload: { rating: 'up' }, message: 'Invalid or missing promptId' },
        {
          payload: { promptId: '', rating: 'up' },
          message: 'Invalid or missing promptId',
        },
        {
          payload: { promptId: 42, rating: 'up' },
          message: 'Invalid or missing promptId',
        },
        {
          payload: { promptId: 'prompt-4', rating: 'fine' },
          message: "`rating` must be 'up' or 'down'",
        },
        {
          payload: { promptId: 'prompt-4', rating: null },
          message: "`rating` must be 'up' or 'down'",
        },
      ];
      for (const { payload, message } of invalid) {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionFeedback, {
            sessionId: 'feedback-invalid',
            ...payload,
          }),
        ).rejects.toThrow(message);
      }
      expect(logUserFeedback).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    });

    it('rejects an unknown session without emitting', async () => {
      const { agent, agentPromise } =
        await startFeedbackAgent('feedback-known');

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionFeedback, {
          sessionId: 'feedback-unknown',
          promptId: 'prompt-5',
          rating: 'up',
        }),
      ).rejects.toThrow('Session not found');
      expect(logUserFeedback).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    });
  });

  it('rechecks local holds after active turns drain during conditional close', async () => {
    await setupSessionMocks('active-work-close-race');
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
    const closeGateHeld = trackCloseGateHeld();
    let turnsSettled = false;
    lastSessionMock?.waitForActiveTurnsToSettle.mockImplementation(async () => {
      turnsSettled = true;
    });
    lastSessionMock?.collectActiveWorkHolds.mockImplementation(() =>
      closeGateHeld() && turnsSettled
        ? [{ category: 'shell', id: 'background-shells' }]
        : [],
    );
    // A refusal must leave the retained Session's in-flight generation
    // untouched: the abort loop runs only after the re-check authorizes
    // teardown.
    const controller = new AbortController();
    const abort = vi.spyOn(controller, 'abort');
    (
      agent as unknown as {
        generationControllers: Map<
          string,
          { sessionId: string; controller: AbortController }
        >;
      }
    ).generationControllers.set('active-generation', {
      sessionId: 'active-work-close-race',
      controller,
    });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: 'active-work-close-race',
        onlyIfUnheld: true,
      }),
    ).resolves.toEqual({
      sessionId: 'active-work-close-race',
      closed: false,
      holds: [{ category: 'shell', id: 'background-shells' }],
    });
    expect(lastSessionMock?.waitForActiveTurnsToSettle).toHaveBeenCalledOnce();
    expect(lastSessionMock?.cancelPendingPrompt).not.toHaveBeenCalled();
    expect(lastSessionMock?.cancelMcpAppCalls).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(lastSessionMock?.dispose).not.toHaveBeenCalled();
    expect(closeGateHeld()).toBe(false);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('shares one timeout budget across conditional close drain phases', async () => {
    await setupSessionMocks('active-work-close-timeout');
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
    const closeGateHeld = trackCloseGateHeld();
    lastSessionMock?.collectActiveWorkHolds.mockReturnValue([]);
    lastSessionMock?.waitForActiveTurnsToSettle
      .mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(resolve, 600)),
      )
      .mockImplementationOnce(() => new Promise(() => {}));

    vi.useFakeTimers();
    try {
      const close = agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: 'active-work-close-timeout',
        onlyIfUnheld: true,
        drainTimeoutMs: 1_000,
      });
      await Promise.all([
        // The message reports the shared budget, not the phase-2 residue.
        expect(close).rejects.toThrow('Session close timed out after 1000ms'),
        vi.advanceTimersByTimeAsync(1_000),
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect(lastSessionMock?.cancelPendingPrompt).toHaveBeenCalledOnce();
    expect(lastSessionMock?.cancelMcpAppCalls).toHaveBeenCalledOnce();
    expect(lastSessionMock?.dispose).not.toHaveBeenCalled();
    expect(closeGateHeld()).toBe(false);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a conditional close when the settle phase exceeds the shared budget', async () => {
    await setupSessionMocks('active-work-close-settle-timeout');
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
    const closeGateHeld = trackCloseGateHeld();
    lastSessionMock?.collectActiveWorkHolds.mockReturnValue([]);
    // A turn that never settles must not hang the close forever: the phase-1
    // cap rejects it and releases the gate, leaving queued work untouched.
    // Once-only: the end-of-test dispose must fall back to the default
    // (resolving) mock or `agentPromise` never completes.
    lastSessionMock?.waitForActiveTurnsToSettle.mockImplementationOnce(
      () => new Promise(() => {}),
    );

    vi.useFakeTimers();
    try {
      const close = agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: 'active-work-close-settle-timeout',
        onlyIfUnheld: true,
        drainTimeoutMs: 1_000,
      });
      await Promise.all([
        expect(close).rejects.toThrow('Session close timed out after 1000ms'),
        vi.advanceTimersByTimeAsync(1_000),
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect(lastSessionMock?.cancelPendingPrompt).not.toHaveBeenCalled();
    expect(lastSessionMock?.cancelMcpAppCalls).not.toHaveBeenCalled();
    expect(lastSessionMock?.dispose).not.toHaveBeenCalled();
    expect(closeGateHeld()).toBe(false);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('completes a conditional close when no holds appear at any re-check', async () => {
    await setupSessionMocks('active-work-close-success');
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
    lastSessionMock?.collectActiveWorkHolds.mockReturnValue([]);
    // A turn in flight when the close begins: it must be aborted only after
    // the settle + re-check authorize teardown, never before.
    const controller = new AbortController();
    const abort = vi.spyOn(controller, 'abort');
    (
      agent as unknown as {
        generationControllers: Map<
          string,
          { sessionId: string; controller: AbortController }
        >;
      }
    ).generationControllers.set('active-generation', {
      sessionId: 'active-work-close-success',
      controller,
    });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: 'active-work-close-success',
        onlyIfUnheld: true,
      }),
    ).resolves.toEqual({
      sessionId: 'active-work-close-success',
      closed: true,
    });
    expect(lastSessionMock?.waitForActiveTurnsToSettle).toHaveBeenCalled();
    expect(lastSessionMock?.collectActiveWorkHolds).toHaveBeenCalled();
    for (const [options] of lastSessionMock!.collectActiveWorkHolds.mock
      .calls) {
      expect(options).toEqual({ includeScheduledTasks: true });
    }
    expect(lastSessionMock?.cancelPendingPrompt).toHaveBeenCalledOnce();
    expect(lastSessionMock?.cancelMcpAppCalls).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledOnce();
    const firstSettleOrder =
      lastSessionMock!.waitForActiveTurnsToSettle.mock.invocationCallOrder[0];
    expect(abort.mock.invocationCallOrder[0]).toBeGreaterThan(firstSettleOrder);
    expect(lastSessionMock?.dispose).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('runs text workspace generation through the shared transport', async () => {
    mockExecuteGeneration.mockImplementation(
      async (
        _config: Config,
        _requestId: string,
        _prompt: string,
        _signal: AbortSignal,
        emit: (event: Record<string, unknown>) => Promise<void>,
      ) => {
        await emit({
          type: 'started',
          model: 'test-fast-model',
          modelSource: 'fast',
        });
        await emit({ type: 'delta', seq: 0, text: 'hello' });
        return { model: 'test-fast-model', modelSource: 'fast' };
      },
    );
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
    } as unknown as AgentSideConnectionLike) as AgentLike;

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart, {
        requestId: 'request-text',
        prompt: 'say hello',
        purpose: 'text',
        modelPolicy: 'fast-only',
        reasoningEffort: 'none',
      }),
    ).resolves.toMatchObject({
      requestId: 'request-text',
      model: 'test-fast-model',
      modelSource: 'fast',
    });
    expect(mockExecuteGeneration).toHaveBeenCalledWith(
      mockConfig,
      'request-text',
      'say hello',
      expect.any(AbortSignal),
      expect.any(Function),
      { modelPolicy: 'fast-only', reasoningEffort: 'none' },
    );
    expect(extNotification).toHaveBeenCalledTimes(2);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('cancels active workspace generation and reports missing requests', async () => {
    let generationSignal: AbortSignal | undefined;
    mockExecuteGeneration.mockImplementation(
      async (
        _config: Config,
        _requestId: string,
        _prompt: string,
        signal: AbortSignal,
      ) => {
        generationSignal = signal;
        await new Promise<void>((_resolve, reject) => {
          const rejectAbort = () => reject(signal.reason);
          if (signal.aborted) rejectAbort();
          else signal.addEventListener('abort', rejectAbort, { once: true });
        });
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
      extNotification: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSideConnectionLike) as AgentLike;

    const generation = agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart,
      {
        requestId: 'request-cancel',
        prompt: 'wait for cancellation',
        purpose: 'text',
      },
    );
    await vi.waitFor(() => expect(generationSignal).toBeDefined());

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel, {
        requestId: 'request-cancel',
      }),
    ).resolves.toEqual({
      requestId: 'request-cancel',
      cancelled: true,
    });
    await expect(generation).resolves.toEqual({
      requestId: 'request-cancel',
      cancelled: true,
    });
    expect(generationSignal?.aborted).toBe(true);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceGenerationCancel, {
        requestId: 'missing-request',
      }),
    ).resolves.toEqual({
      requestId: 'missing-request',
      cancelled: false,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('configures ACP file system fallback roots from the pinned session runtime', async () => {
    const previousRoots = process.env[acpLocalReadRootsEnv];
    delete process.env[acpLocalReadRootsEnv];

    try {
      await expectAcpLocalReadRoots(
        'session-with-fs',
        expectedDefaultAcpLocalReadRoots(),
      );
    } finally {
      restoreOptionalEnv(acpLocalReadRootsEnv, previousRoots);
    }
  });

  it('includes validated user skill roots in ACP file system fallback roots', async () => {
    const previousRoots = process.env[acpLocalReadRootsEnv];
    delete process.env[acpLocalReadRootsEnv];
    const skillRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-acp-skill-'),
    );
    const canonicalSkillRoot = await fs.realpath(skillRoot);

    try {
      await fs.writeFile(
        path.join(skillRoot, 'SKILL.md'),
        '---\nname: demo-skill\ndescription: demo\n---\nbody\n',
        'utf8',
      );
      const expected = expectedDefaultAcpLocalReadRoots();
      // The validated root sits right after the user skills dir, mirroring
      // the read_file root order.
      expected.splice(
        expected.indexOf('/home/test/.qwen/skills') + 1,
        0,
        canonicalSkillRoot,
      );
      await expectAcpLocalReadRoots(
        'session-with-fs-skill',
        expected,
        '/runtime-a',
        skillRoot,
      );
    } finally {
      restoreOptionalEnv(acpLocalReadRootsEnv, previousRoots);
      await fs.rm(skillRoot, { recursive: true, force: true });
    }
  });

  it('does not reuse another runtime root for ACP file system fallback', async () => {
    const previousRoots = process.env[acpLocalReadRootsEnv];
    delete process.env[acpLocalReadRootsEnv];

    try {
      await expectAcpLocalReadRoots(
        'session-with-other-runtime',
        expectedDefaultAcpLocalReadRoots('/runtime-b'),
        '/runtime-b',
      );
    } finally {
      restoreOptionalEnv(acpLocalReadRootsEnv, previousRoots);
    }
  });

  it('appends QWEN_ACP_LOCAL_READ_ROOTS absolute entries to ACP file system fallback roots', async () => {
    const previousRoots = process.env[acpLocalReadRootsEnv];
    const envRootA = path.resolve('/custom/acp-a');
    const envRootB = path.resolve('/custom/acp-b');
    process.env[acpLocalReadRootsEnv] = [
      '',
      ` ${envRootA} `,
      'relative-acp-root',
      envRootB,
      '   ',
    ].join(path.delimiter);

    try {
      await expectAcpLocalReadRoots('session-with-fs-env', [
        ...expectedDefaultAcpLocalReadRoots(),
        envRootA,
        envRootB,
      ]);
    } finally {
      restoreOptionalEnv(acpLocalReadRootsEnv, previousRoots);
    }
  });

  it('wires qwenSameHostStaging into AcpFileSystemService only for trusted managed parents', async () => {
    const fsCapabilities = { readTextFile: false, writeTextFile: true };
    const stagingCap = {
      v: 1,
      dir: '/tmp/qwen-acp-stage-test',
      thresholdBytes: 131072,
    };

    const runWithParentTrust = async (trusted: boolean) => {
      vi.mocked(AcpFileSystemService).mockClear();
      resetAgentFactory();
      mockConnectionState.reset();
      const sessionId = trusted ? 'sess-trusted' : 'sess-untrusted';
      const innerConfig = {
        ...makeInnerConfig(),
        getTargetDir: vi.fn().mockReturnValue('/project'),
        getSessionId: vi.fn().mockReturnValue(sessionId),
      };
      vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
      vi.mocked(loadCliConfig).mockResolvedValueOnce(
        innerConfig as unknown as Config,
      );
      vi.mocked(Session).mockImplementationOnce(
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
            cancelMcpAppCalls: vi.fn(),
            cancelPendingPrompt: vi.fn().mockResolvedValue(undefined),
            waitForPromptIdle: vi.fn().mockResolvedValue(undefined),
            dispose: vi.fn(),
            takeQueuedPeerDeliveries: () => [],
          }) as unknown as InstanceType<typeof Session>,
      );
      const agentPromise = runAcpAgent(
        mockConfig,
        makeSessionSettings(),
        mockArgv,
        trusted
          ? { privateParentCapability: 'expected-capability' }
          : undefined,
      );
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      try {
        const fakeConn = {
          get closed() {
            return mockConnectionState.promise;
          },
        } as AgentSideConnectionLike;
        const agent = capturedAgentFactory!(fakeConn) as AgentLike;
        await agent.initialize({
          clientCapabilities: {
            fs: fsCapabilities,
            _meta: { qwenSameHostStaging: stagingCap },
          },
          ...(trusted
            ? {
                _meta: {
                  'qwen-code/private-parent-capability': 'expected-capability',
                },
              }
            : {}),
        });
        await agent.newSession({ cwd: '/project', mcpServers: [] });
        return vi.mocked(AcpFileSystemService).mock.calls.at(-1)?.[4];
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    };

    const trustedOptions = await runWithParentTrust(true);
    expect(trustedOptions?.writeStaging).toEqual(stagingCap);

    const untrustedOptions = await runWithParentTrust(false);
    expect(untrustedOptions?.writeStaging).toBeUndefined();
  });

  it('short-circuits sessionTranscript extMethod on flushOnly=true without reading disk', async () => {
    const sessionId = '44444444-5555-4666-8777-888888888888';
    const flush = vi.fn().mockResolvedValue(undefined);
    resetAgentFactory();
    mockConnectionState.reset();
    const innerConfig = {
      ...makeInnerConfig(),
      getTargetDir: vi.fn().mockReturnValue('/project'),
      getSessionId: vi.fn().mockReturnValue(sessionId),
      getChatRecordingService: vi.fn().mockReturnValue({ flush }),
    };
    vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
    vi.mocked(loadCliConfig).mockResolvedValueOnce(
      innerConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementationOnce(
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
          cancelMcpAppCalls: vi.fn(),
          cancelPendingPrompt: vi.fn().mockResolvedValue(undefined),
          waitForPromptIdle: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    try {
      const fakeConn = {
        get closed() {
          return mockConnectionState.promise;
        },
      } as AgentSideConnectionLike;
      const agent = capturedAgentFactory!(fakeConn) as AgentLike & {
        extMethod(
          method: string,
          params: Record<string, unknown>,
        ): Promise<Record<string, unknown>>;
      };
      await agent.initialize({});
      await agent.newSession({ cwd: '/project', mcpServers: [] });

      // Calling with flushOnly=true on a nonexistent /project transcript must
      // flush the recorder and return an empty page instead of ENOENT.
      const res = await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionTranscript,
        {
          sessionId,
          cwd: '/project',
          direction: 'backward',
          limit: 1,
          flushOnly: true,
        },
      );
      expect(flush).toHaveBeenCalledTimes(1);
      expect(res).toEqual({
        v: 1,
        sessionId,
        events: [],
        hasMore: false,
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('passes each concurrent newSession its own workspace settings instance', async () => {
    const settingsA = makeSessionSettings();
    const settingsB = makeSessionSettings();
    vi.mocked(loadSettings).mockImplementation(
      (cwd) =>
        (cwd === '/workspace-a' ? settingsA : settingsB) as LoadedSettings,
    );

    const innerConfigA = {
      ...makeInnerConfig(),
      getSessionId: vi.fn().mockReturnValue('session-a'),
    };
    const innerConfigB = {
      ...makeInnerConfig(),
      getSessionId: vi.fn().mockReturnValue('session-b'),
    };
    // Session A stalls inside loadCliConfig (its real-world analogue: config
    // load + MCP discovery + auth refresh) while session B starts and
    // finishes; the gate then lets A complete.
    let releaseSessionA!: () => void;
    const sessionAGate = new Promise<void>((resolve) => {
      releaseSessionA = resolve;
    });
    vi.mocked(loadCliConfig)
      .mockImplementationOnce(async () => {
        await sessionAGate;
        return innerConfigA as unknown as Config;
      })
      .mockImplementationOnce(async () => innerConfigB as unknown as Config);
    vi.mocked(Session).mockImplementation(
      (sessionId, config) =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue(sessionId),
          getConfig: () => config,
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const fakeConn = {
      get closed() {
        return mockConnectionState.promise;
      },
    } as AgentSideConnectionLike;
    const agent = capturedAgentFactory!(fakeConn) as AgentLike;

    const sessionAPromise = agent.newSession({
      cwd: '/workspace-a',
      mcpServers: [],
    });
    await vi.waitFor(() =>
      expect(vi.mocked(loadCliConfig)).toHaveBeenCalledTimes(1),
    );
    await agent.newSession({ cwd: '/workspace-b', mcpServers: [] });
    releaseSessionA();
    await sessionAPromise;

    expect(vi.mocked(loadSettings)).toHaveBeenCalledWith('/workspace-a', {
      skipLoadEnvironment: true,
    });
    expect(vi.mocked(loadSettings)).toHaveBeenCalledWith('/workspace-b', {
      skipLoadEnvironment: true,
    });

    const sessionCalls = vi.mocked(Session).mock.calls;
    expect(sessionCalls).toHaveLength(2);
    // Session B finished first while A was still mid-creation.
    expect(sessionCalls[0]![0]).toBe('session-b');
    expect(sessionCalls[0]![3]).toBe(settingsB);
    // Session A must still be constructed with workspace A's settings, not
    // with the instance session B loaded in the meantime.
    expect(sessionCalls[1]![0]).toBe('session-a');
    expect(sessionCalls[1]![3]).toBe(settingsA);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    ['disabled', false, true],
    ['enabled', true, false],
  ])(
    'keeps the session writer lease %s until the ACP process restarts',
    async (_label, startupEnabled, requestEnabled) => {
      await setupSessionMocks(`session-writer-lease-${startupEnabled}`);
      mockConfig.isSessionWriterLeaseEnabled = vi
        .fn()
        .mockReturnValue(startupEnabled);

      const startupSettings = makeSessionSettings();
      startupSettings.merged.experimental = {
        sessionWriterLease: startupEnabled,
      };
      const requestSettings = makeSessionSettings();
      requestSettings.merged.experimental = {
        sessionWriterLease: requestEnabled,
      };
      vi.mocked(loadSettings).mockReturnValue(requestSettings);

      const agentPromise = runAcpAgent(mockConfig, startupSettings, mockArgv);
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;

      await agent.newSession({ cwd: '/tmp', mcpServers: [] });

      const sessionSettings = vi.mocked(loadCliConfig).mock.calls[0]?.[0];
      expect(sessionSettings?.experimental?.sessionWriterLease).toBe(
        startupEnabled,
      );
      expect(requestSettings.merged.experimental?.sessionWriterLease).toBe(
        requestEnabled,
      );

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('forces the session writer lease for a Conversations-marked child regardless of the setting', async () => {
    const innerConfig = await setupSessionMocks('session-writer-lease-marked');
    innerConfig.getCronScheduler = vi
      .fn()
      .mockReturnValue({ setSkipDurableFire: vi.fn() });
    mockConfig.isSessionWriterLeaseEnabled = vi.fn().mockReturnValue(false);

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      {
        privateParentCapability: 'expected-capability',
        conversationsRuntimeProvenance: true,
      },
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

    const sessionSettings = vi.mocked(loadCliConfig).mock.calls[0]?.[0];
    expect(sessionSettings?.experimental?.sessionWriterLease).toBe(true);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('selects the hardened local reclaim policy for a Conversations-marked managed child', async () => {
    const innerConfig = await setupSessionMocks('managed-marked-session');
    const scheduler = { setSkipDurableFire: vi.fn() };
    innerConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      {
        privateParentCapability: 'expected-capability',
        conversationsRuntimeProvenance: true,
      },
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

    expect(innerConfig.setSessionWriterReclaimPolicy).toHaveBeenCalledWith(
      'local',
    );
    expect(innerConfig.setSessionWriterTakeoverPolicy).toHaveBeenCalledWith(
      'certified',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('installs the unbound-durable-task skip before the scheduler starts for a marked child', async () => {
    const innerConfig = await setupSessionMocks('managed-cron-skip-session');
    const scheduler = { setSkipDurableFire: vi.fn() };
    innerConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      {
        privateParentCapability: 'expected-capability',
        conversationsRuntimeProvenance: true,
      },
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

    expect(scheduler.setSkipDurableFire).toHaveBeenCalledOnce();
    const predicate = scheduler.setSkipDurableFire.mock.calls[0]?.[0] as (job: {
      boundSessionId?: string;
    }) => boolean;
    expect(predicate({ boundSessionId: undefined })).toBe(true);
    expect(predicate({ boundSessionId: 'session-1' })).toBe(false);
    const startCronScheduler = (
      lastSessionMock as unknown as {
        startCronScheduler: ReturnType<typeof vi.fn>;
      }
    ).startCronScheduler;
    expect(
      scheduler.setSkipDurableFire.mock.invocationCallOrder[0]!,
    ).toBeLessThan(startCronScheduler.mock.invocationCallOrder[0]!);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not install the skip predicate for an unmarked managed child', async () => {
    const innerConfig = await setupSessionMocks('managed-unmarked-session');
    const scheduler = { setSkipDurableFire: vi.fn() };
    innerConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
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

    expect(innerConfig.setSessionWriterReclaimPolicy).toHaveBeenCalledWith(
      'never',
    );
    expect(scheduler.setSkipDurableFire).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    ['channel', 'channel', false],
    ['scheduled task', 'scheduled_task', true],
    ['unattributed', undefined, true],
  ])(
    'sets native Cron for a %s daemon session without mutating persisted settings',
    async (_label, sourceType, expectedCron) => {
      await setupSessionMocks(`session-cron-${sourceType ?? 'default'}`);
      const requestSettings = makeSessionSettings();
      requestSettings.merged.experimental = { cron: true };
      vi.mocked(loadSettings).mockReturnValue(requestSettings);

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
          ...(sourceType
            ? {
                _meta: {
                  [SESSION_SOURCE_META_KEY]: { sourceType },
                },
              }
            : {}),
        });

        const sessionSettings = vi.mocked(loadCliConfig).mock.calls[0]?.[0];
        expect(sessionSettings?.experimental?.cron).toBe(expectedCron);
        expect(requestSettings.merged.experimental?.cron).toBe(true);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    [true, undefined, true],
    [false, undefined, false],
    [true, 'channel', true],
  ])(
    'gates Goal proposals on client support %s and session source %s',
    async (supported, sourceType, expected) => {
      const innerConfig = await setupSessionMocks('goal-proposal-session');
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
        await agent.initialize({
          clientCapabilities: { _meta: { 'qwen.goalProposals': supported } },
        });
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          ...(sourceType
            ? { _meta: { [SESSION_SOURCE_META_KEY]: { sourceType } } }
            : {}),
        });
        if (expected) {
          expect(innerConfig.setGoalProposalHostSupported).toHaveBeenCalledWith(
            true,
          );
          expect(
            innerConfig.setGoalProposalHostSupported.mock
              .invocationCallOrder[0],
          ).toBeLessThan(innerConfig.initialize.mock.invocationCallOrder[0]);
        } else {
          expect(
            innerConfig.setGoalProposalHostSupported,
          ).not.toHaveBeenCalled();
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    [true, true],
    [false, false],
    [undefined, false],
  ])(
    'declares an MCP App host only when the client advertises one (%s)',
    async (advertised, expected) => {
      const innerConfig = await setupSessionMocks('mcp-app-host-session');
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
        await agent.initialize({
          clientCapabilities:
            advertised === undefined
              ? {}
              : { _meta: { 'qwen.mcpAppHost': advertised } },
        });
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        if (expected) {
          expect(innerConfig.setMcpAppHostSupported).toHaveBeenCalledWith(true);
          expect(
            innerConfig.setMcpAppHostSupported.mock.invocationCallOrder[0],
          ).toBeLessThan(innerConfig.initialize.mock.invocationCallOrder[0]);
        } else {
          expect(innerConfig.setMcpAppHostSupported).not.toHaveBeenCalled();
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('gives each session the Mod rows its client draws and asks it for one', async () => {
    await setupSessionMocks('mod-rows-session');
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
      await agent.initialize({
        clientCapabilities: {
          _meta: { 'qwen.modRows': ['AssistantMessage', 'Pane'] },
        },
      });
      const { sessionId } = (await agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      })) as { sessionId: string };
      expect(vi.mocked(Session).mock.lastCall![9]).toEqual([
        'AssistantMessage',
      ]);
      const session = vi.mocked(Session).mock.results.at(-1)!.value as {
        askModRow: ReturnType<typeof vi.fn>;
      };
      const props = { text: 'Hi', isFirstOfReply: true };
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionModRow, {
          sessionId,
          component: 'AssistantMessage',
          props,
        }),
      ).resolves.toEqual({ status: 'answered' });
      expect(session.askModRow).toHaveBeenCalledWith('AssistantMessage', props);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('profiles newSession stages under the daemon trace context', async () => {
    const parentContext = { trace: 'parent' };
    mockExtractDaemonTraceContext.mockReturnValue(parentContext);
    const innerConfig = makeInnerConfig();
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementation(
      (sessionId: string) =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue(sessionId),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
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
    const request = {
      cwd: '/tmp',
      mcpServers: [],
      _meta: { 'qwen.telemetry.traceparent': 'daemon-parent' },
    };

    await agent.newSession(request);

    expect(mockExtractDaemonTraceContext).toHaveBeenCalledWith(request);
    expect(mockWithDaemonSpan).toHaveBeenCalledWith(
      'qwen-code.daemon.session_start',
      { 'qwen-code.daemon.operation': 'acp_session_new' },
      expect.any(Function),
      { parentContext },
    );
    const attributes = Object.fromEntries(
      mockSessionStartSpan.setAttribute.mock.calls,
    );
    expect(attributes).toEqual(
      expect.objectContaining({
        'qwen-code.daemon.session_start.settings_load_ms': expect.any(Number),
        'qwen-code.daemon.session_start.config_setup_ms': expect.any(Number),
        'qwen-code.daemon.session_start.auth_ms': expect.any(Number),
        'qwen-code.daemon.session_start.file_system_setup_ms':
          expect.any(Number),
        'qwen-code.daemon.session_start.session_register_ms':
          expect.any(Number),
        'qwen-code.daemon.session_start.response_build_ms': expect.any(Number),
        'session.id': 'test-session-id',
      }),
    );
    expect(mockStartNonInteractiveOpenAILogHousekeeping).toHaveBeenCalledWith(
      innerConfig,
      expect.any(Object),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not record a session model on an empty new daemon session', async () => {
    const innerConfig = makeInnerConfig();
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementation(
      (sessionId: string) =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue(sessionId),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          replayHistory: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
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
    await agent.newSession({
      cwd: '/tmp',
      mcpServers: [],
    });

    expect(
      innerConfig.getChatRecordingService().recordSessionModel,
    ).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([undefined, '', 'private-parent'])(
    'H01/H04 preserves provenance and transport binding for %s',
    async (capability) => {
      const innerConfig = await setupSessionMocks('ancestor-session');
      const target = await fs.realpath(process.cwd());
      const linkRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-ancestor-alias-'),
      );
      const alias = path.join(linkRoot, 'alias');
      await fs.symlink(target, alias, 'junction');
      innerConfig.getTargetDir = vi.fn().mockReturnValue(alias);
      const extMethod = vi.fn(
        async (_method: string, params: Record<string, unknown>) => ({
          v: 1,
          trusted: [params['sessionId'] === 'ancestor-session'],
        }),
      );
      const { agent, agentPromise } = await bootAcpAgent(
        {
          privateParentCapability: capability,
        },
        extMethod,
      );
      try {
        if (capability !== undefined) {
          await expect(
            agent.newSession({ cwd: '/tmp', mcpServers: [] }),
          ).rejects.toThrow('Private ACP parent is not initialized');
          expect(loadCliConfig).not.toHaveBeenCalled();
          await agent.initialize({
            clientCapabilities: {},
            _meta: {
              'qwen-code/private-parent-capability': capability,
            },
          });
        }
        await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: {
            'qwen-code/private-parent-capability':
              'client-metadata-is-not-provenance',
          },
        });
        const provider =
          vi.mocked(loadCliConfig).mock.calls[0]?.[9]
            ?.workflowAncestorTrustProvider;
        if (capability === undefined) {
          expect(provider).toBeTypeOf('function');
          await expect(
            provider?.([path.dirname(target)], target),
          ).resolves.toEqual([true]);
        } else {
          expect(provider).toBeTypeOf('function');
          await expect(
            provider?.([path.dirname(target)], target),
          ).resolves.toEqual([true]);
          expect(extMethod).toHaveBeenCalledWith(
            'qwen/control/workflow/ancestor-trust',
            {
              v: 1,
              sessionId: 'ancestor-session',
              canonicalTargetDir: target,
              ancestorDirs: [path.dirname(target)],
            },
          );
        }
        const caseAlias = path.join(
          path.dirname(target),
          path.basename(target).toUpperCase(),
        );
        if ((await fs.realpath(caseAlias).catch(() => undefined)) === target) {
          innerConfig.getTargetDir.mockReturnValue(caseAlias);
          await expect(
            provider?.([path.dirname(target)], target),
          ).resolves.toEqual([true]);
        }
        innerConfig.getSessionId.mockReturnValue('new-recording-session');
        await expect(
          provider?.([path.dirname(target)], target),
        ).resolves.toEqual([true]);
        if (capability !== undefined) {
          expect(extMethod).toHaveBeenLastCalledWith(
            'qwen/control/workflow/ancestor-trust',
            expect.objectContaining({ sessionId: 'ancestor-session' }),
          );
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
        await fs.rm(linkRoot, { recursive: true, force: true });
      }
    },
  );

  it('forwards a caller-supplied sessionId from _meta to loadCliConfig', async () => {
    const innerConfig = await setupSessionMocks('meta-session');
    let configLoadSessionContext: string | undefined;
    vi.mocked(loadCliConfig).mockImplementation(async () => {
      configLoadSessionContext = sessionIdContext.getStore();
      return innerConfig as unknown as Config;
    });
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({
      cwd: '/tmp',
      mcpServers: [],
      _meta: { 'qwen-code/sessionId': '550e8400-e29b-41d4-a716-446655440000' },
    });

    const argv = vi.mocked(loadCliConfig).mock.calls[0]![1];
    expect(argv).toMatchObject({
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
    });
    // Caller-supplied ids keep the occupancy check: the generated-id skip
    // must not be set for them.
    expect(argv.sessionIdGenerated).toBeUndefined();
    expect(configLoadSessionContext).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    );
    // Index 8 is `throwOnSessionIdConflict`: it must be true so a duplicate
    // caller-supplied id throws (mapped to a RequestError) instead of
    // process.exit(1)-ing the shared ACP child.
    expect(vi.mocked(loadCliConfig).mock.calls[0]![8]).toBe(true);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([undefined, 'legacy'] as const)(
    'binds a new session to the paired engine %s and returns its receipt',
    async (engine) => {
      await setupSessionMocks('engine-session');
      // Even a host handed a Runtime gives it to no session but a Managed one.
      const { agent, agentPromise } = await bootAcpAgent({
        managedRuntimeEnvironment: vi.fn(),
      });
      try {
        const response = (await agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          ...(engine
            ? { _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: engine } }
            : {}),
        })) as { _meta?: Record<string, unknown> };

        const hostPolicy = vi.mocked(loadCliConfig).mock.calls[0]![9];
        expect(hostPolicy?.executionEngine).toBe(engine);
        // Legacy sessions run their tools in this process.
        expect(hostPolicy?.managedRuntimeEnvironment).toBeUndefined();
        // The session Config must keep LSP available; only helper Configs
        // refuse it.
        expect(hostPolicy?.lspDisabled).toBeUndefined();
        expect(response._meta).toEqual(
          engine ? { [SESSION_EXECUTION_ENGINE_META_KEY]: engine } : undefined,
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('refuses a Managed selection before creating a Legacy Config', async () => {
    await setupSessionMocks('engine-session');
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await expect(
        agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        }),
      ).rejects.toMatchObject({
        code: -32024,
        data: { errorKind: 'session_execution_engine_unavailable' },
      });
      expect(loadCliConfig).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
