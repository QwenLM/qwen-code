/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { plural } from '../../utils/plural.js';

export type MarkdownTableControlsMessageEntry =
  | string
  | ((vars?: Record<string, string | number>) => string);

/**
 * English fallback for the enhanced-table toolbar controls. Kept in its own
 * module so the transcript build can stub the other locales while these
 * lookups still resolve: `EnhancedMarkdownTable` stays in the transcript
 * bundle, and a missing catalog entry would render as its raw key.
 *
 * The freeze/unfreeze labels deliberately live in the shared
 * `markdownTable.*` catalog instead, so the toolbar, the Custom Columns
 * checkbox and the header context menu cannot drift apart per locale.
 */
export const MARKDOWN_TABLE_CONTROLS_MESSAGES_EN: Record<
  string,
  MarkdownTableControlsMessageEntry
> = {
  'markdownTable.controls.clearAllFilters': 'Clear all filters',
  'markdownTable.controls.clearAllFiltersAria': (v) =>
    `Clear ${plural(v?.['count'], 'active filter')}`,
  'markdownTable.controls.searchPlaceholder': 'Search table…',
  'markdownTable.controls.searchLabel': 'Search table',
  'markdownTable.controls.clearSearch': 'Clear table search',
  'markdownTable.controls.emptySearch': 'No rows match the search.',
};
