/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupApplyHarnessDirs,
  createApplyHarness,
  makePolicy,
} from './manage-agent.apply.test-helper.js';

afterEach(cleanupApplyHarnessDirs);

const PENDING_SIGNALS = [
  'conflict',
  'failingCi',
  'changesRequested',
  'unresolvedThreads',
  'behind',
] as const;

function addWorkspace(h: ReturnType<typeof createApplyHarness>, ws: string) {
  h.state.visible.add(ws);
  h.state.settings.workspaceIds = [
    ...new Set([...h.state.settings.workspaceIds, ws]),
  ];
  h.state.revision++;
}

function appendRejectEpisodes(
  h: ReturnType<typeof createApplyHarness>,
  ws: string,
  ids: string[],
  overrides: Record<string, unknown> = {},
) {
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    h.episodeStore.append({
      id,
      source: 'live',
      workspaceId: ws,
      correlationKey: `corr-${id}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      humanAction: 'reject',
      outcome: 'escalated',
      summary: `Rejected ${id}`,
      recordedAt: h.state.nowMs - 5_000 + i,
      ...overrides,
    });
  }
}

function appendAcceptedDismissEpisodes(
  h: ReturnType<typeof createApplyHarness>,
  ws: string,
  ids: string[],
) {
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    h.episodeStore.append({
      id,
      source: 'live',
      workspaceId: ws,
      correlationKey: `corr-${id}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      humanAction: 'accept',
      outcome: 'completed',
      summary: `Accepted ${id}`,
      recordedAt: h.state.nowMs - 5_000 + i,
    });
  }
}

describe('createInboxManageAgent - second review regressions', () => {
  it('matches S10 experience targets and rejects concurrent changes', async () => {
    const h = createApplyHarness();
    const ws = 'ws-c';
    addWorkspace(h, ws);
    h.state.settings.policies = [];
    appendRejectEpisodes(h, ws, ['e1', 'e2', 'e3', 'e4']);
    const mined = await h.proposalService.mine({ workspaceIds: [ws] });
    const first = mined.created.find(
      (p) => p.kind === 'experience_candidate' && p.workspaceId === ws,
    )!;
    const firstPreview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Adopt experience',
        payload: { proposalId: first.id },
      },
      ws,
    );
    expect(firstPreview.diffPreview.startsWith('+ experience')).toBe(true);
    expect(h.apply(firstPreview).applied).toBe(true);
    const entries = h.experienceStore.listForWorkspace(ws);
    expect(entries).toHaveLength(1);
    const existing = entries[0]!;

    h.episodeStore.clear(ws);
    appendRejectEpisodes(h, ws, ['e5', 'e6', 'e7', 'e8']);
    const minedNext = await h.proposalService.mine({ workspaceIds: [ws] });
    const second = minedNext.created.find(
      (p) => p.kind === 'experience_candidate' && p.workspaceId === ws,
    )!;
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Adopt new evidence',
        payload: { proposalId: second.id },
      },
      ws,
    );
    expect(preview.diffPreview).toContain(`~ experience ${existing.id}`);
    expect(preview.diffPreview).not.toContain('+ experience');
    h.experienceStore.setStatus(existing.id, 'disabled');
    expect(() => h.apply(preview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(h.experienceStore.get(existing.id).status).toBe('disabled');
    expect(h.experienceStore.get(existing.id).evidenceEpisodeIds).toEqual(
      existing.evidenceEpisodeIds,
    );
    expect(h.proposalService.get(second.id).status).toBe('pending');

    const fresh = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Adopt seeing disabled',
        payload: { proposalId: second.id },
      },
      ws,
    );
    expect(fresh.diffPreview).not.toContain('status: disabled -> active');
    expect(h.apply(fresh).applied).toBe(true);
    const updated = h.experienceStore.get(existing.id);
    expect(updated.status).toBe('disabled');
    expect(updated.evidenceEpisodeIds).toEqual(['e5', 'e6', 'e7', 'e8']);
  });

  it('previews no-write when matching content and evidence already exist', async () => {
    const h = createApplyHarness();
    const ws = 'ws-c';
    addWorkspace(h, ws);
    h.state.settings.policies = [];
    appendRejectEpisodes(h, ws, ['e1', 'e2', 'e3', 'e4']);
    const mined = await h.proposalService.mine({ workspaceIds: [ws] });
    const candidate = mined.created.find(
      (p) => p.kind === 'experience_candidate' && p.workspaceId === ws,
    )!;
    const de = candidate.draftExperience!;
    const entry = h.experienceStore.upsert({
      workspaceId: ws,
      eventKinds: de.eventKinds,
      ...(de.prSignals !== undefined ? { prSignals: de.prSignals } : {}),
      title: de.title,
      guidance: de.guidance,
      evidenceEpisodeIds: [...(de.evidenceEpisodeIds ?? [])],
      status: 'disabled',
    });
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Adopt duplicate',
        payload: { proposalId: candidate.id },
      },
      ws,
    );
    expect(preview.diffPreview.startsWith(`= experience ${entry.id}`)).toBe(
      true,
    );
    expect(preview.diffPreview).toContain('no write');
    expect(preview.diffPreview).toContain('status: disabled');
    expect(h.apply(preview).applied).toBe(true);
    const unchanged = h.experienceStore.get(entry.id);
    expect(unchanged.status).toBe('disabled');
    expect(unchanged.evidenceEpisodeIds).toEqual(entry.evidenceEpisodeIds);
    expect(h.proposalService.get(candidate.id).status).toBe('accepted');
  });

  it('allows rollback to off mode and shared-scope prior grants', async () => {
    const h = createApplyHarness();
    h.state.settings.policies = [
      makePolicy({
        id: 'p-off',
        workspaceIds: ['ws-a'],
        eventKinds: ['turn_completed'],
        instructions: '',
        mode: 'off',
        allowedActions: ['dismiss_event'],
      }),
    ];
    h.state.revision++;
    appendAcceptedDismissEpisodes(h, 'ws-a', ['o1', 'o2', 'o3', 'o4']);
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const update = mined.created.find(
      (p) => p.kind === 'update_policy' && p.targetPolicyId === 'p-off',
    )!;
    expect(update).toBeTruthy();
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Raise off to assist',
        payload: { proposalId: update.id },
      },
      'ws-a',
    );
    expect(h.apply(preview).applied).toBe(true);
    expect(h.state.settings.policies.find((p) => p.id === 'p-off')?.mode).toBe(
      'assist',
    );
    const rollback = await h.propose(
      {
        kind: 'proposal',
        operation: 'rollback_policy',
        summary: 'Restore off',
        payload: { proposalId: update.id },
      },
      'ws-a',
    );
    expect(rollback.operation).toBe('rollback_policy');
    expect(h.apply(rollback).applied).toBe(true);
    expect(h.state.settings.policies.find((p) => p.id === 'p-off')?.mode).toBe(
      'off',
    );

    const h2 = createApplyHarness();
    h2.state.settings.policies = [
      makePolicy({
        id: 'p-off',
        workspaceIds: ['ws-a'],
        eventKinds: ['turn_completed'],
        instructions: '',
        mode: 'off',
        allowedActions: ['dismiss_event'],
      }),
    ];
    h2.state.revision++;
    appendAcceptedDismissEpisodes(h2, 'ws-a', ['o1', 'o2', 'o3', 'o4']);
    const mined2 = await h2.proposalService.mine({ workspaceIds: ['ws-a'] });
    const update2 = mined2.created.find(
      (p) => p.kind === 'update_policy' && p.targetPolicyId === 'p-off',
    )!;
    h2.proposalService.decide(update2.id, {
      settingsRevision: h2.state.revision,
      choice: 'accept',
      expectedReplayId: update2.replaySummary.id!,
    });
    const direct = h2.proposalService.rollback(update2.id, {
      settingsRevision: h2.state.revision,
    });
    expect(direct.proposal.status).toBe('rolled_back');
    expect(h2.state.settings.policies.find((p) => p.id === 'p-off')?.mode).toBe(
      'off',
    );

    const h3 = createApplyHarness();
    h3.state.settings.policies = [
      makePolicy({
        id: 'p-tight',
        workspaceIds: ['ws-a'],
        eventKinds: ['turn_completed'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['dismiss_event', 'defer'],
      }),
    ];
    h3.state.revision++;
    appendRejectEpisodes(h3, 'ws-a', ['r1', 'r2'], {
      policyIds: ['p-tight'],
    });
    const mined3 = await h3.proposalService.mine({ workspaceIds: ['ws-a'] });
    const tighten = mined3.created.find(
      (p) => p.kind === 'tighten_policy' && p.targetPolicyId === 'p-tight',
    )!;
    const adopt = await h3.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Tighten p-tight',
        payload: { proposalId: tighten.id },
      },
      'ws-a',
    );
    expect(h3.apply(adopt).applied).toBe(true);
    expect(
      h3.state.settings.policies.find((p) => p.id === 'p-tight')
        ?.allowedActions,
    ).toEqual(['defer']);
    h3.state.settings.policies.push(
      makePolicy({
        id: 'p-shared',
        workspaceIds: ['ws-a'],
        eventKinds: ['turn_completed'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer'],
      }),
    );
    h3.state.revision++;
    const restore = await h3.propose(
      {
        kind: 'proposal',
        operation: 'rollback_policy',
        summary: 'Restore p-tight',
        payload: { proposalId: tighten.id },
      },
      'ws-a',
    );
    expect(h3.apply(restore).applied).toBe(true);
    expect(
      h3.state.settings.policies.find((p) => p.id === 'p-tight')
        ?.allowedActions,
    ).toEqual(['dismiss_event', 'defer']);
  });

  it('tracks deleted experience IDs beyond the model input slice', async () => {
    let deletedId = '';
    const h = createApplyHarness({
      onModel: () => {
        if (deletedId) {
          h.experienceStore.delete(deletedId);
          deletedId = '';
        }
      },
    });
    const base = h.state.nowMs;
    const entry = h.experienceStore.upsert({
      workspaceId: 'ws-a',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      title: 'Old',
      guidance: 'Old guidance',
      evidenceEpisodeIds: ['ep-a-rej-0'],
      status: 'disabled',
    });
    deletedId = entry.id;
    for (let i = 1; i <= 30; i++) {
      h.state.nowMs = base + i * 1_000;
      h.experienceStore.upsert({
        workspaceId: 'ws-a',
        eventKinds: ['turn_completed'],
        title: `Newer ${i}`,
        guidance: 'Guidance',
        evidenceEpisodeIds: ['ep-a-rej-0'],
      });
    }
    h.state.nowMs = base + 31_000;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'update_experience',
          summary: 'Edit deleted old experience',
          payload: {
            id: entry.id,
            workspaceId: 'ws-a',
            eventKinds: ['turn_completed'],
            title: 'Updated',
            guidance: 'New',
            evidenceEpisodeIds: ['ep-a-rej-0'],
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(h.agent.pendingCount()).toBe(0);
    expect(
      h.experienceStore
        .listForWorkspace('ws-a')
        .some((item) => item.id === entry.id),
    ).toBe(false);
  });

  it('handles full and partial edits with runtime playbooks on both rollback paths', async () => {
    const setup = () => {
      const h = createApplyHarness();
      const ws = 'ws-c';
      addWorkspace(h, ws);
      h.state.settings.policies = [
        makePolicy({
          id: 'p-playbook',
          workspaceIds: [ws],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi', 'conflict'],
          instructions: '',
          mode: 'assist',
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['maintain_pr'],
        }),
      ];
      h.state.revision++;
      for (let i = 0; i < 2; i++) {
        h.episodeStore.append({
          id: `ep-pb-${i}`,
          source: 'live',
          workspaceId: ws,
          correlationKey: `corr-pb-${i}`,
          eventKind: 'pr_attention',
          prSignals: ['failingCi'],
          sessionOwnership: 'developer',
          hadActiveWatch: false,
          proposedAction: 'dispatch_playbook',
          proposedPlaybook: 'maintain_pr',
          policyIds: ['p-playbook'],
          humanAction: 'reject',
          outcome: 'escalated',
          summary: `Rejected playbook ${i}`,
          recordedAt: h.state.nowMs - 1_000 + i,
        });
      }
      return h;
    };
    for (const mode of ['full', 'partial'] as const) {
      const h = setup();
      const ws = 'ws-c';
      const original = structuredClone(h.state.settings.policies[0]!);
      const mined = await h.proposalService.mine({ workspaceIds: [ws] });
      const tighten = mined.created.find(
        (p) => p.kind === 'tighten_policy' && p.targetPolicyId === 'p-playbook',
      )!;
      expect(tighten.draftPolicy?.allowedPlaybooks).toEqual(['maintain_pr']);
      const editedPolicy =
        mode === 'full'
          ? { ...tighten.draftPolicy!, name: 'Rename' }
          : { name: 'Rename' };
      const preview = await h.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Rename runtime playbook policy',
          payload: { proposalId: tighten.id, editedPolicy },
        },
        ws,
      );
      expect(preview.diffPreview).toContain('name:');
      expect(h.apply(preview).applied).toBe(true);
      expect(
        h.state.settings.policies.find((p) => p.id === 'p-playbook')
          ?.allowedPlaybooks,
      ).toEqual(['maintain_pr']);
      if (mode === 'full') {
        const rollback = await h.propose(
          {
            kind: 'proposal',
            operation: 'rollback_policy',
            summary: 'Restore playbook policy',
            payload: { proposalId: tighten.id },
          },
          ws,
        );
        expect(h.apply(rollback).applied).toBe(true);
      } else {
        const rolled = h.proposalService.rollback(tighten.id, {
          settingsRevision: h.state.revision,
        });
        expect(rolled.proposal.status).toBe('rolled_back');
      }
      expect(
        h.state.settings.policies.find((p) => p.id === 'p-playbook'),
      ).toEqual(original);
    }
    const h = setup();
    const ws = 'ws-c';
    const mined = await h.proposalService.mine({ workspaceIds: [ws] });
    const tighten = mined.created.find(
      (p) => p.kind === 'tighten_policy' && p.targetPolicyId === 'p-playbook',
    )!;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Add unauthorized playbook',
          payload: {
            proposalId: tighten.id,
            editedPolicy: {
              name: 'Rename',
              allowedPlaybooks: ['maintain_pr', 'resolve_pr_conflict'],
            },
          },
        },
        ws,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects enabled policies without any effective action', async () => {
    const h = createApplyHarness();
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-b'] });
    const created = mined.created.find(
      (p) => p.kind === 'create_policy' && p.workspaceId === 'ws-b',
    )!;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Adopt empty policy',
          payload: {
            proposalId: created.id,
            editedPolicy: { allowedActions: [] },
          },
        },
        'ws-b',
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Create empty policy',
          payload: {
            policy: makePolicy({
              id: 'p-empty',
              workspaceIds: ['ws-a'],
              allowedActions: [],
            }),
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const h2 = createApplyHarness();
    h2.state.settings.policies = [
      makePolicy({
        id: 'p-only-defer',
        workspaceIds: ['ws-a'],
        eventKinds: ['turn_completed'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer'],
      }),
    ];
    h2.state.revision++;
    appendAcceptedDismissEpisodes(h2, 'ws-a', ['u1', 'u2', 'u3', 'u4']);
    const mined2 = await h2.proposalService.mine({ workspaceIds: ['ws-a'] });
    const update = mined2.created.find(
      (p) => p.kind === 'update_policy' && p.targetPolicyId === 'p-only-defer',
    )!;
    await expect(
      h2.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Adopt empty update',
          payload: {
            proposalId: update.id,
            editedPolicy: { allowedActions: [] },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    const disable = await h2.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Disable policy explicitly',
        payload: {
          policy: {
            ...h2.state.settings.policies[0]!,
            enabled: false,
            allowedActions: [],
          },
        },
      },
      'ws-a',
    );
    expect(h2.apply(disable).applied).toBe(true);
    expect(
      h2.state.settings.policies.find((p) => p.id === 'p-only-defer')?.enabled,
    ).toBe(false);
  });

  it('ignores empty PR signal combinations but keeps real multi-signal protection', async () => {
    const h = createApplyHarness();
    h.state.settings.policies = [
      makePolicy({
        id: 'p-a',
        workspaceIds: ['ws-a'],
        eventKinds: ['pr_attention'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer'],
      }),
      makePolicy({
        id: 'p-b',
        workspaceIds: ['ws-a'],
        eventKinds: ['pr_attention'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer', 'escalate_human'],
      }),
      makePolicy({
        id: 'p-c',
        workspaceIds: ['ws-a'],
        eventKinds: ['pr_attention'],
        prSignals: [...PENDING_SIGNALS],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer'],
      }),
    ];
    h.state.revision++;
    const disable = await h.propose(
      {
        kind: 'proposal',
        operation: 'disable_policy',
        summary: 'Disable A',
        payload: { policyId: 'p-a' },
      },
      'ws-a',
    );
    expect(disable.operation).toBe('disable_policy');

    const h2 = createApplyHarness();
    h2.state.settings.policies = [
      makePolicy({
        id: 'p-a',
        workspaceIds: ['ws-a'],
        eventKinds: ['pr_attention'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer'],
      }),
      makePolicy({
        id: 'p-b',
        workspaceIds: ['ws-a'],
        eventKinds: ['pr_attention'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer', 'escalate_human'],
      }),
      makePolicy({
        id: 'p-c',
        workspaceIds: ['ws-a'],
        eventKinds: ['pr_attention'],
        prSignals: PENDING_SIGNALS.filter((signal) => signal !== 'behind'),
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer'],
      }),
    ];
    h2.state.revision++;
    await expect(
      h2.propose(
        {
          kind: 'proposal',
          operation: 'disable_policy',
          summary: 'Disable A',
          payload: { policyId: 'p-a' },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const h3 = createApplyHarness();
    h3.state.settings.mode = 'automatic';
    h3.state.settings.policies = [
      makePolicy({
        id: 'p-auto',
        workspaceIds: ['ws-a'],
        eventKinds: ['pr_attention'],
        instructions: '',
        mode: 'automatic',
        allowedActions: ['defer', 'escalate_human'],
      }),
    ];
    h3.state.revision++;
    const wildcard = await h3.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Add wildcard automatic rule',
        payload: {
          policy: makePolicy({
            id: 'p-new-wildcard',
            workspaceIds: ['ws-a'],
            eventKinds: ['pr_attention'],
            instructions: '',
            mode: 'automatic',
            allowedActions: ['defer'],
          }),
        },
      },
      'ws-a',
    );
    expect(wildcard.operation).toBe('upsert_policy');
    const explicit = await h3.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Add explicit automatic rule',
        payload: {
          policy: makePolicy({
            id: 'p-new-explicit',
            workspaceIds: ['ws-a'],
            eventKinds: ['pr_attention'],
            prSignals: [...PENDING_SIGNALS],
            instructions: '',
            mode: 'automatic',
            allowedActions: ['defer'],
          }),
        },
      },
      'ws-a',
    );
    expect(explicit.operation).toBe('upsert_policy');
  });

  it('treats reordered policy arrays as a no-op edit', async () => {
    const h = createApplyHarness();
    h.state.settings.policies = [
      makePolicy({
        id: 'p-order',
        workspaceIds: ['ws-a'],
        eventKinds: ['turn_completed'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['escalate_human', 'defer'],
      }),
    ];
    h.state.revision++;
    const revision = h.state.revision;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Reorder actions',
          payload: {
            policy: {
              ...h.state.settings.policies[0]!,
              allowedActions: ['defer', 'escalate_human'],
            },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(h.state.revision).toBe(revision);
    expect(h.agent.pendingCount()).toBe(0);
  });

  it('rejects experience updates that would drop newer live evidence', async () => {
    const h = createApplyHarness();
    const ws = 'ws-c';
    addWorkspace(h, ws);
    h.state.settings.policies = [];
    appendRejectEpisodes(h, ws, ['e1', 'e2', 'e3', 'e4']);
    const mined = await h.proposalService.mine({ workspaceIds: [ws] });
    const candidate = mined.created.find(
      (p) => p.kind === 'experience_candidate' && p.workspaceId === ws,
    )!;
    const de = candidate.draftExperience!;
    appendRejectEpisodes(h, ws, ['e5', 'e6', 'e7', 'e8']);
    h.experienceStore.upsert({
      workspaceId: ws,
      eventKinds: de.eventKinds,
      ...(de.prSignals !== undefined ? { prSignals: [...de.prSignals] } : {}),
      title: de.title,
      guidance: de.guidance,
      evidenceEpisodeIds: ['e5', 'e6', 'e7', 'e8'],
      status: 'active',
    });
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Drop newer evidence',
          payload: { proposalId: candidate.id },
        },
        ws,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
});
