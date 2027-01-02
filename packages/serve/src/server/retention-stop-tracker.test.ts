/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createRetentionStopTracker } from './retention-stop-tracker.js';
import type { WorktreeRetentionController } from './worktree-retention.js';

function controller(stop: () => Promise<void>): WorktreeRetentionController {
  return { stop, activeWork: false } as unknown as WorktreeRetentionController;
}

describe('createRetentionStopTracker', () => {
  it('tracks the pending stop, clears it on settle, and removes only its own controller', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const stopped = controller(() => gate);
    const replacement = controller(async () => {});
    const retentions = new Map<string, WorktreeRetentionController>([
      ['ws', stopped],
    ]);
    const stops = new Set<Promise<void>>();
    const failures = new Set<unknown>();
    const stop = createRetentionStopTracker(retentions, stops, failures);

    expect(stop('missing')).toBeUndefined();
    const pending = stop('ws')!;
    expect(stops.has(pending)).toBe(true);
    expect(retentions.get('ws')).toBe(stopped);

    // A newer controller registered while the stop is in flight must survive.
    retentions.set('ws', replacement);
    release();
    await pending;
    await Promise.resolve();
    expect(retentions.get('ws')).toBe(replacement);
    expect(stops.size).toBe(0);
    expect(failures.size).toBe(0);
  });

  it('removes the entry when it still holds the stopped controller and records a rejection', async () => {
    const boom = new Error('stop failed');
    const retentions = new Map<string, WorktreeRetentionController>([
      ['ws', controller(() => Promise.reject(boom))],
    ]);
    const stops = new Set<Promise<void>>();
    const failures = new Set<unknown>();
    const stop = createRetentionStopTracker(retentions, stops, failures);

    await expect(stop('ws')).rejects.toThrow(boom);
    await vi.waitFor(() => expect(failures.has(boom)).toBe(true));
    expect(retentions.has('ws')).toBe(false);
    expect(stops.size).toBe(0);
  });

  it('removes the stopped controller after a successful stop without a replacement', async () => {
    const retentions = new Map<string, WorktreeRetentionController>([
      ['ws', controller(async () => {})],
    ]);
    const stops = new Set<Promise<void>>();
    const failures = new Set<unknown>();
    const stop = createRetentionStopTracker(retentions, stops, failures);

    await stop('ws');

    expect(retentions.size).toBe(0);
    expect(stops.size).toBe(0);
    expect(failures.size).toBe(0);
  });
});
