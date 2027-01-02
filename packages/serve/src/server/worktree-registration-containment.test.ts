/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import { acquireWorktreeOwnershipOp } from './worktree-ownership-op.js';
import { withWorkspaceRegistrationContainment } from './worktree-registration-containment.js';

const ownershipSpy = vi.hoisted(() => ({
  acquire: vi.fn(),
  arrivals: [] as string[],
  onFirstArrival: undefined as (() => void) | undefined,
}));

vi.mock('./worktree-ownership-op.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./worktree-ownership-op.js')>();
  ownershipSpy.acquire.mockImplementation((key: string) => {
    // The real acquire enqueues on the FIFO tail synchronously, before its
    // first await, so returning from this call proves the caller owns its
    // queue slot. Two publications started together otherwise race through
    // their async marker walk and reach the tail in either order.
    const pending = actual.acquireWorktreeOwnershipOp(key);
    ownershipSpy.arrivals.push(key);
    if (ownershipSpy.arrivals.length === 1) {
      ownershipSpy.onFirstArrival?.();
    }
    return pending;
  });
  return { ...actual, acquireWorktreeOwnershipOp: ownershipSpy.acquire };
});

describe('workspace registration containment', () => {
  let root: string;

  beforeEach(() => {
    ownershipSpy.arrivals.length = 0;
    ownershipSpy.onFirstArrival = undefined;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-reg-containment-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('serializes concurrent publications with checkout cleanup ownership', async () => {
    const base = makeRetentionRepo(root, 'reg-lock');
    const retained = await makeRetainedSession(base, {
      slug: 'reg-lock',
      dirty: true,
    });
    const nested = path.join(retained.worktreePath, 'packages', 'inner');
    fs.mkdirSync(nested, { recursive: true });
    const release = await acquireWorktreeOwnershipOp(
      fs.realpathSync(retained.worktreePath),
    );
    ownershipSpy.arrivals.length = 0;
    const events: string[] = [];
    let arrivalTimer!: NodeJS.Timeout;
    const firstInQueue = new Promise<void>((resolve) => {
      ownershipSpy.onFirstArrival = resolve;
    });
    const first = withWorkspaceRegistrationContainment(nested, () => {
      events.push('first');
    });
    const queued = await Promise.race([
      firstInQueue.then(() => true),
      new Promise<boolean>((resolve) => {
        arrivalTimer = setTimeout(() => resolve(false), 5000);
      }),
    ]);
    clearTimeout(arrivalTimer);
    expect(queued).toBe(true);
    const second = withWorkspaceRegistrationContainment(nested, () => {
      events.push('second');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).toEqual([]);
    events.push('release');
    release();
    await Promise.all([first, second]);
    expect(events).toEqual(['release', 'first', 'second']);
  });

  it('rejects publication when the workspace directory vanished while waiting', async () => {
    const base = makeRetentionRepo(root, 'reg-vanish');
    const retained = await makeRetainedSession(base, {
      slug: 'reg-vanish',
      dirty: true,
    });
    const nested = path.join(retained.worktreePath, 'packages', 'inner');
    fs.mkdirSync(nested, { recursive: true });
    const release = await acquireWorktreeOwnershipOp(
      fs.realpathSync(retained.worktreePath),
    );
    const pending = withWorkspaceRegistrationContainment(nested, () => {});
    fs.rmSync(nested, { recursive: true, force: true });
    release();
    await expect(pending).rejects.toThrow(
      'workspace directory vanished before registration',
    );
  });

  it('still serializes and rejects after a concurrent removal unlinks the marker before its subdirectories (R4-3)', async () => {
    const base = makeRetentionRepo(root, 'reg-marker-gone');
    const retained = await makeRetainedSession(base, {
      slug: 'reg-marker-gone',
      dirty: true,
    });
    const nested = path.join(retained.worktreePath, 'packages', 'zzz-nested');
    fs.mkdirSync(nested, { recursive: true });
    const release = await acquireWorktreeOwnershipOp(
      fs.realpathSync(retained.worktreePath),
    );
    // Simulate git worktree remove / fs.rm deleting `.qwen-session` while
    // subdirectories are still present and the cleanup op still owns the lock.
    fs.rmSync(path.join(retained.worktreePath, '.qwen-session'), {
      force: true,
    });
    let published = false;
    const pending = withWorkspaceRegistrationContainment(nested, () => {
      published = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(published).toBe(false);
    fs.rmSync(nested, { recursive: true, force: true });
    release();
    await expect(pending).rejects.toThrow(
      'workspace directory vanished before registration',
    );
    expect(published).toBe(false);
  });

  it('rejects an already-vanished unmarked directory while publishing a present unmarked directory (R4-3)', async () => {
    const present = path.join(root, 'present-unmarked');
    const vanished = path.join(root, 'vanished-unmarked');
    fs.mkdirSync(present, { recursive: true });

    await expect(
      withWorkspaceRegistrationContainment(present, () => 'ok'),
    ).resolves.toBe('ok');
    await expect(
      withWorkspaceRegistrationContainment(vanished, () => 'should-not-run'),
    ).rejects.toThrow('workspace directory vanished before registration');
  });
});
