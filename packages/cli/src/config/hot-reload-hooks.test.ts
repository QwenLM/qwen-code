/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings, Settings } from './settings.js';
import type {
  SettingsChangeListener,
  SettingsWatcher,
} from './settingsWatcher.js';
import { registerDisableAllHooksHotReload } from './hot-reload.js';
import {
  getProjectHooksForApproval,
  loadHookApprovals,
  resetHookApprovalsForTesting,
} from './hook-approvals.js';
import { appEvents, AppEvent } from '../utils/events.js';

describe('registerDisableAllHooksHotReload', () => {
  let listener: SettingsChangeListener;
  let watcher: SettingsWatcher;
  let unsubscribe: Mock;
  let merged: Settings;
  let settings: LoadedSettings;
  let setDisableAllHooks: Mock;
  let setProjectHooksApproval: Mock;
  let setHooksFromSettings: Mock;
  let config: Config;
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'hot-reload-hooks-'));
    vi.stubEnv(
      'QWEN_CODE_HOOK_APPROVALS_PATH',
      join(tempDir, 'approvals.json'),
    );
    resetHookApprovalsForTesting();
    unsubscribe = vi.fn();
    watcher = {
      addChangeListener: vi.fn((l: SettingsChangeListener) => {
        listener = l;
        return unsubscribe;
      }),
    } as unknown as SettingsWatcher;
    merged = {} as Settings;
    settings = {
      merged,
      workspace: { path: '/tmp/unset/settings.json', originalSettings: {} },
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue(undefined),
      getProjectHooks: vi.fn().mockReturnValue(undefined),
    } as unknown as LoadedSettings;
    setDisableAllHooks = vi.fn(async () => {});
    setProjectHooksApproval = vi.fn();
    setHooksFromSettings = vi.fn();
    config = {
      setDisableAllHooks,
      setProjectHooksApproval,
      setHooksFromSettings,
    } as unknown as Config;
  });

  afterEach(() => {
    resetHookApprovalsForTesting();
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('forwards the merged disableAllHooks value on a settings change', async () => {
    const dispose = registerDisableAllHooksHotReload(watcher, settings, config);
    merged.disableAllHooks = true;
    await listener([]);
    expect(setProjectHooksApproval).toHaveBeenCalledWith(undefined, undefined);
    expect(setDisableAllHooks).toHaveBeenCalledWith(true);
    expect(setProjectHooksApproval.mock.invocationCallOrder[0]).toBeLessThan(
      setDisableAllHooks.mock.invocationCallOrder[0],
    );

    merged.disableAllHooks = false;
    await listener([]);
    expect(setDisableAllHooks).toHaveBeenLastCalledWith(false);

    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('loads the approved current block, not the stale startup block', async () => {
    const currentHooks = {
      PreToolUse: [
        { hooks: [{ type: 'command' as const, command: 'echo NEW-B' }] },
      ],
    };
    vi.mocked(settings.getProjectHooks).mockReturnValue(currentHooks);
    settings.workspace.originalSettings = {
      hooks: currentHooks,
    } as unknown as Settings;
    const subject = getProjectHooksForApproval(settings)!;
    await loadHookApprovals().setState(subject, 'approved');
    registerDisableAllHooksHotReload(watcher, settings, config);

    await listener([]);

    expect(setHooksFromSettings).toHaveBeenCalledWith(
      expect.objectContaining({ projectHooks: currentHooks }),
    );
    expect(setProjectHooksApproval).toHaveBeenCalledWith(subject, 'approved');
    expect(setHooksFromSettings.mock.invocationCallOrder[0]).toBeLessThan(
      setProjectHooksApproval.mock.invocationCallOrder[0],
    );
    expect(setProjectHooksApproval.mock.invocationCallOrder[0]).toBeLessThan(
      setDisableAllHooks.mock.invocationCallOrder[0],
    );
  });

  it('checks the target worktree decision before enabling hooks unattended', async () => {
    const hooks = {
      PreToolUse: [{ hooks: [{ type: 'command' as const, command: 'x' }] }],
    };
    vi.mocked(settings.getProjectHooks).mockReturnValue(hooks);
    settings.workspace.originalSettings = { hooks } as unknown as Settings;
    const subject = getProjectHooksForApproval(settings)!;
    Object.assign(config, {
      isInteractive: () => false,
      getTargetDir: () => tempDir,
    });
    registerDisableAllHooksHotReload(watcher, settings, config);

    await listener([]);

    expect(setProjectHooksApproval).toHaveBeenLastCalledWith(
      subject,
      'approved',
    );

    await loadHookApprovals().setState(
      { ...subject, root: tempDir },
      'rejected',
    );
    await listener([]);

    expect(setProjectHooksApproval).toHaveBeenLastCalledWith(
      subject,
      'rejected',
    );
  });

  it('keeps project hooks pending when enabling them in a container sandbox', async () => {
    vi.stubEnv('SANDBOX', 'qwen-code-sandbox-test');
    const hooks = {
      PreToolUse: [
        { hooks: [{ type: 'command' as const, command: 'fixture' }] },
      ],
    };
    vi.mocked(settings.getProjectHooks).mockReturnValue(hooks);
    settings.workspace.originalSettings = { hooks } as unknown as Settings;
    Object.assign(config, { isInteractive: () => false });
    registerDisableAllHooksHotReload(watcher, settings, config);

    await listener([]);

    expect(setProjectHooksApproval).toHaveBeenLastCalledWith(
      getProjectHooksForApproval(settings),
      'pending',
    );
  });

  it('does not re-approve a different block behind an existing or initializing registry', async () => {
    vi.mocked(settings.getProjectHooks).mockReturnValue({
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo NEW-B' }] }],
    });
    Object.assign(config, { getHookSystem: () => ({}) });
    registerDisableAllHooksHotReload(watcher, settings, config);

    await listener([]);

    expect(setHooksFromSettings).not.toHaveBeenCalled();
    expect(setProjectHooksApproval).not.toHaveBeenCalled();
    expect(setDisableAllHooks).toHaveBeenCalledWith(false);

    Object.assign(config, {
      getHookSystem: () => undefined,
      isHookSystemInitializing: () => true,
    });
    await listener([]);
    expect(setHooksFromSettings).not.toHaveBeenCalled();
    expect(setProjectHooksApproval).not.toHaveBeenCalled();
  });

  it('defaults an absent setting to false (hooks enabled)', async () => {
    registerDisableAllHooksHotReload(watcher, settings, config);
    await listener([]);
    expect(setDisableAllHooks).toHaveBeenCalledWith(false);
  });

  it('surfaces a setter failure without throwing into the watcher', async () => {
    const errors: string[] = [];
    const onError = (message: string) => errors.push(message);
    appEvents.on(AppEvent.LogError, onError);
    try {
      setDisableAllHooks.mockRejectedValueOnce(new Error('boom'));
      registerDisableAllHooksHotReload(watcher, settings, config);
      await expect(listener([])).resolves.toBeUndefined();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('disableAllHooks');
    } finally {
      appEvents.off(AppEvent.LogError, onError);
    }
  });
});
