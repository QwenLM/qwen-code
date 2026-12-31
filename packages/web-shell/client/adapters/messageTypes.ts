/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonBackgroundTurn,
  DaemonSessionArtifactInput,
  DaemonInputAnnotation,
  DaemonInputSourceAnnotation,
  DaemonUserShellStatus,
  QwenAgentMessageMeta,
} from '@qwen-code/sdk/daemon';
import type { components } from '../components/managed/generated/managed-agent-api.js';

export type { DaemonUserShellStatus };

export interface AttachmentPreviewRequest {
  name: string;
  mimeType?: string;
  data?: Blob;
  text?: string;
  workspacePath?: string;
  attachmentId?: string;
}

export type DaemonMessageToolCallStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed';

export type DaemonMessageToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other';

export interface DaemonMessageToolCallLocation {
  file: string;
  line?: number;
}

export interface DaemonMessageToolCallContent {
  type: 'content' | 'diff' | 'terminal';
  content?: { type: string; text?: string; [key: string]: unknown };
  path?: string;
  oldText?: string;
  newText?: string;
  terminalId?: string;
}

export interface DaemonMessageToolCall {
  callId: string;
  toolName: string;
  args?: Record<string, unknown>;
  executionMode?: 'foreground' | 'background';
  subagentSessionReady?: boolean;
  backgroundResultPending?: boolean;
  status: DaemonMessageToolCallStatus;
  parentToolCallId?: string;
  /** The producer's own call ID when `callId` is keyed by something else. */
  toolCallId?: string;
  /** Persisted records of this call alone, for occurrence disambiguation. */
  sourceRecordIds?: string[];
  /** Stable producer identity from the daemon tool-block projection only. */
  generatedUiToolCallId?: string;
  title?: string;
  titleIsMachine?: boolean;
  content?: readonly DaemonMessageToolCallContent[];
  rawOutput?: unknown;
  toolResult?: components['schemas']['PublicToolResult'];
  toolDetailsRevision?: number;
  locations?: DaemonMessageToolCallLocation[];
  kind?: DaemonMessageToolKind;
  startTime?: number;
  endTime?: number;
  /** Server execution time in milliseconds; zero is measured, absent is unknown. */
  durationMs?: number;
  snapshotTime?: number;
  subToolTimestamp?: number;
  /** 回答气泡的显示时间，独立于工具耗时。 */
  answerTimestamp?: number;
  wasCancelled?: boolean;
  subContent?: string;
  /**
   * Path-style role identity carried from the transcript block's `agent`
   * field, e.g. `/root/general-purpose` or `/root/security/deps`. This is a
   * readable role path, not a unique execution id: concurrent subagents of the
   * same type share it. Use `callId` (or `parentToolCallId` on child calls) to
   * distinguish parallel executions.
   */
  agentPath?: string;
  subTools?: DaemonMessageToolCall[];
  /** Transcript blocks folded into this tool presentation. */
  sourceBlockIds?: string[];
}

export interface DaemonMessageTodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: 'high' | 'medium' | 'low';
  blockedBy?: string[];
}

/**
 * Who wrote a message when a transcript has more than one assistant voice, as
 * in a conversation several workspace agents work in. Absent in an ordinary
 * session, where the assistant needs no name.
 */
export interface DaemonMessageAuthor {
  name: string;
  /** The agent's own color, when it has one. */
  color?: string;
}

/**
 * Fields shared by every history message. Kept as a base interface so a new
 * cross-cutting field is declared once rather than on each role.
 */
export interface DaemonMessageMeta {
  omittedArtifacts?: Array<{
    artifactId: string;
    title: string;
    reason:
      | 'excluded'
      | 'changed'
      | 'skipped'
      | 'missing'
      | 'denied'
      | 'too_large'
      | 'unsupported'
      | 'reference';
  }>;
  sourceRecordIds?: string[];
  /** Content-part segment id when multiple bubbles share one item record id. */
  segmentId?: string;
  localCommandId?: string;
  backgroundTurn?: DaemonBackgroundTurn;
  /**
   * Admitted prompt this message belongs to, copied from the daemon-stamped
   * `promptId` of the transcript blocks it was built from.
   *
   * Unlike a block id (a per-projection ordinal), this survives a reload: the
   * live stream stamps it on assistant blocks, and a replay stamps it on the
   * user block, which is the same value the turn's persisted record carries.
   * Undefined for locally appended messages the daemon has not echoed yet.
   */
  promptId?: string;
  /**
   * Wall-clock epoch milliseconds when the backing transcript block was first
   * observed, populated from `serverTimestamp ?? clientReceivedAt`. Surfaced
   * as a hover tooltip in the message list. Undefined for synthetic messages
   * that have no backing block.
   */
  timestamp?: number;
  /** Stable transcript blocks folded into this rendered message. */
  sourceBlockIds?: string[];
  author?: DaemonMessageAuthor;
}

export interface DaemonUserMessage extends DaemonMessageMeta {
  id: string;
  role: 'user';
  content: string;
  images?: Array<{
    data: string;
    mimeType: string;
    /** Present when the image is a session attachment; keeps it re-fetchable. */
    attachmentId?: string;
  }>;
  files?: Array<{
    name: string;
    mimeType: string;
    data?: Blob;
    text?: string;
    attachmentId?: string;
  }>;
  inputAnnotations?: DaemonInputAnnotation[];
  /** The other session that sent this message (`/send`, a sub-session launch). */
  sentFrom?: DaemonInputSourceAnnotation;
  source?: string;
  /** `_meta.qwenAgentMessage` of an @-mention (`kind: 'agent_mention'`). */
  agentMessage?: QwenAgentMessageMeta;
}

export interface DaemonAssistantMessage extends DaemonMessageMeta {
  reportedArtifacts?: DaemonSessionArtifactInput[];
  id: string;
  role: 'assistant';
  content: string;
  isStreaming?: boolean;
  /**
   * The block's `meta.source` (such as `slash_command` for command output),
   * or the daemon's `_meta.source` tag — present on the model's reply to a
   * background notification (`background_notification_response`); the
   * turn-collapse ack fold and /copy use it to tell a bookkeeping ack from
   * a substantive reply.
   */
  source?: string;
  /** Identifies subagent output rendered without its parent tool card. */
  parentToolCallId?: string;
  branchRecordId?: string;
  /**
   * Token usage folded onto this assistant block by the daemon SDK reducer
   * (summed when several blocks merge into one message). Summed again across a
   * turn's assistant messages for the per-turn total shown on the fold toggle.
   * Absent on sessions whose agent predates usage stamping.
   */
  usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number };
  /**
   * `_meta.qwenAgentMessage` of a workspace agent's reply in this session
   * (`kind: 'agent_message'`): its run status, error, steps and tokens.
   */
  agentMessage?: QwenAgentMessageMeta;
}

export interface DaemonThinkingMessage extends DaemonMessageMeta {
  id: string;
  role: 'thinking';
  content: string;
  isStreaming?: boolean;
  /** Identifies a subagent's thought rendered without its parent tool card. */
  parentToolCallId?: string;
}

export interface DaemonToolGroupMessage extends DaemonMessageMeta {
  id: string;
  role: 'tool_group';
  tools: DaemonMessageToolCall[];
  /**
   * Thinking folded into this group like a tool (compact mode). Streaming
   * entries carry `isStreaming` so the summary can read "Thinking…" while
   * the model works, then settle to a click-to-expand row when done.
   * `beforeToolCallId` pins each thought to the tool that follows it so the
   * group renders in the original interleaved order; thoughts without one
   * trail the last tool.
   */
  thoughts?: Array<{
    id?: string;
    content: string;
    isStreaming?: boolean;
    beforeToolCallId?: string;
    parentToolCallId?: string;
    sourceRecordIds?: string[];
    segmentId?: string;
  }>;
}

export interface DaemonPlanMessage extends DaemonMessageMeta {
  id: string;
  role: 'plan';
  todos: DaemonMessageTodoItem[];
}

export interface DaemonSystemMessage extends DaemonMessageMeta {
  id: string;
  role: 'system';
  content: string;
  variant: 'info' | 'error' | 'warning';
  retryable?: boolean;
  source?: string;
  data?: unknown;
  images?: Array<{ data: string; mimeType: string }>;
  files?: Array<{
    name: string;
    mimeType: string;
    attachmentId?: string;
  }>;
}

export interface DaemonUserShellMessage extends DaemonMessageMeta {
  id: string;
  role: 'user_shell';
  command: string;
  output: string;
  cwd?: string;
  status?: DaemonUserShellStatus;
  exitCode?: number | null;
  signal?: number | string | null;
  aborted?: boolean;
  timedOut?: boolean;
  truncated?: boolean;
  durationMs?: number;
  originatorClientId?: string;
  executionId?: string;
  error?: string;
}

export interface DaemonBtwMessage extends DaemonMessageMeta {
  id: string;
  role: 'btw';
  question: string;
  answer: string;
  isPending: boolean;
  /** Set when the question explains a background task, so the task's detail
   * panel can mirror the answer in place. Absent for typed /btw. */
  taskId?: string;
}

export interface DaemonInsightProgressMessage extends DaemonMessageMeta {
  id: string;
  role: 'insight_progress';
  stage: string;
  progress: number;
  detail?: string;
}

export interface DaemonInsightReadyMessage extends DaemonMessageMeta {
  id: string;
  role: 'insight_ready';
  path: string;
}

export interface DaemonInsightErrorMessage extends DaemonMessageMeta {
  id: string;
  role: 'insight_error';
  error: string;
}

export type DaemonMessage =
  | DaemonUserMessage
  | DaemonAssistantMessage
  | DaemonThinkingMessage
  | DaemonToolGroupMessage
  | DaemonPlanMessage
  | DaemonSystemMessage
  | DaemonUserShellMessage
  | DaemonBtwMessage
  | DaemonInsightProgressMessage
  | DaemonInsightReadyMessage
  | DaemonInsightErrorMessage;
