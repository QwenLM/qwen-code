/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { CoreToolScheduler } from './coreToolScheduler.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { createAutoApprovalReviews } from './auto-approval-scheduler.js';

describe('AutoApprovalReviews scheduler integration', () => {
  beforeEach(() => uiTelemetryService.reset());

  const request = {
    callId: 'call-1',
    name: 'write_file',
    args: {},
    isClientInitiated: false,
    prompt_id: 'prompt-1',
  };

  it('prefers the batch owner when the session changes before review', async () => {
    let sessionId = 'batch';
    const scheduler = new CoreToolScheduler({
      config: { getSessionId: () => sessionId } as Config,
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
    });
    scheduler['_schedule'] = async () => {
      sessionId = 'new';
      const review = scheduler['autoReviews'].start(request);
      scheduler['activeSessionId'] = undefined;
      review.policy('approved');
    };
    await scheduler.schedule(request, new AbortController().signal);
    expect(
      uiTelemetryService.getAutoApprovalStatsForSession('batch').approvedCount,
    ).toBe(1);
    expect(
      uiTelemetryService.getAutoApprovalStatsForSession('new').reviewCount,
    ).toBe(0);
  });

  it('keeps a review with the session that started it', () => {
    let sessionId = 'original';
    const reviews = createAutoApprovalReviews(
      () => {},
      () => sessionId,
    );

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
