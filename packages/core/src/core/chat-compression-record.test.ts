/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { ChatCompressionRecordPayload } from '../services/chatRecordingService.js';
import { UsageHistory } from '../telemetry/usage-history.js';
import { recordChatCompressionFanout } from './chat-compression-record.js';

const payload = () =>
  ({
    info: { compressionStatus: 'COMPRESSED' },
    compressedHistory: [],
  }) as unknown as ChatCompressionRecordPayload;

it('fans a compaction record to the observer, recorder and usage history', async () => {
  const config = { getSessionId: () => 's' } as Config;
  const history = new UsageHistory(config, 's');
  const observer = vi.fn().mockResolvedValue(undefined);
  const recorder = { recordChatCompression: vi.fn() };
  const p = payload();
  await recordChatCompressionFanout(p, observer, recorder, config);
  expect(observer).toHaveBeenCalledOnce();
  expect(observer.mock.calls[0][0]).toMatchObject({ compressedHistory: [] });
  expect(recorder.recordChatCompression).toHaveBeenCalledWith(p);
  expect(history.snapshot().usageHistory.minutes[0]?.compression).toBe(1);
});

it('still records and marks compression when no observer is installed', async () => {
  const config = { getSessionId: () => 's2' } as Config;
  const history = new UsageHistory(config, 's2');
  const recorder = { recordChatCompression: vi.fn() };
  const p = payload();
  await recordChatCompressionFanout(p, undefined, recorder, config);
  expect(recorder.recordChatCompression).toHaveBeenCalledWith(p);
  expect(history.snapshot().usageHistory.minutes[0]?.compression).toBe(1);
});
