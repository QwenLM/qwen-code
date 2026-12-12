/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { defaultSettings } from './daemon-housekeeping.test-helpers.js';
import { getSubagentsRootDir } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonHousekeepingController,
  daemonHousekeepingMarkerPath,
  DaemonCleanupInProgressError,
  resolveDaemonCleanupSettings,
} from './daemon-housekeeping.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';

const warningSpy = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock(
  '@qwen-code/qwen-code-core/utils/debugLogger.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/debugLogger.js')
      >();
    return {
      ...actual,
      createDebugLogger: (tag?: string) => ({
        ...actual.createDebugLogger(tag),
        warn: warningSpy.warn,
      }),
    };
  },
);

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID_OLD = '11111111-1111-4111-8111-111111111111';
const UUID_ACTIVE = '22222222-2222-4222-8222-222222222222';

function makeFakeRegistry(
  workspaces: Array<{
    cwd: string;
    primary: boolean;
    trusted: boolean;
    activeSessionIds: string[];
    runtimeBaseDir: string;
    snapshotThrows?: boolean;
  }>,
): WorkspaceRegistry {
  const runtimes = workspaces.map(
    (ws) =>
      ({
        workspaceCwd: ws.cwd,
        primary: ws.primary,
        trusted: ws.trusted,
        sessionRuntimeBaseDir: ws.runtimeBaseDir,
        bridge: {
          getDaemonStatusSnapshot: () => {
            if (ws.snapshotThrows) {
              throw new Error('bridge snapshot unavailable');
            }
            return {
              sessions: ws.activeSessionIds.map((sessionId) => ({ sessionId })),
            };
          },
        },
      }) as unknown as WorkspaceRuntime,
  );
  return {
    list: () => runtimes,
    listAll: () => runtimes,
  } as unknown as WorkspaceRegistry;
}

describe('createDaemonHousekeepingController', () => {
  let rootDir: string;
  let qwenHome: string;
  let wsPrimary: string;
  let wsSecondary: string;
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const oldDate = new Date(nowMs - 40 * DAY_MS);

  beforeEach(() => {
    warningSpy.warn.mockClear();
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-daemon-hk-'));
    qwenHome = path.join(rootDir, 'qwen-home');
    wsPrimary = path.join(rootDir, 'ws-primary');
    wsSecondary = path.join(rootDir, 'ws-secondary');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(wsPrimary, { recursive: true });
    fs.mkdirSync(wsSecondary, { recursive: true });
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv(
      'QWEN_CODE_MANAGED_NPM_ROOT',
      path.join(qwenHome, 'updates', 'npm'),
    );
    vi.stubEnv('QWEN_CODE_MANAGED_NPM_PIN', '');
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    vi.unstubAllEnvs();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function populateFixtures() {
    // 1. Empty project dir (old) + registered workspace project dir (empty, must stay!)
    const projectsDir = Storage.getProjectsDir();
    const emptyGhost = path.join(projectsDir, '-tmp-ghost-dir');
    fs.mkdirSync(path.join(emptyGhost, 'chats'), { recursive: true });
    fs.utimesSync(path.join(emptyGhost, 'chats'), oldDate, oldDate);
    fs.utimesSync(emptyGhost, oldDate, oldDate);

    const primaryProjDir = new Storage(wsPrimary).getProjectDir();
    fs.mkdirSync(path.join(primaryProjDir, 'chats'), { recursive: true });
    fs.utimesSync(path.join(primaryProjDir, 'chats'), oldDate, oldDate);
    fs.utimesSync(primaryProjDir, oldDate, oldDate);

    // 2. File history: old inactive session + old ACTIVE session (must survive!)
    const fhRoot = path.join(qwenHome, 'file-history');
    for (const sid of [UUID_OLD, UUID_ACTIVE]) {
      const dir = path.join(fhRoot, sid);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'snap.txt'), 'a'.repeat(100));
      fs.utimesSync(dir, oldDate, oldDate);
    }

    // 3. Debug logs: old inactive + old ACTIVE (must survive!)
    const debugRoot = Storage.getGlobalDebugDir();
    fs.mkdirSync(debugRoot, { recursive: true });
    for (const sid of [UUID_OLD, UUID_ACTIVE]) {
      const file = path.join(debugRoot, `${sid}.txt`);
      fs.writeFileSync(file, 'd'.repeat(80));
      fs.utimesSync(file, oldDate, oldDate);
    }

    // 4. Subagents under secondary workspace (verifies multi-workspace sweep!)
    const secondaryProjDir = new Storage(wsSecondary).getProjectDir();
    const subRoot = getSubagentsRootDir(secondaryProjDir);
    const oldSub = path.join(subRoot, UUID_OLD);
    fs.mkdirSync(oldSub, { recursive: true });
    fs.writeFileSync(path.join(oldSub, 'run.jsonl'), 's'.repeat(60));
    fs.utimesSync(oldSub, oldDate, oldDate);

    // 5. Tool results under ~/.qwen/tmp/<sha256>/tool-results
    const hashDir = path.join(
      Storage.getGlobalTempDir(),
      createHash('sha256').update('ws').digest('hex'),
    );
    const trDir = path.join(hashDir, 'tool-results');
    fs.mkdirSync(trDir, { recursive: true });
    const trFile = path.join(trDir, 'out.txt');
    fs.writeFileSync(trFile, 't'.repeat(50));
    fs.utimesSync(trFile, oldDate, oldDate);
    fs.utimesSync(trDir, oldDate, oldDate);
    fs.utimesSync(hashDir, oldDate, oldDate);

    // 6. Managed npm updates: 0.29.8 active + 0.29.6 old unreferenced
    const launcherDir = path.join(
      qwenHome,
      'updates',
      'npm',
      '574c8526593fb595',
    );
    const versionsDir = path.join(launcherDir, 'versions');
    fs.mkdirSync(path.join(versionsDir, '0.29.8'), { recursive: true });
    fs.mkdirSync(path.join(versionsDir, '0.29.6'), { recursive: true });
    fs.writeFileSync(
      path.join(versionsDir, '0.29.6', 'cli.js'),
      'u'.repeat(200),
    );
    fs.utimesSync(path.join(versionsDir, '0.29.6'), oldDate, oldDate);
    fs.utimesSync(path.join(versionsDir, '0.29.8'), oldDate, oldDate);
    fs.writeFileSync(
      path.join(launcherDir, 'active.json'),
      JSON.stringify({ version: '0.29.8' }),
    );

    return {
      emptyGhost,
      primaryProjDir,
      oldFh: path.join(fhRoot, UUID_OLD),
      activeFh: path.join(fhRoot, UUID_ACTIVE),
      oldDebug: path.join(debugRoot, `${UUID_OLD}.txt`),
      activeDebug: path.join(debugRoot, `${UUID_ACTIVE}.txt`),
      oldSub,
      trFile,
      oldUpdate: path.join(versionsDir, '0.29.6'),
      activeUpdate: path.join(versionsDir, '0.29.8'),
    };
  }

  it('refuses sub-day session retention when writers publish no lease (R4-2)', async () => {
    const f = populateFixtures();
    const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000);
    fs.utimesSync(f.activeFh, twoHoursAgo, twoHoursAgo);
    fs.utimesSync(f.activeDebug, twoHoursAgo, twoHoursAgo);
    fs.utimesSync(f.oldSub, twoHoursAgo, twoHoursAgo);
    // No registered active session and no writer lock: representative of
    // interactive/headless/default-config ACP writers.
    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: makeFakeRegistry([
        {
          cwd: wsPrimary,
          primary: true,
          trusted: true,
          activeSessionIds: [],
          runtimeBaseDir: qwenHome,
        },
        {
          cwd: wsSecondary,
          primary: false,
          trusted: true,
          activeSessionIds: [],
          runtimeBaseDir: qwenHome,
        },
      ]),
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings({ cleanupPeriodDays: 0 }),
      now: () => nowMs,
    });

    const report = await controller.runCleanup({
      reason: 'scheduled',
      force: false,
    });
    for (const category of ['file-history', 'debug-logs', 'subagents']) {
      expect(
        report.categories.find((entry) => entry.category === category),
      ).toMatchObject({
        skipped: true,
        skipReason: 'session_retention_too_short',
        removed: 0,
      });
    }
    expect(fs.existsSync(f.activeFh)).toBe(true);
    expect(fs.existsSync(f.activeDebug)).toBe(true);
    expect(fs.existsSync(f.oldSub)).toBe(true);
    expect(fs.existsSync(daemonHousekeepingMarkerPath(wsPrimary))).toBe(false);

    await controller.stop();
  });

  it('previews accurately on dryRun without deleting, then reclaims stale items while protecting active sessions and workspaces', async () => {
    const f = populateFixtures();
    const registry = makeFakeRegistry([
      {
        cwd: wsPrimary,
        primary: true,
        trusted: true,
        activeSessionIds: [UUID_ACTIVE],
        runtimeBaseDir: qwenHome,
      },
      {
        cwd: wsSecondary,
        primary: false,
        trusted: true,
        activeSessionIds: [],
        runtimeBaseDir: qwenHome,
      },
    ]);

    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: registry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });

    const preview = await controller.runCleanup({ dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.totalErrors).toBe(0);
    const byCat = Object.fromEntries(
      preview.categories.map((c) => [c.category, c]),
    );
    expect(byCat['empty-projects']!.removed).toBe(1);
    expect(byCat['file-history']!.removed).toBe(1);
    expect(byCat['file-history']!.reclaimedBytes).toBe(100);
    expect(byCat['debug-logs']!.removed).toBe(1);
    expect(byCat['debug-logs']!.reclaimedBytes).toBe(80);
    expect(byCat['subagents']!.removed).toBe(1);
    expect(byCat['subagents']!.reclaimedBytes).toBe(60);
    expect(byCat['tool-results']!.removed).toBe(2); // 1 file + 1 empty hash dir
    expect(byCat['tool-results']!.reclaimedBytes).toBe(50);
    expect(byCat['updates']!.removed).toBe(1);
    expect(byCat['updates']!.reclaimedBytes).toBe(200);
    expect(controller.getStatus().lastRun).toBeNull();
    expect(fs.existsSync(f.emptyGhost)).toBe(true);
    expect(fs.existsSync(f.oldUpdate)).toBe(true);

    const actual = await controller.runCleanup({ dryRun: false });
    expect(actual.dryRun).toBe(false);
    expect(actual.totalErrors).toBe(0);
    expect(actual.totalReclaimedBytes).toBe(490);
    expect(controller.getStatus().lastRun?.totalReclaimedBytes).toBe(490);

    // Removed items are gone
    expect(fs.existsSync(f.emptyGhost)).toBe(false);
    expect(fs.existsSync(f.oldFh)).toBe(false);
    expect(fs.existsSync(f.oldDebug)).toBe(false);
    expect(fs.existsSync(f.oldSub)).toBe(false);
    expect(fs.existsSync(f.trFile)).toBe(false);
    expect(fs.existsSync(f.oldUpdate)).toBe(false);

    // Protected active sessions, registered workspaces, and active updates survive
    expect(fs.existsSync(f.primaryProjDir)).toBe(true);
    expect(fs.existsSync(f.activeFh)).toBe(true);
    expect(fs.existsSync(f.activeDebug)).toBe(true);
    expect(fs.existsSync(f.activeUpdate)).toBe(true);

    await controller.stop();
  });

  it('respects category filters and rejects concurrent non-dryRun runs', async () => {
    const f = populateFixtures();
    const registry = makeFakeRegistry([
      {
        cwd: wsPrimary,
        primary: true,
        trusted: true,
        activeSessionIds: [],
        runtimeBaseDir: qwenHome,
      },
    ]);

    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: registry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });

    const partial = await controller.runCleanup({
      categories: ['updates'],
    });
    expect(partial.categories).toHaveLength(1);
    expect(partial.categories[0]!.category).toBe('updates');
    expect(fs.existsSync(f.oldUpdate)).toBe(false);
    expect(fs.existsSync(daemonHousekeepingMarkerPath(wsPrimary))).toBe(false);
    // Untouched categories stay intact
    expect(fs.existsSync(f.oldFh)).toBe(true);

    const scheduled = await controller.runCleanup({
      categories: ['tool-results'],
      reason: 'scheduled',
      force: false,
    });
    expect(scheduled.categories.every((entry) => !entry.skipped)).toBe(true);
    expect(fs.existsSync(daemonHousekeepingMarkerPath(wsPrimary))).toBe(false);

    // Verify concurrent non-dryRun throws DaemonCleanupInProgressError
    const first = controller.runCleanup({ categories: ['file-history'] });
    await expect(
      controller.runCleanup({ categories: ['debug-logs'] }),
    ).rejects.toBeInstanceOf(DaemonCleanupInProgressError);
    await first;

    await controller.stop();
  });

  it('triggers early cleanup on disk pressure and honors cooldown + enabled=false', async () => {
    populateFixtures();
    const registry = makeFakeRegistry([
      {
        cwd: wsPrimary,
        primary: true,
        trusted: true,
        activeSessionIds: [],
        runtimeBaseDir: qwenHome,
      },
    ]);

    let clock = nowMs;
    const finished = vi.fn();
    let enabled = false;
    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: registry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings({ enabled }),
      startupDelayMs: 60_000,
      pressureCooldownMs: 30 * 60 * 1000,
      now: () => clock,
      onCleanupFinished: finished,
    });

    const elevatedSnapshot: DiskSpaceSnapshot = {
      enabled: true,
      level: 'critical',
      sampledAtMs: clock,
      mounts: [],
    };

    // During startup delay window -> never triggers even when enabled
    enabled = true;
    controller.notifyDiskPressure(elevatedSnapshot);
    await new Promise((r) => setTimeout(r, 20));
    expect(finished).not.toHaveBeenCalled();

    // Advance past startupDelayMs, then test disabled -> does not trigger
    clock += 60_000;
    enabled = false;
    controller.notifyDiskPressure(elevatedSnapshot);
    await new Promise((r) => setTimeout(r, 20));
    expect(finished).not.toHaveBeenCalled();

    // Enabled -> ok does not trigger
    enabled = true;
    controller.notifyDiskPressure({ ...elevatedSnapshot, level: 'ok' });
    await new Promise((r) => setTimeout(r, 20));
    expect(finished).not.toHaveBeenCalled();

    // Elevated triggers once, then respects cooldown
    controller.notifyDiskPressure(elevatedSnapshot);
    await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(1));
    expect(finished.mock.calls[0]![0].reason).toBe('pressure');

    clock += 5 * 60 * 1000;
    controller.notifyDiskPressure(elevatedSnapshot);
    await new Promise((r) => setTimeout(r, 20));
    expect(finished).toHaveBeenCalledTimes(1);

    await controller.stop();
  });

  it('reclaims stale agent worktrees only in trusted workspaces and preserves untrusted ones', async () => {
    const makeRepoWithStaleWorktree = (repoDir: string) => {
      const git = (args: string[]) =>
        execFileSync('git', args, {
          cwd: repoDir,
          stdio: 'pipe',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
          },
        });
      git(['init', '-b', 'main']);
      fs.writeFileSync(path.join(repoDir, 'README.md'), 'hi\n');
      fs.writeFileSync(path.join(repoDir, 'payload.bin'), 'z'.repeat(2048));
      git(['add', '.']);
      git(['commit', '--no-verify', '-m', 'init']);
      const wtDir = path.join(repoDir, '.qwen', 'worktrees', 'agent-deadbee');
      fs.mkdirSync(path.dirname(wtDir), { recursive: true });
      git(['worktree', 'add', '-b', 'worktree-agent-deadbee', wtDir]);
      fs.utimesSync(wtDir, oldDate, oldDate);
      return wtDir;
    };

    const trustedWt = makeRepoWithStaleWorktree(wsPrimary);
    const untrustedWt = makeRepoWithStaleWorktree(wsSecondary);

    const registry = makeFakeRegistry([
      {
        cwd: wsPrimary,
        primary: true,
        trusted: true,
        activeSessionIds: [],
        runtimeBaseDir: qwenHome,
      },
      {
        cwd: wsSecondary,
        primary: false,
        trusted: false,
        activeSessionIds: [],
        runtimeBaseDir: qwenHome,
      },
    ]);

    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: registry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });

    const preview = await controller.runCleanup({
      dryRun: true,
      categories: ['agent-worktrees'],
    });
    expect(preview.categories[0]!.removed).toBe(1);
    expect(preview.categories[0]!.reclaimedBytes).toBeGreaterThanOrEqual(2048);
    expect(preview.totalReclaimedBytes).toBe(
      preview.categories[0]!.reclaimedBytes,
    );
    expect(fs.existsSync(trustedWt)).toBe(true);
    expect(fs.existsSync(untrustedWt)).toBe(true);

    const actual = await controller.runCleanup({
      dryRun: false,
      categories: ['agent-worktrees'],
    });
    expect(actual.categories[0]!.removed).toBe(1);
    expect(actual.categories[0]!.reclaimedBytes).toBe(
      preview.categories[0]!.reclaimedBytes,
    );
    expect(fs.existsSync(trustedWt)).toBe(false);
    expect(fs.existsSync(untrustedWt)).toBe(true);

    await controller.stop();
  });

  it('fails closed to enabled=false when user settings cannot be loaded', () => {
    fs.writeFileSync(path.join(qwenHome, 'settings.json'), '{broken-json');
    const resolved = resolveDaemonCleanupSettings(wsPrimary);
    expect(resolved.enabled).toBe(false);
  });

  it('skips session-scoped sweeps when a workspace cannot enumerate its live sessions', async () => {
    // A workspace whose bridge cannot report sessions must not be swept with an
    // incomplete exclusion set: its live session's backups could be deleted.
    const fhRoot = path.join(qwenHome, 'file-history');
    const liveDir = path.join(fhRoot, UUID_ACTIVE);
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, 'snap.txt'), 'live-session-data');
    fs.utimesSync(liveDir, oldDate, oldDate);
    const debugRoot = Storage.getGlobalDebugDir();
    fs.mkdirSync(debugRoot, { recursive: true });
    const liveLog = path.join(debugRoot, `${UUID_ACTIVE}.txt`);
    fs.writeFileSync(liveLog, 'live-log');
    fs.utimesSync(liveLog, oldDate, oldDate);

    const registry = makeFakeRegistry([
      {
        cwd: wsPrimary,
        primary: true,
        trusted: true,
        activeSessionIds: [UUID_ACTIVE],
        runtimeBaseDir: qwenHome,
        snapshotThrows: true,
      },
    ]);
    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: registry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });

    const report = await controller.runCleanup({
      categories: ['file-history', 'debug-logs'],
    });
    for (const entry of report.categories) {
      expect(entry.skipped).toBe(true);
      expect(entry.skipReason).toBe('session_enumeration_unavailable');
      expect(entry.removed).toBe(0);
    }
    expect(fs.existsSync(liveDir)).toBe(true);
    expect(fs.existsSync(liveLog)).toBe(true);

    // Full forced run with skipped categories must NOT stamp the throttle marker.
    await controller.runCleanup({ force: true });
    expect(fs.existsSync(daemonHousekeepingMarkerPath(wsPrimary))).toBe(false);

    await controller.stop();
  });

  it('caps the derived interval delay at the Node 32-bit timer maximum', () => {
    fs.writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ serve: { cleanup: { intervalHours: 720 } } }),
    );
    const resolved = resolveDaemonCleanupSettings(wsPrimary);
    // 720h would be 2_592_000_000 ms, which Node clamps to a 1 ms busy loop.
    expect(resolved.intervalMs).toBe(2_147_483_647);
  });

  it('maps user serve.cleanup values and ignores untrusted workspace overrides', () => {
    // Workspace files must never alter daemon-wide retention policy.
    fs.writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        serve: { cleanup: { enabled: false, keepUpdateVersions: 5 } },
      }),
    );
    const wsSettingsDir = path.join(wsPrimary, '.qwen');
    fs.mkdirSync(wsSettingsDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsSettingsDir, 'settings.json'),
      JSON.stringify({
        serve: {
          cleanup: {
            enabled: true,
            keepUpdateVersions: 999,
            staleAgentWorktreeDays: 999,
            intervalHours: 9999,
          },
        },
      }),
    );

    const disabled = resolveDaemonCleanupSettings(wsPrimary);
    expect(disabled.enabled).toBe(false);
    expect(disabled.keepUpdateVersions).toBe(5);
    expect(disabled.intervalMs).toBe(6 * 60 * 60 * 1000);
    expect(disabled.staleAgentWorktreeMs).toBe(7 * DAY_MS);

    fs.writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        serve: {
          cleanup: {
            enabled: true,
            keepUpdateVersions: 6,
            staleAgentWorktreeDays: 14,
          },
        },
      }),
    );
    const enabled = resolveDaemonCleanupSettings(wsPrimary);
    expect(enabled.enabled).toBe(true);
    expect(enabled.keepUpdateVersions).toBe(6);
    expect(enabled.staleAgentWorktreeMs).toBe(14 * DAY_MS);
  });

  it('re-arms scheduled passes a full interval after completion, not every other tick', async () => {
    // Real timers: proper-lockfile inside runThrottledOnce schedules its own
    // timers, which frozen fake timers would stall. A 1s interval keeps the
    // per-pass fs work negligible relative to the cadence being asserted.
    const finished = vi.fn();
    const intervalMs = 1000;
    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: makeFakeRegistry([
        {
          cwd: wsPrimary,
          primary: true,
          trusted: true,
          activeSessionIds: [],
          runtimeBaseDir: qwenHome,
        },
      ]),
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings({ intervalMs }),
      startupDelayMs: 50,
      now: () => Date.now(),
      onCleanupFinished: () => finished(Date.now()),
    });

    controller.start();
    await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(2), {
      timeout: 8000,
      interval: 50,
    });

    // Re-arming from completion lands the second pass ~1 interval after the
    // first. A fixed setInterval equal to the throttle freshness window would
    // skip the tick right after the startup pass (marker age < interval) and
    // only run on the following tick, ~2 intervals after the first.
    const gap =
      (finished.mock.calls[1]![0] as number) -
      (finished.mock.calls[0]![0] as number);
    expect(gap).toBeLessThan(intervalMs * 1.6);

    await controller.stop();
  });

  it('does not stamp the throttle marker when a scheduled pass skips categories', async () => {
    const registry = makeFakeRegistry([
      {
        cwd: wsPrimary,
        primary: true,
        trusted: true,
        activeSessionIds: [UUID_ACTIVE],
        runtimeBaseDir: qwenHome,
        snapshotThrows: true,
      },
    ]);
    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: registry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });

    const report = await controller.runCleanup({
      reason: 'scheduled',
      force: false,
    });
    expect(
      report.categories.some(
        (e) => e.skipReason === 'session_enumeration_unavailable',
      ),
    ).toBe(true);
    expect(fs.existsSync(daemonHousekeepingMarkerPath(wsPrimary))).toBe(false);

    await controller.stop();
  });

  it('reclaims fixed-stem pseudo session debug logs alongside UUID logs', async () => {
    const debugRoot = Storage.getGlobalDebugDir();
    fs.mkdirSync(debugRoot, { recursive: true });
    const stems = [
      UUID_OLD,
      'transcript-replay',
      'workspace-mcp-discovery',
      'daemon-transcript-replay',
      'mcp-reconnect',
    ];
    for (const stem of stems) {
      const file = path.join(debugRoot, `${stem}.txt`);
      fs.writeFileSync(file, 'd'.repeat(10));
      fs.utimesSync(file, oldDate, oldDate);
    }
    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: makeFakeRegistry([
        {
          cwd: wsPrimary,
          primary: true,
          trusted: true,
          activeSessionIds: [],
          runtimeBaseDir: qwenHome,
        },
      ]),
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });

    const report = await controller.runCleanup({ categories: ['debug-logs'] });
    expect(report.categories[0]!.removed).toBe(5);
    for (const stem of stems) {
      expect(fs.existsSync(path.join(debugRoot, `${stem}.txt`))).toBe(false);
    }

    await controller.stop();
  });

  it('sweeps debug logs and tool results across distinct workspace runtime bases', async () => {
    const baseB = path.join(rootDir, 'runtime-b');
    const debugA = Storage.getGlobalDebugDir();
    fs.mkdirSync(debugA, { recursive: true });
    const fileA = path.join(debugA, `${UUID_OLD}.txt`);
    fs.writeFileSync(fileA, 'a'.repeat(10));
    fs.utimesSync(fileA, oldDate, oldDate);

    const debugB = Storage.runWithResolvedRuntimeBaseDir(baseB, () =>
      Storage.getGlobalDebugDir(),
    );
    fs.mkdirSync(debugB, { recursive: true });
    const fileB = path.join(debugB, `${UUID_OLD}.txt`);
    fs.writeFileSync(fileB, 'b'.repeat(10));
    fs.utimesSync(fileB, oldDate, oldDate);

    const tempB = Storage.runWithResolvedRuntimeBaseDir(baseB, () =>
      Storage.getGlobalTempDir(),
    );
    const hashDirB = path.join(
      tempB,
      createHash('sha256').update('wsB').digest('hex'),
    );
    const trDirB = path.join(hashDirB, 'tool-results');
    fs.mkdirSync(trDirB, { recursive: true });
    const trFileB = path.join(trDirB, 'out.txt');
    fs.writeFileSync(trFileB, 't'.repeat(10));
    fs.utimesSync(trFileB, oldDate, oldDate);
    fs.utimesSync(trDirB, oldDate, oldDate);
    fs.utimesSync(hashDirB, oldDate, oldDate);

    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: makeFakeRegistry([
        {
          cwd: wsPrimary,
          primary: true,
          trusted: true,
          activeSessionIds: [],
          runtimeBaseDir: qwenHome,
        },
        {
          cwd: wsSecondary,
          primary: false,
          trusted: true,
          activeSessionIds: [],
          runtimeBaseDir: baseB,
        },
      ]),
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });

    const report = await controller.runCleanup({
      categories: ['debug-logs', 'tool-results'],
    });
    const byCat = Object.fromEntries(
      report.categories.map((c) => [c.category, c]),
    );
    expect(byCat['debug-logs']!.removed).toBe(2);
    expect(byCat['tool-results']!.removed).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(fileA)).toBe(false);
    expect(fs.existsSync(fileB)).toBe(false);
    expect(fs.existsSync(trFileB)).toBe(false);

    await controller.stop();
  });

  it('stamps the throttle marker on a completed scheduled pass and throttles the next tick', async () => {
    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: makeFakeRegistry([
        {
          cwd: wsPrimary,
          primary: true,
          trusted: true,
          activeSessionIds: [],
          runtimeBaseDir: qwenHome,
        },
      ]),
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });

    const marker = daemonHousekeepingMarkerPath(wsPrimary);
    expect(fs.existsSync(marker)).toBe(false);

    const first = await controller.runCleanup({
      reason: 'scheduled',
      force: false,
    });
    expect(first.categories.every((e) => e.skipped !== true)).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);

    const second = await controller.runCleanup({
      reason: 'scheduled',
      force: false,
    });
    expect(
      second.categories.every(
        (e) => e.skipped === true && e.skipReason === 'throttled_fresh',
      ),
    ).toBe(true);

    await controller.stop();
  });

  it('keys the throttle marker per daemon so a second daemon sharing ~/.qwen is not starved', async () => {
    const wsOther = path.join(rootDir, 'ws-other');
    fs.mkdirSync(wsOther, { recursive: true });
    const makeController = (primaryWorkspace: string) =>
      createDaemonHousekeepingController({
        primaryWorkspace,
        workspaceRegistry: makeFakeRegistry([
          {
            cwd: primaryWorkspace,
            primary: true,
            trusted: true,
            activeSessionIds: [],
            runtimeBaseDir: qwenHome,
          },
        ]),
        isPrimaryWorkspaceTrusted: () => true,
        readSettings: () => defaultSettings(),
        now: () => nowMs,
      });

    const a = makeController(wsPrimary);
    const b = makeController(wsOther);

    const ra = await a.runCleanup({ reason: 'scheduled', force: false });
    expect(ra.categories.every((e) => e.skipped !== true)).toBe(true);

    // A machine-global marker would leave B permanently throttled_fresh right
    // after A stamped; a per-daemon marker lets B run its own scheduled pass.
    const rb = await b.runCleanup({ reason: 'scheduled', force: false });
    expect(rb.categories.every((e) => e.skipped !== true)).toBe(true);
    expect(daemonHousekeepingMarkerPath(wsPrimary)).not.toBe(
      daemonHousekeepingMarkerPath(wsOther),
    );

    await a.stop();
    await b.stop();
  });

  it.each(['draining', 'transitioning', 'blocked'] as const)(
    'skips session-scoped sweeps when any workspace entry is %s (R3-1)',
    async (state) => {
      populateFixtures();
      const registry = {
        list: () => [],
        listAll: () => [],
        listAllEntries: () => [
          { workspaceId: 'b', workspaceCwd: wsSecondary, state },
        ],
      } as unknown as WorkspaceRegistry;
      const controller = createDaemonHousekeepingController({
        primaryWorkspace: wsPrimary,
        workspaceRegistry: registry,
        isPrimaryWorkspaceTrusted: () => true,
        readSettings: () => defaultSettings(),
        now: () => nowMs,
      });

      const report = await controller.runCleanup({
        reason: 'scheduled',
        force: false,
      });
      for (const category of ['file-history', 'debug-logs', 'subagents']) {
        expect(
          report.categories.find((c) => c.category === category),
        ).toMatchObject({
          skipped: true,
          skipReason: 'session_enumeration_unavailable',
        });
      }
      expect(
        fs.existsSync(path.join(qwenHome, 'file-history', UUID_ACTIVE)),
      ).toBe(true);
      expect(fs.existsSync(daemonHousekeepingMarkerPath(wsPrimary))).toBe(
        false,
      );

      await controller.stop();
    },
  );

  it('warns once when session enumeration is blocked and after each recovery', async () => {
    const registry = makeFakeRegistry([
      {
        cwd: wsSecondary,
        primary: false,
        trusted: false,
        activeSessionIds: [],
        runtimeBaseDir: qwenHome,
      },
    ]);
    const runtime = registry.list()[0]!;
    let state: 'active' | 'blocked' = 'blocked';
    const changingRegistry = {
      ...registry,
      listAll: () => (state === 'active' ? [runtime] : []),
      listAllEntries: () => [
        {
          workspaceId: 'changing',
          workspaceCwd: wsSecondary,
          state,
        },
      ],
    } as unknown as WorkspaceRegistry;
    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: changingRegistry,
      isPrimaryWorkspaceTrusted: () => true,
    });

    const warnings = () =>
      warningSpy.warn.mock.calls.filter(([message]) =>
        String(message).includes('session_enumeration_unavailable'),
      );
    for (let pass = 0; pass < 2; pass++) {
      await controller.runCleanup({ dryRun: true });
    }
    expect(warnings()).toHaveLength(1);

    state = 'active';
    await controller.runCleanup({ dryRun: true });
    state = 'blocked';
    await controller.runCleanup({ dryRun: true });
    expect(warnings()).toHaveLength(2);
    await controller.stop();
  });

  it('does not stamp the marker when the projects root cannot be enumerated (R3-7)', async () => {
    const projectsDir = Storage.getProjectsDir();
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.writeFileSync(projectsDir, 'not-a-directory');
    const controller = createDaemonHousekeepingController({
      primaryWorkspace: wsPrimary,
      workspaceRegistry: makeFakeRegistry([
        {
          cwd: wsPrimary,
          primary: true,
          trusted: true,
          activeSessionIds: [],
          runtimeBaseDir: qwenHome,
        },
      ]),
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });

    const report = await controller.runCleanup({
      reason: 'scheduled',
      force: false,
    });
    expect(
      report.categories.find((c) => c.category === 'empty-projects'),
    ).toMatchObject({
      skipped: true,
      skipReason: 'enumeration_incomplete',
    });
    expect(fs.existsSync(daemonHousekeepingMarkerPath(wsPrimary))).toBe(false);

    await controller.stop();
  });
});
