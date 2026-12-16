/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/// <reference types="vitest/globals" />

import * as osActual from 'node:os';

vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof osActual>();
  return {
    ...actualOs,
    homedir: vi.fn(() => '/mock/home/user'),
    platform: vi.fn(() => 'linux'),
  };
});

vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof osActual>();
  return {
    ...actualOs,
    homedir: vi.fn(() => '/mock/home/user'),
    platform: vi.fn(() => 'linux'),
  };
});

vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi
    .fn()
    .mockReturnValue({ isTrusted: true, source: 'file' }),
}));

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mocked,
  type Mock,
} from 'vitest';
import * as fs from 'node:fs';
import stripJsonComments from 'strip-json-comments';
import { isWorkspaceTrusted } from '@qwen-code/settings/config/trustedFolders.js';
import {
  getUserSettingsPath,
  loadSettings,
  SettingScope,
  SETTINGS_VERSION,
  SETTINGS_VERSION_KEY,
  resetHomeEnvBootstrapForTesting,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/settings.js';

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    createDebugLogger: () => mockDebugLogger,
  };
});

delete process.env['QWEN_HOME'];
const USER_SETTINGS_PATH = getUserSettingsPath();
const MOCK_WORKSPACE_DIR = '/mock/workspace';

vi.mock('node:fs', async (importOriginal) => {
  // Get all the functions from the real 'fs' module
  const actualFs = await importOriginal<typeof fs>();

  return {
    ...actualFs, // Keep all the real functions
    // Now, just override the ones we need for the test
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    copyFileSync: vi.fn(),
    lstatSync: vi.fn(),
    fstatSync: vi.fn(),
    openSync: vi.fn(),
    closeSync: vi.fn(),
    fchmodSync: vi.fn(),
    chmodSync: vi.fn(),
    ftruncateSync: vi.fn(),
    mkdirSync: vi.fn(),
    mkdtempSync: vi.fn((prefix: string) => `${prefix}test`),
    rmSync: vi.fn(),
    statSync: vi.fn(() => ({
      isDirectory: () => false,
      isFile: () => true,
      mode: 0o600,
    })),
    realpathSync: vi.fn((p: fs.PathLike) => p.toString()),
  };
});

vi.mock('fs', async (importOriginal) => {
  // Get all the functions from the real 'fs' module
  const actualFs = await importOriginal<typeof fs>();

  return {
    ...actualFs, // Keep all the real functions
    // Now, just override the ones we need for the test
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    copyFileSync: vi.fn(),
    lstatSync: vi.fn(),
    fstatSync: vi.fn(),
    openSync: vi.fn(),
    closeSync: vi.fn(),
    fchmodSync: vi.fn(),
    chmodSync: vi.fn(),
    ftruncateSync: vi.fn(),
    mkdirSync: vi.fn(),
    mkdtempSync: vi.fn((prefix: string) => `${prefix}test`),
    rmSync: vi.fn(),
    statSync: vi.fn(() => ({
      isDirectory: () => false,
      isFile: () => true,
      mode: 0o600,
    })),
    realpathSync: vi.fn((p: fs.PathLike) => p.toString()),
  };
});

vi.mock('./extension.js', () => ({
  disableExtension: vi.fn(),
}));

vi.mock('strip-json-comments', () => ({
  default: vi.fn((content) => content),
}));

vi.mock('@qwen-code/settings/utils/jsonc-editor.js', async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import('@qwen-code/settings/utils/jsonc-editor.js')
    >();
  return {
    ...original,
    // Wrap with vi.fn so tests can spy/mock, but default to calling through
    // to the real implementation (which uses writeWithBackupSync).
    updateSettingsFilePreservingFormat: vi.fn((...args: unknown[]) =>
      original.updateSettingsFilePreservingFormat(
        ...(args as [string, Record<string, unknown>, boolean]),
      ),
    ),
  };
});

describe('Settings unset and empty-parent pruning', () => {
  let mockFsExistsSync: Mocked<typeof fs.existsSync>;
  let mockStripJsonComments: Mocked<typeof stripJsonComments>;
  let mockFsMkdirSync: Mocked<typeof fs.mkdirSync>;

  beforeEach(() => {
    vi.resetAllMocks();

    mockFsExistsSync = vi.mocked(fs.existsSync);
    mockFsMkdirSync = vi.mocked(fs.mkdirSync);
    mockStripJsonComments = vi.mocked(stripJsonComments);

    vi.mocked(osActual.homedir).mockReturnValue('/mock/home/user');
    (mockStripJsonComments as unknown as Mock).mockImplementation(
      (jsonString: string) => jsonString,
    );
    (mockFsExistsSync as Mock).mockReturnValue(false);
    (fs.readFileSync as Mock).mockImplementation(
      (p: fs.PathOrFileDescriptor) =>
        typeof p === 'number' ? Buffer.from('{broken') : '{}',
    );
    const regular = {
      isFile: () => true,
      nlink: 1,
      dev: 1,
      ino: 1,
      mode: 0o600,
    };
    (fs.lstatSync as Mock).mockReturnValue(regular);
    (fs.fstatSync as Mock).mockReturnValue(regular);
    (fs.openSync as Mock).mockImplementation(
      (p: fs.PathLike, flags: number | string) =>
        flags === 'wx'
          ? 101
          : flags ===
              (fs.constants.O_WRONLY |
                fs.constants.O_NOFOLLOW |
                fs.constants.O_NONBLOCK)
            ? 102
            : 100,
    );
    (fs.realpathSync as unknown as Mock).mockImplementation((p: fs.PathLike) =>
      p.toString(),
    );
    (mockFsMkdirSync as Mock).mockImplementation(() => undefined);
    vi.mocked(isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'file',
    });
    resetHomeEnvBootstrapForTesting();
    resetEnvironmentTrackingForTesting();
    // Ensure the mock delegates to the real implementation by default
    // (set up in vi.mock factory above).
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('unsets a nested key and prunes empty parent objects on disk and in memory', () => {
    const userSettingsContent = {
      [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
      serve: {
        maxSessions: 12,
      },
      ui: {
        theme: 'dark',
        hideTips: true,
      },
    };
    let onDisk = JSON.stringify(userSettingsContent);
    (mockFsExistsSync as Mock).mockImplementation(
      (p: fs.PathLike) => p === USER_SETTINGS_PATH,
    );
    (fs.readFileSync as Mock).mockImplementation(
      (p: fs.PathOrFileDescriptor) =>
        p === USER_SETTINGS_PATH ? onDisk : '{}',
    );

    const settings = loadSettings(MOCK_WORKSPACE_DIR);
    settings.setValue(SettingScope.User, 'serve.maxSessions', undefined);

    const writeCall = (fs.writeFileSync as Mock).mock.calls.at(-1);
    const written = JSON.parse(String(writeCall?.[1]));
    expect(written).toEqual({
      [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
      ui: { theme: 'dark', hideTips: true },
    });
    expect(settings.user.settings.serve).toBeUndefined();
    expect(settings.user.originalSettings.serve).toBeUndefined();

    onDisk = JSON.stringify(written);
    settings.setValue(SettingScope.User, 'ui.hideTips', undefined);
    const secondWriteCall = (fs.writeFileSync as Mock).mock.calls.at(-1);
    expect(JSON.parse(String(secondWriteCall?.[1]))).toEqual({
      [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
      ui: { theme: 'dark' },
    });
    expect(settings.user.settings.ui).toEqual({ theme: 'dark' });
  });

  it('does not create a nonexistent settings file when unsetting a key', () => {
    (mockFsExistsSync as Mock).mockReturnValue(false);
    (fs.readFileSync as Mock).mockImplementation(() => '{}');

    const settings = loadSettings(MOCK_WORKSPACE_DIR);
    (fs.writeFileSync as Mock).mockClear();

    settings.setValue(SettingScope.Workspace, 'serve.maxSessions', undefined);
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });

  it('preserves an explicit empty parent object on a no-op nested unset', () => {
    const content = JSON.stringify({
      [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
      ui: {},
    });
    (mockFsExistsSync as Mock).mockImplementation(
      (p: fs.PathLike) => p === USER_SETTINGS_PATH,
    );
    (fs.readFileSync as Mock).mockImplementation(
      (p: fs.PathOrFileDescriptor) =>
        p === USER_SETTINGS_PATH ? content : '{}',
    );

    const settings = loadSettings(MOCK_WORKSPACE_DIR);
    (fs.writeFileSync as Mock).mockClear();

    settings.setValue(SettingScope.User, 'ui.theme', undefined);
    expect(settings.user.settings.ui).toEqual({});
    expect(settings.user.originalSettings.ui).toEqual({});
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });

  it('prunes undefined markers and empty parents from originalSettings after setValues', () => {
    const content = JSON.stringify({
      [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
      serve: { maxSessions: 10 },
      ui: { theme: 'dark' },
    });
    (mockFsExistsSync as Mock).mockImplementation(
      (p: fs.PathLike) => p === USER_SETTINGS_PATH,
    );
    (fs.readFileSync as Mock).mockImplementation(
      (p: fs.PathOrFileDescriptor) =>
        p === USER_SETTINGS_PATH ? content : '{}',
    );

    const settings = loadSettings(MOCK_WORKSPACE_DIR);
    settings.setValues([
      {
        scope: SettingScope.User,
        key: 'serve.maxSessions',
        value: undefined,
      },
    ]);

    const writeCall = (fs.writeFileSync as Mock).mock.calls.at(-1);
    expect(JSON.parse(String(writeCall?.[1]))).toEqual({
      [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
      ui: { theme: 'dark' },
    });
    expect(settings.user.settings.serve).toBeUndefined();
    expect(settings.user.originalSettings.serve).toBeUndefined();
  });

  it('preserves an explicit empty parent object in originalSettings on a no-op setValues unset', () => {
    const content = JSON.stringify({
      [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
      ui: {},
    });
    (mockFsExistsSync as Mock).mockImplementation(
      (p: fs.PathLike) => p === USER_SETTINGS_PATH,
    );
    (fs.readFileSync as Mock).mockImplementation(
      (p: fs.PathOrFileDescriptor) =>
        p === USER_SETTINGS_PATH ? content : '{}',
    );

    const settings = loadSettings(MOCK_WORKSPACE_DIR);
    (fs.writeFileSync as Mock).mockClear();
    settings.setValues([
      { scope: SettingScope.User, key: 'ui.theme', value: undefined },
    ]);
    expect(settings.user.settings.ui).toEqual({});
    expect(settings.user.originalSettings.ui).toEqual({});
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });
});
