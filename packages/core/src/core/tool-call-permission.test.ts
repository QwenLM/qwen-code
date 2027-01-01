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
