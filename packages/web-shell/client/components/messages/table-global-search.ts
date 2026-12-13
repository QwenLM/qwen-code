/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Children, isValidElement, type ReactNode } from 'react';

export interface SearchableTableCell {
  text: string;
  rawText?: string;
}

export interface SearchableTableRow {
  cells: ReadonlyArray<SearchableTableCell>;
}

const INTERACTIVE_HEADER_TAGS = new Set([
  'a',
  'button',
  'input',
  'select',
  'textarea',
]);

export function normalizeTableSearchQuery(query: string): string {
  return query.trim().toLowerCase();
}

export function filterRowsByGlobalSearch<TRow extends SearchableTableRow>(
  rows: TRow[],
  visibleColumnIndexes: readonly number[],
  query: string,
): TRow[] {
  const normalized = normalizeTableSearchQuery(query);
  if (!normalized) return rows;
  if (visibleColumnIndexes.length === 0) return [];
  return rows.filter((row) =>
    visibleColumnIndexes.some((columnIndex) => {
      const cell = row.cells[columnIndex];
      if (!cell) return false;
      if (cell.text.toLowerCase().includes(normalized)) return true;
      return Boolean(
        cell.rawText &&
          cell.rawText !== cell.text &&
          cell.rawText.toLowerCase().includes(normalized),
      );
    }),
  );
}

export function containsInteractiveElement(node: ReactNode): boolean {
  if (node == null || typeof node === 'boolean') return false;
  if (typeof node === 'string' || typeof node === 'number') return false;
  if (Array.isArray(node)) {
    return node.some((child) => containsInteractiveElement(child));
  }
  if (!isValidElement<{ children?: ReactNode }>(node)) return false;
  if (typeof node.type === 'string' && INTERACTIVE_HEADER_TAGS.has(node.type)) {
    return true;
  }
  return Children.toArray(node.props.children).some((child) =>
    containsInteractiveElement(child),
  );
}

export function isWithinActiveHeaderTarget(
  activeTarget: HTMLElement | undefined,
  hitTarget: Element | undefined,
): boolean {
  return (
    activeTarget?.dataset.overflowTooltip === 'header' &&
    hitTarget !== undefined &&
    (hitTarget === activeTarget ||
      hitTarget.contains(activeTarget) ||
      activeTarget.contains(hitTarget))
  );
}

export function resolveTableEmptyMessageKey(
  totalRowCount: number,
  activeFilterCount: number,
  searchQuery: string,
): string {
  if (totalRowCount === 0) return 'markdownTable.empty';
  if (activeFilterCount === 0 && normalizeTableSearchQuery(searchQuery)) {
    return 'markdownTable.controls.emptySearch';
  }
  return 'markdownTable.emptyFiltered';
}

export function isTableSearchEscapeTarget(
  searchQuery: string,
  target: EventTarget | null,
): boolean {
  return (
    searchQuery.length > 0 &&
    target instanceof Element &&
    target.matches('[data-table-search-input]')
  );
}
