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
const MAX_LINE_CLASSIFY_CHARS = 4096;

type HtmlBlockType = 1 | 2 | 3 | 4 | 5;

type InvalidCandidateReason =
  | 'unconditional'
  | 'open-tag-single-line'
  | 'nested-envelope'
  | 'closing-child-after-envelope';

type CandidateClassification =
  | { kind: 'prefix' }
  | { kind: 'complete' }
  | { kind: 'complete-line'; consumedBodyLength: number }
  | { kind: 'invalid'; failPos: number; reason: InvalidCandidateReason };

interface ContainerFrame {
  type: 'blockquote' | 'list';
  contentCol: number;
}

interface ParsedContainerLine {
  frames: ContainerFrame[];
  rest: string;
  closed: boolean;
  opened: boolean;
}

interface CompletedLineState {
  allowsIndentedCode: boolean;
  inParagraph: boolean;
  htmlBlockType: HtmlBlockType | null;
  linkRefPending: boolean;
  linkRefTitlePending: boolean;
  fence: { char: '`' | '~'; length: number } | null;
  inIndentedCodeBlock: boolean;
  inlineCodeTicks: number;
  containers: ContainerFrame[];
}

function isAtxHeading(content: string): boolean {
  return /^#{1,6}(?:[ \t]|$)/.test(content);
}

function isSetextUnderline(content: string): boolean {
  return /^(?:=+|-+)[ \t]*$/.test(content);
}

function isThematicBreak(content: string): boolean {
  return /^(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/.test(content);
}

function detectHtmlBlockStart(content: string): HtmlBlockType | null {
  if (!content.startsWith('<')) return null;
  if (/^<(?:pre|script|style|textarea)(?:[ \t>]|$)/i.test(content)) return 1;
  if (content.startsWith('<!--')) return 2;
  if (content.startsWith('<?')) return 3;
  if (content.startsWith('<![CDATA[')) return 5;
  if (/^<![a-zA-Z]/.test(content)) return 4;
  return null;
}

function matchesHtmlBlockEnd(type: HtmlBlockType, text: string): boolean {
  switch (type) {
    case 1:
      return /<\/(?:pre|script|style|textarea)>/i.test(text);
    case 2:
      return text.includes('-->');
    case 3:
      return text.includes('?>');
    case 4:
      return text.includes('>');
    case 5:
      return text.includes(']]>');
    default:
      return false;
  }
}

function parseLinkTitle(text: string, start: number): boolean {
  let pos = start;
  const opener = text[pos];
  if (opener !== '"' && opener !== "'" && opener !== '(') return false;
  const closer = opener === '(' ? ')' : opener;
  pos++;
  let titleClosed = false;
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === '\\' && pos + 1 < text.length) {
      pos += 2;
      continue;
    }
    if (opener === '(' && ch === '(') return false;
    if (ch === closer) {
      pos++;
      titleClosed = true;
      break;
    }
    pos++;
  }
  if (!titleClosed) return false;
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) {
    pos++;
  }
  return pos === text.length;
}

function parseLinkRefDestAndTitleKind(
  text: string,
  start: number,
): 'none' | 'dest-only' | 'complete' {
  let pos = start;
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) {
    pos++;
  }
  if (pos >= text.length) return 'none';

  // CommonMark §4.7 link destination: either `<...>` or balanced-paren token.
  if (text[pos] === '<') {
    pos++;
    let closed = false;
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === '\\' && pos + 1 < text.length) {
        pos += 2;
        continue;
      }
      if (ch === '<') return 'none';
      if (ch === '>') {
        pos++;
        closed = true;
        break;
      }
      pos++;
    }
    if (!closed) return 'none';
  } else {
    const destStart = pos;
    let parenDepth = 0;
    while (pos < text.length) {
      const code = text.charCodeAt(pos);
      if (code <= 0x20 || code === 0x7f) break;
      const ch = text[pos]!;
      if (ch === '\\' && pos + 1 < text.length) {
        pos += 2;
        continue;
      }
      if (ch === '(') {
        parenDepth++;
        if (parenDepth > 32) return 'none';
      } else if (ch === ')') {
        if (parenDepth === 0) return 'none';
        parenDepth--;
      }
      pos++;
    }
    if (pos === destStart || parenDepth !== 0) return 'none';
  }

  const afterDest = pos;
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) {
    pos++;
  }
  if (pos === text.length) return 'dest-only';
  if (pos === afterDest) return 'none';
  return parseLinkTitle(text, pos) ? 'complete' : 'none';
}

function classifyLinkRefLine(
  content: string,
): 'complete-title' | 'complete-dest' | 'need-dest' | 'none' {
  if (!content.startsWith('[')) return 'none';
  let pos = 1;
  let hasNonSpace = false;
  let labelLen = 0;
  let closedLabel = false;
  while (pos < content.length) {
    const ch = content[pos]!;
    if (ch === '\\' && pos + 1 < content.length) {
      hasNonSpace = true;
      labelLen += 2;
      pos += 2;
      if (labelLen > 999) return 'none';
      continue;
    }
    if (ch === '[') return 'none';
    if (ch === ']') {
      closedLabel = true;
      pos++;
      break;
    }
    if (ch !== ' ' && ch !== '\t') {
      hasNonSpace = true;
    }
    labelLen++;
    if (labelLen > 999) return 'none';
    pos++;
  }
  if (!closedLabel || !hasNonSpace || content[pos] !== ':') return 'none';
  pos++;
  while (
    pos < content.length &&
    (content[pos] === ' ' || content[pos] === '\t')
  ) {
    pos++;
  }
  if (pos === content.length) return 'need-dest';
  const kind = parseLinkRefDestAndTitleKind(content, pos);
  if (kind === 'none') return 'none';
  return kind === 'dest-only' ? 'complete-dest' : 'complete-title';
}

function isLinkRefDestContinuation(
  line: string,
): 'none' | 'dest-only' | 'complete' {
  if (line.startsWith('    ') || line.startsWith('\t')) return 'none';
  return parseLinkRefDestAndTitleKind(line, 0);
}

function stripLeadingUpToThreeSpaces(line: string): string {
  let i = 0;
  while (i < 3 && i < line.length && line[i] === ' ') {
    i++;
  }
  return line.slice(i);
}

function matchOpeningFence(
  content: string,
): { char: '`' | '~'; length: number } | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(content);
  if (!match) return null;
  const marker = match[1]!;
  const char = marker[0] as '`' | '~';
  if (char === '`' && match[2]!.includes('`')) return null;
  return { char, length: marker.length };
}

function isClosingFenceLine(
  content: string,
  fence: { char: '`' | '~'; length: number },
): boolean {
  const trimmed = stripLeadingUpToThreeSpaces(content);
  if (!trimmed.startsWith(fence.char)) return false;
  let run = 0;
  while (run < trimmed.length && trimmed[run] === fence.char) run++;
  if (run < fence.length) return false;
  for (let i = run; i < trimmed.length; i++) {
    if (trimmed[i] !== ' ' && trimmed[i] !== '\t') return false;
  }
  return true;
}

function hasFourColumnIndent(line: string): boolean {
  let col = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === ' ') {
      col++;
    } else if (ch === '\t') {
      col += 4 - (col % 4);
    } else {
      return col >= 4;
    }
    if (col >= 4) return true;
  }
  return false;
}

function scanInlineTicks(text: string, openTicks: number): number {
  let ticks = openTicks;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\' && ticks === 0) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let end = i;
      while (end < text.length && text[end] === '`') end++;
      const run = end - i;
      if (ticks === 0) {
        ticks = run;
      } else if (ticks === run) {
        ticks = 0;
      }
      i = end;
      continue;
    }
    i++;
  }
  return ticks;
}

function advanceSpaceChar(
  line: string,
  pos: number,
  col: number,
): { pos: number; col: number } {
  if (line[pos] === '\t') {
    return { pos: pos + 1, col: col + (4 - (col % 4)) };
  }
  return { pos: pos + 1, col: col + 1 };
}

function skipUpToThreeSpaces(
  line: string,
  pos: number,
  col: number,
): { pos: number; col: number } {
  let p = pos;
  let c = col;
  while (p < line.length) {
    const ch = line[p]!;
    if (ch === ' ' && c - col < 3) {
      p++;
      c++;
    } else if (ch === '\t') {
      const next = c + 4 - (c % 4);
      if (next - col > 3) break;
      p++;
      c = next;
    } else {
      break;
    }
  }
  return { pos: p, col: c };
}

function parseContainerLine(
  line: string,
  previous: ContainerFrame[],
  paragraphOpen: boolean,
): ParsedContainerLine {
  let pos = 0;
  let col = 0;
  const matched: ContainerFrame[] = [];
  let closed = false;

  for (const frame of previous) {
    if (frame.type === 'blockquote') {
      const spaced = skipUpToThreeSpaces(line, pos, col);
      if (line[spaced.pos] === '>') {
        let p = spaced.pos + 1;
        let c = spaced.col + 1;
        if (line[p] === ' ' || line[p] === '\t') {
          const moved = advanceSpaceChar(line, p, c);
          p = moved.pos;
          c = moved.col;
        }
        pos = p;
        col = c;
        matched.push(frame);
        continue;
      }
      closed = true;
      break;
    }
    if (/^[ \t]*$/.test(line.slice(pos))) {
      matched.push(frame);
      continue;
    }
    let leadEnd = pos;
    let leadCol = col;
    while (leadEnd < line.length) {
      if (line[leadEnd] === ' ' || line[leadEnd] === '\t') {
        const moved = advanceSpaceChar(line, leadEnd, leadCol);
        leadEnd = moved.pos;
        leadCol = moved.col;
      } else {
        break;
      }
    }
    if (leadCol >= frame.contentCol) {
      let p = pos;
      let c = col;
      while (p < line.length && c < frame.contentCol) {
        const moved = advanceSpaceChar(line, p, c);
        p = moved.pos;
        c = moved.col;
      }
      pos = p;
      col = c;
      matched.push(frame);
      continue;
    }
    closed = true;
    break;
  }
  if (matched.length < previous.length) closed = true;

  const frames = [...matched];
  let opened = false;
  while (!/^[ \t]*$/.test(line.slice(pos))) {
    const spaced = skipUpToThreeSpaces(line, pos, col);
    let p = spaced.pos;
    let c = spaced.col;
    if (line[p] === '>') {
      p++;
      c++;
      if (line[p] === ' ' || line[p] === '\t') {
        const moved = advanceSpaceChar(line, p, c);
        p = moved.pos;
        c = moved.col;
      }
      frames.push({ type: 'blockquote', contentCol: c });
      pos = p;
      col = c;
      opened = true;
      continue;
    }
    const remainder = line.slice(p);
    if (isThematicBreak(remainder)) break;
    if (paragraphOpen && isSetextUnderline(remainder)) break;
    const bullet = /^[-+*](?=[ \t]|$)/.exec(remainder);
    const ordered = /^\d{1,9}[.)](?=[ \t]|$)/.exec(remainder);
    const markerLen = bullet ? 1 : ordered ? ordered[0].length : 0;
    if (markerLen === 0) break;
    for (let i = 0; i < markerLen; i++) {
      p++;
      c++;
    }
    const afterMarkerPos = p;
    const afterMarkerCol = c;
    let wsPos = p;
    let wsCol = c;
    while (wsPos < line.length) {
      if (line[wsPos] === ' ' || line[wsPos] === '\t') {
        const moved = advanceSpaceChar(line, wsPos, wsCol);
        wsPos = moved.pos;
        wsCol = moved.col;
      } else {
        break;
      }
    }
    const wsCols = wsCol - afterMarkerCol;
    if (wsPos >= line.length) {
      p = wsPos;
      c = wsCol;
    } else if (wsCols >= 1 && wsCols <= 4) {
      p = wsPos;
      c = wsCol;
    } else if (wsCols > 4) {
      const moved = advanceSpaceChar(line, afterMarkerPos, afterMarkerCol);
      p = moved.pos;
      c = moved.col;
    } else {
      break;
    }
    frames.push({ type: 'list', contentCol: c });
    pos = p;
    col = c;
    opened = true;
  }

  return { frames, rest: line.slice(pos), closed, opened };
}

function findLineBreakBefore(text: string, pos: number): number {
  let i = pos - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) {
    i--;
  }
  if (i < 0 || (text[i] !== '\n' && text[i] !== '\r')) {
    return -1;
  }
  if (text[i] === '\n' && i > 0 && text[i - 1] === '\r') {
    return i - 1;
  }
  return i;
}

function hasInteriorCandidateLine(
  body: string,
  fromIndex: number,
  endIndex: number,
): boolean {
  let nl = body.indexOf('\n', fromIndex);
  while (nl !== -1 && nl < endIndex) {
    let cursor = nl + 1;
    while (
      cursor < endIndex &&
      (body[cursor] === ' ' || body[cursor] === '\t')
    ) {
      cursor++;
    }
    if (cursor < endIndex && body[cursor] === '<') {
      return true;
    }
    nl = body.indexOf('\n', cursor);
  }
  return false;
}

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

// `needle` must already be lowercase ASCII. Matching one code unit at a time
// keeps offsets in `text`; `text.toLowerCase()` would not, because lowercasing
// can change length (`'İ'.toLowerCase()` is two code units).
function indexOfLowerCase(text: string, needle: string, from: number): number {
  const needleLen = needle.length;
  const last = text.length - needleLen;
  for (let i = from; i <= last; i++) {
    let matched = true;
    for (let j = 0; j < needleLen; j++) {
      let code = text.charCodeAt(i + j);
      if (code >= 65 && code <= 90) code += 32;
      if (code !== needle.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function hasLineBreakBetween(
  text: string,
  start: number,
  end: number,
): boolean {
  for (let i = start; i < end; i++) {
    const ch = text[i];
    if (ch === '\r' || ch === '\n') return true;
  }
  return false;
}

function findClosingTag(
  body: string,
  fromIndex: number,
  scanFrom: number,
  tagName: string,
  singleLine: boolean,
):
  | { kind: 'found'; closeStart: number; endIndex: number }
  | { kind: 'prefix'; resumeFrom: number }
  | { kind: 'invalid' } {
  const prefix = `</${tagName}`;
  let searchFrom = Math.max(fromIndex, scanFrom);
  while (searchFrom < body.length) {
    const closeStart = indexOfLowerCase(body, prefix, searchFrom);
    if (closeStart === -1) {
      if (singleLine && hasLineBreakBetween(body, scanFrom, body.length)) {
        return { kind: 'invalid' };
      }
      return {
        kind: 'prefix',
        resumeFrom: Math.max(fromIndex, body.length - (prefix.length - 1)),
      };
    }
    if (singleLine && hasLineBreakBetween(body, scanFrom, closeStart)) {
      return { kind: 'invalid' };
    }
    let cursor = closeStart + prefix.length;
    while (
      cursor < body.length &&
      (body[cursor] === ' ' || body[cursor] === '\t')
    ) {
      cursor++;
    }
    if (cursor === body.length) {
      return { kind: 'prefix', resumeFrom: closeStart };
    }
    if (body[cursor] === '>') {
      return { kind: 'found', closeStart, endIndex: cursor + 1 };
    }
    searchFrom = closeStart + 2;
  }
  return {
    kind: 'prefix',
    resumeFrom: Math.max(fromIndex, body.length - (prefix.length - 1)),
  };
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
  private inIndentedCodeBlock = false;
  // CommonMark lets an indented code block follow any non-paragraph block
  // (blank line, ATX/Setext heading, thematic break, closed fence, closed HTML
  // block types 1-5, or link reference definition), never an open paragraph.
  private previousLineAllowsIndentedCode = true;
  private inParagraph = false;
  private htmlBlockType: HtmlBlockType | null = null;
  private linkRefPending = false;
  private linkRefTitlePending = false;
  private containers: ContainerFrame[] = [];
  private currentLineBuffer = '';
  private currentLineOverflowTail = '';
  private atLineStart = true;
  private lineIndent = 0;

  private holding = true;
  private pending = '';
  private pendingIsPostStrip = false;
  private pendingPrevAllowsIndentedCode = true;
  private pendingWasInIndentedCode = false;
  private pendingGapLen = -1;
  private parsePos = 0;
  private parseSawEnvelopeOpen = false;
  private parseSawChildTag = false;
  private parseOpenTag: string | null = null;
  private parseOpenTagLineStart = 0;
  private parseOpenTagScanPos = 0;
  private parseHasInteriorCandidate = false;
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

  private resetParseState(): void {
    this.pendingGapLen = -1;
    this.parsePos = 0;
    this.parseSawEnvelopeOpen = false;
    this.parseSawChildTag = false;
    this.parseOpenTag = null;
    this.parseOpenTagLineStart = 0;
    this.parseOpenTagScanPos = 0;
    this.parseHasInteriorCandidate = false;
  }

  private startHold(
    prevAllowsIndentedCode: boolean,
    wasInIndentedCode: boolean,
    isPostStrip = false,
  ): void {
    this.holding = true;
    this.pending = '';
    this.pendingIsPostStrip = isPostStrip;
    this.pendingPrevAllowsIndentedCode = prevAllowsIndentedCode;
    this.pendingWasInIndentedCode = wasInIndentedCode;
    this.resetParseState();
  }

  private clearHold(): void {
    this.pending = '';
    this.holding = false;
    this.pendingIsPostStrip = false;
    this.resetParseState();
  }

  private process(input: string, isFinal: boolean): string {
    let out = '';
    let remaining = input;
    const unclosedAtEof = isFinal ? new Set<string>() : undefined;

    while (true) {
      while (remaining.length > 0) {
        if (!this.holding) {
          if (this.atLineStart && this.canStartHoldAtLineStart()) {
            this.startHold(
              this.previousLineAllowsIndentedCode,
              this.inIndentedCodeBlock,
            );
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

          const nextLineState = this.computeCompletedLineState();
          const closingTopLevelFence =
            this.fence !== null && this.containers.length === 0;
          if (
            !this.suppressUntilEnvelopeClose &&
            !closingTopLevelFence &&
            nextLineState.fence === null &&
            nextLineState.inlineCodeTicks === 0
          ) {
            this.startHold(
              nextLineState.allowsIndentedCode,
              nextLineState.inIndentedCodeBlock,
            );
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

        const step = this.evaluatePending(false, unclosedAtEof);
        out += step.emitted;
        if (step.reprocess.length > 0) {
          remaining = step.reprocess + remaining;
        }
      }

      if (isFinal && this.holding) {
        const step = this.evaluatePending(true, unclosedAtEof);
        out += step.emitted;
        if (step.reprocess.length > 0) {
          remaining = step.reprocess;
          continue;
        }
      }

      break;
    }

    return out;
  }

  private classifyPendingBody(
    body: string,
    unclosedAtEof?: Set<string>,
  ): CandidateClassification {
    while (this.parsePos < body.length) {
      if (this.parseOpenTag !== null) {
        const current = this.parseOpenTag;
        if (unclosedAtEof?.has(current)) {
          return {
            kind: 'invalid',
            failPos: this.parseOpenTagLineStart,
            reason: 'open-tag-single-line',
          };
        }
        const match = findClosingTag(
          body,
          this.parsePos,
          this.parseOpenTagScanPos,
          current,
          SINGLE_LINE_CHILD_TAGS.has(current),
        );
        if (match.kind === 'invalid') {
          return {
            kind: 'invalid',
            failPos: this.parseOpenTagLineStart,
            reason: 'open-tag-single-line',
          };
        }
        if (match.kind === 'prefix') {
          this.parseOpenTagScanPos = match.resumeFrom;
          return { kind: 'prefix' };
        }
        if (
          !this.parseHasInteriorCandidate &&
          hasInteriorCandidateLine(body, this.parsePos, match.closeStart)
        ) {
          this.parseHasInteriorCandidate = true;
        }
        this.parseOpenTag = null;
        this.parsePos = match.endIndex;
        this.parseOpenTagScanPos = match.endIndex;
        continue;
      }

      while (
        this.parsePos < body.length &&
        (body[this.parsePos] === ' ' ||
          body[this.parsePos] === '\t' ||
          body[this.parsePos] === '\r' ||
          body[this.parsePos] === '\n')
      ) {
        this.parsePos++;
      }
      if (this.parsePos === body.length) return { kind: 'prefix' };
      if (body[this.parsePos] !== '<') {
        return {
          kind: 'invalid',
          failPos: this.parsePos,
          reason: 'unconditional',
        };
      }

      const pos = this.parsePos;
      const gt = body.indexOf('>', pos + 1);
      const nextLt = body.indexOf('<', pos + 1);
      const nextNl = body.indexOf('\n', pos + 1);
      if (
        gt === -1 ||
        (nextLt !== -1 && nextLt < gt) ||
        (nextNl !== -1 && nextNl < gt)
      ) {
        const partial = body.slice(pos);
        if (isAllowedTagPrefix(partial, pos === 0, this.parseSawEnvelopeOpen)) {
          return { kind: 'prefix' };
        }
        if (pos > 0 && isAllowedTagPrefix(partial, true, false)) {
          return {
            kind: 'invalid',
            failPos: pos,
            reason:
              this.parseSawEnvelopeOpen && partial.startsWith('</')
                ? 'closing-child-after-envelope'
                : 'nested-envelope',
          };
        }
        return { kind: 'invalid', failPos: pos, reason: 'unconditional' };
      }

      const rawTag = body.slice(pos + 1, gt);
      const tagMatch = /^(\/?)([a-zA-Z][a-zA-Z0-9_-]*)([\s\S]*)$/.exec(rawTag);
      if (!tagMatch) {
        return { kind: 'invalid', failPos: pos, reason: 'unconditional' };
      }

      const isClosing = tagMatch[1] === '/';
      const tagName = tagMatch[2]!.toLowerCase();
      const rest = tagMatch[3]!;

      if (isClosing && tagName === TASK_NOTIFICATION_TAG) {
        // A lone closer with no envelope open and no child tag is far more likely
        // a literal example in prose than a leak, so fail open on it.
        if (!this.parseSawEnvelopeOpen && !this.parseSawChildTag) {
          return { kind: 'invalid', failPos: pos, reason: 'unconditional' };
        }
        if (!/^[ \t]*$/.test(rest)) {
          return { kind: 'invalid', failPos: pos, reason: 'unconditional' };
        }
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
        return { kind: 'invalid', failPos: pos, reason: 'unconditional' };
      }

      if (!isClosing && tagName === TASK_NOTIFICATION_TAG) {
        if (!/^[ \t]*$/.test(rest)) {
          return { kind: 'invalid', failPos: pos, reason: 'unconditional' };
        }
        if (pos !== 0 || this.parseSawEnvelopeOpen) {
          return { kind: 'invalid', failPos: pos, reason: 'nested-envelope' };
        }
        this.parseSawEnvelopeOpen = true;
        this.parsePos = gt + 1;
        continue;
      }

      if (isClosing && TASK_NOTIFICATION_CHILD_TAGS.has(tagName)) {
        if (!/^[ \t]*$/.test(rest)) {
          return { kind: 'invalid', failPos: pos, reason: 'unconditional' };
        }
        if (this.parseSawEnvelopeOpen) {
          return {
            kind: 'invalid',
            failPos: pos,
            reason: 'closing-child-after-envelope',
          };
        }
        this.parseSawChildTag = true;
        this.parsePos = gt + 1;
        continue;
      }

      if (!isClosing && TASK_NOTIFICATION_CHILD_TAGS.has(tagName)) {
        if (
          rest.length > 0 &&
          !rest.startsWith(' ') &&
          !rest.startsWith('\t') &&
          rest !== '/'
        ) {
          return { kind: 'invalid', failPos: pos, reason: 'unconditional' };
        }
        this.parseSawChildTag = true;
        const selfClosing = rest.trimEnd().endsWith('/');
        if (!selfClosing) {
          this.parseOpenTag = tagName;
          this.parseOpenTagLineStart = pos;
          this.parseOpenTagScanPos = gt + 1;
        }
        this.parsePos = gt + 1;
        continue;
      }

      return { kind: 'invalid', failPos: pos, reason: 'unconditional' };
    }

    return { kind: 'prefix' };
  }

  private evaluatePending(
    isFinal: boolean,
    unclosedAtEof?: Set<string>,
  ): {
    emitted: string;
    reprocess: string;
  } {
    let leadingGap: string;
    let body: string;
    if (this.pendingGapLen !== -1) {
      leadingGap = this.pending.slice(0, this.pendingGapLen);
      body = this.pending.slice(this.pendingGapLen);
    } else {
      const gapMatch = /^[\r\n \t]*/.exec(this.pending);
      leadingGap = gapMatch ? gapMatch[0] : '';
      body = this.pending.slice(leadingGap.length);
      if (leadingGap.length > MAX_HOLD_CHARS) {
        return this.releaseOversizedPending(false);
      }
      if (!this.isLeadingGapEligible(leadingGap, body.length > 0)) {
        return this.releasePending(leadingGap, body, isFinal);
      }
      if (body.length > 0) {
        this.pendingGapLen = leadingGap.length;
      }
    }

    if (body.length === 0) {
      if (isFinal) {
        const emitted = this.pendingIsPostStrip ? '' : this.emit(this.pending);
        this.clearHold();
        return { emitted, reprocess: '' };
      }
      return { emitted: '', reprocess: '' };
    }

    const classification = this.classifyPendingBody(body, unclosedAtEof);

    if (classification.kind === 'complete-line') {
      const consumedTotal =
        leadingGap.length + classification.consumedBodyLength;
      if (consumedTotal <= MAX_HOLD_CHARS) {
        this.strippedAny = true;
        const remainder = body.slice(classification.consumedBodyLength);
        this.startHold(false, false, true);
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
        this.clearHold();
        return { emitted: '', reprocess: '' };
      }
      return { emitted: '', reprocess: '' };
    }

    if (classification.kind === 'prefix') {
      if (this.pending.length > MAX_HOLD_CHARS) {
        return this.releaseOversizedPending();
      }
      if (isFinal) {
        if (this.parseOpenTag !== null) {
          unclosedAtEof?.add(this.parseOpenTag);
          return this.releasePending(leadingGap, body, true, {
            kind: 'invalid',
            failPos: this.parseOpenTagLineStart,
            reason: 'open-tag-single-line',
          });
        }
        return this.releasePending(leadingGap, body, true);
      }
      return { emitted: '', reprocess: '' };
    }

    return this.releasePending(leadingGap, body, isFinal, classification);
  }

  private releaseOversizedPending(waitForEnvelopeClose = true): {
    emitted: string;
    reprocess: string;
  } {
    const raw = this.pending;
    this.clearHold();
    if (waitForEnvelopeClose) {
      this.suppressUntilEnvelopeClose = true;
      this.envelopeCloseTail = '';
    }
    return { emitted: this.emit(raw), reprocess: '' };
  }

  private releasePending(
    leadingGap: string,
    body: string,
    isFinal: boolean,
    invalid?: Extract<CandidateClassification, { kind: 'invalid' }>,
  ): { emitted: string; reprocess: string } {
    const dropPostStripLeadingGap =
      this.pendingIsPostStrip && !this.hasVisibleEmittedText;
    const sawEnvelopeOpen = this.parseSawEnvelopeOpen;
    const hasInteriorCandidate = this.parseHasInteriorCandidate;
    this.clearHold();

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

    // At EOF, if no `</task-notification` appears anywhere in the remaining
    // buffer, no suffix can ever complete an envelope or orphaned tail.
    if (
      isFinal &&
      indexOfLowerCase(body, `</${TASK_NOTIFICATION_TAG}`, 0) === -1
    ) {
      emitted += this.emit(body);
      return { emitted, reprocess: '' };
    }

    // When every tag before `failPos` was closed without skipping interior
    // candidate lines, advance directly past the failing line (or up to a
    // nested `<task-notification>` line) instead of re-parsing each earlier
    // line from scratch.
    if (invalid && !hasInteriorCandidate) {
      if (
        invalid.reason === 'unconditional' ||
        invalid.reason === 'open-tag-single-line'
      ) {
        const failLineEnd = this.findNextLineBreak(body, invalid.failPos);
        if (failLineEnd === -1) {
          emitted += this.emit(body);
          return { emitted, reprocess: '' };
        }
        emitted += this.emit(body.slice(0, failLineEnd));
        return { emitted, reprocess: body.slice(failLineEnd) };
      }
      if (invalid.reason === 'nested-envelope' && !sawEnvelopeOpen) {
        const breakBefore = findLineBreakBefore(body, invalid.failPos);
        if (breakBefore > 0) {
          emitted += this.emit(body.slice(0, breakBefore));
          return { emitted, reprocess: body.slice(breakBefore) };
        }
      }
    }

    // Fallback: emit the first line of `body` so any subsequent line gets a
    // fresh line-start candidate check.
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

  private findNextLineBreak(text: string, from = 0): number {
    for (let i = from; i < text.length; i++) {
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
      this.inlineCodeTicks === 0
    );
  }

  private computeCompletedLineState(
    rawLine = this.currentLineBuffer,
    overflowTail = this.currentLineOverflowTail,
  ): CompletedLineState {
    const parsed = parseContainerLine(
      rawLine,
      this.containers,
      this.inParagraph,
    );
    let fence = this.fence;
    let htmlBlockType = this.htmlBlockType;
    let inIndentedCodeBlock = this.inIndentedCodeBlock;
    let inParagraph = this.inParagraph;
    let linkRefPending = this.linkRefPending;
    let linkRefTitlePending = this.linkRefTitlePending;
    let inlineCodeTicks = this.inlineCodeTicks;
    let allowsIndentedCode = this.previousLineAllowsIndentedCode;

    if (parsed.closed) {
      const exitAllows =
        fence !== null ||
        htmlBlockType !== null ||
        inIndentedCodeBlock ||
        (!inParagraph && !linkRefPending);
      allowsIndentedCode = exitAllows;
      inParagraph = !exitAllows;
      fence = null;
      htmlBlockType = null;
      inIndentedCodeBlock = false;
      linkRefPending = false;
      linkRefTitlePending = false;
      inlineCodeTicks = 0;
    }
    if (parsed.opened) {
      fence = null;
      htmlBlockType = null;
      inIndentedCodeBlock = false;
      inParagraph = false;
      linkRefPending = false;
      linkRefTitlePending = false;
      inlineCodeTicks = 0;
      allowsIndentedCode = true;
    }

    const inner = parsed.rest;
    const innerBlank = /^[ \t]*$/.test(inner);
    const content = stripLeadingUpToThreeSpaces(inner);
    const indented = hasFourColumnIndent(inner);

    if (fence !== null) {
      if (isClosingFenceLine(inner, fence)) {
        return {
          allowsIndentedCode: true,
          inParagraph: false,
          htmlBlockType: null,
          linkRefPending: false,
          linkRefTitlePending: false,
          fence: null,
          inIndentedCodeBlock: false,
          inlineCodeTicks: 0,
          containers: parsed.frames,
        };
      }
      return {
        allowsIndentedCode: false,
        inParagraph: false,
        htmlBlockType: null,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence,
        inIndentedCodeBlock: false,
        inlineCodeTicks: 0,
        containers: parsed.frames,
      };
    }

    if (inIndentedCodeBlock) {
      if (innerBlank || indented) {
        return {
          allowsIndentedCode: true,
          inParagraph: false,
          htmlBlockType: null,
          linkRefPending: false,
          linkRefTitlePending: false,
          fence: null,
          inIndentedCodeBlock: true,
          inlineCodeTicks: innerBlank ? 0 : inlineCodeTicks,
          containers: parsed.frames,
        };
      }
      inIndentedCodeBlock = false;
      inParagraph = false;
    }

    if (innerBlank) {
      return {
        allowsIndentedCode: true,
        inParagraph: false,
        htmlBlockType: null,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence: null,
        inIndentedCodeBlock: false,
        inlineCodeTicks: 0,
        containers: parsed.frames,
      };
    }

    if (htmlBlockType !== null) {
      const closed =
        matchesHtmlBlockEnd(htmlBlockType, content) ||
        (overflowTail.length > 0 &&
          matchesHtmlBlockEnd(htmlBlockType, overflowTail));
      return {
        allowsIndentedCode: closed || parsed.frames.length > 0,
        inParagraph: false,
        htmlBlockType: closed ? null : htmlBlockType,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence: null,
        inIndentedCodeBlock: false,
        inlineCodeTicks: scanInlineTicks(inner, inlineCodeTicks),
        containers: parsed.frames,
      };
    }

    if (indented) {
      if (allowsIndentedCode) {
        return {
          allowsIndentedCode: true,
          inParagraph: false,
          htmlBlockType: null,
          linkRefPending: false,
          linkRefTitlePending: false,
          fence: null,
          inIndentedCodeBlock: true,
          inlineCodeTicks: 0,
          containers: parsed.frames,
        };
      }
      return {
        allowsIndentedCode: false,
        inParagraph: true,
        htmlBlockType: null,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence: null,
        inIndentedCodeBlock: false,
        inlineCodeTicks: scanInlineTicks(inner, inlineCodeTicks),
        containers: parsed.frames,
      };
    }

    if (linkRefTitlePending && parseLinkTitle(content, 0)) {
      return {
        allowsIndentedCode: true,
        inParagraph: false,
        htmlBlockType: null,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence: null,
        inIndentedCodeBlock: false,
        inlineCodeTicks: 0,
        containers: parsed.frames,
      };
    }
    linkRefTitlePending = false;

    if (linkRefPending) {
      const refKind = isLinkRefDestContinuation(inner);
      if (refKind !== 'none') {
        return {
          allowsIndentedCode: true,
          inParagraph: false,
          htmlBlockType: null,
          linkRefPending: false,
          linkRefTitlePending: refKind === 'dest-only',
          fence: null,
          inIndentedCodeBlock: false,
          inlineCodeTicks: 0,
          containers: parsed.frames,
        };
      }
      linkRefPending = false;
      inParagraph = true;
      allowsIndentedCode = false;
    }

    const openingFence = matchOpeningFence(content);
    if (openingFence !== null) {
      return {
        allowsIndentedCode: false,
        inParagraph: false,
        htmlBlockType: null,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence: openingFence,
        inIndentedCodeBlock: false,
        inlineCodeTicks: 0,
        containers: parsed.frames,
      };
    }

    if (isAtxHeading(content)) {
      return {
        allowsIndentedCode: true,
        inParagraph: false,
        htmlBlockType: null,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence: null,
        inIndentedCodeBlock: false,
        inlineCodeTicks: scanInlineTicks(inner, inlineCodeTicks),
        containers: parsed.frames,
      };
    }
    if (inParagraph && isSetextUnderline(content)) {
      return {
        allowsIndentedCode: true,
        inParagraph: false,
        htmlBlockType: null,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence: null,
        inIndentedCodeBlock: false,
        inlineCodeTicks: scanInlineTicks(inner, inlineCodeTicks),
        containers: parsed.frames,
      };
    }
    if (isThematicBreak(content)) {
      return {
        allowsIndentedCode: true,
        inParagraph: false,
        htmlBlockType: null,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence: null,
        inIndentedCodeBlock: false,
        inlineCodeTicks: scanInlineTicks(inner, inlineCodeTicks),
        containers: parsed.frames,
      };
    }
    const htmlStart = detectHtmlBlockStart(content);
    if (htmlStart !== null) {
      const closed =
        matchesHtmlBlockEnd(htmlStart, content) ||
        (overflowTail.length > 0 &&
          matchesHtmlBlockEnd(htmlStart, overflowTail));
      return {
        allowsIndentedCode: closed || parsed.frames.length > 0,
        inParagraph: false,
        htmlBlockType: closed ? null : htmlStart,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence: null,
        inIndentedCodeBlock: false,
        inlineCodeTicks: scanInlineTicks(inner, inlineCodeTicks),
        containers: parsed.frames,
      };
    }
    if (/^<\/[a-zA-Z][a-zA-Z0-9-]*[ \t]*>[ \t]*$/.test(content)) {
      return {
        allowsIndentedCode: true,
        inParagraph: false,
        htmlBlockType: null,
        linkRefPending: false,
        linkRefTitlePending: false,
        fence: null,
        inIndentedCodeBlock: false,
        inlineCodeTicks: scanInlineTicks(inner, inlineCodeTicks),
        containers: parsed.frames,
      };
    }
    if (!inParagraph && content.startsWith('[')) {
      const refKind = classifyLinkRefLine(content);
      if (refKind === 'complete-title' || refKind === 'complete-dest') {
        return {
          allowsIndentedCode: true,
          inParagraph: false,
          htmlBlockType: null,
          linkRefPending: false,
          linkRefTitlePending: refKind === 'complete-dest',
          fence: null,
          inIndentedCodeBlock: false,
          inlineCodeTicks: 0,
          containers: parsed.frames,
        };
      }
      if (refKind === 'need-dest') {
        return {
          allowsIndentedCode: false,
          inParagraph: false,
          htmlBlockType: null,
          linkRefPending: true,
          linkRefTitlePending: false,
          fence: null,
          inIndentedCodeBlock: false,
          inlineCodeTicks: 0,
          containers: parsed.frames,
        };
      }
    }

    return {
      allowsIndentedCode: false,
      inParagraph: true,
      htmlBlockType: null,
      linkRefPending: false,
      linkRefTitlePending: false,
      fence: null,
      inIndentedCodeBlock: false,
      inlineCodeTicks: scanInlineTicks(inner, inlineCodeTicks),
      containers: parsed.frames,
    };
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

  private observeEmitted(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === '\r') continue;

      if (ch === '\n') {
        const next = this.computeCompletedLineState(
          this.currentLineBuffer,
          this.currentLineOverflowTail,
        );
        this.previousLineAllowsIndentedCode = next.allowsIndentedCode;
        this.inParagraph = next.inParagraph;
        this.htmlBlockType = next.htmlBlockType;
        this.linkRefPending = next.linkRefPending;
        this.linkRefTitlePending = next.linkRefTitlePending;
        this.fence = next.fence;
        this.inIndentedCodeBlock = next.inIndentedCodeBlock;
        this.inlineCodeTicks = next.inlineCodeTicks;
        this.containers = next.containers;
        this.currentLineBuffer = '';
        this.currentLineOverflowTail = '';
        this.atLineStart = true;
        this.lineIndent = 0;
        continue;
      }

      if (this.currentLineBuffer.length < MAX_LINE_CLASSIFY_CHARS) {
        this.currentLineBuffer += ch;
        if (this.currentLineBuffer.length === MAX_LINE_CLASSIFY_CHARS) {
          this.currentLineOverflowTail = this.currentLineBuffer.slice(-32);
        }
      } else {
        this.currentLineOverflowTail = (
          this.currentLineOverflowTail + ch
        ).slice(-32);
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
