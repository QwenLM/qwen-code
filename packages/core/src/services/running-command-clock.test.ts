/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { it, expect, vi, afterEach } from 'vitest';
import type { Config } from '../config/config.js';
import {
  sampleRunningCommands,
  trackForeground,
  backgroundClocks,
} from './running-command-clock.js';

function fixture() {
  const shell = {
    command: 'secret',
    description: 'secret',
    status: 'running',
    startTime: 3000,
  };
  const monitor = { status: 'running', startTime: 2500, lastEventTime: 4000 };
  const config = {
    getBackgroundShellRegistry: () => ({ getAll: () => [shell] }),
    getMonitorRegistry: () => ({ getAll: () => [monitor] }),
  } as unknown as Config;
  return { config, shell, monitor };
}
afterEach(() => {
  vi.useRealTimers();
});
it('separates foreground clocks by config, preserves unknown silence and retires settled commands', () => {
  vi.useFakeTimers();
  vi.setSystemTime(5000);
  const { config, shell, monitor } = fixture();
  const stop = trackForeground(config, { started: 1000 });
  expect(sampleRunningCommands(fixture().config)).toHaveLength(2);
  expect(sampleRunningCommands(config)).toEqual([
    { kind: 'foreground', runtimeMs: 4000, silentMs: 4000 },
    { kind: 'background', runtimeMs: 2000 },
    { kind: 'monitor', runtimeMs: 2500, silentMs: 1000 },
  ]);
  stop();
  monitor.status = 'completed';
  backgroundClocks.set(shell, { started: 4500 });
  expect(sampleRunningCommands(config)).toEqual([
    { kind: 'background', runtimeMs: 500, silentMs: 500 },
  ]);
  backgroundClocks.set(shell, { started: 1000, lastOutput: 4900 });
  expect(sampleRunningCommands(config)).toEqual([
    { kind: 'background', runtimeMs: 4000, silentMs: 100 },
  ]);
  shell.status = 'failed';
  expect(sampleRunningCommands(config)).toBeUndefined();
});
it('limits each session report', () => {
  const { config } = fixture();
  for (let i = 0; i < 20; i++) trackForeground(config, { started: Date.now() });
  expect(sampleRunningCommands(config)).toHaveLength(16);
  const shells = Array.from({ length: 20 }, (_, index) => ({
    status: 'running',
    startTime: 1000 + index,
  }));
  const backgroundOnly = {
    getBackgroundShellRegistry: () => ({ getAll: () => shells }),
    getMonitorRegistry: () => ({ getAll: () => [] }),
  } as unknown as Config;
  const backgroundSamples = sampleRunningCommands(backgroundOnly)!;
  expect(backgroundSamples).toHaveLength(16);
  expect(backgroundSamples.every((item) => item.kind === 'background')).toBe(
    true,
  );
  const monitors = Array.from({ length: 20 }, (_, index) => ({
    status: 'running',
    startTime: 2000 + index,
    lastEventTime: 3000 + index,
  }));
  const monitorOnly = {
    getBackgroundShellRegistry: () => ({ getAll: () => [] }),
    getMonitorRegistry: () => ({ getAll: () => monitors }),
  } as unknown as Config;
  const monitorSamples = sampleRunningCommands(monitorOnly)!;
  expect(monitorSamples).toHaveLength(16);
  expect(monitorSamples.every((item) => item.kind === 'monitor')).toBe(true);
});
