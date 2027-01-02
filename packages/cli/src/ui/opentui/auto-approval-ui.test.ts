/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { AutoApprovalSnapshot } from '@qwen-code/qwen-code-core/permissions/auto-approval.js';
import { getCurrentLanguage, setLanguageAsync } from '../../i18n/index.js';
import {
  autoApprovalDisplay,
  autoApprovalGroupDisplay,
} from './auto-approval-ui.js';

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

  it('does not repeat reasons already explained by the source', () => {
    const blocked = (reasonCode: AutoApprovalSnapshot['reasonCode']) =>
      autoApprovalDisplay(
        snapshot({
          result: 'blocked',
          source: 'blocked:destructive-command',
          reasonCode,
          stages: [],
          durationMs: undefined,
        }),
      )?.detail;
    expect(blocked('destructive_command')).toBe('destructive guard');
    expect(blocked('safety_check')).toBe('destructive guard · safety check');
    expect(
      autoApprovalDisplay(
        snapshot({
          result: 'blocked',
          source: 'classifier',
          reasonCode: 'classifier_blocked',
          stages: [],
          durationMs: undefined,
        }),
      )?.detail,
    ).toBe('classifier');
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
    expect(display?.detail).toBe('classifier · 1.3s · main · input 0');
  });

  it('sanitizes terminal control bytes from model identifiers', () => {
    const display = autoApprovalDisplay(
      snapshot({
        stages: [
          {
            ...snapshot().stages[0],
            model: 'fast\x1b]52;c;cHdu\x07\nmodel',
          },
        ],
      }),
    );
    const detail = display?.detail ?? '';
    expect(detail.includes('\x1b')).toBe(false);
    expect(detail.includes('\x07')).toBe(false);
    expect(detail.includes('\n')).toBe(false);
    expect(detail).toContain('model');
  });

  it.each(['unavailable', 'cancelled'] as const)(
    'labels a %s stage without completion metrics',
    (status) => {
      const stage = snapshot().stages[0];
      const display = autoApprovalDisplay(
        snapshot({
          result: 'fallback',
          stages: [{ ...stage, status }],
        }),
      );
      expect(display?.detail).toBe(
        `classifier · 1.3s · fast · ${status} · fast-model`,
      );
    },
  );

  it('distinguishes fallback reasons without repeating the source or exposing unknown codes', () => {
    const detail = (reasonCode: AutoApprovalSnapshot['reasonCode']) =>
      autoApprovalDisplay(
        snapshot({
          result: 'fallback',
          source: 'fallback',
          reasonCode,
          stages: [],
        }),
      )?.detail;
    expect(detail('external_write')).toBe('external write · 1.3s');
    expect(detail('safety_check')).toBe('safety check · 1.3s');
    expect(detail('private-value' as AutoApprovalSnapshot['reasonCode'])).toBe(
      'reason · 1.3s',
    );
  });

  it('uses localized labels for individual and grouped approvals', async () => {
    const previous = getCurrentLanguage();
    try {
      await setLanguageAsync('zh');
      const fallback = snapshot({
        result: 'fallback',
        reasonCode: 'external_write',
      });
      expect(autoApprovalDisplay(fallback)).toMatchObject({
        label: '自动 · 转人工',
        detail: expect.stringContaining(
          '自动评估 · 工作区外写入 · 1.3s · 快速 · fast-model · 输入 0',
        ),
      });
      const blocked = snapshot({ result: 'blocked' });
      expect(autoApprovalDisplay(blocked)?.label).toBe('自动 · 已阻止');
      expect(
        autoApprovalGroupDisplay([{ autoApproval: blocked }, {}])?.detail,
      ).toBe('1 已阻止');
    } finally {
      await setLanguageAsync(previous);
    }
  });

  it.each([
    ['blocked', 'blocked', 'red'],
    ['fallback', 'cancelled', 'red'],
    ['approved', 'fallback', 'yellow'],
    ['reviewing', 'approved', 'yellow'],
    ['approved', 'approved', 'green'],
    ['approved', undefined, 'dim'],
  ] as const)('uses the group tone for %s and %s', (first, second, tone) => {
    const calls = [first, second].map((result) => ({
      autoApproval: result && snapshot({ result }),
    }));
    expect(autoApprovalGroupDisplay(calls, 600)?.tone).toBe(tone);
    if (first === 'reviewing')
      expect(autoApprovalGroupDisplay(calls, 599)?.label).toBe('Auto · 1/2');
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
