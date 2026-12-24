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
import { SnapshotAnchorRestoreError } from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';
import * as cleanup from './worktree-orphan-cleanup.js';
import * as anchorCleanup from './worktree-snapshot-anchor-cleanup.js';

const roots: string[] = [];

afterEach(() => {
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
          reject(new Error('cross-request anchor cleanup did not settle'));
        }, 5000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function restoreError(repoDir: string, sessionId: string) {
  return new SnapshotAnchorRestoreError(
    repoDir,
    `refs/qwen-worktree-snapshots/${sessionId}`,
    sessionId,
    '0'.repeat(40),
    new Error('restore failed'),
  );
}

function writeActiveTranscript(
  service: { getChatsDirForArchiveState: (state: 'active') => string },
  id: string,
  cwd: string,
): void {
  const dir = service.getChatsDirForArchiveState('active');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${id}.jsonl`),
    `${JSON.stringify({
      uuid: `u-${id}`,
      parentUuid: null,
      sessionId: id,
      timestamp: '2026-12-24T14:00:00.000Z',
      type: 'user',
      cwd,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    })}\n`,
  );
}

function gatePreclassify() {
  let count = 0;
  const firstRead = deferred();
  const secondRead = deferred();
  const allowFirst = deferred();
  const allowSecond = deferred();
  const actual = cleanup.preclassifyWorktreeCleanup;
  vi.spyOn(cleanup, 'preclassifyWorktreeCleanup').mockImplementation(
    async (...args) => {
      const plan = await actual(...args);
      if (plan) {
        count += 1;
        if (count === 1) {
          firstRead.resolve();
          await secondRead.promise;
          await allowFirst.promise;
        } else if (count === 2) {
          secondRead.resolve();
          await allowSecond.promise;
        }
      }
      return plan;
    },
  );
  return { firstRead, secondRead, allowFirst, allowSecond };
}

describe('cross-request snapshot-anchor release failures', () => {
  it('waits for a cross-request single release and attributes its failure to the original request', async () => {
    roots.push(fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cross-anchor-1-')));
    const target = makeRetentionRepo(roots.at(-1)!, 'primary');
    const a = await makeRetainedSession(target, {
      slug: 'cross-a',
      dirty: false,
    });
    const bId = randomUUID();
    writeActiveTranscript(target.service, bId, target.repo);
    const coordinator = new SessionArchiveCoordinator();
    const failure = restoreError(target.repo, a.id);
    const singleStarted = deferred();
    const releaseSingle = deferred();
    const singleSpy = vi
      .spyOn(anchorCleanup, 'releaseDetachedSnapshotAnchorIfUnused')
      .mockImplementation(async () => {
        singleStarted.resolve();
        await releaseSingle.promise;
        throw failure;
      });
    vi.spyOn(
      anchorCleanup,
      'releaseDetachedSnapshotAnchorsIfUnused',
    ).mockResolvedValue(undefined);
    const gates = gatePreclassify();
    const aDeferred = deferred();
    const actualDefer =
      anchorCleanup.WorktreeAnchorReleaseCoordinator.prototype
        .releaseOrDeferLockedSession;
    vi.spyOn(
      anchorCleanup.WorktreeAnchorReleaseCoordinator.prototype,
      'releaseOrDeferLockedSession',
    ).mockImplementation(async function (
      this: anchorCleanup.WorktreeAnchorReleaseCoordinator,
      sessionId,
      lockKey,
      repoDir,
      releaseLock,
    ) {
      const result = await actualDefer.call(
        this,
        sessionId,
        lockKey,
        repoDir,
        releaseLock,
      );
      if (sessionId === a.id && result) aDeferred.resolve();
      return result;
    });
    const bGate = deferred();

    const first = runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [a.id, bId],
        service: target.service,
        bridge: {
          closeSession: async (id) => {
            if (id === bId) await bGate.promise;
          },
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );
    await gates.firstRead.promise;
    const second = runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [a.id],
        service: target.service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );
    await gates.secondRead.promise;
    gates.allowFirst.resolve();
    await aDeferred.promise;
    gates.allowSecond.resolve();
    await singleStarted.promise;
    bGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setImmediate(resolve));
    releaseSingle.resolve();

    const [firstResult, secondResult] = await withDeadline(
      Promise.all([first, second]),
    );
    expect(firstResult.removed.sort()).toEqual([a.id, bId].sort());
    expect(firstResult.errors.map((entry) => entry.sessionId)).toEqual([a.id]);
    expect(firstResult.errors[0]?.error).toContain(
      'Failed to restore snapshot ref',
    );
    expect(secondResult.notFound).toEqual([a.id]);
    expect(secondResult.errors).toEqual([]);
    expect(singleSpy).toHaveBeenCalledOnce();
  });

  it('revokes shared deferred callbacks before group release to avoid duplicate single releases', async () => {
    roots.push(fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cross-anchor-2-')));
    const target = makeRetentionRepo(roots.at(-1)!, 'primary');
    const a = await makeRetainedSession(target, {
      slug: 'cross-a',
      dirty: false,
    });
    const coordinator = new SessionArchiveCoordinator();
    const failure = restoreError(target.repo, a.id);
    const groupStarted = deferred();
    const releaseGroup = deferred();
    const singleCalled = deferred();
    const singleGate = deferred();
    vi.spyOn(
      anchorCleanup,
      'releaseDetachedSnapshotAnchorsIfUnused',
    ).mockImplementation(async () => {
      groupStarted.resolve();
      await releaseGroup.promise;
      throw failure;
    });
    const singleSpy = vi
      .spyOn(anchorCleanup, 'releaseDetachedSnapshotAnchorIfUnused')
      .mockImplementation(async () => {
        singleCalled.resolve();
        await singleGate.promise;
        throw failure;
      });
    const gates = gatePreclassify();

    const first = runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [a.id],
        service: target.service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );
    await gates.firstRead.promise;
    const second = runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [a.id],
        service: target.service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );
    await gates.secondRead.promise;
    gates.allowFirst.resolve();
    await groupStarted.promise;
    gates.allowSecond.resolve();
    await Promise.race([
      singleCalled.promise,
      new Promise((resolve) => setTimeout(resolve, 25)),
    ]);
    releaseGroup.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    singleGate.resolve();

    const [firstResult, secondResult] = await withDeadline(
      Promise.all([first, second]),
    );
    expect(firstResult.removed).toEqual([a.id]);
    expect(firstResult.errors.map((entry) => entry.sessionId)).toEqual([a.id]);
    expect(firstResult.errors[0]?.error).toContain(
      'Failed to restore snapshot ref',
    );
    expect(secondResult.notFound).toEqual([a.id]);
    expect(secondResult.errors).toEqual([]);
    expect(singleSpy).not.toHaveBeenCalled();
  });
});
