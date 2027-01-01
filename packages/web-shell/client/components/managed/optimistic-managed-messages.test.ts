/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ManagedAgentSessionEvent } from './managed-agent-provider';
import {
  appendOptimisticManagedMessage,
  createOptimisticManagedMessage,
  hasReconciledManagedOptimisticMessage,
} from './optimistic-managed-messages';

describe('optimistic-managed-messages', () => {
  it('extracts text, normalized images, and files from ManagedInputBlock arrays', () => {
    const entry = createOptimisticManagedMessage({
      id: 'opt-1',
      sessionId: 's-1',
      afterEventId: 5,
      text: 'fallback',
      input: [
        { type: 'input_text', text: 'inspect this' },
        { type: 'input_image', data: 'AQID', mime_type: 'image/jpg' },
        {
          type: 'input_file',
          name: 'readme.md',
          text: '# hi',
          mime_type: 'text/markdown',
        },
      ],
      at: 999,
    });
    expect(entry.message).toEqual({
      id: 'opt-1',
      role: 'user',
      content: 'inspect this',
      timestamp: 999,
      images: [{ data: 'AQID', mimeType: 'image/jpeg' }],
      files: [{ name: 'readme.md', text: '# hi', mimeType: 'text/markdown' }],
    });
  });

  it('reconciles strictly by turnId once assigned, or by afterEventId while in flight', () => {
    const inFlight = createOptimisticManagedMessage({
      id: 'opt-1',
      sessionId: 's-1',
      afterEventId: 5,
      text: 'hello',
    });
    const events: ManagedAgentSessionEvent[] = [
      {
        id: 5,
        type: 'accepted',
        turnId: 'turn-old',
      } as ManagedAgentSessionEvent,
      {
        id: 6,
        type: 'accepted',
        turnId: 'turn-new',
      } as ManagedAgentSessionEvent,
    ];
    expect(hasReconciledManagedOptimisticMessage(inFlight, [events[0]!])).toBe(
      false,
    );
    expect(hasReconciledManagedOptimisticMessage(inFlight, events)).toBe(true);

    const bound = { ...inFlight, turnId: 'turn-other' };
    expect(hasReconciledManagedOptimisticMessage(bound, events)).toBe(false);
    expect(
      hasReconciledManagedOptimisticMessage(
        { ...inFlight, turnId: 'turn-new' },
        events,
      ),
    ).toBe(true);
  });

  it('hides optimistic message on mismatched session or after reconciliation', () => {
    const entry = createOptimisticManagedMessage({
      id: 'opt-1',
      sessionId: 's-1',
      afterEventId: 5,
      text: 'hello',
    });
    const base = [
      { id: 'm-1', role: 'user' as const, content: 'prev', timestamp: 1 },
    ];
    expect(appendOptimisticManagedMessage(base, entry, 's-2', [])).toBe(base);
    expect(appendOptimisticManagedMessage(base, entry, 's-1', [])).toEqual([
      ...base,
      entry.message,
    ]);
    expect(
      appendOptimisticManagedMessage(base, entry, 's-1', [
        { id: 6, type: 'accepted', turnId: 't-2' } as ManagedAgentSessionEvent,
      ]),
    ).toBe(base);
  });
});
