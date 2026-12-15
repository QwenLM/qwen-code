/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Candidate,
  Content,
  GenerateContentResponse,
  Part,
} from '@google/genai';
import { sameResponsesMessage } from '../utils/responses-message.js';

const TASK_NOTIFICATION_TAG = 'task-notification';

const TASK_NOTIFICATION_CHILD_TAGS = new Set([
  'task-id',
  'tool-use-id',
  'kind',
  'status',
  'event-count',
  'summary',
  'command',
  'cwd',
  'pid',
  'exit-code',
  'remaining',
  'all-terminal',
  'result',
  'result-truncated',
  'output-tail',
  'output-file',
  'usage',
  'total_tokens',
  'tool_uses',
  'duration_ms',
  'follow-up',
  'failures',
  'reported-failures',
  'recovery',
  'diagnostics',
]);

const SINGLE_LINE_CHILD_TAGS = new Set([
  'task-id',
  'tool-use-id',
  'kind',
  'status',
  'event-count',
  'cwd',
  'pid',
  'exit-code',
  'remaining',
  'all-terminal',
  'output-file',
  'total_tokens',
  'tool_uses',
  'duration_ms',
]);

const MAX_HOLD_CHARS = 16 * 1024;

type CandidateClassification =
  | { kind: 'prefix' }
  | { kind: 'complete' }
  | { kind: 'complete-line'; consumedBodyLength: number }
  | { kind: 'invalid' };

function isAllowedTagPrefix(
  partial: string,
  atStart: boolean,
  sawEnvelopeOpen: boolean,
): boolean {
  if (!partial.startsWith('<')) return false;
  if (partial === '<' || partial === '</') return true;
  if (/[\r\n]/.test(partial) || partial.indexOf('<', 1) !== -1) return false;

  const isClosing = partial.startsWith('</');
  const rest = partial.slice(isClosing ? 2 : 1);
  const sepMatch = /[ \t/]/.exec(rest);

  if (!sepMatch) {
    const lower = rest.toLowerCase();
    if (!/^[a-z][a-z0-9_-]*$/.test(lower)) return false;
    if (isClosing) {
      if (TASK_NOTIFICATION_TAG.startsWith(lower)) return true;
      if (!sawEnvelopeOpen) {
        for (const tag of TASK_NOTIFICATION_CHILD_TAGS) {
          if (tag.startsWith(lower)) return true;
        }
      }
      return false;
    }
    if (
      atStart &&
      !sawEnvelopeOpen &&
      TASK_NOTIFICATION_TAG.startsWith(lower)
    ) {
      return true;
    }
    for (const tag of TASK_NOTIFICATION_CHILD_TAGS) {
      if (tag.startsWith(lower)) return true;
    }
    return false;
  }

  const tagName = rest.slice(0, sepMatch.index).toLowerCase();
  const afterName = rest.slice(sepMatch.index);
  if (isClosing) {
    const allowed =
      tagName === TASK_NOTIFICATION_TAG ||
      (!sawEnvelopeOpen && TASK_NOTIFICATION_CHILD_TAGS.has(tagName));
    return allowed && /^[ \t]*$/.test(afterName);
  }
  if (tagName === TASK_NOTIFICATION_TAG) {
    return atStart && !sawEnvelopeOpen && /^[ \t]*$/.test(afterName);
  }
  if (!TASK_NOTIFICATION_CHILD_TAGS.has(tagName)) return false;
  return (
    afterName.startsWith(' ') || afterName.startsWith('\t') || afterName === '/'
  );
}

// `needle` must already be lowercase ASCII. Matching one character at a time
// keeps offsets in `text`; `text.toLowerCase()` would not, because lowercasing
// can change length (`'İ'.toLowerCase()` is two code units).
function indexOfLowerCase(text: string, needle: string, from: number): number {
  const last = text.length - needle.length;
  for (let i = from; i <= last; i++) {
    let matched = true;
    for (let j = 0; j < needle.length; j++) {
      if (text[i + j]!.toLowerCase() !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function findClosingTag(
  body: string,
  fromIndex: number,
  tagName: string,
  singleLine: boolean,
): { endIndex: number } | 'prefix' | 'invalid' {
  const prefix = `</${tagName}`;
  let searchFrom = fromIndex;
  while (searchFrom < body.length) {
    const closeStart = indexOfLowerCase(body, prefix, searchFrom);
    if (closeStart === -1) {
      if (singleLine && /[\r\n]/.test(body.slice(fromIndex))) {
        return 'invalid';
      }
      return 'prefix';
    }
    if (singleLine && /[\r\n]/.test(body.slice(fromIndex, closeStart))) {
      return 'invalid';
    }
    let cursor = closeStart + prefix.length;
    while (
      cursor < body.length &&
      (body[cursor] === ' ' || body[cursor] === '\t')
    ) {
      cursor++;
    }
    if (cursor === body.length) return 'prefix';
    if (body[cursor] === '>') {
      return { endIndex: cursor + 1 };
    }
    searchFrom = closeStart + 2;
  }
  return 'prefix';
}

function classifyCandidate(body: string): CandidateClassification {
  let pos = 0;
  let sawEnvelopeOpen = false;
  let sawChildTag = false;
  const openTags: string[] = [];

  while (pos < body.length) {
    if (openTags.length > 0) {
      const current = openTags[openTags.length - 1]!;
      const match = findClosingTag(
        body,
        pos,
        current,
        SINGLE_LINE_CHILD_TAGS.has(current),
      );
      if (match === 'invalid') return { kind: 'invalid' };
      if (match === 'prefix') return { kind: 'prefix' };
      openTags.pop();
      pos = match.endIndex;
      continue;
    }

    while (
      pos < body.length &&
      (body[pos] === ' ' ||
        body[pos] === '\t' ||
        body[pos] === '\r' ||
        body[pos] === '\n')
    ) {
      pos++;
    }
    if (pos === body.length) return { kind: 'prefix' };
    if (body[pos] !== '<') return { kind: 'invalid' };

    const gt = body.indexOf('>', pos + 1);
    const nextLt = body.indexOf('<', pos + 1);
    const nextNl = body.indexOf('\n', pos + 1);
    if (
      gt === -1 ||
      (nextLt !== -1 && nextLt < gt) ||
      (nextNl !== -1 && nextNl < gt)
    ) {
      return isAllowedTagPrefix(body.slice(pos), pos === 0, sawEnvelopeOpen)
        ? { kind: 'prefix' }
        : { kind: 'invalid' };
    }

    const rawTag = body.slice(pos + 1, gt);
    const tagMatch = /^(\/?)([a-zA-Z][a-zA-Z0-9_-]*)([\s\S]*)$/.exec(rawTag);
    if (!tagMatch) return { kind: 'invalid' };

    const isClosing = tagMatch[1] === '/';
    const tagName = tagMatch[2]!.toLowerCase();
    const rest = tagMatch[3]!;

    if (isClosing && tagName === TASK_NOTIFICATION_TAG) {
      // A lone closer with no envelope open and no child tag is far more likely
      // a literal example in prose than a leak, so fail open on it.
      if (!sawEnvelopeOpen && !sawChildTag) return { kind: 'invalid' };
      if (!/^[ \t]*$/.test(rest)) return { kind: 'invalid' };
      let tail = gt + 1;
      while (
        tail < body.length &&
        (body[tail] === ' ' || body[tail] === '\t')
      ) {
        tail++;
      }
      if (tail === body.length) {
        return { kind: 'complete' };
      }
      if (body[tail] === '\r' || body[tail] === '\n') {
        return { kind: 'complete-line', consumedBodyLength: tail };
      }
      return { kind: 'invalid' };
    }

    if (!isClosing && tagName === TASK_NOTIFICATION_TAG) {
      if (pos !== 0 || sawEnvelopeOpen || !/^[ \t]*$/.test(rest)) {
        return { kind: 'invalid' };
      }
      sawEnvelopeOpen = true;
      pos = gt + 1;
      continue;
    }

    if (isClosing && TASK_NOTIFICATION_CHILD_TAGS.has(tagName)) {
      if (sawEnvelopeOpen || !/^[ \t]*$/.test(rest)) {
        return { kind: 'invalid' };
      }
      sawChildTag = true;
      pos = gt + 1;
      continue;
    }

    if (!isClosing && TASK_NOTIFICATION_CHILD_TAGS.has(tagName)) {
      if (
        rest.length > 0 &&
        !rest.startsWith(' ') &&
        !rest.startsWith('\t') &&
        rest !== '/'
      ) {
        return { kind: 'invalid' };
      }
      sawChildTag = true;
      const selfClosing = rest.trimEnd().endsWith('/');
      if (!selfClosing) {
        openTags.push(tagName);
      }
      pos = gt + 1;
      continue;
    }

    return { kind: 'invalid' };
  }

  return { kind: 'prefix' };
}

/**
 * Streaming filter that strips leaked `<task-notification>` XML envelopes and
 * orphaned notification tails (for example `</status>...</task-notification>`)
 * from assistant text while preserving Markdown code fences, CommonMark
 * indented code blocks, inline code spans, and ordinary prose/HTML.
 */
export class TaskNotificationLeakFilter {
  private fence: { char: '`' | '~'; length: number } | null = null;
  private inlineCodeTicks = 0;
  private pendingTicks = 0;
  private inIndentedCodeBlock = false;
  private currentLineIsHeading = false;
  // CommonMark lets an indented code block follow a blank line, an ATX heading
  // or a closed fenced code block, but never a paragraph line.
  private previousLineAllowsIndentedCode = true;
  private escapeNext = false;
  private atLineStart = true;
  private currentLineBlank = true;
  private lineIndent = 0;
  private fenceLineState: 'none' | 'run' | 'info' | 'trail' | 'invalid' =
    'none';
  private fenceRunChar: '`' | '~' | null = null;
  private fenceRunLen = 0;

  private holding = true;
  private pending = '';
  private pendingIsPostStrip = false;
  private pendingPrevAllowsIndentedCode = true;
  private pendingWasInIndentedCode = false;
  private suppressUntilEnvelopeClose = false;
  private envelopeCloseTail = '';
  private hasVisibleEmittedText = false;
  private strippedAny = false;

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  get stripped(): boolean {
    return this.strippedAny;
  }

  accept(text: string): string {
    if (!text) return '';
    return this.process(text, false);
  }

  finish(): string {
    return this.process('', true);
  }

  private process(input: string, isFinal: boolean): string {
    let out = '';
    let remaining = input;

    while (remaining.length > 0) {
      if (!this.holding) {
        if (this.atLineStart && this.canStartHoldAtLineStart()) {
          this.holding = true;
          this.pending = '';
          this.pendingIsPostStrip = false;
          this.pendingPrevAllowsIndentedCode =
            this.previousLineAllowsIndentedCode;
          this.pendingWasInIndentedCode = this.inIndentedCodeBlock;
          continue;
        }

        const nlIdx = this.findNextLineBreak(remaining);
        if (nlIdx === -1) {
          out += this.emit(remaining);
          remaining = '';
          break;
        }
        if (nlIdx > 0) {
          out += this.emit(remaining.slice(0, nlIdx));
          remaining = remaining.slice(nlIdx);
        }

        if (this.canStartHoldAtLineBreak()) {
          this.holding = true;
          this.pending = '';
          this.pendingIsPostStrip = false;
          this.pendingPrevAllowsIndentedCode =
            this.currentLineBlank || this.currentLineIsHeading;
          this.pendingWasInIndentedCode = this.inIndentedCodeBlock;
          continue;
        }

        out += this.emit(remaining[0]!);
        remaining = remaining.slice(1);
        continue;
      }

      // Feed at most one line at a time while holding so a single chunk
      // containing a completed notification block followed by large prose
      // behaves identically to finer-grained streaming chunks.
      const nlIdx = remaining.indexOf('\n');
      const sliceEnd = nlIdx === -1 ? remaining.length : nlIdx + 1;
      const piece = remaining.slice(0, sliceEnd);
      remaining = remaining.slice(sliceEnd);
      this.pending += piece;

      const step = this.evaluatePending(false);
      out += step.emitted;
      if (step.reprocess.length > 0) {
        remaining = step.reprocess + remaining;
      }
    }

    if (isFinal && this.holding) {
      const step = this.evaluatePending(true);
      out += step.emitted;
      if (step.reprocess.length > 0) {
        out += this.process(step.reprocess, true);
      }
    }

    return out;
  }

  private evaluatePending(isFinal: boolean): {
    emitted: string;
    reprocess: string;
  } {
    const gapMatch = /^[\r\n \t]*/.exec(this.pending);
    const leadingGap = gapMatch ? gapMatch[0] : '';
    const body = this.pending.slice(leadingGap.length);

    if (leadingGap.length > MAX_HOLD_CHARS) {
      return this.releaseOversizedPending(false);
    }
    if (!this.isLeadingGapEligible(leadingGap, body.length > 0)) {
      return this.releasePending(leadingGap, body);
    }

    if (body.length === 0) {
      if (isFinal) {
        const emitted = this.pendingIsPostStrip ? '' : this.emit(this.pending);
        this.pending = '';
        this.holding = false;
        this.pendingIsPostStrip = false;
        return { emitted, reprocess: '' };
      }
      return { emitted: '', reprocess: '' };
    }

    const classification = classifyCandidate(body);

    if (classification.kind === 'complete-line') {
      const consumedTotal =
        leadingGap.length + classification.consumedBodyLength;
      if (consumedTotal <= MAX_HOLD_CHARS) {
        this.strippedAny = true;
        const remainder = body.slice(classification.consumedBodyLength);
        this.pending = '';
        this.holding = true;
        this.pendingIsPostStrip = true;
        this.pendingPrevAllowsIndentedCode = false;
        this.pendingWasInIndentedCode = false;
        return { emitted: '', reprocess: remainder };
      }
      return this.releaseOversizedPending();
    }

    if (classification.kind === 'complete') {
      if (this.pending.length > MAX_HOLD_CHARS) {
        return this.releaseOversizedPending();
      }
      if (isFinal) {
        this.strippedAny = true;
        this.pending = '';
        this.holding = false;
        this.pendingIsPostStrip = false;
        return { emitted: '', reprocess: '' };
      }
      return { emitted: '', reprocess: '' };
    }

    if (classification.kind === 'prefix') {
      if (this.pending.length > MAX_HOLD_CHARS) {
        return this.releaseOversizedPending();
      }
      if (isFinal) {
        return this.releasePending(leadingGap, body);
      }
      return { emitted: '', reprocess: '' };
    }

    return this.releasePending(leadingGap, body);
  }

  private releaseOversizedPending(waitForEnvelopeClose = true): {
    emitted: string;
    reprocess: string;
  } {
    const raw = this.pending;
    this.pending = '';
    this.holding = false;
    this.pendingIsPostStrip = false;
    if (waitForEnvelopeClose) {
      this.suppressUntilEnvelopeClose = true;
      this.envelopeCloseTail = '';
    }
    return { emitted: this.emit(raw), reprocess: '' };
  }

  private releasePending(
    leadingGap: string,
    body: string,
  ): { emitted: string; reprocess: string } {
    const dropPostStripLeadingGap =
      this.pendingIsPostStrip && !this.hasVisibleEmittedText;
    this.pending = '';
    this.holding = false;
    this.pendingIsPostStrip = false;

    let emitted = '';
    if (leadingGap.length > 0) {
      if (dropPostStripLeadingGap) {
        // Dropping the gap must not eat the following line's indentation: four
        // spaces are what make it a CommonMark indented code block.
        const lastBreak = Math.max(
          leadingGap.lastIndexOf('\n'),
          leadingGap.lastIndexOf('\r'),
        );
        emitted += this.emit(leadingGap.slice(lastBreak + 1));
      } else {
        emitted += this.emit(leadingGap);
      }
    }
    if (body.length === 0) {
      return { emitted, reprocess: '' };
    }

    // Emit only the first line of `body` so any subsequent line in the same
    // buffer gets a fresh line-start candidate check.
    const nextBreak = this.findNextLineBreak(body);
    if (nextBreak === -1) {
      emitted += this.emit(body);
      return { emitted, reprocess: '' };
    }
    emitted += this.emit(body.slice(0, nextBreak));
    return { emitted, reprocess: body.slice(nextBreak) };
  }

  private isLeadingGapEligible(gap: string, hasBody: boolean): boolean {
    let sawLineBreak = false;
    let prevAllowsIndentedCode = this.pendingPrevAllowsIndentedCode;
    const wasInIndentedCode = this.pendingWasInIndentedCode;
    let curBlank = true;
    let indent = 0;
    let sawCR = false;

    for (let i = 0; i < gap.length; i++) {
      const ch = gap[i]!;
      if (ch === '\r') {
        if (sawCR) return false;
        sawCR = true;
      } else if (ch === '\n') {
        sawCR = false;
        if (sawLineBreak) {
          prevAllowsIndentedCode = curBlank;
        } else {
          sawLineBreak = true;
        }
        curBlank = true;
        indent = 0;
      } else {
        if (sawCR) return false;
        indent = Math.min(4, indent + (ch === '\t' ? 4 - (indent % 4) : 1));
        if (indent >= 4 && (prevAllowsIndentedCode || wasInIndentedCode)) {
          return false;
        }
      }
    }

    if (sawCR && hasBody) return false;
    return true;
  }

  private findNextLineBreak(text: string): number {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\r' || ch === '\n') return i;
    }
    return -1;
  }

  private canStartHoldAtLineStart(): boolean {
    if (
      this.lineIndent >= 4 &&
      (this.previousLineAllowsIndentedCode || this.inIndentedCodeBlock)
    ) {
      return false;
    }
    return (
      !this.suppressUntilEnvelopeClose &&
      this.fence === null &&
      this.inlineCodeTicks === 0 &&
      this.pendingTicks === 0
    );
  }

  private canStartHoldAtLineBreak(): boolean {
    return (
      !this.suppressUntilEnvelopeClose &&
      this.fence === null &&
      !this.willOpenFenceAtNewline() &&
      !this.isInlineCodeOpenAtNewline()
    );
  }

  private willOpenFenceAtNewline(): boolean {
    return (
      this.fence === null &&
      (this.fenceLineState === 'run' || this.fenceLineState === 'info') &&
      this.fenceRunLen >= 3
    );
  }

  private isInlineCodeOpenAtNewline(): boolean {
    if (this.pendingTicks === 0) {
      return this.inlineCodeTicks !== 0;
    }
    if (this.inlineCodeTicks === 0) {
      return true;
    }
    return this.inlineCodeTicks !== this.pendingTicks;
  }

  private emit(text: string): string {
    if (!text) return '';
    if (!this.hasVisibleEmittedText && /\S/.test(text)) {
      this.hasVisibleEmittedText = true;
    }
    if (this.suppressUntilEnvelopeClose) {
      const combined = (this.envelopeCloseTail + text).toLowerCase();
      if (combined.includes('</task-notification>')) {
        this.suppressUntilEnvelopeClose = false;
        this.envelopeCloseTail = '';
      } else {
        this.envelopeCloseTail = combined.slice(-24);
      }
    }
    this.observeEmitted(text);
    return text;
  }

  private flushPendingTicks(): void {
    if (this.pendingTicks === 0) return;
    if (this.inlineCodeTicks === 0) {
      this.inlineCodeTicks = this.pendingTicks;
    } else if (this.inlineCodeTicks === this.pendingTicks) {
      this.inlineCodeTicks = 0;
    }
    this.pendingTicks = 0;
  }

  private observeEmitted(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === '\r') continue;

      if (ch === '\n') {
        const closesFence =
          this.fence !== null &&
          (this.fenceLineState === 'run' || this.fenceLineState === 'trail') &&
          this.fenceRunLen >= this.fence.length;
        if (this.fence !== null) {
          if (closesFence) {
            this.fence = null;
          }
        } else if (
          (this.fenceLineState === 'run' || this.fenceLineState === 'info') &&
          this.fenceRunLen >= 3
        ) {
          this.fence = {
            char: this.fenceRunChar!,
            length: this.fenceRunLen,
          };
          this.inlineCodeTicks = 0;
          this.pendingTicks = 0;
          this.inIndentedCodeBlock = false;
        } else {
          if (
            this.fenceRunChar === '`' &&
            this.fenceRunLen > 0 &&
            this.fenceLineState === 'run'
          ) {
            this.pendingTicks += this.fenceRunLen;
          }
          this.flushPendingTicks();
          if (this.currentLineBlank) {
            this.inlineCodeTicks = 0;
          }
        }

        this.previousLineAllowsIndentedCode =
          this.currentLineBlank || this.currentLineIsHeading || closesFence;
        this.atLineStart = true;
        this.currentLineBlank = true;
        this.currentLineIsHeading = false;
        this.lineIndent = 0;
        this.escapeNext = false;
        this.fenceLineState = 'none';
        this.fenceRunChar = null;
        this.fenceRunLen = 0;
        continue;
      }

      if (this.escapeNext) {
        this.escapeNext = false;
        continue;
      }
      // Outside code a backslash escapes the next character, so `\` is a
      // literal backtick rather than an inline-code delimiter. A pending tick
      // run means a span is opening, where backslashes are literal.
      if (
        ch === '\\' &&
        this.fence === null &&
        !this.inIndentedCodeBlock &&
        this.pendingTicks === 0
      ) {
        this.escapeNext = true;
      }

      if (this.atLineStart) {
        if (ch === ' ' || ch === '\t') {
          this.lineIndent = Math.min(
            4,
            this.lineIndent + (ch === '\t' ? 4 - (this.lineIndent % 4) : 1),
          );
          continue;
        }

        this.atLineStart = false;
        this.currentLineBlank = false;

        if (this.fence === null) {
          if (
            this.lineIndent >= 4 &&
            (this.previousLineAllowsIndentedCode || this.inIndentedCodeBlock)
          ) {
            this.inIndentedCodeBlock = true;
            this.fenceLineState = 'invalid';
            continue;
          }
          this.inIndentedCodeBlock = false;
          this.currentLineIsHeading = ch === '#';
          if (this.inlineCodeTicks === 0 && (ch === '`' || ch === '~')) {
            this.fenceLineState = 'run';
            this.fenceRunChar = ch;
            this.fenceRunLen = 1;
            continue;
          }
          this.fenceLineState = 'invalid';
          if (ch === '`') {
            this.pendingTicks++;
          } else {
            this.flushPendingTicks();
          }
          continue;
        }

        if (this.lineIndent < 4 && ch === this.fence.char) {
          this.fenceLineState = 'run';
          this.fenceRunChar = ch;
          this.fenceRunLen = 1;
        } else {
          this.fenceLineState = 'invalid';
        }
        continue;
      }

      if (this.fence !== null) {
        if (this.fenceLineState === 'run') {
          if (ch === this.fence.char) {
            this.fenceRunLen++;
          } else if (ch === ' ' || ch === '\t') {
            this.fenceLineState = 'trail';
          } else {
            this.fenceLineState = 'invalid';
          }
        } else if (this.fenceLineState === 'trail') {
          if (ch !== ' ' && ch !== '\t') {
            this.fenceLineState = 'invalid';
          }
        }
        continue;
      }

      if (this.inIndentedCodeBlock) {
        continue;
      }

      if (this.fenceLineState === 'run') {
        if (ch === this.fenceRunChar) {
          this.fenceRunLen++;
          continue;
        }
        if (this.fenceRunLen >= 3) {
          this.fenceLineState = 'info';
          continue;
        }
        this.fenceLineState = 'invalid';
        if (this.fenceRunChar === '`') {
          this.pendingTicks = this.fenceRunLen;
          this.flushPendingTicks();
        }
      } else if (this.fenceLineState === 'info') {
        if (this.fenceRunChar === '`' && ch === '`') {
          this.fenceLineState = 'invalid';
          this.inlineCodeTicks = this.fenceRunLen;
          this.pendingTicks = 1;
        }
        continue;
      }

      if (ch === '`') {
        this.pendingTicks++;
      } else {
        this.flushPendingTicks();
      }
    }
  }
}

function sameNotificationPartMeta(left: Part, right: Part): boolean {
  return (
    sameResponsesMessage(left, right) &&
    left.thoughtSignature === right.thoughtSignature
  );
}

/**
 * Adapts {@link TaskNotificationLeakFilter} to `Part[]` streams while
 * preserving Responses message metadata, thought signatures, and non-text part
 * ordering across chunk boundaries.
 */
export class TaskNotificationPartFilter {
  private readonly filter = new TaskNotificationLeakFilter();
  private heldTemplate: Part | undefined;

  get hasPending(): boolean {
    return this.filter.hasPending;
  }

  get stripped(): boolean {
    return this.filter.stripped;
  }

  flushParts(): Part[] {
    const flushed = this.filter.finish();
    const template = this.heldTemplate;
    this.heldTemplate = undefined;
    if (!flushed) return [];
    return [template ? { ...template, text: flushed } : { text: flushed }];
  }

  applyToContentParts(
    chunk: GenerateContentResponse,
    content: Content,
    candidate: Candidate | undefined,
    preparationsLength: number,
  ): boolean {
    const filtered = this.filterParts(
      content.parts ?? [],
      Boolean(candidate?.finishReason),
    );
    content.parts = filtered.parts;
    return (
      filtered.suppressedChunk &&
      !candidate?.finishReason &&
      !chunk.usageMetadata &&
      preparationsLength === 0
    );
  }

  flushFinishOnlyCandidate(candidate: Candidate): Part[] {
    if (!this.filter.hasPending) return [];
    const flushedParts = this.flushParts();
    if (flushedParts.length > 0) {
      candidate.content = {
        ...candidate.content,
        role: candidate.content?.role ?? 'model',
        parts: flushedParts,
      };
    }
    return flushedParts;
  }

  flushTrailingChunk(
    allModelParts: Part[],
  ): GenerateContentResponse | undefined {
    if (!this.filter.hasPending) return undefined;
    const flushedParts = this.flushParts();
    if (flushedParts.length === 0) return undefined;
    allModelParts.push(...flushedParts);
    return {
      candidates: [{ content: { role: 'model', parts: flushedParts } }],
    } as GenerateContentResponse;
  }

  filterParts(
    parts: Part[],
    finish: boolean,
  ): { parts: Part[]; suppressedChunk: boolean } {
    const hadNonEmptyText = parts.some(
      (part) =>
        !part.thought && typeof part.text === 'string' && part.text.length > 0,
    );
    const filtered: Part[] = [];
    for (const part of parts) {
      if (typeof part.text !== 'string' || part.thought) {
        if (this.filter.hasPending) {
          filtered.push(...this.flushParts());
        }
        filtered.push(part);
        continue;
      }
      if (
        this.filter.hasPending &&
        this.heldTemplate &&
        !sameNotificationPartMeta(this.heldTemplate, part)
      ) {
        filtered.push(...this.flushParts());
      }
      const text = this.filter.accept(part.text);
      if (text) {
        filtered.push({ ...part, text });
      }
      if (this.filter.hasPending) {
        this.heldTemplate ??= part;
      } else {
        this.heldTemplate = undefined;
      }
    }
    if (finish && this.filter.hasPending) {
      filtered.push(...this.flushParts());
    }
    return {
      parts: filtered,
      suppressedChunk: hadNonEmptyText && filtered.length === 0,
    };
  }
}
