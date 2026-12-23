import type {
  DaemonEvent,
  DaemonTranscriptToolPhaseBreakdown,
} from '@qwen-code/sdk/daemon';
import type {
  ManagedAgentProvider,
  ManagedAgentRequestOptions,
  ManagedAgentSessionEvent,
} from './managed-agent-provider';
import type { ManagedToolDetailsTarget } from './managed-tool-details';
import {
  planManagedSubagentRequestTimingInsertions,
  readManagedTrajectoryStats,
} from './managed-trajectory-stats';

export const MAX_SUBAGENT_CHILDREN_PER_PAGE = 12;
export const SUBAGENT_FETCH_CONCURRENCY = 4;
export const AGENT_TRACE_PAGE_BUDGET = 2;
export const AGENT_TRACE_PAGE_LIMIT = 50;
export const TASK_LOOKUP_BUDGET = 12;
export const SUBAGENT_TRANSCRIPT_LIMIT = 100;
export const SUBAGENT_ACTIVITY_PAGE_BUDGET = 2;
const MAX_SUBAGENT_LABEL_LENGTH = 48;

const NON_SUBAGENT_TASK_TOOLS = new Set([
  'run_shell_command',
  'shell',
  'bash',
  'monitor',
]);

export interface ManagedSubagentLink {
  /** Concrete parent tool invocation key (persisted item when available). */
  readonly parentKey: string;
  readonly parentCallId: string;
  readonly taskId: string;
  readonly toolName?: string;
}

export interface ManagedToolOccurrence {
  /** Concrete invocation key: persisted item id when present, else bare call id. */
  readonly key: string;
  readonly callId: string;
  readonly itemId?: string;
  readonly toolName?: string;
  readonly firstAt?: number;
}

export interface ManagedToolInventory {
  readonly occurrences: readonly ManagedToolOccurrence[];
  readonly byKey: ReadonlyMap<string, ManagedToolOccurrence>;
  readonly byCallId: ReadonlyMap<string, readonly ManagedToolOccurrence[]>;
  readonly callIds: ReadonlySet<string>;
}

export interface ManagedSubagentToolTiming {
  readonly durationMs: number;
  readonly startedAt?: number;
  readonly toolName: string;
  readonly toolStatus?: 'success' | 'error' | 'cancelled';
  readonly phaseBreakdown?: DaemonTranscriptToolPhaseBreakdown;
  readonly traceId?: string;
}

export interface ManagedToolTimingFrameInput extends ManagedSubagentToolTiming {
  readonly callId: string;
  readonly recordId?: string;
  readonly subagentId?: string;
  readonly promptId?: string;
}

export interface PlannedTrajectoryInsertion {
  readonly afterIndex: number;
  readonly order: number;
  readonly frames: readonly DaemonEvent[];
}

export function createManagedToolTimingFrame(
  sessionId: string,
  input: ManagedToolTimingFrameInput,
): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          ...(input.recordId !== undefined
            ? { 'qwen.session.recordId': input.recordId }
            : {}),
          timing: {
            kind: 'tool',
            callId: input.callId,
            ...(input.subagentId !== undefined
              ? { subagentId: input.subagentId }
              : {}),
            ...(input.promptId !== undefined
              ? { promptId: input.promptId }
              : {}),
            durationMs: input.durationMs,
            ...(input.startedAt !== undefined
              ? { startedAt: input.startedAt }
              : {}),
            toolName: input.toolName,
            ...(input.toolStatus !== undefined
              ? { toolStatus: input.toolStatus }
              : {}),
            ...(input.phaseBreakdown !== undefined
              ? { phaseBreakdown: input.phaseBreakdown }
              : {}),
            ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
          },
        },
      },
    },
  };
}

export function splicePlannedInsertions(
  target: DaemonEvent[],
  insertions: readonly PlannedTrajectoryInsertion[],
): void {
  if (insertions.length === 0) return;
  const sorted = [...insertions].sort(
    (a, b) => a.afterIndex - b.afterIndex || a.order - b.order,
  );
  const byIndex = new Map<number, DaemonEvent[]>();
  for (const entry of sorted) {
    const bucket = byIndex.get(entry.afterIndex);
    if (bucket) bucket.push(...entry.frames);
    else byIndex.set(entry.afterIndex, [...entry.frames]);
  }
  for (const index of [...byIndex.keys()].sort((a, b) => b - a)) {
    target.splice(index + 1, 0, ...byIndex.get(index)!);
  }
}

export interface ManagedSubagentToolTimingsResult {
  readonly timings: ReadonlyMap<string, ManagedSubagentToolTiming>;
  readonly extras: ReadonlyMap<
    string,
    {
      readonly toolName: string;
      readonly phaseBreakdown?: DaemonTranscriptToolPhaseBreakdown;
      readonly traceId?: string;
    }
  >;
  readonly taskLinks: readonly ManagedSubagentLink[];
  readonly toolNames: ReadonlyMap<string, string>;
}

export interface ManagedSubagentProjection {
  readonly framesByParentKey: ReadonlyMap<string, DaemonEvent[]>;
  readonly labelByParentKey: ReadonlyMap<string, string>;
  readonly projectedChildSessionIds: ReadonlySet<string>;
}

export interface ChildEventProjectionContext {
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly parentCallId: string;
  readonly resolvedToolName?: string;
  readonly scopedCallId?: string;
}

export interface ProjectManagedSubagentsDeps {
  readonly toolTiming: boolean;
  readonly modelStats: boolean;
  readonly allParentCallIds: ReadonlySet<string>;
  readonly skipParentKeys?: ReadonlySet<string>;
  readonly skipChildSessionIds?: ReadonlySet<string>;
  readonly callIdOf: (event: ManagedAgentSessionEvent) => string | undefined;
  readonly recordedTimestamp: (value: unknown) => number | undefined;
  readonly readToolTimings: (
    sessionId: string,
    inventory: ManagedToolInventory,
    budget: number,
  ) => Promise<ManagedSubagentToolTimingsResult>;
  readonly projectChildEvent: (
    event: ManagedAgentSessionEvent,
    context: ChildEventProjectionContext,
  ) => DaemonEvent[];
}

export function managedToolOccurrenceKeyOfData(
  data: Record<string, unknown>,
  callId: string,
): string {
  const rawItemId = data['itemId'];
  const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
  return itemId.length > 0 ? `item:${itemId}` : `call:${callId}`;
}

export function managedToolOccurrenceKeyOfEvent(
  event: ManagedAgentSessionEvent,
  callIdOf: (event: ManagedAgentSessionEvent) => string | undefined,
): string | undefined {
  const callId = callIdOf(event);
  if (callId === undefined) return undefined;
  const data =
    typeof event.data === 'object' &&
    event.data !== null &&
    !Array.isArray(event.data)
      ? (event.data as Record<string, unknown>)
      : {};
  return managedToolOccurrenceKeyOfData(data, callId);
}

export function collectManagedToolInventory(
  events: readonly ManagedAgentSessionEvent[],
  callIdOf: (event: ManagedAgentSessionEvent) => string | undefined,
  recordedTimestamp: (value: unknown) => number | undefined,
): ManagedToolInventory {
  interface MutableOccurrence {
    key: string;
    callId: string;
    itemId?: string;
    toolName?: string;
    firstAt?: number;
  }
  const byKey = new Map<string, MutableOccurrence>();
  for (const event of events) {
    const callId = callIdOf(event);
    if (callId === undefined) continue;
    const data =
      typeof event.data === 'object' &&
      event.data !== null &&
      !Array.isArray(event.data)
        ? (event.data as Record<string, unknown>)
        : {};
    const rawItemId = data['itemId'];
    const itemId = typeof rawItemId === 'string' ? rawItemId.trim() : '';
    const key = managedToolOccurrenceKeyOfData(data, callId);
    let occurrence = byKey.get(key);
    if (!occurrence) {
      occurrence = {
        key,
        callId,
        ...(itemId.length > 0 ? { itemId } : {}),
      };
      byKey.set(key, occurrence);
    }
    const rawToolName = data['toolName'];
    const rawName = data['name'];
    const rawTitle = data['title'];
    const titleOnly =
      (typeof rawName !== 'string' || rawName.length === 0) &&
      typeof rawTitle === 'string' &&
      rawTitle.length > 0 &&
      (typeof rawToolName !== 'string' ||
        rawToolName.length === 0 ||
        rawToolName.trim() === rawTitle.trim());
    if (
      !titleOnly &&
      typeof rawToolName === 'string' &&
      rawToolName.trim().length > 0
    ) {
      occurrence.toolName = rawToolName.trim();
    }
    const ts = recordedTimestamp(event.at);
    if (
      ts !== undefined &&
      (occurrence.firstAt === undefined || ts < occurrence.firstAt)
    ) {
      occurrence.firstAt = ts;
    }
  }
  const occurrences = [...byKey.values()];
  const byCallId = new Map<string, ManagedToolOccurrence[]>();
  for (const occurrence of occurrences) {
    const bucket = byCallId.get(occurrence.callId);
    if (bucket) bucket.push(occurrence);
    else byCallId.set(occurrence.callId, [occurrence]);
  }
  return {
    occurrences,
    byKey,
    byCallId,
    callIds: new Set(byCallId.keys()),
  };
}

export function childScopedCallId(
  childSessionId: string,
  rawCallId: string,
  occurrenceKey?: string,
): string {
  const base = `${encodeURIComponent(childSessionId)}/${encodeURIComponent(rawCallId)}`;
  return occurrenceKey !== undefined
    ? `${base}~${encodeURIComponent(occurrenceKey)}`
    : base;
}

export function decodeChildScopedItemId(
  scopedItemId: string,
): ManagedToolDetailsTarget | undefined {
  const prefix = 'managed-child:item:';
  if (!scopedItemId.startsWith(prefix)) return undefined;
  const rest = scopedItemId.slice(prefix.length);
  const separator = rest.indexOf(':');
  if (separator <= 0 || separator === rest.length - 1) return undefined;
  try {
    const sessionId = decodeURIComponent(rest.slice(0, separator));
    const itemId = decodeURIComponent(rest.slice(separator + 1));
    if (!sessionId || !itemId) return undefined;
    return { sessionId, itemId };
  } catch {
    return undefined;
  }
}

export function childScopedItemId(
  childSessionId: string,
  rawItemId: string,
): string {
  return `managed-child:item:${encodeURIComponent(childSessionId)}:${encodeURIComponent(rawItemId)}`;
}

export function childScopedSegmentId(
  childSessionId: string,
  rawItemId: string,
  partId: string,
): string {
  return `managed-child:seg:${encodeURIComponent(childSessionId)}:${encodeURIComponent(rawItemId)}:${encodeURIComponent(partId)}`;
}

export function normalizeSubagentLabel(
  description: string | null | undefined,
  fallback: string,
): string {
  const cleaned = (description ?? '')
    .replace(/#/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length <= MAX_SUBAGENT_LABEL_LENGTH
    ? cleaned
    : `${cleaned.slice(0, MAX_SUBAGENT_LABEL_LENGTH - 1)}…`;
}

/**
 * Constructs `<label>-<parentCallId>` so `buildTrajectory.resolveParentTool`
 * always resolves to `parentCallId` even if another tool call on the page shares
 * a hyphenated suffix with `label`.
 */
export function buildSafeSubagentId(
  rawLabel: string,
  parentCallId: string,
  allParentCallIds: ReadonlySet<string>,
): { readonly label: string; readonly subagentId: string } {
  const initial = `${rawLabel}-${parentCallId}`;
  let ambiguous = false;
  for (
    let i = rawLabel.indexOf('-');
    i >= 0;
    i = rawLabel.indexOf('-', i + 1)
  ) {
    const candidate = initial.slice(i + 1);
    if (candidate !== parentCallId && allParentCallIds.has(candidate)) {
      ambiguous = true;
      break;
    }
  }
  const label = ambiguous
    ? normalizeSubagentLabel(rawLabel.replace(/-/g, ' '), 'subagent')
    : rawLabel;
  return { label, subagentId: `${label}-${parentCallId}` };
}

interface ResolvedChild {
  readonly parentKey: string;
  readonly parentCallId: string;
  readonly childSessionId: string;
  readonly label: string;
}

async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        await worker(items[index]!);
      }
    }),
  );
}

async function resolveChildSessions(
  provider: ManagedAgentProvider,
  parentSessionId: string,
  request: ManagedAgentRequestOptions,
  links: readonly ManagedSubagentLink[],
  skipParentKeys?: ReadonlySet<string>,
  skipChildSessionIds?: ReadonlySet<string>,
): Promise<ResolvedChild[]> {
  const candidates: ManagedSubagentLink[] = [];
  const seenParents = new Set<string>();
  for (const link of links) {
    if (seenParents.has(link.parentKey)) continue;
    if (skipParentKeys?.has(link.parentKey)) continue;
    const normalizedTool = link.toolName?.trim().toLowerCase() ?? '';
    if (NON_SUBAGENT_TASK_TOOLS.has(normalizedTool)) continue;
    seenParents.add(link.parentKey);
    candidates.push(link);
  }
  if (candidates.length === 0 || request.signal?.aborted) return [];

  const wantedTaskIds = new Set(candidates.map((item) => item.taskId));
  const seenTraceTaskIds = new Set<string>();
  const resolvedByTaskId = new Map<
    string,
    { childSessionId: string; description?: string | null; kind: string }
  >();

  const listAgentTrace = provider.diagnostics?.listAgentTrace;
  if (typeof listAgentTrace === 'function') {
    let cursor: string | undefined;
    try {
      for (let page = 0; page < AGENT_TRACE_PAGE_BUDGET; page += 1) {
        if (request.signal?.aborted) break;
        const answer = await listAgentTrace(parentSessionId, {
          ...request,
          limit: AGENT_TRACE_PAGE_LIMIT,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        const items = Array.isArray(answer?.items) ? answer.items : [];
        for (const item of items) {
          const taskId =
            typeof item.taskId === 'string' ? item.taskId.trim() : '';
          if (
            !taskId ||
            !wantedTaskIds.has(taskId) ||
            seenTraceTaskIds.has(taskId)
          ) {
            continue;
          }
          seenTraceTaskIds.add(taskId);
          const childSessionId =
            typeof item.childSessionId === 'string'
              ? item.childSessionId.trim()
              : '';
          if (
            !childSessionId ||
            childSessionId === parentSessionId ||
            skipChildSessionIds?.has(childSessionId)
          ) {
            continue;
          }
          resolvedByTaskId.set(taskId, {
            childSessionId,
            description: item.description,
            kind: 'child_agent',
          });
        }
        if (
          seenTraceTaskIds.size === wantedTaskIds.size ||
          !answer?.hasMore ||
          !answer.nextCursor
        ) {
          break;
        }
        cursor = answer.nextCursor;
      }
    } catch {
      // Degrade gracefully: fall back to tasks.get or whatever trace already returned.
    }
  }

  const getTask = provider.tasks?.get;
  if (typeof getTask === 'function' && !request.signal?.aborted) {
    const traceResolvedChildren = new Set<string>();
    const unresolved: ManagedSubagentLink[] = [];
    const queuedTaskIds = new Set<string>();
    for (const item of candidates) {
      if (traceResolvedChildren.size >= MAX_SUBAGENT_CHILDREN_PER_PAGE) break;
      const traceMatch = resolvedByTaskId.get(item.taskId);
      if (traceMatch) {
        traceResolvedChildren.add(traceMatch.childSessionId);
        continue;
      }
      if (
        seenTraceTaskIds.has(item.taskId) ||
        queuedTaskIds.has(item.taskId) ||
        unresolved.length >= TASK_LOOKUP_BUDGET
      ) {
        continue;
      }
      queuedTaskIds.add(item.taskId);
      unresolved.push(item);
    }
    await runPool(unresolved, SUBAGENT_FETCH_CONCURRENCY, async (link) => {
      if (request.signal?.aborted) return;
      try {
        const task = await getTask(parentSessionId, link.taskId, request);
        if (
          !task ||
          (task.kind !== 'child_agent' && task.kind !== 'workflow')
        ) {
          return;
        }
        const childSessionId =
          typeof task.childSessionId === 'string'
            ? task.childSessionId.trim()
            : '';
        if (
          !childSessionId ||
          childSessionId === parentSessionId ||
          skipChildSessionIds?.has(childSessionId)
        ) {
          return;
        }
        resolvedByTaskId.set(link.taskId, {
          childSessionId,
          kind: task.kind,
        });
      } catch {
        // Ignore unavailable/unauthorized task lookups; parent tool stays intact.
      }
    });
  }

  const resolved: ResolvedChild[] = [];
  const seenChildren = new Set<string>(skipChildSessionIds);
  for (const link of candidates) {
    if (resolved.length >= MAX_SUBAGENT_CHILDREN_PER_PAGE) break;
    const match = resolvedByTaskId.get(link.taskId);
    if (!match || seenChildren.has(match.childSessionId)) continue;
    seenChildren.add(match.childSessionId);
    const fallback =
      match.kind === 'workflow' ||
      link.toolName?.trim().toLowerCase() === 'workflow'
        ? 'workflow'
        : 'subagent';
    resolved.push({
      parentKey: link.parentKey,
      parentCallId: link.parentCallId,
      childSessionId: match.childSessionId,
      label: normalizeSubagentLabel(match.description, fallback),
    });
  }
  return resolved;
}

const EMPTY_PROJECTION: ManagedSubagentProjection = {
  framesByParentKey: new Map(),
  labelByParentKey: new Map(),
  projectedChildSessionIds: new Set(),
};

/**
 * Resolves direct child sessions linked from the current page's tool activity
 * and projects each child's bounded transcript, model requests, and tool
 * timings as depth-1 subagent frames anchored under its spawning tool call.
 */
export async function projectManagedSubagents(
  provider: ManagedAgentProvider,
  parentSessionId: string,
  request: ManagedAgentRequestOptions,
  links: readonly ManagedSubagentLink[],
  deps: ProjectManagedSubagentsDeps,
): Promise<ManagedSubagentProjection> {
  if (links.length === 0) return EMPTY_PROJECTION;
  const children = await resolveChildSessions(
    provider,
    parentSessionId,
    request,
    links,
    deps.skipParentKeys,
    deps.skipChildSessionIds,
  );
  if (children.length === 0) return EMPTY_PROJECTION;

  const framesByParentKey = new Map<string, DaemonEvent[]>();
  const labelByParentKey = new Map<string, string>();
  const projectedChildSessionIds = new Set<string>();

  await runPool(children, SUBAGENT_FETCH_CONCURRENCY, async (child) => {
    if (request.signal?.aborted) return;
    try {
      const { label, subagentId } = buildSafeSubagentId(
        child.label,
        child.parentCallId,
        deps.allParentCallIds,
      );

      const [transcript, stats] = await Promise.all([
        provider
          .getTranscript(child.childSessionId, {
            ...request,
            limit: SUBAGENT_TRANSCRIPT_LIMIT,
          })
          .catch(() => undefined),
        deps.modelStats
          ? readManagedTrajectoryStats(
              provider,
              child.childSessionId,
              request,
            ).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      if (request.signal?.aborted) return;

      const childEvents = transcript?.events ?? [];
      const childInventory = collectManagedToolInventory(
        childEvents,
        deps.callIdOf,
        deps.recordedTimestamp,
      );
      const duplicateChildCallIds = new Set<string>();
      for (const [callId, occurrences] of childInventory.byCallId) {
        if (occurrences.length > 1) duplicateChildCallIds.add(callId);
      }
      const scopedCallIdByKey = new Map<string, string>();
      for (const occurrence of childInventory.occurrences) {
        scopedCallIdByKey.set(
          occurrence.key,
          childScopedCallId(
            child.childSessionId,
            occurrence.callId,
            duplicateChildCallIds.has(occurrence.callId)
              ? occurrence.key
              : undefined,
          ),
        );
      }

      const emptyToolResult: ManagedSubagentToolTimingsResult = {
        timings: new Map(),
        extras: new Map(),
        taskLinks: [],
        toolNames: new Map(),
      };
      const childToolResult =
        deps.toolTiming && childInventory.occurrences.length > 0
          ? await deps
              .readToolTimings(
                child.childSessionId,
                childInventory,
                SUBAGENT_ACTIVITY_PAGE_BUDGET,
              )
              .catch<ManagedSubagentToolTimingsResult>(() => emptyToolResult)
          : emptyToolResult;
      if (request.signal?.aborted) return;

      const resolvedChildToolNames = new Map<string, string>();
      for (const [key, timing] of childToolResult.timings) {
        if (timing.toolName) resolvedChildToolNames.set(key, timing.toolName);
      }
      for (const [key, extra] of childToolResult.extras) {
        if (extra.toolName && !resolvedChildToolNames.has(key)) {
          resolvedChildToolNames.set(key, extra.toolName);
        }
      }
      for (const [key, name] of childToolResult.toolNames) {
        if (name && !resolvedChildToolNames.has(key)) {
          resolvedChildToolNames.set(key, name);
        }
      }

      const frames: DaemonEvent[] = [];
      const emittedIndexByTranscriptIndex = new Map<number, number>();
      const lastFrameByChildOccurrenceKey = new Map<string, number>();
      for (let i = 0; i < childEvents.length; i += 1) {
        const ev = childEvents[i]!;
        if (ev.type === 'accepted' || ev.type === 'user_shell') continue;
        const occurrenceKey = managedToolOccurrenceKeyOfEvent(
          ev,
          deps.callIdOf,
        );
        const resolvedToolName =
          occurrenceKey !== undefined
            ? resolvedChildToolNames.get(occurrenceKey)
            : undefined;
        const scopedCallId =
          occurrenceKey !== undefined
            ? scopedCallIdByKey.get(occurrenceKey)
            : undefined;
        const produced = deps.projectChildEvent(ev, {
          parentSessionId,
          childSessionId: child.childSessionId,
          parentCallId: child.parentCallId,
          ...(resolvedToolName !== undefined ? { resolvedToolName } : {}),
          ...(scopedCallId !== undefined ? { scopedCallId } : {}),
        });
        if (produced.length === 0) continue;
        frames.push(...produced);
        const lastIndex = frames.length - 1;
        emittedIndexByTranscriptIndex.set(i, lastIndex);
        if (occurrenceKey !== undefined) {
          lastFrameByChildOccurrenceKey.set(occurrenceKey, lastIndex);
        }
      }

      const insertions: PlannedTrajectoryInsertion[] = [];

      const promptId =
        !child.childSessionId.includes('#') && !subagentId.includes('#')
          ? `${child.childSessionId}#${subagentId}#1`
          : undefined;

      for (const [occurrenceKey, index] of lastFrameByChildOccurrenceKey) {
        const timing = childToolResult.timings.get(occurrenceKey);
        if (!timing) continue;
        const scopedCallId = scopedCallIdByKey.get(occurrenceKey);
        if (scopedCallId === undefined) continue;
        insertions.push({
          afterIndex: index,
          order: 0,
          frames: [
            createManagedToolTimingFrame(parentSessionId, {
              ...timing,
              callId: scopedCallId,
              subagentId,
              ...(promptId !== undefined ? { promptId } : {}),
              recordId: `managed-child:tool-timing:${encodeURIComponent(child.childSessionId)}:${encodeURIComponent(occurrenceKey)}`,
            }),
          ],
        });
      }

      const requestInsertions = planManagedSubagentRequestTimingInsertions(
        parentSessionId,
        subagentId,
        `managed-child:req:${encodeURIComponent(child.childSessionId)}`,
        stats,
        childEvents,
        emittedIndexByTranscriptIndex,
      );
      for (const insertion of requestInsertions) {
        insertions.push({
          afterIndex: insertion.afterEventIndex,
          order: 1,
          frames: insertion.frames,
        });
      }

      splicePlannedInsertions(frames, insertions);

      labelByParentKey.set(child.parentKey, label);
      if (frames.length > 0) {
        framesByParentKey.set(child.parentKey, frames);
        projectedChildSessionIds.add(child.childSessionId);
      }
    } catch {
      // Drop malformed child projections so sibling children and the parent
      // trajectory page stay intact.
    }
  });

  return {
    framesByParentKey,
    labelByParentKey,
    projectedChildSessionIds,
  };
}
