/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import {
  MessageBusType,
  type HookExecutionRequest,
  type HookExecutionResponse,
} from '../confirmation-bus/types.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
  type ToolCall,
} from '../core/coreToolScheduler.js';
import { SkillManager } from '../skills/skill-manager.js';
import type { SkillConfig } from '../skills/types.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { SkillTool } from './skill.js';
import { ToolConfirmationOutcome } from './tools.js';
import { ToolRegistry } from './tool-registry.js';

type Scenario =
  | 'disabled-final'
  | 'disabled-delegated-error'
  | 'hidden-delegated-error'
  | 'hidden-not-found'
  | 'stale-effects'
  | 'missing'
  | 'exception'
  | 'delegated-error'
  | 'command'
  | 'query'
  | 'abort';

const DISABLED =
  'Skill "demo" is disabled. Re-enable it via /skills or remove it from skills.disabled.';
const STALE =
  'Skill "demo" was not loaded: its hooks or allowedTools now apply differently than when this call was checked. Call it again to use the current version.';
const QUERY_MISS = 'No skills matched the query "select:absent".';

const CASES: Array<{
  scenario: Scenario;
  status: 'success' | 'error' | 'cancelled';
  body?: string;
  display?: string;
  hook: 'PostToolUse' | 'PostToolUseFailure';
  interrupt?: boolean;
}> = [
  {
    scenario: 'disabled-final',
    status: 'error',
    body: DISABLED,
    display: DISABLED,
    hook: 'PostToolUseFailure',
  },
  {
    scenario: 'disabled-delegated-error',
    status: 'error',
    body: 'command denied',
    display: 'command denied',
    hook: 'PostToolUseFailure',
  },
  {
    scenario: 'hidden-delegated-error',
    status: 'error',
    body: 'hidden command denied',
    display: 'hidden command denied',
    hook: 'PostToolUseFailure',
  },
  {
    scenario: 'hidden-not-found',
    status: 'error',
    body: 'Skill "demo" not found.',
    display: 'Skill "demo" not found.',
    hook: 'PostToolUseFailure',
  },
  {
    scenario: 'stale-effects',
    status: 'error',
    body: STALE,
    display: STALE,
    hook: 'PostToolUseFailure',
  },
  {
    scenario: 'missing',
    status: 'error',
    body: 'Skill "demo" not found.',
    display: 'Skill "demo" not found.',
    hook: 'PostToolUseFailure',
  },
  {
    scenario: 'exception',
    status: 'error',
    body: 'Failed to load skill "demo": broken',
    display: 'Failed to load skill "demo": broken',
    hook: 'PostToolUseFailure',
  },
  {
    scenario: 'delegated-error',
    status: 'error',
    body: 'command failed',
    display: 'command failed',
    hook: 'PostToolUseFailure',
  },
  {
    scenario: 'command',
    status: 'success',
    body: 'command failed',
    display: 'Executed command: demo',
    hook: 'PostToolUse',
  },
  {
    scenario: 'query',
    status: 'success',
    body: QUERY_MISS,
    display: QUERY_MISS,
    hook: 'PostToolUse',
  },
  {
    scenario: 'abort',
    status: 'cancelled',
    hook: 'PostToolUseFailure',
    interrupt: true,
  },
];

it.each(CASES)(
  'schedules skill $scenario as $status with $hook',
  async ({ scenario, status, body, display, hook, interrupt }) => {
    const controller = new AbortController();
    const config = makeFakeConfig({
      approvalMode:
        scenario === 'stale-effects' ? ApprovalMode.DEFAULT : ApprovalMode.YOLO,
      interactive: true,
      usageStatisticsEnabled: false,
    });
    const manager = new SkillManager(config);
    config.getSkillManager = () => manager;

    const hidden =
      scenario === 'hidden-delegated-error' || scenario === 'hidden-not-found';
    const skill: SkillConfig = {
      name: 'demo',
      description: 'Demo skill',
      level: 'project',
      filePath: '/project/.qwen/skills/demo/SKILL.md',
      body: 'DEMO BODY',
      ...(scenario === 'stale-effects' && { allowedTools: ['Read'] }),
      ...(hidden && { disableModelInvocation: true }),
    };
    const listed = hidden || scenario === 'stale-effects';
    manager.listSkills = async () => (listed ? [skill] : []);
    manager.getCachedSkills = () => (listed ? [skill] : []);
    manager.loadSkillForRuntime = async () => {
      if (scenario === 'exception') throw new Error('broken');
      if (scenario === 'stale-effects') return skill;
      if (hidden) return skill;
      return null;
    };
    if (
      scenario === 'disabled-final' ||
      scenario === 'disabled-delegated-error'
    ) {
      config.getDisabledSkillNames = () => new Set(['demo']);
    }

    let trusted = true;
    if (scenario === 'stale-effects') {
      config.isExplicitlyTrustedFolder = () => trusted;
      config.isWorkspaceAgentSession = () => false;
    }

    if (scenario !== 'stale-effects') {
      config.setModelInvocableCommandsProvider(() => [
        { name: 'demo', description: 'Demo command' },
      ]);
      config.setModelInvocableCommandsExecutor(async () => {
        if (scenario === 'abort') {
          controller.abort();
          return null;
        }
        if (scenario === 'disabled-delegated-error') {
          return { error: 'command denied' };
        }
        if (scenario === 'hidden-delegated-error') {
          return { error: 'hidden command denied' };
        }
        if (scenario === 'delegated-error') return { error: 'command failed' };
        if (scenario === 'command') return 'command failed';
        return null;
      });
    }

    const seenHooks: Array<{
      eventName: string;
      input: Record<string, unknown>;
    }> = [];
    const hookBus = {
      request: vi.fn(
        async (
          request: HookExecutionRequest,
        ): Promise<HookExecutionResponse> => {
          seenHooks.push({
            eventName: request.eventName,
            input: request.input,
          });
          return {
            type: MessageBusType.HOOK_EXECUTION_RESPONSE,
            correlationId: 'hook',
            success: true,
            output:
              request.eventName === 'PostToolUse'
                ? {
                    hookSpecificOutput: { hookEventName: 'PostToolUse' },
                  }
                : {},
          };
        },
      ),
    };
    config.getMessageBus = () =>
      hookBus as unknown as ReturnType<Config['getMessageBus']>;
    config.getDisableAllHooks = () => false;

    const tool = new SkillTool(config);
    await tool.refreshSkills({ throwOnError: true });
    const registry = new ToolRegistry(config);
    registry.registerTool(tool);
    config.getToolRegistry = () => registry;

    const complete = vi
      .fn<(calls: CompletedToolCall[]) => Promise<void>>()
      .mockResolvedValue(undefined);
    let confirmed = false;
    const onToolCallsUpdate = vi.fn<(calls: ToolCall[]) => void>((calls) => {
      if (scenario !== 'stale-effects' || confirmed) return;
      const waiting = calls.find((call) => call.status === 'awaiting_approval');
      if (!waiting || waiting.status !== 'awaiting_approval') return;
      confirmed = true;
      trusted = false;
      void waiting.confirmationDetails.onConfirm(
        ToolConfirmationOutcome.ProceedOnce,
      );
    });
    const scheduler = new CoreToolScheduler({
      config,
      onAllToolCallsComplete: complete,
      onToolCallsUpdate,
      getPreferredEditor: () => 'vscode',
      onEditorClose: vi.fn(),
    });
    await scheduler.schedule(
      {
        callId: 'call',
        name: tool.name,
        args:
          scenario === 'query' ? { query: 'select:absent' } : { skill: 'demo' },
        isClientInitiated: false,
        prompt_id: 'prompt',
      },
      controller.signal,
    );
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    const [call] = complete.mock.calls[0][0];
    expect(call.status).toBe(status);
    expect(call.response.skillActivation).toEqual(
      status === 'success' ? { kind: scenario } : undefined,
    );
    expect(JSON.stringify(call.response.responseParts)).not.toContain(
      'skillActivation',
    );
    const payload = call.response.responseParts[0].functionResponse?.response;
    if (body !== undefined) {
      expect(payload).toEqual({
        [status === 'error' ? 'error' : 'output']: body,
      });
      expect(call.response.resultDisplay).toBe(display);
    }

    const postHooks = seenHooks.filter((entry) =>
      entry.eventName.startsWith('PostToolUse'),
    );
    expect(postHooks.map((entry) => entry.eventName)).toEqual([hook]);
    if (hook === 'PostToolUseFailure') {
      expect(postHooks[0]?.input['is_interrupt']).toBe(interrupt ?? false);
    } else {
      expect(postHooks[0]?.input).not.toHaveProperty('is_interrupt');
    }
    if (status === 'error') {
      expect(postHooks[0]?.input['error']).toBe(body);
    }
    tool.dispose();
  },
);
