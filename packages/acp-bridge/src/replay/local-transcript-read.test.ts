/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createTranscriptPageReader } from './local-transcript-read.js';

describe('createTranscriptPageReader', () => {
  const page = {
    v: 1 as const,
    sessionId: 'session-1',
    events: [],
    hasMore: false,
  };

  async function sampleFinalize(
    lookupValue: Record<string, unknown> | undefined,
  ): Promise<boolean> {
    let shouldFinalizeDangling: (() => boolean) | undefined;
    const reader = createTranscriptPageReader({
      lookup: () => lookupValue,
      readLocal: async (_req, options) => {
        shouldFinalizeDangling = options.shouldFinalizeDangling;
        return page;
      },
      viaChannel: vi.fn(),
      timeoutMs: 1_000,
    });
    await reader({ sessionId: 'session-1' });
    return shouldFinalizeDangling!();
  }

  // The bridge summary carries promptActive / goalTurnActive / backgroundTurn
  // only; it has no Session-level hasActiveTurn field, so that signal cannot
  // suppress finalize on this path.
  it('does not finalize while a prompt, goal or background turn is active', async () => {
    expect(await sampleFinalize({ promptActive: true })).toBe(false);
    expect(await sampleFinalize({ goalTurnActive: true })).toBe(false);
    expect(await sampleFinalize({ backgroundTurn: { turnId: 't' } })).toBe(
      false,
    );
  });

  it('finalizes when no turn source is active', async () => {
    expect(await sampleFinalize({})).toBe(true);
    expect(await sampleFinalize(undefined)).toBe(true);
  });
});
