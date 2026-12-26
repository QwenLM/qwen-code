/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  readWorktreeSessionStrict,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeRuntimeStatus } from '@qwen-code/qwen-code-core/utils/runtimeStatus.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import * as sessionListModule from './session-list.js';
import { listWorkspaceSessionsForResponse } from './session-list.js';
import { sweepWorktreeRetentionOnce } from './worktree-retention.js';
import {
  configureRetention,
  expectRetainedSnapshot,
  makeRetainedSession,
  makeRetentionRepo,
  type RetentionTestRuntime,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  persistentTask,
  setupWorktreeRetentionFixture,
  writeOwnerRuntimeStatus,
  writeScheduledTaskFile,
  writeUnverifiableOwnerRecord,
} from './__tests__/worktree-retention-fixture.js';

let root: string;
let coordinator: SessionArchiveCoordinator;
const { sweep } = setupWorktreeRetentionFixture({
  onState: (state) => {
    root = state.root;
    coordinator = state.coordinator;
  },
});

describe('worktree retention — ownership and session protection', () => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

  it('preserves a checkout whose owning session is live in another process', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const external = await makeRetainedSession(target, {
      slug: 'external-live',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'plain-eligible',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-03T00:00:00.000Z',
    });
    await writeOwnerRuntimeStatus(target, external.id, external.worktreePath);

    expect((await sweep(target)).removed).toEqual([evicted.id]);
    expect(fs.existsSync(external.worktreePath)).toBe(true);
    const read = await readWorktreeSessionStrict(external.sidecarPath);
    expect(read.state).toBe('valid');
    if (read.state === 'valid') {
      expect(read.session.worktreeRemoved).toBeUndefined();
    }
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('ignores a runtime record whose owning process is gone', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const stale = await makeRetainedSession(target, {
      slug: 'stale-record',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-02T00:00:00.000Z',
    });
    await writeOwnerRuntimeStatus(
      target,
      stale.id,
      stale.worktreePath,
      2_147_483_646,
    );

    expect((await sweep(target)).removed).toEqual([stale.id]);
    await expectRetainedSnapshot(target, stale);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('preserves a checkout whose owner record cannot be verified here', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const foreign = await makeRetainedSession(target, {
      slug: 'foreign-owner',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'plain-eligible',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-03T00:00:00.000Z',
    });
    writeUnverifiableOwnerRecord(target, foreign.id, foreign.worktreePath);

    expect((await sweep(target)).removed).toEqual([evicted.id]);
    expect(fs.existsSync(foreign.worktreePath)).toBe(true);
    const read = await readWorktreeSessionStrict(foreign.sidecarPath);
    expect(read.state).toBe('valid');
    if (read.state === 'valid') {
      expect(read.session.worktreeRemoved).toBeUndefined();
    }
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('preserves a checkout whose unverifiable owner record lives under another project directory', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const foreign = await makeRetainedSession(target, {
      slug: 'foreign-subdir-owner',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'plain-eligible',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const otherProjectStatusPath = path.join(
      target.runtime.sessionRuntimeBaseDir,
      'projects',
      'resumed-from-worktree-subdir',
      'chats',
      `${foreign.id}.runtime.json`,
    );
    writeUnverifiableOwnerRecord(
      target,
      foreign.id,
      foreign.worktreePath,
      otherProjectStatusPath,
    );

    expect((await sweep(target)).removed).toEqual([evicted.id]);
    expect(fs.existsSync(foreign.worktreePath)).toBe(true);
    const read = await readWorktreeSessionStrict(foreign.sidecarPath);
    expect(read.state).toBe('valid');
    if (read.state === 'valid') {
      expect(read.session.worktreeRemoved).toBeUndefined();
    }
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('preserves a checkout whose unverifiable owner record lives in a candidate runtime base', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const nestedRuntimeBase = path.join(target.repo, '.qwen-nested-runtime');
    target.runtime = {
      ...target.runtime,
      sessionRuntimeBaseDir: nestedRuntimeBase,
      env: {
        ...target.runtime.env,
        effectiveEnv: {
          ...target.runtime.env.effectiveEnv,
          QWEN_RUNTIME_DIR: nestedRuntimeBase,
        },
      },
    };
    target.service = new SessionService(target.repo, {
      runtimeBaseDir: nestedRuntimeBase,
    });
    configureRetention(target, 1);
    const foreign = await makeRetainedSession(target, {
      slug: 'foreign-candidate-base',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'plain-eligible',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const candidateStatusPath = path.join(
      foreign.worktreePath,
      '.qwen-nested-runtime',
      'projects',
      'candidate-base-project',
      'chats',
      `${foreign.id}.runtime.json`,
    );
    writeUnverifiableOwnerRecord(
      target,
      foreign.id,
      foreign.worktreePath,
      candidateStatusPath,
    );

    expect((await sweep(target)).removed).toEqual([evicted.id]);
    expect(fs.existsSync(foreign.worktreePath)).toBe(true);
    const read = await readWorktreeSessionStrict(foreign.sidecarPath);
    expect(read.state).toBe('valid');
    if (read.state === 'valid') {
      expect(read.session.worktreeRemoved).toBeUndefined();
    }
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('preserves a checkout when the owner runtime record is corrupt or uses a newer schema version', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const corrupt = await makeRetainedSession(target, {
      slug: 'corrupt-owner-record',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newerSchema = await makeRetainedSession(target, {
      slug: 'newer-schema-record',
      dirty: true,
      activity: '2026-01-02T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'plain-eligible',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-04T00:00:00.000Z',
    });

    const corruptPath = new Storage(
      corrupt.worktreePath,
      target.runtime.sessionRuntimeBaseDir,
    ).getRuntimeStatusPath(corrupt.id);
    fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
    fs.writeFileSync(corruptPath, '{half-written');

    const newerPath = new Storage(
      newerSchema.worktreePath,
      target.runtime.sessionRuntimeBaseDir,
    ).getRuntimeStatusPath(newerSchema.id);
    fs.mkdirSync(path.dirname(newerPath), { recursive: true });
    fs.writeFileSync(
      newerPath,
      JSON.stringify({
        schema_version: 99,
        pid: process.pid,
        session_id: newerSchema.id,
        work_dir: newerSchema.worktreePath,
        hostname: os.hostname(),
        started_at: Date.now() / 1000,
      }),
    );

    expect((await sweep(target)).removed).toEqual([evicted.id]);
    expect(fs.existsSync(corrupt.worktreePath)).toBe(true);
    expect(fs.existsSync(newerSchema.worktreePath)).toBe(true);
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('preserves a checkout that contains another registered workspace', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const hosted = await makeRetainedSession(target, {
      slug: 'registered-nested-ws',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'plain-eligible',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const nestedWorkspaceSubdir = path.join(hosted.worktreePath, 'packages');
    fs.mkdirSync(nestedWorkspaceSubdir, { recursive: true });
    const nestedRuntime = {
      ...target.runtime,
      workspaceId: 'nested-worktree-ws',
      workspaceCwd: nestedWorkspaceSubdir,
      primary: false,
      generationGuard: createWorkspaceGenerationGuard(),
    };
    const registry = createWorkspaceRegistry([target.runtime, nestedRuntime]);

    const report = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
    );
    expect(report.removed).toEqual([evicted.id]);
    expect(fs.existsSync(hosted.worktreePath)).toBe(true);
    const read = await readWorktreeSessionStrict(hosted.sidecarPath);
    expect(read.state).toBe('valid');
    if (read.state === 'valid') {
      expect(read.session.worktreeRemoved).toBeUndefined();
    }
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('preserves a monorepo subdir workspace checkout with a live process in a pinned worktree-local runtime base', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const subdir = path.join(target.repo, 'packages', 'app');
    fs.mkdirSync(subdir, { recursive: true });
    const relativeRuntimeBase = path.join(subdir, '.qwen-local-rt');
    const subRuntime = {
      ...target.runtime,
      workspaceCwd: subdir,
      sessionRuntimeBaseDir: relativeRuntimeBase,
      env: {
        ...target.runtime.env,
        effectiveEnv: {
          ...target.runtime.env.effectiveEnv,
          QWEN_RUNTIME_DIR: relativeRuntimeBase,
        },
      },
    };
    const subTarget: RetentionTestRuntime = {
      ...target,
      repo: subdir,
      runtime: subRuntime,
      service: new SessionService(subdir, {
        runtimeBaseDir: relativeRuntimeBase,
      }),
      git: new GitWorktreeService(subdir),
    };
    configureRetention(subTarget, 1);

    const activeOwner = await makeRetainedSession(subTarget, {
      slug: 'subdir-live-owner',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // Record originalCwd at repo root while workspaceCwd remains subdir,
    // pinning that ownerProcessActive inspects sidecar.workspaceCwd too.
    await writeWorktreeSession(activeOwner.sidecarPath, {
      ...activeOwner.sidecar,
      originalCwd: target.repo,
      workspaceCwd: subdir,
    });
    const evicted = await makeRetainedSession(subTarget, {
      slug: 'subdir-evicted',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(subTarget, {
      slug: 'subdir-newest',
      activity: '2026-01-03T00:00:00.000Z',
    });

    const worktreeLocalBase = path.join(
      activeOwner.worktreePath,
      '.qwen-local-rt',
    );
    const statusPath = new Storage(
      activeOwner.worktreePath,
      worktreeLocalBase,
    ).getRuntimeStatusPath(activeOwner.id);
    await writeRuntimeStatus(statusPath, {
      sessionId: activeOwner.id,
      workDir: activeOwner.worktreePath,
      pid: process.pid,
    });

    const outcome = await sweep(subTarget);
    expect(outcome.removed).toEqual([evicted.id]);
    expect(fs.existsSync(activeOwner.worktreePath)).toBe(true);
    await expectRetainedSnapshot(subTarget, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('preserves a checkout under a symlinked worktrees root when a registered nested workspace uses the symlink alias', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const externalWorktrees = path.join(root, 'external-worktrees-store');
    fs.mkdirSync(externalWorktrees, { recursive: true });
    fs.mkdirSync(path.join(target.repo, '.qwen'), { recursive: true });
    fs.symlinkSync(
      externalWorktrees,
      path.join(target.repo, '.qwen', 'worktrees'),
    );
    configureRetention(target, 1);

    const hosted = await makeRetainedSession(target, {
      slug: 'hosted-symlink-leaf',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'evicted-symlink-leaf',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest-symlink-leaf',
      activity: '2026-01-03T00:00:00.000Z',
    });

    const nestedWorkspaceViaSymlink = path.join(
      target.repo,
      '.qwen',
      'worktrees',
      'hosted-symlink-leaf',
      'packages',
    );
    fs.mkdirSync(nestedWorkspaceViaSymlink, { recursive: true });
    const nestedRuntime = {
      ...target.runtime,
      workspaceId: 'nested-symlink-alias-ws',
      workspaceCwd: nestedWorkspaceViaSymlink,
      primary: false,
      generationGuard: createWorkspaceGenerationGuard(),
    };
    const registry = createWorkspaceRegistry([target.runtime, nestedRuntime]);

    const report = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
    );
    expect(report.removed).toEqual([evicted.id]);
    expect(fs.existsSync(hosted.worktreePath)).toBe(true);
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('protects uppercase legacy UUID sessions pinned or bound to cron tasks under normalized lowercase keys', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const pinnedUpperId = '550E8400-E29B-41D4-A716-446655440101';
    const boundUpperId = '550E8400-E29B-41D4-A716-446655440102';
    const pinnedSession = await makeRetainedSession(target, {
      sessionId: pinnedUpperId,
      slug: 'legacy-upper-pinned',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const boundSession = await makeRetainedSession(target, {
      sessionId: boundUpperId,
      slug: 'legacy-upper-bound',
      dirty: true,
      activity: '2026-01-02T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'plain-evicted-control',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest-control',
      activity: '2026-01-04T00:00:00.000Z',
    });

    await runWithWorkspaceRuntimeStorage(target.runtime, async () => {
      const org = new SessionOrganizationService(target.repo);
      await org.updateSessionOrganization(pinnedUpperId.toLowerCase(), {
        isPinned: true,
      });
    });

    await writeScheduledTaskFile(target, [
      persistentTask(boundUpperId.toLowerCase()),
    ]);

    const outcome = await sweep(target);
    expect(outcome.issues).toEqual([]);
    expect(outcome.removed).toEqual([evicted.id]);
    expect(fs.existsSync(pinnedSession.worktreePath)).toBe(true);
    expect(fs.existsSync(boundSession.worktreePath)).toBe(true);
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('protects an uppercase legacy UUID session that is live on bridge under its original casing', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const liveUpperId = '550E8400-E29B-41D4-A716-446655440201';
    const liveSession = await makeRetainedSession(target, {
      sessionId: liveUpperId,
      slug: 'legacy-upper-live-bridge',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'plain-evicted-live-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest-live-control',
      activity: '2026-01-03T00:00:00.000Z',
    });

    const getSessionSummary = target.runtime.bridge.getSessionSummary.bind(
      target.runtime.bridge,
    );
    vi.spyOn(target.runtime.bridge, 'getSessionSummary').mockImplementation(
      (id: string) => {
        if (id === liveUpperId) {
          return {
            sessionId: liveUpperId,
            hasActivePrompt: false,
            pendingPromptCount: 0,
            pendingInteractionCount: 0,
          } as ReturnType<typeof getSessionSummary>;
        }
        return getSessionSummary(id);
      },
    );

    const outcome = await sweep(target);
    expect(outcome.issues).toEqual([]);
    expect(outcome.removed).toEqual([evicted.id]);
    expect(fs.existsSync(liveSession.worktreePath)).toBe(true);
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('protects uppercase legacy UUID sessions matched via normalized lowercase bridge lookup or pending registration', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const liveLowerKeyId = '550E8400-E29B-41D4-A716-446655440202';
    const pendingRegId = '550E8400-E29B-41D4-A716-446655440203';
    const liveLowerSession = await makeRetainedSession(target, {
      sessionId: liveLowerKeyId,
      slug: 'legacy-upper-normalized-bridge',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const pendingSession = await makeRetainedSession(target, {
      sessionId: pendingRegId,
      slug: 'legacy-upper-pending-registration',
      dirty: true,
      activity: '2026-01-02T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'plain-evicted-norm-control',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest-norm-control',
      activity: '2026-01-04T00:00:00.000Z',
    });

    const getSessionSummary = target.runtime.bridge.getSessionSummary.bind(
      target.runtime.bridge,
    );
    vi.spyOn(target.runtime.bridge, 'getSessionSummary').mockImplementation(
      (id: string) => {
        // Answer ONLY the normalized lowercase id (not the raw uppercase id)
        // so both the normalization loop and the pending-registration probe are pinned.
        if (id === liveLowerKeyId.toLowerCase()) {
          return {
            sessionId: liveLowerKeyId.toLowerCase(),
            hasActivePrompt: false,
            pendingPromptCount: 0,
            pendingInteractionCount: 0,
          } as ReturnType<typeof getSessionSummary>;
        }
        return getSessionSummary(id);
      },
    );
    const bridgeWithPending = target.runtime.bridge as unknown as {
      hasSessionOrPendingRegistration?: (id: string) => boolean;
    };
    bridgeWithPending.hasSessionOrPendingRegistration = (id: string) =>
      id.toLowerCase() === pendingRegId.toLowerCase();

    const outcome = await sweep(target);
    expect(outcome.issues).toEqual([]);
    expect(outcome.removed).toEqual([evicted.id]);
    expect(fs.existsSync(liveLowerSession.worktreePath)).toBe(true);
    expect(fs.existsSync(pendingSession.worktreePath)).toBe(true);
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('preserves retirement-fenced sessions (retired, result_unknown, and corrupt ledger) and marks catalog changed on sweep', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const retired = await makeRetainedSession(target, {
      slug: 'retired-fenced-session',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const unknownState = await makeRetainedSession(target, {
      slug: 'result-unknown-fenced-session',
      dirty: true,
      activity: '2026-01-02T00:00:00.000Z',
    });
    const corruptLedger = await makeRetainedSession(target, {
      slug: 'corrupt-ledger-fenced-session',
      dirty: true,
      activity: '2026-01-03T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'evicted-open-control',
      activity: '2026-01-04T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest-open-control',
      activity: '2026-01-05T00:00:00.000Z',
    });

    const markCatalogChanged = vi.fn();
    (
      target.runtime.bridge as unknown as {
        markSessionCatalogChanged?: () => void;
        getSessionRetirement?: (sessionId: string) => unknown;
      }
    ).markSessionCatalogChanged = markCatalogChanged;
    (
      target.runtime.bridge as unknown as {
        getSessionRetirement?: (sessionId: string) => unknown;
      }
    ).getSessionRetirement = (candidateId: string) => {
      const lower = candidateId.toLowerCase();
      if (lower === retired.id.toLowerCase()) {
        return {
          sessionId: retired.id,
          operationId: 'op-retired',
          eventEpoch: 'epoch-1',
          state: 'retired',
        };
      }
      if (lower === unknownState.id.toLowerCase()) {
        return {
          sessionId: unknownState.id,
          operationId: 'op-unknown',
          eventEpoch: 'epoch-1',
          state: 'result_unknown',
        };
      }
      if (lower === corruptLedger.id.toLowerCase()) {
        throw new Error('corrupt retirement ledger');
      }
      return undefined;
    };

    const retiredBefore = fs.readFileSync(retired.sidecarPath, 'utf8');
    const unknownBefore = fs.readFileSync(unknownState.sidecarPath, 'utf8');
    const corruptBefore = fs.readFileSync(corruptLedger.sidecarPath, 'utf8');

    const outcome = await sweep(target);
    expect(outcome.issues).toEqual([]);
    expect(outcome.removed).toEqual([evicted.id]);
    expect(markCatalogChanged).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(retired.worktreePath)).toBe(true);
    expect(fs.existsSync(unknownState.worktreePath)).toBe(true);
    expect(fs.existsSync(corruptLedger.worktreePath)).toBe(true);
    expect(fs.readFileSync(retired.sidecarPath, 'utf8')).toBe(retiredBefore);
    expect(fs.readFileSync(unknownState.sidecarPath, 'utf8')).toBe(
      unknownBefore,
    );
    expect(fs.readFileSync(corruptLedger.sidecarPath, 'utf8')).toBe(
      corruptBefore,
    );
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('invalidates the persisted session list cache after sweeping a checkout so a subsequent paginated read scans fresh', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const evicted = await makeRetainedSession(target, {
      slug: 'evicted-cache-bust',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest-cache-bust',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const listBridge = {
      listSessions: () => [],
      getSessionRetirement: () => undefined,
    } as unknown as AcpSessionBridge;
    const warm = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      listWorkspaceSessionsForResponse(
        listBridge,
        target.repo,
        { size: 20 },
        {
          paginateMerged: true,
          mergeLive: false,
          runtimeBaseDir: target.runtime.sessionRuntimeBaseDir,
        },
      ),
    );
    expect(warm.sessions.map((s) => s.sessionId).sort()).toEqual(
      [evicted.id, newest.id].sort(),
    );

    // Add a third session directly on disk within the 2s list cache TTL.
    // Without sweep invalidating persistedSessionListCache, the next paginated
    // read inside the TTL serves the cached 2-row snapshot and misses extraId.
    const extraId = randomUUID();
    const extraTranscript = path.join(
      path.dirname(evicted.transcriptPath),
      `${extraId}.jsonl`,
    );
    fs.writeFileSync(
      extraTranscript,
      JSON.stringify({
        uuid: 'u-extra',
        parentUuid: null,
        sessionId: extraId,
        timestamp: '2026-01-03T00:00:00.000Z',
        type: 'user',
        cwd: target.repo,
        version: '0.28.3',
        message: { role: 'user', parts: [{ text: 'added before sweep' }] },
      }) + '\n',
    );

    // Pin the sweep's cache invalidation directly rather than relying on the
    // 2s persisted-list TTL, so this never depends on wall-clock speed.
    const invalidateSpy = vi.spyOn(
      sessionListModule,
      'invalidateWorkspaceSessionListCache',
    );
    try {
      const outcome = await sweep(target);
      expect(outcome.removed).toEqual([evicted.id]);
      expect(invalidateSpy).toHaveBeenCalledWith({
        runtimeBaseDir: target.runtime.sessionRuntimeBaseDir,
        workspaceCwd: target.runtime.workspaceCwd,
        archiveStates: ['active', 'archived'],
      });
    } finally {
      invalidateSpy.mockRestore();
    }

    const after = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      listWorkspaceSessionsForResponse(
        listBridge,
        target.repo,
        { size: 20 },
        {
          paginateMerged: true,
          mergeLive: false,
          runtimeBaseDir: target.runtime.sessionRuntimeBaseDir,
        },
      ),
    );
    expect(after.sessions.map((s) => s.sessionId)).toContain(extraId);
    const evictedRow = after.sessions.find((s) => s.sessionId === evicted.id);
    expect(evictedRow?.worktree?.worktreeRemoved).toBeDefined();
    expect(evictedRow?.worktree?.canRestore).toBe(true);
  });

  it('skips a session with a case-variant duplicate in the other archive state', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const upperId = '550E8400-E29B-41D4-A716-446655440301';
    const conflicting = await makeRetainedSession(target, {
      sessionId: upperId,
      slug: 'legacy-upper-cross-state-conflict',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'plain-evicted-conflict-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest-conflict-control',
      activity: '2026-01-03T00:00:00.000Z',
    });

    const archivedLowerTranscript = path.join(
      path.dirname(
        target.service.getWorktreeSessionPathForArchiveState(
          upperId.toLowerCase(),
          'archived',
        ),
      ),
      `${upperId.toLowerCase()}.jsonl`,
    );
    fs.mkdirSync(path.dirname(archivedLowerTranscript), { recursive: true });
    fs.copyFileSync(conflicting.transcriptPath, archivedLowerTranscript);

    const outcome = await sweep(target);
    expect(outcome.skipped).toContain(
      `session archive location is not unique: ${upperId}`,
    );
    expect(outcome.removed).toEqual([evicted.id]);
    expect(fs.existsSync(conflicting.worktreePath)).toBe(true);
    await expectRetainedSnapshot(target, evicted);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'sweeps excess checkouts even when the repository contains an unreadable unrelated subdirectory',
    async () => {
      const target = makeRetentionRepo(root, 'primary');
      configureRetention(target, 1);
      const evicted = await makeRetainedSession(target, {
        slug: 'evicted-with-unreadable-repo-dir',
        activity: '2026-01-01T00:00:00.000Z',
      });
      const newest = await makeRetainedSession(target, {
        slug: 'newest',
        activity: '2026-01-02T00:00:00.000Z',
      });
      const lockedDir = path.join(target.repo, 'unreadable-unrelated-dir');
      fs.mkdirSync(lockedDir, { recursive: true });
      fs.chmodSync(lockedDir, 0o000);
      try {
        expect((await sweep(target)).removed).toEqual([evicted.id]);
        await expectRetainedSnapshot(target, evicted);
        expect(fs.existsSync(newest.worktreePath)).toBe(true);
      } finally {
        fs.chmodSync(lockedDir, 0o755);
      }
    },
  );

  it('resolves equal recency by canonical checkout path', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const retained = await makeRetainedSession(target, {
      slug: 'aa-path',
      sessionId: '00000000-0000-4000-8000-000000000002',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const evicted = await makeRetainedSession(target, {
      slug: 'zz-path',
      sessionId: '00000000-0000-4000-8000-000000000001',
      activity: '2026-01-01T00:00:00.000Z',
    });

    expect((await sweep(target)).removed).toEqual([evicted.id]);
    expect(fs.existsSync(retained.worktreePath)).toBe(true);
    await expectRetainedSnapshot(target, evicted);
  });
});
