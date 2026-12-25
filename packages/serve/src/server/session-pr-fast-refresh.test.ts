/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readSessionPrs,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { writePrWatchState } from './pr-watch-store.js';
import {
  refreshWorkspaceSessionPrStates,
  startSessionPrRefreshTimer,
  type RefreshBoundSessionPrResult,
} from './session-pr-refresh.js';
import {
  createSessionPrFastRefreshScheduler,
  DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS,
  DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS,
  notifyUnknownMergeableStates,
} from './session-pr-fast-refresh.js';

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-issues.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-pr-issues.js')
    >()),
    fetchGitHubPullRequestIssues: vi.fn(async () => ({ kind: 'unavailable' })),
  }),
);

const tempDirs: string[] = [];

function makeRuntime(
  workspaceCwd = '/repo/a',
  options?: { closed?: boolean },
): WorkspaceRuntime {
  const guard = createWorkspaceGenerationGuard();
  if (options?.closed) guard.close();
  return {
    workspaceId: `ws-${workspaceCwd}`,
    workspaceCwd,
    sessionRuntimeBaseDir: `${workspaceCwd}/.runtime`,
    primary: true,
    trusted: true,
    generationGuard: guard,
  } as unknown as WorkspaceRuntime;
}

function okPr(
  prNumber: number,
  options?: {
    state?: 'open' | 'closed' | 'merged';
    mergeable?: 'mergeable' | 'conflicting' | 'unknown';
    headSha?: string;
  },
): RefreshBoundSessionPrResult {
  const state = options?.state ?? 'open';
  return {
    kind: 'ok',
    pr: {
      number: prNumber,
      url: `https://github.com/o/r/pull/${prNumber}`,
      state,
      ...(state === 'open'
        ? {
            activity: {
              observedAt: '2026-12-22T07:09:00Z',
              ...(options?.headSha !== undefined
                ? { headSha: options.headSha }
                : {}),
              ...(options?.mergeable !== undefined
                ? { mergeable: options.mergeable }
                : {}),
            },
          }
        : {}),
    },
  };
}

function errResult(
  status: 400 | 403 | 404 | 409 | 503 = 503,
  code = 'pr_view_unavailable',
): RefreshBoundSessionPrResult {
  return {
    kind: 'error',
    status,
    code,
    message: 'failed',
    retryable: status === 503,
  };
}

describe('createSessionPrFastRefreshScheduler', () => {
  afterEach(async () => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      await fsp.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('delays single-PR refresh after bind, unrefs timers, and stops on definitive state', async () => {
    vi.useFakeTimers();
    const unrefSpy = vi.fn();
    const setTimeoutSpy = vi.fn((fn: () => void, ms: number) => {
      const handle = globalThis.setTimeout(fn, ms);
      const origUnref = handle.unref?.bind(handle);
      return Object.assign(handle, {
        unref: () => {
          unrefSpy();
          return origUnref?.();
        },
      });
    });
    const refreshBoundPr = vi.fn(async () =>
      okPr(42, { mergeable: 'mergeable', headSha: 'a'.repeat(40) }),
    );
    const runtime = makeRuntime('/repo/bind');
    const scheduler = createSessionPrFastRefreshScheduler({
      refreshBoundPr,
      setTimeout: setTimeoutSpy,
    });

    scheduler.scheduleOnBind(runtime, 'sess-1', 42);
    expect(unrefSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS - 1,
    );
    expect(refreshBoundPr).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);
    expect(refreshBoundPr).toHaveBeenCalledWith(runtime, 'sess-1', 42);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('does not schedule bind or unknown refreshes for untrusted runtimes', async () => {
    vi.useFakeTimers();
    const refreshBoundPr = vi.fn(
      async (_r: WorkspaceRuntime, _s: string, n: number) =>
        okPr(n, { mergeable: 'unknown', headSha: 'u'.repeat(40) }),
    );
    const untrusted = {
      ...makeRuntime('/repo/untrusted'),
      trusted: false,
    } as WorkspaceRuntime;
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnBind(untrusted, 'sess-1', 42);
    scheduler.scheduleOnUnknownMergeable(
      untrusted,
      'sess-1',
      43,
      'u'.repeat(40),
    );
    await vi.advanceTimersByTimeAsync(120_000);
    expect(refreshBoundPr).not.toHaveBeenCalled();

    const trusted = makeRuntime('/repo/trusted');
    scheduler.scheduleOnBind(trusted, 'sess-1', 42);
    await vi.advanceTimersByTimeAsync(DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('does not consume unknown retry budget when an automatic refresh is rate-limited', async () => {
    vi.useFakeTimers();
    const sha = '5'.repeat(40);
    const refreshBoundPr = vi
      .fn<
        (
          r: WorkspaceRuntime,
          s: string,
          n: number,
        ) => Promise<RefreshBoundSessionPrResult>
      >()
      .mockResolvedValueOnce(okPr(42, { mergeable: 'unknown', headSha: sha }))
      .mockResolvedValueOnce(
        (() => {
          const result = okPr(42, { mergeable: 'unknown', headSha: sha });
          return result.kind === 'ok'
            ? { ...result, rateLimited: true }
            : result;
        })(),
      )
      .mockResolvedValueOnce(okPr(42, { mergeable: 'unknown', headSha: sha }))
      .mockResolvedValueOnce(okPr(42, { mergeable: 'unknown', headSha: sha }))
      .mockResolvedValueOnce(okPr(42, { mergeable: 'unknown', headSha: sha }));
    const runtime = makeRuntime('/repo/rate-budget');
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnBind(runtime, 'sess-1', 42);
    await vi.advanceTimersByTimeAsync(DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[0]!,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);

    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, sha);
    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[0]!,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[1]!,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[1]!,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[1]!,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(4);
    scheduler.dispose();
  });

  it('debounces duplicate binds per (workspace, session, pr) while keeping distinct keys independent', async () => {
    vi.useFakeTimers();
    const refreshBoundPr = vi.fn(
      async (_r: WorkspaceRuntime, _s: string, n: number) =>
        okPr(n, { mergeable: 'mergeable' }),
    );
    const runtimeA = makeRuntime('/repo/a');
    const runtimeB = makeRuntime('/repo/b');
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnBind(runtimeA, 'sess-1', 42);
    await vi.advanceTimersByTimeAsync(3_000);
    scheduler.scheduleOnBind(runtimeA, 'sess-1', 42);
    scheduler.scheduleOnBind(runtimeA, 'sess-1', 43);
    scheduler.scheduleOnBind(runtimeA, 'sess-2', 42);
    scheduler.scheduleOnBind(runtimeB, 'sess-1', 42);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(refreshBoundPr).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(4);
    expect(refreshBoundPr).toHaveBeenCalledWith(runtimeA, 'sess-1', 42);
    expect(refreshBoundPr).toHaveBeenCalledWith(runtimeA, 'sess-1', 43);
    expect(refreshBoundPr).toHaveBeenCalledWith(runtimeA, 'sess-2', 42);
    expect(refreshBoundPr).toHaveBeenCalledWith(runtimeB, 'sess-1', 42);
    scheduler.dispose();
  });

  it('chains bind refresh into 20s -> 60s unknown backoff and stops upon conflicting', async () => {
    vi.useFakeTimers();
    const sha = '1'.repeat(40);
    const refreshBoundPr = vi
      .fn<
        (
          r: WorkspaceRuntime,
          s: string,
          n: number,
        ) => Promise<RefreshBoundSessionPrResult>
      >()
      .mockResolvedValueOnce(okPr(42, { mergeable: 'unknown', headSha: sha }))
      .mockResolvedValueOnce(okPr(42, { mergeable: 'unknown', headSha: sha }))
      .mockResolvedValueOnce(
        okPr(42, { mergeable: 'conflicting', headSha: sha }),
      );
    const runtime = makeRuntime('/repo/conflict');
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnBind(runtime, 'sess-1', 42);

    await vi.advanceTimersByTimeAsync(DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[0]! - 1,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[1]! - 1,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshBoundPr).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(3);
    scheduler.dispose();
  });

  it('stops after bounded retries when mergeable remains unknown for the same headSha', async () => {
    vi.useFakeTimers();
    const sha = '2'.repeat(40);
    const refreshBoundPr = vi.fn(async () =>
      okPr(42, { mergeable: 'unknown', headSha: sha }),
    );
    const runtime = makeRuntime('/repo/bounded');
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, sha);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);

    // Repeating observation for the same headSha does not re-arm retries.
    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, sha);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });

  it('does not grant extra retries when headSha starts absent or disappears in response', async () => {
    vi.useFakeTimers();
    const sha = '3'.repeat(40);
    const refreshBoundPr = vi
      .fn<
        (
          r: WorkspaceRuntime,
          s: string,
          n: number,
        ) => Promise<RefreshBoundSessionPrResult>
      >()
      .mockResolvedValueOnce(okPr(42, { mergeable: 'unknown', headSha: sha }))
      .mockResolvedValueOnce(okPr(42, { mergeable: 'unknown' }));
    const runtime = makeRuntime('/repo/absent-sha');
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });

  it('resets unknown backoff quota when headSha advances', async () => {
    vi.useFakeTimers();
    const sha1 = 'a'.repeat(40);
    const sha2 = 'b'.repeat(40);
    let currentSha = sha1;
    const refreshBoundPr = vi.fn(async () =>
      okPr(42, { mergeable: 'unknown', headSha: currentSha }),
    );
    const runtime = makeRuntime('/repo/head-advance');
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, sha1);
    await vi.advanceTimersByTimeAsync(20_000 + 60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);

    currentSha = sha2;
    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, sha2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(4);
    scheduler.dispose();
  });

  it('cancels a pending unknown retry when a definitive projection arrives', async () => {
    vi.useFakeTimers();
    const sha = 'd'.repeat(40);
    const refreshBoundPr = vi.fn(async () =>
      okPr(42, { mergeable: 'unknown', headSha: sha }),
    );
    const runtime = makeRuntime('/repo/resolved');
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnBind(runtime, 'sess-1', 42);
    await vi.advanceTimersByTimeAsync(DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[0]!,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);

    scheduler.resolvedHandlerFor(runtime)('sess-1', 42);
    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[1]! + 1_000,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });

  it('stops without retry on error responses, non-open states, or rejected refreshes', async () => {
    vi.useFakeTimers();
    const runtime = makeRuntime('/repo/errors');

    for (const outcome of [
      () => Promise.resolve(errResult(503, 'pr_view_unavailable')),
      () => Promise.resolve(errResult(404, 'pr_not_bound')),
      () => Promise.resolve(errResult(403, 'pr_host_not_allowed')),
      () => Promise.resolve(errResult(409, 'pr_terminal')),
      () => Promise.resolve(okPr(42, { state: 'closed' })),
      () => Promise.resolve(okPr(42, { state: 'merged' })),
      () => Promise.reject(new Error('network down')),
    ]) {
      const refreshBoundPr = vi.fn(outcome);
      const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });
      scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, 'sha-e');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(refreshBoundPr).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(refreshBoundPr).toHaveBeenCalledTimes(1);
      scheduler.dispose();
    }
  });

  it('does not consume unknown retry budget when refreshBoundPr rejects', async () => {
    vi.useFakeTimers();
    const runtime = makeRuntime('/repo/reject-budget');
    const refreshBoundPr = vi
      .fn<
        (
          r: WorkspaceRuntime,
          s: string,
          n: number,
        ) => Promise<RefreshBoundSessionPrResult>
      >()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(
        okPr(42, { mergeable: 'conflicting', headSha: 'h'.repeat(40) }),
      );
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, 'h'.repeat(40));
    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[0]!,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, 'h'.repeat(40));
    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[0]!,
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });

  it('deduplicates pending timers and in-flight refreshes for the same PR key', async () => {
    vi.useFakeTimers();
    let release!: (result: RefreshBoundSessionPrResult) => void;
    const refreshBoundPr = vi.fn(
      () =>
        new Promise<RefreshBoundSessionPrResult>((resolve) => {
          release = resolve;
        }),
    );
    const runtime = makeRuntime('/repo/dedup');
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, 'sha-d');
    await vi.advanceTimersByTimeAsync(10_000);
    // Duplicate unknown schedule while pending must not reset or queue a second timer.
    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, 'sha-d');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    // While in-flight, neither bind nor unknown schedules queue duplicate work.
    scheduler.scheduleOnBind(runtime, 'sess-1', 42);
    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, 'sha-d');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    release(okPr(42, { mergeable: 'mergeable', headSha: 'sha-d' }));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('rechecks a binding replaced while its previous view was in flight', async () => {
    vi.useFakeTimers();
    const runtime = makeRuntime();
    let release!: (result: RefreshBoundSessionPrResult) => void;
    const first = new Promise<RefreshBoundSessionPrResult>((resolve) => {
      release = resolve;
    });
    const refreshBoundPr = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockResolvedValue(okPr(42, { mergeable: 'mergeable' }));
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });
    scheduler.scheduleOnBind(runtime, 's', 42);
    await vi.advanceTimersByTimeAsync(6000);
    scheduler.scheduleOnBind(runtime, 's', 42);
    release(errResult(503, 'pr_refresh_not_committed'));
    await vi.advanceTimersByTimeAsync(6000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips scheduling and firing when generation closes, runtime is stale, or daemon is draining', async () => {
    vi.useFakeTimers();
    const refreshBoundPr = vi.fn(async () =>
      okPr(42, { mergeable: 'unknown', headSha: 'sha-g' }),
    );

    const closedRuntime = makeRuntime('/repo/closed', { closed: true });
    const scheduler1 = createSessionPrFastRefreshScheduler({ refreshBoundPr });
    scheduler1.scheduleOnBind(closedRuntime, 'sess-1', 42);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshBoundPr).not.toHaveBeenCalled();
    scheduler1.dispose();

    const closingRuntime = makeRuntime('/repo/closing');
    const scheduler2 = createSessionPrFastRefreshScheduler({ refreshBoundPr });
    scheduler2.scheduleOnBind(closingRuntime, 'sess-1', 42);
    closingRuntime.generationGuard!.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshBoundPr).not.toHaveBeenCalled();
    scheduler2.dispose();

    let current = true;
    let draining = false;
    const runtime = makeRuntime('/repo/draining');
    const scheduler3 = createSessionPrFastRefreshScheduler({
      refreshBoundPr,
      isRuntimeCurrent: () => current,
      isDraining: () => draining,
    });
    scheduler3.scheduleOnUnknownMergeable(runtime, 'sess-1', 42, 'sha-g');
    draining = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshBoundPr).not.toHaveBeenCalled();

    draining = false;
    current = false;
    scheduler3.scheduleOnBind(runtime, 'sess-1', 42);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshBoundPr).not.toHaveBeenCalled();
    scheduler3.dispose();
  });

  it('keeps in-flight keys distinct for separate runtime instances sharing a cwd', async () => {
    vi.useFakeTimers();
    let releaseA!: (result: RefreshBoundSessionPrResult) => void;
    const refreshBoundPr = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<RefreshBoundSessionPrResult>((resolve) => {
            releaseA = resolve;
          }),
      )
      .mockResolvedValueOnce(
        okPr(42, { mergeable: 'mergeable', headSha: 'h' }),
      );
    const runtimeA = makeRuntime('/repo/shared-runtime');
    const runtimeB = makeRuntime('/repo/shared-runtime');
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.scheduleOnBind(runtimeA, 'sess-1', 42);
    await vi.advanceTimersByTimeAsync(DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);
    scheduler.scheduleOnBind(runtimeB, 'sess-1', 42);
    await vi.advanceTimersByTimeAsync(DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS);
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);
    expect(refreshBoundPr).toHaveBeenLastCalledWith(runtimeB, 'sess-1', 42);
    releaseA(okPr(42, { mergeable: 'mergeable', headSha: 'h' }));
    scheduler.dispose();
  });

  it('wires observeRefreshResult and runtime-scoped unknown/resolved handlers', async () => {
    vi.useFakeTimers();
    const runtime = makeRuntime('/repo/handlers');
    const refreshBoundPr = vi.fn(async () =>
      okPr(42, { mergeable: 'unknown', headSha: 'head-1' }),
    );
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });

    scheduler.unknownHandlerFor(runtime)('sess-1', 42, 'head-1');
    await vi.advanceTimersByTimeAsync(
      DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[0],
    );
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    scheduler.observeRefreshResult(
      runtime,
      'sess-1',
      43,
      okPr(43, { mergeable: 'unknown', headSha: 'head-43' }),
    );
    scheduler.resolvedHandlerFor(runtime)('sess-1', 43);
    scheduler.observeResolvedMergeable(runtime, 'sess-1', 42);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('clears all pending timers and ignores subsequent schedules after dispose()', async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.fn((handle: ReturnType<typeof setTimeout>) =>
      globalThis.clearTimeout(handle),
    );
    let resolveInFlight!: (result: RefreshBoundSessionPrResult) => void;
    const refreshBoundPr = vi.fn(
      () =>
        new Promise<RefreshBoundSessionPrResult>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    const runtime = makeRuntime('/repo/dispose');
    const scheduler = createSessionPrFastRefreshScheduler({
      refreshBoundPr,
      clearTimeout: clearTimeoutSpy,
    });

    scheduler.scheduleOnBind(runtime, 'sess-1', 42);
    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 43, 'sha-43');
    // Trigger PR 42 into in-flight while PR 43 remains pending.
    await vi.advanceTimersByTimeAsync(DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    scheduler.dispose();
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);

    // Resolving the in-flight request as unknown after dispose must not arm a new timer.
    resolveInFlight(okPr(42, { mergeable: 'unknown', headSha: 'sha-42' }));
    scheduler.scheduleOnBind(runtime, 'sess-1', 44);
    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 45, 'sha-45');
    scheduler.observeRefreshResult(
      runtime,
      'sess-1',
      46,
      okPr(46, { mergeable: 'unknown', headSha: 'sha-46' }),
    );

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a pending retry bounded even if another head evicts its history', async () => {
    vi.useFakeTimers();
    const runtime = makeRuntime();
    const refreshBoundPr = vi.fn(
      async (_r: WorkspaceRuntime, _s: string, n: number) =>
        okPr(n, { mergeable: 'unknown', headSha: 'same' }),
    );
    const scheduler = createSessionPrFastRefreshScheduler({
      refreshBoundPr,
      maxTrackedKeys: 1,
    });
    for (const n of [1, 2])
      scheduler.scheduleOnUnknownMergeable(runtime, 's', n, 'same');
    await vi.advanceTimersByTimeAsync(200_000);
    expect(refreshBoundPr.mock.calls.map(([, , n]) => n)).toEqual([1, 2, 1, 2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels scheduled retries after a definitive observation or rate limit', async () => {
    vi.useFakeTimers();
    const runtime = makeRuntime();
    const refreshBoundPr = vi.fn(async () => errResult());
    const scheduler = createSessionPrFastRefreshScheduler({ refreshBoundPr });
    for (const n of [1, 2, 3, 4])
      scheduler.scheduleOnUnknownMergeable(runtime, 's', n, 'a');
    const partial = okPr(4, { mergeable: 'unknown', headSha: 'a' });
    if (partial.kind === 'ok')
      scheduler.observeRefreshResult(runtime, 's', 4, {
        ...partial,
        rateLimited: true,
      });
    scheduler.observeRefreshResult(
      runtime,
      's',
      1,
      okPr(1, { mergeable: 'conflicting' }),
    );
    scheduler.observeRefreshResult(runtime, 's', 2, errResult());
    await vi.advanceTimersByTimeAsync(25_000);
    expect(refreshBoundPr).toHaveBeenCalledExactlyOnceWith(runtime, 's', 3);
  });

  it('evicts the oldest tracked head key once maxTrackedKeys is exceeded', async () => {
    vi.useFakeTimers();
    const refreshBoundPr = vi.fn(
      async (_r: WorkspaceRuntime, _s: string, n: number) =>
        okPr(n, { mergeable: 'unknown', headSha: `sha-${n}` }),
    );
    const runtime = makeRuntime('/repo/evict');
    const scheduler = createSessionPrFastRefreshScheduler({
      refreshBoundPr,
      unknownBackoffMs: [1_000],
      maxTrackedKeys: 2,
    });

    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 1, 'sha-1');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(1);

    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 2, 'sha-2');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(2);

    // Inserting key #3 evicts the oldest key (#1) while retaining #2.
    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 3, 'sha-3');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(3);

    // #2 is still tracked at cap, so it does not re-run.
    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 2, 'sha-2');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(3);

    // #1 was evicted, so it can be scheduled again.
    scheduler.scheduleOnUnknownMergeable(runtime, 'sess-1', 1, 'sha-1');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshBoundPr).toHaveBeenCalledTimes(4);
    scheduler.dispose();
  });

  it('notifyUnknownMergeableStates reports unknown and definitive observations separately', () => {
    const onUnknown = vi.fn();
    const onResolved = vi.fn();
    const states = new Map([
      [1, { state: 'open', activity: { mergeable: 'unknown', headSha: 's1' } }],
      [2, { activity: { mergeable: 'unknown', headSha: 's2' } }],
      [
        3,
        {
          state: 'open',
          activity: { mergeable: 'conflicting', headSha: 's3' },
        },
      ],
      [
        4,
        { state: 'closed', activity: { mergeable: 'unknown', headSha: 's4' } },
      ],
    ]);
    const extraForeignStates = [
      {
        number: 5,
        entry: {
          state: 'open',
          activity: { mergeable: 'unknown', headSha: 's5' },
        },
      },
      {
        number: 6,
        entry: {
          state: 'merged',
          activity: { mergeable: 'unknown', headSha: 's6' },
        },
      },
    ];

    notifyUnknownMergeableStates(
      'sess-1',
      states,
      extraForeignStates,
      onUnknown,
      onResolved,
    );

    expect(onUnknown.mock.calls).toEqual([
      ['sess-1', 1, 's1'],
      ['sess-1', 2, 's2'],
      ['sess-1', 5, 's5'],
    ]);
    expect(onResolved.mock.calls).toEqual([
      ['sess-1', 3],
      ['sess-1', 4],
      ['sess-1', 6],
    ]);
  });

  it.each(['persisted', 'live before first prompt'])(
    'publishes conflict to the sidecar and inbox after 6s + 20s (%s)',
    async (mode) => {
      const root = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-fast-refresh-timer-'),
      );
      tempDirs.push(root);
      const workspaceCwd = path.join(root, 'repo');
      const runtimeBaseDir = path.join(root, 'runtime');
      const watchDir = path.join(root, 'watch');
      await fsp.mkdir(workspaceCwd, { recursive: true });
      await fsp.mkdir(runtimeBaseDir, { recursive: true });
      await fsp.mkdir(watchDir, { recursive: true });

      const sessionId = '44444444-4444-4444-8444-444444444444';
      const runtime = {
        workspaceId: randomUUID(),
        workspaceCwd,
        sessionRuntimeBaseDir: runtimeBaseDir,
        primary: true,
        trusted: true,
        generationGuard: createWorkspaceGenerationGuard(),
        env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
        bridge: {
          markSessionCatalogChanged: vi.fn(),
          listWorkspaceSessions: () => [],
          hasSessionOrPendingRegistration: (id: string) =>
            mode !== 'persisted' && id === sessionId,
        } as unknown as AcpSessionBridge,
      } as unknown as WorkspaceRuntime;

      const service = createWorkspaceRuntimeSessionService(runtime);
      const prPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      const transcriptPath = prPath.replace(/\.pr\.json$/, '.jsonl');
      await fsp.mkdir(path.dirname(prPath), { recursive: true });
      if (mode === 'persisted')
        await fsp.writeFile(
          transcriptPath,
          `${JSON.stringify({
            uuid: randomUUID(),
            parentUuid: null,
            sessionId,
            cwd: workspaceCwd,
            timestamp: '2026-12-22T07:08:00.000Z',
            type: 'user',
            message: { role: 'user', parts: [{ text: 'hello' }] },
          })}\n`,
          'utf8',
        );
      await upsertSessionPr(prPath, {
        number: 21894,
        url: 'https://github.com/QwenLM/qwen-code/pull/21894',
        state: 'open',
      });

      const headSha = 'c'.repeat(40);
      let nowMs = Date.parse('2026-12-22T07:08:53.000Z');
      const now = () => nowMs;
      const viewPullRequest = vi
        .fn()
        .mockResolvedValueOnce({
          kind: 'ok' as const,
          view: {
            url: 'https://github.com/QwenLM/qwen-code/pull/21894',
            title: 'Unified changes',
            state: 'open' as const,
            headSha,
            checks: 'passing' as const,
            failingChecks: [],
          },
        })
        .mockResolvedValueOnce({
          kind: 'ok' as const,
          view: {
            url: 'https://github.com/QwenLM/qwen-code/pull/21894',
            title: 'Unified changes',
            state: 'open' as const,
            headSha,
            mergeable: 'conflicting' as const,
            checks: 'passing' as const,
            failingChecks: [],
          },
        });

      const observePrs = vi.fn();
      vi.useFakeTimers();
      const handle = startSessionPrRefreshTimer({
        workspaceRegistry: createWorkspaceRegistry([runtime]),
        env: { QWEN_SESSION_PR_REFRESH_MINUTES: '5' },
        observationEnabled: true,
        observePrs,
        now,
        getPrWatchDeps: () => ({
          watchDir,
          locks: new PathMutexRegistry(),
          allowedHosts: new Set(['github.com']),
          viewPullRequest,
          now,
        }),
      })!;
      try {
        handle.scheduleBindRefresh?.(runtime, sessionId, 21894);

        nowMs += DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS;
        await vi.advanceTimersByTimeAsync(
          DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS,
        );
        await handle.whenIdle();
        expect(viewPullRequest).toHaveBeenCalledTimes(1);
        expect((await readSessionPrs(prPath))?.[0]?.activity?.mergeable).toBe(
          'unknown',
        );

        nowMs += DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[0]!;
        await vi.advanceTimersByTimeAsync(
          DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS[0]!,
        );
        await handle.whenIdle();
        expect(viewPullRequest).toHaveBeenCalledTimes(2);
        expect((await readSessionPrs(prPath))?.[0]?.activity?.mergeable).toBe(
          'conflicting',
        );
        expect(observePrs).toHaveBeenLastCalledWith(runtime, sessionId, [
          expect.objectContaining({
            activity: expect.objectContaining({ mergeable: 'conflicting' }),
          }),
        ]);
      } finally {
        vi.useRealTimers();
        handle.dispose();
        await handle.stopWatch();
      }
    },
  );

  it('notifies onUnknownMergeable when background projection sees mergeableObserved=unknown and cancels pending retries on stopWatch', async () => {
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-fast-refresh-bg-'),
    );
    tempDirs.push(root);
    const workspaceCwd = path.join(root, 'repo');
    const runtimeBaseDir = path.join(root, 'runtime');
    const watchDir = path.join(root, 'watch');
    await fsp.mkdir(workspaceCwd, { recursive: true });
    await fsp.mkdir(runtimeBaseDir, { recursive: true });
    await fsp.mkdir(watchDir, { recursive: true });

    const sessionId = '55555555-5555-4555-8555-555555555555';
    const runtime = {
      workspaceId: randomUUID(),
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeBaseDir,
      primary: true,
      trusted: true,
      generationGuard: createWorkspaceGenerationGuard(),
      env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
      bridge: {
        markSessionCatalogChanged: vi.fn(),
        listWorkspaceSessions: () => [],
      } as unknown as AcpSessionBridge,
    } as unknown as WorkspaceRuntime;

    const service = createWorkspaceRuntimeSessionService(runtime);
    const prPath = service.getPrSessionPathForArchiveState(sessionId, 'active');
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await upsertSessionPr(prPath, {
      number: 99,
      url: 'https://github.com/o/r/pull/99',
      state: 'open',
    });

    const headSha = 'd'.repeat(40);
    await writePrWatchState(
      watchDir,
      { host: 'github.com', repo: 'o/r', number: 99 },
      {
        pr: { host: 'github.com', repo: 'o/r', number: 99 },
        state: 'open',
        headSha,
        mergeableObserved: 'unknown',
        checks: 'passing',
        observedAt: '2026-12-22T07:13:30.000Z',
        detailObservedAt: '2026-12-22T07:13:30.000Z',
      },
    );

    const onUnknownMergeable = vi.fn();
    await refreshWorkspaceSessionPrStates(
      runtime,
      async () => ({
        kind: 'ok',
        pullRequests: [
          {
            number: 99,
            title: 'PR 99',
            url: 'https://github.com/o/r/pull/99',
            author: 'octocat',
            headRefName: 'feat/pr-99',
            state: 'open',
            reviewDecision: null,
            checks: 'passing',
            updatedAt: Date.parse('2026-12-22T07:13:30.000Z'),
          },
        ],
      }),
      {
        prWatch: {
          watchDir,
          locks: new PathMutexRegistry(),
          allowedHosts: new Set(['github.com']),
        },
        onUnknownMergeable,
      },
    );
    expect(onUnknownMergeable).toHaveBeenCalledTimes(1);
    expect(onUnknownMergeable).toHaveBeenCalledWith(sessionId, 99, headSha);

    // Verify stopWatch disposes pending fast-refresh timers without firing refresh.
    const viewPullRequest = vi.fn();
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: createWorkspaceRegistry([runtime]),
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '5' },
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest,
      }),
    })!;
    const initial = vi.getTimerCount();
    handle.scheduleBindRefresh?.(runtime, sessionId, 99);
    expect(vi.getTimerCount()).toBe(initial + 1);
    await handle.stopWatch();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(viewPullRequest).not.toHaveBeenCalled();
  });
});
