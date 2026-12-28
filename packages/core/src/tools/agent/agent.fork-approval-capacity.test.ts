/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundTaskRegistry } from '../../agents/background-tasks.js';
import {
  AgentEventEmitter,
  AgentEventType,
} from '../../agents/runtime/agent-events.js';
import { AgentHeadless } from '../../agents/runtime/agent-headless.js';
import { AgentTerminateMode } from '../../agents/runtime/agent-types.js';
import type { Config } from '../../config/config.js';
import { SubagentManager } from '../../subagents/subagent-manager.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import {
  cleanupTmpDir,
  createTmpDir,
} from '../../test-utils/file-system-test-helpers.js';
import { partToString } from '../../utils/partUtils.js';
import { ToolRegistry } from '../tool-registry.js';
import { ToolNames } from '../tool-names.js';
import type { ToolResult } from '../tools.js';
import { AgentTool } from './agent.js';

const model = 'shared-test-model';
const modelCap = { maxConcurrentBackgroundAgentsByModel: { [model]: 1 } };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function stubAgent(
  execute: () => Promise<void>,
  emitter = new AgentEventEmitter(),
): AgentHeadless {
  return {
    execute,
    setExternalMessageProvider: vi.fn(),
    getCore: () => ({ getEventEmitter: () => emitter, modelConfig: { model } }),
    getExecutionSummary: () => ({ totalTokens: 0, outputTokens: 0 }),
    getFinalText: () => 'Done',
    getTerminateMode: () => AgentTerminateMode.GOAL,
  } as unknown as AgentHeadless;
}

describe('fork approvals and Agent capacity', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['global background', { maxConcurrentBackgroundAgents: 1 }, true],
    ['same-model background', modelCap, true],
    ['same-model foreground', modelCap, false],
  ] as const)(
    'releases a %s slot for a regular Agent when the terminal cannot answer a fork prompt',
    async (_, limits, runInBackground) => {
      const projectDir = await createTmpDir({});
      const config = makeFakeConfig({
        interactive: true,
        model,
        cwd: projectDir,
        targetDir: projectDir,
      });
      vi.spyOn(config.storage, 'getProjectDir').mockReturnValue(projectDir);
      config.getContentGeneratorConfig = () => ({ model });
      config.getLlmClient = () =>
        ({
          getChat: () => ({ getGenerationConfig: () => undefined }),
          getHistoryShallow: () => [],
          getHistoryForForkWindow: () => [],
          setTools: async () => {},
        }) as unknown as ReturnType<Config['getLlmClient']>;
      const toolRegistry = new ToolRegistry(config);
      config.getToolRegistry = () => toolRegistry;
      config.createToolRegistry = async function () {
        return new ToolRegistry(this);
      };
      const registry = new BackgroundTaskRegistry(limits);
      config.getBackgroundTaskRegistry = () => registry;

      const manager = new SubagentManager(config);
      config.getSubagentManager = () => manager;
      vi.spyOn(manager, 'loadSubagent').mockResolvedValue({
        name: 'helper',
        description: 'Helper agent',
        systemPrompt: 'Help with the task',
        level: 'project',
      });
      vi.spyOn(manager, 'createAgentHeadless').mockResolvedValue({
        subagent: stubAgent(async () => {}),
        dispose: async () => {},
      });

      const checkApproval = deferred();
      const finishMockWait = deferred();
      vi.spyOn(AgentHeadless, 'create').mockImplementation(async (...args) => {
        const [, forkConfig, , , , , emitter, , , , subagentId] = args;
        return stubAgent(async () => {
          await checkApproval.promise;
          if (forkConfig.getShouldAvoidPermissionPrompts()) return;
          emitter!.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
            subagentId: subagentId!,
            round: 1,
            callId: 'fake-approval',
            name: ToolNames.READ_FILE,
            args: {},
            description: 'Simulated approval',
            confirmationDetails: {
              type: 'info',
              title: 'Simulated approval',
              prompt: 'Preview',
            },
            respond: async () => {},
            timestamp: Date.now(),
          });
          await finishMockWait.promise;
        }, emitter);
      });

      const controller = new AbortController();
      const tool = new AgentTool(config);
      const build = (subagent_type: string, run_in_background?: boolean) =>
        tool.build({
          description: 'Simulated request',
          prompt: 'Continue',
          subagent_type,
          run_in_background,
        });
      const receiveResult = vi.fn<(result: ToolResult) => void>();
      let normalRun: Promise<void> | undefined;

      try {
        const launched = await build('fork').execute(controller.signal);
        expect(launched.error).toBeUndefined();
        const [fork] = registry.getAll();
        expect(fork).toMatchObject({ subagentType: 'fork', status: 'running' });

        normalRun = build('helper', runInBackground)
          .execute(controller.signal)
          .then(receiveResult);
        const queuedCount = () =>
          runInBackground
            ? registry.getQueuedCount()
            : registry.getForegroundQueuedCount();
        await vi.waitFor(() => expect(queuedCount()).toBe(1));
        expect(receiveResult).not.toHaveBeenCalled();

        checkApproval.resolve();

        await vi.waitFor(() => expect(receiveResult).toHaveBeenCalledTimes(1));
        const [result] = receiveResult.mock.calls[0];
        expect(result.error).toBeUndefined();
        expect(partToString(result.llmContent)).toContain(
          runInBackground ? 'Background agent launched successfully.' : 'Done',
        );
        expect(queuedCount()).toBe(0);
        expect(registry.get(fork.agentId)?.status).toBe('completed');
        expect(registry.getPendingApprovals(fork.agentId)).toEqual([]);
        await vi.waitFor(() =>
          expect(registry.getClaimedModelSlotCount(model)).toBe(0),
        );
      } finally {
        controller.abort();
        checkApproval.resolve();
        finishMockWait.resolve();
        await normalRun;
        registry.abortAll({ notify: false });
        registry.reset();
        await cleanupTmpDir(projectDir);
      }
    },
  );
});
