/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  HookEventName,
  HookType,
  SessionStartSource,
  type HookConfig,
} from '../hooks/types.js';
import { FirstTurnYieldGate } from '../utils/first-turn-yield-gate.js';
import {
  armFirstTurnYield,
  canDeferSessionStartHooks,
  finishFirstTurnYield,
  firstTurnGitWaitOptions,
  isAsyncCommandHook,
  runOrDeferSessionStartHooks,
} from './session-start-hook-fast-path.js';

interface HookEntry {
  eventName: HookEventName;
  enabled: boolean;
  matcher?: string;
  config: HookConfig;
  isSourceTrusted?: () => boolean;
}

function makeConfig(opts: {
  defer?: boolean;
  disableAll?: boolean;
  managed?: boolean;
  sessionScoped?: boolean;
  hooks?: HookEntry[];
  gate?: FirstTurnYieldGate;
  shutdown?: boolean;
  flush?: () => Promise<void>;
  hasDeferredInitialWrite?: boolean;
}): Config {
  return {
    getSessionId: () => 'sess-1',
    isDeferMcpDiscoveryEnabled: () => opts.defer ?? true,
    getDisableAllHooks: () => opts.disableAll ?? false,
    isShutdownRequested: () => opts.shutdown ?? false,
    getFirstTurnYieldGate: () => opts.gate,
    getChatRecordingService: () =>
      opts.flush
        ? {
            hasDeferredInitialWrite: () => opts.hasDeferredInitialWrite ?? true,
            flush: opts.flush,
          }
        : undefined,
    getHookSystem: () => ({
      isManaged: () => opts.managed ?? false,
      getAllHooks: () => opts.hooks ?? [],
      getSessionHooksManager: () => ({
        hasHooksForEvent: () => opts.sessionScoped ?? false,
      }),
    }),
  } as unknown as Config;
}

describe('session-start-hook-fast-path', () => {
  const gates: FirstTurnYieldGate[] = [];
  afterEach(() => {
    for (const g of gates.splice(0)) g.dispose();
  });

  it('identifies async command hooks accurately', () => {
    expect(
      isAsyncCommandHook({
        type: HookType.Command,
        command: 'echo 1',
        async: true,
      }),
    ).toBe(true);
    expect(
      isAsyncCommandHook({ type: HookType.Command, command: 'echo 1' }),
    ).toBe(false);
    expect(
      isAsyncCommandHook({
        type: HookType.Http,
        url: 'https://example.invalid',
      }),
    ).toBe(false);
  });

  it('defers SessionStart hooks only when deferMcpDiscovery is on and all matching hooks are async command hooks', () => {
    const asyncStartup: HookEntry = {
      eventName: HookEventName.SessionStart,
      enabled: true,
      matcher: 'startup',
      config: { type: HookType.Command, command: 'echo hi', async: true },
    };
    const syncOtherMatcher: HookEntry = {
      eventName: HookEventName.SessionStart,
      enabled: true,
      matcher: 'resume',
      config: { type: HookType.Command, command: 'echo resume' },
    };
    const syncDisabled: HookEntry = {
      eventName: HookEventName.SessionStart,
      enabled: false,
      config: { type: HookType.Command, command: 'echo off' },
    };
    const syncMatching: HookEntry = {
      eventName: HookEventName.SessionStart,
      enabled: true,
      config: { type: HookType.Command, command: 'echo ctx' },
    };

    expect([
      canDeferSessionStartHooks(
        makeConfig({ hooks: [asyncStartup, syncOtherMatcher, syncDisabled] }),
        SessionStartSource.Startup,
      ),
      canDeferSessionStartHooks(
        makeConfig({ hooks: [asyncStartup] }),
        SessionStartSource.Resume,
      ),
      canDeferSessionStartHooks(
        makeConfig({ defer: false, hooks: [asyncStartup] }),
        SessionStartSource.Startup,
      ),
      canDeferSessionStartHooks(
        makeConfig({ hooks: [asyncStartup, syncMatching] }),
        SessionStartSource.Startup,
      ),
      canDeferSessionStartHooks(
        makeConfig({ managed: true, hooks: [asyncStartup] }),
        SessionStartSource.Startup,
      ),
      canDeferSessionStartHooks(
        makeConfig({ sessionScoped: true, hooks: [asyncStartup] }),
        SessionStartSource.Startup,
      ),
    ]).toEqual([true, false, false, false, false, false]);
  });

  it('schedules eligible hooks behind FirstTurnYieldGate and awaits sync hooks immediately', async () => {
    vi.useFakeTimers();
    try {
      const gate = new FirstTurnYieldGate();
      gates.push(gate);
      gate.arm();
      const detached = vi.fn(async () => 'ignored');
      const sync = vi.fn(async () => 'ctx');

      const res = await runOrDeferSessionStartHooks(
        makeConfig({ gate, hooks: [] }),
        SessionStartSource.Startup,
        detached,
        sync,
      );
      expect(res).toBeUndefined();
      expect(sync).not.toHaveBeenCalled();
      expect(detached).not.toHaveBeenCalled();

      gate.release();
      await vi.advanceTimersByTimeAsync(20);
      expect(detached).toHaveBeenCalledOnce();

      // When ineligible, runs sync path directly.
      const syncRes = await runOrDeferSessionStartHooks(
        makeConfig({ defer: false, gate, hooks: [] }),
        SessionStartSource.Startup,
        detached,
        sync,
      );
      expect(syncRes).toBe('ctx');
      expect(sync).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('arms yield gate, bounds turn-1 git wait, and flushes deferred recording on finish', async () => {
    const gate = new FirstTurnYieldGate();
    gates.push(gate);
    const flush = vi.fn(async () => {});
    const cfg = makeConfig({ gate, flush });

    expect(firstTurnGitWaitOptions(cfg, 1)).toEqual({ maxWaitMs: 0 });
    expect(firstTurnGitWaitOptions(cfg, 2)).toBeUndefined();
    expect(
      firstTurnGitWaitOptions(makeConfig({ defer: false }), 1),
    ).toBeUndefined();

    armFirstTurnYield(cfg, true);
    expect(gate.getState()).toBe('idle');
    armFirstTurnYield(cfg, false);
    expect(gate.getState()).toBe('armed');

    await finishFirstTurnYield(cfg, false);
    expect(gate.getState()).toBe('released');
    expect(flush).toHaveBeenCalledOnce();
  });
});
