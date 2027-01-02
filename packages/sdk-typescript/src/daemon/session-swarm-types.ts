/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonSessionSwarmLifecycleState =
  | 'live'
  | 'persisted'
  | 'not_found';

export type DaemonSessionSwarmMemberRole =
  | 'coordinator'
  | 'worker'
  | 'verifier'
  | 'monitor';

export type DaemonSessionSwarmMemberState =
  | 'working'
  | 'waiting'
  | 'stopped'
  | 'killed';

export type DaemonSessionSwarmWorkspaceMode = 'inherit' | 'share' | 'branch';

export type DaemonSessionSwarmSubmissionState =
  | 'not_submitted'
  | 'submitted'
  | 'rejected';

export type DaemonSessionSwarmVerificationState =
  | 'unverified'
  | 'pending'
  | 'in_progress'
  | 'passed'
  | 'failed';

export type DaemonSessionSwarmWorkItemStatus =
  | 'queued'
  | 'running'
  | 'blocked'
  | 'done'
  | 'stopped';

export type DaemonSessionSwarmBoardMessageType =
  | 'post'
  | 'fact'
  | 'fail'
  | 'patch_summary';

export type DaemonSessionSwarmReasoningEffort =
  | 'none'
  | 'default'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type DaemonSessionSwarmWorkflowRunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'budget_exceeded';

export interface DaemonSessionSwarmWorkflowRunUsage {
  runId: string;
  title?: string;
  itemCount: number;
  dispatchedCount: number;
  outputTokens: number;
  status: DaemonSessionSwarmWorkflowRunStatus;
  startedAt: number;
  completedAt?: number;
  error?: string;
}

export interface DaemonSessionSwarmUsageLedger {
  schemaVersion: 1;
  budgetTokens: number | null;
  totalOutputTokens: number;
  workflowOutputTokens: number;
  memberOutputTokens: number;
  memberTokensByName: Record<string, number>;
  workflowRuns: DaemonSessionSwarmWorkflowRunUsage[];
  updatedAt: number;
}

export type DaemonSessionSwarmDreamStatus =
  | 'merged'
  | 'noop'
  | 'skipped'
  | 'conflict'
  | 'failed';

export interface DaemonSessionSwarmDreamResult {
  schemaVersion: 1;
  swarmId: string;
  status: DaemonSessionSwarmDreamStatus;
  reason?: string;
  entryCount: number;
  writtenFiles: string[];
  skippedDuplicateCount: number;
  rejectedInvalidCount: number;
  rejectedSecretCount: number;
  mergedCommitSha?: string;
  error?: string;
  startedAt: number;
  completedAt: number;
}

export interface DaemonSessionSwarmActivateBudget {
  maxTokens?: number;
  maxCostUsd?: number;
}

export interface DaemonSessionSwarmKvCacheWarmingConfig {
  enabled?: boolean;
  intervalMs?: number;
  minContextTokens?: number;
}

export interface DaemonSessionSwarmDreamConsolidationConfig {
  enabled?: boolean;
  maxEntries?: number;
}

export interface DaemonSessionSwarmBoardMessage {
  seq: number;
  agent: string;
  text: string;
  mentions: string[];
  all: boolean;
  refs: number[];
  kind?: 'brief' | 'post' | 'system';
  messageType?: DaemonSessionSwarmBoardMessageType;
  scope?: string;
  basis?: string;
  resolvesFailSeqs?: number[];
  requestId?: string;
  attachmentPath?: string;
  ts: number;
}

export interface DaemonSessionSwarmMember {
  name: string;
  role: DaemonSessionSwarmMemberRole;
  addedBy: string;
  agentId: string;
  sessionId?: string;
  conversationId?: string;
  transcriptPath?: string;
  color?: string;
  model?: string;
  reasoningEffort?: DaemonSessionSwarmReasoningEffort;
  workspaceMode: DaemonSessionSwarmWorkspaceMode;
  workspacePath: string;
  worktreeBranch?: string;
  forkedFrom?: string;
  resetCount?: number;
  state: DaemonSessionSwarmMemberState;
  canReceiveDirectMessage?: boolean;
  activity?: string;
  awaitingApproval?: boolean;
  waitingOn?: string[];
  postsCount: number;
  lastPostSeq: number;
  lastReadSeq: number;
  lastNudgedSeq?: number;
  waitSince?: number;
  mentionsOnly?: boolean;
  createdAt: number;
  killedAt?: number;
}

export interface DaemonSessionSwarmWorkItem {
  id: string;
  title: string;
  description?: string;
  owners: string[];
  status: DaemonSessionSwarmWorkItemStatus;
  submissionState?: DaemonSessionSwarmSubmissionState;
  verificationState?: DaemonSessionSwarmVerificationState;
  blockedReason?: string;
  updatedAt: number;
}

export interface DaemonSessionSwarmThreadGroup {
  id: string;
  title: string;
  description?: string;
  workItemIds: string[];
}

export interface DaemonSessionSwarmPlan {
  schemaVersion: 1;
  goal: string;
  goalSummary?: string;
  threads: DaemonSessionSwarmThreadGroup[];
  workItems: Record<string, DaemonSessionSwarmWorkItem>;
  updatedAt: number;
}

export interface DaemonSessionSwarmSummary {
  swarmId: string;
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  head: number;
  revision: number;
  rosterKey: string;
}

export interface DaemonSessionSwarmQuery {
  swarmId?: string;
  sinceSeq?: number;
  etag?: string;
  rosterKey?: string;
}

export interface DaemonSessionSwarmNotFoundResponse {
  state: 'not_found';
  unchanged: false;
  swarm: null;
}

export interface DaemonSessionSwarmUnchangedResponse {
  state: 'live' | 'persisted';
  unchanged: true;
  etag: string;
  head: number;
  revision: number;
  swarmId: string;
}

export interface DaemonSessionSwarmSnapshotResponse {
  state: 'live' | 'persisted';
  unchanged: false;
  etag: string;
  revision: number;
  rosterKey: string;
  swarm: DaemonSessionSwarmSummary;
  members: DaemonSessionSwarmMember[];
  plan: DaemonSessionSwarmPlan | null;
  usage?: DaemonSessionSwarmUsageLedger;
  dream?: DaemonSessionSwarmDreamResult | null;
  head: number;
  posts: DaemonSessionSwarmBoardMessage[];
  incremental: boolean;
}

export type DaemonSessionSwarmResponse =
  | DaemonSessionSwarmNotFoundResponse
  | DaemonSessionSwarmUnchangedResponse
  | DaemonSessionSwarmSnapshotResponse;

export interface DaemonSessionSwarmActivateRequest {
  title?: string;
  goal?: string;
  swarmId?: string;
  budget?: DaemonSessionSwarmActivateBudget;
  budgetTokens?: number | null;
  kvCacheWarming?: DaemonSessionSwarmKvCacheWarmingConfig;
  dreamConsolidation?: DaemonSessionSwarmDreamConsolidationConfig;
}

export interface DaemonSessionSwarmStopResponse {
  stopped: boolean;
}

export interface DaemonSessionSwarmPostRequest {
  swarmId?: string;
  text: string;
  requestId?: string;
}

export interface DaemonSessionSwarmPostResponse {
  seq: number;
  head: number;
  mentions: string[];
  all: boolean;
  deduplicated: boolean;
  warnings?: string[];
}

export interface DaemonSessionSwarmDirectRequest {
  swarmId?: string;
  memberName: string;
  text: string;
}

export interface DaemonSessionSwarmDirectResponse {
  memberName: string;
  workerSessionId: string;
}
