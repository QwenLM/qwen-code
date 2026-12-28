/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type SwarmPanelTab = 'overview' | 'board' | 'members' | 'graph';
export type SwarmMemberRole = 'coordinator' | 'worker' | 'verifier' | 'monitor';
export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';
export type SwarmWorkspaceMode = 'inherit' | 'share' | 'branch';
export type SwarmBoardMessageKind = 'brief' | 'post' | 'system';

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

export interface SwarmBoardMessage {
  seq: number;
  agent: string;
  text: string;
  mentions: string[];
  all: boolean;
  refs: number[];
  kind?: SwarmBoardMessageKind;
  requestId?: string;
  ts: number;
}

export interface SwarmMemberRecord {
  name: string;
  role: SwarmMemberRole;
  addedBy: string;
  agentId: string;
  sessionId?: string;
  conversationId?: string;
  transcriptPath?: string;
  color?: string;
  model?: string;
  workspaceMode: SwarmWorkspaceMode;
  workspacePath: string;
  worktreeBranch?: string;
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
  killedAt?: number;
}

export interface SwarmWorkItem {
  id: string;
  title: string;
  description?: string;
  owners: string[];
  status: SwarmWorkItemStatus;
  submissionState?: SwarmSubmissionState;
  verificationState?: SwarmVerificationState;
  blockedReason?: string;
  updatedAt: number;
}

export interface SwarmThreadGroup {
  id: string;
  title: string;
  description?: string;
  workItemIds: string[];
}

export interface SwarmPlanFile {
  schemaVersion: 1;
  goal: string;
  goalSummary?: string;
  threads: SwarmThreadGroup[];
  workItems: Record<string, SwarmWorkItem>;
  updatedAt: number;
}

export interface SwarmSummaryInfo {
  swarmId: string;
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  head: number;
  revision: number;
  rosterKey: string;
}

export interface SwarmSnapshotQuery {
  swarmId?: string;
  sinceSeq?: number;
  etag?: string;
  rosterKey?: string;
}

export interface SwarmSnapshotNotFoundResponse {
  state: 'not_found';
  unchanged: false;
  swarm: null;
}

export interface SwarmSnapshotUnchangedResponse {
  state: 'live' | 'persisted';
  unchanged: true;
  etag: string;
  head: number;
  revision: number;
  swarmId: string;
}

export interface SwarmSnapshotDataResponse {
  state: 'live' | 'persisted';
  unchanged: false;
  etag: string;
  revision: number;
  rosterKey: string;
  swarm: SwarmSummaryInfo;
  members: SwarmMemberRecord[];
  plan: SwarmPlanFile | null;
  head: number;
  posts: SwarmBoardMessage[];
  incremental: boolean;
}

export type SwarmSnapshotResponse =
  | SwarmSnapshotNotFoundResponse
  | SwarmSnapshotUnchangedResponse
  | SwarmSnapshotDataResponse;

/**
 * Client-side hydrated swarm snapshot merged from full & incremental fetches.
 */
export interface SwarmHydratedSnapshot {
  state: 'live' | 'persisted';
  etag: string;
  revision: number;
  rosterKey: string;
  swarm: SwarmSummaryInfo;
  members: SwarmMemberRecord[];
  plan: SwarmPlanFile | null;
  head: number;
  posts: SwarmBoardMessage[];
}

export interface SwarmUpdatedSignal {
  swarmId?: string;
  head?: number;
  revision?: number;
  receivedAt: number;
}
