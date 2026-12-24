// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { it, expect, vi, afterEach } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  updateConnectionFromDaemonEvent,
  mapProviderStatus,
  mapSessionContextModels,
} from '../daemon/session/mappers';
import {
  channelHealth,
  recordChannelSample,
  subscribeChannelAliases,
  subscribeChannels,
  writeChannelAlias,
} from './model-channel';
const key = 'a'.repeat(64);
const sample = (id: number) => ({
  executionId: id.toString(16).padStart(36, '0'),
  at: Date.now(),
  success: true,
  channelKey: key,
});
const record = (
  channelKey: string,
  executionId: string,
  at: number,
  success: boolean,
) => recordChannelSample({ channelKey, executionId, at, success });
afterEach(() => {
  vi.useRealTimers();
});
it('accepts only model session info, tolerates clock skew, and keeps missing TTFT out of the mean', () => {
  vi.useFakeTimers();
  function send(data: object, sessionUpdate = 'session_info_update') {
    updateConnectionFromDaemonEvent(
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: { update: { sessionUpdate, _meta: { modelChannel: data } } },
      } as DaemonEvent,
      vi.fn(),
    );
  }
  send(sample(1), 'tool_call_update');
  send({ ...sample(2), at: Number.NaN });
  send({ ...sample(3), success: 'true' });
  expect(channelHealth(key)).toEqual({ count: 0 });
  const now = Date.now();
  send({ ...sample(4), at: now + 61_000, ttftMs: 211 });
  send(sample(4));
  send({ ...sample(5), at: now - 120_000 });
  expect(channelHealth(key)).toEqual({ count: 2 });
  send({ ...sample(6), success: false, ttftMs: 400 });
  expect(channelHealth(key)).toEqual({ count: 3, rate: 67, ms: 211 });
  expect(channelHealth('b'.repeat(64))).toEqual({ count: 0 });
  vi.advanceTimersByTime(1800000);
  expect(channelHealth(key)).toEqual({ count: 0 });
});
it('keeps recent samples after a large daemon clock correction', () => {
  vi.useFakeTimers();
  const channelKey = 'f'.repeat(64);
  const start = Date.now();
  for (let i = 0; i < 20; i++) {
    recordChannelSample({
      ...sample(i),
      channelKey,
      at: start + 3_600_000,
    });
  }
  vi.advanceTimersByTime(31 * 60_000);
  for (let i = 0; i < 20; i++) {
    recordChannelSample({
      ...sample(i + 100),
      channelKey,
      at: Date.now(),
    });
  }
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 100 });
});
it('dedupes replay of an attempt evicted from the 20-sample window', () => {
  const channelKey = 'e'.repeat(64);
  const executionId = (i: number) => i.toString(16).padStart(36, '0');
  for (let i = 0; i < 20; i++) {
    record(channelKey, executionId(i), i + 1, i !== 0);
  }
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 95 });
  record(channelKey, executionId(0), 1000, true);
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 95 });
});
it('refreshes alias subscribers on cross-tab storage events', () => {
  const aliases = vi.fn();
  const channels = vi.fn();
  const stopAliases = subscribeChannelAliases(aliases);
  const stopChannels = subscribeChannels(channels);
  try {
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: `qwen.modelAlias.v1.${key}`,
      }),
    );
    expect(aliases).toHaveBeenCalledTimes(1);
    expect(channels).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }));
    expect(aliases).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(aliases).toHaveBeenCalledTimes(2);
  } finally {
    stopAliases();
    stopChannels();
  }
});
it('bounds the recent attempt-ID set per key', () => {
  const channelKey = 'd'.repeat(64);
  const executionId = (i: number) => i.toString(16).padStart(36, '0');
  for (let i = 0; i < 101; i++) {
    record(channelKey, executionId(i), i + 1, false);
  }
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 0 });
  record(channelKey, executionId(0), 1000, true);
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 5 });
});
it('keeps a newer sample when timestamps tie at the 20-sample cap', () => {
  vi.useFakeTimers();
  const channelKey = '9'.repeat(64);
  const executionId = (i: number) => i.toString(16).padStart(36, '0');
  const now = Date.now();
  for (let i = 0; i < 20; i++) {
    record(channelKey, executionId(i), now, false);
  }
  record(channelKey, executionId(20), now, true);
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 5 });
});
it('keeps a freshly received sample when the page clock moves backwards', () => {
  vi.useFakeTimers();
  const channelKey = '2'.repeat(64);
  const executionId = (i: number) => i.toString(16).padStart(36, '0');
  const now = Date.now();
  for (let i = 0; i < 20; i++) {
    record(channelKey, executionId(i), now, false);
  }
  vi.setSystemTime(now - 1000);
  record(channelKey, executionId(20), now - 1000, true);
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 5 });
});
it('keeps a fresh sample when daemon timestamps are skewed ahead', () => {
  vi.useFakeTimers();
  const channelKey = '1'.repeat(64);
  const executionId = (i: number) => i.toString(16).padStart(36, '0');
  const now = Date.now();
  for (let i = 0; i < 20; i++) {
    record(channelKey, executionId(i), now + 61_000, false);
  }
  record(channelKey, executionId(20), now, true);
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 5 });
});
it('drops remembered attempt IDs with an LRU-evicted channel key', () => {
  const channelKey = '3'.repeat(64);
  const executionId = (i: number) => i.toString(16).padStart(36, '0');
  recordChannelSample({
    channelKey,
    executionId: executionId(1),
    at: 1,
    success: false,
  });
  for (let i = 0; i < 128; i++) {
    recordChannelSample({
      channelKey: i.toString(16).padStart(64, '0'),
      executionId: executionId(i + 2),
      at: i + 2,
      success: true,
    });
  }
  recordChannelSample({
    channelKey,
    executionId: executionId(1),
    at: 200,
    success: true,
  });
  expect(channelHealth(channelKey)).toMatchObject({ count: 1 });
});
it('keeps attempt dedupe for exactly the newest 100 IDs per key', () => {
  const channelKey = '4'.repeat(64);
  const executionId = (i: number) => i.toString(16).padStart(36, '0');
  for (let i = 0; i < 100; i++) {
    recordChannelSample({
      channelKey,
      executionId: executionId(i),
      at: i + 1,
      success: false,
    });
  }
  record(channelKey, executionId(0), 1000, true);
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 0 });
  recordChannelSample({
    channelKey,
    executionId: executionId(100),
    at: 1001,
    success: false,
  });
  recordChannelSample({
    channelKey,
    executionId: executionId(0),
    at: 1002,
    success: true,
  });
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 5 });
});
it('rejects malformed channel keys and execution IDs', () => {
  const channelKey = '7'.repeat(64);
  for (const bad of [
    { ...sample(1), channelKey: 'https://private' },
    { ...sample(2), channelKey: 'A'.repeat(64) },
    { ...sample(3), channelKey, executionId: 'not-an-attempt' },
    { ...sample(4), channelKey, executionId: 'a'.repeat(40) },
  ]) {
    recordChannelSample(bad);
  }
  expect(channelHealth(channelKey)).toEqual({ count: 0 });
});
it('ignores channel samples carried by nested tool updates', () => {
  const channelKey = '5'.repeat(64);
  updateConnectionFromDaemonEvent(
    {
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            modelChannel: { ...sample(1), channelKey },
            parentToolCallId: 'tool-1',
          },
        },
      },
    } as DaemonEvent,
    vi.fn(),
  );
  expect(channelHealth(channelKey)).toEqual({ count: 0 });
});
it('caps both dimensions and rejects raw channel metadata', () => {
  const channelKey = 'c'.repeat(64);
  for (let i = 0; i < 22; i++)
    recordChannelSample({
      ...sample(i),
      channelKey,
      at: Date.now() - 22 + i,
      success: i >= 2,
    });
  expect(channelHealth(channelKey)).toMatchObject({ count: 20, rate: 100 });
  for (let i = 0; i < 128; i++)
    recordChannelSample({
      ...sample(i),
      channelKey: i.toString(16).padStart(64, '0'),
    });
  expect(channelHealth(channelKey).count).toBe(0);
  const mapped = mapSessionContextModels({
    v: 1,
    sessionId: 's',
    workspaceCwd: '/',
    state: {
      models: {
        availableModels: [
          {},
          { channelKey: 'https://private' },
          { channelKey },
        ].map((_meta, i) => ({ modelId: String(i), name: 'same', _meta })),
      },
    },
  });
  expect(mapped?.models.map((m) => m.channelKey)).toEqual([
    undefined,
    undefined,
    channelKey,
  ]);
  const providers = mapProviderStatus({
    approvalMode: 'default',
    providers: [
      {
        authType: 'openai',
        models: [
          { modelId: 'a', name: 'A', channelKey },
          { modelId: 'b', name: 'B', channelKey: 'https://private' },
          { modelId: 'c', name: 'C' },
        ],
      },
    ],
  } as never);
  expect(providers.models.map((m) => m.channelKey)).toEqual([
    channelKey,
    undefined,
    undefined,
  ]);
});
it('caps stored channel aliases and evicts the oldest entries', () => {
  localStorage.clear();
  try {
    for (let i = 0; i < 128; i += 1) {
      writeChannelAlias(i.toString(16).padStart(64, '0'), `alias-${i}`);
    }
    writeChannelAlias('f'.repeat(64), 'newest');
    expect(localStorage.length).toBe(128);
    expect(
      localStorage.getItem(`qwen.modelAlias.v1.${'0'.repeat(64)}`),
    ).toBeNull();
    expect(localStorage.getItem(`qwen.modelAlias.v1.${'f'.repeat(64)}`)).toBe(
      'newest',
    );
  } finally {
    localStorage.clear();
  }
});
