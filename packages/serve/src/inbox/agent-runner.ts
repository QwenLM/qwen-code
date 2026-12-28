/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { DaemonInbox } from './collector.js';
import type { InboxEvent } from './events.js';

const hour = 3600000;
const day = 24 * hour;
const time = z.int().nonnegative();
const journal = z.object({
  baseline: z.array(z.string()),
  initialized: z.array(z.string()).optional(),
  missing: z.array(z.string()).optional(),
  baselineFingerprints: z.record(z.string(), z.string()).optional(),
  seen: z.array(z.string()),
  seenFingerprints: z.record(z.string(), z.string()).optional(),
  recovering: z.array(z.string()).optional(),
  pending: z.array(
    z.object({
      id: z.string(),
      version: z.string(),
      workspaceId: z.string(),
      sessionId: z.string().optional(),
      kind: z.string(),
      summary: z.string(),
      occurredAt: time,
    }),
  ),
  calls: z.array(time),
  created: z.array(time),
});
type Journal = z.infer<typeof journal>;

export interface InboxAgentWork {
  workspaceId: string;
  key: string;
  revision: number;
  changedAt: number;
  phase: 'decide' | 'execute' | 'create' | 'running';
  attempts: number;
  /** Current evidence only, not superseded history. */
  requiredRefs: ReadonlyArray<Pick<InboxEvent, 'id' | 'version'>>;
}

export interface InboxRunnerOptions {
  file: string;
  inbox: Pick<DaemonInbox, 'current' | 'subscribe'> & {
    fingerprint?: (id: string) => string | undefined;
    refs?: () => ReadonlyArray<Pick<InboxEvent, 'id' | 'version'>>;
    closedIds?: () => readonly string[];
    resolvedPrAttention?: () => ReadonlyMap<string, string>;
    forgetResolvedPrAttention?: (ids: readonly string[]) => void;
    hasEventRow?: (id: string) => boolean;
    livePrAttention?: () => ReadonlyArray<{
      workspaceId: string;
      correlationKey: string;
      id: string;
      version?: string;
      headSha?: string;
    }>;
    restored?: boolean;
    durable?: () => boolean;
  };
  settings(): {
    revision: number;
    mode: 'off' | 'observe' | 'assist' | 'automatic';
    workspaceIds: readonly string[];
    limits: {
      maxConcurrentTasks: number;
      maxTasksPerWorkspace: number;
      maxConcurrentDecisions: number;
      maxModelCallsPerHour: number;
      maxNewSessionsPerDay: number;
      maxAttemptsPerCase: number;
    };
  };
  trusted(workspaceId: string): boolean;
  recoverRef?(
    from: { id: string; version: string },
    to: { id: string; version: string },
  ): void;
  /** Acknowledge only versions durably owned by S3, including duplicates. */
  accept(events: readonly InboxEvent[]): boolean | readonly InboxEvent[];
  available?(work: InboxAgentWork): boolean;
  work(): readonly InboxAgentWork[];
  decide(
    work: InboxAgentWork,
    settingsRevision: number,
    signal: AbortSignal,
  ): Promise<void>;
  execute(
    work: InboxAgentWork,
    settingsRevision: number,
    signal: AbortSignal,
    budgetCurrent: () => boolean,
  ): Promise<void>;
}

function load(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (
    !stat.isFile() ||
    (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))
  )
    throw new Error('Unsafe inbox journal');
  return journal.parse(JSON.parse(readFileSync(file, 'utf8')));
}

function ref(event: Pick<InboxEvent, 'id' | 'version'>) {
  return JSON.stringify([event.id, event.version]);
}
function parseRef(value: string): { id: string; version: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
    )
      return { id: parsed[0], version: parsed[1] };
  } catch {
    // Ignore malformed baseline refs.
  }
  return undefined;
}
function key(row: Pick<InboxAgentWork, 'workspaceId' | 'key'>) {
  return JSON.stringify([row.workspaceId, row.key]);
}

export function startInboxAgentRunner(options: InboxRunnerOptions) {
  const { file, inbox } = options;
  let state: Journal | undefined;
  let needsFlush = false;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let lastError: string | undefined;
  let queued = 0;
  let running = 0;
  const active = new Map<
    string,
    { row: InboxAgentWork; controller: AbortController; revision: number }
  >();
  const attempted = new Map<string, number>();
  const jobs = new Set<Promise<void>>();
  const baselineRecovered = new Set<string>();
  const seenRecovered = new Set<string>();

  function save(next: Journal) {
    const tmp = `${file}.${randomUUID()}`;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(tmp, JSON.stringify(next), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
    state = next;
  }

  function reconcile(
    allowed: (id: string) => boolean,
    workspaceIds: readonly string[],
  ) {
    const snapshot = inbox.current();
    if (snapshot.length >= 1000) lastError = 'Inbox coverage may be incomplete';
    const events = snapshot.filter(
      (event): event is InboxEvent & { workspaceId: string } =>
        !!event.workspaceId && allowed(event.workspaceId),
    );
    const initialized = new Set(state?.initialized);
    const added = workspaceIds.filter(
      (id) => allowed(id) && !initialized.has(id),
    );
    if (!state || added.length) {
      const baselineFingerprints = {
        ...(state?.baselineFingerprints ?? {}),
      };
      const addedEvents = events.filter((e) => added.includes(e.workspaceId));
      for (const event of addedEvents) {
        const fingerprint = inbox.fingerprint?.(event.id);
        if (fingerprint !== undefined)
          baselineFingerprints[event.id] = fingerprint;
      }
      state = {
        seen: [],
        pending: [],
        calls: [],
        created: [],
        ...state,
        initialized: [...initialized, ...new Set(added)],
        baseline: [...(state?.baseline ?? []), ...addedEvents.map(ref)],
        ...(Object.keys(baselineFingerprints).length > 0
          ? { baselineFingerprints }
          : {}),
      };
      needsFlush = true;
    }
    const closed = new Set(inbox.closedIds?.() ?? []);
    const recovering = new Set(state.recovering ?? []);
    let recoveringChanged = false;
    const unfiltered = inbox.refs?.() ?? events;
    const liveRefs = new Set(unfiltered.map(ref));
    const versionById = new Map(unfiltered.map((e) => [e.id, e.version]));
    const currentById = new Map(snapshot.map((e) => [e.id, e]));
    for (const raw of state.baseline) {
      const stored = parseRef(raw);
      if (!stored || closed.has(stored.id)) continue;
      const event = currentById.get(stored.id);
      if (event?.version === stored.version) continue;
      if (
        !baselineRecovered.has(stored.id) &&
        !recovering.has(stored.id) &&
        inbox.restored !== true
      ) {
        recovering.add(stored.id);
        recoveringChanged = true;
      }
    }
    for (const raw of state.seen) {
      const stored = parseRef(raw);
      if (!stored || closed.has(stored.id) || liveRefs.has(raw)) continue;
      if (
        !seenRecovered.has(stored.id) &&
        !recovering.has(stored.id) &&
        inbox.restored !== true
      ) {
        recovering.add(stored.id);
        recoveringChanged = true;
      }
    }
    if (recoveringChanged) {
      save({ ...state, recovering: [...recovering] });
      needsFlush = false;
    }
    const baseline = [...state.baseline];
    const baselineFingerprints = { ...state.baselineFingerprints };
    const detachedBaseline: string[] = [];
    let baselineChanged = false;
    for (let i = 0; i < baseline.length; i++) {
      const storedRef = baseline[i]!;
      const stored = parseRef(storedRef);
      if (!stored) continue;
      if (closed.has(stored.id)) {
        baseline.splice(i, 1);
        i--;
        delete baselineFingerprints[stored.id];
        baselineRecovered.delete(stored.id);
        if (recovering.delete(stored.id)) recoveringChanged = true;
        baselineChanged = true;
        continue;
      }
      const event = currentById.get(stored.id);
      if (!event) continue;
      const fingerprint = inbox.fingerprint?.(event.id);
      if (event.version === stored.version) {
        baselineRecovered.add(stored.id);
        if (recovering.delete(stored.id)) recoveringChanged = true;
        if (
          fingerprint !== undefined &&
          baselineFingerprints[stored.id] === undefined
        ) {
          baselineFingerprints[stored.id] = fingerprint;
          baselineChanged = true;
        }
        continue;
      }
      const storedFingerprint = baselineFingerprints[stored.id];
      const awaitingBaselineRecovery =
        !baselineRecovered.has(stored.id) &&
        (recovering.has(stored.id) || inbox.restored !== true);
      if (
        awaitingBaselineRecovery &&
        fingerprint !== undefined &&
        storedFingerprint !== undefined &&
        storedFingerprint === fingerprint
      ) {
        options.recoverRef?.(
          { id: stored.id, version: stored.version },
          { id: stored.id, version: event.version },
        );
        baseline[i] = ref(event);
        baselineRecovered.add(stored.id);
        if (recovering.delete(stored.id)) recoveringChanged = true;
        baselineChanged = true;
      } else if (
        fingerprint !== undefined &&
        storedFingerprint !== undefined &&
        storedFingerprint !== fingerprint
      ) {
        baseline.splice(i, 1);
        i--;
        delete baselineFingerprints[stored.id];
        baselineRecovered.delete(stored.id);
        if (recovering.delete(stored.id)) recoveringChanged = true;
        detachedBaseline.push(storedRef);
        baselineChanged = true;
      }
    }
    if (baselineChanged) {
      state = {
        ...state,
        baseline,
        baselineFingerprints,
        ...(detachedBaseline.length
          ? { seen: [...new Set([...state.seen, ...detachedBaseline])] }
          : {}),
      };
      needsFlush = true;
    }
    const seenFingerprints = { ...state.seenFingerprints };
    const seen = new Set<string>();
    const staleSeen: Array<{
      id: string;
      ref: string;
      fingerprint?: string;
    }> = [];
    let seenChanged = false;
    for (const raw of state.seen) {
      const stored = parseRef(raw);
      if (!stored) {
        seen.add(raw);
        continue;
      }
      if (closed.has(stored.id)) {
        delete seenFingerprints[stored.id];
        seenRecovered.add(stored.id);
        if (recovering.delete(stored.id)) recoveringChanged = true;
        seenChanged = true;
        continue;
      }
      if (liveRefs.has(raw)) {
        seen.add(raw);
        seenRecovered.add(stored.id);
        if (recovering.delete(stored.id)) recoveringChanged = true;
        const fingerprint = inbox.fingerprint?.(stored.id);
        if (
          fingerprint !== undefined &&
          seenFingerprints[stored.id] === undefined
        ) {
          seenFingerprints[stored.id] = fingerprint;
          seenChanged = true;
        }
        continue;
      }
      const liveVersion = versionById.get(stored.id);
      const oldFingerprint = seenFingerprints[stored.id];
      const fingerprint = inbox.fingerprint?.(stored.id);
      const awaitingRecovery =
        !seenRecovered.has(stored.id) &&
        (recovering.has(stored.id) || inbox.restored !== true);
      if (liveVersion === undefined) {
        if (awaitingRecovery) {
          seen.add(raw);
          if (!recovering.has(stored.id)) {
            recovering.add(stored.id);
            recoveringChanged = true;
          }
          continue;
        }
        staleSeen.push({
          id: stored.id,
          ref: raw,
          ...(oldFingerprint !== undefined
            ? { fingerprint: oldFingerprint }
            : {}),
        });
        delete seenFingerprints[stored.id];
        if (recovering.delete(stored.id)) recoveringChanged = true;
        seenRecovered.delete(stored.id);
        seenChanged = true;
        continue;
      }
      const storedFingerprint = seenFingerprints[stored.id];
      if (
        awaitingRecovery &&
        fingerprint !== undefined &&
        storedFingerprint !== undefined &&
        storedFingerprint === fingerprint
      ) {
        options.recoverRef?.(
          { id: stored.id, version: stored.version },
          { id: stored.id, version: liveVersion },
        );
        seen.add(ref({ id: stored.id, version: liveVersion }));
        if (recovering.delete(stored.id)) recoveringChanged = true;
        seenRecovered.add(stored.id);
      } else {
        staleSeen.push({
          id: stored.id,
          ref: raw,
          ...(oldFingerprint !== undefined
            ? { fingerprint: oldFingerprint }
            : {}),
        });
        delete seenFingerprints[stored.id];
        if (recovering.delete(stored.id)) recoveringChanged = true;
        seenRecovered.delete(stored.id);
      }
      seenChanged = true;
    }
    const retainedRecoveryIds = new Set<string>();
    for (const raw of [...baseline, ...seen]) {
      const parsed = parseRef(raw);
      if (parsed) retainedRecoveryIds.add(parsed.id);
    }
    for (const id of [...recovering]) {
      if (!retainedRecoveryIds.has(id)) {
        recovering.delete(id);
        recoveringChanged = true;
      }
    }
    if (seenChanged || recoveringChanged) {
      state = {
        ...state,
        seen: [...seen],
        seenFingerprints,
        recovering: [...recovering],
      };
      needsFlush = true;
    }
    const current = new Map(events.map((e) => [ref(e), e.workspaceId]));
    const known = new Set([
      ...state.baseline,
      ...state.seen,
      ...state.pending.map(ref),
      ...(state.missing ?? []),
    ]);
    const pending = [...state.pending];
    for (const event of events.slice().reverse()) {
      if (known.has(ref(event))) continue;
      pending.push({ ...event });
      known.add(ref(event));
    }
    if (pending.length !== state.pending.length) {
      state = { ...state, pending };
      needsFlush = true;
    }
    const pendingPrIds = new Set(
      pending.filter((e) => e.kind.startsWith('pr_')).map((e) => e.id),
    );
    const retainedStale = staleSeen.filter((entry) =>
      pendingPrIds.has(entry.id),
    );
    if (retainedStale.length) {
      const retainedFingerprints: Record<string, string> = {};
      for (const entry of retainedStale) {
        if (entry.fingerprint !== undefined)
          retainedFingerprints[entry.id] = entry.fingerprint;
      }
      state = {
        ...state,
        seen: [...new Set([...state.seen, ...retainedStale.map((e) => e.ref)])],
        seenFingerprints: {
          ...state.seenFingerprints,
          ...retainedFingerprints,
        },
      };
      needsFlush = true;
    }
    if (needsFlush) {
      save(state);
      needsFlush = false;
    }
    const batch = pending.filter((e) => allowed(e.workspaceId));
    if (batch.length) {
      const result = options.accept(batch);
      if (result === false) throw new Error('Admission unavailable');
      const accepted = new Set((result === true ? batch : result).map(ref));
      const stale = new Set([
        ...state.baseline,
        ...state.seen,
        ...(state.missing ?? []),
      ]);
      const ids = new Set(
        events.filter((e) => !stale.has(ref(e))).map((e) => e.id),
      );
      const staleIds = new Set(
        events.filter((e) => stale.has(ref(e))).map((e) => e.id),
      );
      const superseded = new Set(
        batch
          .filter(
            (e) =>
              e.kind.startsWith('pr_') && !current.has(ref(e)) && ids.has(e.id),
          )
          .map(ref),
      );
      if (
        batch.some(
          (e) =>
            e.kind.startsWith('pr_') &&
            !current.has(ref(e)) &&
            !superseded.has(ref(e)) &&
            !accepted.has(ref(e)) &&
            !staleIds.has(e.id),
        )
      )
        lastError = 'Inbox evidence no longer visible';
      const acceptedEvents = result === true ? batch : result;
      const remaining = pending.filter(
        (e) => !accepted.has(ref(e)) && !superseded.has(ref(e)),
      );
      const retrying = new Set(
        remaining.filter((e) => e.kind.startsWith('pr_')).map((e) => e.id),
      );
      const nextSeenFingerprints = { ...state.seenFingerprints };
      for (const event of acceptedEvents) {
        const fingerprint = inbox.fingerprint?.(event.id);
        if (fingerprint !== undefined)
          nextSeenFingerprints[event.id] = fingerprint;
      }
      const acceptedIds = new Set(acceptedEvents.map((event) => event.id));
      const nextSeen = new Set<string>();
      const nextRecovering = new Set<string>();
      for (const raw of state.baseline) {
        const parsed = parseRef(raw);
        if (
          parsed &&
          recovering.has(parsed.id) &&
          !baselineRecovered.has(parsed.id) &&
          !acceptedIds.has(parsed.id)
        )
          nextRecovering.add(parsed.id);
      }
      for (const entry of state.seen) {
        if (liveRefs.has(entry)) {
          nextSeen.add(entry);
          continue;
        }
        const parsed = parseRef(entry);
        if (parsed === undefined) continue;
        const awaitingRecovery =
          !seenRecovered.has(parsed.id) &&
          (recovering.has(parsed.id) || inbox.restored !== true);
        if (
          retrying.has(parsed.id) ||
          (!versionById.has(parsed.id) && awaitingRecovery)
        ) {
          nextSeen.add(entry);
          if (
            recovering.has(parsed.id) &&
            !seenRecovered.has(parsed.id) &&
            !versionById.has(parsed.id)
          )
            nextRecovering.add(parsed.id);
        }
      }
      for (const entry of accepted) {
        nextSeen.add(entry);
        const parsed = parseRef(entry);
        if (parsed) nextRecovering.delete(parsed.id);
      }
      state = {
        ...state,
        ...(superseded.size
          ? {
              missing: [...(state.missing ?? []), ...superseded].slice(-100),
            }
          : {}),
        seen: [...nextSeen],
        seenFingerprints: nextSeenFingerprints,
        recovering: [...nextRecovering],
        pending: remaining,
      };
      needsFlush = true;
    }
    return current;
  }

  function launch(row: InboxAgentWork, revision: number) {
    const id = key(row);
    const controller = new AbortController();
    active.set(id, { row, controller, revision });
    attempted.set(id, row.revision);
    async function run() {
      try {
        if (row.phase === 'decide')
          await options.decide(row, revision, controller.signal);
        else {
          await options.execute(row, revision, controller.signal, () => {
            if (
              stopped ||
              controller.signal.aborted ||
              active.get(id)?.controller !== controller ||
              !state
            )
              return false;
            const current = options.settings();
            const { limits } = current;
            const events = inbox.current();
            const tasks = new Map(
              options
                .work()
                .filter((r) => r.phase === 'running')
                .map((r) => [key(r), r.workspaceId]),
            );
            for (const [task, item] of active)
              if (item.row.phase !== 'decide')
                tasks.set(task, item.row.workspaceId);
            return (
              current.revision === revision &&
              row.requiredRefs.every((r) =>
                events.some(
                  (e) =>
                    e.workspaceId === row.workspaceId &&
                    e.id === r.id &&
                    e.version === r.version,
                ),
              ) &&
              current.mode !== 'observe' &&
              current.mode !== 'off' &&
              current.workspaceIds.includes(row.workspaceId) &&
              options.trusted(row.workspaceId) &&
              row.attempts < limits.maxAttemptsPerCase &&
              tasks.size <= limits.maxConcurrentTasks &&
              [...tasks.values()].filter((ws) => ws === row.workspaceId)
                .length <= limits.maxTasksPerWorkspace &&
              (row.phase !== 'create' ||
                state.created.filter((t) => t > Date.now() - day).length <=
                  limits.maxNewSessionsPerDay)
            );
          });
        }
      } catch {
        if (!controller.signal.aborted) lastError = 'Inbox work failed';
      } finally {
        active.delete(id);
        if (controller.signal.aborted) attempted.delete(id);
        queueMicrotask(refresh);
      }
    }
    const job = run();
    jobs.add(job);
    void job.then(() => jobs.delete(job));
  }

  let refreshing = false;
  let dirty = false;
  function refresh() {
    if (stopped) return;
    if (refreshing) {
      dirty = true;
      return;
    }
    refreshing = true;
    dirty = false;
    clearTimeout(timer);
    let wake = Infinity;
    try {
      const { revision, mode, workspaceIds, limits } = options.settings();
      const allowed = (id: string) =>
        workspaceIds.includes(id) && options.trusted(id);
      state ??= load(file);
      const current =
        mode !== 'off' && inbox.durable?.() !== false
          ? reconcile(allowed, workspaceIds)
          : undefined;
      const covered = (row: InboxAgentWork) =>
        row.requiredRefs.length > 0 &&
        row.requiredRefs.every((e) => current?.get(ref(e)) === row.workspaceId);
      const rows = mode === 'off' ? [] : options.work();
      const byKey = new Map(rows.map((row) => [key(row), row]));
      for (const [id, item] of active) {
        if (
          mode === 'off' ||
          revision !== item.revision ||
          !allowed(item.row.workspaceId) ||
          !covered(item.row) ||
          byKey.get(id)?.revision !== item.row.revision
        )
          item.controller.abort();
      }
      for (const id of attempted.keys())
        if (!byKey.has(id)) attempted.delete(id);
      const tasks = new Map(
        rows
          .filter((r) => r.phase === 'running')
          .map((r) => [key(r), r.workspaceId]),
      );
      let decisions = 0;
      for (const [id, { row }] of active) {
        if (row.phase === 'decide') decisions++;
        else tasks.set(id, row.workspaceId);
      }
      queued = state?.pending.filter((e) => allowed(e.workspaceId)).length ?? 0;
      const now = Date.now();
      const calls = (state?.calls ?? []).filter((t) => t > now - hour);
      const created = (state?.created ?? []).filter((t) => t > now - day);
      const launches: Array<{ row: InboxAgentWork; revision: number }> = [];
      const launching = new Set<string>();
      let budgetChanged = false;
      for (const row of rows) {
        if (dirty || stopped) break;
        const id = key(row);
        if (
          !allowed(row.workspaceId) ||
          row.phase === 'running' ||
          attempted.get(id) === row.revision
        )
          continue;
        queued++;
        if (!state || mode === 'off' || active.has(id) || launching.has(id))
          continue;
        if (!covered(row)) {
          lastError = 'Inbox evidence no longer visible';
          continue;
        }
        if (options.available?.(row) === false) continue;
        if (row.phase === 'decide') {
          if (decisions >= limits.maxConcurrentDecisions) continue;
          if (row.changedAt + 5000 > now) {
            wake = Math.min(wake, row.changedAt + 5000);
            continue;
          }
          if (calls.length >= limits.maxModelCallsPerHour) {
            wake = Math.min(wake, ...calls.map((t) => t + hour));
            continue;
          }
          calls.push(now);
          budgetChanged = true;
          decisions++;
        } else {
          if (
            mode === 'observe' ||
            row.attempts >= limits.maxAttemptsPerCase ||
            tasks.size >= limits.maxConcurrentTasks ||
            [...tasks.values()].filter((ws) => ws === row.workspaceId).length >=
              limits.maxTasksPerWorkspace
          )
            continue;
          if (row.phase === 'create') {
            if (created.length >= limits.maxNewSessionsPerDay) {
              wake = Math.min(wake, ...created.map((t) => t + day));
              continue;
            }
            created.push(now);
            budgetChanged = true;
          }
          tasks.set(id, row.workspaceId);
        }
        queued--;
        launching.add(id);
        launches.push({ row: { ...row }, revision });
      }
      if (state && (needsFlush || budgetChanged)) {
        save({ ...state, calls: [...calls], created: [...created] });
        needsFlush = false;
      }
      for (const item of launches) launch(item.row, item.revision);
      if (lastError === 'Inbox reconciliation failed') lastError = undefined;
      running = tasks.size + decisions;
    } catch {
      lastError = 'Inbox reconciliation failed';
      for (const item of active.values()) item.controller.abort();
      wake = Date.now() + 5000;
    }
    refreshing = false;
    if (stopped) return;
    if (dirty) return queueMicrotask(refresh);
    if (Number.isFinite(wake))
      timer = setTimeout(refresh, Math.max(1, wake - Date.now())).unref();
  }
  const unsubscribe = inbox.subscribe(refresh);
  refresh();
  return {
    refresh,
    active: (id: string, workspaceId: string) =>
      active.has(key({ workspaceId, key: id })),
    status() {
      const now = Date.now();
      return {
        mode: options.settings().mode,
        queued,
        running,
        callsLastHour: state?.calls.filter((t) => t > now - hour).length ?? 0,
        createdLastDay: state?.created.filter((t) => t > now - day).length ?? 0,
        ...(lastError ? { lastError } : {}),
      };
    },
    async stop() {
      stopped = true;
      unsubscribe();
      clearTimeout(timer);
      for (const item of active.values()) item.controller.abort();
      await Promise.all(jobs);
    },
  };
}
