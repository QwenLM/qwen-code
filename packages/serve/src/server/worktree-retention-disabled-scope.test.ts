/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The deterministic `maxRetained: 0` opt-out must classify against the registry
 * entry set captured at admission, and must reclaim the attempt snapshot pair it
 * just wrote — with retention off, no later sweep will ever prune it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as worktreeSessions from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import * as worktreeSnapshotService from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  configureRetention,
  makeRetainedSession,
  makeRetentionRepo,
  type RetentionTestRuntime,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import { sweepWorktreeRetentionOnce } from './worktree-retention.js';

function pairFiles(sidecarPath: string): string[] {
  const sessionId = path.basename(sidecarPath, '.worktree.json');
  return fs
    .readdirSync(path.dirname(sidecarPath))
    .filter(
      (entry) =>
        entry.startsWith(`${sessionId}.`) &&
        (entry.endsWith('.worktree-snapshot.json') ||
          entry.endsWith('.worktree-snapshot.tar.gz')),
    )
    .sort();
}

describe('retention disabled-scope classification and cleanup', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-retention-disabled-'));
    coordinator = new SessionArchiveCoordinator();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function sweepWithMidFlightDisable(
    primary: RetentionTestRuntime,
    registry: ReturnType<typeof createWorkspaceRegistry>,
    oldestSidecarPath: string,
  ) {
    // Flip retention off at the moment the attempt binding is persisted, i.e.
    // after the capture has written the pair. Blocking on the cleanup lock
    // would pause *before* the capture and make "pair gone" vacuous.
    const realWrite = worktreeSessions.writeWorktreeSession;
    let disabled = false;
    let pairAtDisable = -1;
    const writeSpy = vi
      .spyOn(worktreeSessions, 'writeWorktreeSession')
      .mockImplementation(async (filePath, session) => {
        await realWrite(filePath, session);
        if (
          !disabled &&
          filePath === oldestSidecarPath &&
          (session as { worktreeRemoved?: unknown }).worktreeRemoved
        ) {
          pairAtDisable = pairFiles(oldestSidecarPath).length;
          disabled = true;
          configureRetention(primary, 0);
        }
      });
    try {
      const report = await runWithWorkspaceRuntimeStorage(primary.runtime, () =>
        sweepWorktreeRetentionOnce(primary.runtime, registry, coordinator),
      );
      const sidecar = JSON.parse(fs.readFileSync(oldestSidecarPath, 'utf8'));
      return { report, sidecar, disabled, pairAtDisable };
    } finally {
      writeSpy.mockRestore();
    }
  }

  it('discards the attempt snapshot pair when retention is disabled mid-sweep (R7-S6)', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    configureRetention(primary, 1);
    const oldest = await makeRetainedSession(primary, {
      slug: 'disabled-pair-oldest',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(primary, {
      slug: 'disabled-pair-newest',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const result = await sweepWithMidFlightDisable(
      primary,
      createWorkspaceRegistry([primary.runtime]),
      oldest.sidecarPath,
    );
    expect(result.disabled).toBe(true);
    expect(result.pairAtDisable).toBe(2);
    expect(result.report.removed).not.toContain(oldest.id);
    expect(result.sidecar.worktreeRemoved).toBeUndefined();
    expect(pairFiles(oldest.sidecarPath)).toHaveLength(0);
    expect(fs.existsSync(oldest.worktreePath)).toBe(true);
  }, 60_000);

  it('still classifies disabled with a plain-directory workspace registered (R7-S7)', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    configureRetention(primary, 1);
    const oldest = await makeRetainedSession(primary, {
      slug: 'plain-sibling-oldest',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(primary, {
      slug: 'plain-sibling-newest',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const plainDir = path.join(root, 'plain-workspace');
    fs.mkdirSync(plainDir);
    const plain = {
      ...primary.runtime,
      workspaceId: 'plain-workspace',
      workspaceCwd: plainDir,
      primary: false,
      removable: true,
      registrationIds: [],
    } as unknown as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, plain]);

    const result = await sweepWithMidFlightDisable(
      primary,
      registry,
      oldest.sidecarPath,
    );
    expect(result.disabled).toBe(true);
    expect(result.pairAtDisable).toBe(2);
    expect(result.report.removed).not.toContain(oldest.id);
    expect(result.sidecar.worktreeRemoved).toBeUndefined();
    expect(fs.existsSync(oldest.worktreePath)).toBe(true);
  }, 60_000);

  it('discards the pair when retention is disabled in the capture window (R13-1)', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    configureRetention(primary, 1);
    const oldest = await makeRetainedSession(primary, {
      slug: 'capture-window-oldest',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(primary, {
      slug: 'capture-window-newest',
      activity: '2026-01-02T00:00:00.000Z',
    });

    // Flip retention off right after the capture writes the pair, i.e. inside
    // the first guard pass and BEFORE `beforeRemoval` assigns attemptSnapshot.
    // Requiring a binding there would strand the pair: retention is off, so no
    // later sweep prunes it.
    const realCapture = worktreeSnapshotService.captureWorktreeSnapshot;
    let disabled = false;
    let pairAtDisable = -1;
    const captureSpy = vi
      .spyOn(worktreeSnapshotService, 'captureWorktreeSnapshot')
      .mockImplementation(async (...args) => {
        const snapshot = await realCapture(...args);
        if (!disabled) {
          pairAtDisable = pairFiles(oldest.sidecarPath).length;
          disabled = true;
          configureRetention(primary, 0);
        }
        return snapshot;
      });
    try {
      const report = await runWithWorkspaceRuntimeStorage(primary.runtime, () =>
        sweepWorktreeRetentionOnce(
          primary.runtime,
          createWorkspaceRegistry([primary.runtime]),
          coordinator,
        ),
      );
      expect(disabled).toBe(true);
      expect(pairAtDisable).toBe(2);
      expect(report.removed).not.toContain(oldest.id);
      const sidecar = JSON.parse(fs.readFileSync(oldest.sidecarPath, 'utf8'));
      expect(sidecar.worktreeRemoved).toBeUndefined();
      expect(pairFiles(oldest.sidecarPath)).toHaveLength(0);
      expect(fs.existsSync(oldest.worktreePath)).toBe(true);
    } finally {
      captureSpy.mockRestore();
    }
  }, 60_000);
});
