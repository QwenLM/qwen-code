/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { SkillManager } from '../skills/skill-manager.js';
import type { SkillConfig } from '../skills/types.js';
import { partToString } from '../utils/partUtils.js';
import { logSkillLaunch, recordSkillInvocation } from '../telemetry/index.js';
import { SkillTool } from './skill.js';

vi.mock('../telemetry/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/index.js')>()),
  logSkillLaunch: vi.fn(),
  recordSkillInvocation: vi.fn(),
}));

const text: SkillConfig = {
  name: 'helper',
  description: 'Helps with the task',
  level: 'user',
  filePath: '/home/user/.qwen/skills/helper/SKILL.md',
  body: 'Do the task.',
};
const allowedTools = ['Bash(git *)', 'Edit'];
const hooks = { PreToolUse: [] };
const otherHooks = { Stop: [] };

describe('the confirmation of a skill load in an interactive session', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const confirm = async (
    skill: SkillConfig | null,
    overrides: Partial<Config> = {},
  ) => {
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
      getHookSystem: () => ({ getSessionHooksManager: () => ({}) }),
      getLlmClient: () => undefined,
      getModelInvocableCommandsExecutor: () => null,
      getModelInvocableCommandsProvider: () => null,
      getPermissionManager: () => ({ addSessionAllowRule }),
      isExplicitlyTrustedFolder: () => true,
      isInteractive: () => true,
      isSkillEnabled: () => true,
      isWorkspaceAgentSession: () => false,
      ...overrides,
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
    ['allows Bash(git *), Edit for this session', { allowedTools }],
    ['runs hooks', { hooks }],
    [
      'runs hooks and allows Bash(git *), Edit for this session',
      { allowedTools, hooks, level: 'project' },
    ],
  ])('says that it %s', async (effects, extra) => {
    expect((await confirm({ ...text, ...extra })).details).toMatchObject({
      type: 'info',
      prompt: `Use skill: "helper"\n\nThis skill ${effects}.`,
      autoEditAsks: true,
      renderPromptAsPlainText: true,
    });
  });

  it('names only what takes effect', async () => {
    const { details } = await confirm(
      { ...text, allowedTools, hooks },
      { getHookSystem: () => undefined },
    );
    expect(details).toMatchObject({
      prompt:
        'Use skill: "helper"\n\nThis skill allows Bash(git *), Edit for this session.',
    });
  });

  it.each<[string, SkillConfig | null, Partial<Config>?]>([
    ['a text-only skill', { ...text, allowedTools: [], hooks: {} }],
    ['a bundled skill', { ...text, level: 'bundled', allowedTools }],
    [
      'a project skill whose folder is not trusted',
      { ...text, level: 'project', allowedTools, hooks },
      { isExplicitlyTrustedFolder: () => false },
    ],
    [
      'a skill with hooks in a session without hooks',
      { ...text, hooks },
      { getHookSystem: () => undefined },
    ],
    [
      'a workspace agent',
      { ...text, allowedTools, hooks },
      { isWorkspaceAgentSession: () => true },
    ],
    ['a command or a prompt', null],
  ])('is unchanged for %s', async (_name, skill, overrides) => {
    const { details } = await confirm(skill, overrides);
    expect(details).toMatchObject({ prompt: 'Use skill: "helper"' });
    expect(details).not.toHaveProperty('autoEditAsks');
  });

  it.each<[string, Partial<SkillConfig>]>([
    ['text-only', {}],
    ['confirmed', { allowedTools }],
  ])('loads the current text of a %s skill', async (_name, extra) => {
    const skill = { ...text, ...extra };
    const { invocation, loadSkillForRuntime } = await confirm(skill);
    loadSkillForRuntime.mockResolvedValue({ ...skill, body: 'New text.' });
    const result = await invocation.execute(new AbortController().signal);
    expect(partToString(result.llmContent)).toContain('New text.');
  });

  it.each<[string, SkillConfig | null, Partial<SkillConfig>]>([
    ['gets rules', text, { allowedTools }],
    ['gets hooks', text, { hooks }],
    ['gets more rules', { ...text, allowedTools: ['Edit'] }, { allowedTools }],
    ['gets other hooks', { ...text, hooks }, { hooks: otherHooks }],
    ['appears', null, { allowedTools }],
  ])(
    'does not load a skill that %s after the confirmation',
    async (_name, skill, extra) => {
      const { addSessionAllowRule, invocation, loadSkillForRuntime } =
        await confirm(skill);
      loadSkillForRuntime.mockResolvedValue({ ...text, ...extra });
      const result = await invocation.execute(new AbortController().signal);
      expect(partToString(result.llmContent)).toContain('was not loaded');
      expect(addSessionAllowRule).not.toHaveBeenCalled();
      expect(logSkillLaunch).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ skill_name: 'helper', success: false }),
      );
      expect(recordSkillInvocation).toHaveBeenCalledWith(expect.anything(), {
        skillName: 'helper',
        success: false,
      });
    },
  );
});
