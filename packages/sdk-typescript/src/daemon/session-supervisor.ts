/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const SESSION_SUPERVISOR_LIMIT = 24;
export const SESSION_SUPERVISOR_CATEGORIES = [
  'decision',
  'followup',
  'waiting',
  'running',
  'completed',
  'unknown',
] as const;

export interface SessionSupervisorRequest {
  modelServiceId: string;
  registryRouteKey: string;
  sessionIds: string[];
  /** Omit for one batch, use 'new' for multiple. Echo the returned ID on retry. */
  roundId?: string;
}

export interface SessionSupervisorFollowUpRequest {
  sessionId: string;
  version: string;
  prompt: string;
  confirmed: true;
}

export type SupervisorJsonRequest = (
  path: string,
  label: string,
  opts: {
    method?: string;
    body?: unknown;
    timeoutMs?: number;
    mode?: 'transport' | 'rest';
    signal?: AbortSignal;
  },
) => Promise<unknown>;

const diagnostics = [
  'insufficient',
  'uncertain',
  'rateLimited',
  'timeout',
  'unavailable',
  'invalid',
] as const;

export interface SessionSupervisorItem {
  diagnostic?: (typeof diagnostics)[number];
  workspaceId: string;
  sessionId: string;
  version: string;
  category: (typeof SESSION_SUPERVISOR_CATEGORIES)[number];
  reason: string;
  excerpted?: true;
  canFollowUp?: boolean;
  followUpIntent?: 'clarify_blocker' | 'check_delivery';
}

export function validateSupervisorResult(
  value: unknown,
  workspaceId: string,
  ids: Set<string>,
  roundId?: string,
) {
  const result = value as { items: SessionSupervisorItem[]; roundId?: string };
  if (
    ((roundId !== undefined || result?.roundId !== undefined) &&
      (typeof result?.roundId !== 'string' ||
        !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(result.roundId) ||
        (roundId !== undefined &&
          roundId !== 'new' &&
          result.roundId !== roundId) ||
        result.items?.length !== ids.size)) ||
    !Array.isArray(result?.items) ||
    result.items.some(
      (item) =>
        item?.workspaceId !== workspaceId ||
        !ids.delete(item.sessionId) ||
        typeof item.version !== 'string' ||
        !item.version.trim() ||
        !SESSION_SUPERVISOR_CATEGORIES.includes(item.category) ||
        (item.diagnostic !== undefined &&
          (item.category !== 'unknown' ||
            !diagnostics.includes(item.diagnostic))) ||
        (item.excerpted !== undefined &&
          (item.excerpted !== true || item.canFollowUp)) ||
        (item.canFollowUp && item.category !== 'followup') ||
        (item.canFollowUp !== undefined &&
          typeof item.canFollowUp !== 'boolean') ||
        (item.followUpIntent !== undefined &&
          (item.category !== 'followup' ||
            (item.followUpIntent !== 'clarify_blocker' &&
              item.followUpIntent !== 'check_delivery'))) ||
        typeof item.reason !== 'string',
    )
  )
    throw new Error('Invalid session supervisor result');
  return result;
}

export async function triageSessions(
  jsonRequest: SupervisorJsonRequest,
  workspaceId: string,
  {
    modelServiceId,
    registryRouteKey,
    sessionIds,
    roundId,
  }: SessionSupervisorRequest,
  signal?: AbortSignal,
): Promise<{ items: SessionSupervisorItem[]; roundId?: string }> {
  const ids = new Set(sessionIds);
  if (
    !workspaceId.trim() ||
    workspaceId === '.' ||
    workspaceId === '..' ||
    !modelServiceId.trim() ||
    typeof registryRouteKey !== 'string' ||
    !registryRouteKey.trim() ||
    !Array.isArray(sessionIds) ||
    !ids.size ||
    ids.size > SESSION_SUPERVISOR_LIMIT ||
    ids.size !== sessionIds.length ||
    sessionIds.some((id) => !id.trim())
  ) {
    throw new Error('Invalid session supervisor scope');
  }
  const value = await jsonRequest(
    `/workspaces/${encodeURIComponent(workspaceId)}/session-supervisor/triage`,
    'POST /workspaces/:workspaceId/session-supervisor/triage',
    {
      method: 'POST',
      body: { modelServiceId, registryRouteKey, sessionIds, roundId },
      mode: 'rest',
      signal,
      timeoutMs: 120_000,
    },
  );
  return validateSupervisorResult(value, workspaceId, ids, roundId);
}

export async function followUpSession(
  jsonRequest: SupervisorJsonRequest,
  isConflictError: (error: unknown) => boolean,
  workspaceId: string,
  { sessionId, version, prompt, confirmed }: SessionSupervisorFollowUpRequest,
  signal?: AbortSignal,
): Promise<'sent' | 'stale'> {
  if (
    !workspaceId.trim() ||
    workspaceId === '.' ||
    workspaceId === '..' ||
    !sessionId.trim() ||
    !version.trim() ||
    !prompt.trim() ||
    prompt.trim().length > 4000 ||
    confirmed !== true
  ) {
    throw new Error('Invalid session supervisor confirmation');
  }
  try {
    const value = await jsonRequest(
      `/workspaces/${encodeURIComponent(workspaceId)}/session-supervisor/follow-up`,
      'POST /workspaces/:workspaceId/session-supervisor/follow-up',
      {
        method: 'POST',
        body: { sessionId, version, prompt: prompt.trim(), confirmed },
        mode: 'rest',
        signal,
      },
    );
    const status = (value as { status?: unknown })?.status;
    if (status !== 'sent' && status !== 'stale') {
      throw new Error('Invalid session supervisor delivery result');
    }
    return status;
  } catch (error) {
    if (isConflictError(error)) return 'stale';
    throw error;
  }
}
