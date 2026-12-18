/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';

interface Clock {
  started: number;
  lastOutput?: number;
}

const foreground = new WeakMap<Config, Set<Clock>>();
export const backgroundClocks = new WeakMap<object, Clock>();

export function trackForeground(config: Config, clock: Clock) {
  let active = foreground.get(config);
  if (!active) foreground.set(config, (active = new Set()));
  active.add(clock);
  return () => active.delete(clock);
}

export function sampleRunningCommands(config: Config) {
  const now = Date.now();
  const samples: Array<{
    kind: 'foreground' | 'background' | 'monitor';
    runtimeMs: number;
    silentMs?: number;
  }> = [];
  function add(
    kind: (typeof samples)[number]['kind'],
    start: number,
    last?: number,
  ) {
    const runtimeMs = Math.max(0, now - start);
    samples.push({
      kind,
      runtimeMs,
      ...(last !== undefined
        ? { silentMs: Math.min(runtimeMs, Math.max(0, now - last)) }
        : {}),
    });
    return samples.length === 16;
  }
  for (const clock of foreground.get(config) ?? []) {
    if (add('foreground', clock.started, clock.lastOutput ?? clock.started))
      return samples;
  }
  for (const shell of config.getBackgroundShellRegistry().getAll()) {
    if (shell.status !== 'running') continue;
    const clock = backgroundClocks.get(shell);
    if (
      add(
        'background',
        clock?.started ?? shell.startTime,
        clock?.lastOutput ?? clock?.started,
      )
    )
      return samples;
  }
  for (const monitor of config.getMonitorRegistry().getAll()) {
    if (
      monitor.status === 'running' &&
      add(
        'monitor',
        monitor.startTime,
        monitor.lastEventTime || monitor.startTime,
      )
    )
      break;
  }
  return samples.length ? samples : undefined;
}
