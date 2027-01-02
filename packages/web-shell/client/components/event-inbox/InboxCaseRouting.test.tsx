// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxCaseRouting } from './InboxCaseRouting';

afterEach(cleanup);

describe('InboxCaseRouting', () => {
  it('omits the disclosure for legacy cases', () => {
    const { container } = render(
      <I18nProvider language="en">
        <InboxCaseRouting routing={undefined} />
      </I18nProvider>,
    );
    expect(container.firstChild).toBeNull();
  });

  it('discloses the selection and ordered skipped candidates, not usage', () => {
    render(
      <I18nProvider language="en">
        <InboxCaseRouting
          routing={{
            outcome: 'selected',
            poolId: 'pool-1',
            modelServiceId: 'chosen',
            reasoningEffort: 'medium',
            fallbackReason: 'quota',
            skipped: [
              {
                modelServiceId: 'first',
                reasoningEffort: 'high',
                reason: 'quota',
              },
              { modelServiceId: 'second', reason: 'rate-limit' },
            ],
          }}
        />
      </I18nProvider>,
    );
    const summary = screen.getByText('Model routing: selected');
    const details = summary.closest('details');
    expect(details?.open).toBe(false);
    fireEvent.click(summary);
    expect(details?.open).toBe(true);
    expect(details?.textContent).toContain('Model pool: pool-1');
    expect(details?.textContent).toContain('Model: chosen');
    expect(details?.textContent).toContain('Reasoning effort: medium');
    screen.getByText('Fallback reason: Quota exhausted');
    expect(
      screen.getAllByRole('listitem').map((item) => item.textContent),
    ).toEqual([
      'first (Reasoning effort: high) — Quota exhausted',
      'second — Rate limited',
    ]);
    fireEvent.click(summary);
    expect(details?.open).toBe(false);
  });

  it('explains a pause without inventing a selection or skipped candidates', () => {
    render(
      <I18nProvider language="zh-CN">
        <InboxCaseRouting
          routing={{
            outcome: 'paused',
            pauseReason: 'config-invalid',
            pauseCause: 'conflicting-preferences',
            skipped: [],
          }}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByText('模型路由：已暂停'));
    screen.getByText('暂停原因: 配置无效 — 偏好冲突');
    expect(
      screen.queryByText(/模型池:|模型:|推理强度:|跳过的候选模型|回退原因/),
    ).toBeNull();
  });
});
