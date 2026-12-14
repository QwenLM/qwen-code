/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { parseOptionalPlanMode } from './session-request-parsers.js';

function createMockResponse() {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  return {
    res: { status } as unknown as Response,
    status,
    json,
  };
}

describe('parseOptionalPlanMode', () => {
  it('returns undefined when planMode is omitted', () => {
    const { res, status } = createMockResponse();
    expect(
      parseOptionalPlanMode({}, undefined, undefined, res),
    ).toBeUndefined();
    expect(status).not.toHaveBeenCalled();
  });

  it('treats planMode: false as a no-op even without approvalMode or with single scope', () => {
    const { res, status } = createMockResponse();
    expect(
      parseOptionalPlanMode({ planMode: false }, undefined, 'single', res),
    ).toBe(false);
    expect(status).not.toHaveBeenCalled();
  });

  it('accepts planMode: true with a non-plan approvalMode and non-single scope', () => {
    const { res, status } = createMockResponse();
    expect(
      parseOptionalPlanMode(
        { planMode: true },
        ApprovalMode.YOLO,
        'thread',
        res,
      ),
    ).toBe(true);
    expect(status).not.toHaveBeenCalled();
  });

  it('rejects non-boolean planMode with 400 invalid_plan_mode', () => {
    const { res, status, json } = createMockResponse();
    expect(
      parseOptionalPlanMode(
        { planMode: 'true' },
        ApprovalMode.DEFAULT,
        undefined,
        res,
      ),
    ).toBeNull();
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'invalid_plan_mode' }),
    );
  });

  it('rejects planMode: true when approvalMode is missing or plan', () => {
    for (const mode of [undefined, ApprovalMode.PLAN]) {
      const { res, status, json } = createMockResponse();
      expect(
        parseOptionalPlanMode({ planMode: true }, mode, undefined, res),
      ).toBeNull();
      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'invalid_plan_mode' }),
      );
    }
  });

  it('rejects planMode: true combined with sessionScope "single"', () => {
    const { res, status, json } = createMockResponse();
    expect(
      parseOptionalPlanMode(
        { planMode: true },
        ApprovalMode.DEFAULT,
        'single',
        res,
      ),
    ).toBeNull();
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'invalid_plan_mode' }),
    );
  });
});
