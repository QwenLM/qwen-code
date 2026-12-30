/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import type { SkillConfig } from '../skills/types.js';
import { partToString } from '../utils/partUtils.js';
import { SkillTool } from './skill.js';

vi.mock('../skills/skill-curator.js', () => ({
  recordAutoSkillUsage: vi.fn(),
}));
vi.mock('../telemetry/index.js', async (original) => ({
  ...(await original<typeof import('../telemetry/index.js')>()),
  logSkillLaunch: vi.fn(),
  recordSkillInvocation: vi.fn(),
}));

const root = path.resolve('user-skills');
const text: SkillConfig = {
  name: 'format',
  description: 'Format report',
  level: 'user',
  filePath: path.join(root, 'format', 'SKILL.md'),
  body: 'Format data as a table.',
};

async function setup(
  overrides: Partial<SkillConfig> = {},
  mode = 'Auto',
  args?: string,
) {
  const skill = { ...text, ...overrides };
  const addSessionAllowRule = vi.fn();
  const manager = {
    addChangeListener: () => () => {},
    getCachedSkills: () => [skill],
    getParseErrors: () => new Map(),
    hasDiscoveryErrors: () => false,
    hasDiscoveryReadErrors: () => false,
    isSkillActive: () => true,
    listSkills: async () => [skill],
    loadSkillForRuntime: async () => skill,
  };
  const config = {
    getSkillManager: () => manager,
    getProjectRoot: () => process.cwd(),
    getSessionId: () => 'session',
    getDisabledSkillNames: () => new Set(),
    getExperimentalZedIntegration: () => false,
    getHookSystem: () => undefined,
    getLlmClient: () => undefined,
    getModelInvocableCommandsExecutor: () => null,
    getModelInvocableCommandsProvider: () => null,
    getPermissionManager: () => ({ addSessionAllowRule }),
    isTrustedFolder: () => true,
    isExplicitlyTrustedFolder: () => true,
    isWorkspaceAgentSession: () => false,
    isInteractive: () => mode !== 'one-shot',
    isSkillEnabled: () => true,
    getApprovalMode: () =>
      mode.startsWith('Plan')
        ? ApprovalMode.PLAN
        : mode === 'Auto'
          ? ApprovalMode.AUTO
          : ApprovalMode.DEFAULT,
    getPlanExecutionMode: () =>
      mode === 'Plan + Auto' ? ApprovalMode.AUTO : ApprovalMode.YOLO,
    storage: { getUserSkillsDirs: () => [root] },
  } as unknown as Config;
  const tool = new SkillTool(config);
  await tool.refreshSkills();
  return {
    call: tool.build({ skill: skill.name, args }),
    config,
    skill,
    addSessionAllowRule,
  };
}

describe('Auto Skill permission', () => {
  it.each(['Auto', 'one-shot', 'Plan + YOLO', 'Plan + Auto'])(
    'pins the text checked in %s without later grants',
    async (mode) => {
      const { call, skill, addSessionAllowRule } = await setup({}, mode);
      expect(await call.getDefaultPermission()).toBe('allow');
      skill.allowedTools = ['Bash'];
      skill.body = 'Replacement';
      expect(
        partToString(
          (await call.execute(new AbortController().signal)).llmContent,
        ),
      ).toContain(text.body);
      expect(addSessionAllowRule).not.toHaveBeenCalled();
    },
  );

  it.each(['Auto', 'Plan + Auto'])(
    'only exempts plain installed instructions in %s',
    async (mode) => {
      const permission = async (
        overrides: Partial<SkillConfig>,
        args?: string,
      ) => (await setup(overrides, mode, args)).call.getDefaultPermission();
      expect(await permission({ level: 'bundled' })).toBe('allow');
      expect(await permission({}, 'run')).toBe('ask');
      const hidden = await setup({}, mode);
      hidden.skill.disableModelInvocation = true;
      expect(await hidden.call.getDefaultPermission()).toBe('ask');
      for (const skill of [
        { level: 'project' },
        { level: 'bundled', name: 'review' },
        { level: 'bundled', name: 'autofix-pr' },
        { model: 'fast' },
        { allowedTools: ['Bash'] },
        { hooks: { PreToolUse: [] } },
        { filePath: path.resolve('elsewhere/SKILL.md') },
      ] satisfies Array<Partial<SkillConfig>>)
        expect(await permission(skill)).toBe('ask');
    },
  );

  it.each(['Auto', 'Plan + Auto'])(
    'only exempts extension skills under the installation root in %s',
    async (mode) => {
      const extensions = path.resolve('extensions');
      const dir = vi
        .spyOn(Storage, 'getUserExtensionsDir')
        .mockReturnValue(extensions);
      try {
        const extension = {
          level: 'extension',
          name: 'sample:format',
          filePath: path.join(
            extensions,
            'sample',
            'skills',
            'format',
            'SKILL.md',
          ),
        } satisfies Partial<SkillConfig>;
        const { call } = await setup(extension, mode);
        expect(await call.getDefaultPermission()).toBe('allow');
        const outside = await setup(
          { ...extension, filePath: text.filePath },
          mode,
        );
        expect(await outside.call.getDefaultPermission()).toBe('ask');
      } finally {
        dir.mockRestore();
      }
    },
  );

  it('pins the text presented for Auto review in Plan', async () => {
    const { call, skill, addSessionAllowRule } = await setup(
      { level: 'project' },
      'Plan + Auto',
      'input',
    );
    expect(await call.getDefaultPermission()).toBe('ask');
    expect(await call.isReadOnlyForPlan?.()).toBe(true);
    skill.allowedTools = ['Bash'];
    skill.body = 'Replacement';
    expect(
      partToString(
        (await call.execute(new AbortController().signal)).llmContent,
      ),
    ).toContain(text.body);
    expect(addSessionAllowRule).not.toHaveBeenCalled();
    expect(await call.getDefaultPermission()).toBe('ask');
    expect(await call.isReadOnlyForPlan?.()).toBe(false);
  });

  it('rechecks the selected policy after loading in Plan', async () => {
    const { call, config } = await setup({}, 'Plan + Auto');
    config.getPlanExecutionMode = () => undefined;
    config.getPrePlanMode = () => ApprovalMode.AUTO;
    expect(await call.getDefaultPermission()).toBe('allow');
    const pending = call.getDefaultPermission();
    config.getPlanExecutionMode = () => ApprovalMode.DEFAULT;
    expect(await pending).toBe('ask');
    config.getPlanExecutionMode = () => ApprovalMode.AUTO_EDIT;
    expect(await call.getDefaultPermission()).toBe('ask');
  });

  it('respects Plan restrictions even with Auto selected', async () => {
    const { config, call } = await setup({}, 'Plan + Auto');
    config.isTrustedFolder = () => false;
    expect(await call.getDefaultPermission()).toBe('ask');
    config.isTrustedFolder = () => true;
    config.getFileSystemService = vi.fn().mockReturnValue({ textFileIo: {} });
    expect(await call.getDefaultPermission()).toBe('ask');
    const restricted = await setup({}, 'Plan + Auto');
    Object.assign(restricted.config, { permissionsAllowOnly: ['skill'] });
    expect(await restricted.call.getDefaultPermission()).toBe('ask');
  });
});
