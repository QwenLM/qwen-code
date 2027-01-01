// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  OverviewTriageSummary,
  type OverviewTriageSummaryProps,
} from './OverviewTriageSummary';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const COUNTS = {
  question: 2,
  approval: 1,
  error: 0,
  prAttention: 3,
} as const;

const SUMMARY = { total: 6, counts: COUNTS };

function byAttr<T extends HTMLElement = HTMLElement>(
  parent: ParentNode,
  selector: string,
): T | null {
  return parent.querySelector<T>(selector);
}

describe('OverviewTriageSummary', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function renderSummary(
    overrides: Partial<ComponentProps<typeof OverviewTriageSummary>> = {},
    language: WebShellLanguage = 'en',
  ): OverviewTriageSummaryProps {
    const props: OverviewTriageSummaryProps = {
      summary: SUMMARY,
      activeFilter: null,
      onFilterChange: vi.fn(),
      ...overrides,
    };
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <OverviewTriageSummary {...props} />
        </I18nProvider>,
      );
    });
    return props;
  }

  it('renders the all button plus only non-zero reason buttons with counts', () => {
    renderSummary();

    const group = byAttr(container, '[data-web-shell-overview-triage]');
    expect(group).not.toBeNull();
    expect(group!.getAttribute('role')).toBe('group');
    expect(group!.getAttribute('aria-label')).toBe('Session triage');

    const all = byAttr<HTMLButtonElement>(
      container,
      '[data-web-shell-overview-triage-filter="all"]',
    );
    expect(all).not.toBeNull();
    expect(all!.textContent).toBe('Actionable 6');
    expect(all!.getAttribute('aria-pressed')).toBe('false');

    const rendered = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-overview-triage-filter]',
      ),
    ].map((button) =>
      button.getAttribute('data-web-shell-overview-triage-filter'),
    );
    expect(rendered).toEqual(['all', 'question', 'approval', 'prAttention']);
    expect(
      byAttr(container, '[data-web-shell-overview-triage-filter="error"]'),
    ).toBeNull();
    expect(
      byAttr(container, '[data-web-shell-overview-triage-filter="question"]')
        ?.textContent,
    ).toBe('Questions2');
    expect(
      byAttr(container, '[data-web-shell-overview-triage-filter="approval"]')
        ?.textContent,
    ).toBe('Approvals1');
    expect(
      byAttr(container, '[data-web-shell-overview-triage-filter="prAttention"]')
        ?.textContent,
    ).toBe('PR needs action3');
  });

  it('toggles the main filter and each reason filter through callbacks', () => {
    const idleProps = renderSummary();
    act(() =>
      byAttr<HTMLButtonElement>(
        container,
        '[data-web-shell-overview-triage-filter="all"]',
      )!.click(),
    );
    expect(idleProps.onFilterChange).toHaveBeenCalledWith('all');

    const activeAllProps = renderSummary({ activeFilter: 'all' });
    const activeAll = byAttr<HTMLButtonElement>(
      container,
      '[data-web-shell-overview-triage-filter="all"]',
    )!;
    expect(activeAll.getAttribute('aria-pressed')).toBe('true');
    act(() => activeAll.click());
    expect(activeAllProps.onFilterChange).toHaveBeenCalledWith(null);

    const reasonProps = renderSummary();
    act(() =>
      byAttr<HTMLButtonElement>(
        container,
        '[data-web-shell-overview-triage-filter="question"]',
      )!.click(),
    );
    expect(reasonProps.onFilterChange).toHaveBeenCalledWith('question');

    const activeReasonProps = renderSummary({ activeFilter: 'question' });
    const activeReason = byAttr<HTMLButtonElement>(
      container,
      '[data-web-shell-overview-triage-filter="question"]',
    )!;
    expect(activeReason.getAttribute('aria-pressed')).toBe('true');
    expect(
      byAttr(
        container,
        '[data-web-shell-overview-triage-filter="approval"]',
      )?.getAttribute('aria-pressed'),
    ).toBe('false');
    act(() => activeReason.click());
    expect(activeReasonProps.onFilterChange).toHaveBeenCalledWith(null);

    const otherReasonProps = renderSummary({ activeFilter: 'approval' });
    act(() =>
      byAttr<HTMLButtonElement>(
        container,
        '[data-web-shell-overview-triage-filter="prAttention"]',
      )!.click(),
    );
    expect(otherReasonProps.onFilterChange).toHaveBeenCalledWith('prAttention');
  });

  it('keeps the active reason chip visible at zero so the filter remains clearable', () => {
    const props = renderSummary({
      activeFilter: 'error',
      summary: {
        total: 0,
        counts: { question: 0, approval: 0, error: 0, prAttention: 0 },
      },
    });
    const chip = byAttr<HTMLButtonElement>(
      container,
      '[data-web-shell-overview-triage-filter="error"]',
    );
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toBe('Errors0');
    expect(chip!.getAttribute('aria-pressed')).toBe('true');
    act(() => chip!.click());
    expect(props.onFilterChange).toHaveBeenCalledWith(null);
  });

  it('keeps only the all button when nothing is actionable', () => {
    renderSummary({
      summary: {
        total: 0,
        counts: { question: 0, approval: 0, error: 0, prAttention: 0 },
      },
    });

    const buttons = container.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-overview-triage-filter]',
    );
    expect(buttons).toHaveLength(1);
    expect(
      buttons[0]!.getAttribute('data-web-shell-overview-triage-filter'),
    ).toBe('all');
    expect(buttons[0]!.textContent).toBe('Actionable 0');
  });

  it('renders localized labels in all five shipped languages', () => {
    const cases: Array<[WebShellLanguage, string, string]> = [
      ['en', 'Session triage', 'Actionable 6'],
      ['zh-CN', '待处理汇总', '待处理 6'],
      ['zh-TW', '待處理總覽', '待處理 6'],
      ['ru', 'Требующие внимания', 'Требуют действия: 6'],
      ['ar', 'الجلسات التي تحتاج إلى إجراء', 'بحاجة إلى إجراء 6'],
      ['ja', 'セッションのトリアージ', '対応可能 6'],
    ];
    for (const [language, groupLabel, allLabel] of cases) {
      renderSummary({}, language);
      expect(
        byAttr(container, '[data-web-shell-overview-triage]')?.getAttribute(
          'aria-label',
        ),
      ).toBe(groupLabel);
      expect(
        byAttr<HTMLButtonElement>(
          container,
          '[data-web-shell-overview-triage-filter="all"]',
        )?.textContent,
      ).toBe(allLabel);
      const labels = [
        ...container.querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-overview-triage-filter]',
        ),
      ].map((button) => button.textContent ?? '');
      for (const text of labels) {
        expect(text).not.toContain('sessionsOverview.');
      }
    }

    renderSummary({}, 'zh-CN');
    expect(
      byAttr(container, '[data-web-shell-overview-triage-filter="question"]')
        ?.textContent,
    ).toBe('待回答2');
    expect(
      byAttr(container, '[data-web-shell-overview-triage-filter="approval"]')
        ?.textContent,
    ).toBe('待审批1');
    expect(
      byAttr(container, '[data-web-shell-overview-triage-filter="prAttention"]')
        ?.textContent,
    ).toBe('PR 需处理3');
  });
});

describe('OverviewTriageSummary.module.css contracts', () => {
  it('enforces 44px touch targets, single-row scrolling, and scaled 12px text floor', () => {
    const css = readFileSync(
      resolve(import.meta.dirname, './OverviewTriageSummary.module.css'),
      'utf8',
    );
    const root = postcss.parse(css);
    const rules = new Map<string, Map<string, string>>();

    root.walkRules((rule) => {
      const selector = rule.selector.replace(/\s+/g, ' ').trim();
      const decls = rules.get(selector) ?? new Map<string, string>();
      rule.walkDecls((decl) => {
        decls.set(decl.prop, decl.value.replace(/\s+/g, ' ').trim());
      });
      rules.set(selector, decls);

      rule.walkDecls('font-size', (decl) => {
        const value = decl.value.replace(/\s+/g, ' ').trim();
        expect(value, `${selector} font-size`).toContain(
          '--web-shell-font-scale',
        );
        const pxMatch = /(\d+(?:\.\d+)?)px/.exec(value);
        expect(pxMatch, `${selector} px floor`).not.toBeNull();
        expect(Number(pxMatch![1])).toBeGreaterThanOrEqual(12);
      });
    });

    const button = rules.get('.button');
    expect(button).toBeDefined();
    expect(button!.get('min-width')).toContain('44px');
    expect(button!.get('min-height')).toContain('44px');
    expect(button!.get('touch-action')).toBe('manipulation');

    const row = rules.get('.triage');
    expect(row?.get('flex-wrap')).toBe('nowrap');
    expect(row?.get('overflow-x')).toBe('auto');
  });
});
