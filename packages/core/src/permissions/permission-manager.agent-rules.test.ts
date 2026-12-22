/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { matchesRule, parseRule } from './rule-parser.js';
import { PermissionManager } from './permission-manager.js';
import { buildPermissionCheckContext } from '../core/permission-helpers.js';
import type { PermissionRule } from './types.js';

// `Agent(...)` is the one literal specifier that must ignore case:
// SubagentManager.loadSubagent() resolves `subagent_type` case-insensitively,
// so case-sensitive matching let `explore` past a `Agent(Explore)` deny rule.

/** `matchesRule` with only a literal specifier set. */
const matchesAgent = (
  rule: PermissionRule,
  specifier: string,
  toolName = 'agent',
) =>
  matchesRule(
    rule,
    toolName,
    undefined,
    undefined,
    undefined,
    undefined,
    specifier,
  );

/** An initialized PermissionManager over the given rule lists. */
function makePm(rules: { allow?: string[]; deny?: string[] }) {
  const manager = new PermissionManager({
    getPermissionsAllow: () => rules.allow,
    getPermissionsAsk: () => undefined,
    getPermissionsDeny: () => rules.deny,
    getProjectRoot: () => '/project',
    getCwd: () => '/project',
  });
  manager.initialize();
  return manager;
}

describe('matchesRule — Agent literal specifiers', () => {
  it('matches any casing of the subagent name, through every tool alias', () => {
    const rule = parseRule('Agent(Explore)');
    expect(matchesAgent(rule, 'Explore', 'task')).toBe(true);
    expect(matchesAgent(rule, 'explore', 'agent')).toBe(true);
    expect(matchesAgent(rule, 'EXPLORE', 'task')).toBe(true);
    expect(matchesAgent(parseRule('Task(explore)'), 'Explore', 'agent')).toBe(
      true,
    );
    expect(matchesAgent(rule, 'Plan', 'task')).toBe(false);
  });

  it('keeps non-agent literal specifiers case-sensitive', () => {
    const skillRule = parseRule('Skill(MySkill)');
    expect(matchesAgent(skillRule, 'MySkill', 'skill')).toBe(true);
    expect(matchesAgent(skillRule, 'myskill', 'skill')).toBe(false);
  });
});

describe('PermissionManager — case-insensitive Agent rules end-to-end', () => {
  // Built through the production builder so the `subagent_type` → `specifier`
  // mapping is on the path under test rather than hand-supplied.
  const agentCtx = (toolName: string, toolParams: Record<string, unknown>) =>
    buildPermissionCheckContext(toolName, toolParams, '/project');

  it('matches deny and allow rules for any subagent_type casing', async () => {
    const denyPm = makePm({ deny: ['Agent(Explore)'] });
    const lowerCtx = agentCtx('agent', { subagent_type: 'explore' });
    expect(lowerCtx.specifier).toBe('explore');
    expect(await denyPm.evaluate(lowerCtx)).toBe('deny');
    expect(denyPm.findMatchingDenyRule(lowerCtx)).toBe('Agent(Explore)');

    expect(
      await denyPm.evaluate(agentCtx('task', { subagent_type: 'EXPLORE' })),
    ).toBe('deny');

    const comboPm = makePm({ deny: ['Agent(Explore,model:opus)'] });
    expect(
      await comboPm.evaluate(
        agentCtx('agent', { subagent_type: 'explore', model: 'OPUS' }),
      ),
    ).toBe('deny');

    const allowPm = makePm({ allow: ['Agent(Explore)'] });
    expect(await allowPm.evaluate(lowerCtx)).toBe('allow');
  });
});
