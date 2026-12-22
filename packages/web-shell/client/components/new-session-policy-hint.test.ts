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

describe('buildNewSessionPolicyHint', () => {
  const missingKeysTranslator: NewSessionPolicyTranslate = (key) => key;

  it('returns undefined when both model and effort are at defaults', () => {
    expect(buildNewSessionPolicyHint(undefined)).toBeUndefined();
    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'agent-default',
          effortSource: 'model-default',
          effortMode: 'default',
        },
        missingKeysTranslator,
      ),
    ).toBeUndefined();
  });

  it('formats single-source model provenance hints with English fallback when i18n keys are missing', () => {
    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'pinned-workspace',
          effortSource: 'model-default',
          effortMode: 'default',
        },
        missingKeysTranslator,
      ),
    ).toBe('Workspace default');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'pinned-user',
          effortSource: 'model-default',
          effortMode: 'default',
        },
        missingKeysTranslator,
      ),
    ).toBe('User default');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'last-used',
          effortSource: 'model-default',
          effortMode: 'default',
        },
        missingKeysTranslator,
      ),
    ).toBe('Last used model');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'inherit',
          effortSource: 'model-default',
          effortMode: 'default',
        },
        missingKeysTranslator,
      ),
    ).toBe('From active session');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'unavailable-fallback',
          effortSource: 'model-default',
          effortMode: 'default',
          policyUnavailable: true,
        },
        missingKeysTranslator,
      ),
    ).toBe('Pinned model unavailable · using default');
  });

  it('formats effort-only hints with clear scope/source attribution', () => {
    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'agent-default',
          effortSource: 'policy-workspace',
          effortMode: 'lowest',
          reasoningEffort: 'none',
        },
        missingKeysTranslator,
      ),
    ).toBe('Workspace effort: Lowest');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'agent-default',
          effortSource: 'policy-user',
          effortMode: 'balanced',
          reasoningEffort: 'medium',
        },
        missingKeysTranslator,
      ),
    ).toBe('User effort: Balanced');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'agent-default',
          effortSource: 'last-used',
          effortMode: 'last-used',
          reasoningEffort: 'xhigh',
        },
        missingKeysTranslator,
      ),
    ).toBe('Last used effort: Extra High');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'agent-default',
          effortSource: 'inherit',
          effortMode: 'inherit',
          reasoningEffort: 'none',
        },
        missingKeysTranslator,
      ),
    ).toBe('Inherited effort: Off');
  });

  it('compacts combined hints when model and effort share provenance, and distinguishes mixed scopes', () => {
    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'pinned-workspace',
          effortSource: 'policy-workspace',
          effortMode: 'lowest',
          reasoningEffort: 'none',
        },
        missingKeysTranslator,
      ),
    ).toBe('Workspace default · Effort: Lowest');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'pinned-user',
          effortSource: 'policy-user',
          effortMode: 'highest',
          reasoningEffort: 'xhigh',
        },
        missingKeysTranslator,
      ),
    ).toBe('User default · Effort: Highest');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'last-used',
          effortSource: 'last-used',
          effortMode: 'last-used',
          reasoningEffort: 'high',
        },
        missingKeysTranslator,
      ),
    ).toBe('Last used model · Effort: High');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'inherit',
          effortSource: 'inherit',
          effortMode: 'inherit',
          reasoningEffort: 'default',
        },
        missingKeysTranslator,
      ),
    ).toBe('From active session · Effort: On');

    // Mixed scopes keep explicit effort source so provenance stays unambiguous
    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'pinned-user',
          effortSource: 'policy-workspace',
          effortMode: 'lowest',
          reasoningEffort: 'low',
        },
        missingKeysTranslator,
      ),
    ).toBe('User default · Workspace effort: Lowest');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'pinned-workspace',
          effortSource: 'last-used',
          effortMode: 'last-used',
          reasoningEffort: 'high',
        },
        missingKeysTranslator,
      ),
    ).toBe('Workspace default · Last used effort: High');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'unavailable-fallback',
          effortSource: 'policy-workspace',
          effortMode: 'balanced',
          reasoningEffort: 'medium',
          policyUnavailable: true,
        },
        missingKeysTranslator,
      ),
    ).toBe(
      'Pinned model unavailable · using default · Workspace effort: Balanced',
    );
  });

  it('uses localized messages from the provided translator (including Chinese reference catalog)', () => {
    const zhTranslator = createTranslatorFromMessages({
      ...NEW_SESSION_POLICY_HINT_MESSAGES_ZH_CN,
      'reasoning.effort.high': '高',
      'reasoning.effort.none': '关闭',
    });

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'pinned-workspace',
          effortSource: 'policy-workspace',
          effortMode: 'lowest',
          reasoningEffort: 'none',
        },
        zhTranslator,
      ),
    ).toBe('工作区默认 · 思考强度：最低');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'last-used',
          effortSource: 'policy-user',
          effortMode: 'high',
          reasoningEffort: 'high',
        },
        zhTranslator,
      ),
    ).toBe('上次使用模型 · 用户思考强度：高');

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'unavailable-fallback',
          effortSource: 'model-default',
          effortMode: 'default',
          policyUnavailable: true,
        },
        zhTranslator,
      ),
    ).toBe('默认模型不可用 · 已回退默认');
  });

  it('never emits a dangling effort label when synthetic input omits reasoningEffort for dynamic modes', () => {
    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'agent-default',
          effortSource: 'last-used',
          effortMode: 'last-used',
        },
        missingKeysTranslator,
      ),
    ).toBeUndefined();

    expect(
      buildNewSessionPolicyHint(
        {
          modelSource: 'pinned-workspace',
          effortSource: 'inherit',
          effortMode: 'inherit',
        },
        missingKeysTranslator,
      ),
    ).toBe('Workspace default');
  });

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
