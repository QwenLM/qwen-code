/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { PermissionManager } from '@qwen-code/qwen-code-core/permissions/permission-manager.js';
import type { LoadedSettings, Settings } from './settings.js';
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
  const allowAtStartup = ['Bash(git *)', 'Bash(from-argv *)'];
  const config = {
    getPermissionsAllow: () => allowAtStartup,
    getPermissionsAsk: () => [],
    getPermissionsDeny: () => [],
    isSafeMode: () => safeMode,
    getPermissionManager: () => manager,
  } as unknown as Config;

  const register = (startup: Settings = merged) => {
    dispose?.();
    dispose = registerPermissionsRestartNotice(
      {
        addChangeListener: (l: SettingsChangeListener) => {
          listener = l;
          return () => {};
        },
      } as unknown as SettingsWatcher,
      {
        get merged() {
          return merged;
        },
      } as unknown as LoadedSettings,
      config,
      startup,
    );
  };
  const edit = async (permissions: Settings['permissions']) => {
    merged = { ...merged, permissions };
    await listener([]);
  };

  beforeEach(() => {
    onNotice.mockClear();
    appEvents.on(AppEvent.PermissionsRestartRequired, onNotice);
    merged = { permissions: { allow: ['Bash(git *)'] } };
    safeMode = false;
    manager = new PermissionManager(config);
    manager.initialize();
    register();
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

  it('stays silent for unrelated edits', async () => {
    await listener([]);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('stays silent when "Always allow" saved a rule the session already uses', async () => {
    manager!.addPersistentRule('Bash(npm test)', 'allow');
    await edit({ allow: ['Bash(git *)', 'Bash(npm test)'] });
    expect(onNotice).not.toHaveBeenCalled();
  });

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

  it('ignores values that are not rules', async () => {
    merged = {
      permissions: { allow: 'Bash(ls)', deny: ['Bash(git *)', null, 1, ' '] },
    } as unknown as Settings;
    expect(() => register()).not.toThrow();
    onNotice.mockClear();
    await edit({ allow: 5 } as unknown as Settings['permissions']);
    await edit({ allow: ['Bash(git *)'] });
    onNotice.mockClear();
    await edit({ allow: ['Bash(git *)', 'Bash(ls'] });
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
    merged = { ...merged, tools: { exclude: ['Bash(rm *)'] } };
    await listener([]);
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
});
