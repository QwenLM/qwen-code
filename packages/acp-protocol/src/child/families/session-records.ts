/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SERVE_CONTROL_EXT_METHODS } from '../methods.js';

/**
 * What the daemon has the child write into the transcript of a live session
 * about work that was done elsewhere.
 */
export interface SessionRecordsRequests {
  /**
   * A sub-session or another worker of the daemon is done. The child records
   * it and then starts a turn on it by itself, or has a running turn take it
   * in.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification]: {
    params: { sessionId: string } & BridgeBackgroundNotification;
    result: SessionBackgroundNotificationResult;
  };
  /**
   * What the user said to agents in the session, or what one of them said. It
   * starts no turn; the model reads it in the next one. A child that cannot
   * keep such records answers with `errorKind: 'managed_session_unsupported'`.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionExternalRecord]: {
    params: SessionExternalRecordRequest;
    result: SessionExternalRecordResponse;
  };
}

/** A daemon-owned worker completion injected into its parent session. */
export type BridgeBackgroundNotification = {
  /** At most 8192 characters. */
  displayText: string;
  /** At most 32768 characters. */
  modelText: string;
  /** Sending it again under the same id does nothing. At most 256 characters. */
  taskId: string;
  status: 'completed' | 'failed' | 'cancelled';
  kind: 'agent';
  /** The tool call that started the worker. At most 256 characters. */
  toolUseId?: string;
  /** Not blank. At most 256 characters. */
  label?: string;
  fromSession?: { sessionId: string; workspaceCwd: string };
  /**
   * What the session had sent to `fromSession`, for the model. `modelText` has
   * to be a `<task-notification>` element then. At most 65536 characters.
   */
  sentMessageContext?: string;
};

export interface SessionBackgroundNotificationResult {
  sessionId: string;
  /** Whether it is in the transcript. */
  accepted: boolean;
}

export type SessionExternalRecordRequest =
  | {
      sessionId: string;
      kind: 'agent_mention';
      /** Idempotency key; a repeated key returns the first result. */
      recordKey: string;
      /** Text the main model reads (already enveloped by the daemon). */
      modelText: string;
      payload: AgentMentionRecordPayload;
    }
  | {
      sessionId: string;
      kind: 'agent_message';
      recordKey: string;
      modelText: string;
      payload: AgentMessageRecordPayload;
    };

export interface SessionExternalRecordResponse {
  sessionId: string;
  /** uuid of the written record (the read cursor anchor). */
  recordId: string;
  /** False when the record already existed for this recordKey. */
  created: boolean;
  /**
   * True when a main-model turn was running: the child holds the record and
   * writes it once the turn settles; `recordId` is then empty, so the caller
   * must not advance a read cursor to it.
   */
  deferred?: boolean;
}

/** What the user, or an agent, said to agents. */
export interface AgentMentionRecordPayload {
  displayText: string;
  /** Agent ids the message addressed. */
  mentionedAgentIds: string[];
  /** UTF-16 position of the selected Codex chip in displayText, retained for retries. */
  codexOffset?: number;
  /** Squad ids the message addressed (each runs its leader in squad mode). */
  mentionedSquadIds?: string[];
  /** Author when an agent (not the user) posted the message. */
  author?: SessionAgentAuthor;
  /** Why some addressed squads were not started (leader unavailable). */
  error?: string;
  /** Set when the message went to another session instead: where it went. */
  sentTo?: SessionMessageTarget;
  /** Bounded remote target and continuation metadata for host-orchestrated turns. */
  remoteTarget?: AgentMentionRemoteTarget;
  /** Whether to inject this record into the main model's context (default true). */
  includeInModelContext?: boolean;
}

/** One agent's finished reply, or its failure. */
export interface AgentMessageRecordPayload {
  /** Markdown shown in the UI. */
  displayText: string;
  author: SessionAgentAuthor;
  runId: string;
  status: 'completed' | 'failed' | 'cancelled' | 'offline' | 'indeterminate';
  error?: string;
  steps?: SessionAgentStep[];
  /** Native session the reply came from (resume pointer), for diagnostics. */
  nativeSessionId?: string;
  /** Tokens the run spent, when the program reports it. */
  totalTokens?: number;
  /** Optional timing and token usage breakdown for trace / latency views. */
  startedAt?: string | number;
  endedAt?: string | number;
  durationMs?: number;
  usage?: AgentMessageTokenUsage;
  /** The record uuid that triggered this run (the mention or agent message). */
  triggerRecordId?: string;
  /** Set on a squad leader's empty reply. */
  squadOutcome?: 'no_action';
  /** Whether to inject this record into the main model's context (default true). */
  includeInModelContext?: boolean;
}

export interface SessionAgentAuthor {
  agentId: string;
  name: string;
  color?: string;
  program?: 'qwen' | 'claude' | 'codex';
  /** Runtime the agent ran on: 'local' or a host id. */
  runtimeId?: string;
  /** Set when the agent ran as the leader of this squad. */
  squadName?: string;
  /** Set on a member's reply its squad's leader was waiting on. */
  memberSquadName?: string;
}

export interface SessionAgentStep {
  /** Stable id within the run (tool call id when the program has one). */
  id: string;
  title: string;
  status: 'running' | 'completed' | 'failed';
}

export interface AgentMessageTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  thoughtTokens?: number;
  cachedReadTokens?: number;
}

export interface SessionMessageTarget {
  sessionId: string;
  workspaceCwd: string;
  title?: string;
}

/** Lets a host pick up a conversation from the transcript alone. */
export interface AgentMentionRemoteTarget {
  targetKey: string;
  displayName: string;
  remoteSessionId?: string;
  remotePromptId?: string;
  workspaceCwd?: string;
  instanceLabel?: string;
}
