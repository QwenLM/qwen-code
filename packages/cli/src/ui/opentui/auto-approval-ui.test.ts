/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { AutoApprovalSnapshot } from '@qwen-code/qwen-code-core/permissions/auto-approval.js';
import { autoApprovalDisplay } from './auto-approval-ui.js';

const snapshot = (
  overrides: Partial<AutoApprovalSnapshot> = {},
): AutoApprovalSnapshot => ({
  id: 'review-1',
  source: 'classifier',
  result: 'approved',
  durationMs: 1250,
  stages: [
    {
      stage: 'fast',
      model: 'fast-model',
      status: 'completed',
      startedAt: 100,
      durationMs: 250,
      inputTokens: 0,
      totalTokens: 12,
    },
  ],
  ...overrides,
});

describe('autoApprovalDisplay', () => {
  it('identifies shell fast-path approvals without classifier stages', () => {
    expect(
      autoApprovalDisplay(snapshot({ source: 'fast-path:shell', stages: [] }))
        ?.detail,
    ).toContain('shell fast path');
  });

  it('maps each explicit terminal result without consulting execution state', () => {
    expect(autoApprovalDisplay(snapshot())?.label).toBe('Auto · approved');
    expect(
      autoApprovalDisplay(
        snapshot({ result: 'blocked', source: 'blocked:destructive-command' }),
      )?.label,
    ).toBe('Auto · blocked');
    expect(
      autoApprovalDisplay(snapshot({ result: 'fallback', source: 'fallback' }))
        ?.label,
    ).toBe('Auto · fallback');
    expect(autoApprovalDisplay(snapshot({ result: 'cancelled' }))?.label).toBe(
      'Auto · cancelled',
    );
  });

  it.each(['fast', 'thinking', 'main'] as const)(
    'delays reviewing and includes the current %s stage after the threshold',
    (stage) => {
      const reviewing = snapshot({
        result: 'reviewing',
        durationMs: undefined,
        stages: [
          {
            stage,
            model: `${stage}-model`,
            status: 'running',
            startedAt: 100,
          },
        ],
      });
      expect(autoApprovalDisplay(reviewing, 599)).toBeUndefined();
      expect(autoApprovalDisplay(reviewing, 600)?.label).toBe(
        `Auto · reviewing · ${stage} · ${stage}-model`,
      );
    },
  );

  it('uses the first stage start for the review delay', () => {
    const reviewing = snapshot({
      result: 'reviewing',
      stages: [
        {
          stage: 'fast',
          model: 'fast-model',
          status: 'completed',
          startedAt: 100,
        },
        {
          stage: 'thinking',
          model: 'thinking-model',
          status: 'running',
          startedAt: 550,
        },
      ],
    });
    expect(autoApprovalDisplay(reviewing, 600)?.label).toContain('thinking');
  });

  it('does not show reviewing for an old snapshot with no stage metadata', () => {
    expect(
      autoApprovalDisplay(
        snapshot({ result: 'reviewing', stages: [] }),
        10_000,
      ),
    ).toBeUndefined();
  });

  it('keeps real zero tokens and omits missing token and model metadata', () => {
    const display = autoApprovalDisplay(
      snapshot({
        stages: [
          {
            stage: 'main',
            model: '',
            status: 'completed',
            startedAt: 100,
            inputTokens: 0,
            outputTokens: undefined,
            totalTokens: undefined,
          },
        ],
      }),
    );
    expect(display?.detail).toContain('input 0');
    expect(display?.detail).not.toContain('output');
    expect(display?.detail).not.toContain('total');
    expect(display?.detail).not.toContain('fast-model');
  });

  it('uses neutral labels for unknown result, source, stage, and token values', () => {
    const display = autoApprovalDisplay(
      snapshot({
        result: 'future-result' as AutoApprovalSnapshot['result'],
        source: 'future-source' as AutoApprovalSnapshot['source'],
        stages: [
          {
            stage:
              'future-stage' as AutoApprovalSnapshot['stages'][number]['stage'],
            model: 'fast-model',
            status: 'completed',
            startedAt: 100,
            inputTokens: 'unknown' as unknown as number,
          },
        ],
      }),
    );
    expect(display?.label).toBe('Auto · result');
    expect(display?.detail).toContain('source');
    expect(display?.detail).not.toContain('future-result');
    expect(display?.detail).not.toContain('future-source');
    expect(display?.detail).not.toContain('future-stage');
    expect(display?.detail).not.toContain('input');
  });
});
