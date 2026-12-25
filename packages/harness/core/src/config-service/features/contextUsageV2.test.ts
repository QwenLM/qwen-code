/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  CONTEXT_USAGE_V2_ENV,
  CONTEXT_USAGE_V2_GATE,
  isContextUsageV2Enabled,
  registerContextUsageV2Feature,
  resolveContextUsageV2Enabled,
} from './contextUsageV2.js';

const mocks = vi.hoisted(() => ({
  ensureReady: vi.fn(),
  getConfigService: vi.fn(),
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../index.js', () => ({
  ensureConfigReadyForRequest: mocks.ensureReady,
  getConfigService: mocks.getConfigService,
  getConfigValue: mocks.getConfigValue,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));
vi.mock('../../utils/runLogger.js', () => ({
  runLogger: { log: mocks.log, warn: mocks.warn },
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv(CONTEXT_USAGE_V2_ENV, undefined);
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  [undefined, undefined, false],
  [undefined, true, true],
  [undefined, false, false],
  [undefined, 'true', true],
  [undefined, '1', true],
  [undefined, 'false', false],
  [undefined, '0', false],
  [undefined, { enabled: true }, true],
  [undefined, { enabled: false }, false],
  [undefined, '{"enabled":true}', true],
  [undefined, '{"enabled":false}', false],
  [undefined, { enabled: 'true' }, false],
  [undefined, 'invalid', false],
  [undefined, null, false],
  ['1', { enabled: false }, true],
  ['1', false, true],
  ['0', { enabled: true }, false],
  ['0', true, false],
  ['false', { enabled: true }, false],
  ['invalid', { enabled: true }, true],
  ['invalid', true, true],
  ['invalid', undefined, false],
])('resolves env=%s and remote=%j to %s', (env, remote, expected) => {
  vi.stubEnv(CONTEXT_USAGE_V2_ENV, env);
  mocks.getConfigValue.mockReturnValue(remote);
  expect(isContextUsageV2Enabled()).toBe(expected);
});

it('reads refreshed remote values rather than caching enablement', () => {
  mocks.getConfigValue.mockReturnValueOnce({ enabled: true });
  expect(isContextUsageV2Enabled()).toBe(true);
  mocks.getConfigValue.mockReturnValueOnce({ enabled: false });
  expect(isContextUsageV2Enabled()).toBe(false);
  expect(mocks.getConfigValue).toHaveBeenLastCalledWith(CONTEXT_USAGE_V2_GATE);
});

it('awaits initial QCS readiness when installed and no env override is set', async () => {
  const signal = new AbortController().signal;
  mocks.getConfigService.mockReturnValue({});
  mocks.ensureReady.mockImplementation(async () => {
    mocks.getConfigValue.mockReturnValue({ enabled: true });
  });

  expect(await resolveContextUsageV2Enabled(signal)).toBe(true);
  expect(mocks.ensureReady).toHaveBeenCalledExactlyOnceWith({ signal });
});

it('skips waiting for QCS when an env override is set or no ConfigService is installed', async () => {
  mocks.getConfigService.mockReturnValue({});
  vi.stubEnv(CONTEXT_USAGE_V2_ENV, '1');
  expect(await resolveContextUsageV2Enabled()).toBe(true);
  expect(mocks.ensureReady).not.toHaveBeenCalled();

  vi.stubEnv(CONTEXT_USAGE_V2_ENV, undefined);
  mocks.getConfigService.mockReturnValue(undefined);
  mocks.getConfigValue.mockReturnValue(undefined);
  expect(await resolveContextUsageV2Enabled()).toBe(false);
  expect(mocks.ensureReady).not.toHaveBeenCalled();
});

it('propagates abort errors and falls back to cached QCS value on non-abort failures', async () => {
  mocks.getConfigService.mockReturnValue({});
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  mocks.ensureReady.mockRejectedValueOnce(new Error('aborted'));
  await expect(resolveContextUsageV2Enabled(controller.signal)).rejects.toThrow(
    'cancelled',
  );

  mocks.ensureReady.mockRejectedValueOnce(new Error('network down'));
  mocks.getConfigValue.mockReturnValueOnce({ enabled: true });
  expect(await resolveContextUsageV2Enabled()).toBe(true);
  expect(mocks.warn).toHaveBeenCalledWith(
    '[config-service] context_usage_v2 configuration unavailable',
    expect.any(Error),
  );
});

it('subscribes to QCS updates and logs valid or invalid gate values', () => {
  let listener: ((value: unknown) => void) | undefined;
  mocks.subscribeConfigValue.mockImplementation((_key, cb) => {
    listener = cb;
    return () => {};
  });

  registerContextUsageV2Feature();
  expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
    CONTEXT_USAGE_V2_GATE,
    expect.any(Function),
  );

  listener?.(undefined);
  expect(mocks.log).not.toHaveBeenCalled();
  expect(mocks.warn).not.toHaveBeenCalled();

  listener?.({ enabled: true });
  expect(mocks.log).toHaveBeenLastCalledWith(
    '[config-service] context_usage_v2 feature gate value received',
    { enabled: true },
  );

  listener?.(false);
  expect(mocks.log).toHaveBeenLastCalledWith(
    '[config-service] context_usage_v2 feature gate value received',
    { enabled: false },
  );

  listener?.({ enabled: 'bad' });
  expect(mocks.warn).toHaveBeenCalledWith(
    '[config-service] Ignoring invalid context_usage_v2 feature gate value',
  );
});
