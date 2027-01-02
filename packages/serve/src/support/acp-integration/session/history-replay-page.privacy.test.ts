/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { refreshModelCatalog } from '@qwen-code/qwen-code-core/models/model-catalog-refresh.js';
import { expect, it, vi } from 'vitest';
import { acquireLightweightTranscriptReplayConfig } from './history-replay-page.js';

vi.mock('@qwen-code/qwen-code-core/models/model-catalog-refresh.js', () => ({
  refreshModelCatalog: vi.fn().mockResolvedValue(undefined),
}));

it('initializes lightweight replay without usage statistics or catalog refresh', async () => {
  const lease = await acquireLightweightTranscriptReplayConfig(process.cwd());
  try {
    expect(lease.config).toBeDefined();
    expect.soft(lease.config?.getUsageStatisticsEnabled()).toBe(false);
    expect
      .soft(lease.config)
      .toHaveProperty('modelCatalogRefreshEnabled', false);
    expect.soft(refreshModelCatalog).not.toHaveBeenCalled();
  } finally {
    lease.release();
  }
});
