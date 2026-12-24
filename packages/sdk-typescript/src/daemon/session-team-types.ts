/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonSessionTeamLifecycleState =
  | 'live'
  | 'persisted'
  | 'ended'
  | 'replaced'
  | 'not_found';

export type DaemonSessionTeamMemberStatus =
  | 'running'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DaemonSessionTeamMember {
  agentId: string;
  name: string;
  isLead: boolean;
  status: DaemonSessionTeamMemberStatus;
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

export type DaemonSessionTeamTaskStatus =
  | 'pending'
  | 'in_progress'
  | 'completed';

export type DaemonSessionTeamTaskSubmissionState =
  | 'not_submitted'
  | 'submitted'
  | 'rejected';

export type DaemonSessionTeamTaskVerificationState =
  | 'unverified'
  | 'pending'
  | 'in_progress'
  | 'passed'
  | 'failed';

export interface DaemonSessionTeamTask {
  id: string;
  subject: string;
  description: string;
  activeForm?: string;
  owner?: string;
  status: DaemonSessionTeamTaskStatus;
  blocks: string[];
  blockedBy: string[];
  submissionState?: DaemonSessionTeamTaskSubmissionState;
  verificationState?: DaemonSessionTeamTaskVerificationState;
  submissionSummary?: string;
  verificationSummary?: string;
}

export interface DaemonSessionTeamSnapshot {
  name: string;
  description?: string;
  createdAt: number;
  leadAgentId: string;
  leadSessionId?: string;
  members: DaemonSessionTeamMember[];
  tasks: DaemonSessionTeamTask[];
  updatedAt: number;
}

export interface DaemonSessionTeamQuery {
  teamName?: string;
  createdAt?: number;
}

export interface DaemonSessionTeamResponse {
  state: DaemonSessionTeamLifecycleState;
  team: DaemonSessionTeamSnapshot | null;
}
