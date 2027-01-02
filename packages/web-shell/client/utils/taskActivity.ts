import type { ACPToolCall, Message } from '../adapters/types';
import {
  backgroundShellTaskId,
  isBackgroundSubAgentToolCall,
} from '../adapters/toolClassification';
import {
  getWaitReason,
  isActiveToolStatus,
  isShellToolName,
  isWorkflowToolName,
  truncateText,
} from '../components/messages/toolFormatting';
import { isAutomaticTriggerSource } from './automatic-trigger.js';

function isBackgroundTaskToolCall(tool: ACPToolCall): boolean {
  const name = tool.toolName.toLowerCase();
  if (name === 'monitor' || name === 'workflow' || name === 'video_gen')
    return true;
  if (backgroundShellTaskId(tool) !== undefined) return true;
  if (tool.args?.is_background !== true) return false;
  return (
    name === 'shell' ||
    name === 'bash' ||
    name === 'run_shell_command' ||
    name === 'exec'
  );
}

/** Walk every background task tool call in the transcript, in order. */
function forEachBackgroundTaskToolCall(
  messages: readonly Message[],
  visitTool: (tool: ACPToolCall) => void,
): void {
  const visit = (tools: readonly ACPToolCall[]) => {
    for (const tool of tools) {
      if (
        isBackgroundTaskToolCall(tool) ||
        isBackgroundSubAgentToolCall(tool)
      ) {
        visitTool(tool);
      }
      if (tool.subTools) visit(tool.subTools);
    }
  };
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    visit(message.tools);
  }
}

/**
 * Change-detection key only. `callId` is unconstrained text, so the
 * rendering is not injective and the key must never be parsed back —
 * ask {@link hasActiveTaskActivity} for the activity fact instead.
 */
export function getTaskActivityKey(messages: readonly Message[]): string {
  const parts: string[] = [];
  forEachBackgroundTaskToolCall(messages, (tool) => {
    parts.push(`${tool.callId}:${tool.status}`);
  });
  // A restored wait can outlive a shell whose launch is outside the loaded
  // history. Request a snapshot without treating the wait as a running task.
  if (!parts.length && hasActiveTimedWait(messages)) return 'wait';
  return parts.join('|');
}

/**
 * Whether any background task tool call is still running.
 *
 * Derived from the same walk as the key rather than by re-parsing it: a
 * callId containing `:in_progress|` renders a key that any such regex
 * reads as active, which pins both polling stop conditions open for the
 * life of the view.
 */
export function hasActiveTaskActivity(
  messages: readonly Message[],
  options: { workflowsEnabled?: boolean } = {},
): boolean {
  // With the workflows endpoint off, the hook polls `getTasks()`, whose
  // response structurally excludes workflow tasks — so a live workflow call
  // could never appear in a snapshot, and holding activity open on it makes
  // BOTH stop conditions unsatisfiable: the poll then runs every 3s for the
  // rest of the run (foreground runs cap at 30 minutes). Workflow calls are
  // simply unobservable in that mode, so they do not count.
  const countsWorkflows = options.workflowsEnabled === true;
  let active = false;
  forEachBackgroundTaskToolCall(messages, (tool) => {
    if (tool.status !== 'pending' && tool.status !== 'in_progress') return;
    if (!countsWorkflows && isWorkflowToolName(tool.toolName)) return;
    active = true;
  });
  return active;
}

/**
 * Whether an active foreground timed wait is on screen. Waiting does not
 * create a task, but the wait row may need a fresh task snapshot to resolve
 * a background shell on cold-restored transcripts.
 */
export function hasActiveTimedWait(messages: readonly Message[]): boolean {
  const sleep =
    /^[ \t]*sleep[ \t]+(\d+(?:\.\d+)?|\.\d+)([smhd]?)(?:[ \t]+(?:#[^\r\n]*)?)?(?:[ \t]*\r?\n)?$/;
  const isActiveWaitTool = (tool: ACPToolCall) => {
    if (
      !isActiveToolStatus(tool.status) ||
      tool.status === 'pending' ||
      isBackgroundSubAgentToolCall(tool) ||
      !isShellToolName(tool.toolName) ||
      tool.wasCancelled ||
      tool.endTime != null ||
      tool.executionMode === 'background' ||
      tool.args?.is_background ||
      tool.args?.run_in_background ||
      typeof tool.args?.command !== 'string'
    )
      return false;
    const match = sleep.exec(tool.args.command);
    if (!match) return false;
    const [, value, unit] = match;
    const seconds =
      Number(value) *
      (unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
    if (!Number.isSafeInteger(Math.ceil(seconds)) || value.length > 16)
      return false;
    const description = getWaitReason(tool);
    return (
      description === undefined ||
      truncateText(description, 120) === description
    );
  };
  const checkGroup = (tools: readonly ACPToolCall[]): boolean => {
    const active = tools.filter(
      (tool) =>
        isActiveToolStatus(tool.status) && !isBackgroundSubAgentToolCall(tool),
    );
    if (active.length === 1 && isActiveWaitTool(active[0])) return true;
    return tools.some(
      (tool) => tool.subTools !== undefined && checkGroup(tool.subTools),
    );
  };
  return messages.some(
    (message) => message.role === 'tool_group' && checkGroup(message.tools),
  );
}

function isScheduledTaskToolCall(tool: ACPToolCall): boolean {
  const name = tool.toolName.toLowerCase();
  return (
    name === 'cron_create' || name === 'cron_delete' || name === 'loop_wakeup'
  );
}

/**
 * Change-detection key for cron/loop activity in a session's transcript.
 * Covers tool invocations and cron/loop-triggered user turns so live session
 * scheduled task views re-sync after creates, deletes, wakeups, and fires.
 */
export function getScheduledTaskActivityKey(
  messages: readonly Message[],
): string {
  const parts: string[] = [];
  const visit = (tools: readonly ACPToolCall[]) => {
    for (const tool of tools) {
      if (isScheduledTaskToolCall(tool)) {
        parts.push(`${tool.callId}:${tool.status}`);
      }
      if (tool.subTools) visit(tool.subTools);
    }
  };
  for (const message of messages) {
    if (message.role === 'tool_group') {
      visit(message.tools);
    } else if (
      message.role === 'user' &&
      isAutomaticTriggerSource(message.source)
    ) {
      parts.push(`turn:${message.id}:${message.source}`);
    }
  }
  return parts.join('|');
}
