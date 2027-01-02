/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import type {
  AnyToolInvocation,
  ToolCallConfirmationDetails,
} from '../tools/tools.js';
import { ToolNames } from '../tools/tool-names.js';
import type { PermissionFlowResult } from './permissionFlow.js';
import { checkHostInputApproval } from './tool-call-permission.js';
import type { AutoApprovalReview } from '../permissions/auto-approval.js';

const flow = {
  defaultPermission: 'ask',
  finalPermission: 'ask',
  pmForcedAsk: false,
  requiresUserInteraction: false,
  needsRuleOrHook: false,
  pmCtx: { toolName: ToolNames.SHELL },
} as PermissionFlowResult;

function setup(revision: () => number) {
  let denialState = {
    consecutiveBlock: 0,
    consecutiveUnavailable: 0,
    totalBlock: 0,
    totalUnavailable: 0,
  };
  const config = {
    getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.AUTO),
    getApprovalModeRevision: vi.fn(revision),
    getPlanExecutionMode: vi.fn().mockReturnValue(undefined),
    getPrePlanMode: vi.fn().mockReturnValue(undefined),
    getAutoModeDenialState: vi.fn(() => denialState),
    setAutoModeDenialState: vi.fn((next: typeof denialState) => {
      denialState = next;
    }),
  } as unknown as Config;
  const invocation = {
    params: { command: 'npm test' },
    getConfirmationDetails: vi.fn().mockResolvedValue(undefined),
  } as unknown as AnyToolInvocation;
  return { config, invocation };
}

describe('checkHostInputApproval AUTO review lifecycle', () => {
  it('finishes the review with the applied AUTO outcome', async () => {
    const { config, invocation } = setup(() => 0);
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({ flow }),
      evaluateAuto: async () => ({
        decision: { via: 'fast-path:shell' },
        review: trace as unknown as AutoApprovalReview,
        actionFingerprint: 'fingerprint',
      }),
    });

    expect(result).toEqual({ kind: 'allowed', details: undefined });
    expect(trace.finish).toHaveBeenCalledWith(
      { via: 'fast-path:shell' },
      { kind: 'approved' },
    );
    expect(trace.cancel).not.toHaveBeenCalled();
  });

  it('finishes with the blocked outcome when AUTO blocks the replacement', async () => {
    const { config, invocation } = setup(() => 0);
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    const decision = {
      via: 'blocked:destructive-command' as const,
      reason: 'rm -rf /',
    };
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({ flow }),
      evaluateAuto: async () => ({
        decision,
        review: trace as unknown as AutoApprovalReview,
        actionFingerprint: 'fingerprint',
      }),
    });

    expect(result.kind).toBe('denied');
    expect(trace.finish).toHaveBeenCalledOnce();
    expect(trace.finish).toHaveBeenCalledWith(
      decision,
      expect.objectContaining({ kind: 'blocked' }),
    );
    expect(trace.cancel).not.toHaveBeenCalled();
  });

  it('cancels the review when plan mode blocks a write replacement', async () => {
    const { config, invocation } = setup(() => 0);
    vi.mocked(config.getApprovalMode).mockReturnValue(ApprovalMode.PLAN);
    vi.mocked(config.getPlanExecutionMode).mockReturnValue(ApprovalMode.AUTO);
    vi.mocked(invocation.getConfirmationDetails).mockResolvedValue({
      type: 'edit',
      title: 'Edit',
      fileName: 'x.txt',
      filePath: '/repo/x.txt',
      fileDiff: '',
      originalContent: '',
      newContent: 'x',
      onConfirm: vi.fn(),
    } as unknown as ToolCallConfirmationDetails);
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.EDIT,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({
        flow: {
          ...flow,
          pmCtx: { toolName: ToolNames.EDIT },
          planAutoReview: { revision: 0, readOnlyMcp: false },
        },
      }),
      evaluateAuto: async () => ({
        decision: { via: 'fast-path:non-shell' },
        review: trace as unknown as AutoApprovalReview,
        actionFingerprint: 'fingerprint',
      }),
    });

    expect(result).toEqual({
      kind: 'denied',
      message: 'Plan mode blocked the replacement because it is not read-only.',
    });
    expect(trace.cancel).toHaveBeenCalledOnce();
    expect(trace.finish).not.toHaveBeenCalled();
  });

  it('reports policy approval with both explicit-allow values', async () => {
    const allowFlow = {
      ...flow,
      finalPermission: 'allow' as const,
      pmCtx: { toolName: ToolNames.READ_FILE },
    };
    for (const pmExplicitAllow of [false, true]) {
      const { config, invocation } = setup(() => 0);
      (invocation as { params: Record<string, unknown> }).params = {
        file_path: '/repo/notes.md',
      };
      const onAutoPolicy = vi.fn();
      const result = await checkHostInputApproval({
        config,
        toolName: ToolNames.READ_FILE,
        invocation,
        signal: new AbortController().signal,
        hasExplicitAsk: false,
        onAutoPolicy,
        checkPermission: async () => ({
          flow: { ...allowFlow, pmExplicitAllow },
        }),
        evaluateAuto: vi.fn(),
      });

      expect(result).toEqual({ kind: 'allowed', details: undefined });
      expect(onAutoPolicy).toHaveBeenCalledWith('approved', pmExplicitAllow);
    }
  });

  it('reports policy block when AUTO denies the replacement', async () => {
    const { config, invocation } = setup(() => 0);
    const onAutoPolicy = vi.fn();
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      onAutoPolicy,
      checkPermission: async () => ({
        flow: {
          ...flow,
          finalPermission: 'deny' as const,
          denyMessage: 'Denied by policy',
        },
      }),
      evaluateAuto: vi.fn(),
    });

    expect(result).toEqual({ kind: 'denied', message: 'Denied by policy' });
    expect(onAutoPolicy).toHaveBeenCalledWith('blocked');
  });

  it('does not report policy decisions outside AUTO mode', async () => {
    for (const scenario of [
      {
        flowOverride: { finalPermission: 'allow' as const },
        expectedKind: 'allowed' as const,
      },
      {
        flowOverride: {
          finalPermission: 'deny' as const,
          denyMessage: 'Denied by policy',
        },
        expectedKind: 'denied' as const,
      },
    ]) {
      const { config, invocation } = setup(() => 0);
      vi.mocked(config.getApprovalMode).mockReturnValue(ApprovalMode.DEFAULT);
      const onAutoPolicy = vi.fn();
      const result = await checkHostInputApproval({
        config,
        toolName: ToolNames.READ_FILE,
        invocation,
        signal: new AbortController().signal,
        hasExplicitAsk: false,
        onAutoPolicy,
        checkPermission: async () => ({
          flow: {
            ...flow,
            ...scenario.flowOverride,
            pmCtx: { toolName: ToolNames.READ_FILE },
          },
        }),
        evaluateAuto: vi.fn(),
      });

      expect(result.kind).toBe(scenario.expectedKind);
      expect(onAutoPolicy).not.toHaveBeenCalled();
    }
  });

  it('does not report policy approval when AUTO review already owns the decision', async () => {
    const { config, invocation } = setup(() => 0);
    (
      invocation as { requiresAutoReviewOnAllow?: () => boolean }
    ).requiresAutoReviewOnAllow = () => true;
    const onAutoPolicy = vi.fn();
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      onAutoPolicy,
      checkPermission: async () => ({
        flow: { ...flow, finalPermission: 'allow' as const },
      }),
      evaluateAuto: async () => ({
        decision: { via: 'fast-path:shell' },
        review: trace as unknown as AutoApprovalReview,
        actionFingerprint: 'fingerprint',
      }),
    });

    expect(result).toEqual({ kind: 'allowed', details: undefined });
    expect(trace.finish).toHaveBeenCalledOnce();
    expect(onAutoPolicy).not.toHaveBeenCalled();
  });

  it('cancels instead of finishing when the mode changes during confirmation details', async () => {
    let revision = 0;
    const { config, invocation } = setup(() => revision);
    vi.mocked(invocation.getConfirmationDetails).mockImplementation(
      async () => {
        revision = 1;
        return undefined as unknown as ToolCallConfirmationDetails;
      },
    );
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({ flow }),
      evaluateAuto: async () => ({
        decision: { via: 'fast-path:shell' },
        review: trace as unknown as AutoApprovalReview,
        actionFingerprint: 'fingerprint',
      }),
    });

    expect(result).toEqual({
      kind: 'denied',
      message: 'Approval mode changed before confirmation. Please retry.',
    });
    expect(trace.cancel).toHaveBeenCalledOnce();
    expect(trace.finish).not.toHaveBeenCalled();
  });

  it('cancels without applying auto state when the signal aborts while evaluateAuto resolves', async () => {
    const controller = new AbortController();
    const { config, invocation } = setup(() => 0);
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: controller.signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({ flow }),
      evaluateAuto: async () => {
        controller.abort();
        return {
          decision: { via: 'fast-path:shell' },
          review: trace as unknown as AutoApprovalReview,
          actionFingerprint: 'fingerprint',
        };
      },
    });

    expect(result).toEqual({ kind: 'aborted' });
    expect(trace.cancel).toHaveBeenCalledOnce();
    expect(trace.finish).not.toHaveBeenCalled();
    expect(config.setAutoModeDenialState).not.toHaveBeenCalled();
  });

  it('cancels instead of finishing when the signal aborts during confirmation details', async () => {
    const controller = new AbortController();
    const { config, invocation } = setup(() => 0);
    vi.mocked(invocation.getConfirmationDetails).mockImplementation(
      async () => {
        controller.abort();
        return undefined as unknown as ToolCallConfirmationDetails;
      },
    );
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: controller.signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({ flow }),
      evaluateAuto: async () => ({
        decision: { via: 'fast-path:shell' },
        review: trace as unknown as AutoApprovalReview,
        actionFingerprint: 'fingerprint',
      }),
    });

    expect(result).toEqual({ kind: 'aborted' });
    expect(trace.cancel).toHaveBeenCalledOnce();
    expect(trace.finish).not.toHaveBeenCalled();
  });

  it('cancels the review when confirmation details throw', async () => {
    const { config, invocation } = setup(() => 0);
    const failure = new Error('confirmation replaced');
    vi.mocked(invocation.getConfirmationDetails).mockRejectedValue(failure);
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    await expect(
      checkHostInputApproval({
        config,
        toolName: ToolNames.SHELL,
        invocation,
        signal: new AbortController().signal,
        hasExplicitAsk: false,
        checkPermission: async () => ({ flow }),
        evaluateAuto: async () => ({
          decision: { via: 'fast-path:shell' },
          review: trace as unknown as AutoApprovalReview,
          actionFingerprint: 'fingerprint',
        }),
      }),
    ).rejects.toBe(failure);
    expect(trace.cancel).toHaveBeenCalledOnce();
    expect(trace.finish).not.toHaveBeenCalled();
  });

  it('cancels the review when the approval mode revision changes', async () => {
    const { config, invocation } = setup(() => 0);
    const getRevision = vi
      .spyOn(config, 'getApprovalModeRevision')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(1);
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({ flow }),
      evaluateAuto: async () => ({
        decision: { via: 'fast-path:shell' },
        review: trace as unknown as AutoApprovalReview,
        actionFingerprint: 'fingerprint',
      }),
    });

    expect(getRevision).toHaveBeenCalled();
    expect(result).toEqual({
      kind: 'denied',
      message: 'Approval mode changed before confirmation. Please retry.',
    });
    expect(trace.cancel).toHaveBeenCalledOnce();
    expect(trace.finish).not.toHaveBeenCalled();
  });
});
