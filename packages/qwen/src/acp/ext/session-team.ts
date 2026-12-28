/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  deriveSessionTeamName,
  getConfigHomeDir,
  IN_PROCESS_TEAMMATE_TASK_TYPE,
  isAgentTeamsEnabled,
  isInternalTask,
  type AgentUnifiedTask,
  type TaskListItem,
  type TaskRegistry,
} from '@qwen-code/core';
import { normalizeSessionId } from '../session-id.js';

const STATUS_SCHEMA_VERSION = 1 as const;
const MAX_TEAM_NAME_LENGTH = 128;
const TEAM_LEAD_NAME = 'team-lead';

export type SessionTeamLifecycleState =
  | 'live'
  | 'persisted'
  | 'ended'
  | 'replaced'
  | 'not_found';

export type SessionTeamMemberStatus =
  | 'running'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface SessionTeamMember {
  agentId: string;
  name: string;
  isLead: boolean;
  status: SessionTeamMemberStatus;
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

export type SessionTeamTaskStatus = 'pending' | 'in_progress' | 'completed';

export type SessionTeamTaskSubmissionState =
  | 'not_submitted'
  | 'submitted'
  | 'rejected';

export type SessionTeamTaskVerificationState =
  | 'unverified'
  | 'pending'
  | 'in_progress'
  | 'passed'
  | 'failed';

export interface SessionTeamTask {
  id: string;
  subject: string;
  description: string;
  activeForm?: string;
  owner?: string;
  status: SessionTeamTaskStatus;
  blocks: string[];
  blockedBy: string[];
  submissionState?: SessionTeamTaskSubmissionState;
  verificationState?: SessionTeamTaskVerificationState;
  submissionSummary?: string;
  verificationSummary?: string;
}

export interface SessionTeamSnapshot {
  name: string;
  description?: string;
  createdAt: number;
  leadAgentId: string;
  leadSessionId?: string;
  members: SessionTeamMember[];
  tasks: SessionTeamTask[];
  updatedAt: number;
}

export interface SessionTeamStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  state: SessionTeamLifecycleState;
  team: SessionTeamSnapshot | null;
}

export interface PersistedAgentTeamMember {
  name: string;
  agentId: string;
  taskId?: string;
  agentType?: string;
  resolvedModel?: string;
  sessionId?: string;
  status?: 'running' | 'idle' | 'stopped';
  color?: string;
  description?: string;
  joinedAt?: string;
  updatedAt?: string;
  idleSince?: string;
}

export interface PersistedAgentTeamConfig {
  name: string;
  description?: string;
  leadSessionId: string;
  createdAt: string;
  updatedAt: string;
  members: PersistedAgentTeamMember[];
}

export interface SessionTeamHost {
  isLive(sessionId: string): boolean;
  getConfigSessionId?(sessionId: string): string | undefined;
  getTaskRegistry(sessionId: string): Pick<TaskRegistry, 'all'> | undefined;
  listTasks?(sessionId: string): Promise<readonly TaskListItem[]>;
  isLeadActive(sessionId: string): boolean;
  isAgentTeamsEnabled?(): boolean;
  getConfigHomeDir?(): string;
  readTeamConfig?(teamName: string): Promise<PersistedAgentTeamConfig | null>;
  now?(): number;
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

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function normalizeSubmissionState(
  value: unknown,
): SessionTeamTaskSubmissionState | undefined {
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
): SessionTeamTaskVerificationState | undefined {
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

function extractTaskVerificationFields(
  metadata: Record<string, unknown> | undefined,
): Pick<
  SessionTeamTask,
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

function serializeTeamTask(task: TaskListItem): SessionTeamTask {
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

function sanitizeTeamPathComponent(teamName: string): string {
  return `v-${Buffer.from(teamName, 'utf8').toString('base64url')}`;
}

export async function readHarnessTeamConfig(
  teamName: string,
  configHomeDir: string = getConfigHomeDir(),
): Promise<PersistedAgentTeamConfig | null> {
  const configPath = path.join(
    configHomeDir,
    'teams',
    sanitizeTeamPathComponent(teamName),
    'config.json',
  );
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (
    !record ||
    typeof record['name'] !== 'string' ||
    typeof record['leadSessionId'] !== 'string' ||
    !Array.isArray(record['members'])
  ) {
    return null;
  }
  const members: PersistedAgentTeamMember[] = [];
  for (const entry of record['members']) {
    const member = asRecord(entry);
    if (
      !member ||
      typeof member['name'] !== 'string' ||
      typeof member['agentId'] !== 'string'
    ) {
      continue;
    }
    const status = member['status'];
    members.push({
      name: member['name'],
      agentId: member['agentId'],
      ...(typeof member['taskId'] === 'string'
        ? { taskId: member['taskId'] }
        : {}),
      ...(typeof member['agentType'] === 'string'
        ? { agentType: member['agentType'] }
        : {}),
      ...(typeof member['resolvedModel'] === 'string'
        ? { resolvedModel: member['resolvedModel'] }
        : {}),
      ...(typeof member['sessionId'] === 'string'
        ? { sessionId: member['sessionId'] }
        : {}),
      ...(status === 'running' || status === 'idle' || status === 'stopped'
        ? { status }
        : {}),
      ...(typeof member['color'] === 'string'
        ? { color: member['color'] }
        : {}),
      ...(typeof member['description'] === 'string'
        ? { description: member['description'] }
        : {}),
      ...(typeof member['joinedAt'] === 'string'
        ? { joinedAt: member['joinedAt'] }
        : {}),
      ...(typeof member['updatedAt'] === 'string'
        ? { updatedAt: member['updatedAt'] }
        : {}),
      ...(typeof member['idleSince'] === 'string'
        ? { idleSince: member['idleSince'] }
        : {}),
    });
  }
  return {
    name: record['name'],
    ...(typeof record['description'] === 'string'
      ? { description: record['description'] }
      : {}),
    leadSessionId: record['leadSessionId'],
    createdAt:
      typeof record['createdAt'] === 'string' ? record['createdAt'] : '',
    updatedAt:
      typeof record['updatedAt'] === 'string' ? record['updatedAt'] : '',
    members,
  };
}

function mapLiveTeammateStatus(
  task: AgentUnifiedTask,
): SessionTeamMemberStatus {
  switch (task.status) {
    case 'killed':
      return 'cancelled';
    case 'failed':
      return 'failed';
    case 'completed':
      return 'completed';
    case 'paused':
      return 'idle';
    case 'pending':
    case 'running':
    default:
      return task.isIdle === true ? 'idle' : 'running';
  }
}

function mapPersistedMemberStatus(
  status: PersistedAgentTeamMember['status'],
): SessionTeamMemberStatus {
  switch (status) {
    case 'running':
      return 'running';
    case 'stopped':
      return 'completed';
    case 'idle':
    default:
      return 'idle';
  }
}

function liveTaskActivity(task: AgentUnifiedTask): string | undefined {
  const recent = task.progress?.recentActivity;
  if (recent && recent.length > 0) {
    for (let index = recent.length - 1; index >= 0; index -= 1) {
      const item = recent[index];
      if (item.status !== 'running') continue;
      const label =
        nonEmptyString(item.description) ??
        nonEmptyString(item.displayName) ??
        nonEmptyString(item.content);
      if (label) return label;
    }
  }
  return undefined;
}

export async function handleSessionTeam(
  params: Record<string, unknown>,
  host: SessionTeamHost,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  const rawTeamName = params['teamName'];
  const rawCreatedAt = params['createdAt'];

  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  if (
    rawTeamName !== undefined &&
    (typeof rawTeamName !== 'string' ||
      rawTeamName.trim().length === 0 ||
      rawTeamName.length > MAX_TEAM_NAME_LENGTH)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid teamName parameter');
  }
  if (
    rawCreatedAt !== undefined &&
    (typeof rawCreatedAt !== 'number' ||
      !Number.isSafeInteger(rawCreatedAt) ||
      rawCreatedAt <= 0)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid createdAt parameter');
  }

  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const requestedTeamName =
    rawTeamName !== undefined ? rawTeamName.trim() : undefined;
  const requestedCreatedAt = rawCreatedAt;
  const configSessionId = host.getConfigSessionId?.(sessionId) ?? sessionId;
  const derivedTeamName = deriveSessionTeamName(configSessionId);
  const now = host.now?.() ?? Date.now();

  const allTasks = host.getTaskRegistry(sessionId)?.all() ?? [];
  const allLiveTeammateTasks = allTasks.filter(
    (task): task is AgentUnifiedTask =>
      task.type === IN_PROCESS_TEAMMATE_TASK_TYPE &&
      (task.sessionId === undefined ||
        normalizeSessionId(task.sessionId) === sessionId),
  );

  const targetTeamName =
    requestedTeamName ?? allLiveTeammateTasks[0]?.teamName ?? derivedTeamName;

  const liveTeammateTasks = allLiveTeammateTasks.filter(
    (task) => (task.teamName ?? derivedTeamName) === targetTeamName,
  );

  const readConfig =
    host.readTeamConfig ??
    ((name: string) => readHarnessTeamConfig(name, host.getConfigHomeDir?.()));
  const rawPersistedConfig = await readConfig(targetTeamName);
  const persistedConfig =
    rawPersistedConfig &&
    normalizeSessionId(rawPersistedConfig.leadSessionId) === sessionId
      ? rawPersistedConfig
      : null;

  const teamsEnabled = host.isAgentTeamsEnabled?.() ?? isAgentTeamsEnabled();
  if (liveTeammateTasks.length === 0 && !persistedConfig) {
    const emptyState: SessionTeamLifecycleState =
      requestedTeamName !== undefined ? 'ended' : 'not_found';
    const result: SessionTeamStatus = {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      state: emptyState,
      team: null,
    };
    return result as unknown as Record<string, unknown>;
  }

  let earliestTaskStart: number | undefined;
  for (const task of liveTeammateTasks) {
    if (
      Number.isFinite(task.startTime) &&
      task.startTime > 0 &&
      (earliestTaskStart === undefined || task.startTime < earliestTaskStart)
    ) {
      earliestTaskStart = task.startTime;
    }
  }
  const createdAt =
    parseTimestampMs(persistedConfig?.createdAt) ?? earliestTaskStart ?? now;

  if (requestedCreatedAt !== undefined && createdAt !== requestedCreatedAt) {
    const result: SessionTeamStatus = {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      state: 'replaced',
      team: null,
    };
    return result as unknown as Record<string, unknown>;
  }

  let rawTaskList: readonly TaskListItem[] = [];
  if (host.listTasks) {
    try {
      rawTaskList = await host.listTasks(sessionId);
    } catch {
      rawTaskList = [];
    }
  }
  const tasks = rawTaskList
    .filter((task) => !isInternalTask(task))
    .map(serializeTeamTask);

  const activeTaskByOwner = new Map<string, string>();
  for (const task of tasks) {
    if (task.status !== 'in_progress' || !task.owner) continue;
    const label = task.activeForm?.trim() || task.subject;
    if (label && !activeTaskByOwner.has(task.owner)) {
      activeTaskByOwner.set(task.owner, label);
    }
  }

  const persistedLead = persistedConfig?.members.find(
    (member) => member.name === TEAM_LEAD_NAME,
  );
  const leadAgentId = persistedLead?.agentId ?? configSessionId;
  const leadActivity =
    activeTaskByOwner.get(TEAM_LEAD_NAME) ?? activeTaskByOwner.get(leadAgentId);
  const leadMember: SessionTeamMember = {
    agentId: leadAgentId,
    name: TEAM_LEAD_NAME,
    isLead: true,
    status: host.isLeadActive(sessionId) ? 'running' : 'idle',
    joinedAt: parseTimestampMs(persistedLead?.joinedAt) ?? createdAt,
    ...(parseTimestampMs(persistedLead?.updatedAt) !== undefined
      ? { lastActivityAt: parseTimestampMs(persistedLead?.updatedAt) }
      : {}),
    ...(leadActivity !== undefined ? { currentActivity: leadActivity } : {}),
    sessionId: configSessionId,
  };

  const isPreferredLiveTask = (
    candidate: AgentUnifiedTask,
    current: AgentUnifiedTask | undefined,
  ): boolean => {
    if (!current) return true;
    const candidateActive =
      candidate.status === 'running' || candidate.status === 'pending';
    const currentActive =
      current.status === 'running' || current.status === 'pending';
    if (candidateActive !== currentActive) return candidateActive;
    return candidate.startTime >= current.startTime;
  };

  const liveByAgentId = new Map<string, AgentUnifiedTask>();
  const liveByName = new Map<string, AgentUnifiedTask>();
  for (const task of liveTeammateTasks) {
    if (isPreferredLiveTask(task, liveByAgentId.get(task.agentId))) {
      liveByAgentId.set(task.agentId, task);
    }
    const lowerName = task.agentName.toLowerCase();
    if (isPreferredLiveTask(task, liveByName.get(lowerName))) {
      liveByName.set(lowerName, task);
    }
  }

  const emittedAgentIds = new Set<string>();
  const emittedNames = new Set<string>();
  const teammates: SessionTeamMember[] = [];

  for (const member of persistedConfig?.members ?? []) {
    if (member.name === TEAM_LEAD_NAME) continue;
    const liveTask =
      liveByAgentId.get(member.agentId) ??
      liveByName.get(member.name.toLowerCase());
    const effectiveAgentId = liveTask?.agentId ?? member.agentId;
    const effectiveName = liveTask?.agentName ?? member.name;
    emittedAgentIds.add(effectiveAgentId);
    emittedAgentIds.add(member.agentId);
    emittedNames.add(effectiveName.toLowerCase());
    emittedNames.add(member.name.toLowerCase());

    const status = liveTask
      ? mapLiveTeammateStatus(liveTask)
      : mapPersistedMemberStatus(member.status);
    const taskActivity =
      activeTaskByOwner.get(member.name) ??
      activeTaskByOwner.get(member.agentId);
    const currentActivity =
      status === 'running'
        ? ((liveTask ? liveTaskActivity(liveTask) : undefined) ?? taskActivity)
        : undefined;
    const model = liveTask?.resolvedModel ?? member.resolvedModel;
    const color = liveTask?.color ?? member.color;
    const agentType = liveTask?.agentType ?? member.agentType;
    const joinedAt =
      parseTimestampMs(member.joinedAt) ??
      (liveTask && liveTask.startTime > 0 ? liveTask.startTime : undefined);
    const lastActivityAt =
      liveTask?.endTime ?? parseTimestampMs(member.updatedAt);

    teammates.push({
      agentId: effectiveAgentId,
      name: effectiveName,
      isLead: false,
      status,
      ...(agentType !== undefined ? { agentType } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(color !== undefined ? { color } : {}),
      ...(currentActivity !== undefined ? { currentActivity } : {}),
      ...(joinedAt !== undefined ? { joinedAt } : {}),
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
      ...(member.sessionId !== undefined
        ? { sessionId: member.sessionId }
        : {}),
    });
  }

  for (const task of liveByName.values()) {
    if (
      emittedAgentIds.has(task.agentId) ||
      emittedNames.has(task.agentName.toLowerCase())
    ) {
      continue;
    }
    emittedAgentIds.add(task.agentId);
    emittedNames.add(task.agentName.toLowerCase());
    const status = mapLiveTeammateStatus(task);
    const taskActivity =
      activeTaskByOwner.get(task.agentName) ??
      activeTaskByOwner.get(task.agentId);
    const currentActivity =
      status === 'running'
        ? (liveTaskActivity(task) ?? taskActivity)
        : undefined;

    teammates.push({
      agentId: task.agentId,
      name: task.agentName,
      isLead: false,
      status,
      agentType: task.agentType,
      ...(task.resolvedModel !== undefined
        ? { model: task.resolvedModel }
        : {}),
      ...(task.color !== undefined ? { color: task.color } : {}),
      ...(currentActivity !== undefined ? { currentActivity } : {}),
      ...(task.startTime > 0 ? { joinedAt: task.startTime } : {}),
      ...(task.endTime !== undefined ? { lastActivityAt: task.endTime } : {}),
    });
  }

  const hasLiveActivity =
    liveTeammateTasks.length > 0 ||
    (teamsEnabled &&
      Boolean(
        persistedConfig?.members.some(
          (member) =>
            member.name !== TEAM_LEAD_NAME && member.status !== 'stopped',
        ),
      ));
  const state: SessionTeamLifecycleState = hasLiveActivity
    ? 'live'
    : 'persisted';

  const snapshot: SessionTeamSnapshot = {
    name: persistedConfig?.name ?? targetTeamName,
    ...(persistedConfig?.description !== undefined
      ? { description: persistedConfig.description }
      : {}),
    createdAt,
    leadAgentId,
    leadSessionId: configSessionId,
    members: [leadMember, ...teammates],
    tasks,
    updatedAt: now,
  };

  const result: SessionTeamStatus = {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    state,
    team: snapshot,
  };
  return result as unknown as Record<string, unknown>;
}
