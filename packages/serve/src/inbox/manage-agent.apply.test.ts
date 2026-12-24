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
import { afterEach, describe, expect, it } from 'vitest';
import {
  InboxAgentSettingsError,
  type InboxAgentSettingsService,
  type SettingsView,
} from './agent-settings.js';
import { createInboxCaseStore } from './case-store.js';
import { createInboxEpisodeStore } from './episode-store.js';
import { createInboxExperienceStore } from './experience-store.js';
import {
  MAX_MANAGE_PROPOSAL_TTL_MS,
  createInboxManageAgent,
  type InboxManagementProposal,
} from './manage-agent.js';
import {
  createInboxPolicyProposalService,
  resolveInboxProposalsFilePath,
  SUPPORTED_PROPOSAL_PLAYBOOKS,
} from './policy-proposals.js';
import { replayInboxPolicies } from './policy-replay.js';
import { hasDisableEscalation } from './policy-proposal-scope.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const makePolicy = (
  overrides: Partial<InboxAgentPolicy> = {},
): InboxAgentPolicy => ({
  id: 'pol-existing',
  name: 'Existing Policy',
  enabled: true,
  workspaceIds: ['ws-a'],
  eventKinds: ['turn_completed'],
  instructions: 'Dismiss routine completions.',
  mode: 'assist',
  allowedActions: ['dismiss_event', 'defer'],
  allowedPlaybooks: [],
  ...overrides,
});

function createApplyHarness(options?: {
  proposalTtlMs?: number;
  maxPendingProposals?: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-manage-apply-'));
  tempDirs.push(dir);
  const state = {
    nowMs: Date.parse('2026-12-23T12:00:00.000Z'),
    revision: 10,
    visible: new Set(['ws-a', 'ws-b']),
    modelServiceIds: ['model-1'],
    failNextSettingsUpdate: false,
    settings: {
      ...DEFAULT_INBOX_AGENT_SETTINGS,
      mode: 'assist',
      modelServiceId: 'model-1',
      workspaceIds: ['ws-a', 'ws-b'],
      policies: [makePolicy()],
      learning: {
        ...DEFAULT_INBOX_AGENT_LEARNING,
        enabled: true,
        minPatternSupport: 3,
        minAgreementRate: 0.75,
      },
    } as InboxAgentSettings,
  };
  const isVisible = (ws: string) => state.visible.has(ws);
  const view = (): SettingsView =>
    structuredClone({
      revision: state.revision,
      settings: state.settings,
      workspaceIds: [...state.visible],
      modelServiceIds: [...state.modelServiceIds],
    });
  const settingsService: Pick<InboxAgentSettingsService, 'current' | 'update'> =
    {
      current: view,
      update(input: unknown): SettingsView {
        if (state.failNextSettingsUpdate) {
          state.failNextSettingsUpdate = false;
          throw new Error('disk EIO on /private/settings.json');
        }
        const req = input as { revision: number; settings: InboxAgentSettings };
        const parsed = inboxAgentSettingsSchema.safeParse(req.settings);
        if (!parsed.success)
          throw new InboxAgentSettingsError(400, 'Invalid settings');
        if (req.revision !== state.revision)
          throw new InboxAgentSettingsError(
            409,
            'Inbox Agent settings changed',
          );
        state.settings = structuredClone(parsed.data);
        state.revision++;
        return view();
      },
    };
  const caseStore = createInboxCaseStore({
    file: join(dir, 'inbox.cases.json'),
    visible: isVisible,
    settingsRevision: () => state.revision,
    canRedirect: () => true,
  });
  const episodeStore = createInboxEpisodeStore({
    file: join(dir, 'inbox.episodes.json'),
    visible: isVisible,
    learning: () => state.settings.learning!,
    now: () => state.nowMs,
  });
  for (let i = 0; i < 3; i++) {
    episodeStore.append({
      id: `ep-b-${i}`,
      source: 'live',
      workspaceId: 'ws-b',
      correlationKey: `corr-b-${i}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      humanAction: 'accept',
      outcome: 'completed',
      summary: `Accepted dismiss on ws-b ${i}`,
      recordedAt: state.nowMs - 20_000 + i * 1_000,
    });
  }
  for (let i = 0; i < 2; i++) {
    episodeStore.append({
      id: `ep-a-rej-${i}`,
      source: 'live',
      workspaceId: 'ws-a',
      correlationKey: `corr-a-rej-${i}`,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      humanAction: 'reject',
      outcome: 'escalated',
      summary: `Rejected CI auto action ${i}`,
      recordedAt: state.nowMs - 15_000 + i * 1_000,
    });
  }
  const experienceStore = createInboxExperienceStore({
    file: join(dir, 'inbox.experience.json'),
    isWorkspaceAuthorized: isVisible,
    now: () => state.nowMs,
  });
  const proposalService = createInboxPolicyProposalService({
    file: resolveInboxProposalsFilePath(join(dir, 'inbox.audit.json')),
    isWorkspaceVisible: isVisible,
    episodeStore,
    settingsService,
    experienceStore,
    now: () => state.nowMs,
  });
  let reply = '';
  const agent = createInboxManageAgent({
    isWorkspaceVisible: isVisible,
    settingsService,
    caseStore,
    episodeStore,
    experienceStore,
    proposalService,
    completeModel: async () => reply,
    proposalTtlMs: options?.proposalTtlMs,
    maxPendingProposals: options?.maxPendingProposals,
    now: () => state.nowMs,
  });
  return {
    state,
    agent,
    episodeStore,
    experienceStore,
    proposalService,
    async propose(payload: unknown, workspaceId?: string) {
      reply = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const res = await agent.manage({
        message: 'Execute management change',
        ...(workspaceId ? { workspaceId } : {}),
      });
      if (res.kind !== 'proposal') throw new Error('Expected proposal');
      return res.proposal;
    },
    apply({ id: proposalId, settingsRevision }: InboxManagementProposal) {
      return agent.apply({ proposalId, settingsRevision });
    },
  };
}

function appendAcceptedWsB(
  h: ReturnType<typeof createApplyHarness>,
  start: number,
  end: number,
) {
  for (let i = start; i < end; i++) {
    h.episodeStore.append({
      id: `ep-b-${i}`,
      source: 'live',
      workspaceId: 'ws-b',
      correlationKey: `corr-b-${i}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      humanAction: 'accept',
      outcome: 'completed',
      summary: `Accepted dismiss on ws-b ${i}`,
      recordedAt: h.state.nowMs - 18_000 + i * 1_000,
    });
  }
}
function appendRejectedWsB(h: ReturnType<typeof createApplyHarness>) {
  h.episodeStore.append({
    id: 'ep-b-reject',
    source: 'live',
    workspaceId: 'ws-b',
    correlationKey: 'corr-b-reject',
    eventKind: 'turn_completed',
    prSignals: [],
    sessionOwnership: 'developer',
    hadActiveWatch: false,
    proposedAction: 'dismiss_event',
    humanAction: 'reject',
    outcome: 'escalated',
    summary: 'Rejected auto dismiss on ws-b',
    recordedAt: h.state.nowMs - 5_000,
  });
}

describe('createInboxManageAgent - apply phase', () => {
  it('applies all 7 operations (including editedPolicy guard) via CAS settings, experienceStore, and proposalService', async () => {
    const h = createApplyHarness();

    // 1. patch_mode
    const pMode = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Switch to observe',
      payload: { mode: 'observe' },
    });
    expect(h.apply(pMode).settingsView?.settings.mode).toBe('observe');
    const pAssist = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Back to assist',
      payload: { mode: 'assist' },
    });
    h.apply(pAssist);

    // 2. upsert_policy
    const pUpsert = await h.propose({
      kind: 'proposal',
      operation: 'upsert_policy',
      summary: 'Create diagnosis policy for ws-a',
      payload: {
        policy: makePolicy({
          id: 'pol-diag',
          name: 'PR Diagnosis',
          workspaceIds: ['ws-b'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          allowedActions: SUPPORTED_PROPOSAL_PLAYBOOKS.length
            ? ['dispatch_playbook', 'escalate_human']
            : ['escalate_human'],
          allowedPlaybooks: [...SUPPORTED_PROPOSAL_PLAYBOOKS],
        }),
      },
    });
    expect(
      h
        .apply(pUpsert)
        .settingsView?.settings.policies.some((p) => p.id === 'pol-diag'),
    ).toBe(true);

    // 3. disable_policy
    const pDisable = await h.propose({
      kind: 'proposal',
      operation: 'disable_policy',
      summary: 'Disable pol-diag',
      payload: { policyId: 'pol-diag' },
    });
    expect(
      h
        .apply(pDisable)
        .settingsView?.settings.policies.find((p) => p.id === 'pol-diag')
        ?.enabled,
    ).toBe(false);

    // 4. update_experience
    const pExp = await h.propose({
      kind: 'proposal',
      operation: 'update_experience',
      summary: 'Record CI rejection experience for ws-a',
      payload: {
        workspaceId: 'ws-a',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Escalate ws-a CI failures',
        guidance: 'Wait for operator confirmation before diagnosing.',
        evidenceEpisodeIds: ['ep-a-rej-0'],
        status: 'active',
      },
    });
    expect(h.apply(pExp)).toEqual({ applied: true });
    expect(h.experienceStore.list({ workspaceId: 'ws-a' })).toHaveLength(1);

    const mined = await h.proposalService.mine();
    const policyProp = mined.created.find((p) => p.kind === 'create_policy')!;
    const expProp = mined.created.find(
      (p) => p.kind === 'experience_candidate',
    )!;

    for (const change of [
      { allowedActions: ['resume_session'] },
      { allowedActions: ['archive_session'] },
      { eventKinds: ['pr_attention'] },
      { workspaceIds: ['ws-a'] },
      { id: 'different-policy' },
    ]) {
      await expect(
        h.propose({
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Escalate via edit',
          payload: {
            proposalId: policyProp.id,
            editedPolicy: { ...policyProp.draftPolicy, ...change },
          },
        }),
      ).rejects.toMatchObject({ status: 403 });
    }
    await expect(
      h.propose({
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Bad edit on experience',
        payload: { proposalId: expProp.id, editedPolicy: makePolicy() },
      }),
    ).rejects.toMatchObject({ status: 400 });

    // 5. apply_proposal (with safe narrowed editedPolicy -> observe)
    const pApplyProp = await h.propose({
      kind: 'proposal',
      operation: 'apply_proposal',
      summary: 'Accept learned policy for ws-b in observe mode',
      payload: {
        proposalId: policyProp.id,
        editedPolicy: { ...policyProp.draftPolicy!, mode: 'observe' },
      },
    });
    expect(pApplyProp.replayReport?.workspaceIds).toEqual(['ws-b']);
    const propApplied = h.apply(pApplyProp);
    expect(propApplied.proposal?.status).toBe('accepted');
    expect(
      propApplied.settingsView?.settings.policies.find(
        (p) => p.id === policyProp.draftPolicy!.id,
      )?.mode,
    ).toBe('observe');

    // 6. rollback_policy
    const pRollback = await h.propose({
      kind: 'proposal',
      operation: 'rollback_policy',
      summary: 'Rollback accepted ws-b policy',
      payload: { proposalId: policyProp.id },
    });
    expect(pRollback.diffPreview).toContain(
      `- policy ${policyProp.draftPolicy!.id}`,
    );
    const rollbackApplied = h.apply(pRollback);
    expect(rollbackApplied.proposal?.status).toBe('rolled_back');
    expect(
      rollbackApplied.settingsView?.settings.policies.some(
        (p) => p.id === policyProp.draftPolicy!.id,
      ),
    ).toBe(false);

    // 7. dismiss_proposal
    const pDismiss = await h.propose({
      kind: 'proposal',
      operation: 'dismiss_proposal',
      summary: 'Dismiss ws-a experience candidate',
      payload: { proposalId: expProp.id },
    });
    expect(pDismiss.replayReport).toBeUndefined();
    const dismissApplied = h.apply(pDismiss);
    expect(dismissApplied.proposal?.status).toBe('dismissed');
    expect(dismissApplied.settingsView).toBeUndefined();
    const entry = h.experienceStore.list({ workspaceId: 'ws-a' })[0]!;
    const cleared = await h.propose(
      `{"kind":"proposal","operation":"update_experience","summary":"Clear","payload":{"id":"${entry.id}","workspaceId":"ws-a","eventKinds":["turn_completed"],"prSignals":null}}`,
    );
    expect(cleared.diffPreview).not.toContain('evidence:');
    h.apply(cleared);
    expect(h.experienceStore.get(entry.id).prSignals).toBeUndefined();
  });

  it('enforces 400/404, 409 single-use replay, 409 clamped 15m TTL expiry, and 409 CAS conflict', async () => {
    const h = createApplyHarness({ proposalTtlMs: 60 * 60 * 1000 });
    expect(() => h.agent.apply({ proposalId: '' })).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
    expect(() =>
      h.agent.apply({ proposalId: 'mgmt-missing', settingsRevision: 10 }),
    ).toThrowError(expect.objectContaining({ status: 404 }));

    const p1 = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Pause',
      payload: { mode: 'off' },
    });
    expect(p1.expiresAt).toBe(h.state.nowMs + MAX_MANAGE_PROPOSAL_TTL_MS);

    expect(() =>
      h.agent.apply({
        proposalId: p1.id,
        settingsRevision: p1.settingsRevision - 1,
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    expect(h.apply(p1).applied).toBe(true);
    expect(() => h.apply(p1)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );

    const p2 = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Observe',
      payload: { mode: 'observe' },
    });
    h.state.revision++;
    expect(() => h.apply(p2)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );

    const p3 = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Assist',
      payload: { mode: 'assist' },
    });
    h.state.nowMs += MAX_MANAGE_PROPOSAL_TTL_MS;
    await h.propose(
      '{"kind":"proposal","operation":"patch_mode","summary":"Assist later","payload":{"mode":"assist"}}',
    );
    expect(() => h.apply(p3)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(() => h.apply(p3)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
  });

  it('re-checks live authorization at apply time (403), recovers from downstream 503, and enforces bounded capacity', async () => {
    const h = createApplyHarness({ maxPendingProposals: 2 });

    const pUpsert = await h.propose({
      kind: 'proposal',
      operation: 'upsert_policy',
      summary: 'Create policy on ws-a',
      payload: { policy: makePolicy({ id: 'pol-revoked' }) },
    });
    h.state.visible.delete('ws-a');
    expect(() => h.apply(pUpsert)).toThrowError(
      expect.objectContaining({ status: 403 }),
    );
    h.state.visible.add('ws-a');

    const pMode = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Switch to observe',
      payload: { mode: 'observe' },
    });
    h.state.modelServiceIds = [];
    expect(() => h.apply(pMode)).toThrowError(
      expect.objectContaining({ status: 403 }),
    );
    h.state.modelServiceIds = ['model-1'];

    // Downstream error returns sanitized 503 without marking proposal applied
    h.state.failNextSettingsUpdate = true;
    expect(() => h.apply(pMode)).toThrowError(
      expect.objectContaining({
        status: 503,
        message: 'Inbox management unavailable',
      }),
    );

    // Bounded capacity eviction: 3rd proposal evicts pUpsert (oldest pending)
    const p3 = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Switch to off',
      payload: { mode: 'off' },
    });
    expect(h.agent.pendingCount()).toBe(2);
    expect(() => h.apply(pUpsert)).toThrowError(
      expect.objectContaining({ status: 404 }),
    );

    // pMode succeeds after downstream recovery; p3 then hits 409 because revision advanced
    expect(h.apply(pMode).applied).toBe(true);
    expect(() => h.apply(p3)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
  });

  it('rechecks evidence and rejects stale experience edits even at the same settings revision', async () => {
    const h = createApplyHarness();
    const seed = {
      workspaceId: 'ws-a',
      eventKinds: ['pr_attention'],
      title: 'CI',
      guidance: 'Check',
      evidenceEpisodeIds: ['ep-a-rej-0'],
    };
    const entry = h.experienceStore.upsert(seed);
    const edit = {
      kind: 'proposal',
      operation: 'update_experience',
      summary: 'Mark stale',
      payload: { id: entry.id, status: 'stale' },
    };
    const first = await h.propose(edit);
    h.experienceStore.upsert({ ...seed, id: entry.id, title: 'New' });
    const second = await h.propose(edit);
    const apply = (proposalId: string) =>
      h.agent.apply({ proposalId, settingsRevision: h.state.revision });
    expect(() => apply(first.id)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    const mined = await h.proposalService.mine();
    const candidate = mined.created.find(
      (p) => p.kind === 'experience_candidate',
    )!;
    const adoption = await h.propose({
      kind: 'proposal',
      operation: 'apply_proposal',
      summary: 'Adopt experience',
      payload: { proposalId: candidate.id },
    });
    h.episodeStore.clear('ws-a');
    expect(() => apply(adoption.id)).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
    expect(h.proposalService.get(candidate.id).status).toBe('pending');
    expect(() => apply(second.id)).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
    await expect(h.propose(edit)).rejects.toMatchObject({ status: 400 });
    expect(h.experienceStore.get(entry.id).status).toBe('active');
  });

  it('blocks disabling or removing a policy that broadens effective access', async () => {
    const h = createApplyHarness();
    h.state.settings.mode = 'automatic';
    const pending = await h.propose(
      '{"kind":"proposal","operation":"disable_policy","summary":"Disable","payload":{"policyId":"pol-existing"}}',
    );
    h.state.settings.policies.push(
      makePolicy({
        id: 'pol-wide',
        mode: 'automatic',
        allowedActions: ['defer', 'dismiss_event'],
      }),
    );
    expect(() => h.apply(pending)).toThrowError(
      expect.objectContaining({ status: 403 }),
    );
    expect(h.state.settings.policies[0]?.enabled).toBe(true);
    await expect(
      h.propose(
        '{"kind":"proposal","operation":"disable_policy","summary":"Disable","payload":{"policyId":"pol-existing"}}',
      ),
    ).rejects.toMatchObject({ status: 403 });
    const live = h.state.settings.policies[0]!;
    const orig = h.proposalService.get;
    const target = {
      id: 'prop-new',
      kind: 'create_policy',
      status: 'accepted',
      workspaceId: 'ws-a',
      draftPolicy: live,
      previousPolicy: null,
    };
    h.proposalService.get = (id: string) =>
      id === 'prop-new' ? (target as never) : orig(id);
    await expect(
      h.propose(
        '{"kind":"proposal","operation":"rollback_policy","summary":"Remove","payload":{"proposalId":"prop-new"}}',
      ),
    ).rejects.toMatchObject({ status: 403 });
    const ci = makePolicy({
      id: 'p-ci',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      mode: 'observe',
      allowedActions: ['defer'],
    });
    const conflict = makePolicy({
      id: 'p-conflict',
      eventKinds: ['pr_attention'],
      prSignals: ['conflict'],
      mode: 'automatic',
      allowedActions: ['defer', 'dismiss_event'],
    });
    h.state.settings.policies = [ci, conflict];
    await expect(
      h.propose(
        '{"kind":"proposal","operation":"disable_policy","summary":"Disable","payload":{"policyId":"p-ci"}}',
      ),
    ).rejects.toMatchObject({ status: 403 });
    const playbookSettings = {
      ...h.state.settings,
      mode: 'assist' as const,
      policies: [
        makePolicy({ id: 'p-d', allowedActions: ['defer'] }),
        makePolicy({
          id: 'p-a',
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['maintain_pr'],
        }),
        makePolicy({
          id: 'p-b',
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['resolve_pr_conflict'],
        }),
      ],
    };
    expect(
      hasDisableEscalation(
        playbookSettings,
        'ws-a',
        playbookSettings.policies[0]!,
      ),
    ).toBe(false);
    h.state.settings.mode = 'off';
    h.state.settings.policies = [
      makePolicy({ id: 'p-d', mode: 'assist', allowedActions: ['defer'] }),
      makePolicy({
        id: 'p-a',
        mode: 'automatic',
        allowedActions: ['defer', 'dismiss_event'],
      }),
    ];
    expect(
      hasDisableEscalation(
        h.state.settings,
        'ws-a',
        h.state.settings.policies[0]!,
      ),
    ).toBe(false);
  });

  it('allows rollback and disable previews alongside a mutually exclusive turn_errored policy', async () => {
    const h = createApplyHarness();
    h.state.settings.mode = 'automatic';
    h.state.settings.policies.push(
      makePolicy({
        id: 'p-error',
        workspaceIds: ['ws-b'],
        eventKinds: ['turn_errored'],
        mode: 'assist',
        allowedActions: ['defer', 'escalate_human'],
      }),
    );
    h.state.revision++;
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-b'] });
    const created = mined.created.find((p) => p.kind === 'create_policy')!;
    h.proposalService.decide(created.id, {
      settingsRevision: h.state.revision,
      choice: 'accept',
      expectedReplayId: created.replaySummary.id!,
    });
    const revision = h.state.revision;
    const live = created.draftPolicy!;
    const disabled = await h.propose(
      `{"kind":"proposal","operation":"disable_policy","summary":"Disable","payload":{"policyId":"${live.id}"}}`,
    );
    expect(disabled.operation).toBe('disable_policy');
    const rolledBack = await h.propose(
      `{"kind":"proposal","operation":"rollback_policy","summary":"Rollback","payload":{"proposalId":"${created.id}"}}`,
    );
    expect(rolledBack.operation).toBe('rollback_policy');
    const rolled = h.proposalService.rollback(created.id, {
      settingsRevision: revision,
    });
    expect(rolled.proposal.status).toBe('rolled_back');
    expect(h.state.settings.policies.map((p) => p.id)).toEqual([
      'pol-existing',
      'p-error',
    ]);
  });

  it('does not return settings for an unrelated revoked workspace', async () => {
    const h = createApplyHarness();
    const payload = { policyId: 'pol-existing' };
    const draft = {
      operation: 'disable_policy',
      payload,
      kind: 'proposal',
      summary: 'Disable',
    };
    const proposal = await h.propose(draft);
    h.state.visible.delete('ws-b');
    expect(h.apply(proposal)).toEqual({ applied: true });
  });

  it('rejects rollback_policy when previousPolicy.mode exceeds downgraded global mode', async () => {
    const h = createApplyHarness();
    const base = h.episodeStore.list({ workspaceId: 'ws-a' }).items[0]!;
    for (let i = 0; i < 2; i++) {
      h.episodeStore.append({
        ...base,
        id: `ep-t-${i}`,
        correlationKey: `corr-t-${i}`,
        eventKind: 'turn_completed',
        prSignals: [],
        proposedAction: 'dismiss_event',
        policyIds: ['pol-existing'],
        recordedAt: h.state.nowMs - 1000 + i,
      });
    }
    const mined = await h.proposalService.mine();
    const createProp = mined.created.find((p) => p.kind === 'create_policy')!;
    const acc = h.proposalService.decide(createProp.id, {
      settingsRevision: h.state.revision,
      choice: 'accept',
      expectedReplayId: createProp.replaySummary.id!,
    });
    expect(acc.proposal.status).toBe('accepted');
    const live = h.state.settings.policies.find(
      (p) => p.id === createProp.draftPolicy!.id,
    )!;
    live.name = 'User changed';
    await expect(
      h.propose({
        kind: 'proposal',
        operation: 'rollback_policy',
        summary: 'Do not erase a newer edit',
        payload: { proposalId: acc.proposal.id },
      }),
    ).rejects.toMatchObject({ status: 409 });
    live.name = createProp.draftPolicy!.name;
    const tighten = mined.created.find((p) => p.kind === 'tighten_policy')!;
    const p = h.proposalService;
    const rev = h.state.revision;
    const tightenReplay = replayInboxPolicies({
      baselineSettings: h.state.settings,
      candidateSettings: {
        ...h.state.settings,
        policies: h.state.settings.policies.map((q) =>
          q.id === tighten.targetPolicyId ? tighten.draftPolicy! : q,
        ),
      },
      episodes: h.episodeStore.list({
        workspaceId: tighten.workspaceId,
        limit: 100,
      }).items,
      authorizedWorkspaceIds: [tighten.workspaceId],
      workspaceIds: [tighten.workspaceId],
      now: h.state.nowMs,
    });
    p.decide(tighten.id, {
      settingsRevision: rev,
      choice: 'accept',
      expectedReplayId: tightenReplay.id,
    });
    const rollback = await h.propose(
      `{"kind":"proposal","operation":"rollback_policy","summary":"Restore","payload":{"proposalId":"${tighten.id}"}}`,
    );
    h.apply(rollback);
    const pol = h.state.settings.policies.find((q) => q.id === 'pol-existing');
    expect(pol?.allowedActions).toEqual(['dismiss_event', 'defer']);
    h.state.settings.mode = 'observe';
    const prevAssistProp = {
      ...acc.proposal,
      previousPolicy: makePolicy({
        id: createProp.draftPolicy!.id,
        workspaceIds: ['ws-b'],
        mode: 'assist',
      }),
    };
    const origGet = h.proposalService.get;
    h.proposalService.get = (id: string) =>
      id === acc.proposal.id ? prevAssistProp : origGet(id);
    await expect(
      h.propose({
        kind: 'proposal',
        operation: 'rollback_policy',
        summary: 'Rollback to assist while global is observe',
        payload: { proposalId: acc.proposal.id },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects a stale management preview when new replay evidence adds a false positive', async () => {
    const h = createApplyHarness();
    appendAcceptedWsB(h, 3, 5);
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-b'] });
    const created = mined.created.find(
      (p) => p.kind === 'create_policy' && p.workspaceId === 'ws-b',
    )!;
    const payload = { proposalId: created.id };
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Apply',
        payload,
      },
      'ws-b',
    );
    expect(preview.replayReport?.sampleCount).toBe(5);
    expect(preview.replayReport?.falsePositiveCount).toBe(0);
    const revision = h.state.revision;
    const before = h.state.settings.policies.map((p) => p.id);
    appendRejectedWsB(h);
    expect(() => h.apply(preview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(h.state.revision).toBe(revision);
    expect(h.state.settings.policies.map((p) => p.id)).toEqual(before);
    expect(() => h.apply(preview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    const fresh = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Apply',
        payload,
      },
      'ws-b',
    );
    expect(fresh.id).not.toBe(preview.id);
    expect(fresh.replayReport?.sampleCount).toBe(6);
    expect(fresh.replayReport?.falsePositiveCount).toBe(1);
    const applied = h.apply(fresh);
    expect(applied.applied).toBe(true);
    expect(applied.proposal?.status).toBe('accepted');
    expect(applied.proposal?.replaySummary.falsePositiveCount).toBe(1);
    expect(
      h.state.settings.policies.some((p) => p.id === created.draftPolicy!.id),
    ).toBe(true);
  });

  it('rejects a stale edited management preview when new replay evidence adds a false positive', async () => {
    const h = createApplyHarness();
    appendAcceptedWsB(h, 3, 5);
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-b'] });
    const created = mined.created.find(
      (p) => p.kind === 'create_policy' && p.workspaceId === 'ws-b',
    )!;
    const editedPolicy = {
      ...created.draftPolicy!,
      name: `${created.draftPolicy!.name} edited`,
    };
    const payload = { proposalId: created.id, editedPolicy };
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Apply edited',
        payload,
      },
      'ws-b',
    );
    expect(preview.replayReport?.falsePositiveCount).toBe(0);
    const revision = h.state.revision;
    const before = h.state.settings.policies.map((p) => p.id);
    appendRejectedWsB(h);
    expect(() => h.apply(preview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(h.state.revision).toBe(revision);
    expect(h.state.settings.policies.map((p) => p.id)).toEqual(before);
    expect(() => h.apply(preview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    const fresh = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Apply edited',
        payload,
      },
      'ws-b',
    );
    expect(fresh.replayReport?.falsePositiveCount).toBe(1);
    const applied = h.apply(fresh);
    expect(applied.applied).toBe(true);
    expect(applied.proposal?.status).toBe('accepted');
    expect(applied.proposal?.replaySummary.falsePositiveCount).toBe(1);
    expect(
      h.state.settings.policies.find((p) => p.id === created.draftPolicy!.id)
        ?.name,
    ).toBe(editedPolicy.name);
  });

  it('allows disable and rollback for pr_attention rules alongside pr_ready_to_merge', async () => {
    const h = createApplyHarness();
    h.state.visible.add('ws-c');
    h.state.settings.workspaceIds = ['ws-a', 'ws-b', 'ws-c'];
    h.state.settings.policies = [
      makePolicy({
        id: 'p-ready',
        workspaceIds: ['ws-c'],
        eventKinds: ['pr_ready_to_merge'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['escalate_human'],
      }),
    ];
    h.state.revision++;
    for (let i = 0; i < 5; i++) {
      h.episodeStore.append({
        id: `ep-c-${i}`,
        source: 'live',
        workspaceId: 'ws-c',
        correlationKey: `corr-c-${i}`,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'developer',
        hadActiveWatch: false,
        proposedAction: 'defer',
        humanAction: 'accept',
        outcome: 'completed',
        summary: `Accepted defer on ws-c ${i}`,
        recordedAt: h.state.nowMs - 5_000 + i,
      });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-c'] });
    const created = mined.created.find(
      (p) =>
        p.kind === 'create_policy' &&
        p.workspaceId === 'ws-c' &&
        p.draftPolicy?.eventKinds.includes('pr_attention'),
    )!;
    const accepted = h.proposalService.decide(created.id, {
      settingsRevision: h.state.revision,
      choice: 'accept',
      expectedReplayId: created.replaySummary.id!,
    });
    expect(accepted.proposal.status).toBe('accepted');
    expect(
      h.state.settings.policies.find((p) => p.id === created.draftPolicy!.id)
        ?.mode,
    ).toBe('assist');
    const disable = await h.propose(
      {
        kind: 'proposal',
        operation: 'disable_policy',
        summary: 'Disable',
        payload: { policyId: created.draftPolicy!.id },
      },
      'ws-c',
    );
    expect(disable.operation).toBe('disable_policy');
    const rollback = await h.propose(
      {
        kind: 'proposal',
        operation: 'rollback_policy',
        summary: 'Rollback',
        payload: { proposalId: created.id },
      },
      'ws-c',
    );
    expect(rollback.operation).toBe('rollback_policy');
    const rolled = h.proposalService.rollback(created.id, {
      settingsRevision: h.state.revision,
    });
    expect(rolled.proposal.status).toBe('rolled_back');
    expect(h.state.settings.policies.map((p) => p.id)).toEqual(['p-ready']);
  });
});
