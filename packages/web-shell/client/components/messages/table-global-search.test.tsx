// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  containsInteractiveElement,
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

  it('detects interactive descendants inside header content', () => {
    expect(containsInteractiveElement('Column')).toBe(false);
    expect(containsInteractiveElement(<code>col_id</code>)).toBe(false);
    expect(
      containsInteractiveElement(
        <span>
          Docs <a href="https://example.com">link</a>
        </span>,
      ),
    ).toBe(true);
    expect(containsInteractiveElement(<button type="button">x</button>)).toBe(
      true,
    );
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

  it('resolves empty-state keys and search Escape targets accurately', () => {
    expect(resolveTableEmptyMessageKey(0, 0, '')).toBe('markdownTable.empty');
    expect(resolveTableEmptyMessageKey(5, 0, 'foo')).toBe(
      'markdownTable.controls.emptySearch',
    );
    expect(resolveTableEmptyMessageKey(5, 1, 'foo')).toBe(
      'markdownTable.emptyFiltered',
    );
    expect(resolveTableEmptyMessageKey(5, 1, '')).toBe(
      'markdownTable.emptyFiltered',
    );

    const searchInput = document.createElement('input');
    searchInput.setAttribute('data-table-search-input', '');
    const otherInput = document.createElement('input');
    expect(isTableSearchEscapeTarget('foo', searchInput)).toBe(true);
    expect(isTableSearchEscapeTarget('', searchInput)).toBe(false);
    expect(isTableSearchEscapeTarget('foo', otherInput)).toBe(false);
    expect(isTableSearchEscapeTarget('foo', null)).toBe(false);
  });
});
