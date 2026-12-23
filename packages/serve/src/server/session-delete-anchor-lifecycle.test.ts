/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
  withWorkspaceSnapshotConsumerMutation,
  withWorkspaceSnapshotConsumers,
} from '../workspace-runtime-storage.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  DaemonDrainingError,
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';
import * as ownership from './worktree-ownership-op.js';
import * as cleanup from './worktree-orphan-cleanup.js';
import * as snapshotService from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import * as anchorLock from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';

const roots: string[] = [];

const captureRace = vi.hoisted(() => ({
  enabled: false,
  calls: 0,
  secondKeyReady: undefined as
    | {
        promise: Promise<void>;
        resolve: () => void;
      }
    | undefined,
  firstEntered: undefined as
    | {
        promise: Promise<void>;
        resolve: () => void;
      }
    | undefined,
}));

afterEach(() => {
  captureRace.enabled = false;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function withDeadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error('anchor cleanup did not settle its ownership locks'),
          );
        }, 5000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function recordPair(root: string, shared: boolean) {
  const target = makeRetentionRepo(root, 'primary');
  const first = await makeRetainedSession(target, {
    slug: shared ? 'shared' : 'first',
    dirty: true,
  });
  let secondId: string;
  let secondTranscript: string;
  if (shared) {
    secondId = randomUUID();
    const sidecarPath = target.service.getWorktreeSessionPath(secondId);
    fs.copyFileSync(first.sidecarPath, sidecarPath);
    const contents = JSON.parse(
      fs.readFileSync(first.transcriptPath, 'utf8'),
    ) as Record<string, unknown>;
    secondTranscript = path.join(
      path.dirname(sidecarPath),
      `${secondId}.jsonl`,
    );
    fs.writeFileSync(
      secondTranscript,
      `${JSON.stringify({ ...contents, sessionId: secondId })}\n`,
    );
  } else {
    const second = await makeRetainedSession(target, {
      slug: 'second',
      dirty: true,
    });
    secondId = second.id;
    secondTranscript = second.transcriptPath;
  }
  await target.service.setLastUserPromptAt(secondId, new Date().toISOString());
  const registry = createWorkspaceRegistry([target.runtime]);
  await withWorkspaceSnapshotConsumerMutation(
    registry,
    target.runtime,
    undefined,
    () => undefined,
  );
  const coordinator = new SessionArchiveCoordinator((repoDir, operation) =>
    withWorkspaceSnapshotConsumers(registry, repoDir, operation),
  );
  return {
    target,
    registry,
    coordinator,
    first,
    secondId,
    secondTranscript,
  };
}

function observeOwnershipLocks() {
  const requested = new Set<string>();
  const actual = ownership.acquireWorktreeOwnershipOp;
  vi.spyOn(ownership, 'acquireWorktreeOwnershipOp').mockImplementation(
    async (lockKey) => {
      requested.add(lockKey);
      return actual(lockKey);
    },
  );
  return requested;
}

function readingBridge(context: {
  closeSession?: (id: string) => Promise<void>;
}) {
  return {
    closeSession: context.closeSession ?? (async () => {}),
    deleteSessionAttachments: async () => {},
  };
}

describe('batched deletion ownership lifecycle', () => {
  it('releases an ownership-rejected shared checkout without holding up its sibling', async () => {
    roots.push(fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-shared-checkout-')));
    const root = roots.at(-1)!;
    const { target, first, secondId, coordinator } = await recordPair(
      root,
      true,
    );
    const requested = observeOwnershipLocks();
    const ownershipResults: boolean[] = [];
    const actual = cleanup.verifyWorktreeCleanupOwnership;
    vi.spyOn(cleanup, 'verifyWorktreeCleanupOwnership').mockImplementation(
      async (plan, isSessionLive) => {
        const result = await actual(plan, isSessionLive);
        ownershipResults.push(result.ok);
        return result;
      },
    );
    const result = await withDeadline(
      runWithWorkspaceRuntimeStorage(target.runtime, () =>
        deleteDaemonSessions({
          sessionIds: [first.id, secondId],
          service: createWorkspaceRuntimeSessionService(target.runtime),
          bridge: readingBridge({}),
          coordinator,
          runtimeWorkspaceCwd: target.repo,
        }),
      ),
    );
    expect(result.errors).toEqual([]);
    expect(result.removed.sort()).toEqual([first.id, secondId].sort());
    expect(ownershipResults).toContain(false);
    expect(fs.existsSync(first.worktreePath)).toBe(true);
    expect(requested.size).toBe(1);
    for (const lockKey of requested) {
      const release = await withDeadline(
        ownership.acquireWorktreeOwnershipOp(lockKey),
      );
      release();
    }
  });

  it('settles a draining batch and releases all original ownership locks', async () => {
    roots.push(fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-draining-locks-')));
    const root = roots.at(-1)!;
    const { target, first, secondId, secondTranscript, coordinator } =
      await recordPair(root, false);
    const requested = observeOwnershipLocks();
    const firstClosed = deferred();
    const actualVerification = cleanup.verifyWorktreeCleanupOwnership;
    vi.spyOn(cleanup, 'verifyWorktreeCleanupOwnership').mockImplementation(
      async (plan, isSessionLive) => {
        if (plan.sessionId === secondId) await firstClosed.promise;
        return actualVerification(plan, isSessionLive);
      },
    );
    let sealed: Promise<void> | undefined;
    const failure = await withDeadline(
      runWithWorkspaceRuntimeStorage(target.runtime, () =>
        deleteDaemonSessions({
          sessionIds: [first.id, secondId],
          service: createWorkspaceRuntimeSessionService(target.runtime),
          bridge: readingBridge({
            closeSession: async (id) => {
              if (id !== first.id) return;
              firstClosed.resolve();
              sealed = coordinator.sealMaintenanceAndWait();
            },
          }),
          coordinator,
          runtimeWorkspaceCwd: target.repo,
        }),
      ).then(
        () => undefined,
        (error: unknown) => error,
      ),
    );
    expect(failure).toBeInstanceOf(DaemonDrainingError);
    expect(fs.existsSync(first.transcriptPath)).toBe(false);
    expect(fs.existsSync(secondTranscript)).toBe(true);
    expect(requested.size).toBe(2);
    expect(sealed).toBeDefined();
    await sealed;
    for (const lockKey of requested) {
      const release = await withDeadline(
        ownership.acquireWorktreeOwnershipOp(lockKey),
      );
      release();
    }
  });

  it('holds the repo-anchor lock while a snapshot is being published', async () => {
    roots.push(fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-capture-lock-')));
    const root = roots.at(-1)!;
    const { target, first } = await recordPair(root, false);
    const captureGate = deferred();
    const secondKeyReady = deferred();
    captureRace.calls = 0;
    captureRace.secondKeyReady = secondKeyReady;
    const firstEntered = deferred();
    captureRace.firstEntered = firstEntered;
    captureRace.enabled = true;
    const actualCapture = snapshotService.captureWorktreeSnapshot;
    vi.spyOn(snapshotService, 'captureWorktreeSnapshot').mockImplementation(
      async (options) => {
        await captureGate.promise;
        return actualCapture(options);
      },
    );
    vi.mock(
      '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js',
      async (importOriginal) => {
        const actual =
          await importOriginal<
            typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js')
          >();
        return {
          ...actual,
          withWorktreeSnapshotAnchorOp: async <T>(
            repoDir: string,
            operation: (repoCommonDir?: string) => Promise<T>,
          ): Promise<T> => {
            await actual.worktreeSnapshotAnchorKey(repoDir);
            captureRace.calls += 1;
            if (captureRace.enabled && captureRace.calls === 2) {
              captureRace.secondKeyReady?.resolve();
            }
            return actual.withWorktreeSnapshotAnchorOp(
              repoDir,
              async (repoCommonDir) => {
                if (captureRace.enabled && captureRace.calls === 1) {
                  captureRace.firstEntered?.resolve();
                }
                return operation(repoCommonDir);
              },
            );
          },
        };
      },
    );
    const plan = await cleanup.preclassifyWorktreeCleanup(
      target.service,
      first.id,
      target.repo,
    );
    expect(plan).not.toBeNull();
    if (!plan) throw new Error('Missing cleanup plan fixture');
    const removal = cleanup.executeWorktreeCleanup(plan, {
      beforePhysicalRemoval: async () => false,
    });
    await firstEntered.promise;
    let secondRan = false;
    const second = anchorLock.withWorktreeSnapshotAnchorOp(
      target.repo,
      async () => {
        secondRan = true;
      },
    );
    await secondKeyReady.promise;
    expect(secondRan).toBe(false);
    captureGate.resolve();
    await removal;
    await second;
    expect(secondRan).toBe(true);
    expect(fs.existsSync(first.worktreePath)).toBe(true);
  });
});
