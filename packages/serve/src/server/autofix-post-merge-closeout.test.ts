/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  readSessionPrs,
  updateSessionPrStates,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceGenerationGuard } from '../workspace-registry.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import {
  AutofixCentralDriver,
  resolveStrictWorkspaceRuntime,
} from './autofix-central-driver.js';
import { runAutofixPostMergeCloseout } from './autofix-post-merge-closeout.js';
import { createPrWatchDeps } from './pr-watch-deps.js';

const execFileAsync = promisify(execFile);

const CLEAN_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_TERMINAL_PROMPT: '0',
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', ...args],
    {
      cwd,
      env: CLEAN_GIT_ENV,
    },
  );
  return stdout.trim();
}

interface TempGitFixture {
  root: string;
  bareRemote: string;
  mainCheckout: string;
  linkedWorktree: string;
  runtimeBaseDir: string;
  branchName: string;
  mainTipOid: string;
  featureOid: string;
}

async function createTempGitFixture(
  branchName = 'feat/pr-42',
): Promise<TempGitFixture> {
  const root = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), 'autofix-closeout-')),
  );
  const bareRemote = path.join(root, 'origin.git');
  const mainCheckout = path.join(root, 'main-checkout');
  const linkedWorktree = path.join(root, 'wt-pr-42');
  const runtimeBaseDir = path.join(root, 'qwen-runtime');
  mkdirSync(bareRemote, { recursive: true });
  mkdirSync(mainCheckout, { recursive: true });
  mkdirSync(runtimeBaseDir, { recursive: true });

  await git(bareRemote, ['init', '--bare', '--initial-branch=main']);
  await git(mainCheckout, ['init', '--initial-branch=main']);
  await git(mainCheckout, ['remote', 'add', 'origin', bareRemote]);
  writeFileSync(path.join(mainCheckout, 'README.md'), 'initial\n', 'utf8');
  await git(mainCheckout, ['add', 'README.md']);
  await git(mainCheckout, ['commit', '-m', 'init']);
  await git(mainCheckout, ['push', '-u', 'origin', 'main']);

  // Create linked worktree on feature branch with one commit.
  await git(mainCheckout, [
    'worktree',
    'add',
    '-b',
    branchName,
    linkedWorktree,
    'origin/main',
  ]);
  writeFileSync(path.join(linkedWorktree, 'feature.txt'), 'change\n', 'utf8');
  await git(linkedWorktree, ['add', 'feature.txt']);
  await git(linkedWorktree, ['commit', '-m', 'feature commit']);
  const featureOid = await git(linkedWorktree, ['rev-parse', 'HEAD']);

  // Advance origin/main to simulate squash merge landing on main.
  writeFileSync(path.join(mainCheckout, 'merged.txt'), 'squashed\n', 'utf8');
  await git(mainCheckout, ['add', 'merged.txt']);
  await git(mainCheckout, ['commit', '-m', 'squash merge pr-42']);
  await git(mainCheckout, ['push', 'origin', 'main']);
  const mainTipOid = await git(mainCheckout, ['rev-parse', 'HEAD']);

  return {
    root,
    bareRemote,
    mainCheckout,
    linkedWorktree,
    runtimeBaseDir,
    branchName,
    mainTipOid,
    featureOid,
  };
}

async function seedSessionBinding(
  runtimeBaseDir: string,
  workspaceCwd: string,
  sessionId: string,
  prNumber: number,
  prUrl: string,
): Promise<string> {
  const chatsDir = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
    path.join(new Storage(workspaceCwd).getProjectDir(), 'chats'),
  );
  mkdirSync(chatsDir, { recursive: true });
  writeFileSync(
    path.join(chatsDir, `${sessionId}.jsonl`),
    `${JSON.stringify({
      uuid: `${sessionId}-user-1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-15T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hi' }] },
      cwd: workspaceCwd,
    })}\n`,
    'utf8',
  );
  const prPath = path.join(chatsDir, `${sessionId}.pr.json`);
  await upsertSessionPr(prPath, {
    number: prNumber,
    url: prUrl,
    state: 'open',
  });
  return prPath;
}

function makeFakeRuntime(
  workspaceCwd: string,
  runtimeBaseDir: string,
  options: {
    trusted?: boolean;
    closed?: boolean;
    failGuardOnCall?: number;
  } = {},
): {
  runtime: WorkspaceRuntime;
  markSessionCatalogChanged: ReturnType<typeof vi.fn>;
} {
  let guardCalls = 0;
  const guard =
    options.failGuardOnCall !== undefined
      ? {
          closed: false,
          assertOpen: () => {
            guardCalls += 1;
            if (guardCalls === options.failGuardOnCall) {
              throw new Error('workspace generation closed');
            }
          },
        }
      : createWorkspaceGenerationGuard();
  if ('close' in guard && options.closed) guard.close();
  const markSessionCatalogChanged = vi.fn();
  const runtime = {
    workspaceId: 'ws-test',
    workspaceCwd,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary: false,
    trusted: options.trusted ?? true,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: CLEAN_GIT_ENV,
    },
    bridge: { markSessionCatalogChanged },
    generationGuard: guard,
  } as unknown as WorkspaceRuntime;
  return { runtime, markSessionCatalogChanged };
}

describe('runAutofixPostMergeCloseout', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const dir of tempRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('in notify_only mode: re-enumerates unresolved review threads, syncs binding to merged, and leaves linked worktree untouched', async () => {
    const fixture = await createTempGitFixture();
    tempRoots.push(fixture.root);
    const prUrl = 'https://github.com/org/repo/pull/42';
    const sessionId = '11111111-1111-4111-8111-111111111142';
    const prPath = await seedSessionBinding(
      fixture.runtimeBaseDir,
      fixture.linkedWorktree,
      sessionId,
      42,
      prUrl,
    );
    const { runtime, markSessionCatalogChanged } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
    );

    const report = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#42',
        prNumber: 42,
        prUrl,
        sessionId,
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        mode: 'notify_only',
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [
            {
              id: 'PRRT_late1',
              isOutdated: false,
              path: 'src/a.ts',
              line: 12,
              author: 'reviewer1',
              bodyPreview: 'Last-second nit before merge',
            },
          ],
        }),
      },
    );

    expect(report.mode).toBe('notify_only');
    expect(report.unresolvedThreadsStatus).toBe('ok');
    expect(report.unresolvedThreads).toHaveLength(1);
    expect(report.unresolvedThreads[0]?.id).toBe('PRRT_late1');
    expect(report.bindingSync.status).toBe('updated');
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    expect(report.worktreeCloseout).toEqual({
      status: 'skipped',
      reason: 'notify_only',
    });
    expect(report.branchCleanup).toEqual({
      status: 'skipped',
      reason: 'notify_only',
    });

    const updatedPrs = await readSessionPrs(prPath);
    expect(updatedPrs?.[0]?.state).toBe('merged');
    // Worktree stays on the original branch.
    expect(
      await git(fixture.linkedWorktree, ['symbolic-ref', '--short', 'HEAD']),
    ).toBe(fixture.branchName);
  });

  it('surfaces GraphQL thread-enumeration failures explicitly instead of reporting zero threads', async () => {
    const fixture = await createTempGitFixture();
    tempRoots.push(fixture.root);
    const prUrl = 'https://github.com/org/repo/pull/42';
    const { runtime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
    );

    const report = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#42',
        prNumber: 42,
        prUrl,
        sessionId: 'sess-missing',
        workspaceCwd: fixture.linkedWorktree,
        mode: 'notify_only',
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'error',
          error: 'API rate limit exceeded',
        }),
      },
    );

    expect(report.unresolvedThreadsStatus).toBe('error');
    expect(report.unresolvedThreadsError).toContain('rate limit');
    expect(report.summary).toContain('unresolvedThreads=error');
  });

  it('in safe_closeout mode: detaches a clean dedicated linked worktree to origin/<base> and advises (or OID-pinned deletes) the merged branch', async () => {
    const fixture = await createTempGitFixture();
    tempRoots.push(fixture.root);
    const prUrl = 'https://github.com/org/repo/pull/42';
    const sessionId = '22222222-2222-4222-8222-222222222242';
    const prPath = await seedSessionBinding(
      fixture.runtimeBaseDir,
      fixture.linkedWorktree,
      sessionId,
      42,
      prUrl,
    );
    const { runtime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
    );

    const report = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#42',
        prNumber: 42,
        prUrl,
        sessionId,
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture.featureOid,
        mode: 'safe_closeout',
        deleteMergedBranch: false,
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );

    expect(report.bindingSync.status).toBe('updated');
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
    expect(report.worktreeCloseout.status).toBe('detached');
    expect(report.worktreeCloseout.previousBranch).toBe(fixture.branchName);
    expect(report.worktreeCloseout.pinnedOid).toBe(fixture.featureOid);
    expect(report.worktreeCloseout.detachedOid).toBe(fixture.mainTipOid);
    expect(report.branchCleanup.status).toBe('advised');
    expect(report.branchCleanup.pinnedOid).toBe(fixture.featureOid);
    expect(report.branchCleanup.suggestedCommand).toContain(fixture.featureOid);

    // HEAD is actually detached at origin/main tip.
    await expect(
      git(fixture.linkedWorktree, ['symbolic-ref', '--quiet', 'HEAD']),
    ).rejects.toThrow();
    expect(await git(fixture.linkedWorktree, ['rev-parse', 'HEAD'])).toBe(
      fixture.mainTipOid,
    );
    // Branch still exists because deleteMergedBranch was false.
    expect(
      await git(fixture.mainCheckout, [
        'rev-parse',
        '--verify',
        `refs/heads/${fixture.branchName}`,
      ]),
    ).toBe(fixture.featureOid);

    // Now test explicit OID-pinned local + --force-with-lease remote branch deletion on a fresh fixture.
    const fixture2 = await createTempGitFixture('feat/pr-43');
    tempRoots.push(fixture2.root);
    // Push the feature branch to the bare remote so --force-with-lease deletion is exercised for real.
    await git(fixture2.linkedWorktree, ['push', 'origin', fixture2.branchName]);
    const { runtime: runtime2 } = makeFakeRuntime(
      fixture2.linkedWorktree,
      fixture2.runtimeBaseDir,
    );
    const report2 = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#43',
        prNumber: 43,
        prUrl: 'https://github.com/org/repo/pull/43',
        sessionId: 'sess-43',
        workspaceCwd: fixture2.linkedWorktree,
        headRefName: fixture2.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture2.featureOid,
        mode: 'safe_closeout',
        deleteMergedBranch: true,
      },
      {
        runtime: runtime2,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(report2.worktreeCloseout.status).toBe('detached');
    expect(report2.branchCleanup.status).toBe('deleted');
    expect(report2.branchCleanup.pinnedOid).toBe(fixture2.featureOid);
    expect(report2.branchCleanup.remoteDeleted).toBe(true);
    await expect(
      git(fixture2.mainCheckout, [
        'rev-parse',
        '--verify',
        `refs/heads/${fixture2.branchName}`,
      ]),
    ).rejects.toThrow();
    expect(
      await git(fixture2.mainCheckout, [
        'ls-remote',
        '--heads',
        'origin',
        `refs/heads/${fixture2.branchName}`,
      ]),
    ).toBe('');

    // If the remote branch moved past pinnedOid, remote deletion must be skipped safely.
    const fixture3 = await createTempGitFixture('feat/pr-44');
    tempRoots.push(fixture3.root);
    await git(fixture3.linkedWorktree, ['push', 'origin', fixture3.branchName]);
    // Advance remote branch directly from another checkout without updating linkedWorktree.
    await git(fixture3.bareRemote, [
      'update-ref',
      `refs/heads/${fixture3.branchName}`,
      fixture3.mainTipOid,
    ]);
    const { runtime: runtime3 } = makeFakeRuntime(
      fixture3.linkedWorktree,
      fixture3.runtimeBaseDir,
    );
    const report3 = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#44',
        prNumber: 44,
        prUrl: 'https://github.com/org/repo/pull/44',
        sessionId: 'sess-44',
        workspaceCwd: fixture3.linkedWorktree,
        headRefName: fixture3.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture3.featureOid,
        mode: 'safe_closeout',
        deleteMergedBranch: true,
      },
      {
        runtime: runtime3,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(report3.branchCleanup.status).toBe('deleted');
    expect(report3.branchCleanup.remoteDeleted).toBe(false);
    expect(report3.branchCleanup.remoteCleanupReason).toBe(
      'remote_oid_mismatch',
    );
    expect(
      await git(fixture3.mainCheckout, [
        'ls-remote',
        '--heads',
        'origin',
        `refs/heads/${fixture3.branchName}`,
      ]),
    ).toContain(fixture3.mainTipOid);
  });

  it('resolves a dormant session dedicated worktree from its persisted worktree sidecar so safe closeout detaches the worktree, not the main workspace root', async () => {
    const fixture = await createTempGitFixture('feat/pr-45');
    tempRoots.push(fixture.root);
    const prUrl = 'https://github.com/org/repo/pull/45';
    const sessionId = '55555555-5555-4555-8555-555555555545';
    const prPath = await seedSessionBinding(
      fixture.runtimeBaseDir,
      fixture.mainCheckout,
      sessionId,
      45,
      prUrl,
    );
    const chatsDir = path.dirname(prPath);
    writeFileSync(
      path.join(chatsDir, `${sessionId}.worktree.json`),
      JSON.stringify({
        slug: 'wt-pr-45',
        worktreePath: fixture.linkedWorktree,
        worktreeBranch: fixture.branchName,
        originalCwd: fixture.mainCheckout,
        workspaceCwd: fixture.mainCheckout,
        originalBranch: 'main',
        originalHeadCommit: fixture.mainTipOid,
      }),
      'utf8',
    );
    const { runtime } = makeFakeRuntime(
      fixture.mainCheckout,
      fixture.runtimeBaseDir,
    );

    const report = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#45',
        prNumber: 45,
        prUrl,
        sessionId,
        workspaceCwd: fixture.mainCheckout,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture.featureOid,
        mode: 'safe_closeout',
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );

    expect(report.bindingSync.status).toBe('updated');
    expect(report.worktreeCloseout.status).toBe('detached');
    expect(report.worktreeCloseout.worktreePath).toBe(fixture.linkedWorktree);
    expect(report.worktreeCloseout.detachedOid).toBe(fixture.mainTipOid);
    await expect(
      git(fixture.linkedWorktree, ['symbolic-ref', '--quiet', 'HEAD']),
    ).rejects.toThrow();
    expect(await git(fixture.linkedWorktree, ['rev-parse', 'HEAD'])).toBe(
      fixture.mainTipOid,
    );
    // Main checkout must remain untouched on main.
    expect(
      await git(fixture.mainCheckout, ['symbolic-ref', '--short', 'HEAD']),
    ).toBe('main');
  });

  it('refuses dirty worktrees (tracked modifications or untracked files) without touching HEAD', async () => {
    const fixture = await createTempGitFixture();
    tempRoots.push(fixture.root);
    writeFileSync(
      path.join(fixture.linkedWorktree, 'untracked.tmp'),
      'wip\n',
      'utf8',
    );
    const { runtime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
    );

    const report = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#42',
        prNumber: 42,
        prUrl: 'https://github.com/org/repo/pull/42',
        sessionId: 'sess-42',
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture.featureOid,
        mode: 'safe_closeout',
        deleteMergedBranch: true,
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );

    expect(report.worktreeCloseout.status).toBe('refused');
    expect(report.worktreeCloseout.reason).toBe('dirty_worktree');
    expect(report.branchCleanup.status).toBe('skipped');
    expect(
      await git(fixture.linkedWorktree, ['symbolic-ref', '--short', 'HEAD']),
    ).toBe(fixture.branchName);
  });

  it('refuses main checkout, branch mismatch, protected base branch, and untrusted workspaces', async () => {
    const fixture = await createTempGitFixture();
    tempRoots.push(fixture.root);

    // 1. Main checkout must never be touched even on a non-main branch.
    await git(fixture.mainCheckout, [
      'checkout',
      '-b',
      'feat/on-main-checkout',
    ]);
    const { runtime: mainRuntime } = makeFakeRuntime(
      fixture.mainCheckout,
      fixture.runtimeBaseDir,
    );
    const mainReport = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#42',
        prNumber: 42,
        prUrl: 'https://github.com/org/repo/pull/42',
        sessionId: 'sess-main',
        workspaceCwd: fixture.mainCheckout,
        headRefName: 'feat/on-main-checkout',
        baseRefName: 'main',
        mode: 'safe_closeout',
      },
      {
        runtime: mainRuntime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(mainReport.worktreeCloseout.status).toBe('refused');
    expect(mainReport.worktreeCloseout.reason).toBe('main_checkout_refused');
    expect(
      await git(fixture.mainCheckout, ['symbolic-ref', '--short', 'HEAD']),
    ).toBe('feat/on-main-checkout');

    // 2. Branch mismatch on linked worktree.
    const { runtime: wtRuntime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
    );
    const mismatchReport = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#42',
        prNumber: 42,
        prUrl: 'https://github.com/org/repo/pull/42',
        sessionId: 'sess-wt',
        workspaceCwd: fixture.linkedWorktree,
        headRefName: 'feat/different-pr',
        baseRefName: 'main',
        mode: 'safe_closeout',
      },
      {
        runtime: wtRuntime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(mismatchReport.worktreeCloseout.status).toBe('refused');
    expect(mismatchReport.worktreeCloseout.reason).toBe('branch_mismatch');

    // 3. Untrusted workspace.
    const { runtime: untrustedRuntime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
      { trusted: false },
    );
    const untrustedReport = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#42',
        prNumber: 42,
        prUrl: 'https://github.com/org/repo/pull/42',
        sessionId: 'sess-wt',
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        mode: 'safe_closeout',
      },
      {
        runtime: untrustedRuntime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(untrustedReport.worktreeCloseout.status).toBe('refused');
    expect(untrustedReport.worktreeCloseout.reason).toBe('workspace_untrusted');
  });

  it('refuses safe closeout when the PR head SHA is missing or the local branch tip is ahead of the merged PR head', async () => {
    const fixture = await createTempGitFixture('feat/pr-46');
    tempRoots.push(fixture.root);
    await git(fixture.linkedWorktree, ['push', 'origin', fixture.branchName]);
    const { runtime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
    );
    const missingReport = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#46',
        prNumber: 46,
        prUrl: 'https://github.com/org/repo/pull/46',
        sessionId: 'sess-46',
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        mode: 'safe_closeout',
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(missingReport.worktreeCloseout.status).toBe('refused');
    expect(missingReport.worktreeCloseout.reason).toBe('pr_head_sha_missing');

    // Commit locally after the PR head merged: every name/lookup still matches
    // but the tip is no longer the merged commit.
    writeFileSync(
      path.join(fixture.linkedWorktree, 'after-merge.txt'),
      'late\n',
      'utf8',
    );
    await git(fixture.linkedWorktree, ['add', 'after-merge.txt']);
    await git(fixture.linkedWorktree, [
      'commit',
      '-m',
      'post-merge local commit',
    ]);
    const aheadOid = await git(fixture.linkedWorktree, ['rev-parse', 'HEAD']);
    const aheadReport = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#46',
        prNumber: 46,
        prUrl: 'https://github.com/org/repo/pull/46',
        sessionId: 'sess-46',
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture.featureOid,
        mode: 'safe_closeout',
        deleteMergedBranch: true,
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(aheadReport.worktreeCloseout.status).toBe('refused');
    expect(aheadReport.worktreeCloseout.reason).toBe(
      'branch_not_at_merged_head',
    );
    expect(aheadReport.worktreeCloseout.pinnedOid).toBe(aheadOid);
    expect(
      await git(fixture.linkedWorktree, ['symbolic-ref', '--short', 'HEAD']),
    ).toBe(fixture.branchName);
    expect(
      await git(fixture.mainCheckout, [
        'rev-parse',
        '--verify',
        `refs/heads/${fixture.branchName}`,
      ]),
    ).toBe(aheadOid);
    expect(
      await git(fixture.mainCheckout, [
        'ls-remote',
        '--heads',
        'origin',
        `refs/heads/${fixture.branchName}`,
      ]),
    ).toContain(fixture.featureOid);
  });

  it('clears stale activity when syncing a merged binding', async () => {
    const fixture = await createTempGitFixture();
    tempRoots.push(fixture.root);
    const prUrl = 'https://github.com/org/repo/pull/42';
    const sessionId = '11111111-1111-4111-8111-111111111142';
    const prPath = await seedSessionBinding(
      fixture.runtimeBaseDir,
      fixture.linkedWorktree,
      sessionId,
      42,
      prUrl,
    );
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          42,
          {
            url: prUrl,
            activity: {
              observedAt: '2026-12-15T00:00:00.000Z',
              checks: 'failing',
            },
          },
        ],
      ]),
    );
    expect((await readSessionPrs(prPath))?.[0]?.activity?.checks).toBe(
      'failing',
    );
    const { runtime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
    );
    const report = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#42',
        prNumber: 42,
        prUrl,
        sessionId,
        workspaceCwd: fixture.linkedWorktree,
        mode: 'notify_only',
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(report.bindingSync.status).toBe('updated');
    const entry = (await readSessionPrs(prPath))?.[0];
    expect(entry?.state).toBe('merged');
    expect(entry?.activity).toBeUndefined();
  });

  it('fetches origin/<base> even when the clone remote.origin.fetch is narrowed to the PR head branch', async () => {
    const fixture = await createTempGitFixture('feat/pr-47');
    tempRoots.push(fixture.root);
    await git(fixture.mainCheckout, [
      'config',
      'remote.origin.fetch',
      `+refs/heads/${fixture.branchName}:refs/remotes/origin/${fixture.branchName}`,
    ]);
    await git(fixture.mainCheckout, [
      'update-ref',
      '-d',
      'refs/remotes/origin/main',
    ]);
    const { runtime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
    );
    const report = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#47',
        prNumber: 47,
        prUrl: 'https://github.com/org/repo/pull/47',
        sessionId: 'sess-47',
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture.featureOid,
        mode: 'safe_closeout',
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(report.worktreeCloseout.status).toBe('detached');
    expect(report.worktreeCloseout.detachedOid).toBe(fixture.mainTipOid);
    expect(await git(fixture.linkedWorktree, ['rev-parse', 'HEAD'])).toBe(
      fixture.mainTipOid,
    );
  });

  it('reports a base fetch failure as an error instead of detaching to a stale tracking ref', async () => {
    const fixture = await createTempGitFixture('feat/pr-53');
    tempRoots.push(fixture.root);
    rmSync(fixture.bareRemote, { recursive: true, force: true });
    const { runtime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
    );
    const report = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#53',
        prNumber: 53,
        prUrl: 'https://github.com/org/repo/pull/53',
        sessionId: 'sess-53',
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture.featureOid,
        mode: 'safe_closeout',
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(report.worktreeCloseout.status).toBe('error');
    expect(report.worktreeCloseout.reason).toBe('base_fetch_failed');
    expect(report.branchCleanup.status).toBe('skipped');
    expect(report.branchCleanup.reason).toBe('base_fetch_failed');
    expect(
      await git(fixture.linkedWorktree, [
        'symbolic-ref',
        '--quiet',
        '--short',
        'HEAD',
      ]),
    ).toBe(fixture.branchName);
  });

  it('reports a closed generation before checkout as a refusal rather than a git checkout error', async () => {
    const fixture = await createTempGitFixture();
    tempRoots.push(fixture.root);
    const { runtime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
      { failGuardOnCall: 3 },
    );
    const report = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#42',
        prNumber: 42,
        prUrl: 'https://github.com/org/repo/pull/42',
        sessionId: 'sess-42',
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture.featureOid,
        mode: 'safe_closeout',
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(report.worktreeCloseout.status).toBe('refused');
    expect(report.worktreeCloseout.reason).toBe('workspace_generation_closed');
    expect(report.branchCleanup.status).toBe('skipped');
  });

  it('refuses branch deletion when the generation closes after detach, leaving local and remote branches intact', async () => {
    const fixture = await createTempGitFixture('feat/pr-48');
    tempRoots.push(fixture.root);
    await git(fixture.linkedWorktree, ['push', 'origin', fixture.branchName]);
    const { runtime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
      { failGuardOnCall: 4 },
    );
    const report = await runAutofixPostMergeCloseout(
      {
        prKey: 'github.com/org/repo#48',
        prNumber: 48,
        prUrl: 'https://github.com/org/repo/pull/48',
        sessionId: 'sess-48',
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture.featureOid,
        mode: 'safe_closeout',
        deleteMergedBranch: true,
      },
      {
        runtime,
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      },
    );
    expect(report.worktreeCloseout.status).toBe('detached');
    expect(report.branchCleanup.status).toBe('refused');
    expect(report.branchCleanup.reason).toBe('workspace_generation_closed');
    expect(
      await git(fixture.mainCheckout, [
        'rev-parse',
        '--verify',
        `refs/heads/${fixture.branchName}`,
      ]),
    ).toBe(fixture.featureOid);
    expect(
      await git(fixture.mainCheckout, [
        'ls-remote',
        '--heads',
        'origin',
        `refs/heads/${fixture.branchName}`,
      ]),
    ).toContain(fixture.featureOid);
  });

  it.skipIf(process.platform === 'win32')(
    'parses a linked worktree whose path embeds a newline without losing the real entry',
    async () => {
      const fixture = await createTempGitFixture();
      tempRoots.push(fixture.root);
      const evilPath = path.join(fixture.root, 'evil\nworktree fake');
      await git(fixture.mainCheckout, [
        'worktree',
        'add',
        '-b',
        'feat/evil',
        evilPath,
        'origin/main',
      ]);
      writeFileSync(path.join(evilPath, 'evil.txt'), 'x\n', 'utf8');
      await git(evilPath, ['add', 'evil.txt']);
      await git(evilPath, ['commit', '-m', 'evil commit']);
      const evilOid = await git(evilPath, ['rev-parse', 'HEAD']);
      const { runtime } = makeFakeRuntime(evilPath, fixture.runtimeBaseDir);
      const report = await runAutofixPostMergeCloseout(
        {
          prKey: 'github.com/org/repo#49',
          prNumber: 49,
          prUrl: 'https://github.com/org/repo/pull/49',
          sessionId: 'sess-49',
          workspaceCwd: evilPath,
          headRefName: 'feat/evil',
          baseRefName: 'main',
          expectedHeadSha: evilOid,
          mode: 'safe_closeout',
        },
        {
          runtime,
          listUnresolvedReviewThreads: async () => ({
            status: 'ok',
            truncated: false,
            threads: [],
          }),
        },
      );
      expect(report.worktreeCloseout.status).toBe('detached');
      expect(report.worktreeCloseout.worktreePath).toBe(evilPath);
      expect(await git(evilPath, ['rev-parse', 'HEAD'])).toBe(
        fixture.mainTipOid,
      );
    },
  );

  it('exposes the persisted worktree sidecar through createPrWatchDeps resolveSessionWorktreePath', async () => {
    const fixture = await createTempGitFixture('feat/pr-52');
    tempRoots.push(fixture.root);
    const prUrl = 'https://github.com/org/repo/pull/52';
    const sessionId = '66666666-6666-4666-8666-666666666552';
    const prPath = await seedSessionBinding(
      fixture.runtimeBaseDir,
      fixture.mainCheckout,
      sessionId,
      52,
      prUrl,
    );
    writeFileSync(
      path.join(path.dirname(prPath), `${sessionId}.worktree.json`),
      JSON.stringify({
        slug: 'wt-pr-52',
        worktreePath: fixture.linkedWorktree,
        worktreeBranch: fixture.branchName,
        originalCwd: fixture.mainCheckout,
        workspaceCwd: fixture.mainCheckout,
        originalBranch: 'main',
        originalHeadCommit: fixture.mainTipOid,
      }),
      'utf8',
    );
    const { runtime } = makeFakeRuntime(
      fixture.mainCheckout,
      fixture.runtimeBaseDir,
    );
    const registry = {
      primary: runtime,
      listAll: () => [runtime],
      getEntryByWorkspaceCwd: (cwd: string) =>
        cwd === fixture.mainCheckout
          ? {
              state: 'active',
              current: { guard: runtime.generationGuard, runtime },
            }
          : undefined,
    } as unknown as WorkspaceRegistry;
    const gate = new AutofixConcurrencyGate({ maxConcurrentRounds: 2 });
    try {
      const deps = createPrWatchDeps({
        workspaceRegistry: registry,
        subscription: {
          eventsForHost: () => new Set(),
          actionsForEvent: () => undefined,
          anyEvents: false,
        },
        wakeDormant: true,
        archiveCoordinator: () => undefined,
        restore: vi.fn(async () => ({ kind: 'unavailable' as const })) as never,
        hostedGithubChannels: () => [],
        autofixPr: {
          maxConcurrentRounds: 2,
          centralDriver: true,
          onMerged: 'notify_only',
          deleteMergedBranch: false,
        },
        autofixGate: gate,
      });
      const resolved = await deps.drain.resolveSessionWorktreePath?.({
        sessionId,
        workspaceCwd: fixture.mainCheckout,
        url: prUrl,
      });
      expect(resolved).toBe(fixture.linkedWorktree);
    } finally {
      gate.dispose();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not memoize a closeout whose branch cleanup errored so a later tick retries the engine',
    async () => {
      const fixture = await createTempGitFixture('feat/pr-50');
      tempRoots.push(fixture.root);
      await git(fixture.linkedWorktree, ['push', 'origin', fixture.branchName]);
      const fakeBin = path.join(fixture.root, 'fake-bin');
      mkdirSync(fakeBin, { recursive: true });
      const realGit = (
        await execFileAsync('sh', ['-c', 'command -v git'], {
          env: CLEAN_GIT_ENV,
        })
      ).stdout.trim();
      const gitShim = path.join(fakeBin, 'git');
      writeFileSync(
        gitShim,
        `#!/bin/sh\ncase "$*" in *"update-ref -d"*) echo "simulated update-ref failure" >&2; exit 1;; esac\nexec ${realGit} "$@"\n`,
        'utf8',
      );
      chmodSync(gitShim, 0o755);
      const { runtime } = makeFakeRuntime(
        fixture.linkedWorktree,
        fixture.runtimeBaseDir,
      );
      const runtimeEnv = (
        runtime as unknown as {
          env: { effectiveEnv: Record<string, string | undefined> };
        }
      ).env;
      runtimeEnv.effectiveEnv = {
        ...CLEAN_GIT_ENV,
        PATH: `${fakeBin}:${CLEAN_GIT_ENV['PATH'] ?? ''}`,
      };
      const listThreads = vi.fn(async () => ({
        status: 'ok' as const,
        truncated: false,
        threads: [],
      }));
      const onCloseoutComplete = vi.fn();
      const registry = {
        primary: runtime,
        getEntryByWorkspaceCwd: (cwd: string) =>
          cwd === fixture.linkedWorktree
            ? {
                state: 'active',
                current: {
                  guard: runtime.generationGuard,
                  runtime,
                },
              }
            : undefined,
        listAll: () => [runtime],
      } as unknown as WorkspaceRegistry;
      const driver = new AutofixCentralDriver({
        config: {
          maxConcurrentRounds: 2,
          centralDriver: true,
          onMerged: 'safe_closeout',
          deleteMergedBranch: true,
        },
        resolveWorkspaceRuntime: (cwd) =>
          resolveStrictWorkspaceRuntime(registry, cwd),
        isSessionLive: () => true,
        wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
        deliverPrompt: vi.fn(async () => ({ deduplicated: false })),
        listUnresolvedReviewThreads: listThreads,
        onCloseoutComplete,
      });
      try {
        const input = {
          prKey: 'github.com/org/repo#50',
          prNumber: 50,
          prUrl: 'https://github.com/org/repo/pull/50',
          sessionId: 'sess-50',
          workspaceCwd: fixture.linkedWorktree,
          headRefName: fixture.branchName,
          baseRefName: 'main',
          expectedHeadSha: fixture.featureOid,
        };
        const first = await driver.handleMergedPr(input);
        expect(first?.branchCleanup.status).toBe('error');
        expect(listThreads).toHaveBeenCalledTimes(1);

        const second = await driver.handleMergedPr(input);
        expect(onCloseoutComplete).toHaveBeenCalledTimes(2);
        expect(listThreads).toHaveBeenCalledTimes(2);
        expect(second?.worktreeCloseout.status).toBe('skipped');
      } finally {
        driver.dispose();
      }
    },
  );

  it('does not memoize a closeout whose review-thread enumeration errored so a later tick retries the engine', async () => {
    const fixture = await createTempGitFixture('feat/pr-51');
    tempRoots.push(fixture.root);
    const { runtime } = makeFakeRuntime(
      fixture.linkedWorktree,
      fixture.runtimeBaseDir,
    );
    const listThreads = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'error' as const,
        error: 'graphql boom',
      })
      .mockResolvedValueOnce({
        status: 'ok' as const,
        truncated: false,
        threads: [],
      });
    const onCloseoutComplete = vi.fn();
    const registry = {
      primary: runtime,
      getEntryByWorkspaceCwd: (cwd: string) =>
        cwd === fixture.linkedWorktree
          ? {
              state: 'active',
              current: {
                guard: runtime.generationGuard,
                runtime,
              },
            }
          : undefined,
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;
    const driver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'safe_closeout',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt: vi.fn(async () => ({ deduplicated: false })),
      listUnresolvedReviewThreads: listThreads,
      onCloseoutComplete,
    });
    try {
      const input = {
        prKey: 'github.com/org/repo#51',
        prNumber: 51,
        prUrl: 'https://github.com/org/repo/pull/51',
        sessionId: 'sess-51',
        workspaceCwd: fixture.linkedWorktree,
        headRefName: fixture.branchName,
        baseRefName: 'main',
        expectedHeadSha: fixture.featureOid,
      };
      const first = await driver.handleMergedPr(input);
      expect(first?.unresolvedThreadsStatus).toBe('error');
      expect(first?.worktreeCloseout.status).toBe('detached');
      expect(onCloseoutComplete).toHaveBeenCalledTimes(1);

      const second = await driver.handleMergedPr(input);
      expect(second?.unresolvedThreadsStatus).toBe('ok');
      expect(listThreads).toHaveBeenCalledTimes(2);
      expect(onCloseoutComplete).toHaveBeenCalledTimes(2);

      const third = await driver.handleMergedPr(input);
      expect(third).toBeUndefined();
      expect(listThreads).toHaveBeenCalledTimes(2);
    } finally {
      driver.dispose();
    }
  });
});
