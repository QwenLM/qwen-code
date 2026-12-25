/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { STATUS_SCHEMA_VERSION } from './status.js';

export type ServeSessionSwarmLifecycleState =
  | 'live'
  | 'persisted'
  | 'not_found';

export type ServeSessionSwarmMemberRole =
  | 'coordinator'
  | 'worker'
  | 'verifier'
  | 'monitor';

export type ServeSessionSwarmMemberState =
  | 'working'
  | 'waiting'
  | 'stopped'
  | 'killed';

export type ServeSessionSwarmWorkspaceMode = 'inherit' | 'share' | 'branch';

export type ServeSessionSwarmSubmissionState =
  | 'not_submitted'
  | 'submitted'
  | 'rejected';

export type ServeSessionSwarmVerificationState =
  | 'unverified'
  | 'pending'
  | 'in_progress'
  | 'passed'
  | 'failed';

export type ServeSessionSwarmWorkItemStatus =
  | 'queued'
  | 'running'
  | 'blocked'
  | 'done'
  | 'stopped';

export interface ServeSessionSwarmBoardMessage {
  seq: number;
  agent: string;
  text: string;
  mentions: string[];
  all: boolean;
  refs: number[];
  kind?: 'brief' | 'post' | 'system';
  requestId?: string;
  ts: number;
}

export interface ServeSessionSwarmMember {
  name: string;
  role: ServeSessionSwarmMemberRole;
  addedBy: string;
  agentId: string;
  conversationId?: string;
  transcriptPath?: string;
  color?: string;
  model?: string;
  workspaceMode: ServeSessionSwarmWorkspaceMode;
  workspacePath: string;
  worktreeBranch?: string;
  state: ServeSessionSwarmMemberState;
  activity?: string;
  awaitingApproval?: boolean;
  waitingOn?: string[];
  postsCount: number;
  lastPostSeq: number;
  lastReadSeq: number;
  lastNudgedSeq: number;
  waitSince?: number;
  waitMentionsOnly?: boolean;
  createdAt: number;
  killedAt?: number;
}

export interface ServeSessionSwarmWorkItem {
  id: string;
  title: string;
  description?: string;
  owners: string[];
  status: ServeSessionSwarmWorkItemStatus;
  submissionState?: ServeSessionSwarmSubmissionState;
  verificationState?: ServeSessionSwarmVerificationState;
  blockedReason?: string;
  updatedAt: number;
}

export interface ServeSessionSwarmThreadGroup {
  id: string;
  title: string;
  description?: string;
  workItemIds: string[];
}

export interface ServeSessionSwarmPlan {
  schemaVersion: 1;
  goal: string;
  goalSummary?: string;
  threads: ServeSessionSwarmThreadGroup[];
  workItems: Record<string, ServeSessionSwarmWorkItem>;
  updatedAt: number;
}

export interface ServeSessionSwarmSummary {
  swarmId: string;
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  head: number;
  revision: number;
  rosterKey: string;
}

export interface ServeSessionSwarmQuery {
  swarmId?: string;
  sinceSeq?: number;
  etag?: string;
  rosterKey?: string;
}

export interface ServeSessionSwarmNotFoundResponse {
  state: 'not_found';
  unchanged: false;
  swarm: null;
}

export interface ServeSessionSwarmUnchangedResponse {
  state: 'live' | 'persisted';
  unchanged: true;
  etag: string;
  head: number;
  revision: number;
  swarmId: string;
}

export interface ServeSessionSwarmSnapshotDataResponse {
  state: 'live' | 'persisted';
  unchanged: false;
  etag: string;
  revision: number;
  rosterKey: string;
  swarm: ServeSessionSwarmSummary;
  members: ServeSessionSwarmMember[];
  plan: ServeSessionSwarmPlan | null;
  head: number;
  posts: ServeSessionSwarmBoardMessage[];
  incremental: boolean;
}

export type ServeSessionSwarmSnapshotResponse =
  | ServeSessionSwarmNotFoundResponse
  | ServeSessionSwarmUnchangedResponse
  | ServeSessionSwarmSnapshotDataResponse;

export interface ServeSessionSwarmStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  snapshot: ServeSessionSwarmSnapshotResponse;
}
