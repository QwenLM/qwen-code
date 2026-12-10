/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getSubagentsRootDir } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import type { LoadedSettings } from '../../config/settings.js';
import { ServeAppLifecycleController } from '../../serve/serve-app-lifecycle.js';
import {
  cleanupOldFileHistoryBackups,
  getCutoffDate,
} from '../../utils/housekeeping/cleanup.js';
import {
  FILE_HISTORY_MARKER,
  RECURRING_INTERVAL_MS,
  STARTUP_DELAY_CATCHUP_MS,
  STARTUP_DELAY_MS,
  getDebugLogsMarkerPath,
  getEmptyProjectsMarkerPath,
  getOpenAILogsMarkerPath,
  startNonInteractiveOpenAILogHousekeeping,
  _resetNonInteractiveForTesting,
} from './scheduler.js';
import {
  attachServeDaemonHousekeeping,
  runDaemonHousekeepingPass,
  startDaemonHousekeeping,
  type DaemonHousekeepingWorkspace,
} from './daemon-housekeeping.js';

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const UUID_LIVE = '11111111-1111-4111-8111-111111111111';
const UUID_STALE = '22222222-2222-4222-8222-222222222222';
const UUID_RECENT = '33333333-3333-4333-8333-333333333333';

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

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-daemon-hk-'));
    fakeQwenDir = path.join(tempRoot, 'qwen-global');
    wsA = path.join(tempRoot, 'ws-a');
    wsB = path.join(tempRoot, 'ws-b');
    wsC = path.join(tempRoot, 'ws-c');
    fs.mkdirSync(fakeQwenDir, { recursive: true });
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.mkdirSync(wsC, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeQwenDir);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await _resetNonInteractiveForTesting();
    vi.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('runs catch-up first pass after 60s with unref timer and reschedules every 24h', async () => {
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
      // Wait for initial async marker stat to settle: exactly 1 timer across all 3 workspaces.
      await waitForRealIo(() => setTimeoutSpy.mock.calls.length >= 1);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(unrefSpy).toHaveBeenCalledTimes(1);
      expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(STARTUP_DELAY_CATCHUP_MS);
      expect(fs.existsSync(staleHistoryDir)).toBe(true);

      // Advance to the 60s catch-up trigger and wait for real fs sweep to finish.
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

      // Seed another expired item and advance 24h + 1s: second pass cleans it.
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
      fs.writeFileSync(marker, '');
    }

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

      // After 60s catch-up window, pass has NOT fired yet.
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_CATCHUP_MS + 1_000);
      expect(fs.existsSync(staleSubagent)).toBe(true);

      // After full 10-minute startup delay, pass fires and cleans subagents.
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      await waitForRealIo(() => !fs.existsSync(staleSubagent));
      expect(fs.existsSync(staleSubagent)).toBe(false);
    } finally {
      await controller.stop();
    }
  });

  it('stops cleanly before first pass fires and is idempotent on double stop()', async () => {
    vi.useFakeTimers();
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

    // Stop immediately (before bootstrap / first timer fires) and call twice.
    await Promise.all([controller.stop(), controller.stop()]);
    await vi.advanceTimersByTimeAsync(48 * MS_PER_HOUR);

    expect(fs.existsSync(staleHistoryDir)).toBe(true);
    expect(fs.existsSync(path.join(fakeQwenDir, FILE_HISTORY_MARKER))).toBe(
      false,
    );
  });

  it('aborts an in-flight pass on stop(), drains before resolving, and skips advancing markers', async () => {
    // 1. Direct batch-level abort check on cleanupOldFileHistoryBackups: with
    //    pre-aborted signal, zero dirs are removed despite 25 expired entries.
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
    expect(abortedSweep).toEqual({ removed: 0, errors: 0 });
    expect(fs.readdirSync(fhRoot)).toHaveLength(25);

    const staleDebug = path.join(fakeQwenDir, 'debug', `${UUID_STALE}.txt`);
    seedFileWithAge(staleDebug, 45 * MS_PER_DAY);

    // 2. Abort via controller.stop() inside a live scheduled pass.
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
        // Call #1 runs during getDaemonFirstPassDelay; call #2 is the global
        // settings load inside runDaemonHousekeepingPass right before sweeps.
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
    // Because stop() aborted the pass right after global settings load,
    // subsequent file-history and debug-logs sweeps were skipped and their
    // 24h markers were never written.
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

  it('deduplicates shared runtimeBaseDir across W workspaces and sweeps distinct runtimeBaseDirs separately', async () => {
    const rtShared = path.join(tempRoot, 'rt-shared');
    const rtIsolated = path.join(tempRoot, 'rt-isolated');
    fs.mkdirSync(rtShared, { recursive: true });
    fs.mkdirSync(rtIsolated, { recursive: true });

    // Stale debug logs in both runtime bases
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

    // Unregistered stale empty project dirs in both runtime bases + registered workspace project dirs
    const orphanEmptyShared = path.join(rtShared, 'projects', 'orphan-empty-a');
    const orphanEmptyIsolated = path.join(
      rtIsolated,
      'projects',
      'orphan-empty-b',
    );
    const registeredEmptyWsA = new Storage(wsA, rtShared).getProjectDir();
    const registeredEmptyWsB = new Storage(wsB, rtShared).getProjectDir();
    seedDirWithAge(orphanEmptyShared, 45 * MS_PER_DAY);
    seedDirWithAge(orphanEmptyIsolated, 45 * MS_PER_DAY);
    seedDirWithAge(registeredEmptyWsA, 45 * MS_PER_DAY);
    seedDirWithAge(registeredEmptyWsB, 45 * MS_PER_DAY);

    // User main .jsonl transcript in an old project dir must NEVER be deleted
    const userChatsProj = path.join(rtShared, 'projects', 'old-user-project');
    const userTranscript = path.join(
      userChatsProj,
      'chats',
      `${UUID_STALE}.jsonl`,
    );
    seedFileWithAge(userTranscript, 90 * MS_PER_DAY, '{"type":"user"}\n');

    // Stale + live subagents in wsA and wsB
    const staleSubA = path.join(
      getSubagentsRootDir(registeredEmptyWsA),
      UUID_STALE,
    );
    const liveSubA = path.join(
      getSubagentsRootDir(registeredEmptyWsA),
      UUID_LIVE,
    );
    const staleSubB = path.join(
      getSubagentsRootDir(registeredEmptyWsB),
      UUID_STALE,
    );
    seedDirWithAge(staleSubA, 45 * MS_PER_DAY, 'sub.jsonl');
    seedDirWithAge(liveSubA, 45 * MS_PER_DAY, 'sub.jsonl');
    seedDirWithAge(staleSubB, 45 * MS_PER_DAY, 'sub.jsonl');

    // Stale + live file-history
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

    // Every loadSettings call must skip .env loading
    expect(loadCalls.every((c) => c.opts.skipLoadEnvironment === true)).toBe(
      true,
    );

    // Global file-history cleaned stale, preserved live & recent
    expect(fs.existsSync(staleFh)).toBe(false);
    expect(fs.existsSync(liveFh)).toBe(true);
    expect(fs.existsSync(recentFh)).toBe(true);

    // Both distinct runtimeBaseDirs had stale debug logs & orphan empty dirs swept
    expect(fs.existsSync(staleDebugShared)).toBe(false);
    expect(fs.existsSync(staleDebugIsolated)).toBe(false);
    expect(fs.existsSync(pseudoDebugShared)).toBe(false);
    expect(fs.existsSync(liveDebugShared)).toBe(true);
    expect(fs.existsSync(orphanEmptyShared)).toBe(false);
    expect(fs.existsSync(orphanEmptyIsolated)).toBe(false);

    // Registered workspace project dirs and user .jsonl main transcripts survive!
    expect(fs.existsSync(registeredEmptyWsA)).toBe(true);
    expect(fs.existsSync(registeredEmptyWsB)).toBe(true);
    expect(fs.existsSync(userTranscript)).toBe(true);

    // Per-workspace subagents cleaned stale, preserved live
    expect(fs.existsSync(staleSubA)).toBe(false);
    expect(fs.existsSync(staleSubB)).toBe(false);
    expect(fs.existsSync(liveSubA)).toBe(true);

    // Distinct markers written for each unique runtimeBaseDir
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

  it('isolates untrusted workspace retention settings and protects custom openAILoggingDir', async () => {
    const sharedOpenAIDir = path.join(tempRoot, 'shared-openai');
    fs.mkdirSync(sharedOpenAIDir, { recursive: true });
    const openaiFile = path.join(
      sharedOpenAIDir,
      'openai-2025-01-01T00-00-00.000Z-a1b2c3d4.json',
    );
    seedFileWithAge(openaiFile, 5 * MS_PER_DAY, '{}');

    // Global file-history is 5 days old; untrusted wsA asks for cleanupPeriodDays=1.
    const fiveDayFh = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(fiveDayFh, 5 * MS_PER_DAY, 'snap');

    const fiveDaySubA = path.join(
      getSubagentsRootDir(new Storage(wsA, fakeQwenDir).getProjectDir()),
      UUID_STALE,
    );
    seedDirWithAge(fiveDaySubA, 5 * MS_PER_DAY, 'sub.jsonl');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: false,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
          {
            workspaceCwd: wsB,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: (cwd, opts) => {
          if (cwd === wsA) {
            return makeSettings({
              cleanupPeriodDays: 30,
              workspaceCleanupPeriodDays: 1,
              isTrusted: opts.workspaceTrusted,
            });
          }
          // Trusted wsB tries to override retention on a custom openAILoggingDir
          // without a system override -> must be skipped by safety guard.
          return makeSettings({
            cleanupPeriodDays: 30,
            openAILoggingDir: sharedOpenAIDir,
            workspaceOpenAIRetentionDays: 1,
            isTrusted: opts.workspaceTrusted,
          });
        },
      },
      new AbortController().signal,
    );

    // Neither global file-history nor untrusted wsA's subagent was shortened to 1 day.
    expect(fs.existsSync(fiveDayFh)).toBe(true);
    expect(fs.existsSync(fiveDaySubA)).toBe(true);
    // Custom openAILoggingDir was skipped because workspace tried to override retention.
    expect(fs.existsSync(openaiFile)).toBe(true);
  });

  it('shares throttle markers with startNonInteractiveOpenAILogHousekeeping to avoid duplicate sweeps', async () => {
    const logDir = path.join(wsA, 'openai-custom');
    fs.mkdirSync(logDir, { recursive: true });
    const oldLog = path.join(
      logDir,
      'openai-2025-01-01T00-00-00.000Z-a1b2c3d4.json',
    );
    seedFileWithAge(oldLog, 30 * MS_PER_DAY, '{}');

    const settings = makeSettings({
      openAILoggingDir: logDir,
      openAILogRetentionDays: 14,
    });
    const fakeConfig = {
      getWorkingDir: () => wsA,
      getContentGeneratorConfig: () => ({ openAILoggingDir: logDir }),
    } as unknown as Parameters<
      typeof startNonInteractiveOpenAILogHousekeeping
    >[0];

    // Simulate ACP child process having already swept this OpenAI log dir.
    startNonInteractiveOpenAILogHousekeeping(fakeConfig, settings);
    await vi.waitFor(() => {
      expect(fs.existsSync(oldLog)).toBe(false);
    });
    const sharedMarker = getOpenAILogsMarkerPath(fakeQwenDir, logDir);
    expect(fs.existsSync(sharedMarker)).toBe(true);

    // Seed a second old file right after; daemon housekeeping sees the fresh
    // shared marker and skips duplicate scanning within 24h.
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
        loadSettings: () => settings,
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
    vi.useFakeTimers();
    const lifecycle = new ServeAppLifecycleController();
    lifecycle.bindListenerless({ drainHost: async () => undefined });
    const app = { locals: {} as Record<string, unknown> };
    const staleFh = path.join(fakeQwenDir, 'file-history', UUID_STALE);
    seedDirWithAge(staleFh, 45 * MS_PER_DAY, 'snap');

    attachServeDaemonHousekeeping(
      app,
      lifecycle,
      {
        list: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
            bridge: {
              getDaemonStatusSnapshot: () => ({
                sessions: [{ sessionId: UUID_LIVE }],
              }),
            },
          } as unknown as ReturnType<
            Parameters<typeof attachServeDaemonHousekeeping>[2]['list']
          >[number],
        ],
      },
      () => makeSettings({}),
    );

    expect(typeof app.locals['stopDaemonHousekeeping']).toBe('function');

    // Closing serveAppLifecycle must stop housekeeping so future timers never fire.
    await lifecycle.close();
    await vi.advanceTimersByTimeAsync(48 * MS_PER_HOUR);
    expect(fs.existsSync(staleFh)).toBe(true);
  });
});
