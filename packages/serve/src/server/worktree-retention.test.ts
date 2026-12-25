/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  readWorktreeSessionStrict,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import {
  GitWorktreeService,
  WORKTREE_SESSION_FILE,
  writeWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { selectWorktreeSnapshot } from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { type RetentionFailureBackoff } from './worktree-retention.js';
import {
  configureRetention,
  expectRetainedSnapshot,
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  historicalRemovalWithoutBinding,
  snapshotFiles,
  useWorktreeRetentionFixture,
} from './__tests__/worktree-retention-fixture.js';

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
const appearingDirectory = vi.hoisted(() => ({
  worktreePath: undefined as string | undefined,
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
      selectWorktreeSnapshot: vi.fn(
        async (
          options: Parameters<typeof actual.selectWorktreeSnapshot>[0],
        ) => {
          const result = await actual.selectWorktreeSnapshot(options);
          if (result && appearingDirectory.worktreePath) {
            fs.mkdirSync(appearingDirectory.worktreePath, { recursive: true });
            appearingDirectory.worktreePath = undefined;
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
    appearingDirectory.worktreePath = undefined;
  },
  onState: (state) => {
    root = state.root;
  },
});

describe('worktree retention with real repositories', () => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

  it('sweeps primary and secondary roots independently and snapshots a pristine checkout', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const secondary = makeRetentionRepo(root, 'secondary');
    configureRetention(primary, 1);
    configureRetention(secondary, 1);
    const registry = createWorkspaceRegistry([
      primary.runtime,
      secondary.runtime,
    ]);
    const primaryOld = await makeRetainedSession(primary, {
      slug: 'old-pristine',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const primaryNew = await makeRetainedSession(primary, {
      slug: 'new-dirty',
      dirty: true,
      activity: '2026-01-02T00:00:00.000Z',
    });
    const secondaryOld = await makeRetainedSession(secondary, {
      slug: 'secondary-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const secondaryNew = await makeRetainedSession(secondary, {
      slug: 'secondary-new',
      activity: '2026-01-02T00:00:00.000Z',
    });

    expect((await sweep(primary, registry)).removed).toEqual([primaryOld.id]);
    expect((await sweep(secondary, registry)).removed).toEqual([
      secondaryOld.id,
    ]);

    await expectRetainedSnapshot(primary, primaryOld);
    await expectRetainedSnapshot(secondary, secondaryOld);
    expect(fs.existsSync(primaryNew.worktreePath)).toBe(true);
    expect(fs.existsSync(secondaryNew.worktreePath)).toBe(true);
    for (const session of [primaryNew, secondaryNew]) {
      const read = await readWorktreeSessionStrict(session.sidecarPath);
      expect(read.state).toBe('valid');
      if (read.state === 'valid') {
        expect(read.session.worktreeRemoved).toBeUndefined();
      }
    }
  });

  it('reconciles an exact retained pair after a historical record-write failure', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const { session, archiveKey } = await historicalRemovalWithoutBinding(
      target,
      'historical-missing-binding',
    );
    const pair = snapshotFiles(path.dirname(session.sidecarPath), session.id);
    const originalPairBytes = pair.map((file) =>
      fs.readFileSync(path.join(path.dirname(session.sidecarPath), file)),
    );

    failedJsonWrite.filePath = session.sidecarPath;
    await sweep(target);
    const beforeRecovery = await readWorktreeSessionStrict(session.sidecarPath);
    expect(beforeRecovery.state).toBe('valid');
    if (beforeRecovery.state === 'valid') {
      expect(beforeRecovery.session.worktreeRemoved).toBeUndefined();
    }
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual(pair);
    expect(fs.existsSync(session.worktreePath)).toBe(false);

    failedJsonWrite.filePath = undefined;
    const reconciled = await sweep(target);
    expect(reconciled.skipped).toContain(
      `worktree removal record reconciled from snapshot: ${session.id}`,
    );

    let current = await readWorktreeSessionStrict(session.sidecarPath);
    expect(current.state).toBe('valid');
    if (current.state === 'valid') {
      expect(current.session.worktreeRemoved).toEqual({ archiveKey });
    }
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual(pair);
    expect(fs.existsSync(session.worktreePath)).toBe(false);

    const repeated = await sweep(target);
    expect(repeated.skipped).not.toContain(
      `worktree removal record reconciled from snapshot: ${session.id}`,
    );
    current = await readWorktreeSessionStrict(session.sidecarPath);
    expect(current.state).toBe('valid');
    if (current.state === 'valid') {
      expect(current.session.worktreeRemoved).toEqual({ archiveKey });
    }
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual(pair);
    expect(
      pair.map((file) =>
        fs.readFileSync(path.join(path.dirname(session.sidecarPath), file)),
      ),
    ).toEqual(originalPairBytes);
  });

  it('does not bind a target that appears during snapshot selection', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const { session } = await historicalRemovalWithoutBinding(
      target,
      'target-appears-during-selection',
    );
    const pair = snapshotFiles(path.dirname(session.sidecarPath), session.id);
    appearingDirectory.worktreePath = session.worktreePath;

    const report = await sweep(target);

    expect(appearingDirectory.worktreePath).toBeUndefined();
    expect(fs.statSync(session.worktreePath).isDirectory()).toBe(true);
    expect(report.skipped).not.toContain(
      `worktree removal record reconciled from snapshot: ${session.id}`,
    );
    const current = await readWorktreeSessionStrict(session.sidecarPath);
    expect(current.state).toBe('valid');
    if (current.state === 'valid') {
      expect(current.session.worktreeRemoved).toBeUndefined();
    }
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual(pair);
  });

  it.each([
    'another-workspace',
    'occupied-directory',
    'coordinate-mismatch',
    'corrupt-pair',
    'conflicting-owner',
  ] as const)(
    'does not reconcile a retained pair after %s',
    async (scenario) => {
      const target = makeRetentionRepo(root, 'primary');
      configureRetention(target, 1);
      const { session, archiveKey } = await historicalRemovalWithoutBinding(
        target,
        `historical-${scenario}`,
      );
      let registry = createWorkspaceRegistry([target.runtime]);
      if (scenario === 'another-workspace') {
        const other = makeRetentionRepo(root, 'secondary');
        registry = createWorkspaceRegistry([target.runtime, other.runtime]);
        await writeWorktreeSession(session.sidecarPath, {
          ...session.sidecar,
          workspaceCwd: other.repo,
        });
      } else if (scenario === 'occupied-directory') {
        fs.mkdirSync(session.worktreePath, { recursive: true });
      } else if (scenario === 'coordinate-mismatch') {
        await writeWorktreeSession(session.sidecarPath, {
          ...session.sidecar,
          worktreePath: path.join(
            path.dirname(session.worktreePath),
            'unexpected-coordinate',
          ),
        });
      } else if (scenario === 'corrupt-pair') {
        fs.writeFileSync(
          path.join(
            path.dirname(session.sidecarPath),
            `${archiveKey.slice(0, -'.tar.gz'.length)}.json`,
          ),
          '{corrupt',
        );
      } else {
        const other = await makeRetainedSession(target, {
          slug: 'other-owner-control',
        });
        await writeWorktreeSession(other.sidecarPath, {
          ...other.sidecar,
          worktreePath: session.worktreePath,
        });
      }
      const pair = snapshotFiles(path.dirname(session.sidecarPath), session.id);

      await sweep(target, registry);

      const current = await readWorktreeSessionStrict(session.sidecarPath);
      expect(current.state).toBe('valid');
      if (current.state === 'valid') {
        expect(current.session.worktreeRemoved).toBeUndefined();
      }
      expect(
        snapshotFiles(path.dirname(session.sidecarPath), session.id),
      ).toEqual(pair);
      if (scenario === 'corrupt-pair') {
        expect(
          fs.readFileSync(
            path.join(
              path.dirname(session.sidecarPath),
              `${archiveKey.slice(0, -'.tar.gz'.length)}.json`,
            ),
            'utf8',
          ),
        ).toBe('{corrupt');
      }
    },
  );

  it('sweeps the oldest excess checkouts before newer excess checkouts', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const oldest = await makeRetainedSession(target, {
      slug: 'oldest',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const middle = await makeRetainedSession(target, {
      slug: 'middle',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-03T00:00:00.000Z',
    });

    expect((await sweep(target)).removed).toEqual([oldest.id, middle.id]);
    for (const session of [oldest, middle]) {
      await expectRetainedSnapshot(target, session);
    }
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('backs off a candidate whose capture fails instead of retrying every sweep', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const failing = await makeRetainedSession(target, {
      slug: 'failing-capture',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'failing-capture-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const backoff = new Map<string, RetentionFailureBackoff>();
    captureGate.fails = true;

    const first = await sweep(target, undefined, backoff);
    expect(first.removed).toEqual([]);
    expect(first.skipped).toEqual([failing.id]);
    expect(fs.existsSync(failing.worktreePath)).toBe(true);
    const record = backoff.get(failing.id);
    expect(record?.failures).toBe(1);
    expect(record?.retryAt).toBeGreaterThan(Date.now());

    // The next sweep inside the backoff window skips the candidate without
    // re-attempting the capture.
    const second = await sweep(target, undefined, backoff);
    expect(second.removed).toEqual([]);
    expect(second.skipped).toEqual([]);
    expect(second.issues).toEqual([]);
    expect(backoff.get(failing.id)?.failures).toBe(1);

    // Once the window expires the candidate is retried, and a successful
    // removal clears the failure record.
    vi.spyOn(Date, 'now').mockReturnValue(record!.retryAt);
    captureGate.fails = false;
    const third = await sweep(target, undefined, backoff);
    expect(third.removed).toEqual([failing.id]);
    expect(backoff.has(failing.id)).toBe(false);
    await expectRetainedSnapshot(target, failing);
  });

  it('grows the backoff delay exponentially and saturates at the maximum', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const failing = await makeRetainedSession(target, {
      slug: 'backoff-ladder',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'backoff-ladder-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const backoff = new Map<string, RetentionFailureBackoff>();
    captureGate.fails = true;

    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    // failures 1→2→3 double the window: 60 s, 120 s, 240 s.
    for (const [expected, delay] of [
      [1, 60_000],
      [2, 120_000],
      [3, 240_000],
    ] as const) {
      await sweep(target, undefined, backoff);
      const record = backoff.get(failing.id)!;
      expect(record.failures).toBe(expected);
      expect(record.retryAt - now).toBe(delay);
      now = record.retryAt;
    }

    // failures 4→5 keep doubling; 6→7 hit the 30-minute cap and stay there.
    for (const delay of [480_000, 960_000, 1_800_000, 1_800_000]) {
      await sweep(target, undefined, backoff);
      const record = backoff.get(failing.id)!;
      expect(record.retryAt - now).toBe(delay);
      now = record.retryAt;
    }
  });

  it('logs each backoff escalation but stays silent while suppressed', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const failing = await makeRetainedSession(target, {
      slug: 'backoff-log',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'backoff-log-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const backoff = new Map<string, RetentionFailureBackoff>();
    captureGate.fails = true;

    const stderrWrite = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    const escalationLines = () =>
      stderrWrite.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('backed off'));

    await sweep(target, undefined, backoff);
    const first = escalationLines();
    expect(first).toHaveLength(1);
    expect(first[0]).toContain(failing.id);
    expect(first[0]).toContain('failures=1');

    // The in-window sweep is suppressed and must not emit another notice.
    stderrWrite.mockClear();
    await sweep(target, undefined, backoff);
    expect(escalationLines()).toHaveLength(0);

    stderrWrite.mockRestore();
  });

  it('backs off a checkout whose removal keeps failing', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const failing = await makeRetainedSession(target, {
      slug: 'failing-removal',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'failing-removal-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    vi.spyOn(
      GitWorktreeService.prototype,
      'removeUserWorktree',
    ).mockImplementation(async () => ({
      success: false,
      error: 'injected removal failure',
    }));
    const backoff = new Map<string, RetentionFailureBackoff>();

    const first = await sweep(target, undefined, backoff);
    expect(first.removed).toEqual([]);
    expect(first.skipped).toEqual([failing.id]);
    expect(fs.existsSync(failing.worktreePath)).toBe(true);
    expect(backoff.get(failing.id)?.failures).toBe(1);
    expect(backoff.get(failing.id)?.retryAt).toBeGreaterThan(Date.now());

    // The next in-window sweep must not re-capture the still-present checkout.
    const second = await sweep(target, undefined, backoff);
    expect(second.removed).toEqual([]);
    expect(second.skipped).toEqual([]);
    expect(second.issues).toEqual([]);
    expect(backoff.get(failing.id)?.failures).toBe(1);
  });

  it('keeps a backoff entry when a candidate is only transiently ineligible', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const failing = await makeRetainedSession(target, {
      slug: 'transiently-ineligible',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'transiently-ineligible-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const backoff = new Map<string, RetentionFailureBackoff>();
    captureGate.fails = true;

    await sweep(target, undefined, backoff);
    expect(backoff.get(failing.id)?.failures).toBe(1);

    // A pinned session leaves candidates for one sweep without its sidecar
    // disappearing; the accumulated backoff must survive that sweep.
    const isPinned = SessionOrganizationService.prototype.isSessionPinnedStrict;
    const pinSpy = vi
      .spyOn(SessionOrganizationService.prototype, 'isSessionPinnedStrict')
      .mockImplementation(async function (
        this: SessionOrganizationService,
        sessionId: string,
      ) {
        if (sessionId === failing.id) return true;
        return isPinned.call(this, sessionId);
      });
    try {
      const pinned = await sweep(target, undefined, backoff);
      expect(pinned.removed).toEqual([]);
      expect(backoff.get(failing.id)?.failures).toBe(1);
    } finally {
      pinSpy.mockRestore();
    }

    // Once eligible again, the in-window sweep is still suppressed.
    const restored = await sweep(target, undefined, backoff);
    expect(restored.removed).toEqual([]);
    expect(restored.skipped).toEqual([]);
    expect(backoff.get(failing.id)?.failures).toBe(1);
  });

  it('sheds a backoff entry once its session sidecar disappears', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const failing = await makeRetainedSession(target, {
      slug: 'sidecar-gone',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'sidecar-gone-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const backoff = new Map<string, RetentionFailureBackoff>();
    captureGate.fails = true;

    await sweep(target, undefined, backoff);
    expect(backoff.get(failing.id)?.failures).toBe(1);

    // Remove the sidecar out of band; the now-orphaned entry must be shed.
    fs.rmSync(failing.sidecarPath);
    await sweep(target, undefined, backoff);
    expect(backoff.has(failing.id)).toBe(false);
  });

  it('sheds a backoff entry once its retry window exceeds the maximum', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const failing = await makeRetainedSession(target, {
      slug: 'stale-backoff',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'stale-backoff-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const backoff = new Map<string, RetentionFailureBackoff>();
    captureGate.fails = true;

    await sweep(target, undefined, backoff);
    const record = backoff.get(failing.id);
    expect(record?.failures).toBe(1);

    // Pin the session so the sweep does not re-attempt (and re-record) the
    // failure; a still-eligible candidate would be retried and re-added.
    const isPinned = SessionOrganizationService.prototype.isSessionPinnedStrict;
    const pinSpy = vi
      .spyOn(SessionOrganizationService.prototype, 'isSessionPinnedStrict')
      .mockImplementation(async function (
        this: SessionOrganizationService,
        sessionId: string,
      ) {
        if (sessionId === failing.id) return true;
        return isPinned.call(this, sessionId);
      });
    try {
      // RETENTION_FAILURE_BACKOFF_MAX_MS (worktree-retention.ts:67) is 30 min.
      vi.spyOn(Date, 'now').mockReturnValue(record!.retryAt + 30 * 60_000);
      await sweep(target, undefined, backoff);
      expect(backoff.has(failing.id)).toBe(false);
    } finally {
      pinSpy.mockRestore();
    }
  });

  it.each(['another-session', 'missing'] as const)(
    'does not let a newest checkout whose marker is %s displace a healthy retained checkout',
    async (markerState) => {
      const target = makeRetentionRepo(root, 'primary');
      configureRetention(target, 1);
      const evicted = await makeRetainedSession(target, {
        slug: 'older-evicted',
        activity: '2026-01-01T00:00:00.000Z',
      });
      const retained = await makeRetainedSession(target, {
        slug: 'healthy-retained',
        activity: '2026-01-02T00:00:00.000Z',
      });
      const invalidNewest = await makeRetainedSession(target, {
        slug: 'invalid-newest',
        activity: '2026-01-03T00:00:00.000Z',
      });
      const marker = path.join(
        invalidNewest.worktreePath,
        WORKTREE_SESSION_FILE,
      );
      if (markerState === 'missing') {
        fs.rmSync(marker);
      } else {
        fs.rmSync(marker);
        await writeWorktreeSessionMarker(
          invalidNewest.worktreePath,
          'another-session',
        );
      }

      expect((await sweep(target)).removed).toEqual([evicted.id]);

      await expectRetainedSnapshot(target, evicted);
      expect(fs.existsSync(retained.worktreePath)).toBe(true);
      expect(fs.existsSync(invalidNewest.worktreePath)).toBe(true);
      const read = await readWorktreeSessionStrict(retained.sidecarPath);
      expect(read.state).toBe('valid');
      if (read.state === 'valid') {
        expect(read.session.worktreeRemoved).toBeUndefined();
      }
    },
  );
});
