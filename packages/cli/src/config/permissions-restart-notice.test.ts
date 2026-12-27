/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { PermissionManager } from '@qwen-code/qwen-code-core/permissions/permission-manager.js';
import {
  SettingScope,
  type LoadedSettings,
  type Settings,
} from './settings.js';
import type {
  SettingsChangeListener,
  SettingsWatcher,
} from './settingsWatcher.js';
import { registerPermissionsRestartNotice } from './hot-reload.js';
import { appEvents, AppEvent } from '../utils/events.js';

describe('registerPermissionsRestartNotice', () => {
  const onNotice = vi.fn();
  let merged: Settings;
  let manager: PermissionManager | null;
  let listener: SettingsChangeListener;

  let dispose: () => void;
  let safeMode: boolean;
  const unsubscribe = vi.fn();
  const allowAtStartup = ['Bash(git *)', 'Bash(from-argv *)'];
  const config = {
    getPermissionsAllow: () => allowAtStartup,
    getPermissionsAsk: () => [],
    getPermissionsDeny: () => [],
    isSafeMode: () => safeMode,
    getPermissionManager: () => manager,
  } as unknown as Config;

  const register = (
    startup: Settings = merged,
    flags: Parameters<typeof registerPermissionsRestartNotice>[4] = {
      allowedTools: ['Bash(from-argv *)'],
    },
  ) => {
    dispose?.();
    dispose = registerPermissionsRestartNotice(
      {
        addChangeListener: (l: SettingsChangeListener) => {
          listener = l;
          return unsubscribe;
        },
      } as unknown as SettingsWatcher,
      {
        get merged() {
          return merged;
        },
      } as unknown as LoadedSettings,
      config,
      startup,
      flags,
    );
  };
  // The watcher passes the settings from right before the edit.
  const editSettings = async (after: Settings) => {
    const mergedBefore = merged;
    merged = after;
    await listener([
      {
        scope: SettingScope.User,
        path: '/settings.json',
        changeType: 'modified',
        mergedBefore,
      },
    ]);
  };
  const edit = (permissions: Settings['permissions']) =>
    editSettings({ ...merged, permissions });

  beforeEach(() => {
    onNotice.mockClear();
    appEvents.on(AppEvent.PermissionsRestartRequired, onNotice);
    merged = { permissions: { allow: ['Bash(git *)'] } };
    safeMode = false;
    manager = new PermissionManager(config);
    manager.initialize();
    register();
    unsubscribe.mockClear();
  });

  afterEach(() => {
    dispose();
    appEvents.off(AppEvent.PermissionsRestartRequired, onNotice);
  });

  it.each(['allow', 'ask', 'deny'] as const)(
    'notifies once when an %s rule is added on disk',
    async (type) => {
      const permissions = {
        allow: ['Bash(git *)'],
        ask: [] as string[],
        deny: [] as string[],
      };
      permissions[type].push('Bash(rm *)');
      await edit(permissions);
      await edit(permissions);
      expect(onNotice).toHaveBeenCalledOnce();
    },
  );

  it('notifies when a rule the session uses is removed on disk', async () => {
    await edit({});
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it('notifies when a rule moves from allow to deny', async () => {
    await edit({ deny: ['Bash(git *)'] });
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it('stays silent when an edit is undone', async () => {
    await edit({ allow: ['Bash(git *)'], deny: ['Bash(rm *)'] });
    onNotice.mockClear();
    await edit({ allow: ['Bash(git *)'] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it.each([
    ['WebFetch(example.com)', 'WebFetch(domain:example.com)'],
    ['WebFetch(example.com)', 'WebFetch(Example.COM.)'],
    ['Agent(coder,model:opus,type:*)', 'Agent(coder,type:*,model:opus)'],
    ['Bash', 'Bash()'],
  ])('stays silent when %s is respelled as %s', async (before, after) => {
    manager!.addPersistentRule(before, 'deny');
    merged = { permissions: { allow: ['Bash(git *)'], deny: [before] } };
    await edit({ allow: ['Bash(git *)'], deny: [after] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it.each([
    ['WebFetch(example.com)', 'WebFetch(example.org)'],
    ['WebFetch', 'WebFetch(domain:)'],
    ['Agent(coder,model:opus)', 'Agent(coder,model:haiku)'],
    ['Bash(git *)', 'Bash(GIT *)'],
    ['Bash', 'Bash(git *)'],
  ])('notifies when %s is changed to %s', async (before, after) => {
    manager!.addPersistentRule(before, 'deny');
    merged = { permissions: { allow: ['Bash(git *)'], deny: [before] } };
    await edit({ allow: ['Bash(git *)'], deny: [after] });
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it('stays silent for unrelated edits', async () => {
    await editSettings({ ...merged, ui: { theme: 'other' } });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('stays silent when "Always allow" saved a rule the session already uses', async () => {
    manager!.addPersistentRule('Bash(npm test)', 'allow');
    await edit({ allow: ['Bash(git *)', 'Bash(npm test)'] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it.each(['allow', 'ask', 'deny'] as const)(
    'stays silent when /permissions already applied an %s rule',
    async (type) => {
      const without = merged;
      manager!.addPersistentRule('Bash(npm test)', type);
      await edit({
        allow: ['Bash(git *)'],
        [type]: [
          ...(type === 'allow' ? ['Bash(git *)'] : []),
          'Bash(npm test)',
        ],
      });
      manager!.removePersistentRule('Bash(npm test)', type);
      await editSettings(without);
      expect(onNotice).not.toHaveBeenCalled();
    },
  );

  it('stays silent when AUTO mode set the saved allow rule aside', async () => {
    manager!.stripDangerousRulesForAutoMode();
    manager!.addPersistentRule('Bash', 'allow');
    await edit({ allow: ['Bash(git *)', 'Bash'] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('still notifies when only a session rule matches the saved rule', async () => {
    manager!.addSessionAllowRule('Bash(npm test)');
    await edit({ allow: ['Bash(git *)', 'Bash(npm test)'] });
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it('notifies when a rule added with /permissions is removed on disk', async () => {
    // The watcher does not report the write made by /permissions itself.
    manager!.addPersistentRule('Bash(npm test)', 'allow');
    merged = { permissions: { allow: ['Bash(git *)', 'Bash(npm test)'] } };
    await edit({ allow: ['Bash(git *)'] });
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it('notifies when a rule removed with /permissions is added back on disk', async () => {
    manager!.removePersistentRule('Bash(git *)', 'allow');
    merged = { permissions: { allow: [] } };
    await edit({ allow: ['Bash(git *)'] });
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it('notifies again when a rule restored with /permissions is removed again', async () => {
    await edit({});
    expect(onNotice).toHaveBeenCalledOnce();
    // The watcher does not report the write made by /permissions itself.
    merged = { permissions: { allow: ['Bash(git *)'] } };
    await edit({});
    expect(onNotice).toHaveBeenCalledTimes(2);
  });

  it('stays silent on an unrelated edit after /permissions deleted a rule from tools.allowed', async () => {
    merged = { tools: { allowed: ['Bash(git *)'] } };
    register();
    manager!.removePersistentRule('Bash(git *)', 'allow');
    await editSettings({ ...merged, ui: { theme: 'other' } });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('stays silent on an unrelated edit after /permissions saved a rule in an untrusted folder', async () => {
    // The merged settings leave out the workspace file of an untrusted folder.
    manager!.addPersistentRule('Bash(npm test)', 'allow');
    await editSettings({ ...merged, ui: { theme: 'other' } });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('stays silent when a removed rule is also a command-line flag', async () => {
    merged = { permissions: { allow: ['Bash(git *)', 'Bash(from-argv *)'] } };
    register();
    await edit({ allow: ['Bash(git *)'] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it.each([
    [['Bash(rm *)'], 0],
    [undefined, 1],
  ])(
    'compares a removed deny rule with the flags: --exclude-tools %j',
    async (excludeTools, notices) => {
      merged = { permissions: { deny: ['Bash(rm *)'] } };
      manager!.addPersistentRule('Bash(rm *)', 'deny');
      register(merged, { excludeTools });
      onNotice.mockClear();
      await edit({});
      expect(onNotice).toHaveBeenCalledTimes(notices);
    },
  );

  it.each([
    ['Bash(git *)', 'run_shell_command(git *)'],
    ['Bash(git *)', 'Bash(git:*)'],
  ])('stays silent when %s is respelled as %s', async (_from, to) => {
    await edit({ allow: [to] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('stays silent when "Always allow" saved a rule with an environment variable', async () => {
    vi.stubEnv('NOTICE_TEST_DIR', '/some/dir');
    try {
      manager!.addPersistentRule('Bash(ls $NOTICE_TEST_DIR)', 'allow');
      // Settings are loaded with environment variables filled in.
      await edit({ allow: ['Bash(git *)', 'Bash(ls /some/dir)'] });
      expect(onNotice).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([[[null]], [[1]], [[' ']], [['Bash(ls']], [5], [null]])(
    'ignores the deny value %j',
    async (deny) => {
      const before = merged;
      merged = {
        permissions: { allow: ['Bash(git *)'], deny },
      } as unknown as Settings;
      register(before);
      expect(onNotice).not.toHaveBeenCalled();
    },
  );

  it('reads a string as its characters, as the session does', async () => {
    const before = merged;
    merged = {
      permissions: { allow: ['Bash(git *)'], deny: 'ab' },
    } as unknown as Settings;
    register(before);
    expect(onNotice).toHaveBeenCalledOnce();
    onNotice.mockClear();
    await edit({ allow: ['Bash(git *)'], deny: ['a', 'b'] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('stays silent in safe mode, which ignores saved rules', async () => {
    safeMode = true;
    listener = () => {};
    register();
    await edit({ deny: ['Bash(rm *)'] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('stays silent when a removed rule is still in the legacy tools.allowed', async () => {
    merged = { ...merged, tools: { allowed: ['Bash(git *)'] } };
    await edit({ allow: [] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('notifies when a rule is added to the legacy tools.exclude', async () => {
    await editSettings({ ...merged, tools: { exclude: ['Bash(rm *)'] } });
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it('notifies about an edit made while the session was starting', () => {
    const startup = merged;
    merged = { permissions: { deny: ['Bash(rm *)'] } };
    register(startup);
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it('notifies when a rule is removed before the permission manager exists', async () => {
    manager = null;
    await edit({});
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it('keeps a notice until the UI subscribes', async () => {
    appEvents.off(AppEvent.PermissionsRestartRequired, onNotice);
    await edit({});
    appEvents.on(AppEvent.PermissionsRestartRequired, onNotice);
    await Promise.resolve();
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it('drops an early notice when the edit is undone before the UI subscribes', async () => {
    appEvents.off(AppEvent.PermissionsRestartRequired, onNotice);
    await edit({});
    await edit({ allow: ['Bash(git *)'] });
    appEvents.on(AppEvent.PermissionsRestartRequired, onNotice);
    await Promise.resolve();
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('stops when disposed', async () => {
    appEvents.off(AppEvent.PermissionsRestartRequired, onNotice);
    const hooks = appEvents.listenerCount('newListener');
    await edit({});
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(appEvents.listenerCount('newListener')).toBe(hooks - 1);
    appEvents.on(AppEvent.PermissionsRestartRequired, onNotice);
    await Promise.resolve();
    expect(onNotice).not.toHaveBeenCalled();
  });
});
