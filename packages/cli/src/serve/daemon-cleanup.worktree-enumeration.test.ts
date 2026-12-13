/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonCleanupController,
  daemonCleanupMarkerPath,
} from './daemon-cleanup.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

// The real sweeper runs here (no module mock): the defect this pins is that an
// unreadable worktrees directory used to return the same zero counts as a
// workspace that never used worktrees, which certified the pass and stamped
// the throttle marker.
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('daemon cleanup agent-worktrees enumeration failures', () => {
  let rootDir: string;
  let qwenHome: string;
  let workspace: string;
  let worktreesDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'qwen-cleanup-wt-'),
    );
    qwenHome = path.join(rootDir, 'qwen-home');
    workspace = path.join(rootDir, 'repo');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: workspace });
    worktreesDir = path.join(workspace, '.qwen', 'worktrees');
    fs.mkdirSync(worktreesDir, { recursive: true });
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv(
      'QWEN_CODE_MANAGED_NPM_ROOT',
      path.join(qwenHome, 'updates/npm'),
    );
    vi.stubEnv('QWEN_CODE_MANAGED_NPM_PIN', '');
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(async () => {
    await fs.promises.chmod(worktreesDir, 0o700).catch(() => {});
    Storage.setRuntimeBaseDir(null);
    vi.unstubAllEnvs();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function makeController(runtimeOverrides: Record<string, unknown> = {}) {
    const runtime = {
      workspaceCwd: workspace,
      primary: true,
      trusted: true,
      sessionRuntimeBaseDir: qwenHome,
      bridge: { getDaemonStatusSnapshot: () => ({ sessions: [] }) },
      ...runtimeOverrides,
    };
    return createDaemonCleanupController({
      primaryWorkspace: workspace,
      workspaceRegistry: {
        list: () => [runtime],
        listAll: () => [runtime],
      } as unknown as WorkspaceRegistry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => ({
        enabled: true,
        intervalMs: 6 * 60 * 60 * 1000,
        keepUpdateVersions: 2,
        staleAgentWorktreeMs: 7 * 24 * 60 * 60 * 1000,
      }),
    });
  }

  it.skipIf(isRoot)(
    'withholds the throttle marker when the real sweeper cannot enumerate',
    async () => {
      fs.chmodSync(worktreesDir, 0o000);
      const controller = makeController();
      const report = await controller.runCleanup({ reason: 'scheduled' });
      expect(
        report.categories.find((entry) => entry.category === 'agent-worktrees'),
      ).toMatchObject({
        removed: 0,
        errors: 1,
        skipped: true,
        skipReason: 'enumeration_incomplete',
      });
      expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(false);

      // Control: readable again, the same pass completes and stamps the marker.
      fs.chmodSync(worktreesDir, 0o700);
      const recovered = await controller.runCleanup({ reason: 'scheduled' });
      expect(
        recovered.categories.every((entry) => entry.skipped !== true),
      ).toBe(true);
      expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(true);
      await controller.stop();
    },
  );

  it('certifies a readable workspace that never used worktrees', async () => {
    const controller = makeController();
    const report = await controller.runCleanup({ reason: 'scheduled' });
    expect(
      report.categories.find((entry) => entry.category === 'agent-worktrees'),
    ).toMatchObject({ removed: 0, errors: 0 });
    expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(true);
    await controller.stop();
  });

  it('refuses a corrupt worktree.root without certifying the pass', async () => {
    // A real runtime environment plus a malformed workspace setting: the
    // route-facing reader throws, and that refusal must not read as a clean
    // sweep (which would seal the retry for a full interval).
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ worktree: { root: 42 } }),
    );
    const controller = makeController({
      env: { effectiveEnv: { ...process.env } },
    });
    const report = await controller.runCleanup({ reason: 'scheduled' });
    expect(
      report.categories.find((entry) => entry.category === 'agent-worktrees'),
    ).toMatchObject({
      removed: 0,
      errors: 1,
      skipped: true,
      skipReason: 'enumeration_incomplete',
    });
    expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(false);
    await controller.stop();
  });
});
