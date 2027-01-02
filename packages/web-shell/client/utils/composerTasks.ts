import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
  SessionAgentRunFrame,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../adapters/types';
import type { ArtifactPanelTab } from '../components/artifacts/ArtifactPanel';
import { formatRuntime } from './formatRuntime';

export function agentTaskAsToolCall(
  task: DaemonSessionAgentTaskStatus,
): ACPToolCall {
  const status =
    task.status === 'running' || task.status === 'paused'
      ? 'in_progress'
      : task.status === 'failed'
        ? 'failed'
        : 'completed';
  return {
    callId: task.toolUseId ?? task.id,
    toolName: 'agent',
    title: `Agent: ${task.label}`,
    status,
    args: {
      description: task.description,
      ...(task.prompt ? { prompt: task.prompt } : {}),
      ...(task.subagentType ? { subagent_type: task.subagentType } : {}),
      run_in_background: task.isBackgrounded,
    },
    rawOutput: {
      type: 'task_execution',
      subagentName: task.subagentType,
      status: task.status,
    },
    startTime: task.startTime,
    ...(task.endTime !== undefined ? { endTime: task.endTime } : {}),
  };
}

function visitToolCalls(
  messages: readonly Message[],
  visitor: (tool: ACPToolCall) => boolean | void,
): boolean {
  const visit = (tools: readonly ACPToolCall[]): boolean => {
    for (const tool of tools) {
      if (visitor(tool) === true) return true;
      if (tool.subTools && visit(tool.subTools)) return true;
    }
    return false;
  };
  for (const message of messages) {
    if (message.role === 'tool_group' && visit(message.tools)) return true;
  }
  return false;
}

export function findToolCall(
  messages: readonly Message[],
  callId: string,
): ACPToolCall | undefined {
  let match: ACPToolCall | undefined;
  visitToolCalls(messages, (tool) => {
    if (tool.callId === callId) {
      match = tool;
      return true;
    }
    return false;
  });
  return match;
}

export function indexToolCallsById(
  messages: readonly Message[],
): ReadonlyMap<string, ACPToolCall> {
  const index = new Map<string, ACPToolCall>();
  visitToolCalls(messages, (tool) => {
    if (!index.has(tool.callId)) index.set(tool.callId, tool);
  });
  return index;
}

export function resolveAgentTaskTool(
  task: DaemonSessionAgentTaskStatus,
  toolCallsById: ReadonlyMap<string, ACPToolCall>,
): ACPToolCall {
  return (
    (task.toolUseId ? toolCallsById.get(task.toolUseId) : undefined) ??
    agentTaskAsToolCall(task)
  );
}

interface RemoteRunChipTask {
  kind: 'remote-run';
  id: string;
  label: string;
  status: 'queued' | 'running' | 'awaiting_approval';
}

/** Background work of this session, its sends, and its managed-host runs. */
export type ComposerChipTask =
  | DaemonSessionTaskWithWorkflowStatus
  | DaemonSessionSubSessionTaskStatus
  | RemoteRunChipTask;

export function getRemoteRunChipTasks(
  runs: readonly SessionAgentRunFrame[],
): RemoteRunChipTask[] {
  const tasks: RemoteRunChipTask[] = [];
  for (const { executionMode, runId, author, status } of runs) {
    if (
      executionMode === 'managed-host' &&
      (status === 'queued' ||
        status === 'running' ||
        status === 'awaiting_approval')
    ) {
      tasks.push({ kind: 'remote-run', id: runId, label: author.name, status });
    }
  }
  return tasks;
}

function isBackgroundShellTask(task: ComposerChipTask): boolean {
  return task.kind === 'shell' && task.isBackgrounded !== false;
}

export function isBackgroundChipTask(task: ComposerChipTask): boolean {
  if (task.kind === 'monitor') return true;
  if (task.kind === 'shell') return isBackgroundShellTask(task);
  if (task.kind === 'agent' || task.kind === 'workflow') {
    return task.isBackgrounded === true;
  }
  return false;
}

export function isActiveBackgroundTask(task: ComposerChipTask): boolean {
  return (
    isBackgroundChipTask(task) &&
    !(task.kind === 'agent' && task.isIdle === true)
  );
}

/**
 * Tasks that belong to THIS session's live background state — what the
 * composer chip row draws from and the environment panel lists.
 *
 * Agent tasks have their own surfaces, and retained workflow runs are
 * history: `getWorkflowTasks()` merges the project's saved snapshots into
 * the same list, so without the `isHistorical` exclusion a project with
 * saved runs would list every one of them as this session's work. Consumers that
 * genuinely want the history (the workflow details provider, the tasks
 * dialog) read the unfiltered list instead.
 */
export function isComposerTask(
  task: DaemonSessionTaskWithWorkflowStatus,
): task is Exclude<DaemonSessionTaskWithWorkflowStatus, { kind: 'agent' }> {
  if (task.kind === 'agent') return false;
  if (task.kind === 'shell') return isBackgroundShellTask(task);
  return !(task.kind === 'workflow' && task.isHistorical === true);
}

/** The kinds the composer chip row groups live tasks under, in display order. */
export type ComposerTaskChipKind =
  | 'workflow'
  | 'agent'
  | 'session'
  | 'shell'
  | 'monitor';

export interface ComposerTaskChipGroup {
  kind: ComposerTaskChipKind;
  tasks: ComposerChipTask[];
}

const CHIP_KIND_ORDER: readonly ComposerTaskChipKind[] = [
  'workflow',
  'agent',
  'session',
  'shell',
  'monitor',
];

function chipKindFor(
  task: ComposerChipTask,
  includeAgents: boolean,
): ComposerTaskChipKind | undefined {
  if (task.kind === 'remote-run') return 'session';
  // A message sent to another session: shown until its turn there ends.
  if (task.kind === 'session') {
    return task.status === 'running' ? 'session' : undefined;
  }
  if (task.kind === 'agent') {
    // Foreground agents block the turn and live in the transcript; only
    // background ones are "running beside the chat". A paused agent is parked
    // (it is retained for the whole session), so it gets no chip: it would pin
    // a stale count. It stays in the environment panel's subagents section.
    return includeAgents &&
      isActiveBackgroundTask(task) &&
      task.status === 'running'
      ? 'agent'
      : undefined;
  }
  if (!isComposerTask(task)) return undefined;
  // Only unfinished work gets a chip: a run that ended drops out, so the row
  // never turns into a pile of "done" leftovers. A paused workflow is still
  // unfinished — it waits for the user to resume it.
  const live =
    task.status === 'running' ||
    task.status === 'pausing' ||
    (task.kind === 'workflow' && task.status === 'paused');
  return live ? task.kind : undefined;
}

/**
 * Group this session's unfinished background tasks for the chip row above
 * the composer. Finished tasks are left out on purpose: once a run settles
 * its chip disappears, and the run stays reachable from the transcript, the
 * environment panel and the tasks dialog.
 */
export function getComposerTaskChipGroups(
  tasks: readonly ComposerChipTask[],
  options: { includeAgents: boolean },
): ComposerTaskChipGroup[] {
  const byKind = new Map<ComposerTaskChipKind, ComposerChipTask[]>();
  for (const task of tasks) {
    const kind = chipKindFor(task, options.includeAgents);
    if (!kind) continue;
    const group = byKind.get(kind);
    if (group && task.kind === 'session') {
      const index = group.findIndex(
        (entry) =>
          entry.kind === 'session' &&
          entry.workspaceCwd === task.workspaceCwd &&
          entry.sessionId === task.sessionId,
      );
      const existing = group[index];
      if (existing?.kind === 'session') {
        const waitingForInput =
          existing.waitingForInput === true || task.waitingForInput === true;
        const trackingStatus =
          existing.trackingStatus === 'lost-contact' ||
          task.trackingStatus === 'lost-contact'
            ? 'lost-contact'
            : (existing.trackingStatus ?? task.trackingStatus);
        if (
          waitingForInput !== existing.waitingForInput ||
          trackingStatus !== existing.trackingStatus
        ) {
          group[index] = {
            ...existing,
            waitingForInput,
            ...(trackingStatus !== undefined ? { trackingStatus } : {}),
          };
        }
        continue;
      }
    }
    if (group) group.push(task);
    else byKind.set(kind, [task]);
  }
  return CHIP_KIND_ORDER.flatMap((kind) => {
    const group = byKind.get(kind);
    return group ? [{ kind, tasks: group }] : [];
  });
}

// The daemon rejects side questions longer than core's BTW_MAX_INPUT_LENGTH
// (the SDK does not export it); the composed question must fit the same cap.
const EXPLAIN_QUESTION_MAX_LENGTH = 4096;
const EXPLAIN_LABEL_MAX = 400;
const EXPLAIN_DESCRIPTION_MAX = 400;
const EXPLAIN_COMMAND_MAX = 500;
const EXPLAIN_PROMPT_MAX = 1200;
const EXPLAIN_ACTIVITY_COUNT = 5;
const EXPLAIN_ACTIVITY_MAX = 160;
const EXPLAIN_LOG_COUNT = 5;
const EXPLAIN_LOG_MAX = 200;

function explainExcerpt(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  // A cut through a surrogate pair would strand a lone surrogate in the
  // JSON payload; drop it like the session-title tail does.
  return `${trimmed.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

// The panel echo and the aria label are UI text: a shell's label is now its
// model-authored description (falling back to the full command), both of which
// are unbounded, so display labels stay capped at 120 chars.
const EXPLAIN_DISPLAY_LABEL_MAX = 120;

export function explainDisplayLabel(label: string): string {
  return explainExcerpt(label, EXPLAIN_DISPLAY_LABEL_MAX);
}

function taskExplainFacts(task: DaemonSessionTaskWithWorkflowStatus): string {
  const lines = [`Kind: ${task.kind}`];
  // The daemon sets a shell's label to its description (falling back to its
  // command). Both Description and Command are emitted below, so skip Label
  // whenever it duplicates either to avoid spending the excerpt budget twice.
  if (
    !(
      task.kind === 'shell' &&
      (task.label === task.command || task.label === task.description)
    )
  ) {
    lines.push(`Label: ${explainExcerpt(task.label, EXPLAIN_LABEL_MAX)}`);
  }
  lines.push(
    `Status: ${task.status}`,
    `Elapsed: ${formatRuntime(task.runtimeMs)}`,
  );
  // Shells carry a caller-supplied description (falling back to the command)
  // and monitors use their description as the display label; emit Description
  // only when it adds a distinct fact beyond Command / Label.
  const displayLabel =
    task.kind === 'shell'
      ? task.command
      : task.kind === 'monitor'
        ? task.description
        : task.label;
  if (task.description && task.description !== displayLabel) {
    lines.push(
      `Description: ${explainExcerpt(task.description, EXPLAIN_DESCRIPTION_MAX)}`,
    );
  }
  switch (task.kind) {
    case 'shell':
      lines.push(
        `Command: ${explainExcerpt(task.command, EXPLAIN_COMMAND_MAX)}`,
      );
      lines.push(`Working directory: ${task.cwd}`);
      break;
    case 'monitor':
      lines.push(
        `Command: ${explainExcerpt(task.command, EXPLAIN_COMMAND_MAX)}`,
      );
      lines.push(`Events observed: ${task.eventCount}`);
      break;
    case 'agent':
      if (task.subagentType) lines.push(`Agent type: ${task.subagentType}`);
      if (task.prompt) {
        lines.push(
          `Task prompt: ${explainExcerpt(task.prompt, EXPLAIN_PROMPT_MAX)}`,
        );
      }
      for (const activity of (task.recentActivities ?? []).slice(
        -EXPLAIN_ACTIVITY_COUNT,
      )) {
        lines.push(
          `Recent activity: ${explainExcerpt(
            `${activity.name}: ${activity.description}`,
            EXPLAIN_ACTIVITY_MAX,
          )}`,
        );
      }
      break;
    case 'workflow':
      if (task.currentPhase) lines.push(`Current phase: ${task.currentPhase}`);
      lines.push(
        `Agents completed: ${task.agentsCompleted}/${task.agentsDispatched}`,
      );
      if (task.pendingApprovalCount > 0) {
        lines.push(`Pending approvals: ${task.pendingApprovalCount}`);
      }
      for (const log of task.recentLogs.slice(-EXPLAIN_LOG_COUNT)) {
        lines.push(`Recent log: ${explainExcerpt(log, EXPLAIN_LOG_MAX)}`);
      }
      break;
  }
  return lines.join('\n');
}

/**
 * Compose the side question the composer's "?" affordance asks about a
 * background task. The facts come from the client's task snapshot; the
 * forked side-question agent adds the conversation context the snapshot
 * cannot carry (why the task was started). Fact labels stay English — they
 * are model input, not UI text — while the instruction follows the UI
 * language so the answer does too.
 */
export function buildTaskExplainQuestion(
  task: DaemonSessionTaskWithWorkflowStatus,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  let facts = taskExplainFacts(task);
  const overhead = t('tasks.explain.question', { facts: '' }).length;
  const budget = EXPLAIN_QUESTION_MAX_LENGTH - overhead;
  if (facts.length > budget) {
    facts = `${facts
      .slice(0, Math.max(budget - 1, 0))
      .replace(/[\uD800-\uDBFF]$/, '')}…`;
  }
  return t('tasks.explain.question', { facts });
}

export function sessionTabId(
  task: Pick<
    Extract<ArtifactPanelTab, { kind: 'session' }>,
    'sessionId' | 'workspaceCwd' | 'remote'
  >,
): string {
  if (!task.remote) return `session:${task.sessionId}`;
  const identity = JSON.stringify([
    task.remote.origin,
    task.workspaceCwd,
    task.remote.workspaceGeneration,
    task.sessionId,
  ]);
  // The session panel also uses this key in the daemon's client ID header.
  return `remote-session:${bytesToHex(sha256(identity))}`;
}

export function sessionTabIdForTask(
  tabs: readonly ArtifactPanelTab[],
  task: Pick<
    Extract<ArtifactPanelTab, { kind: 'session' }>,
    'sessionId' | 'workspaceCwd' | 'remote'
  >,
): string {
  const existing = tabs.find(
    (tab) =>
      tab.kind === 'session' &&
      tab.sessionId === task.sessionId &&
      tab.workspaceCwd === task.workspaceCwd &&
      (task.remote
        ? tab.remote?.origin === task.remote.origin &&
          tab.remote?.workspaceGeneration === task.remote.workspaceGeneration
        : !tab.remote),
  );
  if (existing) return existing.id;
  const base = sessionTabId(task);
  if (!tabs.some((tab) => tab.id === base)) return base;
  const identity = JSON.stringify([
    task.remote?.origin ?? '',
    task.workspaceCwd,
    task.remote?.workspaceGeneration ?? '',
    task.sessionId,
  ]);
  return `${base}:${bytesToHex(sha256(identity))}`;
}

/** The tabs a view locked to one workspace shows. */
export function lockedWorkspaceTabs(
  tabs: ArtifactPanelTab[],
  lockedWorkspaceCwd: string | undefined,
): ArtifactPanelTab[] {
  if (!lockedWorkspaceCwd) return tabs;
  return tabs.filter(
    (tab) =>
      (tab.kind !== 'session' ||
        tab.repliedHere ||
        tab.workspaceCwd === lockedWorkspaceCwd) &&
      (tab.kind !== 'sub_sessions' || tab.workspaceCwd === lockedWorkspaceCwd),
  );
}

export function findComposerTaskTab(
  tabs: readonly ArtifactPanelTab[],
  task: ComposerChipTask,
  sourceSessionId?: string,
  activeTabId?: string | null,
): ArtifactPanelTab | undefined {
  if (!sourceSessionId) return undefined;
  let ids: string[];
  switch (task.kind) {
    case 'remote-run':
    case 'workflow':
      return undefined;
    case 'session': {
      if (task.daemonLink) {
        const generation = task.workspaceGeneration;
        if (!generation) return undefined;
        return tabs.find(
          (tab) =>
            (activeTabId === undefined || tab.id === activeTabId) &&
            tab.kind === 'session' &&
            tab.sessionId === task.sessionId &&
            tab.remote?.workspaceGeneration === generation,
        );
      }
      return tabs.find(
        (tab) =>
          (activeTabId === undefined || tab.id === activeTabId) &&
          tab.kind === 'session' &&
          !tab.remote &&
          tab.sessionId === task.sessionId &&
          tab.workspaceCwd === task.workspaceCwd,
      );
    }
    case 'shell':
      ids = [`shell:${task.id}`, `background:${sourceSessionId}:${task.id}`];
      break;
    case 'monitor':
      ids = [`monitor:${task.id}`, `background:${sourceSessionId}:${task.id}`];
      break;
    case 'agent': {
      ids = [
        `subagent:${sourceSessionId}:${task.id}`,
        `background:${sourceSessionId}:${task.id}`,
      ];
      if (task.toolUseId) {
        ids.push(
          `subagent:${sourceSessionId}:${task.toolUseId}`,
          `background:${sourceSessionId}:${task.toolUseId}`,
        );
      }
      break;
    }
  }
  const taskTabKind = task.kind === 'agent' ? 'subagent' : task.kind;
  return tabs.find(
    (tab) =>
      (activeTabId === undefined || tab.id === activeTabId) &&
      (tab.kind === taskTabKind ||
        (tab.kind === 'pending' && tab.targetKind === taskTabKind)) &&
      ids.includes(tab.id),
  );
}
