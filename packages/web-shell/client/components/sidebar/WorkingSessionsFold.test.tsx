// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SIDEBAR_SESSION_PREVIEW_LIMIT } from '../../constants/sessions';
import {
  EXPANDED_WORKING_SECTIONS_STORAGE_KEY,
  readWorkingSectionExpanded,
} from './collapsedSessionSections';
import { WorkingSessionsFold } from './WorkingSessionsFold';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

function renderFold(
  props: React.ComponentProps<typeof WorkingSessionsFold>,
): void {
  act(() => {
    root.render(
      <I18nProvider locale="en">
        <WorkingSessionsFold {...props} />
      </I18nProvider>,
    );
  });
}

describe('WorkingSessionsFold', () => {
  it('renders nothing when there are zero working sessions', () => {
    renderFold({
      scopeId: 'ws:empty',
      count: 0,
      children: <div data-testid="row">row</div>,
    });
    expect(container.innerHTML).toBe('');
  });

  it('starts collapsed by default and persists expansion per scopeId across remount', () => {
    renderFold({
      scopeId: 'ws:alpha',
      count: 2,
      children: [
        <div key="1" data-testid="working-row">
          Worker 1
        </div>,
        <div key="2" data-testid="working-row">
          Worker 2
        </div>,
      ],
    });

    const section = container.querySelector('[data-web-shell-working-fold]');
    expect(section).not.toBeNull();
    expect(section?.getAttribute('data-expanded')).toBe('false');
    const toggle = section?.querySelector('button');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent).toBe('Working· 2');
    expect(
      container.querySelectorAll('[data-testid="working-row"]'),
    ).toHaveLength(0);

    // Expand and verify persistence across unmount + remount.
    act(() => {
      toggle?.click();
    });
    expect(readWorkingSectionExpanded('ws:alpha')).toBe(true);
    expect(readWorkingSectionExpanded('ws:beta')).toBe(false);
    expect(
      container.querySelectorAll('[data-testid="working-row"]'),
    ).toHaveLength(2);

    act(() => root.unmount());
    root = createRoot(container);
    renderFold({
      scopeId: 'ws:alpha',
      count: 2,
      children: [
        <div key="1" data-testid="working-row">
          Worker 1
        </div>,
        <div key="2" data-testid="working-row">
          Worker 2
        </div>,
      ],
    });
    expect(
      container
        .querySelector('[data-web-shell-working-fold]')
        ?.getAttribute('data-expanded'),
    ).toBe('true');
    expect(
      container.querySelectorAll('[data-testid="working-row"]'),
    ).toHaveLength(2);

    // Collapse again and verify persistence clears the scope.
    act(() => {
      container
        .querySelector('[data-web-shell-working-fold] button')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(readWorkingSectionExpanded('ws:alpha')).toBe(false);
    expect(
      container.querySelectorAll('[data-testid="working-row"]'),
    ).toHaveLength(0);
  });

  it('auto-expands when forceExpanded (search active) without mutating persisted state', () => {
    const rows = Array.from(
      { length: SIDEBAR_SESSION_PREVIEW_LIMIT + 3 },
      (_, i) => (
        <div key={i} data-testid="working-row">
          Worker {i}
        </div>
      ),
    );

    renderFold({
      scopeId: 'ws:search',
      count: rows.length,
      forceExpanded: true,
      children: rows,
    });

    const section = container.querySelector('[data-web-shell-working-fold]');
    expect(section?.getAttribute('data-expanded')).toBe('true');
    const toggle = section?.querySelector('button');
    expect(toggle?.disabled).toBe(true);
    // Search mode reveals every matching working item without preview truncation.
    expect(
      container.querySelectorAll('[data-testid="working-row"]'),
    ).toHaveLength(rows.length);
    expect(
      window.localStorage.getItem(EXPANDED_WORKING_SECTIONS_STORAGE_KEY),
    ).toBeNull();

    // Clearing search returns to the stored collapsed preference.
    renderFold({
      scopeId: 'ws:search',
      count: rows.length,
      forceExpanded: false,
      children: rows,
    });
    expect(
      container
        .querySelector('[data-web-shell-working-fold]')
        ?.getAttribute('data-expanded'),
    ).toBe('false');
    expect(
      container.querySelectorAll('[data-testid="working-row"]'),
    ).toHaveLength(0);
  });

  it('paginates large expanded lists behind Show more', () => {
    const total = SIDEBAR_SESSION_PREVIEW_LIMIT + 4;
    const rows = Array.from({ length: total }, (_, i) => (
      <div key={i} data-testid="working-row">
        Worker {i}
      </div>
    ));

    renderFold({
      scopeId: 'ws:paged',
      count: total,
      children: rows,
    });
    const header = container.querySelector(
      '[data-web-shell-working-fold] button',
    );
    expect(header?.getAttribute('data-focus-key')).toBe('working-fold');
    act(() => {
      header?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(
      container.querySelectorAll('[data-testid="working-row"]'),
    ).toHaveLength(SIDEBAR_SESSION_PREVIEW_LIMIT);

    const buttons = Array.from(container.querySelectorAll('button'));
    const showMore = buttons.find((b) => b.textContent?.includes('4'));
    expect(showMore?.getAttribute('data-focus-key')).toBe('working-show-more');
    act(() => {
      showMore?.click();
    });
    expect(
      container.querySelectorAll('[data-testid="working-row"]'),
    ).toHaveLength(total);
  });
});
