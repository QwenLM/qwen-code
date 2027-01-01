/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { SkillDefinition } from '@qwen-code/resource';
import { SkillManager } from './skillManager.js';
import {
  assertSkillCanActivate,
  getSkillSlashInputName,
  withSkillInputProvenance,
} from './skillActivationState.js';
import { activateInlineSkill } from './inlineSkillActivation.js';
import {
  assertSkillHookCurrent,
  invalidateSkillHook,
  setSkillHookGuard,
  waitForSkillHook,
} from '../hooks/skillHookGuard.js';
import { HookEventName, HookType } from '../hooks/types.js';

function setup() {
  const manager = new SkillManager();
  const skill: SkillDefinition = {
    name: 'review',
    description: '',
    source: 'project',
    location: '/review/SKILL.md',
    skillRoot: '/review',
    body: 'instructions',
  };
  manager.addSkills([skill], 'project');
  vi.spyOn(manager, 'recordUsage').mockResolvedValue(undefined);
  const hooks = { registerSessionHook: vi.fn(), clearSessionHooks: vi.fn() };
  const config = {
    waitForSkillState: async () => {},
    assertSkillStateCurrent: () => {},
    getSkillManager: () => manager,
    isSkillsSupportEnabled: () => true,
    getHookSystem: () => hooks,
    isSkillShellExecutionDisabled: () => false,
    getSessionId: () => 'session',
    getConversationMessages: () => [],
    getToolRegistry: () => ({ getFunctionDeclarations: () => [] }),
    getModel: () => 'test',
  } as unknown as Config;
  return { manager, skill, config, hooks };
}

describe('skill activation state', () => {
  it('recognizes a directory-qualified skill as one slash command token', () => {
    expect(getSkillSlashInputName('/apps/web/admin:review now')).toBe(
      'apps/web/admin:review',
    );
    expect(getSkillSlashInputName('/apps/web/admin/file.ts')).toBeUndefined();
    expect(getSkillSlashInputName('/apps/web admin:review now')).toBe(
      'apps/web admin:review',
    );
    expect(getSkillSlashInputName('/review status:ok')).toBe('review');
  });

  it('keeps distinct cased names isolated for lookup, listing and activation', () => {
    const manager = new SkillManager();
    const makeSkill = (name: string): SkillDefinition => ({
      name,
      description: name,
      source: 'project',
      body: name,
      location: `/skills/${name}/SKILL.md`,
      skillRoot: `/skills/${name}`,
    });
    manager.addSkills([makeSkill('Review'), makeSkill('review')], 'project');
    manager.setSkillOverrideLayers({ local: { Review: 'off', review: 'on' } });
    const config = {
      waitForSkillState: async () => {},
      assertSkillStateCurrent: () => {},
      getSkillManager: () => manager,
      isSkillsSupportEnabled: () => true,
    } as Config;

    expect(manager.getSkill('review')?.name).toBe('review');
    expect(manager.getSkill('Review')?.name).toBe('Review');
    expect(manager.getSkill('REVIEW')).toBeNull();
    expect(manager.getModelVisibleSkills().map((skill) => skill.name)).toEqual([
      'review',
    ]);
    expect(() =>
      assertSkillCanActivate(config, 'review', { source: 'user' }),
    ).not.toThrow();
    expect(() =>
      assertSkillCanActivate(config, 'Review', { source: 'user' }),
    ).toThrow('unavailable');
  });

  it('enforces off and user-only against known names, while preserving user/tool allowlist boundaries', () => {
    const { manager, config } = setup();
    manager.setSkillOverrideLayers({ local: { review: 'off' } });
    expect(() =>
      assertSkillCanActivate(config, 'review', { source: 'user' }),
    ).toThrow('unavailable');
    manager.setSkillOverrideLayers({
      local: { review: 'user-invocable-only' },
    });
    expect(() =>
      assertSkillCanActivate(config, 'review', { source: 'model' }),
    ).toThrow('explicit user');
    manager.recordUserSkillInvocation('turn', ['review']);
    expect(() =>
      assertSkillCanActivate(config, 'review', {
        source: 'model',
        turnId: 'turn',
      }),
    ).not.toThrow();
    expect(() =>
      assertSkillCanActivate(config, 'review', {
        source: 'model',
        turnId: 'later',
      }),
    ).toThrow();
    expect(() =>
      assertSkillCanActivate(config, 'review', {
        source: 'model',
        turnId: 'turn',
        isMainSession: false,
      }),
    ).toThrow();
    expect(() =>
      assertSkillCanActivate(config, 'review', {
        source: 'user',
        userRequestedSkill: 'other',
      }),
    ).toThrow();
    expect(() =>
      assertSkillCanActivate(config, 'review', { source: 'agent_preload' }),
    ).toThrow();
    expect(() =>
      withSkillInputProvenance({ isUser: false, names: ['review'] }, () =>
        assertSkillCanActivate(config, 'review', { source: 'user' }),
      ),
    ).toThrow();
    expect(() =>
      withSkillInputProvenance({ isUser: true, names: ['other'] }, () =>
        assertSkillCanActivate(config, 'review', { source: 'user' }),
      ),
    ).toThrow();
    manager.setSessionSkillAllowlist([]);
    expect(() =>
      assertSkillCanActivate(config, 'review', {
        source: 'model',
        turnId: 'turn',
      }),
    ).toThrow('allowlist');
    expect(() =>
      assertSkillCanActivate(config, 'review', { source: 'user' }),
    ).not.toThrow();
  });
  it.each(['disabled', 'replaced', 'refreshing'] as const)(
    'consumes a prepared body without caching it when the Skill is %s',
    async (state) => {
      const { manager, skill, config, hooks } = setup();
      skill.hooks = {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'never' }] }],
      };
      skill.getBody = async () => {
        if (state === 'disabled') {
          manager.setSkillOverrideLayers({ local: { review: 'off' } });
        }
        return 'prepared instructions';
      };
      const outcome = await activateInlineSkill(config, 'review', undefined, {
        deferCommit: true,
      });
      if (state === 'replaced') {
        manager.setDisableBuiltinSkills(true);
        await manager.discoverSkills({
          resourceSkills: [{ ...skill, body: 'replacement instructions' }],
          emitToFeed: false,
        });
      } else if (state === 'refreshing') {
        vi.spyOn(config, 'assertSkillStateCurrent').mockImplementationOnce(() => {
          throw new Error('Skill settings are still refreshing.');
        });
      }

      expect(outcome).toMatchObject({
        ok: true,
        result: { skillBodyContent: expect.stringContaining('prepared instructions') },
      });
      if (outcome.ok) expect(outcome.result.commit).not.toThrow();
      expect(manager.getRenderedBody('review')).toBeUndefined();
      expect(manager.isSkillActive('review')).toBe(false);
      if (state === 'disabled') {
        expect(hooks.registerSessionHook).not.toHaveBeenCalled();
        await expect(activateInlineSkill(config, 'review')).resolves.toMatchObject({
          ok: false,
          error: { errorMessage: expect.stringContaining('unavailable') },
        });
      }
    },
  );
  it('binds user authorization to the fork target and permits recreated body generators', async () => {
    const { manager, config, skill } = setup();
    const original = {
      ...skill,
      context: 'fork' as const,
      agent: 'first-agent',
      getBody: async () => 'dynamic instructions',
    };
    manager.setDisableBuiltinSkills(true);
    const discover = (definition: SkillDefinition) =>
      manager.discoverSkills({ resourceSkills: [definition], emitToFeed: false });
    await discover(original);
    manager.setSkillOverrideLayers({ local: { review: 'user-invocable-only' } });
    manager.recordUserSkillInvocation('turn', ['review']);
    const context = { source: 'model' as const, turnId: 'turn' };
    const equivalent = { ...original, getBody: async () => 'new generator' };
    await discover(equivalent);
    expect(() =>
      assertSkillCanActivate(config, 'review', context, original),
    ).not.toThrow();
    await discover({ ...equivalent, agent: 'second-agent' });
    expect(() => assertSkillCanActivate(config, 'review', context)).toThrow(
      'without explicit user invocation',
    );
    expect(() =>
      assertSkillCanActivate(config, 'review', context, original),
    ).toThrow('changed while preparing');
  });

  it('keeps removed queued hook registrations invalid even after re-enabling', async () => {
    const hook = { type: HookType.Command, command: 'never' } as const;
    const assert = vi.fn();
    setSkillHookGuard(hook, { wait: async () => {}, assert });
    await waitForSkillHook(hook, HookEventName.PreToolUse);
    expect(assert).toHaveBeenCalledOnce();
    invalidateSkillHook(hook);
    expect(() => assertSkillHookCurrent(hook)).toThrow('removed');
  });
});
