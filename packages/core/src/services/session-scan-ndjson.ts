/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared NDJSON framing for the Rust session-scan helper's streaming
 * subcommands. Every scanner drives this one machine so the framing rules
 * (line assembly, byte/char ceiling, empty-line flood, header..done envelope,
 * duplicate-record rejection) live in a single place; each op supplies only its
 * own record parser and its own violation policy.
 */

export type SessionScanFrame<T> =
  | { kind: 'header' }
  | { kind: 'done' }
  | { kind: 'record'; key: string; record: T };

export interface SessionScanNdjsonOptions<T> {
  /**
   * Parses one already-unframed line. Returning `undefined` is a protocol
   * violation; the op owns its payload shape and its `version` check.
   */
  parseFrame: (line: string) => SessionScanFrame<T> | undefined;
  /** Receives each accepted record in arrival order. */
  onRecord: (key: string, record: T, lineChars: number) => void;
  /** Invoked once, on the first violation. The machine latches and stops. */
  onViolation: (reason: string) => void;
  /**
   * Keys already delivered. Owned by the caller because the streaming scanners
   * reuse it to replay only undelivered targets through the one-shot path.
   */
  seenKeys: Set<string>;
  /** Per-accepted-frame progress signal (one-shot inactivity watchdog). */
  onProgress?: () => void;
  /** External stop guard (settled / aborted) checked before any work. */
  isStopped?: () => boolean;
  /** Line ceiling in UTF-16 code units. Mutually exclusive with maxLineBytes. */
  maxLineChars?: number;
  /** Line ceiling in UTF-8 bytes. Mutually exclusive with maxLineChars. */
  maxLineBytes?: number;
  /**
   * `cumulative` counts every empty line for the whole stream, `consecutive`
   * resets on any non-empty line.
   */
  emptyLinePolicy: 'cumulative' | 'consecutive';
  maxEmptyLines: number;
}

export interface SessionScanNdjsonMachine {
  /** Feeds decoded stdout text; splits strictly on `\n`. */
  pushText: (text: string) => void;
  /** Feeds one already-delimited line (readline-driven callers). */
  pushLine: (line: string) => void;
  /** Flushes an unterminated trailing line at stream end. */
  finish: () => void;
  readonly sawHeader: boolean;
  readonly sawDone: boolean;
  readonly invalid: boolean;
}

export function createSessionScanNdjsonMachine<T>(
  options: SessionScanNdjsonOptions<T>,
): SessionScanNdjsonMachine {
  const {
    parseFrame,
    onRecord,
    onViolation,
    seenKeys,
    onProgress,
    isStopped,
    maxLineChars,
    maxLineBytes,
    emptyLinePolicy,
    maxEmptyLines,
  } = options;

  let sawHeader = false;
  let sawDone = false;
  let invalid = false;
  let emptyLines = 0;
  let pending = '';
  let pendingSize = 0;

  // Two measurement points, deliberately: `pushText` measures the raw segment
  // before the trailing `\r` is stripped (it must bound the buffer before
  // assembling, and the scanners it replaced counted the `\r` too), while
  // `handleLine` measures the stripped line. They can differ by one byte on a
  // CRLF line at exactly the ceiling; the assembly check is the binding one and
  // is the stricter of the two. Only `pushLine` callers see the second check
  // alone, and none of them sets a ceiling.
  //
  // Both measures assume chunks end on a code point boundary, which every
  // caller guarantees by feeding `StringDecoder` output. A chunk that splits a
  // surrogate pair is out of contract for the byte measure: each lone half
  // counts as 3 bytes, so such a line can be rejected at an exact byte cap.
  // Reassembly itself is unaffected — string concatenation restores the pair.
  const measure = (text: string): number =>
    maxLineBytes !== undefined ? Buffer.byteLength(text, 'utf8') : text.length;
  const ceiling = maxLineBytes ?? maxLineChars;

  const stopped = (): boolean => invalid || (isStopped?.() ?? false);

  const violate = (reason: string): void => {
    // Latch before notifying: a policy callback may re-enter the machine.
    invalid = true;
    onViolation(reason);
  };

  const handleLine = (rawLine: string): void => {
    if (stopped()) return;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      emptyLines += 1;
      if (emptyLines > maxEmptyLines) violate('empty-line flood');
      return;
    }
    if (emptyLinePolicy === 'consecutive') emptyLines = 0;
    if (ceiling !== undefined && measure(line) > ceiling) {
      violate('line exceeded byte/char cap');
      return;
    }
    const frame = parseFrame(line);
    if (!frame) {
      violate('malformed frame');
      return;
    }
    if (!sawHeader) {
      if (frame.kind !== 'header') {
        violate('first frame is not header');
        return;
      }
      sawHeader = true;
      onProgress?.();
      return;
    }
    if (frame.kind === 'header') {
      violate('duplicate header frame');
      return;
    }
    if (frame.kind === 'done') {
      if (sawDone) {
        violate('duplicate done frame');
        return;
      }
      sawDone = true;
      onProgress?.();
      return;
    }
    if (sawDone) {
      violate('record after done');
      return;
    }
    if (seenKeys.has(frame.key)) {
      violate('duplicate record key');
      return;
    }
    seenKeys.add(frame.key);
    onRecord(frame.key, frame.record, line.length);
    onProgress?.();
  };

  // Split strictly on `\n`, never via `readline`: raw U+2028 / U+2029 must not
  // bisect a frame, and a multi-byte character split across chunks has to
  // decode intact (callers feed `StringDecoder` output). Measuring the ceiling
  // in bytes keeps it a true byte ceiling for ASCII and multi-byte text alike.
  // The pending size is accumulated per piece so a long line arriving in many
  // chunks stays O(chunk) instead of re-measuring the whole prefix each time.
  const pushText = (text: string): void => {
    if (stopped()) return;
    let offset = 0;
    while (offset < text.length) {
      const nl = text.indexOf('\n', offset);
      if (nl === -1) {
        const tail = text.slice(offset);
        const tailSize = ceiling === undefined ? 0 : measure(tail);
        if (ceiling !== undefined && pendingSize + tailSize > ceiling) {
          violate('unterminated line exceeded byte/char cap');
          return;
        }
        pending += tail;
        pendingSize += tailSize;
        return;
      }
      const segment = text.slice(offset, nl);
      const segmentSize = ceiling === undefined ? 0 : measure(segment);
      if (ceiling !== undefined && pendingSize + segmentSize > ceiling) {
        violate('line exceeded byte/char cap');
        return;
      }
      const line = pending ? pending + segment : segment;
      pending = '';
      pendingSize = 0;
      handleLine(line);
      if (stopped()) return;
      offset = nl + 1;
    }
  };

  const finish = (): void => {
    if (!pending || stopped()) return;
    const tail = pending;
    pending = '';
    pendingSize = 0;
    handleLine(tail);
  };

  return {
    pushText,
    pushLine: handleLine,
    finish,
    get sawHeader() {
      return sawHeader;
    },
    get sawDone() {
      return sawDone;
    },
    get invalid() {
      return invalid;
    },
  };
}
