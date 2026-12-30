/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import {
  BRAND_PROTOCOL_NAMESPACE,
  EXIT_PLAN_MODE_TOOL_NAME,
  type Config,
} from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import {
  DaemonPlanApprovalController,
  EXIT_PLAN_MODE_DAEMON_TOOL_NAME,
  PLAN_KEEP_PLANNING_OPTION_ID,
  PLAN_RESTORE_PREVIOUS_OPTION_ID,
  PLAN_SUB_SESSION_OPTION_ID,
} from './daemon-plan-approval.js';
import { MAX_SUB_SESSION_PROMPT_CHARS } from './daemon-sub-sessions.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';

function makeExitPlanRequest(
  planText = '# Plan\n1. Do work',
): RequestPermissionRequest {
  return {
    sessionId: SESSION_ID,
    options: [
      {
        optionId: 'default',
        name: 'Yes, and manually approve edits',
        kind: 'allow_once',
      },
      {
        optionId: 'acceptEdits',
        name: 'Yes, and auto-accept edits',
        kind: 'allow_always',
      },
      {
        optionId: 'yolo',
        name: 'Yes, and bypass permissions',
        kind: 'allow_always',
      },
      { optionId: 'plan', name: 'No, keep planning', kind: 'reject_once' },
    ],
    toolCall: {
      toolCallId: 'exit-call-1',
      status: 'pending',
      title: 'Review the plan',
      kind: 'switch_mode',
      rawInput: {},
      content: [{ type: 'content', content: { type: 'text', text: planText } }],
      _meta: {
        [BRAND_PROTOCOL_NAMESPACE]: { toolName: EXIT_PLAN_MODE_TOOL_NAME },
      },
    },
  };
}

function setupController(
  options: {
    isDaemonChild?: boolean;
    permissionMode?: string;
    isPlanMode?: boolean;
    plansDir?: string;
    canCreateSubSession?: boolean;
    createPlanSubSession?: () => Promise<{ sessionId: string }>;
  } = {},
) {
  const emitted: SessionNotification[] = [];
  const interruptTurn = vi.fn(async () => {});
  const createPlanSubSession = vi.fn(
    options.createPlanSubSession ??
      (async () => ({ sessionId: 'child-12345678' })),
  );
  const config = {
    getPermissionMode: () => options.permissionMode ?? 'default',
    isPlanMode: () => options.isPlanMode ?? true,
    ...(options.plansDir
      ? { storage: { getPlansDir: () => options.plansDir } }
      : {}),
  } as unknown as Config;

  const controller = new DaemonPlanApprovalController({
    isDaemonChild: () => options.isDaemonChild ?? true,
    getSessionConfig: () => config,
    canCreateSubSession: () => options.canCreateSubSession ?? true,
    createPlanSubSession,
    emitSessionUpdate: async (notification) => {
      emitted.push(notification);
    },
    interruptTurn,
  });

  return { controller, emitted, interruptTurn, createPlanSubSession };
}

describe('DaemonPlanApprovalController (#22386 & #22839)', () => {
  it('normalizes ExitPlanMode to exit_plan_mode, populates rawInput.plan, and offers daemon options', async () => {
    const { controller } = setupController({ permissionMode: 'acceptEdits' });
    let captured: RequestPermissionRequest | undefined;

    const result = await controller.interceptPermission(
      makeExitPlanRequest('# Ship it\n- Step 1'),
      async (req) => {
        captured = req;
        return {
          outcome: {
            outcome: 'selected',
            optionId: PLAN_RESTORE_PREVIOUS_OPTION_ID,
          },
          expectedPlanExecutionMode: 'auto-edit',
        } as RequestPermissionResponse;
      },
    );

    expect(captured?.toolCall._meta?.['toolName']).toBe(
      EXIT_PLAN_MODE_DAEMON_TOOL_NAME,
    );
    expect(captured?.toolCall.rawInput).toEqual({
      plan: '# Ship it\n- Step 1',
    });
    expect(captured?.options.map((o) => o.optionId)).toEqual([
      PLAN_RESTORE_PREVIOUS_OPTION_ID,
      PLAN_SUB_SESSION_OPTION_ID,
      PLAN_KEEP_PLANNING_OPTION_ID,
    ]);
    expect(result).toEqual({
      outcome: { outcome: 'selected', optionId: 'acceptEdits' },
    });
    expect(controller.consumePendingExitMode(SESSION_ID)).toBe('auto-edit');
  });

  it('applies user-selected planExecutionMode override including auto', async () => {
    const { controller } = setupController({ permissionMode: 'default' });

    const result = await controller.interceptPermission(
      makeExitPlanRequest(),
      async () =>
        ({
          outcome: {
            outcome: 'selected',
            optionId: PLAN_RESTORE_PREVIOUS_OPTION_ID,
          },
          expectedPlanExecutionMode: 'default',
          planExecutionMode: 'auto',
        }) as unknown as RequestPermissionResponse,
    );

    // Translates to harness-accepted optionId while storing the real `auto` target.
    expect(result).toEqual({
      outcome: { outcome: 'selected', optionId: 'default' },
    });
    expect(controller.consumePendingExitMode(SESSION_ID)).toBe('auto');
    expect(controller.consumePendingExitMode(SESSION_ID)).toBeUndefined();
  });

  it('cancels on stale expectedPlanExecutionMode, invalid planExecutionMode, or keep-planning choice', async () => {
    const { controller } = setupController({ permissionMode: 'yolo' });

    await expect(
      controller.interceptPermission(
        makeExitPlanRequest(),
        async () =>
          ({
            outcome: {
              outcome: 'selected',
              optionId: PLAN_RESTORE_PREVIOUS_OPTION_ID,
            },
            expectedPlanExecutionMode: 'default',
          }) as unknown as RequestPermissionResponse,
      ),
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

    await expect(
      controller.interceptPermission(
        makeExitPlanRequest(),
        async () =>
          ({
            outcome: {
              outcome: 'selected',
              optionId: PLAN_RESTORE_PREVIOUS_OPTION_ID,
            },
            expectedPlanExecutionMode: 'yolo',
            planExecutionMode: 'plan',
          }) as unknown as RequestPermissionResponse,
      ),
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

    await expect(
      controller.interceptPermission(makeExitPlanRequest(), async () => ({
        outcome: {
          outcome: 'selected',
          optionId: PLAN_KEEP_PLANNING_OPTION_ID,
        },
      })),
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

    expect(controller.consumePendingExitMode(SESSION_ID)).toBeUndefined();
  });

  it('launches sub-session, emits plan_summary tool_call_update, suppresses follow-up update, and interrupts parent turn', async () => {
    const { controller, emitted, interruptTurn, createPlanSubSession } =
      setupController({ permissionMode: 'auto' });

    const planText = '# Plan\n1. Build feature';
    const result = await controller.interceptPermission(
      makeExitPlanRequest(planText),
      async () =>
        ({
          outcome: {
            outcome: 'selected',
            optionId: PLAN_SUB_SESSION_OPTION_ID,
          },
          _meta: { planApprovalId: 'req-42' },
        }) as unknown as RequestPermissionResponse,
    );

    expect(result).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(createPlanSubSession).toHaveBeenCalledExactlyOnceWith(SESSION_ID, {
      prompt: planText,
      completion: 'sent',
      planApprovalId: 'req-42',
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      sessionId: SESSION_ID,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'exit-call-1',
        status: 'completed',
        kind: 'switch_mode',
        rawOutput: {
          type: 'plan_summary',
          plan: planText,
          planApprovalId: 'req-42',
          childSessionId: 'child-12345678',
        },
        _meta: { toolName: EXIT_PLAN_MODE_DAEMON_TOOL_NAME },
      },
    });
    expect(
      controller.shouldSuppressUpdate({
        sessionId: SESSION_ID,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'exit-call-1',
          status: 'failed',
        },
      }),
    ).toBe(true);
    expect(controller.consumeSubSessionCompletedTurn(SESSION_ID)).toBe(true);
    expect(interruptTurn).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
  });

  it('emits failed plan_summary and stays in Plan mode when sub-session launch fails', async () => {
    const { controller, emitted, interruptTurn } = setupController({
      createPlanSubSession: async () => {
        throw new Error('bridge unavailable');
      },
    });

    const result = await controller.interceptPermission(
      makeExitPlanRequest('# Plan\n1. Fail'),
      async () =>
        ({
          outcome: {
            outcome: 'selected',
            optionId: PLAN_SUB_SESSION_OPTION_ID,
          },
          _meta: { planApprovalId: 'req-fail' },
        }) as unknown as RequestPermissionResponse,
    );

    expect(result).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(emitted[0]).toMatchObject({
      update: {
        status: 'failed',
        rawOutput: {
          type: 'plan_summary',
          planApprovalId: 'req-fail',
        },
      },
    });
    expect(
      (emitted[0]?.update as { rawOutput?: Record<string, unknown> })
        .rawOutput?.['childSessionId'],
    ).toBeUndefined();
    expect(interruptTurn).toHaveBeenCalledOnce();
  });

  it('leaves standalone ACP untouched when not a daemon child', async () => {
    const { controller } = setupController({ isDaemonChild: false });
    await expect(
      controller.interceptPermission(makeExitPlanRequest(), vi.fn()),
    ).resolves.toBeUndefined();
  });

  it('reads actual plan file content only inside the authorized plans directory and rejects escapes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-plan-file-'));
    try {
      const plansDir = path.join(dir, 'plans');
      await mkdir(plansDir, { recursive: true });
      const planFile = path.join(plansDir, 'plan.md');
      const planBody = '# Real Plan\n1. Update README\n2. Verify';
      await writeFile(planFile, planBody);

      const outsideFile = path.join(dir, 'secret.txt');
      await writeFile(outsideFile, 'TOP_SECRET_DATA');
      const escapeLink = path.join(plansDir, 'escape.md');
      await symlink(outsideFile, escapeLink);

      const { controller } = setupController({
        permissionMode: 'default',
        plansDir,
      });

      let captured: RequestPermissionRequest | undefined;
      await controller.interceptPermission(
        makeExitPlanRequest(`Plan file: ${planFile}`),
        async (req) => {
          captured = req;
          return { outcome: { outcome: 'cancelled' } };
        },
      );
      expect(captured?.toolCall.rawInput).toEqual({ plan: planBody });
      expect(captured?.toolCall.content).toEqual([
        { type: 'content', content: { type: 'text', text: planBody } },
      ]);

      // Arbitrary absolute file outside plansDir must never be read.
      captured = undefined;
      await controller.interceptPermission(
        makeExitPlanRequest(`Plan file: ${outsideFile}`),
        async (req) => {
          captured = req;
          return { outcome: { outcome: 'cancelled' } };
        },
      );
      expect(captured?.toolCall.rawInput).toEqual({
        plan: `Plan file: ${outsideFile}`,
      });

      // Symlink inside plansDir pointing outside must never be read.
      captured = undefined;
      await controller.interceptPermission(
        makeExitPlanRequest(`Plan file: ${escapeLink}`),
        async (req) => {
          captured = req;
          return { outcome: { outcome: 'cancelled' } };
        },
      );
      expect(captured?.toolCall.rawInput).toEqual({
        plan: `Plan file: ${escapeLink}`,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects oversized execute_in_sub_session replies and clears turn state cleanly', async () => {
    const { controller, createPlanSubSession, interruptTurn } =
      setupController();
    const oversizedPlan = 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS + 1);

    const res = await controller.interceptPermission(
      makeExitPlanRequest(oversizedPlan),
      async (req) => {
        expect(req.options.map((o) => o.optionId)).not.toContain(
          PLAN_SUB_SESSION_OPTION_ID,
        );
        return {
          outcome: {
            outcome: 'selected',
            optionId: PLAN_SUB_SESSION_OPTION_ID,
          },
          _meta: { planApprovalId: 'req-big' },
        } as unknown as RequestPermissionResponse;
      },
    );

    expect(res).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(createPlanSubSession).not.toHaveBeenCalled();
    expect(interruptTurn).not.toHaveBeenCalled();

    // clearTurnState drops pending exit mode without disturbing unrelated sessions.
    await controller.interceptPermission(
      makeExitPlanRequest('# Small'),
      async () =>
        ({
          outcome: {
            outcome: 'selected',
            optionId: PLAN_RESTORE_PREVIOUS_OPTION_ID,
          },
          planExecutionMode: 'auto',
        }) as unknown as RequestPermissionResponse,
    );
    controller.clearTurnState(SESSION_ID);
    expect(controller.consumePendingExitMode(SESSION_ID)).toBeUndefined();
  });
});
