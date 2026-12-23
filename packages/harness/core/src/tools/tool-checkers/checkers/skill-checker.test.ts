/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from '../../../permissions/manager/decision/index.js';
import { createSkillToolChecker } from './skill-checker.js';
import type { ToolPermissionReason } from '../checker-reasons.js';
import {
  normalizePluginMarketplaceMetadata,
  type SkillDefinition,
} from '@qwen-code/resource';
import { skillHasOnlySafeProperties } from '../../activate-skill.js';
import { toSkillCheckerDeps } from '../../../permissions/config-checker-deps.js';
import { createGlobalCheckerMap } from '../../../permissions/manager/global-checkers.js';

function rules(overrides: Partial<PermissionRules> = {}): PermissionRules {
  return { allow: {}, deny: {}, ask: {}, ...overrides };
}

function contextFor(
  toolName: string,
  ruleSet: PermissionRules,
): ToolCheckContext<ToolPermissionReason> {
  return {
    mode: PermissionModes.Default,
    rules: ruleSet,
    cwd: '/repo',
    additionalDirectories: [],
    rulesForTool: rulesForToolName(ruleSet, toolName),
    toolUseId: 'tu-1',
  };
}

describe('skill tool check', () => {
  const checker = createSkillToolChecker('Skill', {
    isAllowedForMainSession: () => true,
    isDisabled: () => false,
    hasOnlySafeProperties: () => false,
  });

  it('asks by default and offers to remember this skill', async () => {
    const result = await checker.check(
      { skill: 'review-pr' },
      contextFor('Skill', rules()),
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.message).toBe('Activate skill review-pr?');
      expect(result.suggestions).toEqual([
        expect.objectContaining({
          rules: [{ toolName: 'Skill', ruleContent: 'review-pr' }],
          behavior: 'allow',
        }),
      ]);
    }
  });

  it('allows via a prefix rule', async () => {
    const ruleSet = rules({ allow: { localSettings: ['Skill(review:*)'] } });
    const result = await checker.check(
      { skill: 'review-pr' },
      contextFor('Skill', ruleSet),
    );
    expect(result.kind).toBe('allow');
  });

  it('lets deny outrank a matching allow', async () => {
    const ruleSet = rules({
      allow: { localSettings: ['Skill(review:*)'] },
      deny: { policySettings: ['Skill(review-pr)'] },
    });
    const result = await checker.check(
      { skill: 'review-pr' },
      contextFor('Skill', ruleSet),
    );
    expect(result.kind).toBe('deny');
  });

  it('refuses a call with no skill name', async () => {
    const result = await checker.check({}, contextFor('Skill', rules()));
    expect(result.kind).toBe('deny');
    expect(result.extra?.decisionPoint).toBe('skill.no_name.deny');
  });

  it('normalizes the name: trims it and drops a leading slash', async () => {
    const ruleSet = rules({ allow: { localSettings: ['Skill(review-pr)'] } });
    for (const written of ['review-pr', ' review-pr ', '/review-pr']) {
      const result = await checker.check(
        { skill: written },
        contextFor('Skill', ruleSet),
      );
      expect(result.kind).toBe('allow');
    }
  });

  it('refuses a skill outside the main session allowlist, outranking an allow rule', async () => {
    const gated = createSkillToolChecker('Skill', {
      isAllowedForMainSession: () => false,
      isDisabled: () => false,
      hasOnlySafeProperties: () => false,
    });
    const ruleSet = rules({ allow: { localSettings: ['Skill(review-pr)'] } });
    const result = await gated.check(
      { skill: 'review-pr' },
      contextFor('Skill', ruleSet),
    );
    expect(result.kind).toBe('deny');
    expect(result.extra?.decisionPoint).toBe('skill.not_allowlisted.deny');
  });

  it('does not apply the main session allowlist to a subagent', async () => {
    const gated = createSkillToolChecker('Skill', {
      isAllowedForMainSession: () => false,
      isDisabled: () => false,
      hasOnlySafeProperties: () => false,
    });
    const result = await gated.check(
      { skill: 'review-pr' },
      { ...contextFor('Skill', rules()), agentId: 'agent-1' },
    );
    expect(result.kind).toBe('ask');
  });

  it('refuses a disabled skill before an allow rule can admit it', async () => {
    // Settings can remove a skill from the visible list; the model may still
    // remember its name. The gate is ahead of the rules for exactly that.
    const gated = createSkillToolChecker('Skill', {
      isAllowedForMainSession: () => true,
      isDisabled: () => true,
      hasOnlySafeProperties: () => true,
    });
    const ruleSet = rules({ allow: { localSettings: ['Skill(review-pr)'] } });
    const result = await gated.check(
      { skill: 'review-pr' },
      contextFor('Skill', ruleSet),
    );
    expect(result.kind).toBe('deny');
    expect(result.extra?.decisionPoint).toBe('skill.disabled.deny');
  });

  it('allows a skill that declares only safe properties', async () => {
    const safe = createSkillToolChecker('Skill', {
      isAllowedForMainSession: () => true,
      isDisabled: () => false,
      hasOnlySafeProperties: () => true,
    });
    const result = await safe.check(
      { skill: 'review-pr' },
      contextFor('Skill', rules()),
    );
    expect(result.kind).toBe('allow');
    expect(result.extra?.decisionPoint).toBe('skill.safe_properties.allow');
  });

  it('lets a deny rule outrank the safe-properties allowance', async () => {
    const safe = createSkillToolChecker('Skill', {
      isAllowedForMainSession: () => true,
      isDisabled: () => false,
      hasOnlySafeProperties: () => true,
    });
    const ruleSet = rules({ deny: { policySettings: ['Skill(review-pr)'] } });
    const result = await safe.check(
      { skill: 'review-pr' },
      contextFor('Skill', ruleSet),
    );
    expect(result.kind).toBe('deny');
  });

  describe('permission checks with real Skill metadata', () => {
    const plainSkill: SkillDefinition = {
      name: 'review-pr',
      description: 'Review a pull request',
      location: '/repo/skills/review-pr/SKILL.md',
      skillRoot: '/repo/skills/review-pr',
      body: 'Review the changes.',
    };
    const marketplace = normalizePluginMarketplaceMetadata({
      marketSourceId: 'market',
      orgId: 'org',
      itemKind: 'plugin',
      marketItemId: 'review-plugin',
      displayName: 'Review Plugin',
      version: '1.0.0',
    });
    const resourceLocation = {
      base: 'project_config',
      relativePath: 'skills/review-pr/SKILL.md',
      softlink: false,
    };

    function checkerFor(skill: SkillDefinition) {
      return createSkillToolChecker('Skill', {
        isAllowedForMainSession: () => true,
        isDisabled: () => skill.disabled === true,
        hasOnlySafeProperties: () => skillHasOnlySafeProperties(skill),
      });
    }

    it.each<[string, Partial<SkillDefinition>]>([
      ['no metadata', {}],
      [
        'empty marketplace identity',
        { plugin: normalizePluginMarketplaceMetadata() },
      ],
      ['marketplace identity', { plugin: marketplace }],
      [
        'standalone marketplace identity',
        { marketplace: { ...marketplace, itemKind: 'skill' } },
      ],
      [
        'unknown resource location',
        { resourceLocation: { base: '', relativePath: '', softlink: '' } },
      ],
      ['file resource location', { resourceLocation }],
      ['both metadata fields', { plugin: marketplace, resourceLocation }],
      ['directory scope', { directoryScope: 'apps/web' }],
      [
        'directory scope and unqualified name',
        { directoryScope: 'apps/web', unqualifiedName: 'deploy' },
      ],
    ])('auto-allows a plain Skill with %s', async (_name, metadata) => {
      const result = await checkerFor({ ...plainSkill, ...metadata }).check(
        { skill: plainSkill.name },
        contextFor('Skill', rules()),
      );

      expect(result.kind).toBe('allow');
      expect(result.extra?.decisionPoint).toBe('skill.safe_properties.allow');
    });

    it.each([
      ['hooks', { hooks: { PreToolUse: [{ command: 'echo hook' }] } }],
      ['tool grants', { allowedTools: ['Bash'] }],
      ['shell override', { shell: 'bash' }],
      ['an unknown capability', { futureCapability: true }],
    ])('still asks for a Skill with metadata and %s', async (_name, capability) => {
      const skill = {
        ...plainSkill,
        marketplace: { ...marketplace, itemKind: 'skill' },
        plugin: marketplace,
        resourceLocation,
        directoryScope: 'apps/web',
        unqualifiedName: 'deploy',
        ...capability,
      } as SkillDefinition;
      const result = await checkerFor(skill).check(
        { skill: plainSkill.name },
        contextFor('Skill', rules()),
      );

      expect(result.kind).toBe('ask');
    });

    it('keeps explicit deny rules ahead of metadata-only auto-approval', async () => {
      const result = await checkerFor({
        ...plainSkill,
        plugin: marketplace,
        resourceLocation,
      }).check(
        { skill: plainSkill.name },
        contextFor(
          'Skill',
          rules({ deny: { policySettings: ['Skill(review-pr)'] } }),
        ),
      );

      expect(result.kind).toBe('deny');
    });

    it('requires confirmation for non-builtin context=fork skills but keeps builtin fork safe', () => {
      expect(
        skillHasOnlySafeProperties({
          ...plainSkill,
          context: 'fork',
          isBuiltin: false,
        }),
      ).toBe(false);
      expect(
        skillHasOnlySafeProperties({
          ...plainSkill,
          context: 'fork',
          isBuiltin: true,
        }),
      ).toBe(true);
    });

    it('applies deny and ask rules across case variants and normalizes suggestions via canonical name', async () => {
      const datavizSkill: SkillDefinition = {
        ...plainSkill,
        name: 'dataviz',
        allowedTools: ['Bash'],
      };
      const fakeSkillManager = {
        isSkillAllowedForMainSession: () => true,
        getSkill: (name: string) =>
          name.toLowerCase() === 'dataviz' ? datavizSkill : null,
      };
      const checker = createSkillToolChecker(
        'Skill',
        toSkillCheckerDeps(fakeSkillManager as never),
      );

      const denied = await checker.check(
        { skill: 'Dataviz' },
        contextFor(
          'Skill',
          rules({ deny: { policySettings: ['Skill(dataviz)'] } }),
        ),
      );
      expect(denied.kind).toBe('deny');

      const asked = await checker.check(
        { skill: 'Dataviz' },
        contextFor(
          'Skill',
          rules({ ask: { policySettings: ['Skill(dataviz)'] } }),
        ),
      );
      expect(asked.kind).toBe('ask');

      const prompt = await checker.check(
        { skill: 'Dataviz' },
        contextFor('Skill', rules()),
      );
      expect(prompt.kind).toBe('ask');
      if (prompt.kind === 'ask') {
        expect(prompt.suggestions).toEqual([
          {
            type: 'addRules',
            behavior: 'allow',
            destination: 'localSettings',
            rules: [{ toolName: 'Skill', ruleContent: 'dataviz' }],
          },
        ]);
      }
    });

    it('keeps noncanonical deny and ask rules ahead of allow across spellings', async () => {
      const reviewSkill: SkillDefinition = {
        ...plainSkill,
        name: 'review-pr',
      };
      const fakeSkillManager = {
        isSkillAllowedForMainSession: () => true,
        getSkill: (name: string) =>
          name.toLowerCase() === 'review-pr' ? reviewSkill : null,
      };
      const checker = createSkillToolChecker(
        'Skill',
        toSkillCheckerDeps(fakeSkillManager as never),
      );

      const denied = await checker.check(
        { skill: 'review-PR' },
        contextFor(
          'Skill',
          rules({
            deny: { userSettings: ['Skill(Review-PR)'] },
            allow: { policySettings: ['Skill(review-pr)'] },
          }),
        ),
      );
      expect(denied.kind).toBe('deny');

      const asked = await checker.check(
        { skill: 'review-PR' },
        contextFor(
          'Skill',
          rules({
            ask: { userSettings: ['Skill(Review-PR)'] },
            allow: { policySettings: ['Skill(review-pr)'] },
          }),
        ),
      );
      expect(asked.kind).toBe('ask');
    });

    it('applies unqualified restriction aliases to directory-scoped skills without spilling onto plugin skills', async () => {
      const dirSkill: SkillDefinition = {
        ...plainSkill,
        name: 'apps/web:deploy',
        directoryScope: 'apps/web',
        unqualifiedName: 'deploy',
      };
      const pluginSkill: SkillDefinition = {
        ...plainSkill,
        name: 'my-plugin:deploy',
        allowedTools: ['Bash'],
      };
      const fakeSkillManager = {
        isSkillAllowedForMainSession: () => true,
        getSkill: (name: string) => {
          const lower = name.toLowerCase();
          if (lower === 'apps/web:deploy') return dirSkill;
          if (lower === 'my-plugin:deploy') return pluginSkill;
          return null;
        },
        getAllSkills: () => [dirSkill, pluginSkill],
      };
      const checker = createSkillToolChecker(
        'Skill',
        toSkillCheckerDeps(fakeSkillManager as never),
      );

      const bareDenied = await checker.check(
        { skill: 'apps/web:deploy' },
        contextFor('Skill', rules({ deny: { policySettings: ['Skill(deploy)'] } })),
      );
      expect(bareDenied.kind).toBe('deny');

      // Bare allow does not implicitly grant a qualified directory skill.
      const bareAllowDoesNotGrant = await checker.check(
        { skill: 'apps/web:deploy' },
        contextFor(
          'Skill',
          rules({
            ask: { policySettings: ['Skill(apps/web:deploy)'] },
            allow: { userSettings: ['Skill(deploy)'] },
          }),
        ),
      );
      expect(bareAllowDoesNotGrant.kind).toBe('ask');

      // Bare deny must not spill onto plugin:skill.
      const pluginUnaffected = await checker.check(
        { skill: 'my-plugin:deploy' },
        contextFor('Skill', rules({ deny: { policySettings: ['Skill(deploy)'] } })),
      );
      expect(pluginUnaffected.kind).toBe('ask');
    });

    it('keeps :* prefix restrictions scoped when a distinct case-exact peer matches the prefix', async () => {
      const lowerSkill: SkillDefinition = {
        ...plainSkill,
        name: 'web:deploy',
        allowedTools: ['Bash'],
      };
      const upperSkill: SkillDefinition = {
        ...plainSkill,
        name: 'Web:deploy',
        allowedTools: ['Bash'],
      };
      const skillDeps = toSkillCheckerDeps({
        isSkillAllowedForMainSession: () => true,
        getSkill: (name: string) => {
          if (name === 'web:deploy') return lowerSkill;
          if (name === 'Web:deploy') return upperSkill;
          return null;
        },
        getAllSkills: () => [lowerSkill, upperSkill],
      } as never);
      const globalChecker = createGlobalCheckerMap('main').get('Skill')!;
      const ruleSet = rules({
        deny: { policySettings: ['Skill(Web:*)'] },
        allow: { policySettings: ['Skill(web:deploy)'] },
      });

      const lowerResult = await globalChecker.check(
        { skill: 'web:deploy' },
        { ...contextFor('Skill', ruleSet), skill: skillDeps },
      );
      expect(lowerResult.kind).toBe('allow');

      const upperResult = await globalChecker.check(
        { skill: 'Web:deploy' },
        { ...contextFor('Skill', ruleSet), skill: skillDeps },
      );
      expect(upperResult.kind).toBe('deny');
    });
  });
});
