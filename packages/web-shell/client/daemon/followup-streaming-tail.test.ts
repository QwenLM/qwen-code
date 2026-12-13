/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { hasStreamingForegroundTail } from './useDaemonFollowupSuggestion';

const user = { kind: 'user' };
const settled = { kind: 'assistant', streaming: false };
const streaming = { kind: 'assistant', streaming: true };
const tool = { kind: 'tool' };

describe('hasStreamingForegroundTail', () => {
  it('detects a streaming foreground answer and ignores settled tails', () => {
    expect(hasStreamingForegroundTail([user, streaming])).toBe(true);
    expect(hasStreamingForegroundTail([user, settled])).toBe(false);
    expect(hasStreamingForegroundTail([user])).toBe(false);
    expect(hasStreamingForegroundTail([])).toBe(false);
  });

  it('skips non-message blocks when locating the tail', () => {
    expect(hasStreamingForegroundTail([user, streaming, tool])).toBe(true);
    expect(hasStreamingForegroundTail([user, settled, tool])).toBe(false);
  });

  it('does not let a streaming background turn mask a settled main answer', () => {
    // A background agent still streaming must not suppress the followup for an
    // already settled foreground turn.
    expect(
      hasStreamingForegroundTail([
        user,
        settled,
        { kind: 'assistant', streaming: true, background: true },
      ]),
    ).toBe(false);
    expect(
      hasStreamingForegroundTail([
        user,
        settled,
        {
          kind: 'user',
          meta: { source: 'background_notification' },
        },
        { kind: 'assistant', streaming: true, background: true },
      ]),
    ).toBe(false);
  });

  it('treats a background notification user block as background', () => {
    expect(
      hasStreamingForegroundTail([
        user,
        streaming,
        { kind: 'user', meta: { source: 'background_task_completed' } },
      ]),
    ).toBe(true);
  });
});
