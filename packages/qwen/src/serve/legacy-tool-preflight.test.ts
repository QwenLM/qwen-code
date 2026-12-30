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
import { ALL_BUILTIN_TOOL_NAMES } from '@qwen-code/core';
import { resetServeFastPathHomeEnvBootstrapForTesting } from '@qwen-code/serve/fast-path-settings.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LEGACY_TOOL_ENTRIES } from '../legacy-tool-names.js';
import { findLegacyToolNamesInSettings } from '../legacy-tool-settings.js';
import {
  FAST_GATE_BUILTIN_TOOL_NAMES,
  assertNoLegacyToolNamesForServe,
  mayContainLegacyToolName,
} from './legacy-tool-preflight.js';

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
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', '');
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

  it('checks every trusted workspace in a multi-workspace list after skipping clean or untrusted ones', async () => {
    const cleanWorkspace = path.join(root, 'clean-workspace');
    const untrustedWorkspace = path.join(root, 'untrusted-workspace');
    const legacyWorkspace = path.join(root, 'legacy-workspace');
    mkdirSync(path.join(cleanWorkspace, '.qwen'), { recursive: true });
    mkdirSync(path.join(untrustedWorkspace, '.qwen'), { recursive: true });
    mkdirSync(path.join(legacyWorkspace, '.qwen'), { recursive: true });

    writeFileSync(
      path.join(home, '.qwen', 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    writeFileSync(
      path.join(home, '.qwen', 'trustedFolders.json'),
      JSON.stringify({
        [cleanWorkspace]: 'TRUST_FOLDER',
        [untrustedWorkspace]: 'DO_NOT_TRUST',
        [legacyWorkspace]: 'TRUST_FOLDER',
      }),
    );
    writeFileSync(path.join(cleanWorkspace, '.qwen', 'settings.json'), '{}');
    writeFileSync(
      path.join(untrustedWorkspace, '.qwen', 'settings.json'),
      JSON.stringify(LEGACY_HOOK_SETTINGS),
    );
    const secondProjectSettings = path.join(
      legacyWorkspace,
      '.qwen',
      'settings.json',
    );
    writeFileSync(secondProjectSettings, JSON.stringify(LEGACY_HOOK_SETTINGS));

    await expect(
      assertNoLegacyToolNamesForServe([
        untrustedWorkspace,
        cleanWorkspace,
        legacyWorkspace,
      ]),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `project settings (${secondProjectSettings})`,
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

  it('skips project and local layers when workspace is HOME or aliases user settings, matching SettingsService', async () => {
    // 1. User config home moved to a clean dir, while leftover ~/.qwen has 0.28 names.
    const cleanConfig = path.join(root, 'clean-config');
    mkdirSync(cleanConfig, { recursive: true });
    writeFileSync(path.join(cleanConfig, 'settings.json'), '{}');
    writeFileSync(
      path.join(home, '.qwen', 'settings.json'),
      JSON.stringify(LEGACY_HOOK_SETTINGS),
    );
    writeFileSync(
      path.join(home, '.qwen', 'settings.local.json'),
      JSON.stringify(LEGACY_HOOK_SETTINGS),
    );
    vi.stubEnv('QWEN_CONFIG_DIR', cleanConfig);

    const homeLink = path.join(root, 'home-link');
    symlinkSync(home, homeLink);
    await expect(
      assertNoLegacyToolNamesForServe(home),
    ).resolves.toBeUndefined();
    await expect(
      assertNoLegacyToolNamesForServe(homeLink),
    ).resolves.toBeUndefined();

    // 2. Default config dir: clean ~/.qwen/settings.json + legacy ~/.qwen/settings.local.json.
    vi.stubEnv('QWEN_CONFIG_DIR', undefined);
    writeFileSync(path.join(home, '.qwen', 'settings.json'), '{}');
    await expect(
      assertNoLegacyToolNamesForServe(home),
    ).resolves.toBeUndefined();

    // 3. QWEN_CLI_HOME moves the effective home directory (matching core homedir()).
    const cliHome = path.join(root, 'cli-home');
    mkdirSync(path.join(cliHome, '.qwen'), { recursive: true });
    writeFileSync(path.join(cliHome, '.qwen', 'settings.json'), '{}');
    writeFileSync(
      path.join(cliHome, '.qwen', 'settings.local.json'),
      JSON.stringify(LEGACY_HOOK_SETTINGS),
    );
    vi.stubEnv('QWEN_CLI_HOME', cliHome);
    await expect(
      assertNoLegacyToolNamesForServe(cliHome),
    ).resolves.toBeUndefined();

    // 4. User config dir explicitly pointed at a workspace's .qwen skips its local settings.
    vi.stubEnv('QWEN_CLI_HOME', undefined);
    writeFileSync(path.join(workspace, '.qwen', 'settings.json'), '{}');
    writeFileSync(
      path.join(workspace, '.qwen', 'settings.local.json'),
      JSON.stringify(LEGACY_HOOK_SETTINGS),
    );
    vi.stubEnv('QWEN_CONFIG_DIR', path.join(workspace, '.qwen'));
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

  it('honors a valid QWEN_CONFIG_DIR_NAME for project settings', async () => {
    const customProjectDir = path.join(workspace, 'mydir');
    mkdirSync(customProjectDir, { recursive: true });
    const projectSettingsPath = path.join(customProjectDir, 'settings.json');
    writeFileSync(projectSettingsPath, JSON.stringify(LEGACY_HOOK_SETTINGS));
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', 'mydir');

    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `project settings (${projectSettingsPath})`,
      ),
    });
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

  it('reads QWEN_CONFIG_DIR from ~/.qwen/.env and ~/.env even when QWEN_HOME is set, plus trusted workspace .env', async () => {
    const customQwenHome = path.join(root, 'custom-qwen-home');
    const legacyConfigDir = path.join(root, 'legacy-config-dir');
    mkdirSync(customQwenHome, { recursive: true });
    mkdirSync(legacyConfigDir, { recursive: true });
    writeFileSync(path.join(customQwenHome, 'settings.json'), '{}');
    const legacyConfigSettings = path.join(legacyConfigDir, 'settings.json');
    writeFileSync(legacyConfigSettings, JSON.stringify(LEGACY_HOOK_SETTINGS));

    // Exported QWEN_HOME points to a clean dir, while ~/.qwen/.env sets QWEN_CONFIG_DIR.
    vi.stubEnv('QWEN_HOME', customQwenHome);
    writeFileSync(
      path.join(home, '.qwen', '.env'),
      `QWEN_CONFIG_DIR='${legacyConfigDir}'\n`,
    );
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `user settings (${legacyConfigSettings})`,
      ),
    });

    // Also falls back to ~/.env when ~/.qwen/.env does not set QWEN_CONFIG_DIR.
    rmSync(path.join(home, '.qwen', '.env'));
    writeFileSync(
      path.join(home, '.env'),
      `QWEN_CONFIG_DIR='${legacyConfigDir}'\n`,
    );
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `user settings (${legacyConfigSettings})`,
      ),
    });

    // Trusted primary workspace .qwen/.env overrides home fallbacks when present.
    const cleanConfigDir = path.join(root, 'workspace-clean-config');
    mkdirSync(cleanConfigDir, { recursive: true });
    writeFileSync(path.join(cleanConfigDir, 'settings.json'), '{}');
    writeFileSync(
      path.join(workspace, '.qwen', '.env'),
      `QWEN_CONFIG_DIR='${cleanConfigDir}'\n`,
    );
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();
    expect(process.env['QWEN_CONFIG_DIR']).toBeUndefined();

    // Workspace `.env` fallback (when `.qwen/.env` is absent) is honored when trusted
    // and ignored when the workspace is explicitly DO_NOT_TRUST.
    rmSync(path.join(workspace, '.qwen', '.env'));
    rmSync(path.join(home, '.env'));
    writeFileSync(
      path.join(workspace, '.env'),
      `QWEN_CONFIG_DIR='${legacyConfigDir}'\n`,
    );
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `user settings (${legacyConfigSettings})`,
      ),
    });

    writeFileSync(
      path.join(customQwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    writeFileSync(
      path.join(customQwenHome, 'trustedFolders.json'),
      JSON.stringify({ [workspace]: 'DO_NOT_TRUST' }),
    );
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();

    // An explicitly exported process.env value beats `.env` fallbacks.
    writeFileSync(
      path.join(home, '.qwen', '.env'),
      `QWEN_CONFIG_DIR='${legacyConfigDir}'\n`,
    );
    vi.stubEnv('QWEN_CONFIG_DIR', cleanConfigDir);
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();
  });

  it('matches daemon env resolution for ancestor .env, settings.env, .env system trust path, and symlinked .qwen', async () => {
    // 1. Ancestor `.env` walk: parent directory `.env` sets QWEN_CONFIG_DIR.
    const parentDir = path.join(root, 'parent');
    const childWorkspace = path.join(parentDir, 'child');
    const legacyConfigDir = path.join(root, 'ancestor-legacy-config');
    mkdirSync(childWorkspace, { recursive: true });
    mkdirSync(legacyConfigDir, { recursive: true });
    const legacyConfigSettings = path.join(legacyConfigDir, 'settings.json');
    writeFileSync(legacyConfigSettings, JSON.stringify(LEGACY_HOOK_SETTINGS));
    writeFileSync(
      path.join(parentDir, '.env'),
      `QWEN_CONFIG_DIR='${legacyConfigDir}'\n`,
    );
    await expect(
      assertNoLegacyToolNamesForServe(childWorkspace),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `user settings (${legacyConfigSettings})`,
      ),
    });
    expect(process.env['QWEN_CONFIG_DIR']).toBeUndefined();

    // 2. `settings.env` block sets QWEN_CONFIG_DIR to a clean dir.
    rmSync(path.join(parentDir, '.env'));
    const cleanConfigDir = path.join(root, 'settings-env-clean');
    mkdirSync(cleanConfigDir, { recursive: true });
    writeFileSync(path.join(cleanConfigDir, 'settings.json'), '{}');
    writeFileSync(
      path.join(home, '.qwen', 'settings.json'),
      JSON.stringify({
        ...LEGACY_HOOK_SETTINGS,
        env: { QWEN_CONFIG_DIR: cleanConfigDir },
      }),
    );
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();
    expect(process.env['QWEN_CONFIG_DIR']).toBeUndefined();

    // 3. Home `.env` sets QWEN_CODE_SYSTEM_SETTINGS_PATH enabling folder trust.
    writeFileSync(path.join(home, '.qwen', 'settings.json'), '{}');
    const systemSettingsPath = path.join(root, 'system-settings.json');
    writeFileSync(
      systemSettingsPath,
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    writeFileSync(
      path.join(home, '.qwen', '.env'),
      `QWEN_CODE_SYSTEM_SETTINGS_PATH='${systemSettingsPath}'\n`,
    );
    writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify(LEGACY_HOOK_SETTINGS),
    );
    await expect(
      assertNoLegacyToolNamesForServe(workspace),
    ).resolves.toBeUndefined();

    // 4. Symlinked `<ws>/.qwen` -> `~/.qwen` does not skip `<ws>/.qwen/settings.local.json`
    // because SettingsService.resolve() compares user/project settings paths by string.
    rmSync(path.join(home, '.qwen', '.env'));
    const symlinkWorkspace = path.join(root, 'symlink-workspace');
    mkdirSync(symlinkWorkspace, { recursive: true });
    symlinkSync(path.join(home, '.qwen'), path.join(symlinkWorkspace, '.qwen'));
    writeFileSync(
      path.join(home, '.qwen', 'settings.local.json'),
      JSON.stringify(LEGACY_HOOK_SETTINGS),
    );
    await expect(
      assertNoLegacyToolNamesForServe(symlinkWorkspace),
    ).rejects.toMatchObject({
      exitCode: 52,
      message: expect.stringContaining(
        `local settings (${path.join(symlinkWorkspace, '.qwen', 'settings.local.json')})`,
      ),
    });
  });
});

describe('mayContainLegacyToolName superset gate', () => {
  it('uses only real builtin tool names so the gate remains a strict superset', () => {
    const allBuiltins = new Set<string>(ALL_BUILTIN_TOOL_NAMES);
    for (const tool of FAST_GATE_BUILTIN_TOOL_NAMES) {
      expect(allBuiltins.has(tool)).toBe(true);
    }
  });

  it('returns true whenever findLegacyToolNamesInSettings reports a problem, including removed tools and invalid regexes', () => {
    const cases: unknown[] = [
      ...LEGACY_TOOL_ENTRIES.flatMap(([name]) => [
        { permissions: { deny: [name] } },
        { hooks: { PreToolUse: [{ matcher: name, hooks: [] }] } },
      ]),
      { hooks: { PreToolUse: [{ matcher: 'save_memory', hooks: [] }] } },
      { hooks: { PreToolUse: [{ matcher: 'read_file(', hooks: [] }] } },
      { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] } },
      {
        hooks: {
          PreToolUse: [{ matcher: '^(run_shell_command|Bash)$', hooks: [] }],
        },
      },
    ];

    for (const settings of cases) {
      if (findLegacyToolNamesInSettings(settings).length > 0) {
        expect(mayContainLegacyToolName(settings)).toBe(true);
      }
    }
  });

  it('clears catch-all matchers like .* without triggering the full core import', () => {
    expect(
      mayContainLegacyToolName({
        hooks: { PreToolUse: [{ matcher: '.*', hooks: [] }] },
      }),
    ).toBe(false);
    expect(
      mayContainLegacyToolName({
        hooks: { PreToolUse: [{ matcher: 'save_memory', hooks: [] }] },
      }),
    ).toBe(true);
    expect(
      mayContainLegacyToolName({
        hooks: { PreToolUse: [{ matcher: 'read_file(', hooks: [] }] },
      }),
    ).toBe(true);
  });
});
