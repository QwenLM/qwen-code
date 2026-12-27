/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  inboxAgentSettingsSchema,
  type InboxAgentPolicy,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InboxAgentSettingsError,
  type InboxAgentSettingsService,
  type SettingsView,
} from './agent-settings.js';
import {
  createInboxEpisodeStore,
  type InboxEpisodeInput,
} from './episode-store.js';
import { createInboxExperienceStore } from './experience-store.js';
import { replayInboxPolicies } from './policy-replay.js';
import {
  assertDraftPolicyNoEscalation,
  createInboxPolicyProposalService,
  resolveInboxProposalsFilePath,
  type InboxProposalRationalePolisher,
} from './policy-proposals.js';
type EpisodeTemplate = Omit<
  InboxEpisodeInput,
  'correlationKey' | 'recordedAt' | 'source'
>;
const dismissTurn: EpisodeTemplate = {
  workspaceId: 'ws-a',
  eventKind: 'turn_completed',
  prSignals: [],
  sessionOwnership: 'developer',
  hadActiveWatch: false,
  proposedAction: 'dismiss_event',
  humanAction: 'accept',
  outcome: 'completed',
  summary: 'Dismiss turn',
};
const rejectCi: EpisodeTemplate = {
  ...dismissTurn,
  eventKind: 'pr_attention',
  prSignals: ['failingCi'],
  proposedAction: 'escalate_human',
  humanAction: 'reject',
  outcome: 'escalated',
};
const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});
function makePolicy(
  overrides: Partial<InboxAgentPolicy> = {},
): InboxAgentPolicy {
  return {
    id: 'p-ci',
    name: 'Escalate PR CI failures',
    enabled: true,
    workspaceIds: ['ws-a'],
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
    instructions: '',
    mode: 'assist',
    allowedActions: ['escalate_human'],
    allowedPlaybooks: [],
    ...overrides,
  };
}
function makeSettings(
  overrides: Partial<InboxAgentSettings> = {},
): InboxAgentSettings {
  return {
    ...DEFAULT_INBOX_AGENT_SETTINGS,
    mode: 'assist',
    modelServiceId: 'model-1',
    workspaceIds: ['ws-a', 'ws-b'],
    policies: [],
    learning: {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      minPatternSupport: 3,
      minAgreementRate: 0.75,
    },
    ...overrides,
  };
}
function expectStatus(run: () => unknown, status: number) {
  expect(run).toThrowError(expect.objectContaining({ status }));
}
function createHarness(options?: {
  initialSettings?: InboxAgentSettings;
  polishRationale?: InboxProposalRationalePolisher;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-proposals-review-'));
  tempDirs.push(dir);
  const state = {
    nowMs: Date.parse('2026-12-22T12:00:00.000Z'),
    revision: 10,
    settings: structuredClone(options?.initialSettings ?? makeSettings()),
    visible: new Set(['ws-a', 'ws-b']),
  };
  const isVisible = (ws: string) => state.visible.has(ws);
  const episodeStore = createInboxEpisodeStore({
    file: join(dir, 'agent.episodes.json'),
    visible: isVisible,
    learning: () => state.settings.learning!,
    now: () => state.nowMs,
  });
  const experienceStore = createInboxExperienceStore({
    file: join(dir, 'agent.experience.json'),
    isWorkspaceAuthorized: isVisible,
    now: () => state.nowMs,
  });
  const settingsService: Pick<InboxAgentSettingsService, 'current' | 'update'> =
    {
      current(): SettingsView {
        if (state.settings.workspaceIds.some((ws) => !state.visible.has(ws))) {
          throw new InboxAgentSettingsError(403, 'Workspace not authorized');
        }
        return structuredClone({
          revision: state.revision,
          settings: state.settings,
          workspaceIds: [...state.visible],
          modelServiceIds: ['model-1'],
        });
      },
      update(input: unknown): SettingsView {
        const req = input as { revision: number; settings: InboxAgentSettings };
        const parsed = inboxAgentSettingsSchema.safeParse(req.settings);
        if (!parsed.success) {
          throw new InboxAgentSettingsError(400, 'Invalid settings');
        }
        if (req.revision !== state.revision) {
          throw new InboxAgentSettingsError(
            409,
            'Inbox Agent settings changed',
          );
        }
        state.settings = structuredClone(parsed.data);
        state.revision++;
        return structuredClone({
          revision: state.revision,
          settings: state.settings,
          workspaceIds: [...state.visible],
          modelServiceIds: ['model-1'],
        });
      },
    };
  const file = resolveInboxProposalsFilePath(join(dir, 'agent.audit.json'));
  const rawService = createInboxPolicyProposalService({
    file,
    isWorkspaceVisible: isVisible,
    episodeStore,
    settingsService,
    experienceStore,
    polishRationale: options?.polishRationale,
    now: () => state.nowMs,
  });
  const service: typeof rawService = {
    ...rawService,
    decide(id, request) {
      const raw = request as {
        choice?: unknown;
        editedPolicy?: InboxAgentPolicy;
        expectedReplayId?: string;
      } | null;
      if (raw?.choice !== 'accept' || raw.expectedReplayId !== undefined)
        return rawService.decide(id, request);
      const existing = rawService.get(id);
      const candidate = raw.editedPolicy ?? existing.draftPolicy!;
      const policies =
        existing.kind === 'create_policy'
          ? [...state.settings.policies, candidate]
          : state.settings.policies.map((p) =>
              p.id === existing.targetPolicyId ? candidate : p,
            );
      const reportId = raw.editedPolicy
        ? replayInboxPolicies({
            baselineSettings: state.settings,
            candidateSettings: { ...state.settings, policies },
            episodes: episodeStore.list({
              workspaceId: existing.workspaceId,
              limit: 100,
            }).items,
            authorizedWorkspaceIds: [existing.workspaceId],
            workspaceIds: [existing.workspaceId],
            now: state.nowMs,
          }).id
        : existing.replaySummary.id!;
      return rawService.decide(id, { ...raw!, expectedReplayId: reportId });
    },
  };
  function addEpisodes(
    count: number,
    template: EpisodeTemplate,
    startOffsetMs = 1_000,
  ) {
    for (let i = 0; i < count; i++) {
      episodeStore.append({
        source: 'live',
        correlationKey: `r-${template.workspaceId}-${template.eventKind}-${startOffsetMs}-${i}`,
        recordedAt: state.nowMs - 60_000 + startOffsetMs + i * 1_000,
        ...template,
      });
    }
  }
  return {
    dir,
    file,
    state,
    episodeStore,
    experienceStore,
    settingsService,
    service,
    addEpisodes,
  };
}
function harnessWith(
  policies: InboxAgentPolicy[],
  overrides?: Partial<InboxAgentSettings>,
) {
  return createHarness({
    initialSettings: makeSettings({ ...overrides, policies }),
  });
}

describe('Proposal review findings: batch planning, windows, usability, and experience races', () => {
  it('drops a batch update whose newly added action is blocked by a later tighten', async () => {
    const session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
    };
    const a = makePolicy({
      id: 'a',
      prSignals: ['failingCi'],
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const b = makePolicy({
      id: 'b',
      prSignals: ['unresolvedThreads'],
      allowedActions: ['create_session', 'defer'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([a, b], { session });
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
      },
      10_000,
    );
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['unresolvedThreads'],
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['b'],
      },
      1_000,
    );
    const mined = await h.service.mine();
    expect(mined.created).toHaveLength(1);
    expect(mined.created[0]!.kind).toBe('tighten_policy');
    expect(mined.created[0]!.targetPolicyId).toBe('b');
    expect(mined.created[0]!.draftPolicy?.allowedActions).toEqual(['defer']);
    const control = harnessWith([a, b], { session });
    control.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['unresolvedThreads'],
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['b'],
      },
      1_000,
    );
    const firstB = (await control.service.mine()).created;
    expect(firstB).toHaveLength(1);
    expect(firstB[0]!.draftPolicy?.allowedActions).toEqual(['defer']);
    control.addEpisodes(
      3,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
      },
      10_000,
    );
    const afterA = await control.service.mine();
    expect(afterA.created).toHaveLength(0);
    expect(afterA.skippedExisting).toBe(1);
  });
  it('stays idempotent after reload when a create draft was filtered out of batch planning', async () => {
    const session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
    };
    const p = makePolicy({
      id: 'p-r',
      prSignals: ['unresolvedThreads'],
      allowedActions: ['create_session', 'defer'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p], { session });
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
      },
      1_000,
    );
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['unresolvedThreads'],
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['p-r'],
      },
      10_000,
    );
    const first = await h.service.mine();
    expect(first.created).toHaveLength(1);
    expect(first.created[0]!.kind).toBe('tighten_policy');
    expect(first.created[0]!.draftPolicy?.allowedActions).toEqual(['defer']);
    expect(first.created[0]!.draftPolicy?.mode).toBe('assist');
    const reloaded = createInboxPolicyProposalService({
      file: h.file,
      isWorkspaceVisible: (ws) => h.state.visible.has(ws),
      episodeStore: h.episodeStore,
      settingsService: h.settingsService,
      experienceStore: h.experienceStore,
      now: () => h.state.nowMs,
    });
    const second = await reloaded.mine();
    expect(second.created).toHaveLength(0);
    expect(second.skippedExisting).toBe(1);
    const pending = reloaded.list({
      workspaceId: 'ws-a',
      status: 'pending',
    }).items;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.draftPolicy?.allowedActions).toEqual(['defer']);
  });
  it('evaluates narrowing cutoffs independently per dominant action window', async () => {
    const p = makePolicy({
      id: 'p',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event', 'escalate_human'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p]);
    h.addEpisodes(
      10,
      {
        ...dismissTurn,
        proposedAction: 'dismiss_event',
        humanAction: 'accept',
        policyIds: ['p'],
      },
      1_000,
    );
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        proposedAction: 'dismiss_event',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['p'],
      },
      20_000,
    );
    const [tighten] = (await h.service.mine()).created;
    expect(tighten!.kind).toBe('tighten_policy');
    expect(tighten!.draftPolicy?.allowedActions).toEqual(['escalate_human']);
    h.service.decide(tighten!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    h.state.nowMs += 60_000;
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        proposedAction: 'defer',
        humanAction: 'defer',
        outcome: 'completed',
      },
      1_000,
    );
    const result = await h.service.mine();
    expect(result.created).toHaveLength(0);
  });
  it('rejects tighten drafts that leave only complete_case or resume_session', async () => {
    for (const remaining of ['complete_case', 'resume_session'] as const) {
      const p = makePolicy({
        id: 'p',
        prSignals: ['failingCi'],
        allowedActions: ['create_session', remaining],
        allowedPlaybooks: [],
      });
      const h = harnessWith([p], {
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
          strategy: 'new_per_case',
        },
      });
      h.addEpisodes(2, {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'developer',
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['p'],
      });
      expect(() =>
        assertDraftPolicyNoEscalation({
          kind: 'tighten_policy',
          workspaceId: 'ws-a',
          draftPolicy: { ...p, allowedActions: [remaining] },
          currentSettings: h.state.settings,
          isWorkspaceVisible: () => true,
          targetPolicy: p,
        }),
      ).toThrowError(expect.objectContaining({ status: 403 }));
      const [proposal] = (await h.service.mine()).created;
      expect(proposal!.kind).toBe('tighten_policy');
      expect(proposal!.draftPolicy?.allowedActions).toContain('create_session');
      expect(proposal!.draftPolicy?.allowedActions).toContain(remaining);
      expect(proposal!.draftPolicy?.mode).toBe('observe');
      expectStatus(
        () =>
          h.service.decide(proposal!.id, {
            choice: 'accept',
            settingsRevision: h.state.revision,
            editedPolicy: {
              ...proposal!.draftPolicy!,
              allowedActions: [remaining],
              allowedPlaybooks: [],
            },
          }),
        403,
      );
      expect(h.service.get(proposal!.id).status).toBe('pending');
    }
  });
  it('checks mixed behind signals and archive ownership when tightening', async () => {
    const p = makePolicy({
      id: 'p',
      prSignals: ['failingCi'],
      allowedActions: ['create_session', 'defer'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
      },
    });
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['p'],
      },
      1_000,
    );
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi', 'behind'],
        sessionOwnership: 'none',
        proposedAction: 'defer',
        humanAction: 'defer',
      },
      5_000,
    );
    const [mixedProposal] = (await h.service.mine()).created;
    expect(mixedProposal!.kind).toBe('tighten_policy');
    expectStatus(
      () =>
        h.service.decide(mixedProposal!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
          editedPolicy: {
            ...mixedProposal!.draftPolicy!,
            allowedActions: ['create_session'],
            allowedPlaybooks: [],
          },
        }),
      403,
    );
    expect(h.service.get(mixedProposal!.id).status).toBe('pending');
    for (const ownership of ['developer', 'agent_private'] as const) {
      const archivePolicy = makePolicy({
        id: 'p-arch',
        eventKinds: ['turn_completed'],
        prSignals: undefined,
        allowedActions: ['dismiss_event', 'archive_session'],
        allowedPlaybooks: [],
      });
      const ha = harnessWith([archivePolicy], {
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          archive: 'on_completion',
        },
      });
      ha.addEpisodes(2, {
        ...dismissTurn,
        sessionOwnership: ownership,
        proposedAction: 'dismiss_event',
        humanAction: 'reject',
        policyIds: ['p-arch'],
      });
      const [archiveProposal] = (await ha.service.mine()).created;
      expect(archiveProposal!.kind).toBe('tighten_policy');
      if (ownership === 'developer') {
        expect(archiveProposal!.draftPolicy?.mode).toBe('observe');
        expect(archiveProposal!.draftPolicy?.allowedActions).toContain(
          'dismiss_event',
        );
        expectStatus(
          () =>
            ha.service.decide(archiveProposal!.id, {
              choice: 'accept',
              settingsRevision: ha.state.revision,
              editedPolicy: {
                ...archiveProposal!.draftPolicy!,
                allowedActions: ['archive_session'],
                allowedPlaybooks: [],
              },
            }),
          403,
        );
        expect(ha.service.get(archiveProposal!.id).status).toBe('pending');
      } else {
        expect(archiveProposal!.draftPolicy?.allowedActions).toEqual([
          'archive_session',
        ]);
      }
    }
  });
  it('rejects edited create and update drafts whose only action cannot apply to PR events', async () => {
    const h = createHarness();
    h.addEpisodes(3, { ...rejectCi, humanAction: 'accept' });
    const [createProp] = (await h.service.mine()).created;
    expect(createProp!.kind).toBe('create_policy');
    expectStatus(
      () =>
        h.service.decide(createProp!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
          editedPolicy: {
            ...createProp!.draftPolicy!,
            allowedActions: ['dismiss_event'],
            allowedPlaybooks: [],
          },
        }),
      403,
    );
    expect(h.service.get(createProp!.id).status).toBe('pending');
    const deferPolicy = makePolicy({
      id: 'p-defer',
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const hu = harnessWith([deferPolicy]);
    hu.addEpisodes(3, { ...rejectCi, humanAction: 'accept' });
    const [updateProp] = (await hu.service.mine()).created;
    expect(updateProp!.kind).toBe('update_policy');
    expect(updateProp!.draftPolicy?.allowedActions).toEqual(
      expect.arrayContaining(['defer', 'escalate_human']),
    );
    expectStatus(
      () =>
        hu.service.decide(updateProp!.id, {
          choice: 'accept',
          settingsRevision: hu.state.revision,
          editedPolicy: {
            ...updateProp!.draftPolicy!,
            allowedActions: ['dismiss_event'],
            allowedPlaybooks: [],
          },
        }),
      403,
    );
    expect(hu.service.get(updateProp!.id).status).toBe('pending');
  });
  it('replaces a stale experience proposal using only live evidence when cleared ids remain', async () => {
    const h = createHarness();
    h.addEpisodes(2, rejectCi);
    const [first] = (await h.service.mine()).created;
    expect(first!.kind).toBe('experience_candidate');
    h.service.decide(first!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    const [entry] = h.experienceStore.listForWorkspace('ws-a');
    expect(entry).toBeDefined();
    expect(h.episodeStore.clear('ws-a').deletedCount).toBe(2);
    h.addEpisodes(3, rejectCi, 10_000);
    const [stale] = (await h.service.mine()).created;
    expect(stale!.kind).toBe('experience_candidate');
    const extra = h.episodeStore.append({
      ...rejectCi,
      source: 'live',
      correlationKey: 'extra-4',
      recordedAt: h.state.nowMs + 5_000,
    });
    h.experienceStore.upsert({
      id: entry!.id,
      workspaceId: entry!.workspaceId,
      eventKinds: entry!.eventKinds,
      ...(entry!.prSignals ? { prSignals: entry!.prSignals } : {}),
      title: entry!.title,
      guidance: entry!.guidance,
      evidenceEpisodeIds: [...entry!.evidenceEpisodeIds, extra.episode!.id],
      status: entry!.status,
    });
    expectStatus(
      () =>
        h.service.decide(stale!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
        }),
      409,
    );
    h.addEpisodes(1, rejectCi, 20_000);
    const result = await h.service.mine();
    expect(result.created).toHaveLength(1);
    expect(result.created[0]!.kind).toBe('experience_candidate');
    expect(h.service.get(stale!.id).status).toBe('superseded');
    expect(result.created[0]!.draftExperience?.evidenceEpisodeIds).toEqual(
      expect.arrayContaining([extra.episode!.id]),
    );
    const accepted = h.service.decide(result.created[0]!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    expect(accepted.proposal.status).toBe('accepted');
  });
  it('supersedes an obsolete experience proposal when the live entry already covers latest evidence', async () => {
    const h = createHarness();
    h.addEpisodes(4, rejectCi);
    const [old] = (await h.service.mine()).created;
    expect(old!.kind).toBe('experience_candidate');
    expect(old!.draftExperience?.evidenceEpisodeIds).toHaveLength(4);
    h.addEpisodes(1, rejectCi, 10_000);
    const allIds = h.episodeStore
      .list({ workspaceId: 'ws-a', limit: 100 })
      .items.map((episode) => episode.id)
      .sort();
    const de = old!.draftExperience!;
    h.experienceStore.upsert({
      workspaceId: 'ws-a',
      eventKinds: de.eventKinds,
      ...(de.prSignals ? { prSignals: de.prSignals } : {}),
      title: de.title,
      guidance: de.guidance,
      evidenceEpisodeIds: allIds,
      status: 'active',
    });
    expectStatus(
      () =>
        h.service.decide(old!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
        }),
      409,
    );
    const first = await h.service.mine();
    expect(first.created).toHaveLength(0);
    expect(first.skippedExisting).toBe(1);
    expect(h.service.get(old!.id).status).toBe('superseded');
    const second = await h.service.mine();
    expect(second.created).toHaveLength(0);
    expect(second.skippedExisting).toBe(1);
    expect(h.service.get(old!.id).status).toBe('superseded');
  });
  it('preserves planner-supported non-PR runtime playbooks and rejects non-planner archive event kinds', async () => {
    const settings = makeSettings({
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        archive: 'on_completion',
      },
    });
    const cases = [
      {
        eventKind: 'turn_errored',
        action: 'dispatch_playbook',
        playbooks: ['retry_transient_error'],
      },
      {
        eventKind: 'sub_session_failed',
        action: 'dispatch_playbook',
        playbooks: ['retry_transient_error'],
      },
      {
        eventKind: 'sub_session_completed',
        action: 'dispatch_playbook',
        playbooks: ['summarize_sub_session'],
      },
    ] as const;
    for (const item of cases) {
      const target = makePolicy({
        id: 'p',
        eventKinds: [item.eventKind],
        prSignals: undefined,
        allowedActions: ['defer', item.action],
        allowedPlaybooks: [...item.playbooks],
      });
      expect(() =>
        assertDraftPolicyNoEscalation({
          kind: 'tighten_policy',
          workspaceId: 'ws-a',
          draftPolicy: { ...target, allowedActions: [item.action] },
          currentSettings: { ...settings, policies: [target] },
          isWorkspaceVisible: () => true,
          targetPolicy: target,
        }),
      ).not.toThrow();
    }
    const invalidArchive = makePolicy({
      id: 'p-arch-invalid',
      eventKinds: ['turn_errored'],
      prSignals: undefined,
      allowedActions: ['archive_session', 'defer'],
      allowedPlaybooks: [],
    });
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'tighten_policy',
        workspaceId: 'ws-a',
        draftPolicy: { ...invalidArchive, allowedActions: ['archive_session'] },
        currentSettings: { ...settings, policies: [invalidArchive] },
        isWorkspaceVisible: () => true,
        targetPolicy: invalidArchive,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    const postMergePolicy = makePolicy({
      id: 'p-post-merge',
      eventKinds: ['pr_merged_cleanup'],
      prSignals: undefined,
      allowedActions: ['archive_session', 'dispatch_playbook'],
      allowedPlaybooks: ['post_merge_worktree_cleanup'],
    });
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'tighten_policy',
        workspaceId: 'ws-a',
        draftPolicy: {
          ...postMergePolicy,
          allowedActions: ['dispatch_playbook'],
        },
        currentSettings: { ...settings, policies: [postMergePolicy] },
        isWorkspaceVisible: () => true,
        targetPolicy: postMergePolicy,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    const p = makePolicy({
      id: 'p-sum',
      eventKinds: ['sub_session_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event', 'dispatch_playbook'],
      allowedPlaybooks: ['summarize_sub_session'],
    });
    const h = harnessWith([p], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        archive: 'on_completion',
      },
    });
    h.addEpisodes(2, {
      ...dismissTurn,
      eventKind: 'sub_session_completed',
      proposedAction: 'dismiss_event',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p-sum'],
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    expect(proposal!.draftPolicy?.allowedActions).toEqual([
      'dispatch_playbook',
    ]);
    expect(proposal!.draftPolicy?.allowedPlaybooks).toEqual([
      'summarize_sub_session',
    ]);
    expect(proposal!.draftPolicy?.mode).toBe('assist');
  });
  it('accepts edited tightens retaining non-PR runtime playbooks', async () => {
    const p = makePolicy({
      id: 'p-retry',
      eventKinds: ['turn_errored'],
      prSignals: undefined,
      allowedActions: ['defer', 'dispatch_playbook'],
      allowedPlaybooks: ['retry_transient_error'],
    });
    const h = harnessWith([p]);
    h.addEpisodes(2, {
      ...dismissTurn,
      eventKind: 'turn_errored',
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'retry_transient_error',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p-retry'],
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    const accepted = h.service.decide(proposal!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
      editedPolicy: {
        ...proposal!.draftPolicy!,
        allowedActions: ['dispatch_playbook'],
        allowedPlaybooks: ['retry_transient_error'],
        mode: 'assist',
      },
    });
    expect(accepted.proposal.status).toBe('accepted');
    expect(accepted.settingsView?.settings.policies[0]?.allowedActions).toEqual(
      ['dispatch_playbook'],
    );
  });
  it('does not turn a pending tighten into a conflicting same-target extension', async () => {
    const session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
    };
    const a = makePolicy({
      id: 'a',
      prSignals: ['conflict'],
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    const b = makePolicy({
      id: 'b',
      prSignals: ['unresolvedThreads'],
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([a, b], { session });
    h.addEpisodes(
      3,
      {
        ...rejectCi,
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      1_000,
    );
    h.addEpisodes(
      2,
      {
        ...rejectCi,
        prSignals: ['unresolvedThreads'],
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['b'],
      },
      10_000,
    );
    const first = await h.service.mine();
    expect(first.created).toHaveLength(1);
    expect(first.created[0]!.kind).toBe('tighten_policy');
    expect(first.created[0]!.draftPolicy?.mode).toBe('observe');
    const reloaded = createInboxPolicyProposalService({
      file: h.file,
      isWorkspaceVisible: (ws) => h.state.visible.has(ws),
      episodeStore: h.episodeStore,
      settingsService: h.settingsService,
      experienceStore: h.experienceStore,
      now: () => h.state.nowMs,
    });
    const second = await reloaded.mine();
    expect(second.created).toHaveLength(0);
    const pending = reloaded.list({
      workspaceId: 'ws-a',
      status: 'pending',
    }).items;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.draftPolicy?.mode).toBe('observe');
    const withoutA = harnessWith([b], { session });
    withoutA.addEpisodes(
      3,
      {
        ...rejectCi,
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      1_000,
    );
    withoutA.addEpisodes(
      2,
      {
        ...rejectCi,
        prSignals: ['unresolvedThreads'],
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['b'],
      },
      10_000,
    );
    const only = await withoutA.service.mine();
    expect(only.created).toHaveLength(1);
    expect(only.created[0]!.kind).toBe('tighten_policy');
    expect(only.created[0]!.draftPolicy?.mode).toBe('observe');
  });
  it.each(['accept', 'reject'] as const)(
    'replans the vote and replay when users %s during polishing',
    async (humanAction) => {
      let added = false;
      const h = createHarness({
        polishRationale: async (input) => {
          if (!added) {
            added = true;
            h.addEpisodes(
              3,
              {
                ...dismissTurn,
                humanAction,
                outcome: humanAction === 'reject' ? 'escalated' : 'completed',
              },
              10_000,
            );
          }
          return input.deterministicRationale;
        },
      });
      h.addEpisodes(3, dismissTurn);
      const result = await h.service.mine();
      const rejected = humanAction === 'reject';
      expect(result.created).toMatchObject([
        {
          kind: rejected ? 'experience_candidate' : 'create_policy',
          agreementRate: rejected ? 0.5 : 1,
          supportCount: rejected ? 3 : 6,
          replaySummary: { sampleCount: 6 },
        },
      ]);
      expect((await h.service.mine()).created).toEqual([]);
      expect(h.service.list({ status: 'pending' }).items).toEqual(
        result.created,
      );
    },
  );
  it('replaces a pending experience when its evidence is cleared and replaced during polishing', async () => {
    let replace = false;
    const h = createHarness({
      polishRationale: async (input) => {
        if (replace) {
          replace = false;
          h.episodeStore.clear('ws-a');
          h.addEpisodes(2, rejectCi, 10_000);
        }
        return input.deterministicRationale;
      },
    });
    h.addEpisodes(2, rejectCi);
    const [old] = (await h.service.mine()).created;
    expect(old!.kind).toBe('experience_candidate');
    replace = true;
    const result = await h.service.mine();
    expect(h.service.get(old!.id).status).toBe('superseded');
    expect(result.created).toHaveLength(1);
    const ids = h.episodeStore
      .list({ workspaceId: 'ws-a' })
      .items.map((ep) => ep.id);
    expect(result.created[0]!.kind).toBe('experience_candidate');
    expect(result.created[0]!.evidenceEpisodeIds.slice().sort()).toEqual(
      ids.sort(),
    );
    expect((await h.service.mine()).created).toEqual([]);
  });
  it('stops without writing a stale proposal when every polish sees new samples', async () => {
    let calls = 0;
    const h = createHarness({
      polishRationale: async (input) => {
        h.addEpisodes(1, dismissTurn, ++calls * 10_000);
        return input.deterministicRationale;
      },
    });
    h.addEpisodes(3, dismissTurn);
    expect((await h.service.mine()).created).toEqual([]);
    expect(calls).toBe(3);
    expect(h.service.list({ status: 'pending' }).items).toEqual([]);
  });
  it('replans after polishing when another mine adds a pending proposal', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let polishCalls = 0;
    const h = createHarness({
      initialSettings: makeSettings({
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
        },
      }),
      polishRationale: async () => {
        polishCalls++;
        if (polishCalls === 1) await gate;
        return 'polished';
      },
    });
    h.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'none',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const firstMine = h.service.mine();
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.addEpisodes(
      3,
      {
        ...rejectCi,
        prSignals: ['conflict'],
        proposedAction: 'defer',
        humanAction: 'accept',
        outcome: 'completed',
      },
      10_000,
    );
    const second = await h.service.mine();
    expect(second.created).toHaveLength(1);
    expect(second.created[0]!.draftPolicy?.allowedActions).toEqual(['defer']);
    release();
    const first = await firstMine;
    expect(first.created).toHaveLength(0);
    const pending = h.service.list({
      workspaceId: 'ws-a',
      status: 'pending',
    }).items;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.draftPolicy?.allowedActions).toEqual(['defer']);
  });
  it('validates current episodes for direct and edited create acceptance alike', async () => {
    const h = createHarness({
      initialSettings: makeSettings({
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
          strategy: 'prefer_existing',
        },
      }),
    });
    h.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'none',
      proposedAction: 'create_session',
      proposedMode: 'assist',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('create_policy');
    const updated = h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        session: {
          ...h.state.settings.session,
          strategy: 'existing_only',
        },
      },
    });
    const accept = {
      choice: 'accept' as const,
      settingsRevision: updated.revision,
    };
    expectStatus(() => h.service.decide(proposal!.id, accept), 403);
    expectStatus(
      () =>
        h.service.decide(proposal!.id, {
          ...accept,
          editedPolicy: structuredClone(proposal!.draftPolicy!),
        }),
      403,
    );
    h.episodeStore.clear('ws-a');
    expectStatus(() => h.service.decide(proposal!.id, accept), 403);
    expect(h.service.get(proposal!.id).status).toBe('pending');
  });
  it('supersedes a tighten invalidated by new episodes and mines a usable downgrade', async () => {
    const p = makePolicy({
      id: 'p',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event', 'archive_session'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        archive: 'on_completion',
      },
    });
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        sessionOwnership: 'agent_private',
        proposedAction: 'dismiss_event',
        humanAction: 'reject',
        outcome: 'completed',
        policyIds: ['p'],
      },
      1_000,
    );
    const [first] = (await h.service.mine()).created;
    expect(first!.kind).toBe('tighten_policy');
    expect(first!.draftPolicy?.allowedActions).toEqual(['archive_session']);
    h.addEpisodes(
      1,
      {
        ...dismissTurn,
        sessionOwnership: 'developer',
        proposedAction: 'dismiss_event',
        humanAction: 'accept',
        outcome: 'completed',
        policyIds: ['p'],
      },
      10_000,
    );
    expectStatus(
      () =>
        h.service.decide(first!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
        }),
      403,
    );
    const reloaded = createInboxPolicyProposalService({
      file: h.file,
      isWorkspaceVisible: (ws) => h.state.visible.has(ws),
      episodeStore: h.episodeStore,
      settingsService: h.settingsService,
      experienceStore: h.experienceStore,
      now: () => h.state.nowMs,
    });
    const mined = await reloaded.mine();
    expect(mined.created).toHaveLength(1);
    expect(mined.created[0]!.kind).toBe('tighten_policy');
    expect(mined.created[0]!.draftPolicy?.mode).toBe('observe');
    expect(mined.created[0]!.draftPolicy?.allowedActions).toEqual([
      'archive_session',
      'dismiss_event',
    ]);
    expect(reloaded.get(first!.id).status).toBe('superseded');
    const pending = reloaded.list({
      workspaceId: 'ws-a',
      status: 'pending',
    }).items;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).toBe(mined.created[0]!.id);
  });
  it('rejects tighten removing the only mixed-signal executable PR playbook', async () => {
    const p = makePolicy({
      id: 'p',
      prSignals: ['failingCi'],
      allowedActions: ['dispatch_playbook'],
      allowedPlaybooks: ['maintain_pr', 'investigate_pr_ci'],
    });
    const h = harnessWith([p]);
    h.addEpisodes(2, {
      ...rejectCi,
      prSignals: ['failingCi', 'conflict'],
      sessionOwnership: 'agent_private',
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'maintain_pr',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p'],
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    expect(proposal!.draftPolicy?.mode).toBe('observe');
    expect(proposal!.draftPolicy?.allowedActions).toEqual([
      'dispatch_playbook',
    ]);
    expect(proposal!.draftPolicy?.allowedPlaybooks).toEqual([
      'investigate_pr_ci',
      'maintain_pr',
    ]);
    const accepted = h.service.decide(proposal!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    expect(accepted.proposal.status).toBe('accepted');
  });
  it('does not tighten archive plus post-merge dispatch down to an unselectable playbook', async () => {
    const p = makePolicy({
      id: 'p',
      eventKinds: ['pr_merged_cleanup'],
      prSignals: undefined,
      allowedActions: ['archive_session', 'dispatch_playbook'],
      allowedPlaybooks: ['post_merge_worktree_cleanup'],
    });
    const h = harnessWith([p], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        archive: 'on_completion',
      },
    });
    h.addEpisodes(2, {
      ...dismissTurn,
      eventKind: 'pr_merged_cleanup',
      sessionOwnership: 'agent_private',
      proposedAction: 'archive_session',
      humanAction: 'reject',
      outcome: 'completed',
      policyIds: ['p'],
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    expect(proposal!.draftPolicy?.mode).toBe('observe');
    expect(proposal!.draftPolicy?.allowedActions).toEqual([
      'archive_session',
      'dispatch_playbook',
    ]);
  });
  it('preserves a snoozed tighten when episode reads fail', async () => {
    const p = makePolicy({
      id: 'p',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event', 'defer'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p]);
    h.addEpisodes(2, {
      ...dismissTurn,
      proposedAction: 'dismiss_event',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p'],
    });
    const [first] = (await h.service.mine()).created;
    expect(first!.kind).toBe('tighten_policy');
    h.service.decide(first!.id, {
      choice: 'snooze',
      settingsRevision: h.state.revision,
      snoozeDays: 7,
    });
    const snoozed = h.service.get(first!.id);
    expect(snoozed.status).toBe('snoozed');
    const snoozeUntil = snoozed.snoozeUntil;
    const spy = vi.spyOn(h.episodeStore, 'list').mockImplementationOnce(() => {
      throw new Error('episode read failed');
    });
    await expect(h.service.mine()).rejects.toMatchObject({ status: 503 });
    spy.mockRestore();
    const after = h.service.get(first!.id);
    expect(after.status).toBe('snoozed');
    expect(after.snoozeUntil).toBe(snoozeUntil);
    const retried = await h.service.mine();
    expect(retried.created).toHaveLength(0);
    expect(h.service.get(first!.id).status).toBe('snoozed');
  });
  it('lets an invalid pending create proposal stop constraining other groups', async () => {
    const h = createHarness({
      initialSettings: makeSettings({
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
          strategy: 'new_per_case',
        },
      }),
    });
    h.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'developer',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const [invalid] = (await h.service.mine()).created;
    expect(invalid!.kind).toBe('create_policy');
    h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        session: {
          ...h.state.settings.session,
          strategy: 'prefer_existing',
        },
      },
    });
    h.addEpisodes(
      3,
      {
        ...rejectCi,
        prSignals: ['conflict'],
        proposedAction: 'defer',
        humanAction: 'accept',
        outcome: 'completed',
      },
      10_000,
    );
    const mined = await h.service.mine();
    expect(mined.created).toHaveLength(1);
    expect(mined.created[0]!.kind).toBe('create_policy');
    expect(mined.created[0]!.draftPolicy?.allowedActions).toEqual(['defer']);
    expect(h.service.get(invalid!.id).status).toBe('superseded');
    const second = await h.service.mine();
    expect(second.created).toHaveLength(0);
  });
  it('supersedes an existing extension proposal when a new tighten targets the same policy', async () => {
    const b = makePolicy({
      id: 'b',
      prSignals: ['unresolvedThreads'],
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([b], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'prefer_existing',
      },
    });
    h.addEpisodes(
      3,
      {
        ...rejectCi,
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      1_000,
    );
    const [ext] = (await h.service.mine()).created;
    expect(ext!.kind).toBe('update_policy');
    expect(ext!.draftPolicy?.prSignals).toEqual([
      'failingCi',
      'unresolvedThreads',
    ]);
    h.addEpisodes(
      2,
      {
        ...rejectCi,
        prSignals: ['unresolvedThreads'],
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['b'],
      },
      10_000,
    );
    const mined = await h.service.mine();
    expect(mined.created).toHaveLength(1);
    if (mined.created[0]!.kind !== 'tighten_policy')
      throw new Error('MINED_DETAIL ' + JSON.stringify(mined.created));
    expect(mined.created[0]!.kind).toBe('tighten_policy');
    expect(mined.created[0]!.draftPolicy?.mode).toBe('observe');
    expect(h.service.get(ext!.id).status).toBe('superseded');
    const pending = h.service.list({
      workspaceId: 'ws-a',
      status: 'pending',
    }).items;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.kind).toBe('tighten_policy');
  });
  it('skips excluded update targets and emits the create fallback in the same mine', async () => {
    const b = makePolicy({
      id: 'b',
      prSignals: ['conflict', 'unresolvedThreads'],
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([b], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'prefer_existing',
      },
    });
    h.addEpisodes(
      3,
      {
        ...rejectCi,
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      1_000,
    );
    h.addEpisodes(
      2,
      {
        ...rejectCi,
        prSignals: ['unresolvedThreads'],
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['b'],
      },
      10_000,
    );
    const first = await h.service.mine();
    expect(first.created.map((proposal) => proposal.kind).sort()).toEqual([
      'create_policy',
      'tighten_policy',
    ]);
    const create = first.created.find(
      (proposal) => proposal.kind === 'create_policy',
    )!;
    expect(create.draftPolicy?.prSignals).toEqual(['failingCi']);
    expect(create.draftPolicy?.allowedActions).toEqual(['create_session']);
    const tighten = first.created.find(
      (proposal) => proposal.kind === 'tighten_policy',
    )!;
    expect(tighten.draftPolicy?.prSignals).toEqual(['conflict']);
    const reloaded = createInboxPolicyProposalService({
      file: h.file,
      isWorkspaceVisible: (ws) => h.state.visible.has(ws),
      episodeStore: h.episodeStore,
      settingsService: h.settingsService,
      experienceStore: h.experienceStore,
      now: () => h.state.nowMs,
    });
    const second = await reloaded.mine();
    expect(second.created).toHaveLength(0);
  });
  it.each(['create', 'update', 'extend'] as const)(
    'does not borrow a defer sample from another ownership group to %s a session policy',
    async (kind) => {
      const policy = makePolicy({
        id: 'p',
        prSignals: [kind === 'extend' ? 'conflict' : 'failingCi'],
        allowedActions: [kind === 'extend' ? 'create_session' : 'defer'],
        allowedPlaybooks: [],
      });
      const h = harnessWith(kind === 'create' ? [] : [policy], {
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
          strategy: 'new_per_case',
        },
      });
      h.addEpisodes(3, {
        ...rejectCi,
        sessionOwnership: 'developer',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      });
      h.addEpisodes(
        1,
        {
          ...rejectCi,
          sessionOwnership: 'none',
          proposedAction: 'defer',
          humanAction: 'defer',
        },
        10_000,
      );
      const [proposal] = (await h.service.mine()).created;
      expect(proposal!.kind).toBe(
        kind === 'create' ? 'create_policy' : 'update_policy',
      );
      expect(proposal!.supportCount).toBe(3);
      h.settingsService.update({
        revision: h.state.revision,
        settings: {
          ...h.state.settings,
          session: { ...h.state.settings.session, strategy: 'prefer_existing' },
        },
      });
      const accept = { choice: 'accept', settingsRevision: h.state.revision };
      expectStatus(() => h.service.decide(proposal!.id, accept), 403);
      expectStatus(
        () =>
          h.service.decide(proposal!.id, {
            ...accept,
            editedPolicy: { ...proposal!.draftPolicy!, name: 'Renamed' },
          }),
        403,
      );
      expect((await h.service.mine()).created).toEqual([]);
      expect(h.service.get(proposal!.id).status).toBe('superseded');
    },
  );
  it('rejects update proposals whose newly added action loses all sample support', async () => {
    const p = makePolicy({
      id: 'p',
      prSignals: ['failingCi'],
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
      },
    });
    h.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'developer',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const [update] = (await h.service.mine()).created;
    expect(update!.kind).toBe('update_policy');
    expect(update!.draftPolicy?.allowedActions).toEqual([
      'create_session',
      'defer',
    ]);
    h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        session: {
          ...h.state.settings.session,
          strategy: 'prefer_existing',
        },
      },
    });
    expectStatus(
      () =>
        h.service.decide(update!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
        }),
      403,
    );
    expectStatus(
      () =>
        h.service.decide(update!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
          editedPolicy: structuredClone(update!.draftPolicy!),
        }),
      403,
    );
    const ref: { harness?: ReturnType<typeof createHarness> } = {};
    const h2 = createHarness({
      initialSettings: makeSettings({
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
          strategy: 'new_per_case',
        },
        policies: [structuredClone(p)],
      }),
      polishRationale: async () => {
        const current = ref.harness!.state.settings;
        if (current.session.strategy !== 'prefer_existing') {
          ref.harness!.settingsService.update({
            revision: ref.harness!.state.revision,
            settings: {
              ...current,
              session: {
                ...current.session,
                strategy: 'prefer_existing',
              },
            },
          });
        }
        return 'polished';
      },
    });
    ref.harness = h2;
    h2.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'developer',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    h2.addEpisodes(
      1,
      {
        ...rejectCi,
        sessionOwnership: 'none',
        proposedAction: 'defer',
        humanAction: 'defer',
      },
      10_000,
    );
    const mined = await h2.service.mine();
    expect(mined.created).toHaveLength(0);
    expect(
      h2.service.list({ workspaceId: 'ws-a', status: 'pending' }).items,
    ).toHaveLength(0);
  });
  it('keeps resume_session usable on cold-session tighten samples', async () => {
    const p = makePolicy({
      id: 'p',
      prSignals: ['failingCi'],
      allowedActions: ['resume_session', 'dispatch_playbook'],
      allowedPlaybooks: ['maintain_pr'],
    });
    const h = harnessWith([p]);
    h.addEpisodes(2, {
      ...rejectCi,
      sessionOwnership: 'developer',
      selectedTargetKind: 'existing_developer',
      proposedAction: 'resume_session',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p'],
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    expect(proposal!.draftPolicy?.mode).toBe('observe');
    expect(proposal!.draftPolicy?.allowedActions).toEqual([
      'dispatch_playbook',
      'resume_session',
    ]);
    expect(proposal!.draftPolicy?.allowedPlaybooks).toEqual(['maintain_pr']);
    expectStatus(
      () =>
        h.service.decide(proposal!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
          editedPolicy: {
            ...proposal!.draftPolicy!,
            mode: 'assist',
            allowedActions: ['dispatch_playbook'],
          },
        }),
      403,
    );
    expect(h.service.get(proposal!.id).status).toBe('pending');
  });
  it('rejects a new policy that would strip defer from behind mixed signals', async () => {
    const b = makePolicy({
      id: 'b',
      prSignals: ['conflict'],
      allowedActions: ['defer', 'create_session'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([b], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'prefer_existing',
      },
    });
    h.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'none',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const mined = await h.service.mine();
    expect(mined.created).toHaveLength(0);
  });
  it('treats resume_session samples without selectedTargetKind as cold-resume evidence', async () => {
    const p = makePolicy({
      id: 'p-r14a',
      prSignals: ['failingCi'],
      allowedActions: ['resume_session', 'dispatch_playbook'],
      allowedPlaybooks: ['maintain_pr'],
    });
    const h = harnessWith([p]);
    h.addEpisodes(2, {
      ...rejectCi,
      sessionOwnership: 'developer',
      proposedAction: 'resume_session',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p-r14a'],
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    expect(proposal!.draftPolicy?.mode).toBe('observe');
    expect(proposal!.draftPolicy?.allowedActions).toContain('resume_session');
  });
  it('does not count active-watch episodes as support for a newly added action', async () => {
    const p = makePolicy({
      id: 'p-r14b',
      prSignals: ['failingCi'],
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
      },
    });
    h.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'developer',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const [update] = (await h.service.mine()).created;
    expect(update!.kind).toBe('update_policy');
    h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        session: {
          ...h.state.settings.session,
          strategy: 'prefer_existing',
        },
      },
    });
    h.addEpisodes(
      1,
      {
        ...rejectCi,
        sessionOwnership: 'none',
        proposedAction: 'defer',
        humanAction: 'defer',
        hadActiveWatch: true,
        outcome: 'completed',
      },
      10_000,
    );
    const accept = {
      choice: 'accept' as const,
      settingsRevision: h.state.revision,
    };
    expectStatus(() => h.service.decide(update!.id, accept), 403);
    expectStatus(
      () =>
        h.service.decide(update!.id, {
          ...accept,
          editedPolicy: structuredClone(update!.draftPolicy!),
        }),
      403,
    );
  });
  it('rejects updates adding create_session under existing_only with cleared history', async () => {
    const p = makePolicy({
      id: 'p-r14c',
      prSignals: ['failingCi'],
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
      },
    });
    h.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'developer',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const [update] = (await h.service.mine()).created;
    expect(update!.kind).toBe('update_policy');
    h.episodeStore.clear('ws-a');
    h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        session: {
          ...h.state.settings.session,
          strategy: 'existing_only',
        },
      },
    });
    const accept = {
      choice: 'accept' as const,
      settingsRevision: h.state.revision,
    };
    expectStatus(() => h.service.decide(update!.id, accept), 403);
    expectStatus(
      () =>
        h.service.decide(update!.id, {
          ...accept,
          editedPolicy: structuredClone(update!.draftPolicy!),
        }),
      403,
    );
    expect(h.service.get(update!.id).status).toBe('pending');
  });
  it('rejects signal-only update extensions when the added signal has no usable support', async () => {
    const a = makePolicy({
      id: 'a-r14d',
      prSignals: ['conflict'],
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([a], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
      },
    });
    h.addEpisodes(
      1,
      {
        ...rejectCi,
        prSignals: ['conflict'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      500,
    );
    h.addEpisodes(
      3,
      {
        ...rejectCi,
        prSignals: ['failingCi'],
        sessionOwnership: 'developer',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      10_000,
    );
    const [update] = (await h.service.mine()).created;
    expect(update!.kind).toBe('update_policy');
    expect(update!.draftPolicy?.prSignals).toEqual(['conflict', 'failingCi']);
    h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        session: {
          ...h.state.settings.session,
          strategy: 'prefer_existing',
        },
      },
    });
    const accept = {
      choice: 'accept' as const,
      settingsRevision: h.state.revision,
    };
    expectStatus(() => h.service.decide(update!.id, accept), 403);
    expectStatus(
      () =>
        h.service.decide(update!.id, {
          ...accept,
          editedPolicy: structuredClone(update!.draftPolicy!),
        }),
      403,
    );
  });
  it('reassesses tighten levers when a pending update adds an unaccepted action', async () => {
    const a = makePolicy({
      id: 'a-r14e',
      prSignals: ['failingCi'],
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([a], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'prefer_existing',
      },
    });
    h.addEpisodes(
      3,
      {
        ...rejectCi,
        prSignals: ['failingCi'],
        sessionOwnership: 'developer',
        proposedAction: 'defer',
        humanAction: 'accept',
        outcome: 'completed',
      },
      1_000,
    );
    const [ext] = (await h.service.mine()).created;
    expect(ext!.kind).toBe('update_policy');
    expect(ext!.draftPolicy?.allowedActions).toEqual([
      'create_session',
      'defer',
    ]);
    h.addEpisodes(
      2,
      {
        ...rejectCi,
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['a-r14e'],
      },
      10_000,
    );
    const mined = await h.service.mine();
    expect(mined.created).toHaveLength(1);
    expect(mined.created[0]!.kind).toBe('tighten_policy');
    expect(mined.created[0]!.draftPolicy?.mode).toBe('observe');
    expect(h.service.get(ext!.id).status).toBe('superseded');
  });
  it('checks tighten levers against current settings and episodes as well as planned ones', async () => {
    const a = makePolicy({
      id: 'a-r14f',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event', 'archive_session', 'defer'],
      allowedPlaybooks: [],
    });
    const b = makePolicy({
      id: 'b-r14f',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event', 'archive_session'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([a, b], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        archive: 'on_completion',
      },
    });
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        sessionOwnership: 'agent_private',
        proposedAction: 'defer',
        humanAction: 'accept',
        outcome: 'completed',
        policyIds: ['b-r14f'],
      },
      1_000,
    );
    const first = await h.service.mine();
    expect(first.created).toHaveLength(1);
    expect(first.created[0]!.kind).toBe('update_policy');
    expect(first.created[0]!.targetPolicyId).toBe('b-r14f');
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        sessionOwnership: 'developer',
        proposedAction: 'dismiss_event',
        humanAction: 'reject',
        outcome: 'completed',
        policyIds: ['a-r14f'],
      },
      10_000,
    );
    const second = await h.service.mine();
    expect(second.created).toHaveLength(1);
    expect(second.created[0]!.kind).toBe('tighten_policy');
    expect(second.created[0]!.targetPolicyId).toBe('a-r14f');
    expect(second.created[0]!.draftPolicy?.mode).toBe('observe');
  });
  it('mines unrelated proposals when more than sixteen update targets are locked', async () => {
    const ids = Array.from({ length: 17 }, (_, index) => `p-r14g-${index}`);
    const policies = ids.map((id) =>
      makePolicy({
        id,
        prSignals: ['conflict', 'unresolvedThreads'],
        allowedActions: ['create_session'],
        allowedPlaybooks: [],
      }),
    );
    const h = harnessWith(policies, {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'prefer_existing',
      },
    });
    h.addEpisodes(
      3,
      {
        ...rejectCi,
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      1_000,
    );
    h.addEpisodes(
      2,
      {
        ...rejectCi,
        prSignals: ['unresolvedThreads'],
        sessionOwnership: 'developer',
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ids,
      },
      10_000,
    );
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        proposedAction: 'dismiss_event',
        humanAction: 'accept',
        outcome: 'completed',
      },
      20_000,
    );
    const mined = await h.service.mine();
    expect(
      mined.created.filter((p) => p.kind === 'tighten_policy'),
    ).toHaveLength(17);
    expect(
      mined.created.filter((p) => p.kind === 'create_policy'),
    ).toHaveLength(2);
  });
  it('rejects sample-invalid proposals before refreshing stale replays', async () => {
    const h = createHarness({
      initialSettings: makeSettings({
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
          strategy: 'new_per_case',
        },
      }),
    });
    h.addEpisodes(3, {
      ...dismissTurn,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      sessionOwnership: 'developer',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal?.kind).toBe('create_policy');
    expect(proposal?.draftPolicy?.allowedActions).toEqual(['create_session']);
    const staleReplayId = proposal!.replaySummary.id!;
    h.state.settings = {
      ...h.state.settings,
      session: {
        ...h.state.settings.session,
        strategy: 'prefer_existing',
      },
    };
    h.state.revision++;
    expectStatus(
      () =>
        h.service.decide(proposal!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
          expectedReplayId: staleReplayId,
        }),
      403,
    );
    const unchanged = h.service.get(proposal!.id);
    expect(unchanged.status).toBe('pending');
    expect(unchanged.replaySummary.id).toBe(staleReplayId);
    expect(h.state.settings.policies).toEqual([]);
  });

  it('rejects create_session proposals once executionModelServiceId is configured', async () => {
    const session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'prefer_existing' as const,
    };
    const h = createHarness({ initialSettings: makeSettings({ session }) });
    h.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'none',
      proposedAction: 'create_session',
      proposedMode: 'assist',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('create_policy');
    const updated = h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        executionModelServiceId: 'model-1',
      },
    });
    const replay = replayInboxPolicies({
      baselineSettings: updated.settings,
      candidateSettings: {
        ...updated.settings,
        policies: [...updated.settings.policies, proposal!.draftPolicy!],
      },
      episodes: h.episodeStore.list({ workspaceId: 'ws-a', limit: 100 }).items,
      authorizedWorkspaceIds: ['ws-a'],
      workspaceIds: ['ws-a'],
      now: h.state.nowMs,
    });
    expect(replay.exactActionMatchCount).toBe(0);
    expectStatus(
      () =>
        h.service.decide(proposal!.id, {
          choice: 'accept',
          settingsRevision: updated.revision,
        }),
      403,
    );
    const h2 = harnessWith([], {
      session,
      executionModelServiceId: 'model-1',
    });
    h2.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'none',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    expect((await h2.service.mine()).created).toHaveLength(0);
  });
  it('protects developer reuse dispatch evidence when tightening', async () => {
    const p = makePolicy({
      id: 'p-r15b',
      prSignals: ['failingCi'],
      allowedActions: ['dispatch_playbook', 'create_session'],
      allowedPlaybooks: ['maintain_pr'],
    });
    const h = harnessWith([p], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'prefer_existing',
      },
    });
    h.addEpisodes(2, {
      ...rejectCi,
      sessionOwnership: 'developer',
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'maintain_pr',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p-r15b'],
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    expect(proposal!.draftPolicy?.mode).toBe('observe');
    expect(proposal!.draftPolicy?.allowedActions).toContain(
      'dispatch_playbook',
    );
    expect(proposal!.draftPolicy?.allowedActions).toContain('create_session');
  });
  it('rejects mode-only updates when the motivating action loses evidence support', async () => {
    const p = makePolicy({
      id: 'p-r15c',
      prSignals: ['failingCi'],
      allowedActions: ['create_session', 'defer'],
      allowedPlaybooks: [],
      mode: 'observe',
    });
    const h = harnessWith([p], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
      },
    });
    h.addEpisodes(3, {
      ...rejectCi,
      sessionOwnership: 'developer',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const [update] = (await h.service.mine()).created;
    expect(update!.kind).toBe('update_policy');
    expect(update!.draftPolicy?.mode).toBe('assist');
    expect(update!.draftPolicy?.allowedActions).toEqual([
      'create_session',
      'defer',
    ]);
    h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        session: {
          ...h.state.settings.session,
          strategy: 'prefer_existing',
        },
      },
    });
    const accept = {
      choice: 'accept' as const,
      settingsRevision: h.state.revision,
    };
    expectStatus(() => h.service.decide(update!.id, accept), 403);
    expectStatus(
      () =>
        h.service.decide(update!.id, {
          ...accept,
          editedPolicy: structuredClone(update!.draftPolicy!),
        }),
      403,
    );
  });
  it('rejects signal extensions with cleared history or only already-covered mixed support', async () => {
    const a = makePolicy({
      id: 'a-r15d',
      prSignals: ['conflict'],
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([a], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
      },
    });
    h.addEpisodes(1, {
      ...rejectCi,
      prSignals: ['conflict'],
      sessionOwnership: 'none',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    h.addEpisodes(
      3,
      {
        ...rejectCi,
        prSignals: ['failingCi'],
        sessionOwnership: 'developer',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      10_000,
    );
    const [update] = (await h.service.mine()).created;
    expect(update!.kind).toBe('update_policy');
    expect(update!.draftPolicy?.prSignals).toEqual(['conflict', 'failingCi']);
    h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        session: {
          ...h.state.settings.session,
          strategy: 'prefer_existing',
        },
      },
    });
    const accept = {
      choice: 'accept' as const,
      settingsRevision: h.state.revision,
    };
    expectStatus(() => h.service.decide(update!.id, accept), 403);
    h.addEpisodes(
      1,
      {
        ...rejectCi,
        prSignals: ['conflict', 'failingCi'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      20_000,
    );
    expectStatus(() => h.service.decide(update!.id, accept), 403);
    const acceptWildcard = () =>
      h.service.decide(update!.id, {
        ...accept,
        editedPolicy: { ...update!.draftPolicy!, prSignals: undefined },
      });
    expectStatus(acceptWildcard, 403);
    h.episodeStore.clear('ws-a');
    expectStatus(() => h.service.decide(update!.id, accept), 403);
    expectStatus(acceptWildcard, 403);
    expect(h.state.settings.policies).toEqual([a]);
    h.addEpisodes(1, {
      ...rejectCi,
      sessionOwnership: 'none',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    expectStatus(acceptWildcard, 403);
    const result = h.service.decide(update!.id, {
      ...accept,
      editedPolicy: update!.draftPolicy,
    });
    expect(result.proposal.status).toBe('accepted');
    expect(h.state.settings.policies[0]!.prSignals).toEqual([
      'conflict',
      'failingCi',
    ]);
  });
  it('does not let a pending update unlock an equivalent update for another policy', async () => {
    const a = makePolicy({
      id: 'a-r15e',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event', 'defer'],
      allowedPlaybooks: [],
    });
    const b = makePolicy({
      id: 'b-r15e',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([a, b]);
    h.addEpisodes(3, {
      ...dismissTurn,
      proposedAction: 'defer',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const first = await h.service.mine();
    expect(first.created).toHaveLength(1);
    expect(first.created[0]!.kind).toBe('update_policy');
    expect(first.created[0]!.targetPolicyId).toBe('b-r15e');
    const second = await h.service.mine();
    expect(second.created).toHaveLength(0);
    const pending = h.service.list({
      workspaceId: 'ws-a',
      status: 'pending',
    }).items;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.targetPolicyId).toBe('b-r15e');
    h.service.decide(first.created[0]!.id, {
      choice: 'snooze',
      settingsRevision: h.state.revision,
      snoozeDays: 7,
    });
    const third = await h.service.mine();
    expect(third.created).toHaveLength(0);
    expect(
      h.service
        .list({ workspaceId: 'ws-a' })
        .items.filter((p) => p.targetPolicyId === 'a-r15e'),
    ).toHaveLength(0);
  });
  it('does not emit an update for a positive group already covered by a pending create policy', async () => {
    const p = makePolicy({
      id: 'p-r15f',
      prSignals: ['unresolvedThreads'],
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
      mode: 'automatic',
    });
    const h = harnessWith([p], {
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
        strategy: 'new_per_case',
      },
    });
    h.addEpisodes(3, {
      ...rejectCi,
      prSignals: ['failingCi'],
      sessionOwnership: 'developer',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const first = await h.service.mine();
    expect(first.created).toHaveLength(1);
    expect(first.created[0]!.kind).toBe('create_policy');
    const second = await h.service.mine();
    expect(second.created).toHaveLength(0);
    const pending = h.service.list({
      workspaceId: 'ws-a',
      status: 'pending',
    }).items;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.kind).toBe('create_policy');
  });
  it.each(['update_policy', 'tighten_policy'] as const)(
    'rejects a no-op %s edit without consuming evidence or changing the settings revision',
    async (kind) => {
      const target = makePolicy({
        eventKinds: ['turn_completed'],
        prSignals: undefined,
        allowedActions: ['dismiss_event', 'escalate_human'],
      });
      const h = harnessWith([target]);
      h.addEpisodes(3, {
        ...dismissTurn,
        policyIds: [target.id],
        humanAction: kind === 'tighten_policy' ? 'reject' : 'defer',
      });
      const [proposal] = (await h.service.mine()).created;
      expect(proposal!.kind).toBe(kind);
      const revision = h.state.revision;
      const accept = { choice: 'accept' as const, settingsRevision: revision };
      for (const editedPolicy of [
        target,
        { ...target, allowedActions: [...target.allowedActions].reverse() },
      ]) {
        expectStatus(
          () => h.service.decide(proposal!.id, { ...accept, editedPolicy }),
          403,
        );
      }
      expect(h.state.revision).toBe(revision);
      expect(h.service.get(proposal!.id).status).toBe('pending');
      const result = h.service.decide(proposal!.id, accept);
      expect(result.proposal.status).toBe('accepted');
      expect(h.state.revision).toBe(revision + 1);
    },
  );
});
