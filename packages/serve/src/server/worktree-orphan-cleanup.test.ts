/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Delegation coverage for `executeWorktreeCleanup`'s has-work gate
 * (#12758): the daemon reaper must consult the shared core predicate
 * (`worktreeHasWork`), so a checkout whose only content is git-ignored
 * is preserved while one holding only disposable build output stays
 * reaping. Real git fixture — the behavior under test is the exact
 * status argv, which a mocked stand-in cannot see.
 */

import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  GitWorktreeService,
  writeWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  readWorktreeSnapshotMeta,
  restoreWorktreeSnapshot,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  checkoutChangeDigestForTesting,
  executeWorktreeCleanup,
  type WorktreeCleanupPlan,
} from './worktree-orphan-cleanup.js';
import {
  git,
  setupOrphanCleanupFixture,
} from './__tests__/worktree-orphan-cleanup-fixture.js';

const sourceHashGate = vi.hoisted(() => ({
  active: undefined as
    | { source: string; started: () => void; resume: Promise<void> }
    | undefined,
}));
const digestReadFailure = vi.hoisted(() => ({
  active: undefined as { source: string; remaining: number } | undefined,
  afterCapture: undefined as { source: string; remaining: number } | undefined,
}));
const carriedSourceVerification = vi.hoisted(() => ({
  active: undefined as { source: string; afterCheck: () => void } | undefined,
}));
const captureInconsistent = vi.hoisted(() => ({ active: false }));
const archiveVerificationGate = vi.hoisted(() => ({
  active: undefined as
    | {
        worktreePath: string;
        started: () => void;
        resume: Promise<void>;
      }
    | undefined,
}));
vi.mock(
  '@qwen-code/qwen-code-core/utils/git-branches.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/git-branches.js')
      >();
    return {
      ...actual,
      runGit: async (...args: Parameters<typeof actual.runGit>) => {
        const pending = actual.runGit(...args);
        const gate = sourceHashGate.active;
        if (
          gate &&
          args[0] === gate.source &&
          args[1].includes('hash-object') &&
          args[1].includes('large-carry.bin')
        ) {
          gate.started();
          await gate.resume;
        }
        return pending;
      },
    };
  },
);

const inSnapshotCapture = vi.hoisted(() => ({ active: false }));

vi.mock(
  '@qwen-code/qwen-code-core/services/gitWorktreeService.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/gitWorktreeService.js')
      >();
    return {
      ...actual,
      carriedOverlayStillHeldBySource: async (
        ...args: Parameters<typeof actual.carriedOverlayStillHeldBySource>
      ) => {
        const held = await actual.carriedOverlayStillHeldBySource(...args);
        const gate = carriedSourceVerification.active;
        if (gate && args[0] === gate.source) gate.afterCheck();
        return held;
      },
      computeCarriedIdentities: async (
        worktreePath: string,
        paths: readonly string[],
      ) => {
        const pending = actual.computeCarriedIdentities(worktreePath, paths);
        const failure = digestReadFailure.active;
        if (
          !inSnapshotCapture.active &&
          failure &&
          worktreePath === failure.source &&
          paths.includes('secret.env') &&
          failure.remaining > 0
        ) {
          failure.remaining -= 1;
          throw new Error('injected digest read failure');
        }
        const gate = sourceHashGate.active;
        if (
          !inSnapshotCapture.active &&
          gate &&
          worktreePath === gate.source &&
          paths.includes('large-carry.bin')
        ) {
          gate.started();
          await gate.resume;
        }
        return pending;
      },
    };
  },
);

vi.mock(
  '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
      >();
    return {
      ...actual,
      captureWorktreeSnapshot: async (
        ...args: Parameters<typeof actual.captureWorktreeSnapshot>
      ) => {
        inSnapshotCapture.active = true;
        let result: Awaited<ReturnType<typeof actual.captureWorktreeSnapshot>>;
        try {
          result = await actual.captureWorktreeSnapshot(...args);
        } finally {
          inSnapshotCapture.active = false;
        }
        if (digestReadFailure.afterCapture) {
          digestReadFailure.active = digestReadFailure.afterCapture;
          digestReadFailure.afterCapture = undefined;
        }
        return captureInconsistent.active
          ? { ...result, checkoutMatchesCapture: false }
          : result;
      },
      verifyRestoredWorktreeSnapshot: async (
        ...args: Parameters<typeof actual.verifyRestoredWorktreeSnapshot>
      ) => {
        const result = await actual.verifyRestoredWorktreeSnapshot(...args);
        const gate = archiveVerificationGate.active;
        if (result && gate && args[0].worktreePath === gate.worktreePath) {
          gate.started();
          await gate.resume;
        }
        return result;
      },
    };
  },
);
describe('executeWorktreeCleanup — has-work gate (#12758)', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });
  let repoParent: string;
  let repoRoot: string;
  const { archives, archiveMetas, planFor, carriedPlan } =
    setupOrphanCleanupFixture({
      onState: (state) => {
        repoParent = state.repoParent;
        repoRoot = state.repoRoot;
      },
      onAfterEach: () => {
        sourceHashGate.active = undefined;
        digestReadFailure.active = undefined;
        digestReadFailure.afterCapture = undefined;
        carriedSourceVerification.active = undefined;
        captureInconsistent.active = false;
        archiveVerificationGate.active = undefined;
      },
    });
  it('snapshots then deletes a checkout whose only content is git-ignored (P6 U3)', async () => {
    // A longer session id keeps the archive path ABOVE safeLogValue's 82-char
    // budget, so the no-truncation assertion stays load-bearing (M37). The
    // agent- prefix is reserved for the agent-<7hex> shape, so use a plain
    // longer slug.
    const slug = 'snapshot-pointer-long';
    const plan = await planFor(slug);
    fs.writeFileSync(path.join(plan.lockKey, 'secret.env'), 'AWS_KEY=x\n');

    // The snapshot log line is the only durable pointer to the archive until
    // U5 lands: pin that it names the FULL archive path (round-7).
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let logged = '';
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      // Read the calls BEFORE mockRestore — restore resets the mock state.
      logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      stderrSpy.mockRestore();
    }
    expect(logged).toContain(
      `worktree cleanup snapshotted checkout action=delete`,
    );
    expect(logged).toContain(
      `snapshot=${JSON.stringify(archives(plan.sessionId)[0])}`,
    );

    // P6: the ignored work is preserved in a snapshot, then the checkout is
    // deleted (snapshot-then-delete replaces the old permanent preserve).
    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
    expect(archiveMetas(plan.sessionId).length > 0).toBe(true);
    const restored = path.join(repoParent, 'restored-ignored-work');
    git(repoRoot, 'worktree', 'add', '--detach', restored, 'HEAD');
    const snapshotMeta = await readWorktreeSnapshotMeta(
      archiveMetas(plan.sessionId)[0],
    );
    await restoreWorktreeSnapshot(
      archives(plan.sessionId)[0],
      restored,
      snapshotMeta,
    );
    expect(fs.readFileSync(path.join(restored, 'secret.env'), 'utf8')).toBe(
      'AWS_KEY=x\n',
    );
  });

  it('still removes a checkout holding only disposable build output', async () => {
    const plan = await planFor('agent-aabbccd');
    fs.mkdirSync(path.join(plan.lockKey, 'node_modules', 'x'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(plan.lockKey, 'node_modules', 'x', 'i.js'),
      '//\n',
    );

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
  });

  it('judges unmerged commits against worktreeBase, not originalHeadCommit (R5-4)', async () => {
    // The branch-route shape: a detached worktree created at a sibling
    // checkout's HEAD records originalHeadCommit = repo top HEAD. The
    // reaper must pass the CREATION base to removeUserWorktree — with the
    // repo top HEAD the clean checkout reads as unmerged and is preserved
    // forever after the session record is already gone.
    const service = new GitWorktreeService(repoRoot);
    const rootHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const sibling = await service.createUserWorktree('sibling', 'main', {
      detached: true,
    });
    expect(sibling.success).toBe(true);
    const siblingPath = sibling.worktree!.path;
    fs.writeFileSync(path.join(siblingPath, 'ahead.txt'), 'ahead\n');
    git(siblingPath, 'add', 'ahead.txt');
    git(siblingPath, 'commit', '-qm', 'sibling work', '--no-verify');
    const siblingHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: siblingPath,
      encoding: 'utf8',
    }).trim();
    expect(siblingHead).not.toBe(rootHead);
    const created = await service.createUserWorktree('task-base', siblingHead, {
      detached: true,
    });
    expect(created.success).toBe(true);
    const worktreePath = fs.realpathSync(created.worktree!.path);
    const sessionId = 'session-task-base';
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const plan: WorktreeCleanupPlan = {
      sessionId,
      sidecar: {
        slug: 'task-base',
        worktreePath,
        worktreeBranch: '',
        originalCwd: repoRoot,
        originalBranch: 'main',
        originalHeadCommit: rootHead,
        worktreeBase: siblingHead,
      },
      sidecarPath: path.join(repoParent, `${sessionId}.worktree.json`),
      lockKey: worktreePath,
    };

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  it('preserves a new file written while the carry source is verified', async () => {
    fs.writeFileSync(
      path.join(repoRoot, 'large-carry.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const plan = await carriedPlan('carried-late-file', true);
    let sourceStarted!: () => void;
    let releaseSource!: () => void;
    const started = new Promise<void>((resolve) => {
      sourceStarted = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      releaseSource = resolve;
    });
    sourceHashGate.active = {
      source: repoRoot,
      started: sourceStarted,
      resume,
    };
    const cleanup = executeWorktreeCleanup(plan);
    try {
      await started;
      fs.writeFileSync(
        path.join(plan.lockKey, 'editor-draft.txt'),
        'saved-now\n',
      );
    } finally {
      releaseSource();
      sourceHashGate.active = undefined;
      await cleanup;
    }
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(
      fs.readFileSync(path.join(plan.lockKey, 'editor-draft.txt'), 'utf8'),
    ).toBe('saved-now\n');
  });

  it('preserves a file written while beforeRemoval is pending', async () => {
    const plan = await planFor('callback-late-file');
    let notifyCallbackStarted!: () => void;
    let releaseCallback!: () => void;
    const callbackStarted = new Promise<void>((resolve) => {
      notifyCallbackStarted = resolve;
    });
    const resumeCallback = new Promise<void>((resolve) => {
      releaseCallback = resolve;
    });
    const cleanup = executeWorktreeCleanup(plan, {
      requireSnapshot: true,
      beforeRemoval: async () => {
        notifyCallbackStarted();
        await resumeCallback;
        return true;
      },
    });
    try {
      await callbackStarted;
      fs.writeFileSync(
        path.join(plan.lockKey, 'late-callback.txt'),
        'saved-after-ack\n',
      );
    } finally {
      releaseCallback();
    }

    const outcome = await cleanup;

    expect(outcome.removed).toBe(false);
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(
      fs.readFileSync(path.join(plan.lockKey, 'late-callback.txt'), 'utf8'),
    ).toBe('saved-after-ack\n');
  });

  it('revalidates physical and byte guards after the binding callback', async () => {
    const plan = await planFor('binding-callback-late-file');
    let physicalChecks = 0;
    const outcome = await executeWorktreeCleanup(plan, {
      requireSnapshot: true,
      beforePhysicalRemoval: async () => {
        physicalChecks += 1;
        return true;
      },
      beforeRemoval: async () => {
        expect(physicalChecks).toBe(1);
        fs.writeFileSync(
          path.join(plan.lockKey, 'late-after-binding.txt'),
          'saved-after-binding\n',
        );
        return true;
      },
    });

    expect(physicalChecks).toBe(2);
    expect(outcome.removed).toBe(false);
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(
      fs.readFileSync(
        path.join(plan.lockKey, 'late-after-binding.txt'),
        'utf8',
      ),
    ).toBe('saved-after-binding\n');
  });

  it('preserves a Git operation started after archive verification', async () => {
    const plan = await planFor('late-bisect-after-verification');
    let notifyStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    archiveVerificationGate.active = {
      worktreePath: plan.lockKey,
      started: notifyStarted,
      resume,
    };
    const cleanup = executeWorktreeCleanup(plan, { requireSnapshot: true });
    try {
      await started;
      git(plan.lockKey, 'bisect', 'start');
    } finally {
      release();
      archiveVerificationGate.active = undefined;
    }

    const outcome = await cleanup;

    expect(outcome.removed).toBe(false);
    expect(outcome.snapshot).toBeDefined();
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd: plan.lockKey,
      encoding: 'utf8',
    }).trim();
    expect(
      fs.existsSync(path.resolve(plan.lockKey, gitDir, 'BISECT_START')),
    ).toBe(true);
  });

  it('preserves a hidden edit before a bare carried-only deletion', async () => {
    fs.writeFileSync(path.join(repoRoot, 'victim.txt'), 'clean-at-gate\n');
    git(repoRoot, 'add', 'victim.txt');
    git(repoRoot, 'commit', '-qm', 'bare hidden-index fixture', '--no-verify');
    fs.writeFileSync(
      path.join(repoRoot, 'large-carry.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const plan = await carriedPlan('carried-hidden-bare-edit', true);
    const beforeDigest = await checkoutChangeDigestForTesting(plan.lockKey);
    let sourceStarted!: () => void;
    let releaseSource!: () => void;
    const started = new Promise<void>((resolve) => {
      sourceStarted = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      releaseSource = resolve;
    });
    sourceHashGate.active = {
      source: repoRoot,
      started: sourceStarted,
      resume,
    };
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let incidentLog = '';
    const cleanup = executeWorktreeCleanup(plan);
    try {
      await started;
      git(
        plan.lockKey,
        'update-index',
        '--assume-unchanged',
        '--',
        'victim.txt',
      );
      fs.writeFileSync(
        path.join(plan.lockKey, 'victim.txt'),
        'hidden-bare-edit\n',
      );
    } finally {
      releaseSource();
      sourceHashGate.active = undefined;
      try {
        await cleanup;
      } finally {
        incidentLog = stderrSpy.mock.calls
          .map((call) => String(call[0]))
          .join('');
        stderrSpy.mockRestore();
      }
    }
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(archives(plan.sessionId)).toHaveLength(0);
    expect(incidentLog).toContain('hidden index bit appeared during cleanup');
    expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(
      beforeDigest,
    );
    expect(
      execFileSync('git', ['ls-files', '-v', '--', 'victim.txt'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }).startsWith('h '),
    ).toBe(true);
    expect(fs.readFileSync(path.join(plan.lockKey, 'victim.txt'), 'utf8')).toBe(
      'hidden-bare-edit\n',
    );
  });

  it.each(['initial', 'final', 'both'])(
    'preserves a carried checkout when the %s digest read fails',
    async (point) => {
      if (point === 'final') {
        fs.writeFileSync(
          path.join(repoRoot, 'large-carry.bin'),
          randomBytes(16 * 1024),
        );
      }
      const plan = await carriedPlan(`digest-${point}`, true);
      const ignoredFile = path.join(plan.lockKey, 'secret.env');
      fs.writeFileSync(ignoredFile, 'digest-exercise\n');
      const before = await checkoutChangeDigestForTesting(plan.lockKey);
      expect(before).not.toBeNull();
      let fault!: { source: string; remaining: number };
      if (point === 'final') {
        fault = { source: plan.lockKey, remaining: 1 };
        digestReadFailure.afterCapture = fault;
      }
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const cleanup = executeWorktreeCleanup(plan);
      let incidentLog = '';
      try {
        if (point !== 'final') {
          fault = {
            source: plan.lockKey,
            remaining: point === 'both' ? 2 : 1,
          };
          digestReadFailure.active = fault;
        }
        await cleanup;
      } finally {
        sourceHashGate.active = undefined;
        digestReadFailure.active = undefined;
        digestReadFailure.afterCapture = undefined;
        incidentLog = stderrSpy.mock.calls
          .map((call) => String(call[0]))
          .join('');
        stderrSpy.mockRestore();
      }
      expect(fault.remaining).toBe(0);
      expect(fs.existsSync(plan.lockKey)).toBe(true);
      expect(archives(plan.sessionId)).toHaveLength(1);
      expect(incidentLog).toContain(
        'checkout changed during cleanup (or its change digest is unreadable)',
      );
      expect(fs.readFileSync(ignoredFile, 'utf8')).toBe('digest-exercise\n');
      expect(
        fs.readFileSync(path.join(plan.lockKey, 'carry.txt'), 'utf8'),
      ).toBe('carried-untracked\n');
      expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
    },
  );

  it('preserves the checkout when the returned capture is not current', async () => {
    const plan = await planFor('capture-not-current');
    fs.writeFileSync(path.join(plan.lockKey, 'secret.env'), 'keep-me\n');
    const before = await checkoutChangeDigestForTesting(plan.lockKey);
    captureInconsistent.active = true;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let incidentLog = '';
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      captureInconsistent.active = false;
      incidentLog = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      stderrSpy.mockRestore();
    }
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.readFileSync(path.join(plan.lockKey, 'secret.env'), 'utf8')).toBe(
      'keep-me\n',
    );
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(incidentLog).toContain('checkout changed during capture');
    expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
  });

  it('collects a carried-only checkout when the sidecar records the overlay (R9-6)', async () => {
    const plan = await carriedPlan('carried-collect', true);

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    // A pristine carried overlay is collected WITHOUT a snapshot — the source
    // checkout still holds it. Dropping the gate's carriedEntries argument
    // would read the overlay as work and write an archive instead.
    expect(archives('session-carried-collect').length > 0).toBe(false);
  });

  it('preserves a carried checkout when the source changes after verification', async () => {
    const plan = await carriedPlan('late-source-verification', true);
    let checks = 0;
    carriedSourceVerification.active = {
      source: repoRoot,
      afterCheck: () => {
        checks += 1;
        if (checks === 1) {
          fs.writeFileSync(path.join(repoRoot, 'carry.txt'), 'source-moved\n');
        }
      },
    };
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let incidentLog = '';
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      incidentLog = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      stderrSpy.mockRestore();
    }
    expect(fs.readFileSync(path.join(plan.lockKey, 'carry.txt'), 'utf8')).toBe(
      'carried-untracked\n',
    );
    expect(checks).toBe(2);
    expect(incidentLog).toContain('carried source changed during cleanup');
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 'carry.txt'))).toBe(true);
    expect(archives(plan.sessionId)).toHaveLength(0);
  });
});
