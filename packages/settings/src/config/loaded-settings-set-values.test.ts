/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_INBOX_AGENT_SETTINGS } from './serve-inbox-agent-schema.js';
import { replaceUserInboxAgentSettings } from './serve-inbox-agent-store.js';
import { loadSettings, SettingScope } from './settings.js';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('LoadedSettings batch writes', () => {
  it('commits only modified keys so stale memory keeps concurrent inbox settings', () => {
    const root = fs.mkdtempSync(join(tmpdir(), 'settings-set-values-'));
    dirs.push(root);
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(join(home, 'settings.json'), '{"$version": 4}\n', {
      mode: 0o600,
    });
    vi.stubEnv('QWEN_HOME', home);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', join(root, 'system'));
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', join(root, 'defaults'));

    const enabled = {
      ...DEFAULT_INBOX_AGENT_SETTINGS,
      mode: 'automatic' as const,
      modelServiceId: 'model',
      workspaceIds: ['workspace-a'],
    };
    replaceUserInboxAgentSettings(enabled, () => {});
    const staleCli = loadSettings(workspace, { skipLoadEnvironment: true });
    expect(staleCli.user.originalSettings.serve?.inboxAgent?.mode).toBe(
      'automatic',
    );

    replaceUserInboxAgentSettings(DEFAULT_INBOX_AGENT_SETTINGS, () => {});
    staleCli.setValues([
      { scope: SettingScope.User, key: 'ui.hideTips', value: true },
    ]);

    const saved = JSON.parse(
      fs.readFileSync(join(home, 'settings.json'), 'utf8'),
    ) as {
      ui?: { hideTips?: boolean };
      serve?: { inboxAgent?: unknown };
    };
    expect(saved.ui?.hideTips).toBe(true);
    expect(saved.serve?.inboxAgent).toEqual(DEFAULT_INBOX_AGENT_SETTINGS);
    expect(staleCli.user.originalSettings.ui?.hideTips).toBe(true);
  });

  it('passes each committing scope to assertCanCommit and stops before later scopes', () => {
    const root = fs.mkdtempSync(join(tmpdir(), 'settings-set-values-scopes-'));
    dirs.push(root);
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(join(home, 'settings.json'), '{"$version": 4}\n', {
      mode: 0o600,
    });
    const workspaceSettings = join(workspace, '.qwen', 'settings.json');
    fs.writeFileSync(workspaceSettings, '{"$version": 4}\n', { mode: 0o600 });
    vi.stubEnv('QWEN_HOME', home);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', join(root, 'system'));
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', join(root, 'defaults'));

    const loaded = loadSettings(workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const seen: Array<SettingScope | undefined> = [];
    expect(() =>
      loaded.setValues(
        [
          { scope: SettingScope.User, key: 'ui.hideTips', value: true },
          { scope: SettingScope.Workspace, key: 'ui.hideTips', value: true },
        ],
        undefined,
        (scope) => {
          seen.push(scope);
          if (scope === SettingScope.Workspace) {
            fs.writeFileSync(
              workspaceSettings,
              JSON.stringify({ $version: 4, ui: { hideTips: false } }),
            );
            throw new Error('conflict');
          }
        },
      ),
    ).toThrow('conflict');

    expect(seen).toEqual([SettingScope.User, SettingScope.Workspace]);
    expect(
      (
        JSON.parse(fs.readFileSync(join(home, 'settings.json'), 'utf8')) as {
          ui?: { hideTips?: boolean };
        }
      ).ui?.hideTips,
    ).toBe(true);
    expect(
      (
        JSON.parse(fs.readFileSync(workspaceSettings, 'utf8')) as {
          ui?: { hideTips?: boolean };
        }
      ).ui?.hideTips,
    ).toBe(false);
  });
});
