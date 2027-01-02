/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV } from '@qwen-code/acp-bridge/standbyChannelPool';
import { start_sandbox } from '@qwen-code/serve/sandbox.js';
import { type CliArgs, loadCliConfig } from './config/config.js';
import { parseArguments } from './config/parse-arguments.js';
import { REPORTED_MIGRATIONS_ENV } from './config/shared-env-keys.js';
import { loadSandboxConfig } from './config/sandboxConfig.js';
import {
  LoadedSettings,
  loadSettings,
  SettingScope,
  type SettingsFile,
} from './config/settings.js';
import { main } from './llm.js';
import { setupStartupWorktree } from './startup/worktreeStartup.js';
import { cleanupCheckpoints } from './utils/cleanup.js';
import {
  relaunchAppInChildProcess,
  relaunchOnExitCode,
} from './utils/relaunch.js';
import { writeStderrLine } from './utils/stdioHelpers.js';

vi.mock('./config/parse-arguments.js', () => ({ parseArguments: vi.fn() }));
vi.mock('./startup/worktreeStartup.js', () => ({
  setupStartupWorktree: vi.fn(),
}));
vi.mock('./utils/cleanup.js', () => ({ cleanupCheckpoints: vi.fn() }));
vi.mock('./utils/relaunch.js', () => ({
  exitWhenSupervisorExits: vi.fn(),
  relaunchAppInChildProcess: vi.fn(),
  relaunchOnExitCode: vi.fn(async (run: () => Promise<number>) =>
    process.exit(await run()),
  ),
}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));
vi.mock('@qwen-code/serve/sandbox.js', () => ({
  start_sandbox: vi.fn().mockResolvedValue(0),
}));
vi.mock('@qwen-code/serve/support/config/sandboxConfig.js', () => ({
  loadSandboxConfig: vi.fn(),
}));
vi.mock('@qwen-code/serve/support/config/config.js', () => ({
  loadCliConfig: vi.fn(),
  isDebugMode: () => false,
  buildDisabledSkillNamesProvider: () => () => new Set(),
  buildEnabledSkillNamesProvider: () => () => new Set(),
}));
vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/settings/config/settings.js')
  >()),
  loadSettings: vi.fn(),
  preResolveHomeEnvOverrides: vi.fn(),
}));

const originalEnv = process.env;
const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const listeners = new Set(process.listeners('unhandledRejection'));
let migrationWarnings: string[];

function hookFile(
  scope: SettingScope,
  timeout = 1500,
  advisorMaxUses?: number,
) {
  const hook = { type: 'command', command: 'check', timeout };
  const rawJson = JSON.stringify({
    $version: 4,
    advisorMaxUses,
    hooks: { PreToolUse: [{ hooks: [hook] }] },
  });
  const settings = JSON.parse(rawJson) as SettingsFile['settings'];
  return {
    path: `${scope}.json`,
    settings,
    originalSettings: settings,
    rawJson,
  };
}

function warnings() {
  return vi
    .mocked(writeStderrLine)
    .mock.calls.map(([line]) => line)
    .filter((line) => line.includes('hooks.PreToolUse[0].hooks[0].timeout'));
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...originalEnv };
  delete process.env['QWEN_CODE_SIMPLE'];
  delete process.env['SANDBOX'];
  delete process.env['QWEN_SANDBOX'];
  delete process.env['QWEN_CODE_NO_RELAUNCH'];
  delete process.env['QWEN_SANDBOX_IMAGE'];
  delete process.env[REPORTED_MIGRATIONS_ENV];
  Object.defineProperty(process.stdin, 'isTTY', {
    value: false,
    configurable: true,
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
  migrationWarnings = ['migrated settings'];
  vi.mocked(loadSettings).mockReturnValue(
    new LoadedSettings(
      hookFile(SettingScope.System),
      hookFile(SettingScope.SystemDefaults),
      hookFile(SettingScope.User),
      hookFile(SettingScope.Workspace),
      true,
      new Set(),
      migrationWarnings,
    ),
  );
  vi.mocked(loadCliConfig).mockResolvedValue({
    getModelsConfig: () => ({ getCurrentAuthType: () => null }),
    getSessionId: () => undefined,
  } as unknown as Config);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = originalEnv;
  if (originalIsTTY)
    Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
  else delete (process.stdin as { isTTY?: unknown }).isTTY;
  for (const listener of process.listeners('unhandledRejection')) {
    if (!listeners.has(listener))
      process.removeListener('unhandledRejection', listener);
  }
});

it.each(['piped prompt', 'sandbox auth failure'])(
  'reports all scopes once before exit on %s',
  async (reason) => {
    if (reason === 'piped prompt') {
      vi.mocked(parseArguments).mockResolvedValue({
        promptInteractive: 'hello',
      } as CliArgs);
    } else {
      vi.mocked(loadSandboxConfig).mockResolvedValue({
        command: 'docker',
        image: 'fixture',
      });
      vi.mocked(loadCliConfig).mockResolvedValue({
        getModelsConfig: () => {
          throw new Error('test auth failure');
        },
      } as unknown as Config);
    }
    await expect(main()).rejects.toThrow('exit 1');
    expect(start_sandbox).not.toHaveBeenCalled();
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        reason === 'piped prompt'
          ? '--prompt-interactive'
          : 'test auth failure',
      ),
    );
    expectAllWarningsOnce();
    expect(
      vi.mocked(writeStderrLine).mock.invocationCallOrder.at(-1),
    ).toBeLessThan(vi.mocked(process.exit).mock.invocationCallOrder[0]);
  },
);

function expectAllWarningsOnce() {
  expect(warnings()).toHaveLength(4);
  for (const scope of Object.values(SettingScope)) {
    expect(warnings()).toContainEqual(
      expect.stringContaining(`in ${scope}.json`),
    );
  }
  expect(
    vi
      .mocked(writeStderrLine)
      .mock.calls.filter(([line]) => line === 'Warning: migrated settings'),
  ).toHaveLength(1);
}

it('reports settings before rejecting the execution sandbox selection', async () => {
  process.env['QWEN_SANDBOX'] = 'bwrap';
  const settings = loadSettings();
  vi.mocked(loadSettings).mockImplementationOnce(() => {
    process.env[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV] = 'from-settings';
    return settings;
  });
  await expect(main()).rejects.toThrow('Whole-CLI bwrap has been removed');
  expect(process.env[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]).toBeUndefined();
  expect(loadSandboxConfig).not.toHaveBeenCalled();
  expectAllWarningsOnce();
});

it('preserves the original error if a preflight step fails', async () => {
  const error = new Error('checkpoint cleanup failed');
  vi.mocked(cleanupCheckpoints).mockRejectedValueOnce(error);
  await expect(main()).rejects.toBe(error);
  expect(loadSandboxConfig).not.toHaveBeenCalled();
  expectAllWarningsOnce();
});

it.each(['sandbox config', 'CLI config'])(
  'flushes warnings before propagating a %s failure',
  async (step) => {
    const error = new Error(step);
    vi.mocked(loadSandboxConfig).mockResolvedValue({
      command: 'docker',
      image: 'fixture',
    });
    if (step === 'sandbox config') {
      vi.mocked(loadSandboxConfig).mockRejectedValueOnce(error);
    } else {
      vi.mocked(loadCliConfig).mockRejectedValueOnce(error);
    }
    await expect(main()).rejects.toBe(error);
    expectAllWarningsOnce();
  },
);

it.each(['docker', 'sandbox-exec'] as const)(
  'reports settings before a rejected %s launch exits',
  async (command) => {
    const real = await vi.importActual<typeof import('./utils/relaunch.js')>(
      './utils/relaunch.js',
    );
    vi.mocked(relaunchOnExitCode).mockImplementationOnce(
      real.relaunchOnExitCode,
    );
    vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    vi.mocked(loadSandboxConfig).mockResolvedValue({
      command,
      image: 'fixture',
    });
    vi.mocked(start_sandbox).mockRejectedValueOnce(new Error('launch failed'));
    await expect(main()).rejects.toThrow('exit 1');
    expect(writeStderrLine).toHaveBeenCalledWith('launch failed');
    expectAllWarningsOnce();
    expect(
      vi.mocked(writeStderrLine).mock.invocationCallOrder.at(-1),
    ).toBeLessThan(vi.mocked(process.exit).mock.invocationCallOrder[0]);
  },
);

it('reports settings before a supervised exit and only new warnings on restart', async () => {
  vi.mocked(loadSandboxConfig).mockResolvedValue(undefined);
  vi.mocked(relaunchAppInChildProcess).mockImplementationOnce(async () =>
    process.exit(9),
  );
  await expect(main()).rejects.toThrow('exit 9');
  expectAllWarningsOnce();
  expect(
    vi.mocked(writeStderrLine).mock.invocationCallOrder.at(-1),
  ).toBeLessThan(
    vi.mocked(relaunchAppInChildProcess).mock.invocationCallOrder[0],
  );

  const [, , options] = vi.mocked(relaunchAppInChildProcess).mock.calls[0];
  const marker = REPORTED_MIGRATIONS_ENV;
  expect(options?.childEnv?.[marker]).toBeTruthy();
  expect(options?.childEnv?.[marker]).not.toContain('migrated settings');
  vi.mocked(writeStderrLine).mockClear();
  Object.assign(process.env, options?.childEnv);
  process.env['QWEN_CODE_NO_RELAUNCH'] = 'true';
  migrationWarnings.push('child migration');
  vi.mocked(loadSandboxConfig).mockRejectedValueOnce(new Error('stop'));
  await expect(main()).rejects.toThrow('stop');
  expect(process.env[marker]).toBeUndefined();
  expect(writeStderrLine).toHaveBeenCalledWith('Warning: child migration');
  expect(writeStderrLine).not.toHaveBeenCalledWith(
    'Warning: migrated settings',
  );
  expect(warnings()).toEqual([]);
});

it('reports migrations when the user opts out of relaunch', async () => {
  process.env['QWEN_CODE_NO_RELAUNCH'] = 'true';
  vi.mocked(loadSandboxConfig).mockResolvedValueOnce(undefined);
  vi.mocked(relaunchAppInChildProcess).mockImplementationOnce(async () => {
    expect(process.env['QWEN_CODE_NO_RELAUNCH']).toBe('true');
    expect(writeStderrLine).toHaveBeenCalledWith('Warning: migrated settings');
  });
  vi.mocked(setupStartupWorktree).mockImplementationOnce(async () => {
    expectAllWarningsOnce();
    throw new Error('stop');
  });
  await expect(main()).rejects.toThrow('stop');
  expect(relaunchAppInChildProcess).toHaveBeenCalledOnce();
  expectAllWarningsOnce();
});

it.each([
  ['docker', 0],
  ['podman', 0],
  ['sandbox-exec', 127],
] as const)(
  'reports settings before %s starts even if the CLI never runs',
  async (command, exitCode) => {
    vi.mocked(loadSandboxConfig).mockResolvedValue({
      command,
      image: 'fixture',
    });
    vi.mocked(start_sandbox).mockImplementationOnce(async (...args) => {
      expect(args[4]?.[REPORTED_MIGRATIONS_ENV]).toMatch(
        /^[\w-]{43}(,[\w-]{43})*$/,
      );
      expect(process.env[REPORTED_MIGRATIONS_ENV]).toBeUndefined();
      expectAllWarningsOnce();
      return exitCode;
    });
    await expect(main()).rejects.toThrow(`exit ${exitCode}`);
    expect(start_sandbox).toHaveBeenCalledOnce();
  },
);

it.each([
  ['docker', SettingScope.System],
  ['podman', SettingScope.SystemDefaults],
] as const)(
  'reports managed settings even if %s exits before the CLI starts',
  async (command, scope) => {
    const managed = (layer: SettingScope) =>
      hookFile(layer, 1500, layer === scope ? -1 : undefined);
    vi.mocked(loadSettings).mockReturnValue(
      new LoadedSettings(
        managed(SettingScope.System),
        managed(SettingScope.SystemDefaults),
        hookFile(SettingScope.User),
        hookFile(SettingScope.Workspace),
        true,
        new Set(),
        migrationWarnings,
      ),
    );
    vi.mocked(loadSandboxConfig).mockResolvedValue({
      command,
      image: 'fixture',
    });
    vi.mocked(start_sandbox).mockImplementationOnce(async () => {
      expectAllWarningsOnce();
      expect(writeStderrLine).toHaveBeenCalledWith(
        expect.stringContaining('advisorMaxUses'),
      );
      return 125;
    });
    await expect(main()).rejects.toThrow('exit 125');
    expect(start_sandbox).toHaveBeenCalledOnce();
  },
);

it('bounds the container marker without dropping host diagnostics', async () => {
  for (let i = 1; i <= 130; ++i) migrationWarnings.push('migration ' + i);
  vi.mocked(loadSandboxConfig).mockResolvedValue({
    command: 'docker',
    image: 'fixture',
  });
  vi.mocked(start_sandbox).mockImplementationOnce(async (...args) => {
    const marker = args[4]?.[REPORTED_MIGRATIONS_ENV];
    expect(marker?.split(',')).toHaveLength(128);
    expect(marker).not.toContain('migration ');
    expect(writeStderrLine).toHaveBeenCalledWith('Warning: migration 130');
    expectAllWarningsOnce();
    return 0;
  });
  await expect(main()).rejects.toThrow('exit 0');
  expect(start_sandbox).toHaveBeenCalledOnce();
});

it.each([1500, 2500])(
  'deduplicates mounted settings and keeps new container warnings (timeout %i)',
  async (timeout) => {
    vi.mocked(loadSandboxConfig).mockResolvedValue({
      command: 'docker',
      image: 'fixture',
    });
    vi.mocked(start_sandbox).mockResolvedValueOnce(0);
    await expect(main()).rejects.toThrow('exit 0');
    const childEnv = vi.mocked(start_sandbox).mock.calls[0][4];
    const marker = childEnv?.[REPORTED_MIGRATIONS_ENV];
    expect(marker).toBeTruthy();
    expect(marker).not.toContain('User.json');
    process.env[REPORTED_MIGRATIONS_ENV] = marker;
    const blank = { settings: {}, originalSettings: {}, path: '' };
    const mounted = {
      ...hookFile(SettingScope.User),
      path: '/container/user.json',
    };
    const workspace = {
      ...hookFile(SettingScope.Workspace, timeout, -1),
      path: '/container/workspace.json',
    };
    vi.mocked(loadSettings).mockReturnValue(
      new LoadedSettings(
        blank,
        blank,
        mounted,
        workspace,
        true,
        new Set(),
        migrationWarnings,
      ),
    );
    vi.mocked(writeStderrLine).mockClear();
    process.env['SANDBOX'] = 'docker';
    vi.mocked(setupStartupWorktree).mockRejectedValueOnce(
      new Error('stop in child'),
    );
    await expect(main()).rejects.toThrow('stop in child');
    expect(warnings()).toEqual(
      timeout === 1500 ? [] : [expect.stringContaining('2500 ms')],
    );
    expect(writeStderrLine).not.toHaveBeenCalledWith(
      'Warning: migrated settings',
    );
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('advisorMaxUses'),
    );
  },
);

it('scrubs reintroduced markers after settings and sandbox authentication', async () => {
  const blank = { settings: {}, originalSettings: {}, path: '' };
  const settings = new LoadedSettings(
    blank,
    blank,
    blank,
    blank,
    true,
    new Set(),
  );
  vi.mocked(loadSettings).mockImplementationOnce(() => {
    process.env[REPORTED_MIGRATIONS_ENV] = 'from-settings';
    return settings;
  });
  vi.mocked(loadSandboxConfig).mockImplementationOnce(async () => {
    expect(process.env[REPORTED_MIGRATIONS_ENV]).toBeUndefined();
    return { command: 'sandbox-exec', image: 'fixture' };
  });
  vi.mocked(loadCliConfig).mockResolvedValueOnce({
    getModelsConfig: () => ({
      getCurrentAuthType: () => {
        process.env[REPORTED_MIGRATIONS_ENV] = 'from-auth';
        process.env[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV] = 'from-auth';
        return null;
      },
    }),
    getSessionId: () => undefined,
  } as unknown as Config);
  vi.mocked(start_sandbox).mockImplementationOnce(async (...args) => {
    expect(process.env[REPORTED_MIGRATIONS_ENV]).toBeUndefined();
    expect(args[4]?.[REPORTED_MIGRATIONS_ENV]).toBeUndefined();
    expect(process.env[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]).toBeUndefined();
    expect(args[4]?.[PRIVATE_DIRECT_BIND_BOOTSTRAP_ENV]).toBeUndefined();
    return 0;
  });
  await expect(main()).rejects.toThrow('exit 0');
  expect(start_sandbox).toHaveBeenCalledOnce();
});
