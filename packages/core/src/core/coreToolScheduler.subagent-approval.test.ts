/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  MockTool,
  MOCK_TOOL_GET_DEFAULT_PERMISSION,
} from '../test-utils/mock-tool.js';
import { runInForkContext } from '../tools/agent/fork-subagent.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { CoreToolScheduler } from './coreToolScheduler.js';
import type { CompletedToolCall, ToolCall } from './coreToolScheduler.js';

it.each(['background agent', 'teammate', 'detached fork'] as const)(
  'declines a %s approval when the client cannot answer it',
  async (kind) => {
    const agentId = 'observer';
    const abortController = new AbortController();
    const config = makeFakeConfig({
      approvalMode: ApprovalMode.AUTO_EDIT,
      interactive: true,
      disableAllHooks: true,
      usageStatisticsEnabled: false,
    });
    config.canPromptForSubagentApproval = () => false;
    if (kind === 'background agent') {
      config.getBackgroundTaskRegistry().register({
        agentId,
        description: 'Background agent',
        status: 'running',
        isBackgrounded: true,
        startTime: Date.now(),
        outputFile: '/unused.jsonl',
        abortController,
      });
    }

    const execute = vi.fn();
    const registry = new ToolRegistry(config);
    registry.registerTool(
      new MockTool({
        name: ToolNames.SKILL,
        execute,
        getDefaultPermission: MOCK_TOOL_GET_DEFAULT_PERMISSION,
        getConfirmationDetails: async () => ({
          type: 'info',
          title: 'Load Skill',
          prompt: 'Load Skill',
          autoEditAsks: true,
          onConfirm: vi.fn(),
        }),
      }),
    );
    config.getToolRegistry = () => registry;
    const onAllToolCallsComplete = vi
      .fn<(calls: CompletedToolCall[]) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onToolCallsUpdate = vi.fn<(calls: ToolCall[]) => void>();
    const scheduler = new CoreToolScheduler({
      config,
      getPreferredEditor: () => undefined,
      onEditorClose: vi.fn(),
      onAllToolCallsComplete,
      onToolCallsUpdate,
    });
    const schedule = () =>
      runWithAgentContext(agentId, () =>
        scheduler.schedule(
          {
            callId: 'skill-call',
            name: ToolNames.SKILL,
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt',
          },
          abortController.signal,
        ),
      );
    try {
      if (kind === 'teammate') {
        await runWithTeammateIdentity(
          {
            agentId,
            agentName: 'observer',
            teamName: 'team',
            isTeamLead: false,
          },
          schedule,
        );
      } else if (kind === 'detached fork') {
        await runInForkContext(schedule);
      } else {
        await schedule();
      }
      await vi.waitFor(() =>
        expect(onAllToolCallsComplete).toHaveBeenCalledOnce(),
      );
      const [completed] = onAllToolCallsComplete.mock.calls[0][0];
      expect(completed.status).toBe('error');
      expect(completed.response.errorType).toBe(ToolErrorType.EXECUTION_DENIED);
      expect(completed.response.error?.message).toContain(
        'the client cannot answer approval requests from this subagent.',
      );
      expect(
        onToolCallsUpdate.mock.calls.flatMap(([calls]) =>
          calls.map(({ status }) => status),
        ),
      ).not.toContain('awaiting_approval');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      abortController.abort();
    }
  },
);
