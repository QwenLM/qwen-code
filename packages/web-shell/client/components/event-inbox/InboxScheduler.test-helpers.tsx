// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as Sdk from '@qwen-code/sdk/daemon';
// eslint-disable-next-line import/no-extraneous-dependencies
import { fireEvent, render, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxScheduler } from './InboxScheduler';

export const settings: Sdk.DaemonInboxAgentSettings = {
  mode: 'off',
  workspaceIds: ['alpha'],
  instructions: 'persisted',
  session: {
    strategy: 'prefer_existing',
    allowCreate: false,
    useWorktree: true,
    archive: 'never',
    archiveDelayMinutes: 30,
  },
  limits: {
    maxConcurrentTasks: 3,
    maxTasksPerWorkspace: 2,
    maxConcurrentDecisions: 2,
    maxModelCallsPerHour: 60,
    maxNewSessionsPerDay: 10,
    maxAttemptsPerCase: 2,
  },
  knowledge: [],
  policies: [],
};

export const view: Sdk.DaemonInboxAgentSettingsView = {
  revision: 1,
  workspaceIds: ['alpha', 'beta'],
  modelServiceIds: ['model1'],
  settings,
};

export const decision = {
  id: 'd1',
  caseRevision: 1,
  settingsRevision: 1,
  action: 'resume_session' as const,
  reason: 'Inspect failing job',
  expectedOutcome: 'Green CI',
  targetSessionId: 's1',
};

export function makeCase(
  over: Partial<Sdk.DaemonInboxCase> = {},
): Sdk.DaemonInboxCase {
  return {
    id: 'case-1',
    correlationKey: 'pr:1',
    workspaceId: 'alpha',
    eventRefs: [{ id: 'e1', version: 'v1' }],
    sessionId: 's1',
    policyIds: ['p1'],
    state: 'awaiting_user',
    title: 'PR maintenance',
    summary: 'CI failed',
    revision: 1,
    attempts: 0,
    createdAt: 1,
    updatedAt: 2,
    decision,
    ...over,
  };
}

export function makeClient(
  cases: Sdk.DaemonInboxCase[],
  details: Record<string, Sdk.DaemonInboxCaseDetail> = {},
  over: Record<string, unknown> = {},
) {
  const getInboxAgentSettings = vi.fn().mockResolvedValue(view);
  const getInboxAgentStatus = vi.fn().mockResolvedValue({
    mode: 'off',
    queued: 0,
    running: 0,
    callsLastHour: 0,
    createdLastDay: 0,
  });
  const listInboxCases = vi.fn().mockResolvedValue({ items: cases });
  const getInboxCase = vi.fn((id: string) => {
    const detail = details[id];
    return detail
      ? Promise.resolve(detail)
      : Promise.reject(Object.assign(new Error('missing'), { status: 404 }));
  });
  const decideInboxCase = vi
    .fn()
    .mockImplementation((id: string) =>
      Promise.resolve(details[id]?.case ?? makeCase({ id })),
    );
  const previewInboxAgent = vi.fn().mockResolvedValue({ matches: [] });
  const updateInboxAgentSettings = vi.fn().mockResolvedValue(view);
  return {
    client: {
      getInboxAgentSettings,
      getInboxAgentStatus,
      listInboxCases,
      getInboxCase,
      decideInboxCase,
      previewInboxAgent,
      updateInboxAgentSettings,
      ...over,
    } as unknown as Sdk.DaemonClient,
    getInboxAgentSettings,
    getInboxAgentStatus,
    getInboxCase,
    listInboxCases,
    decideInboxCase,
    previewInboxAgent,
    updateInboxAgentSettings,
  };
}

export function renderScheduler(
  client: Sdk.DaemonClient,
  events?: Sdk.DaemonInboxEvent[],
) {
  render(
    <I18nProvider language="en">
      <InboxScheduler
        client={client}
        open
        onOpen={vi.fn()}
        onEvents={vi.fn()}
        events={events}
      />
    </I18nProvider>,
  );
}

export const button = (name: string) =>
  screen.getByRole('button', { name }) as HTMLButtonElement;

export function makeSettingsDirty() {
  fireEvent.mouseDown(
    screen.getByRole('tab', { name: 'Project access and instructions' }),
    { button: 0 },
  );
  fireEvent.change(screen.getByLabelText('Instructions'), {
    target: { value: 'edited' },
  });
}

export function chooseModel(label: string, option: string) {
  fireEvent.click(screen.getByRole('button', { name: label }));
  fireEvent.click(
    within(screen.getByRole('listbox', { name: label })).getByRole('option', {
      name: option,
    }),
  );
}

export async function openCase(title: string) {
  fireEvent.click(
    await screen.findByRole('button', { name: new RegExp(title) }),
  );
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
