/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { loadSettings, SettingScope } from './settings.js';
import {
  computeHookKey,
  ownDisabledHookEntries,
  removableDisabledHookEntries,
  resolveHookTarget,
} from './hook-key.js';
import { collectManagedHooks } from './hook-management.js';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
  type HookSettingsFixture,
} from '../test-utils/hook-settings-fixture.js';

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

  it('clears a non-settings hook name alias only when no different key shares it', () => {
    const extension = { key: 'v1:SessionStart:*:extension', name: 'alias' };
    expect(removableDisabledHookEntries([], extension)).toEqual([
      extension.key,
      extension.name,
    ]);
    expect(
      removableDisabledHookEntries(
        [extension, { key: 'v1:SessionStart:*:other', name: 'alias' }],
        extension,
      ),
    ).toEqual([extension.key]);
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

  it('reads only the own key and name, never a same-key sibling alias', () => {
    const hooks = [
      { key: 'first', name: 'audit' },
      { key: 'first', name: 'other' },
      { key: 'second', name: 'audit' },
    ];
    expect(ownDisabledHookEntries({ key: 'first', name: 'audit' })).toEqual([
      'first',
      'audit',
    ]);
    expect(ownDisabledHookEntries({ key: 'first' })).toEqual(['first']);
    expect(removableDisabledHookEntries(hooks, { key: 'first' })).toEqual([
      'first',
    ]);
    expect(
      removableDisabledHookEntries(hooks, { key: 'first', name: 'audit' }),
    ).toEqual(['first']);
    expect(
      removableDisabledHookEntries(hooks, { key: 'first', name: 'other' }),
    ).toEqual(['first', 'other']);
  });

  it('prunes only the key form when runtime identities are unknown', () => {
    const extension = { key: 'v1:SessionStart:*:extension', name: 'alias' };
    expect(removableDisabledHookEntries([], extension, false)).toEqual([
      extension.key,
    ]);
    expect(removableDisabledHookEntries([], extension)).toEqual([
      extension.key,
      extension.name,
    ]);
  });
});

describe('settings-backed environment identities', () => {
  let fixture: HookSettingsFixture;

  beforeEach(() => {
    fixture = createHookSettingsFixture('hook-key-raw-settings-');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fixture.dispose();
  });

  it('keeps the same real parsed keys when the environment changes', () => {
    vi.stubEnv('HOOK_KEY_VALUE', 'first-value');
    vi.stubEnv('HOOK_KEY_BINARY', 'first-binary');
    const raw = [
      commandHook('echo ${HOOK_KEY_VALUE}'),
      commandHook('${HOOK_KEY_BINARY}', { args: ['fixed'] }),
    ];
    fixture.writeUser({ hooks: hookBlock('Stop', raw) });
    const settings = loadSettings(fixture.workspace, {
      workspaceTrusted: true,
    });
    const before = collectManagedHooks(settings).hooks;
    expect(before.map((hook) => hook.config)).toMatchObject([
      { type: HookType.Command, command: 'echo first-value' },
      { type: HookType.Command, command: 'first-binary' },
    ]);
    vi.stubEnv('HOOK_KEY_VALUE', 'second-value');
    vi.stubEnv('HOOK_KEY_BINARY', 'second-binary');
    expect(settings.reloadScopesFromDiskAtomically([SettingScope.User])).toBe(
      true,
    );
    const after = collectManagedHooks(settings).hooks;
    expect(after.map((hook) => hook.config)).toMatchObject([
      { type: HookType.Command, command: 'echo second-value' },
      { type: HookType.Command, command: 'second-binary' },
    ]);
    expect(after.map((hook) => hook.key)).toEqual(
      before.map((hook) => hook.key),
    );
    const onDisk = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(
      (onDisk['Stop'] as Array<Record<string, unknown>>)[0]!['hooks'],
    ).toEqual(raw);
  });

  it('never matches an empty target string against a sole hook', () => {
    expect(
      resolveHookTarget(
        [{ key: 'v1:Stop:*:0123456789abcdef', name: 'only' }],
        '',
      ),
    ).toEqual({ ok: false, reason: 'not-found', candidates: [] });
  });
});
