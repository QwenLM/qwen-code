/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { defaultRangeExtractor } from '@tanstack/react-virtual';
import type { ComponentProps } from 'react';
import type * as History from './HistoryScrollSnapshot';

// The read-only transcript renders a fixed set of records without a page loader.
export function HistoryScrollSnapshot(
  _props: ComponentProps<typeof History.HistoryScrollSnapshot>,
) {
  return null;
}

export const captureHistoryPosition: typeof History.captureHistoryPosition = (
  list,
) => ({
  rows: [],
  scrollTop: list.scrollTop,
  scrollHeight: list.scrollHeight,
});

export const historyRange: typeof History.historyRange = defaultRangeExtractor;
export const restoreHistoryPosition: typeof History.restoreHistoryPosition =
  () => {};
export const waitForHistoryRow: typeof History.waitForHistoryRow = async () =>
  false;
