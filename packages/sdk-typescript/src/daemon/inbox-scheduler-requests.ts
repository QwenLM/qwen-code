/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  casePath,
  validators,
  type DaemonInboxAgentPreview,
  type DaemonInboxAgentSettings,
  type DaemonInboxAgentSettingsView,
  type DaemonInboxAgentStatus,
  type DaemonInboxCase,
  type DaemonInboxCaseChoice,
  type DaemonInboxCaseDetail,
  type DaemonInboxCasePage,
} from './inbox-scheduler.js';

export type { DaemonInboxCaseChoice } from './inbox-scheduler.js';

export type DaemonInboxSettingsUpdate = Pick<
  DaemonInboxAgentSettingsView,
  'revision' | 'settings'
>;

export type DaemonInboxCaseQuery = {
  state?: DaemonInboxCase['state'];
  correlationKey?: string;
  cursor?: string;
  limit?: number;
};

export type DaemonInboxPreviewRequest = {
  settings: DaemonInboxAgentSettings;
  eventRefs: DaemonInboxCase['eventRefs'];
};

export type InboxSchedulerJsonRequest = (
  path: string,
  label: string,
  opts: {
    method?: string;
    body?: unknown;
    mode?: 'transport' | 'rest';
    signal?: AbortSignal;
  },
) => Promise<unknown>;

async function sendInboxScheduler<T>(
  send: InboxSchedulerJsonRequest,
  path: string,
  validate: (value: unknown) => T,
  signal?: AbortSignal,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const value = await send(
    `/daemon/inbox/agent/${path}`,
    `${method} /daemon/inbox/agent/${path.split('?')[0]}`,
    { mode: 'rest', method, body, signal },
  );
  return validate(value);
}

export function getSettings(
  send: InboxSchedulerJsonRequest,
  signal?: AbortSignal,
): Promise<DaemonInboxAgentSettingsView> {
  return sendInboxScheduler(send, 'settings', validators().view, signal);
}

export function saveSettings(
  send: InboxSchedulerJsonRequest,
  request: DaemonInboxSettingsUpdate,
  signal?: AbortSignal,
): Promise<DaemonInboxAgentSettingsView> {
  return sendInboxScheduler(
    send,
    'settings',
    validators().strictView,
    signal,
    'PATCH',
    request,
  );
}

export function getStatus(
  send: InboxSchedulerJsonRequest,
  signal?: AbortSignal,
): Promise<DaemonInboxAgentStatus> {
  return sendInboxScheduler(send, 'status', validators().status, signal);
}

export function listCases(
  send: InboxSchedulerJsonRequest,
  { state, correlationKey, cursor, limit }: DaemonInboxCaseQuery = {},
  signal?: AbortSignal,
): Promise<DaemonInboxCasePage> {
  const query = new URLSearchParams();
  if (state) query.set('state', state);
  if (correlationKey !== undefined) query.set('correlationKey', correlationKey);
  if (cursor !== undefined) query.set('cursor', cursor);
  if (limit !== undefined) query.set('limit', String(limit));
  const search = query.toString();
  return sendInboxScheduler(
    send,
    search ? `cases?${search}` : 'cases',
    validators().page,
    signal,
  );
}

export async function getCase(
  send: InboxSchedulerJsonRequest,
  id: string,
  signal?: AbortSignal,
): Promise<DaemonInboxCaseDetail> {
  return sendInboxScheduler(
    send,
    casePath(id),
    validators().caseDetail(id),
    signal,
  );
}

export async function decide(
  send: InboxSchedulerJsonRequest,
  id: string,
  request: DaemonInboxCaseChoice,
  signal?: AbortSignal,
): Promise<DaemonInboxCase> {
  return sendInboxScheduler(
    send,
    `${casePath(id)}/decision`,
    validators().updatedCase(id),
    signal,
    'POST',
    request,
  );
}

export function previewAgent(
  send: InboxSchedulerJsonRequest,
  request: DaemonInboxPreviewRequest,
  signal?: AbortSignal,
): Promise<DaemonInboxAgentPreview> {
  return sendInboxScheduler(
    send,
    'preview',
    validators().preview,
    signal,
    'POST',
    request,
  );
}
