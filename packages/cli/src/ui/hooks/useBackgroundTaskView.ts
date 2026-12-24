/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * useBackgroundTaskView — subscribes to the three background-task
 * registries (background subagents, managed shells, and event monitors)
 * AND to `MemoryManager` for dream consolidation tasks, merging them
 * into a single ordered snapshot of `DialogEntry`s. Each registry fires
 * `statusChange` on register too, so a single subscription per registry
 * is enough to keep the snapshot fresh for new + transitioning entries.
 * The `MemoryManager.subscribe({ taskType: 'dream' })` filter routes
 * dream-task transitions to the same refresh path while skipping the
 * per-UserQuery extract notifies that have no dialog surface.
 *
 * Surfaces that only care about live work (the footer pill, the
 * composer's Down-arrow route) filter for active states themselves.
 *
 * Intentionally ignores activity updates (appendActivity). Tool-call
 * traffic from a running background agent would otherwise churn the
 * Footer pill and the AppContainer every few hundred ms. The detail
 * dialog subscribes to the activity callback directly when it needs
 * live Progress updates.
 */

import type { VideoTaskSnapshot } from '@qwen-code/qwen-code-core/services/video-task-manager.js';
import { useState, useEffect } from 'react';
import type {
  AgentTask,
  Config,
  MemoryTaskRecord,
  MonitorTask,
  ShellTask,
  TaskState,
  WorkflowTask,
} from '@qwen-code/qwen-code-core';
import { reorderChildrenUnderParents } from '../components/background-view/agent-forest.js';

// Cap per kind for terminal dreams and videos surfaced via the dialog.
// `MemoryManager.tasks` has no eviction; without this cap the list
// grows unboundedly with completed dreams over the project's lifetime.
// 3 is small enough to stay glanceable yet keeps the most recent
// outcomes visible across rapid succession (e.g. the user opening the
// dialog right after two dreams completed).
const MAX_RETAINED_TERMINAL_RESULTS = 3;

/**
 * @deprecated Use {@link AgentTask} from `@qwen-code/qwen-code-core`
 * directly. Kept as a one-release alias while UI consumers migrate.
 */
export type AgentDialogEntry = AgentTask;

/**
 * Dream-task adapter. MemoryManager owns its own task records
 * (MemoryTaskRecord) and intentionally lives outside the registry trio;
 * this view-model wraps the subset of fields the dialog needs and
 * narrows status to the four values that ever appear in the dialog
 * (skipped/pending records are filtered out at the source).
 */
export type DreamDialogEntry = {
  kind: 'dream';
  /** MemoryTaskRecord.id — used as React key + lookup. */
  dreamId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startTime: number;
  /**
   * Wall-clock instant the record's `status` last changed. For
   * `completed` / `failed` this is when the dream actually finished;
   * for `cancelled` this is the moment `cancelTask` ran (NOT when
   * the fork agent finishes unwinding — that can lag by seconds for
   * agents mid-tool-call). The dialog renders elapsed from this
   * value, so a freshly-cancelled record snaps to "Stopped · Ns"
   * even while the underlying fork is still releasing the lock.
   */
  endTime?: number;
  progressText?: string;
  error?: string;
  /** Number of sessions the dream is reviewing — populated on schedule. */
  sessionCount?: number;
  /** Memory topic files written — populated on completion. */
  touchedTopics?: readonly string[];
  /**
   * Best-effort warnings populated by `runDream` when post-fork
   * housekeeping fails (gating-metadata write or consolidation-lock
   * release). The dream itself completed successfully — these are
   * informational so the user can explain why subsequent dreams may
   * be silently skipped as `'locked'` or why the scheduler gate
   * isn't seeing the most recent dream's timestamp.
   */
  lockReleaseError?: string;
  metadataWriteError?: string;
};

/**
 * A unified view-model entry the dialog/pill/context render against.
 * Discriminated by `kind`; per-kind fields are inlined verbatim so
 * renderer code can stay mechanical (`entry.kind === 'agent'` /
 * `'shell'` / `'monitor'` / `'dream'` guard, then access fields directly).
 *
 * The `agent`/`shell`/`monitor` arms are the core `TaskState` union
 * member — `kind` lives on the core entry, so the merge step here no
 * longer tags it. `dream` remains adapted from `MemoryManager` and is
 * unioned in here while the dream task placement is decided in PR 2.
 */
export type DialogEntry =
  | TaskState
  | DreamDialogEntry
  | (VideoTaskSnapshot & {
      kind: 'video';
      status: 'completed' | 'running' | 'paused' | 'failed';
      startTime: number;
      endTime?: number;
    });

export interface UseBackgroundTaskViewResult {
  entries: readonly DialogEntry[];
}

/**
 * Two-bucket roster ordering so "new OR running tasks should appear at the
 * top" (the literal phrasing of the issue this view-model serves). A pure
 * startTime DESC sort surfaces the newest LAUNCH but lets an older
 * long-running / paused entry fall below a batch of newer terminal entries
 * — the user opens the dialog wanting to check the running work, and finds
 * it buried under noise.
 *
 *   bucket 1 — active (running + pausing + paused), sorted by startTime DESC so the
 *              most recent launch sits at the very top.
 *   bucket 2 — terminal (completed / failed / cancelled), sorted by
 *              endTime DESC so the most recently FINISHED entry is the
 *              first terminal row (matches "what changed while I wasn't
 *              looking" intuition; startTime would put a long-running task
 *              that just settled below an old quick task that finished
 *              hours ago).
 *
 * Shared by the dialog snapshot and the detail view's Sub-agents roster so
 * a capped child list can't hide a running child behind older completed
 * siblings.
 */
export function compareActiveThenTerminal(
  a: { status: string; startTime: number; endTime?: number },
  b: { status: string; startTime: number; endTime?: number },
): number {
  const aActive =
    a.status === 'running' || a.status === 'pausing' || a.status === 'paused';
  const bActive =
    b.status === 'running' || b.status === 'pausing' || b.status === 'paused';
  if (aActive !== bActive) return aActive ? -1 : 1;
  if (aActive) return b.startTime - a.startTime;
  // Terminal bucket: fall back to startTime when an entry has no endTime
  // (defensive — the registries stamp endTime on every running → terminal
  // transition, so this only matters for synthetic / partially-restored
  // entries).
  return (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime);
}

/** Stable id of an entry regardless of kind — used as React key + lookup. */
export function entryId(entry: DialogEntry): string {
  switch (entry.kind) {
    case 'agent':
      return entry.agentId;
    case 'shell':
      return entry.shellId;
    case 'monitor':
      return entry.monitorId;
    case 'workflow':
      return entry.runId;
    case 'video':
      return entry.taskId;
    case 'dream':
      return entry.dreamId;
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `entryId: unknown DialogEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

export function useBackgroundTaskView(
  config: Config | null,
): UseBackgroundTaskViewResult {
  const [entries, setEntries] = useState<DialogEntry[]>([]);

  useEffect(() => {
    if (!config) return;
    const agentRegistry = config.getBackgroundTaskRegistry();
    const shellRegistry = config.getBackgroundShellRegistry();
    const monitorRegistry = config.getMonitorRegistry();
    const workflowRegistry = config.getWorkflowRunRegistry();
    const memoryManager = config.getMemoryManager();
    const projectRoot = config.getProjectRoot();
    // Dream snapshot signature, kept as a defense-in-depth dedup for
    // the dream-filtered memory listener below. The taskType filter
    // already skips the listener entirely on extract notifies; this
    // signature additionally absorbs the rare case where dream
    // metadata is updated without an observable dialog change.
    let lastDreamSig = '';

    // Declared before `refresh` so the function ordering can't trip
    // the temporal-dead-zone if a future refactor adds a synchronous
    // call to refresh between the two `const` bindings.
    const computeDreamSig = (dreams: readonly MemoryTaskRecord[]): string =>
      dreams.map((t) => `${t.id}:${t.status}:${t.updatedAt}`).join('|');
    const listVisibleDreams = (): MemoryTaskRecord[] =>
      memoryManager
        .listTasksByType('dream')
        .filter(
          (task) =>
            task.projectRoot === projectRoot ||
            task.metadata?.['scope'] === 'user',
        );

    // refresh accepts a pre-fetched dream snapshot so the memory
    // listener can reuse the same array it computed for its dedup
    // check — avoids a second listTasksByType call AND eliminates the
    // race window where the listener's gate sig and the entries it
    // builds would otherwise come from two separate snapshots.
    const refresh = (dreamSnapshot?: readonly MemoryTaskRecord[]) => {
      const agentEntries: AgentTask[] = [...agentRegistry.getAll()];
      const shellEntries: ShellTask[] = [...shellRegistry.getAll()];
      const monitorEntries: MonitorTask[] = [...monitorRegistry.getAll()];
      const workflowEntries: WorkflowTask[] = [...workflowRegistry.list()];
      // Dream entries: only surface tasks that actually fired.
      // `pending` is a sub-second transition state and `skipped`
      // records arise from the rare race where the schedule-time
      // lock check passed but `acquireDreamLock` then hit EEXIST in
      // runDream — these never reflect user-visible work, so filter
      // them out. (Most gate misses don't create a record at all;
      // scheduleDream returns `{status: 'skipped'}` early without
      // touching the task map.) Extract tasks also intentionally
      // stay out of this view — they fire on every UserQuery and
      // their completion is already covered by the `memory_saved`
      // toast in useLlmStream.
      //
      // Cap retained terminal entries — MemoryManager.tasks Map has no
      // eviction path, so completed/failed dreams accumulate forever
      // (every fired dream over the project's lifetime). Without this
      // cap the dialog would grow unbounded; with it the user sees all
      // running dreams plus the most recent few terminal results
      // (mirrors MonitorRegistry.MAX_RETAINED_TERMINAL_MONITORS).
      const allDreams = dreamSnapshot ?? listVisibleDreams();
      const runningDreams = allDreams.filter((t) => t.status === 'running');
      const terminalDreams = allDreams
        .filter(
          (t) =>
            t.status === 'completed' ||
            t.status === 'failed' ||
            t.status === 'cancelled',
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, MAX_RETAINED_TERMINAL_RESULTS);
      const dreamEntries: DialogEntry[] = [
        ...runningDreams,
        ...terminalDreams,
      ].map((t) => {
        const sessionCount = t.metadata?.['sessionCount'];
        const touchedTopics = t.metadata?.['touchedTopics'];
        const lockReleaseError = t.metadata?.['lockReleaseError'];
        const metadataWriteError = t.metadata?.['metadataWriteError'];
        return {
          kind: 'dream' as const,
          dreamId: t.id,
          status: t.status as 'running' | 'completed' | 'failed' | 'cancelled',
          startTime: Date.parse(t.createdAt),
          endTime: t.status === 'running' ? undefined : Date.parse(t.updatedAt),
          progressText: t.progressText,
          error: t.error,
          sessionCount:
            typeof sessionCount === 'number' ? sessionCount : undefined,
          touchedTopics: Array.isArray(touchedTopics)
            ? (touchedTopics.filter((s) => typeof s === 'string') as string[])
            : undefined,
          lockReleaseError:
            typeof lockReleaseError === 'string' ? lockReleaseError : undefined,
          metadataWriteError:
            typeof metadataWriteError === 'string'
              ? metadataWriteError
              : undefined,
        };
      });
      // Two-bucket merge — see compareActiveThenTerminal for the full
      // rationale. Entries falling out the bottom of the terminal bucket
      // are eventually pruned by each registry's terminal-entry cap (see
      // `MAX_RETAINED_TERMINAL_AGENTS` / `MAX_RETAINED_TERMINAL_SHELLS`
      // / `MAX_RETAINED_TERMINAL_MONITORS`).
      let terminalVideos = 0;
      const videoEntries: DialogEntry[] = (
        config.getVideoTaskManager?.().list() ?? []
      )
        .sort((a, b) => b.createdAt - a.createdAt)
        .filter(
          (task) =>
            task.active ||
            task.canRetry ||
            task.phase === 'paused' ||
            task.phase === 'submission_unknown' ||
            ++terminalVideos <= MAX_RETAINED_TERMINAL_RESULTS,
        )
        .map((task) => ({
          ...task,
          kind: 'video',
          startTime: task.createdAt,
          status:
            task.phase === 'completed' || task.phase === 'partial'
              ? 'completed'
              : task.active
                ? 'running'
                : task.phase === 'paused' || task.phase === 'submission_unknown'
                  ? 'paused'
                  : 'failed',
        }));
      const merged = [
        ...agentEntries,
        ...shellEntries,
        ...monitorEntries,
        ...workflowEntries,
        ...videoEntries,
        ...dreamEntries,
      ].sort(compareActiveThenTerminal);
      // Cache the dream signature derived from the freshly-built
      // entries — the memory listener uses this to skip redundant
      // setEntries calls when an extract notify fires (extract has no
      // dialog surface, so the merged result is identical). Computed
      // from the same `allDreams` snapshot used to build dreamEntries
      // so the gate value can never desync from what's on screen.
      lastDreamSig = computeDreamSig(allDreams);
      // Nested sub-agents: group each agent under its parent (depth-first)
      // while non-agent entries and root agents keep the bucket positions
      // assigned above. A tree can legitimately span the two buckets (a
      // running parent with a just-completed child), so grouping must be a
      // post-pass on the sorted list rather than part of the comparator.
      setEntries(reorderChildrenUnderParents(merged));
    };

    // Wrap registry callbacks in a thunk so React's setStatusChange
    // signature (no-arg) doesn't accidentally pass an entry into
    // refresh's `dreamSnapshot` parameter.
    const refreshFromRegistry = () => refresh();

    refresh();

    agentRegistry.setStatusChangeCallback(refreshFromRegistry);
    shellRegistry.setStatusChangeCallback(refreshFromRegistry);
    monitorRegistry.setStatusChangeCallback(refreshFromRegistry);
    workflowRegistry.setStatusChangeCallback(refreshFromRegistry);

    // Permission bubbling: a background agent parking (or resolving) a tool
    // call for approval mutates `pendingApprovals` without a status change,
    // so subscribe here too. This keeps the footer pill's "needs approval"
    // hint and the dialog roster fresh. Unlike activity updates (ignored on
    // purpose to avoid per-tool-call churn), approval changes are rare and
    // user-actionable, so refreshing the snapshot on them is worthwhile.
    agentRegistry.setApprovalChangeCallback(refreshFromRegistry);
    workflowRegistry.setApprovalChangeCallback(refreshFromRegistry);

    // The change callback above only repaints the "needs approval" badge; it
    // cannot answer a request, and the registry now fails closed without a
    // real responder. Register the TUI's snapshot refresh as the host
    // channel: it makes the parked approval part of `entries`, which the
    // background-tasks dialog renders and settles through
    // `resolvePendingApproval`.
    workflowRegistry.setApprovalRequestCallback(refreshFromRegistry);

    // Memory listener fires only on dream-task transitions —
    // `subscribe({ taskType: 'dream' })` skips the per-extract notify
    // entirely so we don't pay the per-UserQuery O(n) signature cost
    // for transitions we have no surface for. The dream-content
    // signature dedup remains as a second-line guard against the rare
    // case where dream metadata is updated without observable changes
    // to the dialog (e.g. a future progressText-only patch on the
    // same status). The fetched snapshot is forwarded to refresh so
    // both the gate and the rendered dreamEntries come from one read.
    const memoryListener = () => {
      const dreams = listVisibleDreams();
      const sig = computeDreamSig(dreams);
      if (sig === lastDreamSig) return;
      refresh(dreams);
    };
    const unsubscribeVideo = config
      .getVideoTaskManager?.()
      .subscribe(refreshFromRegistry);
    const unsubscribeMemory = memoryManager.subscribe(memoryListener, {
      taskType: 'dream',
    });

    return () => {
      unsubscribeVideo?.();
      agentRegistry.setStatusChangeCallback(undefined);
      shellRegistry.setStatusChangeCallback(undefined);
      monitorRegistry.setStatusChangeCallback(undefined);
      workflowRegistry.setStatusChangeCallback(undefined);
      agentRegistry.setApprovalChangeCallback(undefined);
      workflowRegistry.setApprovalChangeCallback(undefined);
      workflowRegistry.setApprovalRequestCallback(undefined);
      unsubscribeMemory();
    };
  }, [config]);

  return { entries };
}
