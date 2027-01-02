/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode, type Config } from '../config/config.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import { ExitPlanModeTool, type ExitPlanModeParams } from './exitPlanMode.js';
import { ToolConfirmationOutcome } from './tools.js';
import { StructuredToolError } from './priorReadEnforcement.js';
import { ToolErrorType } from './tool-error.js';

const PLANNER = {
  agentId: 'planner@test',
  agentName: 'planner',
  teamName: 'test',
  isTeamLead: false,
  planModeRequired: true,
};

describe('ExitPlanModeTool', () => {
  let tool: ExitPlanModeTool;
  let config: Config;
  let approvalMode: ApprovalMode;
  let approvalModeRevision: number;
  let prePlanMode: ApprovalMode;
  let transitionError: Error | undefined;

  beforeEach(() => {
    approvalMode = ApprovalMode.PLAN;
    approvalModeRevision = 7;
    prePlanMode = ApprovalMode.DEFAULT;
    transitionError = undefined;
    config = {
      getApprovalMode: vi.fn(() => approvalMode),
      getApprovalModeRevision: vi.fn(() => approvalModeRevision),
      getPrePlanMode: vi.fn(() => prePlanMode),
      setApprovalMode: vi.fn((mode: ApprovalMode) => {
        if (transitionError) throw transitionError;
        if (approvalMode !== mode) approvalModeRevision++;
        approvalMode = mode;
      }),
      savePlan: vi.fn(),
      getTeamManager: vi.fn(() => undefined),
    } as unknown as Config;
    tool = new ExitPlanModeTool(config);
  });

  const newSignal = () => new AbortController().signal;

  /** Confirms `plan` with `outcome`, then executes it. */
  async function approveAndRun(
    plan: string,
    outcome = ToolConfirmationOutcome.ProceedOnce,
  ) {
    const invocation = tool.build({ plan });
    const confirmation = await invocation.getConfirmationDetails(newSignal());
    await confirmation.onConfirm(outcome);
    return invocation.execute(newSignal());
  }

  // Executes 'Teammate plan' as the PLANNER teammate; its leader answers via
  // `requestPlanApproval`.
  const runAsTeammate = (
    requestPlanApproval: () => Promise<unknown>,
    signal = newSignal(),
  ) => {
    vi.mocked(config.getTeamManager).mockReturnValue({
      requestPlanApproval,
    } as never);
    const invocation = tool.build({ plan: 'Teammate plan' });
    return runWithTeammateIdentity(PLANNER, () => invocation.execute(signal));
  };

  const leaderDecides = (decision: object) => vi.fn(async () => decision);

  it('supports approval for configuration and dependency changes', () => {
    expect(tool.schema.description).toContain(
      'including code, configuration and dependency changes',
    );
  });

  it('exposes the plan schema without the removed gate fields', () => {
    expect(tool.name).toBe('exit_plan_mode');
    expect(tool.kind).toBe('think');
    expect(tool.shouldDefer).toBe(true);
    expect(tool.alwaysLoad).toBe(true);
    expect(tool.displayName).toBe('ExitPlanMode');
    const invocation = tool.build({ plan: 'x' });
    expect(invocation.getDescription()).toBe('Plan:');
    expect(invocation.toolLocations()).toEqual([]);
    expect(tool.schema.parametersJsonSchema).toMatchObject({
      properties: {
        plan: { type: 'string' },
        originalRequest: { type: 'string' },
        researchSummary: { type: 'string' },
      },
      required: ['plan'],
      additionalProperties: false,
    });
    expect(
      (tool.schema.parametersJsonSchema as { properties: object }).properties,
    ).not.toHaveProperty('resolutionSummary');
  });

  it.each([undefined, '', '  \n', 123])(
    'rejects an invalid plan (%j)',
    (plan) => {
      expect(
        tool.validateToolParams({ plan } as unknown as ExitPlanModeParams),
      ).toBe('Parameter "plan" must be a non-empty string.');
    },
  );

  it('always requires explicit interaction in the main session', async () => {
    const invocation = tool.build({ plan: 'Plan' });

    expect(invocation.requiresUserInteraction?.()).toBe(true);
    // getDefaultPermission always returns 'allow'; requiresUserInteraction
    // forces 'ask' via permissionFlow when in plan mode (#7671).
    await expect(invocation.getDefaultPermission()).resolves.toBe('allow');
  });

  it('allows outside plan mode but execute returns guidance error (#7671)', async () => {
    approvalMode = ApprovalMode.DEFAULT;
    const invocation = tool.build({ plan: 'Plan' });

    // Permission layer allows — not a security concern, just wrong state
    await expect(invocation.getDefaultPermission()).resolves.toBe('allow');

    // No user interaction required outside plan mode — execute() handles it
    expect(invocation.requiresUserInteraction?.()).toBe(false);

    // Execute layer returns a helpful error with EXECUTION_DENIED type
    const result = await invocation.execute(newSignal());
    expect(result.error).toBeDefined();
    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_DENIED);
    expect(result.llmContent).toContain('not in plan mode');
    expect(result.llmContent).toContain('Do not call exit_plan_mode again');
  });

  it('getConfirmationDetails throws structured guidance outside plan mode (#7671)', async () => {
    approvalMode = ApprovalMode.DEFAULT;
    const invocation = tool.build({ plan: 'Plan' });

    try {
      await invocation.getConfirmationDetails(newSignal());
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(StructuredToolError);
      expect((error as StructuredToolError).errorType).toBe(
        ToolErrorType.EXECUTION_DENIED,
      );
      expect((error as Error).message).toContain('not in plan mode');
      expect((error as Error).message).toContain(
        'Do not call exit_plan_mode again',
      );
    }
  });

  it.each([
    [ToolConfirmationOutcome.ProceedOnce, ApprovalMode.DEFAULT],
    [ToolConfirmationOutcome.ProceedAlways, ApprovalMode.AUTO_EDIT],
    [ToolConfirmationOutcome.RestorePrevious, ApprovalMode.YOLO],
  ])(
    'records %s and changes mode only during execute',
    async (outcome, targetMode) => {
      prePlanMode = ApprovalMode.YOLO;
      const invocation = tool.build({ plan: 'Approved plan' });
      const confirmation = await invocation.getConfirmationDetails(newSignal());

      expect(confirmation).toMatchObject({
        type: 'plan',
        plan: 'Approved plan',
        prePlanMode: ApprovalMode.YOLO,
        hideAlwaysAllow: true,
      });
      await confirmation.onConfirm(outcome);
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(config.setApprovalMode).not.toHaveBeenCalled();

      const result = await invocation.execute(newSignal());

      expect(result.error).toBeUndefined();
      expect(approvalMode).toBe(targetMode);
      expect(config.setApprovalMode).toHaveBeenCalledWith(targetMode, {
        fromApprovedPlanExit: true,
      });
      expect(config.savePlan).toHaveBeenCalledWith('Approved plan');
    },
  );

  it('freezes the plan and pre-plan mode when confirmation is created', async () => {
    const params = { plan: 'Original plan' };
    prePlanMode = ApprovalMode.YOLO;
    const invocation = tool.build(params);
    const confirmation = await invocation.getConfirmationDetails(newSignal());
    params.plan = 'Mutated plan';
    prePlanMode = ApprovalMode.AUTO;

    await confirmation.onConfirm(ToolConfirmationOutcome.RestorePrevious);
    const result = await invocation.execute(newSignal());

    expect(result.returnDisplay).toMatchObject({ plan: 'Original plan' });
    expect(config.savePlan).toHaveBeenCalledWith('Original plan');
    expect(approvalMode).toBe(ApprovalMode.YOLO);
  });

  it('captures the DAC execution policy at approval and freezes it through execute', async () => {
    prePlanMode = ApprovalMode.YOLO;
    let selectedMode = ApprovalMode.AUTO_EDIT;
    config.getPlanExecutionMode = vi.fn(() => selectedMode);
    const invocation = tool.build({ plan: 'DAC plan' });
    const confirmation = await invocation.getConfirmationDetails(newSignal());
    selectedMode = ApprovalMode.DEFAULT;
    await confirmation.onConfirm(ToolConfirmationOutcome.RestorePrevious, {
      expectedPlanExecutionMode: ApprovalMode.DEFAULT,
    });
    selectedMode = ApprovalMode.YOLO;

    const result = await invocation.execute(newSignal());

    expect(result.error).toBeUndefined();
    expect(approvalMode).toBe(ApprovalMode.DEFAULT);
    expect(config.setApprovalMode).toHaveBeenCalledWith(ApprovalMode.DEFAULT, {
      fromApprovedPlanExit: true,
    });
  });

  it.each([undefined, ApprovalMode.AUTO_EDIT])(
    'rejects a DAC approval with a missing or stale policy (%s)',
    async (expectedPlanExecutionMode) => {
      let selectedMode = ApprovalMode.AUTO_EDIT;
      config.getPlanExecutionMode = vi.fn(() => selectedMode);
      const invocation = tool.build({ plan: 'DAC plan' });
      const confirmation = await invocation.getConfirmationDetails(newSignal());
      selectedMode = ApprovalMode.YOLO;

      await expect(
        confirmation.onConfirm(ToolConfirmationOutcome.RestorePrevious, {
          expectedPlanExecutionMode,
        }),
      ).rejects.toThrow('Execution permission changed');
      const rejected = await invocation.execute(newSignal());
      expect(rejected.llmContent).toContain('Plan execution was not approved');
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(config.setApprovalMode).not.toHaveBeenCalled();
      expect(config.savePlan).not.toHaveBeenCalled();

      const retry = await invocation.getConfirmationDetails(newSignal());
      await retry.onConfirm(ToolConfirmationOutcome.RestorePrevious, {
        expectedPlanExecutionMode: ApprovalMode.YOLO,
      });
      const approved = await invocation.execute(newSignal());
      expect(approved.error).toBeUndefined();
      expect(approvalMode).toBe(ApprovalMode.YOLO);
    },
  );

  it('applies a valid requestedPlanExecutionMode override on current-session approval', async () => {
    config.getPlanExecutionMode = vi.fn(() => ApprovalMode.AUTO_EDIT);
    const invocation = tool.build({ plan: 'DAC plan' });
    const confirmation = await invocation.getConfirmationDetails(newSignal());
    await confirmation.onConfirm(ToolConfirmationOutcome.RestorePrevious, {
      expectedPlanExecutionMode: ApprovalMode.AUTO_EDIT,
      requestedPlanExecutionMode: ApprovalMode.YOLO,
    });
    const result = await invocation.execute(newSignal());
    expect(result.error).toBeUndefined();
    expect(approvalMode).toBe(ApprovalMode.YOLO);
    expect(config.setApprovalMode).toHaveBeenCalledWith(ApprovalMode.YOLO, {
      fromApprovedPlanExit: true,
    });
  });

  it('rejects an invalid or plan requestedPlanExecutionMode override', async () => {
    config.getPlanExecutionMode = vi.fn(() => ApprovalMode.AUTO_EDIT);
    const invocation = tool.build({ plan: 'DAC plan' });
    const confirmation = await invocation.getConfirmationDetails(newSignal());
    await expect(
      confirmation.onConfirm(ToolConfirmationOutcome.RestorePrevious, {
        expectedPlanExecutionMode: ApprovalMode.AUTO_EDIT,
        requestedPlanExecutionMode: ApprovalMode.PLAN,
      }),
    ).rejects.toThrow('Execution permission changed');
    const rejected = await invocation.execute(newSignal());
    expect(rejected.llmContent).toContain('Plan execution was not approved');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
  });

  it('hands off only the frozen plan exactly once and ends the planner turn', async () => {
    const spawn = vi.fn(async () => ({ sessionId: 'child' }));
    config.getPlanExecutionMode = () => ApprovalMode.AUTO_EDIT;
    config.getSubSessionSpawner = () => spawn;
    const params = { plan: 'Approved plan', researchSummary: 'private notes' };
    const invocation = tool.build(params);
    const details = await invocation.getConfirmationDetails(newSignal());
    expect(details).toMatchObject({ canExecuteInSubSession: true });
    await details.onConfirm(ToolConfirmationOutcome.RestorePrevious, {
      expectedPlanExecutionMode: ApprovalMode.AUTO_EDIT,
      planApprovalId: 'choice',
    });
    params.plan = 'changed';
    const result = await invocation.execute(newSignal());
    await invocation.execute(newSignal());
    expect(spawn).toHaveBeenCalledExactlyOnceWith({
      prompt: 'Approved plan',
      completion: 'sent',
      planApprovalId: 'choice',
    });
    expect(result).toMatchObject({
      terminateTurn: true,
      returnDisplay: {
        type: 'plan_summary',
        plan: 'Approved plan',
        childSessionId: 'child',
        planApprovalId: 'choice',
      },
    });
    expect(config.savePlan).toHaveBeenCalledWith('Approved plan');
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'stale', 'refused'])(
    'never implements in the planner when child execution is %s',
    async (reason) => {
      const spawn = vi.fn(async () => {
        throw new Error('launch refused');
      });
      config.getPlanExecutionMode = () => ApprovalMode.DEFAULT;
      config.getSubSessionSpawner = () => spawn;
      const invocation = tool.build({ plan: 'Approved' });
      const details = await invocation.getConfirmationDetails(newSignal());
      await details.onConfirm(ToolConfirmationOutcome.RestorePrevious, {
        expectedPlanExecutionMode: ApprovalMode.DEFAULT,
        planApprovalId: 'req',
      });
      if (reason === 'stale') approvalModeRevision++;
      const result = await invocation.execute(
        reason === 'cancel' ? AbortSignal.abort() : newSignal(),
      );
      if (reason === 'refused') {
        expect(result.terminateTurn).toBe(true);
        expect(result.llmContent).toContain('launch refused');
      } else {
        expect(spawn).not.toHaveBeenCalled();
      }
      expect(result.returnDisplay).not.toHaveProperty('childSessionId');
      expect(config.setApprovalMode).not.toHaveBeenCalled();
    },
  );

  it('executes the snapshot belonging to the confirmation that was approved', async () => {
    const params = { plan: 'First plan' };
    const invocation = tool.build(params);
    const firstConfirmation =
      await invocation.getConfirmationDetails(newSignal());
    params.plan = 'Second plan';
    await invocation.getConfirmationDetails(newSignal());

    await firstConfirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const result = await invocation.execute(newSignal());

    expect(result.returnDisplay).toMatchObject({ plan: 'First plan' });
    expect(config.savePlan).toHaveBeenCalledWith('First plan');
  });

  it('keeps plan mode on cancellation', async () => {
    const result = await approveAndRun('Plan', ToolConfirmationOutcome.Cancel);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('not approved');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
    expect(config.savePlan).not.toHaveBeenCalled();
  });

  it.each([
    ToolConfirmationOutcome.ProceedAlwaysProject,
    ToolConfirmationOutcome.ProceedAlwaysUser,
    ToolConfirmationOutcome.ModifyWithEditor,
  ])('fails closed for invalid plan outcome %s', async (outcome) => {
    const invocation = tool.build({ plan: 'Plan' });
    const confirmation = await invocation.getConfirmationDetails(newSignal());

    await expect(confirmation.onConfirm(outcome)).rejects.toThrow(
      'Invalid plan approval outcome',
    );
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  it('keeps plan mode when aborted after approval', async () => {
    const controller = new AbortController();
    const invocation = tool.build({ plan: 'Plan' });
    const confirmation = await invocation.getConfirmationDetails(
      controller.signal,
    );
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    controller.abort();

    const result = await invocation.execute(controller.signal);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('cancelled');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  it('rejects approval after leaving and re-entering plan mode', async () => {
    const invocation = tool.build({ plan: 'Plan' });
    const confirmation = await invocation.getConfirmationDetails(newSignal());
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    approvalMode = ApprovalMode.DEFAULT;
    approvalModeRevision++;
    approvalMode = ApprovalMode.PLAN;
    approvalModeRevision++;

    const result = await invocation.execute(newSignal());

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('stale');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  it('allows only the first of two concurrent approved exits', async () => {
    const first = tool.build({ plan: 'First' });
    const second = tool.build({ plan: 'Second' });
    const signal = newSignal();
    const [firstConfirmation, secondConfirmation] = await Promise.all([
      first.getConfirmationDetails(signal),
      second.getConfirmationDetails(signal),
    ]);
    await firstConfirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    await secondConfirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);

    const firstResult = await first.execute(signal);
    const secondResult = await second.execute(signal);

    expect(firstResult.error).toBeUndefined();
    expect(secondResult.error).toBeUndefined();
    expect(secondResult.llmContent).toContain('stale');
    expect(config.savePlan).toHaveBeenCalledTimes(1);
  });

  it('supports a config initialized directly in plan mode at revision zero', async () => {
    approvalModeRevision = 0;
    const result = await approveAndRun('Initial plan');
    expect(result.error).toBeUndefined();
    expect(approvalMode).toBe(ApprovalMode.DEFAULT);
  });

  it('returns an error and stays in plan mode when transition fails', async () => {
    transitionError = new Error('mode locked');
    const result = await approveAndRun('Plan');

    expect(result.error?.message).toContain('mode locked');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.savePlan).toHaveBeenCalledWith('Plan');
  });

  it('treats plan persistence failure as advisory after a successful exit', async () => {
    vi.mocked(config.savePlan).mockImplementation(() => {
      throw new Error('disk full');
    });
    const result = await approveAndRun('Plan');

    expect(result.error).toBeUndefined();
    expect(approvalMode).toBe(ApprovalMode.DEFAULT);
  });

  it('retains the subagent lifecycle policy', async () => {
    const invocation = tool.build({ plan: 'Subagent plan' });

    await expect(
      runWithAgentContext('agent-1', async () =>
        invocation.requiresUserInteraction?.(),
      ),
    ).resolves.toBe(false);
    await expect(
      runWithAgentContext('agent-1', () => invocation.getDefaultPermission()),
    ).resolves.toBe('allow');

    const result = await runWithAgentContext('agent-1', () =>
      invocation.execute(newSignal()),
    );

    expect(result.error?.message).toContain('not available inside subagents');
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  it('rechecks the revision after asynchronous teammate leader approval', async () => {
    let resolveDecision: ((value: object) => void) | undefined;
    const requestPlanApproval = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDecision = resolve;
        }),
    );
    const execution = runAsTeammate(requestPlanApproval);
    approvalModeRevision++;
    resolveDecision?.({
      action: 'approve',
      targetMode: ApprovalMode.DEFAULT,
    });

    const result = await execution;

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('stale');
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  it('treats cancelled teammate approval as control flow', async () => {
    const controller = new AbortController();
    const result = await runAsTeammate(
      vi.fn(async () => {
        controller.abort();
        return {
          action: 'approve',
          targetMode: ApprovalMode.DEFAULT,
        };
      }),
      controller.signal,
    );

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('cancelled');
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  it('marks a successful leader-approved exit as an approved plan exit', async () => {
    const result = await runAsTeammate(
      leaderDecides({ action: 'approve', targetMode: ApprovalMode.DEFAULT }),
    );

    expect(result.error).toBeUndefined();
    expect(approvalMode).toBe(ApprovalMode.DEFAULT);
    // Must mirror the regular approval call site: without the option, a
    // leader-approved exit would queue the manual plan-exit reminder.
    expect(config.setApprovalMode).toHaveBeenCalledWith(ApprovalMode.DEFAULT, {
      fromApprovedPlanExit: true,
    });
  });

  it('saves a leader-approved plan when the teammate transition fails', async () => {
    transitionError = new Error('mode locked');
    const result = await runAsTeammate(
      leaderDecides({ action: 'approve', targetMode: ApprovalMode.DEFAULT }),
    );

    expect(result.error?.message).toContain('mode locked');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.savePlan).toHaveBeenCalledWith('Teammate plan');
  });

  it('keeps plan mode and returns leader feedback after rejection', async () => {
    const result = await runAsTeammate(
      leaderDecides({
        action: 'reject',
        message: 'Clarify the rollout steps.',
      }),
    );

    expect(result.llmContent).toContain('Leader rejected the plan');
    expect(result.llmContent).toContain('Clarify the rollout steps.');
    expect(result.returnDisplay).toMatchObject({
      type: 'plan_summary',
      message: 'Leader rejected the plan.',
      plan: expect.stringContaining('Clarify the rollout steps.'),
      rejected: true,
    });
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
    expect(config.savePlan).not.toHaveBeenCalled();
  });

  it('keeps plan mode when teammate approval has no execution mode', async () => {
    const result = await runAsTeammate(
      leaderDecides({ action: 'approve', targetMode: ApprovalMode.PLAN }),
    );

    expect(result.error?.message).toContain('did not select an execution mode');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
    expect(config.savePlan).not.toHaveBeenCalled();
  });
});
