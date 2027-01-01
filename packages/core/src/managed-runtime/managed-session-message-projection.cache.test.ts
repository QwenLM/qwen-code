/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedMessageBodyCache } from './managed-session-message-projection.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';

const TURN_INTERVAL_MS = 30_000;
const IDLE_MS = 5 * 60_000;

function session(name: string, messages: number) {
  const readMessageBodies = vi.fn(
    async (refs: readonly ManagedSessionDurableRef[]) =>
      refs.map((ref) => Buffer.alloc(ref.byteLength, 'x')),
  );
  const store = {
    readMessageBodies,
  } as unknown as ManagedSessionResourceStore;
  const refs = Array.from(
    { length: messages },
    (_, index): ManagedSessionDurableRef => ({
      resourceId: `${name}-${index}`,
      kind: 'managed-message',
      schemaVersion: 1,
      byteLength: 100,
      digest: 'a'.repeat(64),
    }),
  );
  return {
    /** Reads the whole history; returns how many bodies came from the store. */
    async turn(cache: ManagedMessageBodyCache): Promise<number> {
      readMessageBodies.mockClear();
      await cache.readInlineBodies(store, refs);
      return readMessageBodies.mock.calls.flatMap(([read]) => read).length;
    },
  };
}

describe('ManagedMessageBodyCache with more Sessions than it holds', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('keeps what it has while every Session is in use', async () => {
    // Room for 10 bodies; three Sessions of 4 take turns.
    const cache = new ManagedMessageBodyCache(1000, 0);
    const sessions = ['a', 'b', 'c'].map((name) => session(name, 4));
    const rounds: number[][] = [];
    for (let round = 0; round < 4; round++) {
      const reads: number[] = [];
      for (const each of sessions) {
        reads.push(await each.turn(cache));
        vi.advanceTimersByTime(TURN_INTERVAL_MS);
      }
      rounds.push(reads);
    }
    expect(rounds).toEqual([
      [4, 4, 4],
      [0, 0, 2],
      [0, 0, 2],
      [0, 0, 2],
    ]);
    expect(cache.bytes).toBe(1000);
  });

  it('gives the room of an idle Session to one in use', async () => {
    const cache = new ManagedMessageBodyCache(400, 0);
    const idle = session('idle', 4);
    const active = session('active', 4);
    await idle.turn(cache);
    vi.advanceTimersByTime(IDLE_MS - 1);
    await active.turn(cache);
    expect(await active.turn(cache)).toBe(4);

    vi.advanceTimersByTime(1);
    expect(await active.turn(cache)).toBe(4);
    expect(await active.turn(cache)).toBe(0);
    expect(await idle.turn(cache)).toBe(4);
    expect(cache.bytes).toBe(400);
  });

  it('takes room only from the Sessions that are idle', async () => {
    const cache = new ManagedMessageBodyCache(400, 0);
    const idle = session('idle', 1);
    const busy = session('busy', 3);
    await idle.turn(cache);
    vi.advanceTimersByTime(IDLE_MS);
    await busy.turn(cache);

    const other = session('other', 3);
    await other.turn(cache);
    expect(await other.turn(cache)).toBe(2);
    expect(await busy.turn(cache)).toBe(0);
    expect(cache.bytes).toBe(400);
  });
});
