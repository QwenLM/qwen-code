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
  createDaemonHousekeepingController,
  daemonHousekeepingMarkerPath,
} from './daemon-housekeeping.js';
import { defaultSettings } from './daemon-housekeeping.test-helpers.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

const worktreeSweep = vi.hoisted(() => ({
  impl: vi.fn(),
}));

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

describe('daemon housekeeping failed-category marker withholding', () => {
  let rootDir: string;
  let qwenHome: string;
  let primaryWorkspace: string;
  let controller: ReturnType<typeof createDaemonHousekeepingController>;
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');

  beforeEach(() => {
    // Prune removes the realpath-resolved directory, so the fixture root must
    // already be canonical: on macOS os.tmpdir() reaches /var/folders through
    // the /var -> /private/var symlink and the injected failure would miss.
    rootDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'qwen-daemon-catfail-'),
    );
    qwenHome = path.join(rootDir, 'qwen-home');
    primaryWorkspace = path.join(rootDir, 'workspace');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(primaryWorkspace, { recursive: true });
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv(
      'QWEN_CODE_MANAGED_NPM_ROOT',
      path.join(qwenHome, 'updates/npm'),
    );
    vi.stubEnv('QWEN_CODE_MANAGED_NPM_PIN', '');
    Storage.setRuntimeBaseDir(qwenHome);
    worktreeSweep.impl.mockReset();
    worktreeSweep.impl.mockResolvedValue({ removed: 0, reclaimedBytes: 0 });
    const runtime = {
      workspaceCwd: primaryWorkspace,
      primary: true,
      trusted: true,
      sessionRuntimeBaseDir: qwenHome,
      bridge: {
        getDaemonStatusSnapshot: () => ({ sessions: [] }),
      },
    };
    controller = createDaemonHousekeepingController({
      primaryWorkspace,
      workspaceRegistry: {
        list: () => [runtime],
        listAll: () => [runtime],
      } as unknown as WorkspaceRegistry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });
  });

  afterEach(async () => {
    await controller.stop();
    Storage.setRuntimeBaseDir(null);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function seedPrunableUpdate(): { versionsDir: string; target: string } {
    const launcherRoot = path.join(qwenHome, 'updates/npm', '574c8526593fb595');
    const versionsDir = path.join(launcherRoot, 'versions');
    // Newest-2 retention keeps 0.29.9/0.29.8 and active.json keeps 0.29.4, so
    // 0.29.0 is prunable on age alone.
    const dirs = ['0.29.9', '0.29.8', '0.29.4', '0.29.0'].map((version) =>
      path.join(versionsDir, version),
    );
    const target = path.join(versionsDir, '0.29.0');
    for (const dir of dirs) {
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'bundle.js'), 'payload');
    }
    fs.writeFileSync(
      path.join(launcherRoot, 'active.json'),
      JSON.stringify({ version: '0.29.4' }),
    );
    const old = new Date(nowMs - 10 * 24 * 60 * 60 * 1000);
    for (const dir of dirs) fs.utimesSync(dir, old, old);
    return { versionsDir, target };
  }

  it('stamps the marker on a clean full scheduled pass (positive control)', async () => {
    const report = await controller.runCleanup({ reason: 'scheduled' });
    expect(report.categories).toHaveLength(7);
    expect(report.categories.every((entry) => !entry.skipped)).toBe(true);
    expect(fs.existsSync(daemonHousekeepingMarkerPath(primaryWorkspace))).toBe(
      true,
    );
  });

  it('reports a throwing worktree sweep as enumeration_incomplete and withholds the marker', async () => {
    worktreeSweep.impl.mockRejectedValue(new Error('worktree sweep exploded'));

    const report = await controller.runCleanup({ reason: 'scheduled' });
    const worktrees = report.categories.find(
      (entry) => entry.category === 'agent-worktrees',
    );
    expect(worktrees).toMatchObject({
      errors: 1,
      skipped: true,
      skipReason: 'enumeration_incomplete',
    });
    expect(worktreeSweep.impl).toHaveBeenCalled();
    expect(fs.existsSync(daemonHousekeepingMarkerPath(primaryWorkspace))).toBe(
      false,
    );

    // Recovery: once the sweep succeeds again the pass completes and stamps.
    worktreeSweep.impl.mockResolvedValue({ removed: 0, reclaimedBytes: 0 });
    const recovered = await controller.runCleanup({ reason: 'scheduled' });
    expect(
      recovered.categories.find((entry) => entry.category === 'agent-worktrees')
        ?.skipped,
    ).toBeUndefined();
    expect(fs.existsSync(daemonHousekeepingMarkerPath(primaryWorkspace))).toBe(
      true,
    );
  });

  it('reports an updates removal failure as skipped and withholds the marker', async () => {
    const { target } = seedPrunableUpdate();
    const actualRm = fs.promises.rm.bind(fs.promises);
    const rmSpy = vi
      .spyOn(fs.promises, 'rm')
      .mockImplementation(
        async (...args: Parameters<typeof fs.promises.rm>) => {
          if (String(args[0]) === target) {
            throw Object.assign(new Error('EACCES: permission denied'), {
              code: 'EACCES',
            });
          }
          return actualRm(...args);
        },
      );

    const report = await controller.runCleanup({ reason: 'scheduled' });
    const updates = report.categories.find(
      (entry) => entry.category === 'updates',
    );
    expect(rmSpy).toHaveBeenCalled();
    expect(updates).toMatchObject({
      removed: 0,
      errors: 1,
      skipped: true,
      skipReason: 'managed_updates_removal_failed',
    });
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.existsSync(daemonHousekeepingMarkerPath(primaryWorkspace))).toBe(
      false,
    );

    // Recovery: with removal working again the retry reclaims and stamps.
    rmSpy.mockRestore();
    const recovered = await controller.runCleanup({ reason: 'scheduled' });
    expect(
      recovered.categories.find((entry) => entry.category === 'updates'),
    ).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(daemonHousekeepingMarkerPath(primaryWorkspace))).toBe(
      true,
    );
  });
});
