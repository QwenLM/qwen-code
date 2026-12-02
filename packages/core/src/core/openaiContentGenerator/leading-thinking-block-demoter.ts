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
  private pending = '';
  private decided = false;
  private unclosed = false;
  private demote = false;
  private hasAnswer = false;
  private answerStart = 0;
  private leadingWhitespace = '';
  private thoughts: string[] = [];
  private currentThought = '';
  private phase: Phase = 'leading';
  private cursor = 0;
  private blockEnd = 0;
  private depth = 0;
  private tagScanOffset = 0;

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

    if (!this.pending && text) {
      debugLogger.debug(
        `leading thinking block: buffering (${text.length} chars)`,
      );
    }
    this.pending += text;
    if (!this.advance(final, blockOnlyIsReasoning)) return [];
    return this.settle();
  }

  /**
   * Flushes at a clean end. `unclosed` reports a leading block that never
   * balanced: the caller turns it into the same protocol leak the converter's
   * final pass raises on a finished stream, rather than releasing the raw tag
   * as prose.
   */
  flush(blockOnlyIsReasoning = false): { parts: Part[]; unclosed: boolean } {
    const parts = this.parse('', true, blockOnlyIsReasoning);
    return { parts, unclosed: this.unclosed };
  }

  hasUnclosedBlock(): boolean {
    return this.unclosed;
  }

  /**
   * Releases buffered text verbatim when the demoter is disabled mid-stream
   * because the turn stopped being content-only.
   */
  release(): string {
    const released = this.pending;
    this.pending = '';
    this.decided = true;
    debugLogger.debug(
      `leading thinking block: released ${released.length} chars before a verdict`,
    );
    return released;
  }

  /**
   * Drops buffered text at a truncated or aborted stream end. The text is not
   * delivered, but the debug log records how much was discarded.
   */
  discard(): number {
    const discarded = this.pending.length;
    this.pending = '';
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
          const thought = this.currentThought;
          this.thoughts.push(thought);
          this.currentThought = '';
          this.phase = 'settled';
          this.cursor = this.blockEnd;
          debugLogger.debug(
            `leading thinking block: closed block ${this.thoughts.length} (${thought.length} chars)`,
          );
          continue;
        }
        if (result === 'need-more') return false;
        if (this.thoughts.length === 0) this.unclosed = true;
        this.decided = true;
        return true;
      }

      const pos = skipWhitespace(this.pending, this.cursor);
      if (pos >= this.pending.length) {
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

      const opening = OPENING_THINKING_TAG_PATTERN.exec(
        this.pending.slice(pos),
      );
      if (opening) {
        if (this.phase === 'leading') {
          this.leadingWhitespace = this.pending.slice(0, pos);
        } else {
          this.appendSeparator(this.pending.slice(this.cursor, pos));
        }
        this.phase = 'inBlock';
        this.depth = 1;
        this.currentThought = '';
        this.tagScanOffset = pos + opening[0].length;
        continue;
      }

      const rest = this.pending.slice(pos);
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
        }
        this.decided = true;
        return true;
      }

      if (this.thoughts.length === 0) {
        this.decided = true;
        return true;
      }

      this.hasAnswer = true;
      this.answerStart = this.blockEnd;
      this.demote = true;
      this.decided = true;
      return true;
    }
  }

  private scanBlock(final: boolean): 'complete' | 'need-more' | 'unclosed' {
    THINKING_TAG_GLOBAL_PATTERN.lastIndex = this.tagScanOffset;
    for (;;) {
      const match = THINKING_TAG_GLOBAL_PATTERN.exec(this.pending);
      if (!match) {
        const partialStart = findPartialTagStart(
          this.pending,
          this.tagScanOffset,
        );
        const end = partialStart ?? this.pending.length;
        this.currentThought += this.pending.slice(this.tagScanOffset, end);
        this.tagScanOffset = end;
        return final ? 'unclosed' : 'need-more';
      }

      this.currentThought += this.pending.slice(
        this.tagScanOffset,
        match.index,
      );
      const closing = match[0].startsWith('</');
      this.depth += closing ? -1 : 1;
      this.tagScanOffset = match.index + match[0].length;
      if (this.depth === 0) {
        this.blockEnd = this.tagScanOffset;
        return 'complete';
      }
      this.currentThought += match[0];
    }
  }

  private appendSeparator(separator: string): void {
    if (!separator) return;
    const last = this.thoughts.length - 1;
    if (last >= 0) this.thoughts[last] += separator;
  }

  private settle(): Part[] {
    const released = this.pending;
    this.pending = '';

    if (this.unclosed || !this.demote) {
      debugLogger.debug(
        `leading thinking block: released ${released.length} chars verbatim` +
          (this.unclosed ? ' (unclosed)' : ''),
      );
      return released ? [{ text: released }] : [];
    }

    const parts: Part[] = [];
    if (this.leadingWhitespace) {
      parts.push({ text: this.leadingWhitespace });
    }
    let thoughtChars = 0;
    for (const thought of this.thoughts) {
      if (thought.length > 0) {
        thoughtChars += thought.length;
        parts.push({ text: thought, thought: true });
      }
    }
    let answerChars = 0;
    if (this.hasAnswer) {
      const answer = released.slice(this.answerStart);
      if (answer) {
        answerChars = answer.length;
        parts.push({ text: answer });
      }
    }
    debugLogger.debug(
      `leading thinking block: demoted ${this.thoughts.length} block(s), ` +
        `${thoughtChars} thought chars, ${answerChars} answer chars`,
    );
    return parts;
  }
}
