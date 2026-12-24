/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildNewSessionPolicyHint,
  NEW_SESSION_POLICY_HINT_KEYS,
  NEW_SESSION_POLICY_HINT_MESSAGES_EN,
  NEW_SESSION_POLICY_HINT_MESSAGES_ZH_CN,
  type NewSessionPolicyHintInput,
  type NewSessionPolicyHintMessageEntry,
  type NewSessionPolicyTranslate,
} from './new-session-policy-hint';

function createTranslatorFromMessages(
  messages: Record<string, NewSessionPolicyHintMessageEntry>,
): NewSessionPolicyTranslate {
  return (key, vars) => {
    const entry = messages[key];
    if (!entry) return key;
    return typeof entry === 'function' ? entry(vars) : entry;
  };
}

function hintInput(
  modelSource: NewSessionPolicyHintInput['modelSource'],
  effortSource: NewSessionPolicyHintInput['effortSource'] = 'model-default',
  effortMode: NewSessionPolicyHintInput['effortMode'] = 'default',
  reasoningEffort?: NewSessionPolicyHintInput['reasoningEffort'],
  policyUnavailable?: boolean,
): NewSessionPolicyHintInput {
  return {
    modelSource,
    effortSource,
    effortMode,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(policyUnavailable ? { policyUnavailable: true } : {}),
  };
}

describe('buildNewSessionPolicyHint', () => {
  const missingKeysTranslator: NewSessionPolicyTranslate = (key) => key;

  it('returns undefined when both model and effort are at defaults', () => {
    expect(buildNewSessionPolicyHint(undefined)).toBeUndefined();
    expect(
      buildNewSessionPolicyHint(
        hintInput('agent-default'),
        missingKeysTranslator,
      ),
    ).toBeUndefined();
  });

  it.each<[NewSessionPolicyHintInput, string]>([
    [hintInput('pinned-workspace'), 'Workspace default'],
    [hintInput('pinned-user'), 'User default'],
    [hintInput('last-used'), 'Last used model'],
    [hintInput('inherit'), 'From active session'],
    [
      hintInput(
        'unavailable-fallback',
        'model-default',
        'default',
        undefined,
        true,
      ),
      'Pinned model unavailable · using default',
    ],
  ])(
    'formats single-source model provenance hints with English fallback (%#)',
    (draft, expected) => {
      expect(buildNewSessionPolicyHint(draft, missingKeysTranslator)).toBe(
        expected,
      );
    },
  );

  it.each<[NewSessionPolicyHintInput, string]>([
    [
      hintInput('agent-default', 'policy-workspace', 'lowest', 'none'),
      'Workspace effort: Lowest',
    ],
    [
      hintInput('agent-default', 'policy-user', 'balanced', 'medium'),
      'User effort: Balanced',
    ],
    [
      hintInput('agent-default', 'last-used', 'last-used', 'xhigh'),
      'Last used effort: Extra High',
    ],
    [
      hintInput('agent-default', 'inherit', 'inherit', 'none'),
      'Inherited effort: Off',
    ],
  ])(
    'formats effort-only hints with clear scope/source attribution (%#)',
    (draft, expected) => {
      expect(buildNewSessionPolicyHint(draft, missingKeysTranslator)).toBe(
        expected,
      );
    },
  );

  it.each<[NewSessionPolicyHintInput, string]>([
    [
      hintInput('pinned-workspace', 'policy-workspace', 'lowest', 'none'),
      'Workspace default · Effort: Lowest',
    ],
    [
      hintInput('pinned-user', 'policy-user', 'highest', 'xhigh'),
      'User default · Effort: Highest',
    ],
    [
      hintInput('last-used', 'last-used', 'last-used', 'high'),
      'Last used model · Effort: High',
    ],
    [
      hintInput('inherit', 'inherit', 'inherit', 'default'),
      'From active session · Effort: On',
    ],
    [
      hintInput('pinned-user', 'policy-workspace', 'lowest', 'low'),
      'User default · Workspace effort: Lowest',
    ],
    [
      hintInput('pinned-workspace', 'last-used', 'last-used', 'high'),
      'Workspace default · Last used effort: High',
    ],
    [
      hintInput(
        'unavailable-fallback',
        'policy-workspace',
        'balanced',
        'medium',
        true,
      ),
      'Pinned model unavailable · using default · Workspace effort: Balanced',
    ],
  ])(
    'compacts combined hints when model and effort share provenance, and distinguishes mixed scopes (%#)',
    (draft, expected) => {
      expect(buildNewSessionPolicyHint(draft, missingKeysTranslator)).toBe(
        expected,
      );
    },
  );

  it.each<[NewSessionPolicyHintInput, string]>([
    [
      hintInput('pinned-workspace', 'policy-workspace', 'lowest', 'none'),
      '工作区默认 · 思考强度：最低',
    ],
    [
      hintInput('last-used', 'policy-user', 'high', 'high'),
      '上次使用模型 · 用户思考强度：高',
    ],
    [
      hintInput(
        'unavailable-fallback',
        'model-default',
        'default',
        undefined,
        true,
      ),
      '固定模型不可用 · 已回退默认',
    ],
  ])(
    'uses localized messages from the provided translator (including Chinese reference catalog) (%#)',
    (draft, expected) => {
      const zhTranslator = createTranslatorFromMessages({
        ...NEW_SESSION_POLICY_HINT_MESSAGES_ZH_CN,
        'reasoning.effort.high': '高',
        'reasoning.effort.none': '关闭',
      });
      expect(buildNewSessionPolicyHint(draft, zhTranslator)).toBe(expected);
    },
  );

  it.each<[NewSessionPolicyHintInput, string | undefined]>([
    [hintInput('agent-default', 'last-used', 'last-used'), undefined],
    [hintInput('pinned-workspace', 'inherit', 'inherit'), 'Workspace default'],
  ])(
    'never emits a dangling effort label when synthetic input omits reasoningEffort for dynamic modes (%#)',
    (draft, expected) => {
      expect(buildNewSessionPolicyHint(draft, missingKeysTranslator)).toBe(
        expected,
      );
    },
  );

  it('exports complete key list aligned with EN and ZH-CN reference message maps', () => {
    expect(Object.keys(NEW_SESSION_POLICY_HINT_MESSAGES_EN).sort()).toEqual(
      [...NEW_SESSION_POLICY_HINT_KEYS].sort(),
    );
    expect(Object.keys(NEW_SESSION_POLICY_HINT_MESSAGES_ZH_CN).sort()).toEqual(
      [...NEW_SESSION_POLICY_HINT_KEYS].sort(),
    );
  });

  it('keeps both policy modules completely free of daemon imports for managed-host isolation', () => {
    const files = [
      path.resolve(__dirname, './new-session-policy-hint.ts'),
      path.resolve(__dirname, '../utils/new-session-policy.ts'),
    ];
    for (const filePath of files) {
      const source = fs.readFileSync(filePath, 'utf8');
      expect(source).not.toMatch(/['"](?:\.\.\/)*daemon(?:\/|['"])/);
      expect(source).not.toMatch(/['"]@qwen-code\/sdk(?:\/daemon)?['"]/);
      expect(source).not.toMatch(
        /['"]@qwen-code\/web-shell\/daemon-react-sdk['"]/,
      );
    }
  });
});
