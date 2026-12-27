/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { computeHookKey } from './hooks-management-contract.js';
import {
  buildHookDeleteWrites,
  buildHooksStateWrites,
  WorkspaceHookNotFoundError,
} from './workspace-hooks-management.js';

const mockedHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => mockedHome.dir || actual.homedir();
  return { ...actual, default: { ...actual, homedir }, homedir };
});

let home: string;
let workspace: string;
let prevHome: string | undefined;

function writeUserSettings(settings: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(home, 'settings.json'),
    JSON.stringify(settings, null, 2),
  );
}

function writeWorkspaceSettings(settings: Record<string, unknown>): void {
  fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, '.qwen', 'settings.json'),
    JSON.stringify(settings, null, 2),
  );
}

function load() {
  return loadSettings(workspace, {
    skipLoadEnvironment: true,
    workspaceTrusted: true,
  });
}

function readWorkspaceSettings(): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(workspace, '.qwen', 'settings.json'), 'utf8'),
  );
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-mgmt-home-'));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-mgmt-ws-'));
  prevHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = home;
  mockedHome.dir = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = prevHome;
  mockedHome.dir = '';
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('buildHooksStateWrites', () => {
  it('writes the top-level disableAllHooks toggle', () => {
    writeWorkspaceSettings({});
    const writes = buildHooksStateWrites(load(), {
      scope: SettingScope.Workspace,
      disableAllHooks: true,
    });
    expect(writes).toEqual([
      { scope: SettingScope.Workspace, key: 'disableAllHooks', value: true },
    ]);
  });

  it('adds disable keys deduplicated and order-preserving', () => {
    writeWorkspaceSettings({ hooks: { disabled: ['k1', 'k2', 'k1'] } });
    const writes = buildHooksStateWrites(load(), {
      scope: SettingScope.Workspace,
      disable: ['k2', 'k3', 'k3', 'k4'],
    });
    expect(writes).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'hooks.disabled',
        value: ['k1', 'k2', 'k3', 'k4'],
      },
    ]);
  });

  it('enable removes keys and an empty list removes the setting', () => {
    writeWorkspaceSettings({ hooks: { disabled: ['k1', 'k2'] } });
    const writes = buildHooksStateWrites(load(), {
      scope: SettingScope.Workspace,
      enable: ['k1', 'k2'],
    });
    expect(writes).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'hooks.disabled',
        value: undefined,
      },
    ]);
  });

  it('enable removes a disable entry that addresses the hook by name', () => {
    const hook = { type: 'command', command: './lint.sh', name: 'lint-guard' };
    const key = computeHookKey('PreToolUse', 'Bash', hook);
    writeWorkspaceSettings({
      hooks: {
        disabled: ['lint-guard', key],
        PreToolUse: [{ matcher: 'Bash', hooks: [hook] }],
      },
    });
    const writes = buildHooksStateWrites(load(), {
      scope: SettingScope.Workspace,
      enable: [key],
    });
    expect(writes).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'hooks.disabled',
        value: undefined,
      },
    ]);
  });

  it('refuses an enable that another scope holds by the hook name', () => {
    const hook = { type: 'command', command: './lint.sh', name: 'lint-guard' };
    const key = computeHookKey('PreToolUse', 'Bash', hook);
    const hooks = { PreToolUse: [{ matcher: 'Bash', hooks: [hook] }] };
    writeUserSettings({ hooks: { ...hooks, disabled: ['lint-guard'] } });
    writeWorkspaceSettings({ hooks });
    expect(() =>
      buildHooksStateWrites(load(), {
        scope: SettingScope.Workspace,
        enable: [key],
      }),
    ).toThrow(/disabled in a different scope/);
  });

  it('clears the requested scope when both scopes hold the hook so the dialog can finish', () => {
    const hook = { type: 'command', command: './lint.sh', name: 'lint-guard' };
    const key = computeHookKey('PreToolUse', 'Bash', hook);
    const hooks = { PreToolUse: [{ matcher: 'Bash', hooks: [hook] }] };
    writeUserSettings({ hooks: { ...hooks, disabled: ['lint-guard'] } });
    writeWorkspaceSettings({ hooks: { ...hooks, disabled: [key] } });
    const fresh = load();
    // The dialog enables each writable owner in turn; clearing the workspace
    // copy is real progress even while the user list still holds the name.
    const workspaceWrites = buildHooksStateWrites(fresh, {
      scope: SettingScope.Workspace,
      enable: [key],
    });
    expect(workspaceWrites).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'hooks.disabled',
        value: undefined,
      },
    ]);
    fresh.setValues(workspaceWrites);
    expect(
      buildHooksStateWrites(fresh, {
        scope: SettingScope.User,
        enable: [key],
      }),
    ).toEqual([
      {
        scope: SettingScope.User,
        key: 'hooks.disabled',
        value: undefined,
      },
    ]);
  });

  it('clears both key-form owners one scope at a time without refusing', () => {
    const hook = { type: 'command', command: './lint.sh', name: 'lint-guard' };
    const key = computeHookKey('PreToolUse', 'Bash', hook);
    const hooks = { PreToolUse: [{ matcher: 'Bash', hooks: [hook] }] };
    writeUserSettings({ hooks: { ...hooks, disabled: [key] } });
    writeWorkspaceSettings({ hooks: { ...hooks, disabled: [key] } });
    const fresh = load();
    expect(
      buildHooksStateWrites(fresh, {
        scope: SettingScope.User,
        enable: [key],
      }),
    ).toEqual([
      {
        scope: SettingScope.User,
        key: 'hooks.disabled',
        value: undefined,
      },
    ]);
    expect(
      buildHooksStateWrites(fresh, {
        scope: SettingScope.Workspace,
        enable: [key],
      }),
    ).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'hooks.disabled',
        value: undefined,
      },
    ]);
  });

  it('leaves a disable entry other hooks also claim by name', () => {
    const first = { type: 'command', command: './a.sh', name: 'guard' };
    const second = { type: 'command', command: './b.sh', name: 'guard' };
    const key = computeHookKey('PreToolUse', 'Bash', first);
    writeWorkspaceSettings({
      hooks: {
        disabled: ['guard'],
        PreToolUse: [{ matcher: 'Bash', hooks: [first, second] }],
      },
    });
    // Removing the shared name would re-enable the other hook, so the enable
    // changes nothing rather than acting on a hook the caller did not name.
    expect(
      buildHooksStateWrites(load(), {
        scope: SettingScope.Workspace,
        enable: [key],
      }),
    ).toEqual([]);
  });

  it('refuses an enable when another scope holds a same-key sibling name', () => {
    const userHook = {
      type: 'command',
      command: 'echo shared',
      name: 'user-name',
    };
    const projectHook = {
      type: 'command',
      command: 'echo shared',
      name: 'project-name',
    };
    const sharedKey = computeHookKey('PreToolUse', undefined, userHook);
    writeUserSettings({
      hooks: { PreToolUse: [{ hooks: [userHook] }] },
    });
    writeWorkspaceSettings({
      hooks: {
        disabled: ['project-name'],
        PreToolUse: [{ hooks: [projectHook] }],
      },
    });
    expect(() =>
      buildHooksStateWrites(load(), {
        scope: SettingScope.User,
        enable: [sharedKey],
      }),
    ).toThrow(/disabled in a different scope/);
  });

  it('keeps a same-key sibling name entry on enable', () => {
    const userHook = {
      type: 'command',
      command: 'echo shared',
      name: 'user-name',
    };
    const projectHook = {
      type: 'command',
      command: 'echo shared',
      name: 'project-name',
    };
    const sharedKey = computeHookKey('PreToolUse', undefined, userHook);
    writeUserSettings({
      hooks: {
        disabled: ['user-name', 'project-name'],
        PreToolUse: [{ hooks: [userHook] }],
      },
    });
    writeWorkspaceSettings({
      hooks: { PreToolUse: [{ hooks: [projectHook] }] },
    });
    // Key-only addressing cannot choose between the same-key hooks, so it
    // clears neither name entry.
    expect(
      buildHooksStateWrites(load(), {
        scope: SettingScope.User,
        enable: [sharedKey],
      }),
    ).toEqual([]);
  });

  it('keeps a name entry a runtime hook outside settings claims', () => {
    const hook = { type: 'command', command: './lint.sh', name: 'lint-guard' };
    const key = computeHookKey('PreToolUse', 'Bash', hook);
    writeWorkspaceSettings({
      hooks: {
        disabled: ['lint-guard', key],
        PreToolUse: [{ matcher: 'Bash', hooks: [hook] }],
      },
    });
    const writes = buildHooksStateWrites(
      load(),
      { scope: SettingScope.Workspace, enable: [key] },
      { names: new Set(['lint-guard']), keys: new Set<string>() },
    );
    expect(writes).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'hooks.disabled',
        value: ['lint-guard'],
      },
    ]);
  });

  it('ignores a workspace name entry when enabling a user-tier hook', () => {
    const hook = { type: 'command', command: './lint.sh', name: 'lint-guard' };
    const key = computeHookKey('PreToolUse', 'Bash', hook);
    writeUserSettings({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [hook] }] },
    });
    writeWorkspaceSettings({ hooks: { disabled: ['lint-guard'] } });
    // A workspace-tier list only reaches project hooks, so it does not hold
    // this user hook and must not refuse its enable.
    expect(
      buildHooksStateWrites(load(), {
        scope: SettingScope.User,
        enable: [key],
      }),
    ).toEqual([]);
  });

  it('removes an env-expanded name entry by its raw spelling', () => {
    const hook = {
      type: 'command',
      command: './lint.sh',
      name: '${HOOK_GUARD}',
    };
    const key = computeHookKey('PreToolUse', 'Bash', hook);
    writeWorkspaceSettings({
      hooks: {
        disabled: ['${HOOK_GUARD}'],
        PreToolUse: [{ matcher: 'Bash', hooks: [hook] }],
      },
    });
    vi.stubEnv('HOOK_GUARD', 'lint-guard');
    try {
      expect(
        buildHooksStateWrites(load(), {
          scope: SettingScope.Workspace,
          enable: [key],
        }),
      ).toEqual([
        {
          scope: SettingScope.Workspace,
          key: 'hooks.disabled',
          value: undefined,
        },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('clears a user-owned key without clearing its workspace copy', () => {
    const seed = { hooks: { disabled: ['k1'] } };
    writeUserSettings(seed);
    writeWorkspaceSettings(seed);
    const fresh = load();
    const writes = buildHooksStateWrites(fresh, {
      scope: SettingScope.User,
      enable: ['k1'],
    });
    expect(writes).toEqual([
      { scope: SettingScope.User, key: 'hooks.disabled', value: undefined },
    ]);
    fresh.setValues(writes);
    expect(
      load().forScope(SettingScope.User).originalSettings.hooks,
    ).toBeUndefined();
    expect(readWorkspaceSettings()['hooks']).toEqual(seed.hooks);
  });

  it('a no-op change produces no write', () => {
    writeWorkspaceSettings({ hooks: { disabled: ['k1'] } });
    expect(
      buildHooksStateWrites(load(), {
        scope: SettingScope.Workspace,
        disable: ['k1'],
      }),
    ).toEqual([]);
    expect(
      buildHooksStateWrites(load(), {
        scope: SettingScope.Workspace,
        enable: ['absent'],
      }),
    ).toEqual([]);
  });

  it('refuses workspace-scope writes when workspace settings are inactive', () => {
    writeUserSettings({ model: { name: 'keep-me' } });
    const settings = loadSettings(home, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    expect(settings.workspaceSettingsActive).toBe(false);
    expect(() =>
      buildHooksStateWrites(settings, {
        scope: SettingScope.Workspace,
        disableAllHooks: true,
      }),
    ).toThrow(/not active/i);
    expect(() =>
      buildHooksStateWrites(settings, {
        scope: SettingScope.Workspace,
        disable: ['k1'],
      }),
    ).toThrow(/not active/i);
    expect(() =>
      buildHookDeleteWrites(settings, SettingScope.Workspace, 'k1'),
    ).toThrow(/not active/i);
  });

  it('combines the toggle with key changes and targets the user scope', () => {
    writeUserSettings({ hooks: { disabled: ['a'] } });
    const writes = buildHooksStateWrites(load(), {
      scope: SettingScope.User,
      disableAllHooks: false,
      disable: ['b'],
      enable: ['a'],
    });
    expect(writes).toEqual([
      { scope: SettingScope.User, key: 'disableAllHooks', value: false },
      { scope: SettingScope.User, key: 'hooks.disabled', value: ['b'] },
    ]);
  });

  it('persists through setValues without touching sibling settings', () => {
    writeWorkspaceSettings({
      model: { name: 'keep-me' },
      hooks: {
        disabled: ['old'],
        PreToolUse: [{ hooks: [{ type: 'command', command: 'echo keep' }] }],
      },
    });
    const fresh = load();
    const writes = buildHooksStateWrites(fresh, {
      scope: SettingScope.Workspace,
      disable: ['new'],
    });
    fresh.setValues(writes);
    const onDisk = readWorkspaceSettings();
    expect(onDisk['model']).toEqual({ name: 'keep-me' });
    expect((onDisk['hooks'] as Record<string, unknown>)['disabled']).toEqual([
      'old',
      'new',
    ]);
    expect((onDisk['hooks'] as Record<string, unknown>)['PreToolUse']).toEqual([
      { hooks: [{ type: 'command', command: 'echo keep' }] },
    ]);
  });
});

describe('buildHookDeleteWrites', () => {
  const sibling = { type: 'command', command: 'echo sibling', name: 'sib' };
  const target = { type: 'command', command: 'echo target', name: 'tgt' };
  const targetKey = computeHookKey('PreToolUse', 'Bash', target);

  function fixture(): void {
    writeWorkspaceSettings({
      model: { name: 'keep-me' },
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [target, sibling] },
          { matcher: 'Write', hooks: [{ type: 'command', command: 'echo w' }] },
        ],
        Stop: [{ hooks: [{ type: 'prompt', prompt: 'bye' }] }],
      },
    });
  }

  it('removes exactly one hook and keeps its matcher-group sibling', () => {
    fixture();
    const fresh = load();
    const writes = buildHookDeleteWrites(
      fresh,
      SettingScope.Workspace,
      targetKey,
    );
    fresh.setValues(writes);
    const onDisk = readWorkspaceSettings();
    expect(onDisk['model']).toEqual({ name: 'keep-me' });
    const hooks = onDisk['hooks'] as Record<string, unknown>;
    expect(hooks['PreToolUse']).toEqual([
      { matcher: 'Bash', hooks: [sibling] },
      { matcher: 'Write', hooks: [{ type: 'command', command: 'echo w' }] },
    ]);
    expect(hooks['Stop']).toEqual([
      { hooks: [{ type: 'prompt', prompt: 'bye' }] },
    ]);
  });

  it('removes hook index 1 in definition index 1 without disturbing either sibling', () => {
    const first = { matcher: 'Write', hooks: [target] };
    writeWorkspaceSettings({
      hooks: {
        PreToolUse: [first, { matcher: 'Bash', hooks: [sibling, target] }],
      },
    });
    const fresh = load();
    fresh.setValues(
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    );
    expect(readWorkspaceSettings()['hooks']).toEqual({
      PreToolUse: [first, { matcher: 'Bash', hooks: [sibling] }],
    });
  });

  it('drops only the emptied second definition', () => {
    const first = { matcher: 'Write', hooks: [sibling] };
    writeWorkspaceSettings({
      hooks: { PreToolUse: [first, { matcher: 'Bash', hooks: [target] }] },
    });
    const fresh = load();
    fresh.setValues(
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    );
    expect(readWorkspaceSettings()['hooks']).toEqual({ PreToolUse: [first] });
  });

  it('drops an emptied definition and an emptied event key', () => {
    writeWorkspaceSettings({
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [target] }],
        Stop: [{ hooks: [{ type: 'prompt', prompt: 'bye' }] }],
      },
    });
    const fresh = load();
    fresh.setValues(
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    );
    const hooks = readWorkspaceSettings()['hooks'] as Record<string, unknown>;
    expect(hooks['PreToolUse']).toBeUndefined();
    expect(hooks['Stop']).toBeDefined();
  });

  it('narrows by eventName when provided', () => {
    fixture();
    const fresh = load();
    expect(() =>
      buildHookDeleteWrites(
        fresh,
        SettingScope.Workspace,
        targetKey,
        'PostToolUse',
      ),
    ).toThrow(WorkspaceHookNotFoundError);
    expect(
      buildHookDeleteWrites(
        fresh,
        SettingScope.Workspace,
        targetKey,
        'PreToolUse',
      ),
    ).toHaveLength(1);
  });

  it('throws hook_not_found for an unknown key', () => {
    fixture();
    expect(() =>
      buildHookDeleteWrites(
        load(),
        SettingScope.Workspace,
        'v1:PreToolUse:Bash:0000000000000000',
      ),
    ).toThrow(WorkspaceHookNotFoundError);
  });

  it('preserves raw env secrets and placeholders in siblings', () => {
    const secretSibling = {
      type: 'http',
      url: 'https://x.dev',
      headers: { Authorization: 'Bearer REAL_SECRET' },
    };
    const placeholderSibling = {
      type: 'command',
      command: '${HOOK_BIN}/run.sh',
    };
    writeWorkspaceSettings({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [target, secretSibling, placeholderSibling],
          },
        ],
      },
    });
    const fresh = load();
    fresh.setValues(
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    );
    const hooks = readWorkspaceSettings()['hooks'] as Record<string, unknown>;
    expect(hooks['PreToolUse']).toEqual([
      { matcher: 'Bash', hooks: [secretSibling, placeholderSibling] },
    ]);
  });

  it('uses the same key after rotating a token and deletes only the literal exec entry', () => {
    const raw = {
      type: 'command',
      command: '${HOOK_BIN}/run',
      args: ['--token', '${HOOK_TOKEN}'],
    };
    writeWorkspaceSettings({
      hooks: { PreToolUse: [{ hooks: [sibling, raw] }] },
    });
    try {
      vi.stubEnv('HOOK_BIN', '/opt/tools');
      vi.stubEnv('HOOK_TOKEN', 'first');
      const definitions = load().workspace.settings.hooks
        ?.PreToolUse as unknown as Array<{ hooks: Array<typeof raw> }>;
      const first = definitions[0].hooks[1];
      expect(first).toMatchObject({
        command: '/opt/tools/run',
        args: ['--token', 'first'],
      });
      const key = computeHookKey('PreToolUse', undefined, first!);
      expect(key).toBe(computeHookKey('PreToolUse', undefined, raw));
      vi.stubEnv('HOOK_TOKEN', 'second');
      const fresh = load();
      fresh.setValues(
        buildHookDeleteWrites(fresh, SettingScope.Workspace, key),
      );
      expect(readWorkspaceSettings()['hooks']).toEqual({
        PreToolUse: [{ hooks: [sibling] }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('matches the literal command key and splices the raw placeholder entry', () => {
    process.env['HOOK_BIN'] = '/opt/tools';
    try {
      const raw = { type: 'command', command: '${HOOK_BIN}/run.sh' };
      writeWorkspaceSettings({
        hooks: { PreToolUse: [{ hooks: [raw, sibling] }] },
      });
      const resolvedKey = computeHookKey('PreToolUse', undefined, raw);
      const fresh = load();
      fresh.setValues(
        buildHookDeleteWrites(fresh, SettingScope.Workspace, resolvedKey),
      );
      const hooks = readWorkspaceSettings()['hooks'] as Record<string, unknown>;
      expect(hooks['PreToolUse']).toEqual([{ hooks: [sibling] }]);
    } finally {
      delete process.env['HOOK_BIN'];
    }
  });

  it('deletes from the user scope without touching the workspace file', () => {
    writeUserSettings({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [target] }] },
    });
    writeWorkspaceSettings({ hooks: { PreToolUse: [{ hooks: [sibling] }] } });
    const fresh = load();
    fresh.setValues(buildHookDeleteWrites(fresh, SettingScope.User, targetKey));
    expect(
      (readWorkspaceSettings()['hooks'] as Record<string, unknown>)[
        'PreToolUse'
      ],
    ).toEqual([{ hooks: [sibling] }]);
    const userOnDisk = JSON.parse(
      fs.readFileSync(path.join(home, 'settings.json'), 'utf8'),
    );
    // Main's unset-prune removes the emptied hooks container entirely.
    expect(userOnDisk['hooks']).toBeUndefined();
  });

  it('refuses to splice a raw position that no longer holds a keyable hook', () => {
    fixture();
    const fresh = load();
    const raw = fresh.forScope(SettingScope.Workspace).originalSettings
      .hooks as Record<string, unknown>;
    (raw['PreToolUse'] as Array<Record<string, unknown>>)[0]['hooks'] = [
      { name: 'placeholder-without-type' },
    ];
    expect(() =>
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    ).toThrow(WorkspaceHookNotFoundError);
    expect(
      (readWorkspaceSettings()['hooks'] as Record<string, unknown>)[
        'PreToolUse'
      ],
    ).toEqual([
      { matcher: 'Bash', hooks: [target, sibling] },
      { matcher: 'Write', hooks: [{ type: 'command', command: 'echo w' }] },
    ]);
  });

  it('ignores invalid command args so they cannot poison a valid sibling', () => {
    writeWorkspaceSettings({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: 'echo target', args: 'not-an-array' },
              target,
              sibling,
            ],
          },
        ],
      },
    });
    const fresh = load();
    fresh.setValues(
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    );
    expect(readWorkspaceSettings()['hooks']).toEqual({
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: 'echo target', args: 'not-an-array' },
            sibling,
          ],
        },
      ],
    });
  });

  it('splices a raw entry whose type uses an env placeholder', () => {
    vi.stubEnv('HOOK_TYPE', 'command');
    try {
      const raw = { type: '${HOOK_TYPE}', command: 'echo env-typed' };
      writeWorkspaceSettings({
        hooks: { PreToolUse: [{ hooks: [raw, sibling] }] },
      });
      const fresh = load();
      const key = computeHookKey('PreToolUse', undefined, {
        type: 'command',
        command: 'echo env-typed',
      });
      fresh.setValues(
        buildHookDeleteWrites(fresh, SettingScope.Workspace, key),
      );
      expect(readWorkspaceSettings()['hooks']).toEqual({
        PreToolUse: [{ hooks: [sibling] }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('never indexes non-event dotted keys under hooks', () => {
    writeWorkspaceSettings({
      hooks: {
        'a.b': [{ hooks: [{ type: 'command', command: 'echo dotted' }] }],
      },
    });
    const fresh = load();
    const key = computeHookKey('a.b', undefined, {
      type: 'command',
      command: 'echo dotted',
    });
    expect(() =>
      buildHookDeleteWrites(fresh, SettingScope.Workspace, key),
    ).toThrow(WorkspaceHookNotFoundError);
  });

  it('deletes a registered whitespace shell-form command matching HookRegistry rules', () => {
    const blankShell = { type: 'command', command: ' ' };
    writeWorkspaceSettings({
      hooks: { PreToolUse: [{ hooks: [blankShell, sibling] }] },
    });
    const fresh = load();
    const key = computeHookKey('PreToolUse', undefined, blankShell);
    fresh.setValues(buildHookDeleteWrites(fresh, SettingScope.Workspace, key));
    expect(readWorkspaceSettings()['hooks']).toEqual({
      PreToolUse: [{ hooks: [sibling] }],
    });
  });

  it.each([
    { type: '$bad', nope: 1 },
    { type: '$T', command: 'echo x', args: 'not-an-array' },
  ])('refuses to splice a drifted placeholder-type raw entry %j', (badRaw) => {
    fixture();
    const fresh = load();
    const raw = fresh.forScope(SettingScope.Workspace).originalSettings
      .hooks as Record<string, unknown>;
    (raw['PreToolUse'] as Array<Record<string, unknown>>)[0]['hooks'] = [
      badRaw,
    ];
    expect(() =>
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    ).toThrow(WorkspaceHookNotFoundError);
  });

  it('refuses to splice past the end of a drifted raw hooks array', () => {
    fixture();
    const fresh = load();
    const raw = fresh.forScope(SettingScope.Workspace).originalSettings
      .hooks as Record<string, unknown>;
    (raw['PreToolUse'] as Array<Record<string, unknown>>)[0]['hooks'] = [];
    expect(() =>
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    ).toThrow(WorkspaceHookNotFoundError);
  });

  it('clears the deleted hook disable entry in the same batch', () => {
    writeWorkspaceSettings({
      hooks: {
        disabled: [targetKey],
        PreToolUse: [{ matcher: 'Bash', hooks: [target, sibling] }],
      },
    });
    const fresh = load();
    fresh.setValues(
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    );
    const hooks = readWorkspaceSettings()['hooks'] as Record<string, unknown>;
    expect(hooks['disabled']).toBeUndefined();
    expect(hooks['PreToolUse']).toEqual([
      { matcher: 'Bash', hooks: [sibling] },
    ]);
  });

  it('clears a disable entry written as the deleted hook name', () => {
    writeWorkspaceSettings({
      hooks: {
        disabled: ['tgt'],
        PreToolUse: [{ matcher: 'Bash', hooks: [target, sibling] }],
      },
    });
    const fresh = load();
    fresh.setValues(
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    );
    const hooks = readWorkspaceSettings()['hooks'] as Record<string, unknown>;
    expect(hooks['disabled']).toBeUndefined();
  });

  it('keeps a disable entry a remaining hook still claims', () => {
    const named = { type: 'command', command: 'echo other', name: 'tgt' };
    writeWorkspaceSettings({
      hooks: {
        disabled: ['tgt', targetKey],
        PreToolUse: [{ matcher: 'Bash', hooks: [target, sibling, named] }],
      },
    });
    const fresh = load();
    fresh.setValues(
      buildHookDeleteWrites(fresh, SettingScope.Workspace, targetKey),
    );
    const hooks = readWorkspaceSettings()['hooks'] as Record<string, unknown>;
    expect(hooks['disabled']).toEqual(['tgt']);
  });

  it('keeps a same-key sibling name owned by another hook', () => {
    const userHook = {
      type: 'command',
      command: 'echo shared',
      name: 'user-name',
    };
    const projectHook = {
      type: 'command',
      command: 'echo shared',
      name: 'project-name',
    };
    const sharedKey = computeHookKey('PreToolUse', undefined, userHook);
    writeUserSettings({
      hooks: {
        disabled: ['project-name'],
        PreToolUse: [{ hooks: [userHook] }],
      },
    });
    writeWorkspaceSettings({
      hooks: { PreToolUse: [{ hooks: [projectHook] }] },
    });
    const fresh = load();
    fresh.setValues(buildHookDeleteWrites(fresh, SettingScope.User, sharedKey));
    const userOnDisk = JSON.parse(
      fs.readFileSync(path.join(home, 'settings.json'), 'utf8'),
    );
    expect(userOnDisk['hooks']['disabled']).toEqual(['project-name']);
  });

  it('keeps a shared name two hooks with one key both carry', () => {
    const userHook = { type: 'command', command: 'echo pair', name: 'pair' };
    const projectHook = { type: 'command', command: 'echo pair', name: 'pair' };
    const sharedKey = computeHookKey('PreToolUse', undefined, userHook);
    writeUserSettings({
      hooks: {
        disabled: ['pair'],
        PreToolUse: [{ hooks: [userHook] }],
      },
    });
    writeWorkspaceSettings({
      hooks: { PreToolUse: [{ hooks: [projectHook] }] },
    });
    const fresh = load();
    fresh.setValues(buildHookDeleteWrites(fresh, SettingScope.User, sharedKey));
    const userOnDisk = JSON.parse(
      fs.readFileSync(path.join(home, 'settings.json'), 'utf8'),
    );
    expect(userOnDisk['hooks']['disabled']).toEqual(['pair']);
  });

  it('keeps a disable entry a runtime hook outside settings claims', () => {
    writeWorkspaceSettings({
      hooks: {
        disabled: ['tgt', targetKey],
        PreToolUse: [{ matcher: 'Bash', hooks: [target, sibling] }],
      },
    });
    const fresh = load();
    fresh.setValues(
      buildHookDeleteWrites(
        fresh,
        SettingScope.Workspace,
        targetKey,
        undefined,
        {
          names: new Set(['tgt']),
          keys: new Set([targetKey]),
        },
      ),
    );
    const hooks = readWorkspaceSettings()['hooks'] as Record<string, unknown>;
    expect(hooks['disabled']).toEqual(['tgt', targetKey]);
  });

  it('keeps an alias key another settings hook still mints', () => {
    const userHook = { type: 'prompt', prompt: 'user prompt' };
    const key = computeHookKey('UserPromptSubmit', undefined, userHook);
    const otherHook = { type: 'prompt', prompt: 'other prompt' };
    const aliasKey = computeHookKey('UserPromptSubmit', undefined, otherHook);
    writeUserSettings({
      hooks: {
        disabled: [aliasKey],
        UserPromptSubmit: [{ hooks: [userHook] }],
      },
    });
    writeWorkspaceSettings({
      hooks: { UserPromptSubmit: [{ hooks: [otherHook] }] },
    });
    const fresh = load();
    const writes = buildHookDeleteWrites(
      fresh,
      SettingScope.User,
      key,
      undefined,
      undefined,
      [aliasKey],
    );
    expect(writes.some((write) => write.key === 'hooks.disabled')).toBe(false);
    fresh.setValues(writes);
    const userOnDisk = JSON.parse(
      fs.readFileSync(path.join(home, 'settings.json'), 'utf8'),
    );
    expect(userOnDisk['hooks']['disabled']).toEqual([aliasKey]);
  });
});
