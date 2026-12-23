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
  baselineFingerprints: z.record(z.string(), z.string()).optional(),
  seen: z.array(z.string()),
  seenFingerprints: z.record(z.string(), z.string()).optional(),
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
  /** True only after S3 durably owns every version, including duplicates. */
  accept(events: readonly InboxEvent[]): boolean;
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
function key(row: InboxAgentWork) {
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

  function reconcile(allowed: (id: string) => boolean) {
    const events = inbox.current();
    if (events.length >= 1000) lastError = 'Inbox coverage may be incomplete';
    if (!state) {
      const baselineFingerprints: Record<string, string> = {};
      for (const event of events) {
        const fingerprint = inbox.fingerprint?.(event.id);
        if (fingerprint !== undefined)
          baselineFingerprints[event.id] = fingerprint;
      }
      state = {
        baseline: events.map(ref),
        ...(Object.keys(baselineFingerprints).length > 0
          ? { baselineFingerprints }
          : {}),
        seen: [],
        pending: [],
        calls: [],
        created: [],
      };
      needsFlush = true;
    }
    const currentById = new Map(events.map((e) => [e.id, e]));
    const baseline = [...state.baseline];
    const baselineFingerprints = { ...state.baselineFingerprints };
    let baselineChanged = false;
    for (let i = 0; i < baseline.length; i++) {
      const stored = parseRef(baseline[i]!);
      if (!stored) continue;
      const event = currentById.get(stored.id);
      if (!event) continue;
      const fingerprint = inbox.fingerprint?.(event.id);
      if (event.version === stored.version) {
        baselineRecovered.add(stored.id);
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
      if (
        inbox.restored !== true &&
        !baselineRecovered.has(stored.id) &&
        fingerprint !== undefined &&
        storedFingerprint !== undefined &&
        storedFingerprint === fingerprint
      ) {
        baseline[i] = ref(event);
        baselineRecovered.add(stored.id);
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
        baselineChanged = true;
      }
    }
    if (baselineChanged) {
      state = { ...state, baseline, baselineFingerprints };
      needsFlush = true;
    }
    const unfiltered = inbox.refs?.() ?? events;
    const liveRefs = new Set(unfiltered.map(ref));
    const versionById = new Map(unfiltered.map((e) => [e.id, e.version]));
    const seenFingerprints = { ...state.seenFingerprints };
    const seen = new Set<string>();
    let seenChanged = false;
    for (const raw of state.seen) {
      const stored = parseRef(raw);
      if (!stored) {
        seen.add(raw);
        continue;
      }
      if (liveRefs.has(raw)) {
        seen.add(raw);
        seenRecovered.add(stored.id);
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
      if (liveVersion === undefined) {
        delete seenFingerprints[stored.id];
        seenRecovered.delete(stored.id);
        seenChanged = true;
        continue;
      }
      const fingerprint = inbox.fingerprint?.(stored.id);
      const storedFingerprint = seenFingerprints[stored.id];
      if (
        inbox.restored !== true &&
        !seenRecovered.has(stored.id) &&
        fingerprint !== undefined &&
        storedFingerprint !== undefined &&
        storedFingerprint === fingerprint
      ) {
        seen.add(ref({ id: stored.id, version: liveVersion }));
        seenRecovered.add(stored.id);
      } else {
        delete seenFingerprints[stored.id];
        seenRecovered.delete(stored.id);
      }
      seenChanged = true;
    }
    if (seenChanged) {
      state = { ...state, seen: [...seen], seenFingerprints };
      needsFlush = true;
    }
    const current = new Map(events.map((e) => [ref(e), e.workspaceId]));
    const known = new Set([
      ...state.baseline,
      ...state.seen,
      ...state.pending.map(ref),
    ]);
    const pending = [...state.pending];
    for (const event of events.slice().reverse()) {
      if (
        !event.workspaceId ||
        !allowed(event.workspaceId) ||
        known.has(ref(event))
      )
        continue;
      pending.push({ ...event, workspaceId: event.workspaceId });
      known.add(ref(event));
    }
    if (pending.length !== state.pending.length) {
      state = { ...state, pending };
      needsFlush = true;
    }
    if (needsFlush) {
      save(state);
      needsFlush = false;
    }
    const batch = pending.filter((e) => allowed(e.workspaceId));
    if (batch.length) {
      if (options.accept(batch) !== true)
        throw new Error('Admission unavailable');
      const accepted = new Set(batch.map(ref));
      if (batch.some((e) => !current.has(ref(e))))
        lastError = 'Inbox evidence no longer visible';
      const nextSeenFingerprints = { ...state.seenFingerprints };
      for (const event of batch) {
        const fingerprint = inbox.fingerprint?.(event.id);
        if (fingerprint !== undefined)
          nextSeenFingerprints[event.id] = fingerprint;
      }
      state = {
        ...state,
        seen: [
          ...new Set([
            ...state.seen.filter((entry) => liveRefs.has(entry)),
            ...accepted,
          ]),
        ],
        seenFingerprints: nextSeenFingerprints,
        pending: pending.filter((e) => !accepted.has(ref(e))),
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
    void run();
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
          ? reconcile(allowed)
          : undefined;
      const covered = (row: InboxAgentWork) =>
        row.requiredRefs.length > 0 &&
        row.requiredRefs.every((e) => current?.get(ref(e)) === row.workspaceId);
      const rows = options.work();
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
      queued = 0;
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
    stop() {
      stopped = true;
      unsubscribe();
      clearTimeout(timer);
      for (const item of active.values()) item.controller.abort();
    },
  };
}
