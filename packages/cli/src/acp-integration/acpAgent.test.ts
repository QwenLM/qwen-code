/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockMcpApprovals,
  mockRunExitCleanup,
  mockCloseAcpOutput,
  mockConnectionState,
  mockPreloadContentGenerator,
  mockDebugLogger,
  mockPrepareFileWatchersForProcessExit,
} from './__tests__/acp-agent-mocks.js';
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
  type MockInstance,
} from 'vitest';
import { ACP_EVENT_LOOP_STALL_RESTART_MS } from '@qwen-code/channel-base';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import type { CliArgs } from '../config/config.js';
import {
  SessionEndReason,
  initializeTelemetry,
  startEventLoopLagMonitor,
  registerAcpEventLoopLagGauge,
  sessionIdContext,
  type Config,
} from '@qwen-code/qwen-code-core';
import { ndJsonStream } from '@qwen-code/acp-bridge/ndJsonStream';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import { EXTERNAL_TOOL_GUARD_REQUIRED_VALUE } from '@qwen-code/acp-bridge/externalToolGuard';
import { resetAcpStartupProfilerForTesting } from '../utils/acp-startup-profiler.js';

describe('runAcpAgent shutdown cleanup', () => {
  let processExitSpy: MockInstance<typeof process.exit>;
  let processOnSpy: MockInstance<typeof process.on>;
  let processOffSpy: MockInstance<typeof process.off>;
  let stdinDestroySpy: MockInstance<typeof process.stdin.destroy>;
  let stdoutDestroySpy: MockInstance<typeof process.stdout.destroy>;
  let sigTermListeners: NodeJS.SignalsListener[];
  let sigIntListeners: NodeJS.SignalsListener[];
  let mockConfig: Config;

  const mockSettings = { merged: {} } as LoadedSettings;
  const mockArgv = {} as CliArgs;
  type MessageObservedHook = NonNullable<
    NonNullable<Parameters<typeof ndJsonStream>[2]>['onMessageObserved']
  >;
  type PreloadTestSession = {
    getId: () => string;
    getConfig: () => Config;
  };
  type PreloadTestAgent = {
    sessions: Map<string, PreloadTestSession>;
  };

  const startPreloadTestAgent = async (instantiateAgent = true) => {
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);
    await vi.waitFor(() => expect(ndJsonStream).toHaveBeenCalledOnce());

    const hook = vi.mocked(ndJsonStream).mock.calls[0]?.[2]
      ?.onMessageObserved as MessageObservedHook | undefined;
    if (!hook) throw new Error('Expected ACP message observation hook');

    let agent: PreloadTestAgent | undefined;
    if (instantiateAgent) {
      const createAgent = vi.mocked(AgentSideConnection).mock.calls[0]?.[0] as
        | ((connection: AgentSideConnection) => unknown)
        | undefined;
      if (!createAgent) throw new Error('Expected ACP agent factory');
      agent = createAgent({} as AgentSideConnection) as PreloadTestAgent;
    }
    return { agent, agentPromise, hook };
  };

  const addPreloadTestSession = (
    agent: PreloadTestAgent,
    sessionId: string,
    generator: object,
  ) => {
    const sessionConfig = {
      getContentGenerator: vi.fn().mockReturnValue(generator),
    } as unknown as Config;
    agent.sessions.set(sessionId, {
      getId: () => sessionId,
      getConfig: () => sessionConfig,
    });
    return sessionConfig;
  };

  const observeNewSessionRequest = (
    hook: MessageObservedHook,
    id: string | number | null,
  ) => {
    hook({
      direction: 'received',
      bytes: 1,
      message: {
        jsonrpc: '2.0',
        id,
        method: 'session/new',
        params: { cwd: '/tmp', mcpServers: [] },
      },
    });
  };

  const observeResponse = (
    hook: MessageObservedHook,
    id: string | number | null,
    response:
      | { result: { sessionId: string } }
      | { error: { code: number; message: string } },
  ) => {
    hook({
      direction: 'sent',
      bytes: 1,
      message: { jsonrpc: '2.0', id, ...response },
    });
  };

  const flushImmediate = () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

  beforeEach(() => {
    resetAcpStartupProfilerForTesting();
    vi.clearAllMocks();
    delete process.env['QWEN_CODE_PRIVATE_ACP_CAPABILITY'];
    delete process.env['QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD'];
    delete process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    mockMcpApprovals.getState.mockReturnValue('approved');
    mockMcpApprovals.setState.mockResolvedValue(undefined);
    // Reset mockConfig after clearAllMocks
    mockConfig = {
      storage: {
        getProjectRoot: vi.fn().mockReturnValue('/tmp'),
        getProjectDir: vi.fn().mockReturnValue('/tmp'),
      },
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      initialize: vi.fn().mockResolvedValue(undefined),
      closeSessionWriter: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue('test-model'),
      getWorkspaceContext: vi.fn().mockReturnValue({}),
      getDebugMode: vi.fn().mockReturnValue(false),
    } as unknown as Config;

    mockRunExitCleanup.mockResolvedValue(undefined);
    mockCloseAcpOutput.mockReset().mockResolvedValue(undefined);
    mockConnectionState.reset();
    sigTermListeners = [];
    sigIntListeners = [];

    // Intercept signal handler registration
    processOnSpy = vi.spyOn(process, 'on').mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === 'SIGTERM')
        sigTermListeners.push(listener as NodeJS.SignalsListener);
      if (event === 'SIGINT')
        sigIntListeners.push(listener as NodeJS.SignalsListener);
      return process;
    }) as typeof process.on);

    processOffSpy = vi.spyOn(process, 'off').mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === 'SIGTERM') {
        sigTermListeners = sigTermListeners.filter((l) => l !== listener);
      }
      if (event === 'SIGINT') {
        sigIntListeners = sigIntListeners.filter((l) => l !== listener);
      }
      return process;
    }) as typeof process.off);

    // Mock process.exit to prevent actually exiting
    processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);

    // Mock stdin/stdout destroy
    stdinDestroySpy = vi
      .spyOn(process.stdin, 'destroy')
      .mockImplementation(() => process.stdin);
    stdoutDestroySpy = vi
      .spyOn(process.stdout, 'destroy')
      .mockImplementation(() => process.stdout);
  });

  afterEach(() => {
    resetAcpStartupProfilerForTesting();
    delete process.env['QWEN_CODE_PRIVATE_ACP_CAPABILITY'];
    delete process.env['QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD'];
    delete process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    processExitSpy.mockRestore();
    stdinDestroySpy.mockRestore();
    stdoutDestroySpy.mockRestore();
    vi.clearAllMocks();
  });

  afterAll(() => {
    processOnSpy.mockRestore();
    processOffSpy.mockRestore();
  });

  it('rejects a tool sandbox combined with managed ACP runtime before initialization', async () => {
    mockConfig.getShellExecutionSandbox = vi
      .fn()
      .mockReturnValue({ network: 'closed' });
    await expect(
      runAcpAgent(mockConfig, mockSettings, mockArgv, {
        privateParentCapability: 'secret-cap',
        executionEngine: 'managed',
      }),
    ).rejects.toThrow('does not support managed ACP runtime');
    expect(mockConfig.initialize).not.toHaveBeenCalled();
    expect(ndJsonStream).not.toHaveBeenCalled();
  });

  it('starts telemetry only after a matching successful initialize response is sent', async () => {
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);
    await vi.waitFor(() => expect(ndJsonStream).toHaveBeenCalledOnce());

    const hooks = vi.mocked(ndJsonStream).mock.calls[0]?.[2];
    expect(hooks?.onMessageObserved).toEqual(expect.any(Function));
    expect(initializeTelemetry).not.toHaveBeenCalled();

    hooks?.onMessageObserved?.({
      direction: 'received',
      bytes: 1,
      message: {
        jsonrpc: '2.0',
        id: 7,
        method: 'initialize',
        params: {},
      },
    });
    hooks?.onMessageObserved?.({
      direction: 'sent',
      bytes: 1,
      message: {
        jsonrpc: '2.0',
        id: 7,
        method: 'session/request_permission',
        params: {},
      },
    });
    expect(initializeTelemetry).not.toHaveBeenCalled();

    hooks?.onMessageObserved?.({
      direction: 'sent',
      bytes: 1,
      message: { jsonrpc: '2.0', id: 8, result: {} },
    });
    expect(initializeTelemetry).not.toHaveBeenCalled();

    hooks?.onMessageObserved?.({
      direction: 'sent',
      bytes: 1,
      message: {
        jsonrpc: '2.0',
        id: 7,
        error: { code: -32602, message: 'invalid params' },
      },
    });
    expect(initializeTelemetry).not.toHaveBeenCalled();

    hooks?.onMessageObserved?.({
      direction: 'received',
      bytes: 1,
      message: {
        jsonrpc: '2.0',
        id: null,
        method: 'initialize',
        params: {},
      },
    });
    hooks?.onMessageObserved?.({
      direction: 'sent',
      bytes: 1,
      message: { jsonrpc: '2.0', id: null, result: {} },
    });
    hooks?.onMessageObserved?.({
      direction: 'sent',
      bytes: 1,
      message: { jsonrpc: '2.0', id: null, result: {} },
    });

    expect(initializeTelemetry).toHaveBeenCalledExactlyOnceWith(mockConfig);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('preloads out-of-order session/new responses with string, number, and null ids', async () => {
    const { agent, agentPromise, hook } = await startPreloadTestAgent();
    expect(agent).toBeDefined();
    const stringGenerator = { id: 'string-generator' };
    const numberGenerator = { id: 'number-generator' };
    const nullGenerator = { id: 'null-generator' };
    addPreloadTestSession(agent!, 'string-session', stringGenerator);
    addPreloadTestSession(agent!, 'number-session', numberGenerator);
    addPreloadTestSession(agent!, 'null-session', nullGenerator);

    observeNewSessionRequest(hook, 'request');
    observeNewSessionRequest(hook, 7);
    observeNewSessionRequest(hook, null);
    observeResponse(hook, null, {
      result: { sessionId: 'null-session' },
    });
    observeResponse(hook, 'request', {
      result: { sessionId: 'string-session' },
    });
    observeResponse(hook, 7, {
      result: { sessionId: 'number-session' },
    });

    expect(mockPreloadContentGenerator).not.toHaveBeenCalled();
    await flushImmediate();
    expect(mockPreloadContentGenerator.mock.calls).toEqual([
      [nullGenerator],
      [stringGenerator],
      [numberGenerator],
    ]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('consumes errors and ignores duplicate, nonmatching, and premature responses', async () => {
    const { agent, agentPromise, hook } = await startPreloadTestAgent();
    expect(agent).toBeDefined();
    const generator = { id: 'only-generator' };
    addPreloadTestSession(agent!, 'only-session', generator);

    observeResponse(hook, 9, { result: { sessionId: 'only-session' } });
    observeNewSessionRequest(hook, 9);

    observeNewSessionRequest(hook, 10);
    observeResponse(hook, 10, {
      error: { code: -32603, message: 'failed' },
    });
    observeResponse(hook, 10, {
      result: { sessionId: 'only-session' },
    });

    observeNewSessionRequest(hook, 11);
    observeResponse(hook, 11, {
      result: { sessionId: 'only-session' },
    });
    observeResponse(hook, 11, {
      result: { sessionId: 'only-session' },
    });

    await flushImmediate();
    expect(mockPreloadContentGenerator).toHaveBeenCalledExactlyOnceWith(
      generator,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('re-finds the live session and its current generator in the scheduled callback', async () => {
    const { agent, agentPromise, hook } = await startPreloadTestAgent();
    expect(agent).toBeDefined();
    const oldGenerator = { id: 'old-generator' };
    const currentGenerator = { id: 'current-generator' };
    addPreloadTestSession(agent!, 'session', oldGenerator);

    observeNewSessionRequest(hook, 1);
    observeResponse(hook, 1, { result: { sessionId: 'session' } });
    addPreloadTestSession(agent!, 'session', currentGenerator);
    await flushImmediate();

    expect(mockPreloadContentGenerator).toHaveBeenCalledOnce();
    expect(mockPreloadContentGenerator).toHaveBeenCalledWith(currentGenerator);

    observeNewSessionRequest(hook, 2);
    observeResponse(hook, 2, { result: { sessionId: 'session' } });
    agent!.sessions.delete('session');
    await flushImmediate();
    expect(mockPreloadContentGenerator).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('safely drops a preload response observed before the agent exists', async () => {
    const { agentPromise, hook } = await startPreloadTestAgent(false);

    observeNewSessionRequest(hook, 'early');
    observeResponse(hook, 'early', {
      result: { sessionId: 'missing-session' },
    });
    await flushImmediate();

    expect(mockPreloadContentGenerator).not.toHaveBeenCalled();
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('catches and debug-logs background preload rejection', async () => {
    const { agent, agentPromise, hook } = await startPreloadTestAgent();
    expect(agent).toBeDefined();
    const generator = { id: 'rejected-generator' };
    addPreloadTestSession(agent!, 'rejected-session', generator);
    mockPreloadContentGenerator.mockRejectedValueOnce(
      new Error('provider import failed'),
    );

    observeNewSessionRequest(hook, 12);
    observeResponse(hook, 12, {
      result: { sessionId: 'rejected-session' },
    });
    await flushImmediate();

    expect(mockDebugLogger.debug).toHaveBeenCalledWith(
      '[ACP] Session provider preload failed for rejected-session: provider import failed',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('calls runExitCleanup and process.exit on SIGTERM', async () => {
    // Start runAcpAgent (it will await connection.closed)
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    // Wait for signal handlers to be registered
    await vi.waitFor(() => {
      expect(sigTermListeners.length).toBeGreaterThan(0);
    });

    expect(mockPrepareFileWatchersForProcessExit).not.toHaveBeenCalled();
    // Simulate SIGTERM from IDE
    sigTermListeners[0]('SIGTERM');
    expect(mockPrepareFileWatchersForProcessExit).toHaveBeenCalledOnce();

    // runExitCleanup is async, wait for it
    await vi.waitFor(() => {
      expect(mockRunExitCleanup).toHaveBeenCalledTimes(1);
    });

    await vi.waitFor(() => {
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    // Resolve connection.closed so the promise settles
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('calls runExitCleanup and process.exit on SIGINT', async () => {
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    // Wait for signal handlers to be registered
    await vi.waitFor(() => {
      expect(sigIntListeners.length).toBeGreaterThan(0);
    });

    sigIntListeners[0]('SIGINT');

    await vi.waitFor(() => {
      expect(mockRunExitCleanup).toHaveBeenCalledTimes(1);
    });

    await vi.waitFor(() => {
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('waits for output finish after EOF cleanup with signal handlers still installed', async () => {
    let finishOutput!: () => void;
    mockCloseAcpOutput.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishOutput = resolve;
        }),
    );
    const { agent, agentPromise } = await startPreloadTestAgent();
    const disposeSessions = vi.fn().mockResolvedValue(undefined);
    Object.assign(agent!, {
      shutdownMcpPool: vi.fn().mockResolvedValue(undefined),
      disposeSessions,
    });
    let completed = false;
    void agentPromise.then(() => {
      completed = true;
    });
    mockConnectionState.resolve();
    await vi.waitFor(() => expect(mockCloseAcpOutput).toHaveBeenCalledOnce());

    expect(disposeSessions).toHaveBeenCalledOnce();
    expect(completed).toBe(false);
    expect(sigTermListeners).toHaveLength(1);
    finishOutput();
    await agentPromise;
    expect(sigTermListeners).toHaveLength(0);
  });

  it('retains both EOF cleanup and output failures', async () => {
    const cleanupError = new Error('session cleanup failed');
    const outputError = new Error('output failed');
    mockCloseAcpOutput.mockRejectedValueOnce(outputError);
    const { agent, agentPromise } = await startPreloadTestAgent();
    Object.assign(agent!, {
      shutdownMcpPool: vi.fn().mockResolvedValue(undefined),
      disposeSessions: vi.fn().mockRejectedValue(cleanupError),
    });
    const rejected = agentPromise.catch((error: unknown) => error);

    mockConnectionState.resolve();
    await expect(rejected).resolves.toMatchObject({
      errors: [cleanupError, outputError],
    });
    expect(mockCloseAcpOutput).toHaveBeenCalledOnce();
    expect(sigTermListeners).toHaveLength(0);
  });

  it('does not replace a signal exit with an interrupted output drain failure', async () => {
    let rejectOutput!: (error: Error) => void;
    mockCloseAcpOutput.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectOutput = reject;
        }),
    );
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);
    await vi.waitFor(() => expect(sigTermListeners).toHaveLength(1));
    mockConnectionState.resolve();
    await vi.waitFor(() => expect(mockCloseAcpOutput).toHaveBeenCalledOnce());

    sigTermListeners[0]('SIGTERM');
    rejectOutput(new Error('stdout destroyed by signal shutdown'));
    await agentPromise;
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalledWith(0));
  });

  it('only runs shutdown once even if multiple signals arrive', async () => {
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    // Wait for signal handlers to be registered
    await vi.waitFor(() => {
      expect(sigTermListeners.length).toBeGreaterThan(0);
    });

    // Send SIGTERM twice
    sigTermListeners[0]('SIGTERM');
    sigTermListeners[0]('SIGTERM');

    await vi.waitFor(() => {
      expect(mockRunExitCleanup).toHaveBeenCalledTimes(1);
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('shares in-flight cleanup when SIGTERM overlaps an IDE close', async () => {
    let resolveHook!: () => void;
    const fireSessionEndEvent = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveHook = resolve;
        }),
    );
    mockConfig.getHookSystem = vi.fn().mockReturnValue({
      fireSessionEndEvent,
    });
    mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);
    const { agent, agentPromise } = await startPreloadTestAgent();
    expect(agent).toBeDefined();
    const shutdownMcpPool = vi.fn().mockResolvedValue(undefined);
    const disposeSessions = vi.fn().mockResolvedValue(undefined);
    Object.assign(agent!, { shutdownMcpPool, disposeSessions });

    mockConnectionState.resolve();
    await vi.waitFor(() => {
      expect(fireSessionEndEvent).toHaveBeenCalledWith(
        SessionEndReason.PromptInputExit,
        expect.any(AbortSignal),
      );
    });
    sigTermListeners[0]('SIGTERM');
    await flushImmediate();
    expect(disposeSessions).not.toHaveBeenCalled();

    resolveHook();
    await agentPromise;
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalledWith(0));

    expect(fireSessionEndEvent).toHaveBeenCalledTimes(1);
    expect(shutdownMcpPool).toHaveBeenCalledTimes(1);
    expect(disposeSessions).toHaveBeenCalledTimes(1);
  });

  it('binds each active session id into sessionIdContext when firing SessionEnd hooks', async () => {
    const observedByConfig: Record<string, string | undefined> = {};
    const makeSessionConfig = (sid: string) =>
      ({
        getSessionId: () => sid,
        getDisableAllHooks: () => false,
        hasHooksForEvent: (event: string) => event === 'SessionEnd',
        getHookSystem: () => ({
          fireSessionEndEvent: vi.fn(async () => {
            observedByConfig[sid] = sessionIdContext.getStore();
          }),
        }),
      }) as unknown as Config;

    mockConfig.getSessionId = vi.fn().mockReturnValue('bootstrap-session');
    mockConfig.getHookSystem = vi.fn().mockReturnValue({
      fireSessionEndEvent: vi.fn(async () => {
        observedByConfig['bootstrap-session'] = sessionIdContext.getStore();
      }),
    });
    mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);

    const { agent, agentPromise } = await startPreloadTestAgent();
    expect(agent).toBeDefined();
    const sessionAConfig = makeSessionConfig('session-a');
    const sessionBConfig = makeSessionConfig('session-b');
    Object.assign(agent!, {
      getActiveSessions: () => [
        { getConfig: () => sessionAConfig },
        { getConfig: () => sessionBConfig },
      ],
      shutdownMcpPool: vi.fn().mockResolvedValue(undefined),
      disposeSessions: vi.fn().mockResolvedValue(undefined),
    });

    mockConnectionState.resolve();
    await agentPromise;

    expect(observedByConfig).toEqual({
      'bootstrap-session': 'bootstrap-session',
      'session-a': 'session-a',
      'session-b': 'session-b',
    });
  });

  it('still exits even if runExitCleanup throws', async () => {
    mockRunExitCleanup.mockRejectedValueOnce(new Error('cleanup failed'));

    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    // Wait for signal handlers to be registered
    await vi.waitFor(() => {
      expect(sigTermListeners.length).toBeGreaterThan(0);
    });

    sigTermListeners[0]('SIGTERM');

    // process.exit should still be called via .finally()
    await vi.waitFor(() => {
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('registers and disposes the event loop monitor on normal connection close', async () => {
    const snapshot = vi.fn(() => ({
      meanMs: 0,
      p50Ms: 0,
      p99Ms: 0,
      maxMs: 0,
    }));
    const dispose = vi.fn();
    vi.mocked(startEventLoopLagMonitor).mockReturnValueOnce({
      snapshot,
      dispose,
    });
    let resolveTelemetryInitialization: () => void = () => {};
    vi.mocked(initializeTelemetry).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveTelemetryInitialization = resolve;
        }),
    );

    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);
    await vi.waitFor(() => expect(ndJsonStream).toHaveBeenCalledOnce());
    const hooks = vi.mocked(ndJsonStream).mock.calls[0]?.[2];

    expect(registerAcpEventLoopLagGauge).not.toHaveBeenCalled();
    hooks?.onMessageObserved?.({
      direction: 'received',
      bytes: 1,
      message: {
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {},
      },
    });
    hooks?.onMessageObserved?.({
      direction: 'sent',
      bytes: 1,
      message: { jsonrpc: '2.0', id: 0, result: {} },
    });
    expect(registerAcpEventLoopLagGauge).not.toHaveBeenCalled();

    resolveTelemetryInitialization();
    await vi.waitFor(() =>
      expect(registerAcpEventLoopLagGauge).toHaveBeenCalledWith(
        expect.any(Function),
      ),
    );
    const readGauge = vi.mocked(registerAcpEventLoopLagGauge).mock.calls[0]![0];
    expect(readGauge()).toEqual({
      meanMs: 0,
      p50Ms: 0,
      p99Ms: 0,
      maxMs: 0,
    });
    expect(snapshot).toHaveBeenCalledTimes(1);

    expect(startEventLoopLagMonitor).toHaveBeenCalledWith(
      expect.objectContaining({
        suspendThresholdMs: ACP_EVENT_LOOP_STALL_RESTART_MS,
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('removes private parent credentials before config initialization', async () => {
    const envName = 'QWEN_CODE_PRIVATE_ACP_CAPABILITY';
    process.env[envName] = 'private-capability';
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    let observedCapability: string | undefined;
    let observedGuardToken: string | undefined;
    mockConfig.initialize = vi.fn().mockImplementation(async () => {
      observedCapability = process.env[envName];
      observedGuardToken = process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    });

    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);
    await vi.waitFor(() =>
      expect(mockConfig.initialize).toHaveBeenCalledTimes(1),
    );
    expect(observedCapability).toBeUndefined();
    expect(observedGuardToken).toBeUndefined();
    expect(process.env[envName]).toBeUndefined();
    expect(process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN']).toBeUndefined();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a required managed guard without a private parent and scrubs its marker', async () => {
    process.env['QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD'] =
      EXTERNAL_TOOL_GUARD_REQUIRED_VALUE;

    await expect(
      runAcpAgent(mockConfig, mockSettings, mockArgv, {
        externalToolGuardRequired: true,
      }),
    ).rejects.toThrow('only to a private managed ACP parent');
    expect(
      process.env['QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD'],
    ).toBeUndefined();
    expect(mockConfig.initialize).not.toHaveBeenCalled();
  });

  it('writes config startup warnings to stderr for the ACP client log', async () => {
    // The ACP path exits llm.tsx before its startup-warning printing
    // runs; runAcpAgent must emit config warnings (e.g. the WebSearch
    // enablement notices) itself or they vanish.
    (mockConfig as unknown as { getWarnings: () => string[] }).getWarnings =
      () => ['WebSearch is enabled but no search model is configured.'];
    const stderrWriteSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);
      await vi.waitFor(() => {
        expect(stderrWriteSpy).toHaveBeenCalledWith(
          'WebSearch is enabled but no search model is configured.\n',
        );
      });
      mockConnectionState.resolve();
      await agentPromise;
    } finally {
      stderrWriteSpy.mockRestore();
    }
  });

  it('disposes the event loop monitor when connection setup fails', async () => {
    const dispose = vi.fn();
    vi.mocked(startEventLoopLagMonitor).mockReturnValueOnce({
      snapshot: vi.fn(() => ({
        meanMs: 0,
        p50Ms: 0,
        p99Ms: 0,
        maxMs: 0,
      })),
      dispose,
    });
    vi.mocked(AgentSideConnection).mockImplementationOnce(() => {
      throw new Error('connection setup failed');
    });

    await expect(
      runAcpAgent(mockConfig, mockSettings, mockArgv),
    ).rejects.toThrow('connection setup failed');

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(registerAcpEventLoopLagGauge).not.toHaveBeenCalled();
  });
});

describe('runAcpAgent SessionEnd hooks', () => {
  let processExitSpy: MockInstance<typeof process.exit>;
  let processOnSpy: MockInstance<typeof process.on>;
  let processOffSpy: MockInstance<typeof process.off>;
  let stdinDestroySpy: MockInstance<typeof process.stdin.destroy>;
  let stdoutDestroySpy: MockInstance<typeof process.stdout.destroy>;
  let sigTermListeners: NodeJS.SignalsListener[];
  let sigIntListeners: NodeJS.SignalsListener[];
  let mockConfig: Config;
  let mockHookSystem: {
    fireSessionEndEvent: ReturnType<typeof vi.fn>;
    fireSessionStartEvent: ReturnType<typeof vi.fn>;
  };

  const mockSettings = { merged: {} } as LoadedSettings;
  const mockArgv = {} as CliArgs;

  beforeEach(() => {
    vi.clearAllMocks();
    mockHookSystem = {
      fireSessionEndEvent: vi.fn().mockResolvedValue(undefined),
      fireSessionStartEvent: vi.fn().mockResolvedValue(undefined),
    };
    mockConfig = {
      storage: {
        getProjectRoot: vi.fn().mockReturnValue('/tmp'),
        getProjectDir: vi.fn().mockReturnValue('/tmp'),
      },
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(mockHookSystem),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(true),
      getModel: vi.fn().mockReturnValue('test-model'),
    } as unknown as Config;

    mockRunExitCleanup.mockResolvedValue(undefined);
    mockConnectionState.reset();
    sigTermListeners = [];
    sigIntListeners = [];

    processOnSpy = vi.spyOn(process, 'on').mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === 'SIGTERM')
        sigTermListeners.push(listener as NodeJS.SignalsListener);
      if (event === 'SIGINT')
        sigIntListeners.push(listener as NodeJS.SignalsListener);
      return process;
    }) as typeof process.on);

    processOffSpy = vi.spyOn(process, 'off').mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === 'SIGTERM') {
        sigTermListeners = sigTermListeners.filter((l) => l !== listener);
      }
      if (event === 'SIGINT') {
        sigIntListeners = sigIntListeners.filter((l) => l !== listener);
      }
      return process;
    }) as typeof process.off);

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
    processExitSpy.mockRestore();
    stdinDestroySpy.mockRestore();
    stdoutDestroySpy.mockRestore();
    vi.clearAllMocks();
  });

  afterAll(() => {
    processOnSpy.mockRestore();
    processOffSpy.mockRestore();
  });

  it('fires SessionEnd hook with Other reason on SIGTERM', async () => {
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    await vi.waitFor(() => {
      expect(sigTermListeners.length).toBeGreaterThan(0);
    });

    sigTermListeners[0]('SIGTERM');

    await vi.waitFor(() => {
      expect(mockHookSystem.fireSessionEndEvent).toHaveBeenCalledWith(
        SessionEndReason.Other,
        expect.any(AbortSignal),
      );
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('fires SessionEnd hook with Other reason on SIGINT', async () => {
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    await vi.waitFor(() => {
      expect(sigIntListeners.length).toBeGreaterThan(0);
    });

    sigIntListeners[0]('SIGINT');

    await vi.waitFor(() => {
      expect(mockHookSystem.fireSessionEndEvent).toHaveBeenCalledWith(
        SessionEndReason.Other,
        expect.any(AbortSignal),
      );
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('fires SessionEnd hook with PromptInputExit on connection.closed', async () => {
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    // Resolve connection to simulate IDE disconnect
    mockConnectionState.resolve();

    await vi.waitFor(() => {
      expect(mockHookSystem.fireSessionEndEvent).toHaveBeenCalledWith(
        SessionEndReason.PromptInputExit,
        expect.any(AbortSignal),
      );
    });

    await agentPromise;
  });

  it('does not fire SessionEnd hook when hooks are disabled', async () => {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);

    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    await vi.waitFor(() => {
      expect(sigTermListeners.length).toBeGreaterThan(0);
    });

    sigTermListeners[0]('SIGTERM');

    await vi.waitFor(() => {
      expect(mockRunExitCleanup).toHaveBeenCalled();
    });

    // SessionEnd hook should NOT be called
    expect(mockHookSystem.fireSessionEndEvent).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not fire SessionEnd hook when event not registered', async () => {
    mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(false);

    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    await vi.waitFor(() => {
      expect(sigTermListeners.length).toBeGreaterThan(0);
    });

    sigTermListeners[0]('SIGTERM');

    await vi.waitFor(() => {
      expect(mockRunExitCleanup).toHaveBeenCalled();
    });

    // SessionEnd hook should NOT be called
    expect(mockHookSystem.fireSessionEndEvent).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('fires SessionEnd hook only once when SIGTERM triggers before connection.closed', async () => {
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);

    await vi.waitFor(() => {
      expect(sigTermListeners.length).toBeGreaterThan(0);
    });

    // Trigger SIGTERM first
    sigTermListeners[0]('SIGTERM');

    await vi.waitFor(() => {
      expect(mockHookSystem.fireSessionEndEvent).toHaveBeenCalledWith(
        SessionEndReason.Other,
        expect.any(AbortSignal),
      );
    });

    // Now resolve connection.closed - this should NOT trigger another SessionEnd
    mockConnectionState.resolve();

    // Wait for the agent to complete
    await agentPromise;

    // SessionEnd should have been called exactly once
    expect(mockHookSystem.fireSessionEndEvent).toHaveBeenCalledTimes(1);
  });

  it('reports a SessionEnd timeout even when the hook resolves on abort', async () => {
    mockHookSystem.fireSessionEndEvent.mockImplementation(
      (_reason: SessionEndReason, signal?: AbortSignal) =>
        new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
        }),
    );
    const agentPromise = runAcpAgent(mockConfig, mockSettings, mockArgv);
    await vi.waitFor(() => expect(sigTermListeners.length).toBeGreaterThan(0));

    vi.useFakeTimers();
    try {
      sigTermListeners[0]('SIGTERM');
      await Promise.resolve();
      expect(mockHookSystem.fireSessionEndEvent).toHaveBeenCalledWith(
        SessionEndReason.Other,
        expect.any(AbortSignal),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => {
        expect(mockRunExitCleanup).toHaveBeenCalledTimes(1);
      });
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'SessionEnd hook failed: SessionEnd hook did not complete within 30s',
        ),
      );
    } finally {
      vi.useRealTimers();
    }

    mockConnectionState.resolve();
    await agentPromise;
  });
});
