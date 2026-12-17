/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { autofixPrPaths } from '../../commands/autofix-pr/state.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { createActiveAutofixWatchChecker } from './pr-watch-autofix-mutex.js';
import {
  buildDrainPrompt,
  createPrWatchDrainState,
  runPrWatchDrainTick,
  type PrWatchDrainDeps,
} from './pr-watch-drain.js';
import {
  readPrWatchState,
  writePrWatchState,
  type PrWatchIdentity,
  type PrWatchPendingEntry,
  type PrWatchState,
} from './pr-watch-store.js';

const PR: PrWatchIdentity = {
  host: 'github.com',
  repo: 'acme/app',
  number: 77,
};
const PR_URL = 'https://github.com/acme/app/pull/77';
const T1 = '2026-12-17T12:00:00.000Z';

function makeRuntime(workspaceCwd: string, trusted = true): WorkspaceRuntime {
  return {
    workspaceCwd,
    trusted,
    primary: true,
    sessionRuntimeBaseDir: path.join(workspaceCwd, '.qwen-runtime'),
  } as unknown as WorkspaceRuntime;
}

function makeBinding(
  sessionId: string,
  workspaceCwd: string,
  role?: 'review' | 'verify' | 'fix',
  lastActivityAt = T1,
): SessionPrBindingSummary {
  return {
    sessionId,
    workspaceCwd,
    lastActivityAt,
    prs: [
      {
        number: PR.number,
        url: PR_URL,
        state: 'open',
        ...(role ? { role } : {}),
      },
    ],
  };
}

function makeWatchState(pending: PrWatchPendingEntry[]): PrWatchState {
  return {
    pr: PR,
    observedAt: T1,
    lastBoundAt: T1,
    state: 'open',
    title: 'Fix mutex',
    headSha: 'abc123',
    checks: 'failing',
    pending,
  };
}

describe('pr-watch-drain autofix-pr mutex and comment prompt rendering', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function mkTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('suppresses repair/review/comment events for fix and untyped roles when autofix-pr watch is active, while keeping review/verify and state_change', async () => {
    const watchDir = mkTempDir('pr-watch-mutex-');
    const workspaceCwd = mkTempDir('pr-watch-ws-');
    const runtime = makeRuntime(workspaceCwd);

    const pending: PrWatchPendingEntry[] = [
      {
        type: 'ci_failure',
        key: 'pr-state:acme/app#77:ci_failure:abc123',
        summary: 'CI failed',
        detectedAt: T1,
      },
      {
        type: 'new_comment',
        key: 'pr-state:acme/app#77:new_comment:IC_9',
        summary: 'New pull request comment from reviewer-alice',
        detectedAt: T1,
        sender: 'reviewer-alice',
        commentId: 'IC_9',
        commentCreatedAt: T1,
      },
      {
        type: 'state_change',
        key: 'pr-state:acme/app#77:state_change:merged',
        summary: 'PR merged',
        detectedAt: T1,
      },
    ];
    await writePrWatchState(watchDir, PR, makeWatchState(pending));

    const admitted: Array<{ sessionId: string; promptText: string }> = [];
    const logs: string[] = [];
    const actions = new Map<string, string>([
      ['fix:ci_failure', 'Fix CI on #%pr%'],
      ['fix:new_comment', 'Handle comment from %sender% on #%pr%'],
      ['fix:state_change', 'PR #%pr% state changed'],
      ['review:new_comment', 'Review comment from %sender% on #%pr%'],
      ['verify:ci_failure', 'Verify CI on #%pr%'],
    ]);

    const deps: PrWatchDrainDeps = {
      watchDir,
      locks: new PathMutexRegistry(),
      scanBindings: async () => ({
        bindings: [
          makeBinding('sess-fix', workspaceCwd, 'fix'),
          makeBinding('sess-review', workspaceCwd, 'review'),
          makeBinding('sess-verify', workspaceCwd, 'verify'),
        ],
        partial: false,
      }),
      resolveRuntime: () => runtime,
      isSessionLive: () => true,
      wakeSession: async () => ({ kind: 'unavailable' }),
      admitPrompt: async (_rt, sessionId, promptText) => {
        admitted.push({ sessionId, promptText });
        return { deduplicated: false };
      },
      readPushedHeads: async () => undefined,
      actionsForEvent: () => actions,
      isAutofixWatchActive: async () => true,
      now: () => Date.parse(T1) + 1000,
      log: (msg) => logs.push(msg),
    };

    const drainState = createPrWatchDrainState();
    await runPrWatchDrainTick([runtime], deps, drainState, false);

    // fix role suppressed for ci_failure & new_comment, but still gets state_change.
    // verify gets ci_failure, review gets new_comment with %sender% rendered.
    expect(admitted.map((item) => item.sessionId)).toEqual([
      'sess-verify',
      'sess-review',
      'sess-fix',
    ]);
    expect(admitted[1]!.promptText).toContain(
      'Review comment from reviewer-alice on #77',
    );
    expect(admitted[1]!.promptText).toContain('Comment ID: IC_9');
    expect(
      logs.some((line) => line.includes('active /autofix-pr watch owns')),
    ).toBe(true);

    // Pending is completely drained and suppressed keys are recorded in delivered
    // so subsequent ticks do not retry in a loop.
    const persisted = await readPrWatchState(watchDir, PR);
    expect(persisted.kind).toBe('state');
    if (persisted.kind !== 'state') return;
    expect(persisted.state.pending).toBeUndefined();
    expect(persisted.state.delivered).toContain(
      'pr-state:acme/app#77:ci_failure:abc123:fix',
    );
    expect(persisted.state.delivered).toContain(
      'pr-state:acme/app#77:new_comment:IC_9:fix',
    );
  });

  it('suppresses untyped legacy delivery when autofix-pr watch is active and delivers normally when inactive or predicate throws', async () => {
    const watchDir = mkTempDir('pr-watch-legacy-mutex-');
    const workspaceCwd = mkTempDir('pr-watch-legacy-ws-');
    const runtime = makeRuntime(workspaceCwd);

    const entry: PrWatchPendingEntry = {
      type: 'review_changes_requested',
      key: 'pr-state:acme/app#77:review_changes_requested:abc123',
      summary: 'Changes requested on pull request',
      detectedAt: T1,
    };
    await writePrWatchState(watchDir, PR, makeWatchState([entry]));

    const admitted: string[] = [];
    const logs: string[] = [];
    const baseDeps: PrWatchDrainDeps = {
      watchDir,
      locks: new PathMutexRegistry(),
      scanBindings: async () => ({
        bindings: [makeBinding('sess-untyped', workspaceCwd)],
        partial: false,
      }),
      resolveRuntime: () => runtime,
      isSessionLive: () => true,
      wakeSession: async () => ({ kind: 'unavailable' }),
      admitPrompt: async (_rt, sessionId) => {
        admitted.push(sessionId);
        return { deduplicated: false };
      },
      readPushedHeads: async () => undefined,
      isAutofixWatchActive: async () => true,
      now: () => Date.parse(T1) + 1000,
      log: (msg) => logs.push(msg),
    };

    await runPrWatchDrainTick(
      [runtime],
      baseDeps,
      createPrWatchDrainState(),
      false,
    );
    expect(admitted).toEqual([]);
    const afterSuppress = await readPrWatchState(watchDir, PR);
    expect(afterSuppress.kind).toBe('state');
    if (afterSuppress.kind === 'state') {
      expect(afterSuppress.state.pending).toBeUndefined();
      expect(afterSuppress.state.delivered).toContain(entry.key);
    }

    // When the predicate throws, fail open and still deliver without crashing.
    const entry2: PrWatchPendingEntry = {
      type: 'unresolved_review_threads',
      key: 'pr-state:acme/app#77:unresolved_review_threads:abc123:2',
      summary: '2 unresolved review threads (+2)',
      detectedAt: T1,
    };
    await writePrWatchState(watchDir, PR, makeWatchState([entry2]));
    await runPrWatchDrainTick(
      [runtime],
      {
        ...baseDeps,
        isAutofixWatchActive: async () => {
          throw new Error('disk read boom');
        },
      },
      createPrWatchDrainState(),
      false,
    );
    expect(admitted).toEqual(['sess-untyped']);
    expect(logs.some((line) => line.includes('mutex check failed'))).toBe(true);
  });

  it('createActiveAutofixWatchChecker detects active watches from local state files without git/network and ignores ended/stopped/untrusted watches', async () => {
    const trustedWs = mkTempDir('autofix-trusted-');
    const untrustedWs = mkTempDir('autofix-untrusted-');

    const writeAutofixState = (
      root: string,
      overrides: Record<string, unknown> = {},
    ) => {
      const paths = autofixPrPaths(root, PR.number);
      mkdirSync(path.dirname(paths.statePath), { recursive: true });
      writeFileSync(
        paths.statePath,
        JSON.stringify({
          version: 1,
          sessionId: 'sess-owner',
          host: 'github.com',
          owner: 'acme',
          repo: 'app',
          prNumber: PR.number,
          remote: 'origin',
          pushTarget: 'origin',
          headRefName: 'feat/test',
          baseRefName: 'main',
          branch: 'feat/test',
          worktreePath: paths.worktreePath,
          viewer: 'me',
          prAuthor: 'me',
          lastKnownHeadSha: 'a'.repeat(40),
          pushedShas: [],
          handledCommentIds: [],
          postedCommentIds: [],
          preparedAt: T1,
          watch: {
            every: 10,
            reply: true,
            instructions: '',
            task: 'a1b2c3d4e5f6',
          },
          ...overrides,
        }),
      );
      return paths;
    };

    // Untrusted workspace watch is ignored.
    writeAutofixState(untrustedWs);
    const checker = createActiveAutofixWatchChecker({
      workspaceRegistry: {
        listAll: () => [
          makeRuntime(trustedWs, true),
          makeRuntime(untrustedWs, false),
        ],
      },
    });
    expect(await checker(PR, [untrustedWs])).toBe(false);

    // Active watch in trusted workspace returns true.
    const trustedPaths = writeAutofixState(trustedWs);
    expect(await checker(PR, [trustedWs])).toBe(true);

    // Ended watch returns false.
    writeAutofixState(trustedWs, {
      ended: { at: T1, reason: 'stopped by user' },
    });
    expect(await checker(PR, [trustedWs])).toBe(false);

    // Watch without scheduled task (--once) returns false.
    writeAutofixState(trustedWs, { watch: undefined });
    expect(await checker(PR, [trustedWs])).toBe(false);

    // Gate cursor marked stopped returns false.
    writeAutofixState(trustedWs);
    writeFileSync(
      trustedPaths.gatePath,
      JSON.stringify({
        version: 1,
        host: 'github.com',
        owner: 'acme',
        repo: 'app',
        prNumber: PR.number,
        viewer: 'me',
        prAuthor: 'me',
        headSha: 'abc123',
        reportedCommentIds: [],
        reportedChecks: [],
        conflictSha: null,
        stopped: 'merged',
        reportedTruncated: [],
      }),
    );
    expect(await checker(PR, [trustedWs])).toBe(false);
  });

  it('renders %sender% and safe comment metadata in buildDrainPrompt without leaking untrusted text into trusted directives', () => {
    const state = makeWatchState([]);
    const prompt = buildDrainPrompt(
      state,
      {
        type: 'new_comment',
        key: 'pr-state:acme/app#77:new_comment:IC_42',
        summary: 'New pull request comment from reviewer-dan',
        detectedAt: T1,
        sender: 'reviewer-dan',
        commentId: 'IC_42',
        commentCreatedAt: T1,
      },
      {
        sessionId: 'sess-1',
        workspaceCwd: '/repo',
        role: 'review',
        url: PR_URL,
      },
      new Map([['review:new_comment', 'Check %sender% on %repo%#%pr%']]),
    );
    expect(prompt).toContain('Check reviewer-dan on acme/app#77');
    expect(prompt).toContain('Sender: reviewer-dan');
    expect(prompt).toContain('Comment ID: IC_42');
    expect(prompt).toContain(`Comment Created At: ${T1}`);
  });
});
