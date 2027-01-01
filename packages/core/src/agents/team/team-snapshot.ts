/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AgentStatus } from '../runtime/agent-types.js';
import type { TeamManager, TeamMemberLiveState } from './TeamManager.js';
import { listTasks } from './tasks.js';
import { listTeamNames, readTeamFile, sanitizeName } from './teamHelpers.js';
import { LEADER_NAME, type SwarmTask, type TeamFile } from './types.js';

export type TeamSnapshotLifecycleState =
  | 'live'
  | 'persisted'
  | 'ended'
  | 'replaced'
  | 'not_found';

export type TeamSnapshotMemberStatus =
  | 'running'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface TeamSnapshotMember {
  agentId: string;
  name: string;
  isLead: boolean;
  status: TeamSnapshotMemberStatus;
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

export type TeamSnapshotTaskStatus = 'pending' | 'in_progress' | 'completed';

export type TeamSnapshotTaskSubmissionState =
  | 'not_submitted'
  | 'submitted'
  | 'rejected';

export type TeamSnapshotTaskVerificationState =
  | 'unverified'
  | 'pending'
  | 'in_progress'
  | 'passed'
  | 'failed';

export interface TeamSnapshotTask {
  id: string;
  subject: string;
  description: string;
  activeForm?: string;
  owner?: string;
  status: TeamSnapshotTaskStatus;
  blocks: string[];
  blockedBy: string[];
  submissionState?: TeamSnapshotTaskSubmissionState;
  verificationState?: TeamSnapshotTaskVerificationState;
  submissionSummary?: string;
  verificationSummary?: string;
}

export interface TeamSnapshot {
  name: string;
  description?: string;
  createdAt: number;
  leadAgentId: string;
  leadSessionId?: string;
  members: TeamSnapshotMember[];
  tasks: TeamSnapshotTask[];
  updatedAt: number;
}

export interface SessionTeamSnapshotResult {
  state: TeamSnapshotLifecycleState;
  team: TeamSnapshot | null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeSubmissionState(
  value: unknown,
): TeamSnapshotTaskSubmissionState | undefined {
  if (typeof value === 'boolean') {
    return value ? 'submitted' : 'not_submitted';
  }
  const raw = nonEmptyString(value)
    ?.toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (!raw) return undefined;
  switch (raw) {
    case 'submitted':
    case 'reported':
    case 'ready_for_review':
      return 'submitted';
    case 'not_submitted':
    case 'none':
    case 'draft':
    case 'pending':
      return 'not_submitted';
    case 'rejected':
    case 'returned':
    case 'needs_changes':
      return 'rejected';
    default:
      return undefined;
  }
}

function normalizeVerificationState(
  value: unknown,
): TeamSnapshotTaskVerificationState | undefined {
  if (typeof value === 'boolean') {
    return value ? 'passed' : 'unverified';
  }
  const raw = nonEmptyString(value)
    ?.toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (!raw) return undefined;
  switch (raw) {
    case 'passed':
    case 'verified':
    case 'approved':
      return 'passed';
    case 'failed':
    case 'rejected':
      return 'failed';
    case 'in_progress':
    case 'running':
    case 'verifying':
      return 'in_progress';
    case 'pending':
    case 'awaiting':
    case 'awaiting_verification':
      return 'pending';
    case 'unverified':
    case 'not_verified':
    case 'none':
      return 'unverified';
    default:
      return undefined;
  }
}

/**
 * Extract optional submission and verification states from task metadata.
 * Deliberately never infers verification from submission or `status === 'completed'`.
 */
export function extractTaskVerificationFields(
  metadata: Record<string, unknown> | undefined,
): Pick<
  TeamSnapshotTask,
  | 'submissionState'
  | 'verificationState'
  | 'submissionSummary'
  | 'verificationSummary'
> {
  if (!metadata) return {};

  const submissionObj = asRecord(metadata['submission']);
  const verificationObj = asRecord(metadata['verification']);

  const submissionState =
    normalizeSubmissionState(metadata['submissionState']) ??
    normalizeSubmissionState(metadata['submission_state']) ??
    normalizeSubmissionState(submissionObj?.['state']) ??
    normalizeSubmissionState(submissionObj?.['status']) ??
    normalizeSubmissionState(metadata['submitted']);

  const verificationState =
    normalizeVerificationState(metadata['verificationState']) ??
    normalizeVerificationState(metadata['verification_state']) ??
    normalizeVerificationState(verificationObj?.['state']) ??
    normalizeVerificationState(verificationObj?.['status']) ??
    normalizeVerificationState(metadata['verified']);

  const submissionSummary =
    nonEmptyString(metadata['submissionSummary']) ??
    nonEmptyString(metadata['submission_summary']) ??
    nonEmptyString(submissionObj?.['summary']);

  const verificationSummary =
    nonEmptyString(metadata['verificationSummary']) ??
    nonEmptyString(metadata['verification_summary']) ??
    nonEmptyString(verificationObj?.['summary']);

  return {
    ...(submissionState !== undefined ? { submissionState } : {}),
    ...(verificationState !== undefined ? { verificationState } : {}),
    ...(submissionSummary !== undefined ? { submissionSummary } : {}),
    ...(verificationSummary !== undefined ? { verificationSummary } : {}),
  };
}

export function serializeTeamTask(task: SwarmTask): TeamSnapshotTask {
  return {
    id: task.id,
    subject: task.subject,
    description: task.description,
    ...(task.activeForm !== undefined ? { activeForm: task.activeForm } : {}),
    ...(task.owner !== undefined ? { owner: task.owner } : {}),
    status: task.status,
    blocks: [...task.blocks],
    blockedBy: [...task.blockedBy],
    ...extractTaskVerificationFields(task.metadata),
  };
}

function normalizeMemberStatus(
  status: AgentStatus | undefined,
  isActive: boolean | undefined,
): TeamSnapshotMemberStatus {
  switch (status) {
    case AgentStatus.INITIALIZING:
    case AgentStatus.RUNNING:
      return 'running';
    case AgentStatus.IDLE:
      return 'idle';
    case AgentStatus.COMPLETED:
      return 'completed';
    case AgentStatus.FAILED:
      return 'failed';
    case AgentStatus.CANCELLED:
      return 'cancelled';
    default:
      return isActive === true ? 'running' : 'idle';
  }
}

export function buildTeamSnapshot(
  teamFile: TeamFile,
  tasks: readonly SwarmTask[],
  opts?: {
    liveMemberStates?: ReadonlyMap<string, TeamMemberLiveState>;
    leadActive?: boolean;
    now?: number;
  },
): TeamSnapshot {
  const serializedTasks = tasks.map(serializeTeamTask);
  const activeTaskByOwner = new Map<string, string>();
  for (const task of serializedTasks) {
    if (task.status !== 'in_progress' || !task.owner) continue;
    const label = task.activeForm?.trim() || task.subject;
    if (label && !activeTaskByOwner.has(task.owner)) {
      activeTaskByOwner.set(task.owner, label);
    }
  }

  const leadMember: TeamSnapshotMember = {
    agentId: teamFile.leadAgentId,
    name: LEADER_NAME,
    isLead: true,
    status: opts?.leadActive ? 'running' : 'idle',
    joinedAt: teamFile.createdAt,
    ...(activeTaskByOwner.get(LEADER_NAME) ||
    activeTaskByOwner.get(teamFile.leadAgentId)
      ? {
          currentActivity:
            activeTaskByOwner.get(LEADER_NAME) ??
            activeTaskByOwner.get(teamFile.leadAgentId),
        }
      : {}),
    ...(teamFile.leadSessionId !== undefined
      ? { sessionId: teamFile.leadSessionId }
      : {}),
  };

  const teammates: TeamSnapshotMember[] = teamFile.members.map((member) => {
    const live = opts?.liveMemberStates?.get(member.agentId);
    const status = normalizeMemberStatus(live?.status, member.isActive);
    const taskActivity =
      activeTaskByOwner.get(member.name) ??
      activeTaskByOwner.get(member.agentId);
    const currentActivity =
      live?.currentActivity ??
      (status === 'running' ? taskActivity : undefined);

    return {
      agentId: member.agentId,
      name: member.name,
      isLead: false,
      status,
      ...(member.agentType !== undefined
        ? { agentType: member.agentType }
        : {}),
      ...(member.model !== undefined ? { model: member.model } : {}),
      ...(member.color !== undefined ? { color: member.color } : {}),
      ...(currentActivity !== undefined ? { currentActivity } : {}),
      joinedAt: member.joinedAt,
      ...(live?.lastActivityAt !== undefined
        ? { lastActivityAt: live.lastActivityAt }
        : {}),
      ...(member.readOnly ? { readOnly: true } : {}),
      ...(member.planModeRequired ? { planModeRequired: true } : {}),
      ...(member.sessionId !== undefined
        ? { sessionId: member.sessionId }
        : {}),
    };
  });

  return {
    name: teamFile.name,
    ...(teamFile.description !== undefined
      ? { description: teamFile.description }
      : {}),
    createdAt: teamFile.createdAt,
    leadAgentId: teamFile.leadAgentId,
    ...(teamFile.leadSessionId !== undefined
      ? { leadSessionId: teamFile.leadSessionId }
      : {}),
    members: [leadMember, ...teammates],
    tasks: serializedTasks,
    updatedAt: opts?.now ?? Date.now(),
  };
}

export async function readSessionTeamSnapshot(
  sessionId: string,
  opts?: {
    teamName?: string;
    createdAt?: number;
    liveManager?: TeamManager | null;
    leadActive?: boolean;
  },
): Promise<SessionTeamSnapshotResult> {
  const requestedName =
    opts?.teamName !== undefined ? sanitizeName(opts.teamName) : undefined;
  const requestedCreatedAt = opts?.createdAt;

  if (opts?.teamName !== undefined && !requestedName) {
    return { state: 'not_found', team: null };
  }

  const liveManager = opts?.liveManager ?? null;
  if (liveManager) {
    const liveFile = liveManager.getTeamFile();
    const sameSession =
      liveFile.leadSessionId === undefined ||
      liveFile.leadSessionId === sessionId;
    if (
      sameSession &&
      (requestedName === undefined || liveFile.name === requestedName)
    ) {
      if (
        requestedCreatedAt !== undefined &&
        liveFile.createdAt !== requestedCreatedAt
      ) {
        return { state: 'replaced', team: null };
      }
      const tasks = await listTasks(liveFile.name);
      return {
        state: 'live',
        team: buildTeamSnapshot(liveFile, tasks, {
          liveMemberStates: liveManager.getLiveMemberStates(),
          leadActive: opts?.leadActive,
        }),
      };
    }
  }

  if (requestedName !== undefined) {
    const file = await readTeamFile(requestedName);
    if (!file || file.leadSessionId !== sessionId) {
      return { state: 'ended', team: null };
    }
    if (
      requestedCreatedAt !== undefined &&
      file.createdAt !== requestedCreatedAt
    ) {
      return { state: 'replaced', team: null };
    }
    const tasks = await listTasks(file.name);
    return {
      state: 'persisted',
      team: buildTeamSnapshot(file, tasks, { leadActive: opts?.leadActive }),
    };
  }

  const teamNames = await listTeamNames();
  let latestMatch: TeamFile | undefined;
  for (const name of teamNames) {
    let file: TeamFile | undefined;
    try {
      file = await readTeamFile(name);
    } catch {
      continue;
    }
    if (!file || file.leadSessionId !== sessionId) continue;
    if (
      requestedCreatedAt !== undefined &&
      file.createdAt !== requestedCreatedAt
    ) {
      continue;
    }
    if (!latestMatch || file.createdAt > latestMatch.createdAt) {
      latestMatch = file;
    }
  }

  if (!latestMatch) {
    return { state: 'not_found', team: null };
  }

  const tasks = await listTasks(latestMatch.name);
  return {
    state: 'persisted',
    team: buildTeamSnapshot(latestMatch, tasks, {
      leadActive: opts?.leadActive,
    }),
  };
}
