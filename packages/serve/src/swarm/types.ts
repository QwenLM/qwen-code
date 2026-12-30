/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const SWARM_COORDINATOR_NAME = 'coordinator' as const;
export const SWARM_MAX_LIVE_WORKERS = 8;
export const SWARM_MCP_SERVER_NAME = 'swarm' as const;
export const SWARM_MEMBER_NAME_REGEX = /^[a-z0-9][a-z0-9-_]{0,23}$/;

export type SwarmMemberRole = 'coordinator' | 'worker' | 'verifier' | 'monitor';
export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';
export type SwarmWorkspaceMode = 'inherit' | 'share' | 'branch';

export interface SwarmMetadata {
  swarmId: string;
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  workspaceCwd: string;
}

export interface SwarmSummary extends SwarmMetadata {
  head: number;
  revision: number;
  rosterKey: string;
}

export interface SwarmMemberRecord {
  name: string;
  role: SwarmMemberRole;
  addedBy: string;
  agentId: string;
  conversationId?: string;
  transcriptPath?: string;
  color?: string;
  model?: string;
  workspaceMode: SwarmWorkspaceMode;
  workspacePath: string;
  worktreePath?: string;
  worktreeBranch?: string;
  sessionId?: string;
  state: SwarmMemberState;
  canReceiveDirectMessage?: boolean;
  activity?: string;
  awaitingApproval?: boolean;
  waitingOn?: string[];
  postsCount: number;
  lastPostSeq: number;
  lastReadSeq: number;
  lastNudgedSeq: number;
  waitSince?: number;
  mentionsOnly?: boolean;
  createdAt: number;
  updatedAt: number;
  killedAt?: number;
  lastDeliveredSeq?: number;
}

export interface SwarmMemberStatusEntry {
  name: string;
  role: SwarmMemberRole;
  state: SwarmMemberState;
  addedBy?: string;
  model?: string;
  workspaceMode: SwarmWorkspaceMode;
  worktreePath?: string;
  worktreeBranch?: string;
  sessionId?: string;
  awaitingApproval?: boolean;
  activity?: string;
  postsCount: number;
  unread: number;
  waitSince?: number;
  mentionsOnly?: boolean;
  waitingOn?: string[];
}

export interface SwarmBoardMessage {
  seq: number;
  ts: number;
  agent: string;
  text: string;
  mentions: string[];
  all: boolean;
  refs: number[];
  kind?: 'brief' | 'post' | 'system';
  requestId?: string;
  waitingOn?: string[];
}

export type SwarmWorkItemStatus =
  | 'queued'
  | 'running'
  | 'blocked'
  | 'done'
  | 'stopped';

export type SwarmSubmissionState = 'not_submitted' | 'submitted' | 'rejected';

export type SwarmVerificationState =
  | 'unverified'
  | 'pending'
  | 'in_progress'
  | 'passed'
  | 'failed';

export interface SwarmWorkItemInput {
  id: string;
  title: string;
  description?: string;
  owners: string[];
  status: SwarmWorkItemStatus;
  submissionState?: SwarmSubmissionState;
  verificationState?: SwarmVerificationState;
  blockedReason?: string;
}

export interface SwarmWorkItem extends SwarmWorkItemInput {
  submissionState: SwarmSubmissionState;
  verificationState: SwarmVerificationState;
  updatedAt: number;
}

export interface SwarmThreadGroup {
  id: string;
  title: string;
  description?: string;
  workItemIds: string[];
}

export interface SwarmPlanDocument {
  schemaVersion: 1;
  revision: number;
  goal: string;
  goalSummary?: string;
  threads: SwarmThreadGroup[];
  workItems: Record<string, SwarmWorkItem>;
  updatedAt: number;
}

export interface SwarmPlanPatch {
  goal?: string;
  goalSummary?: string;
  threads?: SwarmThreadGroup[];
  removeThreadIds?: string[];
  upsertWorkItems?: SwarmWorkItemInput[];
  removeWorkItemIds?: string[];
}

export interface SwarmNotFoundResponse {
  state: 'not_found';
  unchanged: false;
  swarm: null;
  head: 0;
  members: [];
  posts: [];
}

export interface SwarmUnchangedResponse {
  state: 'live' | 'persisted';
  unchanged: true;
  etag: string;
  head: number;
  revision: number;
  swarmId: string;
}

export interface SwarmLiveOrPersistedSnapshot {
  state: 'live' | 'persisted';
  unchanged: false;
  etag: string;
  revision: number;
  rosterKey: string;
  swarmId: string;
  swarm: SwarmSummary;
  members: SwarmMemberRecord[];
  plan: SwarmPlanDocument | null;
  usage?: SwarmUsageLedger;
  head: number;
  posts: SwarmBoardMessage[];
  incremental: boolean;
}

export type SwarmSnapshotResponse =
  | SwarmNotFoundResponse
  | SwarmUnchangedResponse
  | SwarmLiveOrPersistedSnapshot;

export interface SwarmAddParams {
  name: string;
  brief: string;
  n?: number;
  tasks?: string[];
  model?: string;
  workspace?: SwarmWorkspaceMode;
  role?: Exclude<SwarmMemberRole, 'coordinator'>;
}

export interface SwarmPostMessageParams {
  text: string;
  requestId?: string;
  waitingOn?: string[];
  kind?: 'brief' | 'post' | 'system';
}

export interface SwarmReadBoardParams {
  since?: number;
  limit?: number;
  seqs?: number[];
}

export interface SwarmWaitParams {
  since?: number;
  mentionsOnly?: boolean;
  waitingOn?: string[];
}

export interface SwarmSwitchModelParams {
  name: string;
  model: string;
  reason?: string;
}

export interface SwarmKillParams {
  name: string;
}

export interface SwarmSetTitleParams {
  title: string;
}

export interface SwarmActivateParams {
  title?: string;
  goal?: string;
  swarmId?: string;
  budgetTokens?: number | null;
}

export interface SwarmWorkflowItem {
  id: string;
  payload?: unknown;
}

export interface SwarmWorkflowIdSetDiff {
  readonly expectedCount: number;
  readonly actualCount: number;
  readonly missingIds: string[];
  readonly unexpectedIds: string[];
  readonly duplicateIds: string[];
  readonly equal: boolean;
}

export interface SwarmWorkflowBatchParams {
  items: SwarmWorkflowItem[];
  script: string;
  args?: Record<string, unknown>;
  maxTokens?: number;
  maxWallClockMs?: number;
  title?: string;
}

export interface SwarmWorkflowVerifiedItemResult {
  id: string;
  result: unknown;
}

export interface SwarmWorkflowBatchResult {
  runId: string;
  title?: string;
  results: SwarmWorkflowVerifiedItemResult[];
  phases: string[];
  logs: string[];
  verification: {
    expectedCount: number;
    dispatchedCount: number;
    collectedCount: number;
  };
  usage: {
    outputTokens: number;
    teamTotalOutputTokens: number;
    teamBudgetTokens: number | null;
    remainingBudgetTokens: number | null;
  };
}

export type SwarmWorkflowRunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'budget_exceeded';

export interface SwarmWorkflowRunUsage {
  runId: string;
  title?: string;
  itemCount: number;
  dispatchedCount: number;
  outputTokens: number;
  status: SwarmWorkflowRunStatus;
  startedAt: number;
  completedAt?: number;
  error?: string;
}

export interface SwarmUsageLedger {
  schemaVersion: 1;
  budgetTokens: number | null;
  totalOutputTokens: number;
  workflowOutputTokens: number;
  memberOutputTokens: number;
  memberTokensByName: Record<string, number>;
  workflowRuns: SwarmWorkflowRunUsage[];
  updatedAt: number;
}

export interface SwarmDirectMessageParams {
  memberName: string;
  text: string;
}

export interface SwarmUpdateEvent {
  type: 'swarm_updated';
  sessionId: string;
  swarmId: string;
  head: number;
  revision?: number;
  reason: string;
}
