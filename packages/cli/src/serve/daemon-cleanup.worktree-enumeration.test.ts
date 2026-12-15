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
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { arePermissionBitsEnforced } from '@qwen-code/serve/support/test-utils/permission-bits.js';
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
const permissionBitsEnforced = arePermissionBitsEnforced();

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

  function makeController(
    runtimeOverrides: Record<string, unknown> = {},
    daemonLog?: {
      info: (message: string) => void;
      warn: (message: string) => void;
    },
  ) {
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
      daemonLog: daemonLog as never,
      readSettings: () => ({
        enabled: true,
        intervalMs: 6 * 60 * 60 * 1000,
        keepUpdateVersions: 2,
        staleAgentWorktreeMs: 7 * 24 * 60 * 60 * 1000,
      }),
    });
  }

  it.skipIf(!permissionBitsEnforced)(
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

  it('withholds the marker for a stale directory whose .git link is missing', async () => {
    // Seeded directly (no chmod), so this pins the guard under every
    // permission model, including the Windows one.
    const orphan = path.join(worktreesDir, 'agent-aabbccd');
    fs.mkdirSync(orphan, { recursive: true });
    const aged = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(orphan, aged, aged);
    const warnings: string[] = [];
    const controller = makeController(
      {},
      { info: () => {}, warn: (message) => warnings.push(message) },
    );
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
    expect(fs.existsSync(orphan)).toBe(true);
    expect(warnings.join('\n')).toContain('has no .git link');
    await controller.stop();
  });

  it('withholds the marker for a stale directory whose .git points nowhere', async () => {
    const orphan = path.join(worktreesDir, 'agent-aabbccd');
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(
      path.join(orphan, '.git'),
      'gitdir: /nonexistent/qwen-wt-gitdir\n',
    );
    const aged = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(orphan, aged, aged);
    const warnings: string[] = [];
    const controller = makeController(
      {},
      { info: () => {}, warn: (message) => warnings.push(message) },
    );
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
    expect(fs.existsSync(orphan)).toBe(true);
    expect(warnings.join('\n')).toContain('is not a registered worktree');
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

  it.skipIf(!permissionBitsEnforced)(
    'withholds the marker when a stale worktree cannot be removed',
    async () => {
      // Enumeration succeeds and the entry is genuinely stale, but the
      // worktrees directory is unwritable so `git worktree remove` fails.
      // A zero count here used to be indistinguishable from "nothing stale".
      execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], {
        cwd: workspace,
      });
      execFileSync('git', ['config', 'user.email', 't@e.com'], {
        cwd: workspace,
      });
      execFileSync('git', ['config', 'user.name', 't'], { cwd: workspace });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], {
        cwd: workspace,
      });
      fs.writeFileSync(path.join(workspace, '.gitignore'), 'node_modules/\n');
      execFileSync('git', ['add', '.'], { cwd: workspace });
      execFileSync('git', ['commit', '-qm', 'init', '--no-verify'], {
        cwd: workspace,
      });
      const service = new GitWorktreeService(workspace);
      const created = await service.createUserWorktree('agent-aabbccd', 'main');
      expect(created.success).toBe(true);
      const worktreePath = created.worktree!.path;
      const aged = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      fs.utimesSync(worktreePath, aged, aged);

      fs.chmodSync(worktreesDir, 0o500);
      const warnings: string[] = [];
      const controller = makeController(
        {},
        { info: () => {}, warn: (message) => warnings.push(message) },
      );
      let report;
      try {
        report = await controller.runCleanup({ reason: 'scheduled' });
      } finally {
        fs.chmodSync(worktreesDir, 0o700);
      }
      expect(
        report.categories.find((entry) => entry.category === 'agent-worktrees'),
      ).toMatchObject({
        removed: 0,
        errors: 1,
        skipped: true,
        skipReason: 'enumeration_incomplete',
      });
      expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(false);
      expect(fs.existsSync(worktreePath)).toBe(true);
      expect(warnings.join('\n')).toContain(
        'Failed to remove stale agent worktree',
      );

      // The failed removal left a `.git`-less orphan whose mtime is now; once
      // it is stale again the next pass must still withhold the marker rather
      // than certify a clean zero while the orphan can never be reaped.
      expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(false);
      fs.utimesSync(worktreePath, aged, aged);
      const retry = await controller.runCleanup({ reason: 'scheduled' });
      expect(
        retry.categories.find((entry) => entry.category === 'agent-worktrees'),
      ).toMatchObject({
        removed: 0,
        errors: 1,
        skipped: true,
        skipReason: 'enumeration_incomplete',
      });
      expect(fs.existsSync(daemonCleanupMarkerPath(workspace))).toBe(false);
      expect(fs.existsSync(worktreePath)).toBe(true);
      // The unverifiable orphan must name itself in the daemon log; the
      // sweeper's own debug logger is silent without an active session.
      expect(warnings.join('\n')).toContain('has no .git link');
      await controller.stop();
    },
  );
});

// Worktree creators anchor at the git top level, so a daemon workspace
// registered at a monorepo subdirectory must sweep that same directory. The
// real sweeper and real git worktrees run here: a subdirectory anchor reads a
// path that never exists and used to certify a complete, error-free pass.
describe('daemon cleanup agent-worktrees repository anchor', () => {
  let rootDir: string;
  let qwenHome: string;
  let repo: string;
  let workspace: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'qwen-cleanup-anchor-'),
    );
    qwenHome = path.join(rootDir, 'qwen-home');
    repo = path.join(rootDir, 'repo');
    workspace = path.join(repo, 'packages', 'pkg');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], {
      cwd: repo,
    });
    execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init', '--no-verify'], {
      cwd: repo,
    });
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv(
      'QWEN_CODE_MANAGED_NPM_ROOT',
      path.join(qwenHome, 'updates/npm'),
    );
    vi.stubEnv('QWEN_CODE_MANAGED_NPM_PIN', '');
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    vi.unstubAllEnvs();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('sweeps the repository top level for a workspace below the repo root', async () => {
    const service = new GitWorktreeService(repo);
    const created = await service.createUserWorktree('agent-aabbccd', 'main');
    expect(created.success).toBe(true);
    const worktreePath = created.worktree!.path;
    const aged = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(worktreePath, aged, aged);

    const runtime = {
      workspaceCwd: workspace,
      primary: true,
      trusted: true,
      sessionRuntimeBaseDir: qwenHome,
      bridge: { getDaemonStatusSnapshot: () => ({ sessions: [] }) },
    };
    const controller = createDaemonCleanupController({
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
    const report = await controller.runCleanup({ reason: 'scheduled' });
    expect(
      report.categories.find((entry) => entry.category === 'agent-worktrees'),
    ).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(worktreePath)).toBe(false);
    await controller.stop();
  });
});
