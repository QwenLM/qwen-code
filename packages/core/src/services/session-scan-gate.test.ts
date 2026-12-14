/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  admitSessionScan,
  clearSessionScanGateForBinary,
  resetSessionScanGateForTesting,
} from './session-scan-gate.js';

const BIN = '/opt/native/qwen-session-scan';
const DIR = '/work/chats';

function admit(binary = BIN, subcommand = 'scan-catalog', targetDir = DIR) {
  return admitSessionScan(binary, subcommand, targetDir);
}

/** Drives `count` consecutive transient failures on one key. */
function failTransient(count: number, key = DIR): void {
  for (let i = 0; i < count; i++) {
    const attempt = admit(BIN, 'scan-catalog', key);
    expect(attempt).toBeDefined();
    attempt!.settle('transient');
  }
}

describe('session-scan gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T10:00:00.000Z'));
    resetSessionScanGateForTesting();
  });

  afterEach(() => {
    resetSessionScanGateForTesting();
    vi.useRealTimers();
  });

  it('lets a healthy scan run in the foreground and keeps no state', () => {
    const first = admit();
    expect(first).toBeDefined();
    expect(first!.background).toBe(false);
    first!.settle('healthy');

    const second = admit();
    expect(second).toBeDefined();
    expect(second!.background).toBe(false);
  });

  it('does not arm a cooldown on the first transient failure', () => {
    failTransient(1);
    const next = admit();
    expect(next).toBeDefined();
    expect(next!.background).toBe(false);
  });

  it('resets a single unarmed failure after a healthy foreground scan', () => {
    failTransient(1);
    const healthy = admit();
    expect(healthy).toBeDefined();
    expect(healthy!.background).toBe(false);
    healthy!.settle('healthy');

    // A later transient failure starts a fresh streak (count 1) and must not arm cooldown.
    failTransient(1);
    const next = admit();
    expect(next).toBeDefined();
    expect(next!.background).toBe(false);
  });

  it('arms a 60s cooldown on the second transient failure and short-circuits inside it', () => {
    failTransient(2);
    vi.advanceTimersByTime(59_999);
    expect(admit()).toBeUndefined();
    vi.advanceTimersByTime(1);
    const probe = admit();
    expect(probe).toBeDefined();
    expect(probe!.background).toBe(true);
  });

  it('grows the cooldown 60s -> 120s -> 240s -> 480s and then holds at the 15-minute ceiling', () => {
    // Each rung is measured on both sides of its boundary millisecond, then the
    // probe fails again so the next rung is armed.
    const expectedWindows = [
      60_000, 120_000, 240_000, 480_000, 900_000, 900_000,
    ];
    failTransient(2);
    for (const [index, window] of expectedWindows.entries()) {
      vi.advanceTimersByTime(window - 1);
      expect(admit()).toBeUndefined();
      vi.advanceTimersByTime(1);
      const probe = admit();
      expect(probe).toBeDefined();
      expect(probe!.background).toBe(true);
      if (index < expectedWindows.length - 1) probe!.settle('transient');
    }
  });

  it('admits only one recovery probe per key while it is in flight', () => {
    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const probe = admit();
    expect(probe!.background).toBe(true);
    expect(admit()).toBeUndefined();
    expect(admit()).toBeUndefined();
  });

  it('clears the cooldown after a healthy probe so the next scan is foreground', () => {
    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const probe = admit();
    probe!.settle('healthy');

    const next = admit();
    expect(next).toBeDefined();
    expect(next!.background).toBe(false);
  });

  it('re-arms and climbs the ladder when a probe ends in an unclassified exit', () => {
    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const probe = admit();
    probe!.settle('unclassified');
    expect(admit()).toBeUndefined();

    // Repeated unknown exits must not retry forever at the first rung.
    vi.advanceTimersByTime(119_999);
    expect(admit()).toBeUndefined();
    vi.advanceTimersByTime(1);
    const next = admit();
    expect(next!.background).toBe(true);
    next!.settle('unclassified');
    vi.advanceTimersByTime(239_999);
    expect(admit()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(admit()).toBeDefined();
  });

  it('ignores an unclassified exit on an ordinary foreground scan', () => {
    const attempt = admit();
    attempt!.settle('unclassified');
    const next = admit();
    expect(next).toBeDefined();
    expect(next!.background).toBe(false);
  });

  it('releases the probe slot without recording a result', () => {
    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const probe = admit();
    probe!.release();

    // Slot is free, so a fresh probe may start; the ladder did not advance.
    const next = admit();
    expect(next!.background).toBe(true);
    next!.settle('transient');
    vi.advanceTimersByTime(119_999);
    expect(admit()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(admit()).toBeDefined();
  });

  it('does not let a stale pre-probe failure clobber a live probe', () => {
    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const stale = admit();
    expect(stale!.background).toBe(true);

    // A newer probe cannot start while the slot is held; simulate the stale
    // completion arriving after the slot moved on by releasing first.
    stale!.release();
    const live = admit();
    expect(live!.background).toBe(true);
    stale!.settle('transient');

    // The live probe still owns the slot.
    expect(admit()).toBeUndefined();
    live!.settle('healthy');
    expect(admit()).toBeDefined();
  });

  it('does not let a stale unclassified completion clobber a newer probe', () => {
    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const stale = admit();
    stale!.release();
    const live = admit();
    expect(live!.background).toBe(true);

    stale!.settle('unclassified');

    // The live probe still owns the slot and can still clear the cooldown.
    expect(admit()).toBeUndefined();
    live!.settle('healthy');
    expect(admit()).toBeDefined();
  });

  it('caps a concurrent foreground transient burst at rung 1 (60s) and ignores stale post-expiry foreground failures', () => {
    // 6 concurrent foreground attempts all admitted at epoch 0.
    const burst = Array.from({ length: 6 }, () => admit());
    for (const a of burst) {
      expect(a).toBeDefined();
      expect(a!.background).toBe(false);
    }
    // First 5 fail together: #1+#2 arm 60s (epoch 1); #3..#5 must NOT push to 120s..900s.
    for (let i = 0; i < 5; i++) {
      burst[i]!.settle('transient');
    }
    vi.advanceTimersByTime(59_999);
    expect(admit()).toBeUndefined();
    vi.advanceTimersByTime(1);

    // #6 is a stale foreground call arriving after the 60s window expired (no probe yet):
    // it must NOT re-arm to 120s without a recovery probe.
    burst[5]!.settle('transient');
    const probe = admit();
    expect(probe).toBeDefined();
    expect(probe!.background).toBe(true);
  });

  it('ignores stale pre-cooldown foreground completions after recovery or binary clear without affecting sibling keys', () => {
    // A) Pre-cooldown foreground calls finishing AFTER a healthy recovery probe
    // must not resurrect cooldown or erase a fresh post-recovery failure.
    const stale1 = admit();
    const stale2 = admit();
    const staleHealthy = admit();
    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const probe = admit();
    expect(probe!.background).toBe(true);
    probe!.settle('healthy');

    // Stale pre-cooldown transient failures arriving after recovery are ignored.
    stale1!.settle('transient');
    stale2!.settle('transient');
    const fresh1 = admit();
    expect(fresh1).toBeDefined();
    expect(fresh1!.background).toBe(false);

    // One fresh failure followed by a stale pre-cooldown healthy completion must
    // preserve the fresh failure so a second fresh failure still arms cooldown.
    fresh1!.settle('transient');
    staleHealthy!.settle('healthy');
    const fresh2 = admit();
    fresh2!.settle('transient');
    expect(admit()).toBeUndefined();

    // B) Foreground calls admitted before clearSessionScanGateForBinary cannot
    // resurrect entries after clear, while sibling subcommands stay unaffected.
    resetSessionScanGateForTesting();
    const preClearSearch1 = admit(BIN, 'search-sessions', DIR);
    const preClearSearch2 = admit(BIN, 'search-sessions', DIR);
    const catalog1 = admit(BIN, 'scan-catalog', DIR);
    const catalog2 = admit(BIN, 'scan-catalog', DIR);

    clearSessionScanGateForBinary(BIN, 'search-sessions');
    preClearSearch1!.settle('transient');
    preClearSearch2!.settle('transient');
    expect(admit(BIN, 'search-sessions', DIR)).toBeDefined();

    // Clearing search-sessions did not invalidate in-flight scan-catalog attempts.
    catalog1!.settle('transient');
    catalog2!.settle('transient');
    expect(admit(BIN, 'scan-catalog', DIR)).toBeUndefined();
  });

  it('keeps active keys isolated when keyGenerations evicts at 256 entries and prevents empty targetDir collision', () => {
    // A) Empty targetDir must not collide with the subcommand prefix namespace.
    const real1 = admit(BIN, 'scan-catalog', '/work/real');
    const real2 = admit(BIN, 'scan-catalog', '/work/real');
    const empty1 = admit(BIN, 'scan-catalog', '');
    const empty2 = admit(BIN, 'scan-catalog', '');
    empty1!.settle('transient');
    empty2!.settle('transient');
    expect(admit(BIN, 'scan-catalog', '')).toBeUndefined();
    // In-flight foreground calls for /work/real must still settle and arm cooldown.
    real1!.settle('transient');
    real2!.settle('transient');
    expect(admit(BIN, 'scan-catalog', '/work/real')).toBeUndefined();

    // B) Once keyGenerations reaches its 256-entry cap, evicting an old entry
    // for an unrelated key must NOT invalidate active keys' in-flight foreground
    // attempts (neither transient arming nor healthy single-failure clearing).
    resetSessionScanGateForTesting();
    const staleBefore256 = admit(BIN, 'scan-catalog', '/work/evicted-stale');
    failTransient(2, '/work/evicted-stale');
    vi.advanceTimersByTime(60_000);
    admit(BIN, 'scan-catalog', '/work/evicted-stale')!.settle('healthy');

    for (let i = 0; i < 256; i++) {
      failTransient(2, `/work/fill-${i}`);
    }
    // Stale pre-cooldown attempt whose own key was evicted from keyGenerations
    // must STILL be rejected via evictedGenerationFloor.
    staleBefore256!.settle('transient');
    const afterStale = admit(BIN, 'scan-catalog', '/work/evicted-stale');
    afterStale!.settle('transient');
    expect(admit(BIN, 'scan-catalog', '/work/evicted-stale')).toBeDefined();

    // Unrelated active key: in-flight foreground transient failures still arm
    // even if another key triggers a keyGenerations eviction mid-flight.
    const otherBin = '/opt/other/bin';
    const act1 = admit(otherBin, 'search-sessions', '/work/active');
    const act2 = admit(otherBin, 'search-sessions', '/work/active');
    failTransient(2, '/work/trigger-eviction-1');
    act1!.settle('transient');
    act2!.settle('transient');
    expect(admit(otherBin, 'search-sessions', '/work/active')).toBeUndefined();

    // Unrelated active key: in-flight foreground healthy completion still clears
    // a single failure even if another key triggers a keyGenerations eviction.
    const hKey = '/work/healthy-active';
    failTransient(1, hKey);
    const inFlightHealthy = admit(BIN, 'scan-catalog', hKey);
    failTransient(2, '/work/trigger-eviction-2');
    inFlightHealthy!.settle('healthy');
    failTransient(1, hKey);
    expect(admit(BIN, 'scan-catalog', hKey)).toBeDefined();
  });

  it('prevents released or cleared probes from resurrecting cooldown entries', () => {
    // A) Released probe cannot resurrect cooldown after replacement probe clears it.
    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const released = admit();
    released!.release();
    const live = admit();
    live!.settle('healthy');
    released!.settle('unclassified');
    const afterReleaseUnclassified = admit();
    expect(afterReleaseUnclassified).toBeDefined();
    expect(afterReleaseUnclassified!.background).toBe(false);

    // B) Released probe cannot arm/climb even when no replacement probe ran.
    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const releasedTransient = admit();
    releasedTransient!.release();
    releasedTransient!.settle('transient');
    const replacement = admit();
    expect(replacement).toBeDefined();
    expect(replacement!.background).toBe(true);
    replacement!.settle('healthy');

    // C) Released foreground attempt (probeToken === undefined) cannot later
    // settle and advance failure count.
    const fg1 = admit();
    fg1!.release();
    fg1!.settle('transient');
    const fg2 = admit();
    fg2!.settle('transient');
    expect(admit()).toBeDefined();
    resetSessionScanGateForTesting();

    // D) Probe whose key was cleared by clearSessionScanGateForBinary (without
    // release()) cannot resurrect an orphan entry on transient or unclassified settle.
    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const clearedUnclassified = admit();
    clearSessionScanGateForBinary(BIN);
    clearedUnclassified!.settle('unclassified');
    const freshAfterUnclassified = admit();
    expect(freshAfterUnclassified).toBeDefined();
    expect(freshAfterUnclassified!.background).toBe(false);

    failTransient(2);
    vi.advanceTimersByTime(60_000);
    const clearedTransient = admit();
    clearSessionScanGateForBinary(BIN);
    clearedTransient!.settle('transient');
    // Verify no 1-failure orphan entry was inserted: one transient settle must
    // still stay un-armed (count 1, not 2).
    const afterCleared = admit();
    expect(afterCleared).toBeDefined();
    afterCleared!.settle('transient');
    expect(admit()).toBeDefined();
  });

  it('keeps keys separate per subcommand and per target directory', () => {
    failTransient(2);
    expect(admit()).toBeUndefined();
    expect(admit(BIN, 'search-sessions', DIR)).toBeDefined();
    expect(admit(BIN, 'scan-catalog', '/work/other')).toBeDefined();
  });

  it('drops only the retired binary keys, including a literal path prefix sibling', () => {
    const sibling = `${BIN}-extra`;
    failTransient(2);
    const sib = admitSessionScan(sibling, 'scan-catalog', DIR);
    sib!.settle('transient');
    const sib2 = admitSessionScan(sibling, 'scan-catalog', DIR);
    sib2!.settle('transient');
    expect(admit()).toBeUndefined();
    expect(admitSessionScan(sibling, 'scan-catalog', DIR)).toBeUndefined();

    clearSessionScanGateForBinary(BIN);

    expect(admit()).toBeDefined();
    expect(admitSessionScan(sibling, 'scan-catalog', DIR)).toBeUndefined();
  });

  it('clears only the matching subcommand when subcommand is specified and ignores duplicate settle calls', () => {
    failTransient(2);
    const s1 = admit(BIN, 'search-sessions', DIR);
    s1!.settle('transient');
    // Second settle on the same attempt is a no-op (cannot arm on a single call).
    s1!.settle('transient');
    const s2 = admit(BIN, 'search-sessions', DIR);
    expect(s2).toBeDefined();
    s2!.settle('transient');
    expect(admit()).toBeUndefined();
    expect(admit(BIN, 'search-sessions', DIR)).toBeUndefined();

    clearSessionScanGateForBinary(BIN, 'search-sessions');

    expect(admit(BIN, 'search-sessions', DIR)).toBeDefined();
    expect(admit()).toBeUndefined();
  });

  it('stays bounded at 256 keys by evicting the oldest armed entry', () => {
    for (let i = 0; i < 257; i++) {
      failTransient(2, `/work/chats-${i}`);
    }
    // The oldest key was evicted, so it starts from a clean foreground attempt.
    const evicted = admit(BIN, 'scan-catalog', '/work/chats-0');
    expect(evicted).toBeDefined();
    expect(evicted!.background).toBe(false);
    // A recent key is still cooling down.
    expect(admit(BIN, 'scan-catalog', '/work/chats-256')).toBeUndefined();
  });

  it('enforces the 256-entry hard cap even when every slot is held by an in-flight probe', () => {
    const probes: Array<ReturnType<typeof admit>> = [];
    for (let i = 0; i < 256; i++) {
      failTransient(2, `/work/probe-${i}`);
    }
    vi.advanceTimersByTime(60_000);
    for (let i = 0; i < 256; i++) {
      const p = admit(BIN, 'scan-catalog', `/work/probe-${i}`);
      expect(p).toBeDefined();
      expect(p!.background).toBe(true);
      probes.push(p);
    }
    // All 256 slots are probe-owned.
    expect(admit(BIN, 'scan-catalog', '/work/probe-0')).toBeUndefined();

    // Inserting a 257th key must evict the oldest probe-owned entry (probe-0).
    failTransient(2, '/work/overflow-256');
    expect(admit(BIN, 'scan-catalog', '/work/overflow-256')).toBeUndefined();

    // probe-0 was evicted, so a fresh foreground attempt is admitted.
    const afterEvict = admit(BIN, 'scan-catalog', '/work/probe-0');
    expect(afterEvict).toBeDefined();
    expect(afterEvict!.background).toBe(false);
    // probe-1 still holds its live probe slot.
    expect(admit(BIN, 'scan-catalog', '/work/probe-1')).toBeUndefined();

    // The evicted probe's stale settle calls must safely no-op without
    // resurrecting a cooldown on probe-0.
    probes[0]!.settle('transient');
    probes[0]!.settle('unclassified');
    const stillForeground = admit(BIN, 'scan-catalog', '/work/probe-0');
    expect(stillForeground).toBeDefined();
    expect(stillForeground!.background).toBe(false);
  });

  it('keeps empty-output SIGKILL at the 60s base cooldown without advancing or erasing exponential ladder credit', () => {
    // Climb to rung 4 (480s, consecutiveFailures === 5):
    // 2 foreground failures -> 60s; 3 probe failures -> 120s -> 240s -> 480s.
    failTransient(2);
    for (const windowMs of [60_000, 120_000, 240_000]) {
      vi.advanceTimersByTime(windowMs);
      const p = admit();
      expect(p!.background).toBe(true);
      p!.settle('transient');
    }
    vi.advanceTimersByTime(479_999);
    expect(admit()).toBeUndefined();
    vi.advanceTimersByTime(1);

    // A probe ending in empty-output SIGKILL must arm only the 60s base
    // cooldown (inside the 5-minute retirement window), not 900s.
    const sigkillProbe = admit();
    expect(sigkillProbe!.background).toBe(true);
    sigkillProbe!.settle('sigkill-empty', 'SIGKILL');

    vi.advanceTimersByTime(59_999);
    expect(admit()).toBeUndefined();
    vi.advanceTimersByTime(1);

    // If the next probe fails with an ordinary transient error instead of
    // retiring, prior ladder credit (5) is preserved and advances to rung 5 (900s).
    const nextProbe = admit();
    expect(nextProbe!.background).toBe(true);
    nextProbe!.settle('transient', 'SIGTERM');

    vi.advanceTimersByTime(899_999);
    expect(admit()).toBeUndefined();
    vi.advanceTimersByTime(1);
    const afterCeiling = admit();
    expect(afterCeiling).toBeDefined();
    expect(afterCeiling!.background).toBe(true);
    afterCeiling!.settle('healthy');

    // Foreground cold-key semantics: 1st sigkill-empty stays unarmed (so an
    // immediate 2nd kill retires promptly); 2nd arms 60s; cleared probe no-ops.
    const fg1 = admit();
    expect(fg1!.background).toBe(false);
    fg1!.settle('sigkill-empty', 'SIGKILL');
    const fg2 = admit();
    expect(fg2).toBeDefined();
    expect(fg2!.background).toBe(false);
    fg2!.settle('sigkill-empty', 'SIGKILL');
    vi.advanceTimersByTime(59_999);
    expect(admit()).toBeUndefined();
    vi.advanceTimersByTime(1);
    const clearedProbe = admit();
    expect(clearedProbe!.background).toBe(true);
    clearSessionScanGateForBinary(BIN);
    clearedProbe!.settle('sigkill-empty', 'SIGKILL');
    const freshAfterClear = admit();
    expect(freshAfterClear).toBeDefined();
    expect(freshAfterClear!.background).toBe(false);
  });
});
