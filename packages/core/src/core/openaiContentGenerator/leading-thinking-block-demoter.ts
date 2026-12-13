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

export class LeadingThinkingBlockDemoter {
  /**
   * Raw input kept only for a verbatim release. Parsing reads `pending`, never
   * this array, so a cons-string flatten of the whole turn is paid once at
   * settle rather than once per delta.
   */
  private rawSegments: string[] = [];
  private rawLength = 0;
  /** Unconsumed tail; bounded by a partial tag plus the current delta. */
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

  /** True while the tail is an incomplete closing thinking tag. */
  hasPartialClosingTag(): boolean {
    return (
      !this.decided &&
      this.phase === 'inBlock' &&
      this.pending.trimStart().startsWith('</')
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
    THINKING_TAG_GLOBAL_PATTERN.lastIndex = 0;
    let last = 0;
    for (;;) {
      const match = THINKING_TAG_GLOBAL_PATTERN.exec(this.pending);
      if (!match) break;

      const body = this.pending.slice(last, match.index);
      if (body) this.currentThought.push(body);
      const closing = match[0].startsWith('</');
      this.depth += closing ? -1 : 1;
      last = match.index + match[0].length;
      if (this.depth === 0) {
        this.pending = this.pending.slice(last);
        return 'complete';
      }
      this.currentThought.push(match[0]);
    }

    const partialStart = findPartialTagStart(this.pending, last);
    const end = partialStart ?? this.pending.length;
    if (end > last) {
      this.currentThought.push(this.pending.slice(last, end));
    }
    this.pending =
      partialStart === null ? '' : this.pending.slice(partialStart);
    return final ? 'unclosed' : 'need-more';
  }

  private appendSeparator(separator: string): void {
    if (!separator) return;
    const last = this.thoughts.length - 1;
    if (last >= 0) this.thoughts[last].push(separator);
  }

  private settle(): Part[] {
    if (this.unclosed || !this.demote) {
      const released = this.rawSegments.join('');
      const length = this.rawLength;
      this.rawSegments = [];
      this.rawLength = 0;
      this.pending = '';
      this.whitespaceRun = [];
      this.leadingWhitespace = [];
      this.thoughts = [];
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
    debugLogger.debug(
      `leading thinking block: demoted ${blockCount} block(s), ` +
        `${thoughtChars} thought chars, ${answerChars} answer chars`,
    );
    return parts;
  }
}
