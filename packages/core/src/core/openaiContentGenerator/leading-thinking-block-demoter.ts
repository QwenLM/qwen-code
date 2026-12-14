/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { createDebugLogger } from '../../utils/debugLogger.js';
import {
  OPENING_THINKING_TAG_PATTERN,
  THINKING_TAG_GLOBAL_PATTERN,
  canBeOpeningThinkingTagPrefix,
  canBeStandaloneThinkingTagPrefix,
} from './thinking-tag-grammar.js';

const debugLogger = createDebugLogger('LEADING_THINKING_BLOCK_DEMOTER');

/**
 * Mirrors the converter's quarantine cap for an unresolved opening prefix
 * before the first block. Keeping the same threshold means a stream that only
 * ever wrote `<think` followed by whitespace releases on the schedule it always
 * did instead of being held by this detector. A confirmed opening tag is not
 * capped: the converter already holds those until the closing tag or stream
 * end, because production leaks are longer than the prefix cap (issue #6666).
 */
export const MAX_TAG_PREFIX_LENGTH = 128;

type Phase = 'leading' | 'settled' | 'inBlock';

function skipWhitespace(text: string, offset: number): number {
  let index = offset;
  while (index < text.length && /\s/.test(text[index]!)) index++;
  return index;
}

function findPartialTagStart(text: string, offset: number): number | null {
  const start = text.lastIndexOf('<');
  if (start < offset) return null;
  return canBeStandaloneThinkingTagPrefix(text.slice(start)) ? start : null;
}

type FenceRun = { char: '`' | '~'; length: number; rest: string };

function parseFenceRun(line: string): FenceRun | null {
  const match = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!match) return null;
  const run = match[1]!;
  const rest = match[2]!;
  if (run[0] === '`' && rest.includes('`')) return null;
  return { char: run[0] as '`' | '~', length: run.length, rest };
}

/** True while a partial line can still grow into a fence marker. */
function isPotentialFenceLine(line: string): boolean {
  return /^ {0,3}[`~]*$/.test(line);
}

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4,}|\t)/.test(line);
}

type BacktickRun = { index: number; length: number };

function findBacktickRunFrom(
  text: string,
  from: number,
  end: number,
): BacktickRun | null {
  let index = text.indexOf('`', from);
  while (index !== -1 && index < end) {
    const start = index;
    while (index < end && text[index] === '`') index++;
    let unescaped = start;
    while (unescaped < index) {
      let escapes = 0;
      for (let j = unescaped - 1; j >= 0 && text[j] === '\\'; j--) escapes++;
      if (escapes % 2 === 0) break;
      unescaped++;
    }
    if (unescaped < index) {
      return { index: unescaped, length: index - unescaped };
    }
    index = text.indexOf('`', index);
  }
  return null;
}

function findBacktickRun(text: string): BacktickRun | null {
  return findBacktickRunFrom(text, 0, text.length);
}

function findClosingBacktickRun(
  text: string,
  length: number,
): BacktickRun | null {
  const paragraph = /\r?\n[ \t]*\r?\n/.exec(text);
  const end = paragraph ? paragraph.index : text.length;
  let from = 0;
  for (;;) {
    const run = findBacktickRunFrom(text, from, end);
    if (!run) return null;
    if (run.length === length) return run;
    from = run.index + run.length;
    if (from >= end) return null;
  }
}

export class LeadingThinkingBlockDemoter {
  /**
   * Raw input kept only for a verbatim release. Parsing reads `pending`, never
   * this array, so a cons-string flatten of the whole turn is paid once at
   * settle rather than once per delta.
   */
  private rawSegments: string[] = [];
  private rawLength = 0;
  /**
   * Unconsumed tail; bounded by a partial tag or a partial fence line plus the
   * current delta.
   */
  private pending = '';
  private decided = false;
  private unclosed = false;
  /**
   * Set when `unclosed` came from an unresolved opening prefix that a finish
   * chunk already released as visible text. The converter keeps that release
   * behaviour, so `flush()` must not turn the stale verdict back into a leak;
   * a confirmed block that never balanced has no such release and still does.
   */
  private releasedPrefix = false;
  private demote = false;
  private hasAnswer = false;
  private leadingWhitespace: string[] = [];
  private whitespaceRun: string[] = [];
  private thoughts: string[][] = [];
  private currentThought: string[] = [];
  private phase: Phase = 'leading';
  private depth = 0;
  /** Open code fence inside the current block, if any. */
  private fence: { char: '`' | '~'; length: number } | null = null;
  /** Whether the first byte of `pending` sits at the start of a line. */
  private atLineStart = false;
  /** Whether the current line is inside an indented code block. */
  private inIndentedCode = false;
  /** Whether the previously consumed line was blank. */
  private previousLineBlank = false;

  /**
   * Demotes a leading balanced block sequence only once a visible answer
   * follows it. Until then the text is buffered, because a block-only response
   * has to stay visible and cannot be re-classified after emission.
   *
   * `blockOnlyIsReasoning` marks a finish chunk that carries tool calls: such
   * a turn has no visible answer, but its completed blocks are still reasoning
   * rather than answer prose.
   */
  parse(text: string, final: boolean, blockOnlyIsReasoning = false): Part[] {
    if (this.decided) {
      return text ? [{ text }] : [];
    }

    if (text) {
      this.rawSegments.push(text);
      this.rawLength += text.length;
      this.pending += text;
      if (this.rawSegments.length === 1) {
        debugLogger.debug(
          `leading thinking block: buffering (${text.length} chars)`,
        );
      }
    }

    if (!this.advance(final, blockOnlyIsReasoning)) return [];
    return this.settle();
  }

  /**
   * Flushes at a clean end. `unclosed` reports a leading block that never
   * balanced: the caller turns it into the same protocol leak the converter's
   * final pass raises on a finished stream, rather than releasing the raw tag
   * as prose. A prefix a finish chunk already released, though, is settled:
   * re-reading its old verdict here would reject a turn whose bytes were
   * already delivered.
   */
  flush(blockOnlyIsReasoning = false): { parts: Part[]; unclosed: boolean } {
    if (this.decided) {
      return { parts: [], unclosed: this.unclosed && !this.releasedPrefix };
    }
    const parts = this.parse('', true, blockOnlyIsReasoning);
    return { parts, unclosed: this.unclosed };
  }

  hasUnclosedBlock(): boolean {
    return this.unclosed;
  }

  /** True when a final parse leaves a leak that must be raised, not delivered. */
  shouldLeak(): boolean {
    return this.unclosed && !this.releasedPrefix;
  }

  /** True once the buffer has reached a verdict. */
  isDecided(): boolean {
    return this.decided;
  }

  /**
   * True once a block is closed and no partial tag is waiting for more bytes,
   * so a block-only hold can be delivered as reasoning without an answer.
   */
  canSettleBlockOnly(): boolean {
    return this.phase === 'settled' && this.pending === '';
  }

  /** True while a confirmed block is open and not yet closed. */
  hasOpenBlock(): boolean {
    return !this.decided && this.phase === 'inBlock';
  }

  /** True when at least one block is closed and no answer has arrived yet. */
  isSettledBlock(): boolean {
    return !this.decided && this.phase === 'settled';
  }

  /** True while the tail is a partial tag that can still resolve. */
  hasPendingTagPrefix(): boolean {
    return (
      !this.decided &&
      this.pending.trimStart().length > 0 &&
      canBeStandaloneThinkingTagPrefix(this.pending)
    );
  }

  /** True while the buffer holds only an undecided leading prefix. */
  hasLeadingPrefix(): boolean {
    return (
      !this.decided && this.phase === 'leading' && this.thoughts.length === 0
    );
  }

  /**
   * Releases an unresolved leading prefix verbatim at a tagged-thinking
   * takeover. No arriving text can resolve it there, and the earlier bytes are
   * ordinary prose rather than reason to fail the turn. Returns `undefined`
   * when the buffer holds anything else, so the caller settles it as reasoning.
   */
  releaseLeadingPrefix(): string | undefined {
    if (!this.hasLeadingPrefix()) return undefined;
    const released = this.rawSegments.join('');
    this.rawSegments = [];
    this.rawLength = 0;
    this.pending = '';
    this.whitespaceRun = [];
    this.leadingWhitespace = [];
    this.fence = null;
    this.inIndentedCode = false;
    this.previousLineBlank = false;
    this.atLineStart = false;
    this.decided = true;
    debugLogger.debug(
      `leading thinking block: released prefix ${released.length} chars at a reasoning takeover`,
    );
    return released;
  }

  /**
   * Drops buffered text at a truncated or aborted stream end. The text is not
   * delivered, but the debug log records how much was discarded.
   */
  discard(): number {
    const discarded = this.rawLength;
    this.rawSegments = [];
    this.rawLength = 0;
    this.pending = '';
    this.whitespaceRun = [];
    this.fence = null;
    this.inIndentedCode = false;
    this.previousLineBlank = false;
    this.atLineStart = false;
    this.decided = true;
    debugLogger.debug(
      `leading thinking block: discarded ${discarded} chars on a truncated or aborted stream`,
    );
    return discarded;
  }

  /** Returns true once the buffer has reached a verdict. */
  private advance(final: boolean, blockOnlyIsReasoning: boolean): boolean {
    for (;;) {
      if (this.phase === 'inBlock') {
        const result = this.scanBlock(final);
        if (result === 'complete') {
          this.thoughts.push(this.currentThought);
          this.currentThought = [];
          this.phase = 'settled';
          debugLogger.debug(
            `leading thinking block: closed block ${this.thoughts.length}`,
          );
          continue;
        }
        if (result === 'need-more') return false;
        if (this.thoughts.length === 0) this.unclosed = true;
        this.decided = true;
        return true;
      }

      const wsEnd = skipWhitespace(this.pending, 0);
      if (wsEnd > 0) {
        this.whitespaceRun.push(this.pending.slice(0, wsEnd));
        this.pending = this.pending.slice(wsEnd);
      }
      if (!this.pending) {
        if (!final) return false;
        if (blockOnlyIsReasoning && this.thoughts.length > 0) {
          this.demote = true;
          debugLogger.debug(
            'leading thinking block: demoting block-only content on a tool-call finish',
          );
        }
        this.decided = true;
        return true;
      }

      const opening = OPENING_THINKING_TAG_PATTERN.exec(this.pending);
      if (opening) {
        if (this.phase === 'leading') {
          for (const run of this.whitespaceRun) {
            this.leadingWhitespace.push(run);
          }
        } else {
          this.appendSeparator(this.whitespaceRun.join(''));
        }
        this.whitespaceRun = [];
        this.pending = this.pending.slice(opening[0].length);
        this.phase = 'inBlock';
        this.depth = 1;
        this.currentThought = [];
        this.fence = null;
        this.inIndentedCode = false;
        this.previousLineBlank = false;
        this.atLineStart = true;
        continue;
      }

      const rest = this.pending;
      if (canBeOpeningThinkingTagPrefix(rest)) {
        if (
          !final &&
          this.phase === 'leading' &&
          rest.length > MAX_TAG_PREFIX_LENGTH
        ) {
          debugLogger.debug(
            `leading thinking block: released unresolved prefix (${rest.length} chars)`,
          );
          this.decided = true;
          return true;
        }
        if (!final) return false;
        if (this.thoughts.length === 0) {
          this.unclosed = true;
          this.releasedPrefix = true;
        }
        this.decided = true;
        return true;
      }

      if (this.thoughts.length === 0) {
        this.decided = true;
        return true;
      }

      this.hasAnswer = true;
      this.demote = true;
      this.decided = true;
      return true;
    }
  }

  private scanBlock(final: boolean): 'complete' | 'need-more' | 'unclosed' {
    for (;;) {
      if (this.atLineStart) {
        if (this.inIndentedCode) {
          const code = this.scanIndentedCodeLine(final);
          if (code === 'need-more') return 'need-more';
          if (code === 'consumed') continue;
        }
        const fenceLine = this.scanFenceLine(final);
        if (fenceLine === 'need-more') return 'need-more';
        if (fenceLine === 'consumed') continue;
        const codeLine = this.scanIndentedCodeLine(final);
        if (codeLine === 'need-more') return 'need-more';
        if (codeLine === 'consumed') continue;
      }

      if (this.fence) {
        const newline = this.pending.indexOf('\n');
        if (newline === -1) {
          if (this.pending) {
            this.currentThought.push(this.pending);
            this.pending = '';
          }
          this.atLineStart = false;
          return final ? 'unclosed' : 'need-more';
        }
        this.consumeLineAsBody();
        continue;
      }

      const newline = this.pending.indexOf('\n');
      const head =
        newline === -1 ? this.pending : this.pending.slice(0, newline + 1);
      const backtick = findBacktickRun(head);
      THINKING_TAG_GLOBAL_PATTERN.lastIndex = 0;
      const tag = THINKING_TAG_GLOBAL_PATTERN.exec(head);

      if (
        backtick &&
        (tag === null || backtick.index < tag.index) &&
        (newline === -1 || backtick.index < newline)
      ) {
        const runEnd = backtick.index + backtick.length;
        if (runEnd === this.pending.length) {
          if (!final) {
            if (backtick.index > 0) {
              this.currentThought.push(this.pending.slice(0, backtick.index));
            }
            this.pending = this.pending.slice(backtick.index);
            this.atLineStart = false;
            return 'need-more';
          }
          this.currentThought.push(this.pending.slice(0, runEnd));
          this.pending = this.pending.slice(runEnd);
          this.atLineStart = false;
          continue;
        }

        const tail = this.pending.slice(runEnd);
        const closing = findClosingBacktickRun(tail, backtick.length);
        if (!closing) {
          this.currentThought.push(this.pending.slice(0, runEnd));
          this.pending = this.pending.slice(runEnd);
          this.atLineStart = false;
          continue;
        }

        const spanEnd = runEnd + closing.index + closing.length;
        if (spanEnd === this.pending.length && !final) {
          if (backtick.index > 0) {
            this.currentThought.push(this.pending.slice(0, backtick.index));
          }
          this.pending = this.pending.slice(backtick.index);
          this.atLineStart = false;
          return 'need-more';
        }
        this.currentThought.push(this.pending.slice(0, spanEnd));
        this.pending = this.pending.slice(spanEnd);
        this.atLineStart = false;
        continue;
      }

      if (tag && (newline === -1 || tag.index < newline)) {
        const body = this.pending.slice(0, tag.index);
        if (body) this.currentThought.push(body);
        const closing = tag[0].startsWith('</');
        this.depth += closing ? -1 : 1;
        this.pending = this.pending.slice(tag.index + tag[0].length);
        this.atLineStart = false;
        if (this.depth === 0) return 'complete';
        this.currentThought.push(tag[0]);
        continue;
      }

      if (newline !== -1) {
        this.consumeLineAsBody();
        continue;
      }

      if (final) {
        if (this.pending) {
          this.currentThought.push(this.pending);
          this.pending = '';
        }
        this.atLineStart = false;
        return 'unclosed';
      }

      const partialStart = findPartialTagStart(this.pending, 0);
      const end = partialStart ?? this.pending.length;
      if (end > 0) this.currentThought.push(this.pending.slice(0, end));
      this.pending =
        partialStart === null ? '' : this.pending.slice(partialStart);
      this.atLineStart = false;
      return 'need-more';
    }
  }

  private scanIndentedCodeLine(
    final: boolean,
  ): 'consumed' | 'not-code' | 'need-more' {
    const newline = this.pending.indexOf('\n');
    const complete = newline !== -1;
    const rawLine = complete ? this.pending.slice(0, newline) : this.pending;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (this.inIndentedCode) {
      if (!isIndentedCodeLine(line) && /\S/.test(line)) {
        this.inIndentedCode = false;
        return 'not-code';
      }
      if (!complete && !final) return 'need-more';
      this.consumeLineAsBody();
      return 'consumed';
    }
    if (!isIndentedCodeLine(line) || !this.previousLineBlank) {
      return 'not-code';
    }
    if (!complete && !final) return 'need-more';
    this.consumeLineAsBody();
    this.inIndentedCode = true;
    return 'consumed';
  }

  /**
   * Handles a line that starts at `pending[0]`. Fence markers only count at the
   * start of a line, and a closing tag inside a fenced region is literal.
   */
  private scanFenceLine(
    final: boolean,
  ): 'consumed' | 'not-fence' | 'need-more' {
    const newline = this.pending.indexOf('\n');
    const complete = newline !== -1;
    const rawLine = complete ? this.pending.slice(0, newline) : this.pending;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const run = parseFenceRun(line);

    if (this.fence) {
      const sameFence =
        run !== null &&
        run.char === this.fence.char &&
        run.length >= this.fence.length &&
        /^[ \t\r]*$/.test(run.rest);
      if (sameFence && (complete || final)) {
        this.consumeLineAsBody();
        this.fence = null;
        this.inIndentedCode = false;
        this.previousLineBlank = false;
        return 'consumed';
      }
      if (!complete && !final) {
        const couldClose =
          isPotentialFenceLine(line) ||
          (run !== null &&
            run.char === this.fence.char &&
            /^[ \t\r]*$/.test(run.rest));
        if (couldClose) return 'need-more';
      }
      this.consumeLineAsBody();
      return 'consumed';
    }

    if (run) {
      if (!complete && !final) return 'need-more';
      this.consumeLineAsBody();
      this.fence = { char: run.char, length: run.length };
      return 'consumed';
    }
    if (!complete && !final && isPotentialFenceLine(line)) return 'need-more';
    return 'not-fence';
  }

  private consumeLineAsBody(): void {
    const newline = this.pending.indexOf('\n');
    const lineText =
      newline === -1 ? this.pending : this.pending.slice(0, newline);
    const normalized = lineText.endsWith('\r')
      ? lineText.slice(0, -1)
      : lineText;
    this.previousLineBlank = !/\S/.test(normalized);

    if (newline === -1) {
      if (this.pending) this.currentThought.push(this.pending);
      this.pending = '';
      this.atLineStart = false;
      return;
    }
    this.currentThought.push(this.pending.slice(0, newline + 1));
    this.pending = this.pending.slice(newline + 1);
    this.atLineStart = true;
  }

  private appendSeparator(separator: string): void {
    if (!separator) return;
    const last = this.thoughts.length - 1;
    if (last >= 0) this.thoughts[last].push(separator);
  }

  private settle(): Part[] {
    if (this.unclosed && !this.releasedPrefix) {
      const dropped = this.rawLength;
      this.rawSegments = [];
      this.rawLength = 0;
      this.pending = '';
      this.whitespaceRun = [];
      this.leadingWhitespace = [];
      this.thoughts = [];
      this.fence = null;
      this.inIndentedCode = false;
      this.previousLineBlank = false;
      this.atLineStart = false;
      debugLogger.debug(
        `leading thinking block: dropped ${dropped} chars (unclosed)`,
      );
      return [];
    }

    if (this.unclosed || !this.demote) {
      const released = this.rawSegments.join('');
      const length = this.rawLength;
      this.rawSegments = [];
      this.rawLength = 0;
      this.pending = '';
      this.whitespaceRun = [];
      this.leadingWhitespace = [];
      this.thoughts = [];
      this.fence = null;
      this.inIndentedCode = false;
      this.previousLineBlank = false;
      this.atLineStart = false;
      debugLogger.debug(
        `leading thinking block: released ${length} chars verbatim` +
          (this.unclosed ? ' (unclosed)' : ''),
      );
      return released ? [{ text: released }] : [];
    }

    const parts: Part[] = [];
    const leading = this.leadingWhitespace.join('');
    if (leading) parts.push({ text: leading });

    let thoughtChars = 0;
    for (const segments of this.thoughts) {
      const thought = segments.join('');
      if (thought) {
        thoughtChars += thought.length;
        parts.push({ text: thought, thought: true });
      }
    }
    const blockCount = this.thoughts.length;

    let answerChars = 0;
    if (this.hasAnswer) {
      const answer = this.whitespaceRun.join('') + this.pending;
      if (answer) {
        answerChars = answer.length;
        parts.push({ text: answer });
      }
    }

    this.rawSegments = [];
    this.rawLength = 0;
    this.pending = '';
    this.whitespaceRun = [];
    this.leadingWhitespace = [];
    this.thoughts = [];
    this.fence = null;
    this.inIndentedCode = false;
    this.previousLineBlank = false;
    this.atLineStart = false;
    debugLogger.debug(
      `leading thinking block: demoted ${blockCount} block(s), ` +
        `${thoughtChars} thought chars, ${answerChars} answer chars`,
    );
    return parts;
  }
}
