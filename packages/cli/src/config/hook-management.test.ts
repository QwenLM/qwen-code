/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HookEventName,
  HooksConfigSource,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { loadSettings, SettingScope } from './settings.js';
import type { LoadedSettings } from './settings.js';
import {
  addDisabledEntry,
  collectManagedHooks,
  computeHookKey,
  dedupeEntries,
  disabledEntryUnion,
  findManagedHookForRuntimeRow,
  hookKeyForRuntimeRow,
  removeDisabledEntries,
  removeDisabledEntriesFromSettings,
  removeHookFromSettings,
  resolveHookTarget,
  scopesStillDisabling,
  toggleHookDisabled,
  writeDisabledEntries,
} from './hook-management.js';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
  type HookSettingsFixture,
} from '../test-utils/hook-settings-fixture.js';

const settingsOf = (fixture: HookSettingsFixture) =>
  loadSettings(fixture.workspace, {
    skipLoadEnvironment: true,
    workspaceTrusted: true,
  });

describe('computeHookKey', () => {
  it('uses the v1 event matcher digest format', () => {
    const key = computeHookKey(
      commandHook('echo hi') as unknown as HookConfig,
      'PreToolUse',
      'Bash',
    );
    expect(key).toMatch(/^v1:PreToolUse:Bash:[0-9a-f]{16}$/);
    expect(key).toBe('v1:PreToolUse:Bash:680a506a7592e1fb');
  });

  it('defaults a missing or empty matcher to a star', () => {
    const config = commandHook('echo hi') as unknown as HookConfig;
    expect(computeHookKey(config, 'Stop', undefined)).toBe(
      computeHookKey(config, 'Stop', ''),
    );
    expect(computeHookKey(config, 'Stop', undefined)).toContain(':Stop:*:');
  });

  it('is stable across display-only fields', () => {
    const base = computeHookKey(
      commandHook('echo hi') as unknown as HookConfig,
      'Stop',
      undefined,
    );
    const renamed = computeHookKey(
      commandHook('echo hi', {
        name: 'other',
        description: 'other',
        statusMessage: 'other',
      }) as unknown as HookConfig,
      'Stop',
      undefined,
    );
    expect(renamed).toBe(base);
  });

  it('separates exec form from shell form and different args', () => {
    const shell = computeHookKey(
      commandHook('echo hi') as unknown as HookConfig,
      'Stop',
      undefined,
    );
    const exec = computeHookKey(
      commandHook('echo', { args: ['hi'] }) as unknown as HookConfig,
      'Stop',
      undefined,
    );
    const otherArgs = computeHookKey(
      commandHook('echo', { args: ['bye'] }) as unknown as HookConfig,
      'Stop',
      undefined,
    );
    expect(new Set([shell, exec, otherArgs]).size).toBe(3);
  });

  it('keys http, prompt and function hooks by their literal', () => {
    const http = computeHookKey(
      {
        type: HookType.Http,
        url: 'https://example.invalid/a',
      } as HookConfig,
      'Stop',
      undefined,
    );
    const otherHttp = computeHookKey(
      {
        type: HookType.Http,
        url: 'https://example.invalid/b',
      } as HookConfig,
      'Stop',
      undefined,
    );
    const prompt = computeHookKey(
      {
        type: HookType.Prompt,
        prompt: 'check',
      } as HookConfig,
      'Stop',
      undefined,
    );
    const fn = computeHookKey(
      {
        type: HookType.Function,
        id: 'fn-1',
      } as HookConfig,
      'Stop',
      undefined,
    );
    const fnByName = computeHookKey(
      {
        type: HookType.Function,
        name: 'fn-1',
      } as HookConfig,
      'Stop',
      undefined,
    );
    expect(http).not.toBe(otherHttp);
    expect(prompt).toMatch(/^v1:Stop:\*:[0-9a-f]{16}$/);
    expect(fn).toBe(fnByName);
  });
});

describe('hook management with real settings files', () => {
  let fixture: HookSettingsFixture;

  beforeEach(() => {
    fixture = createHookSettingsFixture();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fixture.dispose();
  });

  it('lists hooks from the user and workspace scopes with their state', () => {
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [commandHook('echo user')], 'Bash'),
    });
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo project')]),
    });
    const { hooks, disableAllHooks } = collectManagedHooks(settingsOf(fixture));
    expect(hooks).toHaveLength(2);
    expect(disableAllHooks).toBe(false);
    const user = hooks.find((hook) => hook.scope === SettingScope.User);
    expect(user).toMatchObject({
      eventName: 'PreToolUse',
      matcher: 'Bash',
      disabled: false,
    });
    expect(user?.key).toMatch(/^v1:PreToolUse:Bash:/);
    expect(
      hooks.find((hook) => hook.scope === SettingScope.Workspace)?.key,
    ).toMatch(/^v1:Stop:\*:/);
  });

  it('skips malformed definitions and non-event keys', () => {
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [commandHook('echo ok')]),
        notifications: [{ hooks: [commandHook('echo ignored')] }],
        NotAnEvent: [{ hooks: [commandHook('echo ignored')] }],
        PreToolUse: [
          { hooks: [{ type: 'command' }] },
          { hooks: [commandHook('echo valid')] },
          { hooks: [{ type: 'command', command: 'echo bad', args: 'nope' }] },
          { nope: true },
        ],
      },
    });
    const { hooks } = collectManagedHooks(settingsOf(fixture));
    expect(hooks.map((hook) => hook.displayText)).toEqual([
      'echo ok',
      'echo valid',
    ]);
  });

  it('unions disabled entries by scope rules (workspace scopes project hooks only) and matches by name', () => {
    const projectKey = computeHookKey(
      commandHook('echo project') as unknown as HookConfig,
      'Stop',
      undefined,
    );
    const userKey = computeHookKey(
      commandHook('echo user') as unknown as HookConfig,
      'Stop',
      undefined,
    );
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [
          commandHook('echo user'),
          commandHook('echo named', { name: 'named-hook' }),
        ]),
        disabled: ['named-hook'],
      },
    });
    fixture.writeWorkspace({
      hooks: {
        ...hookBlock('Stop', [commandHook('echo project')]),
        disabled: [projectKey, userKey],
      },
    });
    const { hooks } = collectManagedHooks(settingsOf(fixture));
    const userEntry = hooks.find((hook) => hook.key === userKey)!;
    const namedEntry = hooks.find((hook) => hook.name === 'named-hook')!;
    const projectEntry = hooks.find((hook) => hook.key === projectKey)!;
    expect(userEntry.disabled).toBe(false);
    expect(namedEntry.disabled).toBe(true);
    expect(projectEntry.disabled).toBe(true);
  });

  it('recognizes per-hook enabled: false and ignores empty disabled strings', () => {
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [
          { ...commandHook('echo off'), enabled: false },
          commandHook('echo empty-name', { name: '' }),
        ]),
        disabled: [''],
      },
    });
    const { hooks } = collectManagedHooks(settingsOf(fixture));
    expect(hooks[0]).toMatchObject({
      disabled: true,
      disabledByConfig: true,
      disabledByList: false,
    });
    expect(hooks[1]).toMatchObject({
      disabled: false,
      disabledByConfig: false,
      disabledByList: false,
    });
  });

  it('resolves an exact key, a unique prefix and a unique name', () => {
    fixture.writeUser({
      hooks: hookBlock('Stop', [
        commandHook('echo one', { name: 'first' }),
        commandHook('echo two', { name: 'second' }),
      ]),
    });
    const { hooks } = collectManagedHooks(settingsOf(fixture));
    const [one, two] = hooks;
    expect(resolveHookTarget(hooks, one!.key)).toMatchObject({
      ok: true,
      hook: { key: one!.key },
    });
    expect(resolveHookTarget(hooks, one!.key.slice(0, -1))).toMatchObject({
      ok: true,
      hook: { key: one!.key },
    });
    expect(resolveHookTarget(hooks, 'second')).toMatchObject({
      ok: true,
      hook: { key: two!.key },
    });
  });

  it('refuses an ambiguous prefix and an ambiguous name', () => {
    fixture.writeUser({
      hooks: hookBlock('Stop', [commandHook('echo one', { name: 'same' })]),
    });
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo two', { name: 'same' })]),
    });
    const { hooks } = collectManagedHooks(settingsOf(fixture));
    // Both keys share the event and matcher prefix; only the digest differs.
    const sharedPrefix = 'v1:Stop:*:';
    expect(hooks.every((hook) => hook.key.startsWith(sharedPrefix))).toBe(true);
    expect(resolveHookTarget(hooks, sharedPrefix)).toMatchObject({
      ok: false,
      reason: 'ambiguous',
    });
    expect(resolveHookTarget(hooks, 'same')).toMatchObject({
      ok: false,
      reason: 'ambiguous',
    });
    expect(resolveHookTarget(hooks, 'absent')).toMatchObject({
      ok: false,
      reason: 'not-found',
    });
  });

  it('lets an exact key win when two scopes define the same hook', () => {
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo same')]) });
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo same')]),
    });
    const { hooks } = collectManagedHooks(settingsOf(fixture));
    expect(hooks).toHaveLength(2);
    expect(hooks[0]!.key).toBe(hooks[1]!.key);
    expect(resolveHookTarget(hooks, hooks[0]!.key)).toMatchObject({ ok: true });
  });

  it('deduplicates entries preserving first-seen order', () => {
    expect(dedupeEntries(['b', 'a', 'b'])).toEqual(['b', 'a']);
    expect(addDisabledEntry(['a'], 'a')).toEqual(['a']);
    expect(addDisabledEntry(['a'], 'b')).toEqual(['a', 'b']);
    expect(removeDisabledEntries(['a', 'b', 'c'], ['b'])).toEqual(['a', 'c']);
  });

  it('keeps externally injected entries and removes the key when empty', () => {
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [commandHook('echo user')]),
        disabled: ['external-entry'],
      },
    });
    const settings = settingsOf(fixture);
    const { hooks } = collectManagedHooks(settings);
    writeDisabledEntries(
      settings,
      SettingScope.User,
      addDisabledEntry(['external-entry'], hooks[0]!.key),
    );
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['external-entry', hooks[0]!.key]);
    writeDisabledEntries(settings, SettingScope.User, []);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toBeUndefined();
  });

  it('toggles into the user scope and clears the name form on enable', () => {
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [commandHook('echo user', { name: 'named' })]),
        disabled: ['named'],
      },
    });
    const settings = settingsOf(fixture);
    const { hooks } = collectManagedHooks(settings);
    const hook = hooks[0]!;
    expect(hook.disabled).toBe(true);
    expect(
      toggleHookDisabled(settings, { key: hook.key, name: 'named' }, []),
    ).toBe(false);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toBeUndefined();
    expect(
      toggleHookDisabled(settings, { key: hook.key, name: 'named' }, []),
    ).toBe(true);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([hook.key]);
  });

  it('can enable a non-settings hook disabled only by its name', () => {
    fixture.writeUser({ hooks: { disabled: ['extension-alias'] } });
    const settings = settingsOf(fixture);
    const target = {
      key: 'v1:SessionStart:*:extension',
      name: 'extension-alias',
    };
    expect(toggleHookDisabled(settings, target, [])).toBe(false);
    expect(fixture.readUser()['hooks']).toBeUndefined();
  });

  it('keeps a name alias when the runtime identities were never enumerated', () => {
    fixture.writeUser({ hooks: { disabled: ['extension-alias'] } });
    const settings = settingsOf(fixture);
    const target = {
      key: 'v1:SessionStart:*:extension',
      name: 'extension-alias',
    };
    // The alias survives, so the row remains disabled and the caller reports
    // the surviving scope instead of claiming an enable.
    expect(toggleHookDisabled(settings, target)).toBe(true);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['extension-alias']);
  });

  it('keeps resolved disabled state after writing raw placeholders', () => {
    const keyB = computeHookKey(
      commandHook('echo b') as unknown as HookConfig,
      'Stop',
      undefined,
    );
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [commandHook('echo a'), commandHook('echo b')]),
        disabled: ['${HOOK_B_DISABLED}'],
      },
    });
    vi.stubEnv('HOOK_B_DISABLED', keyB);
    const settings = settingsOf(fixture);
    const hooks = collectManagedHooks(settings).hooks;
    const hookA = hooks.find((hook) => hook.key !== keyB)!;
    expect(hooks.find((hook) => hook.key === keyB)?.disabled).toBe(true);

    expect(toggleHookDisabled(settings, { key: hookA.key })).toBe(true);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['${HOOK_B_DISABLED}', hookA.key]);
    expect(
      collectManagedHooks(settings).hooks.find((hook) => hook.key === keyB)
        ?.disabled,
    ).toBe(true);

    expect(toggleHookDisabled(settings, { key: keyB })).toBe(false);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([hookA.key]);
  });

  it('preserves raw disabled placeholders when toggling and re-enabling', () => {
    const key = computeHookKey(
      commandHook('echo user') as unknown as HookConfig,
      'Stop',
      undefined,
    );
    vi.stubEnv('HOOK_DISABLE_BY_KEY', key);
    vi.stubEnv('HOOK_DISABLE_BY_NAME', 'named');
    vi.stubEnv('HOOK_DISABLE_UNRELATED', 'expanded-secret');
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [commandHook('echo user', { name: 'named' })]),
        disabled: [
          '${HOOK_DISABLE_BY_KEY}',
          '${HOOK_DISABLE_BY_NAME}',
          '${HOOK_DISABLE_UNRELATED}',
          'external-entry',
        ],
      },
    });
    const settings = settingsOf(fixture);
    const { hooks } = collectManagedHooks(settings);
    const hook = hooks[0]!;
    expect(hook.disabled).toBe(true);

    expect(toggleHookDisabled(settings, { key, name: 'named' }, [])).toBe(
      false,
    );
    const enabled = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(enabled['disabled']).toEqual([
      '${HOOK_DISABLE_UNRELATED}',
      'external-entry',
    ]);

    expect(toggleHookDisabled(settings, { key, name: 'named' }, [])).toBe(true);
    const disabled = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(disabled['disabled']).toEqual([
      '${HOOK_DISABLE_UNRELATED}',
      'external-entry',
      key,
    ]);
    expect(JSON.stringify(fixture.readUser())).not.toContain('expanded-secret');
  });

  it('reports the scopes that still disable a project hook after a user enable', () => {
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo project')]),
    });
    const settings = settingsOf(fixture);
    const { hooks } = collectManagedHooks(settings);
    const hook = hooks[0]!;
    writeDisabledEntries(settings, SettingScope.User, [hook.key]);
    writeDisabledEntries(settings, SettingScope.Workspace, [hook.key]);
    writeDisabledEntries(settings, SettingScope.User, []);
    expect(scopesStillDisabling(settings, hook)).toEqual([
      SettingScope.Workspace,
    ]);
  });

  it('does not treat a workspace hooks.disabled entry as disabling a user hook on toggle', () => {
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo user')]) });
    const settings = settingsOf(fixture);
    const { hooks } = collectManagedHooks(settings);
    const hook = hooks[0]!;
    writeDisabledEntries(settings, SettingScope.Workspace, [hook.key]);
    expect(scopesStillDisabling(settings, hook)).toEqual([]);
    // Toggling the user hook disables it in user scope instead of editing workspace.
    expect(
      toggleHookDisabled(settings, {
        key: hook.key,
        source: HooksConfigSource.User,
      }),
    ).toBe(true);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([hook.key]);
    expect(
      (fixture.readWorkspace()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([hook.key]);
  });

  it('re-enables a hook disabled only in workspace settings', () => {
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo user')]) });
    const settings = settingsOf(fixture);
    const { hooks } = collectManagedHooks(settings);
    const hook = hooks[0]!;
    writeDisabledEntries(settings, SettingScope.Workspace, [hook.key]);
    expect(toggleHookDisabled(settings, { key: hook.key })).toBe(false);
    expect(
      (
        fixture.readWorkspace()['hooks'] as Record<string, unknown> | undefined
      )?.['disabled'],
    ).toBeUndefined();
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toBeUndefined();
  });

  it('treats a minimal settings projection as having no disabled entries', () => {
    const settings = {
      merged: { hooks: { disabled: ['merged-only-entry'] } },
    } as unknown as LoadedSettings;
    expect(disabledEntryUnion(settings)).toEqual(new Set());
  });

  it('persists a user-scope toggle in an untrusted workspace', () => {
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo user')]) });
    const settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: false,
    });
    expect(settings.isTrusted).toBe(false);
    const { hooks } = collectManagedHooks(settings);
    const hook = hooks[0]!;
    expect(toggleHookDisabled(settings, { key: hook.key })).toBe(true);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([hook.key]);
  });

  it('removes one hook and keeps its sibling and unrelated keys', () => {
    fixture.writeUser({
      hooks: hookBlock('Stop', [
        commandHook('echo keep'),
        commandHook('echo drop'),
      ]),
      model: { name: 'keep-me' },
    });
    const settings = settingsOf(fixture);
    const { hooks } = collectManagedHooks(settings);
    removeHookFromSettings(settings, hooks[1]!);
    const raw = fixture.readUser();
    expect(raw['model']).toEqual({ name: 'keep-me' });
    expect(
      (
        (raw['hooks'] as Record<string, unknown>)['Stop'] as Array<
          Record<string, unknown>
        >
      )[0]!['hooks'],
    ).toEqual([commandHook('echo keep')]);
  });

  it('drops the definition and the event key when they empty', () => {
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [commandHook('echo only')]),
        ...hookBlock('PreToolUse', [commandHook('echo other')]),
      },
    });
    const settings = settingsOf(fixture);
    const { hooks } = collectManagedHooks(settings);
    removeHookFromSettings(
      settings,
      hooks.find((hook) => hook.eventName === 'Stop')!,
    );
    const rawHooks = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(rawHooks['Stop']).toBeUndefined();
    expect(rawHooks['PreToolUse']).toBeDefined();
  });

  it('refuses to remove a system hook', () => {
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo user')]) });
    const settings = settingsOf(fixture);
    const { hooks } = collectManagedHooks(settings);
    expect(() =>
      removeHookFromSettings(settings, {
        ...hooks[0]!,
        scope: SettingScope.System,
      }),
    ).toThrow(/administrator-owned/);
  });

  it('never writes an expanded environment value back to the file', () => {
    vi.stubEnv('HOOK_MGMT_TOKEN', 'resolved-secret');
    fixture.writeUser({
      hooks: hookBlock('Stop', [
        commandHook('echo ${HOOK_MGMT_TOKEN}'),
        commandHook('echo drop'),
      ]),
    });
    const settings = loadSettings(fixture.workspace, {
      workspaceTrusted: true,
    });
    const { hooks } = collectManagedHooks(settings);
    expect(hooks[0]!.displayText).toContain('resolved-secret');
    removeHookFromSettings(settings, hooks[1]!);
    const rawHooks = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(JSON.stringify(rawHooks)).toContain('${HOOK_MGMT_TOKEN}');
    expect(JSON.stringify(rawHooks)).not.toContain('resolved-secret');
  });

  it('does not rebind a stale runtime row onto a sole replacement hook', () => {
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo old')]) });
    const settings = settingsOf(fixture);
    const staleRow = {
      source: HooksConfigSource.User,
      eventName: HookEventName.Stop,
      config: commandHook('echo old') as unknown as HookConfig,
    };
    expect(
      hookKeyForRuntimeRow(collectManagedHooks(settings).hooks, staleRow),
    ).toBe(
      computeHookKey(
        commandHook('echo old') as unknown as HookConfig,
        'Stop',
        undefined,
      ),
    );
    fixture.writeUser({
      hooks: hookBlock('Stop', [commandHook('echo replacement')]),
    });
    expect(settings.reloadScopesFromDiskAtomically([SettingScope.User])).toBe(
      true,
    );
    expect(
      hookKeyForRuntimeRow(collectManagedHooks(settings).hooks, staleRow),
    ).toBeUndefined();
  });

  it('ignores hooks.disabled in an untrusted workspace and never edits it on toggle', () => {
    const userHook = commandHook('echo my-guard');
    const userKey = computeHookKey(
      userHook as unknown as HookConfig,
      'Stop',
      undefined,
    );
    fixture.writeUser({ hooks: hookBlock('Stop', [userHook]) });
    fixture.writeWorkspace({ hooks: { disabled: [userKey] } });
    const untrusted = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: false,
    });
    expect(disabledEntryUnion(untrusted).has(userKey)).toBe(false);
    expect(scopesStillDisabling(untrusted, { key: userKey })).toEqual([]);
    expect(collectManagedHooks(untrusted).hooks[0]?.disabled).toBe(false);
    const wsBefore = fixture.readWorkspace();
    expect(toggleHookDisabled(untrusted, { key: userKey })).toBe(true);
    expect(fixture.readWorkspace()).toEqual(wsBefore);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([userKey]);
  });

  it('matches an empty-string matcher definition when the runtime row omits matcher', () => {
    vi.stubEnv('MATCHER_EMPTY_VAR', 'expanded-value');
    fixture.writeUser({
      hooks: {
        PreToolUse: [
          {
            matcher: '',
            hooks: [commandHook('echo ${MATCHER_EMPTY_VAR}')],
          },
        ],
      },
    });
    const settings = loadSettings(fixture.workspace, {
      workspaceTrusted: true,
    });
    const expectedRawKey = computeHookKey(
      commandHook('echo ${MATCHER_EMPTY_VAR}') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    expect(
      hookKeyForRuntimeRow(collectManagedHooks(settings).hooks, {
        source: HooksConfigSource.User,
        eventName: HookEventName.PreToolUse,
        config: commandHook('echo expanded-value') as unknown as HookConfig,
      }),
    ).toBe(expectedRawKey);
  });

  it('keeps distinct empty-matcher and omitted-matcher definitions without cross-binding on collision', () => {
    const healthyRaw = commandHook('echo healthy', { name: 'shared' });
    const brokenRaw = commandHook('/Deps/dev/missing-hook', { name: 'shared' });
    fixture.writeUser({
      hooks: {
        PreToolUse: [
          { matcher: '', hooks: [healthyRaw] },
          { hooks: [brokenRaw] },
        ],
      },
    });
    const settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const collected = collectManagedHooks(settings);
    expect(collected.hooks).toHaveLength(2);
    expect(
      collected.hooks.filter((hook) => hook.health.status === 'broken'),
    ).toHaveLength(1);
    const healthyKey = computeHookKey(
      healthyRaw as unknown as HookConfig,
      'PreToolUse',
      '',
    );
    const brokenKey = computeHookKey(
      brokenRaw as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    expect(healthyKey).not.toBe(brokenKey);
    const keyForRow = (raw: unknown) =>
      hookKeyForRuntimeRow(collected.hooks, {
        source: HooksConfigSource.User,
        eventName: HookEventName.PreToolUse,
        config: raw as HookConfig,
      });
    expect(keyForRow(brokenRaw)).toBe(brokenKey);
    expect(keyForRow(healthyRaw)).toBe(healthyKey);
  });

  it('keeps raw/resolved disabled index alignment when an earlier env placeholder expands to empty string', () => {
    vi.stubEnv('R8_EMPTY_VAR', '');
    vi.stubEnv('R8_TARGET_VAR', 'v1:Stop:*:target0000000000');
    const keepKey = 'v1:Stop:*:keep000000000000';
    fixture.writeUser({
      hooks: {
        disabled: ['${R8_EMPTY_VAR}', keepKey, '${R8_TARGET_VAR}'],
      },
    });
    const settings = loadSettings(fixture.workspace, {
      workspaceTrusted: true,
    });
    removeDisabledEntriesFromSettings(settings, SettingScope.User, [
      'v1:Stop:*:target0000000000',
    ]);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['${R8_EMPTY_VAR}', keepKey]);
  });

  it('does not edit workspace hooks.disabled when removing a user hook', () => {
    const userHook = commandHook('echo my-user-hook', { name: 'shared-guard' });
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [userHook]),
        disabled: ['shared-guard'],
      },
    });
    fixture.writeWorkspace({
      hooks: {
        disabled: ['shared-guard'],
      },
    });
    const settings = settingsOf(fixture);
    const target = collectManagedHooks(settings).hooks[0]!;
    const wsBefore = fixture.readWorkspace();
    // Without the runtime identities a name alias may still disable an
    // extension or session hook, so only the key form is pruned.
    removeHookFromSettings(settings, target);
    const userHooks = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(userHooks['Stop']).toBeUndefined();
    expect(userHooks['disabled']).toEqual(['shared-guard']);
    expect(fixture.readWorkspace()).toEqual(wsBefore);
  });

  it('prunes an orphaned name alias once the runtime identities are enumerated', () => {
    const userHook = commandHook('echo my-user-hook', { name: 'shared-guard' });
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [userHook]),
        disabled: ['shared-guard'],
      },
    });
    fixture.writeWorkspace({ hooks: { disabled: ['shared-guard'] } });
    const settings = settingsOf(fixture);
    const target = collectManagedHooks(settings).hooks[0]!;
    const wsBefore = fixture.readWorkspace();
    removeHookFromSettings(settings, target, undefined, []);
    expect(fixture.readUser()['hooks']).toBeUndefined();
    expect(fixture.readWorkspace()).toEqual(wsBefore);
  });

  it('keeps a name alias that still disables an extension hook', () => {
    const userHook = commandHook('echo audit', { name: 'audit' });
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [userHook]),
        disabled: ['audit'],
      },
    });
    const settings = settingsOf(fixture);
    const target = collectManagedHooks(settings).hooks[0]!;
    removeHookFromSettings(settings, target, undefined, [
      { key: 'v1:Stop:*:extension000000', name: 'audit' },
    ]);
    const userHooks = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(userHooks['Stop']).toBeUndefined();
    expect(userHooks['disabled']).toEqual(['audit']);
  });

  it('reads a row state by its own name, never a same-key sibling alias', () => {
    const userHook = commandHook('npm run lint', { name: 'lint-user' });
    const wsHook = commandHook('npm run lint', { name: 'lint-ws' });
    fixture.writeUser({
      hooks: {
        ...hookBlock('Stop', [userHook]),
        disabled: ['lint-user'],
      },
    });
    fixture.writeWorkspace({ hooks: hookBlock('Stop', [wsHook]) });
    const settings = settingsOf(fixture);
    const { hooks } = collectManagedHooks(settings);
    const workspaceRow = hooks.find(
      (hook) => hook.scope === SettingScope.Workspace,
    )!;
    const wsBefore = fixture.readWorkspace();
    expect(workspaceRow.disabledByList).toBe(false);
    expect(scopesStillDisabling(settings, workspaceRow)).toEqual([]);

    expect(toggleHookDisabled(settings, workspaceRow)).toBe(true);
    const userHooks = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(userHooks['disabled']).toEqual(['lint-user', workspaceRow.key]);
    expect(fixture.readWorkspace()).toEqual(wsBefore);
    expect(scopesStillDisabling(settings, workspaceRow)).toEqual([
      SettingScope.User,
    ]);
  });

  it('protects disabled entries when one hook name equals another hook key', () => {
    const hookA = commandHook('echo user-guard');
    const keyA = computeHookKey(
      hookA as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    const hookB = commandHook('echo ws-decoy', { name: keyA });
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [hookA]),
        disabled: [keyA],
      },
    });
    fixture.writeWorkspace({
      hooks: hookBlock('PreToolUse', [hookB]),
    });
    const settings = settingsOf(fixture);
    const wsTarget = collectManagedHooks(settings).hooks.find(
      (hook) => hook.scope === SettingScope.Workspace,
    )!;
    // Removing or toggling hookB (whose name === keyA) must not delete keyA from user hooks.disabled.
    removeHookFromSettings(settings, wsTarget);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([keyA]);

    // Reverse: removing hookA while hookB (name === keyA) remains must not delete keyA either.
    fixture.writeWorkspace({
      hooks: hookBlock('PreToolUse', [hookB]),
    });
    const reloaded = settingsOf(fixture);
    const userTarget = collectManagedHooks(reloaded).hooks.find(
      (hook) => hook.scope === SettingScope.User,
    )!;
    removeHookFromSettings(reloaded, userTarget);
    expect(
      (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([keyA]);
  });

  it('does not hijack a coerced non-string name row onto a different-command sibling sharing that string name', () => {
    vi.stubEnv('R12_CMD_A', 'expanded-a');
    vi.stubEnv('R12_CMD_B', 'expanded-b');
    const hook1 = commandHook('echo ${R12_CMD_A}', { name: '123' });
    const hook2 = commandHook('echo ${R12_CMD_B}', {
      name: 123 as unknown as string,
    });
    const key2 = computeHookKey(
      commandHook('echo ${R12_CMD_B}') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({ hooks: hookBlock('PreToolUse', [hook1, hook2]) });
    const settings = loadSettings(fixture.workspace, {
      workspaceTrusted: true,
    });
    const managed = collectManagedHooks(settings).hooks;
    const matched = findManagedHookForRuntimeRow(managed, {
      source: HooksConfigSource.User,
      eventName: HookEventName.PreToolUse,
      config: {
        type: HookType.Command,
        command: 'echo expanded-b',
        name: '123',
      },
    });
    expect(matched?.key).toBe(key2);
    expect(matched?.name).toBeUndefined();
  });

  it('does not hijack a row whose placeholder resolves equal to a sibling but keeps a distinct raw spelling', () => {
    vi.stubEnv('R13_VAR_A', 'same');
    vi.stubEnv('R13_VAR_B', 'same');
    const hook1 = commandHook('echo ${R13_VAR_A}', { name: '123' });
    const hook2 = commandHook('echo ${R13_VAR_B}', {
      name: 123 as unknown as string,
    });
    const key1 = computeHookKey(
      commandHook('echo ${R13_VAR_A}') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    const key2 = computeHookKey(
      commandHook('echo ${R13_VAR_B}') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    expect(key1).not.toBe(key2);
    fixture.writeUser({ hooks: hookBlock('PreToolUse', [hook1, hook2]) });
    const settings = loadSettings(fixture.workspace, {
      workspaceTrusted: true,
    });
    const managed = collectManagedHooks(settings).hooks;
    // The listing row for hook2: resolved command equal to hook1, but the raw
    // display spelling and coerced name identify hook2.
    const matched = findManagedHookForRuntimeRow(managed, {
      source: HooksConfigSource.User,
      eventName: HookEventName.PreToolUse,
      config: {
        type: HookType.Command,
        command: 'echo same',
        commandForDisplay: 'echo ${R13_VAR_B}',
        name: '123',
      },
    });
    expect(matched?.key).toBe(key2);
    expect(matched?.key).not.toBe(key1);
  });

  it('does not hijack a literal-command row onto a placeholder sibling that resolves to the same command', () => {
    vi.stubEnv('R16_VAR_A', 'same');
    const hook1 = commandHook('echo ${R16_VAR_A}', { name: '123' });
    const hook2 = commandHook('echo same', {
      name: 123 as unknown as string,
    });
    const key1 = computeHookKey(
      commandHook('echo ${R16_VAR_A}') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    const key2 = computeHookKey(
      commandHook('echo same') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    expect(key1).not.toBe(key2);
    fixture.writeUser({ hooks: hookBlock('PreToolUse', [hook1, hook2]) });
    const settings = loadSettings(fixture.workspace, {
      workspaceTrusted: true,
    });
    const managed = collectManagedHooks(settings).hooks;
    // The listing row for the literal hook2 carries no display spelling; its
    // raw command still identifies it over the placeholder sibling hook1.
    const matched = findManagedHookForRuntimeRow(managed, {
      source: HooksConfigSource.User,
      eventName: HookEventName.PreToolUse,
      config: {
        type: HookType.Command,
        command: 'echo same',
        name: '123',
      },
    });
    expect(matched?.key).toBe(key2);
    expect(matched?.key).not.toBe(key1);
  });

  it('persists a key for a truthy non-string matcher that matches the registry coercion', () => {
    const guard = commandHook('echo guard');
    fixture.writeUser({
      hooks: {
        PreToolUse: [{ matcher: ['Bash'], hooks: [guard] }, { hooks: [guard] }],
      },
    });
    const settings = loadSettings(fixture.workspace, {
      workspaceTrusted: true,
    });
    const managed = collectManagedHooks(settings).hooks;
    expect(managed).toHaveLength(2);
    const arrayRow = managed.find(
      (hook) =>
        hook.key ===
        computeHookKey(guard as unknown as HookConfig, 'PreToolUse', 'Bash'),
    );
    const bareRow = managed.find(
      (hook) =>
        hook.key ===
        computeHookKey(guard as unknown as HookConfig, 'PreToolUse', undefined),
    );
    expect(arrayRow).toBeDefined();
    expect(bareRow).toBeDefined();
    expect(arrayRow!.key).not.toBe(bareRow!.key);
  });

  it('keeps an empty-array matcher key aligned with the registry empty segment', () => {
    const guard = commandHook('echo guard');
    fixture.writeUser({
      hooks: {
        PreToolUse: [{ matcher: [], hooks: [guard] }, { hooks: [guard] }],
      },
    });
    const settings = loadSettings(fixture.workspace, {
      workspaceTrusted: true,
    });
    const managed = collectManagedHooks(settings).hooks;
    // core interpolates a truthy [] as '' (single `matcher || '*'` evaluation),
    // so the persisted key must carry the empty segment, not '*'.
    const emptyRow = managed.find(
      (hook) =>
        hook.key ===
        computeHookKey(
          guard as unknown as HookConfig,
          'PreToolUse',
          [] as unknown as string,
        ),
    );
    const bareRow = managed.find(
      (hook) =>
        hook.key ===
        computeHookKey(guard as unknown as HookConfig, 'PreToolUse', undefined),
    );
    expect(emptyRow).toBeDefined();
    expect(bareRow).toBeDefined();
    expect(emptyRow!.key).toContain('v1:PreToolUse::');
    expect(emptyRow!.key).not.toBe(bareRow!.key);
  });
});
