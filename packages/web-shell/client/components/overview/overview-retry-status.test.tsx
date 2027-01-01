// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  DaemonSessionSummary,
  DaemonStatusReportSession,
} from '@qwen-code/sdk/daemon';
import { getTranslator } from '../../i18n';
import {
  OverviewMobileProgressStrip,
  OverviewRowStatusCue,
  OverviewStatusCell,
} from './OverviewProgressBadges';
import {
  deriveSessionCards,
  isRetryingCard,
  matchesOverviewFilter,
} from './overview-model';

const retryStatus = {
  attempt: 3,
  maxRetries: 10,
  delayMs: 60_000,
  retryAt: 1_800_000_000_000,
  statusCode: 503,
};

function session(
  sessionId: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/ws-a',
    updatedAt: '2026-12-17T10:00:00.000Z',
    ...extra,
  };
}

function statusSession(
  sessionId: string,
  extra: Partial<DaemonStatusReportSession> = {},
): DaemonStatusReportSession {
  return {
    sessionId,
    workspaceCwd: '/ws-a',
    createdAt: '2026-12-17T09:00:00.000Z',
    clientCount: 1,
    subscriberCount: 0,
    attachCount: 1,
    pendingPromptCount: 0,
    pendingPermissionCount: 0,
    hasActivePrompt: true,
    lastEventId: 0,
    ...extra,
  };
}

let host: HTMLDivElement | undefined;

function render(node: ReactNode): HTMLElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(node));
  return host;
}

afterEach(() => {
  host?.remove();
  host = undefined;
  document.body.replaceChildren();
});

describe('Session Overview retry status', () => {
  it('keeps retry status on running cards while blocked states outrank it', () => {
    const cards = deriveSessionCards(
      [
        session('retrying', {
          hasActivePrompt: true,
          retryStatus,
        }),
        session('approval', {
          hasActivePrompt: true,
          isWaitingForPermission: true,
          retryStatus,
        }),
        session('plain-running', { hasActivePrompt: true }),
      ],
      undefined,
      [statusSession('retrying')],
    );
    const byId = new Map(cards.map((card) => [card.sessionId, card]));
    expect(byId.get('retrying')?.status).toBe('running');
    expect(byId.get('retrying')?.retryStatus).toEqual(retryStatus);
    expect(isRetryingCard(byId.get('retrying')!)).toBe(true);
    expect(byId.get('approval')?.status).toBe('needsApproval');
    expect(isRetryingCard(byId.get('approval')!)).toBe(false);
    expect(matchesOverviewFilter(byId.get('retrying')!, 'running')).toBe(true);
    expect(matchesOverviewFilter(byId.get('plain-running')!, 'running')).toBe(
      true,
    );
  });

  it('renders the status cell, row cue, and mobile strip with retry copy', () => {
    const t = getTranslator('en');
    const [card] = deriveSessionCards(
      [session('retrying', { hasActivePrompt: true, retryStatus })],
      undefined,
    );

    const cell = render(<OverviewStatusCell card={card} t={t} />);
    const status = cell.querySelector('[data-web-shell-session-status]');
    expect(status?.getAttribute('data-web-shell-session-status')).toBe(
      'retrying',
    );
    expect(status?.getAttribute('title')).toBe('Retrying (3/10 · 503)');
    expect(status?.textContent).toContain('Retrying');
    expect(
      status?.querySelector('[data-web-shell-session-retrying]'),
    ).not.toBeNull();

    const cue = render(<OverviewRowStatusCue card={card} t={t} />);
    const cueSpan = cue.querySelector('[data-web-shell-session-status-cue]');
    expect(cueSpan?.getAttribute('data-web-shell-session-status-cue')).toBe(
      'retrying',
    );
    expect(cueSpan?.getAttribute('title')).toBe('Retrying (3/10 · 503)');

    const strip = render(<OverviewMobileProgressStrip card={card} t={t} />);
    const mobile = strip.querySelector(
      '[data-web-shell-overview-mobile-status]',
    );
    expect(mobile?.getAttribute('data-web-shell-overview-mobile-status')).toBe(
      'retrying',
    );
    expect(mobile?.getAttribute('title')).toBe('Retrying (3/10 · 503)');
    expect(mobile?.textContent).toContain('Retrying');
  });

  it('keeps ordinary running styling when no retry is in flight and localizes retrying', () => {
    const t = getTranslator('en');
    const [card] = deriveSessionCards(
      [session('running', { hasActivePrompt: true })],
      undefined,
    );
    const cell = render(<OverviewStatusCell card={card} t={t} />);
    const status = cell.querySelector('[data-web-shell-session-status]');
    expect(status?.getAttribute('data-web-shell-session-status')).toBe(
      'running',
    );
    expect(
      status?.querySelector('[data-web-shell-session-loading]'),
    ).not.toBeNull();
    expect(
      status?.querySelector('[data-web-shell-session-retrying]'),
    ).toBeNull();

    expect(getTranslator('zh-CN')('sessionsOverview.status.retrying')).toBe(
      '重试中',
    );
    expect(getTranslator('zh-TW')('sessionsOverview.status.retrying')).toBe(
      '重試中',
    );
  });
});
