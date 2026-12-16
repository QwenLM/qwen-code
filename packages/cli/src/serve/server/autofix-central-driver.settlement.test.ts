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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeRuntime(workspaceCwd: string): WorkspaceRuntime {
  const guard = createWorkspaceGenerationGuard();
  return {
    workspaceId: `ws-${path.basename(workspaceCwd)}`,
    workspaceCwd,
    sessionRuntimeBaseDir: path.join(workspaceCwd, '.qwen-runtime'),
    primary: true,
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: { markSessionCatalogChanged: vi.fn() },
    generationGuard: guard,
  } as unknown as WorkspaceRuntime;
}

function makeRegistry(runtime: WorkspaceRuntime): WorkspaceRegistry {
  const entry: WorkspaceEntry = {
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    primary: true,
    removable: false,
    internal: false,
    registrationIds: [],
    lastGenerationId: 1,
    state: 'active',
    current: {
      generationId: 1,
      policyRevision: 'rev-1',
      runtime,
      guard: runtime.generationGuard!,
    },
    configuredRevision: 'rev-1',
    appliedRevision: 'rev-1',
  };
  return {
    primary: runtime,
    getEntryByWorkspaceCwd: (cwd: string) =>
      cwd === runtime.workspaceCwd ? entry : undefined,
    listAll: () => [runtime],
  } as unknown as WorkspaceRegistry;
}

function makeWatchState(
  prNumber: number,
  pending: PrWatchState['pending'],
  overrides: Partial<PrWatchState> = {},
) {
  return {
    pr: { host: 'github.com', repo: 'org/repo', number: prNumber },
    observedAt: '2026-12-15T00:00:00.000Z',
    state: 'open' as const,
    headSha: `sha-${prNumber}`,
    headRefName: `feat/pr-${prNumber}`,
    baseRefName: 'main',
    checks: 'passing' as const,
    pending,
    ...overrides,
  };
}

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
    const runtime = makeRuntime('/ws/trusted');
    const registry = makeRegistry(runtime);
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

  it('does not acknowledge a central pending signal before turn settlement and retries after failure', async () => {
    const turn = deferred();
    let failed = false;
    const deliverPrompt = vi.fn(async () => ({
      deduplicated: false,
      settled: turn.promise,
      failed: () => failed,
    }));
    const driver = makeDriver(deliverPrompt);
    const recipient = {
      sessionId: 'sess-settlement',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/81',
    };
    const entry = {
      key: 'ci_failure:sha-81:unit',
      type: 'ci_failure' as const,
      summary: 'unit failed',
      detectedAt: '2026-12-15T00:00:00.000Z',
      headSha: 'sha-81',
    };
    const state = makeWatchState(81, [entry]);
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
    await vi.waitFor(() =>
      expect(driver.gate.getSnapshot().running).toHaveLength(0),
    );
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
      const recipient = {
        sessionId: 'sess-cancelled',
        workspaceCwd: '/ws/trusted',
        url: 'https://github.com/org/repo/pull/82',
      };
      const entries = Array.from({ length: count }, (_, index) => ({
        key: `ci_failure:sha-82:unit-${index}`,
        type: 'ci_failure' as const,
        summary: `unit ${index} failed`,
        detectedAt: '2026-12-15T00:00:00.000Z',
        headSha: 'sha-82',
      }));
      const state = makeWatchState(82, entries);
      const first = await driver.handlePrWatchState({
        state,
        recipient,
        pending: entries,
      });
      expect(first.handledPendingKeys.size).toBe(0);
      expect(first.deferredPendingKeys.size).toBe(count);
      await vi.waitFor(() => expect(deliverPrompt).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(driver.gate.getSnapshot().running).toHaveLength(0),
      );
      const second = await driver.handlePrWatchState({
        state,
        recipient,
        pending: entries,
      });
      expect(second.handledPendingKeys.size).toBe(0);
      expect(second.deferredPendingKeys.size).toBe(count);
      await vi.waitFor(() => expect(deliverPrompt).toHaveBeenCalledTimes(2));
    },
  );

  it('retries a failed merged notification and acknowledges only after settlement', async () => {
    const turn = deferred();
    let calls = 0;
    const deliverPrompt = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? { deduplicated: false, settled: turn.promise, failed: () => true }
        : {
            deduplicated: false,
            settled: Promise.resolve(),
            failed: () => false,
          };
    });
    const driver = makeDriver(deliverPrompt);
    const recipient = {
      sessionId: 'sess-merged-retry',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/83',
    };
    const entry = {
      key: 'state_change:merged',
      type: 'state_change' as const,
      summary: 'PR merged',
      detectedAt: '2026-12-15T00:00:00.000Z',
    };
    const state = makeWatchState(83, [entry], { state: 'merged' });
    const first = await driver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(first.handledPendingKeys.has(entry.key)).toBe(false);
    expect(first.deferredPendingKeys.has(entry.key)).toBe(true);
    await vi.waitFor(() => expect(deliverPrompt).toHaveBeenCalledTimes(1));
    turn.resolve();
    await vi.waitFor(() =>
      expect(driver.gate.getSnapshot().running).toHaveLength(0),
    );
    const second = await driver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(second.handledPendingKeys.has(entry.key)).toBe(false);
    await vi.waitFor(() => expect(deliverPrompt).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(driver.gate.getSnapshot().running).toHaveLength(0),
    );
    const third = await driver.handlePrWatchState({
      state,
      recipient,
      pending: [entry],
    });
    expect(third.handledPendingKeys.has(entry.key)).toBe(true);
  });
});
