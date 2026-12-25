/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
  MODEL_FAILURE_REASON_RATE_LIMITED,
} from '../telemetry/constants.js';
import {
  classifyQuotaUtilizationStatus,
  extractQuotaWindowSignalsFromError,
  extractQuotaWindowSignalsFromHeaders,
  isQuotaWindowActive,
  loadActiveQuotaWindows,
  loadActiveQuotaWindowsAcrossRoots,
  recordQuotaWindowSignals,
  recordQuotaWindowSignalsFromErrorBestEffort,
} from './quota-window-tracker.js';

describe('quota-window-tracker', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-quota-window-'));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('classifies real utilization thresholds into normal/warning/critical/exhausted', () => {
    expect(classifyQuotaUtilizationStatus(0.45)).toBe('normal');
    expect(classifyQuotaUtilizationStatus(0.7)).toBe('warning');
    expect(classifyQuotaUtilizationStatus(0.9)).toBe('critical');
    expect(classifyQuotaUtilizationStatus(1)).toBe('exhausted');
  });

  it('extracts subscription_quota resetAt and tier from 402 errors', () => {
    const observedAt = new Date('2026-07-15T10:00:00.000Z');
    const resetUnix = Math.floor(
      new Date('2026-07-20T00:00:00.000Z').getTime() / 1000,
    );
    const err = Object.assign(new Error('Insufficient quota'), {
      status: 402,
      subscriptionQuota: {
        type: 'subscription_quota',
        memberType: 'pro',
        resetAt: resetUnix,
      },
    });

    const signals = extractQuotaWindowSignalsFromError(err, {
      provider: 'qwen-oauth',
      model: 'qwen3-coder',
      failureReason: MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
      observedAt,
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      provider: 'qwen-oauth',
      tier: 'pro',
      window: 'weekly',
      utilization: 1,
      status: 'exhausted',
      resetAt: '2026-07-20T00:00:00.000Z',
      source: 'subscription_quota',
    });

    // When subscription_quota already provides resetAt, a companion Retry-After
    // header must not emit a duplicate cooldown window.
    const withRetryAfter = Object.assign(new Error('Insufficient quota'), {
      status: 402,
      headers: { 'retry-after': '60' },
      subscriptionQuota: {
        type: 'subscription_quota',
        memberType: 'pro',
        resetAt: resetUnix,
      },
    });
    const deduped = extractQuotaWindowSignalsFromError(withRetryAfter, {
      provider: 'qwen-oauth',
      model: 'qwen3-coder',
      failureReason: MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
      observedAt,
    });
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.window).toBe('weekly');

    // Non-throttle errors with an isolated x-ratelimit-reset header and no
    // limit/remaining ratio must not be mislabeled as throttled.
    const nonThrottle = extractQuotaWindowSignalsFromHeaders(
      { 'x-ratelimit-reset': '60' },
      { provider: 'openai', model: 'gpt-4.1', observedAt },
    );
    expect(nonThrottle).toHaveLength(0);
  });

  it('extracts Anthropic unified and OpenAI x-ratelimit headers without fabricating missing ratios', () => {
    const observedAt = new Date('2026-07-15T10:00:00.000Z');
    const reset5h = Math.floor(
      new Date('2026-07-15T13:30:00.000Z').getTime() / 1000,
    );

    const anthropicSignals = extractQuotaWindowSignalsFromHeaders(
      new Headers({
        'anthropic-ratelimit-unified-5h-utilization': '0.82',
        'anthropic-ratelimit-unified-5h-reset': String(reset5h),
        'anthropic-ratelimit-unified-7d-utilization': '0.94',
        'anthropic-ratelimit-unified-7d-status': 'allowed_warning',
      }),
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        observedAt,
      },
    );
    expect(anthropicSignals).toHaveLength(2);
    expect(anthropicSignals[0]).toMatchObject({
      window: '5h',
      utilization: 0.82,
      status: 'warning',
      resetAt: '2026-07-15T13:30:00.000Z',
    });
    expect(anthropicSignals[1]).toMatchObject({
      window: '7d',
      utilization: 0.94,
      status: 'critical',
    });

    const openaiSignals = extractQuotaWindowSignalsFromHeaders(
      {
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '5',
        'x-ratelimit-reset-requests': '1m30s',
        'x-ratelimit-limit-tokens': '10000',
        'x-ratelimit-remaining-tokens': '99999', // invalid (> limit) -> must not fabricate utilization
      },
      {
        provider: 'openai',
        model: 'gpt-4.1',
        observedAt,
      },
    );
    expect(openaiSignals).toHaveLength(1);
    expect(openaiSignals[0]).toMatchObject({
      window: 'requests',
      utilization: 0.95,
      remaining: 5,
      limit: 100,
      unit: 'requests',
      status: 'critical',
      resetAt: '2026-07-15T10:01:30.000Z',
    });
  });

  it('extracts Retry-After cooldown without fabricating utilization', () => {
    const observedAt = new Date('2026-07-15T10:00:00.000Z');
    const err = Object.assign(new Error('Too Many Requests'), {
      status: 429,
      headers: { 'retry-after': '180' },
    });

    const signals = extractQuotaWindowSignalsFromError(err, {
      provider: 'openai',
      model: 'gpt-4.1',
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      observedAt,
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      window: 'cooldown',
      status: 'throttled',
      resetAt: '2026-07-15T10:03:00.000Z',
      source: 'retry_after',
    });
    expect(signals[0]?.utilization).toBeUndefined();
  });

  it('keeps Retry-After cooldown beside a normal utilization window and dedupes only covering throttle windows', () => {
    const observedAt = new Date('2026-07-15T10:00:00.000Z');
    const normalBucketPlusRetry = Object.assign(
      new Error('Too Many Requests'),
      {
        status: 429,
        headers: {
          'retry-after': '120',
          'x-ratelimit-limit-requests': '100',
          'x-ratelimit-remaining-requests': '80',
          'x-ratelimit-reset-requests': '5s',
        },
      },
    );
    const signals = extractQuotaWindowSignalsFromError(normalBucketPlusRetry, {
      provider: 'openai',
      model: 'gpt-4.1',
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      observedAt,
    });
    expect(signals).toHaveLength(2);
    expect(signals[0]).toMatchObject({
      window: 'requests',
      utilization: 0.2,
      status: 'normal',
      resetAt: '2026-07-15T10:00:05.000Z',
    });
    expect(signals[1]).toMatchObject({
      window: 'cooldown',
      status: 'throttled',
      resetAt: '2026-07-15T10:02:00.000Z',
      source: 'retry_after',
    });
    expect(signals[1]?.utilization).toBeUndefined();

    const exhaustedCovering = Object.assign(new Error('Too Many Requests'), {
      status: 429,
      headers: {
        'retry-after': '120',
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '3m',
      },
    });
    const deduped = extractQuotaWindowSignalsFromError(exhaustedCovering, {
      provider: 'openai',
      model: 'gpt-4.1',
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      observedAt,
    });
    expect(deduped).toHaveLength(1);
    expect(deduped[0]).toMatchObject({
      window: 'requests',
      status: 'exhausted',
      resetAt: '2026-07-15T10:03:00.000Z',
    });

    const exhaustedShorter = Object.assign(new Error('Too Many Requests'), {
      status: 429,
      headers: {
        'retry-after': '120',
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '5s',
      },
    });
    const withCooldown = extractQuotaWindowSignalsFromError(exhaustedShorter, {
      provider: 'openai',
      model: 'gpt-4.1',
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      observedAt,
    });
    expect(withCooldown.map((w) => w.window)).toEqual(['requests', 'cooldown']);
    expect(withCooldown[1]?.resetAt).toBe('2026-07-15T10:02:00.000Z');
  });

  it.each([
    {
      suffix: '5h',
      label: '5-hour',
      message:
        '429 Your 5-hour quota has been exhausted. The quota will reset at 07-15 10:30:00 UTC.',
    },
    {
      suffix: '7d',
      label: '7-day',
      message:
        '429 Your 7-day quota has been exhausted. The quota will reset at 2026-07-15T10:30:00Z.',
    },
  ])(
    'merges a same-id $label quota message reset time with header status before deciding on cooldown',
    ({ suffix, message }) => {
      const observedAt = new Date('2026-07-15T10:00:00.000Z');
      const err = Object.assign(new Error(message), {
        status: 429,
        headers: {
          'retry-after': '120',
          [`anthropic-ratelimit-unified-${suffix}-status`]: 'rejected',
        },
      });
      const signals = extractQuotaWindowSignalsFromError(err, {
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        failureReason: MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
        observedAt,
      });
      expect(signals).toHaveLength(1);
      expect(signals[0]).toMatchObject({
        id: `anthropic|claude-sonnet-4|${suffix}`,
        window: suffix,
        status: 'exhausted',
        utilization: 1,
        resetAt: '2026-07-15T10:30:00.000Z',
      });
      expect(
        isQuotaWindowActive(signals[0]!, observedAt.getTime() + 29 * 60_000),
      ).toBe(true);
      expect(
        isQuotaWindowActive(signals[0]!, observedAt.getTime() + 31 * 60_000),
      ).toBe(false);
    },
  );

  it('merges duplicate requests buckets from both header families before cooldown suppression', () => {
    const observedAt = new Date('2026-07-15T10:00:00.000Z');
    const err = Object.assign(new Error('Too Many Requests'), {
      status: 429,
      headers: {
        'retry-after': '120',
        'anthropic-ratelimit-requests-limit': '100',
        'anthropic-ratelimit-requests-remaining': '0',
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '1800s',
      },
    });
    const signals = extractQuotaWindowSignalsFromError(err, {
      provider: 'openai',
      model: 'gpt-4.1',
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      observedAt,
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      id: 'openai|gpt-4.1|requests',
      window: 'requests',
      status: 'exhausted',
      utilization: 1,
      resetAt: '2026-07-15T10:30:00.000Z',
    });
    expect(
      isQuotaWindowActive(signals[0]!, observedAt.getTime() + 29 * 60_000),
    ).toBe(true);
    expect(
      isQuotaWindowActive(signals[0]!, observedAt.getTime() + 31 * 60_000),
    ).toBe(false);
  });

  it('takes the higher-severity utilization and later reset time when merging same-id windows', () => {
    const observedAt = new Date('2026-07-15T10:00:00.000Z');
    const headerReset = Math.floor(
      new Date('2026-07-15T10:15:00.000Z').getTime() / 1000,
    );
    const err = Object.assign(
      new Error(
        '429 Your 5-hour quota has been exhausted. The quota will reset at 2026-07-15T10:30:00Z.',
      ),
      {
        status: 429,
        headers: {
          'anthropic-ratelimit-unified-5h-utilization': '0.4',
          'anthropic-ratelimit-unified-5h-reset': String(headerReset),
        },
      },
    );
    const signals = extractQuotaWindowSignalsFromError(err, {
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      failureReason: MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
      observedAt,
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      id: 'anthropic|claude-sonnet-4|5h',
      window: '5h',
      status: 'exhausted',
      utilization: 1,
      resetAt: '2026-07-15T10:30:00.000Z',
    });
  });

  it('parses UTC reset timestamp from quota exhausted error message and rolls across year boundary', () => {
    const observedAt = new Date('2026-12-28T10:00:00.000Z');
    const err = Object.assign(
      new Error(
        '429 Your token-plan 1-week quota has been exhausted. The quota will reset at 01-03 09:25:00 UTC.',
      ),
      { status: 429 },
    );
    const signals = extractQuotaWindowSignalsFromError(err, {
      provider: 'openai',
      model: 'qwen3-coder',
      failureReason: MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
      observedAt,
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      window: 'weekly',
      utilization: 1,
      status: 'exhausted',
      resetAt: '2027-01-03T09:25:00.000Z',
      source: 'quota_error_message',
    });
  });

  it('persists, merges newer observations, and hides expired reset windows', async () => {
    const t0 = new Date('2026-07-15T10:00:00.000Z');
    const t1 = new Date('2026-07-15T10:02:00.000Z');
    const tAfterCooldown = new Date('2026-07-15T10:06:00.000Z');

    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      await recordQuotaWindowSignals(
        [
          {
            id: 'openai|gpt-4.1|cooldown',
            provider: 'openai',
            model: 'gpt-4.1',
            window: 'cooldown',
            status: 'throttled',
            resetAt: '2026-07-15T10:05:00.000Z',
            observedAt: t0.toISOString(),
            source: 'retry_after',
          },
          {
            id: 'qwen-oauth||weekly',
            provider: 'qwen-oauth',
            tier: 'pro',
            window: 'weekly',
            utilization: 1,
            status: 'exhausted',
            resetAt: '2026-07-20T00:00:00.000Z',
            observedAt: t0.toISOString(),
            source: 'subscription_quota',
          },
        ],
        t0,
      );

      // Update cooldown with a newer observation before expiry.
      await recordQuotaWindowSignals(
        [
          {
            id: 'openai|gpt-4.1|cooldown',
            provider: 'openai',
            model: 'gpt-4.1',
            window: 'cooldown',
            status: 'throttled',
            resetAt: '2026-07-15T10:05:30.000Z',
            observedAt: t1.toISOString(),
            source: 'retry_after',
          },
        ],
        t1,
      );

      const activeAtT1 = await loadActiveQuotaWindows(t1);
      expect(activeAtT1).toHaveLength(2);
      // Exhausted sorts ahead of throttled.
      expect(activeAtT1[0]?.status).toBe('exhausted');
      expect(activeAtT1[1]?.resetAt).toBe('2026-07-15T10:05:30.000Z');

      // After cooldown resetAt passes, only the still-active weekly window stays.
      const activeLater = await loadActiveQuotaWindows(tAfterCooldown);
      expect(activeLater).toHaveLength(1);
      expect(activeLater[0]?.id).toBe('qwen-oauth||weekly');
    });
  });

  it('preserves a stored future resetAt when a newer same-id observation omits it', async () => {
    const t0 = new Date('2026-07-15T10:00:00.000Z');
    const t1 = new Date('2026-07-15T11:00:00.000Z');
    const resetAt = '2026-07-20T00:00:00.000Z';
    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      await recordQuotaWindowSignals(
        [
          {
            id: 'anthropic|claude-sonnet|7d',
            provider: 'anthropic',
            model: 'claude-sonnet',
            window: '7d',
            utilization: 0.95,
            status: 'critical',
            resetAt,
            observedAt: t0.toISOString(),
            source: 'ratelimit_headers',
          },
        ],
        t0,
      );
      await recordQuotaWindowSignals(
        [
          {
            id: 'anthropic|claude-sonnet|7d',
            provider: 'anthropic',
            model: 'claude-sonnet',
            window: '7d',
            utilization: 0.5,
            status: 'normal',
            observedAt: t1.toISOString(),
            source: 'ratelimit_headers',
          },
        ],
        t1,
      );
      const active = await loadActiveQuotaWindows(t1);
      expect(active).toHaveLength(1);
      expect(active[0]).toMatchObject({
        utilization: 0.5,
        status: 'normal',
        resetAt,
      });
    });
  });

  it('prefers an incoming explicit resetAt over a longer stored resetAt across writes', async () => {
    const t0 = new Date('2026-07-15T10:00:00.000Z');
    const t1 = new Date('2026-07-15T10:01:00.000Z');
    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      await recordQuotaWindowSignals(
        [
          {
            id: 'openai|gpt-4.1|cooldown',
            provider: 'openai',
            model: 'gpt-4.1',
            window: 'cooldown',
            status: 'throttled',
            resetAt: '2026-07-15T11:00:00.000Z',
            observedAt: t0.toISOString(),
            source: 'retry_after',
          },
        ],
        t0,
      );
      await recordQuotaWindowSignals(
        [
          {
            id: 'openai|gpt-4.1|cooldown',
            provider: 'openai',
            model: 'gpt-4.1',
            window: 'cooldown',
            status: 'throttled',
            resetAt: '2026-07-15T10:03:00.000Z',
            observedAt: t1.toISOString(),
            source: 'retry_after',
          },
        ],
        t1,
      );
      const activeAtT1 = await loadActiveQuotaWindows(t1);
      expect(activeAtT1).toHaveLength(1);
      expect(activeAtT1[0]?.resetAt).toBe('2026-07-15T10:03:00.000Z');
      const activeAtT1004 = await loadActiveQuotaWindows(
        new Date('2026-07-15T10:04:00.000Z'),
      );
      expect(activeAtT1004).toHaveLength(0);
    });
  });

  it('does not carry expired-window utilization, remaining or limit into a new period', async () => {
    const t0 = new Date('2026-07-15T10:00:00.000Z');
    const t1 = new Date('2026-07-15T10:01:00.000Z');
    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      await recordQuotaWindowSignals(
        [
          {
            id: 'anthropic|claude-sonnet|5h',
            provider: 'anthropic',
            model: 'claude-sonnet',
            window: '5h',
            utilization: 1,
            remaining: 0,
            limit: 100,
            unit: 'requests',
            status: 'exhausted',
            resetAt: '2026-07-15T10:00:30.000Z',
            observedAt: t0.toISOString(),
            source: 'ratelimit_headers',
          },
        ],
        t0,
      );
      await recordQuotaWindowSignals(
        [
          {
            id: 'anthropic|claude-sonnet|5h',
            provider: 'anthropic',
            model: 'claude-sonnet',
            window: '5h',
            status: 'normal',
            resetAt: '2026-07-15T15:00:00.000Z',
            observedAt: t1.toISOString(),
            source: 'ratelimit_headers',
          },
        ],
        t1,
      );
      const active = await loadActiveQuotaWindows(
        new Date('2026-07-15T10:04:00.000Z'),
      );
      expect(active).toHaveLength(1);
      expect(active[0]).toMatchObject({
        status: 'normal',
        resetAt: '2026-07-15T15:00:00.000Z',
      });
      expect(active[0]?.utilization).toBeUndefined();
      expect(active[0]?.remaining).toBeUndefined();
      expect(active[0]?.limit).toBeUndefined();
    });
  });

  it('merges across runtime roots keeping the newest observation per window id', async () => {
    const rootA = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-qw-a-'));
    const rootB = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-qw-b-'));
    const now = new Date('2026-07-15T10:05:00.000Z');
    try {
      await Storage.runWithResolvedRuntimeBaseDir(rootA, () =>
        recordQuotaWindowSignals(
          [
            {
              id: 'anthropic|claude-sonnet|5h',
              provider: 'anthropic',
              model: 'claude-sonnet',
              window: '5h',
              utilization: 0.72,
              status: 'warning',
              resetAt: '2026-07-15T14:00:00.000Z',
              observedAt: '2026-07-15T10:00:00.000Z',
              source: 'ratelimit_headers',
            },
          ],
          now,
        ),
      );
      await Storage.runWithResolvedRuntimeBaseDir(rootB, () =>
        recordQuotaWindowSignals(
          [
            {
              id: 'anthropic|claude-sonnet|5h',
              provider: 'anthropic',
              model: 'claude-sonnet',
              window: '5h',
              utilization: 0.91,
              status: 'critical',
              resetAt: '2026-07-15T14:00:00.000Z',
              observedAt: '2026-07-15T10:04:00.000Z',
              source: 'ratelimit_headers',
            },
          ],
          now,
        ),
      );

      const merged = await loadActiveQuotaWindowsAcrossRoots(
        [rootA, rootB],
        now,
      );
      expect(merged).toHaveLength(1);
      expect(merged[0]?.utilization).toBe(0.91);
      expect(merged[0]?.status).toBe('critical');
    } finally {
      await fs.rm(rootA, { recursive: true, force: true });
      await fs.rm(rootB, { recursive: true, force: true });
    }
  });

  it('persists signals via recordQuotaWindowSignalsFromErrorBestEffort only when usage statistics are enabled', async () => {
    const err = Object.assign(new Error('Too Many Requests'), {
      status: 429,
      headers: { 'retry-after': '120' },
    });

    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      const disabledConfig = {
        getUsageStatisticsEnabled: () => false,
      } as unknown as Config;
      recordQuotaWindowSignalsFromErrorBestEffort(disabledConfig, err, {
        provider: 'openai',
        model: 'gpt-4.1',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      });
      expect(await loadActiveQuotaWindows()).toHaveLength(0);

      const enabledConfig = {
        getUsageStatisticsEnabled: () => true,
      } as unknown as Config;
      recordQuotaWindowSignalsFromErrorBestEffort(enabledConfig, err, {
        provider: 'openai',
        model: 'gpt-4.1',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      });
      await vi.waitFor(async () => {
        const active = await loadActiveQuotaWindows();
        expect(active).toHaveLength(1);
        expect(active[0]?.window).toBe('cooldown');
      });
    });
  });

  it('persists a Retry-After cooldown beside a normal utilization window from the same 429', async () => {
    const observedAt = new Date();
    const err = Object.assign(new Error('Too Many Requests'), {
      status: 429,
      headers: {
        'retry-after': '120',
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '80',
        'x-ratelimit-reset-requests': '5s',
      },
    });
    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      const enabledConfig = {
        getUsageStatisticsEnabled: () => true,
      } as unknown as Config;
      recordQuotaWindowSignalsFromErrorBestEffort(enabledConfig, err, {
        provider: 'openai',
        model: 'gpt-4.1',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
        observedAt,
      });
      await vi.waitFor(async () => {
        const activeAtStart = await loadActiveQuotaWindows(
          new Date(observedAt.getTime() + 1000),
        );
        expect(activeAtStart.map((w) => w.window).sort()).toEqual([
          'cooldown',
          'requests',
        ]);
        expect(
          activeAtStart.find((w) => w.window === 'requests'),
        ).toMatchObject({ utilization: 0.2, status: 'normal' });
        expect(
          activeAtStart.find((w) => w.window === 'cooldown'),
        ).toMatchObject({ status: 'throttled', source: 'retry_after' });
      });
      const activeAfterTenSeconds = await loadActiveQuotaWindows(
        new Date(observedAt.getTime() + 10_000),
      );
      expect(activeAfterTenSeconds).toHaveLength(1);
      expect(activeAfterTenSeconds[0]).toMatchObject({
        window: 'cooldown',
        status: 'throttled',
        source: 'retry_after',
      });
    });
  });

  it('caps future reset timestamps at 31 days and filters past or over-cap windows as inactive', () => {
    const observedAt = new Date('2026-07-15T10:00:00.000Z');
    const thirtyDaysOut = Math.floor(
      new Date('2026-08-14T10:00:00.000Z').getTime() / 1000,
    );
    const thirtySixDaysOut = Math.floor(
      new Date('2026-08-20T10:00:00.000Z').getTime() / 1000,
    );

    const overCap = extractQuotaWindowSignalsFromHeaders(
      new Headers({
        'anthropic-ratelimit-unified-5h-utilization': '0.82',
        'anthropic-ratelimit-unified-5h-reset': String(thirtySixDaysOut),
      }),
      { provider: 'anthropic', model: 'claude-sonnet-4', observedAt },
    );
    expect(overCap).toHaveLength(1);
    expect(overCap[0]?.resetAt).toBeUndefined();

    const withinCap = extractQuotaWindowSignalsFromHeaders(
      new Headers({
        'anthropic-ratelimit-unified-7d-utilization': '0.94',
        'anthropic-ratelimit-unified-7d-reset': String(thirtyDaysOut),
      }),
      { provider: 'anthropic', model: 'claude-sonnet-4', observedAt },
    );
    expect(withinCap[0]?.resetAt).toBe('2026-08-14T10:00:00.000Z');

    const subscriptionOverCap = Object.assign(new Error('Insufficient quota'), {
      status: 402,
      subscriptionQuota: {
        type: 'subscription_quota',
        memberType: 'pro',
        resetAt: thirtySixDaysOut,
      },
    });
    const subSignals = extractQuotaWindowSignalsFromError(subscriptionOverCap, {
      provider: 'qwen-oauth',
      model: 'qwen3-coder',
      failureReason: MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
      observedAt,
    });
    expect(subSignals[0]?.resetAt).toBeUndefined();

    expect(
      isQuotaWindowActive(
        {
          id: 'past',
          provider: 'openai',
          window: 'cooldown',
          status: 'throttled',
          resetAt: '2026-07-15T09:00:00.000Z',
          observedAt: observedAt.toISOString(),
          source: 'retry_after',
        },
        observedAt.getTime(),
      ),
    ).toBe(false);
    expect(
      isQuotaWindowActive(
        {
          id: 'over-cap-stored',
          provider: 'anthropic',
          window: '5h',
          status: 'warning',
          resetAt: '2026-08-20T10:00:00.000Z',
          observedAt: observedAt.toISOString(),
          source: 'ratelimit_headers',
        },
        observedAt.getTime(),
      ),
    ).toBe(false);
  });
});
