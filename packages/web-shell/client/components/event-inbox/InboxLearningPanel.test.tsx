// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonInboxAgentSettingsView,
  DaemonInboxEpisode,
  DaemonInboxExperienceEntry,
  DaemonInboxLearningClient,
  DaemonInboxPolicyProposal,
  DaemonInboxReplayReport,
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
import { InboxScheduler } from './InboxScheduler';
import { InboxSchedulerSettings } from './InboxSchedulerSettings';

afterEach(cleanup);

const basePolicy = {
  id: 'p1',
  name: 'CI triage',
  enabled: true,
  workspaceIds: ['alpha'],
  eventKinds: ['pr_attention'],
  prSignals: ['failingCi'],
  instructions: 'Diagnose CI failures',
  mode: 'assist' as const,
  allowedActions: ['dispatch_playbook' as const],
  allowedPlaybooks: ['diagnose_pr_readonly'],
};

const baseView: DaemonInboxAgentSettingsView = {
  revision: 3,
  workspaceIds: ['alpha', 'beta'],
  modelServiceIds: ['model1'],
  settings: {
    mode: 'assist',
    modelServiceId: 'model1',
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
    policies: [basePolicy],
    learning: {
      enabled: true,
      maxEpisodes: 2000,
      retentionDays: 90,
      minPatternSupport: 5,
      minAgreementRate: 0.8,
    },
  },
};

const sampleEpisode: DaemonInboxEpisode = {
  id: 'ep-1',
  source: 'live',
  workspaceId: 'alpha',
  correlationKey: 'pr:42',
  eventKind: 'pr_attention',
  prSignals: ['failingCi'],
  sessionOwnership: 'developer',
  hadActiveWatch: true,
  proposedAction: 'dispatch_playbook',
  proposedPlaybook: 'diagnose_pr_readonly',
  proposedMode: 'assist',
  policyIds: ['p1'],
  humanAction: 'reject',
  outcome: 'escalated',
  caseId: 'case-1',
  decisionId: 'dec-1',
  summary: 'Operator rejected mirror flake diagnosis',
  recordedAt: 1730000000000,
};

const sampleReplay: DaemonInboxReplayReport = {
  id: 'rep-1',
  corpusDigest: 'a'.repeat(64),
  workspaceIds: ['alpha'],
  sampleCount: 6,
  matchedCount: 5,
  eligibleCount: 4,
  agreementRate: 0.83,
  exactActionMatchCount: 4,
  falsePositiveCount: 2,
  conflictCount: 0,
  estimatedHumanDelta: -3,
  estimatedCallsSaved: 1,
  modeShiftCounts: {
    toObserve: 2,
    toAssist: 1,
    toAutomatic: 0,
    unchanged: 3,
  },
  samples: [
    {
      episodeId: 'ep-1',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      baselineMode: 'assist',
      candidateMode: 'observe',
      baselineAllowed: true,
      candidateAllowed: true,
      humanAction: 'reject',
      verdict: 'false_positive',
    },
  ],
  computedAt: 1730000005000,
};

const pendingProposal: DaemonInboxPolicyProposal = {
  id: 'prop-1',
  kind: 'tighten_policy',
  workspaceId: 'alpha',
  status: 'pending',
  targetPolicyId: 'p1',
  draftPolicy: { ...basePolicy, mode: 'observe' },
  rationale: 'Two rejections on failingCi mirror flakes.',
  evidenceEpisodeIds: ['ep-1'],
  supportCount: 6,
  agreementRate: 0.83,
  contradictionCount: 1,
  replaySummary: {
    corpusDigest: sampleReplay.corpusDigest,
    sampleCount: sampleReplay.sampleCount,
    matchedCount: sampleReplay.matchedCount,
    eligibleCount: sampleReplay.eligibleCount,
    agreementRate: sampleReplay.agreementRate,
    exactActionMatchCount: sampleReplay.exactActionMatchCount,
    falsePositiveCount: sampleReplay.falsePositiveCount,
    conflictCount: sampleReplay.conflictCount,
    estimatedHumanDelta: sampleReplay.estimatedHumanDelta,
    estimatedCallsSaved: sampleReplay.estimatedCallsSaved,
    modeShiftCounts: sampleReplay.modeShiftCounts,
    computedAt: sampleReplay.computedAt,
  },
  settingsRevision: 3,
  previousPolicy: basePolicy,
  createdAt: 1730000001000,
  updatedAt: 1730000002000,
};

const acceptedProposal: DaemonInboxPolicyProposal = {
  ...pendingProposal,
  id: 'prop-2',
  status: 'accepted',
  replaySummary: { ...pendingProposal.replaySummary, falsePositiveCount: 0 },
};

const sampleExperience: DaemonInboxExperienceEntry = {
  id: 'exp-1',
  workspaceId: 'alpha',
  eventKinds: ['pr_attention'],
  prSignals: ['failingCi'],
  title: 'Ignore transient mirror errors',
  guidance: 'Wait for retry before escalating.',
  evidenceEpisodeIds: ['ep-1'],
  status: 'active',
  createdAt: 1730000001000,
  updatedAt: 1730000002000,
};

function createMockClient(
  learningOverrides: Partial<DaemonInboxLearningClient> = {},
) {
  const inboxLearning: DaemonInboxLearningClient = {
    listInboxEpisodes: vi.fn().mockResolvedValue({ items: [sampleEpisode] }),
    backfillInboxEpisodes: vi.fn().mockResolvedValue({
      scannedSessions: 12,
      addedEpisodes: 4,
      skippedDuplicates: 8,
    }),
    clearInboxEpisodes: vi.fn().mockResolvedValue({ deletedCount: 5 }),
    listInboxExperience: vi
      .fn()
      .mockResolvedValue({ items: [sampleExperience] }),
    upsertInboxExperience: vi.fn().mockResolvedValue(sampleExperience),
    deleteInboxExperience: vi.fn().mockResolvedValue({ deleted: true }),
    listInboxProposals: vi
      .fn()
      .mockImplementation(async (query?: { status?: string }) => ({
        items:
          query?.status === 'accepted' ? [acceptedProposal] : [pendingProposal],
      })),
    mineInboxProposals: vi.fn().mockResolvedValue({
      created: [pendingProposal],
      skippedExisting: 1,
    }),
    decideInboxProposal: vi.fn().mockResolvedValue({
      proposal: { ...pendingProposal, status: 'accepted' },
      settingsView: { ...baseView, revision: 4 },
    }),
    rollbackInboxProposal: vi.fn().mockResolvedValue({
      proposal: { ...acceptedProposal, status: 'rolled_back' },
      settingsView: { ...baseView, revision: 5 },
    }),
    replayInboxPolicy: vi.fn().mockResolvedValue(sampleReplay),
    askInboxAgentManager: vi.fn().mockResolvedValue({
      kind: 'answer',
      answer: 'Rule p1 fired on case-1.',
      citations: {
        caseIds: ['case-1'],
        episodeIds: ['ep-1'],
        policyIds: ['p1'],
      },
    }),
    applyInboxAgentProposal: vi.fn().mockResolvedValue({
      applied: true,
      settingsView: { ...baseView, revision: 4 },
    }),
    ...learningOverrides,
  };

  const client = {
    getInboxAgentSettings: vi.fn().mockResolvedValue(baseView),
    updateInboxAgentSettings: vi.fn().mockResolvedValue(baseView),
    getInboxAgentStatus: vi.fn().mockResolvedValue({
      mode: 'assist',
      queued: 0,
      running: 0,
      callsLastHour: 1,
      createdLastDay: 0,
    }),
    listInboxCases: vi.fn().mockResolvedValue({ items: [] }),
    getInboxCase: vi.fn(),
    decideInboxCase: vi.fn(),
    previewInboxAgent: vi.fn(),
    inboxLearning,
  } as unknown as DaemonClient;

  return { client, inboxLearning };
}

describe('Phase 2 Inbox Learning & Management UI', () => {
  it('hides Learning tab and Manage bar cleanly when Phase 1 daemon returns 404', async () => {
    const { client } = createMockClient({
      listInboxProposals: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('Not Found'), { status: 404 }),
        ),
    });
    const onOpen = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          open={true}
          onOpen={onOpen}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Needs my decision' }),
      ).toBeTruthy();
    });
    expect(screen.queryByTestId('inbox-scheduler-tab-learning')).toBeNull();
    expect(screen.queryByTestId('inbox-manage-bar')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders proposals with false-positive badge, runs S11 replay, edits & accepts, rolls back, and surfaces 409 without replaying', async () => {
    const { client, inboxLearning } = createMockClient();
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          open={true}
          onOpen={vi.fn()}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );

    const learningTab = await screen.findByTestId(
      'inbox-scheduler-tab-learning',
    );
    fireEvent.click(learningTab);

    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    expect(
      within(card).getByTestId('inbox-learning-fp-badge').textContent,
    ).toContain('2');
    expect(card.textContent).toContain('Support: 6');
    expect(card.textContent).toContain('Agreement: 83%');

    // Run S11 live replay
    fireEvent.click(
      within(card).getByRole('button', { name: 'Run S11 replay' }),
    );
    await waitFor(() => {
      expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledTimes(1);
    });
    expect(
      within(card).getByTestId('inbox-learning-replay-samples').textContent,
    ).toContain('False positive');

    // Edit & accept with 409 conflict: must refresh and NOT replay
    vi.mocked(inboxLearning.decideInboxProposal).mockRejectedValueOnce(
      Object.assign(new Error('Conflict'), { status: 409 }),
    );
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    fireEvent.click(
      within(editor).getByRole('button', { name: 'Confirm edited policy' }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('inbox-learning-notice').textContent).toContain(
        '409',
      );
    });
    expect(inboxLearning.decideInboxProposal).toHaveBeenCalledTimes(1);
    expect(client.getInboxAgentSettings).toHaveBeenCalledTimes(2);

    // Switch filter to accepted and test rollback
    fireEvent.change(screen.getByLabelText('Proposal status'), {
      target: { value: 'accepted' },
    });
    const acceptedCard = await screen.findByTestId(
      'inbox-proposal-card-prop-2',
    );
    fireEvent.click(
      within(acceptedCard).getByRole('button', { name: 'Rollback' }),
    );
    await waitFor(() => {
      expect(inboxLearning.rollbackInboxProposal).toHaveBeenCalledWith(
        'prop-2',
        { settingsRevision: 3 },
        expect.any(AbortSignal),
      );
    });
  });

  it('supports Experience CRUD, Backfill history bounds, and two-step Clear samples', async () => {
    const { client, inboxLearning } = createMockClient();
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          open={true}
          onOpen={vi.fn()}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );

    fireEvent.click(await screen.findByTestId('inbox-scheduler-tab-learning'));
    const expCard = await screen.findByTestId('inbox-experience-card-exp-1');
    expect(expCard.textContent).toContain('ep-1');

    // Mark stale
    fireEvent.click(within(expCard).getByRole('button', { name: 'Stale' }));
    await waitFor(() => {
      expect(inboxLearning.upsertInboxExperience).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'exp-1', status: 'stale' }),
        expect.any(AbortSignal),
      );
    });

    // Edit existing experience preserves evidenceEpisodeIds
    fireEvent.click(within(expCard).getByRole('button', { name: 'Edit' }));
    const editForm = screen.getByTestId('inbox-experience-form');
    fireEvent.change(within(editForm).getByLabelText('Title'), {
      target: { value: 'Updated mirror rule' },
    });
    fireEvent.click(
      within(editForm).getByRole('button', { name: 'Save experience' }),
    );
    await waitFor(() => {
      expect(inboxLearning.upsertInboxExperience).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'exp-1',
          title: 'Updated mirror rule',
          evidenceEpisodeIds: ['ep-1'],
        }),
        expect.any(AbortSignal),
      );
    });

    // Add new experience
    fireEvent.click(screen.getByRole('button', { name: 'Add experience' }));
    const form = screen.getByTestId('inbox-experience-form');
    fireEvent.change(within(form).getByLabelText('Title'), {
      target: { value: 'New rule' },
    });
    fireEvent.change(within(form).getByLabelText('Guidance'), {
      target: { value: 'Always verify PR base branch.' },
    });
    fireEvent.click(
      within(form).getByRole('button', { name: 'Save experience' }),
    );
    await waitFor(() => {
      expect(inboxLearning.upsertInboxExperience).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'alpha',
          title: 'New rule',
          guidance: 'Always verify PR base branch.',
        }),
        expect.any(AbortSignal),
      );
    });

    // Delete experience
    fireEvent.click(within(expCard).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(inboxLearning.deleteInboxExperience).toHaveBeenCalledWith(
        'exp-1',
        expect.any(AbortSignal),
      );
    });

    // Backfill bounds validation (days > 90 disables button)
    const backfill = screen.getByTestId('inbox-backfill-panel');
    const daysInput = within(backfill).getByLabelText('Since days (1–90)');
    const triggerBtn = within(backfill).getByRole('button', {
      name: 'Backfill history',
    });
    fireEvent.change(daysInput, { target: { value: '91' } });
    expect((triggerBtn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(daysInput, { target: { value: '14' } });
    expect((triggerBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(triggerBtn);
    await waitFor(() => {
      expect(inboxLearning.backfillInboxEpisodes).toHaveBeenCalledWith(
        { workspaceIds: ['alpha'], sinceDays: 14, maxSessions: 50 },
        expect.any(AbortSignal),
      );
    });
    expect(screen.getByTestId('inbox-backfill-result').textContent).toContain(
      '12',
    );

    // Clear samples requires confirmation
    fireEvent.click(
      within(backfill).getByRole('button', { name: 'Clear samples' }),
    );
    expect(inboxLearning.clearInboxEpisodes).not.toHaveBeenCalled();
    fireEvent.click(
      within(backfill).getByRole('button', { name: 'Confirm clear' }),
    );
    await waitFor(() => {
      expect(inboxLearning.clearInboxEpisodes).toHaveBeenCalledTimes(1);
    });
  });

  it('handles /manage cited read-only answers, two-step proposals with replay impact, and 409 conflict without replay', async () => {
    const { client, inboxLearning } = createMockClient();
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          open={true}
          onOpen={vi.fn()}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );

    const manageBar = await screen.findByTestId('inbox-manage-bar');
    const input = within(manageBar).getByLabelText(
      'Manage policies and learning',
    );
    const sendBtn = within(manageBar).getByRole('button', { name: 'Send' });

    // Read-only cited answer
    fireEvent.change(input, { target: { value: 'Why did p1 fire?' } });
    fireEvent.click(sendBtn);
    const answerBox = await screen.findByTestId('inbox-manage-answer');
    expect(answerBox.textContent).toContain('Rule p1 fired on case-1.');
    expect(
      within(answerBox).getByTestId('inbox-manage-citations').textContent,
    ).toContain('case:case-1');
    expect(inboxLearning.applyInboxAgentProposal).not.toHaveBeenCalled();

    // Two-step proposal with S11 replay and explicit confirm
    vi.mocked(inboxLearning.askInboxAgentManager).mockResolvedValueOnce({
      kind: 'proposal',
      proposal: {
        id: 'mp-1',
        settingsRevision: 3,
        operation: 'upsert_policy',
        summary: 'Tighten p1 to observe',
        diffPreview: '- mode: assist\n+ mode: observe',
        replayReport: sampleReplay,
        expiresAt: Date.now() + 600_000,
      },
    });
    fireEvent.change(input, { target: { value: 'Tighten p1 to observe' } });
    fireEvent.click(sendBtn);
    const proposalBox = await screen.findByTestId('inbox-manage-proposal');
    expect(proposalBox.textContent).toContain('Tighten p1 to observe');
    expect(
      within(proposalBox).getByTestId('inbox-learning-fp-badge').textContent,
    ).toContain('2');
    expect(inboxLearning.applyInboxAgentProposal).not.toHaveBeenCalled();

    // Confirm apply -> 409 conflict does NOT replay and refreshes settings
    vi.mocked(inboxLearning.applyInboxAgentProposal).mockRejectedValueOnce(
      Object.assign(new Error('Conflict'), { status: 409 }),
    );
    fireEvent.click(
      within(proposalBox).getByRole('button', { name: 'Confirm & apply' }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('inbox-manage-notice').textContent).toContain(
        '409',
      );
    });
    expect(inboxLearning.applyInboxAgentProposal).toHaveBeenCalledTimes(1);
    expect(inboxLearning.applyInboxAgentProposal).toHaveBeenCalledWith(
      { proposalId: 'mp-1', settingsRevision: 3 },
      expect.any(AbortSignal),
    );
    expect(screen.queryByTestId('inbox-manage-proposal')).toBeNull();
  });

  it('validates optional Phase 2 learning settings block in InboxSchedulerSettings', () => {
    const onSave = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxSchedulerSettings
          view={baseView}
          busy={false}
          refs={[]}
          onEdit={vi.fn()}
          onPreview={vi.fn()}
          onSave={onSave}
        />
      </I18nProvider>,
    );

    fireEvent.change(screen.getByLabelText('Max episodes (1–10000)'), {
      target: { value: '10001' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Max episodes (1–10000)'), {
      target: { value: '1500' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        learning: expect.objectContaining({ maxEpisodes: 1500 }),
      }),
    );
  });
});
