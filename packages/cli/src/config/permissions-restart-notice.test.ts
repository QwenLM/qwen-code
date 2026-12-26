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
  let manager: PermissionManager;
  let listener: SettingsChangeListener;

  const edit = async (permissions: Settings['permissions']) => {
    merged.permissions = permissions;
    await listener([]);
  };

  beforeEach(() => {
    onNotice.mockClear();
    appEvents.on(AppEvent.PermissionsRestartRequired, onNotice);
    merged = { permissions: { allow: ['Bash(git *)'] } };
    manager = new PermissionManager({
      getPermissionsAllow: () => ['Bash(git *)', 'Bash(from-argv *)'],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
    } as unknown as ConstructorParameters<typeof PermissionManager>[0]);
    manager.initialize();
    registerPermissionsRestartNotice(
      {
        addChangeListener: (l: SettingsChangeListener) => {
          listener = l;
          return () => {};
        },
      } as unknown as SettingsWatcher,
      { merged } as unknown as LoadedSettings,
      { getPermissionManager: () => manager } as unknown as Config,
    );
  });

  afterEach(() => {
    appEvents.off(AppEvent.PermissionsRestartRequired, onNotice);
  });

  it.each(['allow', 'ask', 'deny'] as const)(
    'notifies once when an %s rule is added on disk',
    async (type) => {
      const permissions = { allow: ['Bash(git *)'], [type]: ['Bash(rm *)'] };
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
    manager.addPersistentRule('Bash(npm test)', 'allow');
    await edit({ allow: ['Bash(git *)', 'Bash(npm test)'] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('stays silent when AUTO mode set the saved allow rule aside', async () => {
    manager.stripDangerousRulesForAutoMode();
    manager.addPersistentRule('Bash', 'allow');
    await edit({ allow: ['Bash(git *)', 'Bash'] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('still notifies when only a session rule matches the saved rule', async () => {
    manager.addSessionAllowRule('Bash(npm test)');
    await edit({ allow: ['Bash(git *)', 'Bash(npm test)'] });
    expect(onNotice).toHaveBeenCalledOnce();
  });
});
