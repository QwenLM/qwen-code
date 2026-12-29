/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceGenerationGuard } from '../workspace-registry.js';
import {
  AutofixCentralDriver,
  resolveStrictWorkspaceRuntime,
} from './autofix-central-driver.js';
import type { PrWatchState } from './pr-watch-store.js';

const T0 = '2026-12-15T00:00:00.000Z';
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeRegistry(cwd: string): WorkspaceRegistry {
  const guard = createWorkspaceGenerationGuard();
  const runtime = {
    workspaceId: `ws-${path.basename(cwd)}`,
    workspaceCwd: cwd,
    sessionRuntimeBaseDir: path.join(cwd, '.qwen-runtime'),
    primary: true,
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: { markSessionCatalogChanged: vi.fn() },
    generationGuard: guard,
  } as unknown as WorkspaceRuntime;
  const entry: WorkspaceEntry = {
    workspaceId: runtime.workspaceId,
    workspaceCwd: cwd,
    primary: true,
    removable: false,
    internal: false,
    registrationIds: [],
    lastGenerationId: 1,
    state: 'active',
    current: { generationId: 1, policyRevision: 'rev-1', runtime, guard },
    configuredRevision: 'rev-1',
    appliedRevision: 'rev-1',
  };
  return {
    primary: runtime,
    getEntryByWorkspaceCwd: (c: string) => (c === cwd ? entry : undefined),
    listAll: () => [runtime],
  } as unknown as WorkspaceRegistry;
}

const watchState = (
  n: number,
  pending: PrWatchState['pending'],
  over: Partial<PrWatchState> = {},
) => ({
  pr: { host: 'github.com', repo: 'org/repo', number: n },
  observedAt: T0,
  state: 'open' as const,
  headSha: `sha-${n}`,
  headRefName: `feat/pr-${n}`,
  baseRefName: 'main',
  checks: 'passing' as const,
  pending,
  ...over,
});
const recipientOf = (n: number, sessionId: string) => ({
  sessionId,
  workspaceCwd: '/ws/trusted',
  url: `https://github.com/org/repo/pull/${n}`,
});

describe('AutofixCentralDriver settlement and retry', () => {
  let activeDriver: AutofixCentralDriver | undefined;
  afterEach(() => {
    activeDriver?.dispose();
    activeDriver = undefined;
  });

  function makeDriver(
    deliverPrompt: NonNullable<
      ConstructorParameters<typeof AutofixCentralDriver>[0]['deliverPrompt']
    >,
  ) {
    const registry = makeRegistry('/ws/trusted');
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
    return activeDriver;
  }

  const waitIdle = (d: AutofixCentralDriver) =>
    vi.waitFor(() => expect(d.gate.getSnapshot().running).toHaveLength(0));

  it('does not acknowledge a central pending signal before turn settlement and retries after failure', async () => {
    const turn = deferred();
    let failed = false;
    const deliverPrompt = vi.fn(async () => ({
      deduplicated: false,
      settled: turn.promise,
      failed: () => failed,
    }));
    const driver = makeDriver(deliverPrompt);
    const recipient = recipientOf(81, 'sess-settlement');
    const entry = {
      key: 'ci_failure:sha-81:unit',
      type: 'ci_failure' as const,
      summary: 'unit failed',
      detectedAt: T0,
      headSha: 'sha-81',
    };
    const state = watchState(81, [entry]);
    const first = await driver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(first.handledPendingKeys.has(entry.key)).toBe(false);
    await vi.waitFor(() => expect(deliverPrompt).toHaveBeenCalledTimes(1));
    const whileRunning = await driver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(whileRunning.handledPendingKeys.has(entry.key)).toBe(false);
    expect(whileRunning.deferredPendingKeys.has(entry.key)).toBe(true);
    expect(deliverPrompt).toHaveBeenCalledTimes(1);
    failed = true;
    turn.resolve();
    await waitIdle(driver);
    const retry = await driver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(retry.handledPendingKeys.has(entry.key)).toBe(false);
    await vi.waitFor(() => expect(deliverPrompt).toHaveBeenCalledTimes(2));
  });

  it.each([1, 2])(
    'retries a cancelled central batch of %i key(s) instead of trapping its dedupe key',
    async (count) => {
      const deliverPrompt = vi.fn(async () => ({
        deduplicated: false,
        settled: Promise.resolve(),
        failed: () => true,
        cancelled: () => true,
      }));
      const driver = makeDriver(deliverPrompt);
      const recipient = recipientOf(82, 'sess-cancelled');
      const entries = Array.from({ length: count }, (_, i) => ({
        key: `ci_failure:sha-82:unit-${i}`,
        type: 'ci_failure' as const,
        summary: `unit ${i} failed`,
        detectedAt: T0,
        headSha: 'sha-82',
      }));
      const state = watchState(82, entries);
      for (const expectedCalls of [1, 2]) {
        const res = await driver.handlePrWatchState({
          state,
          recipient,
          pending: entries,
        });
        expect([
          res.handledPendingKeys.size,
          res.deferredPendingKeys.size,
        ]).toEqual([0, count]);
        await vi.waitFor(() =>
          expect(deliverPrompt).toHaveBeenCalledTimes(expectedCalls),
        );
        await waitIdle(driver);
      }
    },
  );

  it('retries a failed merged notification and acknowledges only after settlement', async () => {
    const turn = deferred();
    let calls = 0;
    const deliverPrompt = vi.fn(async () =>
      ++calls === 1
        ? { deduplicated: false, settled: turn.promise, failed: () => true }
        : {
            deduplicated: false,
            settled: Promise.resolve(),
            failed: () => false,
          },
    );
    const driver = makeDriver(deliverPrompt);
    const recipient = recipientOf(83, 'sess-merged-retry');
    const entry = {
      key: 'state_change:merged',
      type: 'state_change' as const,
      summary: 'PR merged',
      detectedAt: T0,
    };
    const state = watchState(83, [entry], { state: 'merged' });
    const first = await driver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(first.handledPendingKeys.has(entry.key)).toBe(false);
    expect(first.deferredPendingKeys.has(entry.key)).toBe(true);
    await vi.waitFor(() => expect(deliverPrompt).toHaveBeenCalledTimes(1));
    turn.resolve();
    await waitIdle(driver);
    const second = await driver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(second.handledPendingKeys.has(entry.key)).toBe(false);
    await vi.waitFor(() => expect(deliverPrompt).toHaveBeenCalledTimes(2));
    await waitIdle(driver);
    const third = await driver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(third.handledPendingKeys.has(entry.key)).toBe(true);
  });
});
