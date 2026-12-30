/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../methods.js';
import type { STATUS_SCHEMA_VERSION } from './context-status.js';
import type { ServeSessionAgentTaskStatus } from './tasks.js';

/** What the daemon asks of the child, about a live session unless it says so. */
export interface AgentsRequests {
  /**
   * Gives the directive to a background agent that knows the conversation so
   * far. A child may refuse it before the first turn. The daemon asks only
   * between turns.
   */
  [SERVE_CONTROL_EXT_METHODS.sessionForkAgent]: {
    params: { sessionId: string; directive: string };
    result: SessionForkAgentResult;
  };
  /** The agents that the session started, those of an earlier run included. */
  [SERVE_STATUS_EXT_METHODS.sessionAgents]: {
    params: { sessionId: string };
    result: ServeSessionAgentsStatus;
  };
  /** Which agent started which, read from what the child wrote about them. */
  [SERVE_STATUS_EXT_METHODS.sessionAgentTrace]: {
    params: {
      sessionId: string;
      /** Only the tree with this root. At most 500 characters. */
      rootAgentId?: string;
    };
    result: ServeSessionAgentTrace;
  };
  /** The team that the session leads or led. */
  [SERVE_STATUS_EXT_METHODS.sessionTeam]: {
    params: SessionTeamParams;
    result: ServeSessionTeamStatus;
  };
  /** Has the model write an agent definition. No session is involved. */
  [SERVE_CONTROL_EXT_METHODS.workspaceAgentGenerate]: {
    params: {
      /** What the agent is for. At most 4096 characters. */
      description: string;
    };
    result: WorkspaceAgentGenerateResult;
  };
}

export interface SessionForkAgentResult {
  sessionId: string;
  /** The start of the directive, to name the agent by. */
  description: string;
  /** An agent that does not start is an error instead. */
  launched: true;
}

export interface WorkspaceAgentGenerateResult {
  name: string;
  /** When to use the agent. */
  description: string;
  systemPrompt: string;
}

export interface ServeSessionAgentsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  now: number;
  tasks: ServeSessionAgentTaskStatus[];
}

export interface ServeAgentTraceNode {
  agentId: string;
  agentType: string;
  description: string;
  parentSessionId: string;
  parentAgentId: string | null;
  rootAgentId: string;
  toolUseId?: string;
  depth?: number;
  status?: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  createdAt: string;
  lastUpdatedAt?: string;
  lastError?: string;
  lineageState: 'complete' | 'orphaned' | 'cycle';
}

export interface ServeSessionAgentTrace {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  nodes: ServeAgentTraceNode[];
  rootAgentIds: string[];
  warnings: string[];
}

export type SessionTeamParams = {
  sessionId: string;
  /** Without it, the newest team. At most 128 characters. */
  teamName?: string;
  /** Tells a team from a later one with the same name. */
  createdAt?: number;
};

export type ServeSessionTeamLifecycleState =
  | 'live'
  /** Known only from its files. */
  | 'persisted'
  /** The session has no team with the `teamName` any more. */
  | 'ended'
  /** The team with the `teamName` has another `createdAt`. */
  | 'replaced'
  | 'not_found';

export type ServeSessionTeamMemberStatus =
  | 'running'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ServeSessionTeamMember {
  agentId: string;
  name: string;
  isLead: boolean;
  status: ServeSessionTeamMemberStatus;
  agentType?: string;
  model?: string;
  color?: string;
  currentActivity?: string;
  joinedAt?: number;
  lastActivityAt?: number;
  readOnly?: boolean;
  planModeRequired?: boolean;
  sessionId?: string;
}

export type ServeSessionTeamTaskStatus =
  | 'pending'
  | 'in_progress'
  | 'completed';

export type ServeSessionTeamTaskSubmissionState =
  | 'not_submitted'
  | 'submitted'
  | 'rejected';

export type ServeSessionTeamTaskVerificationState =
  | 'unverified'
  | 'pending'
  | 'in_progress'
  | 'passed'
  | 'failed';

export interface ServeSessionTeamTask {
  id: string;
  subject: string;
  description: string;
  activeForm?: string;
  owner?: string;
  status: ServeSessionTeamTaskStatus;
  blocks: string[];
  blockedBy: string[];
  submissionState?: ServeSessionTeamTaskSubmissionState;
  verificationState?: ServeSessionTeamTaskVerificationState;
  submissionSummary?: string;
  verificationSummary?: string;
}

export interface ServeSessionTeamSnapshot {
  name: string;
  description?: string;
  createdAt: number;
  leadAgentId: string;
  leadSessionId?: string;
  members: ServeSessionTeamMember[];
  tasks: ServeSessionTeamTask[];
  updatedAt: number;
}

export interface ServeSessionTeamStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  state: ServeSessionTeamLifecycleState;
  /** Null unless the state is `live` or `persisted`. */
  team: ServeSessionTeamSnapshot | null;
}
