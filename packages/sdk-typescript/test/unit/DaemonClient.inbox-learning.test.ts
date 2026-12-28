/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import {
  createInboxLearningClient,
  type DaemonInboxBackfillRequest,
  type DaemonInboxBackfillResult,
  type DaemonInboxClearEpisodesRequest,
  type DaemonInboxClearEpisodesResult,
  type DaemonInboxEpisode,
  type DaemonInboxEpisodePage,
  type DaemonInboxEpisodesQuery,
  type DaemonInboxExperienceDeleteResult,
  type DaemonInboxExperienceEntry,
  type DaemonInboxExperienceList,
  type DaemonInboxExperienceQuery,
  type DaemonInboxExperienceUpsertRequest,
  type DaemonInboxLearningClient,
  type DaemonInboxManageApplyRequest,
  type DaemonInboxManageApplyResult,
  type DaemonInboxManageRequest,
  type DaemonInboxManageResponse,
  type DaemonInboxMineProposalsRequest,
  type DaemonInboxMineProposalsResult,
  type DaemonInboxPolicyProposal,
  type DaemonInboxProposalDecideRequest,
  type DaemonInboxProposalDecideResult,
  type DaemonInboxProposalList,
  type DaemonInboxProposalRollbackRequest,
  type DaemonInboxProposalRollbackResult,
  type DaemonInboxProposalsQuery,
  type DaemonInboxReplayReport,
  type DaemonInboxReplayRequest,
} from '../../src/daemon/index.js';
const baseUrl = 'http://daemon/prefix';
const policy = {
  id: 'p1',
  name: 'CI triage',
  enabled: true,
  workspaceIds: ['w1'],
  eventKinds: ['pr_attention'],
  prSignals: ['failingCi'],
  instructions: 'Diagnose CI failures',
  mode: 'assist' as const,
  allowedActions: ['dispatch_playbook' as const],
  allowedPlaybooks: ['diagnose_pr_readonly'],
};
const learningSettings = {
  enabled: true,
  maxEpisodes: 2000,
  retentionDays: 90,
  minPatternSupport: 5,
  minAgreementRate: 0.8,
};
const settings = {
  mode: 'assist' as const,
  modelServiceId: 'm1',
  workspaceIds: ['w1'],
  instructions: '',
  session: {
    strategy: 'prefer_existing' as const,
    allowCreate: false,
    useWorktree: false,
    archive: 'never' as const,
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
  knowledge: [{ workspaceId: 'w1', text: 'CI guide' }],
  policies: [policy],
  learning: learningSettings,
};
const settingsView = {
  revision: 4,
  settings,
  workspaceIds: ['w1'],
  modelServiceIds: ['m1'],
};
const stalePoolSettingsView = {
  ...settingsView,
  settings: {
    ...settings,
    modelPools: [
      {
        id: 'pool',
        name: 'Pool',
        purpose: 'maintenance',
        costTier: 'flash' as const,
        members: [{ modelServiceId: 'removed', enabled: true }],
      },
    ],
  },
};
const episode: DaemonInboxEpisode = {
  id: 'ep-1',
  source: 'live',
  workspaceId: 'w1',
  correlationKey: 'pr:42',
  eventKind: 'pr_attention',
  prSignals: ['failingCi'],
  sessionOwnership: 'developer',
  hadActiveWatch: true,
  proposedAction: 'dispatch_playbook',
  proposedPlaybook: 'diagnose_pr_readonly',
  proposedMode: 'assist',
  policyIds: ['p1'],
  humanAction: 'accept',
  selectedTargetKind: 'existing_developer',
  outcome: 'readonly_diagnosis_ready',
  caseId: 'case-1',
  decisionId: 'dec-1',
  summary: 'PR #42 CI diagnosis accepted',
  recordedAt: 1730000000000,
};
const experience: DaemonInboxExperienceEntry = {
  id: 'exp/a ?#',
  workspaceId: 'w1',
  eventKinds: ['pr_attention'],
  prSignals: ['failingCi'],
  title: 'Ignore transient mirror timeout',
  guidance: 'Retry once before escalating CI failures from mirror fetch.',
  evidenceEpisodeIds: ['ep-1'],
  status: 'active',
  createdAt: 1730000001000,
  updatedAt: 1730000002000,
};
const replaySample = {
  episodeId: 'ep-1',
  eventKind: 'pr_attention',
  prSignals: ['failingCi'],
  baselineMode: 'observe' as const,
  candidateMode: 'assist' as const,
  baselineAllowed: false,
  candidateAllowed: true,
  humanAction: 'accept' as const,
  verdict: 'agree' as const,
};
const replayReport: DaemonInboxReplayReport = {
  id: 'rep-1',
  corpusDigest: 'a'.repeat(64),
  workspaceIds: ['w1'],
  sampleCount: 10,
  matchedCount: 8,
  eligibleCount: 7,
  agreementRate: 0.875,
  exactActionMatchCount: 6,
  falsePositiveCount: 1,
  conflictCount: 0,
  estimatedHumanDelta: -4,
  estimatedCallsSaved: 2,
  modeShiftCounts: {
    toOff: 0,
    toObserve: 0,
    toAssist: 3,
    toAutomatic: 0,
    unchanged: 7,
  },
  samples: [replaySample],
  computedAt: 1730000005000,
};
const proposal: DaemonInboxPolicyProposal = {
  id: 'prop/a ?#',
  kind: 'tighten_policy',
  workspaceId: 'w1',
  status: 'pending',
  targetPolicyId: 'p1',
  draftPolicy: { ...policy, mode: 'observe' },
  rationale: 'Repeated rejections suggest tightening to observe.',
  evidenceEpisodeIds: ['ep-1'],
  supportCount: 6,
  agreementRate: 0.9,
  contradictionCount: 1,
  replaySummary: {
    corpusDigest: replayReport.corpusDigest,
    sampleCount: replayReport.sampleCount,
    matchedCount: replayReport.matchedCount,
    eligibleCount: replayReport.eligibleCount,
    agreementRate: replayReport.agreementRate,
    exactActionMatchCount: replayReport.exactActionMatchCount,
    falsePositiveCount: replayReport.falsePositiveCount,
    conflictCount: replayReport.conflictCount,
    estimatedHumanDelta: replayReport.estimatedHumanDelta,
    estimatedCallsSaved: replayReport.estimatedCallsSaved,
    modeShiftCounts: replayReport.modeShiftCounts,
    computedAt: replayReport.computedAt,
  },
  settingsRevision: 4,
  previousPolicy: null,
  createdAt: 1730000003000,
  updatedAt: 1730000004000,
};
const manageAnswer: DaemonInboxManageResponse = {
  kind: 'answer',
  answer: 'Policy p1 matched case-1 based on ep-1.',
  citations: {
    caseIds: ['case-1'],
    episodeIds: ['ep-1'],
    policyIds: ['p1'],
  },
};
const manageProposalReply: DaemonInboxManageResponse = {
  kind: 'proposal',
  proposal: {
    id: 'mprop-1',
    settingsRevision: 4,
    operation: 'upsert_policy',
    summary: 'Tighten p1 to observe mode',
    diffPreview: '- mode: assist\n+ mode: observe',
    replayReport,
    expiresAt: 1730000900000,
  },
};
const encodedExperienceId = 'exp%2Fa%20%3F%23';
const encodedProposalId = 'prop%2Fa%20%3F%23';
const episodesQuery: DaemonInboxEpisodesQuery = {
  workspaceId: 'w1',
  eventKind: 'pr_attention',
  cursor: 'c+&=/#',
  limit: 25,
};
const backfillReq: DaemonInboxBackfillRequest = {
  workspaceIds: ['w1'],
  sinceDays: 30,
  maxSessions: 50,
};
const experienceQuery: DaemonInboxExperienceQuery = {
  workspaceId: 'w1',
  status: 'active',
};
const upsertExperienceReq: DaemonInboxExperienceUpsertRequest = {
  workspaceId: 'w1',
  eventKinds: ['pr_attention'],
  prSignals: ['failingCi'],
  title: experience.title,
  guidance: experience.guidance,
  evidenceEpisodeIds: ['ep-1'],
  status: 'active',
};
const proposalsQuery: DaemonInboxProposalsQuery = {
  workspaceId: 'w1',
  status: 'pending',
};
const mineReq: DaemonInboxMineProposalsRequest = { workspaceIds: ['w1'] };
const decideReq: DaemonInboxProposalDecideRequest = {
  settingsRevision: 4,
  choice: 'accept',
  expectedReplayId: replayReport.id,
  editedPolicy: { ...policy, mode: 'observe' },
};
const rollbackReq: DaemonInboxProposalRollbackRequest = {
  settingsRevision: 5,
};
const replayReq: DaemonInboxReplayRequest = {
  settings,
  workspaceIds: ['w1'],
  sinceDays: 30,
};
const manageReq: DaemonInboxManageRequest = {
  message: 'Why did p1 fire?',
  conversationId: 'conv-1',
  workspaceId: 'w1',
};
const applyReq: DaemonInboxManageApplyRequest = {
  proposalId: 'mprop-1',
  settingsRevision: 4,
};
type LearningCall = (
  learning: DaemonInboxLearningClient,
  signal: AbortSignal,
) => Promise<unknown>;
const routes: Array<{
  name: string;
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  call: LearningCall;
  response: unknown;
  invalid: unknown[];
}> = [
  {
    name: 'listInboxEpisodes',
    method: 'GET',
    path: '/learning/episodes',
    query: {
      workspaceId: 'w1',
      eventKind: 'pr_attention',
      cursor: 'c+&=/#',
      limit: '25',
    },
    call: (l, s) => l.listInboxEpisodes(episodesQuery, s),
    response: { items: [episode], nextCursor: 'next-1' },
    invalid: [
      { items: [{ ...episode, source: 'import' }] },
      { items: [{ ...episode, id: 'bad\nid' }] },
      { items: [{ ...episode, extra: true }] },
      { items: [episode], nextCursor: '' },
    ],
  },
  {
    name: 'backfillInboxEpisodes',
    method: 'POST',
    path: '/learning/backfill',
    body: backfillReq,
    call: (l, s) => l.backfillInboxEpisodes(backfillReq, s),
    response: { scannedSessions: 12, addedEpisodes: 4, skippedDuplicates: 8 },
    invalid: [
      { scannedSessions: -1, addedEpisodes: 0, skippedDuplicates: 0 },
      { scannedSessions: 1, addedEpisodes: 1.5, skippedDuplicates: 0 },
    ],
  },
  {
    name: 'clearInboxEpisodes',
    method: 'DELETE',
    path: '/learning/episodes',
    query: { workspaceId: 'w1' },
    call: (l, s) => l.clearInboxEpisodes({ workspaceId: 'w1' }, s),
    response: { deletedCount: 5 },
    invalid: [{ deletedCount: -1 }, { deletedCount: '5' }],
  },
  {
    name: 'listInboxExperience',
    method: 'GET',
    path: '/learning/experience',
    query: { workspaceId: 'w1', status: 'active' },
    call: (l, s) => l.listInboxExperience(experienceQuery, s),
    response: { items: [experience] },
    invalid: [
      { items: [{ ...experience, status: 'archived' }] },
      { items: [{ ...experience, eventKinds: [] }] },
    ],
  },
  {
    name: 'upsertInboxExperience',
    method: 'POST',
    path: '/learning/experience',
    body: upsertExperienceReq,
    call: (l, s) => l.upsertInboxExperience(upsertExperienceReq, s),
    response: experience,
    invalid: [
      { ...experience, title: '' },
      { ...experience, unknownField: 1 },
    ],
  },
  {
    name: 'deleteInboxExperience',
    method: 'DELETE',
    path: `/learning/experience/${encodedExperienceId}`,
    call: (l, s) => l.deleteInboxExperience(experience.id, s),
    response: { deleted: true },
    invalid: [{ deleted: false }, {}],
  },
  {
    name: 'listInboxProposals',
    method: 'GET',
    path: '/learning/proposals',
    query: { workspaceId: 'w1', status: 'pending' },
    call: (l, s) => l.listInboxProposals(proposalsQuery, s),
    response: { items: [proposal] },
    invalid: [
      { items: [{ ...proposal, agreementRate: 1.5 }] },
      { items: [{ ...proposal, kind: 'grant_admin' }] },
      {
        items: [
          {
            ...proposal,
            replaySummary: {
              ...proposal.replaySummary,
              falsePositiveCount: -1,
            },
          },
        ],
      },
    ],
  },
  {
    name: 'mineInboxProposals',
    method: 'POST',
    path: '/learning/proposals/mine',
    body: mineReq,
    call: (l, s) => l.mineInboxProposals(mineReq, s),
    response: { created: [proposal], skippedExisting: 2 },
    invalid: [
      { created: [proposal], skippedExisting: -1 },
      { created: [{ ...proposal, supportCount: -1 }], skippedExisting: 0 },
    ],
  },
  {
    name: 'decideInboxProposal',
    method: 'POST',
    path: `/learning/proposals/${encodedProposalId}/decide`,
    body: decideReq,
    call: (l, s) => l.decideInboxProposal(proposal.id, decideReq, s),
    response: {
      proposal: { ...proposal, status: 'accepted' },
      settingsView,
    },
    invalid: [
      { proposal: { ...proposal, id: 'wrong-id', status: 'accepted' } },
      {
        proposal: { ...proposal, status: 'accepted' },
        settingsView: { ...settingsView, revision: -1 },
      },
      {
        proposal: { ...proposal, status: 'accepted' },
        settingsView: stalePoolSettingsView,
      },
    ],
  },
  {
    name: 'rollbackInboxProposal',
    method: 'POST',
    path: `/learning/proposals/${encodedProposalId}/rollback`,
    body: rollbackReq,
    call: (l, s) => l.rollbackInboxProposal(proposal.id, rollbackReq, s),
    response: {
      proposal: { ...proposal, status: 'rolled_back' },
      settingsView,
    },
    invalid: [
      { proposal: { ...proposal, status: 'rolled_back' } },
      {
        proposal: { ...proposal, id: 'other-id', status: 'rolled_back' },
        settingsView,
      },
      {
        proposal: { ...proposal, status: 'rolled_back' },
        settingsView: stalePoolSettingsView,
      },
    ],
  },
  {
    name: 'replayInboxPolicy',
    method: 'POST',
    path: '/learning/replay',
    body: replayReq,
    call: (l, s) => l.replayInboxPolicy(replayReq, s),
    response: replayReport,
    invalid: [
      { ...replayReport, agreementRate: -0.1 },
      {
        ...replayReport,
        samples: Array.from({ length: 51 }, () => replaySample),
      },
      { ...replayReport, samples: [{ ...replaySample, verdict: 'invalid' }] },
      {
        ...replayReport,
        modeShiftCounts: { ...replayReport.modeShiftCounts, toOff: -1 },
      },
      {
        ...replayReport,
        modeShiftCounts: {
          toObserve: 0,
          toAssist: 3,
          toAutomatic: 0,
          unchanged: 7,
        },
      },
    ],
  },
  {
    name: 'askInboxAgentManager (answer)',
    method: 'POST',
    path: '/manage',
    body: manageReq,
    call: (l, s) => l.askInboxAgentManager(manageReq, s),
    response: manageAnswer,
    invalid: [
      { kind: 'answer', answer: 'hi' },
      { kind: 'unknown', answer: 'hi' },
    ],
  },
  {
    name: 'askInboxAgentManager (proposal)',
    method: 'POST',
    path: '/manage',
    body: manageReq,
    call: (l, s) => l.askInboxAgentManager(manageReq, s),
    response: manageProposalReply,
    invalid: [
      {
        kind: 'proposal',
        proposal: {
          ...manageProposalReply.proposal,
          operation: 'merge_pr',
        },
      },
    ],
  },
  {
    name: 'applyInboxAgentProposal',
    method: 'POST',
    path: '/manage/apply',
    body: applyReq,
    call: (l, s) => l.applyInboxAgentProposal(applyReq, s),
    response: { applied: true, settingsView, proposal },
    invalid: [
      { applied: false },
      { applied: true, extra: 1 },
      { applied: true, settingsView: stalePoolSettingsView, proposal },
    ],
  },
];
describe('DaemonClient inbox learning & management (Phase 2)', () => {
  it.each(routes)(
    '$name ($method $path) sends the request, honors AbortSignal, and strictly validates responses',
    async ({ method, path, query, body, call, response, invalid }) => {
      const ctrl = new AbortController();
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json(response));
      const client = new DaemonClient({ baseUrl, token: 'secret', fetch });
      const learning = createInboxLearningClient(client);
      try {
        expect(learning).toBe(client.inboxLearning);
        await expect(call(learning, ctrl.signal)).resolves.toEqual(response);
        const [url, init] = fetch.mock.calls[0]!;
        const parsed = new URL(String(url));
        expect(parsed.origin + parsed.pathname).toBe(
          `${baseUrl}/daemon/inbox/agent${path}`,
        );
        expect(Object.fromEntries(parsed.searchParams)).toEqual(query ?? {});
        expect(new Headers(init?.headers).get('Authorization')).toBe(
          'Bearer secret',
        );
        expect(init?.method ?? 'GET').toBe(method);
        expect(init?.body).toBe(
          body === undefined ? undefined : JSON.stringify(body),
        );
        ctrl.abort();
        expect(init?.signal?.aborted).toBe(true);
        for (const bad of invalid) {
          fetch.mockResolvedValueOnce(Response.json(bad));
          await expect(
            call(learning, new AbortController().signal),
          ).rejects.toThrow();
        }
      } finally {
        client.dispose();
      }
    },
  );
  it('accepts replay reports for automatic and disabled candidates with toOff counted', async () => {
    const automatic: DaemonInboxReplayReport = {
      ...replayReport,
      sampleCount: 1,
      matchedCount: 1,
      eligibleCount: 1,
      agreementRate: 0,
      exactActionMatchCount: 0,
      falsePositiveCount: 1,
      estimatedHumanDelta: 0,
      estimatedCallsSaved: 0,
      modeShiftCounts: {
        toOff: 0,
        toObserve: 0,
        toAssist: 0,
        toAutomatic: 1,
        unchanged: 0,
      },
      samples: [
        {
          ...replaySample,
          eventKind: 'turn_completed',
          prSignals: [],
          baselineMode: 'assist',
          candidateMode: 'automatic',
          baselineAllowed: false,
          candidateAllowed: true,
          humanAction: 'reject',
          verdict: 'false_positive',
        },
      ],
    };
    const disabled: DaemonInboxReplayReport = {
      ...automatic,
      eligibleCount: 0,
      agreementRate: 1,
      falsePositiveCount: 0,
      modeShiftCounts: {
        toOff: 1,
        toObserve: 0,
        toAssist: 0,
        toAutomatic: 0,
        unchanged: 0,
      },
      samples: [
        {
          ...automatic.samples[0]!,
          baselineMode: 'assist',
          candidateMode: 'off',
          baselineAllowed: true,
          candidateAllowed: false,
          humanAction: 'accept',
          verdict: 'unmatched',
        },
      ],
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(automatic))
      .mockResolvedValueOnce(Response.json(disabled));
    const client = new DaemonClient({ baseUrl, fetch });
    try {
      await expect(
        client.inboxLearning.replayInboxPolicy(replayReq),
      ).resolves.toEqual(automatic);
      await expect(
        client.inboxLearning.replayInboxPolicy(replayReq),
      ).resolves.toEqual(disabled);
    } finally {
      client.dispose();
    }
  });
  it('surfaces 409 conflicts without replaying mutations', async () => {
    const cases: LearningCall[] = [
      (l, s) => l.decideInboxProposal(proposal.id, decideReq, s),
      (l, s) => l.rollbackInboxProposal(proposal.id, rollbackReq, s),
      (l, s) => l.applyInboxAgentProposal(applyReq, s),
    ];
    for (const invoke of cases) {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          Response.json({ error: 'stale' }, { status: 409 }),
        );
      const client = new DaemonClient({ baseUrl, fetch });
      try {
        await expect(
          invoke(client.inboxLearning, new AbortController().signal),
        ).rejects.toMatchObject({ status: 409 });
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
      }
    }
  });
  it('omits empty query strings and strips query params from error labels', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ items: [] }))
      .mockResolvedValueOnce(Response.json({ deletedCount: 0 }))
      .mockResolvedValueOnce(Response.json({ items: [] }))
      .mockResolvedValueOnce(Response.json({ items: [] }))
      .mockResolvedValueOnce(Response.json({ error: 'boom' }, { status: 500 }));
    const client = new DaemonClient({ baseUrl, fetch });
    try {
      await client.inboxLearning.listInboxEpisodes();
      expect(String(fetch.mock.calls[0]?.[0])).toBe(
        `${baseUrl}/daemon/inbox/agent/learning/episodes`,
      );
      await client.inboxLearning.clearInboxEpisodes();
      expect(String(fetch.mock.calls[1]?.[0])).toBe(
        `${baseUrl}/daemon/inbox/agent/learning/episodes`,
      );
      await client.inboxLearning.listInboxExperience();
      expect(String(fetch.mock.calls[2]?.[0])).toBe(
        `${baseUrl}/daemon/inbox/agent/learning/experience`,
      );
      await client.inboxLearning.listInboxProposals();
      expect(String(fetch.mock.calls[3]?.[0])).toBe(
        `${baseUrl}/daemon/inbox/agent/learning/proposals`,
      );
      await expect(
        client.inboxLearning.listInboxEpisodes({ cursor: 'secret-cursor' }),
      ).rejects.toThrow(
        /GET \/daemon\/inbox\/agent\/learning\/episodes\b(?!\?)/,
      );
    } finally {
      client.dispose();
    }
  });
  it('rejects invalid path IDs asynchronously without calling fetch', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = new DaemonClient({ baseUrl, fetch });
    try {
      for (const badId of ['', '.', '..', 'bad\x00id']) {
        await expect(
          client.inboxLearning.deleteInboxExperience(badId),
        ).rejects.toThrow('Invalid inbox experience ID');
        await expect(
          client.inboxLearning.decideInboxProposal(badId, decideReq),
        ).rejects.toThrow('Invalid inbox proposal ID');
        await expect(
          client.inboxLearning.rollbackInboxProposal(badId, rollbackReq),
        ).rejects.toThrow('Invalid inbox proposal ID');
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      client.dispose();
    }
  });
  it('validates optional Phase 2 learning settings on getInboxAgentSettings', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(settingsView));
    const client = new DaemonClient({ baseUrl, fetch });
    try {
      await expect(client.getInboxAgentSettings()).resolves.toEqual(
        settingsView,
      );
      const invalidLearnings = [
        { ...learningSettings, maxEpisodes: 0 },
        { ...learningSettings, maxEpisodes: 10001 },
        { ...learningSettings, retentionDays: 0 },
        { ...learningSettings, retentionDays: 366 },
        { ...learningSettings, minPatternSupport: 2 },
        { ...learningSettings, minAgreementRate: 0.49 },
        { ...learningSettings, minAgreementRate: 1.01 },
      ];
      for (const badLearning of invalidLearnings) {
        fetch.mockResolvedValueOnce(
          Response.json({
            ...settingsView,
            settings: { ...settings, learning: badLearning },
          }),
        );
        await expect(client.getInboxAgentSettings()).rejects.toThrow();
      }
    } finally {
      client.dispose();
    }
  });
  it('preserves public TypeScript signatures for all 13 inbox learning methods', () => {
    expectTypeOf<typeof createInboxLearningClient>().toBeFunction();
    expectTypeOf<
      DaemonInboxLearningClient['listInboxEpisodes']
    >().toEqualTypeOf<
      (
        query?: DaemonInboxEpisodesQuery,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxEpisodePage>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['backfillInboxEpisodes']
    >().toEqualTypeOf<
      (
        request: DaemonInboxBackfillRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxBackfillResult>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['clearInboxEpisodes']
    >().toEqualTypeOf<
      (
        request?: DaemonInboxClearEpisodesRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxClearEpisodesResult>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['listInboxExperience']
    >().toEqualTypeOf<
      (
        query?: DaemonInboxExperienceQuery,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxExperienceList>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['upsertInboxExperience']
    >().toEqualTypeOf<
      (
        entry: DaemonInboxExperienceUpsertRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxExperienceEntry>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['deleteInboxExperience']
    >().toEqualTypeOf<
      (
        id: string,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxExperienceDeleteResult>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['listInboxProposals']
    >().toEqualTypeOf<
      (
        query?: DaemonInboxProposalsQuery,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxProposalList>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['mineInboxProposals']
    >().toEqualTypeOf<
      (
        request?: DaemonInboxMineProposalsRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxMineProposalsResult>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['decideInboxProposal']
    >().toEqualTypeOf<
      (
        id: string,
        request: DaemonInboxProposalDecideRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxProposalDecideResult>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['rollbackInboxProposal']
    >().toEqualTypeOf<
      (
        id: string,
        request: DaemonInboxProposalRollbackRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxProposalRollbackResult>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['replayInboxPolicy']
    >().toEqualTypeOf<
      (
        request: DaemonInboxReplayRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxReplayReport>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['askInboxAgentManager']
    >().toEqualTypeOf<
      (
        request: DaemonInboxManageRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxManageResponse>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['applyInboxAgentProposal']
    >().toEqualTypeOf<
      (
        request: DaemonInboxManageApplyRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxManageApplyResult>
    >();
  });
});
