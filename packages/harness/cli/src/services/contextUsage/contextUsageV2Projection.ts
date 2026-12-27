/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ContextAutoCompactSummary,
  ContextUsageCategory,
  ContextUsageReport,
  ContextUsageSummary,
  ContextUsageWindowSummary,
} from '@qwen-code/core';

export type ContextUsageV2Detail = 'summary' | 'full';

export interface ContextUsageV2Response {
  readonly version: 2;
  readonly model: string;
  readonly contextWindow: ContextUsageWindowSummary;
  readonly autoCompact: ContextAutoCompactSummary;
  readonly categories?: readonly ContextUsageCategory[];
}

export function projectForV2(
  report: ContextUsageReport | ContextUsageSummary,
): ContextUsageV2Response {
  return {
    version: 2,
    model: report.model,
    contextWindow: report.window,
    autoCompact: report.autoCompact,
    ...('categories' in report ? { categories: report.categories } : {}),
  };
}
