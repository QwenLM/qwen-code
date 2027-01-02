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

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});

/**
 * If an ANSI escape sequence starts at `escIdx` (where `text[escIdx] === '\x1b'`),
 * returns its exclusive end index; otherwise returns `-1`.
 * Handles ECMA-48 CSI (both semicolon and colon parameter forms), OSC (BEL/ST),
 * DCS/SOS/PM/APC (ST), charset designators (`ESC ( B`), and 2-byte ESC sequences.
 */
function findAnsiSequenceEnd(text: string, escIdx: number): number {
  const len = text.length;
  if (escIdx < 0 || escIdx + 1 >= len) return -1;
  const next = text.charCodeAt(escIdx + 1);

  // CSI: ESC [ <param 0x30-0x3F>* <intermediate 0x20-0x2F>* <final 0x40-0x7E>
  if (next === 0x5b) {
    let i = escIdx + 2;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c >= 0x30 && c <= 0x3f) {
        i++;
      } else {
        break;
      }
    }
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c >= 0x20 && c <= 0x2f) {
        i++;
      } else {
        break;
      }
    }
    if (i < len) {
      const finalByte = text.charCodeAt(i);
      if (finalByte >= 0x40 && finalByte <= 0x7e) {
        return i + 1;
      }
    }
    return -1;
  }

  // OSC: ESC ] ... (BEL | ESC \)
  if (next === 0x5d) {
    for (let i = escIdx + 2; i < len; i++) {
      const c = text.charCodeAt(i);
      if (c === 0x07) return i + 1;
      if (c === 0x1b && i + 1 < len && text.charCodeAt(i + 1) === 0x5c) {
        return i + 2;
      }
    }
    return -1;
  }

  // DCS (P), SOS (X), PM (^), APC (_): terminated by ST (ESC \)
  if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
    for (let i = escIdx + 2; i + 1 < len; i++) {
      if (text.charCodeAt(i) === 0x1b && text.charCodeAt(i + 1) === 0x5c) {
        return i + 2;
      }
    }
    return -1;
  }

  // nF / charset designators: ESC <0x20-0x2F>+ <0x30-0x7E> (e.g. ESC ( B)
  if (next >= 0x20 && next <= 0x2f) {
    let i = escIdx + 2;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c >= 0x20 && c <= 0x2f) {
        i++;
      } else {
        break;
      }
    }
    if (i < len) {
      const finalByte = text.charCodeAt(i);
      if (finalByte >= 0x30 && finalByte <= 0x7e) {
        return i + 1;
      }
    }
    return -1;
  }

  // 2-byte ESC sequence (Fp / Fe / Fs): ESC <0x30-0x7E>
  if (next >= 0x30 && next <= 0x7e) {
    return escIdx + 2;
  }

  return -1;
}

/**
 * Snaps `end` forward to the nearest UAX #29 extended grapheme cluster boundary
 * so surrogate pairs, CRLF, ZWJ emoji sequences, skin-tone modifiers, flags,
 * keycaps, combining marks, and Indic/Arabic clusters are never split.
 */
function snapToGraphemeBoundary(text: string, end: number): number {
  const len = text.length;
  if (end <= 0 || end >= len) return Math.min(len, Math.max(0, end));

  // For long strings, find a safe ASCII boundary at least 64 code units before
  // `end` (excluding '\r' and '\x1b') so segmentation stays O(1).
  let winStart = 0;
  if (end > 256) {
    const searchFrom = Math.max(0, end - 64);
    for (let i = searchFrom; i > 0; i--) {
      const code = text.charCodeAt(i - 1);
      if (code === 0x0a || code === 0x20) {
        winStart = i;
        break;
      }
    }
  }
  const winEnd = Math.min(len, end + 64);
  const localEnd = end - winStart;
  const slice =
    winStart === 0 && winEnd === len ? text : text.slice(winStart, winEnd);

  for (const seg of graphemeSegmenter.segment(slice)) {
    const segStart = seg.index;
    const segEnd = segStart + seg.segment.length;
    if (segEnd === localEnd) {
      return end;
    }
    if (segStart < localEnd && segEnd > localEnd) {
      return Math.min(len, winStart + segEnd);
    }
    if (segStart >= localEnd) {
      break;
    }
  }

  return end;
}

/**
 * Snaps a proposed slice length forward so we never tear extended grapheme
 * clusters (surrogate pairs, `\r\n`, ZWJ emoji, skin-tone/flag/keycap/Indic/
 * Arabic clusters, combining marks) or ANSI escape sequences (CSI/OSC/DCS/ESC).
 */
export function snapPacedIndex(text: string, proposedEnd: number): number {
  const len = text.length;
  if (proposedEnd <= 0) return 0;
  if (proposedEnd >= len) return len;

  let end = proposedEnd;
  for (let pass = 0; pass < 4 && end < len; pass++) {
    const prev = end;

    // 1. Never cut inside an ANSI escape sequence.
    const escIdx = text.lastIndexOf('\x1b', end - 1);
    if (escIdx !== -1 && escIdx < end) {
      const ansiEnd = findAnsiSequenceEnd(text, escIdx);
      if (ansiEnd > end) {
        end = Math.min(len, ansiEnd);
      }
    }

    // 2. Never cut inside a Unicode extended grapheme cluster.
    if (end < len) {
      end = snapToGraphemeBoundary(text, end);
    }

    if (end === prev) break;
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
