// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  filterRowsByGlobalSearch,
  isTableSearchEscapeTarget,
  isWithinActiveHeaderTarget,
  normalizeTableSearchQuery,
  resolveTableEmptyMessageKey,
  type SearchableTableRow,
} from './table-global-search';

const sampleRows: SearchableTableRow[] = [
  {
    cells: [
      { text: 'Alpha', rawText: 'Alpha' },
      { text: 'Tokyo', rawText: 'Tokyo' },
      { text: 'hidden-secret', rawText: 'hidden-secret' },
    ],
  },
  {
    cells: [
      { text: 'Beta', rawText: 'Beta' },
      { text: 'Osaka', rawText: 'Osaka' },
      { text: 'public-note', rawText: 'public-note' },
    ],
  },
  {
    cells: [
      { text: 'Gamma', rawText: 'Gamma [v2]' },
      { text: 'Berlin', rawText: 'Berlin' },
      { text: 'other', rawText: 'other' },
    ],
  },
];

describe('table-global-search', () => {
  it('normalizes search queries by trimming and lowercasing', () => {
    expect(normalizeTableSearchQuery('   ')).toBe('');
    expect(normalizeTableSearchQuery('  ToKyO  ')).toBe('tokyo');
  });

  it('returns the original row reference when the query is blank', () => {
    expect(filterRowsByGlobalSearch(sampleRows, [0, 1, 2], '')).toBe(
      sampleRows,
    );
    expect(filterRowsByGlobalSearch(sampleRows, [0, 1, 2], '   ')).toBe(
      sampleRows,
    );
  });

  it('matches case-insensitively across visible columns only', () => {
    const visibleOnly = [0, 1];
    expect(filterRowsByGlobalSearch(sampleRows, visibleOnly, 'osaka')).toEqual([
      sampleRows[1],
    ]);
    // Column 2 is hidden, so values solely in column 2 must not match.
    expect(filterRowsByGlobalSearch(sampleRows, visibleOnly, 'secret')).toEqual(
      [],
    );
    // Once column 2 is visible, the same query matches row 0.
    expect(filterRowsByGlobalSearch(sampleRows, [0, 1, 2], 'secret')).toEqual([
      sampleRows[0],
    ]);
  });

  it('matches rawText fallback and handles empty visible column lists', () => {
    expect(filterRowsByGlobalSearch(sampleRows, [0, 1], '[v2]')).toEqual([
      sampleRows[2],
    ]);
    expect(filterRowsByGlobalSearch(sampleRows, [], 'alpha')).toEqual([]);
  });

  it('recognizes active header overflow tooltip targets without matching sibling controls', () => {
    const headerButton = document.createElement('button');
    const headerSpan = document.createElement('span');
    headerSpan.dataset.overflowTooltip = 'header';
    const code = document.createElement('code');
    headerSpan.appendChild(code);
    headerButton.appendChild(headerSpan);
    const filterButton = document.createElement('button');

    expect(isWithinActiveHeaderTarget(headerSpan, headerSpan)).toBe(true);
    expect(isWithinActiveHeaderTarget(headerSpan, headerButton)).toBe(true);
    expect(isWithinActiveHeaderTarget(headerSpan, code)).toBe(true);
    expect(isWithinActiveHeaderTarget(headerSpan, filterButton)).toBe(false);

    const cellSpan = document.createElement('span');
    cellSpan.dataset.overflowTooltip = 'cell';
    expect(isWithinActiveHeaderTarget(cellSpan, cellSpan)).toBe(false);
  });

  it('names the search whenever a live query is what can exclude every row', () => {
    expect(resolveTableEmptyMessageKey(0, '')).toBe('markdownTable.empty');
    expect(resolveTableEmptyMessageKey(5, 'foo')).toBe(
      'markdownTable.controls.emptySearch',
    );
    // Filters plus a live query: clearing filters alone cannot restore rows,
    // so the message must still name the search.
    expect(resolveTableEmptyMessageKey(5, 'foo')).toBe(
      'markdownTable.controls.emptySearch',
    );
    expect(resolveTableEmptyMessageKey(5, '   ')).toBe(
      'markdownTable.emptyFiltered',
    );
    expect(resolveTableEmptyMessageKey(5, '')).toBe(
      'markdownTable.emptyFiltered',
    );
  });

  it('resolves the Escape origin from composedPath so shadow retargeting cannot hide it', () => {
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-table-search', '');
    const input = document.createElement('input');
    input.setAttribute('data-table-search-input', '');
    wrapper.appendChild(input);
    const unrelated = document.createElement('input');

    const escapeFrom = (
      node: Element | null,
      expanded: boolean,
      value: string,
      path?: EventTarget[],
    ) => {
      wrapper.setAttribute('data-expanded', expanded ? 'true' : 'false');
      input.value = value;
      return isTableSearchEscapeTarget({
        target: node,
        composedPath: () => path ?? (node ? [node, wrapper] : []),
      });
    };

    expect(escapeFrom(input, false, 'tokyo')).toBe(true);
    // Expanded-but-empty must shield the dialog too.
    expect(escapeFrom(input, true, '')).toBe(true);
    // Collapsed and empty: Escape belongs to the dialog again.
    expect(escapeFrom(input, false, '')).toBe(false);
    expect(escapeFrom(unrelated, true, 'x', [unrelated])).toBe(false);
    expect(escapeFrom(null, true, 'x')).toBe(false);

    // Shadow portal: document-level target is the host, but the composed path
    // still contains the real input.
    const host = document.createElement('div');
    input.value = 'tokyo';
    wrapper.setAttribute('data-expanded', 'false');
    expect(
      isTableSearchEscapeTarget({
        target: host,
        composedPath: () => [host, input, wrapper],
      }),
    ).toBe(true);
    expect(
      isTableSearchEscapeTarget({ target: host, composedPath: () => [host] }),
    ).toBe(false);
  });
});
