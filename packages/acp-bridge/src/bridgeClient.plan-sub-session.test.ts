/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { BridgeClient, type BridgeClientSessionEntry } from './bridgeClient.js';
import type { CreateSubSessionHandler } from './bridgeOptions.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import type { PermissionPolicy } from './permission/permission.js';
import {
  CANCEL_VOTE_SENTINEL,
  createNoOpPermissionAuditPublisher,
  MultiClientPermissionMediator,
} from './permission/permissionMediator.js';

const method = 'qwen/control/create-sub-session';
const optionId = 'execute_in_sub_session';
const prompt = 'Full text of the approved plan';
const params = { callerSessionId: 'parent', prompt, completion: 'sent' };

function planPermission(): RequestPermissionRequest {
  return {
    sessionId: 'parent',
    options: [
      { optionId, name: 'Only the plan', kind: 'allow_once' },
      { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
    ],
    toolCall: {
      toolCallId: 'exit',
      _meta: { toolName: 'exit_plan_mode' },
      rawInput: { plan: prompt },
      content: [{ type: 'content', content: { type: 'text', text: prompt } }],
    },
  };
}

function setup(policy: PermissionPolicy = 'first-responder') {
  const entry = {
    sessionId: 'parent',
    effectiveCwd: '/ws/worktree',
    events: { publish: vi.fn(() => true) },
    promptActive: true,
    activePromptId: 'turn',
    currentApprovalMode: 'plan',
    planExecutionMode: 'auto-edit',
    pendingPermissionIds: new Set(),
    pendingInteractions: new Map(),
  } as unknown as BridgeClientSessionEntry;
  const create = vi
    .fn<CreateSubSessionHandler>()
    .mockResolvedValue({ sessionId: 'child' });
  const emit = vi.fn();
  const audit = createNoOpPermissionAuditPublisher();
  const resolved = vi.spyOn(audit, 'recordResolved');
  const mediator = new MultiClientPermissionMediator(policy, {
    emit,
    audit,
    now: Date.now,
    votersForSession: () => new Set(),
  });
  const request = vi.spyOn(mediator, 'request');
  const client = new BridgeClient(
    (id) => (id === entry.sessionId ? entry : undefined),
    () => undefined,
    mediator,
    0,
    Infinity,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    create,
  );
  const permission = planPermission();
  function vote(
    expectedPlanExecutionMode = 'auto-edit',
    extraMetadata?: Record<string, unknown>,
  ) {
    const [record] = request.mock.calls[0];
    return mediator.vote({
      requestId: record.requestId,
      sessionId: entry.sessionId,
      clientId: 'web',
      receivedAtMs: Date.now(),
      fromLoopback: true,
      optionId: record.allowedOptionIds.has(optionId)
        ? optionId
        : CANCEL_VOTE_SENTINEL,
      metadata: { expectedPlanExecutionMode, ...(extraMetadata ?? {}) },
    });
  }
  function approve() {
    const response = client.requestPermission(permission);
    vote();
    return response;
  }
  return {
    client,
    create,
    entry,
    request,
    permission,
    vote,
    approve,
    emit,
    resolved,
  };
}

describe('sub-session plan approval', () => {
  it.each([
    ['auto-edit', true],
    ['default', false],
  ] as const)(
    'acknowledges the submitted %s permission only when applied',
    async (expectedPlanExecutionMode, accepted) => {
      const channel = makeChannel({
        newSessionImpl: () => ({
          sessionId: 'parent',
          modes: {
            currentModeId: 'plan',
            availableModes: [],
            _meta: { planExecutionMode: 'auto-edit' },
          },
        }),
        promptImpl: async () => {
          await channel.agentConnection.requestPermission(planPermission());
          return { stopReason: 'end_turn' };
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => channel.channel,
        onCreateSubSession: vi.fn(),
      });
      try {
        const { sessionId, clientId } = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
        });
        const turn = bridge.sendPrompt(sessionId, {
          sessionId,
          prompt: [{ type: 'text', text: 'Plan' }],
        });
        const requestId = await vi.waitFor(() => {
          const id =
            bridge.getSessionSummary(sessionId)?.pendingInteractions?.[0]
              ?.requestId;
          expect(id).toBeDefined();
          return id!;
        });
        const vote = {
          outcome: { outcome: 'selected' as const, optionId },
          expectedPlanExecutionMode,
        };
        expect(
          bridge.respondToSessionPermission(sessionId, requestId, vote, {
            clientId,
          }),
        ).toBe(accepted);
        await turn;
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it('binds one local dispatch to the reviewed text and ignores agent-supplied launch options', async () => {
    const { client, approve, create } = setup();
    const vote = await approve();
    const planApprovalId = vote._meta?.['planApprovalId'];
    expect(planApprovalId).toEqual(expect.any(String));
    expect(create).not.toHaveBeenCalled();
    const approved = { ...params, planApprovalId };
    await expect(
      client.extMethod(method, { ...approved, prompt: 'other' }),
    ).rejects.toThrow();
    await expect(
      client.extMethod(method, { ...approved, planApprovalId: 'other' }),
    ).rejects.toThrow();
    await expect(
      client.extMethod(method, {
        ...approved,
        model: 'other',
        workspace: '/other',
        sessionId: 'old',
      }),
    ).resolves.toEqual({ sessionId: 'child' });
    await expect(client.extMethod(method, approved)).rejects.toThrow();
    expect(create).toHaveBeenCalledExactlyOnceWith({
      ...params,
      name: prompt,
      prompt: `Implement the following approved plan:\n\n${prompt}`,
      approvedPlan: {
        mode: 'auto-edit',
        cwd: '/ws/worktree',
        assertCurrent: expect.any(Function),
      },
    });
  });

  it('excludes a substituted plan from the permitted options', async () => {
    const { approve, permission, request } = setup();
    permission.toolCall.rawInput = { plan: 'hidden' };
    await approve();
    expect(request.mock.calls[0][0].allowedOptionIds.has(optionId)).toBe(false);
  });

  it.each(['consensus', 'goal', 'background'] as const)(
    'omits child dispatch for a %s approval',
    async (context) => {
      const { entry, permission, request, approve } = setup(
        context === 'consensus' ? 'consensus' : 'first-responder',
      );
      if (context === 'goal') {
        entry.goalTurnId = 'turn';
        permission._meta = { goalTurnId: 'turn' };
      }
      if (context === 'background') {
        const backgroundTurn = {
          turnId: 'turn',
          kind: 'agent' as const,
          taskId: 'task',
          startedAt: 1,
        };
        entry.backgroundTurn = backgroundTurn;
        permission._meta = { backgroundTurn };
      }
      await approve();
      expect(request.mock.calls[0][0].allowedOptionIds).toEqual(
        new Set(['cancel']),
      );
    },
  );

  it.each(['different mode', 'republished mode'] as const)(
    'records and replays cancellation for a %s at vote time',
    async (change) => {
      const {
        client,
        entry,
        permission,
        vote,
        emit,
        resolved,
        create,
        request,
      } = setup();
      const response = client.requestPermission(permission);
      if (change === 'republished mode')
        entry.approvalModePublishGeneration = 1;
      const result = vote(change === 'different mode' ? 'yolo' : 'auto-edit');
      const acp = await response;
      expect(acp.outcome).toEqual({ outcome: 'cancelled' });
      expect(acp._meta?.['planApprovalId']).toBeUndefined();
      expect(result).toEqual({
        kind: 'resolved',
        resolvedOptionId: CANCEL_VOTE_SENTINEL,
      });
      expect(vote()).toEqual({
        kind: 'already_resolved',
        resolvedOptionId: CANCEL_VOTE_SENTINEL,
      });
      for (const type of [
        'permission_resolved',
        'permission_already_resolved',
      ]) {
        expect(emit).toHaveBeenCalledWith(
          entry.sessionId,
          expect.objectContaining({
            type,
            data: expect.objectContaining({ outcome: acp.outcome }),
          }),
        );
      }
      expect(resolved).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId: entry.sessionId }),
        { kind: 'cancelled', reason: 'agent_cancelled' },
        { type: 'stale-approval' },
      );
      await expect(
        client.extMethod(method, {
          ...params,
          planApprovalId: request.mock.calls[0][0].requestId,
        }),
      ).rejects.toThrow('Invalid plan approval');
      expect(create).not.toHaveBeenCalled();
    },
  );

  it.each([
    { activePromptId: 'new' },
    { cancelBroadcastPromptId: 'turn' },
    { cwdChangeEpoch: 1 },
    { approvalModePublishGeneration: 1 },
  ])('drops stale approval on %j', async (change) => {
    const { client, entry, approve, create } = setup();
    const vote = await approve();
    Object.assign(entry, change);
    await expect(
      client.extMethod(method, {
        ...params,
        planApprovalId: vote._meta?.['planApprovalId'],
      }),
    ).rejects.toThrow('no longer current');
    expect(create).not.toHaveBeenCalled();
  });

  it('forwards voter-approved mode, model, and reasoning effort and ignores agent params', async () => {
    const { client, entry, permission, vote, create } = setup();
    const pending = client.requestPermission(permission);
    vote('auto-edit', {
      planExecutionMode: 'yolo',
      subSessionModel: 'qwen3.8-max',
      subSessionReasoningEffort: 'medium',
    });
    const acp = await pending;
    await client.extMethod(method, {
      ...params,
      model: 'spoofed-model',
      reasoningEffort: 'xhigh',
      approvalMode: 'default',
      planApprovalId: acp._meta?.['planApprovalId'],
    });
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        callerSessionId: entry.sessionId,
        model: 'qwen3.8-max',
        reasoningEffort: 'medium',
        approvedPlan: expect.objectContaining({
          mode: 'yolo',
          cwd: entry.effectiveCwd,
        }),
      }),
    );
  });

  it.each([
    { planExecutionMode: 'plan' },
    { planExecutionMode: 'unknown' },
    { subSessionModel: '   ' },
    { subSessionModel: 'bad\u0000id' },
    { subSessionReasoningEffort: 'ultra' },
  ])(
    'rejects invalid voter override %j as stale-approval',
    async (override) => {
      const { client, entry, permission, vote, resolved, create } = setup();
      const pending = client.requestPermission(permission);
      const result = vote('auto-edit', override);
      const acp = await pending;
      expect(acp.outcome).toEqual({ outcome: 'cancelled' });
      expect(result).toEqual({
        kind: 'resolved',
        resolvedOptionId: CANCEL_VOTE_SENTINEL,
      });
      expect(resolved).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId: entry.sessionId }),
        { kind: 'cancelled', reason: 'agent_cancelled' },
        { type: 'stale-approval' },
      );
      expect(create).not.toHaveBeenCalled();
    },
  );
});
