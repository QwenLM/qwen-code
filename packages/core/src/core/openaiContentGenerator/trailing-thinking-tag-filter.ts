/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MarkdownLiteralContextTracker,
  measureLeadingIndent,
} from '../markdown-literal-context.js';

const CLOSING_TAG_LINE = /\r?\n[ \t]*<\/(think|thinking)[ \t]*>[ \t\r\n]*$/i;
/**
 * Any already-released thinking tag (opening or closing) makes a later
 * standalone closing tag ambiguous. Unresolved opener prefixes (`<t`..`<thinkin`)
 * stay excluded so `converter.ts` quarantine can still claim them.
 */
const RELEASED_THINKING_TAG = /<\/?think(?:ing)?[\s>]/i;
const MAX_PENDING_LENGTH = 128;
/**
 * Rolling window over released text. Wide enough to hold `</thinking>` plus a
 * trailing delimiter split across calls, so the ambiguity latch does not depend
 * on where the provider cut the SSE deltas.
 */
const EMITTED_TAIL_LENGTH = 16;

export class TrailingThinkingTagFilter {
  private pending = '';
  private hasVisibleText = false;
  private thinkingTagSeen = false;
  private emittedTail = '';
  private readonly markdownContext = new MarkdownLiteralContextTracker({
    allowBareType6Eol: false,
  });
  sanitizedTagName?: 'think' | 'thinking';

  parse(text: string, final: boolean, completed: boolean): string {
    // Once an earlier literal thinking tag was released, every call releases everything.
    if (this.thinkingTagSeen) return this.releaseAll(this.pending + text);

    this.pending += text;

    const closing = CLOSING_TAG_LINE.exec(this.pending);
    let candidateStart = closing?.index ?? this.pending.lastIndexOf('\n');
    if (!closing && this.pending.endsWith('\r')) {
      // The hold cannot depend on `candidateStart` still being -1: once the
      // answer has an earlier line break it comes from `lastIndexOf('\n')`,
      // and the `\r` is then released into the delivered prose.
      candidateStart = Math.max(candidateStart, this.pending.length - 1);
    } else if (
      !closing &&
      candidateStart > 0 &&
      this.pending[candidateStart - 1] === '\r'
    ) {
      candidateStart--;
    }
    if (!closing && candidateStart >= 0) {
      const candidate = this.pending.slice(candidateStart).trimStart();
      if (
        !['</think>', '</thinking>'].some((tag) =>
          tag.startsWith(candidate.toLowerCase()),
        ) &&
        !/^<\/(?:think|thinking)[ \t]*>?[ \t\r\n]*$/i.test(candidate)
      ) {
        candidateStart = -1;
      }
    }

    const prefix =
      candidateStart >= 0
        ? this.pending.slice(0, candidateStart)
        : this.pending;
    // Earlier, already-released thinking markup makes a later suffix ambiguous.
    // Test over a cumulative view of released text plus this call's prefix --
    // never the withheld candidate itself. When a candidate is present, its
    // leading line break terminates any `<think` / `<thinking` at the end of `prefix`.
    const thinkingBoundary = candidateStart >= 0 ? '\n' : '';
    this.thinkingTagSeen ||= RELEASED_THINKING_TAG.test(
      this.emittedTail + prefix + thinkingBoundary,
    );

    let inLiteralContext = false;
    const candidateEligibleShape =
      !this.thinkingTagSeen &&
      candidateStart >= 0 &&
      (this.hasVisibleText || /\S/.test(prefix)) &&
      this.pending.length - candidateStart <= MAX_PENDING_LENGTH;

    if (candidateEligibleShape) {
      const candidate = this.pending.slice(candidateStart);
      const probe = this.markdownContext.clone();
      probe.feed(prefix);
      const nlLen = candidate.startsWith('\r\n') ? 2 : 1;
      probe.feed('\n');
      const candidateBody = candidate.slice(nlLen);
      const candidateIndent = measureLeadingIndent(candidateBody);
      inLiteralContext = probe.isLineInLiteralContext(
        candidateIndent,
        /\S/.test(candidateBody),
      );
    }

    const eligible = candidateEligibleShape && !inLiteralContext;
    if (eligible && (!final || (completed && closing))) {
      if (final && closing) {
        this.sanitizedTagName = closing[1]!.toLowerCase() as
          | 'think'
          | 'thinking';
      }
      this.pending = final ? '' : this.pending.slice(candidateStart);
      this.hasVisibleText ||= /\S/.test(prefix);
      this.noteReleased(prefix);
      return prefix;
    }

    const result = this.pending;
    this.pending = '';
    // This release hands back a region the check above never saw (the eligible
    // branch only sees `prefix`), so a released thinking tag here must arm the
    // latch too: otherwise identical bytes keep or lose their closer by framing.
    this.thinkingTagSeen ||= RELEASED_THINKING_TAG.test(
      this.emittedTail + result,
    );
    this.hasVisibleText ||= /\S/.test(result);
    this.noteReleased(result);
    return result;
  }

  /**
   * Hands back a hold that is entirely whitespace. A tagged-thinking takeover
   * stops calling this filter for the rest of the turn, so whitespace it still
   * holds would otherwise be stranded -- and whitespace is model output. A
   * held tag fragment is deliberately left alone: draining it would leak the
   * fragment as prose.
   */
  drainWhitespace(): string {
    if (!/^\s+$/.test(this.pending)) return '';
    const held = this.pending;
    this.pending = '';
    this.noteReleased(held);
    return held;
  }

  private releaseAll(text: string): string {
    this.pending = '';
    this.hasVisibleText ||= /\S/.test(text);
    this.noteReleased(text);
    return text;
  }

  /**
   * Records text this filter has handed to the consumer. Only released text is
   * fed here: a withheld candidate must never advance Markdown block state or
   * arm the thinking-tag latch, or ordinary stripping would disable itself.
   */
  private noteReleased(text: string): void {
    if (!text) return;
    this.markdownContext.feed(text);
    this.emittedTail = (this.emittedTail + text).slice(-EMITTED_TAIL_LENGTH);
  }
}
