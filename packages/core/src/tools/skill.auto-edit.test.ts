/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { SkillManager } from '../skills/skill-manager.js';
import type { SkillConfig } from '../skills/types.js';
import { partToString } from '../utils/partUtils.js';
import { SkillTool } from './skill.js';

const text: SkillConfig = {
  name: 'helper',
  description: 'Helps with the task',
  level: 'user',
  filePath: '/home/user/.qwen/skills/helper/SKILL.md',
  body: 'Do the task.',
};
const allowedTools = ['Bash(git *)', 'Edit'];
const hooks = { PreToolUse: [] };

describe('the confirmation of a skill load in an interactive session', () => {
  const confirm = async (skill: SkillConfig | null, trusted = true) => {
    const loadSkillForRuntime = vi
      .fn<SkillManager['loadSkillForRuntime']>()
      .mockResolvedValue(skill);
    const addSessionAllowRule = vi.fn();
    const skillManager = {
      addChangeListener: () => () => {},
      getCachedSkills: () => [text],
      getParseErrors: () => new Map(),
      hasDiscoveryErrors: () => false,
      hasDiscoveryReadErrors: () => false,
      isSkillActive: () => true,
      listSkills: async () => [text],
      loadSkillForRuntime,
    };
    const config = {
      getSkillManager: () => skillManager,
      getProjectRoot: () => '/test/project',
      getSessionId: () => 'session',
      getUsageStatisticsEnabled: () => false,
      getDisabledSkillNames: () => new Set<string>(),
      getExperimentalZedIntegration: () => false,
      getHookSystem: () => undefined,
      getLlmClient: () => undefined,
      getModelInvocableCommandsExecutor: () => null,
      getModelInvocableCommandsProvider: () => null,
      getPermissionManager: () => ({ addSessionAllowRule }),
      isExplicitlyTrustedFolder: () => trusted,
      isInteractive: () => true,
      isSkillEnabled: () => true,
    } as unknown as Config;
    const tool = new SkillTool(config);
    await tool.refreshSkills();
    const invocation = tool.build({ skill: 'helper' });
    expect(await invocation.getDefaultPermission()).toBe('ask');
    const signal = new AbortController().signal;
    const details = await invocation.getConfirmationDetails(signal);
    return { addSessionAllowRule, details, invocation, loadSkillForRuntime };
  };

  it.each<[string, Partial<SkillConfig>]>([
    ['allows `Bash(git *)`, `Edit` for this session', { allowedTools }],
    ['runs hooks', { hooks }],
    [
      'runs hooks and allows `Bash(git *)`, `Edit` for this session',
      { allowedTools, hooks, level: 'project' },
    ],
  ])('says that it %s', async (effects, extra) => {
    expect((await confirm({ ...text, ...extra })).details).toMatchObject({
      type: 'info',
      prompt: `Use skill: "helper"\n\nThis skill ${effects}.`,
      autoEditAsks: true,
    });
  });

  it.each<[string, SkillConfig | null, boolean]>([
    ['a text-only skill', { ...text, allowedTools: [], hooks: {} }, true],
    ['a bundled skill', { ...text, level: 'bundled', allowedTools }, true],
    [
      'a project skill whose folder is not trusted',
      { ...text, level: 'project', allowedTools, hooks },
      false,
    ],
    ['a command or a prompt', null, true],
  ])('is unchanged for %s', async (_name, skill, trusted) => {
    const { details } = await confirm(skill, trusted);
    expect(details).toMatchObject({ prompt: 'Use skill: "helper"' });
    expect(details).not.toHaveProperty('autoEditAsks');
  });

  it('loads the skill it confirmed, not a later one', async () => {
    const { addSessionAllowRule, invocation, loadSkillForRuntime } =
      await confirm(text);
    loadSkillForRuntime.mockResolvedValue({ ...text, allowedTools });
    const result = await invocation.execute(new AbortController().signal);
    expect(partToString(result.llmContent)).toContain('Do the task.');
    expect(addSessionAllowRule).not.toHaveBeenCalled();
  });
});
