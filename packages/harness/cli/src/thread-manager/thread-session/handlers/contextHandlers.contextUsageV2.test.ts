/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTEXT_USAGE_V2_ENV,
  CONTEXT_USAGE_V2_GATE,
  ContextUsageService,
  installConfigService,
  stopConfigService,
  type ConfigService,
  type ContextUsageReport,
} from '@qwen-code/core';
import { createMockConfig } from '../../../test-utils/mockConfig.js';
import { getContextUsageV2 } from './contextHandlers.js';
import type { ThreadSessionInternals } from '../contract/handlerContract.js';
import type { ThreadCallContext } from '../contract/hostContext.js';

const report: ContextUsageReport = {
  model: 'test',
  window: { sizeTokens: 1000, usedTokens: 100, usedPercentage: 10,
    remainingTokens: 900, remainingPercentage: 90, freeTokens: 800,
    freePercentage: 80 },
  autoCompact: { thresholdTokens: 900, thresholdPercentage: 90,
    bufferTokens: 100, bufferPercentage: 10 },
  categories: [{ id: 'system_prompt', kind: 'used', displayName: 'System prompt', tokens: 100, percentage: 10 }],
};

function fixture() {
  const service = new ContextUsageService();
  const runner = {
    getMessages: vi.fn(() => []),
    getToolRegistry: vi.fn(),
    resolveMainModelSystemPrompt: vi.fn(async () => [{ type: 'text', text: 'system' }]),
  };
  const config = createMockConfig({
    getCacheSafeQuerySnapshot: () => null,
    getContextUsageService: vi.fn(() => service),
  });
  const session = {
    requireConfig: vi.fn(() => config),
    ensureQueryRunner: vi.fn(async () => runner),
  };
  const abortController = new AbortController();
  return {
    service,
    config,
    runner,
    session,
    call: { signal: abortController.signal } as ThreadCallContext,
  };
}

afterEach(async () => {
  await stopConfigService();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('getContextUsageV2', () => {
  it('rejects disabled queries before creating a runner or building a prompt', async () => {
    vi.stubEnv(CONTEXT_USAGE_V2_ENV, '0');
    const f = fixture();
    await expect(getContextUsageV2(f.session as unknown as ThreadSessionInternals, f.call))
      .rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(f.session.ensureQueryRunner).not.toHaveBeenCalled();
    expect(f.session.requireConfig).not.toHaveBeenCalled();
  });

  it('prepares a cold runner and supplies live getters without querying the model', async () => {
    vi.stubEnv(CONTEXT_USAGE_V2_ENV, '1');
    const collect = vi.spyOn(ContextUsageService.prototype, 'collect').mockResolvedValue(report);
    const f = fixture();
    const result = await getContextUsageV2(f.session as unknown as ThreadSessionInternals, f.call);
    expect(result).toMatchObject({ version: 2, categories: report.categories });
    expect(f.config.getContextUsageService).toHaveBeenCalledOnce();
    const params = collect.mock.calls[0][0];
    expect(params.signal).toBe(f.call.signal);
    expect(params.getMessages()).toEqual([]);
    await params.ensureSystemPrompt?.();
    expect(f.runner.resolveMainModelSystemPrompt).toHaveBeenCalledOnce();
  });

  it('uses the summary path and does not expose categories', async () => {
    vi.stubEnv(CONTEXT_USAGE_V2_ENV, '1');
    const { model, window, autoCompact } = report;
    vi.spyOn(ContextUsageService.prototype, 'collectSummary').mockResolvedValue({ model, window, autoCompact });
    const full = vi.spyOn(ContextUsageService.prototype, 'collect');
    const f = fixture();
    const result = await getContextUsageV2(f.session as unknown as ThreadSessionInternals, f.call, 'summary');
    expect(result).toEqual({ version: 2, model, contextWindow: window, autoCompact });
    expect(full).not.toHaveBeenCalled();
  });

  it('propagates computation failures instead of disguising them as unsupported', async () => {
    vi.stubEnv(CONTEXT_USAGE_V2_ENV, '1');
    vi.spyOn(ContextUsageService.prototype, 'collect').mockRejectedValue(new Error('failed to collect'));
    const f = fixture();
    await expect(getContextUsageV2(f.session as unknown as ThreadSessionInternals, f.call))
      .rejects.toThrow('failed to collect');
  });

  it('awaits QCS readiness and honors remote enable/disable when env is unset', async () => {
    vi.stubEnv(CONTEXT_USAGE_V2_ENV, undefined);
    let remoteValue: unknown;
    const ensureReady = vi.fn(async () => {
      if (remoteValue === undefined) remoteValue = { enabled: true };
      return { status: 'ready' as const, source: 'remote' as const, revision: 'qcs:1' };
    });
    const source: ConfigService = {
      getValue: <T,>(key: string) =>
        (key === CONTEXT_USAGE_V2_GATE ? remoteValue : undefined) as T | undefined,
      onValueChange: () => () => {},
      onError: () => () => {},
      start: async () => {},
      stop: async () => {},
      ensureReady,
    };
    installConfigService(source);
    vi.spyOn(ContextUsageService.prototype, 'collect').mockResolvedValue(report);

    const f = fixture();
    const result = await getContextUsageV2(f.session as unknown as ThreadSessionInternals, f.call);
    expect(ensureReady).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ version: 2, categories: report.categories });

    remoteValue = { enabled: false };
    const f2 = fixture();
    await expect(getContextUsageV2(f2.session as unknown as ThreadSessionInternals, f2.call))
      .rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(f2.session.ensureQueryRunner).not.toHaveBeenCalled();
  });
});
