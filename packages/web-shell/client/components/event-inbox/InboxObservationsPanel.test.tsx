// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonInboxAgentSettingsView,
  DaemonInboxLearningClient,
  DaemonInboxObservation,
  DaemonInboxObservationPage,
} from '@qwen-code/sdk/daemon';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxLearningPanel } from './InboxLearningPanel';
import { InboxObservationsPanel } from './InboxObservationsPanel';

afterEach(cleanup);

const OBS_1: DaemonInboxObservation = {
  id: '11111111-1111-4111-8111-111111111111',
  workspaceId: 'alpha',
  caseId: '40ad9f80-f74e-49e6-96b4-323860792837',
  caseRevision: 3,
  action: 'dispatch_playbook',
  playbookId: 'maintain_pr',
  prSignals: ['failingCi', 'conflict'],
  usage: {
    configuredModel: 'qwen-flash',
    responseModel: 'qwen-flash-2026',
    inputTokens: 1200,
    outputTokens: 320,
    cacheReadTokens: 400,
    cacheCreationTokens: 100,
  },
  recordedAt: Date.parse('2026-12-28T09:15:00.000Z'),
};

const OBS_2: DaemonInboxObservation = {
  id: '22222222-2222-4222-8222-222222222222',
  workspaceId: 'alpha',
  caseId: '8b55a8f6-2f5c-44a4-94be-3d8cc3328e91',
  caseRevision: 1,
  action: 'defer',
  prSignals: ['unresolvedThreads'],
  recordedAt: Date.parse('2026-12-28T08:00:00.000Z'),
};

const EMPTY_PAGE: DaemonInboxObservationPage = {
  items: [],
  summary: {
    totalCount: 0,
    withUsageCount: 0,
    byAction: {},
    byPrSignal: {},
    byModel: [],
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
  },
};

const FULL_PAGE: DaemonInboxObservationPage = {
  items: [OBS_1],
  nextCursor: 'v1:page2',
  summary: {
    totalCount: 2,
    withUsageCount: 1,
    byAction: { dispatch_playbook: 1, defer: 1 },
    byPrSignal: { failingCi: 1, conflict: 1, unresolvedThreads: 1 },
    byModel: [
      {
        configuredModel: 'qwen-flash',
        responseModel: 'qwen-flash-2026',
        callCount: 1,
        inputTokens: 1200,
        outputTokens: 320,
        cacheReadTokens: 400,
        cacheCreationTokens: 100,
      },
    ],
    tokens: {
      inputTokens: 1200,
      outputTokens: 320,
      cacheReadTokens: 400,
      cacheCreationTokens: 100,
    },
  },
};

function makeLearningMock(
  overrides: Partial<DaemonInboxLearningClient> = {},
): DaemonInboxLearningClient {
  return {
    listInboxEpisodes: vi.fn().mockResolvedValue({ items: [] }),
    listInboxObservations: vi.fn().mockResolvedValue(FULL_PAGE),
    backfillInboxEpisodes: vi.fn(),
    clearInboxEpisodes: vi.fn().mockResolvedValue({ deletedCount: 0 }),
    listInboxExperience: vi.fn().mockResolvedValue({ items: [] }),
    upsertInboxExperience: vi.fn(),
    deleteInboxExperience: vi.fn(),
    listInboxSkills: vi.fn().mockRejectedValue({ status: 404 }),
    installInboxSkill: vi.fn(),
    uninstallInboxSkill: vi.fn(),
    listInboxProposals: vi.fn().mockResolvedValue({ items: [] }),
    mineInboxProposals: vi.fn(),
    decideInboxProposal: vi.fn(),
    rollbackInboxProposal: vi.fn(),
    replayInboxPolicy: vi.fn(),
    listInboxKnowledge: vi
      .fn()
      .mockResolvedValue({ revision: 'empty', items: [] }),
    previewInboxKnowledge: vi.fn(),
    saveInboxKnowledge: vi.fn(),
    revokeInboxKnowledge: vi.fn(),
    askInboxAgentManager: vi.fn(),
    applyInboxAgentProposal: vi.fn(),
    ...overrides,
  };
}

describe('InboxObservationsPanel', () => {
  it('renders summary metrics, model token breakdown, observation rows, and incremental pagination', async () => {
    const listInboxObservations = vi
      .fn()
      .mockResolvedValueOnce(FULL_PAGE)
      .mockResolvedValueOnce({
        items: [OBS_2],
        summary: FULL_PAGE.summary,
      });
    const learning = makeLearningMock({ listInboxObservations });

    render(
      <I18nProvider language="en">
        <InboxObservationsPanel
          learning={learning}
          workspaceId="alpha"
          learningEnabled={true}
          effectiveMode="observe"
        />
      </I18nProvider>,
    );

    const summary = await screen.findByTestId('inbox-observations-summary');
    expect(within(summary).getByText('2')).toBeTruthy();
    expect(within(summary).getByText('1,200')).toBeTruthy();
    expect(within(summary).getByText('320')).toBeTruthy();
    expect(within(summary).getByText('400 / 100')).toBeTruthy();

    const models = screen.getByTestId('inbox-observations-models');
    expect(
      within(models).getByText('qwen-flash → qwen-flash-2026'),
    ).toBeTruthy();
    expect(within(models).getByText(/Calls:\s*1/)).toBeTruthy();

    const item1 = screen.getByTestId(`inbox-observation-item-${OBS_1.id}`);
    expect(within(item1).getByText('maintain_pr')).toBeTruthy();
    expect(within(item1).getByText('Failing CI')).toBeTruthy();
    expect(within(item1).getByText('Merge conflict')).toBeTruthy();
    expect(within(item1).getByText('40ad9f80#r3')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: 'Load more observations' }),
    );
    const item2 = await screen.findByTestId(
      `inbox-observation-item-${OBS_2.id}`,
    );
    expect(within(item2).getByText('Usage not reported')).toBeTruthy();
    expect(within(item2).getByText('Unresolved threads')).toBeTruthy();
    expect(listInboxObservations).toHaveBeenNthCalledWith(
      2,
      { workspaceId: 'alpha', cursor: 'v1:page2', limit: 25 },
      expect.any(AbortSignal),
    );
    expect(
      screen.queryByRole('button', { name: 'Load more observations' }),
    ).toBeNull();
  });

  it('renders disabled, effective mode off, empty, 404 unsupported, and retryable error states', async () => {
    const learning = makeLearningMock();
    const { rerender } = render(
      <I18nProvider language="en">
        <InboxObservationsPanel
          learning={learning}
          learningEnabled={false}
          effectiveMode="observe"
        />
      </I18nProvider>,
    );
    expect(screen.getByTestId('inbox-observations-disabled')).toBeTruthy();
    expect(learning.listInboxObservations).not.toHaveBeenCalled();

    rerender(
      <I18nProvider language="en">
        <InboxObservationsPanel
          learning={learning}
          learningEnabled={true}
          effectiveMode="off"
        />
      </I18nProvider>,
    );
    expect(screen.getByTestId('inbox-observations-mode-off')).toBeTruthy();
    expect(learning.listInboxObservations).not.toHaveBeenCalled();

    const notFound = Object.assign(new Error('Not Found'), { status: 404 });
    const mock404 = makeLearningMock({
      listInboxObservations: vi.fn().mockRejectedValue(notFound),
    });
    rerender(
      <I18nProvider language="en">
        <InboxObservationsPanel
          learning={mock404}
          learningEnabled={true}
          effectiveMode="observe"
        />
      </I18nProvider>,
    );
    expect(
      await screen.findByTestId('inbox-observations-unsupported'),
    ).toBeTruthy();

    const failThenEmpty = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('Boom'), { status: 503 }))
      .mockResolvedValueOnce(EMPTY_PAGE);
    const mockRetry = makeLearningMock({
      listInboxObservations: failThenEmpty,
    });
    rerender(
      <I18nProvider language="en">
        <InboxObservationsPanel
          learning={mockRetry}
          workspaceId="alpha"
          learningEnabled={true}
          effectiveMode="observe"
        />
      </I18nProvider>,
    );
    expect(await screen.findByTestId('inbox-observations-error')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('inbox-observations-empty')).toBeTruthy();
  });

  it('renders raw workspace and model strings as plain text without HTML injection', async () => {
    const xssObservation: DaemonInboxObservation = {
      ...OBS_1,
      workspaceId: '<img src=x onerror=alert(1)>',
    };
    const learning = makeLearningMock({
      listInboxObservations: vi.fn().mockResolvedValue({
        ...FULL_PAGE,
        items: [xssObservation],
        nextCursor: undefined,
        summary: {
          ...FULL_PAGE.summary,
          totalCount: 1,
          withUsageCount: 1,
          byAction: { dispatch_playbook: 1 },
        },
      }),
    });
    const { container } = render(
      <I18nProvider language="en">
        <InboxObservationsPanel
          learning={learning}
          learningEnabled={true}
          effectiveMode="observe"
        />
      </I18nProvider>,
    );
    expect(
      await screen.findByText('<img src=x onerror=alert(1)>'),
    ).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });

  it('refreshes observations after clearing learning history in InboxLearningPanel without disabling Learning on 404', async () => {
    const listInboxObservations = vi
      .fn()
      .mockResolvedValueOnce({
        ...FULL_PAGE,
        nextCursor: undefined,
        summary: {
          ...FULL_PAGE.summary,
          totalCount: 1,
          withUsageCount: 1,
          byAction: { dispatch_playbook: 1 },
        },
      })
      .mockResolvedValueOnce(EMPTY_PAGE);
    const clearInboxEpisodes = vi.fn().mockResolvedValue({ deletedCount: 0 });
    const learning = makeLearningMock({
      listInboxObservations,
      clearInboxEpisodes,
    });
    const client = { inboxLearning: learning } as unknown as DaemonClient;
    const onUnavailable = vi.fn();
    const view: DaemonInboxAgentSettingsView = {
      revision: 1,
      workspaceIds: ['alpha', 'beta'],
      modelServiceIds: ['m1'],
      settings: {
        mode: 'observe',
        modelServiceId: 'm1',
        workspaceIds: ['alpha', 'beta'],
        instructions: '',
        session: {
          strategy: 'prefer_existing',
          allowCreate: false,
          useWorktree: false,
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
        learning: {
          enabled: true,
          maxEpisodes: 2000,
          retentionDays: 90,
          minPatternSupport: 5,
          minAgreementRate: 0.8,
        },
      },
    };

    render(
      <I18nProvider language="en">
        <InboxLearningPanel
          client={client}
          view={view}
          onSettingsUpdated={vi.fn()}
          onRefreshSettings={vi.fn()}
          onUnavailable={onUnavailable}
        />
      </I18nProvider>,
    );

    expect(
      await screen.findByTestId(`inbox-observation-item-${OBS_1.id}`),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Clear samples' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm clear' }));

    await waitFor(() => {
      expect(clearInboxEpisodes).toHaveBeenCalledTimes(1);
      expect(listInboxObservations).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByTestId('inbox-observations-empty')).toBeTruthy();
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it('isolates 404 observation queries inside InboxLearningPanel without calling onUnavailable', async () => {
    const learning = makeLearningMock({
      listInboxObservations: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('Not Found'), { status: 404 }),
        ),
    });
    const client = { inboxLearning: learning } as unknown as DaemonClient;
    const onUnavailable = vi.fn();
    const view: DaemonInboxAgentSettingsView = {
      revision: 1,
      workspaceIds: ['alpha'],
      modelServiceIds: ['m1'],
      settings: {
        mode: 'observe',
        modelServiceId: 'm1',
        workspaceIds: ['alpha'],
        instructions: '',
        session: {
          strategy: 'prefer_existing',
          allowCreate: false,
          useWorktree: false,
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
        learning: {
          enabled: true,
          maxEpisodes: 2000,
          retentionDays: 90,
          minPatternSupport: 5,
          minAgreementRate: 0.8,
        },
      },
    };

    render(
      <I18nProvider language="en">
        <InboxLearningPanel
          client={client}
          view={view}
          onSettingsUpdated={vi.fn()}
          onRefreshSettings={vi.fn()}
          onUnavailable={onUnavailable}
        />
      </I18nProvider>,
    );

    expect(
      await screen.findByTestId('inbox-observations-unsupported'),
    ).toBeTruthy();
    expect(screen.getByTestId('inbox-backfill-panel')).toBeTruthy();
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it('aborts slow workspace queries on filter switch and preserves loaded items if load-more fails', async () => {
    let resolveAlpha!: (value: DaemonInboxObservationPage) => void;
    const alphaPromise = new Promise<DaemonInboxObservationPage>((resolve) => {
      resolveAlpha = resolve;
    });
    const listInboxObservations = vi
      .fn()
      .mockReturnValueOnce(alphaPromise)
      .mockResolvedValueOnce(FULL_PAGE)
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({ items: [OBS_2], summary: FULL_PAGE.summary });
    const learning = makeLearningMock({ listInboxObservations });

    const { rerender } = render(
      <I18nProvider language="en">
        <InboxObservationsPanel
          learning={learning}
          workspaceId="alpha"
          learningEnabled={true}
          effectiveMode="observe"
        />
      </I18nProvider>,
    );

    rerender(
      <I18nProvider language="en">
        <InboxObservationsPanel
          learning={learning}
          workspaceId="beta"
          learningEnabled={true}
          effectiveMode="observe"
        />
      </I18nProvider>,
    );

    expect(
      await screen.findByTestId(`inbox-observation-item-${OBS_1.id}`),
    ).toBeTruthy();

    // Late resolution from aborted alpha request must not overwrite beta view.
    resolveAlpha(EMPTY_PAGE);
    await waitFor(() => {
      expect(
        screen.getByTestId(`inbox-observation-item-${OBS_1.id}`),
      ).toBeTruthy();
    });

    // Load-more error keeps existing items visible and allows retrying.
    fireEvent.click(
      screen.getByRole('button', { name: 'Load more observations' }),
    );
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(
      screen.getByTestId(`inbox-observation-item-${OBS_1.id}`),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: 'Load more observations' }),
    );
    expect(
      await screen.findByTestId(`inbox-observation-item-${OBS_2.id}`),
    ).toBeTruthy();
  });

  it.each([400, 401, 503])(
    'drops cached rows on a %i during pagination and retries from page one',
    async (status) => {
      const listInboxObservations = vi
        .fn()
        .mockResolvedValueOnce(FULL_PAGE)
        .mockRejectedValueOnce(
          Object.assign(new Error(`HTTP ${status}`), { status }),
        )
        .mockResolvedValueOnce(EMPTY_PAGE);
      render(
        <I18nProvider language="en">
          <InboxObservationsPanel
            learning={makeLearningMock({ listInboxObservations })}
            workspaceId="alpha"
            learningEnabled={true}
            effectiveMode="observe"
          />
        </I18nProvider>,
      );

      const removed = `inbox-observation-item-${OBS_1.id}`;
      expect(await screen.findByTestId(removed)).toBeTruthy();
      fireEvent.click(
        screen.getByRole('button', { name: 'Load more observations' }),
      );
      expect(await screen.findByRole('alert')).toBeTruthy();
      expect(screen.queryByTestId(removed)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(
        await screen.findByTestId('inbox-observations-empty'),
      ).toBeTruthy();
      expect(listInboxObservations.mock.calls[2]![0]).toEqual({
        workspaceId: 'alpha',
        limit: 25,
      });
    },
  );

  it.each([false, true])(
    'drops cleared rows before the last page (replacement added: %s)',
    async (replacement) => {
      const items = Array.from({ length: 60 }, (_, i) => ({
        ...OBS_2,
        id: crypto.randomUUID(),
        workspaceId: i === 0 ? 'alpha' : 'beta',
        recordedAt: OBS_2.recordedAt - i,
      }));
      const page = (start: number) => ({
        items: items.slice(start, start + 25),
        nextCursor: 'v1:next',
        snapshotId: replacement
          ? (items[0]!.workspaceId === 'alpha' ? 'a' : 'b').repeat(64)
          : undefined,
        summary: {
          ...EMPTY_PAGE.summary,
          totalCount: items.length,
          byAction: { defer: items.length },
          byPrSignal: { unresolvedThreads: items.length },
        },
      });
      const first = page(0);
      items.shift();
      if (replacement) {
        items.unshift({
          ...OBS_2,
          workspaceId: 'beta',
          id: crypto.randomUUID(),
        });
      }
      const listInboxObservations = vi
        .fn()
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(page(replacement ? 25 : 24))
        .mockResolvedValueOnce(page(0));
      render(
        <I18nProvider language="en">
          <InboxObservationsPanel
            learning={makeLearningMock({ listInboxObservations })}
            learningEnabled={true}
            effectiveMode="observe"
          />
        </I18nProvider>,
      );

      const removed = `inbox-observation-item-${first.items[0]!.id}`;
      expect(await screen.findByTestId(removed)).toBeTruthy();
      fireEvent.click(
        screen.getByRole('button', { name: 'Load more observations' }),
      );
      await waitFor(() =>
        expect(listInboxObservations).toHaveBeenCalledTimes(3),
      );
      expect(listInboxObservations.mock.calls[2]![0]).toEqual({ limit: 25 });
      expect(screen.queryByTestId(removed)).toBeNull();
      expect(screen.getAllByTestId(/^inbox-observation-item-/)).toHaveLength(
        25,
      );
    },
  );

  it('reloads from page 1 instead of mixing stale items when dataset shrinks mid-pagination', async () => {
    const shrunkPage: DaemonInboxObservationPage = {
      items: [OBS_2],
      summary: {
        totalCount: 1,
        withUsageCount: 0,
        byAction: { defer: 1 },
        byPrSignal: { unresolvedThreads: 1 },
        byModel: [],
        tokens: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
      },
    };
    const listInboxObservations = vi
      .fn()
      .mockResolvedValueOnce(FULL_PAGE)
      .mockResolvedValueOnce(shrunkPage)
      .mockResolvedValueOnce(shrunkPage);
    const learning = makeLearningMock({ listInboxObservations });

    render(
      <I18nProvider language="en">
        <InboxObservationsPanel
          learning={learning}
          learningEnabled={true}
          effectiveMode="observe"
        />
      </I18nProvider>,
    );

    expect(
      await screen.findByTestId(`inbox-observation-item-${OBS_1.id}`),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'Load more observations' }),
    );

    await waitFor(() => {
      expect(listInboxObservations).toHaveBeenCalledTimes(3);
    });
    expect(
      screen.queryByTestId(`inbox-observation-item-${OBS_1.id}`),
    ).toBeNull();
    expect(
      screen.getByTestId(`inbox-observation-item-${OBS_2.id}`),
    ).toBeTruthy();
  });
});
