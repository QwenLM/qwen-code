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
import { getSubagentsRootDir } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DISK_PRESSURE_THRESHOLDS } from './daemon-disk-pressure.js';
import {
  createDaemonHousekeepingController,
  DaemonCleanupInProgressError,
  resolveDaemonCleanupSettings,
  type ResolvedDaemonCleanupSettings,
} from './daemon-housekeeping.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';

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

  const defaultSettings = (
    overrides: Partial<ResolvedDaemonCleanupSettings> = {},
  ): ResolvedDaemonCleanupSettings => ({
    enabled: true,
    intervalMs: 6 * 60 * 60 * 1000,
    cleanupPeriodDays: 30,
    keepUpdateVersions: 1,
    staleAgentWorktreeMs: 7 * DAY_MS,
    diskPressure: DEFAULT_DISK_PRESSURE_THRESHOLDS,
    ...overrides,
  });

  beforeEach(() => {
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
    // Untouched categories stay intact
    expect(fs.existsSync(f.oldFh)).toBe(true);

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

    const elevatedSnapshot = {
      level: 'hard' as const,
      source: 'space' as const,
      sampledAt: new Date(clock).toISOString(),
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

    // Enabled -> normal does not trigger
    enabled = true;
    controller.notifyDiskPressure({ ...elevatedSnapshot, level: 'normal' });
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
    expect(fs.existsSync(path.join(qwenHome, '.daemon-housekeeping'))).toBe(
      false,
    );

    await controller.stop();
  });
});
