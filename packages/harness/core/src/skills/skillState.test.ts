/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLUGIN_SKILL_OVERRIDES_ENV } from '../config/feature-flags.js';
import { getSkillStateLocks, resolveSkillState } from './skillState.js';
import { SkillManager } from './skillManager.js';
import type { SkillDefinition } from '@qwen-code/resource';

const skill: SkillDefinition = {
  name: 'review',
  source: 'project',
  description: 'Review',
  body: 'Instructions',
  location: '/review/SKILL.md',
  skillRoot: '/review',
};

describe('ordinary skill state', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(['on', 'name-only', 'user-invocable-only', 'off'] as const)(
    'applies plugin override %s while keeping plugin management locked',
    (state) => {
      vi.stubEnv(PLUGIN_SKILL_OVERRIDES_ENV, 'true');
      const plugin = { ...skill, name: 'example:review', source: 'plugin' };
      const layers = { local: { 'example:review': state } };
      expect(resolveSkillState(plugin, layers)).toEqual({
        state,
        configuredState: state,
        configuredBy: 'local',
        lockedBy: 'plugin',
      });
      expect(getSkillStateLocks([plugin], layers).get(plugin.name)).toBe(
        'plugin',
      );
    },
  );

  it('retains the plugin management lock when author restrictions apply', () => {
    vi.stubEnv(PLUGIN_SKILL_OVERRIDES_ENV, 'true');
    expect(
      resolveSkillState(
        {
          ...skill,
          name: 'example:review',
          source: 'plugin',
          disableModelInvocation: true,
        },
        { local: { 'example:review': 'on' } },
      ),
    ).toMatchObject({ state: 'user-invocable-only', lockedBy: 'plugin' });
  });

  it.each(['policy', 'flag'] as const)(
    'applies %s short-name constraints to all matching plugins with same-layer full-name exceptions',
    (scope) => {
      vi.stubEnv(PLUGIN_SKILL_OVERRIDES_ENV, 'true');
      const plugins = ['first:review', 'second:review'].map((name) => ({
        ...skill,
        name,
        source: 'plugin',
      }));
      for (const plugin of plugins) {
        const layers = {
          local: { [plugin.name]: 'on' as const },
          [scope]: { review: 'off' as const },
        };
        expect(resolveSkillState(plugin, layers)).toMatchObject({
          state: 'off',
          configuredBy: scope,
          lockedBy: scope,
        });
        expect(
          resolveSkillState(plugin, {
            ...layers,
            [scope]: { review: 'off', 'first:review': 'on' },
          }).state,
        ).toBe(plugin.name === 'first:review' ? 'on' : 'off');
      }
    },
  );

  it('preserves plugin disable and author restrictions when overrides are enabled', () => {
    vi.stubEnv(PLUGIN_SKILL_OVERRIDES_ENV, '1');
    const plugin = { ...skill, name: 'example:review', source: 'plugin' };
    const layers = { local: { 'example:review': 'on' as const } };
    expect(resolveSkillState({ ...plugin, disabled: true }, layers).state).toBe(
      'off',
    );
    expect(
      resolveSkillState(plugin, {
        ...layers,
        legacyDisabled: { user: { 'example:review': true } },
      }).state,
    ).toBe('off');
    expect(
      resolveSkillState({ ...plugin, disableModelInvocation: true }, layers)
        .state,
    ).toBe('user-invocable-only');
    expect(
      resolveSkillState(
        { ...plugin, managed: { disabled: false } },
        {
          local: { 'example:review': 'off' },
        },
      ).state,
    ).toBe('on');
  });

  it('keeps full plugin keys ahead of bare keys and honors policy constraints', () => {
    vi.stubEnv(PLUGIN_SKILL_OVERRIDES_ENV, 'true');
    const plugin = { ...skill, name: 'example:review', source: 'plugin' };
    expect(
      resolveSkillState(plugin, {
        user: { 'example:review': 'on' },
        local: { review: 'off' },
      }).state,
    ).toBe('on');
    expect(
      resolveSkillState(plugin, {
        local: { 'example:review': 'on' },
        policy: { review: 'user-invocable-only' },
      }).state,
    ).toBe('user-invocable-only');
  });

  it('keeps resource-backed Skills unchanged until a candidate is adopted', async () => {
    const resource = { ...skill };
    const manager = new SkillManager();
    await manager.discoverSkills({
      resourceSkills: [resource],
      emitToFeed: false,
    });
    const candidate = manager.forkForReload();
    candidate.setSkillOverrideLayers({ local: { review: 'off' } });
    await candidate.discoverSkills({
      resourceSkills: [resource],
      emitToFeed: false,
    });

    expect(manager.getSkillState('review').state).toBe('on');
    expect(manager.getDisplayableSkills().map((entry) => entry.name)).toContain(
      'review',
    );
    expect(resource.disabled).toBeUndefined();
    expect(candidate.getSkillState('review').state).toBe('off');
    manager.adoptSnapshot(candidate);
    expect(
      manager.getDisplayableSkills().map((entry) => entry.name),
    ).not.toContain('review');
  });

  it('overrides the same complete key by layer instead of unioning restrictions', () => {
    expect(
      resolveSkillState(skill, {
        user: { review: 'off' },
        project: { review: 'on' },
      }).state,
    ).toBe('on');
    expect(
      resolveSkillState(skill, {
        project: { review: 'on' },
        local: { review: 'name-only' },
      }).state,
    ).toBe('name-only');
    expect(
      resolveSkillState(skill, {
        local: { review: 'off' },
        flag: { review: 'on' },
        policy: { review: 'user-invocable-only' },
      }),
    ).toMatchObject({ state: 'user-invocable-only', lockedBy: 'policy' });
  });
  it('keeps canonical-key priority and applies policy aliases without changing sources', () => {
    const identity = {
      name: 'group:review',
      unqualifiedName: 'review',
      aliases: ['inspect'],
    };
    expect(
      resolveSkillState(identity, {
        user: { 'group:review': 'on' },
        local: { review: 'off' },
      }).state,
    ).toBe('on');
    expect(
      resolveSkillState(identity, {
        local: { 'group:review': 'on' },
        policy: { inspect: 'off' },
      }),
    ).toMatchObject({ state: 'off', lockedBy: 'policy' });
    expect(
      resolveSkillState(
        { ...identity, bareNameReserved: true },
        { local: { review: 'off' } },
      ).state,
    ).toBe('on');
  });
  it('uses a legacy entry as a complete-key fallback within its scope', () => {
    const legacyDisabled = { project: { review: true as const } };
    expect(
      resolveSkillState({ name: 'Review' }, { legacyDisabled }),
    ).toMatchObject({
      state: 'off',
      configuredBy: 'project',
    });
    expect(
      resolveSkillState(skill, { legacyDisabled, user: { review: 'on' } }),
    ).toMatchObject({
      state: 'off',
      configuredBy: 'project',
    });
    expect(
      resolveSkillState(skill, {
        legacyDisabled,
        project: { review: 'name-only' },
      }),
    ).toMatchObject({
      state: 'name-only',
      configuredBy: 'project',
    });
    expect(
      resolveSkillState(skill, { legacyDisabled, local: { review: 'on' } }),
    ).toMatchObject({
      state: 'on',
      configuredBy: 'local',
    });
    expect(
      resolveSkillState(
        { name: 'group:review', unqualifiedName: 'review' },
        { legacyDisabled },
      ).state,
    ).toBe('on');
  });

  it.each(['policy', 'flag'] as const)(
    'locks a legacy disable from %s',
    (scope) => {
      expect(
        resolveSkillState(skill, {
          local: { review: 'on' },
          legacyDisabled: { [scope]: { review: true } },
        }),
      ).toMatchObject({ state: 'off', configuredBy: scope, lockedBy: scope });
    },
  );
  it('uses safe own properties for legal prototype-like names', () => {
    expect(resolveSkillState({ name: 'constructor' }, {}).state).toBe('on');
    expect(
      resolveSkillState(
        { name: 'constructor' },
        { local: { constructor: 'off' as const } },
      ).state,
    ).toBe('off');
    expect(
      resolveSkillState(
        { name: 'prototype' },
        { user: { prototype: 'name-only' } },
      ).state,
    ).toBe('name-only');
    expect(resolveSkillState({ name: '__proto__' }, {}).lockedBy).toBe(
      'reserved-name',
    );
  });
  it('applies policy before flag for the same alias while honoring distinct aliases', () => {
    const identity = { ...skill, aliases: ['inspect', 'check'] };
    const policy = { inspect: 'on' } as const;
    expect(
      resolveSkillState(identity, { policy, flag: { inspect: 'off' } }),
    ).toEqual({
      state: 'on',
      configuredState: 'on',
      configuredBy: 'policy',
      lockedBy: 'policy',
    });
    expect(
      resolveSkillState(identity, { policy, flag: { check: 'name-only' } }),
    ).toMatchObject({ state: 'name-only', configuredBy: 'flag' });
  });

  it('keeps an off skill off in management even when the author locks it', () => {
    const manager = new SkillManager();
    manager.addSkills([{ ...skill, disableModelInvocation: true }], 'project');
    manager.setSkillOverrideLayers({ local: { review: 'off' } });
    expect(manager.getSkillState('review').state).toBe('off');
    expect(manager.getSkillManagementLocks().get('review')).toBe('author');
  });

  it('excludes restricted conditional skills from automatic activation and compaction recovery', () => {
    const manager = new SkillManager();
    manager.addSkills(
      [
        { ...skill, paths: ['src/**'] },
        {
          ...skill,
          name: 'manual',
          location: '/manual/SKILL.md',
          paths: ['src/**'],
          disableModelInvocation: true,
        },
      ],
      'project',
    );
    manager.setSkillOverrideLayers({
      local: { review: 'user-invocable-only' },
    });
    expect(manager.activateConditionalSkillsForPaths(['src/index.ts'])).toEqual(
      [],
    );
    manager.setSkillOverrideLayers({ local: { review: 'name-only' } });
    expect(manager.activateConditionalSkillsForPaths(['src/index.ts'])).toEqual(
      ['review'],
    );
    expect(manager.getActiveSkillsWithTimestamp()).toHaveLength(1);
    manager.setSkillOverrideLayers({
      local: { review: 'user-invocable-only' },
    });
    expect(manager.getActiveSkillsWithTimestamp()).toEqual([]);
    manager.activateSkill('review', 'explicit user invocation');
    expect(manager.getActiveSkillsWithTimestamp()).toHaveLength(1);
  });
  it('keeps plugin and managed state independent and groups shadowed locks', () => {
    const plugin = { ...skill, source: 'plugin' };
    const author = { ...skill, disableModelInvocation: true };
    expect(resolveSkillState(plugin, { local: { review: 'off' } })).toEqual({
      state: 'on',
      lockedBy: 'plugin',
    });
    expect(
      resolveSkillState(
        { ...skill, managed: { disabled: false } },
        { local: { review: 'off' } },
      ).state,
    ).toBe('on');
    expect(getSkillStateLocks([skill, author], {}).get('review')).toBe(
      'author',
    );
    expect(getSkillStateLocks([author, plugin], {}).get('review')).toBe(
      'plugin',
    );
  });
  it('builds a candidate without mutating the live state and preserves activation history at publication', () => {
    const manager = new SkillManager();
    manager.addSkills([skill], 'project');
    manager.activateSkill('review', 'cached body');
    manager.recordUserSkillInvocation('turn-1', ['REVIEW']);
    const candidate = manager.forkForReload();
    manager.addDynamicSkills('/nested/skills', [
      { ...skill, name: 'late', location: '/nested/skills/late/SKILL.md' },
    ]);
    candidate.setSkillOverrideLayers({ local: { review: 'off' } });
    expect(manager.getDisplayableSkills()).toHaveLength(2);
    expect(candidate.getDisplayableSkills()).toHaveLength(0);
    manager.adoptSnapshot(candidate);
    expect(manager.getDisplayableSkills().map((skill) => skill.name)).toEqual([
      'late',
    ]);
    expect(manager.getRenderedBody('review')).toBe('cached body');
    expect(manager.isUserSkillInvocation('turn-1', 'review')).toBe(true);
    expect(manager.isUserSkillInvocation('turn-2', 'review')).toBe(false);
    manager.setSkillOverrideLayers({ local: { review: 'on' } });
    expect(manager.getDisplayableSkills()).toHaveLength(2);
  });
});
