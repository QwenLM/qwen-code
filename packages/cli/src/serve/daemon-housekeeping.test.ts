/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getSubagentsRootDir } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import * as housekeepingCleanup from '@qwen-code/serve/support/utils/housekeeping/cleanup.js';
import * as housekeepingShared from '@qwen-code/serve/support/utils/housekeeping/shared.js';
import * as housekeepingThrottle from '@qwen-code/serve/support/utils/housekeeping/throttledOnce.js';
import {
  cleanupOldFileHistoryBackups,
  getCutoffDate,
} from '@qwen-code/serve/support/utils/housekeeping/cleanup.js';
import {
  FILE_HISTORY_MARKER,
  RECURRING_INTERVAL_MS,
  STARTUP_DELAY_CATCHUP_MS,
  STARTUP_DELAY_MS,
  getDebugLogsMarkerPath,
  getEmptyProjectsMarkerPath,
  getOpenAILogsMarkerPath,
  getSubagentMarkerPath,
  isHousekeepingDebugLogSessionStem,
  needsCatchUp,
  resolveOpenAILogCleanupTarget,
  runOpenAILogCleanup,
} from '@qwen-code/serve/support/utils/housekeeping/shared.js';
import { DEFAULT_OPENAI_LOG_RETENTION_DAYS } from '@qwen-code/qwen-code-core/utils/openaiLogger.js';
import { DEFAULT_OPENAI_LOG_RETENTION_DAYS as SCHEMA_OPENAI_LOG_RETENTION_DAYS } from '../config/settingsSchema.js';
import type { LoadedSettings } from '../config/settings.js';
import { ServeAppLifecycleController } from './serve-app-lifecycle.js';
import { loadSettings as loadRealSettings } from '../config/settings.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import yargs from 'yargs';
import { serveCommand } from '../commands/serve.js';
import { parseServeFastPathArgs } from './fast-path.js';
import * as runQwenServeModule from './run-qwen-serve.js';
import {
  attachServeDaemonHousekeeping,
  runDaemonHousekeepingPass,
  startDaemonHousekeeping,
  type DaemonHousekeepingOptions,
  type DaemonHousekeepingWorkspace,
} from './daemon-housekeeping.js';

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const UUID_LIVE = '11111111-1111-4111-8111-111111111111';
const UUID_STALE = '22222222-2222-4222-8222-222222222222';
const UUID_RECENT = '33333333-3333-4333-8333-333333333333';

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeSettings(opts: {
  cleanupPeriodDays?: number;
  openAILoggingDir?: string;
  openAILogRetentionDays?: number;
  workspaceCleanupPeriodDays?: number;
  workspaceOpenAIRetentionDays?: number;
  systemOpenAIRetentionDays?: number;
  isTrusted?: boolean;
}): LoadedSettings {
  const trusted = opts.isTrusted ?? true;
  const effectiveCleanupDays =
    trusted && opts.workspaceCleanupPeriodDays !== undefined
      ? opts.workspaceCleanupPeriodDays
      : opts.cleanupPeriodDays;
  const effectiveOpenAIRetention =
    opts.systemOpenAIRetentionDays ??
    (trusted && opts.workspaceOpenAIRetentionDays !== undefined
      ? opts.workspaceOpenAIRetentionDays
      : opts.openAILogRetentionDays);

  return {
    isTrusted: trusted,
    merged: {
      general:
        effectiveCleanupDays !== undefined
          ? { cleanupPeriodDays: effectiveCleanupDays }
          : {},
      model: {
        ...(opts.openAILoggingDir !== undefined
          ? { openAILoggingDir: opts.openAILoggingDir }
          : {}),
        ...(effectiveOpenAIRetention !== undefined
          ? { openAILogRetentionDays: effectiveOpenAIRetention }
          : {}),
      },
    },
    system: {
      settings: {
        model:
          opts.systemOpenAIRetentionDays !== undefined
            ? { openAILogRetentionDays: opts.systemOpenAIRetentionDays }
            : {},
      },
    },
    user: {
      settings: {
        model:
          opts.openAILogRetentionDays !== undefined
            ? { openAILogRetentionDays: opts.openAILogRetentionDays }
            : {},
      },
    },
    systemDefaults: { settings: { model: {} } },
    workspace: {
      settings: {
        general:
          opts.workspaceCleanupPeriodDays !== undefined
            ? { cleanupPeriodDays: opts.workspaceCleanupPeriodDays }
            : {},
        model:
          opts.workspaceOpenAIRetentionDays !== undefined
            ? { openAILogRetentionDays: opts.workspaceOpenAIRetentionDays }
            : {},
      },
    },
  } as unknown as LoadedSettings;
}

function seedFileWithAge(filePath: string, ageMs: number, body = 'x'): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body);
  const mtime = new Date(Date.now() - ageMs);
  fs.utimesSync(filePath, mtime, mtime);
}

function seedDirWithAge(
  dirPath: string,
  ageMs: number,
  fileName?: string,
): void {
  fs.mkdirSync(dirPath, { recursive: true });
  const mtime = new Date(Date.now() - ageMs);
  if (fileName) {
    const filePath = path.join(dirPath, fileName);
    fs.writeFileSync(filePath, 'x');
    fs.utimesSync(filePath, mtime, mtime);
  }
  fs.utimesSync(dirPath, mtime, mtime);
}

async function waitForRealIo(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error('Timed out waiting for async filesystem work to settle');
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe('daemon-housekeeping', () => {
  let tempRoot: string;
  let fakeQwenDir: string;
  let wsA: string;
  let wsB: string;
  let wsC: string;
  let wsD: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-daemon-hk-')),
    );
    fakeQwenDir = path.join(tempRoot, 'qwen-global');
    wsA = path.join(tempRoot, 'ws-a');
    wsB = path.join(tempRoot, 'ws-b');
    wsC = path.join(tempRoot, 'ws-c');
    wsD = path.join(tempRoot, 'ws-d');
    fs.mkdirSync(fakeQwenDir, { recursive: true });
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.mkdirSync(wsC, { recursive: true });
    fs.mkdirSync(wsD, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeQwenDir);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('runs catch-up first pass after 60s with a single unref timer across W workspaces and reschedules every 24h', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const unrefSpy = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((
        fn: (...args: unknown[]) => void,
        delay?: number,
      ) => {
        const handle = realSetTimeout(fn, delay);
        const origUnref = handle.unref.bind(handle);
        handle.unref = () => {
          unrefSpy();
          return origUnref();
        };
        return handle;
      }) as typeof setTimeout);

    const staleHistoryDir = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(staleHistoryDir, 45 * MS_PER_DAY, 'snap');

    const controller = startDaemonHousekeeping({
      getWorkspaces: () => [
        {
          workspaceCwd: wsA,
          trusted: true,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
        {
          workspaceCwd: wsB,
          trusted: true,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
        {
          workspaceCwd: wsC,
          trusted: true,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
      ],
      loadSettings: () => makeSettings({}),
    });

    try {
      await waitForRealIo(() => setTimeoutSpy.mock.calls.length >= 1);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(unrefSpy).toHaveBeenCalledTimes(1);
      expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(STARTUP_DELAY_CATCHUP_MS);
      expect(fs.existsSync(staleHistoryDir)).toBe(true);

      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS);
      await waitForRealIo(() =>
        setTimeoutSpy.mock.calls.some(
          (call) => call[1] === RECURRING_INTERVAL_MS,
        ),
      );
      expect(fs.existsSync(staleHistoryDir)).toBe(false);
      expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
        true,
      );
      expect(unrefSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

      const secondStale = path.join(
        fakeQwenDir,
        'file-history',
        '44444444-4444-4444-8444-444444444444',
      );
      seedDirWithAge(secondStale, 45 * MS_PER_DAY, 'snap');
      const callsBeforeSecondPass = setTimeoutSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(RECURRING_INTERVAL_MS + 1_000);
      await waitForRealIo(
        () => setTimeoutSpy.mock.calls.length > callsBeforeSecondPass,
      );
      expect(fs.existsSync(secondStale)).toBe(false);
    } finally {
      await controller.stop();
    }
  });

  it('uses normal 10-minute first-pass delay when all relevant markers are fresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const sharedOpenAIDir = path.join(tempRoot, 'openai-logs');
    fs.mkdirSync(sharedOpenAIDir, { recursive: true });

    const markers = [
      path.join(fakeQwenDir, FILE_HISTORY_MARKER),
      getDebugLogsMarkerPath(fakeQwenDir, path.join(fakeQwenDir, 'debug')),
      getEmptyProjectsMarkerPath(
        fakeQwenDir,
        path.join(fakeQwenDir, 'projects'),
      ),
      getOpenAILogsMarkerPath(fakeQwenDir, sharedOpenAIDir),
    ];
    for (const marker of markers) {
      seedFileWithAge(marker, 0);
    }
    await expect(
      Promise.all(markers.map((marker) => needsCatchUp(marker))),
    ).resolves.toEqual([false, false, false, false]);

    const staleSubagent = path.join(
      getSubagentsRootDir(new Storage(wsA, fakeQwenDir).getProjectDir()),
      UUID_STALE,
    );
    seedDirWithAge(staleSubagent, 45 * MS_PER_DAY, 'sub.jsonl');

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const controller = startDaemonHousekeeping({
      getWorkspaces: () => [
        {
          workspaceCwd: wsA,
          trusted: true,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
      ],
      loadSettings: () => makeSettings({ openAILoggingDir: sharedOpenAIDir }),
    });

    try {
      await waitForRealIo(() => setTimeoutSpy.mock.calls.length >= 1);
      expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(STARTUP_DELAY_MS);

      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS + 1_000);
      expect(fs.existsSync(staleSubagent)).toBe(true);

      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      await waitForRealIo(() => !fs.existsSync(staleSubagent));
      expect(fs.existsSync(staleSubagent)).toBe(false);
    } finally {
      await controller.stop();
    }
  });

  it('stops cleanly before first pass fires and is idempotent on double stop()', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const staleHistoryDir = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(staleHistoryDir, 45 * MS_PER_DAY, 'snap');

    const controller = startDaemonHousekeeping({
      getWorkspaces: () => [
        {
          workspaceCwd: wsA,
          trusted: true,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
      ],
      loadSettings: () => makeSettings({}),
    });

    await Promise.all([controller.stop(), controller.stop()]);
    await vi.advanceTimersByTimeAsync(48 * MS_PER_HOUR);

    expect(fs.existsSync(staleHistoryDir)).toBe(true);
    expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
      false,
    );
  });

  it('aborts an in-flight pass on stop(), drains before resolving, and skips advancing markers', async () => {
    const fhRoot = path.join(fakeQwenDir, 'file-history');
    for (let i = 0; i < 25; i++) {
      seedDirWithAge(
        path.join(fhRoot, `stale-session-${String(i).padStart(2, '0')}`),
        45 * MS_PER_DAY,
        'snap',
      );
    }
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedSweep = await cleanupOldFileHistoryBackups({
      cutoffDate: getCutoffDate(30),
      signal: preAborted.signal,
    });
    expect(abortedSweep).toEqual({
      removed: 0,
      errors: 0,
      completed: false,
    });
    expect(fs.readdirSync(fhRoot)).toHaveLength(25);

    const staleDebug = path.join(fakeQwenDir, 'debug', `${UUID_STALE}.txt`);
    seedFileWithAge(staleDebug, 45 * MS_PER_DAY);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    let loadCount = 0;
    let stopTriggered = false;
    const controller = startDaemonHousekeeping({
      getWorkspaces: () => [
        {
          workspaceCwd: wsA,
          trusted: true,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
      ],
      loadSettings: () => {
        loadCount++;
        if (loadCount === 2) {
          stopTriggered = true;
          void controller.stop();
        }
        return makeSettings({});
      },
    });

    await waitForRealIo(() => setTimeoutSpy.mock.calls.length >= 1);
    expect(loadCount).toBe(1);

    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS);
    await waitForRealIo(() => stopTriggered);
    await controller.stop();

    expect(stopTriggered).toBe(true);
    expect(fs.existsSync(staleDebug)).toBe(true);
    expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
      false,
    );
    expect(
      fs.existsSync(
        getDebugLogsMarkerPath(fakeQwenDir, path.join(fakeQwenDir, 'debug')),
      ),
    ).toBe(false);
  });

  it('registers an active pass before its synchronous prefix can trigger stop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const stopInputs: unknown[][] = [];
    const allSettled = Promise.allSettled.bind(Promise);
    vi.spyOn(Promise, 'allSettled').mockImplementation((iterable) => {
      const inputs = [...iterable];
      if (stopInputs.length === 0) stopInputs.push(inputs);
      return allSettled(inputs);
    });
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    let workspaceCalls = 0;
    const controller = startDaemonHousekeeping({
      getWorkspaces: () => {
        workspaceCalls++;
        if (workspaceCalls === 2) {
          expect(stopInputs).toHaveLength(0);
          void controller.stop();
        }
        return [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ];
      },
      loadSettings: () => makeSettings({}),
    });

    await waitForRealIo(() => timerSpy.mock.calls.length >= 1);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS);
    await controller.stop();
    expect(workspaceCalls).toBe(2);
    expect(stopInputs).toHaveLength(1);
    expect(stopInputs[0]?.[0]).toBeInstanceOf(Promise);
    expect(stopInputs[0]?.[1]).toBeInstanceOf(Promise);
  });

  it('deduplicates shared runtimeBaseDir across W workspaces and sweeps distinct runtimeBaseDirs separately', async () => {
    const rtShared = path.join(tempRoot, 'rt-shared');
    const rtIsolated = path.join(tempRoot, 'rt-isolated');
    fs.mkdirSync(rtShared, { recursive: true });
    fs.mkdirSync(rtIsolated, { recursive: true });

    const staleDebugShared = path.join(rtShared, 'debug', `${UUID_STALE}.txt`);
    const staleDebugIsolated = path.join(
      rtIsolated,
      'debug',
      `${UUID_STALE}.txt`,
    );
    const liveDebugShared = path.join(rtShared, 'debug', `${UUID_LIVE}.txt`);
    const pseudoDebugShared = path.join(
      rtShared,
      'debug',
      'workspace-mcp-discovery.txt',
    );
    seedFileWithAge(staleDebugShared, 45 * MS_PER_DAY);
    seedFileWithAge(staleDebugIsolated, 45 * MS_PER_DAY);
    seedFileWithAge(liveDebugShared, 45 * MS_PER_DAY);
    seedFileWithAge(pseudoDebugShared, 45 * MS_PER_DAY);

    const orphanEmptyShared = path.join(rtShared, 'projects', 'orphan-empty-a');
    const orphanEmptyIsolated = path.join(
      rtIsolated,
      'projects',
      'orphan-empty-b',
    );
    const wsAProjectDir = new Storage(wsA, rtShared).getProjectDir();
    const wsBProjectDir = new Storage(wsB, rtShared).getProjectDir();
    const registeredEmptyWsD = new Storage(wsD, rtShared).getProjectDir();
    seedDirWithAge(orphanEmptyShared, 45 * MS_PER_DAY);
    seedDirWithAge(orphanEmptyIsolated, 45 * MS_PER_DAY);
    seedDirWithAge(wsAProjectDir, 45 * MS_PER_DAY);
    seedDirWithAge(wsBProjectDir, 45 * MS_PER_DAY);
    seedDirWithAge(registeredEmptyWsD, 45 * MS_PER_DAY);

    const userChatsProj = path.join(rtShared, 'projects', 'old-user-project');
    const userTranscript = path.join(
      userChatsProj,
      'chats',
      `${UUID_STALE}.jsonl`,
    );
    seedFileWithAge(userTranscript, 90 * MS_PER_DAY, '{"type":"user"}\n');

    const staleSubA = path.join(getSubagentsRootDir(wsAProjectDir), UUID_STALE);
    const liveSubA = path.join(getSubagentsRootDir(wsAProjectDir), UUID_LIVE);
    const staleSubB = path.join(getSubagentsRootDir(wsBProjectDir), UUID_STALE);
    seedDirWithAge(staleSubA, 45 * MS_PER_DAY, 'sub.jsonl');
    seedDirWithAge(liveSubA, 45 * MS_PER_DAY, 'sub.jsonl');
    seedDirWithAge(staleSubB, 45 * MS_PER_DAY, 'sub.jsonl');

    const staleFh = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    const liveFh = path.join(fakeQwenDir, 'file-history', UUID_LIVE);
    const recentFh = path.join(fakeQwenDir, 'file-history', UUID_RECENT);
    seedDirWithAge(staleFh, 45 * MS_PER_DAY, 'snap');
    seedDirWithAge(liveFh, 45 * MS_PER_DAY, 'snap');
    seedDirWithAge(recentFh, 2 * MS_PER_DAY, 'snap');

    const workspaces: DaemonHousekeepingWorkspace[] = [
      {
        workspaceCwd: wsA,
        trusted: true,
        sessionRuntimeBaseDir: rtShared,
        liveSessionIds: () => [UUID_LIVE],
      },
      {
        workspaceCwd: wsB,
        trusted: true,
        sessionRuntimeBaseDir: rtShared,
        liveSessionIds: () => [],
      },
      {
        workspaceCwd: wsC,
        trusted: true,
        sessionRuntimeBaseDir: rtIsolated,
        liveSessionIds: () => [],
      },
      {
        workspaceCwd: wsD,
        trusted: true,
        sessionRuntimeBaseDir: rtShared,
        liveSessionIds: () => [],
      },
    ];

    const loadCalls: Array<{
      cwd: string;
      opts: { workspaceTrusted: boolean; skipLoadEnvironment: boolean };
    }> = [];
    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => workspaces,
        loadSettings: (cwd, opts) => {
          loadCalls.push({ cwd, opts });
          return makeSettings({});
        },
      },
      new AbortController().signal,
    );

    expect(loadCalls.every((c) => c.opts.skipLoadEnvironment === true)).toBe(
      true,
    );

    expect(fs.existsSync(staleFh)).toBe(false);
    expect(fs.existsSync(liveFh)).toBe(true);
    expect(fs.existsSync(recentFh)).toBe(true);

    expect(fs.existsSync(staleDebugShared)).toBe(false);
    expect(fs.existsSync(staleDebugIsolated)).toBe(false);
    expect(fs.existsSync(pseudoDebugShared)).toBe(false);
    expect(fs.existsSync(liveDebugShared)).toBe(true);
    expect(fs.existsSync(orphanEmptyShared)).toBe(false);
    expect(fs.existsSync(orphanEmptyIsolated)).toBe(false);

    expect(fs.existsSync(wsAProjectDir)).toBe(true);
    expect(fs.existsSync(wsBProjectDir)).toBe(true);
    expect(fs.existsSync(registeredEmptyWsD)).toBe(true);
    expect(fs.existsSync(userTranscript)).toBe(true);

    expect(fs.existsSync(staleSubA)).toBe(false);
    expect(fs.existsSync(staleSubB)).toBe(false);
    expect(fs.existsSync(liveSubA)).toBe(true);

    expect(
      fs.existsSync(
        getDebugLogsMarkerPath(fakeQwenDir, path.join(rtShared, 'debug')),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        getDebugLogsMarkerPath(fakeQwenDir, path.join(rtIsolated, 'debug')),
      ),
    ).toBe(true);
  });

  it.each([{ trustedFirst: false }, { trustedFirst: true }])(
    'isolates untrusted workspace retention settings with either workspace first',
    async ({ trustedFirst }) => {
      const sharedOpenAIDir = path.join(tempRoot, 'shared-openai');
      fs.mkdirSync(sharedOpenAIDir, { recursive: true });
      const openaiFile = path.join(
        sharedOpenAIDir,
        'openai-2025-01-01T00-00-00.000Z-a1b2c3d4.json',
      );
      seedFileWithAge(openaiFile, 5 * MS_PER_DAY, '{}');

      const fiveDayFh = path.join(fakeQwenDir, 'file-history', UUID_STALE);
      seedDirWithAge(fiveDayFh, 5 * MS_PER_DAY, 'snap');

      const fiveDaySubA = path.join(
        getSubagentsRootDir(new Storage(wsA, fakeQwenDir).getProjectDir()),
        UUID_STALE,
      );
      seedDirWithAge(fiveDaySubA, 5 * MS_PER_DAY, 'sub.jsonl');

      const untrusted = {
        workspaceCwd: wsA,
        trusted: false,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      const trusted = {
        workspaceCwd: wsB,
        trusted: true,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () =>
            trustedFirst ? [trusted, untrusted] : [untrusted, trusted],
          loadSettings: (cwd, opts) => {
            if (cwd === wsA) {
              return makeSettings({
                cleanupPeriodDays: 30,
                workspaceCleanupPeriodDays: 1,
                isTrusted: opts.workspaceTrusted,
              });
            }
            return makeSettings({
              cleanupPeriodDays: 30,
              workspaceCleanupPeriodDays: 1,
              openAILoggingDir: sharedOpenAIDir,
              workspaceOpenAIRetentionDays: 1,
              isTrusted: opts.workspaceTrusted,
            });
          },
        },
        new AbortController().signal,
      );

      expect(fs.existsSync(fiveDayFh)).toBe(true);
      expect(fs.existsSync(fiveDaySubA)).toBe(true);
      expect(fs.existsSync(openaiFile)).toBe(true);
    },
  );

  it('shares OpenAI log throttle markers and locks across schedulers to avoid duplicate sweeps', async () => {
    const logDir = path.join(wsA, 'openai-custom');
    fs.mkdirSync(logDir, { recursive: true });
    const oldLog = path.join(
      logDir,
      'openai-2025-01-01T00-00-00.000Z-a1b2c3d4.json',
    );
    seedFileWithAge(oldLog, 30 * MS_PER_DAY, '{}');

    const sharedMarker = getOpenAILogsMarkerPath(fakeQwenDir, logDir);
    const first = await runOpenAILogCleanup(
      { logDir, retentionDays: 7 },
      sharedMarker,
    );
    expect(first.status).toBe('completed');
    expect(fs.existsSync(oldLog)).toBe(false);
    expect(fs.existsSync(sharedMarker)).toBe(true);

    const secondOldLog = path.join(
      logDir,
      'openai-2025-01-02T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(secondOldLog, 30 * MS_PER_DAY, '{}');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: () =>
          makeSettings({
            openAILoggingDir: logDir,
            openAILogRetentionDays: 7,
          }),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(secondOldLog)).toBe(true);
  });

  it('clamps cleanupPeriodDays=0 to 1-hour floor (protects 10m-old, sweeps 2h-old)', async () => {
    const recentDir = path.join(fakeQwenDir, 'file-history', UUID_RECENT);
    const twoHourDir = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(recentDir, 10 * 60 * 1000, 'snap');
    seedDirWithAge(twoHourDir, 2 * MS_PER_HOUR, 'snap');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: () => makeSettings({ cleanupPeriodDays: 0 }),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(recentDir)).toBe(true);
    expect(fs.existsSync(twoHourDir)).toBe(false);
  });

  it('attachServeDaemonHousekeeping registers lifecycle drain and stops cleanly on close', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const lifecycle = new ServeAppLifecycleController();
    lifecycle.bindListenerless({ drainHost: async () => undefined });
    const app = { locals: {} as Record<string, unknown> };
    const staleFh = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(staleFh, 45 * MS_PER_DAY, 'snap');

    attachServeDaemonHousekeeping(
      app,
      lifecycle,
      {
        listManaged: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
            bridge: {
              getDaemonStatusSnapshot: () => ({
                sessions: [{ sessionId: UUID_LIVE }],
              }),
              getLiveAndPendingSessionIds: () => [UUID_LIVE],
            },
          } as unknown as ReturnType<
            Parameters<typeof attachServeDaemonHousekeeping>[2]['listManaged']
          >[number],
        ],
      },
      () => makeSettings({}),
    );

    expect(typeof app.locals['stopDaemonHousekeeping']).toBe('function');

    await lifecycle.close();
    await vi.advanceTimersByTimeAsync(48 * MS_PER_HOUR);
    expect(fs.existsSync(staleFh)).toBe(true);
  });

  it('keeps the longer effective retention when two workspaces collide on a shared openAILoggingDir (NaN vs 7 days)', async () => {
    const sharedOpenAIDir = path.join(tempRoot, 'shared-openai-nan');
    fs.mkdirSync(sharedOpenAIDir, { recursive: true });
    // 3 days old: would be deleted if NaN clamped to 1h, preserved under 7d.
    const threeDayLog = path.join(
      sharedOpenAIDir,
      `openai-${new Date(Date.now() - 3 * MS_PER_DAY).toISOString().slice(0, 10)}T00-00-00.000Z-a1b2c3d4.json`,
    );
    seedFileWithAge(threeDayLog, 3 * MS_PER_DAY, '{}');
    const thirtyDayLog = path.join(
      sharedOpenAIDir,
      'openai-2025-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(thirtyDayLog, 30 * MS_PER_DAY, '{}');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
          {
            workspaceCwd: wsB,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: (cwd) =>
          makeSettings({
            openAILoggingDir: sharedOpenAIDir,
            openAILogRetentionDays: cwd === wsA ? Number.NaN : 7,
          }),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(threeDayLog)).toBe(true);
    expect(fs.existsSync(thirtyDayLog)).toBe(false);
  });

  it('still sweeps an untrusted workspace whose only declared OpenAI retention lives in its workspace file', async () => {
    const logDir = path.join(wsA, 'untrusted-workspace-scope');
    fs.mkdirSync(logDir, { recursive: true });
    const threeDayLog = path.join(
      logDir,
      `openai-${new Date(Date.now() - 3 * MS_PER_DAY).toISOString().slice(0, 10)}T00-00-00.000Z-a1b2c3d4.json`,
    );
    seedFileWithAge(threeDayLog, 3 * MS_PER_DAY, '{}');
    const thirtyDayLog = path.join(
      logDir,
      'openai-2025-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(thirtyDayLog, 30 * MS_PER_DAY, '{}');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: false,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        // The workspace file declares 1 day, but no user/system scope does.
        // An untrusted workspace's declaration must not reach the resolver's
        // workspace-scope guard, which would skip cleanup entirely.
        loadSettings: () =>
          makeSettings({
            openAILoggingDir: logDir,
            workspaceOpenAIRetentionDays: 1,
            isTrusted: false,
          }),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(threeDayLog)).toBe(true);
    expect(fs.existsSync(thirtyDayLog)).toBe(false);
  });

  it('prefers system-scope OpenAI retention over user and workspace scopes', async () => {
    const logDir = path.join(wsA, 'system-scope-retention');
    fs.mkdirSync(logDir, { recursive: true });
    const tenDayLog = path.join(
      logDir,
      `openai-${new Date(Date.now() - 10 * MS_PER_DAY).toISOString().slice(0, 10)}T00-00-00.000Z-a1b2c3d4.json`,
    );
    seedFileWithAge(tenDayLog, 10 * MS_PER_DAY, '{}');
    const fortyFiveDayLog = path.join(
      logDir,
      'openai-2025-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(fortyFiveDayLog, 45 * MS_PER_DAY, '{}');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: () =>
          makeSettings({
            openAILoggingDir: logDir,
            systemOpenAIRetentionDays: 30,
            openAILogRetentionDays: 1,
            workspaceOpenAIRetentionDays: 1,
          }),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(tenDayLog)).toBe(true);
    expect(fs.existsSync(fortyFiveDayLog)).toBe(false);
  });

  it('confines an untrusted workspace reached through a symlink alias to its canonical root', async () => {
    const aliasWs = path.join(tempRoot, 'alias-ws');
    fs.symlinkSync(wsA, aliasWs);
    const logDir = path.join(aliasWs, 'alias-logs');
    fs.mkdirSync(logDir, { recursive: true });
    const oldLog = path.join(
      logDir,
      'openai-2025-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(oldLog, 45 * MS_PER_DAY, '{}');
    const outside = fs.realpathSync(
      fs.mkdtempSync(path.join(tempRoot, 'outside-alias-')),
    );
    const outsideLog = path.join(
      outside,
      'openai-2025-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(outsideLog, 45 * MS_PER_DAY, 'must-survive-alias');

    const originalCleanup = housekeepingCleanup.cleanupOldOpenAILogs;
    const seenConfinedTo: Array<string | undefined> = [];
    const spy = vi
      .spyOn(housekeepingCleanup, 'cleanupOldOpenAILogs')
      .mockImplementation(async (opts) => {
        seenConfinedTo.push(opts.confinedToDir);
        return originalCleanup(opts);
      });
    try {
      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () => [
            {
              workspaceCwd: aliasWs,
              trusted: false,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
          ],
          loadSettings: () =>
            makeSettings({ openAILoggingDir: logDir, isTrusted: false }),
        },
        new AbortController().signal,
      );
    } finally {
      spy.mockRestore();
    }

    // The nominal path lives outside the canonical workspace, so only the
    // alias-aware ancestor walk recognizes it as inside and keeps confinement.
    expect(seenConfinedTo).toEqual([fs.realpathSync(wsA)]);
    expect(fs.existsSync(oldLog)).toBe(false);
    expect(fs.readFileSync(outsideLog, 'utf8')).toBe('must-survive-alias');
  });

  it('forwards the runtime --openai-logging-dir override onto every registered workspace', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const lifecycle = new ServeAppLifecycleController();
    lifecycle.bindListenerless({ drainHost: async () => undefined });
    const app = { locals: {} as Record<string, unknown> };
    const overrideDir = path.join(tempRoot, 'runtime-override-attach');
    fs.mkdirSync(overrideDir, { recursive: true });
    const overrideLog = path.join(
      overrideDir,
      'openai-2025-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(overrideLog, 45 * MS_PER_DAY, '{}');
    const defaultLog = path.join(
      wsA,
      'logs',
      'openai',
      'openai-2025-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(defaultLog, 45 * MS_PER_DAY, '{}');

    const runtime = (cwd: string) =>
      ({
        workspaceCwd: cwd,
        trusted: true,
        sessionRuntimeBaseDir: fakeQwenDir,
        bridge: { getLiveAndPendingSessionIds: () => [] },
      }) as unknown as ReturnType<
        Parameters<typeof attachServeDaemonHousekeeping>[2]['listManaged']
      >[number];

    const controller = attachServeDaemonHousekeeping(
      app,
      lifecycle,
      { listManaged: () => [runtime(wsA), runtime(wsB)] },
      () => makeSettings({}),
      overrideDir,
    );
    try {
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS + 1_000);
      await waitForRealIo(() => !fs.existsSync(overrideLog));
      // The override replaces the configured default rather than adding to it.
      expect(fs.existsSync(defaultLog)).toBe(true);
    } finally {
      await controller.stop();
      await lifecycle.close();
    }
  });

  it('skips every later sweep once a sweep is aborted mid-flight', async () => {
    const oldHistory = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(oldHistory, 100 * MS_PER_DAY, 'snapshot');
    const staleDebug = path.join(fakeQwenDir, 'debug', `${UUID_STALE}.txt`);
    seedFileWithAge(staleDebug, 100 * MS_PER_DAY, 'debug');
    const projectDir = new Storage(wsA, fakeQwenDir).getProjectDir();
    const staleSubagent = path.join(
      getSubagentsRootDir(projectDir),
      UUID_STALE,
    );
    seedDirWithAge(staleSubagent, 100 * MS_PER_DAY, 'agent-x.jsonl');
    const controller = new AbortController();
    const original = housekeepingCleanup.cleanupOldFileHistoryBackups;
    const spy = vi
      .spyOn(housekeepingCleanup, 'cleanupOldFileHistoryBackups')
      .mockImplementation(async (opts) => {
        controller.abort();
        return original(opts);
      });
    // Each cleaner also self-aborts, so survival alone would not pin the
    // pass-level skips: assert the later sweeps are never invoked at all.
    const debugSpy = vi.spyOn(housekeepingCleanup, 'cleanupOldDebugLogs');
    const subagentSpy = vi.spyOn(
      housekeepingCleanup,
      'cleanupOldSubagentTranscripts',
    );
    let debugCalls = -1;
    let subagentCalls = -1;
    try {
      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () => [
            {
              workspaceCwd: wsA,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
          ],
          loadSettings: () => makeSettings({}),
        },
        controller.signal,
      );
      // Capture before mockRestore(), which clears the call history.
      debugCalls = debugSpy.mock.calls.length;
      subagentCalls = subagentSpy.mock.calls.length;
    } finally {
      spy.mockRestore();
      debugSpy.mockRestore();
      subagentSpy.mockRestore();
    }

    expect(debugCalls).toBe(0);
    expect(subagentCalls).toBe(0);
    expect(fs.existsSync(oldHistory)).toBe(true);
    expect(fs.existsSync(staleDebug)).toBe(true);
    expect(fs.existsSync(staleSubagent)).toBe(true);
    expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
      false,
    );
    expect(
      fs.existsSync(
        getDebugLogsMarkerPath(fakeQwenDir, path.join(fakeQwenDir, 'debug')),
      ),
    ).toBe(false);
    expect(fs.existsSync(getSubagentMarkerPath(fakeQwenDir, projectDir))).toBe(
      false,
    );
  });

  it('uses the core default OpenAI retention period in both schema and cleaner policy', () => {
    const target = resolveOpenAILogCleanupTarget(
      {
        isTrusted: false,
        merged: { general: {}, model: {} },
      },
      wsA,
    );
    expect(SCHEMA_OPENAI_LOG_RETENTION_DAYS).toBe(
      DEFAULT_OPENAI_LOG_RETENTION_DAYS,
    );
    expect(target?.retentionDays).toBe(DEFAULT_OPENAI_LOG_RETENTION_DAYS);
    expect(target?.logDir).toBe(path.resolve(wsA, 'logs', 'openai'));
  });

  it('loads global retention without reading or rewriting a hostile workspace config', async () => {
    const hostilePath = path.join(wsA, '.qwen', 'settings.json');
    fs.mkdirSync(path.dirname(hostilePath), { recursive: true });
    fs.writeFileSync(hostilePath, '{untrusted-invalid-json');
    fs.writeFileSync(
      path.join(fakeQwenDir, 'settings.json'),
      JSON.stringify({ general: { cleanupPeriodDays: 365 } }),
    );
    const oldHistory = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(oldHistory, 100 * MS_PER_DAY, 'snapshot');
    const expiredHistory = path.join(fakeQwenDir, 'file-history', UUID_RECENT);
    seedDirWithAge(expiredHistory, 400 * MS_PER_DAY, 'expired-snapshot');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    const controller = startDaemonHousekeeping({
      getWorkspaces: () => [
        {
          workspaceCwd: wsA,
          trusted: false,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
      ],
      loadSettings: loadRealSettings,
    });
    await waitForRealIo(() => timerSpy.mock.calls.length >= 1);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS);
    await waitForRealIo(() =>
      fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER)),
    );
    await controller.stop();

    expect(fs.existsSync(expiredHistory)).toBe(false);
    expect(fs.existsSync(oldHistory)).toBe(true);
    expect(fs.readFileSync(hostilePath, 'utf8')).toBe(
      '{untrusted-invalid-json',
    );
  });

  it('protects live internal and transitioning draining runtime sessions even when ordinary lists hide them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    const internalHistory = path.join(fakeQwenDir, 'file-history', UUID_LIVE);
    const drainingId = '44444444-4444-4444-8444-444444444444';
    const drainingHistory = path.join(fakeQwenDir, 'file-history', drainingId);
    const staleHistory = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(internalHistory, 45 * MS_PER_DAY, 'internal-live');
    seedDirWithAge(drainingHistory, 45 * MS_PER_DAY, 'draining-live');
    seedDirWithAge(staleHistory, 45 * MS_PER_DAY, 'stale-unowned');
    const workspace = (
      id: string,
      cwd: string,
      primary: boolean,
      sessionIds: string[],
      provenance?: 'live-conversation',
    ) =>
      ({
        workspaceId: id,
        workspaceCwd: cwd,
        trusted: true,
        sessionRuntimeBaseDir: fakeQwenDir,
        primary,
        bridge: {
          getDaemonStatusSnapshot: () => ({
            sessions: sessionIds.map((sessionId) => ({ sessionId })),
          }),
          getLiveAndPendingSessionIds: () => sessionIds,
        },
        ...(provenance ? { provenance } : {}),
      }) as unknown as WorkspaceRuntime;
    const wsC = fs.realpathSync(
      fs.mkdtempSync(path.join(tempRoot, 'draining-ws-')),
    );
    const registry = createWorkspaceRegistry([
      workspace('ordinary', wsA, true, []),
      workspace(
        'live-conversation',
        wsB,
        false,
        [UUID_LIVE],
        'live-conversation',
      ),
      workspace('draining', wsC, false, [drainingId]),
    ]);
    const drainingEntry = registry.getEntryByWorkspaceId('draining');
    expect(drainingEntry).toBeDefined();
    expect(registry.beginReplacement(drainingEntry!, 'rev-2')).toBe(true);
    expect(registry.list().map((r) => r.workspaceId)).toEqual(['ordinary']);
    expect(registry.listAll().map((r) => r.workspaceId)).toEqual([
      'ordinary',
      'live-conversation',
    ]);
    const lifecycle = new ServeAppLifecycleController();
    lifecycle.bindListenerless({ drainHost: async () => undefined });
    const app = { locals: {} as Record<string, unknown> };
    attachServeDaemonHousekeeping(app, lifecycle, registry, () =>
      makeSettings({}),
    );
    await waitForRealIo(() => timerSpy.mock.calls.length >= 1);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS);
    await waitForRealIo(() =>
      fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER)),
    );
    expect(fs.existsSync(internalHistory)).toBe(true);
    expect(fs.existsSync(drainingHistory)).toBe(true);
    expect(fs.existsSync(staleHistory)).toBe(false);
    await lifecycle.close();
  });

  it('shares one canonical marker and longest retention across symlinked OpenAI roots', async () => {
    const realLogs = path.join(wsA, 'logs', 'openai');
    const linkedLogs = path.join(wsB, 'logs', 'openai');
    fs.mkdirSync(realLogs, { recursive: true });
    fs.mkdirSync(path.dirname(linkedLogs), { recursive: true });
    fs.symlinkSync(realLogs, linkedLogs, 'dir');
    const inGrace = path.join(
      realLogs,
      `openai-${new Date(Date.now() - 3 * MS_PER_DAY).toISOString().replace(/:/g, '-')}-a1b2c3d4.json`,
    );
    seedFileWithAge(inGrace, 3 * MS_PER_DAY, '{}');
    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
          {
            workspaceCwd: wsB,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: (cwd) =>
          makeSettings({
            openAILogRetentionDays: cwd === wsA ? 30 : 1,
          }),
      },
      new AbortController().signal,
    );
    expect(fs.existsSync(inGrace)).toBe(true);
    expect(fs.existsSync(getOpenAILogsMarkerPath(fakeQwenDir, realLogs))).toBe(
      true,
    );
    expect(
      fs.existsSync(getOpenAILogsMarkerPath(fakeQwenDir, linkedLogs)),
    ).toBe(false);
  });

  it('skips an OpenAI log root that escapes an untrusted workspace through a symlink', async () => {
    const outside = path.join(tempRoot, 'outside-openai');
    const staleLog = path.join(
      outside,
      'openai-2025-01-01T00-00-00.000Z-a1b2c3d4.json',
    );
    seedFileWithAge(staleLog, 45 * MS_PER_DAY, '{}');
    const linkedRoot = path.join(wsA, 'logs', 'openai');
    fs.mkdirSync(path.dirname(linkedRoot), { recursive: true });
    fs.symlinkSync(outside, linkedRoot, 'dir');
    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: false,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: () => makeSettings({ isTrusted: false }),
      },
      new AbortController().signal,
    );
    expect(fs.existsSync(staleLog)).toBe(true);
  });

  it('deduplicates symlinked runtime roots without losing any registered empty-project exclusions', async () => {
    const actualRoot = path.join(tempRoot, 'runtime-real');
    const linkedRoot = path.join(tempRoot, 'runtime-alias');
    const registered = new Storage(wsB, actualRoot).getProjectDir();
    seedDirWithAge(registered, 45 * MS_PER_DAY);
    fs.mkdirSync(actualRoot, { recursive: true });
    fs.symlinkSync(actualRoot, linkedRoot, 'dir');
    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: linkedRoot,
          },
          {
            workspaceCwd: wsB,
            trusted: true,
            sessionRuntimeBaseDir: actualRoot,
          },
        ],
        loadSettings: () => makeSettings({}),
      },
      new AbortController().signal,
    );
    expect(fs.existsSync(registered)).toBe(true);
  });

  it('refuses a relative custom OpenAI root that escapes through a symlink', async () => {
    const outside = path.join(tempRoot, 'outside-relative-openai');
    const staleLog = path.join(
      outside,
      'openai-2025-01-01T00-00-00.000Z-a1b2c3d4.json',
    );
    seedFileWithAge(staleLog, 45 * MS_PER_DAY, '{}');
    const linkedRoot = path.join(wsA, 'logs', 'openai');
    fs.mkdirSync(path.dirname(linkedRoot), { recursive: true });
    fs.symlinkSync(outside, linkedRoot, 'dir');
    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: false,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: () =>
          makeSettings({
            isTrusted: false,
            openAILoggingDir: 'logs/openai',
          }),
      },
      new AbortController().signal,
    );
    expect(fs.existsSync(staleLog)).toBe(true);
  });

  it('skips a subagent target when its workspace retention settings cannot be read', async () => {
    fs.mkdirSync(path.join(wsA, '.qwen', 'settings.json'), {
      recursive: true,
    });
    const projectDir = new Storage(wsA, fakeQwenDir).getProjectDir();
    const oldSubagent = path.join(getSubagentsRootDir(projectDir), UUID_STALE);
    seedDirWithAge(oldSubagent, 100 * MS_PER_DAY, 'sub.jsonl');
    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: loadRealSettings,
      },
      new AbortController().signal,
    );
    expect(fs.existsSync(oldSubagent)).toBe(true);
    expect(fs.existsSync(getSubagentMarkerPath(fakeQwenDir, projectDir))).toBe(
      false,
    );
  });

  it.each([
    ['longer-retention workspace first', false],
    ['shorter-retention workspace first', true],
  ] as const)(
    'keeps the longer retention when two workspaces collide on one projectDir for subagent transcripts (%s)',
    async (_label, shorterFirst) => {
      // Storage.getProjectDir() slugs every non-alphanumeric character to '-',
      // so these two distinct workspaces share one projectDir and one subagents
      // root. The shorter retention (0 -> 1h floor) must not govern the sibling
      // in either registration order.
      const suffix = shorterFirst ? 'rev' : 'fwd';
      const wsDash = path.join(tempRoot, `collide-app-${suffix}`);
      const wsUnderscore = path.join(tempRoot, `collide_app-${suffix}`);
      fs.mkdirSync(wsDash, { recursive: true });
      fs.mkdirSync(wsUnderscore, { recursive: true });
      const projectDir = new Storage(wsDash, fakeQwenDir).getProjectDir();
      expect(new Storage(wsUnderscore, fakeQwenDir).getProjectDir()).toBe(
        projectDir,
      );
      const twoHourSubagent = path.join(
        getSubagentsRootDir(projectDir),
        UUID_STALE,
      );
      seedDirWithAge(twoHourSubagent, 2 * MS_PER_HOUR, 'agent-x.jsonl');
      const order = shorterFirst
        ? [wsUnderscore, wsDash]
        : [wsDash, wsUnderscore];

      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () =>
            order.map((workspaceCwd) => ({
              workspaceCwd,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            })),
          loadSettings: (cwd) =>
            makeSettings({ cleanupPeriodDays: cwd === wsDash ? 30 : 0 }),
        },
        new AbortController().signal,
      );

      expect(fs.existsSync(twoHourSubagent)).toBe(true);
    },
  );

  it('preserves malformed settings of a trusted workspace in both bootstrap and a daemon sweep', async () => {
    const settingsPath = path.join(wsA, '.qwen', 'settings.json');
    const original = '{"general":{"cleanupPeriodDays":365,"unused":true,},}\n';
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, original);
    fs.writeFileSync(
      path.join(fakeQwenDir, 'settings.json'),
      JSON.stringify({ general: { cleanupPeriodDays: 365 } }),
    );
    const oldHistory = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(oldHistory, 100 * MS_PER_DAY, 'snapshot');
    const expiredHistory = path.join(fakeQwenDir, 'file-history', UUID_RECENT);
    seedDirWithAge(expiredHistory, 400 * MS_PER_DAY, 'expired-snapshot');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    const controller = startDaemonHousekeeping({
      getWorkspaces: () => [
        {
          workspaceCwd: wsA,
          trusted: true,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
      ],
      loadSettings: loadRealSettings,
    });
    await waitForRealIo(() => timerSpy.mock.calls.length >= 1);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS);
    await waitForRealIo(() =>
      fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER)),
    );
    await controller.stop();

    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(original);
    expect(fs.existsSync(`${settingsPath}.corrupted`)).toBe(false);
    expect(fs.existsSync(expiredHistory)).toBe(false);
    expect(fs.existsSync(oldHistory)).toBe(true);
  });

  it('continues to later OpenAI targets after one regular-file root rejects', async () => {
    const badRoot = path.join(tempRoot, 'openai-regular-file');
    fs.writeFileSync(badRoot, 'not a directory');
    const goodRoot = path.join(tempRoot, 'openai-valid');
    const expired = path.join(
      goodRoot,
      'openai-2025-01-01T00-00-00.000Z-a1b2c3d4.json',
    );
    seedFileWithAge(expired, 45 * MS_PER_DAY, '{}');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
          {
            workspaceCwd: wsB,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: (cwd) =>
          makeSettings({
            openAILoggingDir: cwd === wsA ? badRoot : goodRoot,
            openAILogRetentionDays: 7,
          }),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(expired)).toBe(false);
    expect(fs.existsSync(getOpenAILogsMarkerPath(fakeQwenDir, badRoot))).toBe(
      false,
    );
    expect(fs.existsSync(getOpenAILogsMarkerPath(fakeQwenDir, goodRoot))).toBe(
      true,
    );
  });

  it('bounds stop when cooperative filesystem work never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const sweepStarted = deferred();
    vi.spyOn(
      housekeepingCleanup,
      'cleanupOldFileHistoryBackups',
    ).mockImplementation(async () => {
      sweepStarted.resolve();
      return new Promise(() => undefined);
    });
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    const controller = startDaemonHousekeeping({
      getWorkspaces: () => [
        {
          workspaceCwd: wsA,
          trusted: true,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
      ],
      loadSettings: () => makeSettings({}),
    });
    await waitForRealIo(() => timerSpy.mock.calls.length >= 1);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS);
    await sweepStarted.promise;

    let stopped = false;
    const stopping = controller.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(stopped).toBe(true);
    await stopping;
    expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
      false,
    );
  });

  it('drains an in-flight sweep on stop and does not write that phase marker', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const sweepStarted = deferred();
    const finishSweep = deferred();
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(
      housekeepingCleanup,
      'cleanupOldFileHistoryBackups',
    ).mockImplementation(async (options) => {
      capturedSignal = options.signal;
      sweepStarted.resolve();
      await finishSweep.promise;
      return { removed: 0, errors: 0, completed: true };
    });
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    const controller = startDaemonHousekeeping({
      getWorkspaces: () => [
        {
          workspaceCwd: wsA,
          trusted: true,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
      ],
      loadSettings: () => makeSettings({}),
    });
    await waitForRealIo(() => timerSpy.mock.calls.length >= 1);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS);
    await sweepStarted.promise;

    const stopping = controller.stop();
    let stopped = false;
    void stopping.then(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);

    finishSweep.resolve();
    await stopping;
    expect(capturedSignal?.aborted).toBe(true);
    expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
      false,
    );
  });

  it('fails closed when a settings loader throws instead of performing any sweep', async () => {
    const oldHistory = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(oldHistory, 100 * MS_PER_DAY, 'snapshot');
    await expect(
      runDaemonHousekeepingPass(
        {
          getWorkspaces: () => [
            {
              workspaceCwd: wsA,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
          ],
          loadSettings: () => {
            throw new Error('permission denied');
          },
        },
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(fs.existsSync(oldHistory)).toBe(true);
    expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
      false,
    );
  });

  it('keeps the daily marker for retry when a sweep root cannot be read, while sibling sweeps still complete', async () => {
    // A regular file where the file-history root belongs makes readdir fail
    // with ENOTDIR. The sweep never ran, so advancing the 24h marker would
    // starve this class for a full day; the sibling debug-logs sweep must
    // still complete and write its own marker.
    fs.writeFileSync(path.join(fakeQwenDir, 'file-history'), 'not-a-dir');
    const staleDebug = path.join(fakeQwenDir, 'debug', `${UUID_STALE}.txt`);
    seedFileWithAge(staleDebug, 45 * MS_PER_DAY, 'debug');
    const debugDir = path.join(fakeQwenDir, 'debug');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: () => makeSettings({}),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
      false,
    );
    expect(fs.existsSync(staleDebug)).toBe(false);
    expect(fs.existsSync(getDebugLogsMarkerPath(fakeQwenDir, debugDir))).toBe(
      true,
    );
  });

  it('excludes a session that registers after the pass snapshot point from the file-history sweep', async () => {
    const oldHistory = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(oldHistory, 100 * MS_PER_DAY, 'snapshot');
    let registered = false;
    const settings = makeSettings({});
    const loadSettings: DaemonHousekeepingOptions['loadSettings'] = () => {
      // A restore registers the session while the pass is still reading
      // settings — after the point where a pass-start snapshot would be taken.
      registered = true;
      return settings;
    };

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
            liveSessionIds: () => (registered ? [UUID_STALE] : []),
          },
        ],
        loadSettings,
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(oldHistory)).toBe(true);
  });

  it('re-collects live exclusions for every sweep, not once after the settings load', async () => {
    const staleDebug = path.join(fakeQwenDir, 'debug', `${UUID_STALE}.txt`);
    seedFileWithAge(staleDebug, 100 * MS_PER_DAY, 'debug');
    const projectDir = new Storage(wsA, fakeQwenDir).getProjectDir();
    const staleSubagent = path.join(
      getSubagentsRootDir(projectDir),
      UUID_STALE,
    );
    seedDirWithAge(staleSubagent, 100 * MS_PER_DAY, 'agent-x.jsonl');
    let reads = 0;

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
            // The session becomes live after the first sweep read the set;
            // every later sweep must re-read and protect it.
            liveSessionIds: () => (++reads <= 1 ? [] : [UUID_STALE]),
          },
        ],
        loadSettings: () => makeSettings({}),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(staleDebug)).toBe(true);
    expect(fs.existsSync(staleSubagent)).toBe(true);
  });

  it('skips a destructive sweep when a live-session reader throws instead of sweeping with a partial set', async () => {
    const oldHistory = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(oldHistory, 100 * MS_PER_DAY, 'snapshot');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
            liveSessionIds: () => {
              throw new Error('snapshot unavailable');
            },
          },
        ],
        loadSettings: () => makeSettings({}),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(oldHistory)).toBe(true);
    expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
      false,
    );
  });

  it('excludes live sessions of a workspace registered after the pass started', async () => {
    const oldHistory = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(oldHistory, 100 * MS_PER_DAY, 'snapshot');
    let reads = 0;
    const wsAWorkspace = {
      workspaceCwd: wsA,
      trusted: true,
      sessionRuntimeBaseDir: fakeQwenDir,
    };
    const wsLate = {
      workspaceCwd: wsB,
      trusted: true,
      sessionRuntimeBaseDir: fakeQwenDir,
      liveSessionIds: () => [UUID_STALE],
    };

    await runDaemonHousekeepingPass(
      {
        // The registry gains a workspace after the pass captured its list.
        getWorkspaces: () =>
          ++reads <= 1 ? [wsAWorkspace] : [wsAWorkspace, wsLate],
        loadSettings: () => makeSettings({}),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(oldHistory)).toBe(true);
  });

  it('excludes a workspace registered after the pass started from the empty-project sweep', async () => {
    const wsLateCwd = path.join(tempRoot, 'late-ws');
    fs.mkdirSync(wsLateCwd, { recursive: true });
    const lateProjectDir = new Storage(wsLateCwd, fakeQwenDir).getProjectDir();
    fs.mkdirSync(lateProjectDir, { recursive: true });
    const old = new Date(Date.now() - 100 * MS_PER_DAY);
    fs.utimesSync(lateProjectDir, old, old);
    let reads = 0;
    const wsAWorkspace = {
      workspaceCwd: wsA,
      trusted: true,
      sessionRuntimeBaseDir: fakeQwenDir,
    };
    const wsLate = {
      workspaceCwd: wsLateCwd,
      trusted: true,
      sessionRuntimeBaseDir: fakeQwenDir,
    };

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () =>
          ++reads <= 1 ? [wsAWorkspace] : [wsAWorkspace, wsLate],
        loadSettings: () => makeSettings({}),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(lateProjectDir)).toBe(true);
  });

  it('sweeps the runtime OpenAI logging directory override instead of the unused default directory', async () => {
    const overrideDir = path.join(tempRoot, 'runtime-openai-override');
    const expired = path.join(
      overrideDir,
      'openai-2025-01-01T00-00-00.000Z-a1b2c3d4.json',
    );
    seedFileWithAge(expired, 45 * MS_PER_DAY, '{}');
    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
            openAILoggingDir: overrideDir,
          },
        ],
        loadSettings: () => makeSettings({}),
      },
      new AbortController().signal,
    );
    expect(fs.existsSync(expired)).toBe(false);
    expect(
      fs.existsSync(getOpenAILogsMarkerPath(fakeQwenDir, overrideDir)),
    ).toBe(true);
  });

  it('isolates a non-EEXIST throttle rejection so sibling cleaners run, failed marker stays absent, and the 24h timer still re-arms', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const oldHistory = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(oldHistory, 45 * MS_PER_DAY, 'snapshot');
    const oldDebug = path.join(fakeQwenDir, 'debug', `${UUID_STALE}.txt`);
    seedFileWithAge(oldDebug, 45 * MS_PER_DAY, 'debug');
    const oldOpenAI = path.join(
      wsA,
      'logs',
      'openai',
      'openai-2025-01-01T00-00-00.000Z-a1b2c3d4.json',
    );
    seedFileWithAge(oldOpenAI, 45 * MS_PER_DAY, '{}');

    const realRunThrottledOnce = housekeepingThrottle.runThrottledOnce;
    vi.spyOn(housekeepingThrottle, 'runThrottledOnce').mockImplementation(
      async (opts, task) => {
        if (opts.name === 'file-history-cleanup') {
          throw Object.assign(new Error('permission denied'), {
            code: 'EACCES',
          });
        }
        return realRunThrottledOnce(opts, task);
      },
    );

    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    const controller = startDaemonHousekeeping({
      getWorkspaces: () => [
        {
          workspaceCwd: wsA,
          trusted: true,
          sessionRuntimeBaseDir: fakeQwenDir,
        },
      ],
      loadSettings: () => makeSettings({}),
    });

    await waitForRealIo(() => timerSpy.mock.calls.length >= 1);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS);
    await waitForRealIo(
      () =>
        !fs.existsSync(oldOpenAI) &&
        timerSpy.mock.calls.some((call) => call[1] === RECURRING_INTERVAL_MS),
    );

    expect(fs.existsSync(oldHistory)).toBe(true);
    expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
      false,
    );
    expect(fs.existsSync(oldDebug)).toBe(false);
    expect(
      fs.existsSync(
        getDebugLogsMarkerPath(fakeQwenDir, path.join(fakeQwenDir, 'debug')),
      ),
    ).toBe(true);
    expect(fs.existsSync(oldOpenAI)).toBe(false);
    expect(
      fs.existsSync(
        getOpenAILogsMarkerPath(fakeQwenDir, path.join(wsA, 'logs', 'openai')),
      ),
    ).toBe(true);
    expect(
      timerSpy.mock.calls.some((call) => call[1] === RECURRING_INTERVAL_MS),
    ).toBe(true);

    await controller.stop();
  });

  it.each([
    [
      'last non-empty value wins',
      [
        '--openai-logging-dir',
        '/tmp/first',
        '--openai-logging-dir',
        '/tmp/second',
      ],
      '/tmp/second',
    ],
    [
      'trailing empty string clears prior value',
      ['--openai-logging-dir', '/tmp/first', '--openai-logging-dir', ''],
      undefined,
    ],
  ])(
    'matches fast-path and yargs fallback for repeated --openai-logging-dir (%s)',
    async (_label, flags, expected) => {
      const fastPath = parseServeFastPathArgs(['serve', ...flags]);
      expect(fastPath.kind).toBe('serve');
      if (fastPath.kind === 'serve') {
        expect(fastPath.options.openaiLoggingDir).toBe(expected);
      }

      const parser = (
        serveCommand.builder as (
          a: ReturnType<typeof yargs>,
        ) => ReturnType<typeof yargs>
      )(yargs([]).exitProcess(false).fail(false));
      const parsed = parser.parseSync(flags);
      let capturedDir: string | undefined = 'unset';
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit');
      }) as never);
      const runSpy = vi
        .spyOn(runQwenServeModule, 'runQwenServe')
        .mockImplementation(async (opts) => {
          capturedDir = opts.openaiLoggingDir;
          throw new Error('stop-after-capture');
        });
      try {
        await expect(
          serveCommand.handler(
            parsed as unknown as Parameters<typeof serveCommand.handler>[0],
          ),
        ).rejects.toThrow(/process\.exit|stop-after-capture/);
        expect(capturedDir).toBe(expected);
      } finally {
        runSpy.mockRestore();
        exitSpy.mockRestore();
      }
    },
  );

  it.each([{ trustedFirst: true }, { trustedFirst: false }])(
    'preserves the untrusted workspace confinement when trusted and untrusted workspaces collide on one OpenAI log dir (trustedFirst=$trustedFirst)',
    async ({ trustedFirst }) => {
      const nestedUntrusted = fs.realpathSync(
        fs.mkdtempSync(path.join(wsA, 'nested-untrusted-')),
      );
      const sharedLogDir = path.join(nestedUntrusted, 'logs', 'openai');
      const outside = fs.realpathSync(
        fs.mkdtempSync(path.join(tempRoot, 'outside-collision-')),
      );
      const outsideLog = path.join(
        outside,
        'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
      );
      seedFileWithAge(outsideLog, 45 * MS_PER_DAY, 'must-survive-collision');
      fs.mkdirSync(path.join(nestedUntrusted, 'logs'), { recursive: true });

      const originalCleanup = housekeepingCleanup.cleanupOldOpenAILogs;
      const seenConfinedTo: Array<string | undefined> = [];
      vi.spyOn(
        housekeepingCleanup,
        'cleanupOldOpenAILogs',
      ).mockImplementationOnce(async (opts) => {
        seenConfinedTo.push(opts.confinedToDir);
        fs.symlinkSync(outside, sharedLogDir, 'dir');
        return originalCleanup(opts);
      });

      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () =>
            trustedFirst
              ? [
                  {
                    workspaceCwd: wsA,
                    trusted: true,
                    sessionRuntimeBaseDir: fakeQwenDir,
                  },
                  {
                    workspaceCwd: nestedUntrusted,
                    trusted: false,
                    sessionRuntimeBaseDir: fakeQwenDir,
                  },
                ]
              : [
                  {
                    workspaceCwd: nestedUntrusted,
                    trusted: false,
                    sessionRuntimeBaseDir: fakeQwenDir,
                  },
                  {
                    workspaceCwd: wsA,
                    trusted: true,
                    sessionRuntimeBaseDir: fakeQwenDir,
                  },
                ],
          loadSettings: (cwd) =>
            cwd === wsA
              ? makeSettings({
                  openAILoggingDir: sharedLogDir,
                  openAILogRetentionDays: 30,
                })
              : makeSettings({ openAILogRetentionDays: 7, isTrusted: false }),
        },
        new AbortController().signal,
      );

      expect(seenConfinedTo).toEqual([nestedUntrusted]);
      expect(fs.readFileSync(outsideLog, 'utf8')).toBe(
        'must-survive-collision',
      );
    },
  );

  it('degrades an unresolvable workspace canonical path without aborting later workspaces', async () => {
    // The global retention load keys off workspaces[0], so a readable anchor
    // must come first: otherwise the pass exits at the global-settings gate and
    // never reaches the canonical-path window this case is about.
    const wsAnchor = path.join(tempRoot, 'canonical-anchor-ws');
    const wsBad = path.join(tempRoot, 'canonical-throw-ws');
    const wsGood = path.join(tempRoot, 'canonical-ok-ws');
    for (const dir of [wsAnchor, wsBad, wsGood]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const staleGoodLog = path.join(
      wsGood,
      'logs',
      'openai',
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleGoodLog, 45 * MS_PER_DAY, 'stale-good');

    const realCanonicalize = housekeepingShared.canonicalizePath;
    const spy = vi
      .spyOn(housekeepingShared, 'canonicalizePath')
      .mockImplementation((pathname: string) => {
        if (pathname === path.resolve(wsBad)) {
          throw new Error('canonical resolution refused');
        }
        return realCanonicalize(pathname);
      });

    try {
      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () => [
            {
              workspaceCwd: wsAnchor,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
            {
              workspaceCwd: wsBad,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
            {
              workspaceCwd: wsGood,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
          ],
          loadSettings: (cwd) => {
            if (cwd === wsBad) throw new Error('settings unreadable');
            return makeSettings({ openAILogRetentionDays: 30 });
          },
        },
        new AbortController().signal,
      );

      // The unreadable workspace still fails closed for subagents, but its
      // unresolvable canonical path must not abort the later sibling's sweep.
      expect(fs.existsSync(staleGoodLog)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('sweeps stale fixed non-UUID debug logs and pins every direct-literal stem across cli/core/serve/acp-bridge', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
    // Discriminating fixture for the comment guard: a stem that exists ONLY in
    // a comment must not be discovered, otherwise the housekeeping module's own
    // header comments (which name every allowed stem) would satisfy the pin.
    const commentOnlyDir = path.join(tempRoot, 'stem-comment-fixture');
    fs.mkdirSync(commentOnlyDir, { recursive: true });
    fs.writeFileSync(
      path.join(commentOnlyDir, 'commented-binding.ts'),
      [
        "// new Config({ sessionId: 'comment-only-stem' })",
        "/* sessionIdContext.run('block-comment-only-stem') */",
        " * sessionIdContext.run('jsdoc-only-stem')",
        '',
      ].join('\n'),
    );
    const scannedRoots = [
      'packages/cli/src',
      'packages/core/src',
      'packages/serve/src',
      'packages/acp-bridge/src',
    ].map((rel) => path.join(repoRoot, rel));
    scannedRoots.push(commentOnlyDir);
    const discoveredStems = new Set<string>();
    // A commented-out binding must not satisfy the pin: the housekeeping
    // module's own header comments name every stem it allows, so counting
    // comment text would make this witness self-satisfying.
    const isCommentedOut = (src: string, index: number): boolean => {
      const lineStart = src.lastIndexOf('\n', index) + 1;
      const prefix = src.slice(lineStart, index);
      return /^\s*(\/\/|\*|\/\*)/.test(prefix) || prefix.includes('//');
    };
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (
            entry.name === '__tests__' ||
            entry.name === 'node_modules' ||
            entry.name === 'dist'
          ) {
            continue;
          }
          walk(full);
          continue;
        }
        if (
          !/\.tsx?$/.test(entry.name) ||
          /\.(test|spec|test-helper)\.tsx?$/.test(entry.name)
        ) {
          continue;
        }
        const src = fs.readFileSync(full, 'utf8');
        for (const m of src.matchAll(
          /sessionIdContext\.run\(\s*['"]([a-zA-Z0-9_-]+)['"]/g,
        )) {
          if (!isCommentedOut(src, m.index)) discoveredStems.add(m[1]!);
        }
        for (const m of src.matchAll(
          /new Config\(\{[^}]*?sessionId:\s*['"]([a-zA-Z0-9_-]+)['"]/g,
        )) {
          if (!isCommentedOut(src, m.index)) discoveredStems.add(m[1]!);
        }
      }
    };
    for (const root of scannedRoots) walk(root);

    // Positive control: the scanner must actually find the direct-literal stems.
    expect(discoveredStems.has('workspace-mcp-discovery')).toBe(true);
    expect(discoveredStems.has('mcp-reconnect')).toBe(true);
    expect(discoveredStems.has('daemon-transcript-replay')).toBe(true);
    // Negative control: comment-only bindings are not bindings.
    expect(discoveredStems.has('comment-only-stem')).toBe(false);
    expect(discoveredStems.has('block-comment-only-stem')).toBe(false);
    expect(discoveredStems.has('jsdoc-only-stem')).toBe(false);
    // Also pin the indirect fallback stem bound via a local variable in acpAgent.ts.
    for (const stem of new Set([...discoveredStems, 'transcript-replay'])) {
      expect(
        isHousekeepingDebugLogSessionStem(stem),
        `fixed non-UUID session stem "${stem}" is missing from PSEUDO_DEBUG_SESSION_STEMS`,
      ).toBe(true);
    }

    const debugDir = path.join(fakeQwenDir, 'debug');
    const staleReconnect = path.join(debugDir, 'mcp-reconnect.txt');
    const staleDaemonReplay = path.join(
      debugDir,
      'daemon-transcript-replay.txt',
    );
    const staleTranscriptReplay = path.join(debugDir, 'transcript-replay.txt');
    const unrelatedNote = path.join(debugDir, 'notes.txt');
    seedFileWithAge(staleReconnect, 45 * MS_PER_DAY, 'stale reconnect log');
    seedFileWithAge(staleDaemonReplay, 45 * MS_PER_DAY, 'stale replay log');
    seedFileWithAge(
      staleTranscriptReplay,
      45 * MS_PER_DAY,
      'stale fallback replay log',
    );
    seedFileWithAge(unrelatedNote, 45 * MS_PER_DAY, 'keep unrelated');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: () => makeSettings({}),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(staleReconnect)).toBe(false);
    expect(fs.existsSync(staleDaemonReplay)).toBe(false);
    expect(fs.existsSync(staleTranscriptReplay)).toBe(false);
    expect(fs.existsSync(unrelatedNote)).toBe(true);
  });

  it.each([
    ['readable-then-unreadable', false],
    ['unreadable-then-readable', true],
  ])(
    'fails closed on a shared projectDir and same-workspace OpenAI logs when one entry has unreadable settings (%s)',
    async (_label, unreadableFirst) => {
      const wsDash = path.join(tempRoot, 'collide-app-a');
      const wsUnderscore = path.join(tempRoot, 'collide-app_a');
      fs.mkdirSync(wsDash, { recursive: true });
      fs.mkdirSync(wsUnderscore, { recursive: true });

      const sharedProjectDir = new Storage(wsDash, fakeQwenDir).getProjectDir();
      expect(new Storage(wsUnderscore, fakeQwenDir).getProjectDir()).toBe(
        sharedProjectDir,
      );
      const subagentDir = path.join(
        getSubagentsRootDir(sharedProjectDir),
        '33333333-3333-4333-8333-333333333333',
      );
      seedDirWithAge(subagentDir, 45 * MS_PER_DAY, 'agent-1.jsonl');

      const sameWsOpenAI = path.join(
        wsDash,
        'logs',
        'openai',
        'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
      );
      seedFileWithAge(sameWsOpenAI, 45 * MS_PER_DAY, 'must-survive-openai');

      const readableSibling = {
        workspaceCwd: wsUnderscore,
        trusted: true,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      const drainingUntrustedTwin = {
        workspaceCwd: wsDash,
        trusted: false,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      const unreadableTrustedTwin = {
        workspaceCwd: wsDash,
        trusted: true,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      const entries = unreadableFirst
        ? [unreadableTrustedTwin, readableSibling, drainingUntrustedTwin]
        : [readableSibling, drainingUntrustedTwin, unreadableTrustedTwin];

      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () => entries,
          loadSettings: (cwd, opts) => {
            if (cwd === wsDash && opts?.workspaceTrusted === true) {
              throw new Error('corrupted trusted workspace settings');
            }
            return makeSettings({
              cleanupPeriodDays: 1,
              openAILogRetentionDays: 1,
              isTrusted: opts?.workspaceTrusted !== false,
            });
          },
        },
        new AbortController().signal,
      );

      expect(fs.existsSync(subagentDir)).toBe(true);
      expect(fs.existsSync(sameWsOpenAI)).toBe(true);
    },
  );

  it.each([
    ['readable-then-unreadable', false],
    ['unreadable-then-readable', true],
  ])(
    'fails closed on a shared user-configured openAILoggingDir when any workspace settings are unreadable (%s)',
    async (_label, unreadableFirst) => {
      const sharedCustomDir = path.join(tempRoot, 'shared-user-openai');
      const staleSharedLog = path.join(
        sharedCustomDir,
        'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
      );
      seedFileWithAge(staleSharedLog, 45 * MS_PER_DAY, 'must-survive-shared');

      const readableWs = {
        workspaceCwd: wsA,
        trusted: true,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      const unreadableWs = {
        workspaceCwd: wsB,
        trusted: true,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      const entries = unreadableFirst
        ? [unreadableWs, readableWs]
        : [readableWs, unreadableWs];

      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () => entries,
          loadSettings: (cwd, opts) => {
            if (cwd === wsB && opts?.workspaceTrusted === true) {
              throw new Error('corrupted trusted workspace settings');
            }
            return makeSettings({
              openAILoggingDir: sharedCustomDir,
              openAILogRetentionDays: 1,
              isTrusted: opts?.workspaceTrusted !== false,
            });
          },
        },
        new AbortController().signal,
      );

      expect(fs.existsSync(staleSharedLog)).toBe(true);
    },
  );

  it.each([
    ['sibling-then-workspace-retention', false],
    ['workspace-retention-then-sibling', true],
  ])(
    'fails closed on a shared custom openAILoggingDir when a trusted workspace sets workspace-scoped openAILogRetentionDays (%s)',
    async (_label, retentionFirst) => {
      const sharedCustomDir = path.join(tempRoot, 'shared-ws-retention-openai');
      const staleSharedLog = path.join(
        sharedCustomDir,
        'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
      );
      seedFileWithAge(staleSharedLog, 45 * MS_PER_DAY, 'keep-for-90d-ws');

      const sibling = {
        workspaceCwd: wsA,
        trusted: false,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      const protectedWs = {
        workspaceCwd: wsB,
        trusted: true,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      const entries = retentionFirst
        ? [protectedWs, sibling]
        : [sibling, protectedWs];

      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () => entries,
          loadSettings: (cwd, opts) => {
            if (cwd === wsB && opts?.workspaceTrusted === true) {
              return makeSettings({
                openAILoggingDir: sharedCustomDir,
                workspaceOpenAIRetentionDays: 90,
                isTrusted: true,
              });
            }
            return makeSettings({
              openAILoggingDir: sharedCustomDir,
              isTrusted: opts?.workspaceTrusted !== false,
            });
          },
        },
        new AbortController().signal,
      );

      expect(fs.existsSync(staleSharedLog)).toBe(true);
    },
  );

  it.each([
    ['trusted-then-untrusted-escape', false],
    ['untrusted-escape-then-trusted', true],
  ])(
    'fails closed when a pre-existing untrusted OpenAI symlink escapes outside the workspace despite a colliding trusted workspace (%s)',
    async (_label, untrustedFirst) => {
      const outside = path.join(tempRoot, 'preexisting-outside');
      const nestedUntrusted = path.join(wsA, 'nested-preexisting-untrusted');
      const sharedLogDir = path.join(nestedUntrusted, 'logs', 'openai');
      fs.mkdirSync(outside, { recursive: true });
      fs.mkdirSync(path.join(nestedUntrusted, 'logs'), { recursive: true });
      fs.symlinkSync(outside, sharedLogDir, 'dir');

      const outsideLog = path.join(
        outside,
        'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
      );
      seedFileWithAge(outsideLog, 45 * MS_PER_DAY, 'must-survive-static-link');

      const trustedWs = {
        workspaceCwd: wsA,
        trusted: true,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      const untrustedWs = {
        workspaceCwd: nestedUntrusted,
        trusted: false,
        sessionRuntimeBaseDir: fakeQwenDir,
      };
      const entries = untrustedFirst
        ? [untrustedWs, trustedWs]
        : [trustedWs, untrustedWs];

      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () => entries,
          loadSettings: (cwd) =>
            cwd === wsA
              ? makeSettings({
                  openAILoggingDir: sharedLogDir,
                  openAILogRetentionDays: 30,
                })
              : makeSettings({ openAILogRetentionDays: 7, isTrusted: false }),
        },
        new AbortController().signal,
      );

      expect(fs.existsSync(outsideLog)).toBe(true);
    },
  );

  it('skips an unrelated trusted workspace OpenAI cleanup for one pass when an unrelated untrusted symlink escapes to it (bounded residual)', async () => {
    const trustedOpenAI = path.join(
      wsB,
      'logs',
      'openai',
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(trustedOpenAI, 45 * MS_PER_DAY, 'trusted-stale');

    const unrelatedUntrusted = path.join(tempRoot, 'unrelated-untrusted');
    fs.mkdirSync(path.join(unrelatedUntrusted, 'logs'), { recursive: true });
    fs.symlinkSync(
      path.join(wsB, 'logs', 'openai'),
      path.join(unrelatedUntrusted, 'logs', 'openai'),
      'dir',
    );

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsB,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
          {
            workspaceCwd: unrelatedUntrusted,
            trusted: false,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: (cwd) =>
          cwd === wsB
            ? makeSettings({ openAILogRetentionDays: 30, isTrusted: true })
            : makeSettings({ openAILogRetentionDays: 7, isTrusted: false }),
      },
      new AbortController().signal,
    );

    // Bounded residual: the unrelated untrusted escape causes a one-pass skip
    // of the trusted workspace's shared logDir. Cleanup resumes on the next
    // pass once the symlink is removed or the untrusted workspace unregisters.
    expect(fs.existsSync(trustedOpenAI)).toBe(true);
  });

  it('does not abort the workspace loop when global openAILoggingDir is a non-string config value', async () => {
    const wsBDebug = path.join(
      fakeQwenDir,
      'debug',
      '44444444-4444-4444-8444-444444444444.txt',
    );
    seedFileWithAge(wsBDebug, 45 * MS_PER_DAY, 'stale-wsb-debug');
    const wsBOpenAI = path.join(
      wsB,
      'logs',
      'openai',
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(wsBOpenAI, 45 * MS_PER_DAY, 'stale-wsb-openai');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
          {
            workspaceCwd: wsB,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: (cwd, opts) => {
          if (cwd === wsA && opts?.workspaceTrusted === true) {
            throw new Error('corrupted wsA settings');
          }
          if (opts?.skipWorkspaceSettings === true) {
            const s = makeSettings({}) as unknown as {
              merged: { model: Record<string, unknown> };
            };
            s.merged.model = { openAILoggingDir: 123 };
            return s as unknown as LoadedSettings;
          }
          return makeSettings({});
        },
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(wsBDebug)).toBe(false);
    expect(fs.existsSync(wsBOpenAI)).toBe(false);
  });
});
