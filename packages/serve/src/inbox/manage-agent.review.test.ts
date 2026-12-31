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

function appendRejectedDismissEpisodes(
  h: ReturnType<typeof createApplyHarness>,
) {
  for (let i = 0; i < 4; i++) {
    h.episodeStore.append({
      id: `ep-tighten-${i}`,
      source: 'live',
      workspaceId: 'ws-a',
      correlationKey: `corr-tighten-${i}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      policyIds: ['pol-existing'],
      humanAction: 'reject',
      outcome: 'escalated',
      summary: `Rejected dismiss ${i}`,
      recordedAt: h.state.nowMs - 1_000 + i,
    });
  }
}

async function mineTighten(h: ReturnType<typeof createApplyHarness>) {
  appendRejectedDismissEpisodes(h);
  const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
  const tighten = mined.created.find(
    (p) => p.kind === 'tighten_policy' && p.targetPolicyId === 'pol-existing',
  );
  expect(tighten).toBeTruthy();
  return tighten!;
}

describe('createInboxManageAgent - review regressions', () => {
  it('keeps stale previews rejected after evidence disappears and returns', async () => {
    const h = createApplyHarness();
    const tighten = await mineTighten(h);
    const policyPreview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Apply tighten',
        payload: { proposalId: tighten.id },
      },
      'ws-a',
    );
    const modePreview = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Observe',
      payload: { mode: 'observe' },
    });
    const wsEpisodes = h.episodeStore.list({
      workspaceId: 'ws-a',
      limit: 100,
    }).items;
    expect(wsEpisodes.length).toBeGreaterThanOrEqual(6);
    h.episodeStore.clear('ws-a');
    expect(
      h.episodeStore.list({ workspaceId: 'ws-a', limit: 100 }).items,
    ).toEqual([]);
    const revision = h.state.revision;
    expect(() => h.apply(policyPreview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(() => h.apply(modePreview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(h.state.revision).toBe(revision);
    for (const episode of wsEpisodes) h.episodeStore.append(episode);
    expect(
      h.episodeStore.list({ workspaceId: 'ws-a', limit: 100 }).items,
    ).toEqual(wsEpisodes);
    expect(() => h.apply(modePreview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(() => h.apply(policyPreview)).toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect(h.state.revision).toBe(revision);
    expect(h.state.settings.mode).toBe('assist');
    expect(
      h.state.settings.policies.find((p) => p.id === 'pol-existing')?.enabled,
    ).toBe(true);
  });

  it('rolls back a policy disabled by an edited proposal acceptance', async () => {
    const h = createApplyHarness();
    const original = structuredClone(
      h.state.settings.policies.find((p) => p.id === 'pol-existing')!,
    );
    const tighten = await mineTighten(h);
    const editedPolicy = {
      ...tighten.draftPolicy!,
      enabled: false,
    };
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Accept disabled tighten',
        payload: { proposalId: tighten.id, editedPolicy },
      },
      'ws-a',
    );
    expect(h.apply(preview).applied).toBe(true);
    const disabled = h.state.settings.policies.find(
      (p) => p.id === 'pol-existing',
    )!;
    expect(disabled.enabled).toBe(false);
    const rollback = await h.propose(
      {
        kind: 'proposal',
        operation: 'rollback_policy',
        summary: 'Restore original policy',
        payload: { proposalId: tighten.id },
      },
      'ws-a',
    );
    expect(rollback.operation).toBe('rollback_policy');
    expect(rollback.diffPreview).toContain('workspaces: ws-a');
    expect(h.apply(rollback).applied).toBe(true);
    expect(
      h.state.settings.policies.find((p) => p.id === 'pol-existing'),
    ).toEqual(original);
  });

  it('returns 409 when registered management targets are missing', async () => {
    const h = createApplyHarness();
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'disable_policy',
          summary: 'Disable missing',
          payload: { policyId: 'pol-missing' },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 409 });
    for (const operation of ['apply_proposal', 'rollback_policy'] as const) {
      await expect(
        h.propose(
          {
            kind: 'proposal',
            operation,
            summary: 'Missing proposal',
            payload: { proposalId: 'prop-missing' },
          },
          'ws-a',
        ),
      ).rejects.toMatchObject({ status: 409 });
    }
    expect(() =>
      h.agent.apply({ proposalId: 'mgmt-missing', settingsRevision: 10 }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    const mode = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Pause',
      payload: { mode: 'off' },
    });
    expect(h.apply(mode).applied).toBe(true);
  });

  it('allows switching off with an empty workspace configuration', async () => {
    const h = createApplyHarness();
    h.state.settings.workspaceIds = [];
    h.state.settings.policies = [];
    h.state.revision++;
    const preview = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Disable inbox',
      payload: { mode: 'off' },
    });
    expect(preview.replayReport?.workspaceIds).toEqual([]);
    expect(preview.replayReport?.sampleCount).toBe(0);
    expect(h.apply(preview).applied).toBe(true);
    expect(h.state.settings.mode).toBe('off');
    expect(h.state.settings.workspaceIds).toEqual([]);
  });

  it('shows affected workspaces in modified and disabled shared policy previews', async () => {
    const h = createApplyHarness();
    const single = await h.propose(
      {
        kind: 'proposal',
        operation: 'disable_policy',
        summary: 'Disable',
        payload: { policyId: 'pol-existing' },
      },
      'ws-a',
    );
    expect(single.diffPreview).toContain('workspaces: ws-a');
    expect(single.diffPreview).not.toContain('workspaces: ws-a, ws-b');
    h.state.settings.policies = [
      makePolicy({ workspaceIds: ['ws-a', 'ws-b'] }),
    ];
    h.state.revision++;
    const shared = await h.propose({
      kind: 'proposal',
      operation: 'disable_policy',
      summary: 'Disable',
      payload: { policyId: 'pol-existing' },
    });
    expect(shared.diffPreview).toContain('workspaces: ws-a, ws-b');
    const edit = await h.propose({
      kind: 'proposal',
      operation: 'upsert_policy',
      summary: 'Edit shared policy',
      payload: {
        policy: {
          ...h.state.settings.policies[0]!,
          mode: 'observe',
        },
      },
    });
    expect(edit.diffPreview).toContain('workspaces: ws-a, ws-b');
    expect(edit.diffPreview).toContain('mode: assist -> observe');
  });

  it('rejects malformed new policy IDs while matching legacy IDs exactly', async () => {
    const h = createApplyHarness();
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Create bad id',
          payload: {
            policy: makePolicy({ id: 'pol ', workspaceIds: ['ws-a'] }),
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 400 });
    h.state.settings.policies.push(
      makePolicy({ id: 'pol ', workspaceIds: ['ws-a'] }),
    );
    h.state.revision++;
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'disable_policy',
        summary: 'Disable legacy',
        payload: { policyId: 'pol ' },
      },
      'ws-a',
    );
    expect(preview.operation).toBe('disable_policy');
    expect(h.apply(preview).applied).toBe(true);
    expect(
      h.state.settings.policies.find((p) => p.id === 'pol ')?.enabled,
    ).toBe(false);
  });

  it('reuses the authorized episode snapshot within preview and confirmation', async () => {
    const h = createApplyHarness();
    const tighten = await mineTighten(h);
    let calls = 0;
    const originalList = h.episodeStore.list.bind(h.episodeStore);
    h.episodeStore.list = (input) => {
      calls++;
      return originalList(input);
    };
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Apply tighten',
        payload: { proposalId: tighten.id },
      },
      'ws-a',
    );
    expect(calls).toBe(3);
    calls = 0;
    expect(h.apply(preview).applied).toBe(true);
    expect(calls).toBe(2);
  });

  it('merges a partial editedPolicy patch over a create_policy draft', async () => {
    const h = createApplyHarness();
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-b'] });
    const created = mined.created.find(
      (p) => p.kind === 'create_policy' && p.workspaceId === 'ws-b',
    )!;
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Set observe mode',
        payload: { proposalId: created.id, editedPolicy: { mode: 'observe' } },
      },
      'ws-b',
    );
    expect(preview.replayReport).toBeDefined();
    expect(h.apply(preview).applied).toBe(true);
    const draft = created.draftPolicy!;
    const saved = h.state.settings.policies.find((p) => p.id === draft.id)!;
    expect(saved).toEqual({ ...draft, mode: 'observe' });
  });

  it('rejects editing an experience deleted while the model was running', async () => {
    let deletedId = '';
    const h = createApplyHarness({
      onModel: () => {
        if (deletedId) {
          h.experienceStore.delete(deletedId);
          deletedId = '';
        }
      },
    });
    const entry = h.experienceStore.upsert({
      workspaceId: 'ws-a',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      title: 'CI',
      guidance: 'Check',
      evidenceEpisodeIds: ['ep-a-rej-0'],
      status: 'disabled',
    });
    deletedId = entry.id;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'update_experience',
          summary: 'Edit deleted experience',
          payload: {
            id: entry.id,
            workspaceId: 'ws-a',
            eventKinds: ['turn_completed'],
            title: 'Updated',
            guidance: 'New guidance',
            evidenceEpisodeIds: ['ep-a-rej-0'],
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(h.experienceStore.list({ workspaceId: 'ws-a' })).toEqual([]);
    expect(h.agent.pendingCount()).toBe(0);
    const added = await h.propose(
      {
        kind: 'proposal',
        operation: 'update_experience',
        summary: 'Create experience',
        payload: {
          workspaceId: 'ws-a',
          eventKinds: ['turn_completed'],
          title: 'New',
          guidance: 'Guidance',
          evidenceEpisodeIds: ['ep-a-rej-0'],
        },
      },
      'ws-a',
    );
    expect(h.apply(added).applied).toBe(true);
  });

  it('allows removing pr_attention and its signal filter without widening', async () => {
    const h = createApplyHarness();
    const base = makePolicy({
      id: 'p-both',
      workspaceIds: ['ws-a'],
      eventKinds: ['turn_completed', 'pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      allowedActions: ['defer'],
    });
    h.state.settings.policies = [structuredClone(base)];
    h.state.revision++;
    const withoutSignals = { ...base };
    delete withoutSignals.prSignals;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Widen filter',
          payload: {
            policy: {
              ...withoutSignals,
              eventKinds: ['turn_completed', 'pr_attention'],
            },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    const narrowed = {
      ...withoutSignals,
      eventKinds: ['turn_completed'],
    };
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Remove pr_attention',
        payload: { policy: narrowed },
      },
      'ws-a',
    );
    expect(h.apply(preview).applied).toBe(true);
    const saved = h.state.settings.policies.find((p) => p.id === 'p-both')!;
    expect(saved.eventKinds).toEqual(['turn_completed']);
    expect(saved.prSignals).toBeUndefined();
  });

  it('does not block disable or rollback for PR merge status signals', async () => {
    for (const signal of ['merged', 'mergeReady'] as const) {
      const h = createApplyHarness();
      h.state.visible.add('ws-c');
      h.state.settings.workspaceIds = ['ws-a', 'ws-b', 'ws-c'];
      h.state.settings.policies = [];
      h.state.revision++;
      for (let i = 0; i < 4; i++) {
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
          summary: `Accepted defer ${i}`,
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
      h.proposalService.decide(created.id, {
        settingsRevision: h.state.revision,
        choice: 'accept',
        expectedReplayId: created.replaySummary.id!,
      });
      h.state.settings.policies.push(
        makePolicy({
          id: `p-${signal}`,
          workspaceIds: ['ws-c'],
          eventKinds: ['pr_attention'],
          prSignals: [signal],
          instructions: '',
          mode: 'assist',
          allowedActions: ['defer', 'dismiss_event'],
        }),
      );
      h.state.revision++;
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
      expect(h.state.settings.policies.map((p) => p.id)).toEqual([
        `p-${signal}`,
      ]);
    }
  });

  it('rejects an edited proposal identical to the current policy without consuming it', async () => {
    const h = createApplyHarness();
    h.state.settings.policies = [
      makePolicy({
        id: 'pol-existing',
        workspaceIds: ['ws-a'],
        eventKinds: ['turn_completed'],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer'],
      }),
    ];
    h.state.revision++;
    for (let i = 0; i < 4; i++) {
      h.episodeStore.append({
        id: `ep-update-${i}`,
        source: 'live',
        workspaceId: 'ws-a',
        correlationKey: `corr-update-${i}`,
        eventKind: 'turn_completed',
        prSignals: [],
        sessionOwnership: 'developer',
        hadActiveWatch: false,
        proposedAction: 'dismiss_event',
        humanAction: 'accept',
        outcome: 'completed',
        summary: `Accepted dismiss ${i}`,
        recordedAt: h.state.nowMs - 4_000 + i,
      });
    }
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const update = mined.created.find(
      (p) => p.kind === 'update_policy' && p.targetPolicyId === 'pol-existing',
    )!;
    expect(update.kind).toBe('update_policy');
    const mode = await h.propose({
      kind: 'proposal',
      operation: 'patch_mode',
      summary: 'Observe',
      payload: { mode: 'observe' },
    });
    const revision = h.state.revision;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'No-op edit',
          payload: {
            proposalId: update.id,
            editedPolicy: { allowedActions: ['defer'] },
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(h.proposalService.get(update.id).status).toBe('pending');
    expect(h.state.revision).toBe(revision);
    expect(h.apply(mode).applied).toBe(true);
  });
});
