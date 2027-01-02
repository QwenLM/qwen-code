/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

// node:fs is an externalised builtin, so a plain vi.spyOn cannot intercept the
// named bindings session-scanner.ts imports. Mock the module and delegate to the
// real implementation so the probe count is observable.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});

const { resolveSessionScanner, resetSessionScannerCacheForTesting } =
  await import('./session-scanner.js');

const existsSyncMock = vi.mocked(existsSync);
const hasLocalScanner = resolveSessionScanner() !== undefined;

afterEach(() => {
  existsSyncMock.mockClear();
  resetSessionScannerCacheForTesting();
});

describe('session-scanner helper resolution memoisation', () => {
  it.skipIf(!hasLocalScanner)(
    'resolves the vendored helper once and skips the existence probe on later calls',
    () => {
      const helperPath = resolveSessionScanner();
      expect(helperPath).toBeDefined();

      // Cold cycle: the resolution cache is empty, so the candidate is probed
      // both while memoising and while validating it for this call.
      resetSessionScannerCacheForTesting();
      existsSyncMock.mockClear();
      expect(resolveSessionScanner()).toBe(helperPath);
      const cold = existsSyncMock.mock.calls.length;

      // Warm cycle: the memoised path is reused, so strictly fewer probes run.
      existsSyncMock.mockClear();
      expect(resolveSessionScanner()).toBe(helperPath);
      const warm = existsSyncMock.mock.calls.length;

      expect(cold).toBeGreaterThan(0);
      expect(warm).toBeLessThan(cold);
    },
  );

  it.skipIf(!hasLocalScanner)(
    'keeps honouring the disable flag on every call despite the memoised path',
    () => {
      const helperPath = resolveSessionScanner();
      expect(helperPath).toBeDefined();
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      try {
        expect(resolveSessionScanner()).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
      expect(resolveSessionScanner()).toBe(helperPath);
    },
  );
});
