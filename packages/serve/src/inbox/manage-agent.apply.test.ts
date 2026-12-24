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
} from './manage-agent.js';
import {
  createInboxPolicyProposalService,
  resolveInboxProposalsFilePath,
  SUPPORTED_PROPOSAL_PLAYBOOKS,
} from './policy-proposals.js';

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
      reply = JSON.stringify(payload);
      const res = await agent.manage({
        message: 'Execute management change',
        ...(workspaceId ? { workspaceId } : {}),
      });
      if (res.kind !== 'proposal') throw new Error('Expected proposal');
      return res.proposal;
    },
  };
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
    expect(
      h.agent.apply({
        proposalId: pMode.id,
        settingsRevision: pMode.settingsRevision,
      }).settingsView?.settings.mode,
    ).toBe('observe');
    const pAssist = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Back to assist',
      payload: { mode: 'assist' },
    });
    h.agent.apply({
      proposalId: pAssist.id,
      settingsRevision: pAssist.settingsRevision,
    });

    // 2. upsert_policy
    const pUpsert = await h.propose({
      kind: 'proposal',
      operation: 'upsert_policy',
      summary: 'Create diagnosis policy for ws-a',
      payload: {
        policy: makePolicy({
          id: 'pol-diag',
          name: 'PR Diagnosis',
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
      h.agent
        .apply({
          proposalId: pUpsert.id,
          settingsRevision: pUpsert.settingsRevision,
        })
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
      h.agent
        .apply({
          proposalId: pDisable.id,
          settingsRevision: pDisable.settingsRevision,
        })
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
    expect(
      h.agent.apply({
        proposalId: pExp.id,
        settingsRevision: pExp.settingsRevision,
      }),
    ).toEqual({ applied: true });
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
    const propApplied = h.agent.apply({
      proposalId: pApplyProp.id,
      settingsRevision: pApplyProp.settingsRevision,
    });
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
    const rollbackApplied = h.agent.apply({
      proposalId: pRollback.id,
      settingsRevision: pRollback.settingsRevision,
    });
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
    const dismissApplied = h.agent.apply({
      proposalId: pDismiss.id,
      settingsRevision: pDismiss.settingsRevision,
    });
    expect(dismissApplied.proposal?.status).toBe('dismissed');
    expect(dismissApplied.settingsView).toBeUndefined();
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
    expect(
      h.agent.apply({
        proposalId: p1.id,
        settingsRevision: p1.settingsRevision,
      }).applied,
    ).toBe(true);
    expect(() =>
      h.agent.apply({
        proposalId: p1.id,
        settingsRevision: p1.settingsRevision,
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));

    const p2 = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Observe',
      payload: { mode: 'observe' },
    });
    h.state.revision++;
    expect(() =>
      h.agent.apply({
        proposalId: p2.id,
        settingsRevision: p2.settingsRevision,
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));

    const p3 = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Assist',
      payload: { mode: 'assist' },
    });
    h.state.nowMs += MAX_MANAGE_PROPOSAL_TTL_MS;
    expect(() =>
      h.agent.apply({
        proposalId: p3.id,
        settingsRevision: p3.settingsRevision,
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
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
    expect(() =>
      h.agent.apply({
        proposalId: pUpsert.id,
        settingsRevision: pUpsert.settingsRevision,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    h.state.visible.add('ws-a');

    const pMode = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Switch to observe',
      payload: { mode: 'observe' },
    });
    h.state.modelServiceIds = [];
    expect(() =>
      h.agent.apply({
        proposalId: pMode.id,
        settingsRevision: pMode.settingsRevision,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    h.state.modelServiceIds = ['model-1'];

    // Downstream error returns sanitized 503 without marking proposal applied
    h.state.failNextSettingsUpdate = true;
    expect(() =>
      h.agent.apply({
        proposalId: pMode.id,
        settingsRevision: pMode.settingsRevision,
      }),
    ).toThrowError(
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
    expect(() =>
      h.agent.apply({
        proposalId: pUpsert.id,
        settingsRevision: pUpsert.settingsRevision,
      }),
    ).toThrowError(expect.objectContaining({ status: 404 }));

    // pMode succeeds after downstream recovery; p3 then hits 409 because revision advanced
    expect(
      h.agent.apply({
        proposalId: pMode.id,
        settingsRevision: pMode.settingsRevision,
      }).applied,
    ).toBe(true);
    expect(() =>
      h.agent.apply({
        proposalId: p3.id,
        settingsRevision: p3.settingsRevision,
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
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

  it('does not return settings for an unrelated revoked workspace', async () => {
    const h = createApplyHarness();
    const payload = { policyId: 'pol-existing' };
    const draft = {
      operation: 'disable_policy',
      payload,
      kind: 'proposal',
      summary: 'Disable',
    };
    const { id: proposalId, settingsRevision } = await h.propose(draft);
    h.state.visible.delete('ws-b');
    expect(h.agent.apply({ proposalId, settingsRevision })).toEqual({
      applied: true,
    });
  });

  it('rejects rollback_policy when previousPolicy.mode exceeds downgraded global mode', async () => {
    const h = createApplyHarness();
    const mined = await h.proposalService.mine();
    const createProp = mined.created.find((p) => p.kind === 'create_policy')!;
    const acc = h.proposalService.decide(createProp.id, {
      settingsRevision: h.state.revision,
      choice: 'accept',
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
});
