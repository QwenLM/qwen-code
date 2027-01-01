/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from './DaemonClient.js';
import { DaemonHttpError } from './DaemonHttpError.js';

export type DaemonScheduledTaskWebhookAuthMode = 'bearer' | 'hmac_sha256';

export type DaemonScheduledTaskWebhookFilterMode = 'all' | 'any';

export type DaemonScheduledTaskWebhookPayloadOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'starts_with'
  | 'ends_with'
  | 'exists'
  | 'not_exists'
  | 'in';

export const SCHEDULED_TASK_WEBHOOK_OPERATORS: readonly DaemonScheduledTaskWebhookPayloadOperator[] =
  [
    'equals',
    'not_equals',
    'contains',
    'starts_with',
    'ends_with',
    'exists',
    'not_exists',
    'in',
  ] as const;

export const SCHEDULED_TASK_WEBHOOK_MAX_CONDITIONS = 10;
export const SCHEDULED_TASK_WEBHOOK_MAX_EVENT_TYPES = 20;
export const SCHEDULED_TASK_WEBHOOK_MAX_DELIVERIES = 50;

export interface DaemonScheduledTaskWebhookPayloadCondition {
  path: string;
  operator: DaemonScheduledTaskWebhookPayloadOperator;
  value?: string;
}

export interface DaemonScheduledTaskWebhookFilter {
  eventTypes?: string[];
  mode?: DaemonScheduledTaskWebhookFilterMode;
  conditions?: DaemonScheduledTaskWebhookPayloadCondition[];
}

export type DaemonScheduledTaskWebhookDeliveryStatus =
  | 'triggered'
  | 'filtered'
  | 'rate_limited'
  | 'concurrency_limited'
  | 'disabled'
  | 'failed';

export interface DaemonScheduledTaskWebhookSummary {
  enabled: boolean;
  authMode: DaemonScheduledTaskWebhookAuthMode;
  secretPreview: string;
  triggerPath: string;
  filter?: DaemonScheduledTaskWebhookFilter;
  secretUpdatedAt: number;
  createdAt: number;
  updatedAt: number;
  lastDeliveryAt?: number | null;
  lastDeliveryStatus?: DaemonScheduledTaskWebhookDeliveryStatus | null;
}

export interface DaemonScheduledTaskWebhookConfig
  extends DaemonScheduledTaskWebhookSummary {
  taskId: string;
  /** Returned once when a secret is initially generated or rotated. */
  secret?: string;
}

export interface DaemonScheduledTaskWebhookUpsertRequest {
  enabled: boolean;
  authMode?: DaemonScheduledTaskWebhookAuthMode;
  filter?: DaemonScheduledTaskWebhookFilter | null;
}

export interface DaemonScheduledTaskWebhookDelivery {
  id: string;
  receivedAt: number;
  eventType: string | null;
  matched: boolean;
  status: DaemonScheduledTaskWebhookDeliveryStatus;
  reason?: string;
  runSessionId?: string;
  payloadPreview: string;
  headers?: Record<string, string>;
}

export interface DaemonScheduledTaskWebhookDeliveriesResponse {
  deliveries: DaemonScheduledTaskWebhookDelivery[];
  total: number;
}

export interface DaemonScheduledTaskWebhookTargetOptions {
  workspaceId?: string;
  expectedSessionId?: string | null;
  signal?: AbortSignal;
}

export interface DaemonScheduledTaskWebhookDeliveriesOptions
  extends DaemonScheduledTaskWebhookTargetOptions {
  limit?: number;
}

export type DaemonScheduledTaskWebhookClient = Pick<
  DaemonClient,
  'requestRest'
>;

export function buildScheduledTaskWebhookPath(
  taskId: string,
  suffix = '',
  options?: Pick<
    DaemonScheduledTaskWebhookDeliveriesOptions,
    'workspaceId' | 'expectedSessionId' | 'limit'
  >,
): string {
  const trimmedTaskId = taskId.trim();
  if (trimmedTaskId.length === 0) {
    throw new Error('Scheduled task id must be a non-empty string');
  }
  const base = options?.workspaceId
    ? `/workspaces/${encodeURIComponent(options.workspaceId)}/scheduled-tasks`
    : '/scheduled-tasks';
  const params = new URLSearchParams();
  if (options?.expectedSessionId !== undefined) {
    params.set('expectedSessionId', options.expectedSessionId ?? '');
  }
  if (
    typeof options?.limit === 'number' &&
    Number.isInteger(options.limit) &&
    options.limit > 0
  ) {
    params.set('limit', String(options.limit));
  }
  const qs = params.toString();
  return `${base}/${encodeURIComponent(trimmedTaskId)}/webhook${suffix}${qs ? `?${qs}` : ''}`;
}

async function readErrorBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function requestWebhookJson<T>(
  client: DaemonScheduledTaskWebhookClient,
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  path: string,
  options?: { body?: unknown; signal?: AbortSignal },
): Promise<T> {
  const res = await client.requestRest(path, {
    method,
    ...(options?.body !== undefined
      ? {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(options.body),
        }
      : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (!res.ok) {
    const body = await readErrorBody(res);
    const message =
      body &&
      typeof body === 'object' &&
      'error' in body &&
      typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `${method} ${path} failed (${res.status})`;
    throw new DaemonHttpError(res.status, body, message);
  }
  return (await res.json()) as T;
}

export async function getScheduledTaskWebhook(
  client: DaemonScheduledTaskWebhookClient,
  taskId: string,
  options?: DaemonScheduledTaskWebhookTargetOptions,
): Promise<DaemonScheduledTaskWebhookConfig | null> {
  const path = buildScheduledTaskWebhookPath(taskId, '', options);
  const res = await client.requestRest(path, {
    method: 'GET',
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (res.status === 404) {
    const body = await readErrorBody(res);
    if (
      body &&
      typeof body === 'object' &&
      'code' in body &&
      (body as { code?: unknown }).code === 'webhook_not_configured'
    ) {
      return null;
    }
    const message =
      body &&
      typeof body === 'object' &&
      'error' in body &&
      typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `GET ${path} failed (404)`;
    throw new DaemonHttpError(res.status, body, message);
  }
  if (!res.ok) {
    const body = await readErrorBody(res);
    const message =
      body &&
      typeof body === 'object' &&
      'error' in body &&
      typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `GET ${path} failed (${res.status})`;
    throw new DaemonHttpError(res.status, body, message);
  }
  const data = (await res.json()) as {
    webhook?: DaemonScheduledTaskWebhookConfig | null;
  };
  return data.webhook ?? null;
}

export async function upsertScheduledTaskWebhook(
  client: DaemonScheduledTaskWebhookClient,
  taskId: string,
  request: DaemonScheduledTaskWebhookUpsertRequest,
  options?: DaemonScheduledTaskWebhookTargetOptions,
): Promise<DaemonScheduledTaskWebhookConfig> {
  const path = buildScheduledTaskWebhookPath(taskId, '', options);
  const data = await requestWebhookJson<{
    webhook: DaemonScheduledTaskWebhookConfig;
  }>(client, 'PUT', path, { body: request, signal: options?.signal });
  return data.webhook;
}

export async function rotateScheduledTaskWebhookSecret(
  client: DaemonScheduledTaskWebhookClient,
  taskId: string,
  options?: DaemonScheduledTaskWebhookTargetOptions,
): Promise<DaemonScheduledTaskWebhookConfig> {
  const path = buildScheduledTaskWebhookPath(taskId, '/rotate-secret', options);
  const data = await requestWebhookJson<{
    webhook: DaemonScheduledTaskWebhookConfig;
  }>(client, 'POST', path, { signal: options?.signal });
  return data.webhook;
}

export async function deleteScheduledTaskWebhook(
  client: DaemonScheduledTaskWebhookClient,
  taskId: string,
  options?: DaemonScheduledTaskWebhookTargetOptions,
): Promise<boolean> {
  const path = buildScheduledTaskWebhookPath(taskId, '', options);
  const data = await requestWebhookJson<{ deleted?: boolean }>(
    client,
    'DELETE',
    path,
    {
      signal: options?.signal,
    },
  );
  return data.deleted === true;
}

export async function listScheduledTaskWebhookDeliveries(
  client: DaemonScheduledTaskWebhookClient,
  taskId: string,
  options?: DaemonScheduledTaskWebhookDeliveriesOptions,
): Promise<DaemonScheduledTaskWebhookDeliveriesResponse> {
  const path = buildScheduledTaskWebhookPath(taskId, '/deliveries', options);
  const data =
    await requestWebhookJson<DaemonScheduledTaskWebhookDeliveriesResponse>(
      client,
      'GET',
      path,
      { signal: options?.signal },
    );
  return {
    deliveries: Array.isArray(data.deliveries) ? data.deliveries : [],
    total:
      typeof data.total === 'number'
        ? data.total
        : Array.isArray(data.deliveries)
          ? data.deliveries.length
          : 0,
  };
}
