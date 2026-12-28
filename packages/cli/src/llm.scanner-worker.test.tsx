/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import {
  acquireSessionScannerWorkerMode,
  getSessionScannerWorkerStatsForTesting,
  isSessionScannerWorkerEnabled,
  resetSessionScannerWorkersForTesting,
  type SessionScannerWorkerStats,
} from '@qwen-code/qwen-code-core/services/session-scanner-worker.js';
import {
  fingerprintCatalogDirWithRust,
  resolveSessionScanner,
  scanCatalogWithRust,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import { scanSessionPromptTimesBatchWithRust } from '@qwen-code/qwen-code-core/services/session-prompt-time-scanner.js';
import {
  _resetCleanupFunctionsForTest,
  runExitCleanup,
} from './utils/cleanup.js';
import { main } from './llm.js';

const workerMocks = vi.hoisted(() => ({
  acquireSpy: vi.fn(),
  shutdownSpy: vi.fn(),
  startInteractiveUI: vi.fn().mockResolvedValue(undefined),
  startOpenTuiUI: vi.fn().mockResolvedValue(true),
  runAcpAgent: vi.fn().mockResolvedValue(undefined),
  runNonInteractive: vi.fn().mockResolvedValue(0),
  validateNonInteractiveAuth: vi.fn(async (_useExternal, config) => config),
  selectTuiRenderer: vi.fn(() => ({
    renderer: 'ink' as 'ink' | 'opentui',
    reason: 'default',
    strict: false,
  })),
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/session-scanner-worker.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/session-scanner-worker.js')
      >();
    return {
      ...actual,
      acquireSessionScannerWorkerMode: (
        ...args: Parameters<typeof actual.acquireSessionScannerWorkerMode>
      ) => {
        workerMocks.acquireSpy(...args);
        return actual.acquireSessionScannerWorkerMode(...args);
      },
      shutdownSessionScannerWorkers: (
        ...args: Parameters<typeof actual.shutdownSessionScannerWorkers>
      ) => {
        workerMocks.shutdownSpy(...args);
        return actual.shutdownSessionScannerWorkers(...args);
      },
    };
  },
);

vi.mock('./config/parse-arguments.js', () => ({
  parseArguments: vi.fn(),
}));

vi.mock('@qwen-code/serve/support/config/config.js', () => ({
  loadCliConfig: vi.fn(),
  isDebugMode: vi.fn(() => false),
  buildDisabledSkillNamesProvider: vi.fn(() => () => new Set<string>()),
  buildEnabledSkillNamesProvider: vi.fn(() => () => new Set<string>()),
  isValidSessionId: vi.fn(() => false),
}));

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  return {
    ...actual,
    loadSettings: vi.fn(),
    createMinimalSettings: vi.fn(),
    getSettingsWarnings: vi.fn(() => []),
  };
});

vi.mock('./config/settingsWatcher.js', () => ({
  SettingsWatcher: class {
    startWatching() {}
    stopWatching() {}
    addChangeListener() {
      return () => {};
    }
  },
}));

vi.mock('./config/extension-file-watcher.js', () => ({
  ExtensionFileWatcher: class {
    startWatching() {}
    restartWatching() {}
    stopWatching() {}
  },
}));

vi.mock('@qwen-code/serve/support/config/sandboxConfig.js', () => ({
  loadSandboxConfig: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./core/initializer.js', () => ({
  initializeApp: vi.fn().mockResolvedValue({
    authError: null,
    themeError: null,
    shouldOpenAuthDialog: false,
    memoryFileCount: 0,
  }),
}));

vi.mock('./startup/icu-check.js', () => ({
  assertFullIcuAvailable: vi.fn(),
}));

vi.mock('./startup/startup-prefetch.js', () => ({
  startEarlyStartupPrefetches: vi.fn(),
  startPostRenderPrefetches: vi.fn(),
}));

vi.mock('./ui/startInteractiveUI.js', () => ({
  startInteractiveUI: workerMocks.startInteractiveUI,
}));

vi.mock('./ui/opentui/renderer-selection.js', () => ({
  selectTuiRenderer: workerMocks.selectTuiRenderer,
  TUI_RENDERER_STRICT_ENV_VAR: 'QWEN_TUI_RENDERER_STRICT',
}));

vi.mock('./ui/opentui/start-opentui-ui.js', () => ({
  startOpenTuiUI: workerMocks.startOpenTuiUI,
}));

vi.mock('./acp-integration/acpAgent.js', () => ({
  runAcpAgent: workerMocks.runAcpAgent,
}));

vi.mock('./acp-integration/acp-standby-handoff.js', () => ({
  maybeAwaitAcpStandbyBind: vi.fn().mockResolvedValue(undefined),
  consumeColdDirectBindBootstrapEnv: vi.fn(() => undefined),
}));

vi.mock('./nonInteractiveCli.js', () => ({
  runNonInteractive: workerMocks.runNonInteractive,
}));

vi.mock('./validateNonInterActiveAuth.js', () => ({
  validateNonInteractiveAuth: workerMocks.validateNonInteractiveAuth,
}));

vi.mock('./utils/relaunch.js', () => ({
  exitWhenSupervisorExits: vi.fn(),
  relaunchAppInChildProcess: vi.fn(),
  relaunchOnExitCode: vi.fn((fn: () => Promise<number>) => fn()),
}));

vi.mock('./utils/processUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/processUtils.js')>()),
  superviseInProcess: vi.fn(),
}));

vi.mock('./utils/startupWarnings.js', () => ({
  getStartupWarnings: vi.fn().mockResolvedValue([]),
}));

vi.mock('./utils/userStartupWarnings.js', () => ({
  getUserStartupWarnings: vi.fn().mockResolvedValue([]),
}));

vi.mock('./utils/interrupted-workflow-runs.js', () => ({
  getInterruptedWorkflowRunsNotice: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./utils/earlyInputCapture.js', () => ({
  startEarlyInputCapture: vi.fn(),
  stopAndGetCapturedInput: vi.fn(() => ''),
}));

vi.mock('./ui/utils/kittyProtocolDetector.js', () => ({
  detectAndEnableKittyProtocol: vi.fn().mockResolvedValue(false),
}));

vi.mock('./services/housekeeping/scheduler.js', () => ({
  startNonInteractiveOpenAILogHousekeeping: vi.fn(),
  stopNonInteractiveOpenAILogHousekeeping: vi.fn().mockResolvedValue(undefined),
}));

const WORKER_ENV_KEYS = [
  'QWEN_SESSION_SCAN_WORKER',
  'QWEN_DISABLE_RUST_SESSION_SCAN_WORKER',
  'QWEN_DISABLE_RUST_SESSION_SCAN',
  'QWEN_SESSION_SCAN_DISABLE',
  'SANDBOX',
  'QWEN_CODE_NO_RELAUNCH',
  'QWEN_CODE_SERVE',
  'QWEN_CODE_PRIVATE_RELAUNCH_ENV_PROVENANCE',
] as const;

class MockExitError extends Error {
  constructor(readonly code?: string | number | null) {
    super(`process.exit(${code ?? ''})`);
  }
}

const savedHome = process.env['HOME'];
const testHome = fs.mkdtempSync(
  path.join(os.tmpdir(), 'qwen-llm-scanner-worker-home-'),
);
process.env['HOME'] = testHome;

afterAll(() => {
  if (savedHome === undefined) {
    delete process.env['HOME'];
  } else {
    process.env['HOME'] = savedHome;
  }
  fs.rmSync(testHome, { recursive: true, force: true });
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function setupMainEnv(options: {
  interactive: boolean;
  acp?: boolean;
  prompt?: string;
}): Promise<void> {
  const { loadCliConfig } = await import('./config/config.js');
  const { parseArguments } = await import('./config/parse-arguments.js');
  const { loadSettings } = await import(
    '@qwen-code/settings/config/settings.js'
  );

  vi.mocked(loadSettings).mockReturnValue({
    user: {
      path: path.join(testHome, '.qwen', 'settings.json'),
      settings: {},
      originalSettings: {},
    },
    errors: [],
    merged: {
      advanced: {},
      security: { auth: {} },
      ui: {},
    },
    setValue: vi.fn(),
    forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
    migrationWarnings: [],
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  } as never);

  vi.mocked(parseArguments).mockResolvedValue({
    acp: options.acp || undefined,
    experimentalAcp: undefined,
    prompt: options.prompt,
  } as never);

  vi.mocked(loadCliConfig).mockResolvedValue({
    isInteractive: () => options.interactive,
    getExperimentalZedIntegration: () => Boolean(options.acp),
    getQuestion: () => options.prompt ?? '',
    getOutputFormat: () => OutputFormat.TEXT,
    getSandbox: () => false,
    getDebugMode: () => false,
    getListExtensions: () => false,
    getMcpServers: () => ({}),
    getTopTierMcpServers: () => undefined,
    getModelProvidersConfig: () => undefined,
    initialize: vi.fn().mockResolvedValue(undefined),
    waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    getIdeMode: () => false,
    getScreenReader: () => false,
    getMemoryFileCount: () => 0,
    getWarnings: () => [],
    isSafeMode: () => false,
    getModelsConfig: () => ({ getCurrentAuthType: () => null }),
    getUsageStatisticsEnabled: () => true,
    getSessionId: () => 'test-session-id',
    getProjectRoot: () => testHome,
    getTargetDir: () => testHome,
    getMonitorRegistry: () => ({ getRunning: () => [], abortAll: vi.fn() }),
    shutdownExecutionEnvironments: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    isTelemetryInitializationDeferred: () => true,
    isProjectHooksPendingApproval: () => false,
    getApprovalMode: () => 'default',
    getContentGeneratorConfig: () => ({ authType: undefined }),
  } as unknown as Config);
}

describe('llm.tsx interactive scanner-worker lifecycle', () => {
  const savedEnv = new Map<string, string | undefined>();
  const tempDirs: string[] = [];
  const originalStdinIsTTY = Object.getOwnPropertyDescriptor(
    process.stdin,
    'isTTY',
  );
  const originalStdinIsRaw = Object.getOwnPropertyDescriptor(
    process.stdin,
    'isRaw',
  );
  const originalSetRawMode = (
    process.stdin as NodeJS.ReadStream & { setRawMode?: unknown }
  ).setRawMode;

  beforeEach(async () => {
    for (const key of WORKER_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env['SANDBOX'] = '1';
    process.env['QWEN_CODE_NO_RELAUNCH'] = 'true';

    workerMocks.acquireSpy.mockClear();
    workerMocks.shutdownSpy.mockClear();
    workerMocks.startInteractiveUI.mockClear();
    workerMocks.startOpenTuiUI.mockClear();
    workerMocks.runAcpAgent.mockClear();
    workerMocks.runNonInteractive.mockClear();
    workerMocks.selectTuiRenderer.mockReturnValue({
      renderer: 'ink',
      reason: 'default',
      strict: false,
    });

    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });
    Object.defineProperty(process.stdin, 'isRaw', {
      value: false,
      configurable: true,
    });
    (
      process.stdin as NodeJS.ReadStream & {
        setRawMode?: (mode: boolean) => void;
      }
    ).setRawMode = vi.fn();

    _resetCleanupFunctionsForTest();
    await resetSessionScannerWorkersForTesting();
  });

  afterEach(async () => {
    await runExitCleanup().catch(() => {});
    _resetCleanupFunctionsForTest();
    await resetSessionScannerWorkersForTesting();

    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    savedEnv.clear();

    if (originalStdinIsTTY) {
      Object.defineProperty(process.stdin, 'isTTY', originalStdinIsTTY);
    }
    if (originalStdinIsRaw) {
      Object.defineProperty(process.stdin, 'isRaw', originalStdinIsRaw);
    }
    (process.stdin as NodeJS.ReadStream & { setRawMode?: unknown }).setRawMode =
      originalSetRawMode;

    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('acquires worker mode lazily on interactive startup and shuts down on exit cleanup', async () => {
    await setupMainEnv({ interactive: true });

    await main();

    expect(workerMocks.startInteractiveUI).toHaveBeenCalledTimes(1);
    expect(workerMocks.acquireSpy).toHaveBeenCalledTimes(1);
    expect(isSessionScannerWorkerEnabled()).toBe(true);
    // Cold startup must not spawn any worker eagerly.
    expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);
    expect(workerMocks.shutdownSpy).not.toHaveBeenCalled();

    await runExitCleanup();

    expect(isSessionScannerWorkerEnabled()).toBe(false);
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);

    await runExitCleanup();
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it('acquires worker mode and cleans up on exit for the OpenTUI interactive path too', async () => {
    await setupMainEnv({ interactive: true });
    workerMocks.selectTuiRenderer.mockReturnValue({
      renderer: 'opentui',
      reason: 'requested',
      strict: false,
    });

    await main();

    expect(workerMocks.startOpenTuiUI).toHaveBeenCalledTimes(1);
    expect(workerMocks.acquireSpy).toHaveBeenCalledTimes(1);
    expect(isSessionScannerWorkerEnabled()).toBe(true);

    await runExitCleanup();

    expect(isSessionScannerWorkerEnabled()).toBe(false);
    expect(workerMocks.shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps worker mode enabled across exit cleanup when another host still holds a lease', async () => {
    await setupMainEnv({ interactive: true });
    const otherRelease = acquireSessionScannerWorkerMode();
    workerMocks.acquireSpy.mockClear();

    try {
      await main();
      expect(workerMocks.acquireSpy).toHaveBeenCalledTimes(1);
      expect(isSessionScannerWorkerEnabled()).toBe(true);

      await runExitCleanup();

      expect(isSessionScannerWorkerEnabled()).toBe(true);
      expect(workerMocks.shutdownSpy).not.toHaveBeenCalled();
    } finally {
      otherRelease();
    }
    expect(isSessionScannerWorkerEnabled()).toBe(false);
  });

  it('never acquires worker mode on headless non-interactive runs (-p)', async () => {
    await setupMainEnv({ interactive: false, prompt: 'one-shot question' });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new MockExitError(code);
    });

    try {
      await expect(main()).rejects.toBeInstanceOf(MockExitError);
    } finally {
      exitSpy.mockRestore();
    }

    expect(workerMocks.runNonInteractive).toHaveBeenCalledTimes(1);
    expect(workerMocks.acquireSpy).not.toHaveBeenCalled();
    expect(workerMocks.shutdownSpy).not.toHaveBeenCalled();
    expect(isSessionScannerWorkerEnabled()).toBe(false);
  });

  it('never acquires worker mode on ACP runs', async () => {
    await setupMainEnv({ interactive: true, acp: true });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new MockExitError(code);
    });

    try {
      await expect(main()).rejects.toBeInstanceOf(MockExitError);
    } finally {
      exitSpy.mockRestore();
    }

    expect(workerMocks.runAcpAgent).toHaveBeenCalledTimes(1);
    expect(workerMocks.acquireSpy).not.toHaveBeenCalled();
    expect(workerMocks.shutdownSpy).not.toHaveBeenCalled();
    expect(isSessionScannerWorkerEnabled()).toBe(false);
  });

  const nativeBinary = resolveSessionScanner();

  it.skipIf(!nativeBinary)(
    'spawns a single real qwen-session-scan worker on demand during an interactive session and reaps it on exit cleanup',
    async () => {
      await setupMainEnv({ interactive: true });
      const dir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-llm-real-worker-'),
      );
      tempDirs.push(dir);
      const chatsDir = path.join(dir, 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });
      const sessionId = '22222222-2222-4222-8222-222222222222';
      const sessionFile = path.join(chatsDir, `${sessionId}.jsonl`);
      const body = `${JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        cwd: dir,
        version: '0.30.5',
        timestamp: '2026-12-17T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'interactive scan test' }] },
      })}\n`;
      fs.writeFileSync(sessionFile, body, 'utf8');

      await main();

      // Zero worker spawned at cold start.
      expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);

      const catalog = await scanCatalogWithRust(chatsDir, { maxFiles: 20 });
      const fp = await fingerprintCatalogDirWithRust(chatsDir, {
        maxFiles: 20,
      });
      const promptTimes = await scanSessionPromptTimesBatchWithRust(
        [
          {
            key: 'k1',
            filePath: sessionFile,
            expectedSessionId: sessionId,
            expectedSize: Buffer.byteLength(body, 'utf8'),
          },
        ],
        { maxLineBytes: 1024 * 1024, maxIndexBytes: 16 * 1024 * 1024 },
      );

      expect(catalog?.entries).toHaveLength(1);
      expect(fp?.kind).toBe('fingerprinted');
      expect(promptTimes?.get('k1')?.status).toBe('ok');

      const stats = getSessionScannerWorkerStatsForTesting(nativeBinary!) as
        | SessionScannerWorkerStats
        | undefined;
      expect(stats?.alive).toBe(true);
      expect(stats?.spawnCount).toBe(1);
      expect(stats?.completedRequests).toBe(3);
      const workerPid = stats?.pid;
      expect(workerPid).toBeTruthy();
      expect(isPidAlive(workerPid!)).toBe(true);

      await runExitCleanup();

      expect(isSessionScannerWorkerEnabled()).toBe(false);
      expect(getSessionScannerWorkerStatsForTesting()).toEqual([]);
      expect(isPidAlive(workerPid!)).toBe(false);
    },
  );
});
