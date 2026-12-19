// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { SessionPrBadge } from './SessionPrBadge';
import { resetPrAttentionAckForTests } from '../utils/prAttention';

describe('SessionPrBadge compact inline signal capping', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetPrAttentionAckForTests();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.body.replaceChildren();
    resetPrAttentionAckForTests();
  });

  it('caps compact badges to the top two signals plus +N while keeping full aria-label and tooltip details', () => {
    const now = new Date().toISOString();
    const busyPr: DaemonSessionPrInfo = {
      number: 21185,
      url: 'https://github.com/QwenLM/qwen-code/pull/21185',
      state: 'open',
      activity: {
        observedAt: now,
        commentsObservedAt: now,
        headSha: 'b'.repeat(40),
        mergeable: 'conflicting',
        checks: 'failing',
        failingChecks: ['CI / unit', 'CI / lint'],
        unresolvedReviewThreads: 3,
        reviewDecision: 'changes_requested',
      },
    };

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge
            prs={[busyPr]}
            sessionId="compact-cap-session"
            compact
            watchIconOnly
          />
        </I18nProvider>,
      );
    });

    const badge = host.querySelector<HTMLAnchorElement>(
      'a[data-web-shell-pr-badge]',
    )!;
    expect(badge.querySelector('[data-pr-signal="conflict"]')).not.toBeNull();
    expect(badge.querySelector('[data-pr-signal="ci"]')?.textContent).toBe('2');
    expect(
      badge.querySelector('[data-pr-signal="unresolved_threads"]'),
    ).toBeNull();
    expect(
      badge.querySelector('[data-pr-signal="changes_requested"]'),
    ).toBeNull();
    const overflow = badge.querySelector<HTMLElement>(
      '[data-pr-signal-overflow]',
    );
    expect(overflow).not.toBeNull();
    expect(overflow!.dataset.prSignalOverflow).toBe('2');
    expect(overflow!.textContent).toBe('+2');

    // Full details stay accessible in aria-label and hover tooltip.
    expect(badge.getAttribute('aria-label')).toContain('Merge conflict');
    expect(badge.getAttribute('aria-label')).toContain('CI failing (2)');
    expect(badge.getAttribute('aria-label')).toContain('3 unresolved');
    expect(badge.getAttribute('aria-label')).toContain('Changes requested');

    act(() => badge.focus());
    const tooltip = document.querySelector<HTMLElement>(
      '[data-web-shell-pr-badge-tooltip]',
    );
    expect(
      tooltip?.querySelector('[data-pr-signal="conflict"]'),
    ).not.toBeNull();
    expect(tooltip?.querySelector('[data-pr-signal="ci"]')).not.toBeNull();
    expect(
      tooltip?.querySelector('[data-pr-signal="unresolved_threads"]'),
    ).not.toBeNull();
    expect(
      tooltip?.querySelector('[data-pr-signal="changes_requested"]'),
    ).not.toBeNull();
  });

  it('shows no overflow pill when a compact PR has two or fewer signals', () => {
    const now = new Date().toISOString();
    const twoSignalPr: DaemonSessionPrInfo = {
      number: 21186,
      url: 'https://github.com/QwenLM/qwen-code/pull/21186',
      state: 'open',
      activity: {
        observedAt: now,
        mergeable: 'conflicting',
        checks: 'failing',
        failingChecks: ['CI / unit'],
      },
    };

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge
            prs={[twoSignalPr]}
            sessionId="compact-two-session"
            compact
          />
        </I18nProvider>,
      );
    });

    const badge = host.querySelector('a[data-web-shell-pr-badge]')!;
    expect(badge.querySelector('[data-pr-signal="conflict"]')).not.toBeNull();
    expect(badge.querySelector('[data-pr-signal="ci"]')).not.toBeNull();
    expect(badge.querySelector('[data-pr-signal-overflow]')).toBeNull();
  });

  it('includes failing verification signals in compact ordering and overflow count', () => {
    const now = new Date().toISOString();
    const headSha = 'c'.repeat(40);
    const verifiedPr: DaemonSessionPrInfo = {
      number: 21187,
      url: 'https://github.com/QwenLM/qwen-code/pull/21187',
      state: 'open',
      activity: {
        observedAt: now,
        headSha,
        reviewDecision: 'changes_requested',
        verification: {
          status: 'failed',
          headSha,
          observedAt: now,
        },
        headCommitAt: now,
      },
    };

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionPrBadge
            prs={[verifiedPr]}
            sessionId="compact-verify-session"
            compact
          />
        </I18nProvider>,
      );
    });

    const badge = host.querySelector('a[data-web-shell-pr-badge]')!;
    expect(
      badge.querySelector('[data-pr-signal="changes_requested"]'),
    ).not.toBeNull();
    expect(
      badge.querySelector('[data-pr-signal="verification_failed"]'),
    ).not.toBeNull();
  });
});
