/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ThoughtSummary } from '@qwen-code/qwen-code-core';
import type { InlineImageData } from '../types.js';
import {
  createStreamPacer,
  shouldUseSmoothStreamPacing,
  STREAM_PACER_FRAME_MS,
} from '../model/stream-pacer.js';

export type BufferedStreamEvent =
  | { kind: 'content'; value: string }
  | { kind: 'image'; value: InlineImageData }
  | { kind: 'thought'; value: ThoughtSummary };

export interface StreamEventBufferCallbacks {
  throttleMs: number;
  onContent: (text: string) => void;
  onImage: (image: InlineImageData) => void;
  onThought: (thought: ThoughtSummary) => void;
}

export interface StreamEventBuffer {
  enqueueContent(text: string): void;
  enqueueImage(image: InlineImageData): void;
  enqueueThought(thought: ThoughtSummary): void;
  hasBufferedThought(): boolean;
  schedule(): void;
  flush(): void;
  /** Flush buffered thoughts synchronously while discarding buffered content/images. */
  flushThoughtsAndDiscard(): void;
  discard(): void;
}

/**
 * Per-turn stream event buffer with optional 60fps adaptive pacing for
 * interactive TTYs. Preserves 0ms TTFT via leading emit and flushes 100%
 * synchronously on turn/tool/error/cancellation boundaries.
 */
export function createStreamEventBuffer(
  callbacks: StreamEventBufferCallbacks,
): StreamEventBuffer {
  const { throttleMs, onContent, onImage, onThought } = callbacks;
  const bufferedEvents: BufferedStreamEvent[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastStreamFlushAt: number | undefined;
  const smoothPacing = shouldUseSmoothStreamPacing();
  const contentPacer = smoothPacing
    ? createStreamPacer(STREAM_PACER_FRAME_MS)
    : null;
  const thoughtPacer = smoothPacing
    ? createStreamPacer(STREAM_PACER_FRAME_MS)
    : null;

  const discard = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    bufferedEvents.length = 0;
    lastStreamFlushAt = undefined;
    contentPacer?.reset();
    thoughtPacer?.reset();
  };

  const drain = (paced: boolean) => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }

    if (bufferedEvents.length === 0) {
      return;
    }
    const now = performance.now();
    lastStreamFlushAt = now;

    while (bufferedEvents.length > 0) {
      const nextEvent = bufferedEvents.shift()!;

      if (nextEvent.kind === 'content') {
        const contentParts = [nextEvent.value];

        while (bufferedEvents[0]?.kind === 'content') {
          const queuedContent = bufferedEvents.shift();
          if (queuedContent?.kind !== 'content') {
            break;
          }
          contentParts.push(queuedContent.value);
        }

        const combined = contentParts.join('');
        if (
          paced &&
          contentPacer &&
          combined.length > 1 &&
          bufferedEvents.length === 0
        ) {
          const { emit, rest } = contentPacer.takeSlice(combined, now);
          onContent(emit);
          if (rest.length > 0) {
            bufferedEvents.unshift({ kind: 'content', value: rest });
            flushTimer = setTimeout(() => {
              drain(true);
            }, STREAM_PACER_FRAME_MS);
            return;
          }
          continue;
        }

        onContent(combined);
        continue;
      }

      if (nextEvent.kind === 'image') {
        onImage(nextEvent.value);
        continue;
      }

      let subject = nextEvent.value.subject;
      const thoughtDescriptions: string[] = [];
      if (nextEvent.value.description) {
        thoughtDescriptions.push(nextEvent.value.description);
      }

      while (bufferedEvents[0]?.kind === 'thought') {
        const queuedThought = bufferedEvents.shift();
        if (queuedThought?.kind !== 'thought') {
          break;
        }
        subject = queuedThought.value.subject || subject;
        if (queuedThought.value.description) {
          thoughtDescriptions.push(queuedThought.value.description);
        }
      }

      const description = thoughtDescriptions.join('');
      if (
        paced &&
        thoughtPacer &&
        description.length > 1 &&
        bufferedEvents.length === 0
      ) {
        const { emit, rest } = thoughtPacer.takeSlice(description, now);
        onThought({ subject, description: emit });
        if (rest.length > 0) {
          bufferedEvents.unshift({
            kind: 'thought',
            value: { subject: '', description: rest },
          });
          flushTimer = setTimeout(() => {
            drain(true);
          }, STREAM_PACER_FRAME_MS);
          return;
        }
        continue;
      }

      onThought({ subject, description });
    }
  };

  const flush = () => {
    drain(false);
    contentPacer?.reset();
    thoughtPacer?.reset();
  };

  const flushThoughtsAndDiscard = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }

    let subject = '';
    const descriptions: string[] = [];
    for (const event of bufferedEvents) {
      if (event.kind === 'thought') {
        subject = event.value.subject || subject;
        if (event.value.description) {
          descriptions.push(event.value.description);
        }
      }
    }

    bufferedEvents.length = 0;
    lastStreamFlushAt = undefined;
    contentPacer?.reset();
    thoughtPacer?.reset();

    if (subject || descriptions.length > 0) {
      onThought({
        subject,
        description: descriptions.join(''),
      });
    }
  };

  const schedule = () => {
    if (flushTimer) {
      return;
    }

    if (smoothPacing) {
      if (lastStreamFlushAt === undefined) {
        drain(true);
        return;
      }
      const remaining = Math.max(
        0,
        lastStreamFlushAt + STREAM_PACER_FRAME_MS - performance.now(),
      );
      if (remaining === 0) {
        drain(true);
        return;
      }
      flushTimer = setTimeout(() => {
        drain(true);
      }, Math.ceil(remaining));
      return;
    }

    const remaining =
      lastStreamFlushAt === undefined
        ? throttleMs
        : Math.max(0, lastStreamFlushAt + throttleMs - performance.now());
    if (remaining === 0) {
      flush();
      return;
    }
    flushTimer = setTimeout(() => {
      flush();
    }, Math.ceil(remaining));
  };

  return {
    enqueueContent(text: string) {
      if (text.length === 0) return;
      contentPacer?.noteArrival(text.length, performance.now());
      bufferedEvents.push({ kind: 'content', value: text });
    },
    enqueueImage(image: InlineImageData) {
      bufferedEvents.push({ kind: 'image', value: image });
    },
    enqueueThought(thought: ThoughtSummary) {
      if (thought.description) {
        thoughtPacer?.noteArrival(
          thought.description.length,
          performance.now(),
        );
      }
      bufferedEvents.push({ kind: 'thought', value: thought });
    },
    hasBufferedThought() {
      return bufferedEvents.some((e) => e.kind === 'thought');
    },
    schedule,
    flush,
    flushThoughtsAndDiscard,
    discard,
  };
}
