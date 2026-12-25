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
import { assertDraftPolicyNoEscalation } from './policy-proposals.js';

afterEach(cleanupApplyHarnessDirs);

function appendAcceptDismiss(
  h: ReturnType<typeof createApplyHarness>,
  ws: string,
  ids: string[],
  policyIds: string[] = [],
) {
  for (let i = 0; i < ids.length; i++) {
    h.episodeStore.append({
      id: ids[i]!,
      source: 'live',
      workspaceId: ws,
      correlationKey: `corr-${ids[i]}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      humanAction: 'accept',
      outcome: 'completed',
      summary: `Accept ${ids[i]}`,
      recordedAt: h.state.nowMs - 5_000 + i,
      policyIds,
    });
  }
}

function appendRejectDismiss(
  h: ReturnType<typeof createApplyHarness>,
  ws: string,
  ids: string[],
  policyIds: string[] = [],
) {
  for (let i = 0; i < ids.length; i++) {
    h.episodeStore.append({
      id: ids[i]!,
      source: 'live',
      workspaceId: ws,
      correlationKey: `corr-${ids[i]}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      humanAction: 'reject',
      outcome: 'escalated',
      summary: `Reject ${ids[i]}`,
      recordedAt: h.state.nowMs - 5_000 + i,
      policyIds,
    });
  }
}

describe('createInboxManageAgent - third review regressions', () => {
  it('rejects tighten edits that remove the last effective action', async () => {
    const h = createApplyHarness();
    const a = makePolicy({
      id: 'p-a',
      workspaceIds: ['ws-a'],
      eventKinds: ['turn_completed'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['dismiss_event', 'defer'],
    });
    const b = makePolicy({
      id: 'p-b',
      workspaceIds: ['ws-a'],
      eventKinds: ['turn_completed'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['dismiss_event'],
    });
    h.state.settings.policies = [structuredClone(a), structuredClone(b)];
    h.state.revision++;
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'tighten_policy',
        workspaceId: 'ws-a',
        draftPolicy: { ...a, allowedActions: ['defer'] },
        currentSettings: h.state.settings,
        isWorkspaceVisible: (ws) => h.state.visible.has(ws),
        targetPolicy: a,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Remove dismiss from A',
          payload: { policy: { ...a, allowedActions: ['defer'] } },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const h2 = createApplyHarness();
    const playbook = makePolicy({
      id: 'p-playbook',
      workspaceIds: ['ws-a'],
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['dispatch_playbook'],
      allowedPlaybooks: ['maintain_pr'],
    });
    h2.state.settings.policies = [structuredClone(playbook)];
    h2.state.revision++;
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'tighten_policy',
        workspaceId: 'ws-a',
        draftPolicy: { ...playbook, allowedPlaybooks: [] },
        currentSettings: h2.state.settings,
        isWorkspaceVisible: (ws) => h2.state.visible.has(ws),
        targetPolicy: playbook,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    await expect(
      h2.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Clear playbooks',
          payload: { policy: { ...playbook, allowedPlaybooks: [] } },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects pr_attention filters with no pending runtime signal', async () => {
    for (const signals of [
      ['merged'],
      ['mergeReady'],
      ['merged', 'mergeReady'],
    ] as const) {
      const h = createApplyHarness();
      await expect(
        h.propose(
          {
            kind: 'proposal',
            operation: 'upsert_policy',
            summary: 'Dead filter',
            payload: {
              policy: makePolicy({
                id: 'p-dead',
                workspaceIds: ['ws-a'],
                eventKinds: ['pr_attention'],
                prSignals: [...signals],
                instructions: '',
                mode: 'assist',
                allowedActions: ['defer'],
              }),
            },
          },
          'ws-a',
        ),
      ).rejects.toMatchObject({ status: 403 });
    }
    const h = createApplyHarness();
    const mixed = makePolicy({
      id: 'p-mixed',
      workspaceIds: ['ws-a'],
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi', 'merged'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer'],
    });
    h.state.settings.policies = [structuredClone(mixed)];
    h.state.revision++;
    const keep = await h
      .propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Tighten to dead filter',
          payload: { policy: { ...mixed, prSignals: ['merged'] } },
        },
        'ws-a',
      )
      .catch((err) => err);
    expect(keep).toMatchObject({ status: 403 });
  });

  it('rejects actions that can never apply to the policy events or session', async () => {
    const h = createApplyHarness();
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Dismiss on PR',
          payload: {
            policy: makePolicy({
              id: 'p-dismiss',
              workspaceIds: ['ws-a'],
              eventKinds: ['pr_attention'],
              prSignals: ['failingCi'],
              instructions: '',
              mode: 'assist',
              allowedActions: ['dismiss_event'],
            }),
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const h2 = createApplyHarness();
    h2.state.settings.session = {
      ...h2.state.settings.session,
      allowCreate: true,
      useWorktree: false,
      strategy: 'existing_only',
    };
    h2.state.revision++;
    await expect(
      h2.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Unusable create_session',
          payload: {
            policy: makePolicy({
              id: 'p-create',
              workspaceIds: ['ws-a'],
              eventKinds: ['pr_attention'],
              prSignals: ['failingCi'],
              instructions: '',
              mode: 'assist',
              allowedActions: ['create_session'],
            }),
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    h2.state.settings.session = {
      ...h2.state.settings.session,
      strategy: 'prefer_existing',
    };
    h2.state.revision++;
    await expect(
      h2.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Prefer-existing cannot create',
          payload: {
            policy: makePolicy({
              id: 'p-create',
              workspaceIds: ['ws-a'],
              eventKinds: ['pr_attention'],
              prSignals: ['failingCi'],
              instructions: '',
              mode: 'assist',
              allowedActions: ['create_session'],
            }),
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    h2.state.settings.session = {
      ...h2.state.settings.session,
      strategy: 'new_per_case',
    };
    h2.state.revision++;
    const usable = await h2.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Usable create_session',
        payload: {
          policy: makePolicy({
            id: 'p-create',
            workspaceIds: ['ws-a'],
            eventKinds: ['pr_attention'],
            prSignals: ['failingCi'],
            instructions: '',
            mode: 'assist',
            allowedActions: ['create_session'],
          }),
        },
      },
      'ws-a',
    );
    expect(usable.operation).toBe('upsert_policy');
  });

  it('ignores human-only events when disabling policies', async () => {
    for (const humanKind of [
      'question_asked',
      'permission_requested',
      'pr_ready_to_merge',
      'daemon_issue',
    ] as const) {
      const h = createApplyHarness();
      const a = makePolicy({
        id: 'p-a',
        workspaceIds: ['ws-a'],
        eventKinds: ['turn_completed', humanKind],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer'],
      });
      const b = makePolicy({
        id: 'p-b',
        workspaceIds: ['ws-a'],
        eventKinds: [humanKind],
        instructions: '',
        mode: 'assist',
        allowedActions: ['defer', 'escalate_human'],
      });
      h.state.settings.policies = [structuredClone(a), structuredClone(b)];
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
      const updateDisable = await h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Disable A via edit',
          payload: { policy: { ...a, enabled: false } },
        },
        'ws-a',
      );
      expect(updateDisable.operation).toBe('upsert_policy');
    }
    const h = createApplyHarness();
    const a = makePolicy({
      id: 'p-a',
      workspaceIds: ['ws-a'],
      eventKinds: ['turn_completed', 'turn_errored'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer'],
    });
    const b = makePolicy({
      id: 'p-b',
      workspaceIds: ['ws-a'],
      eventKinds: ['turn_errored'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['defer', 'escalate_human'],
    });
    h.state.settings.policies = [structuredClone(a), structuredClone(b)];
    h.state.revision++;
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'disable_policy',
          summary: 'Disable executable overlap',
          payload: { policyId: 'p-a' },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('preserves retained complete_case on edits and rollback but rejects new grants', async () => {
    const setup = () => {
      const h = createApplyHarness();
      h.state.settings.policies = [
        makePolicy({
          id: 'p-complete',
          workspaceIds: ['ws-a'],
          eventKinds: ['turn_completed'],
          instructions: '',
          mode: 'assist',
          allowedActions: ['complete_case', 'defer', 'dismiss_event'],
        }),
      ];
      h.state.revision++;
      appendRejectDismiss(h, 'ws-a', ['r1', 'r2', 'r3', 'r4'], ['p-complete']);
      return h;
    };
    for (const mode of ['full', 'partial', 'none'] as const) {
      const h = setup();
      const original = structuredClone(h.state.settings.policies[0]!);
      const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
      const tighten = mined.created.find(
        (p) => p.kind === 'tighten_policy' && p.targetPolicyId === 'p-complete',
      )!;
      expect(tighten.draftPolicy?.allowedActions).toEqual([
        'complete_case',
        'defer',
      ]);
      const payload =
        mode === 'none'
          ? { proposalId: tighten.id }
          : {
              proposalId: tighten.id,
              editedPolicy:
                mode === 'full'
                  ? { ...tighten.draftPolicy!, name: 'Renamed' }
                  : { name: 'Renamed' },
            };
      const preview = await h.propose(
        {
          kind: 'proposal',
          operation: 'apply_proposal',
          summary: 'Adopt retained complete_case',
          payload,
        },
        'ws-a',
      );
      expect(h.apply(preview).applied).toBe(true);
      if (mode === 'full') {
        const rollback = await h.propose(
          {
            kind: 'proposal',
            operation: 'rollback_policy',
            summary: 'Restore complete_case policy',
            payload: { proposalId: tighten.id },
          },
          'ws-a',
        );
        expect(h.apply(rollback).applied).toBe(true);
      } else if (mode === 'partial') {
        const rolled = h.proposalService.rollback(tighten.id, {
          settingsRevision: h.state.revision,
        });
        expect(rolled.proposal.status).toBe('rolled_back');
      }
      if (mode !== 'none') {
        expect(
          h.state.settings.policies.find((p) => p.id === 'p-complete'),
        ).toEqual(original);
      }
    }
    const h = createApplyHarness();
    await expect(
      h.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Grant complete_case',
          payload: {
            policy: makePolicy({
              id: 'p-new-complete',
              workspaceIds: ['ws-a'],
              eventKinds: ['turn_completed'],
              instructions: '',
              mode: 'assist',
              allowedActions: ['complete_case'],
            }),
          },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('restores legacy empty-action snapshots on both rollback paths', async () => {
    const setup = () => {
      const h = createApplyHarness();
      h.state.settings.policies = [
        makePolicy({
          id: 'p-legacy',
          workspaceIds: ['ws-a'],
          eventKinds: ['turn_completed'],
          instructions: '',
          mode: 'assist',
          allowedActions: [],
        }),
      ];
      h.state.revision++;
      appendAcceptDismiss(h, 'ws-a', ['l1', 'l2', 'l3', 'l4']);
      return h;
    };
    const h = setup();
    const mined = await h.proposalService.mine({ workspaceIds: ['ws-a'] });
    const update = mined.created.find(
      (p) => p.kind === 'update_policy' && p.targetPolicyId === 'p-legacy',
    )!;
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'apply_proposal',
        summary: 'Populate legacy policy',
        payload: { proposalId: update.id },
      },
      'ws-a',
    );
    expect(h.apply(preview).applied).toBe(true);
    expect(h.state.settings.policies[0]?.allowedActions).toEqual([
      'dismiss_event',
    ]);
    const rollback = await h.propose(
      {
        kind: 'proposal',
        operation: 'rollback_policy',
        summary: 'Restore legacy empty actions',
        payload: { proposalId: update.id },
      },
      'ws-a',
    );
    expect(h.apply(rollback).applied).toBe(true);
    expect(h.state.settings.policies[0]?.allowedActions).toEqual([]);

    const h2 = setup();
    const mined2 = await h2.proposalService.mine({ workspaceIds: ['ws-a'] });
    const update2 = mined2.created.find(
      (p) => p.kind === 'update_policy' && p.targetPolicyId === 'p-legacy',
    )!;
    h2.proposalService.decide(update2.id, {
      settingsRevision: h2.state.revision,
      choice: 'accept',
      expectedReplayId: update2.replaySummary.id!,
    });
    const rolled = h2.proposalService.rollback(update2.id, {
      settingsRevision: h2.state.revision,
    });
    expect(rolled.proposal.status).toBe('rolled_back');
    expect(h2.state.settings.policies[0]?.allowedActions).toEqual([]);
  });

  it('allows explicit disable with retained settings-dependent actions', async () => {
    const h = createApplyHarness();
    const archived = makePolicy({
      id: 'p-archived',
      workspaceIds: ['ws-a'],
      eventKinds: ['turn_completed'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['archive_session'],
    });
    h.state.settings.policies = [structuredClone(archived)];
    h.state.settings.session = {
      ...h.state.settings.session,
      archive: 'never',
    };
    h.state.revision++;
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'update_policy',
        workspaceId: 'ws-a',
        draftPolicy: archived,
        currentSettings: h.state.settings,
        isWorkspaceVisible: (ws) => h.state.visible.has(ws),
        targetPolicy: archived,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'update_policy',
        workspaceId: 'ws-a',
        draftPolicy: { ...archived, enabled: false },
        currentSettings: h.state.settings,
        isWorkspaceVisible: (ws) => h.state.visible.has(ws),
        targetPolicy: archived,
      }),
    ).not.toThrow();
    const preview = await h.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Disable archived policy',
        payload: { policy: { ...archived, enabled: false } },
      },
      'ws-a',
    );
    expect(h.apply(preview).applied).toBe(true);
    expect(h.state.settings.policies[0]?.enabled).toBe(false);
    expect(h.state.settings.policies[0]?.allowedActions).toEqual([
      'archive_session',
    ]);

    const h2 = createApplyHarness();
    const created = makePolicy({
      id: 'p-created',
      workspaceIds: ['ws-a'],
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      instructions: '',
      mode: 'assist',
      allowedActions: ['create_session'],
    });
    h2.state.settings.policies = [structuredClone(created)];
    h2.state.settings.session = {
      ...h2.state.settings.session,
      allowCreate: false,
    };
    h2.state.revision++;
    await expect(
      h2.propose(
        {
          kind: 'proposal',
          operation: 'upsert_policy',
          summary: 'Retain unusable create_session',
          payload: { policy: created },
        },
        'ws-a',
      ),
    ).rejects.toMatchObject({ status: 403 });
    const disabled = await h2.propose(
      {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Disable created-session policy',
        payload: { policy: { ...created, enabled: false } },
      },
      'ws-a',
    );
    expect(h2.apply(disabled).applied).toBe(true);
    expect(h2.state.settings.policies[0]?.enabled).toBe(false);
    expect(h2.state.settings.policies[0]?.allowedActions).toEqual([
      'create_session',
    ]);
  });
});
