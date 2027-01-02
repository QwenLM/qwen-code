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
    toOff: 1,
    toObserve: 2,
    toAssist: 1,
    toAutomatic: 0,
    unchanged: 2,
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
    id: sampleReplay.id,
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
    listInboxObservations: vi.fn().mockResolvedValue({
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
    }),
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
    listInboxSkills: vi.fn().mockRejectedValue({ status: 404 }),
    installInboxSkill: vi.fn(),
    uninstallInboxSkill: vi.fn(),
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
    listInboxKnowledge: vi
      .fn()
      .mockResolvedValue({ revision: 'empty', items: [] }),
    previewInboxKnowledge: vi.fn(),
    saveInboxKnowledge: vi.fn(),
    revokeInboxKnowledge: vi.fn(),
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
    expect(
      within(card).getByTestId('inbox-learning-replay-summary').textContent,
    ).toContain('Off 1');
    // Edit & accept with 409 conflict: verify candidate replay, then refresh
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
    expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledTimes(2);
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
  it('previews only active local experience as a skill without installing it', async () => {
    const { client, inboxLearning } = createMockClient({
      listInboxExperience: vi.fn().mockResolvedValue({
        items: [
          sampleExperience,
          { ...sampleExperience, id: 'disabled', status: 'disabled' },
          { ...sampleExperience, id: 'stale', status: 'stale' },
        ],
      }),
    });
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
    fireEvent.click(await screen.findByText('Preview SKILL.md draft'));
    const link = screen.getByRole('link', {
      name: 'Download draft (not installed)',
    });
    expect(link.getAttribute('download')).toBe('SKILL.md');
    const draft = decodeURIComponent(link.getAttribute('href')!.split(',')[1]!);
    expect(draft).toMatch(
      /^---\nname: inbox-pr-attention\ndescription: .*failingCi.*\n---\n/,
    );
    expect(draft).toContain(sampleExperience.guidance);
    expect(link.closest('details')?.querySelector('pre')?.textContent).toBe(
      draft,
    );
    expect(draft).toContain('"alpha"');
    expect(draft).not.toContain('ep-1');
    expect(inboxLearning.upsertInboxExperience).not.toHaveBeenCalled();
  });
  it.each([
    { title: 'Inspect ep-1' },
    { guidance: 'Refer to ep-1 before dispatch.' },
    { guidance: 'Check Authorization: Bearer TEST_ONLY_000000' },
    { title: 'API_KEY=example-test-value' },
  ])('withholds both draft surfaces for sensitive text %o', async (fields) => {
    const { client } = createMockClient({
      listInboxExperience: vi.fn().mockResolvedValue({
        items: [{ ...sampleExperience, ...fields }],
      }),
    });
    render(
      <I18nProvider language="en">
        <InboxScheduler
          client={client}
          open
          onOpen={vi.fn()}
          onEvents={vi.fn()}
        />
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByTestId('inbox-scheduler-tab-learning'));
    const card = await screen.findByTestId('inbox-experience-card-exp-1');
    expect(await within(card).findByText(/Draft unavailable/)).toBeTruthy();
    expect(card.querySelector('pre')).toBeNull();
    expect(card.querySelector('a[download]')).toBeNull();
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
    // Add new experience: Cancel never saves
    fireEvent.click(screen.getByRole('button', { name: 'Add experience' }));
    const form = screen.getByTestId('inbox-experience-form');
    fireEvent.change(within(form).getByLabelText('Title'), {
      target: { value: 'New rule' },
    });
    fireEvent.change(within(form).getByLabelText('Guidance'), {
      target: { value: 'Always verify PR base branch.' },
    });
    const upsertsBeforeCancel = vi.mocked(inboxLearning.upsertInboxExperience)
      .mock.calls.length;
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(
      vi.mocked(inboxLearning.upsertInboxExperience).mock.calls.length,
    ).toBe(upsertsBeforeCancel);
    expect(screen.queryByTestId('inbox-experience-form')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add experience' }));
    const reopenedForm = screen.getByTestId('inbox-experience-form');
    fireEvent.change(within(reopenedForm).getByLabelText('Title'), {
      target: { value: 'New rule' },
    });
    fireEvent.change(within(reopenedForm).getByLabelText('Guidance'), {
      target: { value: 'Always verify PR base branch.' },
    });
    fireEvent.click(
      within(reopenedForm).getByRole('button', { name: 'Save experience' }),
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
    // Delete experience requires a second confirmation
    fireEvent.click(within(expCard).getByRole('button', { name: 'Delete' }));
    expect(inboxLearning.deleteInboxExperience).not.toHaveBeenCalled();
    fireEvent.click(
      within(expCard).getByRole('button', { name: 'Confirm delete' }),
    );
    await waitFor(() => {
      expect(inboxLearning.deleteInboxExperience).toHaveBeenCalledWith(
        'exp-1',
        expect.any(AbortSignal),
      );
    });
    // Backfill bounds validation: days > 90 and sessions > 200 disable button
    const backfill = screen.getByTestId('inbox-backfill-panel');
    const daysInput = within(backfill).getByLabelText('Since days (1–90)');
    const maxSessionsInput = within(backfill).getByLabelText(
      'Max sessions (1–200)',
    );
    const triggerBtn = within(backfill).getByRole('button', {
      name: 'Backfill history',
    });
    fireEvent.change(daysInput, { target: { value: '91' } });
    expect((triggerBtn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(daysInput, { target: { value: '14' } });
    expect((triggerBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(maxSessionsInput, { target: { value: '201' } });
    expect((triggerBtn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(maxSessionsInput, { target: { value: '200' } });
    expect((triggerBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(triggerBtn);
    await waitFor(() => {
      expect(inboxLearning.backfillInboxEpisodes).toHaveBeenCalledWith(
        { workspaceIds: ['alpha'], sinceDays: 14, maxSessions: 200 },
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
    // Two-step proposal with S11 replay; bound revision differs from view revision
    const proposalReply = {
      kind: 'proposal' as const,
      proposal: {
        id: 'mp-1',
        settingsRevision: 9,
        operation: 'upsert_policy' as const,
        summary: 'Tighten p1 to observe',
        diffPreview: '- mode: assist\n+ mode: observe',
        replayReport: sampleReplay,
        expiresAt: Date.now() + 600_000,
      },
    };
    vi.mocked(inboxLearning.askInboxAgentManager).mockResolvedValueOnce(
      proposalReply,
    );
    fireEvent.change(input, { target: { value: 'Tighten p1 to observe' } });
    fireEvent.click(sendBtn);
    let proposalBox = await screen.findByTestId('inbox-manage-proposal');
    expect(proposalBox.textContent).toContain('Tighten p1 to observe');
    expect(
      within(proposalBox).getByTestId('inbox-learning-fp-badge').textContent,
    ).toContain('2');
    expect(inboxLearning.applyInboxAgentProposal).not.toHaveBeenCalled();
    // Cancel never sends the apply request
    fireEvent.click(
      within(proposalBox).getByRole('button', { name: 'Cancel' }),
    );
    expect(inboxLearning.applyInboxAgentProposal).not.toHaveBeenCalled();
    expect(screen.queryByTestId('inbox-manage-proposal')).toBeNull();
    vi.mocked(inboxLearning.askInboxAgentManager).mockResolvedValueOnce(
      proposalReply,
    );
    fireEvent.change(input, { target: { value: 'Tighten p1 to observe' } });
    fireEvent.click(sendBtn);
    proposalBox = await screen.findByTestId('inbox-manage-proposal');
    // Confirm apply -> 409 conflict does NOT replay and refreshes settings
    const settingsCallsBefore = vi.mocked(client.getInboxAgentSettings).mock
      .calls.length;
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
    await waitFor(() => {
      expect(
        vi.mocked(client.getInboxAgentSettings).mock.calls.length,
      ).toBeGreaterThan(settingsCallsBefore);
    });
    expect(inboxLearning.applyInboxAgentProposal).toHaveBeenCalledTimes(1);
    expect(inboxLearning.applyInboxAgentProposal).toHaveBeenCalledWith(
      { proposalId: 'mp-1', settingsRevision: 9 },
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
    const save = () =>
      fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    fireEvent.change(screen.getByLabelText('Max episodes (1–10000)'), {
      target: { value: '10001' },
    });
    save();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Max episodes (1–10000)'), {
      target: { value: '1500' },
    });
    save();
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        learning: expect.objectContaining({ maxEpisodes: 1500 }),
      }),
    );
    onSave.mockClear();
    fireEvent.change(screen.getByLabelText('Retention days (1–365)'), {
      target: { value: '366' },
    });
    save();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Retention days (1–365)'), {
      target: { value: '365' },
    });
    save();
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        learning: expect.objectContaining({ retentionDays: 365 }),
      }),
    );
    onSave.mockClear();
    fireEvent.change(screen.getByLabelText('Min pattern support (>= 3)'), {
      target: { value: '2' },
    });
    save();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Min pattern support (>= 3)'), {
      target: { value: '3' },
    });
    save();
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        learning: expect.objectContaining({ minPatternSupport: 3 }),
      }),
    );
    onSave.mockClear();
    fireEvent.change(screen.getByLabelText('Min agreement rate (0.5–1.0)'), {
      target: { value: '1.5' },
    });
    save();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Min agreement rate (0.5–1.0)'), {
      target: { value: '0.5' },
    });
    save();
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        learning: expect.objectContaining({ minAgreementRate: 0.5 }),
      }),
    );
  });
  it('binds replay details to the edited candidate and restores original warning after cancel', async () => {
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    expect(
      within(card).getByTestId('inbox-learning-fp-badge').textContent,
    ).toContain('2');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    fireEvent.change(within(editor).getByLabelText('Policy name'), {
      target: { value: 'Draft name' },
    });
    fireEvent.change(within(editor).getByLabelText('Mode'), {
      target: { value: 'off' },
    });
    vi.mocked(inboxLearning.replayInboxPolicy).mockResolvedValueOnce({
      ...sampleReplay,
      id: 'rep-2',
      falsePositiveCount: 0,
      samples: [],
    });
    fireEvent.click(
      within(card).getByRole('button', { name: 'Run S11 replay' }),
    );
    await waitFor(() => {
      expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledTimes(1);
    });
    expect(within(card).queryByTestId('inbox-learning-fp-badge')).toBeNull();
    expect(
      within(card).queryByTestId('inbox-learning-replay-samples'),
    ).toBeNull();
    fireEvent.click(
      within(screen.getByTestId('inbox-backfill-panel')).getByRole('button', {
        name: 'Backfill history',
      }),
    );
    await waitFor(() => {
      expect(inboxLearning.backfillInboxEpisodes).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(
      within(editor).getByRole('button', { name: 'Confirm edited policy' }),
    );
    await waitFor(() => {
      expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledTimes(2);
    });
    expect(inboxLearning.decideInboxProposal).not.toHaveBeenCalled();
    expect(screen.getByTestId('inbox-learning-notice').textContent).toContain(
      'False-positive risk',
    );
    fireEvent.click(within(editor).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('inbox-proposal-editor-prop-1')).toBeNull();
    expect(inboxLearning.decideInboxProposal).not.toHaveBeenCalled();
    expect(
      within(card).getByTestId('inbox-learning-fp-badge').textContent,
    ).toContain('2');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit & accept' }),
    );
    const reopened = await screen.findByTestId('inbox-proposal-editor-prop-1');
    expect(
      (within(reopened).getByLabelText('Policy name') as HTMLInputElement)
        .value,
    ).toBe('CI triage');
  });
  it('shows draft experience title, guidance, and scope before accepting a candidate', async () => {
    const candidate: DaemonInboxPolicyProposal = {
      ...pendingProposal,
      id: 'prop-exp',
      kind: 'experience_candidate',
      targetPolicyId: undefined,
      draftPolicy: undefined,
      previousPolicy: null,
      rationale: 'Support rationale only',
      draftExperience: {
        workspaceId: 'beta',
        eventKinds: ['pr_attention', 'pr_review_requested'],
        prSignals: ['failingCi'],
        title: 'Verify PR base branch',
        guidance: 'Check the base branch before merging.',
        evidenceEpisodeIds: ['ep-1'],
        status: 'active',
      },
    };
    const { client } = createMockClient({
      listInboxProposals: vi.fn().mockResolvedValue({ items: [candidate] }),
    });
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-exp');
    const draft = within(card).getByTestId(
      'inbox-proposal-experience-prop-exp',
    );
    expect(draft.textContent).toContain('Verify PR base branch');
    expect(draft.textContent).toContain(
      'Check the base branch before merging.',
    );
    expect(draft.textContent).toContain('beta');
    expect(draft.textContent).toContain('pr_attention');
    expect(card.textContent).toContain('Support rationale only');
  });
  it('binds clear confirmation to the first-click workspace and resets on filter change', async () => {
    const { client, inboxLearning } = createMockClient();
    vi.mocked(client.getInboxAgentSettings).mockResolvedValue({
      ...baseView,
      settings: { ...baseView.settings, workspaceIds: ['alpha', 'beta'] },
    });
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
    const filter = await screen.findByLabelText('Filter by project');
    const backfill = screen.getByTestId('inbox-backfill-panel');
    fireEvent.click(
      within(backfill).getByRole('button', { name: 'Clear samples' }),
    );
    expect(
      within(backfill).getByTestId('inbox-clear-scope').textContent,
    ).toContain('All authorized projects');
    fireEvent.click(within(backfill).getByRole('button', { name: 'Cancel' }));
    expect(inboxLearning.clearInboxEpisodes).not.toHaveBeenCalled();
    fireEvent.change(filter, { target: { value: 'alpha' } });
    await waitFor(() => {
      expect(inboxLearning.listInboxProposals).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceId: 'alpha' }),
        expect.any(AbortSignal),
      );
    });
    fireEvent.click(
      within(backfill).getByRole('button', { name: 'Clear samples' }),
    );
    expect(
      within(backfill).getByTestId('inbox-clear-scope').textContent,
    ).toContain('alpha');
    fireEvent.change(filter, { target: { value: 'beta' } });
    expect(
      within(backfill).queryByRole('button', { name: 'Confirm clear' }),
    ).toBeNull();
    expect(inboxLearning.clearInboxEpisodes).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(inboxLearning.listInboxProposals).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceId: 'beta' }),
        expect.any(AbortSignal),
      );
    });
    fireEvent.change(filter, { target: { value: 'alpha' } });
    await waitFor(() => {
      expect(inboxLearning.listInboxProposals).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceId: 'alpha' }),
        expect.any(AbortSignal),
      );
    });
    fireEvent.click(
      within(backfill).getByRole('button', { name: 'Clear samples' }),
    );
    fireEvent.click(
      within(backfill).getByRole('button', { name: 'Confirm clear' }),
    );
    await waitFor(() => {
      expect(inboxLearning.clearInboxEpisodes).toHaveBeenCalledWith(
        { workspaceId: 'alpha' },
        expect.any(AbortSignal),
      );
    });
  });
  it('shows and submits every allowed action in the proposal editor', async () => {
    const proposal: DaemonInboxPolicyProposal = {
      ...pendingProposal,
      draftPolicy: {
        ...basePolicy,
        mode: 'observe',
        allowedActions: ['defer', 'resume_session', 'complete_case'],
      },
    };
    const { client, inboxLearning } = createMockClient({
      listInboxProposals: vi.fn().mockResolvedValue({ items: [proposal] }),
    });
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    expect(
      within(editor)
        .getByRole('checkbox', { name: 'resume_session' })
        .getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      within(editor)
        .getByRole('checkbox', { name: 'complete_case' })
        .getAttribute('aria-checked'),
    ).toBe('true');
    fireEvent.click(
      within(editor).getByRole('checkbox', { name: 'resume_session' }),
    );
    fireEvent.click(
      within(editor).getByRole('button', { name: 'Confirm edited policy' }),
    );
    await waitFor(() => {
      expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledTimes(1);
    });
    expect(inboxLearning.decideInboxProposal).not.toHaveBeenCalled();
    expect(screen.getByTestId('inbox-learning-notice').textContent).toContain(
      'False-positive risk',
    );
    fireEvent.click(
      within(editor).getByRole('button', { name: 'Confirm edited policy' }),
    );
    await waitFor(() => {
      expect(inboxLearning.decideInboxProposal).toHaveBeenCalledWith(
        'prop-1',
        expect.objectContaining({
          choice: 'accept',
          editedPolicy: expect.objectContaining({
            allowedActions: ['defer', 'complete_case'],
          }),
        }),
        expect.any(AbortSignal),
      );
    });
    expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledTimes(2);
  });
  it('updates the scheduler top bar with the committed mode after a manage apply', async () => {
    const { client, inboxLearning } = createMockClient();
    vi.mocked(inboxLearning.askInboxAgentManager).mockResolvedValueOnce({
      kind: 'proposal',
      proposal: {
        id: 'mp-2',
        settingsRevision: 3,
        operation: 'patch_mode',
        summary: 'Switch to automatic mode',
        diffPreview: '- mode: assist\n+ mode: automatic',
        expiresAt: Date.now() + 600_000,
      },
    });
    vi.mocked(inboxLearning.applyInboxAgentProposal).mockResolvedValueOnce({
      applied: true,
      settingsView: {
        ...baseView,
        revision: 4,
        settings: { ...baseView.settings, mode: 'automatic' },
      },
    });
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
    const status = await screen.findByTestId('inbox-scheduler-status');
    expect(status.textContent).toContain('Require confirmation');
    const manageBar = await screen.findByTestId('inbox-manage-bar');
    const input = within(manageBar).getByLabelText(
      'Manage policies and learning',
    );
    fireEvent.change(input, { target: { value: 'Switch to automatic mode' } });
    fireEvent.click(within(manageBar).getByRole('button', { name: 'Send' }));
    const proposalBox = await screen.findByTestId('inbox-manage-proposal');
    fireEvent.click(
      within(proposalBox).getByRole('button', { name: 'Confirm & apply' }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('inbox-manage-notice').textContent).toContain(
        'Change applied',
      );
    });
    expect(screen.getByTestId('inbox-scheduler-status').textContent).toContain(
      'Automatic within grants',
    );
  });
  it('invalidates cached replay details when the proposal replay summary changes', async () => {
    const originalProposal: DaemonInboxPolicyProposal = {
      ...pendingProposal,
      replaySummary: {
        ...pendingProposal.replaySummary,
        corpusDigest: 'a'.repeat(64),
        computedAt: 1730000005000,
        falsePositiveCount: 0,
        sampleCount: 6,
      },
    };
    const refreshedProposal: DaemonInboxPolicyProposal = {
      ...pendingProposal,
      supportCount: 9,
      replaySummary: {
        ...pendingProposal.replaySummary,
        corpusDigest: 'b'.repeat(64),
        computedAt: 1730000009000,
        falsePositiveCount: 2,
        sampleCount: 9,
      },
    };
    const listInboxProposals = vi
      .fn()
      .mockResolvedValue({ items: [originalProposal] });
    const { client, inboxLearning } = createMockClient({
      listInboxProposals,
    });
    vi.mocked(inboxLearning.replayInboxPolicy).mockResolvedValueOnce({
      ...sampleReplay,
      id: 'rep-a',
      corpusDigest: originalProposal.replaySummary.corpusDigest,
      falsePositiveCount: 0,
      sampleCount: 6,
      computedAt: originalProposal.replaySummary.computedAt,
      samples: [],
    });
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    expect(within(card).queryByTestId('inbox-learning-fp-badge')).toBeNull();
    fireEvent.click(
      within(card).getByRole('button', { name: 'Run S11 replay' }),
    );
    await waitFor(() => {
      expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledTimes(1);
    });
    expect(within(card).queryByTestId('inbox-learning-fp-badge')).toBeNull();
    expect(
      within(card).queryByTestId('inbox-learning-replay-samples'),
    ).toBeNull();
    listInboxProposals.mockResolvedValue({ items: [refreshedProposal] });
    fireEvent.change(screen.getByLabelText('Filter by project'), {
      target: { value: 'alpha' },
    });
    await waitFor(() => {
      expect(inboxLearning.listInboxProposals).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceId: 'alpha' }),
        expect.any(AbortSignal),
      );
    });
    await waitFor(() => {
      expect(
        within(card).getByTestId('inbox-learning-fp-badge').textContent,
      ).toContain('2');
    });
    expect(
      within(card).queryByTestId('inbox-learning-replay-samples'),
    ).toBeNull();
  });
  it('locks status changes and deletion for the experience entry currently being edited', async () => {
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
    const card = await screen.findByTestId('inbox-experience-card-exp-1');
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const form = await screen.findByTestId('inbox-experience-form');
    const stale = within(card).getByRole('button', {
      name: 'Stale',
    }) as HTMLButtonElement;
    const disable = within(card).getByRole('button', {
      name: 'Disable',
    }) as HTMLButtonElement;
    const del = within(card).getByRole('button', {
      name: 'Delete',
    }) as HTMLButtonElement;
    expect(stale.disabled).toBe(true);
    expect(disable.disabled).toBe(true);
    expect(del.disabled).toBe(true);
    fireEvent.click(stale);
    fireEvent.click(del);
    expect(inboxLearning.upsertInboxExperience).not.toHaveBeenCalled();
    expect(inboxLearning.deleteInboxExperience).not.toHaveBeenCalled();
    fireEvent.change(within(form).getByLabelText('Title'), {
      target: { value: 'Updated while active' },
    });
    fireEvent.click(
      within(form).getByRole('button', { name: 'Save experience' }),
    );
    await waitFor(() => {
      expect(inboxLearning.upsertInboxExperience).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'exp-1',
          status: 'active',
          title: 'Updated while active',
        }),
        expect.any(AbortSignal),
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId('inbox-experience-form')).toBeNull();
    });
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    expect(
      (
        within(card).getByRole('button', {
          name: 'Edit',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
  it('syncs the edited experience status when a manage proposal changes it before save', async () => {
    const listInboxExperience = vi
      .fn()
      .mockResolvedValueOnce({ items: [sampleExperience] })
      .mockResolvedValue({
        items: [{ ...sampleExperience, status: 'disabled' }],
      });
    const { client, inboxLearning } = createMockClient({
      listInboxExperience,
    });
    vi.mocked(inboxLearning.askInboxAgentManager).mockResolvedValueOnce({
      kind: 'proposal',
      proposal: {
        id: 'mp-exp',
        settingsRevision: 3,
        operation: 'update_experience',
        summary: 'Disable exp-1',
        diffPreview: '- status: active\n+ status: disabled',
        expiresAt: Date.now() + 600_000,
      },
    });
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
    const card = await screen.findByTestId('inbox-experience-card-exp-1');
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const form = await screen.findByTestId('inbox-experience-form');
    fireEvent.change(within(form).getByLabelText('Title'), {
      target: { value: 'New title' },
    });
    const manageBar = screen.getByTestId('inbox-manage-bar');
    fireEvent.change(
      within(manageBar).getByLabelText('Manage policies and learning'),
      { target: { value: 'Disable exp-1' } },
    );
    fireEvent.click(within(manageBar).getByRole('button', { name: 'Send' }));
    const proposalBox = await screen.findByTestId('inbox-manage-proposal');
    fireEvent.click(
      within(proposalBox).getByRole('button', { name: 'Confirm & apply' }),
    );
    await waitFor(() => {
      expect(card.textContent).toContain('Disabled');
    });
    fireEvent.click(
      within(form).getByRole('button', { name: 'Save experience' }),
    );
    await waitFor(() => {
      expect(inboxLearning.upsertInboxExperience).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'exp-1',
          title: 'New title',
          status: 'disabled',
        }),
        expect.any(AbortSignal),
      );
    });
  });
  it('keeps fresh experience fields when the episode request fails during refresh', async () => {
    const listInboxExperience = vi
      .fn()
      .mockResolvedValueOnce({ items: [sampleExperience] })
      .mockResolvedValue({
        items: [
          {
            ...sampleExperience,
            status: 'disabled',
            evidenceEpisodeIds: ['ep-2'],
          },
        ],
      });
    const listInboxEpisodes = vi
      .fn()
      .mockResolvedValueOnce({ items: [sampleEpisode] })
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
      .mockResolvedValue({ items: [sampleEpisode] });
    const { client, inboxLearning } = createMockClient({
      listInboxExperience,
      listInboxEpisodes,
    });
    vi.mocked(inboxLearning.askInboxAgentManager).mockResolvedValueOnce({
      kind: 'proposal',
      proposal: {
        id: 'mp-ep-fail',
        settingsRevision: 3,
        operation: 'update_experience',
        summary: 'Disable exp-1',
        diffPreview: '- status: active\n+ status: disabled',
        expiresAt: Date.now() + 600_000,
      },
    });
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
    const card = await screen.findByTestId('inbox-experience-card-exp-1');
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const form = await screen.findByTestId('inbox-experience-form');
    fireEvent.change(within(form).getByLabelText('Title'), {
      target: { value: 'New title' },
    });
    const manageBar = screen.getByTestId('inbox-manage-bar');
    fireEvent.change(
      within(manageBar).getByLabelText('Manage policies and learning'),
      { target: { value: 'Disable exp-1' } },
    );
    fireEvent.click(within(manageBar).getByRole('button', { name: 'Send' }));
    const proposalBox = await screen.findByTestId('inbox-manage-proposal');
    fireEvent.click(
      within(proposalBox).getByRole('button', { name: 'Confirm & apply' }),
    );
    await waitFor(() => {
      expect(card.textContent).toContain('Disabled');
    });
    await waitFor(() => {
      expect(screen.getByTestId('inbox-learning-notice')).toBeTruthy();
    });
    fireEvent.click(
      within(form).getByRole('button', { name: 'Save experience' }),
    );
    await waitFor(() => {
      expect(inboxLearning.upsertInboxExperience).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'exp-1',
          title: 'New title',
          status: 'disabled',
          evidenceEpisodeIds: ['ep-2'],
        }),
        expect.any(AbortSignal),
      );
    });
  });
  it('blocks stale saves after failed refresh and server-side guidance changes until reopened', async () => {
    const latestExperience = {
      ...sampleExperience,
      status: 'disabled' as const,
      evidenceEpisodeIds: ['ep-2'],
      guidance: 'Escalate immediately for this project.',
    };
    const listInboxExperience = vi
      .fn()
      .mockResolvedValueOnce({ items: [sampleExperience] })
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
      .mockResolvedValue({ items: [latestExperience] });
    const { client, inboxLearning } = createMockClient({
      listInboxExperience,
    });
    vi.mocked(inboxLearning.askInboxAgentManager).mockResolvedValueOnce({
      kind: 'proposal',
      proposal: {
        id: 'mp-guidance',
        settingsRevision: 3,
        operation: 'update_experience',
        summary: 'Update exp-1',
        diffPreview: '- guidance: old\n+ guidance: new',
        expiresAt: Date.now() + 600_000,
      },
    });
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
    const card = await screen.findByTestId('inbox-experience-card-exp-1');
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const form = await screen.findByTestId('inbox-experience-form');
    fireEvent.change(within(form).getByLabelText('Title'), {
      target: { value: 'Draft title' },
    });
    const manageBar = screen.getByTestId('inbox-manage-bar');
    fireEvent.change(
      within(manageBar).getByLabelText('Manage policies and learning'),
      { target: { value: 'Update exp-1' } },
    );
    fireEvent.click(within(manageBar).getByRole('button', { name: 'Send' }));
    const proposalBox = await screen.findByTestId('inbox-manage-proposal');
    fireEvent.click(
      within(proposalBox).getByRole('button', { name: 'Confirm & apply' }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('inbox-learning-notice')).toBeTruthy();
    });
    expect(
      (within(form).getByLabelText('Title') as HTMLInputElement).value,
    ).toBe('Draft title');
    expect(
      (
        within(form).getByRole('button', {
          name: 'Save experience',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(card.textContent).toContain(
        'Escalate immediately for this project.',
      );
    });
    expect(screen.getByTestId('inbox-experience-conflict')).toBeTruthy();
    expect(
      (
        within(form).getByRole('button', {
          name: 'Save experience',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(inboxLearning.upsertInboxExperience).not.toHaveBeenCalled();
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const reopened = await screen.findByTestId('inbox-experience-form');
    expect(
      (within(reopened).getByLabelText('Guidance') as HTMLTextAreaElement)
        .value,
    ).toBe('Escalate immediately for this project.');
    fireEvent.change(within(reopened).getByLabelText('Title'), {
      target: { value: 'Re-edited title' },
    });
    fireEvent.click(
      within(reopened).getByRole('button', { name: 'Save experience' }),
    );
    await waitFor(() => {
      expect(inboxLearning.upsertInboxExperience).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'exp-1',
          title: 'Re-edited title',
          guidance: 'Escalate immediately for this project.',
          status: 'disabled',
          evidenceEpisodeIds: ['ep-2'],
        }),
        expect.any(AbortSignal),
      );
    });
  });
  it('disables experience card actions when the post-save refresh fails', async () => {
    const updatedExperience = { ...sampleExperience, title: 'New title' };
    const listInboxExperience = vi
      .fn()
      .mockResolvedValueOnce({ items: [sampleExperience] })
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
      .mockResolvedValue({ items: [updatedExperience] });
    const { client, inboxLearning } = createMockClient({
      listInboxExperience,
    });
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
    const card = await screen.findByTestId('inbox-experience-card-exp-1');
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const form = await screen.findByTestId('inbox-experience-form');
    fireEvent.change(within(form).getByLabelText('Title'), {
      target: { value: 'New title' },
    });
    fireEvent.click(
      within(form).getByRole('button', { name: 'Save experience' }),
    );
    await waitFor(() => {
      expect(inboxLearning.upsertInboxExperience).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByTestId('inbox-learning-notice')).toBeTruthy();
    });
    expect(screen.queryByTestId('inbox-experience-form')).toBeNull();
    const staleDisable = within(card).getByRole('button', {
      name: 'Disable',
    }) as HTMLButtonElement;
    expect(staleDisable.disabled).toBe(true);
    expect(
      (
        within(card).getByRole('button', {
          name: 'Edit',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(staleDisable);
    expect(inboxLearning.upsertInboxExperience).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(card.textContent).toContain('New title');
    });
    const refreshedDisable = within(card).getByRole('button', {
      name: 'Disable',
    }) as HTMLButtonElement;
    expect(refreshedDisable.disabled).toBe(false);
    fireEvent.click(refreshedDisable);
    await waitFor(() => {
      expect(inboxLearning.upsertInboxExperience).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: 'exp-1',
          title: 'New title',
          status: 'disabled',
        }),
        expect.any(AbortSignal),
      );
    });
  });
  it('accepts with the replay report currently shown on the card', async () => {
    const { client, inboxLearning } = createMockClient();
    vi.mocked(inboxLearning.replayInboxPolicy).mockResolvedValueOnce({
      ...sampleReplay,
      id: 'rep-refreshed',
      falsePositiveCount: 1,
      corpusDigest: 'd'.repeat(64),
    });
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Run S11 replay' }),
    );
    await waitFor(() => {
      expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledTimes(1);
    });
    expect(
      within(card).getByTestId('inbox-learning-replay-summary').textContent,
    ).toContain('False-positive risk: 1');
    fireEvent.click(within(card).getByRole('button', { name: 'Accept' }));
    await waitFor(() => {
      expect(inboxLearning.decideInboxProposal).toHaveBeenCalledWith(
        'prop-1',
        expect.objectContaining({
          choice: 'accept',
          expectedReplayId: 'rep-refreshed',
        }),
        expect.any(AbortSignal),
      );
    });
  });
  it('replays against saved settings and blocks confirmation during a temporary stop', async () => {
    const { client, inboxLearning } = createMockClient();
    vi.mocked(client.getInboxAgentSettings).mockResolvedValue({
      ...baseView,
      revision: 4,
      settings: {
        ...baseView.settings,
        mode: 'off',
        modelServiceId: undefined,
      },
      unavailableModels: { mode: 'assist', modelServiceId: 'model1' },
    });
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
    expect(
      (await screen.findByTestId('inbox-learning-write-blocked')).textContent,
    ).toContain('Restore unavailable models in Settings');
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    const accept = within(card).getByRole('button', {
      name: 'Accept',
    }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    expect(accept.getAttribute('aria-describedby')).toBe(
      'inbox-policy-write-blocked',
    );
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    const confirm = within(editor).getByRole('button', {
      name: 'Confirm edited policy',
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.getAttribute('aria-describedby')).toBe(
      'inbox-policy-write-blocked',
    );
    fireEvent.click(within(editor).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(
      within(card).getByRole('button', { name: 'Run S11 replay' }),
    );
    await waitFor(() => {
      expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledTimes(1);
    });
    expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({
          mode: 'assist',
          modelServiceId: 'model1',
        }),
        workspaceIds: ['alpha'],
      }),
      expect.any(AbortSignal),
    );
    expect(inboxLearning.decideInboxProposal).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Proposal status'), {
      target: { value: 'accepted' },
    });
    const acceptedCard = await screen.findByTestId(
      'inbox-proposal-card-prop-2',
    );
    expect(
      (
        within(acceptedCard).getByRole('button', {
          name: 'Rollback',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
  it('keeps experience candidate acceptance available during a temporary stop', async () => {
    const candidate: DaemonInboxPolicyProposal = {
      ...pendingProposal,
      id: 'prop-exp',
      kind: 'experience_candidate',
      targetPolicyId: undefined,
      draftPolicy: undefined,
      previousPolicy: null,
      draftExperience: {
        workspaceId: 'alpha',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Verify base branch',
        guidance: 'Check the PR base branch first.',
        evidenceEpisodeIds: ['ep-1'],
        status: 'active',
      },
    };
    const { client, inboxLearning } = createMockClient({
      listInboxProposals: vi.fn().mockResolvedValue({ items: [candidate] }),
      decideInboxProposal: vi.fn().mockResolvedValue({
        proposal: { ...candidate, status: 'accepted' },
      }),
    });
    vi.mocked(client.getInboxAgentSettings).mockResolvedValue({
      ...baseView,
      revision: 4,
      settings: {
        ...baseView.settings,
        mode: 'off',
        modelServiceId: undefined,
      },
      unavailableModels: { mode: 'assist', modelServiceId: 'model1' },
    });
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-exp');
    const accept = within(card).getByRole('button', {
      name: 'Accept',
    }) as HTMLButtonElement;
    expect(accept.disabled).toBe(false);
    fireEvent.click(accept);
    await waitFor(() => {
      expect(inboxLearning.decideInboxProposal).toHaveBeenCalledWith(
        'prop-exp',
        expect.objectContaining({
          choice: 'accept',
          expectedReplayId: sampleReplay.id,
        }),
        expect.any(AbortSignal),
      );
    });
  });
  it('blocks policy writes when a saved pool member is unavailable outside off mode', async () => {
    const { client } = createMockClient();
    vi.mocked(client.getInboxAgentSettings).mockResolvedValue({
      ...baseView,
      settings: {
        ...baseView.settings,
        modelPools: [
          {
            id: 'pool-a',
            name: 'Pool A',
            purpose: 'maintenance',
            costTier: 'flash',
            members: [
              {
                modelServiceId: 'model1',
                reasoningEffort: 'high',
                enabled: true,
              },
              {
                modelServiceId: 'removed',
                reasoningEffort: 'low',
                enabled: false,
              },
            ],
          },
        ],
      },
    });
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
    expect(
      (await screen.findByTestId('inbox-learning-pool-blocked')).textContent,
    ).toContain('Repair unavailable pool members in Settings');
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    expect(
      (
        within(card).getByRole('button', {
          name: 'Accept',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.change(screen.getByLabelText('Proposal status'), {
      target: { value: 'accepted' },
    });
    const acceptedCard = await screen.findByTestId(
      'inbox-proposal-card-prop-2',
    );
    expect(
      (
        within(acceptedCard).getByRole('button', {
          name: 'Rollback',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
  it('allows paused policy confirmation for an in-budget policy and replays the saved execution model', async () => {
    const pausedProposal = {
      ...pendingProposal,
      draftPolicy: { ...pendingProposal.draftPolicy!, mode: 'off' as const },
    };
    const { client, inboxLearning } = createMockClient({
      listInboxProposals: vi
        .fn()
        .mockResolvedValue({ items: [pausedProposal] }),
    });
    vi.mocked(inboxLearning.replayInboxPolicy).mockResolvedValue({
      ...sampleReplay,
      falsePositiveCount: 0,
    });
    vi.mocked(client.getInboxAgentSettings).mockResolvedValue({
      ...baseView,
      revision: 4,
      settings: {
        ...baseView.settings,
        mode: 'off',
        modelServiceId: undefined,
      },
      unavailableModels: {
        mode: 'off',
        executionModelServiceId: 'removed',
      },
    });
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    const accept = within(card).getByRole('button', {
      name: 'Accept',
    }) as HTMLButtonElement;
    expect(accept.disabled).toBe(false);
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    fireEvent.click(
      within(editor).getByRole('button', {
        name: 'Confirm edited policy',
      }),
    );
    await waitFor(() => {
      expect(inboxLearning.replayInboxPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          settings: expect.objectContaining({
            mode: 'off',
            executionModelServiceId: 'removed',
          }),
          workspaceIds: ['alpha'],
        }),
        expect.any(AbortSignal),
      );
    });
    await waitFor(() => {
      expect(inboxLearning.decideInboxProposal).toHaveBeenCalledWith(
        'prop-1',
        expect.objectContaining({
          settingsRevision: 4,
          choice: 'accept',
          expectedReplayId: sampleReplay.id,
          editedPolicy: expect.objectContaining({ id: 'p1', mode: 'off' }),
        }),
        expect.any(AbortSignal),
      );
    });
  });
  it('blocks policy confirmation and rollback above the saved global mode', async () => {
    const { client } = createMockClient({
      listInboxProposals: vi
        .fn()
        .mockImplementation(async (query?: { status?: string }) => ({
          items:
            query?.status === 'accepted'
              ? [acceptedProposal]
              : [pendingProposal],
        })),
    });
    vi.mocked(client.getInboxAgentSettings).mockResolvedValue({
      ...baseView,
      revision: 4,
      settings: {
        ...baseView.settings,
        mode: 'off',
        modelServiceId: undefined,
      },
    });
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    const accept = within(card).getByRole('button', {
      name: 'Accept',
    }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    expect(accept.getAttribute('aria-describedby')).toBe(
      'inbox-policy-mode-blocked-prop-1',
    );
    expect(
      screen.getByTestId('inbox-policy-mode-blocked-prop-1').textContent,
    ).toContain('exceeds the saved global mode');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    const confirm = within(editor).getByRole('button', {
      name: 'Confirm edited policy',
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.getAttribute('aria-describedby')).toBe(
      'inbox-policy-mode-blocked-prop-1',
    );
    fireEvent.click(within(editor).getByRole('button', { name: 'Cancel' }));
    fireEvent.change(screen.getByLabelText('Proposal status'), {
      target: { value: 'accepted' },
    });
    const acceptedCard = await screen.findByTestId(
      'inbox-proposal-card-prop-2',
    );
    const rollback = within(acceptedCard).getByRole('button', {
      name: 'Rollback',
    }) as HTMLButtonElement;
    expect(rollback.disabled).toBe(true);
    expect(rollback.getAttribute('aria-describedby')).toBe(
      'inbox-policy-mode-blocked-prop-2',
    );
    expect(
      screen.getByTestId('inbox-policy-mode-blocked-prop-2').textContent,
    ).toContain('exceeds the saved global mode');
  });
  it('preserves an edited draft after replay conflict while the proposal stays pending', async () => {
    const { client, inboxLearning } = createMockClient();
    vi.mocked(inboxLearning.replayInboxPolicy).mockResolvedValue({
      ...sampleReplay,
      falsePositiveCount: 0,
    });
    vi.mocked(inboxLearning.decideInboxProposal).mockRejectedValueOnce(
      Object.assign(new Error('Conflict'), { status: 409 }),
    );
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    fireEvent.change(within(editor).getByLabelText('Policy name'), {
      target: { value: 'Keep my draft' },
    });
    fireEvent.click(
      within(editor).getByRole('button', { name: 'Confirm edited policy' }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('inbox-learning-notice').textContent).toContain(
        '409',
      );
    });
    expect(
      (
        within(
          screen.getByTestId('inbox-proposal-editor-prop-1'),
        ).getByLabelText('Policy name') as HTMLInputElement
      ).value,
    ).toBe('Keep my draft');
  });
  it('hides decision controls for snoozed proposals', async () => {
    const snoozedProposal = {
      ...pendingProposal,
      status: 'snoozed' as const,
      snoozeUntil: 1730000090000,
    };
    const { client } = createMockClient({
      listInboxProposals: vi
        .fn()
        .mockResolvedValue({ items: [snoozedProposal] }),
    });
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    for (const name of ['Accept', 'Edit & accept', 'Dismiss', 'Snooze'])
      expect(within(card).queryByRole('button', { name })).toBeNull();
  });
  it('locks editor inputs while edited confirmation replay is in flight', async () => {
    const { client, inboxLearning } = createMockClient();
    let release!: (report: DaemonInboxReplayReport) => void;
    const reportPromise = new Promise<DaemonInboxReplayReport>((resolve) => {
      release = resolve;
    });
    vi.mocked(inboxLearning.replayInboxPolicy).mockReturnValueOnce(
      reportPromise,
    );
    vi.mocked(inboxLearning.decideInboxProposal).mockResolvedValueOnce({
      proposal: { ...pendingProposal, status: 'accepted' },
      settingsView: { ...baseView, revision: 4 },
    });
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    const nameInput = within(editor).getByLabelText(
      'Policy name',
    ) as HTMLInputElement;
    const modeSelect = within(editor).getByLabelText(
      'Mode',
    ) as HTMLSelectElement;
    const actionCheckbox = within(editor).getByRole('checkbox', {
      name: 'dispatch_playbook',
    }) as HTMLInputElement;
    fireEvent.change(nameInput, {
      target: { value: 'Submitted name' },
    });
    fireEvent.click(
      within(editor).getByRole('button', { name: 'Confirm edited policy' }),
    );
    await waitFor(() => {
      expect(modeSelect.disabled).toBe(true);
    });
    expect(nameInput.disabled).toBe(true);
    expect(actionCheckbox.disabled).toBe(true);
    release({ ...sampleReplay, falsePositiveCount: 0 });
    await waitFor(() => {
      expect(inboxLearning.decideInboxProposal).toHaveBeenCalledWith(
        'prop-1',
        expect.objectContaining({
          expectedReplayId: 'rep-1',
          editedPolicy: expect.objectContaining({
            name: 'Submitted name',
            mode: 'observe',
          }),
        }),
        expect.any(AbortSignal),
      );
    });
  });
  it('disables confirming an edited policy with no selected actions', async () => {
    const { client } = createMockClient();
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    const confirm = within(editor).getByRole('button', {
      name: 'Confirm edited policy',
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(
      within(editor).getByRole('checkbox', { name: 'dispatch_playbook' }),
    );
    await waitFor(() => {
      expect(confirm.disabled).toBe(true);
    });
  });
  it('preserves the open editor of another proposal after a conflict refresh', async () => {
    const otherProposal: DaemonInboxPolicyProposal = {
      ...pendingProposal,
      id: 'prop-b',
      targetPolicyId: 'p2',
      draftPolicy: { ...basePolicy, id: 'p2', name: 'Other policy' },
      previousPolicy: { ...basePolicy, id: 'p2', name: 'Other policy' },
    };
    const list = vi.fn().mockResolvedValue({
      items: [pendingProposal, otherProposal],
    });
    const { client, inboxLearning } = createMockClient({
      listInboxProposals: list,
    });
    vi.mocked(inboxLearning.decideInboxProposal).mockRejectedValueOnce(
      Object.assign(new Error('Conflict'), { status: 409 }),
    );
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
    const cardA = await screen.findByTestId('inbox-proposal-card-prop-1');
    fireEvent.click(
      within(cardA).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    fireEvent.change(within(editor).getByLabelText('Policy name'), {
      target: { value: 'Keep A draft' },
    });
    const cardB = screen.getByTestId('inbox-proposal-card-prop-b');
    fireEvent.click(within(cardB).getByRole('button', { name: 'Accept' }));
    await waitFor(() => {
      expect(screen.getByTestId('inbox-learning-notice').textContent).toContain(
        '409',
      );
    });
    expect(
      (
        within(
          screen.getByTestId('inbox-proposal-editor-prop-1'),
        ).getByLabelText('Policy name') as HTMLInputElement
      ).value,
    ).toBe('Keep A draft');
  });
  it('hides an open editor when a refresh reports that proposal snoozed', async () => {
    const otherProposal: DaemonInboxPolicyProposal = {
      ...pendingProposal,
      id: 'prop-b',
      targetPolicyId: 'p2',
      draftPolicy: { ...basePolicy, id: 'p2', name: 'Other policy' },
      previousPolicy: { ...basePolicy, id: 'p2', name: 'Other policy' },
    };
    let snoozed = false;
    const list = vi.fn().mockImplementation(async () => ({
      items: [
        snoozed
          ? {
              ...pendingProposal,
              status: 'snoozed' as const,
              snoozeUntil: 1730000090000,
            }
          : pendingProposal,
        otherProposal,
      ],
    }));
    const { client, inboxLearning } = createMockClient({
      listInboxProposals: list,
    });
    vi.mocked(inboxLearning.decideInboxProposal).mockRejectedValueOnce(
      Object.assign(new Error('Conflict'), { status: 409 }),
    );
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
    const cardA = await screen.findByTestId('inbox-proposal-card-prop-1');
    fireEvent.click(
      within(cardA).getByRole('button', { name: 'Edit & accept' }),
    );
    expect(
      await screen.findByTestId('inbox-proposal-editor-prop-1'),
    ).toBeTruthy();
    snoozed = true;
    const cardB = screen.getByTestId('inbox-proposal-card-prop-b');
    fireEvent.click(within(cardB).getByRole('button', { name: 'Accept' }));
    await waitFor(() => {
      expect(screen.queryByTestId('inbox-proposal-editor-prop-1')).toBeNull();
    });
    expect(
      within(screen.getByTestId('inbox-proposal-card-prop-1')).queryByRole(
        'button',
        { name: 'Confirm edited policy' },
      ),
    ).toBeNull();
  });
  it('keeps a hidden workspace draft across another workspace conflict refresh', async () => {
    const proposalB: DaemonInboxPolicyProposal = {
      ...pendingProposal,
      id: 'prop-b',
      workspaceId: 'beta',
      targetPolicyId: 'p2',
      draftPolicy: {
        ...basePolicy,
        id: 'p2',
        name: 'Beta policy',
        workspaceIds: ['beta'],
      },
      previousPolicy: {
        ...basePolicy,
        id: 'p2',
        name: 'Beta policy',
        workspaceIds: ['beta'],
      },
    };
    const list = vi
      .fn()
      .mockImplementation(async (query?: { workspaceId?: string }) => ({
        items:
          query?.workspaceId === 'alpha'
            ? [pendingProposal]
            : query?.workspaceId === 'beta'
              ? [proposalB]
              : [pendingProposal, proposalB],
      }));
    const { client, inboxLearning } = createMockClient({
      listInboxProposals: list,
    });
    vi.mocked(client.getInboxAgentSettings).mockResolvedValue({
      ...baseView,
      workspaceIds: ['alpha', 'beta'],
      settings: {
        ...baseView.settings,
        workspaceIds: ['alpha', 'beta'],
      },
    });
    vi.mocked(inboxLearning.decideInboxProposal).mockRejectedValueOnce(
      Object.assign(new Error('Conflict'), { status: 409 }),
    );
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
    const filter = await screen.findByLabelText('Filter by project');
    fireEvent.change(filter, { target: { value: 'alpha' } });
    const cardA = await screen.findByTestId('inbox-proposal-card-prop-1');
    fireEvent.click(
      within(cardA).getByRole('button', { name: 'Edit & accept' }),
    );
    const editor = await screen.findByTestId('inbox-proposal-editor-prop-1');
    fireEvent.change(within(editor).getByLabelText('Policy name'), {
      target: { value: 'Keep A' },
    });
    fireEvent.change(filter, { target: { value: 'beta' } });
    const cardB = await screen.findByTestId('inbox-proposal-card-prop-b');
    fireEvent.click(within(cardB).getByRole('button', { name: 'Accept' }));
    await waitFor(() => {
      expect(screen.getByTestId('inbox-learning-notice').textContent).toContain(
        '409',
      );
    });
    fireEvent.change(filter, { target: { value: 'alpha' } });
    const reopened = await screen.findByTestId('inbox-proposal-editor-prop-1');
    expect(
      (within(reopened).getByLabelText('Policy name') as HTMLInputElement)
        .value,
    ).toBe('Keep A');
  });
  it('keeps Accept disabled without replaySummary.id until a live replay provides one', async () => {
    const { id: _replayId, ...summaryWithoutId } =
      pendingProposal.replaySummary;
    const proposalWithoutReplayId: DaemonInboxPolicyProposal = {
      ...pendingProposal,
      replaySummary: summaryWithoutId,
    };
    const { client, inboxLearning } = createMockClient({
      listInboxProposals: vi.fn().mockResolvedValue({
        items: [proposalWithoutReplayId],
      }),
    });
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
    const card = await screen.findByTestId('inbox-proposal-card-prop-1');
    const accept = () =>
      within(card).getByRole('button', {
        name: 'Accept',
      }) as HTMLButtonElement;
    await waitFor(() => {
      expect(accept().disabled).toBe(true);
    });
    fireEvent.click(accept());
    expect(inboxLearning.decideInboxProposal).not.toHaveBeenCalled();
    fireEvent.click(
      within(card).getByRole('button', { name: 'Run S11 replay' }),
    );
    await waitFor(() => {
      expect(accept().disabled).toBe(false);
    });
    fireEvent.click(accept());
    await waitFor(() => {
      expect(inboxLearning.decideInboxProposal).toHaveBeenCalledWith(
        'prop-1',
        expect.objectContaining({
          choice: 'accept',
          expectedReplayId: sampleReplay.id,
        }),
        expect.any(AbortSignal),
      );
    });
  });
});
