/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { STATUS_SCHEMA_VERSION } from './status.js';

export type ServeSessionTeamLifecycleState =
  | 'live'
  | 'persisted'
  | 'ended'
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
  team: ServeSessionTeamSnapshot | null;
}
