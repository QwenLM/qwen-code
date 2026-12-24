/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { createQueryStateStore } from './state.js';

describe('QueryStateStore.deleteSession', () => {
  it('drops only the closing session query states', () => {
    const store = createQueryStateStore();
    const owner = {} as Config;
    store.create(
      { sessionId: 's1', queryId: 'q1', config: owner } as never,
      {} as never,
    );
    store.create(
      { sessionId: 's2', queryId: 'q2', config: owner } as never,
      {} as never,
    );

    store.deleteSession?.('s1', owner);

    expect(store.get('q1')).toBeUndefined();
    expect(store.get('q2')).toBeDefined();
  });

  it('retiring an old instance preserves queries of a reopened session with the same ID', () => {
    const store = createQueryStateStore();
    const oldOwner = {} as Config;
    const newOwner = {} as Config;
    for (const [queryId, config] of [
      ['old-main', oldOwner],
      ['old-fork', oldOwner],
      ['new-main', newOwner],
      ['new-fork', newOwner],
    ] as const) {
      store.create({ sessionId: 'same-id', queryId, config } as never, {} as never);
    }

    store.deleteSession?.('same-id', oldOwner);
    // Duplicate old teardown must remain harmless after the new generation starts.
    store.deleteSession?.('same-id', oldOwner);

    expect(store.get('old-main')).toBeUndefined();
    expect(store.get('old-fork')).toBeUndefined();
    expect(store.get('new-main')).toBeDefined();
    expect(store.get('new-fork')).toBeDefined();

    store.deleteSession?.('same-id', newOwner);
    expect(store.get('new-main')).toBeUndefined();
    expect(store.get('new-fork')).toBeUndefined();
  });
});
