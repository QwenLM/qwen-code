/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionService } from '@qwen-code/qwen-code-core';
import {
  createWorktreeSessionMarker,
  GitWorktreeService,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  clearBranchWorktreeJournalDurable,
  createBranchWorktreeJournal,
  getBranchWorktreeJournalPath,
  recoverBranchWorktreePreparations,
  isBranchWorktreeCreationSupported,
  resolveBranchWorktreeBaseCheckout,
  updateBranchWorktreeJournal,
} from './branch-worktree-preparation.js';
import { recordedExecFileCalls } from './__tests__/exec-file-recorder.js';

// The module under test (`branch-worktree-preparation.ts`) has exactly four
// direct child-process spawns — the four `execFileAsync('git', …)` call sites
// in it (audited: it uses no `execFileSync`/`spawn`/`exec` of its own;
// everything else goes through simple-git, which already spawns with
// `windowsHide: true`). Each of them must pass `windowsHide: true`: a
// detached daemon on Windows raises a visible console window per
// console-subsystem child otherwise (#17266).
// The shared recorder mock delegates to the real implementation, so the
// real-git fixtures in this file keep running unchanged.
vi.mock('node:child_process', () =>
  import('./__tests__/exec-file-recorder.js').then((m) =>
    m.createExecFileMockModule(),
  ),
);

const targetSessionId = '11111111-1111-4111-8111-111111111111';
const stalePid = 2_147_483_647;
let root: string;
let chatsDir: string;
let sidecarPath: string;
let journalPath: string;
let baseCommit: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-branch-journal-'));
  chatsDir = path.join(root, 'chats');
  sidecarPath = path.join(chatsDir, `${targetSessionId}.worktree.json`);
  journalPath = getBranchWorktreeJournalPath(sidecarPath, targetSessionId);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Qwen Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'qwen@example.invalid'], {
    cwd: root,
  });
  execFileSync('git', ['commit', '--allow-empty', '-qm', 'initial'], {
    cwd: root,
  });
  baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function fakeSessionService(sessionExists: boolean): SessionService {
  return {
    getWorktreeSessionPath: (sessionId: string) =>
      path.join(chatsDir, `${sessionId}.worktree.json`),
    sessionExistsInAnyState: vi.fn().mockResolvedValue(sessionExists),
  } as unknown as SessionService;
}

async function markJournalStale(
  journal: Awaited<ReturnType<typeof createBranchWorktreeJournal>>,
) {
  await fs.writeFile(
    journalPath,
    `${JSON.stringify({
      ...journal,
      pid: stalePid,
      createdAt: '2000-01-01T00:00:00.000Z',
    })}\n`,
    'utf8',
  );
}

async function recoverStalePreparation(
  sessionService: SessionService,
  options: {
    isWorktreeOccupied?: (worktreePath: string) => boolean;
    warn?: (message: string, fields?: Record<string, unknown>) => void;
  } = {},
) {
  const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
    if (pid === stalePid) {
      throw Object.assign(new Error('missing process'), { code: 'ESRCH' });
    }
    return true;
  });
  try {
    await recoverBranchWorktreePreparations({
      workspaceCwd: root,
      sessionService,
      ...options,
    });
  } finally {
    kill.mockRestore();
  }
}

describe('branch worktree preparation journal', () => {
  it('clears idempotently when the parent directory is absent', async () => {
    await expect(
      clearBranchWorktreeJournalDurable(journalPath),
    ).resolves.not.toThrow();
  });

  it('is exclusive and durably advances phases', async () => {
    const journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-a',
      worktreePath: path.join(root, '.qwen', 'worktrees', 'branch-a'),
      worktreeBranch: 'worktree-branch-a',
      repoTop: root,
      baseCommit,
      sidecarPath,
    });

    await expect(
      createBranchWorktreeJournal({
        journalPath,
        targetSessionId,
        slug: 'branch-a',
        worktreePath: journal.worktreePath,
        worktreeBranch: journal.worktreeBranch,
        repoTop: root,
        baseCommit: journal.baseCommit,
        sidecarPath,
      }),
    ).rejects.toMatchObject({ code: 'EEXIST' });

    const dispatched = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'mutation-dispatched',
    );
    expect(JSON.parse(await fs.readFile(journalPath, 'utf8')).phase).toBe(
      'mutation-dispatched',
    );
    expect(dispatched.ownerToken).toBe(journal.ownerToken);
  });

  it('rejects a hard-linked journal before advancing its phase', async () => {
    const journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-linked',
      worktreePath: path.join(root, '.qwen', 'worktrees', 'branch-linked'),
      worktreeBranch: 'worktree-branch-linked',
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    await fs.link(journalPath, `${journalPath}.alias`);

    await expect(
      updateBranchWorktreeJournal(journalPath, journal, 'cleanup-intent'),
    ).rejects.toThrow('must be a regular file');
    expect(JSON.parse(await fs.readFile(journalPath, 'utf8')).phase).toBe(
      'planned',
    );
  });

  it('preserves an oversized recovery journal without reading it fully', async () => {
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(journalPath, 'x'.repeat(64 * 1024 + 1), 'utf8');
    const warn = vi.fn();

    await recoverBranchWorktreePreparations({
      workspaceCwd: root,
      sessionService: fakeSessionService(false),
      warn,
    });

    await expect(fs.stat(journalPath)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      'invalid branch worktree recovery journal preserved',
      expect.objectContaining({ journalPath }),
    );
  });

  it.skipIf(process.platform === 'win32')(
    'preserves a symlinked recovery journal without following it',
    async () => {
      const journal = await createBranchWorktreeJournal({
        journalPath,
        targetSessionId,
        slug: 'branch-symlink',
        worktreePath: path.join(root, '.qwen', 'worktrees', 'branch-symlink'),
        worktreeBranch: 'worktree-branch-symlink',
        repoTop: root,
        baseCommit,
        sidecarPath,
      });
      await markJournalStale(journal);
      const target = `${journalPath}.target`;
      await fs.rename(journalPath, target);
      await fs.symlink(target, journalPath);
      const warn = vi.fn();

      await recoverBranchWorktreePreparations({
        workspaceCwd: root,
        sessionService: fakeSessionService(false),
        warn,
      });

      expect((await fs.lstat(journalPath)).isSymbolicLink()).toBe(true);
      await expect(fs.stat(target)).resolves.toBeDefined();
      expect(warn).toHaveBeenCalledWith(
        'invalid branch worktree recovery journal preserved',
        expect.objectContaining({ journalPath }),
      );
    },
  );

  it('preserves an unknown dispatched outcome until the transcript appears', async () => {
    const journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-a',
      worktreePath: path.join(root, '.qwen', 'worktrees', 'branch-a'),
      worktreeBranch: 'worktree-branch-a',
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'mutation-dispatched',
    );
    const warn = vi.fn();

    await recoverBranchWorktreePreparations({
      workspaceCwd: root,
      sessionService: fakeSessionService(false),
      warn,
    });
    await expect(fs.stat(journalPath)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('outcome remains unknown'),
      { targetSessionId },
    );

    await recoverBranchWorktreePreparations({
      workspaceCwd: root,
      sessionService: fakeSessionService(true),
    });
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('removes a stale prepared worktree whose identity is unchanged', async () => {
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-clean',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-clean',
      worktreePath: created.worktree.path,
      worktreeBranch: created.worktree.branch,
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    await createWorktreeSessionMarker(created.worktree.path, targetSessionId);
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'marker-created',
    );
    await fs.writeFile(sidecarPath, '{}\n', 'utf8');
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'sidecar-ready',
    );
    await markJournalStale(journal);

    const warn = vi.fn();
    await recoverStalePreparation(fakeSessionService(false), {
      isWorktreeOccupied: (candidate) => candidate === created.worktree!.path,
      warn,
    });
    await expect(fs.stat(created.worktree.path)).resolves.toBeDefined();
    await expect(fs.stat(journalPath)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      'branch worktree is still occupied by a live session',
      { targetSessionId },
    );

    await recoverStalePreparation(fakeSessionService(false));

    await expect(fs.stat(created.worktree.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      service.getPreparedUserWorktreeBranchTip('branch-clean'),
    ).resolves.toBeNull();
    await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('removes a stale detached prepared worktree (empty branch convention)', async () => {
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-detached',
      baseCommit,
      { detached: true },
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    expect(created.worktree.branch).toBe('');
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-detached',
      worktreePath: created.worktree.path,
      worktreeBranch: '',
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    await createWorktreeSessionMarker(created.worktree.path, targetSessionId);
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'marker-created',
    );
    await fs.writeFile(sidecarPath, '{}\n', 'utf8');
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'sidecar-ready',
    );
    await markJournalStale(journal);

    const warn = vi.fn();
    await recoverStalePreparation(fakeSessionService(false), { warn });

    await expect(fs.stat(created.worktree.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(warn).not.toHaveBeenCalledWith(
      'branch worktree recovery journal identity mismatch',
      expect.anything(),
    );
  });

  it('reaps a stale preparation whose marker sits at nlink 2 in the publish window', async () => {
    // Crash residue: the daemon died between the publisher's link and
    // unlink, so `.qwen-session` sits at nlink 2 with complete, fsync'd
    // content naming the target session, and the journal never reached
    // 'marker-created'. The cleanup owner gate is a read-only comparison,
    // so the residue must still match its owner — refusing it would replay
    // the same refusal on every sweep and leak the worktree, its branch,
    // and the journal forever.
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-residue',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-residue',
      worktreePath: created.worktree.path,
      worktreeBranch: created.worktree.branch,
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    const markerPath = path.join(created.worktree.path, '.qwen-session');
    const stagedPath = `${markerPath}.deadbeef.tmp`;
    await fs.writeFile(stagedPath, targetSessionId, 'utf8');
    await fs.link(stagedPath, markerPath);
    await markJournalStale(journal);

    await recoverStalePreparation(fakeSessionService(false));

    await expect(fs.stat(created.worktree.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      service.getPreparedUserWorktreeBranchTip('branch-residue'),
    ).resolves.toBeNull();
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('preserves resources when a sidecar was not created by the journal owner', async () => {
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-sidecar-conflict',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-sidecar-conflict',
      worktreePath: created.worktree.path,
      worktreeBranch: created.worktree.branch,
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    await createWorktreeSessionMarker(created.worktree.path, targetSessionId);
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'marker-created',
    );
    await fs.writeFile(sidecarPath, 'pre-existing sidecar\n', 'utf8');
    await markJournalStale(journal);
    const warn = vi.fn();
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === stalePid) {
        throw Object.assign(new Error('missing process'), { code: 'ESRCH' });
      }
      return true;
    });
    try {
      await recoverBranchWorktreePreparations({
        workspaceCwd: root,
        sessionService: fakeSessionService(false),
        warn,
      });
    } finally {
      kill.mockRestore();
    }

    await expect(fs.stat(created.worktree.path)).resolves.toBeDefined();
    await expect(fs.readFile(sidecarPath, 'utf8')).resolves.toBe(
      'pre-existing sidecar\n',
    );
    await expect(fs.stat(journalPath)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      'branch worktree recovery sidecar ownership is unknown',
      { targetSessionId },
    );
  });

  it('recovery reaps a dirty carried overlay via the journal carriedPaths', async () => {
    // The prepared worktree carries the source's dirty overlay, so the
    // cleanliness gate only passes when recovery forwards the journal's
    // carriedPaths; dropping the argument strands the worktree forever.
    await fs.writeFile(path.join(root, 'dirty.txt'), 'dirty\n');
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-dirty',
      baseCommit,
      { detached: true, carryDirtyState: true },
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-dirty',
      worktreePath: created.worktree.path,
      worktreeBranch: '',
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      { ...journal, carriedPaths: created.carriedPaths },
      'worktree-created',
    );
    await markJournalStale(journal);

    await recoverStalePreparation(fakeSessionService(false));

    await expect(fs.stat(created.worktree.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('finishes safe branch deletion after a worktree-removed checkpoint', async () => {
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-crash',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-crash',
      worktreePath: created.worktree.path,
      worktreeBranch: created.worktree.branch,
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    await createWorktreeSessionMarker(created.worktree.path, targetSessionId);
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'marker-created',
    );
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'cleanup-intent',
    );
    const removed = await service.removePreparedUserWorktree(
      'branch-crash',
      targetSessionId,
      baseCommit,
      async () => {
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          'worktree-removed',
        );
        throw new Error('simulated crash');
      },
    );
    expect(removed.success).toBe(false);
    await markJournalStale(journal);

    await recoverStalePreparation(fakeSessionService(false));

    await expect(
      service.getPreparedUserWorktreeBranchTip('branch-crash'),
    ).resolves.toBeNull();
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('preserves a sidecar that appears during terminal recovery', async () => {
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-late-sidecar',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-late-sidecar',
      worktreePath: created.worktree.path,
      worktreeBranch: created.worktree.branch,
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'cleanup-intent',
    );
    await service.removePreparedUserWorktree(
      'branch-late-sidecar',
      null,
      baseCommit,
      async () => {
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          'worktree-removed',
        );
        throw new Error('simulated crash');
      },
    );
    await markJournalStale(journal);
    const finalize =
      GitWorktreeService.prototype.finalizePreparedUserWorktreeBranch;
    const finalizeSpy = vi
      .spyOn(GitWorktreeService.prototype, 'finalizePreparedUserWorktreeBranch')
      .mockImplementation(async function (
        this: GitWorktreeService,
        slug,
        expectedBaseCommit,
      ) {
        await fs.writeFile(sidecarPath, 'late sidecar\n', 'utf8');
        return await finalize.call(this, slug, expectedBaseCommit);
      });
    try {
      await recoverStalePreparation(fakeSessionService(false));
    } finally {
      finalizeSpy.mockRestore();
    }

    await expect(fs.readFile(sidecarPath, 'utf8')).resolves.toBe(
      'late sidecar\n',
    );
    expect(JSON.parse(await fs.readFile(journalPath, 'utf8')).phase).toBe(
      'branch-deleted',
    );
  });
});

describe('resolveBranchWorktreeBaseCheckout', () => {
  it('accepts a worktree created under its nested registered workspace', async () => {
    const workspaceCwd = path.join(root, 'nested');
    const otherWorkspace = path.join(root, 'other');
    await fs.mkdir(workspaceCwd);
    await fs.mkdir(otherWorkspace);
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const created = await new GitWorktreeService(
      workspaceCwd,
    ).createUserWorktree('nested-task', baseCommit, { detached: true });
    if (!created.worktree) throw new Error(created.error);
    const worktree = created.worktree;
    await createWorktreeSessionMarker(worktree.path, sessionId);
    await fs.mkdir(path.dirname(sidecarPath), { recursive: true });
    const resolve = () =>
      resolveBranchWorktreeBaseCheckout({
        workspaceCwd,
        sessionId,
        sidecarPath,
        snapshot: {
          workspaceCwd,
          effectiveCwd: worktree.path,
          worktree: { slug: 'nested-task', path: worktree.path, branch: '' },
        },
      });
    const attest = (owner: string) =>
      fs.writeFile(
        sidecarPath,
        JSON.stringify({
          slug: 'nested-task',
          worktreePath: worktree.path,
          worktreeBranch: '',
          workspaceCwd: owner,
          originalCwd: workspaceCwd,
          originalBranch: 'main',
          originalHeadCommit: baseCommit,
        }),
      );
    await attest(otherWorkspace);
    await expect(resolve()).resolves.toBeNull();
    await attest(workspaceCwd);
    await expect(resolve()).resolves.toMatchObject({
      repoTop: await fs.realpath(root),
      checkoutCwd: await fs.realpath(worktree.path),
      headCommit: baseCommit,
    });
  });

  it('accepts a detached HEAD in the source session managed worktree', async () => {
    const sourceSessionId = '22222222-2222-4222-8222-222222222222';
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree('source', baseCommit);
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    await createWorktreeSessionMarker(created.worktree.path, sourceSessionId);
    await fs.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.writeFile(
      sidecarPath,
      `${JSON.stringify({
        slug: 'source',
        worktreePath: created.worktree.path,
        worktreeBranch: created.worktree.branch,
        originalCwd: root,
        originalBranch: 'main',
        originalHeadCommit: baseCommit,
      })}\n`,
      'utf8',
    );
    execFileSync('git', ['checkout', '--detach', '-q'], {
      cwd: created.worktree.path,
    });

    const decoyParent = await fs.mkdtemp(
      path.join(os.tmpdir(), 'git-env-decoy-'),
    );
    const decoy = path.join(decoyParent, 'repo');
    execFileSync('git', ['clone', '-q', root, decoy]);
    execFileSync('git', ['config', 'user.name', 'Qwen Test'], { cwd: decoy });
    execFileSync('git', ['config', 'user.email', 'qwen@example.invalid'], {
      cwd: decoy,
    });
    execFileSync('git', ['commit', '--allow-empty', '-qm', 'decoy'], {
      cwd: decoy,
    });
    const previousGitDir = process.env['GIT_DIR'];
    const previousGitWorkTree = process.env['GIT_WORK_TREE'];
    process.env['GIT_DIR'] = path.join(decoy, '.git');
    delete process.env['GIT_WORK_TREE'];

    try {
      const resolved = await resolveBranchWorktreeBaseCheckout({
        workspaceCwd: root,
        sessionId: sourceSessionId,
        snapshot: {
          workspaceCwd: root,
          effectiveCwd: created.worktree.path,
          worktree: {
            slug: 'source',
            path: created.worktree.path,
            branch: created.worktree.branch,
          },
        },
        sidecarPath,
      });
      expect(resolved).toMatchObject({
        repoTop: await fs.realpath(root),
        checkoutCwd: await fs.realpath(created.worktree.path),
        headCommit: baseCommit,
        branch: 'HEAD',
      });
      await expect(isBranchWorktreeCreationSupported(resolved!)).resolves.toBe(
        true,
      );
    } finally {
      if (previousGitDir === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = previousGitDir;
      if (previousGitWorkTree === undefined) {
        delete process.env['GIT_WORK_TREE'];
      } else {
        process.env['GIT_WORK_TREE'] = previousGitWorkTree;
      }
      await fs.rm(decoyParent, { recursive: true, force: true });
    }
  });

  it('resolves the source checkout HEAD when it diverges from the repo top (R5-4)', async () => {
    // The branch worktree must be created at the SOURCE checkout's HEAD
    // (base.headCommit), not the repo top's: the two differ when the
    // session lives in a sibling managed worktree that committed ahead.
    const sourceSessionId = '33333333-3333-4333-8333-333333333333';
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree('source', baseCommit, {
      detached: true,
    });
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    const sourcePath = created.worktree.path;
    await fs.writeFile(path.join(sourcePath, 'ahead.txt'), 'ahead\n');
    execFileSync('git', ['add', 'ahead.txt'], { cwd: sourcePath });
    execFileSync('git', ['commit', '-qm', 'source work', '--no-verify'], {
      cwd: sourcePath,
    });
    const sourceHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: sourcePath,
      encoding: 'utf8',
    }).trim();
    expect(sourceHead).not.toBe(baseCommit);
    await createWorktreeSessionMarker(sourcePath, sourceSessionId);
    await fs.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.writeFile(
      sidecarPath,
      `${JSON.stringify({
        slug: 'source',
        worktreePath: sourcePath,
        worktreeBranch: '',
        originalCwd: root,
        originalBranch: 'main',
        originalHeadCommit: baseCommit,
      })}\n`,
      'utf8',
    );

    const resolved = await resolveBranchWorktreeBaseCheckout({
      workspaceCwd: root,
      sessionId: sourceSessionId,
      snapshot: {
        workspaceCwd: root,
        effectiveCwd: sourcePath,
        worktree: { slug: 'source', path: sourcePath, branch: '' },
      },
      sidecarPath,
    });

    expect(resolved).toMatchObject({
      repoTop: await fs.realpath(root),
      checkoutCwd: await fs.realpath(sourcePath),
      headCommit: sourceHead,
    });
  });
});

describe('isBranchWorktreeCreationSupported', () => {
  it.skipIf(process.platform === 'win32')(
    'rejects symlinked worktree metadata directories',
    async () => {
      const outside = path.join(root, 'outside-qwen');
      await fs.mkdir(outside);
      await fs.symlink(outside, path.join(root, '.qwen'));

      await expect(
        isBranchWorktreeCreationSupported({
          repoTop: root,
          checkoutCwd: root,
          headCommit: baseCommit,
          branch: 'main',
        }),
      ).resolves.toBe(false);
    },
  );

  it('rejects a HEAD that tracks the ownership marker path', async () => {
    await fs.writeFile(path.join(root, '.qwen-session'), 'tracked\n');
    execFileSync('git', ['add', '.qwen-session'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'track marker'], { cwd: root });
    const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();

    await expect(
      isBranchWorktreeCreationSupported({
        repoTop: root,
        checkoutCwd: root,
        headCommit,
        branch: 'main',
      }),
    ).resolves.toBe(false);
  });
});

describe('direct git spawns hide the Windows console window', () => {
  it('passes windowsHide on every execFileAsync git call site', async () => {
    recordedExecFileCalls.length = 0;

    // Same-repo path: drives `git rev-parse HEAD` (resolveBranchWorktree-
    // BaseCheckout) plus `git worktree list --porcelain` and `git ls-tree`
    // (isBranchWorktreeCreationSupported).
    const resolved = await resolveBranchWorktreeBaseCheckout({
      workspaceCwd: root,
      sessionId: targetSessionId,
      snapshot: { workspaceCwd: root, effectiveCwd: root },
      sidecarPath,
    });
    expect(resolved?.headCommit).toBe(baseCommit);
    await expect(
      isBranchWorktreeCreationSupported({
        repoTop: root,
        checkoutCwd: root,
        headCommit: baseCommit,
        branch: 'main',
      }),
    ).resolves.toBe(true);

    // Linked-worktree path: a checkout whose repo top differs from the
    // workspace additionally drives `git rev-parse --git-common-dir`
    // (resolveGitCommonDir), even when the sidecar checks then reject the
    // resolve — the spawns have already happened by then.
    const wtParent = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-'));
    const wtPath = path.join(wtParent, 'wt');
    try {
      execFileSync('git', ['worktree', 'add', '-q', '-b', 'probe-wt', wtPath], {
        cwd: root,
      });
      await resolveBranchWorktreeBaseCheckout({
        workspaceCwd: root,
        sessionId: targetSessionId,
        snapshot: { workspaceCwd: root, effectiveCwd: wtPath },
        sidecarPath,
      });
    } finally {
      // Guard the cleanup: `worktree remove` throws when `worktree add`
      // never succeeded, which would mask the original failure.
      if ((await fs.stat(wtPath).catch(() => null)) !== null) {
        execFileSync('git', ['worktree', 'remove', '--force', wtPath], {
          cwd: root,
        });
      }
      await fs.rm(wtParent, { recursive: true, force: true });
    }

    const gitCalls = recordedExecFileCalls.filter(
      (call) => call.file === 'git',
    );
    expect(gitCalls.length).toBeGreaterThan(0);
    const commandLines = gitCalls.map((call) => call.args.join(' '));
    expect(commandLines.some((cmd) => cmd.includes('rev-parse HEAD'))).toBe(
      true,
    );
    expect(
      commandLines.some((cmd) => cmd.includes('rev-parse --git-common-dir')),
    ).toBe(true);
    expect(commandLines.some((cmd) => cmd.includes('worktree list'))).toBe(
      true,
    );
    expect(commandLines.some((cmd) => cmd.includes('ls-tree'))).toBe(true);
    for (const call of gitCalls) {
      expect(call.options['windowsHide']).toBe(true);
    }
  });
});
