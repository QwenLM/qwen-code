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
  readonly parentCallId: string;
  readonly taskId: string;
  readonly toolName?: string;
}

export interface ManagedSubagentToolTiming {
  readonly durationMs: number;
  readonly startedAt?: number;
  readonly toolName: string;
  readonly toolStatus?: 'success' | 'error' | 'cancelled';
  readonly phaseBreakdown?: DaemonTranscriptToolPhaseBreakdown;
  readonly traceId?: string;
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
}

export interface ManagedSubagentProjection {
  readonly framesByParentCallId: ReadonlyMap<string, DaemonEvent[]>;
  readonly labelByParentCallId: ReadonlyMap<string, string>;
  readonly childToolTargets: ReadonlyMap<string, ManagedToolDetailsTarget>;
  readonly projectedChildSessionIds: ReadonlySet<string>;
}

export interface ChildEventProjectionContext {
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly parentCallId: string;
  readonly resolvedToolNames: ReadonlyMap<string, string>;
  readonly onChildToolTarget: (
    scopedItemId: string,
    target: ManagedToolDetailsTarget,
  ) => void;
}

export interface ProjectManagedSubagentsDeps {
  readonly toolTiming: boolean;
  readonly modelStats: boolean;
  readonly allParentCallIds: ReadonlySet<string>;
  readonly skipParentCallIds?: ReadonlySet<string>;
  readonly skipChildSessionIds?: ReadonlySet<string>;
  readonly callIdOf: (event: ManagedAgentSessionEvent) => string | undefined;
  readonly recordedTimestamp: (value: unknown) => number | undefined;
  readonly readToolTimings: (
    childSessionId: string,
    callIds: ReadonlySet<string>,
    budget: number,
    fallbackStarts: ReadonlyMap<string, number>,
  ) => Promise<ManagedSubagentToolTimingsResult>;
  readonly projectChildEvent: (
    event: ManagedAgentSessionEvent,
    context: ChildEventProjectionContext,
  ) => DaemonEvent[];
}

export function childScopedCallId(
  childSessionId: string,
  rawCallId: string,
): string {
  return `${encodeURIComponent(childSessionId)}/${encodeURIComponent(rawCallId)}`;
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
 * Constructs `<label>-<parentCallId>` so `buildTrajectory.resolveParentToolCallId`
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
  skipParentCallIds?: ReadonlySet<string>,
  skipChildSessionIds?: ReadonlySet<string>,
): Promise<ResolvedChild[]> {
  const candidates: ManagedSubagentLink[] = [];
  const seenParents = new Set<string>();
  for (const link of links) {
    if (seenParents.has(link.parentCallId)) continue;
    if (skipParentCallIds?.has(link.parentCallId)) continue;
    const normalizedTool = link.toolName?.trim().toLowerCase() ?? '';
    if (NON_SUBAGENT_TASK_TOOLS.has(normalizedTool)) continue;
    seenParents.add(link.parentCallId);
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
          !answer.nextCursor ||
          answer.nextCursor === cursor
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
      parentCallId: link.parentCallId,
      childSessionId: match.childSessionId,
      label: normalizeSubagentLabel(match.description, fallback),
    });
  }
  return resolved;
}

const EMPTY_PROJECTION: ManagedSubagentProjection = {
  framesByParentCallId: new Map(),
  labelByParentCallId: new Map(),
  childToolTargets: new Map(),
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
    deps.skipParentCallIds,
    deps.skipChildSessionIds,
  );
  if (children.length === 0) return EMPTY_PROJECTION;

  const framesByParentCallId = new Map<string, DaemonEvent[]>();
  const labelByParentCallId = new Map<string, string>();
  const childToolTargets = new Map<string, ManagedToolDetailsTarget>();
  const projectedChildSessionIds = new Set<string>();

  await runPool(children, SUBAGENT_FETCH_CONCURRENCY, async (child) => {
    if (request.signal?.aborted) return;
    const { label, subagentId } = buildSafeSubagentId(
      child.label,
      child.parentCallId,
      deps.allParentCallIds,
    );
    labelByParentCallId.set(child.parentCallId, label);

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
    const childCallIds = new Set<string>();
    const childFirstAtByCallId = new Map<string, number>();
    for (const ev of childEvents) {
      if (ev.type === 'accepted' || ev.type === 'user_shell') continue;
      const callId = deps.callIdOf(ev);
      if (callId === undefined) continue;
      childCallIds.add(callId);
      const ts = deps.recordedTimestamp(ev.at);
      if (ts !== undefined) {
        const prev = childFirstAtByCallId.get(callId);
        if (prev === undefined || ts < prev) {
          childFirstAtByCallId.set(callId, ts);
        }
      }
    }

    const childToolResult =
      deps.toolTiming && childCallIds.size > 0
        ? await deps
            .readToolTimings(
              child.childSessionId,
              childCallIds,
              SUBAGENT_ACTIVITY_PAGE_BUDGET,
              childFirstAtByCallId,
            )
            .catch<ManagedSubagentToolTimingsResult>(() => ({
              timings: new Map(),
              extras: new Map(),
            }))
        : {
            timings: new Map<string, ManagedSubagentToolTiming>(),
            extras: new Map<
              string,
              {
                toolName: string;
                phaseBreakdown?: DaemonTranscriptToolPhaseBreakdown;
                traceId?: string;
              }
            >(),
          };
    if (request.signal?.aborted) return;

    const resolvedChildToolNames = new Map<string, string>();
    for (const [callId, timing] of childToolResult.timings) {
      if (timing.toolName) resolvedChildToolNames.set(callId, timing.toolName);
    }
    for (const [callId, extra] of childToolResult.extras) {
      if (extra.toolName && !resolvedChildToolNames.has(callId)) {
        resolvedChildToolNames.set(callId, extra.toolName);
      }
    }

    const frames: DaemonEvent[] = [];
    const emittedIndexByTranscriptIndex = new Map<number, number>();
    const lastFrameByChildCallId = new Map<string, number>();
    for (let i = 0; i < childEvents.length; i += 1) {
      const ev = childEvents[i]!;
      if (ev.type === 'accepted' || ev.type === 'user_shell') continue;
      const produced = deps.projectChildEvent(ev, {
        parentSessionId,
        childSessionId: child.childSessionId,
        parentCallId: child.parentCallId,
        resolvedToolNames: resolvedChildToolNames,
        onChildToolTarget: (scopedItemId, target) => {
          childToolTargets.set(scopedItemId, target);
        },
      });
      if (produced.length === 0) continue;
      frames.push(...produced);
      const lastIndex = frames.length - 1;
      emittedIndexByTranscriptIndex.set(i, lastIndex);
      const rawCallId = deps.callIdOf(ev);
      if (rawCallId !== undefined) {
        lastFrameByChildCallId.set(rawCallId, lastIndex);
      }
    }

    const insertions: Array<{
      afterIndex: number;
      order: number;
      frames: readonly DaemonEvent[];
    }> = [];

    const promptId =
      !child.childSessionId.includes('#') && !subagentId.includes('#')
        ? `${child.childSessionId}#${subagentId}#1`
        : undefined;

    for (const [rawCallId, index] of lastFrameByChildCallId) {
      const timing = childToolResult.timings.get(rawCallId);
      if (!timing) continue;
      const scopedCallId = childScopedCallId(child.childSessionId, rawCallId);
      insertions.push({
        afterIndex: index,
        order: 0,
        frames: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionId: parentSessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '' },
                _meta: {
                  'qwen.session.recordId': `managed-child:tool-timing:${encodeURIComponent(child.childSessionId)}:${encodeURIComponent(rawCallId)}`,
                  timing: {
                    kind: 'tool',
                    callId: scopedCallId,
                    subagentId,
                    ...(promptId !== undefined ? { promptId } : {}),
                    durationMs: timing.durationMs,
                    ...(timing.startedAt !== undefined
                      ? { startedAt: timing.startedAt }
                      : {}),
                    toolName: timing.toolName,
                    ...(timing.toolStatus !== undefined
                      ? { toolStatus: timing.toolStatus }
                      : {}),
                    ...(timing.phaseBreakdown !== undefined
                      ? { phaseBreakdown: timing.phaseBreakdown }
                      : {}),
                    ...(timing.traceId !== undefined
                      ? { traceId: timing.traceId }
                      : {}),
                  },
                },
              },
            },
          },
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

    const byIndex = new Map<number, DaemonEvent[]>();
    insertions.sort((a, b) => a.afterIndex - b.afterIndex || a.order - b.order);
    for (const entry of insertions) {
      const bucket = byIndex.get(entry.afterIndex);
      if (bucket) bucket.push(...entry.frames);
      else byIndex.set(entry.afterIndex, [...entry.frames]);
    }
    for (const index of [...byIndex.keys()].sort((a, b) => b - a)) {
      frames.splice(index + 1, 0, ...byIndex.get(index)!);
    }

    if (frames.length > 0) {
      framesByParentCallId.set(child.parentCallId, frames);
      projectedChildSessionIds.add(child.childSessionId);
    }
  });

  return {
    framesByParentCallId,
    labelByParentCallId,
    childToolTargets,
    projectedChildSessionIds,
  };
}
