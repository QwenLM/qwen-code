/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { createRecordedMentionTextsKeySelector } from './useAgentChatEntry';

function userBlock(id: string, meta?: Record<string, unknown>) {
  return {
    id,
    kind: 'user',
    text: id,
    clientReceivedAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
    ...(meta ? { meta } : {}),
  } as unknown as DaemonTranscriptBlock;
}

function assistantBlock(id: string, text: string) {
  return {
    id,
    kind: 'assistant',
    text,
    streaming: true,
    clientReceivedAt: 1100,
    createdAt: 1100,
    updatedAt: 1100,
  } as unknown as DaemonTranscriptBlock;
}

describe('createRecordedMentionTextsKeySelector', () => {
  it('reuses the cached key across streamed assistant deltas without re-reading user meta', () => {
    const select = createRecordedMentionTextsKeySelector();
    const user = userBlock('u1');
    // Count reads of `meta`: the mention scan is the only reader here.
    let metaReads = 0;
    let metaValue: Record<string, unknown> | undefined;
    Object.defineProperty(user, 'meta', {
      configurable: true,
      get() {
        metaReads += 1;
        return metaValue;
      },
    });

    const first = select([user, assistantBlock('a1', 'one')]);
    const readsAfterFirst = metaReads;
    expect(readsAfterFirst).toBeGreaterThan(0);

    // Three streaming notifications: the user block object is unchanged
    // (copy-on-write clones only the assistant block), so no re-scan.
    for (const text of ['one two', 'one two three', 'one two three four']) {
      expect(select([user, assistantBlock('a1', text)])).toBe(first);
    }
    expect(metaReads).toBe(readsAfterFirst);

    // A new user block must invalidate the cache and be read.
    select([user, userBlock('u2'), assistantBlock('a1', 'done')]);
    expect(metaReads).toBeGreaterThan(readsAfterFirst);
  });
});
