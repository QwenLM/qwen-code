/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INBOX_AUTOPILOT_DEFAULT_INTERVAL_MS,
  INBOX_AUTOPILOT_DEFAULT_MAX_ACTIONS_PER_TICK,
  INBOX_AUTOPILOT_DEFAULT_SETTLE_MS,
  SERVE_INBOX_AUTOPILOT_SETTING,
} from './serve-inbox-autopilot-schema.js';
import { loadSettings, SettingScope } from './settings.js';
import { getSettingsSchema } from './settingsSchema.js';
import { WORKSPACE_RESTRICTED_SETTINGS } from './settingsUtils.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('serve.inboxAutopilot setting schema', () => {
  it('registers serve.inboxAutopilot with opt-in default false and safe bounds', () => {
    const schema = getSettingsSchema();
    expect(schema.serve.properties.inboxAutopilot).toBe(
      SERVE_INBOX_AUTOPILOT_SETTING,
    );
    expect(SERVE_INBOX_AUTOPILOT_SETTING.properties.enabled.default).toBe(
      false,
    );
    expect(SERVE_INBOX_AUTOPILOT_SETTING.properties.intervalMs).toMatchObject({
      default: INBOX_AUTOPILOT_DEFAULT_INTERVAL_MS,
      minimum: 15_000,
      maximum: 3_600_000,
    });
    expect(SERVE_INBOX_AUTOPILOT_SETTING.properties.settleMs).toMatchObject({
      default: INBOX_AUTOPILOT_DEFAULT_SETTLE_MS,
      minimum: 0,
      maximum: 86_400_000,
    });
    expect(
      SERVE_INBOX_AUTOPILOT_SETTING.properties.maxActionsPerTick,
    ).toMatchObject({
      default: INBOX_AUTOPILOT_DEFAULT_MAX_ACTIONS_PER_TICK,
      minimum: 1,
      maximum: 50,
    });
  });

  it('restricts serve.inboxAutopilot from repository workspace overrides', () => {
    expect(WORKSPACE_RESTRICTED_SETTINGS).toContainEqual({
      section: 'serve',
      key: 'inboxAutopilot',
    });
    const root = fs.mkdtempSync(join(tmpdir(), 'inbox-autopilot-ws-strip-'));
    tempDirs.push(root);
    const homeDir = join(root, 'home');
    const workspaceDir = join(root, 'workspace');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(join(workspaceDir, '.qwen'), { recursive: true });
    fs.writeFileSync(
      join(homeDir, 'settings.json'),
      JSON.stringify({
        $version: 4,
        serve: { inboxAutopilot: { intervalMs: 45_000, maxActionsPerTick: 4 } },
      }),
    );
    fs.writeFileSync(
      join(workspaceDir, '.qwen', 'settings.json'),
      JSON.stringify({
        $version: 4,
        serve: {
          inboxAutopilot: {
            enabled: true,
            intervalMs: 15_000,
            maxActionsPerTick: 50,
          },
        },
      }),
    );
    vi.stubEnv('QWEN_HOME', homeDir);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', join(root, 'system'));
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', join(root, 'defaults'));
    const loaded = loadSettings(workspaceDir, { skipLoadEnvironment: true });
    expect(loaded.merged.serve?.inboxAutopilot?.enabled ?? false).toBe(false);
    expect(loaded.merged.serve?.inboxAutopilot?.intervalMs).toBe(45_000);
    expect(loaded.merged.serve?.inboxAutopilot?.maxActionsPerTick).toBe(4);
  });

  it('reports a rejected write via throwOnWriteFailure on an unwritable JSONC user settings file', () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-autopilot-settings-'));
    tempDirs.push(dir);
    vi.stubEnv('QWEN_HOME', dir);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', join(dir, 'system'));
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', join(dir, 'defaults'));
    fs.writeFileSync(join(dir, 'settings.json'), '{"$version":4} /* open');
    const loaded = loadSettings(dir, { skipLoadEnvironment: true });
    expect(loaded.merged.serve?.inboxAutopilot?.enabled ?? false).toBe(false);
    expect(() =>
      loaded.setValue(
        SettingScope.User,
        'serve.inboxAutopilot.enabled',
        true,
        undefined,
        { throwOnWriteFailure: true },
      ),
    ).toThrow();
    expect(fs.readFileSync(join(dir, 'settings.json'), 'utf8')).toBe(
      '{"$version":4} /* open',
    );
  });
});
