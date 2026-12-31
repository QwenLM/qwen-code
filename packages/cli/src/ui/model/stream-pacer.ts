/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Framework-neutral adaptive stream pacer for smooth 60fps terminal output.
 *
 * Upstream SSE/proxy delivery frequently arrives in burst-and-stall chunks
 * (e.g. 150ms silence followed by 25 characters in one packet). Dumping the
 * full burst on one frame produces visible stuttering. This pacer maintains a
 * small adaptive velocity cushion (~110ms smoothing horizon at ~60fps) that:
 *
 * 1. Emits immediately on the first chunk of an idle window (0ms TTFT tax).
 * 2. Smoothly drains bursts across 16ms frames using an EMA of arrival speed
 *    paired with proportional catch-up so fast models never accumulate lag.
 * 3. Never splits UTF-16 surrogate pairs, CRLF pairs, combining marks, ZWJ
 *    emoji sequences, or ANSI escape sequences.
 * 4. Flushes 100% synchronously at turn/tool/cancel boundaries (0ms end lag).
 *
 * This module must not import react / solid / ink / @opentui — enforced by
 * `scripts/check-tui-dep-direction.mjs`.
 */

/** Target frame cadence for smooth streaming (~60 FPS). */
export const STREAM_PACER_FRAME_MS = 16;

/** Smoothing horizon (ms) used to absorb typical SSE/proxy burst jitter. */
const TARGET_SMOOTHING_MS = 110;
/** Default initial velocity estimate before two arrivals establish rate (chars/ms). */
const INITIAL_EMA_CHARS_PER_MS = 0.09;
const MIN_EMA_CHARS_PER_MS = 0.03;
const MAX_EMA_CHARS_PER_MS = 3.0;
const EMA_ALPHA = 0.28;

/**
 * Returns true when interactive smooth pacing should run.
 *
 * Disabled in CI, non-TTY / piped output, NO_COLOR, and Vitest so automated
 * tests and headless pipes remain deterministic and zero-overhead. Can be
 * explicitly toggled via `QWEN_STREAM_SMOOTH=1|0`.
 */
export function shouldUseSmoothStreamPacing(
  env: Record<string, string | undefined> | undefined = typeof process !==
  'undefined'
    ? process.env
    : undefined,
  isTTY: boolean = typeof process !== 'undefined' &&
    Boolean(process.stdout?.isTTY),
): boolean {
  const override = env?.['QWEN_STREAM_SMOOTH'];
  if (override === '0' || override === 'false') return false;
  if (override === '1' || override === 'true') return true;
  if (!isTTY) return false;
  if (env?.['CI'] || env?.['NO_COLOR'] || env?.['VITEST']) return false;
  return true;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isCombiningOrJoiner(code: number): boolean {
  return (
    code === 0x200d || // ZWJ
    code === 0xfe0e || // Variation Selector-15
    code === 0xfe0f || // Variation Selector-16
    (code >= 0x0300 && code <= 0x036f) // Combining Diacritical Marks
  );
}

/**
 * Snaps a proposed slice length forward so we never tear surrogate pairs,
 * `\r\n`, combining marks, ZWJ emoji sequences, or an ANSI CSI sequence.
 */
export function snapPacedIndex(text: string, proposedEnd: number): number {
  const len = text.length;
  if (proposedEnd <= 0) return 0;
  if (proposedEnd >= len) return len;

  let end = proposedEnd;

  // Never split CRLF.
  if (text.charCodeAt(end - 1) === 0x0d && text.charCodeAt(end) === 0x0a) {
    end += 1;
  }

  // Never split a UTF-16 surrogate pair.
  if (end < len && isHighSurrogate(text.charCodeAt(end - 1))) {
    end += 1;
  }

  // Keep variation selectors, combining marks, and ZWJ emoji clusters intact.
  while (end < len) {
    const nextCode = text.charCodeAt(end);
    if (isCombiningOrJoiner(nextCode)) {
      end += 1;
      if (nextCode === 0x200d && end < len) {
        // Consume the joined codepoint after ZWJ as well.
        end += 1;
        if (end < len && isHighSurrogate(text.charCodeAt(end - 1))) {
          end += 1;
        }
      }
      continue;
    }
    break;
  }

  // Never cut inside an ESC [ ... <final> ANSI CSI sequence if present.
  const escIdx = text.lastIndexOf('\x1b', end - 1);
  if (escIdx !== -1 && escIdx < end && text.charCodeAt(escIdx + 1) === 0x5b) {
    const match = /^[0-9;?]*[ -/]*[@-~]/.exec(text.slice(escIdx + 2));
    if (match && escIdx + 2 + match[0].length > end) {
      end = Math.min(len, escIdx + 2 + match[0].length);
    }
  }

  return Math.min(len, end);
}

export interface StreamPacer {
  /** Record newly arrived text length from upstream SSE to update velocity EMA. */
  noteArrival(charCount: number, nowMs: number): void;
  /**
   * Compute and split the next smooth frame slice from `bufferedText`.
   * Returns `{ emit, rest }` where `emit + rest === bufferedText`.
   */
  takeSlice(
    bufferedText: string,
    nowMs: number,
  ): { emit: string; rest: string };
  /** Reset velocity & tick timestamps (call at turn / stream-kind boundaries). */
  reset(): void;
}

export function createStreamPacer(
  frameMs: number = STREAM_PACER_FRAME_MS,
): StreamPacer {
  let emaCharsPerMs = INITIAL_EMA_CHARS_PER_MS;
  let lastArrivalAt: number | null = null;
  let lastTickAt: number | null = null;

  return {
    noteArrival(charCount: number, nowMs: number) {
      if (charCount <= 0) return;
      if (lastArrivalAt !== null) {
        const dt = nowMs - lastArrivalAt;
        if (dt >= 4 && dt <= 1500) {
          const instant = Math.min(
            MAX_EMA_CHARS_PER_MS,
            Math.max(MIN_EMA_CHARS_PER_MS, charCount / dt),
          );
          emaCharsPerMs = EMA_ALPHA * instant + (1 - EMA_ALPHA) * emaCharsPerMs;
        }
      }
      lastArrivalAt = nowMs;
    },

    takeSlice(bufferedText: string, nowMs: number) {
      const len = bufferedText.length;
      if (len <= 1) {
        lastTickAt = nowMs;
        return { emit: bufferedText, rest: '' };
      }

      const dt =
        lastTickAt === null
          ? frameMs
          : Math.min(frameMs * 3, Math.max(frameMs * 0.5, nowMs - lastTickAt));
      lastTickAt = nowMs;

      // Proportional drain absorbs bursty arrivals over ~110ms while
      // automatically accelerating when backlog grows large.
      const backlogRate = len / TARGET_SMOOTHING_MS;
      // Blend with a conservative fraction of EMA arrival rate so a small
      // cushion bridges ~100ms network hiccups without stalling or lagging.
      const velocityRate = Math.min(emaCharsPerMs * 0.9, len / (frameMs * 2.5));
      const rate = Math.max(backlogRate, velocityRate);

      let proposed: number;
      if (len <= 2) {
        proposed = 1;
      } else if (len <= 4) {
        proposed = Math.min(len, Math.max(1, Math.round(rate * dt)));
      } else {
        proposed = Math.min(len, Math.max(1, Math.ceil(rate * dt)));
      }

      const end = snapPacedIndex(bufferedText, proposed);
      return {
        emit: bufferedText.slice(0, end),
        rest: bufferedText.slice(end),
      };
    },

    reset() {
      emaCharsPerMs = INITIAL_EMA_CHARS_PER_MS;
      lastArrivalAt = null;
      lastTickAt = null;
    },
  };
}
