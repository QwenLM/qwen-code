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
import { AgentEventEmitter } from './runtime/agent-events.js';
import { userText } from '../test-utils/model-fixtures.js';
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

  function seedPaused(sessionId: string, agentId: string, description: string) {
    const metaPath = getAgentMetaPath(tempDir, sessionId, agentId);
    const outputFile = getAgentJsonlPath(tempDir, sessionId, agentId);
    const timestamp = new Date().toISOString();
    writeAgentMeta(metaPath, {
      agentId,
      agentType: 'researcher',
      description,
      parentSessionId: sessionId,
      parentAgentId: null,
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

  it('falls back to the session when a shell finishes during a failed resume stop hook', async () => {
    const agentId = 'resume-owner';
    seedPaused('resume-test', agentId, 'resume owner');
    const subagent = stubSubagent({
      getTerminateMode: () => AgentTerminateMode.MAX_TURNS,
    });
    const { service, config, hookSystem } = createService({ subagent });
    const shells = config.getBackgroundShellRegistry();
    const session = vi.fn();
    shells.setNotificationCallback(session);
    shells.register({
      shellId: 'late',
      ownerAgentId: agentId,
      command: 'echo ok',
      cwd: tempDir,
      outputPath: path.join(tempDir, 'late.output'),
      status: 'running',
      startTime: 1000,
      abortController: new AbortController(),
    });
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
