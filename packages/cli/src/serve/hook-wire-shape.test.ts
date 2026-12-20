/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ServeHookHealthStatus } from '@qwen-code/acp-bridge/status';
import {
  hookBoolean,
  hookEventName,
  hookFiniteNumber,
  hookShell,
  hookSource,
  sanitizeHookHealthForWire,
} from '@qwen-code/serve/support/runtime/hook-wire-shape.js';

describe('public hook wire-shape validators', () => {
  it('preserves finite numbers, real booleans and known event/source values', () => {
    expect(hookFiniteNumber(0)).toBe(0);
    expect(hookFiniteNumber(30)).toBe(30);
    expect(hookBoolean(false)).toBe(false);
    expect(hookBoolean(true)).toBe(true);
    expect(hookShell('bash')).toBe('bash');
    expect(hookShell('powershell')).toBe('powershell');
    expect(hookEventName('Notification')).toBe('Notification');
    expect(hookSource('user')).toBe('user');
    expect(hookSource('extensions')).toBe('extensions');

    expect(hookFiniteNumber(NaN)).toBeUndefined();
    expect(hookFiniteNumber({ value: 30 })).toBeUndefined();
    expect(hookBoolean('false')).toBeUndefined();
    expect(hookShell({ value: 'bash' })).toBeUndefined();
    expect(hookEventName({ event: 'Notification' })).toBe('unknown');
    expect(hookSource({ source: 'user' })).toBe('session');
  });

  it('keeps known health and the fixed legacy timeout explanation', () => {
    expect(
      sanitizeHookHealthForWire(
        { status: 'broken', code: 'missing_script', message: 'script missing' },
        true,
      ),
    ).toEqual({
      status: 'broken',
      code: 'missing_script',
      message: 'script missing',
    });
    expect(
      sanitizeHookHealthForWire(
        {
          status: 'warning',
          code: 'legacy_ms_timeout',
          message: 'Use seconds for timeout',
        },
        false,
      ),
    ).toEqual({
      status: 'warning',
      code: 'legacy_ms_timeout',
      message: 'Use seconds for timeout',
    });
  });

  it('rejects malformed health and unknown status or error codes', () => {
    const secret = 'nested-health-secret';
    const malformed = {
      status: 'ok',
      code: { token: secret },
      message: { token: secret },
    } as unknown as ServeHookHealthStatus;
    expect(sanitizeHookHealthForWire(malformed, true)).toEqual({
      status: 'ok',
    });
    expect(
      sanitizeHookHealthForWire(
        {
          status: 'ok',
          code: 'unknown-code',
          message: secret,
        } as unknown as ServeHookHealthStatus,
        true,
      ),
    ).toEqual({ status: 'ok' });
    expect(
      sanitizeHookHealthForWire(
        {
          status: secret,
          code: 'missing_script',
          message: secret,
        } as unknown as ServeHookHealthStatus,
        true,
      ),
    ).toBeUndefined();
  });
});
