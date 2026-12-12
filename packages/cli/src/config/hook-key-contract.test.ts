/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  computeHookKey,
  disabledHookEntries,
  removableDisabledHookEntries,
} from './hook-key.js';

describe('persistent hook identities', () => {
  it('pins the v1 command digest rather than comparing computed values', () => {
    expect(
      computeHookKey({ type: HookType.Command, command: 'echo hi' }, 'Stop'),
    ).toBe('v1:Stop:*:680a506a7592e1fb');
  });

  it('uses raw command and argument forms instead of expanded values', () => {
    const config = {
      type: HookType.Command,
      command: 'echo expanded',
      commandForDisplay: 'echo ${HOOK_VALUE}',
      args: ['/tmp/expanded/hook.sh'],
      argsForDisplay: ['${HOOK_ROOT}/hook.sh'],
    } as unknown as HookConfig;
    const raw = {
      type: HookType.Command,
      command: 'echo ${HOOK_VALUE}',
      args: ['${HOOK_ROOT}/hook.sh'],
    } as unknown as HookConfig;
    expect(computeHookKey(config, 'PreToolUse')).toBe(
      computeHookKey(raw, 'PreToolUse'),
    );
  });

  it('retains the function id in the v1 digest', () => {
    const callback = async () => undefined;
    const first = computeHookKey(
      {
        type: HookType.Function,
        id: 'first',
        callback,
        errorMessage: 'failed',
      },
      'Stop',
    );
    const second = computeHookKey(
      {
        type: HookType.Function,
        id: 'second',
        callback,
        errorMessage: 'failed',
      },
      'Stop',
    );
    expect(first).not.toBe(second);
    expect(first).toBe('v1:Stop:*:63c100a215d19b6d');
  });

  it('checks shared names differently from removable aliases', () => {
    const hooks = [
      { key: 'first', name: 'audit' },
      { key: 'first', name: 'other' },
      { key: 'second', name: 'audit' },
    ];
    expect(disabledHookEntries(hooks, { key: 'first' })).toEqual([
      'first',
      'audit',
      'other',
    ]);
    expect(removableDisabledHookEntries(hooks, { key: 'first' })).toEqual([
      'first',
      'other',
    ]);
  });
});
