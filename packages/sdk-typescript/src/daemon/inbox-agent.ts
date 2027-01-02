/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { validators, type DaemonInboxModelRouting } from './inbox-scheduler.js';

export type DaemonInboxActionKind =
  | 'archive_session'
  | 'dispatch_playbook'
  | 'escalate_human'
  | 'defer';

export interface DaemonInboxProposedAction {
  actionId: string;
  kind: DaemonInboxActionKind;
  risk: 'low' | 'medium' | 'high';
  title: string;
  reason: string;
  workspaceId?: string;
  sessionId?: string;
  eventId: string;
  eventVersion: string;
  playbookId?: string;
  promptPreview?: string;
  executable: boolean;
}

export interface DaemonInboxPlanStats {
  totalEvents: number;
  clusteredCount: number;
  autoCleanCandidates: number;
  suppressedActiveCount: number;
}

export type DaemonInboxAuditStatus =
  | 'succeeded'
  | 'skipped_stale'
  | 'skipped_busy'
  | 'skipped_watching'
  | 'failed'
  | 'undone';

export type DaemonInboxExecutionSource = 'manual' | 'autopilot';

export interface DaemonInboxAuditEntry {
  executionId: string;
  actionId: string;
  kind: 'archive_session' | 'dispatch_playbook';
  workspaceId: string;
  sessionId: string;
  eventId: string;
  eventVersion: string;
  title: string;
  status: DaemonInboxAuditStatus;
  detail?: string;
  executedAt: number;
  undoneAt?: number;
  canUndo: boolean;
  source?: DaemonInboxExecutionSource;
  modelRouting?: DaemonInboxModelRouting;
}

export interface DaemonInboxAutopilotStatus {
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  settleMs: number;
  maxActionsPerTick: number;
  lastTickAt?: number;
  nextTickAt?: number;
  autoArchivedCount: number;
  lastError?: string;
}

export interface DaemonInboxAutopilotResult {
  autopilot: DaemonInboxAutopilotStatus;
}

export interface DaemonInboxExecuteResult {
  results: DaemonInboxAuditEntry[];
}

export interface DaemonInboxUndoResult {
  entry: DaemonInboxAuditEntry;
}

export interface DaemonInboxAgentState {
  models: Array<{ id: string; label: string }>;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  defaultModelId?: string;
  audit?: DaemonInboxAuditEntry[];
  autopilot?: DaemonInboxAutopilotStatus;
}

export interface DaemonInboxEventPayload {
  deliveryId: string;
  repository: string;
  prNumber: number;
  headSha: string;
  workspaceId: string;
  action: 'review' | 'verify-pr';
}

export interface DaemonInboxEvent {
  eventNumber?: number;
  id: string;
  version: string;
  kind: string;
  workspaceId?: string;
  sessionId?: string;
  summary: string;
  occurredAt: number;
  payload?: DaemonInboxEventPayload;
  taskKey?: string;
}

export interface DaemonInboxAnalysis {
  answer: string;
  groups: Array<{
    title: string;
    reason: string;
    disposition: 'human' | 'watch' | 'info';
    eventIds: string[];
  }>;
  events: DaemonInboxEvent[];
  /** True when the server started this answer without prior conversation context. */
  reset?: boolean;
  actions?: DaemonInboxProposedAction[];
  stats?: DaemonInboxPlanStats;
}

const ACTION_KINDS = new Set<string>([
  'archive_session',
  'dispatch_playbook',
  'escalate_human',
  'defer',
]);
const EXECUTABLE_ACTION_KINDS = new Set<string>([
  'archive_session',
  'dispatch_playbook',
]);
const ACTION_RISKS = new Set<string>(['low', 'medium', 'high']);
const AUDIT_STATUSES = new Set<string>([
  'succeeded',
  'skipped_stale',
  'skipped_busy',
  'skipped_watching',
  'failed',
  'undone',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isProposedAction(value: unknown): value is DaemonInboxProposedAction {
  if (!isRecord(value)) return false;
  if (
    !isNonEmptyString(value['actionId']) ||
    typeof value['kind'] !== 'string' ||
    !ACTION_KINDS.has(value['kind']) ||
    typeof value['risk'] !== 'string' ||
    !ACTION_RISKS.has(value['risk']) ||
    typeof value['title'] !== 'string' ||
    typeof value['reason'] !== 'string' ||
    !isOptionalString(value['workspaceId']) ||
    !isOptionalString(value['sessionId']) ||
    typeof value['eventId'] !== 'string' ||
    typeof value['eventVersion'] !== 'string' ||
    !isOptionalString(value['playbookId']) ||
    !isOptionalString(value['promptPreview']) ||
    typeof value['executable'] !== 'boolean'
  ) {
    return false;
  }
  if (value['executable'] && !EXECUTABLE_ACTION_KINDS.has(value['kind'])) {
    return false;
  }
  return true;
}

function isPlanStats(value: unknown): value is DaemonInboxPlanStats {
  if (!isRecord(value)) return false;
  return (
    isNonNegativeInt(value['totalEvents']) &&
    isNonNegativeInt(value['clusteredCount']) &&
    isNonNegativeInt(value['autoCleanCandidates']) &&
    isNonNegativeInt(value['suppressedActiveCount'])
  );
}

const AUDIT_SOURCES = new Set<string>(['manual', 'autopilot']);

function isFiniteNonNeg(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isAutopilotStatus(
  value: unknown,
): value is DaemonInboxAutopilotStatus {
  if (!isRecord(value)) return false;
  return (
    typeof value['enabled'] === 'boolean' &&
    typeof value['running'] === 'boolean' &&
    isFiniteNonNeg(value['intervalMs']) &&
    isFiniteNonNeg(value['settleMs']) &&
    isFiniteNonNeg(value['maxActionsPerTick']) &&
    (value['lastTickAt'] === undefined ||
      isFiniteNonNeg(value['lastTickAt'])) &&
    (value['nextTickAt'] === undefined ||
      isFiniteNonNeg(value['nextTickAt'])) &&
    isFiniteNonNeg(value['autoArchivedCount']) &&
    isOptionalString(value['lastError'])
  );
}

function isAuditEntry(value: unknown): value is DaemonInboxAuditEntry {
  if (!isRecord(value)) return false;
  return (
    isNonEmptyString(value['executionId']) &&
    isNonEmptyString(value['actionId']) &&
    typeof value['kind'] === 'string' &&
    EXECUTABLE_ACTION_KINDS.has(value['kind']) &&
    typeof value['workspaceId'] === 'string' &&
    typeof value['sessionId'] === 'string' &&
    typeof value['eventId'] === 'string' &&
    typeof value['eventVersion'] === 'string' &&
    typeof value['title'] === 'string' &&
    typeof value['status'] === 'string' &&
    AUDIT_STATUSES.has(value['status']) &&
    isOptionalString(value['detail']) &&
    (value['modelRouting'] === undefined ||
      validators().isModelRouting(value['modelRouting'])) &&
    typeof value['executedAt'] === 'number' &&
    Number.isFinite(value['executedAt']) &&
    (value['undoneAt'] === undefined ||
      (typeof value['undoneAt'] === 'number' &&
        Number.isFinite(value['undoneAt']))) &&
    typeof value['canUndo'] === 'boolean' &&
    (value['source'] === undefined ||
      (typeof value['source'] === 'string' &&
        AUDIT_SOURCES.has(value['source'])))
  );
}

function hasUniqueAuditIds(entries: readonly DaemonInboxAuditEntry[]): boolean {
  return (
    new Set(entries.map((entry) => entry.executionId)).size === entries.length
  );
}

export function validateInboxState(value: unknown): DaemonInboxAgentState {
  const state = value as DaemonInboxAgentState;
  if (
    !isRecord(value) ||
    !Array.isArray(state?.models) ||
    !state.models.every(
      (m) =>
        isRecord(m) &&
        typeof m['id'] === 'string' &&
        Boolean(m['id']) &&
        typeof m['label'] === 'string',
    ) ||
    !Array.isArray(state.messages) ||
    !state.messages.every(
      (m) =>
        isRecord(m) &&
        (m['role'] === 'user' || m['role'] === 'assistant') &&
        typeof m['text'] === 'string',
    ) ||
    (state.defaultModelId !== undefined &&
      !isNonEmptyString(state.defaultModelId)) ||
    (state.audit !== undefined &&
      (!Array.isArray(state.audit) ||
        !state.audit.every(isAuditEntry) ||
        !hasUniqueAuditIds(state.audit))) ||
    (state.autopilot !== undefined && !isAutopilotStatus(state.autopilot))
  )
    throw new Error('Invalid inbox agent state');
  return state;
}

function isEventNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isInboxEventPayload(value: unknown): value is DaemonInboxEventPayload {
  return (
    isRecord(value) &&
    isNonEmptyString(value['deliveryId']) &&
    isNonEmptyString(value['repository']) &&
    isEventNumber(value['prNumber']) &&
    isNonEmptyString(value['headSha']) &&
    isNonEmptyString(value['workspaceId']) &&
    (value['action'] === 'review' || value['action'] === 'verify-pr')
  );
}

function isInboxEvent(e: unknown): e is DaemonInboxEvent {
  return (
    isRecord(e) &&
    typeof e['id'] === 'string' &&
    typeof e['summary'] === 'string' &&
    typeof e['kind'] === 'string' &&
    typeof e['version'] === 'string' &&
    typeof e['occurredAt'] === 'number' &&
    Number.isFinite(e['occurredAt']) &&
    isOptionalString(e['workspaceId']) &&
    isOptionalString(e['sessionId']) &&
    (e['payload'] === undefined || isInboxEventPayload(e['payload'])) &&
    (e['taskKey'] === undefined || isNonEmptyString(e['taskKey'])) &&
    (e['eventNumber'] === undefined || isEventNumber(e['eventNumber']))
  );
}

export function getInboxEventRequest(
  eventNumber: number,
  signal?: AbortSignal,
) {
  if (!isEventNumber(eventNumber))
    throw new RangeError('Invalid inbox event number');
  function validate(value: unknown) {
    const event = isRecord(value) ? value['event'] : undefined;
    if (!isInboxEvent(event) || event.eventNumber !== eventNumber)
      throw new Error('Invalid inbox event');
    return { event: { ...event, eventNumber } };
  }
  return [
    `/daemon/inbox/events/${eventNumber}`,
    'GET /daemon/inbox/events/:eventNumber',
    { mode: 'rest' as const, signal, validate },
  ] as const;
}

export function validateInboxAnalysis(value: unknown): DaemonInboxAnalysis {
  const result = value as DaemonInboxAnalysis;
  if (
    !isRecord(value) ||
    typeof result?.answer !== 'string' ||
    (result.reset !== undefined && typeof result.reset !== 'boolean') ||
    !Array.isArray(result.groups) ||
    !result.groups.every(
      (g) =>
        isRecord(g) &&
        typeof g['title'] === 'string' &&
        typeof g['reason'] === 'string' &&
        typeof g['disposition'] === 'string' &&
        ['human', 'watch', 'info'].includes(g['disposition']) &&
        Array.isArray(g['eventIds']) &&
        g['eventIds'].every((id) => typeof id === 'string'),
    ) ||
    !Array.isArray(result.events) ||
    !result.events.every(isInboxEvent) ||
    new Set(result.events.map((e) => e.id)).size !== result.events.length ||
    (result.actions !== undefined &&
      (!Array.isArray(result.actions) ||
        !result.actions.every(isProposedAction) ||
        new Set(result.actions.map((a) => a.actionId)).size !==
          result.actions.length)) ||
    (result.stats !== undefined && !isPlanStats(result.stats))
  )
    throw new Error('Invalid inbox analysis');
  return result;
}

export function validateInboxExecuteResult(
  value: unknown,
): DaemonInboxExecuteResult {
  if (
    !isRecord(value) ||
    !Array.isArray(value['results']) ||
    !value['results'].every(isAuditEntry) ||
    !hasUniqueAuditIds(value['results'])
  ) {
    throw new Error('Invalid inbox execute result');
  }
  return value as unknown as DaemonInboxExecuteResult;
}

export function validateInboxUndoResult(value: unknown): DaemonInboxUndoResult {
  if (!isRecord(value) || !isAuditEntry(value['entry'])) {
    throw new Error('Invalid inbox undo result');
  }
  return value as unknown as DaemonInboxUndoResult;
}

export function validateInboxAutopilotResult(
  value: unknown,
): DaemonInboxAutopilotResult {
  if (!isRecord(value) || !isAutopilotStatus(value['autopilot'])) {
    throw new Error('Invalid inbox autopilot result');
  }
  return value as unknown as DaemonInboxAutopilotResult;
}

export function inboxPrSettingsRequest(
  body?: {
    revision: string;
    enabled: boolean;
    modelServiceId: string;
    maxConcurrentTasks: number;
    repositories: Record<string, string>;
    models?: string[];
  },
  signal?: AbortSignal,
) {
  const path = '/daemon/inbox/github-pr-settings';
  return [
    path,
    `${body ? 'POST' : 'GET'} ${path}`,
    {
      mode: 'rest' as const,
      signal,
      ...(body ? { method: 'POST' as const, body } : {}),
      validate: validatePrSettings,
    },
  ] as const;
}

export function validatePrSettings(value: unknown) {
  if (isRecord(value)) {
    const {
      revision,
      enabled,
      modelServiceId,
      maxConcurrentTasks,
      repositories,
      models,
    } = value;
    if (
      typeof revision === 'string' &&
      typeof enabled === 'boolean' &&
      typeof modelServiceId === 'string' &&
      typeof maxConcurrentTasks === 'number' &&
      Number.isInteger(maxConcurrentTasks) &&
      maxConcurrentTasks >= 1 &&
      maxConcurrentTasks <= 16 &&
      isRecord(repositories) &&
      Object.values(repositories).every((x) => typeof x === 'string') &&
      Array.isArray(models) &&
      models.every((x) => typeof x === 'string')
    )
      return {
        revision,
        enabled,
        modelServiceId,
        maxConcurrentTasks,
        repositories: repositories as Record<string, string>,
        models: models as string[],
      };
  }
  throw new Error('Invalid PR settings');
}

const prFailureCodes = [
  'token_budget_exceeded',
  'request_budget_exceeded',
  'usage_unknown',
  'container_start_timeout',
  'model_unavailable',
  'invalid_report',
] as const;

export interface InboxPrTask {
  failureCode?: (typeof prFailureCodes)[number];
  taskId: string;
  repository: string;
  prNumber: number;
  headSha: string;
  action: 'review';
  workspaceId: string;
  modelServiceId: string;
  state: string;
  sessionId?: string;
}

export function getInboxPrTasksRequest(
  workspaceId: string,
  signal?: AbortSignal,
) {
  if (!workspaceId.trim()) throw new Error('Missing workspace ID');
  const path = '/daemon/inbox/github-pr-tasks';
  return [
    `${path}?workspaceId=${encodeURIComponent(workspaceId)}`,
    `GET ${path}`,
    {
      mode: 'rest' as const,
      signal,
      validate: (raw: unknown): InboxPrTask[] => {
        if (!isRecord(raw) || !Array.isArray(raw['tasks']))
          throw new Error('Invalid PR task list');
        return raw['tasks'].map((task: unknown): InboxPrTask => {
          if (!isRecord(task)) throw new Error('Invalid PR task');
          const {
            taskId,
            repository,
            prNumber,
            headSha,
            action,
            modelServiceId,
            state,
            sessionId,
          } = task;
          if (
            task['workspaceId'] !== workspaceId ||
            typeof taskId !== 'string' ||
            !taskId ||
            typeof repository !== 'string' ||
            typeof prNumber !== 'number' ||
            !Number.isSafeInteger(prNumber) ||
            prNumber < 1 ||
            typeof headSha !== 'string' ||
            typeof state !== 'string' ||
            typeof modelServiceId !== 'string' ||
            action !== 'review' ||
            (sessionId !== undefined && typeof sessionId !== 'string')
          )
            throw new Error('Invalid PR task');
          return {
            failureCode:
              state === 'failed'
                ? prFailureCodes.find((code) => code === task['failureCode'])
                : undefined,
            taskId,
            workspaceId,
            repository,
            prNumber,
            headSha,
            action,
            modelServiceId,
            state,
            sessionId,
          };
        });
      },
    },
  ] as const;
}

export interface TokenCounts {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
}
export interface InboxPrUsage {
  summary: TokenCounts & { requests: number; unknownRequests: number };
  requests: TokenCounts[];
  maxRequests?: number;
  maxTokens?: number;
  elapsedMs?: number;
}
export function getInboxPrUsageRequest(
  workspaceId: string,
  taskId: string,
  signal?: AbortSignal,
) {
  if (!workspaceId.trim()) throw new Error('Missing workspace ID');
  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) throw new Error('Invalid task ID');
  function count(value: unknown) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      throw new Error('Invalid PR usage');
    return value;
  }
  function tokens(value: unknown) {
    if (!isRecord(value)) throw new Error('Invalid PR usage');
    const field = (key: string) =>
      value[key] === null ? null : count(value[key]);
    return {
      inputTokens: field('inputTokens'),
      outputTokens: field('outputTokens'),
      cachedTokens: field('cachedTokens'),
      totalTokens: field('totalTokens'),
    };
  }
  return [
    `/daemon/inbox/github-pr-tasks/${taskId}/usage?workspaceId=${encodeURIComponent(workspaceId)}`,
    'GET /daemon/inbox/github-pr-tasks/:taskId/usage',
    {
      mode: 'rest' as const,
      signal,
      validate: (raw: unknown): InboxPrUsage => {
        if (
          !isRecord(raw) ||
          !isRecord(raw['summary']) ||
          !Array.isArray(raw['requests'])
        )
          throw new Error('Invalid PR usage');
        const { summary, requests, maxRequests, maxTokens, elapsedMs } = raw;
        if (!requests.length || summary['requests'] !== requests.length)
          throw new Error('Invalid PR usage');
        return {
          summary: {
            ...tokens(summary),
            requests: requests.length,
            unknownRequests: count(summary['unknownRequests']),
          },
          requests: requests.map(tokens),
          maxRequests:
            maxRequests === undefined ? undefined : count(maxRequests),
          maxTokens: maxTokens === undefined ? undefined : count(maxTokens),
          elapsedMs: elapsedMs === undefined ? undefined : count(elapsedMs),
        };
      },
    },
  ] as const;
}

export function getInboxPrReportRequest(
  workspaceId: string,
  taskId: string,
  signal?: AbortSignal,
) {
  if (!workspaceId.trim()) throw new Error('Missing workspace ID');
  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) throw new Error('Invalid task ID');
  return [
    `/daemon/inbox/github-pr-tasks/${taskId}/report?workspaceId=${encodeURIComponent(workspaceId)}`,
    'GET /daemon/inbox/github-pr-tasks/:taskId/report',
    {
      mode: 'rest' as const,
      signal,
      validate: (raw: unknown) => {
        if (!isRecord(raw) || typeof raw['report'] !== 'string')
          throw new Error('Invalid PR report');
        return raw['report'];
      },
    },
  ] as const;
}

export function getInboxAgentRequest(signal?: AbortSignal) {
  return [
    '/daemon/inbox/agent',
    'GET /daemon/inbox/agent',
    { mode: 'rest' as const, signal, validate: validateInboxState },
  ] as const;
}

export function analyzeInboxRequest(
  body: { modelServiceId: string; question?: string },
  signal?: AbortSignal,
) {
  return [
    '/daemon/inbox/agent',
    'POST /daemon/inbox/agent',
    {
      method: 'POST',
      body,
      mode: 'rest' as const,
      signal,
      timeoutMs: 120_000,
      validate: validateInboxAnalysis,
    },
  ] as const;
}

export function executeInboxActionsRequest(
  body: { actionIds: string[]; confirmed: true; modelServiceId?: string },
  signal?: AbortSignal,
) {
  return [
    '/daemon/inbox/agent/execute',
    'POST /daemon/inbox/agent/execute',
    {
      method: 'POST',
      body,
      mode: 'rest' as const,
      signal,
      timeoutMs: 60_000,
      validate: validateInboxExecuteResult,
    },
  ] as const;
}

export function undoInboxActionRequest(
  body: { executionId: string },
  signal?: AbortSignal,
) {
  return [
    '/daemon/inbox/agent/undo',
    'POST /daemon/inbox/agent/undo',
    {
      method: 'POST',
      body,
      mode: 'rest' as const,
      signal,
      timeoutMs: 30_000,
      validate: validateInboxUndoResult,
    },
  ] as const;
}

export function setInboxAutopilotRequest(
  body: { enabled: boolean },
  signal?: AbortSignal,
) {
  return [
    '/daemon/inbox/agent/autopilot',
    'PATCH /daemon/inbox/agent/autopilot',
    {
      method: 'PATCH',
      body,
      mode: 'rest' as const,
      signal,
      timeoutMs: 30_000,
      validate: validateInboxAutopilotResult,
    },
  ] as const;
}
