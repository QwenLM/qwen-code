/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  readNonPermissionRuleProviders,
  readPermissionRuleSet,
} from './permission-settings.js';

describe('permission-settings', () => {
  it('readPermissionRuleSet reads only settings.permissions arrays', () => {
    const rules = readPermissionRuleSet({
      permissions: { allow: ['Bash(git *)'], deny: ['Bash(rm *)'] },
      tools: { allowed: ['Bash(python:*)'], exclude: ['Bash(curl *)'] },
    });
    expect(rules).toEqual({
      allow: ['Bash(git *)'],
      ask: [],
      deny: ['Bash(rm *)'],
    });
  });

  it('readNonPermissionRuleProviders collects legacy tools.allowed/exclude and argv lists', () => {
    const providers = readNonPermissionRuleProviders(
      {
        tools: {
          allowed: ['Bash(python:*)', 42, ''],
          exclude: ['Bash(rm *)'],
        },
      },
      {
        argvAllowedTools: ['Agent(review)'],
        argvExcludeTools: ['Bash(curl *)'],
      },
    );
    expect([...(providers.allow ?? [])]).toEqual([
      'Bash(python:*)',
      'Agent(review)',
    ]);
    expect([...(providers.deny ?? [])]).toEqual(['Bash(rm *)', 'Bash(curl *)']);
    expect(providers.ask).toBeUndefined();
  });

  it('readNonPermissionRuleProviders ignores settings.tools under bareOrSafeMode while keeping argv lists', () => {
    const providers = readNonPermissionRuleProviders(
      {
        tools: {
          allowed: ['Bash(python:*)'],
          exclude: ['Bash(rm *)'],
        },
      },
      {
        bareOrSafeMode: true,
        argvAllowedTools: ['Agent(review)'],
        argvExcludeTools: ['Bash(curl *)'],
      },
    );
    expect([...(providers.allow ?? [])]).toEqual(['Agent(review)']);
    expect([...(providers.deny ?? [])]).toEqual(['Bash(curl *)']);
  });

  it('readNonPermissionRuleProviders trims padded entries to match parseRule(raw).raw', () => {
    const providers = readNonPermissionRuleProviders(
      {
        tools: {
          allowed: [' Bash(python:*) ', '   '],
          exclude: ['\tBash(rm -rf:*)\n'],
        },
      },
      {
        argvAllowedTools: [' Bash(node:*) '],
        argvExcludeTools: [' Bash(curl:*) '],
      },
    );
    expect([...(providers.allow ?? [])]).toEqual([
      'Bash(python:*)',
      'Bash(node:*)',
    ]);
    expect([...(providers.deny ?? [])]).toEqual([
      'Bash(rm -rf:*)',
      'Bash(curl:*)',
    ]);
  });
});
