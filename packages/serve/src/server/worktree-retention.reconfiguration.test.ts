/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import {
  GitWorktreeService,
  WORKTREE_SESSION_FILE,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { preclassifyWorktreeCleanup } from './worktree-orphan-cleanup.js';
import * as worktreeOwnership from './worktree-ownership-op.js';
import { type RetentionFailureBackoff } from './worktree-retention.js';
import {
  configureRetention,
  expectRetainedSnapshot,
  makeRetainedSession,
  makeRetentionRepo,
  type RetentionTestRuntime,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import { useWorktreeRetentionFixture } from './__tests__/worktree-retention-fixture.js';

const failedJsonWrite = vi.hoisted(() => ({
  filePath: undefined as string | undefined,
  failAfterWrite: false,
  threwAfterWrite: false,
}));
vi.mock(
  '@qwen-code/qwen-code-core/utils/atomicFileWrite.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/atomicFileWrite.js')
      >();
    return {
      ...actual,
      atomicWriteJSON: vi.fn(
        async (
          filePath: string,
          data: unknown,
          options?: Parameters<typeof actual.atomicWriteJSON>[2],
        ) => {
          if (filePath === failedJsonWrite.filePath) {
            if (failedJsonWrite.failAfterWrite) {
              failedJsonWrite.filePath = undefined;
              failedJsonWrite.failAfterWrite = false;
              failedJsonWrite.threwAfterWrite = true;
              await actual.atomicWriteJSON(filePath, data, options);
              throw new Error('injected post-write persistence failure');
            }
            throw new Error('injected binding persistence failure');
          }
          return actual.atomicWriteJSON(filePath, data, options);
        },
      ),
    };
  },
);
const captureGate = vi.hoisted(() => ({
  barrier: undefined as
    | { captured: () => void; release: Promise<void> }
    | undefined,
  fails: false,
}));
vi.mock(
  '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
      >();
    const capture = actual.captureWorktreeSnapshot;
    return {
      ...actual,
      captureWorktreeSnapshot: vi.fn(
        async (
          options: Parameters<typeof actual.captureWorktreeSnapshot>[0],
        ) => {
          if (captureGate.fails) {
            throw new Error('injected capture failure');
          }
          const result = await capture(options);
          if (captureGate.barrier) {
            captureGate.barrier.captured();
            await captureGate.barrier.release;
          }
          return result;
        },
      ),
    };
  },
);
let root: string;
const { sweep } = useWorktreeRetentionFixture({
  onBeforeEach: () => {
    failedJsonWrite.filePath = undefined;
    failedJsonWrite.failAfterWrite = false;
    failedJsonWrite.threwAfterWrite = false;
    captureGate.barrier = undefined;
    captureGate.fails = false;
  },
  onState: (state) => {
    root = state.root;
  },
});

describe('worktree retention — post-binding guards and live reconfiguration', () => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

  it('preserves checkouts when the pin store is unreadable and settings are corrupt', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const old = await makeRetainedSession(target, {
      slug: 'old-eligible',
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'newer',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const storePath = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      new SessionOrganizationService(target.repo).getStorePath(),
    );
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, '{bad-json');
    const invalidPin = await sweep(target);
    expect(invalidPin.removed).toEqual([]);
    expect(invalidPin.issues.length).toBeGreaterThan(0);
    expect(fs.existsSync(old.worktreePath)).toBe(true);

    configureRetention(target, 'raw');
    await expect(sweep(target)).rejects.toThrow();
    const settings = path.join(target.repo, '.qwen', 'settings.json');
    expect(fs.readFileSync(settings, 'utf8')).toBe('{not-json');
    expect(fs.existsSync(old.worktreePath)).toBe(true);
  });

  it('sweeps a standalone monorepo subdirectory workspace without aborting on root mismatch', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const subdir = path.join(primary.repo, 'packages', 'app');
    fs.mkdirSync(subdir, { recursive: true });
    const subRuntime = {
      ...primary.runtime,
      workspaceCwd: subdir,
    };
    const subTarget: RetentionTestRuntime = {
      ...primary,
      repo: subdir,
      runtime: subRuntime,
      service: createWorkspaceRuntimeSessionService(subRuntime),
      git: new GitWorktreeService(subdir),
    };
    configureRetention(subTarget, 1);
    const oldest = await makeRetainedSession(subTarget, {
      slug: 'subdir-oldest',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(subTarget, {
      slug: 'subdir-newest',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const outcome = await sweep(subTarget);

    expect(outcome.issues).toEqual([]);
    expect(outcome.removed).toEqual([oldest.id]);
    expect(fs.existsSync(oldest.worktreePath)).toBe(false);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
    await expectRetainedSnapshot(subTarget, oldest);
  });

  it('clears the persisted attempt binding when a post-binding guard throws before physical removal', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'post-binding-guard-throw',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'post-binding-guard-throw-newer',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const isPinned = SessionOrganizationService.prototype.isSessionPinnedStrict;
    const removeSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'removeUserWorktree',
    );
    let threwAfterBinding = false;
    vi.spyOn(
      SessionOrganizationService.prototype,
      'isSessionPinnedStrict',
    ).mockImplementation(async function (
      this: SessionOrganizationService,
      sessionId: string,
    ) {
      if (!threwAfterBinding && sessionId === session.id) {
        const state = await readWorktreeSessionStrict(session.sidecarPath);
        if (
          state.state === 'valid' &&
          state.session.worktreeRemoved !== undefined
        ) {
          threwAfterBinding = true;
          throw new Error('injected post-binding guard exception');
        }
      }
      return isPinned.call(this, sessionId);
    });

    const outcome = await sweep(target);

    expect(threwAfterBinding).toBe(true);
    expect(outcome.removed).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    const after = await readWorktreeSessionStrict(session.sidecarPath);
    expect(after.state).toBe('valid');
    if (after.state === 'valid') {
      expect(after.session.worktreeRemoved).toBeUndefined();
    }
  });

  it('backs off an errored preserve whose binding cannot be cleared', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'errored-preserve-stuck-binding',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'errored-preserve-stuck-binding-newer',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const isPinned = SessionOrganizationService.prototype.isSessionPinnedStrict;
    const removeSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'removeUserWorktree',
    );
    let threwAfterBinding = false;
    vi.spyOn(
      SessionOrganizationService.prototype,
      'isSessionPinnedStrict',
    ).mockImplementation(async function (
      this: SessionOrganizationService,
      sessionId: string,
    ) {
      if (!threwAfterBinding && sessionId === session.id) {
        const state = await readWorktreeSessionStrict(session.sidecarPath);
        if (
          state.state === 'valid' &&
          state.session.worktreeRemoved !== undefined
        ) {
          threwAfterBinding = true;
          // The post-binding guard errored; drop the marker so the binding
          // clear's ownership re-check fails and it returns false instead of
          // clearing the persisted binding.
          fs.rmSync(path.join(session.worktreePath, WORKTREE_SESSION_FILE));
          throw new Error('injected post-binding guard exception');
        }
      }
      return isPinned.call(this, sessionId);
    });

    const backoff = new Map<string, RetentionFailureBackoff>();
    const outcome = await sweep(target, undefined, backoff);

    expect(threwAfterBinding).toBe(true);
    expect(outcome.removed).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    // The errored preserve is classified 'failed' rather than 'skipped' even
    // though the binding could not be cleared. The persisted binding itself
    // removes the session from the next sweep's candidates, so no re-capture
    // follows regardless of the label.
    expect(backoff.get(session.id)?.failures).toBe(1);
    expect(backoff.get(session.id)?.retryAt).toBeGreaterThan(Date.now());
  });

  it('clears a persisted attempt binding when post-write verification throws inside beforeRemoval', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'post-write-verify-throw',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'post-write-verify-throw-newer',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const removeSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'removeUserWorktree',
    );
    failedJsonWrite.filePath = session.sidecarPath;
    failedJsonWrite.failAfterWrite = true;
    failedJsonWrite.threwAfterWrite = false;

    const outcome = await sweep(target);

    expect(failedJsonWrite.threwAfterWrite).toBe(true);
    expect(outcome.removed).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    const after = await readWorktreeSessionStrict(session.sidecarPath);
    expect(after.state).toBe('valid');
    if (after.state === 'valid') {
      expect(after.session.worktreeRemoved).toBeUndefined();
    }
  });

  it.each(['draining', 'transitioning', 'blocked'] as const)(
    'refuses a shared root while a sibling workspace is %s',
    async (siblingState) => {
      const primary = makeRetentionRepo(root, 'primary');
      const sibling = makeRetentionRepo(root, 'secondary');
      configureRetention(primary, 1);
      const nestedDir = path.join(primary.repo, 'nested');
      fs.mkdirSync(nestedDir, { recursive: true });
      const siblingRuntime = {
        ...sibling.runtime,
        workspaceCwd: nestedDir,
      };
      const registry = createWorkspaceRegistry([
        primary.runtime,
        siblingRuntime,
      ]);
      const siblingEntry = registry.getManagedEntryByWorkspaceId(
        siblingRuntime.workspaceId,
      )!;
      if (siblingState === 'draining') {
        expect(registry.beginDrain(siblingRuntime)).toBe(true);
      } else if (siblingState === 'transitioning') {
        expect(registry.beginReplacement(siblingEntry, 'rev-2')).toBe(true);
      } else {
        expect(registry.beginReplacement(siblingEntry, 'rev-2')).toBe(true);
        registry.blockReplacement(siblingEntry, 'injected blocked state');
      }

      const old = await makeRetainedSession(primary, {
        slug: `shared-${siblingState}-old`,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(primary, {
        slug: `shared-${siblingState}-new`,
        activity: '2026-01-02T00:00:00.000Z',
      });

      const report = await sweep(primary, registry);

      expect(report.removed).toEqual([]);
      expect(report.skipped).toContain('management root is shared');
      expect(fs.existsSync(old.worktreePath)).toBe(true);
    },
  );

  it('stops an in-flight sweep when maxRetained becomes 0 instead of capturing every remaining candidate', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    configureRetention(primary, 1);
    const oldest = await makeRetainedSession(primary, {
      slug: 'disabled-mid-sweep-oldest',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const middle = await makeRetainedSession(primary, {
      slug: 'disabled-mid-sweep-middle',
      dirty: true,
      activity: '2026-01-02T00:00:00.000Z',
    });
    await makeRetainedSession(primary, {
      slug: 'disabled-mid-sweep-newest',
      activity: '2026-01-03T00:00:00.000Z',
    });
    // Disabling retention is the reported emergency mitigation. It must take
    // effect before the NEXT candidate's capture: on a large checkout each
    // capture is minutes of compression and hashing, and the sweep used to
    // run it only to refuse removal afterwards in beforePhysicalRemoval.
    const snapshotService = await import(
      '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js'
    );
    let captures = 0;
    const spy = vi
      .spyOn(snapshotService, 'captureWorktreeSnapshot')
      .mockImplementation(async () => {
        captures += 1;
        if (captures >= 1) configureRetention(primary, 0);
        return {
          snapshotPath: path.join(root, `injected-${captures}.tar.gz`),
          metaPath: path.join(root, `injected-${captures}.json`),
          checkoutMatchesCapture: true,
        };
      });

    try {
      const report = await sweep(primary);

      expect(captures).toBe(1);
      expect(report.removed).toEqual([]);
      expect(report.skipped).toContain('retention disabled during sweep');
      expect(fs.existsSync(oldest.worktreePath)).toBe(true);
      expect(fs.existsSync(middle.worktreePath)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('stops an in-flight sweep when maxRetained is raised instead of deleting remaining candidates against a stale plan (R1-2)', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    configureRetention(primary, 1);
    const oldest = await makeRetainedSession(primary, {
      slug: 'raised-mid-sweep-oldest',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const middle = await makeRetainedSession(primary, {
      slug: 'raised-mid-sweep-middle',
      dirty: true,
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(primary, {
      slug: 'raised-mid-sweep-newest',
      activity: '2026-01-03T00:00:00.000Z',
    });

    const snapshotService = await import(
      '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js'
    );
    const actualSnapshotService = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
    >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
    let captures = 0;
    const spy = vi
      .spyOn(snapshotService, 'captureWorktreeSnapshot')
      .mockImplementation(async (...args) => {
        captures += 1;
        const result = await actualSnapshotService.captureWorktreeSnapshot(
          ...args,
        );
        if (captures >= 1) configureRetention(primary, 5);
        return result;
      });
    try {
      const report = await sweep(primary);
      expect(captures).toBe(1);
      expect(report.removed).toEqual([oldest.id]);
      expect(report.skipped).toContain('retention limit changed during sweep');
      expect(fs.existsSync(oldest.worktreePath)).toBe(false);
      expect(fs.existsSync(middle.worktreePath)).toBe(true);
      expect(fs.existsSync(newest.worktreePath)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    { nextLimit: 0, reason: 'retention disabled during sweep' },
    { nextLimit: 5, reason: 'retention limit changed during sweep' },
  ] as const)(
    'aborts before capturing when maxRetained changes to $nextLimit while waiting on the cleanup lock',
    async ({ nextLimit, reason }) => {
      const primary = makeRetentionRepo(root, 'primary');
      configureRetention(primary, 1);
      const oldest = await makeRetainedSession(primary, {
        slug: `lock-wait-limit-${nextLimit}-oldest`,
        dirty: true,
        activity: '2026-01-01T00:00:00.000Z',
      });
      const middle = await makeRetainedSession(primary, {
        slug: `lock-wait-limit-${nextLimit}-middle`,
        dirty: true,
        activity: '2026-01-02T00:00:00.000Z',
      });
      const newest = await makeRetainedSession(primary, {
        slug: `lock-wait-limit-${nextLimit}-newest`,
        activity: '2026-01-03T00:00:00.000Z',
      });

      const plan = await preclassifyWorktreeCleanup(primary.service, oldest.id);
      expect(plan).toBeDefined();

      const snapshotService = await import(
        '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js'
      );
      let captures = 0;
      const captureSpy = vi
        .spyOn(snapshotService, 'captureWorktreeSnapshot')
        .mockImplementation(async () => {
          captures += 1;
          return {
            snapshotPath: path.join(root, `unexpected-${captures}.tar.gz`),
            metaPath: path.join(root, `unexpected-${captures}.json`),
            checkoutMatchesCapture: true,
          };
        });

      const origAcquire = worktreeOwnership.acquireWorktreeOwnershipOp;
      let callsForOldest = 0;
      let blockerPromise: Promise<() => void> | undefined;
      let releaseBlocker: (() => void) | undefined;
      let notifyQueued!: () => void;
      const queuedOnRemovalLock = new Promise<void>((resolve) => {
        notifyQueued = resolve;
      });
      const acquireSpy = vi
        .spyOn(worktreeOwnership, 'acquireWorktreeOwnershipOp')
        .mockImplementation(async (key) => {
          if (key === plan!.lockKey) {
            callsForOldest += 1;
            if (callsForOldest === 1) {
              // Call #1 happens during `collectEligible`. As soon as it
              // releases, take the real ownership lock so `removeRetainedCheckout`
              // (call #2, after the pre-lock `sweepLimit` check) genuinely waits
              // in the lock queue.
              const releaseCollect = await origAcquire(key);
              return () => {
                blockerPromise = origAcquire(key);
                releaseCollect();
              };
            }
            if (callsForOldest === 2) {
              const queued = origAcquire(key);
              notifyQueued();
              return queued;
            }
          }
          return origAcquire(key);
        });

      let released = false;
      const sweepPromise = sweep(primary);
      try {
        await queuedOnRemovalLock;
        releaseBlocker = await blockerPromise!;
        configureRetention(primary, nextLimit);
        releaseBlocker();
        released = true;

        const report = await sweepPromise;
        expect(captures).toBe(0);
        expect(report.removed).toEqual([]);
        expect(report.issues).toEqual([]);
        expect(report.skipped).toContain(reason);
        expect(fs.existsSync(oldest.worktreePath)).toBe(true);
        expect(fs.existsSync(middle.worktreePath)).toBe(true);
        expect(fs.existsSync(newest.worktreePath)).toBe(true);
        const archives = fs
          .readdirSync(path.dirname(oldest.sidecarPath))
          .filter((f) => f.endsWith('.worktree-snapshot.tar.gz'));
        expect(archives).toHaveLength(0);
      } finally {
        if (!released && blockerPromise) {
          (await blockerPromise)();
        }
        await sweepPromise.catch(() => undefined);
        captureSpy.mockRestore();
        acquireSpy.mockRestore();
      }
    },
  );

  it.each([false, null, 'off', []] as const)(
    'pauses retention instead of falling back to default when worktree settings is %j',
    async (invalidSection) => {
      const target = makeRetentionRepo(root, 'primary');
      const userSettings = path.join(target.home, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(userSettings), { recursive: true });
      fs.writeFileSync(
        userSettings,
        JSON.stringify({ worktree: { maxRetained: 0 } }),
      );
      const workspaceSettings = path.join(
        target.repo,
        '.qwen',
        'settings.json',
      );
      fs.mkdirSync(path.dirname(workspaceSettings), { recursive: true });
      fs.writeFileSync(
        workspaceSettings,
        JSON.stringify({ worktree: invalidSection }),
      );
      const old = await makeRetainedSession(target, {
        slug: `invalid-section-${String(invalidSection)}`,
        dirty: true,
        activity: '2026-01-01T00:00:00.000Z',
      });

      await expect(sweep(target)).rejects.toThrow(
        'worktree settings must be an object; retention is paused',
      );
      expect(fs.existsSync(old.worktreePath)).toBe(true);
    },
  );
});
