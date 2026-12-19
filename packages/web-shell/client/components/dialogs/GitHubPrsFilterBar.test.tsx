// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  GitHubPrsFilterBar,
  type GitHubPrsFilterBarProps,
} from './GitHubPrsFilterBar';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

function makeProps(
  overrides: Partial<GitHubPrsFilterBarProps> = {},
): GitHubPrsFilterBarProps {
  return {
    searchInput: '',
    onSearchInputChange: vi.fn(),
    onSearchSubmit: vi.fn(),
    stateFilter: 'open',
    onStateFilterChange: vi.fn(),
    quickFilter: 'all',
    onQuickFilterChange: vi.fn(),
    sortOrder: 'updated',
    onSortOrderChange: vi.fn(),
    counts: {
      all: 5,
      attention: 2,
      readyToMerge: 1,
      draft: 1,
      watching: 1,
    },
    truncated: false,
    loadedCount: 5,
    limit: 30,
    loading: false,
    onLoadMore: vi.fn(),
    ...overrides,
  };
}

describe('GitHubPrsFilterBar', () => {
  it('renders ready_to_merge quick filter chip with count on open PRs and hides it on merged/closed states', async () => {
    const onQuickFilterChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <GitHubPrsFilterBar {...makeProps({ onQuickFilterChange })} />
        </I18nProvider>,
      );
    });

    const readyChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="github-prs-filter-ready_to_merge"]',
    );
    expect(readyChip).not.toBeNull();
    expect(readyChip?.textContent).toContain('Ready to merge');
    expect(readyChip?.textContent).toContain('1');

    await act(async () => {
      readyChip!.click();
    });
    expect(onQuickFilterChange).toHaveBeenCalledWith('ready_to_merge');

    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <GitHubPrsFilterBar
            {...makeProps({ stateFilter: 'merged', onQuickFilterChange })}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector(
        '[data-testid="github-prs-filter-ready_to_merge"]',
      ),
    ).toBeNull();
  });
});
