/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
  type HookSettingsFixture,
} from '../../test-utils/hook-settings-fixture.js';
import { computeHookKey } from '../../config/hook-management.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { handleDisable, handleEnable } from './toggle.js';

const state = vi.hoisted(() => ({
  workspace: '',
  out: [] as string[],
  err: [] as string[],
  inactiveWorkspace: false,
  trusted: true,
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/shell-utils.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/shell-utils.js')
      >();
    return {
      ...actual,
      getShellConfiguration: vi.fn(actual.getShellConfiguration),
    };
  },
);

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  return {
    ...actual,
    loadSettings: () => {
      const loaded = actual.loadSettings(state.workspace, {
        skipLoadEnvironment: true,
        workspaceTrusted: state.trusted,
      });
      if (state.inactiveWorkspace) {
        Object.defineProperty(loaded, 'workspaceSettingsActive', {
          value: false,
        });
        loaded.workspace.path = loaded.user.path;
        loaded.workspace.settings = {};
        loaded.workspace.originalSettings = {};
        loaded.recomputeMerged();
      }
      return loaded;
    },
  };
});

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: (line: string) => {
    state.out.push(line);
  },
  writeStderrLine: (line: string) => {
    state.err.push(line);
  },
}));

const keyOf = (command: string, event = 'PreToolUse', matcher?: string) =>
  computeHookKey(commandHook(command) as unknown as HookConfig, event, matcher);

const disabledOf = (scope: Record<string, unknown>): unknown =>
  (scope['hooks'] as Record<string, unknown> | undefined)?.['disabled'];

describe('qwen hooks disable/enable', () => {
  let fixture: HookSettingsFixture;
  let exit: MockInstance<typeof process.exit>;

  beforeEach(() => {
    state.out = [];
    state.err = [];
    fixture = createHookSettingsFixture('hooks-toggle-');
    state.workspace = fixture.workspace;
    state.inactiveWorkspace = false;
    state.trusted = true;
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [
        commandHook('/Users/dev/.local/bin/notify'),
        commandHook(`bash ${fixture.root}/absent.sh`),
        commandHook('echo healthy', { name: 'healthy' }),
      ]),
      model: { name: 'keep-me' },
    });
    exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as never);
  });

  afterEach(() => {
    exit.mockRestore();
    vi.mocked(getShellConfiguration).mockRestore();
    vi.unstubAllEnvs();
    fixture.dispose();
  });

  it('adds an exact key and leaves the rest of the file alone', () => {
    const key = keyOf('echo healthy');
    handleDisable({ target: key });
    expect(disabledOf(fixture.readUser())).toEqual([key]);
    expect(fixture.readUser()['model']).toEqual({ name: 'keep-me' });
    expect(
      (
        (fixture.readUser()['hooks'] as Record<string, unknown>)[
          'PreToolUse'
        ] as Array<Record<string, unknown>>
      )[0]!['hooks'],
    ).toHaveLength(3);
    expect(state.out.join('\n')).toContain(key);
  });

  it('resolves a unique key prefix and a name', () => {
    const key = keyOf('echo healthy');
    // All but the last digest character: short enough to be a prefix, long
    // enough that no sibling key can share it.
    handleDisable({ target: key.slice(0, -1) });
    expect(disabledOf(fixture.readUser())).toEqual([key]);
    handleEnable({ target: 'healthy' });
    expect(disabledOf(fixture.readUser())).toBeUndefined();
  });

  it('refuses an ambiguous target without writing', () => {
    const before = fixture.readUser();
    expect(() => handleDisable({ target: 'v1:PreToolUse:*:' })).toThrow(
      'exit:1',
    );
    expect(state.err.join('\n')).toContain('matches more than one hook');
    expect(fixture.readUser()).toEqual(before);
  });

  it.skipIf(process.platform === 'win32')(
    'shell-quotes control-containing candidate keys in an ambiguous error',
    () => {
      const matcher = "C1\u009b'\\\x7f";
      const definition = hookBlock(
        'PreToolUse',
        [commandHook('/Users/dev/no-tool')],
        matcher,
      );
      fixture.writeUser({ hooks: definition });
      fixture.writeWorkspace({ hooks: definition });
      const before = fixture.readUser();
      expect(() =>
        handleDisable({
          target: keyOf('/Users/dev/no-tool', 'PreToolUse', matcher).slice(
            0,
            -1,
          ),
        }),
      ).toThrow('exit:1');
      const candidates = state.err.filter((line) => line.startsWith('  '));
      expect(candidates).toHaveLength(2);
      for (const line of candidates) {
        expect(line).toContain("$'v1:PreToolUse:C1");
        expect(line).toContain('\\302\\233');
        expect(line).toContain("\\'");
        expect(line).toContain('\\\\');
        expect(
          [...line].some((char) => {
            const code = char.codePointAt(0)!;
            return code < 0x20 || (code >= 0x7f && code <= 0x9f);
          }),
        ).toBe(false);
      }
      for (const line of state.err) {
        expect(
          [...line].some((char) => {
            const code = char.codePointAt(0)!;
            return code < 0x20 || (code >= 0x7f && code <= 0x9f);
          }),
        ).toBe(false);
      }
      expect(fixture.readUser()).toEqual(before);
    },
  );

  it('does not present an unrepresentable cmd candidate as a pasteable key', () => {
    vi.mocked(getShellConfiguration).mockReturnValue({
      executable: 'cmd.exe',
      argsPrefix: ['/d', '/s', '/c'],
      shell: 'cmd',
    });
    const matcher = 'C1\u009b\nInjected';
    const definition = hookBlock(
      'PreToolUse',
      [commandHook('/Users/dev/no-tool')],
      matcher,
    );
    fixture.writeUser({ hooks: definition });
    fixture.writeWorkspace({ hooks: definition });
    const before = fixture.readUser();
    expect(() =>
      handleDisable({
        target: keyOf('/Users/dev/no-tool', 'PreToolUse', matcher).slice(0, -1),
      }),
    ).toThrow('exit:1');
    expect(state.err.join('\n')).toContain(
      '[hook key cannot be safely pasted in this shell; use --json]',
    );
    expect(state.err.join('\n')).not.toContain('\u009b');
    expect(
      [...state.err.join('')].some((char) => {
        const code = char.codePointAt(0)!;
        return code < 0x20 || (code >= 0x7f && code <= 0x9f);
      }),
    ).toBe(false);
    expect(fixture.readUser()).toEqual(before);
  });

  it('refuses an unknown target without writing', () => {
    const before = fixture.readUser();
    expect(() => handleDisable({ target: 'no-such-hook' })).toThrow('exit:1');
    expect(state.err.join('\n')).toContain('no hook matches');
    expect(fixture.readUser()).toEqual(before);
  });

  it('requires a target or a flag', () => {
    expect(() => handleDisable({})).toThrow('exit:1');
    expect(() => handleEnable({})).toThrow('exit:1');
  });

  it('--broken disables every broken hook and no healthy one', () => {
    handleDisable({ broken: true });
    const disabled = disabledOf(fixture.readUser()) as string[];
    expect(disabled).toEqual([
      keyOf('/Users/dev/.local/bin/notify'),
      keyOf(`bash ${fixture.root}/absent.sh`),
    ]);
    expect(disabled).not.toContain(keyOf('echo healthy'));
    expect(state.out.join('\n')).toContain('Disabled 2 broken hook(s)');
  });

  it('--broken with no broken hooks writes nothing', () => {
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo ok')]) });
    const before = fixture.readUser();
    handleDisable({ broken: true });
    expect(state.out.join('\n')).toContain('No broken hooks found.');
    expect(fixture.readUser()).toEqual(before);
  });

  it('deduplicates a repeated disable and preserves injected entries', () => {
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [commandHook('echo healthy')]),
        disabled: ['external-entry'],
      },
    });
    const key = keyOf('echo healthy');
    handleDisable({ target: key });
    handleDisable({ target: key });
    expect(disabledOf(fixture.readUser())).toEqual(['external-entry', key]);
  });

  it('--all sets disableAllHooks and enable --all clears it', () => {
    handleDisable({ all: true });
    expect(fixture.readUser()['disableAllHooks']).toBe(true);
    expect(state.out.join('\n')).toContain(
      'disableAllHooks set to true in user settings',
    );
    handleEnable({ all: true });
    expect(fixture.readUser()['disableAllHooks']).toBe(false);
  });

  it('reports a higher-precedence disableAllHooks false without claiming success', () => {
    fixture.writeWorkspace({ disableAllHooks: false });
    handleDisable({ all: true });
    expect(fixture.readUser()['disableAllHooks']).toBe(true);
    expect(fixture.readWorkspace()['disableAllHooks']).toBe(false);
    expect(state.out.join('\n')).toContain(
      'Another scope overrides disableAllHooks with false.',
    );
  });

  it('honours --scope workspace for workspace hooks and refuses it for user hooks', () => {
    const userKey = keyOf('echo healthy');
    const wsHook = commandHook('echo ws-only');
    const wsKey = keyOf('echo ws-only');
    fixture.writeWorkspace({ hooks: hookBlock('PreToolUse', [wsHook]) });
    expect(() =>
      handleDisable({ target: userKey, scope: 'workspace' }),
    ).toThrow('exit:1');
    expect(state.err.join('\n')).toContain(
      'workspace hooks.disabled only applies to workspace hooks',
    );
    expect(disabledOf(fixture.readWorkspace())).toBeUndefined();

    handleDisable({ target: wsKey, scope: 'workspace' });
    expect(disabledOf(fixture.readWorkspace())).toEqual([wsKey]);
    expect(disabledOf(fixture.readUser())).toBeUndefined();

    // When both user and workspace define the same key, --scope workspace targets the workspace copy.
    const shared = commandHook('echo shared-both');
    const sharedKey = keyOf('echo shared-both');
    fixture.writeUser({ hooks: hookBlock('PreToolUse', [shared]) });
    fixture.writeWorkspace({ hooks: hookBlock('PreToolUse', [shared]) });
    handleDisable({ target: sharedKey, scope: 'workspace' });
    expect(disabledOf(fixture.readWorkspace())).toEqual([sharedKey]);
    expect(disabledOf(fixture.readUser())).toBeUndefined();
  });

  it('leaves a same-key sibling name alias alone when enabling the unnamed row', () => {
    const command = 'echo duplicate';
    const key = keyOf(command);
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [commandHook(command)]),
    });
    fixture.writeWorkspace({
      hooks: {
        ...hookBlock('PreToolUse', [commandHook(command, { name: 'named' })]),
        disabled: ['named'],
      },
    });
    const beforeUser = fixture.readUser();
    handleEnable({ target: key, scope: 'workspace' });
    expect(disabledOf(fixture.readWorkspace())).toEqual(['named']);
    expect(fixture.readUser()).toEqual(beforeUser);
    expect(state.out.join('\n')).toContain('No matching entry');

    state.out = [];
    handleEnable({ target: 'named', scope: 'workspace' });
    expect(disabledOf(fixture.readWorkspace())).toEqual(['named']);
    expect(state.out.join('\n')).toContain('Kept the name entry');
  });

  it('does not re-enable a sibling by deleting a shared name entry', () => {
    const first = keyOf('echo first');
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook('echo first', { name: 'audit' }),
        ]),
        ...hookBlock('SessionStart', [
          commandHook('echo second', { name: 'audit' }),
        ]),
        disabled: ['audit'],
      },
    });
    handleEnable({ target: first });
    expect(disabledOf(fixture.readUser())).toEqual(['audit']);
    expect(state.out.join('\n')).toContain('Still disabled');
  });

  it('refuses an inactive workspace scope without changing the user file', () => {
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [commandHook('echo healthy')]),
        disabled: ['alpha', 'beta'],
      },
      model: { name: 'keep-me' },
    });
    state.inactiveWorkspace = true;
    const before = fixture.readUser();
    const key = keyOf('echo healthy');
    expect(() => handleDisable({ target: key, scope: 'workspace' })).toThrow(
      'exit:1',
    );
    expect(() => handleDisable({ scope: 'workspace', all: true })).toThrow(
      'exit:1',
    );
    expect(() => handleDisable({ scope: 'workspace', broken: true })).toThrow(
      'exit:1',
    );
    expect(() => handleEnable({ target: key, scope: 'workspace' })).toThrow(
      'exit:1',
    );
    expect(state.err.join('\n')).toContain('use --scope user');
    expect(fixture.readUser()).toEqual(before);
  });

  it('rejects combinations of target and whole-set options without writing', () => {
    const before = fixture.readUser();
    const key = keyOf('echo healthy');
    expect(() => handleDisable({ target: key, all: true })).toThrow('exit:1');
    expect(() => handleDisable({ target: key, broken: true })).toThrow(
      'exit:1',
    );
    expect(() => handleDisable({ all: true, broken: true })).toThrow('exit:1');
    expect(() => handleEnable({ target: key, all: true })).toThrow('exit:1');
    expect(fixture.readUser()).toEqual(before);
  });

  it('reports that disableAllHooks still governs an enabled hook', () => {
    const key = keyOf('echo healthy');
    fixture.writeUser({
      disableAllHooks: true,
      hooks: hookBlock('PreToolUse', [commandHook('echo healthy')]),
    });
    handleEnable({ target: key });
    expect(state.out.join('\n')).toContain('disableAllHooks');
  });

  it('enable prunes the key form and reports a surviving name alias and workspace disable', () => {
    const key = keyOf('echo ws-healthy');
    fixture.writeUser({
      hooks: { disabled: [key, 'ws-healthy'] },
    });
    fixture.writeWorkspace({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook('echo ws-healthy', { name: 'ws-healthy' }),
        ]),
        disabled: [key],
      },
    });
    handleEnable({ target: key });
    expect(disabledOf(fixture.readUser())).toEqual(['ws-healthy']);
    expect(disabledOf(fixture.readWorkspace())).toEqual([key]);
    const out = state.out.join('\n');
    expect(out).toContain('Kept the name entry');
    expect(out).toContain('Still disabled by hooks.disabled');
    expect(out).toContain('workspace');
  });

  it('distinguishes system and systemDefaults when both still disable a hook', () => {
    const key = keyOf('echo healthy');
    fixture.writeSystem({ hooks: { disabled: [key] } });
    fixture.writeSystemDefaults({ hooks: { disabled: ['healthy'] } });
    handleDisable({ target: key });
    expect(disabledOf(fixture.readUser())).toEqual([key]);

    handleEnable({ target: key });

    expect(disabledOf(fixture.readUser())).toBeUndefined();
    expect(state.out).toContain(
      'Still disabled by hooks.disabled in: system, systemDefaults.',
    );
  });

  it('reports when a hook remains disabled by per-hook enabled: false', () => {
    const offHook = { ...commandHook('echo off'), enabled: false };
    const offKey = keyOf('echo off');
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [offHook]),
        disabled: [offKey],
      },
    });
    handleEnable({ target: offKey });
    expect(disabledOf(fixture.readUser())).toBeUndefined();
    expect(state.out.join('\n')).toContain('"enabled": false');
  });

  it('deduplicates identical broken keys across scopes in disable --broken', () => {
    const broken = commandHook('/Deps/dev/no-tool');
    fixture.writeUser({ hooks: hookBlock('PreToolUse', [broken]) });
    fixture.writeWorkspace({ hooks: hookBlock('PreToolUse', [broken]) });
    handleDisable({ broken: true });
    const key = keyOf('/Deps/dev/no-tool');
    expect(disabledOf(fixture.readUser())).toEqual([key]);
    expect(state.out.join('\n')).toContain('Disabled 1 broken hook(s)');
    expect(state.out.filter((line) => line.includes(key))).toHaveLength(1);
  });

  it('disable --broken --scope workspace writes only the workspace broken key', () => {
    const userBroken = commandHook('/Deps/dev/user-no-tool');
    const wsBroken = commandHook('/Deps/dev/ws-no-tool');
    fixture.writeUser({ hooks: hookBlock('PreToolUse', [userBroken]) });
    fixture.writeWorkspace({ hooks: hookBlock('PreToolUse', [wsBroken]) });
    handleDisable({ broken: true, scope: 'workspace' });
    const wsKey = keyOf('/Deps/dev/ws-no-tool');
    expect(disabledOf(fixture.readWorkspace())).toEqual([wsKey]);
    // The user broken hook must NOT leak into the workspace list (where it
    // would disable nothing) nor into the user list.
    expect(disabledOf(fixture.readUser())).toBeUndefined();
    expect(state.out.join('\n')).toContain('Disabled 1 broken hook(s)');
  });

  it('disable --broken --scope workspace refuses when only user hooks are broken', () => {
    const userBroken = commandHook('/Deps/dev/user-no-tool');
    fixture.writeUser({ hooks: hookBlock('PreToolUse', [userBroken]) });
    fixture.writeWorkspace({});
    const before = fixture.readWorkspace();
    expect(() => handleDisable({ broken: true, scope: 'workspace' })).toThrow(
      'exit:1',
    );
    expect(state.err.join('\n')).toContain('use --scope user');
    expect(fixture.readWorkspace()).toEqual(before);
  });

  it('reports untrusted workspace rather than scope override on disable --all --scope workspace', () => {
    state.trusted = false;
    handleDisable({ all: true, scope: 'workspace' });
    const output = state.out.join('\n');
    expect(output).toContain(
      'disableAllHooks set to true in workspace settings.',
    );
    expect(output).toContain('Workspace is untrusted');
    expect(output).not.toContain(
      'Another scope overrides disableAllHooks with false.',
    );
  });

  it('disable --broken --scope workspace reports the untrusted caveat', () => {
    state.trusted = false;
    fixture.writeUser({});
    fixture.writeWorkspace({
      hooks: hookBlock('PreToolUse', [commandHook('/Deps/dev/ws-no-tool')]),
    });
    handleDisable({ broken: true, scope: 'workspace' });
    const output = state.out.join('\n');
    expect(output).toContain(
      'Disabled 1 broken hook(s) in workspace settings:',
    );
    expect(output).toContain('Workspace is untrusted');
  });

  it('disable --broken writes the key when a same-key sibling is disabled only by name', () => {
    const key = keyOf('/Deps/dev/no-tool');
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook('/Deps/dev/no-tool', { name: 'a' }),
          commandHook('/Deps/dev/no-tool', { name: 'b' }),
        ]),
        disabled: ['a'],
      },
    });
    fixture.writeWorkspace({});
    handleDisable({ broken: true });
    expect(disabledOf(fixture.readUser())).toEqual(['a', key]);
    expect(state.out.join('\n')).toContain('Disabled 1 broken hook(s)');
  });

  it('disable --broken writes and reports only the keys it adds', () => {
    const alreadyKey = keyOf('/Deps/dev/already-no-tool');
    const freshKey = keyOf('/Deps/dev/fresh-no-tool');
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook('/Deps/dev/already-no-tool', { name: 'already' }),
          commandHook('/Deps/dev/fresh-no-tool'),
        ]),
        disabled: ['already'],
      },
    });
    fixture.writeWorkspace({});
    handleDisable({ broken: true });
    expect(disabledOf(fixture.readUser())).toEqual(['already', freshKey]);
    const out = state.out.join('\n');
    expect(out).toContain('Disabled 1 broken hook(s)');
    expect(out).toContain(freshKey);
    expect(out).not.toContain(alreadyKey);
  });

  it('disable by full key still writes when a same-key sibling is enabled', () => {
    const key = keyOf('/bin/echo same-key');
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook('/bin/echo same-key', { name: 'a' }),
          commandHook('/bin/echo same-key', { name: 'b' }),
        ]),
        disabled: ['a'],
      },
    });
    fixture.writeWorkspace({});
    handleDisable({ target: key });
    expect(disabledOf(fixture.readUser())).toEqual(['a', key]);
    expect(state.out.join('\n')).toContain('Added');
  });

  it('disable --scope workspace does not add a redundant key for a name-disabled workspace copy', () => {
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [
        commandHook('/bin/echo cross-scope', { name: 'u-copy' }),
      ]),
    });
    fixture.writeWorkspace({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook('/bin/echo cross-scope', { name: 'ws-copy' }),
        ]),
        disabled: ['ws-copy'],
      },
    });
    handleDisable({ target: 'ws-copy', scope: 'workspace' });
    expect(disabledOf(fixture.readWorkspace())).toEqual(['ws-copy']);
    expect(state.out.join('\n')).toContain('Already disabled');
  });

  it('disable --broken is idempotent and does not rewrite an unchanged list', () => {
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [commandHook('/Deps/dev/no-tool')]),
    });
    fixture.writeWorkspace({});
    handleDisable({ broken: true });
    const before = fixture.readUser();
    state.out = [];
    handleDisable({ broken: true });
    expect(state.out.join('\n')).toContain(
      'All 1 broken hook(s) are already disabled in user settings.',
    );
    expect(fixture.readUser()).toEqual(before);
  });
});
