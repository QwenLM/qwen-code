/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isValidManagedPermissionRule,
  parseManagedPermissionRules,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import type { ManagedPermissionRules } from './managed-agent-provider';

export const PERMISSION_RULE_KINDS = ['allow', 'ask', 'deny'] as const;
export type PermissionRuleKind = (typeof PERMISSION_RULE_KINDS)[number];

/** Display order follows evaluation precedence: Deny > Ask > Allow. */
export const PRECEDENCE_RULE_KINDS = ['deny', 'ask', 'allow'] as const;

export const MAX_RULES_BY_KIND: Record<PermissionRuleKind, number> = {
  allow: 64,
  ask: 32,
  deny: 32,
};
export const MAX_TOTAL_RULES = 64;

export const EMPTY_PERMISSION_RULES: ManagedPermissionRules = {
  allow: [],
  ask: [],
  deny: [],
};

export type RuleToolPreset =
  | 'Read'
  | 'Grep'
  | 'Glob'
  | 'Edit'
  | 'Write'
  | 'Bash'
  | 'WebFetch'
  | 'mcp'
  | 'custom';

export const RULE_TOOL_PRESETS: readonly RuleToolPreset[] = [
  'Read',
  'Grep',
  'Glob',
  'Edit',
  'Write',
  'Bash',
  'WebFetch',
  'mcp',
  'custom',
];

export interface QuickPresetRule {
  readonly kind: PermissionRuleKind;
  readonly rule: string;
}

export const QUICK_PRESET_RULES: readonly QuickPresetRule[] = [
  { kind: 'allow', rule: 'Read' },
  { kind: 'allow', rule: 'Grep' },
  { kind: 'allow', rule: 'Bash(git status*)' },
  { kind: 'deny', rule: 'Bash(rm -rf *)' },
];

export type RawPermissionRulesDraft = Record<PermissionRuleKind, string>;

export function clonePermissionRules(
  rules: ManagedPermissionRules | undefined,
): ManagedPermissionRules {
  return {
    allow: [...(rules?.allow ?? [])],
    ask: [...(rules?.ask ?? [])],
    deny: [...(rules?.deny ?? [])],
  };
}

export function formatRawPermissionRulesDraft(
  rules: ManagedPermissionRules | undefined,
): RawPermissionRulesDraft {
  return {
    allow: rules?.allow.join('\n') ?? '',
    ask: rules?.ask.join('\n') ?? '',
    deny: rules?.deny.join('\n') ?? '',
  };
}

export function parseRawPermissionRulesDraft(
  draft: RawPermissionRulesDraft,
): ManagedPermissionRules | undefined {
  try {
    return parseManagedPermissionRules(
      Object.fromEntries(
        PERMISSION_RULE_KINDS.map((kind) => [
          kind,
          draft[kind]
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean),
        ]),
      ),
    );
  } catch {
    return undefined;
  }
}

export function ruleToolNeedsPattern(tool: RuleToolPreset): boolean {
  return (
    tool === 'Bash' ||
    tool === 'WebFetch' ||
    tool === 'mcp' ||
    tool === 'custom'
  );
}

export function buildManagedPermissionRule(
  tool: RuleToolPreset,
  rawPattern: string,
): string {
  const pattern = rawPattern.trim();
  if (tool === 'custom') return pattern;
  if (tool === 'mcp') {
    if (!pattern) return '';
    return pattern.startsWith('mcp__') ? pattern : `mcp__${pattern}`;
  }
  if (tool === 'Bash') {
    if (!pattern) return 'Bash';
    if (pattern.startsWith('Bash(') && pattern.endsWith(')')) return pattern;
    return `Bash(${pattern})`;
  }
  if (tool === 'WebFetch') {
    if (!pattern) return 'WebFetch';
    if (pattern.startsWith('WebFetch(') && pattern.endsWith(')')) {
      return pattern;
    }
    return pattern.startsWith('domain:')
      ? `WebFetch(${pattern})`
      : `WebFetch(domain:${pattern})`;
  }
  return tool;
}

export type RuleMutationResult =
  | { ok: true; rules: ManagedPermissionRules }
  | { ok: false; reason: 'invalid' | 'duplicate' | 'limit' };

export function addStructuredPermissionRule(
  current: ManagedPermissionRules,
  kind: PermissionRuleKind,
  rule: string,
): RuleMutationResult {
  const trimmed = rule.trim();
  if (!isValidManagedPermissionRule(trimmed)) {
    return { ok: false, reason: 'invalid' };
  }
  if (current[kind].includes(trimmed)) {
    return { ok: false, reason: 'duplicate' };
  }
  const candidate: Record<PermissionRuleKind, string[]> = {
    allow: current.allow.filter((item) => item !== trimmed),
    ask: current.ask.filter((item) => item !== trimmed),
    deny: current.deny.filter((item) => item !== trimmed),
  };
  candidate[kind].push(trimmed);
  try {
    return { ok: true, rules: parseManagedPermissionRules(candidate) };
  } catch {
    return { ok: false, reason: 'limit' };
  }
}

export function moveStructuredPermissionRule(
  current: ManagedPermissionRules,
  fromKind: PermissionRuleKind,
  rule: string,
  toKind: PermissionRuleKind,
): RuleMutationResult {
  if (fromKind === toKind) return { ok: true, rules: current };
  const candidate: Record<PermissionRuleKind, string[]> = {
    allow: [...current.allow],
    ask: [...current.ask],
    deny: [...current.deny],
  };
  candidate[fromKind] = candidate[fromKind].filter((item) => item !== rule);
  if (!candidate[toKind].includes(rule)) {
    candidate[toKind].push(rule);
  }
  try {
    return { ok: true, rules: parseManagedPermissionRules(candidate) };
  } catch {
    return { ok: false, reason: 'limit' };
  }
}

export function removeStructuredPermissionRule(
  current: ManagedPermissionRules,
  kind: PermissionRuleKind,
  rule: string,
): ManagedPermissionRules {
  return {
    ...clonePermissionRules(current),
    [kind]: current[kind].filter((item) => item !== rule),
  };
}

export function countManagedPermissionRules(
  rules: ManagedPermissionRules | undefined,
): number {
  if (!rules) return 0;
  return rules.allow.length + rules.ask.length + rules.deny.length;
}
