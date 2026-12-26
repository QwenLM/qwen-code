// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as Sdk from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { InboxScheduler } from './InboxScheduler';

afterEach(cleanup);

const settings: Sdk.DaemonInboxAgentSettings = {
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
const view: Sdk.DaemonInboxAgentSettingsView = {
  revision: 1,
  workspaceIds: ['alpha', 'beta'],
  modelServiceIds: ['model1'],
  settings,
};

function makeCase(
  over: Partial<Sdk.DaemonInboxCase> = {},
): Sdk.DaemonInboxCase {
  return {
    id: 'case-ask',
    correlationKey: 'pr:1',
    workspaceId: 'alpha',
    eventRefs: [{ id: 'e1', version: 'v1' }],
    sessionId: 's1',
    policyIds: ['p1'],
    state: 'awaiting_user',
    title: 'Ask target case',
    summary: 'CI failed',
    revision: 1,
    attempts: 0,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

function makeClient(
  cases: Sdk.DaemonInboxCase[],
  details: Record<string, Sdk.DaemonInboxCaseDetail>,
) {
  const getInboxCase = vi.fn((id: string) => {
    const detail = details[id];
    return detail
      ? Promise.resolve(detail)
      : Promise.reject(Object.assign(new Error('missing'), { status: 404 }));
  });
  return {
    client: {
      getInboxAgentSettings: vi.fn().mockResolvedValue(view),
      getInboxAgentStatus: vi.fn().mockResolvedValue({
        mode: 'off',
        queued: 0,
        running: 0,
        callsLastHour: 0,
        createdLastDay: 0,
      }),
      listInboxCases: vi.fn().mockResolvedValue({ items: cases }),
      getInboxCase,
      decideInboxCase: vi.fn(),
      previewInboxAgent: vi.fn().mockResolvedValue({ matches: [] }),
      updateInboxAgentSettings: vi.fn().mockResolvedValue(view),
    } as unknown as Sdk.DaemonClient,
    getInboxCase,
  };
}

describe('InboxScheduler ask context callbacks', () => {
  it('propagates selected case and view context and clears selection when hidden or unmounted', async () => {
    const first = makeCase();
    const second = makeCase({
      id: 'case-ask-2',
      correlationKey: 'pr:2',
      sessionId: 's2',
      title: 'Second case',
    });
    const freshDetail = makeCase({
      id: 'case-ask',
      correlationKey: 'pr:1',
      sessionId: 's1',
      title: 'Fresh detail case',
      summary: 'Fresher detail summary',
      eventRefs: [
        { id: 'e1', version: 'v1' },
        { id: 'e2', version: 'v1' },
      ],
      revision: 2,
      updatedAt: 3,
    });
    const detailMatcher = {
      id: 'case-ask',
      title: 'Fresh detail case',
      summary: 'Fresher detail summary',
      eventRefs: [
        { id: 'e1', version: 'v1' },
        { id: 'e2', version: 'v1' },
      ],
      revision: 2,
    };
    const { client } = makeClient([first, second], {
      [first.id]: { case: freshDetail, history: [] },
    });
    const snapshot = {
      cases: [first, second],
      available: true,
      refresh: vi.fn(),
      revalidate: vi.fn(),
    };
    const onSelectedCaseChange = vi.fn();
    const onViewContextChange = vi.fn();
    const onOpen = vi.fn();
    const onEvents = vi.fn();
    const renderTree = (open: boolean) => (
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          decisions={snapshot}
          open={open}
          onOpen={onOpen}
          onEvents={onEvents}
          onSelectedCaseChange={onSelectedCaseChange}
          onViewContextChange={onViewContextChange}
        />
      </I18nProvider>
    );

    const { rerender, unmount } = render(renderTree(true));
    await screen.findByRole('button', { name: /Ask target case/ });
    await waitFor(() =>
      expect(onViewContextChange).toHaveBeenLastCalledWith('decisions', 2),
    );
    fireEvent.click(screen.getByRole('button', { name: 'In progress' }));
    await waitFor(() =>
      expect(onViewContextChange).toHaveBeenLastCalledWith('processing', 0),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Needs my decision' }));
    await waitFor(() =>
      expect(onViewContextChange).toHaveBeenLastCalledWith('decisions', 2),
    );
    fireEvent.click(
      await screen.findByRole('button', { name: /Ask target case/ }),
    );
    await waitFor(() =>
      expect(onSelectedCaseChange).toHaveBeenLastCalledWith(
        expect.objectContaining(detailMatcher),
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    await waitFor(() =>
      expect(onSelectedCaseChange).toHaveBeenLastCalledWith(undefined),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Needs my decision' }));
    await waitFor(() =>
      expect(onSelectedCaseChange).toHaveBeenLastCalledWith(
        expect.objectContaining(detailMatcher),
      ),
    );

    rerender(renderTree(false));
    await waitFor(() =>
      expect(onSelectedCaseChange).toHaveBeenLastCalledWith(undefined),
    );
    rerender(renderTree(true));
    fireEvent.click(
      await screen.findByRole('button', { name: /Ask target case/ }),
    );
    await waitFor(() =>
      expect(onSelectedCaseChange).toHaveBeenLastCalledWith(
        expect.objectContaining(detailMatcher),
      ),
    );
    onSelectedCaseChange.mockClear();
    unmount();
    expect(onSelectedCaseChange).toHaveBeenCalledWith(undefined);
  });
});
