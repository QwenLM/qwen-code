/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { start_sandbox } from '@qwen-code/serve/sandbox.js';
import { type CliArgs, loadCliConfig } from './config/config.js';
import { parseArguments } from './config/parse-arguments.js';
import { loadSandboxConfig } from './config/sandboxConfig.js';
import {
  LoadedSettings,
  loadSettings,
  SettingScope,
  type SettingsFile,
} from './config/settings.js';
import { main } from './llm.js';
import { writeStderrLine } from './utils/stdioHelpers.js';

vi.mock('./config/parse-arguments.js', () => ({ parseArguments: vi.fn() }));
vi.mock('./utils/cleanup.js', () => ({ cleanupCheckpoints: vi.fn() }));
vi.mock('./utils/relaunch.js', () => ({
  exitWhenSupervisorExits: vi.fn(),
  relaunchOnExitCode: (run: () => Promise<number>) => run(),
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

function hookFile(scope: SettingScope) {
  const hook = { type: 'command', command: 'check', timeout: 1500 };
  const rawJson = JSON.stringify({
    $version: 4,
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
  delete process.env['QWEN_SANDBOX_IMAGE'];
  Object.defineProperty(process.stdin, 'isTTY', {
    value: false,
    configurable: true,
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
  vi.mocked(loadSettings).mockReturnValue(
    new LoadedSettings(
      hookFile(SettingScope.System),
      hookFile(SettingScope.SystemDefaults),
      hookFile(SettingScope.User),
      hookFile(SettingScope.Workspace),
      true,
      new Set(),
      ['migrated settings'],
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
  },
);

it.each(['docker', 'podman', 'sandbox-exec'] as const)(
  'reports only settings unavailable to the %s child before handoff',
  async (command) => {
    vi.mocked(loadSandboxConfig).mockResolvedValue({
      command,
      image: 'fixture',
    });
    vi.mocked(start_sandbox).mockImplementationOnce(async () => {
      expect(warnings()).toEqual(
        command === 'sandbox-exec'
          ? []
          : [
              expect.stringContaining('in System.json'),
              expect.stringContaining('in SystemDefaults.json'),
            ],
      );
      return 0;
    });
    await expect(main()).rejects.toThrow('exit 0');
    expect(start_sandbox).toHaveBeenCalledOnce();
  },
);
