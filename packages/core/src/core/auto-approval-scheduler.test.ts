/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { createAutoApprovalReviews } from './auto-approval-scheduler.js';

describe('AutoApprovalReviews scheduler integration', () => {
  beforeEach(() => uiTelemetryService.reset());

  it('keeps a review with the session that started it', () => {
    let sessionId = 'original';
    const reviews = createAutoApprovalReviews(
      () => {},
      () => sessionId,
    );
    const request = {
      callId: 'call-1',
      name: 'write_file',
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    };

    const review = reviews.start(request);
    sessionId = 'new';
    review.finish(
      {
        via: 'classifier',
        shouldBlock: false,
        reason: 'ok',
        unavailable: false,
        stage: 'fast',
        durationMs: 1,
      },
      { kind: 'approved' },
    );

    expect(
      uiTelemetryService.getAutoApprovalStatsForSession('original'),
    ).toMatchObject({
      reviewCount: 1,
      approvedCount: 1,
    });
    expect(
      uiTelemetryService.getAutoApprovalStatsForSession('new').reviewCount,
    ).toBe(0);
  });
});
