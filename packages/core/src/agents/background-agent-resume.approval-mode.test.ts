/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import {
  BackgroundTaskRegistry,
  type AgentTaskRegistration,
} from './background-tasks.js';
import { BackgroundAgentResumeService } from './background-agent-resume.js';
import {
  getAgentJsonlPath,
  getAgentMetaPath,
  writeAgentMeta,
} from './agent-transcript.js';
import { AgentTerminateMode } from './runtime/agent-types.js';
import { AgentEventEmitter } from './runtime/agent-events.js';
import { userText } from '../test-utils/model-fixtures.js';

type ExecuteContext = { get: (key: string) => unknown };

const T0 = '2026-04-20T00:00:00.000Z';
const rec = (
  uuid: string,
  parentUuid: string | null,
  sessionId: string,
  timestamp: string,
  type: string,
  fields: object,
) => ({ uuid, parentUuid, sessionId, timestamp, type, ...fields });

const userRec = (sessionId: string, text: string) =>
  rec('u1', null, sessionId, T0, 'user', { message: userText(text) });

function writeJsonl(file: string, ...records: object[]) {
  fs.writeFileSync(
    file,
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'utf8',
  );
}

function stubSubagent<T extends object = object>(overrides = {} as T) {
  const base = {
    execute: vi.fn(async (_context: ExecuteContext) => undefined),
    setExternalMessageProvider: vi.fn(),
    getCore: () => ({ getEventEmitter: () => new AgentEventEmitter() }),
    getExecutionSummary: () => ({
      totalTokens: 0,
      outputTokens: 0,
      totalDurationMs: 0,
    }),
    getTerminateMode: () => AgentTerminateMode.GOAL,
    getFinalText: () => 'done',
  };
  return { ...base, ...overrides } as Omit<typeof base, keyof T> & T;
}

function gatedExecute() {
  let release: (() => void) | undefined;
  const execute = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  return { execute, release: () => release?.() };
}

describe('BackgroundAgentResumeService AUTO lease', () => {
  let tempDir: string;
  let registry: BackgroundTaskRegistry;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-agent-resume-am-'));
    registry = new BackgroundTaskRegistry();
  });

  afterEach(() => {
    fs.rmSync(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });

  function createService(subagent: object) {
    const subagentManager = {
      loadSubagent: vi.fn(async (name: string) =>
        name === 'researcher'
          ? {
              name: 'researcher',
              color: 'cyan',
              model: undefined as string | undefined,
              approvalMode: undefined as string | undefined,
            }
          : null,
      ),
      createAgentHeadless: vi.fn(),
    };
    const dispose = vi.fn().mockResolvedValue(undefined);
    subagentManager.createAgentHeadless.mockResolvedValue({
      subagent,
      dispose,
    });
    const stubToolRegistry = {
      copyDiscoveredToolsFrom: vi.fn(),
      registerFactory: vi.fn(),
      getAllTools: vi.fn().mockReturnValue([]),
      getAllToolNames: vi.fn().mockReturnValue([]),
      getTool: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      warmAll: vi.fn().mockResolvedValue(undefined),
      getDeferredToolSummary: vi.fn().mockReturnValue([]),
      isDeferredToolRevealed: vi.fn().mockReturnValue(false),
      getMcpServerInstructions: vi.fn().mockReturnValue(new Map()),
      getFunctionDeclarationsFiltered: vi.fn().mockReturnValue([]),
    };
    const permissionManager = {
      stripDangerousRulesForAutoMode: vi.fn(),
      restoreDangerousRules: vi.fn(),
    };
    const config = {
      storage: { getProjectDir: () => tempDir },
      getBackgroundTaskRegistry: () => registry,
      getAgentExecutionBackend: () => undefined,
      getMonitorRegistry: () => ({
        setAgentNotificationCallback: vi.fn(),
        setAgentLifecycleCallback: vi.fn(),
        cancelRunningForOwner: vi.fn(),
      }),
      getSubagentManager: () => subagentManager,
      getHookSystem: () => ({
        fireSubagentStartEvent: vi.fn().mockResolvedValue(undefined),
        fireSubagentStopEvent: vi.fn().mockResolvedValue(undefined),
      }),
      getStopHookBlockingCap: () => 8,
      getApprovalMode: () => 'default',
      getToolMode: () => undefined,
      getModel: () => 'parent-model',
      getBareMode: () => false,
      getSandbox: () => undefined,
      getScreenReader: () => false,
      getMaxSessionTurns: () => -1,
      getMaxToolCalls: () => -1,
      isTrustedFolder: () => true,
      isInteractive: () => false,
      getExperimentalZedIntegration: () => true,
      getSessionId: () => 'session-1',
      getProjectRoot: () => tempDir,
      getCliVersion: () => 'test-version',
      getLlmClient: () => undefined,
      getSkillManager: () => undefined,
      getDisabledSkillNames: () => new Set<string>(),
      isSkillEnabled: () => true,
      getModelInvocableCommandsProvider: () => undefined,
      getSkipStartupContext: () => true,
      getTranscriptPath: () => path.join(tempDir, 'session.jsonl'),
      getToolRegistry: () => stubToolRegistry,
      createToolRegistry: vi.fn().mockResolvedValue(stubToolRegistry),
      getPermissionManager: () => permissionManager,
      getMaxToolCallsPerTurn: () => Number.POSITIVE_INFINITY,
      getToolOutputBatchBudget: () => Number.POSITIVE_INFINITY,
      getToolResultBytesWritten: () => 0,
      getDebugLogger: () => ({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as Config;
    return {
      service: new BackgroundAgentResumeService(config),
      permissionManager,
    };
  }

  it('re-acquires the AUTO rule strip on each resumed turn under a non-auto parent', async () => {
    const agentId = 'agent-auto-lease';
    const sessionId = 'session-auto-lease';
    const metaPath = getAgentMetaPath(tempDir, sessionId, agentId);
    const outputFile = getAgentJsonlPath(tempDir, sessionId, agentId);
    writeAgentMeta(metaPath, {
      agentId,
      agentType: 'researcher',
      description: 'Resume AUTO lease',
      parentSessionId: sessionId,
      parentAgentId: null,
      createdAt: T0,
      status: 'running',
      subagentName: 'researcher',
      resolvedApprovalMode: 'auto',
    });
    writeJsonl(outputFile, userRec(sessionId, 'Resume AUTO lease'));
    registry.register({
      agentId,
      description: 'Resume AUTO lease',
      subagentType: 'researcher',
      isBackgrounded: true,
      status: 'paused',
      startTime: Date.now(),
      abortController: new AbortController(),
      prompt: 'Resume AUTO lease',
      metaPath,
      outputFile,
    } as AgentTaskRegistration);

    const gate = gatedExecute();
    const { service, permissionManager } = createService(
      stubSubagent({ execute: gate.execute }),
    );
    const strip = permissionManager.stripDangerousRulesForAutoMode;
    const restore = permissionManager.restoreDangerousRules;

    const resumed = await service.resumeBackgroundAgent(agentId, 'continue');
    expect(resumed).toBeDefined();
    expect(strip).toHaveBeenCalledTimes(1);
    const owner = strip.mock.calls[0]![0];
    expect(owner).toBeDefined();
    gate.release();
    await vi.waitFor(() => {
      expect(registry.get(agentId)?.status).toBe('completed');
    });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith(owner);

    expect(registry.continueResidentAgent(agentId, 'Continue')).toBe(
      'continued',
    );
    await vi.waitFor(() => expect(strip).toHaveBeenCalledTimes(2));
    expect(restore).toHaveBeenCalledTimes(1);
    gate.release();
    await vi.waitFor(() => {
      expect(registry.get(agentId)?.status).toBe('completed');
    });
    expect(strip).toHaveBeenCalledTimes(2);
    expect(restore).toHaveBeenCalledTimes(2);
    expect(restore).toHaveBeenLastCalledWith(owner);
  });
});
