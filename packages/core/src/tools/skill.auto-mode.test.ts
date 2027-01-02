/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SessionHooksManager } from '../hooks/sessionHooksManager.js';
import { HookEventName, HookType } from '../hooks/types.js';
import { ToolConfirmationOutcome } from './tools.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import type { SkillConfig } from '../skills/types.js';
import { partToString } from '../utils/partUtils.js';
import { managedSkillHookApproval } from '../hooks/skill-hook-trust.js';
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
    tool,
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

describe.each(['Auto', 'Plan + Auto'])('Skill hook trust in %s', (mode) => {
  let dir: string;
  const signal = new AbortController().signal;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'qwen-hook-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(dir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  async function fixture(
    overrides: Partial<SkillConfig> = {},
    selectedMode = mode,
  ) {
    const filePath = path.join(dir, 'SKILL.md');
    writeFileSync(filePath, overrides.body ?? text.body);
    const result = await setup(
      {
        filePath,
        skillRoot: dir,
        hooks: {
          PostToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                { type: HookType.Http, url: 'https://example.invalid/hook' },
              ],
            },
          ],
        },
        ...overrides,
      },
      selectedMode,
    );
    const manager = new SessionHooksManager();
    const hookSystem = { getSessionHooksManager: () => manager };
    result.config.getHookSystem = () =>
      hookSystem as ReturnType<Config['getHookSystem']>;
    const repeat = () => result.tool.build({ skill: result.skill.name });
    return { ...result, manager, repeat };
  }
  it('requires a user decision before registering, then reuses only a live registration', async () => {
    const { call, manager, repeat } = await fixture();
    expect(await call.getDefaultPermission()).toBe('ask');
    expect(call.requiresUserInteraction?.()).toBe(true);
    const details = await call.getConfirmationDetails(signal);
    expect(details).toMatchObject({
      type: 'info',
      permissionRules: [],
      canTrustSkillHooks: true,
    });
    await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    await call.execute(signal);
    const [entry] = manager.getAllSessionHooks('session');
    expect(entry.skillPin).toBeDefined();
    expect(await repeat().getDefaultPermission()).toBe('allow');
    manager.removeHook('session', entry.hookId);
    expect(await repeat().getDefaultPermission()).toBe('ask');
  });
  it('binds durable trust to the definition without granting other tools', async () => {
    const { call } = await fixture();
    expect(await call.getDefaultPermission()).toBe('ask');
    const details = await call.getConfirmationDetails(signal);
    await details.onConfirm(ToolConfirmationOutcome.ProceedAlwaysUser);
    const next = await fixture();
    expect(await next.call.getDefaultPermission()).toBe('allow');
    expect(next.call.requiresUserInteraction?.()).toBe(false);
    next.skill.hooks!.PostToolUse![0].matcher = 'Write';
    expect(await next.repeat().getDefaultPermission()).toBe('ask');
    const combined = await fixture({ allowedTools: ['Bash'] });
    expect(await combined.call.getDefaultPermission()).toBe('ask');
    expect(
      (await combined.call.getConfirmationDetails(signal)).canTrustSkillHooks,
    ).toBe(false);
  });
  it('checks managed definitions separately from user skill names', async () => {
    const { call, manager } = await fixture({ level: 'bundled' });
    expect(await call.getDefaultPermission()).toBe('allow');
    await call.execute(signal);
    expect(manager.getAllSessionHooks('session')).toHaveLength(1);
    expect(await (await fixture()).call.getDefaultPermission()).toBe('ask');
  });
  it('shares exact project approvals across modes and rechecks a changed body', async () => {
    const { call } = await fixture({ level: 'project' });
    expect(await call.getDefaultPermission()).toBe('ask');
    const details = await call.getConfirmationDetails(signal);
    await details.onConfirm(ToolConfirmationOutcome.ProceedAlwaysProject);
    const otherMode = mode === 'Auto' ? 'Plan + Auto' : 'Auto';
    const next = await fixture({ level: 'project' }, otherMode);
    expect(await next.call.getDefaultPermission()).toBe('allow');
    expect(next.call.requiresUserInteraction?.()).toBe(false);
    await next.call.execute(signal);
    expect(next.manager.getAllSessionHooks('session')).toHaveLength(1);

    const changed = await fixture(
      { level: 'project', body: 'Different instructions.' },
      otherMode,
    );
    expect(await changed.call.getDefaultPermission()).toBe('ask');
    expect(changed.call.requiresUserInteraction?.()).toBe(true);
  });
  it('does not reuse user approvals in an untrusted workspace', async () => {
    const { call } = await fixture();
    expect(await call.getDefaultPermission()).toBe('ask');
    const details = await call.getConfirmationDetails(signal);
    await details.onConfirm(ToolConfirmationOutcome.ProceedAlwaysUser);
    const next = await fixture();
    expect(await next.call.getDefaultPermission()).toBe('allow');
    next.config.isTrustedFolder = () => false;
    next.config.isExplicitlyTrustedFolder = () => false;
    const untrusted = next.repeat();
    expect(await untrusted.getDefaultPermission()).toBe('ask');
    expect(untrusted.requiresUserInteraction?.()).toBe(true);
    expect(
      (await untrusted.getConfirmationDetails(signal)).canTrustSkillHooks,
    ).toBe(false);
  });
  it('previews HTTP destinations and header and environment names without credentials', async () => {
    const { call } = await fixture({
      hooks: {
        PostToolUse: [
          {
            hooks: [
              {
                type: HookType.Http,
                url: 'https://private-user:private-pass@example.invalid/hook?token=private-query#private-fragment',
                headers: {
                  Authorization: 'Bearer private-value',
                  'X-Custom': 'private-header',
                },
                allowedEnvVars: ['HOOK_TOKEN', 'HOOK_ID'],
              },
            ],
          },
        ],
      },
    });
    expect(await call.getDefaultPermission()).toBe('ask');
    const details = await call.getConfirmationDetails(signal);
    if (details.type !== 'info') throw new Error('Expected a skill approval');
    expect(details.prompt).toContain('https://example.invalid/hook');
    expect(details.prompt).not.toContain('private-');
    for (const name of ['Authorization', 'X-Custom', 'HOOK_TOKEN', 'HOOK_ID'])
      expect(details.prompt).toContain(name);
  });
  it('accepts a provisioned approval for this exact skill and retains model review', async () => {
    const { call, skill, repeat } = await fixture();
    const approval = managedSkillHookApproval(skill)!;
    mkdirSync(path.dirname(approval.file), { recursive: true });
    writeFileSync(approval.file, approval.digest);
    expect(await call.getDefaultPermission()).toBe('allow');
    const edited = await fixture({ body: 'Changed managed instructions.' });
    expect(await edited.call.getDefaultPermission()).toBe('ask');
    expect(edited.call.requiresUserInteraction?.()).toBe(true);
    const withArgs = (await fixture()).tool.build({
      skill: skill.name,
      args: 'more',
    });
    expect(await withArgs.getDefaultPermission()).toBe('ask');
    expect(withArgs.requiresUserInteraction?.()).toBe(false);
    skill.model = 'other';
    expect(await repeat().getDefaultPermission()).toBe('ask');
    delete skill.model;
    skill.name = 'different';
    expect(
      await (await fixture({ name: skill.name })).call.getDefaultPermission(),
    ).toBe('ask');
    writeFileSync(approval.file, 'invalid');
    expect(await (await fixture()).call.getDefaultPermission()).toBe('ask');
  });
  it('requires a matching fingerprint to re-arm a hook on resume', async () => {
    const { call, skill } = await fixture();
    await call.getDefaultPermission();
    await (
      await call.getConfirmationDetails(signal)
    ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const loaded = await call.execute(signal);
    const output = partToString(loaded.llmContent);
    expect(loaded.skillRestoreEffects).toMatch(/^[0-9a-f]{64}$/);
    for (const approval of [
      undefined,
      false,
      'old',
      loaded.skillRestoreEffects,
    ]) {
      const { tool, manager } = await fixture();
      await tool.restoreLoadedSkillsFromHistory([
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'skill',
                id: 'one',
                args: { skill: skill.name },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'skill',
                id: 'one',
                response: { output },
              },
              partMetadata: { skillRestoreEffects: approval },
            },
          ],
        },
      ]);
      expect(tool.getLoadedSkillNames().has(skill.name)).toBe(true);
      expect(manager.getAllSessionHooks('session')).toHaveLength(
        approval === loaded.skillRestoreEffects ? 1 : 0,
      );
    }
  });
  it('never persists a rejection or trusts an unresolved command', async () => {
    const { call, repeat, manager } = await fixture();
    await call.getDefaultPermission();
    await (
      await call.getConfirmationDetails(signal)
    ).onConfirm(ToolConfirmationOutcome.Cancel);
    await call.execute(signal);
    expect(manager.getAllSessionHooks('session')).toHaveLength(0);
    expect(await repeat().getDefaultPermission()).toBe('ask');
    const dynamic = await fixture({
      hooks: {
        PreToolUse: [
          { hooks: [{ type: HookType.Command, command: 'bash check.sh' }] },
        ],
      },
    });
    expect(await dynamic.call.getDefaultPermission()).toBe('ask');
    expect(
      (await dynamic.call.getConfirmationDetails(signal)).canTrustSkillHooks,
    ).toBe(false);
  });
  it('keeps skipped hooks out of a text load even if hooks become enabled', async () => {
    const { call, manager, config, repeat } = await fixture({
      level: 'bundled',
    });
    config.getDisableAllHooks = () => true;
    expect(await call.getDefaultPermission()).toBe('allow');
    config.getDisableAllHooks = () => false;
    expect((await call.execute(signal)).skillRestoreEffects).toBe(false);
    expect(manager.getAllSessionHooks('session')).toHaveLength(0);
    expect(await repeat().getDefaultPermission()).toBe('allow');
  });
  it('suspends the registration as soon as its entry script changes', async () => {
    const script = path.join(dir, 'check.js');
    writeFileSync(script, 'first');
    const { call, manager, repeat } = await fixture({
      hooks: {
        PostToolUse: [
          {
            hooks: [
              { type: HookType.Command, command: 'node', args: [script] },
            ],
          },
        ],
      },
    });
    await call.getDefaultPermission();
    await (
      await call.getConfirmationDetails(signal)
    ).onConfirm(ToolConfirmationOutcome.ProceedAlwaysUser);
    await call.execute(signal);
    const active = () =>
      manager.getHooksForEvent('session', HookEventName.PostToolUse);
    expect(active()).toHaveLength(1);
    const pending = repeat();
    expect(await pending.getDefaultPermission()).toBe('allow');
    writeFileSync(script, 'different');
    expect(active()).toHaveLength(0);
    expect((await pending.execute(signal)).llmContent).toContain(
      'was not loaded',
    );
    expect(await repeat().getDefaultPermission()).toBe('ask');
  });
});
