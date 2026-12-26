// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  DaemonInboxCase,
  DaemonInboxCaseDetail,
  DaemonInboxDecision,
} from '@qwen-code/sdk/daemon';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  InboxCaseOutcomeCard,
  type InboxCaseOutcomeCardProps,
} from './InboxCaseOutcomeCard';
import { outcomeMessages } from './inbox-outcome-messages';

vi.mock('./event-inbox-messages', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./event-inbox-messages')>();
  const { outcomeMessages } = await import('./inbox-outcome-messages');
  return {
    ...original,
    EVENT_INBOX_MESSAGES_EN: {
      ...original.EVENT_INBOX_MESSAGES_EN,
      ...outcomeMessages(0),
    },
    EVENT_INBOX_MESSAGES_ZH: {
      ...original.EVENT_INBOX_MESSAGES_ZH,
      ...outcomeMessages(1),
    },
    EVENT_INBOX_MESSAGES_ZH_TW: {
      ...original.EVENT_INBOX_MESSAGES_ZH_TW,
      ...outcomeMessages(2),
    },
    EVENT_INBOX_MESSAGES_RU: {
      ...original.EVENT_INBOX_MESSAGES_RU,
      ...outcomeMessages(3),
    },
    EVENT_INBOX_MESSAGES_AR: {
      ...original.EVENT_INBOX_MESSAGES_AR,
      ...outcomeMessages(4),
    },
    EVENT_INBOX_MESSAGES_JA: {
      ...original.EVENT_INBOX_MESSAGES_JA,
      ...outcomeMessages(5),
    },
  };
});

afterEach(cleanup);

const baseDecision: DaemonInboxDecision = {
  id: 'dec-1',
  caseRevision: 3,
  settingsRevision: 1,
  action: 'dispatch_playbook',
  playbookId: 'fix_ci',
  targetSessionId: 'worker-1',
  reason: 'Investigate failure',
  expectedOutcome: 'CI passes',
};

function makeDetail(
  caseOverrides: Partial<DaemonInboxCase> = {},
  history: DaemonInboxCaseDetail['history'] = [],
): DaemonInboxCaseDetail {
  return {
    case: {
      id: 'case-1',
      workspaceId: 'ws-alpha',
      correlationKey: 'pr:42',
      title: 'PR #42 CI check',
      summary: 'Checks failed.',
      eventRefs: [{ id: 'ev-1', version: 'v1' }],
      policyIds: ['pol-1'],
      state: 'awaiting_user',
      revision: 3,
      attempts: 0,
      createdAt: 10_000,
      updatedAt: 135_000,
      sessionId: 'source-session',
      decision: baseDecision,
      ...caseOverrides,
    },
    history,
  };
}

function renderCard(
  props: InboxCaseOutcomeCardProps,
  language: WebShellLanguage = 'en',
) {
  return render(
    <I18nProvider language={language}>
      <InboxCaseOutcomeCard {...props} />
    </I18nProvider>,
  );
}

describe('InboxCaseOutcomeCard', () => {
  it('returns null (0px footprint) for none and non-anomalous in_progress outcomes', () => {
    const quietDetails: DaemonInboxCaseDetail[] = [
      makeDetail({ state: 'awaiting_user', attempts: 0 }),
      makeDetail({ state: 'deferred', attempts: 1 }),
      makeDetail({ state: 'pending', attempts: 0 }),
      makeDetail({ state: 'running', sessionId: 'worker-1', attempts: 1 }),
      makeDetail({ state: 'verifying', sessionId: 'worker-1', attempts: 1 }),
    ];

    for (const detail of quietDetails) {
      const { container, unmount } = renderCard({
        detail,
        onRecheck: vi.fn(),
        onOpenSession: vi.fn(),
      });
      expect(container.firstChild).toBeNull();
      expect(container.innerHTML).toBe('');
      unmount();
    }
  });

  it('renders verified_completed with evidenced handler, duration, attempts, and read-only actions only', () => {
    const onRecheck = vi.fn();
    const onOpenSession = vi.fn();
    const detail = makeDetail(
      { state: 'completed', sessionId: 'worker-1', attempts: 1 },
      [
        {
          at: 20_000,
          state: 'running',
          reason: 'receipt',
          decisionId: baseDecision.id,
        },
        {
          at: 90_000,
          state: 'verifying',
          reason: 'verify',
          decisionId: baseDecision.id,
        },
        {
          at: 135_000,
          state: 'completed',
          reason: 'completed',
          decisionId: baseDecision.id,
        },
      ],
    );

    const { container } = renderCard({ detail, onRecheck, onOpenSession });
    const card = screen.getByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('verified_completed');
    expect(card.getAttribute('data-outcome-severity')).toBe('ok');
    expect(card.getAttribute('data-outcome-anomaly')).toBe('false');
    expect(screen.getByText('Completed and verified')).toBeTruthy();
    expect(screen.getByText('worker-1')).toBeTruthy();
    expect(screen.getByText('2m 5s')).toBeTruthy();
    expect(screen.getByText('1')).toBeTruthy();

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons.map((b) => b.textContent)).toEqual([
      'Re-check status',
      'Open session',
    ]);
    expect(container.textContent).not.toMatch(/reopen/i);

    fireEvent.click(screen.getByRole('button', { name: 'Re-check status' }));
    expect(onRecheck).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Open session' }));
    expect(onOpenSession).toHaveBeenCalledWith('ws-alpha', 'worker-1');
  });

  it('omits Open session when no onOpenSession handler is provided', () => {
    const detail = makeDetail(
      { state: 'completed', sessionId: 'worker-1', attempts: 1 },
      [
        {
          at: 20_000,
          state: 'running',
          reason: 'receipt',
          decisionId: baseDecision.id,
        },
        {
          at: 90_000,
          state: 'verifying',
          reason: 'verify',
          decisionId: baseDecision.id,
        },
        {
          at: 135_000,
          state: 'completed',
          reason: 'completed',
          decisionId: baseDecision.id,
        },
      ],
    );
    renderCard({ detail, onRecheck: vi.fn() });
    expect(
      screen.getByRole('button', { name: 'Re-check status' }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open session' })).toBeNull();
  });

  it('renders completed_unverified anomaly and omits Open session when handler lacks receipt proof', () => {
    const onOpenSession = vi.fn();
    const detail = makeDetail(
      { state: 'completed', sessionId: 'worker-1', attempts: 1 },
      [
        {
          at: 135_000,
          state: 'completed',
          reason: 'completed',
          decisionId: baseDecision.id,
        },
      ],
    );

    renderCard({ detail, onOpenSession });
    const card = screen.getByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('completed_unverified');
    expect(card.getAttribute('data-outcome-severity')).toBe('warning');
    expect(card.getAttribute('data-outcome-anomaly')).toBe('true');
    expect(card.getAttribute('role')).toBe('status');
    expect(
      screen.getByText('Completed without verification step'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open session' })).toBeNull();
    expect(screen.queryByText('worker-1')).toBeNull();
  });

  it('renders delivery_uncertain anomaly for unresolved receipt_unknown even after cancellation and never shows reopen', () => {
    const onRecheck = vi.fn();
    const onOpenSession = vi.fn();
    const detail = makeDetail(
      { state: 'cancelled', sessionId: 'worker-1', attempts: 1 },
      [
        {
          at: 30_000,
          state: 'awaiting_user',
          reason: 'receipt_unknown',
          decisionId: baseDecision.id,
        },
        {
          at: 135_000,
          state: 'cancelled',
          reason: 'cancel',
          decisionId: baseDecision.id,
        },
      ],
    );

    const { container } = renderCard({ detail, onRecheck, onOpenSession });
    const card = screen.getByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('delivery_uncertain');
    expect(card.getAttribute('data-outcome-severity')).toBe('error');
    expect(card.getAttribute('data-outcome-anomaly')).toBe('true');
    expect(screen.getByText('Delivery outcome uncertain')).toBeTruthy();
    expect(container.textContent).toMatch(/cancelled/i);
    expect(container.textContent).not.toMatch(/reopen/i);
    expect(screen.queryByRole('button', { name: 'Open session' })).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Re-check status' }),
    ).toBeTruthy();
  });

  it('renders readonly_diagnosed without implying any repair or edit occurred', () => {
    const onOpenSession = vi.fn();
    const detail = makeDetail(
      {
        state: 'awaiting_user',
        sessionId: 'diag-worker',
        attempts: 1,
        decision: undefined,
      },
      [
        {
          at: 20_000,
          state: 'running',
          reason: 'receipt',
          decisionId: 'dec-diag',
        },
        {
          at: 90_000,
          state: 'verifying',
          reason: 'verify',
          decisionId: 'dec-diag',
        },
        {
          at: 135_000,
          state: 'awaiting_user',
          reason: 'readonly_diagnosis_ready',
          decisionId: 'dec-diag',
        },
      ],
    );

    const { container } = renderCard({ detail, onOpenSession });
    const card = screen.getByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('readonly_diagnosed');
    expect(card.getAttribute('data-outcome-severity')).toBe('info');
    expect(card.getAttribute('data-outcome-anomaly')).toBe('false');
    expect(screen.getByText('Read-only diagnosis ready')).toBeTruthy();
    expect(container.textContent).toMatch(/no edits or fixes applied/i);
    expect(screen.getByText('diag-worker')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open session' }));
    expect(onOpenSession).toHaveBeenCalledWith('ws-alpha', 'diag-worker');
  });

  it('renders anomalous in_progress and needs_attention_retry for repeated attempts and respects busy', () => {
    const onRecheck = vi.fn();
    const onOpenSession = vi.fn();
    const { rerender } = renderCard({
      detail: makeDetail({
        state: 'running',
        sessionId: 'worker-1',
        attempts: 2,
      }),
      busy: true,
      onRecheck,
      onOpenSession,
    });
    const activeCard = screen.getByTestId('inbox-case-outcome-card');
    expect(activeCard.getAttribute('data-outcome-kind')).toBe('in_progress');
    expect(activeCard.getAttribute('data-outcome-anomaly')).toBe('true');
    expect(activeCard.getAttribute('aria-busy')).toBe('true');
    const recheckBtn = screen.getByRole('button', { name: 'Re-check status' });
    const openBtn = screen.getByRole('button', { name: 'Open session' });
    expect((recheckBtn as HTMLButtonElement).disabled).toBe(true);
    expect((openBtn as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <I18nProvider language="en">
        <InboxCaseOutcomeCard
          detail={makeDetail({ state: 'awaiting_user', attempts: 3 })}
          onRecheck={onRecheck}
        />
      </I18nProvider>,
    );
    expect(
      screen
        .getByTestId('inbox-case-outcome-card')
        .getAttribute('data-outcome-kind'),
    ).toBe('needs_attention_retry');
    expect(screen.getByText('3')).toBeTruthy();
  });

  it('renders not_delivered and non-cancelled delivery_uncertain anomalies without Open session', () => {
    const onRecheck = vi.fn();
    const onOpenSession = vi.fn();
    const { rerender } = renderCard({
      detail: makeDetail(
        { state: 'awaiting_user', sessionId: 'worker-1', attempts: 1 },
        [
          {
            at: 30_000,
            state: 'awaiting_user',
            reason: 'not_delivered',
            decisionId: baseDecision.id,
          },
        ],
      ),
      onRecheck,
      onOpenSession,
    });
    const notDeliveredCard = screen.getByTestId('inbox-case-outcome-card');
    expect(notDeliveredCard.getAttribute('data-outcome-kind')).toBe(
      'not_delivered',
    );
    expect(notDeliveredCard.getAttribute('data-outcome-severity')).toBe(
      'error',
    );
    expect(screen.getByText('Not delivered to session')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open session' })).toBeNull();

    rerender(
      <I18nProvider language="en">
        <InboxCaseOutcomeCard
          detail={makeDetail(
            { state: 'awaiting_user', sessionId: 'worker-1', attempts: 1 },
            [
              {
                at: 30_000,
                state: 'awaiting_user',
                reason: 'receipt_unknown',
                decisionId: baseDecision.id,
              },
            ],
          )}
          onRecheck={onRecheck}
          onOpenSession={onOpenSession}
        />
      </I18nProvider>,
    );
    const uncertainCard = screen.getByTestId('inbox-case-outcome-card');
    expect(uncertainCard.getAttribute('data-outcome-kind')).toBe(
      'delivery_uncertain',
    );
    expect(
      screen.getByText(/prior dispatch has no confirmed receipt/i),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open session' })).toBeNull();
  });

  it('hides Open session when the workspace cannot resolve to a visible trusted cwd', () => {
    const onOpenSession = vi.fn();
    const detail = makeDetail(
      { state: 'completed', sessionId: 'worker-1', attempts: 1 },
      [
        {
          at: 20_000,
          state: 'running',
          reason: 'receipt',
          decisionId: baseDecision.id,
        },
        {
          at: 90_000,
          state: 'verifying',
          reason: 'verify',
          decisionId: baseDecision.id,
        },
        {
          at: 135_000,
          state: 'completed',
          reason: 'completed',
          decisionId: baseDecision.id,
        },
      ],
    );

    const { unmount } = renderCard({
      detail,
      onOpenSession,
      resolveOpenSessionCwd: () => undefined,
    });
    expect(screen.queryByRole('button', { name: 'Open session' })).toBeNull();
    unmount();

    const resolveOpenSessionCwd = vi.fn(() => '/repo/alpha');
    renderCard({ detail, onOpenSession, resolveOpenSessionCwd });
    expect(resolveOpenSessionCwd).toHaveBeenCalledWith('ws-alpha');
    fireEvent.click(screen.getByRole('button', { name: 'Open session' }));
    expect(onOpenSession).toHaveBeenCalledWith('ws-alpha', 'worker-1');
  });

  it('renders dispatch_failed distinct from not_delivered and never offers Open session', () => {
    const detail = makeDetail(
      { state: 'cancelled', sessionId: 'worker-1', attempts: 1 },
      [
        {
          at: 20_000,
          state: 'dispatching',
          reason: 'intent',
          decisionId: baseDecision.id,
        },
        {
          at: 135_000,
          state: 'cancelled',
          reason: 'dispatch_failed',
          decisionId: baseDecision.id,
        },
      ],
    );
    renderCard({ detail, onRecheck: vi.fn() });
    const card = screen.getByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('dispatch_failed');
    expect(card.getAttribute('data-outcome-severity')).toBe('error');
    expect(screen.getByText('Dispatch failed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open session' })).toBeNull();
  });

  it('renders zero action buttons on clean cancelled case when onRecheck is omitted', () => {
    const { container } = renderCard({
      detail: makeDetail({ state: 'cancelled', attempts: 0 }),
    });
    expect(
      screen
        .getByTestId('inbox-case-outcome-card')
        .getAttribute('data-outcome-kind'),
    ).toBe('cancelled');
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });

  it('omits Re-check status while keeping Open session when onRecheck is absent', () => {
    const detail = makeDetail(
      { state: 'completed', sessionId: 'worker-1', attempts: 1 },
      [
        {
          at: 20_000,
          state: 'running',
          reason: 'receipt',
          decisionId: baseDecision.id,
        },
        {
          at: 90_000,
          state: 'verifying',
          reason: 'verify',
          decisionId: baseDecision.id,
        },
        {
          at: 135_000,
          state: 'completed',
          reason: 'completed',
          decisionId: baseDecision.id,
        },
      ],
    );
    const { container } = renderCard({
      detail,
      onOpenSession: vi.fn(),
    });
    expect(
      screen
        .getByTestId('inbox-case-outcome-card')
        .getAttribute('data-outcome-kind'),
    ).toBe('verified_completed');
    expect(
      Array.from(container.querySelectorAll('button')).map(
        (button) => button.textContent,
      ),
    ).toEqual(['Open session']);
  });

  it('provides complete locale catalogs with zero simplified glyphs in zh-TW and renders across locales', () => {
    const en = outcomeMessages(0);
    const enKeys = Object.keys(en).sort();
    expect(enKeys.length).toBeGreaterThan(15);

    for (let index = 1; index < 6; index += 1) {
      const catalog = outcomeMessages(index);
      expect(Object.keys(catalog).sort()).toEqual(enKeys);
      for (const key of enKeys) {
        expect(catalog[key]!.trim()).not.toBe('');
        expect(catalog[key], `locale ${index} ${key}`).not.toBe(en[key]);
        if (index === 2) {
          expect(`${key}: ${catalog[key]}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }

    const detail = makeDetail(
      {
        state: 'completed',
        decision: { ...baseDecision, action: 'dismiss_event' },
      },
      [],
    );
    for (const [language, expectedTitle] of [
      ['en', 'Completed and verified'],
      ['zh-CN', '已验证并完成'],
      ['zh-TW', '已驗證並完成'],
      ['ru', 'Завершено и проверено'],
      ['ar', 'مكتمل ومؤكّد'],
      ['ja', '完了および確認済み'],
    ] as const) {
      const { unmount } = renderCard({ detail }, language);
      expect(screen.getByText(expectedTitle)).toBeTruthy();
      unmount();
    }
  });

  it('scales all CSS module font-size declarations via --web-shell-font-scale with no raw px font-size', () => {
    const css = readFileSync(
      resolve(__dirname, './InboxCaseOutcomeCard.module.css'),
      'utf8',
    );
    const fontSizeDecls = Array.from(css.matchAll(/font-size\s*:\s*([^;]+);/g));
    expect(fontSizeDecls.length).toBeGreaterThan(0);
    for (const match of fontSizeDecls) {
      expect(match[1]).toContain('--web-shell-font-scale');
    }
  });
});
