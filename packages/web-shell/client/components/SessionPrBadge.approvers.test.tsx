// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider, getTranslator } from '../i18n';
import {
  derivePrAttention,
  resetPrAttentionAckForTests,
} from '../utils/prAttention';
import {
  PrAttentionDetailList,
  PrAttentionSignalRow,
  SessionPrBadge,
  describePrAttention,
  selectPrimaryPrAttentionItem,
} from './SessionPrBadge';

vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Root[] = [];

function mountRoot(): { container: HTMLElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  return { container, root };
}

afterEach(() => {
  for (const root of mountedRoots.splice(0)) {
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
  resetPrAttentionAckForTests();
});

function makePr(
  activity: NonNullable<DaemonSessionPrInfo['activity']>,
): DaemonSessionPrInfo {
  return {
    number: 19877,
    url: 'https://github.com/QwenLM/qwen-code/pull/19877',
    state: 'open',
    activity,
  };
}

describe('SessionPrBadge approver login display', () => {
  it('lists single approver login in details, aria-label, and primary signal row while keeping the compact badge icon', () => {
    const botPr = makePr({
      observedAt: '2026-12-11T02:41:50Z',
      commentsObservedAt: '2026-12-11T02:41:50Z',
      checks: 'passing',
      reviewDecision: 'approved',
      approvedBy: ['qwen-code-review-bot'],
    });
    const attention = derivePrAttention('s-1', botPr);
    const describedEn = describePrAttention(attention, getTranslator('en'));
    const approvedItem = describedEn.items.find(
      (item) => item.kind === 'approved',
    );
    expect(approvedItem).toEqual({
      kind: 'approved',
      tone: 'success',
      label: 'Approved',
      detail: '@qwen-code-review-bot',
    });
    expect(describedEn.ariaLabels).toContain('Approved: @qwen-code-review-bot');

    const primary = selectPrimaryPrAttentionItem(describedEn);
    expect(primary).toEqual(approvedItem);

    const { container, root } = mountRoot();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[botPr]} sessionId="s-1" />
          <PrAttentionSignalRow item={primary!} />
          <PrAttentionDetailList described={describedEn} />
        </I18nProvider>,
      );
    });
    const badgeLink = container.querySelector('a[data-web-shell-pr-badge]');
    expect(badgeLink?.getAttribute('aria-label')).toContain(
      'Approved: @qwen-code-review-bot',
    );
    expect(
      badgeLink?.querySelector('[data-pr-signal="approved"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('@qwen-code-review-bot');
  });

  it('shows count and overflow summary in English and Chinese for multiple approvers', () => {
    const multiPr = makePr({
      observedAt: '2026-12-11T02:41:50Z',
      commentsObservedAt: '2026-12-11T02:41:50Z',
      reviewDecision: 'approved',
      approvedBy: ['yiliang114', 'qqqys', 'alice', 'bob', 'carol'],
      approvedByTotal: 7,
    });
    const attention = derivePrAttention('s-2', multiPr);

    const en = describePrAttention(attention, getTranslator('en'));
    expect(en.items.find((item) => item.kind === 'approved')).toEqual({
      kind: 'approved',
      tone: 'success',
      label: 'Approved (7)',
      detail: '@yiliang114, @qqqys, @alice, @bob, @carol (+2 more)',
    });

    const zh = describePrAttention(attention, getTranslator('zh-CN'));
    expect(zh.items.find((item) => item.kind === 'approved')).toEqual({
      kind: 'approved',
      tone: 'success',
      label: '已批准（7）',
      detail: '@yiliang114, @qqqys, @alice, @bob, @carol (另有 2 人)',
    });
  });

  it('shows approver names under review_required without flashing the compact approved icon or overriding primary priority', () => {
    const partialPr = makePr({
      observedAt: '2026-12-11T02:41:50Z',
      commentsObservedAt: '2026-12-11T02:41:50Z',
      reviewDecision: 'review_required',
      approvedBy: ['qwen-code-review-bot'],
    });
    const attention = derivePrAttention('s-3', partialPr);
    const described = describePrAttention(attention, getTranslator('en'));

    expect(described.items.map((item) => item.kind)).toEqual([
      'approved',
      'review_required',
    ]);
    expect(described.items[0]?.detail).toBe('@qwen-code-review-bot');
    expect(selectPrimaryPrAttentionItem(described)?.kind).toBe(
      'review_required',
    );
    expect(described.ariaLabels).toEqual([]);

    const { container, root } = mountRoot();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[partialPr]} sessionId="s-3" />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[data-pr-signal="approved"]')).toBeNull();
  });

  it('renders no approved row for a changes_requested PR that still carries approver logins', () => {
    const blockedPr = makePr({
      observedAt: '2026-12-11T02:41:50Z',
      commentsObservedAt: '2026-12-11T02:41:50Z',
      reviewDecision: 'changes_requested',
      approvedBy: ['alice'],
      approvedByTotal: 2,
    });
    const attention = derivePrAttention('s-5', blockedPr);
    const described = describePrAttention(attention, getTranslator('en'));

    expect(described.items.map((item) => item.kind)).toEqual([
      'changes_requested',
    ]);
    expect(described.ariaLabels).toEqual(['Changes requested']);
    expect(
      described.detailLines.filter((line) => /approved|@alice/i.test(line)),
    ).toEqual([]);

    const { container, root } = mountRoot();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge prs={[blockedPr]} sessionId="s-5" />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[data-pr-signal="approved"]')).toBeNull();
    expect(container.textContent).not.toContain('@alice');
    const badgeLink = container.querySelector('a[data-web-shell-pr-badge]');
    expect(badgeLink?.getAttribute('aria-label')).not.toContain('Approved');
  });

  it('keeps legacy approved snapshots without approvedBy rendering plain Approved with no empty subline', () => {
    const legacyPr = makePr({
      observedAt: '2026-12-11T02:41:50Z',
      reviewDecision: 'approved',
    });
    const attention = derivePrAttention('s-4', legacyPr);
    const described = describePrAttention(attention, getTranslator('en'));
    const approvedItem = described.items.find(
      (item) => item.kind === 'approved',
    );
    expect(approvedItem).toEqual({
      kind: 'approved',
      tone: 'success',
      label: 'Approved',
    });
    expect(approvedItem?.detail).toBeUndefined();
  });
});
