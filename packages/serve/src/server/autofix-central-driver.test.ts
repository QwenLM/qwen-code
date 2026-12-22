/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type {
  WorkspaceEntry,
  WorkspaceEntryState,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceGenerationGuard } from '../workspace-registry.js';
import {
  AutofixCentralDriver,
  resolveStrictWorkspaceRuntime,
} from './autofix-central-driver.js';
import { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import { createPrWatchDeps } from './pr-watch-deps.js';
import { resolveAutofixPrConfig } from './pr-watch-config.js';
import {
  createPrWatchDrainState,
  runPrWatchDrainTick,
} from './pr-watch-drain.js';
import {
  defaultPrWatchDir,
  readPrWatchState,
  writePrWatchState,
  type PrWatchState,
} from './pr-watch-store.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeRuntime(
  workspaceCwd: string,
  options: { primary?: boolean; trusted?: boolean; closed?: boolean } = {},
): WorkspaceRuntime {
  const guard = createWorkspaceGenerationGuard();
  if (options.closed) guard.close();
  return {
    workspaceId: `ws-${path.basename(workspaceCwd)}`,
    workspaceCwd,
    sessionRuntimeBaseDir: path.join(workspaceCwd, '.qwen-runtime'),
    primary: options.primary ?? false,
    trusted: options.trusted ?? true,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: { markSessionCatalogChanged: vi.fn() },
    generationGuard: guard,
  } as unknown as WorkspaceRuntime;
}

function makeRegistry(
  entries: Array<{
    cwd: string;
    state: WorkspaceEntryState;
    runtime?: WorkspaceRuntime;
    primary?: boolean;
  }>,
): WorkspaceRegistry {
  const map = new Map<string, WorkspaceEntry>();
  let primaryRuntime!: WorkspaceRuntime;
  for (const item of entries) {
    const rt = item.runtime ?? makeRuntime(item.cwd, { primary: item.primary });
    if (item.primary) primaryRuntime = rt;
    const entry: WorkspaceEntry = {
      workspaceId: rt.workspaceId,
      workspaceCwd: item.cwd,
      primary: item.primary ?? false,
      removable: !item.primary,
      internal: false,
      registrationIds: [],
      lastGenerationId: 1,
      state: item.state,
      ...(item.state !== 'removed'
        ? {
            current: {
              generationId: 1,
              policyRevision: 'rev-1',
              runtime: rt,
              guard: rt.generationGuard!,
            },
          }
        : {}),
      configuredRevision: 'rev-1',
      appliedRevision: 'rev-1',
    };
    map.set(item.cwd, entry);
  }
  return {
    primary: primaryRuntime,
    getEntryByWorkspaceCwd: (cwd: string) => map.get(cwd),
    listAll: () =>
      [...map.values()]
        .filter((e) => e.state === 'active' && e.current)
        .map((e) => e.current!.runtime),
  } as unknown as WorkspaceRegistry;
}

function makeWatchState(
  prNumber: number,
  overrides: Partial<PrWatchState> = {},
): PrWatchState {
  return {
    pr: { host: 'github.com', repo: 'org/repo', number: prNumber },
    observedAt: '2026-12-15T00:00:00.000Z',
    state: 'open',
    headSha: `sha-${prNumber}`,
    headRefName: `feat/pr-${prNumber}`,
    baseRefName: 'main',
    checks: 'passing',
    ...overrides,
  };
}

describe('resolveStrictWorkspaceRuntime', () => {
  it('refuses unknown, untrusted, draining, removed, and closed-generation workspaces without falling back to primary', () => {
    const primaryRt = makeRuntime('/ws/primary', {
      primary: true,
      trusted: true,
    });
    const untrustedPrimaryRt = makeRuntime('/ws/untrusted-primary', {
      primary: true,
      trusted: false,
    });
    const activeTrustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const untrustedRt = makeRuntime('/ws/untrusted', { trusted: false });
    const drainingRt = makeRuntime('/ws/draining', { trusted: true });
    const blockedRt = makeRuntime('/ws/blocked', { trusted: true });
    const closedRt = makeRuntime('/ws/closed-gen', {
      trusted: true,
      closed: true,
    });

    const registry = makeRegistry([
      {
        cwd: '/ws/primary',
        state: 'active',
        runtime: primaryRt,
        primary: true,
      },
      {
        cwd: '/ws/untrusted-primary',
        state: 'active',
        runtime: untrustedPrimaryRt,
      },
      { cwd: '/ws/trusted', state: 'active', runtime: activeTrustedRt },
      { cwd: '/ws/untrusted', state: 'active', runtime: untrustedRt },
      { cwd: '/ws/draining', state: 'draining', runtime: drainingRt },
      { cwd: '/ws/blocked', state: 'blocked', runtime: blockedRt },
      { cwd: '/ws/removed', state: 'removed' },
      { cwd: '/ws/closed-gen', state: 'active', runtime: closedRt },
    ]);

    expect(resolveStrictWorkspaceRuntime(registry, '/ws/trusted')).toEqual({
      kind: 'ok',
      runtime: activeTrustedRt,
    });
    expect(
      resolveStrictWorkspaceRuntime(registry, '/ws/unknown'),
    ).toMatchObject({
      kind: 'refused',
      code: 'workspace_not_found',
    });
    expect(
      resolveStrictWorkspaceRuntime(registry, '/ws/untrusted'),
    ).toMatchObject({
      kind: 'refused',
      code: 'workspace_untrusted',
    });
    expect(
      resolveStrictWorkspaceRuntime(registry, '/ws/untrusted-primary'),
    ).toMatchObject({
      kind: 'refused',
      code: 'workspace_untrusted',
    });
    expect(
      resolveStrictWorkspaceRuntime(registry, '/ws/draining'),
    ).toMatchObject({
      kind: 'refused',
      code: 'workspace_draining',
    });
    expect(
      resolveStrictWorkspaceRuntime(registry, '/ws/removed'),
    ).toMatchObject({
      kind: 'refused',
      code: 'workspace_removed',
    });
    expect(
      resolveStrictWorkspaceRuntime(registry, '/ws/blocked'),
    ).toMatchObject({
      kind: 'refused',
      code: 'workspace_runtime_unavailable',
    });
    expect(
      resolveStrictWorkspaceRuntime(registry, '/ws/closed-gen'),
    ).toMatchObject({
      kind: 'refused',
      code: 'workspace_runtime_unavailable',
    });
  });
});

describe('AutofixCentralDriver', () => {
  const tempDirs: string[] = [];
  let activeDriver: AutofixCentralDriver | undefined;

  afterEach(() => {
    activeDriver?.dispose();
    activeDriver = undefined;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps quiet PRs at 0 resident sessions and wakes on demand only when actionable changes arrive', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      { cwd: '/ws/primary', state: 'active', primary: true },
      { cwd: '/ws/trusted', state: 'active', runtime: trustedRt },
    ]);
    const wakeRelease = vi.fn(async () => {});
    const wakeSession = vi.fn(async () => ({
      kind: 'restored' as const,
      release: wakeRelease,
    }));
    const deliverPrompt = vi.fn(
      async (_input: {
        runtime: WorkspaceRuntime;
        sessionId: string;
        promptText: string;
        idempotencyKey: string;
      }) => ({ deduplicated: false }),
    );

    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => false,
      wakeSession,
      deliverPrompt,
    });

    const recipient = {
      sessionId: 'sess-quiet',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/10',
    };
    const quietState = makeWatchState(10, {
      unresolvedReviewThreads: 1,
      reviewDecision: 'approved',
      commentsObservedAt: '2026-12-15T00:00:00.000Z',
    });

    // Two quiet ticks: zero wake calls, zero prompts, zero running/queued.
    await activeDriver.handlePrWatchState({
      state: quietState,
      recipient,
      pending: [],
    });
    await activeDriver.handlePrWatchState({
      state: { ...quietState, observedAt: '2026-12-15T00:02:00.000Z' },
      recipient,
      pending: [],
    });
    // A re-stamped commentsChangedAt / new comment id alone must not trigger
    // a self-rearming round.
    await activeDriver.handlePrWatchState({
      state: {
        ...quietState,
        commentsChangedAt: '2026-12-15T00:03:00.000Z',
        latestComment: {
          id: 'comment-own',
          createdAt: '2026-12-15T00:03:00.000Z',
          author: 'me',
        },
      },
      recipient,
      pending: [],
    });
    expect(wakeSession).not.toHaveBeenCalled();
    expect(deliverPrompt).not.toHaveBeenCalled();
    expect(activeDriver.gate.getSnapshot().running).toEqual([]);
    expect(activeDriver.gate.getSnapshot().queued).toEqual([]);

    // Substantive review delta: unresolvedReviewThreads 1 -> 2 plus
    // changes_requested.
    const reviewOutcome = await activeDriver.handlePrWatchState({
      state: {
        ...quietState,
        unresolvedReviewThreads: 2,
        reviewDecision: 'changes_requested',
        commentsObservedAt: '2026-12-15T00:04:00.000Z',
        commentsChangedAt: '2026-12-15T00:04:00.000Z',
      },
      recipient,
      pending: [],
    });
    expect(reviewOutcome.reviewTriggered).toBe(true);
    await new Promise((r) => setTimeout(r, 10));

    expect(wakeSession).toHaveBeenCalledTimes(1);
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
    expect(deliverPrompt.mock.calls[0]?.[0].promptText).toContain(
      'Reason: review_change',
    );
    // Temporary wake client attachment must be detached after prompt admission.
    expect(wakeRelease).toHaveBeenCalledTimes(1);
  });

  it('bounds 6 simultaneous PRs at maxConcurrentRounds=2 across full turn settlement and deduplicates identical fingerprints', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const turnGates = new Map<string, ReturnType<typeof deferred>>();
    const deliveredSessions: string[] = [];

    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt: async ({ sessionId }) => {
        deliveredSessions.push(sessionId);
        const gate = turnGates.get(sessionId) ?? deferred();
        turnGates.set(sessionId, gate);
        return { deduplicated: false, settled: gate.promise };
      },
    });

    const results = [];
    for (let i = 1; i <= 6; i += 1) {
      turnGates.set(`sess-${i}`, deferred());
      results.push(
        activeDriver.submitEvent({
          prKey: `github.com/org/repo#${i}`,
          prNumber: i,
          prUrl: `https://github.com/org/repo/pull/${i}`,
          host: 'github.com',
          repo: 'org/repo',
          sessionId: `sess-${i}`,
          workspaceCwd: '/ws/trusted',
          reason: 'ci_failure',
          fingerprint: `ci-${i}`,
          summary: `CI failed on #${i}`,
          detectedAt: '2026-12-15T00:00:00.000Z',
        }),
      );
    }

    await new Promise((r) => setTimeout(r, 10));
    const snap = activeDriver.gate.getSnapshot();
    expect(snap.running).toHaveLength(2);
    expect(snap.queued).toHaveLength(4);
    expect(deliveredSessions).toEqual(['sess-1', 'sess-2']);

    for (let i = 1; i <= 6; i += 1) {
      turnGates.get(`sess-${i}`)!.resolve();
      await new Promise((r) => setTimeout(r, 10));
    }
    for (const r of results) {
      if ('gateResult' in r) await r.gateResult.done;
    }
    expect(deliveredSessions).toEqual([
      'sess-1',
      'sess-2',
      'sess-3',
      'sess-4',
      'sess-5',
      'sess-6',
    ]);

    // Re-submitting the exact same fingerprint is idempotently ignored.
    const repeat = activeDriver.submitEvent({
      prKey: 'github.com/org/repo#1',
      prNumber: 1,
      prUrl: 'https://github.com/org/repo/pull/1',
      host: 'github.com',
      repo: 'org/repo',
      sessionId: 'sess-1',
      workspaceCwd: '/ws/trusted',
      reason: 'ci_failure',
      fingerprint: 'ci-1',
      summary: 'CI failed on #1',
      detectedAt: '2026-12-15T00:00:00.000Z',
    });
    expect(repeat).toEqual({ status: 'already_delivered' });
  });

  it('re-validates workspace trust/state after slot acquisition so a workspace that starts draining while queued is refused without touching primary', async () => {
    const primaryRt = makeRuntime('/ws/primary', {
      primary: true,
      trusted: true,
    });
    const secondaryRt = makeRuntime('/ws/secondary', { trusted: true });
    let secondaryState: WorkspaceEntryState = 'active';
    const registry = {
      primary: primaryRt,
      getEntryByWorkspaceCwd: (cwd: string) => {
        if (cwd === '/ws/primary') {
          return {
            workspaceId: 'ws-primary',
            workspaceCwd: '/ws/primary',
            primary: true,
            removable: false,
            internal: false,
            registrationIds: [],
            lastGenerationId: 1,
            state: 'active' as WorkspaceEntryState,
            current: {
              generationId: 1,
              policyRevision: 'rev-1',
              runtime: primaryRt,
              guard: primaryRt.generationGuard!,
            },
            configuredRevision: 'rev-1',
            appliedRevision: 'rev-1',
          };
        }
        if (cwd === '/ws/secondary') {
          return {
            workspaceId: 'ws-secondary',
            workspaceCwd: '/ws/secondary',
            primary: false,
            removable: true,
            internal: false,
            registrationIds: [],
            lastGenerationId: 1,
            state: secondaryState,
            current: {
              generationId: 1,
              policyRevision: 'rev-1',
              runtime: secondaryRt,
              guard: secondaryRt.generationGuard!,
            },
            configuredRevision: 'rev-1',
            appliedRevision: 'rev-1',
          };
        }
        return undefined;
      },
    } as unknown as WorkspaceRegistry;

    const firstTurn = deferred();
    const deliverPrompt = vi.fn(
      async ({ runtime }: { runtime: WorkspaceRuntime }) => ({
        deduplicated: false,
        settled:
          runtime.workspaceCwd === '/ws/primary'
            ? firstTurn.promise
            : undefined,
      }),
    );

    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 1,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt,
    });

    // Unknown workspace refused immediately before enqueue (never hits primary).
    const unknownRes = activeDriver.submitEvent({
      prKey: 'github.com/org/repo#999',
      prNumber: 999,
      prUrl: 'https://github.com/org/repo/pull/999',
      host: 'github.com',
      repo: 'org/repo',
      sessionId: 'sess-unknown',
      workspaceCwd: '/ws/does-not-exist',
      reason: 'ci_failure',
      fingerprint: 'fp-unknown',
      summary: 'CI failed',
      detectedAt: '2026-12-15T00:00:00.000Z',
    });
    expect(unknownRes).toMatchObject({
      status: 'refused',
      code: 'workspace_not_found',
    });

    // Occupy the single slot with primary, enqueue secondary behind it.
    const r1 = activeDriver.submitEvent({
      prKey: 'github.com/org/repo#1',
      prNumber: 1,
      prUrl: 'https://github.com/org/repo/pull/1',
      host: 'github.com',
      repo: 'org/repo',
      sessionId: 'sess-1',
      workspaceCwd: '/ws/primary',
      reason: 'ci_failure',
      fingerprint: 'fp-1',
      summary: 'CI failed',
      detectedAt: '2026-12-15T00:00:00.000Z',
    });
    const r2 = activeDriver.submitEvent({
      prKey: 'github.com/org/repo#2',
      prNumber: 2,
      prUrl: 'https://github.com/org/repo/pull/2',
      host: 'github.com',
      repo: 'org/repo',
      sessionId: 'sess-2',
      workspaceCwd: '/ws/secondary',
      reason: 'merge_conflict',
      fingerprint: 'fp-2',
      summary: 'Conflict',
      detectedAt: '2026-12-15T00:00:00.000Z',
    });
    expect(r2.status).toBe('queued');

    // Secondary enters draining while waiting in the queue!
    secondaryState = 'draining';
    firstTurn.resolve();
    if ('gateResult' in r1) await r1.gateResult.done;
    if ('gateResult' in r2) await r2.gateResult.done;

    // Only primary received a prompt; draining secondary was rejected on post-acquire check.
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
    expect(deliverPrompt.mock.calls[0]?.[0].runtime.workspaceCwd).toBe(
      '/ws/primary',
    );
  });

  it('integrates cleanly with runPrWatchDrainTick: avoids double delivery, suppresses self-pushed heads, and runs post-merge closeout once', async () => {
    const watchDir = mkdtempSync(
      path.join(os.tmpdir(), 'autofix-driver-drain-'),
    );
    tempDirs.push(watchDir);
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);

    const legacyAdmit = vi.fn(async () => ({ deduplicated: false }));
    const centralDeliver = vi.fn(
      async (_input: {
        runtime: WorkspaceRuntime;
        sessionId: string;
        promptText: string;
        idempotencyKey: string;
      }) => ({ deduplicated: false }),
    );
    const closeoutReports: string[] = [];

    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt: centralDeliver,
      listUnresolvedReviewThreads: async () => ({
        status: 'ok',
        truncated: false,
        threads: [
          {
            id: 'PRRT_1',
            isOutdated: false,
            path: 'src/late.ts',
            line: 4,
            author: 'rev',
            bodyPreview: 'late review comment',
          },
        ],
      }),
      onCloseoutComplete: (report) => closeoutReports.push(report.prKey),
    });

    // Seed PR #1 (ci_failure + self-pushed head_change) and PR #2 (merged state_change).
    await writePrWatchState(
      watchDir,
      { host: 'github.com', repo: 'org/repo', number: 1 },
      makeWatchState(1, {
        headSha: 'self-sha',
        pending: [
          {
            key: 'ci_failure:self-sha:unit',
            type: 'ci_failure',
            summary: 'unit failed',
            detectedAt: new Date().toISOString(),
            headSha: 'self-sha',
          },
          {
            key: 'head_change:self-sha',
            type: 'head_change',
            summary: 'head updated',
            detectedAt: new Date().toISOString(),
            headSha: 'self-sha',
          },
        ],
      }),
    );
    await writePrWatchState(
      watchDir,
      { host: 'github.com', repo: 'org/repo', number: 2 },
      makeWatchState(2, {
        state: 'merged',
        pending: [
          {
            key: 'state_change:merged',
            type: 'state_change',
            summary: 'PR state changed from open to merged',
            detectedAt: new Date().toISOString(),
          },
        ],
      }),
    );

    const drainState = createPrWatchDrainState();
    const drainDeps = {
      watchDir,
      locks: new PathMutexRegistry(),
      scanBindings: async () => ({
        partial: false,
        bindings: [
          {
            sessionId: 'sess-1',
            workspaceCwd: '/ws/trusted',
            updatedAt: '2026-12-15T00:00:00.000Z',
            prs: [
              {
                number: 1,
                url: 'https://github.com/org/repo/pull/1',
                role: 'fix' as const,
              },
            ],
          },
          {
            sessionId: 'sess-2',
            workspaceCwd: '/ws/trusted',
            updatedAt: '2026-12-15T00:00:00.000Z',
            prs: [
              {
                number: 2,
                url: 'https://github.com/org/repo/pull/2',
                role: 'fix' as const,
              },
            ],
          },
        ],
      }),
      resolveRuntime: () => trustedRt,
      isSessionLive: () => true,
      wakeSession: async () => ({ kind: 'unavailable' as const }),
      admitPrompt: legacyAdmit,
      readPushedHeads: async () => new Set(['self-sha']),
      autofixCentralDriver: activeDriver,
    };

    await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    await new Promise((r) => setTimeout(r, 30));
    // Run a second tick to prove closeout is deduplicated.
    await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    await new Promise((r) => setTimeout(r, 30));

    // Legacy unbounded delivery must NOT fire when centralDriver handled the entries.
    expect(legacyAdmit).not.toHaveBeenCalled();
    // ci_failure delivered to #1; self-pushed head_change suppressed; merged PR
    // #2 delivered a notification prompt carrying the unresolved thread.
    const prompts = centralDeliver.mock.calls.map((c) => c[0].promptText);
    expect(prompts.some((p) => p.includes('Reason: ci_failure'))).toBe(true);
    const mergedPrompt = prompts.find((p) => p.includes('Pull request merged'));
    expect(mergedPrompt).toBeDefined();
    expect(mergedPrompt).toContain('src/late.ts');
    expect(mergedPrompt).toContain('late review comment');
    expect(closeoutReports).toEqual(['github.com/org/repo#2']);
  });

  it('createPrWatchDeps enables drain and required event subscriptions for centralDriver and safe_closeout even with empty sessionPrWatch.events', () => {
    const trustedRt = makeRuntime('/ws/trusted', {
      primary: true,
      trusted: true,
    });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const emptySub = {
      eventsForHost: () => new Set<never>(),
      actionsForEvent: () => undefined,
      anyEvents: false,
    };
    const logSpy = vi.fn();
    const baseSources = {
      workspaceRegistry: registry,
      subscription: emptySub,
      wakeDormant: true,
      archiveCoordinator: () => undefined,
      restore: vi.fn(async () => ({ kind: 'unavailable' as const })) as never,
      hostedGithubChannels: () => [],
      log: logSpy,
    };

    const gate1 = new AutofixConcurrencyGate({ maxConcurrentRounds: 2 });
    const offDeps = createPrWatchDeps({
      ...baseSources,
      autofixPr: {
        maxConcurrentRounds: 2,
        centralDriver: false,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      autofixGate: gate1,
    });
    expect(offDeps.drainEnabled).toBe(false);
    expect(offDeps.watch.eventsForHost?.('github.com').size).toBe(0);
    const unconfiguredDeps = createPrWatchDeps({
      ...baseSources,
      autofixPr: resolveAutofixPrConfig(undefined),
      autofixGate: gate1,
    });
    expect(unconfiguredDeps.drainEnabled).toBe(false);
    expect(unconfiguredDeps.autofixCentralDriver).toBeUndefined();
    expect(unconfiguredDeps.watch.eventsForHost?.('github.com').size).toBe(0);
    gate1.dispose();

    const gate2 = new AutofixConcurrencyGate({ maxConcurrentRounds: 2 });
    const closeoutOnlyDeps = createPrWatchDeps({
      ...baseSources,
      autofixPr: {
        maxConcurrentRounds: 2,
        centralDriver: false,
        onMerged: 'safe_closeout',
        deleteMergedBranch: false,
      },
      autofixGate: gate2,
    });
    expect(closeoutOnlyDeps.drainEnabled).toBe(true);
    expect(
      logSpy.mock.calls.some(([message]) =>
        String(message).includes('only one owning daemon'),
      ),
    ).toBe(true);
    expect([
      ...(closeoutOnlyDeps.watch.eventsForHost?.('github.com') ?? []),
    ]).toEqual(['state_change']);
    gate2.dispose();

    const gate3 = new AutofixConcurrencyGate({ maxConcurrentRounds: 3 });
    const centralDeps = createPrWatchDeps({
      ...baseSources,
      autofixPr: {
        maxConcurrentRounds: 3,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      autofixGate: gate3,
    });
    expect(centralDeps.drainEnabled).toBe(true);
    expect(centralDeps.watch.watchDir).toBe(defaultPrWatchDir());
    expect(
      [...(centralDeps.watch.eventsForHost?.('github.com') ?? [])].sort(),
    ).toEqual([
      'ci_failure',
      'head_change',
      'merge_conflict',
      'merge_queue_removed',
      'state_change',
    ]);
    expect(centralDeps.autofixCentralDriver?.gate).toBe(gate3);
    gate3.dispose();
  });

  it('does not leak refused untrusted-primary events into legacy drainEntry fallback when centralDriver is enabled', async () => {
    const watchDir = mkdtempSync(
      path.join(os.tmpdir(), 'autofix-no-fallback-'),
    );
    tempDirs.push(watchDir);
    const untrustedPrimaryRt = makeRuntime('/ws/untrusted-primary', {
      primary: true,
      trusted: false,
    });
    const registry = makeRegistry([
      {
        cwd: '/ws/untrusted-primary',
        state: 'active',
        runtime: untrustedPrimaryRt,
        primary: true,
      },
    ]);

    const legacyAdmit = vi.fn(async () => ({ deduplicated: false }));
    const centralDeliver = vi.fn(async () => ({ deduplicated: false }));

    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt: centralDeliver,
    });

    await writePrWatchState(
      watchDir,
      { host: 'github.com', repo: 'org/repo', number: 77 },
      makeWatchState(77, {
        pending: [
          {
            key: 'ci_failure:sha-77:unit',
            type: 'ci_failure',
            summary: 'unit failed',
            detectedAt: new Date().toISOString(),
            headSha: 'sha-77',
          },
        ],
      }),
    );

    const drainState = createPrWatchDrainState();
    const res = await runPrWatchDrainTick(
      [untrustedPrimaryRt],
      {
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          partial: false,
          bindings: [
            {
              sessionId: 'sess-untrusted',
              workspaceCwd: '/ws/untrusted-primary',
              updatedAt: '2026-12-15T00:00:00.000Z',
              prs: [
                {
                  number: 77,
                  url: 'https://github.com/org/repo/pull/77',
                  role: 'fix' as const,
                },
              ],
            },
          ],
        }),
        resolveRuntime: () => untrustedPrimaryRt,
        isSessionLive: () => true,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: legacyAdmit,
        readPushedHeads: async () => undefined,
        autofixCentralDriver: activeDriver,
      },
      drainState,
    );

    expect(centralDeliver).not.toHaveBeenCalled();
    expect(legacyAdmit).not.toHaveBeenCalled();
    expect(res.dropped).toBe(1);
    expect(res.delivered).toBe(0);
  });

  it('defers a review-change delta across a transient draining refusal and delivers it once the workspace recovers', async () => {
    const trustedRt = makeRuntime('/ws/secondary', { trusted: true });
    let workspaceState: WorkspaceEntryState = 'active';
    const secondaryEntry = (): WorkspaceEntry => ({
      workspaceId: 'ws-secondary',
      workspaceCwd: '/ws/secondary',
      primary: false,
      removable: true,
      internal: false,
      registrationIds: [],
      lastGenerationId: 1,
      state: workspaceState,
      current: {
        generationId: 1,
        policyRevision: 'rev-1',
        runtime: trustedRt,
        guard: trustedRt.generationGuard!,
      },
      configuredRevision: 'rev-1',
      appliedRevision: 'rev-1',
    });
    const registry = {
      primary: trustedRt,
      getEntryByWorkspaceCwd: (cwd: string) =>
        cwd === '/ws/secondary' ? secondaryEntry() : undefined,
    } as unknown as WorkspaceRegistry;

    const deliverPrompt = vi.fn(
      async (_input: {
        runtime: WorkspaceRuntime;
        sessionId: string;
        promptText: string;
        idempotencyKey: string;
      }) => ({ deduplicated: false }),
    );

    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 1,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt,
    });

    const recipient = {
      sessionId: 'sess-review',
      workspaceCwd: '/ws/secondary',
      url: 'https://github.com/org/repo/pull/88',
    };
    const baseState = makeWatchState(88, {
      unresolvedReviewThreads: 0,
      commentsObservedAt: '2026-12-15T00:00:00.000Z',
    });
    // Seed every cursor field, including reviewDecision "approved" -> "changes_requested".
    baseState.reviewDecision = 'approved';
    await activeDriver.handlePrWatchState({
      state: baseState,
      recipient,
      pending: [],
    });

    workspaceState = 'draining';
    const deltaState: PrWatchState = {
      ...baseState,
      unresolvedReviewThreads: 1,
      reviewDecision: 'changes_requested',
      commentsObservedAt: '2026-12-15T00:01:00.000Z',
    };
    const whileDraining = await activeDriver.handlePrWatchState({
      state: deltaState,
      recipient,
      pending: [],
    });
    expect(whileDraining.reviewTriggered).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(deliverPrompt).not.toHaveBeenCalled();

    workspaceState = 'active';
    const afterRecovery = await activeDriver.handlePrWatchState({
      state: deltaState,
      recipient,
      pending: [],
    });
    expect(afterRecovery.reviewTriggered).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
    expect(deliverPrompt.mock.calls[0]?.[0].promptText).toContain(
      'Reason: review_change',
    );
  });

  it('keeps a central pending entry deferred until prompt admission lands, retrying after a transient wake failure', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    let wakeOutcome: 'unavailable' | 'restored' = 'unavailable';
    const wakeRelease = vi.fn(async () => {});
    const wakeSession = vi.fn(async () =>
      wakeOutcome === 'unavailable'
        ? ({ kind: 'unavailable' } as const)
        : ({ kind: 'restored', release: wakeRelease } as const),
    );
    const deliverPrompt = vi.fn(
      async (_input: {
        runtime: WorkspaceRuntime;
        sessionId: string;
        promptText: string;
        idempotencyKey: string;
      }) => ({ deduplicated: false }),
    );
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => false,
      wakeSession,
      deliverPrompt,
    });
    const recipient = {
      sessionId: 'sess-defer',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/61',
    };
    const entry = {
      key: 'ci_failure:sha-61:unit',
      type: 'ci_failure' as const,
      summary: 'unit failed',
      detectedAt: '2026-12-15T00:00:00.000Z',
      headSha: 'sha-61',
    };
    const state = makeWatchState(61, { pending: [entry] });

    const first = await activeDriver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(first.handledPendingKeys.has(entry.key)).toBe(false);
    expect(first.deferredPendingKeys.has(entry.key)).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(wakeSession).toHaveBeenCalledTimes(1);
    expect(deliverPrompt).not.toHaveBeenCalled();

    wakeOutcome = 'restored';
    const second = await activeDriver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(second.deferredPendingKeys.has(entry.key)).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(deliverPrompt).toHaveBeenCalledTimes(1);

    const third = await activeDriver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(third.handledPendingKeys.has(entry.key)).toBe(true);
    expect(third.deferredPendingKeys.has(entry.key)).toBe(false);
    expect(wakeRelease).toHaveBeenCalledTimes(1);
  });

  it('respects wakeDormant=false without calling wakeSession and defers the entry', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const wakeSession = vi.fn(async () => ({
      kind: 'unavailable' as const,
    }));
    const deliverPrompt = vi.fn(async () => ({ deduplicated: false }));
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => false,
      wakeDormant: false,
      wakeSession,
      deliverPrompt,
    });
    const recipient = {
      sessionId: 'sess-dormant',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/62',
    };
    const entry = {
      key: 'ci_failure:sha-62:unit',
      type: 'ci_failure' as const,
      summary: 'unit failed',
      detectedAt: '2026-12-15T00:00:00.000Z',
      headSha: 'sha-62',
    };
    const outcome = await activeDriver.handlePrWatchState({
      state: makeWatchState(62, { pending: [entry] }),
      recipient,
      pending: [entry],
    });
    expect(outcome.deferredPendingKeys.has(entry.key)).toBe(true);
    expect(outcome.handledPendingKeys.has(entry.key)).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(wakeSession).not.toHaveBeenCalled();
    expect(deliverPrompt).not.toHaveBeenCalled();
  });

  it('delivers a notify_only merged notification with thread details under centralDriver and marks handled only after delivery', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const deliverPrompt = vi.fn(
      async (_input: {
        runtime: WorkspaceRuntime;
        sessionId: string;
        promptText: string;
        idempotencyKey: string;
      }) => ({ deduplicated: false }),
    );
    const onCloseoutComplete = vi.fn();
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt,
      listUnresolvedReviewThreads: async () => ({
        status: 'ok',
        truncated: false,
        threads: [
          {
            id: 'PRRT_late',
            isOutdated: false,
            path: 'src/late.ts',
            line: 9,
            author: 'reviewer',
            bodyPreview: 'blocking late comment',
          },
        ],
      }),
      onCloseoutComplete,
    });
    const recipient = {
      sessionId: 'sess-merged',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/63',
    };
    const entry = {
      key: 'state_change:merged',
      type: 'state_change' as const,
      summary: 'PR state changed from open to merged',
      detectedAt: '2026-12-15T00:00:00.000Z',
    };
    const state = makeWatchState(63, {
      state: 'merged',
      headSha: 'sha-63',
      pending: [entry],
    });
    const first = await activeDriver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(first.handledPendingKeys.has(entry.key)).toBe(false);
    expect(first.deferredPendingKeys.has(entry.key)).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
    const prompt = deliverPrompt.mock.calls[0]?.[0].promptText ?? '';
    expect(prompt).toContain('Pull request merged');
    expect(prompt).toContain('src/late.ts');
    expect(prompt).toContain('blocking late comment');
    expect(onCloseoutComplete).toHaveBeenCalledTimes(1);

    const second = await activeDriver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(second.handledPendingKeys.has(entry.key)).toBe(true);
    expect(onCloseoutComplete).toHaveBeenCalledTimes(1);
  });

  it('stays inert when serve.autofixPr was never configured', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const deliverPrompt = vi.fn(async () => ({ deduplicated: false }));
    const listThreads = vi.fn(async () => ({
      status: 'ok' as const,
      truncated: false,
      threads: [],
    }));
    const onCloseoutComplete = vi.fn();
    activeDriver = new AutofixCentralDriver({
      config: resolveAutofixPrConfig(undefined),
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt,
      listUnresolvedReviewThreads: listThreads,
      onCloseoutComplete,
    });
    const recipient = {
      sessionId: 'sess-default',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/64',
    };
    const entry = {
      key: 'state_change:merged',
      type: 'state_change' as const,
      summary: 'PR state changed from open to merged',
      detectedAt: '2026-12-15T00:00:00.000Z',
    };
    const outcome = await activeDriver.handlePrWatchState({
      state: makeWatchState(64, {
        state: 'merged',
        headSha: 'sha-64',
        pending: [entry],
      }),
      recipient,
      pending: [entry],
    });
    expect(outcome.handledPendingKeys.size).toBe(0);
    expect(outcome.deferredPendingKeys.size).toBe(0);
    expect(outcome.suppressedPendingKeys.size).toBe(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(listThreads).not.toHaveBeenCalled();
    expect(deliverPrompt).not.toHaveBeenCalled();
    expect(onCloseoutComplete).not.toHaveBeenCalled();
  });

  it('deduplicates closeout per (prKey, workspaceCwd) across different owning sessions', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const listThreads = vi.fn(async () => ({
      status: 'ok' as const,
      truncated: false,
      threads: [],
    }));
    const onCloseoutComplete = vi.fn();
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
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
    const base = {
      prKey: 'github.com/org/repo#65',
      prNumber: 65,
      prUrl: 'https://github.com/org/repo/pull/65',
      workspaceCwd: '/ws/trusted',
    };
    const first = await activeDriver.handleMergedPr({
      ...base,
      sessionId: 'sess-a',
    });
    const second = await activeDriver.handleMergedPr({
      ...base,
      sessionId: 'sess-b',
    });
    expect(first).toBeDefined();
    expect(second).toBeUndefined();
    expect(listThreads).toHaveBeenCalledTimes(1);
    expect(onCloseoutComplete).toHaveBeenCalledTimes(1);
  });

  it('re-resolves to the next binder after a wake reports gone and retries the deferred pending entry', async () => {
    const watchDir = mkdtempSync(path.join(os.tmpdir(), 'autofix-gone-'));
    tempDirs.push(watchDir);
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const wakeRelease = vi.fn(async () => {});
    const wakeSession = vi.fn(
      async (_runtime: WorkspaceRuntime, sessionId: string) =>
        sessionId === 'sess-new'
          ? ({ kind: 'gone' } as const)
          : ({ kind: 'restored', release: wakeRelease } as const),
    );
    const deliverPrompt = vi.fn(
      async (_input: {
        runtime: WorkspaceRuntime;
        sessionId: string;
        promptText: string;
        idempotencyKey: string;
      }) => ({ deduplicated: false }),
    );
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => false,
      wakeSession,
      deliverPrompt,
    });
    const entry = {
      key: 'ci_failure:sha-66:unit',
      type: 'ci_failure' as const,
      summary: 'unit failed',
      detectedAt: new Date().toISOString(),
      headSha: 'sha-66',
    };
    await writePrWatchState(
      watchDir,
      { host: 'github.com', repo: 'org/repo', number: 66 },
      makeWatchState(66, { pending: [entry] }),
    );
    const legacyAdmit = vi.fn(async () => ({ deduplicated: false }));
    const drainDeps = {
      watchDir,
      locks: new PathMutexRegistry(),
      scanBindings: async () => ({
        partial: false,
        bindings: [
          {
            sessionId: 'sess-old',
            workspaceCwd: '/ws/trusted',
            updatedAt: '2026-12-14T00:00:00.000Z',
            prs: [
              {
                number: 66,
                url: 'https://github.com/org/repo/pull/66',
                role: 'fix' as const,
              },
            ],
          },
          {
            sessionId: 'sess-new',
            workspaceCwd: '/ws/trusted',
            updatedAt: '2026-12-15T00:00:00.000Z',
            prs: [
              {
                number: 66,
                url: 'https://github.com/org/repo/pull/66',
                role: 'fix' as const,
              },
            ],
          },
        ],
      }),
      resolveRuntime: () => trustedRt,
      isSessionLive: () => false,
      wakeSession: async () => ({ kind: 'unavailable' as const }),
      admitPrompt: legacyAdmit,
      readPushedHeads: async () => undefined,
      autofixCentralDriver: activeDriver,
    };
    const drainState = createPrWatchDrainState();
    await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    await new Promise((r) => setTimeout(r, 20));
    expect(wakeSession).toHaveBeenCalledWith(trustedRt, 'sess-new');
    expect(deliverPrompt).not.toHaveBeenCalled();
    expect(activeDriver.isSessionGone('sess-new')).toBe(true);

    await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
    expect(deliverPrompt.mock.calls[0]?.[0].sessionId).toBe('sess-old');
    expect(legacyAdmit).not.toHaveBeenCalled();
  });

  it('does not fall through to legacy delivery for forced-but-unsubscribed closeout events, while subscribed ones still deliver', async () => {
    for (const subscribed of [false, true]) {
      const watchDir = mkdtempSync(path.join(os.tmpdir(), 'autofix-sub-'));
      tempDirs.push(watchDir);
      const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
      const registry = makeRegistry([
        {
          cwd: '/ws/trusted',
          state: 'active',
          runtime: trustedRt,
          primary: true,
        },
      ]);
      activeDriver = new AutofixCentralDriver({
        config: {
          maxConcurrentRounds: 2,
          centralDriver: false,
          onMerged: 'safe_closeout',
          deleteMergedBranch: false,
        },
        resolveWorkspaceRuntime: (cwd) =>
          resolveStrictWorkspaceRuntime(registry, cwd),
        isSessionLive: () => true,
        wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
        deliverPrompt: vi.fn(async () => ({ deduplicated: false })),
        listUnresolvedReviewThreads: async () => ({
          status: 'ok',
          truncated: false,
          threads: [],
        }),
      });
      const entry = {
        key: 'state_change:merged',
        type: 'state_change' as const,
        summary: 'PR state changed from open to merged',
        detectedAt: new Date().toISOString(),
      };
      await writePrWatchState(
        watchDir,
        { host: 'github.com', repo: 'org/repo', number: 67 },
        makeWatchState(67, {
          state: 'merged',
          headSha: 'sha-67',
          pending: [entry],
        }),
      );
      const legacyAdmit = vi.fn(async () => ({ deduplicated: false }));
      const drainState = createPrWatchDrainState();
      await runPrWatchDrainTick(
        [trustedRt],
        {
          watchDir,
          locks: new PathMutexRegistry(),
          scanBindings: async () => ({
            partial: false,
            bindings: [
              {
                sessionId: 'sess-closeout',
                workspaceCwd: '/ws/trusted',
                updatedAt: '2026-12-15T00:00:00.000Z',
                prs: [
                  {
                    number: 67,
                    url: 'https://github.com/org/repo/pull/67',
                    role: 'fix' as const,
                  },
                ],
              },
            ],
          }),
          resolveRuntime: () => trustedRt,
          isSessionLive: () => true,
          wakeSession: async () => ({ kind: 'unavailable' as const }),
          admitPrompt: legacyAdmit,
          readPushedHeads: async () => undefined,
          isEventSubscribed: () => subscribed,
          autofixCentralDriver: activeDriver,
        },
        drainState,
      );
      await new Promise((r) => setTimeout(r, 20));
      if (subscribed) {
        expect(legacyAdmit).toHaveBeenCalledTimes(1);
      } else {
        expect(legacyAdmit).not.toHaveBeenCalled();
      }
      activeDriver.dispose();
      activeDriver = undefined;
    }
  });

  it('does not treat the first observed positive unresolved-thread count as a review delta', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const deliverPrompt = vi.fn(async () => ({ deduplicated: false }));
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt,
    });
    const recipient = {
      sessionId: 'sess-unknown',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/68',
    };
    const unknownState = makeWatchState(68);
    await activeDriver.handlePrWatchState({
      state: unknownState,
      recipient,
      pending: [],
    });
    const learnedState = {
      ...unknownState,
      unresolvedReviewThreads: 2,
      commentsObservedAt: '2026-12-15T00:01:00.000Z',
    };
    const learnedOutcome = await activeDriver.handlePrWatchState({
      state: learnedState,
      recipient,
      pending: [],
    });
    expect(learnedOutcome.reviewTriggered).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(deliverPrompt).not.toHaveBeenCalled();

    const increasedOutcome = await activeDriver.handlePrWatchState({
      state: {
        ...learnedState,
        unresolvedReviewThreads: 3,
        commentsObservedAt: '2026-12-15T00:02:00.000Z',
      },
      recipient,
      pending: [],
    });
    expect(increasedOutcome.reviewTriggered).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
  });

  it('re-checks generation after wake and releases the slot without delivering when the runtime retires', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const wakeRelease = vi.fn(async () => {});
    const wakeSession = vi.fn(async (runtime: WorkspaceRuntime) => {
      runtime.generationGuard?.close();
      return { kind: 'restored' as const, release: wakeRelease };
    });
    const deliverPrompt = vi.fn(async () => ({ deduplicated: false }));
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => false,
      wakeSession,
      deliverPrompt,
    });
    const recipient = {
      sessionId: 'sess-retire',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/69',
    };
    const entry = {
      key: 'ci_failure:sha-69:unit',
      type: 'ci_failure' as const,
      summary: 'unit failed',
      detectedAt: '2026-12-15T00:00:00.000Z',
      headSha: 'sha-69',
    };
    const outcome = await activeDriver.handlePrWatchState({
      state: makeWatchState(69, { pending: [entry] }),
      recipient,
      pending: [entry],
    });
    expect(outcome.deferredPendingKeys.has(entry.key)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliverPrompt).not.toHaveBeenCalled();
    expect(wakeRelease).toHaveBeenCalledTimes(1);
    expect(activeDriver.gate.getSnapshot().running).toEqual([]);
  });

  it('retries a review_change delta after a failed admission instead of losing it with the cursor', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    let wakeOutcome: 'unavailable' | 'restored' = 'unavailable';
    const deliverPrompt = vi.fn(
      async (_input: {
        runtime: WorkspaceRuntime;
        sessionId: string;
        promptText: string;
        idempotencyKey: string;
      }) => ({ deduplicated: false }),
    );
    const wakeRelease = vi.fn(async () => {});
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => false,
      wakeSession: vi.fn(async () =>
        wakeOutcome === 'unavailable'
          ? ({ kind: 'unavailable' } as const)
          : ({ kind: 'restored', release: wakeRelease } as const),
      ),
      deliverPrompt,
    });
    const recipient = {
      sessionId: 'sess-review-retry',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/71',
    };
    const base = makeWatchState(71, {
      reviewDecision: 'approved',
      unresolvedReviewThreads: 1,
    });
    await activeDriver.handlePrWatchState({
      state: base,
      recipient,
      pending: [],
    });
    const delta = {
      ...base,
      reviewDecision: 'changes_requested' as const,
      unresolvedReviewThreads: 2,
    };
    const first = await activeDriver.handlePrWatchState({
      state: delta,
      recipient,
      pending: [],
    });
    expect(first.reviewTriggered).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(deliverPrompt).not.toHaveBeenCalled();

    wakeOutcome = 'restored';
    const second = await activeDriver.handlePrWatchState({
      state: delta,
      recipient,
      pending: [],
    });
    expect(second.reviewTriggered).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
  });

  it('keeps a deferred entry across ticks in the persisted store after a transient wake failure, then delivers once and removes it', async () => {
    const watchDir = mkdtempSync(path.join(os.tmpdir(), 'autofix-persist-'));
    tempDirs.push(watchDir);
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    let wakeUnavailable = true;
    const wakeRelease = vi.fn(async () => {});
    const wakeSession = vi.fn(async () =>
      wakeUnavailable
        ? ({ kind: 'unavailable' } as const)
        : ({ kind: 'restored', release: wakeRelease } as const),
    );
    const deliverPrompt = vi.fn(async () => ({ deduplicated: false }));
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => false,
      wakeSession,
      deliverPrompt,
    });
    const identity = { host: 'github.com', repo: 'org/repo', number: 69 };
    const entry = {
      key: 'ci_failure:sha-69:unit',
      type: 'ci_failure' as const,
      summary: 'unit failed',
      detectedAt: new Date().toISOString(),
      headSha: 'sha-69',
    };
    await writePrWatchState(
      watchDir,
      identity,
      makeWatchState(69, { pending: [entry] }),
    );
    const legacyAdmit = vi.fn(async () => ({ deduplicated: false }));
    const drainDeps = {
      watchDir,
      locks: new PathMutexRegistry(),
      scanBindings: async () => ({
        partial: false,
        bindings: [
          {
            sessionId: 'sess-persist',
            workspaceCwd: '/ws/trusted',
            updatedAt: new Date().toISOString(),
            prs: [
              {
                number: 69,
                url: 'https://github.com/org/repo/pull/69',
                role: 'fix' as const,
              },
            ],
          },
        ],
      }),
      resolveRuntime: () => trustedRt,
      isSessionLive: () => false,
      wakeSession: async () => ({ kind: 'unavailable' as const }),
      admitPrompt: legacyAdmit,
      readPushedHeads: async () => undefined,
      autofixCentralDriver: activeDriver,
    };
    const drainState = createPrWatchDrainState();

    await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    await new Promise((r) => setTimeout(r, 20));
    expect(wakeSession).toHaveBeenCalledTimes(1);
    expect(deliverPrompt).not.toHaveBeenCalled();
    const persistedAfterFailure = await readPrWatchState(watchDir, identity);
    expect(persistedAfterFailure.kind).toBe('state');
    if (persistedAfterFailure.kind === 'state') {
      expect(persistedAfterFailure.state.pending?.map((e) => e.key)).toContain(
        entry.key,
      );
    }

    wakeUnavailable = false;
    await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
    expect(legacyAdmit).not.toHaveBeenCalled();

    await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    const persistedAfterDelivery = await readPrWatchState(watchDir, identity);
    expect(persistedAfterDelivery.kind).toBe('state');
    if (persistedAfterDelivery.kind === 'state') {
      expect(
        persistedAfterDelivery.state.pending?.some(
          (e) => e.key === entry.key,
        ) ?? false,
      ).toBe(false);
    }
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
  });

  it('keeps a deferred central pending entry when its only binder is gone until rejoin', async () => {
    const watchDir = mkdtempSync(path.join(os.tmpdir(), 'autofix-gone-only-'));
    tempDirs.push(watchDir);
    let clock = Date.parse('2026-12-15T00:00:00.000Z');
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    let wakeOutcome: 'gone' | 'restored' = 'gone';
    const wakeRelease = vi.fn(async () => {});
    const wakeSession = vi.fn(async () =>
      wakeOutcome === 'gone'
        ? ({ kind: 'gone' } as const)
        : ({ kind: 'restored', release: wakeRelease } as const),
    );
    const deliverPrompt = vi.fn(async () => ({ deduplicated: false }));
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => false,
      wakeSession,
      deliverPrompt,
      now: () => clock,
    });
    const identity = { host: 'github.com', repo: 'org/repo', number: 67 };
    const entry = {
      key: 'ci_failure:sha-67:unit',
      type: 'ci_failure' as const,
      summary: 'unit failed',
      detectedAt: new Date(clock).toISOString(),
      headSha: 'sha-67',
    };
    await writePrWatchState(
      watchDir,
      identity,
      makeWatchState(67, { pending: [entry] }),
    );
    const legacyAdmit = vi.fn(async () => ({ deduplicated: false }));
    const drainDeps = {
      watchDir,
      locks: new PathMutexRegistry(),
      scanBindings: async () => ({
        partial: false,
        bindings: [
          {
            sessionId: 'sess-only',
            workspaceCwd: '/ws/trusted',
            updatedAt: new Date(clock).toISOString(),
            prs: [
              {
                number: 67,
                url: 'https://github.com/org/repo/pull/67',
                role: 'fix' as const,
              },
            ],
          },
        ],
      }),
      resolveRuntime: () => trustedRt,
      isSessionLive: () => false,
      wakeSession: async () => ({ kind: 'unavailable' as const }),
      admitPrompt: legacyAdmit,
      readPushedHeads: async () => undefined,
      autofixCentralDriver: activeDriver,
      now: () => clock,
    };
    const drainState = createPrWatchDrainState();

    const first = await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    await new Promise((r) => setTimeout(r, 20));
    expect(wakeSession).toHaveBeenCalledTimes(1);
    expect(activeDriver.isSessionGone('sess-only')).toBe(true);
    expect(first.dropped).toBe(0);
    expect(deliverPrompt).not.toHaveBeenCalled();

    // Next tick: every binder is excluded by the gone window, so the driver
    // never ran; the pending entry must stay persisted instead of dropping.
    const second = await runPrWatchDrainTick(
      [trustedRt],
      drainDeps,
      drainState,
    );
    expect(second.dropped).toBe(0);
    const persistedSecond = await readPrWatchState(watchDir, identity);
    expect(persistedSecond.kind).toBe('state');
    if (persistedSecond.kind === 'state') {
      expect(persistedSecond.state.pending?.map((e) => e.key)).toContain(
        entry.key,
      );
    }
    expect(legacyAdmit).not.toHaveBeenCalled();

    // After the rejoin horizon the binder is eligible again and the transition
    // delivers exactly once before a later tick marks it handled.
    clock += 60 * 60 * 1000 + 1_000;
    wakeOutcome = 'restored';
    const third = await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    await new Promise((r) => setTimeout(r, 20));
    expect(third.dropped).toBe(0);
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
    expect(legacyAdmit).not.toHaveBeenCalled();

    const fourth = await runPrWatchDrainTick(
      [trustedRt],
      drainDeps,
      drainState,
    );
    expect(fourth.dropped).toBe(0);
    const persistedFourth = await readPrWatchState(watchDir, identity);
    if (persistedFourth.kind === 'state') {
      expect(
        persistedFourth.state.pending?.some((e) => e.key === entry.key) ??
          false,
      ).toBe(false);
    }
  });

  it('keeps central pending entries deferred while the binding scan is partial', async () => {
    const watchDir = mkdtempSync(path.join(os.tmpdir(), 'autofix-partial-'));
    tempDirs.push(watchDir);
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const wakeRelease = vi.fn(async () => {});
    const wakeSession = vi.fn(async () => ({
      kind: 'restored' as const,
      release: wakeRelease,
    }));
    const deliverPrompt = vi.fn(async () => ({ deduplicated: false }));
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => false,
      wakeSession,
      deliverPrompt,
    });
    const identity = { host: 'github.com', repo: 'org/repo', number: 68 };
    const entry = {
      key: 'ci_failure:sha-68:unit',
      type: 'ci_failure' as const,
      summary: 'unit failed',
      detectedAt: new Date().toISOString(),
      headSha: 'sha-68',
    };
    await writePrWatchState(
      watchDir,
      identity,
      makeWatchState(68, { pending: [entry] }),
    );
    let partial = true;
    const legacyAdmit = vi.fn(async () => ({ deduplicated: false }));
    const drainDeps = {
      watchDir,
      locks: new PathMutexRegistry(),
      scanBindings: async () =>
        partial
          ? { partial: true, bindings: [] }
          : {
              partial: false,
              bindings: [
                {
                  sessionId: 'sess-partial',
                  workspaceCwd: '/ws/trusted',
                  updatedAt: '2026-12-15T00:00:00.000Z',
                  prs: [
                    {
                      number: 68,
                      url: 'https://github.com/org/repo/pull/68',
                      role: 'fix' as const,
                    },
                  ],
                },
              ],
            },
      resolveRuntime: () => trustedRt,
      isSessionLive: () => false,
      wakeSession: async () => ({ kind: 'unavailable' as const }),
      admitPrompt: legacyAdmit,
      readPushedHeads: async () => undefined,
      autofixCentralDriver: activeDriver,
    };
    const drainState = createPrWatchDrainState();

    const first = await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    expect(first.dropped).toBe(0);
    const persistedFirst = await readPrWatchState(watchDir, identity);
    expect(persistedFirst.kind).toBe('state');
    if (persistedFirst.kind === 'state') {
      expect(persistedFirst.state.pending?.map((e) => e.key)).toContain(
        entry.key,
      );
    }
    expect(deliverPrompt).not.toHaveBeenCalled();
    expect(legacyAdmit).not.toHaveBeenCalled();

    partial = false;
    await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
    expect(legacyAdmit).not.toHaveBeenCalled();

    await runPrWatchDrainTick([trustedRt], drainDeps, drainState);
    const persistedFinal = await readPrWatchState(watchDir, identity);
    if (persistedFinal.kind === 'state') {
      expect(
        persistedFinal.state.pending?.some((e) => e.key === entry.key) ?? false,
      ).toBe(false);
    }
  });

  it('advances the review cursor on a permanent refusal so a revoked workspace does not retrigger', async () => {
    const trustedRt = makeRuntime('/ws/secondary', { trusted: true });
    let workspaceState: WorkspaceEntryState = 'active';
    const secondaryEntry = (): WorkspaceEntry => ({
      workspaceId: 'ws-secondary',
      workspaceCwd: '/ws/secondary',
      primary: false,
      removable: true,
      internal: false,
      registrationIds: [],
      lastGenerationId: 1,
      state: workspaceState,
      current: {
        generationId: 1,
        policyRevision: 'rev-1',
        runtime: trustedRt,
        guard: trustedRt.generationGuard!,
      },
      configuredRevision: 'rev-1',
      appliedRevision: 'rev-1',
    });
    const registry = {
      primary: trustedRt,
      getEntryByWorkspaceCwd: (cwd: string) =>
        cwd === '/ws/secondary' ? secondaryEntry() : undefined,
    } as unknown as WorkspaceRegistry;
    const deliverPrompt = vi.fn(async () => ({ deduplicated: false }));
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt,
    });
    const recipient = {
      sessionId: 'sess-review-refused',
      workspaceCwd: '/ws/secondary',
      url: 'https://github.com/org/repo/pull/89',
    };
    const baseState: PrWatchState = {
      ...makeWatchState(89, {
        unresolvedReviewThreads: 1,
        commentsObservedAt: '2026-12-15T00:00:00.000Z',
      }),
      reviewDecision: 'approved',
    };
    await activeDriver.handlePrWatchState({
      state: baseState,
      recipient,
      pending: [],
    });

    workspaceState = 'removed';
    const deltaState: PrWatchState = {
      ...baseState,
      unresolvedReviewThreads: 2,
      reviewDecision: 'changes_requested',
      commentsObservedAt: '2026-12-15T00:01:00.000Z',
    };
    const whileRemoved = await activeDriver.handlePrWatchState({
      state: deltaState,
      recipient,
      pending: [],
    });
    expect(whileRemoved.reviewTriggered).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(deliverPrompt).not.toHaveBeenCalled();

    workspaceState = 'active';
    const afterReturn = await activeDriver.handlePrWatchState({
      state: deltaState,
      recipient,
      pending: [],
    });
    expect(afterReturn.reviewTriggered).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(deliverPrompt).not.toHaveBeenCalled();
  });

  it('holds the review cursor after an admission rejection and advances only after delivery settles', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    let rejectFirstAdmission = true;
    const deliverPrompt = vi.fn(async () => {
      if (rejectFirstAdmission) {
        rejectFirstAdmission = false;
        throw new Error('admission rejected');
      }
      return { deduplicated: false };
    });
    activeDriver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt,
    });
    const recipient = {
      sessionId: 'sess-review-settled',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/71',
    };
    const baseState: PrWatchState = {
      ...makeWatchState(71, {
        reviewDecision: 'approved',
        unresolvedReviewThreads: 1,
      }),
    };
    await activeDriver.handlePrWatchState({
      state: baseState,
      recipient,
      pending: [],
    });
    const deltaState: PrWatchState = {
      ...baseState,
      reviewDecision: 'changes_requested',
      unresolvedReviewThreads: 2,
    };

    const failed = await activeDriver.handlePrWatchState({
      state: deltaState,
      recipient,
      pending: [],
    });
    expect(failed.reviewTriggered).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliverPrompt).toHaveBeenCalledTimes(1);

    const retried = await activeDriver.handlePrWatchState({
      state: deltaState,
      recipient,
      pending: [],
    });
    expect(retried.reviewTriggered).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliverPrompt).toHaveBeenCalledTimes(2);

    const settled = await activeDriver.handlePrWatchState({
      state: deltaState,
      recipient,
      pending: [],
    });
    expect(settled.reviewTriggered).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(deliverPrompt).toHaveBeenCalledTimes(2);

    // The cursor has advanced to deltaState (changes_requested, 2): a later
    // observation with changes_requested but a lower count must not trigger a
    // fresh round as if the cursor were still seeded at approved.
    const lowerCount = await activeDriver.handlePrWatchState({
      state: {
        ...deltaState,
        unresolvedReviewThreads: 1,
      },
      recipient,
      pending: [],
    });
    expect(lowerCount.reviewTriggered).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(deliverPrompt).toHaveBeenCalledTimes(2);
  });

  it('does not block the drain tick on a slow closeout', async () => {
    const trustedRt = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      {
        cwd: '/ws/trusted',
        state: 'active',
        runtime: trustedRt,
        primary: true,
      },
    ]);
    const never = new Promise<never>(() => {});
    activeDriver = new AutofixCentralDriver({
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
      listUnresolvedReviewThreads: () => never,
    });
    const recipient = {
      sessionId: 'sess-slow',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/70',
    };
    const entry = {
      key: 'state_change:merged',
      type: 'state_change' as const,
      summary: 'PR state changed from open to merged',
      detectedAt: '2026-12-15T00:00:00.000Z',
    };
    const outcome = await Promise.race([
      activeDriver.handlePrWatchState({
        state: makeWatchState(70, {
          state: 'merged',
          headSha: 'sha-70',
          pending: [entry],
        }),
        recipient,
        pending: [entry],
      }),
      new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), 100),
      ),
    ]);
    expect(outcome).not.toBe('timeout');
    if (outcome !== 'timeout') {
      expect(outcome.deferredPendingKeys.has(entry.key)).toBe(true);
    }
  });

  it('exposes read-only audit snapshot and cancels active audit on merged transition', async () => {
    const runtime = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      { cwd: '/ws/trusted', state: 'active', primary: true, runtime },
    ]);
    const auditAborted = vi.fn();
    const driver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
        audit: {
          enabled: true,
          modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
          fallbackModelServiceIds: [],
          reasoningEffort: 'max',
          openEndedCleanRounds: 1,
          maxAuditRounds: 3,
          adversarial: false,
          maxConcurrentAudits: 2,
          auditTimeoutMs: 60_000,
        },
        configured: true,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt: vi.fn(async () => ({ deduplicated: false })),
      runReadOnlyAuditSession: async (req) =>
        new Promise((_resolve, reject) => {
          req.signal.addEventListener('abort', () => {
            auditAborted();
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    });
    const recipient = {
      sessionId: 'sess-71',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/71',
    };
    await driver.handlePrWatchState({
      state: makeWatchState(71, {
        headSha: 'sha-71',
        audit: {
          phase: 'open_ended',
          targetHeadSha: 'sha-71',
          openEndedCleanRounds: 0,
          totalRounds: 0,
        },
      }),
      recipient,
      pending: [],
    });
    expect(driver.getAuditSnapshot().activeCount).toBe(1);
    await driver.handlePrWatchState({
      state: makeWatchState(71, { state: 'merged', headSha: 'sha-71' }),
      recipient,
      pending: [],
    });
    await driver.waitForAuditIdle();
    expect(auditAborted).toHaveBeenCalledTimes(1);
    expect(driver.getAuditSnapshot().activeCount).toBe(0);
    driver.dispose();
  });

  it('does not start post-fix audit while a pending head_change repair is deferred', async () => {
    const runtime = makeRuntime('/ws/trusted', { trusted: true });
    const registry = makeRegistry([
      { cwd: '/ws/trusted', state: 'active', primary: true, runtime },
    ]);
    const auditRuns = vi.fn();
    const driver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
        audit: {
          enabled: true,
          modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
          fallbackModelServiceIds: [],
          reasoningEffort: 'max',
          openEndedCleanRounds: 1,
          maxAuditRounds: 3,
          adversarial: false,
          maxConcurrentAudits: 2,
          auditTimeoutMs: 60_000,
        },
        configured: true,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      wakeDormant: false,
      isSessionLive: () => false,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      deliverPrompt: vi.fn(async () => ({ deduplicated: false })),
      runReadOnlyAuditSession: auditRuns,
    });
    const recipient = {
      sessionId: 'sess-72',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/72',
    };
    const outcome = await driver.handlePrWatchState({
      state: makeWatchState(72, {
        headSha: 'sha-72',
        audit: {
          phase: 'idle',
          targetHeadSha: 'sha-71',
          openEndedCleanRounds: 0,
          totalRounds: 0,
        },
      }),
      recipient,
      pending: [
        {
          type: 'head_change',
          key: 'head:sha-72',
          summary: 'head changed',
          detectedAt: '2026-12-15T00:00:00.000Z',
          headSha: 'sha-72',
        },
      ],
    });
    expect(outcome.deferredPendingKeys.has('head:sha-72')).toBe(true);
    expect(auditRuns).not.toHaveBeenCalled();
    expect(driver.getAuditSnapshot().activeCount).toBe(0);
    driver.dispose();
  });
});
