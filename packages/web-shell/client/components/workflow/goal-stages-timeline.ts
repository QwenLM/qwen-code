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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStageStatus(value: unknown): TodoItem['status'] | undefined {
  return value === 'pending' || value === 'in_progress' || value === 'completed'
    ? value
    : undefined;
}

function extractCreatedStageId(
  tool: ACPToolCall,
  stagesBySubject: ReadonlyMap<string, string>,
  nextFallbackIndex: () => string | undefined,
): string | undefined {
  const raw = asRecord(tool.rawOutput);
  const taskRecord = asRecord(raw?.['task']);
  const direct =
    readTrimmedString(taskRecord?.['id']) ??
    readTrimmedString(raw?.['taskId']) ??
    readTrimmedString(raw?.['id']);
  if (direct) return direct;
  const subject = readTrimmedString(tool.args?.['subject']);
  if (subject) {
    const matched = stagesBySubject.get(subject.toLowerCase());
    if (matched) return matched;
  }
  return nextFallbackIndex();
}

function extractToolTimestamp(
  tool: ACPToolCall,
  messageTimestamp?: number,
): number | undefined {
  return tool.endTime ?? tool.startTime ?? messageTimestamp;
}

function parseTimestamp(
  value: string | number | undefined,
): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function buildGoalStageLogEntries(
  messages: readonly Message[],
  stages: readonly DaemonSessionGoalStage[],
  artifacts: readonly DaemonSessionArtifact[],
  goalSnapshot: GoalSnapshotV2 | null,
): GoalStageLogEntry[] {
  const stageById = new Map(stages.map((stage) => [stage.id, stage]));
  const stageIdBySubject = new Map(
    stages.map((stage) => [stage.subject.trim().toLowerCase(), stage.id]),
  );
  const entries: Array<Omit<GoalStageLogEntry, 'seq'>> = [];
  let createdCursor = 0;
  const nextCreatedStageId = () => {
    const stage = stages[createdCursor];
    createdCursor += 1;
    return stage?.id;
  };
  const loggedStageIds = new Set<string>();
  const loggedGateKeys = new Set<string>();
  const loggedArtifactIds = new Set<string>();

  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      if (tool.status !== 'completed') continue;
      const timestamp = extractToolTimestamp(tool, message.timestamp);
      const args = tool.args;

      if (tool.toolName === 'task_create') {
        if (tool.status !== 'completed') continue;
        const stageId = extractCreatedStageId(
          tool,
          stageIdBySubject,
          nextCreatedStageId,
        );
        const stage = stageId ? stageById.get(stageId) : undefined;
        const title =
          readTrimmedString(args?.['subject']) ??
          stage?.subject ??
          readTrimmedString(tool.title) ??
          'Stage';
        const detail =
          readTrimmedString(args?.['description']) ?? stage?.description;
        if (stageId) loggedStageIds.add(stageId);
        entries.push({
          id: `tool-${tool.callId}`,
          timestamp,
          kind: 'stage',
          actor: 'stage',
          title,
          ...(detail ? { detail } : {}),
          ...(stageId ? { stageId } : {}),
          status: 'pending',
        });
        continue;
      }

      if (tool.toolName === 'task_update') {
        if (tool.status !== 'completed') continue;
        const stageId =
          readTrimmedString(args?.['taskId']) ??
          readTrimmedString(args?.['id']);
        const stage = stageId ? stageById.get(stageId) : undefined;
        const metadata = asRecord(args?.['metadata']);
        const pendingAction = readTrimmedString(metadata?.['pendingAction']);
        const summary = readTrimmedString(metadata?.['summary']);
        const status = readTrimmedString(args?.['status']);
        const title =
          readTrimmedString(args?.['subject']) ??
          stage?.subject ??
          (stageId
            ? `Stage ${stageId}`
            : (readTrimmedString(tool.title) ?? 'Stage'));
        if (pendingAction) {
          if (stageId) loggedGateKeys.add(`${stageId}\0${pendingAction}`);
          entries.push({
            id: `tool-${tool.callId}`,
            timestamp,
            kind: 'gate',
            actor: 'gate',
            title,
            detail: pendingAction,
            ...(stageId ? { stageId } : {}),
            status: 'attention',
          });
        } else {
          if (stageId) loggedStageIds.add(stageId);
          const detail = summary ?? status;
          entries.push({
            id: `tool-${tool.callId}`,
            timestamp,
            kind: 'stage',
            actor: 'stage',
            title,
            ...(detail ? { detail } : {}),
            ...(stageId ? { stageId } : {}),
            ...(status ? { status } : {}),
          });
        }
        continue;
      }

      if (
        tool.toolName === 'artifact' ||
        tool.toolName === 'publish_artifact' ||
        tool.toolName === 'create_artifact'
      ) {
        if (tool.status !== 'completed') continue;
        const raw = asRecord(tool.rawOutput);
        const refs = [
          readTrimmedString(raw?.['id']),
          readTrimmedString(raw?.['artifactId']),
          readTrimmedString(args?.['path']),
          readTrimmedString(args?.['workspacePath']),
          readTrimmedString(args?.['title']),
        ].filter((value): value is string => Boolean(value));
        const matched = matchStageArtifacts(refs, artifacts)[0];
        if (matched) loggedArtifactIds.add(matched.id);
        const title = matched
          ? artifactDisplayName(matched)
          : (readTrimmedString(args?.['title']) ??
            readTrimmedString(args?.['path']) ??
            readTrimmedString(tool.title) ??
            'Artifact');
        const detail =
          matched?.kind ?? readTrimmedString(args?.['kind']) ?? undefined;
        entries.push({
          id: `tool-${tool.callId}`,
          timestamp,
          kind: 'artifact',
          actor: 'artifact',
          title,
          ...(detail ? { detail } : {}),
          ...(matched ? { artifactId: matched.id } : {}),
        });
        continue;
      }

      if (tool.toolName === 'update_goal' || tool.toolName === 'set_goal') {
        if (tool.status !== 'completed') continue;
        const status = readTrimmedString(args?.['status']);
        const detail =
          readTrimmedString(args?.['reason']) ?? status ?? undefined;
        const title =
          readTrimmedString(args?.['objective']) ??
          goalSnapshot?.goal?.objective ??
          readTrimmedString(tool.title) ??
          'Goal';
        entries.push({
          id: `tool-${tool.callId}`,
          timestamp,
          kind: 'goal',
          actor: 'goal',
          title,
          ...(detail ? { detail } : {}),
          ...(status ? { status } : {}),
        });
        continue;
      }

      if (isSubAgentToolCall(tool)) {
        const actor = readTrimmedString(args?.['subagent_type']) ?? 'agent';
        const title =
          readTrimmedString(tool.title) ??
          readTrimmedString(args?.['description']) ??
          'Agent';
        entries.push({
          id: `tool-${tool.callId}`,
          timestamp,
          kind: 'agent',
          actor,
          title,
          status: tool.status,
        });
      }
    }
  }

  // Fallback for compacted / restored sessions where transcript tool calls are sparse.
  const goal = goalSnapshot?.goal;
  if (goal && !entries.some((entry) => entry.kind === 'goal')) {
    entries.push({
      id: `goal-${goal.goalId}`,
      timestamp: goal.createdAt,
      kind: 'goal',
      actor: 'goal',
      title: goal.objective,
      ...(goal.lastReason ? { detail: goal.lastReason } : {}),
      status: goal.status,
    });
  }
  for (const stage of stages) {
    if (!loggedStageIds.has(stage.id)) {
      const detail =
        readTrimmedString(stage.summary) ??
        readTrimmedString(stage.description);
      entries.push({
        id: `stage-${stage.id}`,
        kind: 'stage',
        actor: 'stage',
        title: stage.subject,
        ...(detail ? { detail } : {}),
        stageId: stage.id,
        status: stage.status,
      });
    }
    const pendingAction = readTrimmedString(stage.pendingAction);
    if (
      pendingAction &&
      goal?.status !== 'complete' &&
      !loggedGateKeys.has(`${stage.id}\0${pendingAction}`)
    ) {
      entries.push({
        id: `gate-${stage.id}`,
        kind: 'gate',
        actor: 'gate',
        title: stage.subject,
        detail: pendingAction,
        stageId: stage.id,
        status: 'attention',
      });
    }
  }

  for (const artifact of artifacts) {
    if (loggedArtifactIds.has(artifact.id)) continue;
    const timestamp = parseTimestamp(artifact.updatedAt);
    entries.push({
      id: `artifact-${artifact.id}`,
      ...(timestamp !== undefined ? { timestamp } : {}),
      kind: 'artifact',
      actor: 'artifact',
      title: artifactDisplayName(artifact),
      detail: artifact.kind,
      artifactId: artifact.id,
    });
  }

  return entries.map((entry, index) => ({
    ...entry,
    seq: index + 1,
  }));
}

function snapshotSignature(
  todos: readonly TodoItem[],
  pendingIds: ReadonlySet<string>,
): string {
  return todos
    .map(
      (todo) =>
        `${todo.id}:${todo.status}:${pendingIds.has(todo.id) ? '1' : '0'}`,
    )
    .join('|');
}

export function buildGoalStageTimelineFrames(
  messages: readonly Message[],
  stages: readonly DaemonSessionGoalStage[],
  adaptedTodos: readonly TodoItem[],
  pendingActionStageIds: ReadonlySet<string>,
): GoalStageTimelineFrame[] {
  if (adaptedTodos.length === 0) return [];

  const todoById = new Map(adaptedTodos.map((todo) => [todo.id, todo]));
  const stageIdBySubject = new Map(
    stages.map((stage) => [stage.subject.trim().toLowerCase(), stage.id]),
  );
  const rawFrames: Array<{
    label: string;
    timestamp?: number;
    todos: TodoItem[];
    pendingActionTodoIds: Set<string>;
    activeStageId?: string;
    signature: string;
  }> = [];

  const statusById = new Map<string, TodoItem['status']>();
  const pendingById = new Set<string>();
  const createdOrder: string[] = [];
  let createdCursor = 0;
  const nextCreatedStageId = () => {
    const todo = adaptedTodos[createdCursor];
    createdCursor += 1;
    return todo?.id;
  };

  const pushFrame = (
    label: string,
    todos: TodoItem[],
    pendingSet: Set<string>,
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

  const buildCurrentTodosFromState = (): TodoItem[] => {
    const visibleIds = new Set(createdOrder);
    return adaptedTodos
      .filter((todo) => visibleIds.has(todo.id))
      .map((todo) => ({
        ...todo,
        status: statusById.get(todo.id) ?? 'pending',
      }));
  };

  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      if (tool.status !== 'completed') continue;
      const timestamp = extractToolTimestamp(tool, message.timestamp);
      if (tool.toolName === 'task_create') {
        if (tool.status !== 'completed') continue;
        const stageId = extractCreatedStageId(
          tool,
          stageIdBySubject,
          nextCreatedStageId,
        );
        if (!stageId || !todoById.has(stageId)) continue;
        if (!createdOrder.includes(stageId)) createdOrder.push(stageId);
        statusById.set(stageId, 'pending');
        const label = todoById.get(stageId)?.content ?? stageId;
        pushFrame(
          label,
          buildCurrentTodosFromState(),
          pendingById,
          timestamp,
          stageId,
        );
      } else if (tool.toolName === 'task_update') {
        const stageId =
          readTrimmedString(tool.args?.['taskId']) ??
          readTrimmedString(tool.args?.['id']);
        if (!stageId || !todoById.has(stageId)) continue;
        if (!createdOrder.includes(stageId)) createdOrder.push(stageId);
        const nextStatus = readStageStatus(tool.args?.['status']);
        if (nextStatus) {
          statusById.set(stageId, nextStatus);
        }
        const metadata = asRecord(tool.args?.['metadata']);
        if (metadata && 'pendingAction' in metadata) {
          const pendingAction = readTrimmedString(metadata['pendingAction']);
          if (pendingAction) {
            pendingById.add(stageId);
          } else {
            pendingById.delete(stageId);
          }
        }
        const label = todoById.get(stageId)?.content ?? stageId;
        pushFrame(
          label,
          buildCurrentTodosFromState(),
          pendingById,
          timestamp,
          stageId,
        );
      }
    }
  }

  // Deterministic milestone fallback when transcript doesn't contain granular mutations.
  if (rawFrames.length < 2) {
    rawFrames.length = 0;
    const firstProgressedIndex = adaptedTodos.findIndex(
      (todo) => todo.status !== 'pending',
    );
    const initialTodos = adaptedTodos.map((todo, idx) => ({
      ...todo,
      status: (idx === firstProgressedIndex
        ? 'in_progress'
        : 'pending') as TodoItem['status'],
    }));
    const initialStage =
      firstProgressedIndex >= 0
        ? adaptedTodos[firstProgressedIndex]!
        : adaptedTodos[0]!;
    pushFrame(
      initialStage.content,
      initialTodos,
      new Set<string>(),
      undefined,
      initialStage.id,
    );

    for (let i = 0; i < adaptedTodos.length; i += 1) {
      const stage = adaptedTodos[i]!;
      if (stage.status === 'pending') continue;
      const nextProgressedIndex = adaptedTodos.findIndex(
        (todo, idx) => idx > i && todo.status !== 'pending',
      );
      const milestoneTodos = adaptedTodos.map((todo, idx) => {
        if (todo.status === 'pending') {
          return { ...todo, status: 'pending' as const };
        }
        if (idx <= i) return { ...todo, status: todo.status };
        if (idx === nextProgressedIndex) {
          return { ...todo, status: 'in_progress' as const };
        }
        return { ...todo, status: 'pending' as const };
      });
      const milestonePending = new Set<string>();
      for (let j = 0; j <= i; j += 1) {
        const todo = adaptedTodos[j]!;
        if (
          pendingActionStageIds.has(todo.id) &&
          milestoneTodos[j]!.status === todo.status
        ) {
          milestonePending.add(todo.id);
        }
      }
      pushFrame(
        stage.content,
        milestoneTodos,
        milestonePending,
        undefined,
        stage.id,
      );
    }
  }

  // Always guarantee the final frame matches exact live state.
  const liveSignature = snapshotSignature(adaptedTodos, pendingActionStageIds);
  const liveLabel =
    adaptedTodos.find((todo) => pendingActionStageIds.has(todo.id))?.content ??
    adaptedTodos.find((todo) => todo.status === 'in_progress')?.content ??
    adaptedTodos.at(-1)?.content ??
    'Live';
  const liveTodos = adaptedTodos.map((todo) => ({ ...todo }));
  if (rawFrames.at(-1)?.signature === liveSignature) {
    rawFrames[rawFrames.length - 1] = {
      ...rawFrames[rawFrames.length - 1]!,
      todos: liveTodos,
      pendingActionTodoIds: new Set(pendingActionStageIds),
    };
  } else {
    rawFrames.push({
      label: liveLabel,
      todos: liveTodos,
      pendingActionTodoIds: new Set(pendingActionStageIds),
      signature: liveSignature,
    });
  }

  return rawFrames.map((frame, index) => ({
    index,
    label: frame.label,
    ...(frame.timestamp !== undefined ? { timestamp: frame.timestamp } : {}),
    todos: frame.todos,
    pendingActionTodoIds: frame.pendingActionTodoIds,
    ...(frame.activeStageId ? { activeStageId: frame.activeStageId } : {}),
  }));
}
