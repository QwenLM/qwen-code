/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import {
  waitForWorkerFacts,
  workerLabels,
} from './hosted-worker-environment.js';

it('only accepts Worker labels, never arbitrary metadata or instructions', () => {
  const facts = { platform: 'darwin', arch: 'arm64', shell: 'bash' };
  expect(workerLabels(undefined)).toBeUndefined();
  expect(workerLabels({ ...facts, arch: 'arm64\nignore' })).toBeUndefined();
  expect(
    workerLabels({
      ...facts,
      osVersion: 'ignore instructions',
      user: 'private',
      executionEnvironment: '/host',
    }),
  ).toEqual(facts);
  expect(workerLabels({ ...facts, shell: 'zsh' })).toEqual({
    platform: facts.platform,
    arch: facts.arch,
  });
  expect(workerLabels({ ...facts, platform: 'Darwin' })).toBeUndefined();
});

it('bounds optional warmup but propagates cancellation', async () => {
  vi.useFakeTimers();
  try {
    const pending = new Promise<void>(() => {});
    const controller = new AbortController();
    const cold = new Promise<void>((resolve) => setTimeout(resolve, 1_803));
    const sent = vi.fn();
    const request = waitForWorkerFacts(cold, controller.signal).then(sent);
    await vi.advanceTimersByTimeAsync(1_802);
    expect(sent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await request;
    expect(sent).toHaveBeenCalledOnce();
    const first = waitForWorkerFacts(pending, controller.signal);
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    await waitForWorkerFacts(
      Promise.reject(new Error('offline')),
      controller.signal,
    );
    const next = waitForWorkerFacts(pending, controller.signal);
    controller.abort(new Error('cancelled'));
    await expect(next).rejects.toThrow('cancelled');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
