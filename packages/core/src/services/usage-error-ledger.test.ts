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
  MODEL_FAILURE_REASON_AUTHENTICATION_FAILED,
  MODEL_FAILURE_REASON_RATE_LIMITED,
  MODEL_FAILURE_REASON_TIMEOUT,
  MODEL_FAILURE_REASON_UNKNOWN,
} from '../telemetry/constants.js';
import { logApiError } from '../telemetry/loggers.js';
import { ApiErrorEvent } from '../telemetry/types.js';
import {
  apiErrorEventToLedgerRecord,
  getApiErrorLedgerFilePath,
  loadApiErrorLedgerAcrossRoots,
  loadApiErrorLedgerSince,
  recordApiErrorFromEvent,
} from './usage-error-ledger.js';

function makeConfig(sessionId = 'sess-1'): Config {
  return {
    getSessionId: () => sessionId,
    getUsageStatisticsEnabled: () => true,
  } as unknown as Config;
}

const ledgerDebugLogger = vi.hoisted(() => ({
  isEnabled: () => false,
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (name: string) =>
      name === 'USAGE_ERROR_LEDGER'
        ? ledgerDebugLogger
        : actual.createDebugLogger(name),
  };
});

describe('usage-error-ledger', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-error-ledger-'));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('persists structured error records without raw error_message and normalizes fields', async () => {
    const now = new Date(2026, 6, 15, 10, 30, 0);
    const event = new ApiErrorEvent({
      executionId: 'exec-1',
      model: 'qwen3-coder',
      durationMs: 412.9,
      promptId: 'prompt-1',
      authType: 'qwen-oauth',
      errorMessage: 'secret prompt text should never be persisted',
      errorType: 'RateLimitError',
      statusCode: 429,
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
    });

    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      const saved = await recordApiErrorFromEvent(
        makeConfig('sess-a'),
        event,
        undefined,
        now,
      );
      expect(saved.localDate).toBe('2026-07-15');
      expect(saved.localMonth).toBe('2026-07');
      expect(saved.failureReason).toBe(MODEL_FAILURE_REASON_RATE_LIMITED);
      expect(saved.statusCode).toBe(429);
      expect(saved.durationMs).toBe(412);

      const raw = await fs.readFile(
        getApiErrorLedgerFilePath('2026-07'),
        'utf-8',
      );
      expect(raw).not.toContain('secret prompt text');

      const loaded = await loadApiErrorLedgerSince('2026-07-01', now);
      expect(loaded).toHaveLength(1);
      expect(loaded[0]).toMatchObject({
        executionId: 'exec-1',
        sessionId: 'sess-a',
        model: 'qwen3-coder',
        authType: 'qwen-oauth',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
        statusCode: 429,
        errorType: 'RateLimitError',
      });
    });
  });

  it('sanitizes invalid failure reasons and invalid status codes', () => {
    const now = new Date(2026, 6, 15, 12, 0, 0);
    const event = new ApiErrorEvent({
      model: '  ',
      durationMs: -50,
      promptId: 'p1',
      authType: '',
      errorMessage: 'boom',
      statusCode: 9999,
      failureReason: 'not_a_real_reason' as never,
    });
    const record = apiErrorEventToLedgerRecord(
      makeConfig('sess-b'),
      event,
      undefined,
      now,
    );
    expect(record.model).toBe('unknown');
    expect(record.authType).toBe('unknown');
    expect(record.failureReason).toBe(MODEL_FAILURE_REASON_UNKNOWN);
    expect(record.statusCode).toBeUndefined();
    expect(record.durationMs).toBe(0);
  });

  it('deduplicates by (sessionId, executionId), skips corrupt lines, and filters date bounds', async () => {
    const now = new Date(2026, 6, 20, 9, 0, 0);
    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      const juneEvent = new ApiErrorEvent({
        executionId: 'exec-june',
        model: 'm1',
        durationMs: 100,
        promptId: 'p1',
        authType: 'openai',
        errorMessage: 'old',
        failureReason: MODEL_FAILURE_REASON_TIMEOUT,
      });
      await recordApiErrorFromEvent(
        makeConfig('s1'),
        juneEvent,
        undefined,
        new Date(2026, 5, 25, 10, 0, 0),
      );

      const julyEvent = new ApiErrorEvent({
        executionId: 'exec-dup',
        model: 'm1',
        durationMs: 120,
        promptId: 'p2',
        authType: 'openai',
        errorMessage: 'auth failed',
        statusCode: 401,
        failureReason: MODEL_FAILURE_REASON_AUTHENTICATION_FAILED,
      });
      await recordApiErrorFromEvent(
        makeConfig('s1'),
        julyEvent,
        undefined,
        new Date(2026, 6, 18, 10, 0, 0),
      );
      await recordApiErrorFromEvent(
        makeConfig('s1'),
        julyEvent,
        undefined,
        new Date(2026, 6, 18, 10, 1, 0),
      );

      await fs.appendFile(
        getApiErrorLedgerFilePath('2026-07'),
        'not valid json\n{"schemaVersion":99,"id":"bad"}\n',
        'utf-8',
      );

      const futureEvent = new ApiErrorEvent({
        executionId: 'exec-future',
        model: 'm1',
        durationMs: 100,
        promptId: 'p3',
        authType: 'openai',
        errorMessage: 'future',
        failureReason: MODEL_FAILURE_REASON_TIMEOUT,
      });
      await recordApiErrorFromEvent(
        makeConfig('s1'),
        futureEvent,
        undefined,
        new Date(2026, 6, 25, 10, 0, 0),
      );

      const loaded = await loadApiErrorLedgerSince('2026-06-30', now);
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.executionId).toBe('exec-dup');
    });
  });

  it('warns when a month ledger cannot be read while still loading other months', async () => {
    const now = new Date(2026, 6, 20, 9, 0, 0);
    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      await recordApiErrorFromEvent(
        makeConfig('s1'),
        new ApiErrorEvent({
          executionId: 'exec-june-ok',
          model: 'm1',
          durationMs: 100,
          promptId: 'p1',
          authType: 'openai',
          errorMessage: 'june error',
          failureReason: MODEL_FAILURE_REASON_TIMEOUT,
        }),
        undefined,
        new Date(2026, 5, 15, 10, 0, 0),
      );
      const julyPath = getApiErrorLedgerFilePath('2026-07');
      await fs.mkdir(path.dirname(julyPath), { recursive: true });
      await fs.mkdir(julyPath);

      ledgerDebugLogger.warn.mockClear();
      const loaded = await loadApiErrorLedgerSince('2026-06-01', now);
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.executionId).toBe('exec-june-ok');
      expect(ledgerDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to read API error ledger for 2026-07'),
      );
    });
  });

  it('merges and deduplicates records across multiple runtime roots', async () => {
    const rootA = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-err-a-'));
    const rootB = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-err-b-'));
    const now = new Date(2026, 6, 15, 15, 0, 0);
    try {
      const sharedEvent = new ApiErrorEvent({
        executionId: 'shared-exec',
        model: 'claude-sonnet',
        durationMs: 200,
        promptId: 'p1',
        authType: 'anthropic',
        errorMessage: 'rate limit',
        statusCode: 429,
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      });
      const uniqueEvent = new ApiErrorEvent({
        executionId: 'unique-exec',
        model: 'qwen3-coder',
        durationMs: 300,
        promptId: 'p2',
        authType: 'qwen-oauth',
        errorMessage: 'timeout',
        failureReason: MODEL_FAILURE_REASON_TIMEOUT,
      });

      await Storage.runWithResolvedRuntimeBaseDir(rootA, () =>
        recordApiErrorFromEvent(makeConfig('s1'), sharedEvent, undefined, now),
      );
      await Storage.runWithResolvedRuntimeBaseDir(rootB, async () => {
        await recordApiErrorFromEvent(
          makeConfig('s1'),
          sharedEvent,
          undefined,
          now,
        );
        await recordApiErrorFromEvent(
          makeConfig('s2'),
          uniqueEvent,
          undefined,
          now,
        );
      });

      const merged = await loadApiErrorLedgerAcrossRoots(
        [rootA, rootB],
        '2026-07-01',
        now,
      );
      expect(merged.map((r) => r.executionId).sort()).toEqual([
        'shared-exec',
        'unique-exec',
      ]);
    } finally {
      await fs.rm(rootA, { recursive: true, force: true });
      await fs.rm(rootB, { recursive: true, force: true });
    }
  });

  it('persists errors from logApiError only when usage statistics are enabled', async () => {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const event = new ApiErrorEvent({
      executionId: 'log-api-error-exec',
      model: 'qwen3-coder',
      durationMs: 120,
      promptId: 'p-log',
      authType: 'qwen-oauth',
      errorMessage: 'secret logApiError message should never persist',
      statusCode: 429,
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
    });

    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      const disabledConfig = {
        getSessionId: () => 'sess-disabled',
        getUsageStatisticsEnabled: () => false,
        getTelemetryEnabled: () => false,
        getDebugMode: () => false,
        getChatRecordingService: () => undefined,
      } as unknown as Config;
      logApiError(disabledConfig, event);

      const afterDisabled = await loadApiErrorLedgerSince(today, now);
      expect(afterDisabled).toHaveLength(0);
      const disabledFiles = await fs
        .readdir(path.join(tempRoot, 'usage'))
        .catch(() => []);
      expect(disabledFiles).toEqual([]);

      const enabledConfig = {
        getSessionId: () => 'sess-enabled',
        getUsageStatisticsEnabled: () => true,
        getTelemetryEnabled: () => false,
        getDebugMode: () => false,
        getChatRecordingService: () => undefined,
      } as unknown as Config;
      logApiError(enabledConfig, event);

      await vi.waitFor(async () => {
        const loaded = await loadApiErrorLedgerSince(today, now);
        expect(loaded).toHaveLength(1);
        expect(loaded[0]?.executionId).toBe('log-api-error-exec');
        expect(loaded[0]?.sessionId).toBe('sess-enabled');
      });
      const ledgerPath = getApiErrorLedgerFilePath(today.slice(0, 7));
      expect(ledgerPath).toBe(
        path.join(tempRoot, 'usage', `api-errors-${today.slice(0, 7)}.jsonl`),
      );
      const raw = await fs.readFile(ledgerPath, 'utf-8');
      expect(raw).not.toContain('secret logApiError message');
    });
  });

  it('enumerates months across a year boundary when loading ledger records', async () => {
    const now = new Date(2026, 0, 10, 12, 0, 0);
    const makeEvent = (executionId: string) =>
      new ApiErrorEvent({
        executionId,
        model: 'm1',
        durationMs: 100,
        promptId: 'p',
        authType: 'openai',
        errorMessage: 'boom',
        failureReason: MODEL_FAILURE_REASON_TIMEOUT,
      });
    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      await recordApiErrorFromEvent(
        makeConfig('s1'),
        makeEvent('exec-dec'),
        undefined,
        new Date(2025, 11, 25, 10, 0, 0),
      );
      await recordApiErrorFromEvent(
        makeConfig('s1'),
        makeEvent('exec-jan'),
        undefined,
        new Date(2026, 0, 5, 10, 0, 0),
      );
      const loaded = await loadApiErrorLedgerSince('2025-12-20', now);
      expect(loaded.map((r) => r.executionId).sort()).toEqual([
        'exec-dec',
        'exec-jan',
      ]);
    });
  });

  it('returns no records for malformed or future sinceLocalDate values', async () => {
    const now = new Date(2026, 6, 15, 12, 0, 0);
    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      await recordApiErrorFromEvent(
        makeConfig('s1'),
        new ApiErrorEvent({
          executionId: 'exec-jul',
          model: 'm1',
          durationMs: 100,
          promptId: 'p',
          authType: 'openai',
          errorMessage: 'boom',
          failureReason: MODEL_FAILURE_REASON_TIMEOUT,
        }),
        undefined,
        new Date(2026, 6, 15, 10, 0, 0),
      );
      for (const since of ['2026-07-1', '2026-02-30', 'not-a-date']) {
        await expect(loadApiErrorLedgerSince(since, now)).resolves.toEqual([]);
      }
      await expect(loadApiErrorLedgerSince('2026-07-16', now)).resolves.toEqual(
        [],
      );
    });
  });
});
