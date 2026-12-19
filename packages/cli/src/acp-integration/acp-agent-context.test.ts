/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import type { CliArgs } from '../config/config.js';
import { sessionIdContext, type Config } from '@qwen-code/qwen-code-core';
import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from '@qwen-code/acp-bridge';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import {
  MID_TURN_SEND_NOW_METHOD,
  PROMPT_CANCEL_METHOD,
  TODO_STOP_GUARD_QUEUE_RELEASE_METHOD,
} from '@qwen-code/acp-bridge/bridgeTypes';

// Regression coverage for the MR-review finding that ACP renameSession
// bypassed any live ChatRecordingService. The disk-only path left the
// recording service's in-memory `currentCustomTitle` stale, and the next
// re-anchor (every 32KB) or finalize() silently reverted the rename by
// re-emitting the cached old title at EOF.
describe('QwenAgent sessionIdContext binding', () => {
  let capturedAgentFactory:
    | ((conn: { closed: Promise<void> }) => {
        initialize: (args: Record<string, unknown>) => Promise<unknown>;
        extMethod: (
          method: string,
          params: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
        setSessionMode: (
          args: Record<string, unknown>,
        ) => Promise<Record<string, unknown> | void>;
        unstable_setSessionModel: (
          args: Record<string, unknown>,
        ) => Promise<Record<string, unknown> | void>;
        setSessionConfigOption: (
          args: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
        cancel: (args: { sessionId: string }) => Promise<void>;
      })
    | undefined;

  let mockConfig: Config;
  const mockArgv = {} as CliArgs;
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnectionState.reset();
    capturedAgentFactory = undefined;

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
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue('test-model'),
      getWorkspaceContext: vi.fn().mockReturnValue({}),
      getDebugMode: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue(sessionId),
    } as unknown as Config;
  });

  async function bootAgent() {
    const agentPromise = runAcpAgent(
      mockConfig,
      { merged: { mcpServers: {} } } as LoadedSettings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });
    return { agent, agentPromise };
  }

  function makeSession(
    overrides: {
      sessionId?: string;
      configSessionId?: string;
      setMode?: ReturnType<typeof vi.fn>;
      setModel?: ReturnType<typeof vi.fn>;
      cancelPendingPrompt?: ReturnType<typeof vi.fn>;
      releaseTodoStopGuardQueuedPromptWait?: ReturnType<typeof vi.fn>;
      sendMidTurnInputNow?: ReturnType<typeof vi.fn>;
      skipRetryDelay?: ReturnType<typeof vi.fn>;
    } = {},
  ) {
    const id = overrides.sessionId ?? sessionId;
    const configSessionId = overrides.configSessionId ?? id;
    return {
      getId: () => id,
      getConfig: () => ({
        ...mockConfig,
        getSessionId: vi.fn().mockReturnValue(configSessionId),
      }),
      setMode: overrides.setMode ?? vi.fn().mockResolvedValue(undefined),
      setModel: overrides.setModel ?? vi.fn().mockResolvedValue(undefined),
      cancelPendingPrompt:
        overrides.cancelPendingPrompt ?? vi.fn().mockResolvedValue(undefined),
      cancelPromptAdmission: vi.fn(
        (controller: AbortController, reason: string) =>
          controller.abort(reason),
      ),
      releaseTodoStopGuardQueuedPromptWait:
        overrides.releaseTodoStopGuardQueuedPromptWait ??
        vi.fn().mockReturnValue(true),
      sendMidTurnInputNow: overrides.sendMidTurnInputNow ?? vi.fn(),
      skipRetryDelay:
        overrides.skipRetryDelay ?? vi.fn().mockReturnValue(false),
    };
  }

  it('binds Config session id spelling in extMethod, not normalized Session id', async () => {
    const upperSessionId = '550E8400-E29B-41D4-A716-446655440000';
    const lowerSessionId = upperSessionId.toLowerCase();
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      lowerSessionId,
      makeSession({
        sessionId: lowerSessionId,
        configSessionId: upperSessionId,
      }),
    );
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    await expect(
      agent.extMethod('qwen/control/session/unknown-method', {
        sessionId: upperSessionId,
      }),
    ).rejects.toThrow();

    expect(runSpy).toHaveBeenCalledWith(upperSessionId, expect.any(Function));
    expect(runSpy).not.toHaveBeenCalledWith(
      lowerSessionId,
      expect.any(Function),
    );

    runSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('routes _qwencode/skip_retry_delay to the session', async () => {
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    const skipRetryDelay = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession({ skipRetryDelay }),
    );
    await expect(
      agent.extMethod('_qwencode/skip_retry_delay', { sessionId }),
    ).resolves.toEqual({ skipped: true });
    await expect(
      agent.extMethod('_qwencode/skip_retry_delay', { sessionId }),
    ).resolves.toEqual({ skipped: false });
    expect(skipRetryDelay).toHaveBeenCalledTimes(2);
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('binds sessionIdContext for PROMPT_CANCEL_METHOD', async () => {
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession(),
    );
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    await agent.extMethod(PROMPT_CANCEL_METHOD, { sessionId });

    expect(runSpy).toHaveBeenCalledWith(sessionId, expect.any(Function));

    runSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('binds sessionIdContext for TODO_STOP_GUARD_QUEUE_RELEASE_METHOD', async () => {
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession(),
    );
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    await agent.extMethod(TODO_STOP_GUARD_QUEUE_RELEASE_METHOD, {
      sessionId,
      promptId: 'prompt-1',
    });

    expect(runSpy).toHaveBeenCalledWith(sessionId, expect.any(Function));

    runSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('binds sessionIdContext for MID_TURN_SEND_NOW_METHOD', async () => {
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    let boundSessionId: string | undefined;
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession({
        sendMidTurnInputNow: vi.fn(() => {
          boundSessionId = sessionIdContext.getStore();
        }),
      }),
    );
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    await agent.extMethod(MID_TURN_SEND_NOW_METHOD, { sessionId });

    expect(runSpy).toHaveBeenCalledWith(sessionId, expect.any(Function));
    expect(boundSessionId).toBe(sessionId);

    runSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('binds sessionIdContext for qwen/status/session methods', async () => {
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession(),
    );
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    // The status handler itself needs a fuller Config than this mock carries;
    // the binding under test happens before dispatch, so a handler error is
    // fine here.
    await agent
      .extMethod(SERVE_STATUS_EXT_METHODS.sessionContext, {
        sessionId,
      })
      .catch(() => {});

    expect(runSpy).toHaveBeenCalledWith(sessionId, expect.any(Function));

    runSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('binds sessionIdContext for qwen/session/ legacy methods', async () => {
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession(),
    );
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    await expect(
      agent.extMethod('qwen/session/unknown-method', { sessionId }),
    ).rejects.toThrow();

    expect(runSpy).toHaveBeenCalledWith(sessionId, expect.any(Function));

    runSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not bind sessionIdContext for global methods even if sessionId is supplied', async () => {
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession(),
    );
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    await agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, { sessionId });

    expect(runSpy).not.toHaveBeenCalled();

    runSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('binds sessionIdContext for direct setSessionMode', async () => {
    const setMode = vi.fn().mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession({ setMode }),
    );
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    await agent.setSessionMode({ sessionId, modeId: 'yolo' });

    expect(runSpy).toHaveBeenCalledWith(sessionId, expect.any(Function));
    expect(setMode).toHaveBeenCalledWith({ sessionId, modeId: 'yolo' });

    runSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('binds sessionIdContext and defaults unstable_setSessionModel to session-scoped unless opted in', async () => {
    const setModel = vi.fn().mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession({ setModel }),
    );
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    await agent.unstable_setSessionModel({ sessionId, modelId: 'claude-opus' });
    expect(runSpy).toHaveBeenCalledWith(sessionId, expect.any(Function));
    expect(setModel).toHaveBeenCalledWith(
      { sessionId, modelId: 'claude-opus' },
      { persistDefault: false },
    );

    await agent.unstable_setSessionModel({
      sessionId,
      modelId: 'qwen-max(openai)',
      _meta: { [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: true },
    });
    expect(setModel).toHaveBeenLastCalledWith(
      {
        sessionId,
        modelId: 'qwen-max(openai)',
        _meta: { [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: true },
      },
      { persistDefault: true },
    );

    runSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not persist a scheduled-task run model as the workspace default', async () => {
    const setModel = vi.fn().mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession({ setModel }),
    );

    await agent.unstable_setSessionModel({
      sessionId,
      modelId: 'qwen-max(openai)',
      _meta: { [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false },
    });

    expect(setModel).toHaveBeenCalledWith(
      {
        sessionId,
        modelId: 'qwen-max(openai)',
        _meta: { [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false },
      },
      { persistDefault: false },
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('binds sessionIdContext for direct cancel', async () => {
    const cancelPendingPrompt = vi.fn().mockResolvedValue(undefined);
    const { agent, agentPromise } = await bootAgent();
    await agent.initialize({ clientCapabilities: {} });
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      sessionId,
      makeSession({ cancelPendingPrompt }),
    );
    const runSpy = vi.spyOn(sessionIdContext, 'run');

    await agent.cancel({ sessionId });

    expect(runSpy).toHaveBeenCalledWith(sessionId, expect.any(Function));
    expect(cancelPendingPrompt).toHaveBeenCalled();

    runSpy.mockRestore();
    mockConnectionState.resolve();
    await agentPromise;
  });
});
