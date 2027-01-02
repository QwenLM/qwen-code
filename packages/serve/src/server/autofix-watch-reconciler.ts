/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { runWithConcurrency } from '../concurrency.js';
import {
  scanReconciliationWatches,
  type AutofixPrWatchesView,
  type ReadWatchEvidence,
  type WatchEvidence,
} from '../routes/autofix-pr-watches.js';
import { prTaskIdentity } from '../routes/pr-link-lifecycle.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { canonicalPrKey } from './autofix-central-driver.js';
import {
  confirmsAutofixOwner,
  listAutofixWatchIntents,
} from './autofix-watch-ownership.js';
import type { AutofixPrFleetController } from './autofix-concurrency-gate.js';

export interface WatchObservation {
  host: string;
  repo: string;
  pr: number;
  workspaceId: string;
  sessionId: string;
  task: string;
  nativeLastCheck?: string | null;
  nativeBoundAt?: string;
  authorized: boolean;
  ownerConfirmed: boolean;
  intent: 'active' | 'paused' | 'stopped' | 'unknown';
  prState: 'open' | 'closed' | 'merged' | 'unknown';
  job: 'present' | 'missing' | 'unknown';
  round: 'idle' | 'initializing' | 'fixing' | 'needs_human' | 'unknown';
}

export interface AutofixWatchRecovery {
  snapshot(signal: AbortSignal): Promise<readonly WatchObservation[]>;
  /** Under the start lease, revalidate intent, owner, generation, open PR,
   * missing job and isCurrent immediately before registering; never run a round. */
  ensureRegistered(
    expected: Readonly<WatchObservation>,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ): Promise<'registered' | 'refused' | { retryAfterMs: number }>;
}

const MINUTE = 60_000;
const MAX_RETRY_AFTER_MS = 6 * 60 * 60_000;
function key(w: Pick<WatchObservation, 'host' | 'repo' | 'pr'>) {
  return canonicalPrKey({ host: w.host, repo: w.repo, number: w.pr });
}

function generationKey(id: string, row: WatchObservation) {
  return JSON.stringify([id, row.workspaceId, row.sessionId, row.task]);
}

function trusted(registry: WorkspaceRegistry, runtime: WorkspaceRuntime) {
  const entry = registry.getEntryByWorkspaceId(runtime.workspaceId);
  return (
    runtime.trusted &&
    runtime.provenance !== 'live-conversation' &&
    entry?.state === 'active' &&
    entry.current?.runtime === runtime &&
    !entry.current.guard.closed &&
    !runtime.generationGuard?.closed
  );
}

// Legacy cron files can witness a bound schedule, never a grant or absence.
async function legacySnapshot(
  registry: WorkspaceRegistry,
  signal: AbortSignal,
) {
  const rows: WatchObservation[] = [];
  await runWithConcurrency(
    registry.list(),
    4,
    async (runtime) => {
      if (!trusted(registry, runtime)) return;
      const tasks = await Storage.runWithResolvedRuntimeBaseDir(
        runtime.sessionRuntimeBaseDir,
        () => readCronTasks(runtime.workspaceCwd),
      ).catch(() => []);
      if (!trusted(registry, runtime)) return;
      for (const task of tasks) {
        if (!task.gate?.includes('autofix-pr')) continue;
        if (task.enabled === false || task.disabledByArchive === true) continue;
        const match = prTaskIdentity(task);
        if (match?.role !== 'fix') continue;
        const state = task.prLink?.state;
        rows.push({
          ...match,
          workspaceId: runtime.workspaceId,
          sessionId: task.sessionId!,
          authorized: false,
          ownerConfirmed: false,
          intent: state === 'paused' ? 'paused' : 'active',
          prState: state === 'closed' || state === 'merged' ? state : 'unknown',
          job: 'present',
          round: 'unknown',
        });
      }
    },
    { signal },
  );
  return rows;
}

async function watchSnapshot(
  registry: WorkspaceRegistry,
  signal: AbortSignal,
  nativeEnabled = true,
) {
  const rows = await legacySnapshot(registry, signal);
  // Native registrations are the shared observer's durable input, not cron jobs.
  for (const state of await listAutofixWatchIntents(signal)) {
    signal.throwIfAborted();
    const owner = state.autofix!;
    const runtime = registry.getByWorkspaceId(owner.workspaceId);
    if (!runtime || !trusted(registry, runtime)) continue;
    const confirmed = await confirmsAutofixOwner(
      registry,
      runtime,
      state,
    ).catch(() => false);
    const boundMs = state.lastBoundAt ? Date.parse(state.lastBoundAt) : NaN;
    const obsMs = state.observedAt ? Date.parse(state.observedAt) : NaN;
    const currentGenObserved =
      Number.isFinite(obsMs) && (!Number.isFinite(boundMs) || obsMs >= boundMs);
    rows.push({
      host: state.pr.host,
      repo: state.pr.repo,
      pr: state.pr.number,
      workspaceId: owner.workspaceId,
      sessionId: owner.sessionId,
      task: owner.task,
      authorized: !owner.disabled,
      ownerConfirmed: confirmed,
      intent: owner.disabled ? 'stopped' : confirmed ? 'active' : 'unknown',
      prState: state.state ?? 'unknown',
      job: !nativeEnabled ? 'missing' : confirmed ? 'present' : 'unknown',
      round: state.autofixBlockedDigest ? 'needs_human' : 'unknown',
      nativeLastCheck: currentGenObserved ? state.observedAt! : null,
      ...(state.lastBoundAt ? { nativeBoundAt: state.lastBoundAt } : {}),
    });
  }
  return rows;
}

export interface NativeObserverStatus {
  enabled: boolean;
  intervalMs?: number;
}

export function createAutofixWatchReconciler(
  registry: WorkspaceRegistry,
  fleet: Pick<AutofixPrFleetController, 'getSnapshot'>,
  recovery?: AutofixWatchRecovery,
  nativeObserver?: () => NativeObserverStatus | number | undefined,
) {
  const readNativeObserver = (): NativeObserverStatus => {
    const raw = nativeObserver?.();
    if (typeof raw === 'number') return { enabled: true, intervalMs: raw };
    if (raw) return raw;
    return { enabled: true };
  };
  const controller = new AbortController();
  const { signal } = controller;
  const retries = new Map<string, { attempts: number; next: number }>();
  let blockedUntil = 0;
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void> | undefined;
  type Observation = {
    row: WatchObservation;
    root: string;
    runtime: WorkspaceRuntime;
    at: number;
  };
  let observations = new Map<string, Observation>();

  const evidence: ReadWatchEvidence = (watch, root) => {
    const snapshot = fleet.getSnapshot();
    const item = observations.get(key(watch));
    if (
      !item ||
      item.root !== root ||
      item.row.sessionId !== watch.session ||
      item.row.task !== watch.watch?.task ||
      Date.now() - item.at > 2 * MINUTE ||
      !trusted(registry, item.runtime)
    )
      return 'unknown';
    const { row } = item;
    let status: WatchEvidence;
    if (
      row.intent === 'stopped' ||
      row.prState === 'merged' ||
      row.prState === 'closed'
    )
      status = 'completed';
    else if (snapshot.paused || row.intent === 'paused') status = 'paused';
    else if (row.intent !== 'active') status = 'unknown';
    else if (
      row.round === 'fixing' ||
      row.round === 'needs_human' ||
      row.round === 'initializing'
    )
      status = row.round;
    else if (
      snapshot.running.some(
        (r) =>
          r.prKey === key(row) &&
          r.sessionId === row.sessionId &&
          r.workspaceCwd === item.runtime.workspaceCwd,
      ) ||
      (fleet as { hasLiveRunner?: (prKey: string) => boolean }).hasLiveRunner?.(
        key(row),
      ) === true
    )
      status = 'fixing';
    else status = row.job;
    if (row.nativeLastCheck !== undefined) {
      const obs = readNativeObserver();
      return {
        status: !obs.enabled && status === 'present' ? 'missing' : status,
        ...(row.ownerConfirmed && row.authorized
          ? { nativeWorkspaceId: row.workspaceId }
          : {}),
        lastCheck: row.nativeLastCheck,
        ...(row.nativeBoundAt ? { boundAt: row.nativeBoundAt } : {}),
        ...(obs.intervalMs !== undefined ? { intervalMs: obs.intervalMs } : {}),
      };
    }
    return status;
  };

  async function sweep() {
    const rows = await (recovery?.snapshot(signal) ??
      watchSnapshot(registry, signal, readNativeObserver().enabled));
    const unique = new Map<string, WatchObservation | null>();
    for (const row of rows) {
      const id = key(row);
      if (!unique.has(id)) {
        unique.set(id, { ...row });
        continue;
      }
      const prior = unique.get(id);
      if (prior === null) continue;
      // A legacy tombstone or stopped record shares the PR id without owning
      // it; keep the active scheduler's row, else report the ambiguity.
      const priorActive = prior?.intent === 'active';
      const currentActive = row.intent === 'active';
      if (priorActive && currentActive) unique.set(id, null);
      else if (currentActive) unique.set(id, { ...row });
    }
    const next = new Map<string, Observation>();
    const listings = new Map<WorkspaceRuntime, AutofixPrWatchesView>();
    const retained = new Set(rows.map((row) => generationKey(key(row), row)));
    for (const [id, row] of unique) {
      if (signal.aborted) return;
      if (!row?.sessionId.trim() || !row.workspaceId.trim() || !row.task)
        continue;
      const runtime = registry.getByWorkspaceId(row.workspaceId);
      if (!runtime || !trusted(registry, runtime)) continue;
      try {
        const listing =
          listings.get(runtime) ??
          (await scanReconciliationWatches(runtime.workspaceCwd));
        listings.set(runtime, listing);
        if (!listing.root || signal.aborted || !trusted(registry, runtime))
          continue;
        const w = listing.watches.find((candidate) => key(candidate) === id);
        if (!w || w.session !== row.sessionId || w.watch?.task !== row.task)
          continue;
        next.set(id, { row, runtime, root: listing.root, at: Date.now() });
        if (row.job === 'present') {
          const previous = retries.get(generationKey(id, row));
          if (previous) previous.next = 0;
        }
        if (
          !recovery ||
          row.authorized !== true ||
          row.ownerConfirmed !== true ||
          row.intent !== 'active' ||
          row.prState !== 'open' ||
          row.round !== 'idle' ||
          row.job !== 'missing' ||
          w.stopped ||
          w.ended ||
          w.fix ||
          !w.worktreeExists ||
          w.needsHuman.some((n) => n.sha === w.headSha)
        )
          continue;
        const isCurrent = () => {
          if (signal.aborted || !trusted(registry, runtime)) return false;
          const owner = registry.resolveLiveSessionOwner(row.sessionId);
          if (
            owner.kind !== 'not_found' &&
            !(owner.kind === 'found' && owner.runtime === runtime)
          )
            return false;
          const s = fleet.getSnapshot();
          return (
            !s.paused &&
            (
              fleet as { hasLiveRunner?: (prKey: string) => boolean }
            ).hasLiveRunner?.(id) !== true &&
            ![...s.running, ...s.queued].some((r) => r.prKey === id)
          );
        };
        const generation = generationKey(id, row);
        const prior = retries.get(generation);
        if (
          Date.now() < blockedUntil ||
          (prior && (prior.attempts >= 3 || Date.now() < prior.next)) ||
          !isCurrent()
        )
          continue;
        const attempts = (prior?.attempts ?? 0) + 1;
        const retry = {
          attempts,
          next: Date.now() + MINUTE * 2 ** (attempts - 1),
        };
        retries.set(generation, retry);
        const result = await recovery.ensureRegistered(
          { ...row },
          isCurrent,
          signal,
        );
        if (typeof result === 'object') {
          const ms = Number.isFinite(result.retryAfterMs)
            ? result.retryAfterMs
            : MINUTE;
          blockedUntil =
            Date.now() + Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms));
        } else {
          retry.next = Infinity;
          if (result === 'registered') row.job = 'present';
        }
      } catch {
        next.delete(id);
      }
    }
    for (const generation of retries.keys()) {
      if (!retained.has(generation)) retries.delete(generation);
    }
    observations = next;
  }

  let rescan = false;
  function runSweepLoop() {
    pending = (async () => {
      try {
        do {
          rescan = false;
          await sweep().catch(() => observations.clear());
        } while (rescan && !signal.aborted);
      } finally {
        pending = undefined;
      }
    })();
    return pending;
  }
  function reconcile() {
    if (signal.aborted) return Promise.resolve();
    pending ??= runSweepLoop();
    return pending;
  }
  function notifyChange() {
    if (signal.aborted) return Promise.resolve();
    if (pending) {
      rescan = true;
      return pending;
    }
    return runSweepLoop();
  }
  return {
    evidence,
    reconcile,
    notifyChange,
    start() {
      if (timer || signal.aborted) return;
      timer = setInterval(() => void reconcile(), MINUTE);
      timer.unref();
      void reconcile();
    },
    async stop() {
      controller.abort();
      clearInterval(timer);
      await pending;
    },
  };
}
