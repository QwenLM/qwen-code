/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonCleanupController,
  DAEMON_CLEANUP_CATEGORIES,
  daemonCleanupMarkerPath,
  DaemonCleanupInProgressError,
  type DaemonCleanupReport,
  type ResolvedDaemonCleanupSettings,
} from './daemon-cleanup.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import { arePermissionBitsEnforced } from '@qwen-code/serve/support/test-utils/permission-bits.js';

const worktreeSweep = vi.hoisted(() => ({ impl: vi.fn() }));
vi.mock(
  '@qwen-code/qwen-code-core/services/worktreeCleanup.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktreeCleanup.js')
      >();
    return {
      ...actual,
      cleanupStaleAgentWorktreesWithStats: (...args: unknown[]) =>
        worktreeSweep.impl(...args),
    };
  },
);

const HOUR_MS = 60 * 60 * 1000;

function settings(
  overrides: Partial<ResolvedDaemonCleanupSettings> = {},
): ResolvedDaemonCleanupSettings {
  return {
    enabled: true,
    intervalMs: 6 * HOUR_MS,
    keepUpdateVersions: 2,
    staleAgentWorktreeMs: 7 * 24 * HOUR_MS,
    ...overrides,
  };
}

describe('createDaemonCleanupController', () => {
  let rootDir: string;
  let qwenHome: string;
  let workspace: string;
  let secondary: string;
  const nowMs = Date.parse('2026-12-13T12:00:00.000Z');

  function registry(entries: Array<{ cwd: string; trusted?: boolean }>) {
    const runtimes = entries.map((entry, index) => ({
      workspaceCwd: entry.cwd,
      primary: index === 0,
      trusted: entry.trusted !== false,
      sessionRuntimeBaseDir: qwenHome,
      bridge: { getDaemonStatusSnapshot: () => ({ sessions: [] }) },
    }));
    return {
      list: () => runtimes,
      listAll: () => runtimes,
      listAllEntries: () =>
        runtimes.map((runtime, index) => ({
          workspaceId: `w${index}`,
          workspaceCwd: runtime.workspaceCwd,
          state: 'active' as const,
        })),
    } as unknown as WorkspaceRegistry;
  }

  function makeController(
    overrides: {
      readSettings?: () => ResolvedDaemonCleanupSettings;
      startupDelayMs?: number;
      registry?: WorkspaceRegistry;
      onCleanupFinished?: (report: DaemonCleanupReport) => void;
      daemonLog?: {
        info: (message: string) => void;
        warn: (message: string) => void;
      };
    } = {},
  ) {
    return createDaemonCleanupController({
      primaryWorkspace: workspace,
      workspaceRegistry: overrides.registry ?? registry([{ cwd: workspace }]),
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: overrides.readSettings ?? (() => settings()),
      startupDelayMs: overrides.startupDelayMs ?? 60 * 1000,
      onCleanupFinished: overrides.onCleanupFinished,
      daemonLog: overrides.daemonLog as never,
    });
  }

  function seedOldToolResult(): string {
    const file = path.join(
      Storage.getGlobalTempDir(),
      'project-hash',
      'tool-results',
      'old-result.txt',
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x'.repeat(128));
    const old = new Date(nowMs - 5 * 24 * HOUR_MS);
    fs.utimesSync(file, old, old);
    fs.utimesSync(path.dirname(file), old, old);
    return file;
  }

  function seedUpdates(): { versions: string; old: string; active: string } {
    const launcher = path.join(qwenHome, 'updates/npm', '574c8526593fb595');
    const versions = path.join(launcher, 'versions');
    for (const version of ['0.29.9', '0.29.8', '0.29.7', '0.29.6']) {
      const dir = path.join(versions, version);
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'bundle.js'), 'payload');
      const old = new Date(nowMs - 10 * 24 * HOUR_MS);
      fs.utimesSync(dir, old, old);
    }
    fs.writeFileSync(
      path.join(launcher, 'active.json'),
      JSON.stringify({ version: '0.29.7' }),
    );
    return {
      versions,
      old: path.join(versions, '0.29.6'),
      active: path.join(versions, '0.29.7'),
    };
  }

  beforeEach(() => {
    rootDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'qwen-daemon-cleanup-'),
    );
    qwenHome = path.join(rootDir, 'qwen-home');
    workspace = path.join(rootDir, 'workspace');
    secondary = path.join(rootDir, 'secondary');
    for (const dir of [qwenHome, workspace, secondary]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv(
      'QWEN_CODE_MANAGED_NPM_ROOT',
      path.join(qwenHome, 'updates/npm'),
    );
    vi.stubEnv('QWEN_CODE_MANAGED_NPM_PIN', '');
    Storage.setRuntimeBaseDir(qwenHome);
    worktreeSweep.impl.mockReset();
    worktreeSweep.impl.mockResolvedValue({ removed: 0, reclaimedBytes: 0 });
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('owns only the categories the housekeeping engine does not sweep', () => {
    expect([...DAEMON_CLEANUP_CATEGORIES]).toEqual([
      'tool-results',
      'updates',
      'agent-worktrees',
    ]);
  });

  it('dry-run reports every category and deletes nothing', async () => {
    const toolResult = seedOldToolResult();
    const { old } = seedUpdates();
    const controller = makeController();
    const report = await controller.runCleanup({ dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.categories.map((entry) => entry.category)).toEqual([
      ...DAEMON_CLEANUP_CATEGORIES,
    ]);
    expect(fs.existsSync(toolResult)).toBe(true);
    expect(fs.existsSync(old)).toBe(true);
    expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(false);
    await controller.stop();
  });

  it('reclaims old tool results and the oldest update while keeping the active version', async () => {
    const toolResult = seedOldToolResult();
    const { old, active } = seedUpdates();
    const controller = makeController();
    const report = await controller.runCleanup({ reason: 'manual' });
    expect(report.totalErrors).toBe(0);
    expect(fs.existsSync(toolResult)).toBe(false);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(active)).toBe(true);
    expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(true);
    await controller.stop();
  });

  it('passes every registered workspace root to the worktree sweep and skips untrusted ones', async () => {
    const controller = makeController({
      registry: registry([
        { cwd: workspace },
        { cwd: secondary, trusted: false },
      ]),
    });
    await controller.runCleanup({ categories: ['agent-worktrees'] });
    expect(worktreeSweep.impl).toHaveBeenCalledTimes(1);
    const [cwd, options] = worktreeSweep.impl.mock.calls[0] as [
      string,
      { protectedWorkspaceCwds: string[]; dryRun: boolean },
    ];
    expect(cwd).toBe(workspace);
    expect(options.protectedWorkspaceCwds).toEqual(
      expect.arrayContaining([workspace, secondary]),
    );
    await controller.stop();
  });

  it('throttles a second scheduled pass and stamps the marker only for a full clean pass', async () => {
    const finished: DaemonCleanupReport[] = [];
    const controller = makeController({
      onCleanupFinished: (report) => finished.push(report),
    });
    const first = await controller.runCleanup({ reason: 'scheduled' });
    expect(first.categories.every((entry) => !entry.skipped)).toBe(true);
    const marker = daemonCleanupMarkerPath(workspace);
    expect(fs.existsSync(marker)).toBe(true);
    const second = await controller.runCleanup({ reason: 'scheduled' });
    expect(second.categories.every((entry) => entry.skipped)).toBe(true);
    expect(second.categories[0]?.skipReason).toBe('throttled_fresh');
    // A throttled pass did no work: it must not overwrite lastRun or notify
    // completion as if a sweep had run.
    expect(finished).toHaveLength(1);
    expect(controller.getStatus().lastRun?.finishedAt).toBe(first.finishedAt);
    await controller.stop();
  });

  it('withholds the marker when a category fails, so the next tick retries', async () => {
    worktreeSweep.impl.mockRejectedValue(new Error('sweep exploded'));
    const controller = makeController();
    const report = await controller.runCleanup({ reason: 'scheduled' });
    expect(
      report.categories.find((entry) => entry.category === 'agent-worktrees'),
    ).toMatchObject({
      errors: 1,
      skipped: true,
      skipReason: 'enumeration_incomplete',
    });
    expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(false);

    worktreeSweep.impl.mockResolvedValue({ removed: 0, reclaimedBytes: 0 });
    const retry = await controller.runCleanup({ reason: 'scheduled' });
    expect(retry.categories.every((entry) => !entry.skipped)).toBe(true);
    expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(true);
    await controller.stop();
  });

  it('rejects a concurrent mutating pass but still allows dry-run previews', async () => {
    const controller = makeController();
    let releaseSweep!: () => void;
    worktreeSweep.impl.mockImplementation(
      (_cwd: unknown, options: { dryRun?: boolean }) =>
        options?.dryRun
          ? Promise.resolve({ removed: 0, reclaimedBytes: 0 })
          : new Promise((resolve) => {
              releaseSweep = () => resolve({ removed: 0, reclaimedBytes: 0 });
            }),
    );
    const inFlight = controller.runCleanup({ reason: 'manual' });
    await vi.waitFor(() => expect(worktreeSweep.impl).toHaveBeenCalled());
    await expect(controller.runCleanup({ reason: 'manual' })).rejects.toThrow(
      DaemonCleanupInProgressError,
    );
    const preview = await controller.runCleanup({ dryRun: true });
    expect(preview.dryRun).toBe(true);
    releaseSweep();
    await inFlight;
    await controller.stop();
  });

  it('skips destructive work once stopped', async () => {
    const toolResult = seedOldToolResult();
    const controller = makeController();
    await controller.stop();
    const report = await controller.runCleanup({ reason: 'manual' });
    expect(report.categories.every((entry) => entry.skipped)).toBe(true);
    expect(report.categories[0]?.skipReason).toBe('daemon_stopping');
    expect(fs.existsSync(toolResult)).toBe(true);
  });

  it('does not run scheduled passes when settings disable cleanup', async () => {
    vi.useFakeTimers();
    try {
      const controller = makeController({
        readSettings: () => settings({ enabled: false, intervalMs: 50 }),
        startupDelayMs: 10,
      });
      controller.start();
      await vi.advanceTimersByTimeAsync(200);
      expect(worktreeSweep.impl).not.toHaveBeenCalled();
      expect(controller.getStatus().enabled).toBe(false);
      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-arms a full interval after completion instead of spinning a retry loop', async () => {
    const intervalMs = 120;
    let settingsReads = 0;
    const finishedAt: number[] = [];
    const controller = makeController({
      readSettings: () => {
        settingsReads++;
        return settings({ intervalMs });
      },
      startupDelayMs: 5,
      onCleanupFinished: (report) => {
        if (report.reason === 'scheduled') finishedAt.push(Date.now());
      },
    });
    controller.start();
    await vi.waitFor(
      () => expect(finishedAt.length).toBeGreaterThanOrEqual(3),
      { timeout: 5_000, interval: 10 },
    );
    await controller.stop();

    const gap = finishedAt[1]! - finishedAt[0]!;
    // An upper bound alone would also accept a 1 ms busy retry loop that only
    // lands a finished pass once the marker freshness window expires.
    expect(gap).toBeGreaterThanOrEqual(intervalMs * 0.9);
    expect(gap).toBeLessThan(intervalMs * 1.6);
    // A busy loop would read settings on every retry; the shipped shape reads
    // them a small constant number of times per pass.
    expect(settingsReads).toBeLessThanOrEqual(finishedAt.length * 4);
  });

  it('runs a forced pass on disk pressure and honours the cooldown', async () => {
    const pressure: DiskSpaceSnapshot = {
      enabled: true,
      level: 'critical',
    } as DiskSpaceSnapshot;
    let clock = nowMs;
    const controller = createDaemonCleanupController({
      primaryWorkspace: workspace,
      workspaceRegistry: registry([{ cwd: workspace }]),
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => settings(),
      startupDelayMs: 0,
      pressureCooldownMs: 60_000,
      now: () => clock,
    });
    controller.notifyDiskPressure(pressure);
    await vi.waitFor(() => expect(worktreeSweep.impl).toHaveBeenCalledTimes(1));
    expect(controller.getStatus().lastRun?.reason).toBe('pressure');
    clock += 1_000;
    controller.notifyDiskPressure(pressure);
    // Yield past the background pass's own awaits: a single microtask would
    // let a deleted cooldown pass this assertion before its sweep landed.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(worktreeSweep.impl).toHaveBeenCalledTimes(1);
    clock += 120_000;
    controller.notifyDiskPressure(pressure);
    await vi.waitFor(() => expect(worktreeSweep.impl).toHaveBeenCalledTimes(2));
    await controller.stop();
  });

  it('passes the configured staleness cutoff and byte measurement to the sweep', async () => {
    const controller = makeController({
      readSettings: () => settings({ staleAgentWorktreeMs: 3 * 24 * HOUR_MS }),
    });
    await controller.runCleanup({ categories: ['agent-worktrees'] });
    const [, options] = worktreeSweep.impl.mock.calls[0] as [
      string,
      { cutoffMs: number; measureBytes: boolean },
    ];
    expect(options.cutoffMs).toBe(3 * 24 * HOUR_MS);
    expect(options.measureBytes).toBe(true);
    await controller.stop();
  });

  it('protects registered-but-not-active entries the runtime list omits', async () => {
    const registeredOnly = path.join(rootDir, 'registered-only');
    const base = registry([{ cwd: workspace }]);
    const controller = makeController({
      registry: {
        list: () => base.list(),
        listAll: () => base.listAll(),
        listAllEntries: () => [
          {
            workspaceId: 'w0',
            workspaceCwd: workspace,
            state: 'active',
          },
          {
            workspaceId: 'w1',
            workspaceCwd: registeredOnly,
            state: 'blocked',
          },
        ],
      } as unknown as WorkspaceRegistry,
    });
    await controller.runCleanup({ categories: ['agent-worktrees'] });
    const [, options] = worktreeSweep.impl.mock.calls[0] as [
      string,
      { protectedWorkspaceCwds: string[] },
    ];
    expect(options.protectedWorkspaceCwds).toContain(registeredOnly);
    await controller.stop();
  });

  it('stamps a per-workspace marker, not one constant filename', async () => {
    const primaryMarker = daemonCleanupMarkerPath(workspace);
    const secondaryMarker = daemonCleanupMarkerPath(secondary);
    expect(primaryMarker).not.toBe(secondaryMarker);
    const controller = makeController();
    await controller.runCleanup({ reason: 'scheduled' });
    expect(fs.existsSync(primaryMarker)).toBe(true);
    expect(fs.existsSync(secondaryMarker)).toBe(false);
    await controller.stop();
  });

  it('sweeps every distinct runtime base, not just the first', async () => {
    const otherBase = path.join(rootDir, 'other-base');
    fs.mkdirSync(otherBase, { recursive: true });
    const seedIn = (base: string): string => {
      const tempDir = Storage.runWithResolvedRuntimeBaseDir(base, () =>
        Storage.getGlobalTempDir(),
      );
      const file = path.join(tempDir, 'proj', 'tool-results', 'old.txt');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x'.repeat(128));
      const old = new Date(nowMs - 5 * 24 * HOUR_MS);
      fs.utimesSync(file, old, old);
      fs.utimesSync(path.dirname(file), old, old);
      return file;
    };
    const primaryFile = seedIn(qwenHome);
    const otherFile = seedIn(otherBase);
    const runtimes = [
      {
        workspaceCwd: workspace,
        primary: true,
        trusted: true,
        sessionRuntimeBaseDir: qwenHome,
        bridge: { getDaemonStatusSnapshot: () => ({ sessions: [] }) },
      },
      {
        workspaceCwd: secondary,
        primary: false,
        trusted: true,
        sessionRuntimeBaseDir: otherBase,
        bridge: { getDaemonStatusSnapshot: () => ({ sessions: [] }) },
      },
    ];
    const controller = makeController({
      registry: {
        list: () => runtimes,
        listAll: () => runtimes,
      } as unknown as WorkspaceRegistry,
    });
    const report = await controller.runCleanup({
      categories: ['tool-results'],
      reason: 'manual',
    });
    expect(report.totalErrors).toBe(0);
    expect(fs.existsSync(primaryFile)).toBe(false);
    expect(fs.existsSync(otherFile)).toBe(false);
    await controller.stop();
  });

  it('reports the updates category skipped when its prune is incomplete', async () => {
    const { versions } = seedUpdates();
    const leases = path.join(path.dirname(versions), 'leases');
    fs.mkdirSync(leases, { recursive: true });
    // An unparseable lease proves nothing about its owner, so the pruner keeps
    // the launcher's versions and reports incomplete. That must surface as a
    // skipped category and withhold the marker, exactly like the other two.
    fs.writeFileSync(path.join(leases, `${process.pid}.json`), '{not json');
    const controller = makeController();
    const report = await controller.runCleanup({ reason: 'scheduled' });
    expect(
      report.categories.find((entry) => entry.category === 'updates'),
    ).toMatchObject({
      skipped: true,
      skipReason: 'managed_updates_unreadable',
    });
    expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(false);
    await controller.stop();
  });

  it('routes the pruner diagnostic to the daemon log, not only the debug logger', async () => {
    // The pruner's own debugLogger is a no-op without an active session, which
    // is exactly this context. Without the injected sink the operator sees a
    // permanently skipped updates category with no way to find the cause.
    const { versions } = seedUpdates();
    const leases = path.join(path.dirname(versions), 'leases');
    fs.mkdirSync(leases, { recursive: true });
    const leasePath = path.join(leases, `${process.pid}.json`);
    fs.writeFileSync(leasePath, '{not json');
    const warnings: string[] = [];
    const controller = makeController({
      daemonLog: { info: () => {}, warn: (message) => warnings.push(message) },
    });
    const report = await controller.runCleanup({ reason: 'scheduled' });
    expect(
      report.categories.find((entry) => entry.category === 'updates'),
    ).toMatchObject({ skipped: true });
    const named = warnings.filter((line) => line.includes(leasePath));
    expect(named.length).toBeGreaterThan(0);
    expect(named.join('\n')).toContain('unparseable record');
    await controller.stop();
  });

  it('does not re-read settings on every pressure event while disabled', async () => {
    let reads = 0;
    let clock = nowMs;
    const controller = createDaemonCleanupController({
      primaryWorkspace: workspace,
      workspaceRegistry: registry([{ cwd: workspace }]),
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => {
        reads++;
        return settings({ enabled: false });
      },
      startupDelayMs: 0,
      pressureCooldownMs: 60_000,
      now: () => clock,
    });
    const pressure = {
      enabled: true,
      level: 'critical',
    } as DiskSpaceSnapshot;
    controller.notifyDiskPressure(pressure);
    const afterFirst = reads;
    expect(afterFirst).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) {
      clock += 1_000;
      controller.notifyDiskPressure(pressure);
    }
    // The cooldown must throttle the attempt itself, not only the enabled
    // path: a disabled daemon under disk pressure must not re-parse settings
    // on every event.
    expect(reads).toBe(afterFirst);
    await controller.stop();
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'withholds the marker when a tool-results subtree reports errors',
    async () => {
      // `completed` is root-scoped: an unreadable project directory surfaces
      // only as `errors`, which must still fail the pass.
      const project = path.join(Storage.getGlobalTempDir(), 'unreadable-proj');
      fs.mkdirSync(path.join(project, 'tool-results'), { recursive: true });
      fs.chmodSync(project, 0o000);
      const controller = makeController();
      try {
        const report = await controller.runCleanup({ reason: 'scheduled' });
        expect(
          report.categories.find((entry) => entry.category === 'tool-results'),
        ).toMatchObject({
          skipped: true,
          skipReason: 'enumeration_incomplete',
        });
        expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(false);
      } finally {
        fs.chmodSync(project, 0o700);
      }
      const recovered = await controller.runCleanup({ reason: 'scheduled' });
      expect(recovered.categories.every((entry) => !entry.skipped)).toBe(true);
      expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(true);
      await controller.stop();
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'withholds the marker when deletions fail even though enumeration completed',
    async () => {
      // Readable but unwritable subtree: readdir succeeds (so `completed`
      // stays absent) while every unlink fails. Only the errors gate catches
      // this shape.
      const project = path.join(Storage.getGlobalTempDir(), 'unwritable-proj');
      const results = path.join(project, 'tool-results');
      fs.mkdirSync(results, { recursive: true });
      const stale = path.join(results, 'call_1.txt');
      fs.writeFileSync(stale, 'x'.repeat(64));
      const old = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
      fs.utimesSync(stale, old, old);
      fs.utimesSync(results, old, old);
      fs.utimesSync(project, old, old);
      fs.chmodSync(results, 0o500);
      const controller = makeController();
      try {
        const report = await controller.runCleanup({ reason: 'scheduled' });
        const entry = report.categories.find(
          (item) => item.category === 'tool-results',
        );
        expect(entry?.errors).toBeGreaterThan(0);
        expect(entry).toMatchObject({
          skipped: true,
          skipReason: 'enumeration_incomplete',
        });
        expect(fs.existsSync(stale)).toBe(true);
        expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(false);
      } finally {
        fs.chmodSync(results, 0o700);
      }
      await controller.stop();
    },
  );
});
