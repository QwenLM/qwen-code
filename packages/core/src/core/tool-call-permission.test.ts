/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import type { AnyToolInvocation } from '../tools/tools.js';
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
    getCwd: vi.fn().mockReturnValue('/tmp'),
    getWorkspaceContext: vi.fn().mockReturnValue({
      isPathWithinWorkspace: () => true,
    }),
    getAutoModeSettings: vi.fn().mockReturnValue({}),
    isTrustedFolder: vi.fn().mockReturnValue(true),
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

  it('records a direct blocked policy for a replacement denied by a rule', async () => {
    const { config, invocation } = setup(() => 0);
    const recordDirectPolicy = vi.fn();
    const evaluateAuto = vi.fn();
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({
        flow: {
          ...flow,
          finalPermission: 'deny',
          denyMessage: 'Denied by rule',
        } as PermissionFlowResult,
      }),
      evaluateAuto,
      recordDirectPolicy,
    });

    expect(result).toEqual({ kind: 'denied', message: 'Denied by rule' });
    expect(evaluateAuto).not.toHaveBeenCalled();
    expect(recordDirectPolicy).toHaveBeenCalledWith('blocked');
  });

  it('records a direct allow-rule approval without calling the classifier', async () => {
    const { config, invocation } = setup(() => 0);
    const recordDirectPolicy = vi.fn();
    const evaluateAuto = vi.fn();
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({
        flow: {
          ...flow,
          finalPermission: 'allow',
          pmExplicitAllow: true,
          pmCtx: {
            ...flow.pmCtx,
            command: 'echo after',
            cwd: '/tmp',
          },
        } as PermissionFlowResult,
      }),
      evaluateAuto,
      recordDirectPolicy,
    });

    expect(result).toEqual({ kind: 'allowed', details: undefined });
    expect(evaluateAuto).not.toHaveBeenCalled();
    expect(recordDirectPolicy).toHaveBeenCalledWith('approved', true);
  });

  it('does not emit a direct policy snapshot when the classifier evaluated the replacement', async () => {
    const { config, invocation } = setup(() => 0);
    const recordDirectPolicy = vi.fn();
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
      recordDirectPolicy,
    });

    expect(result).toEqual({ kind: 'allowed', details: undefined });
    expect(trace.finish).toHaveBeenCalledOnce();
    expect(recordDirectPolicy).not.toHaveBeenCalled();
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
