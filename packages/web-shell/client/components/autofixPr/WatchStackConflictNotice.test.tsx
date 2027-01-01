// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WatchStackConflictNotice } from './WatchStackConflictNotice';
import type { StackWatchConflictAdvice } from './watch-stack-conflict';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

function render(
  advice?: StackWatchConflictAdvice,
  language: 'en' | 'zh-CN' = 'en',
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <WatchStackConflictNotice advice={advice} />
      </I18nProvider>,
    );
  });
  return container;
}

describe('WatchStackConflictNotice', () => {
  it('renders known upstream and current conflicts separately as read-only advice', () => {
    const dom = render({
      upstreamConflicts: [
        { number: 12, url: 'https://github.com/a/b/pull/12' },
      ],
      upstreamUnknown: false,
      currentConflict: 'conflicting',
      advice: 'check-upstream',
    });
    expect(
      dom.querySelector('[data-testid="stack-watch-advice"]'),
    ).not.toBeNull();
    expect(
      dom.querySelector('[data-testid="stack-watch-advice-upstream"]')
        ?.textContent,
    ).toContain('github.com/a/b#12');
    expect(
      dom.querySelector('[data-testid="stack-watch-advice-current"]')
        ?.textContent,
    ).toContain('conflicts');
    const adviceText = dom.querySelector(
      '[data-testid="stack-watch-advice-text"]',
    );
    expect(adviceText?.getAttribute('role')).toBe('status');
    expect(adviceText?.getAttribute('aria-live')).toBe('polite');
    expect(
      dom.querySelectorAll('[role="status"][aria-live="polite"]'),
    ).toHaveLength(1);
    expect(adviceText?.textContent).toContain('github.com/a/b#12');
    expect(adviceText?.textContent).toContain('conflicts');
    expect(adviceText?.textContent).toContain('Check the upstream PR first');
    expect(
      dom.querySelector('[data-testid="stack-watch-advice-readonly"]')
        ?.textContent,
    ).toContain('Read-only');
    expect(dom.textContent).not.toContain('wait-for-root');
    expect(dom.querySelector('button')).toBeNull();
  });

  it('renders mixed upstream evidence, unconfirmed current state, and Chinese labels', () => {
    const dom = render(
      {
        upstreamConflicts: [
          { number: 3, url: 'https://github.com/a/b/pull/3' },
        ],
        upstreamUnknown: true,
        currentConflict: 'unknown',
        advice: 'check-upstream',
      },
      'zh-CN',
    );
    expect(dom.textContent).toContain('其他上游未确认');
    expect(dom.textContent).toContain('本 PR 冲突：未确认');
    expect(dom.textContent).toContain('请先核查上游 PR');
    expect(dom.textContent).not.toContain('wait-for-root');
  });

  it('renders independent inspection when only this PR is known conflicting', () => {
    const dom = render({
      upstreamConflicts: [],
      upstreamUnknown: true,
      currentConflict: 'conflicting',
      advice: 'inspect-current',
    });
    expect(
      dom.querySelector('[data-testid="stack-watch-advice-upstream"]')
        ?.textContent,
    ).toContain('unconfirmed');
    expect(
      dom.querySelector('[data-testid="stack-watch-advice-text"]')?.textContent,
    ).toContain('Inspect this PR independently');
  });

  it('renders clear upstream and current statuses distinctly', () => {
    const dom = render({
      upstreamConflicts: [],
      upstreamUnknown: false,
      currentConflict: 'clear',
      advice: 'inspect-current',
    });
    expect(
      dom.querySelector('[data-testid="stack-watch-advice-upstream"]')
        ?.textContent,
    ).toContain('none known');
    expect(
      dom.querySelector('[data-testid="stack-watch-advice-current"]')
        ?.textContent,
    ).toContain('none known');
    expect(dom.textContent).not.toContain('unconfirmed');
  });

  it('renders nothing without advice', () => {
    const dom = render(undefined);
    expect(dom.textContent).toBe('');
  });
});
