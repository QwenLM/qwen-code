/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_WORK_HOLD_CATEGORIES } from '@qwen-code/acp-bridge/bridgeTypes';
import { SESSION_DEFER_MCP_UNTIL_DISPATCH_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { FirstTurnYieldGate } from '@qwen-code/qwen-code-core/utils/first-turn-yield-gate.js';
import { ActiveWorkReporter } from '../active-work-reporter.js';
import {
  createAcpHooksSettingsWatcherLifecycle,
  deferBehindFirstTurnGate,
  resolveSessionDeferMcpDiscovery,
} from './bootstrap-watchers.js';

describe('bootstrap-watchers PR-5 helpers & yield-gate probe pause', () => {
  const gates: FirstTurnYieldGate[] = [];
  afterEach(() => {
    for (const g of gates.splice(0)) g.dispose();
    vi.useRealTimers();
  });

  it('resolveSessionDeferMcpDiscovery respects explicit _meta override and falls back to standby default', () => {
    expect(resolveSessionDeferMcpDiscovery(undefined, false)).toBe(false);
    expect(resolveSessionDeferMcpDiscovery(undefined, true)).toBe(true);
    expect(
      resolveSessionDeferMcpDiscovery(
        { [SESSION_DEFER_MCP_UNTIL_DISPATCH_META_KEY]: true },
        false,
      ),
    ).toBe(true);
    expect(
      resolveSessionDeferMcpDiscovery(
        { [SESSION_DEFER_MCP_UNTIL_DISPATCH_META_KEY]: false },
        true,
      ),
    ).toBe(false);
    expect(
      resolveSessionDeferMcpDiscovery(
        { [SESSION_DEFER_MCP_UNTIL_DISPATCH_META_KEY]: 'invalid' },
        true,
      ),
    ).toBe(true);

    const lc = createAcpHooksSettingsWatcherLifecycle({
      config: {} as never,
      settings: {} as never,
      getAgent: () => undefined,
      debugLogger: { warn: () => {} },
      options: { deferMcpDiscovery: true },
    });
    expect(lc.isStandbyDeferMcpDiscovery()).toBe(true);
  });

  it('pauses ActiveWorkReporter interval heartbeats while FirstTurnYieldGate is armed', async () => {
    vi.useFakeTimers();
    const send = vi.fn(async () => {});
    const reporter = new ActiveWorkReporter(
      send,
      () => [],
      50,
      ACTIVE_WORK_HOLD_CATEGORIES,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1); // initial publish

    const gate = new FirstTurnYieldGate();
    gates.push(gate);
    gate.arm();

    await vi.advanceTimersByTimeAsync(150);
    expect(send).toHaveBeenCalledTimes(1); // skipped while armed!

    gate.release();
    await vi.advanceTimersByTimeAsync(50);
    expect(send).toHaveBeenCalledTimes(2); // resumes after release!
    reporter.dispose();

    const g2 = new FirstTurnYieldGate();
    gates.push(g2);
    g2.arm();
    const [fb, task] = [vi.fn(), vi.fn()];
    deferBehindFirstTurnGate(
      {
        isDeferMcpDiscoveryEnabled: () => true,
        getFirstTurnYieldGate: () => g2,
        isShutdownRequested: () => false,
      } as never,
      fb,
      task,
    );
    expect([fb.mock.calls.length, task.mock.calls.length]).toEqual([0, 0]);
    g2.release();
    await vi.advanceTimersByTimeAsync(20);
    expect([fb.mock.calls.length, task.mock.calls.length]).toEqual([0, 1]);
  });
});
