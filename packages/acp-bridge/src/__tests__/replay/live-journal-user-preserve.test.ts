/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { TurnBoundaryCompactionEngine } from '../../compactionEngine.js';
import type { BridgeEvent } from '../../eventBus.js';

function makeUserMessage(
  id: number,
  text: string,
  opts?: {
    promptId?: string;
    source?: string;
    content?: Record<string, unknown>;
  },
): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    ...(opts?.promptId ? { promptId: opts.promptId } : {}),
    data: {
      update: {
        sessionUpdate: 'user_message_chunk',
        content: opts?.content ?? { type: 'text', text },
        ...(opts?.source ? { _meta: { source: opts.source } } : {}),
      },
    },
  };
}

function makeToolUpdate(
  id: number,
  toolCallId: string,
  payload: string,
  promptId?: string,
): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    ...(promptId ? { promptId } : {}),
    data: {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: payload } },
        ],
      },
    },
  };
}

function makePendingStarted(id: number, promptId: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'pending_prompt_started',
    promptId,
    data: { sessionId: 'sess-1', promptId, text: 'promoted queued message' },
  };
}

function makeTurnComplete(id: number, promptId?: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'turn_complete',
    ...(promptId ? { promptId } : {}),
    data: {
      ...(promptId ? { promptId } : {}),
      stopReason: 'end_turn',
    },
  };
}

function userTexts(events: readonly BridgeEvent[]): string[] {
  const out: string[] = [];
  for (const event of events) {
    if (event.type !== 'session_update') continue;
    const update = (
      event.data as {
        update?: { sessionUpdate?: string; content?: { text?: string } };
      }
    )?.update;
    if (
      update?.sessionUpdate === 'user_message_chunk' &&
      typeof update.content?.text === 'string'
    ) {
      out.push(update.content.text);
    }
  }
  return out;
}

describe('TurnBoundaryCompactionEngine liveJournal opening user prompt preservation', () => {
  it('preserves the opening user_message_chunk ahead of the truncation marker when tool updates exceed maxJournalBytes in both full and summary journals', () => {
    const engine = new TurnBoundaryCompactionEngine({
      maxJournalEvents: 50,
      maxJournalBytes: 1200,
    });
    const promptId = 'webui_promoted-1';

    // Prior /compress turn settles into compactedTurns.
    engine.ingest(makeUserMessage(1, '/compress', { promptId: 'compress-1' }));
    engine.ingest(makeTurnComplete(2, 'compress-1'));

    // Promoted queued turn starts with pending_prompt_started + opening user echo,
    // then streams large tool updates past maxJournalBytes.
    engine.ingest(makePendingStarted(3, promptId));
    engine.ingest(
      makeUserMessage(4, 'handle comments and CI', {
        promptId,
        source: 'bridge-echo',
      }),
    );
    for (let i = 0; i < 8; i++) {
      engine.ingest(
        makeToolUpdate(5 + i, `call-${i}`, 'x'.repeat(260), promptId),
      );
    }

    for (const mode of ['full', 'summary'] as const) {
      const live = engine.snapshot(mode).liveJournal;
      expect(live[0]?.id).toBe(4);
      expect(userTexts([live[0]!])).toEqual(['handle comments and CI']);
      expect(live[1]?.type).toBe('history_truncated');
      expect(live[1]?.data).toMatchObject({
        reason: 'replay_window_exceeded',
        scope: 'live_journal',
        fullTranscriptAvailable: true,
      });
      // Retained tail comes strictly after the marker and includes the newest tool update.
      expect(live.length).toBeGreaterThanOrEqual(3);
      expect(live.at(-1)?.id).toBe(12);
    }

    // Once the turn finishes, compactedTurns contains the user message exactly once
    // and liveJournal resets cleanly for the next turn.
    engine.ingest(makeTurnComplete(13, promptId));
    const settled = engine.snapshot('summary');
    expect(settled.liveJournal).toEqual([]);
    expect(userTexts(settled.compactedTurns)).toEqual([
      '/compress',
      'handle comments and CI',
    ]);
  });

  it('preserves all contiguous opening user_message_chunk blocks of a multi-block prompt with the same promptId', () => {
    const engine = new TurnBoundaryCompactionEngine({
      maxJournalEvents: 4,
      maxJournalBytes: 100_000,
    });
    const promptId = 'prompt-multi';

    engine.ingest(
      makeUserMessage(1, 'check this image', {
        promptId,
        source: 'bridge-echo',
      }),
    );
    engine.ingest(
      makeUserMessage(2, '', {
        promptId,
        source: 'bridge-echo',
        content: { type: 'image', mimeType: 'image/png', data: 'abc' },
      }),
    );
    engine.ingest(makeToolUpdate(3, 'call-1', 'first', promptId));
    engine.ingest(makeToolUpdate(4, 'call-2', 'second', promptId));
    engine.ingest(makeToolUpdate(5, 'call-3', 'third', promptId));

    const live = engine.snapshot('full').liveJournal;
    expect(live.map((e) => e.id)).toEqual([1, 2, undefined, 4, 5]);
    expect(live[2]?.type).toBe('history_truncated');
    expect(live[2]?.data).toMatchObject({
      scope: 'live_journal',
      truncatedEvents: 1,
      retainedEvents: 4,
    });
  });

  it('keeps the opening user message even when mid_turn_message_injected or background_notification events reach the eviction front', () => {
    const engine = new TurnBoundaryCompactionEngine({
      maxJournalEvents: 3,
      maxJournalBytes: 100_000,
    });
    const promptId = 'prompt-mid';

    engine.ingest(
      makeUserMessage(1, 'opening prompt', { promptId, source: 'bridge-echo' }),
    );
    engine.ingest(
      makeUserMessage(2, 'injected guidance', {
        promptId,
        source: 'mid_turn_message_injected',
      }),
    );
    engine.ingest(
      makeUserMessage(3, 'worker finished', {
        promptId,
        source: 'background_notification',
      }),
    );
    engine.ingest(makeToolUpdate(4, 'call-1', 'done', promptId));
    engine.ingest(makeToolUpdate(5, 'call-2', 'done-2', promptId));

    const live = engine.snapshot('full').liveJournal;
    expect(live.map((e) => e.id)).toEqual([1, undefined, 4, 5]);
    expect(live[1]?.type).toBe('history_truncated');
    expect(userTexts(live)).toEqual(['opening prompt']);
  });

  it('falls back to evicting the opening user message when the newest single entry plus user message still exceeds maxJournalBytes', () => {
    const engine = new TurnBoundaryCompactionEngine({
      maxJournalEvents: 10,
      maxJournalBytes: 500,
    });
    const promptId = 'prompt-giant';

    engine.ingest(
      makeUserMessage(1, 'short prompt', { promptId, source: 'bridge-echo' }),
    );
    engine.ingest(makeToolUpdate(2, 'call-small', 'ok', promptId));
    engine.ingest(makeToolUpdate(3, 'call-giant', 'z'.repeat(600), promptId));

    const live = engine.snapshot('full').liveJournal;
    expect(live[0]?.type).toBe('history_truncated');
    expect(live.slice(1).map((e) => e.id)).toEqual([3]);
  });

  it('rejects an adaptive growth grant that would not retain an extra entry once the opening user prompt is preserved', () => {
    const userEvent = makeUserMessage(1, 'hi', {
      promptId: 'prompt-grow',
      source: 'bridge-echo',
    });
    const tool1 = makeToolUpdate(2, 'call-1', 'a'.repeat(350), 'prompt-grow');
    const tool2 = makeToolUpdate(3, 'call-2', 'b'.repeat(350), 'prompt-grow');
    const userBytes = Buffer.byteLength(JSON.stringify(userEvent), 'utf8');
    const tool1Bytes = Buffer.byteLength(JSON.stringify(tool1), 'utf8');
    const tool2Bytes = Buffer.byteLength(JSON.stringify(tool2), 'utf8');
    // Initial cap fits userEvent + tool2 (2 entries) but NOT tool1 + tool2.
    // The offered grant fits tool1 + tool2 (so naive newest-tail counting would
    // think retained count rises from 1 to 2), yet still cannot fit all three
    // (so actual eviction with opening-user preservation still retains only 2).
    const initialCap = userBytes + tool2Bytes + 10;
    const offeredCap = tool1Bytes + tool2Bytes + 10;
    expect(offeredCap).toBeLessThan(userBytes + tool1Bytes + tool2Bytes);
    expect(initialCap).toBeLessThan(tool1Bytes + tool2Bytes);

    const advisor = vi
      .fn()
      .mockReturnValueOnce({ maxEvents: 10, maxBytes: offeredCap })
      .mockReturnValue(undefined);
    const engine = new TurnBoundaryCompactionEngine({
      maxJournalEvents: 10,
      maxJournalBytes: initialCap,
      onJournalGrowth: advisor,
    });

    engine.ingest(userEvent);
    engine.ingest(tool1);
    engine.ingest(tool2);

    // Step 0 offered offeredCap, which still retains only 2 entries once
    // userEvent is preserved, so the walk asks again (step 1 -> undefined)
    // and rolls back to initialCap instead of charging offeredCap.
    expect(advisor).toHaveBeenCalledTimes(2);
    const live = engine.snapshot('full').liveJournal;
    expect(live.map((e) => e.id)).toEqual([1, undefined, 3]);
    expect(live[1]?.type).toBe('history_truncated');
    // Grant was rejected and rolled back to initialCap instead of charging offeredCap.
    expect(live[1]?.data).toMatchObject({
      scope: 'live_journal',
      maxBytes: initialCap,
      truncatedEvents: 1,
      retainedEvents: 2,
    });
  });
});
