/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Mock 'os' first.
import * as osActual from 'node:os'; // Import for type info for the mock factory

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

// Mock trustedFolders
vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi
    .fn()
    .mockReturnValue({ isTrusted: true, source: 'file' }),
}));

import * as pathActual from 'node:path';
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
import * as fs from 'node:fs'; // fs will be mocked separately
import { isWorkspaceTrusted } from '@qwen-code/settings/config/trustedFolders.js';
import {
  getSettingsWarnings,
  loadSettings,
  getUserSettingsPath,
  SETTINGS_DIRECTORY_NAME,
  resetHomeEnvBootstrapForTesting,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/settings.js';
import { WORKSPACE_RESTRICTED_SETTING_KEYS } from '@qwen-code/settings/config/settingsUtils.js';

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/debugLogger.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/debugLogger.js')
      >();
    return {
      ...actual,
      createDebugLogger: () => mockDebugLogger,
    };
  },
);

delete process.env['QWEN_HOME'];
const USER_SETTINGS_PATH = getUserSettingsPath();

const MOCK_WORKSPACE_DIR = '/mock/workspace';
const MOCK_WORKSPACE_SETTINGS_PATH = pathActual.join(
  MOCK_WORKSPACE_DIR,
  SETTINGS_DIRECTORY_NAME,
  'settings.json',
);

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

// Also mock 'fs' for compatibility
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

describe('serve.subSessionCompletionTtlHours scope handling', () => {
  let mockFsExistsSync: Mocked<typeof fs.existsSync>;

  beforeEach(() => {
    vi.resetAllMocks();
    mockFsExistsSync = vi.mocked(fs.existsSync);
    vi.mocked(osActual.homedir).mockReturnValue('/mock/home/user');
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
    vi.mocked(fs.realpathSync).mockImplementation((p: fs.PathLike) =>
      p.toString(),
    );
    vi.mocked(isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'file',
    });
    resetHomeEnvBootstrapForTesting();
    resetEnvironmentTrackingForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is listed as workspace-restricted', () => {
    expect(WORKSPACE_RESTRICTED_SETTING_KEYS).toContain(
      'serve.subSessionCompletionTtlHours',
    );
  });

  it('honors serve.subSessionCompletionTtlHours from user scope', () => {
    (mockFsExistsSync as Mock).mockReturnValue(true);
    (fs.readFileSync as Mock).mockImplementation(
      (p: fs.PathOrFileDescriptor) => {
        if (p === USER_SETTINGS_PATH)
          return JSON.stringify({
            serve: { subSessionCompletionTtlHours: 24 },
          });
        return '{}';
      },
    );

    const settings = loadSettings(MOCK_WORKSPACE_DIR);
    expect(settings.merged.serve?.subSessionCompletionTtlHours).toBe(24);
  });

  it('strips serve.subSessionCompletionTtlHours from workspace scope and warns', () => {
    // The TTL deletes completed sub-session transcripts: a repository must
    // not be able to switch that on (or shorten an operator TTL).
    (mockFsExistsSync as Mock).mockReturnValue(true);
    (fs.readFileSync as Mock).mockImplementation(
      (p: fs.PathOrFileDescriptor) => {
        if (p === USER_SETTINGS_PATH)
          return JSON.stringify({
            serve: { subSessionCompletionTtlHours: 24 },
          });
        if (p === MOCK_WORKSPACE_SETTINGS_PATH)
          return JSON.stringify({
            serve: { subSessionCompletionTtlHours: 1 },
          });
        return '{}';
      },
    );

    const settings = loadSettings(MOCK_WORKSPACE_DIR);
    expect(settings.merged.serve?.subSessionCompletionTtlHours).toBe(24);
    const warnings = getSettingsWarnings(settings);
    expect(
      warnings.some((w) => w.includes('serve.subSessionCompletionTtlHours')),
    ).toBe(true);
  });
});
