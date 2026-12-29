/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/// <reference types="vitest/globals" />

// Topic-split sibling of settings.test.ts for the reusable global-layers
// snapshot contract, keeping the parent suite under the test-file size gate.
// The mock preamble mirrors settings.test.ts so both suites resolve settings
// against the same mocked home and filesystem.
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

import path from 'node:path';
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
  loadSettings,
  readGlobalSettingsLayersSnapshot,
  getUserSettingsPath,
  getSystemSettingsPath,
  getSystemDefaultsPath,
  SETTINGS_DIRECTORY_NAME,
  SETTINGS_VERSION,
  SETTINGS_VERSION_KEY,
  resetHomeEnvBootstrapForTesting,
  resetEnvironmentTrackingForTesting,
  readSettingsSnapshot,
  type Settings,
} from './settings.js';
import { FatalConfigError } from '@qwen-code/qwen-code-core/utils/errors.js';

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

const MOCK_WORKSPACE_DIR = '/mock/workspace';

const fsOverrides = vi.hoisted(() => () => ({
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
  realpathSync: vi.fn((p: { toString(): string }) => p.toString()),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof fs>();
  return { ...actualFs, ...fsOverrides() };
});

vi.mock('fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof fs>();
  return { ...actualFs, ...fsOverrides() };
});

vi.mock('./extension.js', () => ({
  disableExtension: vi.fn(),
}));

vi.mock('strip-json-comments', () => ({
  default: vi.fn((content) => content),
}));

describe('Settings global layers snapshot', () => {
  let mockFsExistsSync: Mocked<typeof fs.existsSync>;
  let mockFsMkdirSync: Mocked<typeof fs.mkdirSync>;
  let mockStripJsonComments: Mocked<typeof stripJsonComments>;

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
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves operator Mod settings on the first load of a workspace', () => {
    vi.stubEnv('MOD_COLD_BOOT_POLICY', undefined);
    vi.stubEnv('MOD_COLD_BOOT_EVENT', '');
    const userPath = getUserSettingsPath();
    const files = new Map([
      [
        getSystemSettingsPath(),
        JSON.stringify({
          [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
          env: {
            MOD_COLD_BOOT_POLICY: 'reject',
            MOD_COLD_BOOT_EVENT: 'classic.Stop',
          },
        }),
      ],
      [
        userPath,
        JSON.stringify({
          [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
          pluginConfigs: {
            example: {
              unsupportedEvents: '${MOD_COLD_BOOT_POLICY}',
              options: { event: '${MOD_COLD_BOOT_EVENT}' },
            },
          },
        }),
      ],
      [
        path.join(path.dirname(userPath), '.env'),
        'MOD_COLD_BOOT_EVENT=tool.call\n',
      ],
      [
        path.join(MOCK_WORKSPACE_DIR, '.env'),
        'MOD_COLD_BOOT_EVENT=turn.start\n',
      ],
    ]);
    vi.mocked(fs.existsSync).mockImplementation((file) =>
      files.has(String(file)),
    );
    (fs.readFileSync as Mock).mockImplementation(
      (file: fs.PathLike) => files.get(String(file)) ?? '{}',
    );

    try {
      const loaded = loadSettings(MOCK_WORKSPACE_DIR);
      expect(loaded.user.settings.pluginConfigs).toEqual({
        example: {
          unsupportedEvents: 'reject',
          options: { event: 'tool.call' },
        },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('readGlobalSettingsLayersSnapshot & globalLayersSnapshot reuse', () => {
    it('matches uncached loadSettings across multiple workspaces while avoiding repeated global file reads', () => {
      const wsA = '/mock/workspace-a';
      const wsB = '/mock/workspace-b';
      const wsC = '/mock/workspace-c';
      const wsSettingsA = path.join(
        wsA,
        SETTINGS_DIRECTORY_NAME,
        'settings.json',
      );
      const wsSettingsB = path.join(
        wsB,
        SETTINGS_DIRECTORY_NAME,
        'settings.json',
      );
      const wsSettingsC = path.join(
        wsC,
        SETTINGS_DIRECTORY_NAME,
        'settings.json',
      );
      const userPath = getUserSettingsPath();
      const systemPath = getSystemSettingsPath();
      const systemDefaultsPath = getSystemDefaultsPath();
      const qwenHomeEnvPath = path.join(path.dirname(userPath), '.env');
      const savedSnapVar = process.env['SETTINGS_SNAP_ENV_VAR'];
      delete process.env['SETTINGS_SNAP_ENV_VAR'];

      const files = new Map<string, string>([
        [
          systemDefaultsPath,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            security: { folderTrust: { enabled: true } },
            general: { preferredEditor: 'nano' },
          }),
        ],
        [
          systemPath,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            general: { preferredEditor: '$SETTINGS_SNAP_ENV_VAR' },
          }),
        ],
        [
          userPath,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            ui: { theme: 'VS2015' },
            general: { vimMode: true },
          }),
        ],
        [qwenHomeEnvPath, 'SETTINGS_SNAP_ENV_VAR=vim-from-dotenv\n'],
        [
          wsSettingsA,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            context: { fileName: 'A.md' },
          }),
        ],
        [
          wsSettingsB,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            context: { fileName: 'B.md' },
          }),
        ],
        [
          wsSettingsC,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            context: { fileName: 'C.md' },
          }),
        ],
      ]);

      (mockFsExistsSync as Mock).mockImplementation((p: fs.PathLike) =>
        files.has(String(p)),
      );
      (fs.readFileSync as Mock).mockImplementation(
        (p: fs.PathOrFileDescriptor) => {
          const hit = files.get(String(p));
          if (hit === undefined) {
            throw Object.assign(new Error(`ENOENT: ${String(p)}`), {
              code: 'ENOENT',
            });
          }
          return hit;
        },
      );

      try {
        // Count all three global scopes, not just the user file: reuse must
        // skip the operator-controlled system files too, and a user-only
        // counter would let a per-workspace system re-read ship green.
        const globalPaths = new Set([userPath, systemPath, systemDefaultsPath]);
        const countUserReads = () =>
          (fs.readFileSync as Mock).mock.calls.filter(
            ([p]) => String(p) === userPath,
          ).length;
        const countGlobalReads = () =>
          (fs.readFileSync as Mock).mock.calls.filter(([p]) =>
            globalPaths.has(String(p)),
          ).length;

        // Baseline without snapshot reads userPath for every workspace.
        (fs.readFileSync as Mock).mockClear();
        const baseline = [wsA, wsB, wsC].map((ws) =>
          loadSettings(ws, {
            skipLoadEnvironment: true,
            workspaceTrusted: true,
          }),
        );
        const readsWithoutSnapshot = countUserReads();
        const globalReadsWithoutSnapshot = countGlobalReads();
        expect(readsWithoutSnapshot).toBeGreaterThanOrEqual(3);
        expect(globalReadsWithoutSnapshot).toBeGreaterThanOrEqual(9);

        // With snapshot: userPath is read only inside readGlobalSettingsLayersSnapshot().
        (fs.readFileSync as Mock).mockClear();
        const globalLayersSnapshot = readGlobalSettingsLayersSnapshot();
        const readsAfterSnapshot = countUserReads();
        const globalReadsAfterSnapshot = countGlobalReads();
        const reused = [wsA, wsB, wsC].map((ws) =>
          loadSettings(ws, {
            skipLoadEnvironment: true,
            workspaceTrusted: true,
            globalLayersSnapshot,
          }),
        );
        expect(countUserReads()).toBe(readsAfterSnapshot);
        expect(countUserReads()).toBeLessThan(readsWithoutSnapshot);
        // Before/after, not an absolute count: the capture itself reads each
        // operator scope once.
        expect(countGlobalReads()).toBe(globalReadsAfterSnapshot);
        expect(countGlobalReads()).toBeLessThan(globalReadsWithoutSnapshot);

        for (let i = 0; i < baseline.length; i++) {
          expect(reused[i]!.merged).toEqual(baseline[i]!.merged);
          expect(reused[i]!.system.settings).toEqual(
            baseline[i]!.system.settings,
          );
          expect(reused[i]!.systemDefaults.settings).toEqual(
            baseline[i]!.systemDefaults.settings,
          );
          expect(reused[i]!.user.settings).toEqual(baseline[i]!.user.settings);
          expect(reused[i]!.workspace.settings).toEqual(
            baseline[i]!.workspace.settings,
          );
        }
        expect(reused[0]!.merged.general?.preferredEditor).toBe(
          'vim-from-dotenv',
        );

        // Mutation isolation: mutating workspace A's user settings does not leak to B.
        reused[0]!.user.settings.general = { vimMode: false };
        expect(reused[1]!.user.settings.general?.vimMode).toBe(true);
        // The reuse path clones originalSettings separately from the resolved
        // copy, so mutating the unresolved original must not leak either.
        reused[0]!.user.originalSettings.general = { vimMode: false };
        expect(reused[1]!.user.originalSettings.general?.vimMode).toBe(true);
        expect(reused[2]!.user.settings.general?.vimMode).toBe(true);
      } finally {
        if (savedSnapVar === undefined) {
          delete process.env['SETTINGS_SNAP_ENV_VAR'];
        } else {
          process.env['SETTINGS_SNAP_ENV_VAR'] = savedSnapVar;
        }
      }
    });

    it('preserves operatorSandbox non-reset enforcement and forwards global snapshot errors as FatalConfigError', () => {
      const userPath = getUserSettingsPath();
      const wsPath = path.join(
        MOCK_WORKSPACE_DIR,
        SETTINGS_DIRECTORY_NAME,
        'settings.json',
      );

      // 1. Operator executionSandbox in global snapshot prevents silent reset
      // of malformed workspace JSON even when preserveInvalidWorkspaceSettings is omitted.
      const sandboxUserJson = JSON.stringify({
        [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
        tools: {
          executionSandbox: {
            filesystem: 'workspace-write',
            network: 'closed',
          },
        },
      });
      (mockFsExistsSync as Mock).mockImplementation((p: fs.PathLike) => {
        const key = String(p);
        return key === userPath || key === wsPath;
      });
      (fs.readFileSync as Mock).mockImplementation(
        (p: fs.PathOrFileDescriptor) => {
          const key = String(p);
          if (key === userPath) return sandboxUserJson;
          if (key === wsPath) return '{ broken workspace json';
          throw Object.assign(new Error(`ENOENT: ${key}`), { code: 'ENOENT' });
        },
      );
      const sandboxSnapshot = readGlobalSettingsLayersSnapshot();
      expect(() =>
        loadSettings(MOCK_WORKSPACE_DIR, {
          skipLoadEnvironment: true,
          workspaceTrusted: true,
          globalLayersSnapshot: sandboxSnapshot,
        }),
      ).toThrow(FatalConfigError);
      // Must NOT have opened/truncated the workspace settings file to '{}'.
      expect(fs.openSync).not.toHaveBeenCalled();

      // 2. Global errors collected inside readGlobalSettingsLayersSnapshot()
      // (e.g. a read error occurring on the global scope read after operator
      // policy validation) are forwarded into loadSettings() as FatalConfigError.
      let userReadCount = 0;
      (mockFsExistsSync as Mock).mockImplementation(
        (p: fs.PathLike) => String(p) === userPath,
      );
      (fs.readFileSync as Mock).mockImplementation(
        (p: fs.PathOrFileDescriptor) => {
          const key = String(p);
          if (key === userPath) {
            userReadCount += 1;
            if (userReadCount === 1) {
              return JSON.stringify({
                [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
              });
            }
            throw Object.assign(new Error('EACCES: permission denied'), {
              code: 'EACCES',
            });
          }
          throw Object.assign(new Error(`ENOENT: ${key}`), { code: 'ENOENT' });
        },
      );
      const erroredSnapshot = readGlobalSettingsLayersSnapshot();
      expect(erroredSnapshot.errors).toHaveLength(1);
      expect(() =>
        loadSettings(MOCK_WORKSPACE_DIR, {
          skipLoadEnvironment: true,
          workspaceTrusted: true,
          globalLayersSnapshot: erroredSnapshot,
        }),
      ).toThrow(FatalConfigError);
    });

    it('keeps malformed-workspace backup and reset when the operator does not enforce executionSandbox', () => {
      const userPath = getUserSettingsPath();
      const wsPath = path.join(
        MOCK_WORKSPACE_DIR,
        SETTINGS_DIRECTORY_NAME,
        'settings.json',
      );
      (mockFsExistsSync as Mock).mockImplementation((p: fs.PathLike) =>
        [userPath, wsPath].includes(String(p)),
      );
      (fs.readFileSync as Mock).mockImplementation(
        (p: fs.PathOrFileDescriptor) => {
          if (typeof p === 'number') {
            return Buffer.from('{ broken workspace json');
          }
          if (String(p) === userPath) {
            return JSON.stringify({ [SETTINGS_VERSION_KEY]: SETTINGS_VERSION });
          }
          if (String(p) === wsPath) return '{ broken workspace json';
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
        },
      );

      const snapshot = readGlobalSettingsLayersSnapshot();
      expect(
        snapshot.operatorSandboxSettings.tools?.executionSandbox,
      ).toBeUndefined();
      expect(() =>
        loadSettings(MOCK_WORKSPACE_DIR, {
          skipLoadEnvironment: true,
          workspaceTrusted: true,
          globalLayersSnapshot: snapshot,
        }),
      ).not.toThrow();
      expect(
        vi
          .mocked(fs.openSync)
          .mock.calls.some(
            ([file, flags]) => file === wsPath && flags === 'wx',
          ),
      ).toBe(false);
      expect(
        vi
          .mocked(fs.openSync)
          .mock.calls.some(
            ([file, flags]) => file === `${wsPath}.corrupted` && flags === 'wx',
          ),
      ).toBe(true);
      expect(fs.ftruncateSync).toHaveBeenCalledWith(102, 0);
      expect(fs.writeFileSync).toHaveBeenCalledWith(102, '{}', 'utf-8');
    });

    it('carries capture-time migration and rawJson through reuse without re-migrating', () => {
      const userPath = getUserSettingsPath();
      const systemPath = getSystemSettingsPath();
      const systemDefaultsPath = getSystemDefaultsPath();
      const wsPath = path.join(
        MOCK_WORKSPACE_DIR,
        SETTINGS_DIRECTORY_NAME,
        'settings.json',
      );
      // A v2 file whose deprecated key holds an invalid value: the migration
      // executes at capture time and emits a warning, so the snapshot carries
      // migrated settings, the untouched rawJson and the warning together.
      const legacyUserJson = JSON.stringify({
        $version: 2,
        general: { disableAutoUpdate: 42, preferredEditor: 'vim' },
      });
      const files = new Map<string, string>([
        [userPath, legacyUserJson],
        [
          systemPath,
          JSON.stringify({ [SETTINGS_VERSION_KEY]: SETTINGS_VERSION }),
        ],
        [
          systemDefaultsPath,
          JSON.stringify({ [SETTINGS_VERSION_KEY]: SETTINGS_VERSION }),
        ],
        [
          wsPath,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            context: { fileName: 'WS.md' },
          }),
        ],
      ]);
      (mockFsExistsSync as Mock).mockImplementation((p: fs.PathLike) =>
        files.has(String(p)),
      );
      (fs.readFileSync as Mock).mockImplementation(
        (p: fs.PathOrFileDescriptor) => {
          const hit = files.get(String(p));
          if (hit === undefined) {
            throw Object.assign(new Error(`ENOENT: ${String(p)}`), {
              code: 'ENOENT',
            });
          }
          return hit;
        },
      );

      const options = {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      } as const;
      const baseline = loadSettings(MOCK_WORKSPACE_DIR, options);
      const snapshot = readGlobalSettingsLayersSnapshot();
      (fs.writeFileSync as Mock).mockClear();
      (fs.renameSync as Mock).mockClear();

      const reused = loadSettings(MOCK_WORKSPACE_DIR, {
        ...options,
        globalLayersSnapshot: snapshot,
      });

      expect(reused.merged).toEqual(baseline.merged);
      expect(reused.user.settings).toEqual(baseline.user.settings);
      expect(reused.user.originalSettings).toEqual(
        baseline.user.originalSettings,
      );
      expect(reused.user.rawJson).toBe(legacyUserJson);
      expect(reused.migrationWarnings).toEqual(baseline.migrationWarnings);
      expect(
        reused.migrationWarnings.some((warning) =>
          warning.includes('general.disableAutoUpdate'),
        ),
      ).toBe(true);
      // Reuse re-resolves from the captured originals instead of re-reading and
      // re-migrating the global files, so it must not write them again.
      expect(fs.writeFileSync).not.toHaveBeenCalled();
      expect(fs.renameSync).not.toHaveBeenCalled();
    });

    it('carries the QWEN_HOME redirect warning from capture into reuse', () => {
      const customHome = '/mock/custom-qwen-home';
      const legacyUserPath = path.join(
        '/mock/home/user',
        SETTINGS_DIRECTORY_NAME,
        'settings.json',
      );
      const savedQwenHome = process.env['QWEN_HOME'];
      process.env['QWEN_HOME'] = customHome;
      resetHomeEnvBootstrapForTesting();
      try {
        // QWEN_HOME has no settings.json while the legacy location does: the
        // redirect warning is produced once, at capture.
        (mockFsExistsSync as Mock).mockImplementation(
          (p: fs.PathLike) => String(p) === legacyUserPath,
        );
        (fs.readFileSync as Mock).mockImplementation(
          (p: fs.PathOrFileDescriptor) => {
            if (String(p) === legacyUserPath) {
              return JSON.stringify({
                [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
              });
            }
            throw Object.assign(new Error(`ENOENT: ${String(p)}`), {
              code: 'ENOENT',
            });
          },
        );

        const options = {
          skipLoadEnvironment: true,
          workspaceTrusted: true,
        } as const;
        const baseline = loadSettings(MOCK_WORKSPACE_DIR, options);
        const snapshot = readGlobalSettingsLayersSnapshot();
        expect(snapshot.qwenHomeRedirectWarning).not.toBeNull();
        const reused = loadSettings(MOCK_WORKSPACE_DIR, {
          ...options,
          globalLayersSnapshot: snapshot,
        });
        expect(reused.migrationWarnings).toEqual(baseline.migrationWarnings);
        expect(reused.migrationWarnings).toContain(
          snapshot.qwenHomeRedirectWarning,
        );
      } finally {
        if (savedQwenHome === undefined) delete process.env['QWEN_HOME'];
        else process.env['QWEN_HOME'] = savedQwenHome;
        resetHomeEnvBootstrapForTesting();
      }
    });

    it('enforces operator executionSandbox captured from system and system-defaults scopes', () => {
      const systemPath = getSystemSettingsPath();
      const systemDefaultsPath = getSystemDefaultsPath();
      const wsPath = path.join(
        MOCK_WORKSPACE_DIR,
        SETTINGS_DIRECTORY_NAME,
        'settings.json',
      );
      const operatorJson = JSON.stringify({
        [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
        tools: {
          executionSandbox: {
            filesystem: 'workspace-write',
            network: 'closed',
          },
        },
      });

      for (const operatorPath of [systemPath, systemDefaultsPath]) {
        (mockFsExistsSync as Mock).mockImplementation((p: fs.PathLike) => {
          const key = String(p);
          return key === operatorPath || key === wsPath;
        });
        (fs.readFileSync as Mock).mockImplementation(
          (p: fs.PathOrFileDescriptor) => {
            const key = String(p);
            if (key === operatorPath) return operatorJson;
            if (key === wsPath) return '{ broken workspace json';
            throw Object.assign(new Error(`ENOENT: ${key}`), {
              code: 'ENOENT',
            });
          },
        );
        (fs.openSync as Mock).mockClear();

        const snapshot = readGlobalSettingsLayersSnapshot();
        expect(
          snapshot.operatorSandboxSettings.tools?.executionSandbox,
        ).toBeDefined();
        expect(() =>
          loadSettings(MOCK_WORKSPACE_DIR, {
            skipLoadEnvironment: true,
            workspaceTrusted: true,
            globalLayersSnapshot: snapshot,
          }),
        ).toThrow(FatalConfigError);
        // The operator policy must survive reuse: no silent reset of the
        // malformed workspace file to '{}'.
        expect(fs.openSync).not.toHaveBeenCalled();
      }
    });

    it('preserves malformed-JSON errors and hot reads when globalLayersSnapshot is omitted', () => {
      const userPath = getUserSettingsPath();
      const wsPath = path.join(
        MOCK_WORKSPACE_DIR,
        SETTINGS_DIRECTORY_NAME,
        'settings.json',
      );
      let userContent = '{ invalid json';
      let wsContent: string | undefined;
      (mockFsExistsSync as Mock).mockImplementation((p: fs.PathLike) => {
        const key = String(p);
        return key === userPath || (wsContent !== undefined && key === wsPath);
      });
      (fs.readFileSync as Mock).mockImplementation(
        (p: fs.PathOrFileDescriptor) => {
          const key = String(p);
          if (key === userPath) return userContent;
          if (wsContent !== undefined && key === wsPath) return wsContent;
          throw Object.assign(new Error(`ENOENT: ${key}`), {
            code: 'ENOENT',
          });
        },
      );

      // Malformed global JSON fails consistently with loadSettings().
      expect(() => readGlobalSettingsLayersSnapshot()).toThrow(
        /Cannot read operator sandbox policy/,
      );

      // Valid global snapshot still surfaces malformed workspace JSON as FatalConfigError.
      userContent = JSON.stringify({
        [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
        general: { vimMode: true },
      });
      wsContent = '{ broken workspace json';
      const validSnapshot = readGlobalSettingsLayersSnapshot();
      expect(() =>
        loadSettings(MOCK_WORKSPACE_DIR, {
          skipLoadEnvironment: true,
          preserveInvalidWorkspaceSettings: true,
          globalLayersSnapshot: validSnapshot,
        }),
      ).toThrow(FatalConfigError);

      // Default loadSettings() without snapshot sees live updates immediately.
      wsContent = undefined;
      expect(
        loadSettings(MOCK_WORKSPACE_DIR, { skipLoadEnvironment: true }).merged
          .general?.vimMode,
      ).toBe(true);

      userContent = JSON.stringify({
        [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
        general: { vimMode: false },
      });
      expect(
        loadSettings(MOCK_WORKSPACE_DIR, { skipLoadEnvironment: true }).merged
          .general?.vimMode,
      ).toBe(false);
    });

    it('honors a home .env edit made after the snapshot was captured', () => {
      const userPath = getUserSettingsPath();
      const homeEnvPath = path.join(path.dirname(userPath), '.env');
      const saved = process.env['SETTINGS_SNAP_LIVE_VAR'];
      delete process.env['SETTINGS_SNAP_LIVE_VAR'];
      let homeEnv = 'SETTINGS_SNAP_LIVE_VAR=first\n';
      const files = new Map<string, string>([
        [
          userPath,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            general: { preferredEditor: '$SETTINGS_SNAP_LIVE_VAR' },
          }),
        ],
        [homeEnvPath, homeEnv],
      ]);
      (mockFsExistsSync as Mock).mockImplementation((p: fs.PathLike) =>
        files.has(String(p)),
      );
      (fs.readFileSync as Mock).mockImplementation(
        (p: fs.PathOrFileDescriptor) => {
          const hit = files.get(String(p));
          if (hit === undefined) {
            throw Object.assign(new Error(`ENOENT: ${String(p)}`), {
              code: 'ENOENT',
            });
          }
          return hit;
        },
      );

      try {
        const snapshot = readGlobalSettingsLayersSnapshot();
        expect(
          loadSettings(MOCK_WORKSPACE_DIR, {
            skipLoadEnvironment: true,
            workspaceTrusted: true,
            globalLayersSnapshot: snapshot,
          }).merged.general?.preferredEditor,
        ).toBe('first');

        // Edit the home .env AFTER capture: the reused snapshot must not freeze it.
        homeEnv = 'SETTINGS_SNAP_LIVE_VAR=second\n';
        files.set(homeEnvPath, homeEnv);
        expect(
          loadSettings(MOCK_WORKSPACE_DIR, {
            skipLoadEnvironment: true,
            workspaceTrusted: true,
            globalLayersSnapshot: snapshot,
          }).merged.general?.preferredEditor,
        ).toBe('second');

        // A live process.env value must also win over the captured fallback.
        process.env['SETTINGS_SNAP_LIVE_VAR'] = 'from-process-env';
        expect(
          loadSettings(MOCK_WORKSPACE_DIR, {
            skipLoadEnvironment: true,
            workspaceTrusted: true,
            globalLayersSnapshot: snapshot,
          }).merged.general?.preferredEditor,
        ).toBe('from-process-env');
      } finally {
        if (saved === undefined) delete process.env['SETTINGS_SNAP_LIVE_VAR'];
        else process.env['SETTINGS_SNAP_LIVE_VAR'] = saved;
      }
    });

    it('keeps readSettingsSnapshot read-only and honors its environment redirect', () => {
      const userPath = getUserSettingsPath();
      const redirectedHome = '/mock/redirected-home';
      const redirectedUserPath = path.join(
        redirectedHome,
        '.qwen',
        'settings.json',
      );
      const files = new Map<string, string>([
        [
          redirectedUserPath,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            general: { preferredEditor: 'redirected-editor' },
          }),
        ],
      ]);
      // Snapshot reads go straight through readConfigFile, so every scope it
      // touches must resolve; unrelated scopes return an empty document.
      (mockFsExistsSync as Mock).mockReturnValue(true);
      (fs.readFileSync as Mock).mockImplementation(
        (p: fs.PathOrFileDescriptor) => files.get(String(p)) ?? '{}',
      );
      const envBefore = { ...process.env };

      const loaded = readSettingsSnapshot(MOCK_WORKSPACE_DIR, {
        environment: { QWEN_HOME: path.join(redirectedHome, '.qwen') },
        workspaceTrusted: true,
      });

      // The snapshot resolves through its own environment, not the ambient home.
      expect(loaded.user.path).toBe(redirectedUserPath);
      expect(loaded.user.path).not.toBe(userPath);
      expect(loaded.merged.general?.preferredEditor).toBe('redirected-editor');
      // Read-only: no file writes, no truncation, no process.env mutation.
      expect(fs.writeFileSync).not.toHaveBeenCalled();
      expect(fs.openSync).not.toHaveBeenCalled();
      expect(fs.ftruncateSync).not.toHaveBeenCalled();
      expect(fs.renameSync).not.toHaveBeenCalled();
      expect({ ...process.env }).toEqual(envBefore);
    });

    it('carries the operator folder-trust seed through the reuse boundary', () => {
      const userPath = getUserSettingsPath();
      const systemDefaultsPath = getSystemDefaultsPath();
      const wsTrusted = '/mock/ws-trusted';
      const wsUntrusted = '/mock/ws-untrusted';
      const files = new Map<string, string>([
        // Only systemDefaults enables folder trust: dropping it from the seed
        // must flip the reused-snapshot trust decision.
        [
          systemDefaultsPath,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            security: { folderTrust: { enabled: true } },
          }),
        ],
        [
          userPath,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            general: { vimMode: true },
          }),
        ],
      ]);
      for (const ws of [wsTrusted, wsUntrusted]) {
        files.set(
          path.join(ws, SETTINGS_DIRECTORY_NAME, 'settings.json'),
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            // A workspace file must not be able to decide its own trust.
            security: { folderTrust: { enabled: false } },
            context: { fileName: 'W.md' },
          }),
        );
      }
      (mockFsExistsSync as Mock).mockImplementation((p: fs.PathLike) =>
        files.has(String(p)),
      );
      (fs.readFileSync as Mock).mockImplementation(
        (p: fs.PathOrFileDescriptor) => {
          const hit = files.get(String(p));
          if (hit === undefined) {
            throw Object.assign(new Error(`ENOENT: ${String(p)}`), {
              code: 'ENOENT',
            });
          }
          return hit;
        },
      );
      // Derive the decision FROM the seed so an incomplete seed is observable.
      vi.mocked(isWorkspaceTrusted).mockImplementation(((
        seed: Settings | undefined,
        _b: unknown,
        dir?: string,
      ) => ({
        isTrusted:
          seed?.security?.folderTrust?.enabled === true && dir !== wsUntrusted,
        source: 'file',
      })) as never);

      const snapshot = readGlobalSettingsLayersSnapshot();
      for (const ws of [wsTrusted, wsUntrusted]) {
        const fresh = loadSettings(ws, { skipLoadEnvironment: true });
        const reused = loadSettings(ws, {
          skipLoadEnvironment: true,
          globalLayersSnapshot: snapshot,
        });
        expect(reused.isTrusted).toBe(fresh.isTrusted);
      }
      expect(
        loadSettings(wsTrusted, {
          skipLoadEnvironment: true,
          globalLayersSnapshot: snapshot,
        }).isTrusted,
      ).toBe(true);
      expect(
        loadSettings(wsUntrusted, {
          skipLoadEnvironment: true,
          globalLayersSnapshot: snapshot,
        }).isTrusted,
      ).toBe(false);
      // The seed must not carry the workspace scope's own folderTrust value.
      const seedArg = vi.mocked(isWorkspaceTrusted).mock.calls.at(-1)?.[0] as
        | Settings
        | undefined;
      expect(seedArg?.security?.folderTrust?.enabled).toBe(true);
    });

    it('recomputes the trust-check seed from live resolution after a post-capture home .env edit', () => {
      const userPath = getUserSettingsPath();
      const systemDefaultsPath = getSystemDefaultsPath();
      const homeEnvPath = path.join(path.dirname(userPath), '.env');
      const saved = process.env['SETTINGS_SNAP_TRUST_SEED_VAR'];
      delete process.env['SETTINGS_SNAP_TRUST_SEED_VAR'];
      const files = new Map<string, string>([
        [
          systemDefaultsPath,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            security: { folderTrust: { enabled: true } },
          }),
        ],
        [
          userPath,
          JSON.stringify({
            [SETTINGS_VERSION_KEY]: SETTINGS_VERSION,
            general: { preferredEditor: '$SETTINGS_SNAP_TRUST_SEED_VAR' },
          }),
        ],
        [homeEnvPath, 'SETTINGS_SNAP_TRUST_SEED_VAR=first\n'],
      ]);
      (mockFsExistsSync as Mock).mockImplementation((p: fs.PathLike) =>
        files.has(String(p)),
      );
      (fs.readFileSync as Mock).mockImplementation(
        (p: fs.PathOrFileDescriptor) => {
          const hit = files.get(String(p));
          if (hit === undefined) {
            throw Object.assign(new Error(`ENOENT: ${String(p)}`), {
              code: 'ENOENT',
            });
          }
          return hit;
        },
      );
      const seedOf = () =>
        vi.mocked(isWorkspaceTrusted).mock.calls.at(-1)?.[0] as
          | Settings
          | undefined;

      try {
        const snapshot = readGlobalSettingsLayersSnapshot();
        loadSettings(MOCK_WORKSPACE_DIR, {
          skipLoadEnvironment: true,
          globalLayersSnapshot: snapshot,
        });
        // The seed is the whole merged trust-check object, so every value in it
        // must come from the live resolution pass, not the captured copy.
        expect(seedOf()?.general?.preferredEditor).toBe('first');
        expect(seedOf()?.security?.folderTrust?.enabled).toBe(true);

        files.set(homeEnvPath, 'SETTINGS_SNAP_TRUST_SEED_VAR=second\n');
        loadSettings(MOCK_WORKSPACE_DIR, {
          skipLoadEnvironment: true,
          globalLayersSnapshot: snapshot,
        });
        expect(seedOf()?.general?.preferredEditor).toBe('second');
        expect(seedOf()?.security?.folderTrust?.enabled).toBe(true);
      } finally {
        if (saved === undefined) {
          delete process.env['SETTINGS_SNAP_TRUST_SEED_VAR'];
        } else {
          process.env['SETTINGS_SNAP_TRUST_SEED_VAR'] = saved;
        }
      }
    });
  });
});
