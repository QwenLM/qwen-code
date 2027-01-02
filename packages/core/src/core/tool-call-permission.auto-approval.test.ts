/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

const runSideQueryMock = vi.hoisted(() => vi.fn());
vi.mock('../utils/sideQuery.js', () => ({
  runSideQuery: (...args: unknown[]) => runSideQueryMock(...args),
}));

import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import { AutoApprovalReview } from '../permissions/auto-approval.js';
import type { PermissionFlowResult } from './permissionFlow.js';
import { evaluateToolCallInAutoMode } from './tool-call-permission.js';
import type { AnyToolInvocation } from '../tools/tools.js';

describe('evaluateToolCallInAutoMode', () => {
  it('records classifier stage telemetry through the real review pass-through', async () => {
    runSideQueryMock.mockResolvedValueOnce({ shouldBlock: false });
    const config = {
      getCwd: () => '/repo',
      getApprovalMode: () => ApprovalMode.AUTO,
      getAutoModeSettings: () => ({}),
      getAutoModeDenialState: () => ({
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 0,
        totalUnavailable: 0,
      }),
      setAutoModeDenialState: vi.fn(),
      getToolRegistry: () => ({ getTool: () => undefined }),
      getFastModel: () => 'fast-model',
      getModel: () => 'main-model',
    } as unknown as Config;
    const invocation = {
      params: { ping: true },
      requiresAutoReviewOnAllow: () => true,
    } as unknown as AnyToolInvocation;
    const flow = {
      pmCtx: { toolName: 'mcp__test__ping' },
      pmForcedAsk: false,
    } as PermissionFlowResult;
    const review = new AutoApprovalReview(() => {});

    const result = await evaluateToolCallInAutoMode(
      config,
      invocation,
      flow,
      new AbortController().signal,
      undefined,
      review,
    );

    expect(result.decision.via).toBe('classifier');
    expect(result.review).toBe(review);
    expect(result.review?.snapshot?.stages).toEqual([
      expect.objectContaining({
        stage: 'fast',
        status: 'completed',
        durationMs: expect.any(Number),
      }),
    ]);
  });
});
