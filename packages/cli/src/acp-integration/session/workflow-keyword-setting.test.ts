/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as settingsModule from '../../config/settings.js';
import { LoadedSettings } from '../../config/settings.js';
import { createWorkflowKeywordSettingReader } from './workflow-keyword-setting.js';

describe('createWorkflowKeywordSettingReader', () => {
  let root: string;
  let workspace: string;
  let userPath: string;
  let workspacePath: string;
  let systemPath: string;
  let defaultsPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-keyword-reader-'));
    workspace = path.join(root, 'ws');
    userPath = path.join(root, 'user.json');
    systemPath = path.join(root, 'system.json');
    defaultsPath = path.join(root, 'defaults.json');
    workspacePath = path.join(workspace, '.qwen', 'settings.json');
    fs.mkdirSync(path.dirname(workspacePath), { recursive: true });
    fs.writeFileSync(
      userPath,
      JSON.stringify({ ui: { disableWorkflowKeywordTrigger: false } }),
    );
    fs.writeFileSync(workspacePath, JSON.stringify({}));
    fs.writeFileSync(systemPath, JSON.stringify({}));
    fs.writeFileSync(defaultsPath, JSON.stringify({}));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeLoaded(disabled = false, trusted = true): LoadedSettings {
    const userObj = { ui: { disableWorkflowKeywordTrigger: disabled } };
    return new LoadedSettings(
      { path: systemPath, originalSettings: {}, settings: {} },
      { path: defaultsPath, originalSettings: {}, settings: {} },
      { path: userPath, originalSettings: userObj, settings: userObj },
      { path: workspacePath, originalSettings: {}, settings: {} },
      trusted,
      new Set(),
    );
  }

  it('reuses seeded setting when settings files are unchanged and refreshes immediately on disk edit', () => {
    const settings = makeLoaded(false, true);
    const spy = vi
      .spyOn(settingsModule, 'readSettingsSnapshot')
      .mockReturnValue(makeLoaded(true, true));
    const reader = createWorkflowKeywordSettingReader(
      settings,
      workspace,
      true,
    );

    expect(reader.readEnabled(workspace, true)).toBe(true);
    expect(reader.readEnabled(workspace, true)).toBe(true);
    expect(spy).not.toHaveBeenCalled();

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(
      userPath,
      JSON.stringify({ ui: { disableWorkflowKeywordTrigger: true } }),
    );
    expect(reader.readEnabled(workspace, true)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);

    // Subsequent prompt with unchanged edited file hits cache again.
    expect(reader.readEnabled(workspace, true)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);

    // Trust change invalidates cache.
    expect(reader.readEnabled(workspace, false)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('falls through to readSettingsSnapshot for mock non-LoadedSettings objects', () => {
    const mockSettings = {
      merged: { ui: { disableWorkflowKeywordTrigger: false } },
    } as unknown as LoadedSettings;
    const spy = vi
      .spyOn(settingsModule, 'readSettingsSnapshot')
      .mockReturnValue({
        merged: { ui: { disableWorkflowKeywordTrigger: true } },
      } as unknown as ReturnType<typeof settingsModule.readSettingsSnapshot>);

    const reader = createWorkflowKeywordSettingReader(
      mockSettings,
      workspace,
      true,
    );
    expect(reader.readEnabled(workspace, true)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
