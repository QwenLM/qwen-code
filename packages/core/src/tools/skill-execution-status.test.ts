/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
} from '../core/coreToolScheduler.js';
import { SkillManager } from '../skills/skill-manager.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { SkillTool } from './skill.js';
import { ToolRegistry } from './tool-registry.js';

it.each([
  ['disabled', 'error', 'Skill "demo" is disabled.'],
  ['missing', 'error', 'Skill "demo" not found.'],
  ['exception', 'error', 'Failed to load skill "demo": broken'],
  ['delegated failure', 'error', 'command failed'],
  ['command', 'success', 'command failed'],
  ['query', 'success', 'No skills matched'],
  ['abort', 'cancelled', ''],
])('schedules skill %s as %s', async (scenario, status, body) => {
  const config = makeFakeConfig({
    approvalMode: ApprovalMode.YOLO,
    interactive: true,
    usageStatisticsEnabled: false,
  });
  const controller = new AbortController();
  const manager = new SkillManager(config);
  config.getSkillManager = () => manager;
  manager.listSkills = async () => [];
  manager.loadSkillForRuntime = async () => {
    if (scenario === 'exception') throw new Error('broken');
    return null;
  };
  if (scenario === 'disabled')
    config.getDisabledSkillNames = () => new Set(['demo']);
  config.setModelInvocableCommandsProvider(() => [
    { name: 'demo', description: 'Demo' },
  ]);
  config.setModelInvocableCommandsExecutor(async () => {
    if (scenario === 'abort') controller.abort();
    if (scenario === 'command') return 'command failed';
    if (scenario === 'delegated failure') return { error: 'command failed' };
    return null;
  });
  const tool = new SkillTool(config);
  await tool.refreshSkills({ throwOnError: true });
  const registry = new ToolRegistry(config);
  registry.registerTool(tool);
  config.getToolRegistry = () => registry;
  const complete = vi
    .fn<(calls: CompletedToolCall[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete: complete,
    onToolCallsUpdate: vi.fn(),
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
  if (body) {
    const response = call.response.responseParts[0].functionResponse?.response;
    expect(response?.[status === 'error' ? 'error' : 'output']).toContain(body);
  }
});
