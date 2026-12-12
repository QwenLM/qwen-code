// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getTranslator, I18nProvider } from '../../i18n';
import { MAX_SPLIT_PANES } from '../../utils/splitUrl';
import {
  buildSidebarSplitActionSheetItems,
  getSidebarSplitMenuState,
  SidebarSplitIndicator,
} from './SidebarSplitIndicator';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('SidebarSplitIndicator', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders nothing when Split View is not active', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SidebarSplitIndicator
            sessionId="s1"
            canAddToSplit
            onAddToSplit={vi.fn()}
            onFocusSplitPane={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(container.innerHTML).toBe('');
  });

  it('renders a numbered pane badge for open split sessions and focuses without bubbling row click', () => {
    const onRowClick = vi.fn();
    const onFocusSplitPane = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <div onClick={onRowClick}>
            <SidebarSplitIndicator
              sessionId="s2"
              splitSessionIds={['s1', 's2', 's3']}
              canAddToSplit
              onFocusSplitPane={onFocusSplitPane}
              onAddToSplit={vi.fn()}
            />
          </div>
        </I18nProvider>,
      );
    });

    const badge = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-split-badge"]',
    )!;
    expect(badge.textContent).toBe('2');
    expect(badge.getAttribute('data-web-shell-split-pane-index')).toBe('2');

    act(() => badge.click());
    expect(onFocusSplitPane).toHaveBeenCalledExactlyOnceWith('s2');
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('renders a one-click quick-add button when not in split and below capacity', () => {
    const onRowClick = vi.fn();
    const onAddToSplit = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <div onClick={onRowClick}>
            <SidebarSplitIndicator
              sessionId="s4"
              sessionLabel="Refactor API"
              splitSessionIds={['s1', 's2']}
              canAddToSplit
              onAddToSplit={onAddToSplit}
            />
          </div>
        </I18nProvider>,
      );
    });

    const addBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-split-quick-add"]',
    )!;
    expect(addBtn.getAttribute('aria-label')).toBe(
      'Add to Split View — Refactor API',
    );
    expect(addBtn.getAttribute('title')).toBe(
      'Add to Split View — Refactor API',
    );
    act(() => addBtn.click());
    expect(onAddToSplit).toHaveBeenCalledExactlyOnceWith('s4');
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('hides quick-add button when Split View is already at MAX_SPLIT_PANES', () => {
    const full = Array.from({ length: MAX_SPLIT_PANES }, (_, i) => `s${i + 1}`);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SidebarSplitIndicator
            sessionId="s-extra"
            splitSessionIds={full}
            canAddToSplit
            onAddToSplit={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(container.innerHTML).toBe('');
  });

  it('computes disabled state and title consistently for Add to Split View menu items', () => {
    const t = getTranslator('en');
    const full = Array.from({ length: MAX_SPLIT_PANES }, (_, i) => `s${i + 1}`);

    expect(getSidebarSplitMenuState('s-extra', false, full, t)).toEqual({
      disabled: true,
      disabledTitle: t('sidebar.splitAtCapacity', { max: MAX_SPLIT_PANES }),
    });
    expect(getSidebarSplitMenuState('s1', true, ['s1', 's2'], t)).toEqual({
      disabled: true,
      disabledTitle: t('sidebar.splitAlreadyOpen'),
    });
    expect(getSidebarSplitMenuState('s1', true, undefined, t)).toEqual({
      disabled: true,
      disabledTitle: t('sidebar.splitCurrentDisabled'),
    });
    expect(getSidebarSplitMenuState('s1', true, ['s2', 's3'], t)).toEqual({
      disabled: false,
      disabledTitle: undefined,
    });
  });

  it('builds a touch ActionSheet Focus pane item for sessions open in Split View and enlarges coarse-pointer hit area', () => {
    const t = getTranslator('en');
    const onFocusSplitPane = vi.fn();
    const onAddSessionToSplitView = vi.fn();
    const items = buildSidebarSplitActionSheetItems({
      sessionId: 's2',
      isCurrent: false,
      busy: false,
      showSplit: true,
      splitSessionIds: ['s1', 's2'],
      onFocusSplitPane,
      onAddSessionToSplitView,
      t,
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      key: 'split-focus',
      label: 'Focus pane 2',
      disabled: false,
    });
    items[0]!.onSelect();
    expect(onFocusSplitPane).toHaveBeenCalledExactlyOnceWith('s2');
    expect(items[1]).toMatchObject({
      label: 'Add to Split View',
      disabled: true,
    });

    const dir = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(
      resolve(dir, 'SidebarSplitIndicator.module.css'),
      'utf8',
    );
    expect(css).toMatch(
      /@media\s*\(pointer:\s*coarse\)\s*\{[^}]*\.badge\s*\{[^}]*min-width:\s*24px;[^}]*min-height:\s*24px;/s,
    );
  });
});
