/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  TurnHookModule,
  TurnStepStream,
  TurnUsage,
} from './turn-hooks.js';

/** Detached model statistics for a single query; reading does not reset totals. */
export interface QueryStatisticsSnapshot {
  readonly totalCredits: number;
  readonly totalOriginalCredits: number;
}

/** Credits consumed by one query, summed over its settled model steps. */
export class QueryStatistics {
  readonly turnHookModule: TurnHookModule = {
    id: 'query-statistics',
    register: (on) => {
      on('turn.step', (_context, input, next) =>
        this.observeModelStep(next(input)),
      );
    },
  };
  private totalCredits = 0;
  private totalOriginalCredits = 0;

  private async *observeModelStep(stream: TurnStepStream): TurnStepStream {
    const result = yield* stream;
    this.recordUsage(result.usage);
    return result;
  }

  private recordUsage(usage: TurnUsage | null): void {
    if (!usage) return;
    if (typeof usage.credits === 'number' && Number.isFinite(usage.credits)) {
      this.totalCredits += usage.credits;
    }
    if (
      typeof usage.original_credits === 'number' &&
      Number.isFinite(usage.original_credits)
    ) {
      this.totalOriginalCredits += usage.original_credits;
    }
  }

  snapshot(): QueryStatisticsSnapshot {
    return {
      totalCredits: this.totalCredits,
      totalOriginalCredits: this.totalOriginalCredits,
    };
  }
}
