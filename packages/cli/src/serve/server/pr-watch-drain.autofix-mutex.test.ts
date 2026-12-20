/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  writeCronTasks,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  autofixPrPaths,
  type AutofixPrState,
} from '@qwen-code/serve/support/commands/autofix-pr/state.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import { expectedAutofixTask } from '../routes/pr-link-lifecycle.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { AutofixCentralDriver } from './autofix-central-driver.js';
import { resolveAutofixPrConfig } from './pr-watch-config.js';
import {
  createActiveAutofixWatchChecker,
  createAutofixWatchLookupCache,
  createSelfCommentContextResolver,
} from './pr-watch-autofix-mutex.js';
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

function makeRuntime(
  workspaceCwd: string,
  trusted = true,
  liveSessions: Array<{ sessionId: string; worktree?: { path: string } }> = [],
): WorkspaceRuntime {
  return {
    workspaceCwd,
    trusted,
    primary: true,
    sessionRuntimeBaseDir: path.join(workspaceCwd, '.qwen-runtime'),
    bridge: {
      listWorkspaceSessions: () => liveSessions,
    },
  } as unknown as WorkspaceRuntime;
}

function makeBinding(
  sessionId: string,
  workspaceCwd: string,
  role?: 'review' | 'verify' | 'fix',
  updatedAt = T1,
): SessionPrBindingSummary {
  return {
    sessionId,
    workspaceCwd,
    updatedAt,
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

  it('createActiveAutofixWatchChecker detects active watches from local state files (workspace root & linked worktrees) without git/network and requires a live enabled cron schedule', async () => {
    const trustedWs = mkTempDir('autofix-trusted-');
    const untrustedWs = mkTempDir('autofix-untrusted-');
    const externalWorktree = mkTempDir('autofix-linked-wt-');
    const nestedWorktree = path.join(trustedWs, '.qwen', 'worktrees', 'wt-77');
    mkdirSync(nestedWorktree, { recursive: true });

    const writeAutofixState = (
      root: string,
      overrides: Record<string, unknown> = {},
    ) => {
      const paths = autofixPrPaths(root, PR.number);
      mkdirSync(path.dirname(paths.statePath), { recursive: true });
      const state: AutofixPrState = {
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
      } as AutofixPrState;
      writeFileSync(paths.statePath, JSON.stringify(state));
      return { paths, state };
    };

    const writeMatchingCronTask = async (
      runtime: WorkspaceRuntime,
      state: AutofixPrState,
      overrides: Partial<DurableCronTask> = {},
    ) => {
      const expected = expectedAutofixTask(state, state.watch!)!;
      const task: DurableCronTask = {
        id: 'cron-autofix-77',
        cron: '*/10 * * * *',
        prompt: expected.prompt,
        gate: expected.gate,
        recurring: true,
        enabled: true,
        sessionId: state.sessionId,
        createdAt: Date.parse(T1),
        lastFiredAt: null,
        ...overrides,
      };
      await Storage.runWithResolvedRuntimeBaseDir(
        runtime.sessionRuntimeBaseDir,
        () => writeCronTasks(runtime.workspaceCwd, [task]),
      );
    };

    const trustedRuntime = makeRuntime(trustedWs, true, [
      { sessionId: 'sess-owner', worktree: { path: externalWorktree } },
    ]);
    const untrustedRuntime = makeRuntime(untrustedWs, false);

    // Untrusted workspace watch is ignored even with cron task.
    const untrustedWritten = writeAutofixState(untrustedWs);
    await writeMatchingCronTask(untrustedRuntime, untrustedWritten.state);
    const checker = createActiveAutofixWatchChecker({
      workspaceRegistry: {
        listAll: () => [trustedRuntime, untrustedRuntime],
      },
    });
    expect(await checker(PR, [untrustedWs])).toBe(false);

    // Active state file WITHOUT a matching cron task fails open (false).
    const trustedWritten = writeAutofixState(trustedWs);
    expect(await checker(PR, [trustedWs])).toBe(false);

    // A cron task whose --task token merely has watch.task as a prefix does not match.
    await writeMatchingCronTask(trustedRuntime, trustedWritten.state, {
      gate: `qwen autofix-pr snapshot 77 --gate --task ${trustedWritten.state.watch!.task}999`,
      prompt: 'unrelated',
    });
    expect(await checker(PR, [trustedWs])).toBe(false);

    // Adding an enabled matching cron task activates the watch (true).
    await writeMatchingCronTask(trustedRuntime, trustedWritten.state);
    expect(await checker(PR, [trustedWs])).toBe(true);

    // Disabling the cron task fails open (false).
    await writeMatchingCronTask(trustedRuntime, trustedWritten.state, {
      enabled: false,
    });
    expect(await checker(PR, [trustedWs])).toBe(false);

    // Re-enabling cron task, ended watch returns false.
    await writeMatchingCronTask(trustedRuntime, trustedWritten.state);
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
      trustedWritten.paths.gatePath,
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

    // Watch rooted in a linked session worktree (reported by bridge) is detected.
    rmSync(trustedWritten.paths.statePath, { force: true });
    rmSync(trustedWritten.paths.gatePath, { force: true });
    const linkedWritten = writeAutofixState(externalWorktree);
    await writeMatchingCronTask(trustedRuntime, linkedWritten.state);
    expect(await checker(PR, [trustedWs])).toBe(true);

    // Watch rooted in <workspace>/.qwen/worktrees/<name> is detected even when
    // the session is dormant (not returned by bridge.listWorkspaceSessions).
    rmSync(linkedWritten.paths.statePath, { force: true });
    const dormantRuntime = makeRuntime(trustedWs, true, []);
    const dormantChecker = createActiveAutofixWatchChecker({
      workspaceRegistry: { listAll: () => [dormantRuntime] },
    });
    const nestedWritten = writeAutofixState(nestedWorktree);
    await writeMatchingCronTask(dormantRuntime, nestedWritten.state);
    expect(await dormantChecker(PR, [trustedWs])).toBe(true);

    // Watch rooted under a custom/nested worktree.root is detected for a
    // dormant session by reading the runtime's effective worktree.root setting.
    const makeWorktreeRootRuntime = (
      workspaceCwd: string,
      homeDir: string,
    ): WorkspaceRuntime =>
      ({
        ...makeRuntime(workspaceCwd, true, []),
        env: {
          mode: 'parent-process',
          overlayKeys: [],
          effectiveEnv: {
            HOME: homeDir,
            USERPROFILE: homeDir,
            QWEN_HOME: path.join(homeDir, '.qwen'),
            QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(
              homeDir,
              'missing-system-settings.json',
            ),
            QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
              homeDir,
              'missing-system-defaults.json',
            ),
          },
        },
      }) as WorkspaceRuntime;
    for (const { root, relative } of [
      { root: 'custom-wt', relative: 'custom-wt/sess-1' },
      {
        root: '.qwen/worktrees/team',
        relative: '.qwen/worktrees/team/sess-1',
      },
    ]) {
      const workspaceCwd = mkTempDir('autofix-custom-ws-');
      const homeDir = mkTempDir('autofix-custom-home-');
      mkdirSync(path.join(workspaceCwd, '.qwen'), { recursive: true });
      writeFileSync(
        path.join(workspaceCwd, '.qwen', 'settings.json'),
        JSON.stringify({ worktree: { root } }),
      );
      const worktreeRoot = path.join(workspaceCwd, relative);
      mkdirSync(worktreeRoot, { recursive: true });
      const customRuntime = makeWorktreeRootRuntime(workspaceCwd, homeDir);
      const customWritten = writeAutofixState(worktreeRoot);
      await writeMatchingCronTask(customRuntime, customWritten.state);
      const customChecker = createActiveAutofixWatchChecker({
        workspaceRegistry: { listAll: () => [customRuntime] },
      });
      expect(await customChecker(PR, [workspaceCwd])).toBe(true);
    }
  });

  it('self-comment resolver ignores planted state files without a live cron-backed watch and stops trusting a stopped watch', async () => {
    const trustedWs = mkTempDir('autofix-plant-trusted-');
    const prBranchWorktree = path.join(
      trustedWs,
      '.qwen',
      'worktrees',
      'pr-77',
    );
    mkdirSync(prBranchWorktree, { recursive: true });
    const paths = autofixPrPaths(prBranchWorktree, PR.number);
    mkdirSync(path.dirname(paths.statePath), { recursive: true });
    const planted: AutofixPrState = {
      version: 1,
      sessionId: 'attacker-session',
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
      viewer: 'victim-reviewer',
      prAuthor: 'attacker',
      lastKnownHeadSha: 'a'.repeat(40),
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: ['IC_victim'],
      preparedAt: T1,
      watch: {
        every: 10,
        reply: true,
        instructions: '',
        task: 'deadbeefcafe',
      },
    } as AutofixPrState;
    writeFileSync(paths.statePath, JSON.stringify(planted));

    const runtime = makeRuntime(trustedWs, true, []);
    const registry = { listAll: () => [runtime] };
    const resolver = createSelfCommentContextResolver({
      workspaceRegistry: registry,
      env: {},
    });
    const checker = createActiveAutofixWatchChecker({
      workspaceRegistry: registry,
    });

    // A committed state file in a PR-branch worktree with an active-looking
    // watch has no matching cron task, so neither its viewer nor its
    // postedCommentIds may suppress daemon-wide comment delivery.
    expect(await checker(PR, [trustedWs])).toBe(false);
    expect(await resolver(PR)).toEqual({
      logins: [],
      commentIds: new Set(),
    });

    // Adding the runtime-dir cron task proves a live watch, so the same state
    // is now trusted (viewer and postedCommentIds are collected).
    const expected = expectedAutofixTask(planted, planted.watch!)!;
    await Storage.runWithResolvedRuntimeBaseDir(
      runtime.sessionRuntimeBaseDir,
      () =>
        writeCronTasks(trustedWs, [
          {
            id: 'cron-autofix-77',
            cron: '*/10 * * * *',
            prompt: expected.prompt,
            gate: expected.gate,
            recurring: true,
            enabled: true,
            sessionId: planted.sessionId,
            createdAt: Date.parse(T1),
            lastFiredAt: null,
          },
        ]),
    );
    expect(await checker(PR, [trustedWs])).toBe(true);
    const liveCtx = await resolver(PR);
    expect(liveCtx.logins).toContain('victim-reviewer');
    expect(liveCtx.commentIds.has('IC_victim')).toBe(true);

    // Once the gate cursor reports stopped, the state stops counting as live.
    writeFileSync(
      paths.gatePath,
      JSON.stringify({
        version: 1,
        host: 'github.com',
        owner: 'acme',
        repo: 'app',
        prNumber: PR.number,
        viewer: 'victim-reviewer',
        prAuthor: 'attacker',
        headSha: 'abc123',
        reportedCommentIds: [],
        reportedChecks: [],
        conflictSha: null,
        stopped: 'merged',
        reportedTruncated: [],
      }),
    );
    expect(await checker(PR, [trustedWs])).toBe(false);
    expect(await resolver(PR)).toEqual({
      logins: [],
      commentIds: new Set(),
    });
  });

  it('shares a short-lived per-workspace autofix lookup cache between the checker and self-comment resolver', async () => {
    const workspaceCwd = mkTempDir('autofix-cache-ws-');
    const listSessions = vi.fn(() => []);
    const runtime = {
      ...makeRuntime(workspaceCwd, true, []),
      bridge: { listWorkspaceSessions: listSessions },
    } as unknown as WorkspaceRuntime;
    let nowMs = 1_000;
    const cache = createAutofixWatchLookupCache({
      now: () => nowMs,
      ttlMs: 5_000,
    });
    const registry = { listAll: () => [runtime] };
    const resolver = createSelfCommentContextResolver({
      workspaceRegistry: registry,
      env: {},
      cache,
    });
    const checker = createActiveAutofixWatchChecker({
      workspaceRegistry: registry,
      cache,
    });

    expect(await checker(PR, [workspaceCwd])).toBe(false);
    expect(listSessions).toHaveBeenCalledTimes(1);
    await resolver(PR);
    expect(listSessions).toHaveBeenCalledTimes(1);

    cache.clear();
    await resolver(PR);
    expect(listSessions).toHaveBeenCalledTimes(2);

    nowMs += 6_000;
    await resolver(PR);
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it('matches a port-bearing enterprise autofix state against the portless watch identity and fails open on an unreadable gate cursor', async () => {
    const workspaceCwd = mkTempDir('autofix-port-ws-');
    const runtime = makeRuntime(workspaceCwd);
    const paths = autofixPrPaths(workspaceCwd, PR.number);
    mkdirSync(path.dirname(paths.statePath), { recursive: true });
    const state: AutofixPrState = {
      version: 1,
      sessionId: 'sess-owner',
      host: 'ghe.corp.example:8443',
      owner: 'acme',
      repo: 'app',
      prNumber: PR.number,
      remote: 'origin',
      pushTarget: 'origin',
      headRefName: 'feat/test',
      baseRefName: 'main',
      branch: 'feat/test',
      worktreePath: paths.worktreePath,
      viewer: 'state-viewer',
      prAuthor: 'me',
      lastKnownHeadSha: 'a'.repeat(40),
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: ['IC_posted'],
      preparedAt: T1,
      watch: {
        every: 10,
        reply: true,
        instructions: '',
        task: 'a1b2c3d4e5f6',
      },
    } as AutofixPrState;
    writeFileSync(paths.statePath, JSON.stringify(state));
    const expected = expectedAutofixTask(state, state.watch!)!;
    await Storage.runWithResolvedRuntimeBaseDir(
      runtime.sessionRuntimeBaseDir,
      () =>
        writeCronTasks(workspaceCwd, [
          {
            id: 'cron-autofix-77',
            cron: '*/10 * * * *',
            prompt: expected.prompt,
            gate: expected.gate,
            recurring: true,
            enabled: true,
            sessionId: state.sessionId,
            createdAt: Date.parse(T1),
            lastFiredAt: null,
          },
        ]),
    );

    const ghePr: PrWatchIdentity = {
      host: 'ghe.corp.example',
      repo: 'acme/app',
      number: PR.number,
    };
    const registry = { listAll: () => [runtime] };
    const checker = createActiveAutofixWatchChecker({
      workspaceRegistry: registry,
    });
    expect(await checker(ghePr, [workspaceCwd])).toBe(true);

    const selfContext = await createSelfCommentContextResolver({
      workspaceRegistry: registry,
      env: {},
    })(ghePr);
    expect(selfContext.logins).toContain('state-viewer');
    expect(selfContext.commentIds.has('IC_posted')).toBe(true);

    writeFileSync(paths.gatePath, '{ not valid json');
    expect(await checker(ghePr, [workspaceCwd])).toBe(false);
  });

  it('falls through suppressed fix/untyped binders to review/verify binders in template-less generic mode', async () => {
    const watchDir = mkTempDir('pr-watch-generic-fallthrough-');
    const workspaceCwd = mkTempDir('pr-watch-ws-generic-');
    const runtime = makeRuntime(workspaceCwd);

    const entry: PrWatchPendingEntry = {
      type: 'review_changes_requested',
      key: 'pr-state:acme/app#77:review_changes_requested:abc123',
      summary: 'Changes requested on pull request',
      detectedAt: T1,
    };
    await writePrWatchState(watchDir, PR, makeWatchState([entry]));

    const admitted: string[] = [];
    await runPrWatchDrainTick(
      [runtime],
      {
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          bindings: [
            makeBinding(
              'sess-fix',
              workspaceCwd,
              'fix',
              '2026-12-17T12:05:00.000Z',
            ),
            makeBinding(
              'sess-review',
              workspaceCwd,
              'review',
              '2026-12-17T12:00:00.000Z',
            ),
          ],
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
        now: () => Date.parse(T1),
      },
      createPrWatchDrainState(),
      false,
    );

    expect(admitted).toEqual(['sess-review']);
    const after = await readPrWatchState(watchDir, PR);
    expect(after.kind).toBe('state');
    if (after.kind === 'state') {
      expect(after.state.pending).toBeUndefined();
      expect(after.state.delivered).toContain(entry.key);
    }
  });

  it('consults isAutofixWatchActive in central-driver mode and suppresses open-PR repair deliveries while keeping merged closeout', async () => {
    const watchDir = mkTempDir('pr-watch-cd-mutex-');
    const workspaceCwd = mkTempDir('pr-watch-ws-cd-');
    const runtime = makeRuntime(workspaceCwd);

    const entry: PrWatchPendingEntry = {
      type: 'ci_failure',
      key: 'pr-state:acme/app#77:ci_failure:abc123',
      summary: 'CI failed',
      detectedAt: T1,
    };
    await writePrWatchState(watchDir, PR, makeWatchState([entry]));

    const handlePrWatchState = vi.fn(
      async (_input: {
        pending: readonly PrWatchPendingEntry[];
      }): Promise<{
        handledPendingKeys: Set<string>;
        deferredPendingKeys: Set<string>;
        suppressedPendingKeys: Set<string>;
      }> => ({
        handledPendingKeys: new Set<string>(),
        deferredPendingKeys: new Set<string>(),
        suppressedPendingKeys: new Set<string>(),
      }),
    );
    const isAutofixWatchActive = vi.fn(async () => true);

    await runPrWatchDrainTick(
      [runtime],
      {
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          bindings: [makeBinding('sess-fix', workspaceCwd, 'fix')],
          partial: false,
        }),
        resolveRuntime: () => runtime,
        isSessionLive: () => true,
        wakeSession: async () => ({ kind: 'unavailable' }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
        isAutofixWatchActive,
        autofixCentralDriver: {
          isEnabled: () => true,
          handlePrWatchState,
        },
        now: () => Date.parse(T1),
      },
      createPrWatchDrainState(),
      false,
    );

    expect(isAutofixWatchActive).toHaveBeenCalledTimes(1);
    expect(handlePrWatchState).not.toHaveBeenCalled();
    const afterOpen = await readPrWatchState(watchDir, PR);
    expect(afterOpen.kind).toBe('state');
    if (afterOpen.kind === 'state') {
      expect(afterOpen.state.pending).toBeUndefined();
      expect(afterOpen.state.delivered).toContain(entry.key);
    }

    // Merged state_change still reaches central driver for post-merge closeout.
    const mergedEntry: PrWatchPendingEntry = {
      type: 'state_change',
      key: 'pr-state:acme/app#77:state_change:merged',
      summary: 'PR merged',
      detectedAt: T1,
    };
    await writePrWatchState(watchDir, PR, {
      ...makeWatchState([mergedEntry]),
      state: 'merged',
    });
    await runPrWatchDrainTick(
      [runtime],
      {
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          bindings: [makeBinding('sess-fix', workspaceCwd, 'fix')],
          partial: false,
        }),
        resolveRuntime: () => runtime,
        isSessionLive: () => true,
        wakeSession: async () => ({ kind: 'unavailable' }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
        isAutofixWatchActive,
        autofixCentralDriver: {
          isEnabled: () => true,
          handlePrWatchState,
        },
        now: () => Date.parse(T1),
      },
      createPrWatchDrainState(),
      false,
    );
    expect(handlePrWatchState).toHaveBeenCalledTimes(1);
  });

  it('central-driver mutex preserves review and verify role bindings while suppressing repair roles', async () => {
    for (const role of ['review', 'verify'] as const) {
      const watchDir = mkTempDir('pr-watch-cd-review-role-');
      const workspaceCwd = mkTempDir('pr-watch-ws-cd-review-');
      const runtime = makeRuntime(workspaceCwd);
      const entry: PrWatchPendingEntry = {
        type: 'new_comment',
        key: `pr-state:acme/app#77:new_comment:${role}`,
        summary: 'New pull request comment from reviewer',
        detectedAt: T1,
      };
      await writePrWatchState(watchDir, PR, makeWatchState([entry]));
      const handlePrWatchState = vi.fn(
        async (input: { pending: readonly PrWatchPendingEntry[] }) => ({
          handledPendingKeys: new Set(input.pending.map((p) => p.key)),
          deferredPendingKeys: new Set<string>(),
          suppressedPendingKeys: new Set<string>(),
        }),
      );
      const isAutofixWatchActive = vi.fn(async () => true);

      await runPrWatchDrainTick(
        [runtime],
        {
          watchDir,
          locks: new PathMutexRegistry(),
          scanBindings: async () => ({
            bindings: [makeBinding('sess-role', workspaceCwd, role)],
            partial: false,
          }),
          resolveRuntime: () => runtime,
          isSessionLive: () => true,
          wakeSession: async () => ({ kind: 'unavailable' }),
          admitPrompt: async () => ({ deduplicated: false }),
          readPushedHeads: async () => undefined,
          isAutofixWatchActive,
          autofixCentralDriver: {
            isEnabled: () => true,
            handlePrWatchState,
          },
          now: () => Date.parse(T1),
        },
        createPrWatchDrainState(),
        false,
      );

      expect(isAutofixWatchActive).not.toHaveBeenCalled();
      expect(handlePrWatchState).toHaveBeenCalledTimes(1);
      const after = await readPrWatchState(watchDir, PR);
      expect(after.kind).toBe('state');
      if (after.kind === 'state') {
        expect(after.state.pending).toBeUndefined();
        expect(after.state.delivered).toContain(entry.key);
      }
    }
  });

  it('central-driver mutex suppresses untyped repair bindings when autofix watch is active', async () => {
    const watchDir = mkTempDir('pr-watch-cd-untyped-');
    const workspaceCwd = mkTempDir('pr-watch-ws-cd-untyped-');
    const runtime = makeRuntime(workspaceCwd);
    const entry: PrWatchPendingEntry = {
      type: 'ci_failure',
      key: 'pr-state:acme/app#77:ci_failure:abc123',
      summary: 'CI failed',
      detectedAt: T1,
    };
    await writePrWatchState(watchDir, PR, makeWatchState([entry]));
    const handlePrWatchState = vi.fn(
      async (_input: {
        pending: readonly PrWatchPendingEntry[];
      }): Promise<{
        handledPendingKeys: Set<string>;
        deferredPendingKeys: Set<string>;
        suppressedPendingKeys: Set<string>;
      }> => ({
        handledPendingKeys: new Set<string>(),
        deferredPendingKeys: new Set<string>(),
        suppressedPendingKeys: new Set<string>(),
      }),
    );
    const isAutofixWatchActive = vi.fn(async () => true);
    await runPrWatchDrainTick(
      [runtime],
      {
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          bindings: [makeBinding('sess-untyped', workspaceCwd)],
          partial: false,
        }),
        resolveRuntime: () => runtime,
        isSessionLive: () => true,
        wakeSession: async () => ({ kind: 'unavailable' }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
        isAutofixWatchActive,
        autofixCentralDriver: { isEnabled: () => true, handlePrWatchState },
        now: () => Date.parse(T1),
      },
      createPrWatchDrainState(),
      false,
    );
    expect(isAutofixWatchActive).toHaveBeenCalledTimes(1);
    expect(handlePrWatchState).not.toHaveBeenCalled();
    const after = await readPrWatchState(watchDir, PR);
    expect(after.kind).toBe('state');
    if (after.kind === 'state') {
      expect(after.state.pending).toBeUndefined();
      expect(after.state.delivered).toContain(entry.key);
    }
  });

  it('AutofixCentralDriver delivers pending review/thread/comment transitions on cold start and 0->N without double-firing the review cursor, and honors setWakeDormant', async () => {
    const workspaceCwd = mkTempDir('pr-watch-cd-review-');
    const runtime = makeRuntime(workspaceCwd);
    const deliveries: Array<{ promptText: string; idempotencyKey: string }> =
      [];
    let isLive = true;

    const driver = new AutofixCentralDriver({
      config: resolveAutofixPrConfig({ centralDriver: true }),
      resolveWorkspaceRuntime: () => ({ kind: 'ok', runtime }),
      isSessionLive: () => isLive,
      wakeDormant: true,
      wakeSession: async () => ({ kind: 'restored', release: async () => {} }),
      deliverPrompt: async ({ promptText, idempotencyKey }) => {
        deliveries.push({ promptText, idempotencyKey });
        return { deduplicated: false };
      },
    });

    const waitDriverIdle = async (): Promise<void> => {
      for (let i = 0; i < 50; i += 1) {
        const snap = driver.gate.getSnapshot();
        if (snap.running.length === 0 && snap.queued.length === 0) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      await new Promise((r) => setTimeout(r, 10));
    };

    const recipient = {
      sessionId: 'sess-fix',
      workspaceCwd,
      url: PR_URL,
    };

    // 1. Cold-start pending review_changes_requested delivers 1 round (not dropped).
    const coldOutcome = await driver.handlePrWatchState({
      state: {
        ...makeWatchState([]),
        reviewDecision: 'changes_requested',
      },
      recipient,
      pending: [
        {
          type: 'review_changes_requested',
          key: 'pr-state:acme/app#77:review_changes_requested:abc123',
          summary: 'Changes requested on pull request',
          detectedAt: T1,
        },
      ],
    });
    await waitDriverIdle();
    expect(coldOutcome.reviewTriggered).toBe(true);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.promptText).toContain('Reason: review_change');

    // 2. Seeded 0 -> 2 unresolved_review_threads pending entry delivers 1 round
    // without being dropped by computeReviewCursor's 0 -> undefined mapping.
    const threadOutcome = await driver.handlePrWatchState({
      state: {
        ...makeWatchState([]),
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 2,
      },
      recipient,
      pending: [
        {
          type: 'unresolved_review_threads',
          key: 'pr-state:acme/app#77:unresolved_review_threads:abc123:2',
          summary: '2 unresolved review threads (+2)',
          detectedAt: T1,
        },
      ],
    });
    await waitDriverIdle();
    expect(threadOutcome.reviewTriggered).toBe(true);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]!.promptText).toContain('Reason: review_change');

    // 3. Pending new_comment maps to reason review_change.
    await driver.handlePrWatchState({
      state: {
        ...makeWatchState([]),
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 2,
      },
      recipient,
      pending: [
        {
          type: 'new_comment',
          key: 'pr-state:acme/app#77:new_comment:IC_99',
          summary: 'New pull request comment from reviewer-dan',
          detectedAt: T1,
        },
      ],
    });
    await waitDriverIdle();
    expect(deliveries).toHaveLength(3);
    expect(deliveries[2]!.promptText).toContain('Reason: review_change');

    // 4. Seeded review_required -> changes_requested with pending
    // review_changes_requested delivers exactly once (cursor does not double-fire).
    const pr2: PrWatchIdentity = {
      host: 'github.com',
      repo: 'acme/app',
      number: 78,
    };
    await driver.handlePrWatchState({
      state: {
        ...makeWatchState([]),
        pr: pr2,
        reviewDecision: 'review_required',
      },
      recipient: { ...recipient, url: 'https://github.com/acme/app/pull/78' },
      pending: [],
    });
    await driver.handlePrWatchState({
      state: {
        ...makeWatchState([]),
        pr: pr2,
        reviewDecision: 'changes_requested',
      },
      recipient: { ...recipient, url: 'https://github.com/acme/app/pull/78' },
      pending: [
        {
          type: 'review_changes_requested',
          key: 'pr-state:acme/app#78:review_changes_requested:abc123',
          summary: 'Changes requested on pull request',
          detectedAt: T1,
        },
      ],
    });
    await waitDriverIdle();
    expect(deliveries).toHaveLength(4);

    // 4b. A pending new_comment plus a review-cursor delta on the same tick
    // delivers one round (the cursor does not double-fire).
    const pr3: PrWatchIdentity = {
      host: 'github.com',
      repo: 'acme/app',
      number: 79,
    };
    const pr3Recipient = {
      ...recipient,
      url: 'https://github.com/acme/app/pull/79',
    };
    await driver.handlePrWatchState({
      state: {
        ...makeWatchState([]),
        pr: pr3,
        reviewDecision: 'review_required',
      },
      recipient: pr3Recipient,
      pending: [],
    });
    await waitDriverIdle();
    const commentOutcome = await driver.handlePrWatchState({
      state: {
        ...makeWatchState([]),
        pr: pr3,
        reviewDecision: 'changes_requested',
      },
      recipient: pr3Recipient,
      pending: [
        {
          type: 'new_comment',
          key: 'pr-state:acme/app#79:new_comment:IC_100',
          summary: 'New pull request comment from reviewer-dan',
          detectedAt: T1,
        },
      ],
    });
    await waitDriverIdle();
    expect(commentOutcome.reviewTriggered).toBe(true);
    expect(deliveries).toHaveLength(5);

    // 5. setWakeDormant(false) blocks dormant delivery on the same preserved instance.
    isLive = false;
    driver.setWakeDormant(false);
    const dormantOutcome = await driver.handlePrWatchState({
      state: {
        ...makeWatchState([]),
        pr: pr2,
        reviewDecision: 'changes_requested',
      },
      recipient: { ...recipient, url: 'https://github.com/acme/app/pull/78' },
      pending: [
        {
          type: 'ci_failure',
          key: 'pr-state:acme/app#78:ci_failure:def456',
          summary: 'CI failing',
          detectedAt: T1,
        },
      ],
    });
    await waitDriverIdle();
    expect(
      dormantOutcome.deferredPendingKeys?.has(
        'pr-state:acme/app#78:ci_failure:def456',
      ),
    ).toBe(true);
    expect(deliveries).toHaveLength(5);
    driver.dispose();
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
