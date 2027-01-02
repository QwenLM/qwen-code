/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SDKTestHelper } from './test-helper.js';

describe('SDKTestHelper settings file', () => {
  let helper: SDKTestHelper;

  afterEach(async () => {
    await helper?.cleanup();
  });

  it('disables managed auto-memory by default', async () => {
    helper = new SDKTestHelper();
    const dir = await helper.setup('sdk managed memory default off');

    const written = JSON.parse(
      await readFile(join(dir, '.qwen', 'settings.json'), 'utf-8'),
    ) as { memory?: Record<string, unknown> };
    expect(written.memory).toEqual({
      enableManagedAutoMemory: false,
      enableManagedAutoDream: false,
    });
  });

  it('lets a suite opt back in via settings', async () => {
    helper = new SDKTestHelper();
    const dir = await helper.setup('sdk managed memory opted back in', {
      settings: { memory: { enableManagedAutoMemory: true } },
    });

    const written = JSON.parse(
      await readFile(join(dir, '.qwen', 'settings.json'), 'utf-8'),
    ) as { memory?: Record<string, unknown> };
    expect(written.memory).toEqual({
      enableManagedAutoMemory: true,
      enableManagedAutoDream: false,
    });
  });

  it('disables usage statistics by default', async () => {
    helper = new SDKTestHelper();
    const dir = await helper.setup('sdk usage stats default off');

    const written = JSON.parse(
      await readFile(join(dir, '.qwen', 'settings.json'), 'utf-8'),
    ) as { privacy?: Record<string, unknown> };
    expect(written.privacy).toEqual({ usageStatisticsEnabled: false });
  });

  it('lets a suite opt back into usage statistics via settings', async () => {
    const previous = process.env['QWEN_USAGE_STATISTICS_ENABLED'];
    process.env['QWEN_USAGE_STATISTICS_ENABLED'] = 'false';
    try {
      helper = new SDKTestHelper();
      const dir = await helper.setup('sdk usage stats opted back in', {
        settings: { privacy: { usageStatisticsEnabled: true } },
      });

      expect(process.env['QWEN_USAGE_STATISTICS_ENABLED']).toBeUndefined();
      const written = JSON.parse(
        await readFile(join(dir, '.qwen', 'settings.json'), 'utf-8'),
      ) as { privacy?: Record<string, unknown> };
      expect(written.privacy).toEqual({ usageStatisticsEnabled: true });

      await helper.cleanup();
      expect(process.env['QWEN_USAGE_STATISTICS_ENABLED']).toBe('false');
    } finally {
      if (previous === undefined) {
        delete process.env['QWEN_USAGE_STATISTICS_ENABLED'];
      } else {
        process.env['QWEN_USAGE_STATISTICS_ENABLED'] = previous;
      }
    }
  });

  it('keeps usage-statistics env cleared until overlapping opted-in helpers finish cleanup', async () => {
    const previous = process.env['QWEN_USAGE_STATISTICS_ENABLED'];
    process.env['QWEN_USAGE_STATISTICS_ENABLED'] = 'false';
    const first = new SDKTestHelper();
    const second = new SDKTestHelper();
    try {
      await first.setup('sdk usage stats overlap first', {
        settings: { privacy: { usageStatisticsEnabled: true } },
      });
      await second.setup('sdk usage stats overlap second', {
        settings: { privacy: { usageStatisticsEnabled: true } },
      });
      expect(process.env['QWEN_USAGE_STATISTICS_ENABLED']).toBeUndefined();

      await first.cleanup();
      expect(process.env['QWEN_USAGE_STATISTICS_ENABLED']).toBeUndefined();

      await second.cleanup();
      expect(process.env['QWEN_USAGE_STATISTICS_ENABLED']).toBe('false');
    } finally {
      await first.cleanup();
      await second.cleanup();
      if (previous === undefined) {
        delete process.env['QWEN_USAGE_STATISTICS_ENABLED'];
      } else {
        process.env['QWEN_USAGE_STATISTICS_ENABLED'] = previous;
      }
    }
  });
});
