/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface SearchableTableCell {
  text: string;
  rawText?: string;
}

export interface SearchableTableRow {
  cells: ReadonlyArray<SearchableTableCell>;
}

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
  searchQuery: string,
): string {
  if (totalRowCount === 0) return 'markdownTable.empty';
  // A live query excludes rows on its own, so name the search even when filters
  // are active too — clearing filters alone would not bring any row back.
  if (normalizeTableSearchQuery(searchQuery)) {
    return 'markdownTable.controls.emptySearch';
  }
  return 'markdownTable.emptyFiltered';
}

// Radix listens on document in the capture phase, where a shadow-portal event
// target is retargeted to the host, so resolve the origin from composedPath().
// An expanded-but-empty search must shield the dialog as well, otherwise the
// first Escape closes fullscreen instead of collapsing the field.
export function isTableSearchEscapeTarget(event: {
  target: EventTarget | null;
  composedPath?: () => EventTarget[];
}): boolean {
  const path =
    typeof event.composedPath === 'function'
      ? event.composedPath()
      : [event.target];
  for (const node of path) {
    if (!(node instanceof Element)) continue;
    const wrapper = node.matches('[data-table-search]')
      ? node
      : node.closest('[data-table-search]');
    if (!wrapper) continue;
    if (wrapper.getAttribute('data-expanded') === 'true') return true;
    const input = wrapper.querySelector<HTMLInputElement>(
      '[data-table-search-input]',
    );
    return Boolean(input?.value);
  }
  return false;
}
