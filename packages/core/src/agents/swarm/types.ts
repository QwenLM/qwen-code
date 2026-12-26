/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentApprovalRequestEvent } from '../runtime/agent-events.js';
import type {
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
} from '../../tools/tools.js';

export const SWARM_SCHEMA_VERSION = 1 as const;
export const SWARM_COORDINATOR_NAME = 'coordinator' as const;
export const SWARM_MAX_LIVE_WORKERS = 8;
export const SWARM_DEFAULT_STALL_THRESHOLD_MS = 90_000;
export const SWARM_DEFAULT_POST_RATE_LIMIT_PER_MINUTE = 120;
// Must end on a word character: the board's ` @mention` pattern terminates on a
// `\b`, so a name ending in `-` or `_` could never be mentioned.
export const SWARM_MEMBER_NAME_REGEX =
  /^[a-z0-9](?:[a-z0-9-_]{0,22}[a-z0-9])?$/;

export type SwarmMessageKind = 'brief' | 'post' | 'system';

export interface SwarmBoardMessage {
  seq: number;
  agent: string;
  text: string;
  mentions: string[];
  all: boolean;
  refs: number[];
  kind?: SwarmMessageKind;
  requestId?: string;
  ts: number;
}

export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';
export type SwarmMemberRole = 'coordinator' | 'worker' | 'verifier' | 'monitor';
export type SwarmWorkspaceMode = 'inherit' | 'share' | 'branch';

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
  worktreeBranch?: string;
  state: SwarmMemberState;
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

export interface SwarmRosterFile {
  schemaVersion: typeof SWARM_SCHEMA_VERSION;
  swarmId: string;
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  head: number;
  revision: number;
  members: Record<string, SwarmMemberRecord>;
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
  schemaVersion: typeof SWARM_SCHEMA_VERSION;
  goal: string;
  goalSummary?: string;
  threads: SwarmThreadGroup[];
  workItems: Record<string, SwarmWorkItem>;
  updatedAt: number;
}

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

export interface SwarmPlanPatch {
  goal?: string;
  goalSummary?: string;
  threads?: SwarmThreadGroup[];
  upsertWorkItems?: SwarmWorkItemInput[];
  removeWorkItemIds?: string[];
}

export type SwarmSnapshotLifecycleState = 'live' | 'persisted' | 'not_found';

export interface SwarmSnapshotSummary {
  swarmId: string;
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  head: number;
  revision: number;
  rosterKey: string;
}

export interface SwarmSnapshot {
  swarm: SwarmSnapshotSummary;
  members: SwarmMemberRecord[];
  plan: SwarmPlanFile | null;
  head: number;
  posts: SwarmBoardMessage[];
  revision: number;
  etag: string;
}

export interface SwarmSnapshotQuery {
  swarmId?: string;
  sinceSeq?: number;
  etag?: string;
  rosterKey?: string;
}

export type SwarmSnapshotResponse =
  | {
      state: 'not_found';
      unchanged: false;
      swarm: null;
    }
  | {
      state: 'live' | 'persisted';
      unchanged: true;
      etag: string;
      head: number;
      revision: number;
      swarmId: string;
    }
  | {
      state: 'live' | 'persisted';
      unchanged: false;
      etag: string;
      revision: number;
      rosterKey: string;
      swarm: SwarmSnapshotSummary;
      members: SwarmMemberRecord[];
      plan: SwarmPlanFile | null;
      head: number;
      posts: SwarmBoardMessage[];
      incremental: boolean;
    };

export interface SwarmIdentity {
  swarmId: string;
  sessionId: string;
  memberName: string;
  role: SwarmMemberRole;
  agentId: string;
  color?: string;
}

export enum SwarmEventType {
  SWARM_UPDATED = 'swarm_updated',
  SWARM_APPROVAL_REQUEST = 'swarm_approval_request',
  SWARM_COORDINATOR_WAKE = 'swarm_coordinator_wake',
  SWARM_MEMBER_STATE_CHANGE = 'swarm_member_state_change',
  SWARM_BOARD_MESSAGE = 'swarm_board_message',
}

export type SwarmUpdateReason =
  | 'board'
  | 'member'
  | 'plan'
  | 'title'
  | 'approval'
  | 'lifecycle';

export interface SwarmUpdateEvent {
  swarmId: string;
  sessionId: string;
  head: number;
  revision: number;
  reason: SwarmUpdateReason;
  ts: number;
}

export interface SwarmApprovalRequestEvent {
  swarmId: string;
  sessionId: string;
  memberName: string;
  memberColor?: string;
  agentId: string;
  callId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  confirmationDetails: AgentApprovalRequestEvent['confirmationDetails'];
  respond: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
  timestamp: number;
}

export interface SwarmCoordinatorWakeEvent {
  swarmId: string;
  sessionId: string;
  latestSeq: number;
  unreadCount: number;
  fromAgents: string[];
  reason: 'mention' | 'all' | 'board' | 'stall';
  summary: string;
  ts: number;
}

export interface SwarmMemberStateChangeEvent {
  swarmId: string;
  sessionId: string;
  memberName: string;
  previousState: SwarmMemberState;
  newState: SwarmMemberState;
  activity?: string;
  awaitingApproval?: boolean;
  ts: number;
}

export interface SwarmBoardMessageEvent {
  swarmId: string;
  sessionId: string;
  message: SwarmBoardMessage;
}

export interface SwarmEventMap {
  [SwarmEventType.SWARM_UPDATED]: SwarmUpdateEvent;
  [SwarmEventType.SWARM_APPROVAL_REQUEST]: SwarmApprovalRequestEvent;
  [SwarmEventType.SWARM_COORDINATOR_WAKE]: SwarmCoordinatorWakeEvent;
  [SwarmEventType.SWARM_MEMBER_STATE_CHANGE]: SwarmMemberStateChangeEvent;
  [SwarmEventType.SWARM_BOARD_MESSAGE]: SwarmBoardMessageEvent;
}

export interface SwarmAddParams {
  name: string;
  brief: string;
  n?: number;
  tasks?: string[];
  model?: string;
  fork?: string;
  workspace?: SwarmWorkspaceMode;
  role?: Exclude<SwarmMemberRole, 'coordinator'>;
}

export interface SwarmAddResult {
  swarmId: string;
  title: string;
  createdAt: number;
  added: SwarmMemberRecord[];
  briefPosts: SwarmBoardMessage[];
  head: number;
}

export interface SwarmMemberStatusEntry {
  name: string;
  role: SwarmMemberRole;
  addedBy: string;
  agentId: string;
  conversationId?: string;
  model?: string;
  workspaceMode: SwarmWorkspaceMode;
  workspacePath: string;
  worktreeBranch?: string;
  state: SwarmMemberState;
  activity?: string;
  awaitingApproval: boolean;
  waitingOn?: string[];
  postsCount: number;
  lastPostSeq: number;
  lastReadSeq: number;
  unread: number;
}

export interface SwarmStatusResult {
  swarmId: string;
  sessionId: string;
  title: string;
  createdAt: number;
  head: number;
  revision: number;
  members: SwarmMemberStatusEntry[];
}

export interface SwarmModelInfo {
  id: string;
  label: string;
  provider?: string;
  isCurrent: boolean;
}

export interface SwarmModelsResult {
  currentModel: string;
  models: SwarmModelInfo[];
}

export interface SwarmSwitchModelParams {
  name?: string;
  model: string;
  reason?: string;
}

export interface SwarmSwitchModelResult {
  switched: Array<{
    name: string;
    previousModel?: string;
    newModel: string;
    state: SwarmMemberState;
  }>;
  skipped: Array<{
    name: string;
    reason: string;
  }>;
}

export interface SwarmKillParams {
  name: string;
}

export interface SwarmKillResult {
  name: string;
  killedAt: number;
  worktreeRemoved: boolean;
  worktreeError?: string;
}

export interface SwarmTitleParams {
  title: string;
}

export interface SwarmTitleResult {
  swarmId: string;
  title: string;
  updatedAt: number;
}

export interface SwarmPostMessageParams {
  text: string;
  requestId?: string;
  kind?: SwarmMessageKind;
  waitingOn?: string[];
}

export interface SwarmPostMessageResult {
  seq: number;
  head: number;
  mentions: string[];
  all: boolean;
  refs: number[];
  deduplicated: boolean;
  warnings?: string[];
}

export interface SwarmReadBoardParams {
  since?: number;
  seqs?: number[];
  limit?: number;
}

export interface SwarmReadBoardResult {
  head: number;
  lastReadSeq: number;
  unread: number;
  messages: SwarmBoardMessage[];
}

export interface SwarmWaitParams {
  since?: number;
  mentionsOnly?: boolean;
  waitingOn?: string[];
}

export interface SwarmWaitResult {
  parked: boolean;
  head: number;
  waitSince: number;
  mentionsOnly: boolean;
  messages: SwarmBoardMessage[];
}

export interface SwarmUpdatePlanResult {
  updatedAt: number;
  totalWorkItems: number;
  doneWorkItems: number;
  threadsCount: number;
  revision: number;
}
