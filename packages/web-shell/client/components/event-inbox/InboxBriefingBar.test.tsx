// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  InboxBriefingBar,
  MAX_BRIEFING_VISIBLE_CASES,
} from './InboxBriefingBar';
import type { InboxBriefing } from './inbox-briefing';
import { briefingMessages } from './inbox-briefing-messages';

vi.mock('./event-inbox-messages', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./event-inbox-messages')>();
  const { briefingMessages } = await import('./inbox-briefing-messages');
  return {
    ...original,
    EVENT_INBOX_MESSAGES_EN: {
      ...original.EVENT_INBOX_MESSAGES_EN,
      ...briefingMessages(0),
    },
    EVENT_INBOX_MESSAGES_ZH: {
      ...original.EVENT_INBOX_MESSAGES_ZH,
      ...briefingMessages(1),
    },
    EVENT_INBOX_MESSAGES_ZH_TW: {
      ...original.EVENT_INBOX_MESSAGES_ZH_TW,
      ...briefingMessages(2),
    },
    EVENT_INBOX_MESSAGES_RU: {
      ...original.EVENT_INBOX_MESSAGES_RU,
      ...briefingMessages(3),
    },
    EVENT_INBOX_MESSAGES_AR: {
      ...original.EVENT_INBOX_MESSAGES_AR,
      ...briefingMessages(4),
    },
  };
});

afterEach(cleanup);

function makeCase(
  id: string,
  overrides: Partial<DaemonInboxCase> = {},
): DaemonInboxCase {
  return {
    id,
    workspaceId: 'ws-main',
    correlationKey: `corr-${id}`,
    title: `Review ${id}`,
    summary: '',
    eventRefs: [{ id: `ev-${id}`, version: 'v1' }],
    policyIds: [],
    state: 'awaiting_user',
    revision: 1,
    attempts: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function renderBar(
  briefing: InboxBriefing,
  {
    language = 'en',
    onSelectCase = vi.fn(),
    onDismiss = vi.fn(),
    busy = false,
  }: {
    language?: WebShellLanguage;
    onSelectCase?: (id: string) => void;
    onDismiss?: () => void;
    busy?: boolean;
  } = {},
) {
  const view = render(
    <I18nProvider language={language}>
      <InboxBriefingBar
        briefing={briefing}
        onSelectCase={onSelectCase}
        onDismiss={onDismiss}
        busy={busy}
      />
    </I18nProvider>,
  );
  return { ...view, onSelectCase, onDismiss };
}

describe('InboxBriefingBar', () => {
  it('renders null (0px footprint) when there are no new decisions', () => {
    const quietCases: InboxBriefing[] = [
      { newCases: [], manualCount: 0, hasChanges: false },
      { newCases: [], activeCount: 3, manualCount: 2, hasChanges: false },
      { newCases: [makeCase('c1')], manualCount: 0, hasChanges: false },
      { newCases: [], activeCount: 1, manualCount: 1, hasChanges: true },
    ];

    for (const briefing of quietCases) {
      const { container, unmount } = renderBar(briefing);
      expect(container.firstChild).toBeNull();
      expect(container.innerHTML).toBe('');
      unmount();
    }
  });

  it('renders a compact collapsible single-line bar without fabricated completed or auto-handled counts', () => {
    const briefing: InboxBriefing = {
      newCases: [makeCase('c1')],
      manualCount: 0,
      hasChanges: true,
    };
    const { container } = renderBar(briefing);
    const toggle = screen.getByRole('button', { name: '1 new decision' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
    expect(container.textContent).not.toMatch(
      /completed|auto-handled|archived|in progress|needing attention/i,
    );
  });

  it('includes activeCount and manualCount only when provided and positive', () => {
    const { rerender } = renderBar({
      newCases: [makeCase('c1'), makeCase('c2')],
      activeCount: 3,
      manualCount: 1,
      hasChanges: true,
    });
    expect(
      screen.getByRole('button', {
        name: '2 new decisions · 3 in progress · 1 needing attention',
      }),
    ).toBeTruthy();

    rerender(
      <I18nProvider language="en">
        <InboxBriefingBar
          briefing={{
            newCases: [makeCase('c1')],
            activeCount: 0,
            manualCount: -2,
            hasChanges: true,
          }}
          onSelectCase={vi.fn()}
          onDismiss={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(screen.getByRole('button', { name: '1 new decision' })).toBeTruthy();
  });

  it('expands up to 5 new cases plus overflow count, routes clicks via onSelectCase, and dismisses cleanly', () => {
    const cases = Array.from({ length: 7 }, (_, i) =>
      makeCase(`case-${i + 1}`, {
        title: i === 0 ? '   ' : `Task #${i + 1}`,
        workspaceId: `ws-${i + 1}`,
      }),
    );
    const onSelectCase = vi.fn();
    const onDismiss = vi.fn();
    const { rerender, container } = renderBar(
      { newCases: cases, manualCount: 0, hasChanges: true },
      { onSelectCase, onDismiss },
    );

    const toggle = screen.getByRole('button', { name: '7 new decisions' });
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const list = screen.getByRole('list');
    const caseButtons = list.querySelectorAll('button');
    expect(caseButtons).toHaveLength(MAX_BRIEFING_VISIBLE_CASES);
    // Blank title falls back to case id.
    expect(caseButtons[0]?.textContent).toContain('case-1');
    expect(caseButtons[4]?.textContent).toContain('Task #5');
    expect(screen.queryByText('Task #6')).toBeNull();
    expect(screen.getByText('+2 more')).toBeTruthy();

    fireEvent.click(caseButtons[2]!);
    expect(onSelectCase).toHaveBeenCalledTimes(1);
    expect(onSelectCase).toHaveBeenCalledWith('case-3');
    expect(onDismiss).not.toHaveBeenCalled();

    // Toggling again collapses the list cleanly.
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('list')).toBeNull();

    // Re-expand then dismiss to verify reset on hide/reappear.
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Collapsing back to 0px and returning later resets expanded state to compact single line.
    rerender(
      <I18nProvider language="en">
        <InboxBriefingBar
          briefing={{ newCases: [], manualCount: 0, hasChanges: false }}
          onSelectCase={onSelectCase}
          onDismiss={onDismiss}
        />
      </I18nProvider>,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <I18nProvider language="en">
        <InboxBriefingBar
          briefing={{
            newCases: [makeCase('case-8')],
            manualCount: 0,
            hasChanges: true,
          }}
          onSelectCase={onSelectCase}
          onDismiss={onDismiss}
        />
      </I18nProvider>,
    );
    expect(
      screen
        .getByRole('button', { name: '1 new decision' })
        .getAttribute('aria-expanded'),
    ).toBe('false');
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('omits the overflow row when 5 or fewer new cases exist', () => {
    const cases = Array.from({ length: 5 }, (_, i) => makeCase(`c-${i + 1}`));
    renderBar({ newCases: cases, manualCount: 0, hasChanges: true });
    fireEvent.click(screen.getByRole('button', { name: '5 new decisions' }));
    expect(screen.getByRole('list').querySelectorAll('button')).toHaveLength(5);
    expect(screen.queryByText(/more/i)).toBeNull();
  });

  it('disables case buttons while busy and restores them when idle', () => {
    const onSelectCase = vi.fn();
    const briefing: InboxBriefing = {
      newCases: [makeCase('c1'), makeCase('c2')],
      manualCount: 0,
      hasChanges: true,
    };
    const { rerender } = renderBar(briefing, { onSelectCase, busy: true });
    fireEvent.click(screen.getByRole('button', { name: '2 new decisions' }));
    const caseButtons = screen
      .getByRole('list')
      .querySelectorAll<HTMLButtonElement>('button');
    expect([...caseButtons].every((button) => button.disabled)).toBe(true);
    for (const button of caseButtons) fireEvent.click(button);
    expect(onSelectCase).not.toHaveBeenCalled();

    rerender(
      <I18nProvider language="en">
        <InboxBriefingBar
          briefing={briefing}
          onSelectCase={onSelectCase}
          onDismiss={vi.fn()}
          busy={false}
        />
      </I18nProvider>,
    );
    expect([...caseButtons].every((button) => !button.disabled)).toBe(true);
    fireEvent.click(caseButtons[1]!);
    expect(onSelectCase).toHaveBeenCalledWith('c2');
  });

  it('renders localized strings across zh-CN, zh-TW, ru, and ar locales', () => {
    const briefing: InboxBriefing = {
      newCases: [makeCase('c1'), makeCase('c2'), makeCase('c3')],
      activeCount: 1,
      manualCount: 2,
      hasChanges: true,
    };

    const cases: Array<[WebShellLanguage, string, string]> = [
      ['zh-CN', '新增 3 项待决策 · 1 项处理中 · 2 项需人工关注', '已读'],
      ['zh-TW', '新增 3 項待決策 · 1 項處理中 · 2 項需人工關注', '已讀'],
      ['ru', '3 новых решения · в работе: 1 · требуют внимания: 2', 'Скрыть'],
      ['ar', '3 قرارات جديدة · قيد المعالجة: 1 · تحتاج إلى انتباه: 2', 'إخفاء'],
    ];

    for (const [language, summaryLabel, dismissLabel] of cases) {
      const view = renderBar(briefing, { language });
      expect(screen.getByRole('button', { name: summaryLabel })).toBeTruthy();
      expect(screen.getByRole('button', { name: dismissLabel })).toBeTruthy();
      view.unmount();
    }
  });

  it('provides complete five-locale messages with valid placeholders, plurals, and zero simplified glyphs in zh-TW', () => {
    const catalogs = [0, 1, 2, 3, 4].map((index) => briefingMessages(index));
    const enKeys = Object.keys(catalogs[0]!).sort();
    expect(enKeys.length).toBeGreaterThanOrEqual(6);

    const resolveEntry = (
      entry: string | ((vars?: Record<string, string | number>) => string),
      count: number,
    ) => (typeof entry === 'function' ? entry({ count }) : entry);

    for (let index = 1; index < catalogs.length; index++) {
      expect(Object.keys(catalogs[index]!).sort()).toEqual(enKeys);
    }

    for (const key of enKeys) {
      const enA = resolveEntry(catalogs[0]![key]!, 3);
      const enB = resolveEntry(catalogs[0]![key]!, 8);
      expect(enA.trim()).not.toBe('');
      const hasCount = enA.includes('3') && enB.includes('8') && enA !== enB;

      for (let index = 1; index < catalogs.length; index++) {
        const textA = resolveEntry(catalogs[index]![key]!, 3);
        const textB = resolveEntry(catalogs[index]![key]!, 8);
        expect(textA.trim()).not.toBe('');
        expect(textA).not.toBe(enA);
        if (hasCount) {
          expect(textA).toContain('3');
          expect(textB).toContain('8');
        }
        if (index === 2) {
          expect(`${key}: ${textA}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }

    // Verify Russian and Arabic plural branches directly.
    const ruNew = catalogs[3]!['eventInbox.briefing.newCases']!;
    expect(resolveEntry(ruNew, 1)).toBe('1 новое решение');
    expect(resolveEntry(ruNew, 2)).toBe('2 новых решения');
    expect(resolveEntry(ruNew, 5)).toBe('5 новых решений');

    const arNew = catalogs[4]!['eventInbox.briefing.newCases']!;
    expect(resolveEntry(arNew, 1)).toBe('1 قرار جديد');
    expect(resolveEntry(arNew, 2)).toBe('2 قراران جديدان');
    expect(resolveEntry(arNew, 3)).toBe('3 قرارات جديدة');
    expect(resolveEntry(arNew, 11)).toBe('11 قرارًا جديدًا');
  });

  it('uses --web-shell-font-scale for every font-size declaration in InboxBriefingBar.module.css', () => {
    const css = readFileSync(
      resolve(__dirname, './InboxBriefingBar.module.css'),
      'utf8',
    );
    const fontSizeMatches = [...css.matchAll(/font-size\s*:\s*([^;]+);/gi)];
    expect(fontSizeMatches.length).toBeGreaterThan(0);
    for (const [, value] of fontSizeMatches) {
      expect(value).toContain('--web-shell-font-scale');
    }
  });
});
