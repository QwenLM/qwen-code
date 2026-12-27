/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resetServeFastPathHomeEnvBootstrapForTesting } from '@qwen-code/serve/fast-path-settings.js';
// Loaded here so that its cold import does not count against a test's timeout.
import '../legacy-tool-settings.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertNoLegacyToolNamesForServe } from './legacy-tool-preflight.js';

const LEGACY_HOOK_SETTINGS = {
  hooks: {
    PreToolUse: [
      {
        matcher: 'run_shell_command',
        hooks: [{ type: 'command', command: 'true' }],
      },
    ],
  },
};

describe('assertNoLegacyToolNamesForServe', () => {
  let root: string;
  let home: string;
  let workspace: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-serve-preflight-'));
    home = path.join(root, 'home');
    workspace = path.join(root, 'workspace');
    mkdirSync(path.join(home, '.qwen'), { recursive: true });
    mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', undefined);
    vi.stubEnv('QWEN_CONFIG_DIR', undefined);
    vi.stubEnv('QWEN_CLI_HOME', undefined);
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', undefined);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', undefined);
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', undefined);
    resetServeFastPathHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    resetServeFastPathHomeEnvBootstrapForTesting();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('passes when user and workspace settings have no 0.28 tool names', async () => {
    writeFileSync(
      path.join(home, '.qwen', 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] },
            {
              matcher: '^(run_shell_command|Bash)$',
              hooks: [{ type: 'command', command: 'true' }],
            },
          ],
        },
      }),
    );

    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();
  });

  it('fails with exitCode 52 for 0.28 hook matchers in user settings', async () => {
    const userSettingsPath = path.join(home, '.qwen', 'settings.json');
    writeFileSync(userSettingsPath, JSON.stringify(LEGACY_HOOK_SETTINGS));

    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `user settings (${userSettingsPath}): hooks.PreToolUse[0].matcher: \`run_shell_command\` is a 0.28 tool name; use \`Bash\` instead.`,
      ),
    });
  });

  it('checks trusted project and local settings and skips untrusted workspaces', async () => {
    writeFileSync(
      path.join(home, '.qwen', 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    const projectSettingsPath = path.join(workspace, '.qwen', 'settings.json');
    writeFileSync(projectSettingsPath, JSON.stringify(LEGACY_HOOK_SETTINGS));

    // Untrusted workspace must not fail startup.
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();

    // Once trusted, startup fails fast naming the project settings file.
    writeFileSync(
      path.join(home, '.qwen', 'trustedFolders.json'),
      JSON.stringify({ [workspace]: 'TRUST_FOLDER' }),
    );
    await expect(
      assertNoLegacyToolNamesForServe([workspace]),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `project settings (${projectSettingsPath})`,
      ),
    });

    // Local settings are also checked when trusted.
    rmSync(projectSettingsPath);
    const localSettingsPath = path.join(
      workspace,
      '.qwen',
      'settings.local.json',
    );
    writeFileSync(
      localSettingsPath,
      JSON.stringify({ permissions: { deny: ['read_file'] } }),
    );
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `local settings (${localSettingsPath}): permissions.deny[0]: \`read_file\` is a 0.28 tool name; use \`Read\` instead.`,
      ),
    });
  });

  it('honors QWEN_HOME from user .env and QWEN_CONFIG_DIR without mutating process.env', async () => {
    const customQwenHome = path.join(root, 'custom-qwen-home');
    mkdirSync(customQwenHome, { recursive: true });
    writeFileSync(
      path.join(home, '.qwen', '.env'),
      `QWEN_HOME='${customQwenHome}'\n`,
    );
    writeFileSync(
      path.join(customQwenHome, 'settings.json'),
      JSON.stringify(LEGACY_HOOK_SETTINGS),
    );

    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `user settings (${path.join(customQwenHome, 'settings.json')})`,
      ),
    });
    expect(process.env['QWEN_CONFIG_DIR']).toBeUndefined();

    // QWEN_CONFIG_DIR takes precedence over QWEN_HOME, matching Harness.
    const configDir = path.join(root, 'config-dir');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, 'settings.json'), '{}');
    vi.stubEnv('QWEN_CONFIG_DIR', configDir);
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();
  });

  it('deduplicates when workspace equals home (including via symlink) and ignores malformed JSON', async () => {
    const userSettingsPath = path.join(home, '.qwen', 'settings.json');
    writeFileSync(userSettingsPath, JSON.stringify(LEGACY_HOOK_SETTINGS));

    const homeLink = path.join(root, 'home-link');
    symlinkSync(home, homeLink);

    let error: Error | undefined;
    try {
      await assertNoLegacyToolNamesForServe(homeLink);
    } catch (caught) {
      error = caught as Error;
    }
    expect(error?.message.split('hooks.PreToolUse[0].matcher')).toHaveLength(2);

    writeFileSync(userSettingsPath, '{ broken json');
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();
  });

  it('honors QWEN_CONFIG_DIR from user .env and ignores unsafe QWEN_CONFIG_DIR_NAME', async () => {
    writeFileSync(
      path.join(home, '.qwen', 'settings.json'),
      JSON.stringify(LEGACY_HOOK_SETTINGS),
    );
    const cleanConfig = path.join(root, 'clean-config');
    mkdirSync(cleanConfig, { recursive: true });
    writeFileSync(path.join(cleanConfig, 'settings.json'), '{}');
    writeFileSync(
      path.join(home, '.qwen', '.env'),
      `QWEN_CONFIG_DIR='${cleanConfig}'\n`,
    );

    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();
    expect(process.env['QWEN_CONFIG_DIR']).toBeUndefined();

    // Unsafe QWEN_CONFIG_DIR_NAME must not escape home or workspace.
    rmSync(path.join(home, '.qwen', '.env'));
    resetServeFastPathHomeEnvBootstrapForTesting();
    const escapedDir = path.join(root, 'escaped');
    mkdirSync(escapedDir, { recursive: true });
    writeFileSync(path.join(home, '.qwen', 'settings.json'), '{}');
    writeFileSync(
      path.join(escapedDir, 'settings.json'),
      JSON.stringify(LEGACY_HOOK_SETTINGS),
    );
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', '../escaped');

    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();
  });
});
