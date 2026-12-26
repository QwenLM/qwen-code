// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { InboxPreferenceSuggestionBar } from './InboxPreferenceSuggestionBar';
import { preferenceMessages } from './inbox-preference-messages';
import type { InboxPreferenceSuggestion } from './inbox-preference-suggestions';

vi.mock('./event-inbox-messages', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./event-inbox-messages')>();
  const { preferenceMessages } = await import('./inbox-preference-messages');
  return {
    ...original,
    EVENT_INBOX_MESSAGES_EN: {
      ...original.EVENT_INBOX_MESSAGES_EN,
      ...preferenceMessages(0),
    },
    EVENT_INBOX_MESSAGES_ZH: {
      ...original.EVENT_INBOX_MESSAGES_ZH,
      ...preferenceMessages(1),
    },
    EVENT_INBOX_MESSAGES_ZH_TW: {
      ...original.EVENT_INBOX_MESSAGES_ZH_TW,
      ...preferenceMessages(2),
    },
    EVENT_INBOX_MESSAGES_RU: {
      ...original.EVENT_INBOX_MESSAGES_RU,
      ...preferenceMessages(3),
    },
    EVENT_INBOX_MESSAGES_AR: {
      ...original.EVENT_INBOX_MESSAGES_AR,
      ...preferenceMessages(4),
    },
    EVENT_INBOX_MESSAGES_JA: {
      ...original.EVENT_INBOX_MESSAGES_JA,
      ...preferenceMessages(5),
    },
  };
});

afterEach(cleanup);

function makeSuggestion(
  overrides: Partial<InboxPreferenceSuggestion> = {},
): InboxPreferenceSuggestion {
  return {
    patternKey:
      '["ws-main","pr_attention","failingCi","dispatch_playbook","diagnose_pr_readonly"]',
    workspaceId: 'ws-main',
    eventKind: 'pr_attention',
    prSignal: 'failingCi',
    action: 'dispatch_playbook',
    playbookId: 'diagnose_pr_readonly',
    approvalCount: 3,
    lastApprovedAt: 3_000,
    ...overrides,
  };
}

function renderBar(
  suggestions: readonly InboxPreferenceSuggestion[],
  {
    language = 'en',
    disabled = false,
    onReviewDraft = vi.fn(),
    onDismiss = vi.fn(),
  }: {
    language?: WebShellLanguage;
    disabled?: boolean;
    onReviewDraft?: (suggestion: InboxPreferenceSuggestion) => void;
    onDismiss?: (patternKey: string) => void;
  } = {},
) {
  const view = render(
    <I18nProvider language={language}>
      <InboxPreferenceSuggestionBar
        suggestions={suggestions}
        disabled={disabled}
        onReviewDraft={onReviewDraft}
        onDismiss={onDismiss}
      />
    </I18nProvider>,
  );
  return { ...view, onReviewDraft, onDismiss };
}

describe('InboxPreferenceSuggestionBar', () => {
  it('renders null (0px footprint) when there are no suggestions', () => {
    const { container } = renderBar([]);
    expect(container.firstChild).toBeNull();
    expect(container.innerHTML).toBe('');
  });

  it('shows at most one compact top suggestion and routes Review draft / Not now callbacks', () => {
    const first = makeSuggestion();
    const second = makeSuggestion({
      patternKey: '["ws-docs","turn_errored","","create_session",""]',
      workspaceId: 'ws-docs',
      eventKind: 'turn_errored',
      prSignal: undefined,
      action: 'create_session',
      playbookId: undefined,
      approvalCount: 3,
    });

    const onReviewDraft = vi.fn();
    const onDismiss = vi.fn();
    const { container } = renderBar([first, second], {
      onReviewDraft,
      onDismiss,
    });

    const region = screen.getByRole('region', {
      name: 'Handling preference suggestion',
    });
    expect(region.textContent).toContain(
      'Approved 3× · PR attention (Failing CI) → Dispatch playbook · diagnose_pr_readonly',
    );
    expect(region.textContent).toContain('ws-main');
    expect(container.textContent).not.toContain('ws-docs');
    expect(container.textContent).not.toContain('Create session');

    fireEvent.click(screen.getByRole('button', { name: 'Review draft' }));
    expect(onReviewDraft).toHaveBeenCalledTimes(1);
    expect(onReviewDraft).toHaveBeenCalledWith(first);
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledWith(first.patternKey);
    expect(onReviewDraft).toHaveBeenCalledTimes(1);
  });

  it('disables both actions when disabled', () => {
    renderBar([makeSuggestion()], { disabled: true });
    expect(
      (
        screen.getByRole('button', {
          name: 'Review draft',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Not now' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('falls back cleanly for unknown event kinds or PR signals', () => {
    const suggestion = makeSuggestion({
      eventKind: 'custom_event_kind',
      prSignal: undefined,
      action: 'dismiss_event',
      playbookId: undefined,
      approvalCount: 4,
    });
    renderBar([suggestion]);
    expect(screen.getByRole('region').textContent).toContain(
      'Approved 4× · custom_event_kind → Dismiss event',
    );
  });

  it('renders localized strings across zh-CN, zh-TW, ru, ar, and ja locales', () => {
    const suggestion = makeSuggestion();
    const cases: Array<[WebShellLanguage, string, string, string]> = [
      [
        'zh-CN',
        '已批准 3 次 · PR 待处理 (CI 失败) → 派发剧本 · diagnose_pr_readonly',
        '查看草稿',
        '暂不需要',
      ],
      [
        'zh-TW',
        '已核准 3 次 · PR 待處理 (CI 失敗) → 派發劇本 · diagnose_pr_readonly',
        '檢視草稿',
        '暫不需要',
      ],
      [
        'ru',
        'Одобрено 3 раза · Внимание к PR (Сбой CI) → Запустить сценарий · diagnose_pr_readonly',
        'Проверить черновик',
        'Не сейчас',
      ],
      [
        'ar',
        'تمت الموافقة 3 مرات · طلب سحب يحتاج متابعة (فشل CI) → تشغيل خطة العمل · diagnose_pr_readonly',
        'مراجعة المسودة',
        'ليس الآن',
      ],
      [
        'ja',
        '承認 3 回 · PR の確認が必要 (CI の失敗) → プレイブックを実行 · diagnose_pr_readonly',
        '下書きを確認',
        '今はしない',
      ],
    ];

    for (const [language, summary, reviewLabel, dismissLabel] of cases) {
      const view = renderBar([suggestion], { language });
      expect(screen.getByRole('region').textContent).toContain(summary);
      expect(screen.getByRole('button', { name: reviewLabel })).toBeTruthy();
      expect(screen.getByRole('button', { name: dismissLabel })).toBeTruthy();
      view.unmount();
    }
  });

  it('provides complete six-locale messages with valid placeholders, plurals, and zero simplified glyphs in zh-TW', () => {
    const catalogs = [0, 1, 2, 3, 4, 5].map((index) =>
      preferenceMessages(index),
    );
    const enKeys = Object.keys(catalogs[0]!).sort();
    expect(enKeys.length).toBeGreaterThanOrEqual(20);

    const resolveEntry = (
      entry: string | ((vars?: Record<string, string | number>) => string),
      count: number,
    ) =>
      typeof entry === 'function'
        ? entry({ count, event: 'EV', action: 'ACT' })
        : entry;

    for (let index = 1; index < catalogs.length; index += 1) {
      expect(Object.keys(catalogs[index]!).sort()).toEqual(enKeys);
    }

    for (const key of enKeys) {
      const enA = resolveEntry(catalogs[0]![key]!, 3);
      const enB = resolveEntry(catalogs[0]![key]!, 11);
      expect(enA.trim()).not.toBe('');
      const hasCount = enA.includes('3') && enB.includes('11') && enA !== enB;

      for (let index = 1; index < catalogs.length; index += 1) {
        const textA = resolveEntry(catalogs[index]![key]!, 3);
        const textB = resolveEntry(catalogs[index]![key]!, 11);
        expect(textA.trim()).not.toBe('');
        expect(textA).not.toBe(enA);
        if (hasCount) {
          expect(textA).toContain('3');
          expect(textB).toContain('11');
          expect(textA).toContain('EV');
          expect(textA).toContain('ACT');
        }
        if (index === 2) {
          expect(`${key}: ${textA}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }

    const ruSummary = catalogs[3]!['eventInbox.preference.summary']!;
    expect(resolveEntry(ruSummary, 1)).toContain('Одобрено 1 раз');
    expect(resolveEntry(ruSummary, 2)).toContain('Одобрено 2 раза');
    expect(resolveEntry(ruSummary, 5)).toContain('Одобрено 5 раз');

    const arSummary = catalogs[4]!['eventInbox.preference.summary']!;
    expect(resolveEntry(arSummary, 1)).toContain('1 مرة');
    expect(resolveEntry(arSummary, 2)).toContain('2 مرتين');
    expect(resolveEntry(arSummary, 3)).toContain('3 مرات');
    expect(resolveEntry(arSummary, 11)).toContain('11 مرةً');
  });

  it('uses --web-shell-font-scale for every font-size declaration in InboxPreferenceSuggestionBar.module.css', () => {
    const css = readFileSync(
      resolve(__dirname, './InboxPreferenceSuggestionBar.module.css'),
      'utf8',
    );
    const fontSizeMatches = [...css.matchAll(/font-size\s*:\s*([^;]+);/gi)];
    expect(fontSizeMatches.length).toBeGreaterThan(0);
    for (const [, value] of fontSizeMatches) {
      expect(value).toContain('--web-shell-font-scale');
    }
  });

  it('wraps the full summary and workspace instead of clipping them at narrow widths', () => {
    const css = readFileSync(
      resolve(__dirname, './InboxPreferenceSuggestionBar.module.css'),
      'utf8',
    );
    expect(css).not.toMatch(/@media\s*\(max-width/);
    expect(css).not.toMatch(/@container\s*\(max-width/);
    expect(css).toMatch(/\.content\s*\{[^}]*flex-wrap\s*:\s*wrap/);
    expect(css).toMatch(
      /\.summary\s*\{[^}]*white-space\s*:\s*normal[^}]*overflow-wrap\s*:\s*anywhere/,
    );
    expect(css).toMatch(
      /\.workspace\s*\{[^}]*white-space\s*:\s*normal[^}]*overflow-wrap\s*:\s*anywhere/,
    );
    expect(css).not.toMatch(/\.workspace\s*\{[^}]*display\s*:\s*none/);
  });
});
