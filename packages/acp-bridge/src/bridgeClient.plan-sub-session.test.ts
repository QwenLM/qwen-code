/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { BridgeClient, type BridgeClientSessionEntry } from './bridgeClient.js';
import type { CreateSubSessionHandler } from './bridgeOptions.js';
import type {
  PermissionPolicy,
  PermissionRequestRecord,
} from './permission/permission.js';

const method = 'qwen/control/create-sub-session';
const optionId = 'execute_in_sub_session';
const prompt = 'Full text of the approved plan';
const params = { callerSessionId: 'parent', prompt, completion: 'sent' };

function setup(
  expectedPlanExecutionMode = 'auto-edit',
  policy: PermissionPolicy = 'first-responder',
) {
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
  const request = vi.fn(async (record: PermissionRequestRecord) => ({
    kind: 'option' as const,
    optionId: record.allowedOptionIds.has(optionId) ? optionId : 'cancel',
    metadata: { expectedPlanExecutionMode },
  }));
  const client = new BridgeClient(
    (id) => (id === entry.sessionId ? entry : undefined),
    () => undefined,
    { request, policy } as never,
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
  const permission: RequestPermissionRequest = {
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
  return { client, create, entry, request, permission };
}

describe('sub-session plan approval', () => {
  it('binds one local dispatch to the reviewed text and ignores agent-supplied launch options', async () => {
    const { client, permission, create } = setup();
    const vote = await client.requestPermission(permission);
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
    const { client, permission, request } = setup();
    permission.toolCall.rawInput = { plan: 'hidden' };
    await client.requestPermission(permission);
    expect(request.mock.calls[0][0].allowedOptionIds.has(optionId)).toBe(false);
  });

  it.each(['consensus', 'goal', 'background'] as const)(
    'omits child dispatch for a %s approval',
    async (context) => {
      const { entry, permission, request, client } = setup(
        'auto-edit',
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
      await client.requestPermission(permission);
      expect(request.mock.calls[0][0].allowedOptionIds).toEqual(
        new Set(['cancel']),
      );
    },
  );

  it('rejects a vote for a different execution permission', async () => {
    const { client, permission } = setup('yolo');
    expect((await client.requestPermission(permission)).outcome).toEqual({
      outcome: 'cancelled',
    });
  });

  it.each([
    { activePromptId: 'new' },
    { cancelBroadcastPromptId: 'turn' },
    { cwdChangeEpoch: 1 },
    { approvalModePublishGeneration: 1 },
  ])('drops stale approval on %j', async (change) => {
    const { client, entry, permission, create } = setup();
    const vote = await client.requestPermission(permission);
    Object.assign(entry, change);
    await expect(
      client.extMethod(method, {
        ...params,
        planApprovalId: vote._meta?.['planApprovalId'],
      }),
    ).rejects.toThrow('no longer current');
    expect(create).not.toHaveBeenCalled();
  });
});
