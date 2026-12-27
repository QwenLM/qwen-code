/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MARKDOWN_TABLE_CONTROLS_MESSAGES_EN } from './markdown-table-controls-messages.en.js';

// `EnhancedMarkdownTable` stays in the transcript bundle, so its toolbar
// lookups must still resolve: keep the English fallback and drop only the
// other locales. Emptying EN too would render `markdownTable.controls.*`
// literally for a readonly transcript host that opts into advanced tables.
export { MARKDOWN_TABLE_CONTROLS_MESSAGES_EN };

export const MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH = {};
export const MARKDOWN_TABLE_CONTROLS_MESSAGES_ZH_TW = {};
export const MARKDOWN_TABLE_CONTROLS_MESSAGES_RU = {};
export const MARKDOWN_TABLE_CONTROLS_MESSAGES_AR = {};
export const MARKDOWN_TABLE_CONTROLS_MESSAGES_JA = {};
