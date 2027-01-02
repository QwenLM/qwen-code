import type {
  DaemonSessionArtifact,
  DaemonSessionGoalStage,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message, TodoItem } from '../../adapters/types';
import { isSubAgentToolCall } from '../../adapters/toolClassification';
import { artifactDisplayName } from '../artifacts/artifactUtils';
import { matchStageArtifacts } from './goal-stages-adapter';

export type GoalStageLogKind = 'goal' | 'stage' | 'artifact' | 'gate' | 'agent';

export interface GoalStageLogEntry {
  seq: number;
  id: string;
  timestamp?: number;
  kind: GoalStageLogKind;
  actor: string;
  title: string;
  detail?: string;
  stageId?: string;
  artifactId?: string;
  status?: string;
}

export interface GoalStageTimelineFrame {
  index: number;
  label: string;
  timestamp?: number;
  todos: readonly TodoItem[];
  pendingActionTodoIds: ReadonlySet<string>;
  activeStageId?: string;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const readStr = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const readStageStatus = (value: unknown): TodoItem['status'] | undefined =>
  value === 'pending' || value === 'in_progress' || value === 'completed'
    ? value
    : undefined;

function parseTimestamp(
  value: string | number | undefined,
): number | undefined {
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function forEachCompletedTool(
  messages: readonly Message[],
  visit: (tool: ACPToolCall, timestamp: number | undefined) => void,
): void {
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      if (tool.status === 'completed') {
        visit(
          tool,
          tool.snapshotTime ??
            tool.endTime ??
            tool.startTime ??
            message.timestamp,
        );
      }
    }
  }
}

function createStageIdResolver(
  stages: readonly DaemonSessionGoalStage[],
  fallbackIds: readonly string[],
): (tool: ACPToolCall) => string | undefined {
  const bySubject = new Map(
    stages.map((s) => [s.subject.trim().toLowerCase(), s.id]),
  );
  let cursor = 0;
  return (tool) => {
    const raw = asRecord(tool.rawOutput);
    const direct =
      readStr(asRecord(raw?.['task'])?.['id']) ??
      readStr(raw?.['taskId']) ??
      readStr(raw?.['id']);
    if (direct) return direct;
    const subject = readStr(tool.args?.['subject']);
    const matched = subject ? bySubject.get(subject.toLowerCase()) : undefined;
    if (matched) return matched;
    return fallbackIds[cursor++];
  };
}

export function buildGoalStageLogEntries(
  messages: readonly Message[],
  stages: readonly DaemonSessionGoalStage[],
  artifacts: readonly DaemonSessionArtifact[],
  goalSnapshot: GoalSnapshotV2 | null,
): GoalStageLogEntry[] {
  const stageById = new Map(stages.map((s) => [s.id, s]));
  const resolveCreatedId = createStageIdResolver(
    stages,
    stages.map((s) => s.id),
  );
  const entries: Array<Omit<GoalStageLogEntry, 'seq'>> = [];
  const loggedStages = new Set<string>();
  const loggedGates = new Set<string>();
  const loggedArtifacts = new Set<string>();

  const pushEntry = (
    base: Pick<GoalStageLogEntry, 'id' | 'kind' | 'actor' | 'title'>,
    extra: Partial<
      Pick<
        GoalStageLogEntry,
        'timestamp' | 'detail' | 'stageId' | 'artifactId' | 'status'
      >
    > = {},
  ) => {
    const entry: Omit<GoalStageLogEntry, 'seq'> = { ...base };
    if (extra.timestamp !== undefined) entry.timestamp = extra.timestamp;
    if (extra.detail) entry.detail = extra.detail;
    if (extra.stageId) entry.stageId = extra.stageId;
    if (extra.artifactId) entry.artifactId = extra.artifactId;
    if (extra.status) entry.status = extra.status;
    entries.push(entry);
  };

  forEachCompletedTool(messages, (tool, timestamp) => {
    const args = tool.args;
    const id = `tool-${tool.callId}`;

    if (tool.toolName === 'task_create') {
      const stageId = resolveCreatedId(tool);
      const stage = stageId ? stageById.get(stageId) : undefined;
      if (stageId) loggedStages.add(stageId);
      pushEntry(
        {
          id,
          kind: 'stage',
          actor: 'stage',
          title:
            readStr(args?.['subject']) ??
            stage?.subject ??
            readStr(tool.title) ??
            'Stage',
        },
        {
          timestamp,
          detail: readStr(args?.['description']) ?? stage?.description,
          stageId,
          status: 'pending',
        },
      );
      return;
    }

    if (tool.toolName === 'task_update') {
      const stageId = readStr(args?.['taskId']) ?? readStr(args?.['id']);
      const stage = stageId ? stageById.get(stageId) : undefined;
      const meta = asRecord(args?.['metadata']);
      const pendingAction = readStr(meta?.['pendingAction']);
      const status = readStr(args?.['status']);
      const title =
        readStr(args?.['subject']) ??
        stage?.subject ??
        (stageId ? `Stage ${stageId}` : (readStr(tool.title) ?? 'Stage'));
      if (pendingAction) {
        if (stageId) loggedGates.add(`${stageId}\0${pendingAction}`);
        pushEntry(
          { id, kind: 'gate', actor: 'gate', title },
          { timestamp, detail: pendingAction, stageId, status: 'attention' },
        );
      } else {
        if (stageId) loggedStages.add(stageId);
        pushEntry(
          { id, kind: 'stage', actor: 'stage', title },
          {
            timestamp,
            detail: readStr(meta?.['summary']) ?? status,
            stageId,
            status,
          },
        );
      }
      return;
    }

    if (
      tool.toolName === 'artifact' ||
      tool.toolName === 'publish_artifact' ||
      tool.toolName === 'create_artifact'
    ) {
      const raw = asRecord(tool.rawOutput);
      const refs = [
        readStr(raw?.['id']),
        readStr(raw?.['artifactId']),
        readStr(args?.['path']),
        readStr(args?.['workspacePath']),
        readStr(args?.['title']),
      ].filter((v): v is string => Boolean(v));
      const matched = matchStageArtifacts(refs, artifacts)[0];
      if (matched) loggedArtifacts.add(matched.id);
      pushEntry(
        {
          id,
          kind: 'artifact',
          actor: 'artifact',
          title: matched
            ? artifactDisplayName(matched)
            : (readStr(args?.['title']) ??
              readStr(args?.['path']) ??
              readStr(tool.title) ??
              'Artifact'),
        },
        {
          timestamp,
          detail: matched?.kind ?? readStr(args?.['kind']),
          artifactId: matched?.id,
        },
      );
      return;
    }

    if (tool.toolName === 'update_goal' || tool.toolName === 'set_goal') {
      const status = readStr(args?.['status']);
      pushEntry(
        {
          id,
          kind: 'goal',
          actor: 'goal',
          title:
            readStr(args?.['objective']) ??
            goalSnapshot?.goal?.objective ??
            readStr(tool.title) ??
            'Goal',
        },
        { timestamp, detail: readStr(args?.['reason']) ?? status, status },
      );
      return;
    }

    if (isSubAgentToolCall(tool)) {
      pushEntry(
        {
          id,
          kind: 'agent',
          actor: readStr(args?.['subagent_type']) ?? 'agent',
          title:
            readStr(tool.title) ?? readStr(args?.['description']) ?? 'Agent',
        },
        { timestamp, status: tool.status },
      );
    }
  });

  // Fallback for compacted / restored sessions where transcript tool calls are sparse.
  const goal = goalSnapshot?.goal;
  if (goal && !entries.some((e) => e.kind === 'goal')) {
    pushEntry(
      {
        id: `goal-${goal.goalId}`,
        kind: 'goal',
        actor: 'goal',
        title: goal.objective,
      },
      {
        timestamp: goal.createdAt,
        detail: goal.lastReason,
        status: goal.status,
      },
    );
  }
  for (const stage of stages) {
    if (!loggedStages.has(stage.id)) {
      pushEntry(
        {
          id: `stage-${stage.id}`,
          kind: 'stage',
          actor: 'stage',
          title: stage.subject,
        },
        {
          detail: readStr(stage.summary) ?? readStr(stage.description),
          stageId: stage.id,
          status: stage.status,
        },
      );
    }
    const pendingAction = readStr(stage.pendingAction);
    if (
      pendingAction &&
      goal?.status !== 'complete' &&
      !loggedGates.has(`${stage.id}\0${pendingAction}`)
    ) {
      pushEntry(
        {
          id: `gate-${stage.id}`,
          kind: 'gate',
          actor: 'gate',
          title: stage.subject,
        },
        { detail: pendingAction, stageId: stage.id, status: 'attention' },
      );
    }
  }
  for (const artifact of artifacts) {
    if (loggedArtifacts.has(artifact.id)) continue;
    pushEntry(
      {
        id: `artifact-${artifact.id}`,
        kind: 'artifact',
        actor: 'artifact',
        title: artifactDisplayName(artifact),
      },
      {
        timestamp: parseTimestamp(artifact.updatedAt),
        detail: artifact.kind,
        artifactId: artifact.id,
      },
    );
  }

  return entries.map((entry, index) => ({ ...entry, seq: index + 1 }));
}

const snapshotSignature = (
  todos: readonly TodoItem[],
  pendingIds: ReadonlySet<string>,
) =>
  todos
    .map((t) => `${t.id}:${t.status}:${pendingIds.has(t.id) ? '1' : '0'}`)
    .join('|');

export function buildGoalStageTimelineFrames(
  messages: readonly Message[],
  stages: readonly DaemonSessionGoalStage[],
  adaptedTodos: readonly TodoItem[],
  pendingActionStageIds: ReadonlySet<string>,
): GoalStageTimelineFrame[] {
  if (adaptedTodos.length === 0) return [];

  const todoById = new Map(adaptedTodos.map((t) => [t.id, t]));
  const resolveCreatedId = createStageIdResolver(
    stages,
    adaptedTodos.map((t) => t.id),
  );
  const rawFrames: Array<
    Omit<GoalStageTimelineFrame, 'index'> & { signature: string }
  > = [];
  const statusById = new Map<string, TodoItem['status']>();
  const pendingById = new Set<string>();
  const createdIds = new Set<string>();

  const pushFrame = (
    label: string,
    todos: TodoItem[],
    pendingSet: ReadonlySet<string>,
    timestamp?: number,
    activeStageId?: string,
  ) => {
    const signature = snapshotSignature(todos, pendingSet);
    if (rawFrames.at(-1)?.signature === signature) return;
    rawFrames.push({
      label,
      ...(timestamp !== undefined ? { timestamp } : {}),
      todos,
      pendingActionTodoIds: new Set(pendingSet),
      ...(activeStageId ? { activeStageId } : {}),
      signature,
    });
  };

  const buildCurrentTodos = (): TodoItem[] =>
    adaptedTodos
      .filter((t) => createdIds.has(t.id))
      .map((t) => ({ ...t, status: statusById.get(t.id) ?? 'pending' }));

  forEachCompletedTool(messages, (tool, timestamp) => {
    if (tool.toolName === 'task_create') {
      const stageId = resolveCreatedId(tool);
      if (!stageId || !todoById.has(stageId)) return;
      createdIds.add(stageId);
      statusById.set(stageId, 'pending');
      pushFrame(
        todoById.get(stageId)!.content,
        buildCurrentTodos(),
        pendingById,
        timestamp,
        stageId,
      );
      return;
    }
    if (tool.toolName === 'task_update') {
      const stageId =
        readStr(tool.args?.['taskId']) ?? readStr(tool.args?.['id']);
      if (!stageId || !todoById.has(stageId)) return;
      createdIds.add(stageId);
      const nextStatus = readStageStatus(tool.args?.['status']);
      if (nextStatus) statusById.set(stageId, nextStatus);
      const meta = asRecord(tool.args?.['metadata']);
      if (meta && 'pendingAction' in meta) {
        if (readStr(meta['pendingAction'])) pendingById.add(stageId);
        else pendingById.delete(stageId);
      }
      pushFrame(
        todoById.get(stageId)!.content,
        buildCurrentTodos(),
        pendingById,
        timestamp,
        stageId,
      );
    }
  });

  // Deterministic milestone fallback when transcript doesn't contain granular mutations.
  if (rawFrames.length < 2) {
    rawFrames.length = 0;
    const firstProgressed = adaptedTodos.findIndex(
      (t) => t.status !== 'pending',
    );
    const initialStage =
      firstProgressed >= 0 ? adaptedTodos[firstProgressed]! : adaptedTodos[0]!;
    pushFrame(
      initialStage.content,
      adaptedTodos.map((t, idx) => ({
        ...t,
        status: idx === firstProgressed ? 'in_progress' : 'pending',
      })),
      new Set<string>(),
      undefined,
      initialStage.id,
    );

    adaptedTodos.forEach((stage, i) => {
      if (stage.status === 'pending') return;
      const nextProgressed = adaptedTodos.findIndex(
        (t, idx) => idx > i && t.status !== 'pending',
      );
      const milestoneTodos = adaptedTodos.map((t, idx) => ({
        ...t,
        status:
          t.status === 'pending'
            ? ('pending' as const)
            : idx <= i
              ? t.status
              : idx === nextProgressed
                ? ('in_progress' as const)
                : ('pending' as const),
      }));
      const milestonePending = new Set(
        adaptedTodos
          .slice(0, i + 1)
          .filter(
            (t, j) =>
              pendingActionStageIds.has(t.id) &&
              milestoneTodos[j]!.status === t.status,
          )
          .map((t) => t.id),
      );
      pushFrame(
        stage.content,
        milestoneTodos,
        milestonePending,
        undefined,
        stage.id,
      );
    });
  }

  // Always guarantee the final frame matches exact live state.
  const liveSignature = snapshotSignature(adaptedTodos, pendingActionStageIds);
  const liveTodos = adaptedTodos.map((t) => ({ ...t }));
  if (rawFrames.at(-1)?.signature === liveSignature) {
    rawFrames[rawFrames.length - 1] = {
      ...rawFrames[rawFrames.length - 1]!,
      todos: liveTodos,
      pendingActionTodoIds: new Set(pendingActionStageIds),
    };
  } else {
    const liveLabel =
      adaptedTodos.find((t) => pendingActionStageIds.has(t.id))?.content ??
      adaptedTodos.find((t) => t.status === 'in_progress')?.content ??
      adaptedTodos.at(-1)?.content ??
      'Live';
    rawFrames.push({
      label: liveLabel,
      todos: liveTodos,
      pendingActionTodoIds: new Set(pendingActionStageIds),
      signature: liveSignature,
    });
  }

  return rawFrames.map(({ signature: _sig, ...frame }, index) => ({
    index,
    ...frame,
  }));
}
