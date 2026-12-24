/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { computeHookKey } from '@qwen-code/qwen-code-core/hooks/hook-key.js';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import { needsMcpCheckout, needsStartupHooks } from './lazy-startup.js';

const command = {
  type: HookType.Command as const,
  command: 'fixture',
  name: 'example',
};
const SessionStart = [{ hooks: [command] }];

describe('startup dependencies', () => {
  it('defers empty groups and tool events without interpreting commands', () => {
    expect(
      needsStartupHooks({
        userHooks: {
          SessionStart: [],
          PreToolUse: SessionStart,
          PostToolUse: SessionStart,
          PostToolUseFailure: SessionStart,
          disabled: ['unused'],
        },
      }),
    ).toBe(false);
  });
  it.each([
    'SessionStart',
    'UserPromptSubmit',
    'Stop',
    'Notification',
    'Unknown',
  ])('preserves active %s', (event) => {
    expect(needsStartupHooks({ hooks: { [event]: SessionStart } })).toBe(true);
  });
  it('uses stable keys and honors the registry scope boundary', () => {
    const disabled = [computeHookKey(command, 'SessionStart')];
    expect(
      needsStartupHooks({
        userHooks: { SessionStart },
        systemHooks: { disabled },
      }),
    ).toBe(false);
    expect(
      needsStartupHooks({
        userHooks: { SessionStart },
        projectHooks: { disabled },
      }),
    ).toBe(true);
    expect(
      needsStartupHooks({
        projectHooks: { SessionStart, disabled: ['example'] },
      }),
    ).toBe(false);
    expect(
      needsStartupHooks({
        hooks: { SessionStart: [{ hooks: [{ ...command, enabled: false }] }] },
      }),
    ).toBe(false);
  });
  it('accepts only pure HTTP or SSE', () => {
    const httpUrl = 'https://example.invalid/mcp';
    expect(
      needsMcpCheckout({
        one: { httpUrl },
        two: { url: httpUrl, headers: { test: 'fixture' } },
      }),
    ).toBe(false);
    for (const server of [
      {},
      { command: 'fixture' },
      { httpUrl, cwd: '/tmp' },
      { httpUrl, args: [] },
      { httpUrl, url: httpUrl },
      { url: 'file:///tmp' },
      { httpUrl, command: 'fixture' },
      { tcp: 'ws://localhost' },
    ])
      expect(needsMcpCheckout({ one: { httpUrl }, two: server })).toBe(true);
  });
});
