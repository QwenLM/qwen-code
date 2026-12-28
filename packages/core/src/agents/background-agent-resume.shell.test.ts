/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Config } from '../config/config.js';
import { BackgroundTaskRegistry } from './background-tasks.js';
import { BackgroundAgentResumeService } from './background-agent-resume.js';
import {
  getAgentJsonlPath,
  getAgentMetaPath,
  writeAgentMeta,
} from './agent-transcript.js';
import { AgentTerminateMode } from './runtime/agent-types.js';
import { StopHookOutput } from '../hooks/types.js';
import { AgentHeadless } from './runtime/agent-headless.js';
import { CoreToolScheduler, type ToolCall } from '../core/coreToolScheduler.js';
import { StreamEventType, type LlmChat } from '../core/llm-chat.js';
import { AgentEventEmitter, AgentEventType } from './runtime/agent-events.js';
import {
  streamOf,
  modelChunk,
  userText,
} from '../test-utils/model-fixtures.js';
import { createShellStopProbe } from '../test-utils/shell-notifications.js';

describe('BackgroundAgentResumeService shell delivery', () => {
  let tempDir: string;
  let registry: BackgroundTaskRegistry;
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-shell-'));
    registry = new BackgroundTaskRegistry();
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function seedPaused(
    sessionId: string,
    agentId: string,
    description: string,
    parentAgentId: string | null = null,
  ) {
    const metaPath = getAgentMetaPath(tempDir, sessionId, agentId);
    const outputFile = getAgentJsonlPath(tempDir, sessionId, agentId);
    const timestamp = new Date().toISOString();
    writeAgentMeta(metaPath, {
      agentId,
      agentType: 'researcher',
      description,
      parentSessionId: sessionId,
      parentAgentId,
      createdAt: timestamp,
      status: 'running',
      subagentName: 'researcher',
      resolvedApprovalMode: 'default',
    });
    fs.writeFileSync(
      outputFile,
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp,
        type: 'user',
        message: userText(description),
      }) + '\n',
    );
    registry.register({
      agentId,
      description,
      subagentType: 'researcher',
      isBackgrounded: true,
      status: 'paused',
      startTime: Date.now(),
      abortController: new AbortController(),
      prompt: description,
      metaPath,
      outputFile,
    });
  }

  function stubSubagent(overrides: object) {
    return {
      execute: vi.fn(),
      setExternalMessageProvider: vi.fn(),
      getCore: () => ({ getEventEmitter: () => new AgentEventEmitter() }),
      getExecutionSummary: () => ({
        totalTokens: 0,
        outputTokens: 0,
        totalDurationMs: 0,
      }),
      getTerminateMode: () => AgentTerminateMode.GOAL,
      getFinalText: () => 'done',
      ...overrides,
    };
  }

  function createService({ subagent }: { subagent: object }) {
    const config = new Config({
      cwd: tempDir,
      targetDir: tempDir,
      debugMode: false,
      model: 'qwen3.8-flash',
      usageStatisticsEnabled: false,
      bareMode: true,
    });
    const hookSystem = {
      fireSubagentStartEvent: vi.fn(),
      fireSubagentStopEvent: vi.fn(),
    };
    const backgroundShellRegistry = config.getBackgroundShellRegistry();
    vi.spyOn(backgroundShellRegistry, 'setAgentNotificationCallback');
    const tools = {
      copyDiscoveredToolsFrom: vi.fn(),
      registerFactory: vi.fn(),
      getAllTools: () => [],
      getMcpServerInstructions: () => new Map(),
      getDeferredToolSummary: () => [],
      isDeferredToolRevealed: () => false,
      getTool: vi.fn(),
      getAllToolNames: () => [],
      stop: async () => {},
      warmAll: async () => {},
    };
    Object.assign(config, {
      getBackgroundTaskRegistry: () => registry,
      getToolRegistry: () => tools,
      createToolRegistry: async () => tools,
      getHookSystem: () => hookSystem,
      getSubagentManager: () => ({
        loadSubagent: async () => ({ name: 'researcher' }),
        createAgentHeadless: async () => ({
          subagent,
          dispose: async () => {},
        }),
      }),
    });
    vi.spyOn(config.storage, 'getProjectDir').mockReturnValue(tempDir);
    return {
      service: new BackgroundAgentResumeService(config),
      config,
      backgroundShellRegistry,
      hookSystem,
    };
  }

  const waitForStatus = (id: string, status: string) =>
    vi.waitFor(() => {
      expect(registry.get(id)?.status).toBe(status);
    });

  function startShell(
    shells: ReturnType<Config['getBackgroundShellRegistry']>,
    agentId: string,
    ancestors: string[] = [],
  ) {
    const session = vi.fn();
    shells.setNotificationCallback(session);
    shells.register({
      shellId: 'late',
      ownerAgentId: agentId,
      ownerAncestorAgentIds: ancestors,
      command: 'echo ok',
      cwd: tempDir,
      outputPath: path.join(tempDir, 'late.output'),
      status: 'running',
      startTime: 1000,
      abortController: new AbortController(),
    });
    return session;
  }

  it.each([
    'hook',
    'error',
    'delivered',
    'tool result',
    'waiting',
    'cancel between rounds',
    'final drain',
    'error after delivery',
  ])('routes a mid-round shell only once on %s', async (exit) => {
    const id = 'worker';
    seedPaused('resumed', id, 'continue');
    const emitter = new AgentEventEmitter();
    const config = new Config({
      cwd: tempDir,
      targetDir: tempDir,
      debugMode: false,
      model: 'qwen3.8-flash',
      usageStatisticsEnabled: false,
      bareMode: true,
    });
    const tools = await config.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(tools);
    const scope = await AgentHeadless.create(
      'researcher',
      config,
      { systemPrompt: 'Test agent' },
      { model: 'qwen3.8-flash' },
      { max_turns: 4 },
      { tools: [] },
      emitter,
    );
    const {
      service,
      hookSystem,
      config: runtime,
      backgroundShellRegistry: shells,
    } = createService({
      subagent: scope,
    });
    const session = startShell(shells, id, ['parent']);
    const parent = vi.fn(() => true);
    if (exit === 'hook') shells.setAgentNotificationCallback('parent', parent);
    const send = vi
      .fn()
      .mockImplementationOnce(() =>
        exit === 'error'
          ? (async function* () {
              yield {
                type: StreamEventType.CHUNK,
                value: modelChunk([{ text: 'partial' }]),
              };
              throw new Error('failed after enqueue');
            })()
          : streamOf({
              type: StreamEventType.CHUNK,
              value:
                exit === 'hook' || exit === 'tool result'
                  ? {
                      functionCalls: [
                        { id: 'stop-call', name: 'read_file', args: {} },
                      ],
                    }
                  : modelChunk([{ text: 'done' }]),
            }),
      )
      .mockImplementationOnce(async function* () {
        yield {
          type: StreamEventType.CHUNK,
          value: modelChunk([{ text: 'read it' }]),
        };
        if (exit === 'error after delivery')
          throw new Error('the next request already opened');
      });
    vi.spyOn(scope.getCore(), 'createChat').mockResolvedValue({
      sendMessageStream: send,
      addHistory: vi.fn(),
      getHistory: () => [],
      getHistoryToolCallFingerprints: () => new Map(),
    } as unknown as LlmChat);
    vi.spyOn(scope.getCore(), 'prepareTools').mockResolvedValue([
      { name: 'read_file' },
    ]);
    let queued = false;
    const injected = vi.fn();
    emitter.on(AgentEventType.EXTERNAL_MESSAGE, injected);
    const complete = () => {
      if (queued) return;
      shells.complete('late', 0, 2000);
      queued = registry.get(id)?.pendingMessages?.length === 1;
      if (exit === 'hook') {
        registry.queueMessage(id, 'keep');
        registry.queueExternalInput(id, {
          kind: 'notification',
          text: 'monitor',
        });
      }
    };
    if (exit === 'final drain')
      hookSystem.fireSubagentStopEvent.mockImplementationOnce(complete);
    else if (exit === 'waiting') {
      vi.spyOn(
        runtime.getMonitorRegistry(),
        'hasRunningForOwner',
      ).mockImplementation(() => !queued);
      const wait = registry.waitForMessages.bind(registry);
      vi.spyOn(registry, 'waitForMessages').mockImplementationOnce(
        async (owner, signal) => {
          const pending = wait(owner, signal);
          shells.complete('late', 0, 2000);
          const inputs = await pending;
          queued = inputs.length === 1;
          return inputs;
        },
      );
    } else emitter.on(AgentEventType.ROUND_START, complete);
    const success =
      exit === 'delivered' ||
      exit === 'final drain' ||
      exit === 'waiting' ||
      exit === 'tool result';
    const received = success || exit === 'error after delivery';
    if (exit === 'cancel between rounds')
      emitter.on(AgentEventType.ROUND_END, () =>
        registry.get(id)?.abortController.abort(),
      );
    const scheduler = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockImplementation(async function (this: CoreToolScheduler, requests) {
        const [request] = Array.isArray(requests) ? requests : [requests];
        await (
          this as unknown as {
            onAllToolCallsComplete: (calls: ToolCall[]) => Promise<void>;
          }
        ).onAllToolCallsComplete([
          {
            status: 'success',
            request,
            response: {
              callId: request.callId,
              responseParts: [
                {
                  functionResponse: {
                    id: request.callId,
                    name: 'read_file',
                    response: { output: 'ok' },
                  },
                },
              ],
              resultDisplay: 'ok',
              ...(exit === 'hook' ? { hookStopReason: 'halt' } : {}),
            },
          } as unknown as ToolCall,
        ]);
      });
    try {
      await service.resumeBackgroundAgent(id, 'continue');
      await waitForStatus(
        id,
        success
          ? 'completed'
          : exit === 'cancel between rounds'
            ? 'cancelled'
            : 'failed',
      );
      expect(queued).toBe(true);
      if (exit === 'hook')
        expect(scope.getTerminateMode()).toBe(AgentTerminateMode.HOOK_STOPPED);
      expect(send).toHaveBeenCalledTimes(received ? 2 : 1);
      if (received)
        expect(JSON.stringify(send.mock.calls[1])).toContain(
          '<task-id>late</task-id>',
        );
      expect(parent).toHaveBeenCalledTimes(exit === 'hook' ? 1 : 0);
      expect(session).toHaveBeenCalledTimes(
        exit === 'error' || exit === 'cancel between rounds' ? 1 : 0,
      );
      expect(registry.get(id)?.pendingMessages).toEqual(
        exit === 'hook'
          ? ['keep', { kind: 'notification', text: 'monitor' }]
          : [],
      );
      expect(injected).toHaveBeenCalledTimes(received ? 1 : 0);
      if (received)
        expect(injected.mock.invocationCallOrder[0]).toBeGreaterThan(
          send.mock.invocationCallOrder[1],
        );
    } finally {
      scheduler.mockRestore();
      registry.disposeResidentAgent(id);
    }
    if (received) expect(session).not.toHaveBeenCalled();
  });

  it('recovers the full shell route when sidecars load child first', async () => {
    seedPaused('ordered', 'a-leaf', 'leaf', 'b-parent');
    seedPaused('ordered', 'b-parent', 'mid', 'c-root');
    seedPaused('ordered', 'c-root', 'root');
    registry.reset();
    const { service } = createService({ subagent: stubSubagent({}) });
    const loaded = await service.loadPausedBackgroundAgents('ordered');
    expect(loaded.map((t) => t.agentId)).toEqual([
      'a-leaf',
      'b-parent',
      'c-root',
    ]);
    expect(registry.getAncestorAgentIds('a-leaf')).toEqual([
      'b-parent',
      'c-root',
    ]);
  });

  it('falls back immediately when a completed resident still has its route', async () => {
    const id = 'resident';
    seedPaused('refusal', id, 'continue');
    const { service, backgroundShellRegistry: shells } = createService({
      subagent: stubSubagent({}),
    });
    const session = startShell(shells, id);
    await service.resumeBackgroundAgent(id, 'continue');
    await waitForStatus(id, 'completed');
    expect(shells.hasAgentNotificationCallback(id)).toBe(true);
    const queue = vi.spyOn(registry, 'queueExternalInput');
    shells.complete('late', 0, 2000);
    expect(queue).toHaveReturnedWith(false);
    expect(session).toHaveBeenCalledOnce();
    registry.disposeResidentAgent(id);
    expect(session).toHaveBeenCalledOnce();
  });

  it('declines an aborted resume even while the task still looks running', async () => {
    const id = 'abort-owner';
    seedPaused('aborted', id, 'continue');
    const subagent = stubSubagent({
      isReasoning: true,
      getTerminateMode: () => AgentTerminateMode.CANCELLED,
    });
    const { service, backgroundShellRegistry: shells } = createService({
      subagent,
    });
    const session = startShell(shells, id);
    const queue = vi.spyOn(registry, 'queueExternalInput');
    subagent.execute.mockImplementation(async () => {
      registry.get(id)!.abortController.abort();
      shells.complete('late', 0, 2000);
    });
    await service.resumeBackgroundAgent(id, 'continue');
    await waitForStatus(id, 'cancelled');
    expect(queue).not.toHaveBeenCalled();
    expect(session).toHaveBeenCalledOnce();
  });

  it('falls back to the session when a shell finishes during a failed resume stop hook', async () => {
    const agentId = 'resume-owner';
    seedPaused('resume-test', agentId, 'resume owner');
    const subagent = stubSubagent({
      getTerminateMode: () => AgentTerminateMode.MAX_TURNS,
    });
    const { service, config, hookSystem } = createService({ subagent });
    const shells = config.getBackgroundShellRegistry();
    const session = startShell(shells, agentId);
    hookSystem.fireSubagentStopEvent.mockImplementation(async () => {
      shells.complete('late', 0, 2000);
    });
    await service.resumeBackgroundAgent(agentId, 'continue');
    await waitForStatus(agentId, 'failed');
    expect(session).toHaveBeenCalledOnce();
    expect(registry.get(agentId)?.pendingMessages).toEqual([]);
  });

  it('rechecks the shell route when a stop hook continuation exhausts its budget', async () => {
    const id = 'continued-owner';
    seedPaused('continued-test', id, 'resume owner');
    let mode = AgentTerminateMode.GOAL;
    const subagent = stubSubagent({ getTerminateMode: () => mode });
    const { service, hookSystem, backgroundShellRegistry } = createService({
      subagent,
    });
    const probe = createShellStopProbe(backgroundShellRegistry);
    hookSystem.fireSubagentStopEvent
      .mockImplementationOnce(async () => {
        mode = AgentTerminateMode.MAX_TURNS;
        return new StopHookOutput({
          decision: 'block',
          reason: 'one more turn',
        });
      })
      .mockImplementationOnce(probe.onStop);
    await service.resumeBackgroundAgent(id, 'continue');
    await waitForStatus(id, 'failed');
    expect(subagent.execute).toHaveBeenCalledTimes(2);
    expect(probe.accepted).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('drains a shell accepted by a successful resumed turn before completion', async () => {
    const id = 'goal-owner';
    seedPaused('goal-test', id, 'resume owner');
    const executeExternalInputs = vi.fn().mockResolvedValue(undefined);
    const { service, hookSystem, backgroundShellRegistry } = createService({
      subagent: stubSubagent({ executeExternalInputs }),
    });
    const probe = createShellStopProbe(backgroundShellRegistry);
    hookSystem.fireSubagentStopEvent.mockImplementationOnce(probe.onStop);
    await service.resumeBackgroundAgent(id, 'continue');
    await waitForStatus(id, 'completed');
    expect(executeExternalInputs).toHaveBeenCalledExactlyOnceWith(
      [{ kind: 'notification', text: 'late' }],
      expect.any(AbortSignal),
      { resetStats: false },
    );
  });
});
