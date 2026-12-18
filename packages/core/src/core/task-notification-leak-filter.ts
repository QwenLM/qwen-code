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
import { MarkdownLiteralContextTracker } from './markdown-literal-context.js';
import { sameResponsesMessage } from '../utils/responses-message.js';

// Covers all in-tree producers (create-sub-session 32 KiB, hosted-child-agent-session 48 KiB).
const MAX_HOLD_CHARS = 48 * 1024;
const MAX_LINE_HEAD_CHARS = 128;

const ROLE_NAMES = ['user', 'assistant', 'system', 'tool', 'model'] as const;
const ROLE_PREFIX_PATTERN = '(?:user|assistant|system|tool|model)';
const ROLE_WITH_SEP_RE = new RegExp(
  `^${ROLE_PREFIX_PATTERN}(?:[ \\t]*:[ \\t]*|[ \\t]*)(.*)$`,
  'i',
);

// Only match 0-3 leading spaces so 4-space CommonMark indented code blocks and
// blockquote (`>`) examples are preserved. Allow an optional chat-template role
// prefix (e.g. `user<task-notification>`, `user: <task-notification>`) emitted
// when a model echoes across a stripped special-token turn boundary. The opener
// must be followed by a child tag, end of line, or end of input: trailing prose
// on the same line is an inline mention, not a leaked envelope.
const FULL_OPEN_HEAD =
  `^ {0,3}(?:${ROLE_PREFIX_PATTERN}(?:[ \\t]*:[ \\t]*|[ \\t]*))?` +
  `<task-notification(?:\\s[^>]*)?>[ \\t]*`;
const FULL_OPEN_RE = new RegExp(`${FULL_OPEN_HEAD}(?:<|\\r?\\n|$)`, 'i');
// The same opener without the trailing-content requirement, so the body text
// that follows the opener on its own line stays reachable.
const FULL_OPEN_HEAD_RE = new RegExp(FULL_OPEN_HEAD, 'i');
const MID_LINE_OPEN_RE = /^<task-notification(?:\s[^>]*)?>$/i;
const ROLE_ONLY_LINE_RE = new RegExp(
  `^ {0,3}${ROLE_PREFIX_PATTERN}[ \\t]*\\r?\\n$`,
  'i',
);
const ORPHAN_START_RE =
  /^ {0,3}<(\/?)(task-id|tool-use-id|kind|status|event-count|summary|command|cwd|pid|exit-code|remaining|all-terminal|result|result-truncated|output-tail|output-file|usage|total_tokens|subagent_tokens|tool_uses|duration_ms|follow-up|failures|reported-failures|recovery|diagnostics|session-link|daemon|message|teammate|workspace|plan-approval-request|agent-id|event|untrusted_objective)(?:\s[^>]*)?>/i;
const CLOSE_TAG_RE = /<\/task-notification>[ \t]*(?:\r?\n|$)/i;
const INLINE_CLOSED_WITH_PROSE_RE =
  /<\/task-notification>(?![ \t]*(?:\r?\n|$))/i;
const BLOCKQUOTE_START_RE = /^ {0,3}>/;

// `<summary>` is both a notification child tag and an HTML5 tag (Type 6);
// excluding it keeps standalone benign `<summary>` lines from disabling later
// leak detection while `<details>` still protects `<details><summary>...</details>`.
// Excluding `task-notification` prevents a fail-open unclosed opener from
// opening a CommonMark Type 7 HTML block.
const EXCLUDED_HTML_BLOCK_TAGS = new Set(['summary', 'task-notification']);

function isTaskNotificationTagPrefix(text: string): boolean {
  if (!text.startsWith('<') || text.includes('\n') || text.includes('>')) {
    return false;
  }
  const lower = text.toLowerCase();
  if ('<task-notification'.startsWith(lower)) {
    return true;
  }
  return /^<task-notification[ \t]/i.test(text);
}

function isLineHeadCandidatePrefix(combined: string): boolean {
  if (combined.length >= MAX_LINE_HEAD_CHARS) return false;
  const body = combined.replace(/^ {0,3}/, '');
  if (body.length === 0) return true;
  if (/^<[^\n>]*$/.test(body)) return true;

  const lower = body.toLowerCase();
  if (ROLE_NAMES.some((role) => role.startsWith(lower))) {
    return true;
  }
  const roleMatch = ROLE_WITH_SEP_RE.exec(body);
  if (!roleMatch) return false;
  const afterRole = roleMatch[1]!;
  return afterRole === '' || isTaskNotificationTagPrefix(afterRole);
}

function findUnclosedOrphanTag(line: string): string | null {
  const m = line.match(ORPHAN_START_RE);
  if (!m || m[1] === '/') return null;
  const tag = m[2]!.toLowerCase();
  return new RegExp(`</${tag}>`, 'i').test(line) ? null : tag;
}

function dropTrailingNewline(gap: string): string {
  if (gap.endsWith('\r\n')) return gap.slice(0, -2);
  if (gap.endsWith('\n')) return gap.slice(0, -1);
  return '';
}

/**
 * Streaming filter that strips leaked `<task-notification>...</task-notification>`
 * envelopes (including line-start chat-template role prefixes such as
 * `user<task-notification>` or `user\n<task-notification>` and mid-line openers
 * after prose) as well as orphaned notification tails
 * (`</status>...</task-notification>`) from assistant text while preserving
 * Markdown code fences, inline code spans, 4-space indented code blocks,
 * blockquotes, and CommonMark raw HTML blocks. Fails open if
 * `</task-notification>` does not arrive within the 48 KiB hold budget.
 */
export class TaskNotificationLeakFilter {
  private readonly markdownContext = new MarkdownLiteralContextTracker({
    excludeHtmlBlockTags: EXCLUDED_HTML_BLOCK_TAGS,
    // A closed element (`<div>Done.</div>`, `<div>\n...\n</div>`, `<div/>`)
    // leaves nothing open, so it must not shield a leaked envelope below it.
    endHtmlBlockAtCloseTag: true,
  });

  private emittedAny = false;
  private skipLeadingNewlines = false;
  private dropGapOnEof = false;

  private pendingCr = false;
  private pendingGap = '';
  private pendingRoleLine = '';
  // Buffered prefix of the current line while deciding blank line vs fence vs
  // candidate vs prose; `null` means pass-through until the next newline.
  private lineHead: string | null = '';
  private lineIsBlockquote = false;
  private lineIsIndented = false;
  // Set when an emitted line intentionally kept an unclosed `<task-notification>`
  // (e.g. blockquote, escaped `\<task-notification>`, indented code, or fail-open),
  // preventing `ORPHAN_START_RE` from stripping its following body lines.
  private emittedOpenNotification = false;
  private emittedLineTail = '';

  // Mid-line buffering for `<task-notification...>` after prose on the same line.
  // Whitespace before the opener is deliberately not buffered: holding it would
  // re-chunk every delta that ends in a space. A mid-line strip therefore leaves
  // that space behind, which Markdown does not render.
  private inlineTagBuf = '';

  private holding: 'full' | 'orphan' | null = null;
  // A field distinguishes an envelope from prose quoting its delimiters.
  private holdBodyConfirmed = false;
  private holdBuf = '';
  private heldRolePrefix = '';
  private holdLineStart = 0;
  private openOrphanTag: string | null = null;
  private strippedAny = false;

  get hasPending(): boolean {
    return (
      this.holding !== null ||
      this.pendingCr ||
      this.pendingGap.length > 0 ||
      this.pendingRoleLine.length > 0 ||
      this.inlineTagBuf.length > 0 ||
      (this.lineHead !== null && this.lineHead.length > 0)
    );
  }

  get stripped(): boolean {
    return this.strippedAny;
  }

  accept(text: string): string {
    return this.process(text, false);
  }

  finish(): string {
    return this.process('', true);
  }

  private emitRaw(text: string): string {
    if (!text) return '';
    this.emittedAny = true;
    this.dropGapOnEof = false;
    return text;
  }

  private flushPendingRoleLine(): string {
    if (!this.pendingRoleLine) return '';
    const roleLine = this.pendingRoleLine;
    this.pendingRoleLine = '';
    const out = this.pendingGap + roleLine;
    this.pendingGap = '';
    this.markdownContext.feed(roleLine);
    return this.emitRaw(out);
  }

  private flushInlineTag(): string {
    if (!this.inlineTagBuf) return '';
    const text = this.inlineTagBuf;
    this.inlineTagBuf = '';
    this.markdownContext.feed(text);
    this.noteEmittedLineText(text);
    return this.emitRaw(text);
  }

  private noteEmittedLineText(text: string): void {
    // An opener inside a fence, raw HTML block, or inline code span is a scoped
    // example: the tracker suppresses detection while it stays open, and once it
    // closes the example must not keep disarming orphan-tail stripping.
    if (this.markdownContext.inLiteralContext) {
      return;
    }
    this.emittedLineTail = (this.emittedLineTail + text).slice(-24);
    if (/<\/task-notification>/i.test(this.emittedLineTail)) {
      this.emittedOpenNotification = false;
      this.emittedLineTail = '';
    } else if (/<task-notification(?:\s|>)/i.test(this.emittedLineTail)) {
      this.emittedOpenNotification = true;
    }
  }

  private failOpenHold(keepTrailingNewline = false): string {
    const held = this.holdBuf;
    const rolePrefix = this.heldRolePrefix;
    this.heldRolePrefix = '';
    const tailNl =
      keepTrailingNewline && held.endsWith('\r\n')
        ? '\r\n'
        : keepTrailingNewline && held.endsWith('\n')
          ? '\n'
          : '';
    const body = tailNl ? held.slice(0, -tailNl.length) : held;
    const out = this.pendingGap + rolePrefix + body;
    this.pendingGap = tailNl;
    this.holdBuf = '';
    this.holdLineStart = 0;
    this.openOrphanTag = null;
    this.holding = null;
    this.holdBodyConfirmed = false;
    if (rolePrefix) {
      this.markdownContext.feed(rolePrefix);
    }
    if (held) {
      this.markdownContext.feed(held);
      const endedLine = held.endsWith('\n');
      this.lineHead = endedLine ? '' : null;
      if (endedLine) {
        this.lineIsBlockquote = false;
        this.lineIsIndented = false;
      }
    }
    return this.emitRaw(out);
  }

  private evaluateHold(isFinal: boolean): { out: string; remainder: string } {
    let out = '';

    while (this.holding !== null) {
      const nl = this.holdBuf.indexOf('\n', this.holdLineStart);
      if (nl === -1 && !isFinal) break;
      const lineEnd = nl === -1 ? this.holdBuf.length : nl + 1;
      const line = this.holdBuf.slice(this.holdLineStart, lineEnd);

      // A real envelope never nests, so a line-start opener below a held prefix
      // shows that prefix was benign: release it and restart the hold here.
      const nested = this.holdLineStart > 0 && FULL_OPEN_RE.test(line);
      // An unmatched child closer starts an orphan tail. A closer inside
      // a multiline result still belongs to the held envelope.
      const orphanTail =
        this.holding === 'full' &&
        this.holdBodyConfirmed &&
        !this.openOrphanTag &&
        ORPHAN_START_RE.exec(line)?.[1] === '/';
      if (nested || orphanTail) {
        const prefixHeld = this.holdBuf.slice(0, this.holdLineStart);
        const tailNl = prefixHeld.endsWith('\r\n')
          ? '\r\n'
          : prefixHeld.endsWith('\n')
            ? '\n'
            : '';
        const body = tailNl ? prefixHeld.slice(0, -tailNl.length) : prefixHeld;
        const rolePrefix = this.heldRolePrefix;
        this.heldRolePrefix = '';
        this.markdownContext.feed(rolePrefix + prefixHeld);
        out += this.emitRaw(this.pendingGap + rolePrefix + body);
        this.pendingGap = tailNl;
        this.holding = nested ? 'full' : 'orphan';
        this.holdBuf = this.holdBuf.slice(this.holdLineStart);
        this.holdLineStart = 0;
        this.holdBodyConfirmed = false;
        this.openOrphanTag = null;
        continue;
      }

      // An opener whose own line turns out to carry trailing prose is an inline
      // mention, so its closer must not commit a strip even at end of line. The
      // line may have been incomplete when the hold started, so re-check it.
      const midLineMention =
        this.holding === 'full' &&
        this.holdLineStart === 0 &&
        !FULL_OPEN_RE.test(line);

      if (this.holding === 'full') {
        const bodyLine =
          this.holdLineStart === 0 ? line.replace(FULL_OPEN_HEAD_RE, '') : line;
        if (this.openOrphanTag) {
          if (new RegExp(`</${this.openOrphanTag}>`, 'i').test(line)) {
            this.openOrphanTag = null;
          }
        } else if (ORPHAN_START_RE.test(bodyLine)) {
          this.holdBodyConfirmed = true;
          this.openOrphanTag = findUnclosedOrphanTag(bodyLine);
        }
      }
      // A standalone opener can precede a preamble. Inline and role-prefixed
      // mentions still fail open on the first non-field body line.
      const unconfirmedMentionBody =
        this.holding === 'full' &&
        this.holdLineStart > 0 &&
        !this.holdBodyConfirmed &&
        (this.emittedLineTail !== '' ||
          this.heldRolePrefix !== '' ||
          !/^ {0,3}</.test(this.holdBuf) ||
          CLOSE_TAG_RE.test(line));

      // If `</task-notification>` closed mid-line with trailing prose (e.g.
      // `Use <task-notification>...</task-notification> in prose.`), or the held
      // opener is still an unconfirmed mention, fail open immediately so we
      // never swallow prose — including prose sharing the closer's own line.
      if (
        this.holding === 'full' &&
        (INLINE_CLOSED_WITH_PROSE_RE.test(line) ||
          midLineMention ||
          unconfirmedMentionBody)
      ) {
        const remainder = this.holdBuf.slice(lineEnd);
        this.holdBuf = this.holdBuf.slice(0, lineEnd);
        return { out: out + this.failOpenHold(true), remainder };
      }

      const closeMatch = CLOSE_TAG_RE.exec(line);
      if (closeMatch) {
        const afterTag =
          this.holdLineStart + closeMatch.index + '</task-notification>'.length;
        const remainder = this.holdBuf.slice(afterTag).replace(/^[ \t]+/, '');
        this.strippedAny = true;
        this.pendingGap = this.emittedAny
          ? dropTrailingNewline(this.pendingGap)
          : '';
        this.heldRolePrefix = '';
        this.holdBuf = '';
        this.holdLineStart = 0;
        this.openOrphanTag = null;
        this.holding = null;
        this.holdBodyConfirmed = false;
        this.lineHead = '';
        this.lineIsBlockquote = false;
        this.lineIsIndented = false;
        this.skipLeadingNewlines = !this.emittedAny;
        this.dropGapOnEof = this.emittedAny;
        return { out, remainder };
      }

      // In orphan mode, fail open if prose or a blank line appears outside an
      // open child tag (prevents swallowing prose after benign `<summary>`).
      if (this.holding === 'orphan') {
        if (this.openOrphanTag) {
          if (new RegExp(`</${this.openOrphanTag}>`, 'i').test(line)) {
            this.openOrphanTag = null;
          }
        } else if (this.holdLineStart === 0) {
          this.openOrphanTag = findUnclosedOrphanTag(line);
        } else if (/^[ \t]*\r?\n?$/.test(line) || !/^ {0,3}</.test(line)) {
          const remainder = this.holdBuf.slice(lineEnd);
          this.holdBuf = this.holdBuf.slice(0, lineEnd);
          return { out: out + this.failOpenHold(true), remainder };
        } else {
          this.openOrphanTag = findUnclosedOrphanTag(line);
        }
      }

      this.holdLineStart = lineEnd;
      if (nl === -1) break;
    }

    if (
      this.holding !== null &&
      (isFinal || this.holdBuf.length > MAX_HOLD_CHARS)
    ) {
      out += this.failOpenHold();
    }
    return { out, remainder: '' };
  }

  private flushLineHead(): string {
    const roleOut = this.flushPendingRoleLine();
    const head = this.lineHead ?? '';
    const inlineTail = this.inlineTagBuf;
    this.inlineTagBuf = '';
    const out = roleOut + this.pendingGap + head + inlineTail;
    this.pendingGap = '';
    this.lineHead = null;
    if (head) {
      this.lineIsBlockquote = BLOCKQUOTE_START_RE.test(head);
      this.lineIsIndented = /^ {4}|^\t/.test(head);
      this.markdownContext.feed(head);
      this.noteEmittedLineText(head);
    }
    if (inlineTail) {
      this.markdownContext.feed(inlineTail);
      this.noteEmittedLineText(inlineTail);
    }
    return this.emitRaw(out);
  }

  private processPassThrough(queue: string): {
    out: string;
    remainder: string;
  } {
    let out = '';
    let i = 0;

    while (i < queue.length) {
      const ch = queue[i]!;

      if (ch === '\n') {
        const endsCr = this.inlineTagBuf.endsWith('\r');
        if (this.inlineTagBuf) {
          const flushed = this.inlineTagBuf;
          this.inlineTagBuf = '';
          const body = endsCr ? flushed.slice(0, -1) : flushed;
          if (body) {
            this.markdownContext.feed(body);
            this.noteEmittedLineText(body);
            out += this.emitRaw(body);
          }
        }
        this.markdownContext.feed('\n');
        this.pendingGap = endsCr ? '\r\n' : '\n';
        this.lineHead = '';
        this.lineIsBlockquote = false;
        this.lineIsIndented = false;
        this.emittedLineTail = '';
        return { out, remainder: queue.slice(i + 1) };
      }

      if (ch === '\r' && queue[i + 1] === '\n') {
        out += this.flushInlineTag();
        this.markdownContext.feed('\n');
        this.pendingGap = '\r\n';
        this.lineHead = '';
        this.lineIsBlockquote = false;
        this.lineIsIndented = false;
        this.emittedLineTail = '';
        return { out, remainder: queue.slice(i + 2) };
      }

      // If we are actively buffering a mid-line `<task-notification...` tag.
      if (this.inlineTagBuf) {
        this.inlineTagBuf += ch;
        if (ch === '>' && MID_LINE_OPEN_RE.test(this.inlineTagBuf)) {
          this.pendingGap = '';
          this.holding = 'full';
          this.holdBodyConfirmed = false;
          this.holdBuf = this.inlineTagBuf;
          this.heldRolePrefix = '';
          this.holdLineStart = 0;
          this.openOrphanTag = null;
          this.inlineTagBuf = '';
          return { out, remainder: queue.slice(i + 1) };
        }
        if (
          this.inlineTagBuf.length < MAX_LINE_HEAD_CHARS &&
          isTaskNotificationTagPrefix(this.inlineTagBuf)
        ) {
          i++;
          continue;
        }
        out += this.flushInlineTag();
        i++;
        continue;
      }

      // If we can detect mid-line `<task-notification>` openers on this line.
      const canDetectMidLine =
        !this.lineIsBlockquote &&
        !this.lineIsIndented &&
        !this.markdownContext.isMidLineInLiteralContext();

      if (canDetectMidLine && ch === '<' && !this.markdownContext.isEscaped) {
        this.inlineTagBuf = '<';
        i++;
        continue;
      }

      // Ordinary pass-through character: batch contiguous plain chars for speed.
      out += this.flushInlineTag();
      const start = i;
      i++;
      while (i < queue.length) {
        const next = queue[i]!;
        if (
          next === '\n' ||
          next === '\r' ||
          next === ' ' ||
          next === '\t' ||
          next === '<' ||
          next === '`' ||
          next === '\\'
        ) {
          break;
        }
        i++;
      }
      const chunk = queue.slice(start, i);
      this.markdownContext.feed(chunk);
      this.noteEmittedLineText(chunk);
      out += this.emitRaw(chunk);
    }

    return { out, remainder: '' };
  }

  private process(input: string, isFinal: boolean): string {
    let out = '';
    let queue = this.pendingCr ? '\r' + input : input;
    this.pendingCr = false;

    // Hold a lone trailing `\r` across chunk boundaries so CRLF splits stay intact.
    if (!isFinal && queue.endsWith('\r')) {
      this.pendingCr = true;
      queue = queue.slice(0, -1);
    }

    while (queue.length > 0 || (isFinal && this.hasPending)) {
      if (this.holding !== null) {
        if (queue.length > 0) {
          this.holdBuf += queue;
          queue = '';
        }
        const res = this.evaluateHold(isFinal);
        out += res.out;
        queue = res.remainder;
        if (!queue && !isFinal) break;
        continue;
      }

      if (this.skipLeadingNewlines && queue.length > 0) {
        const m = queue.match(/^(?:\r?\n)+/);
        if (m) {
          queue = queue.slice(m[0].length);
          continue;
        }
        this.skipLeadingNewlines = false;
      }

      if (queue.length === 0) {
        if (
          this.dropGapOnEof &&
          !this.pendingRoleLine &&
          !this.inlineTagBuf &&
          !(this.lineHead && this.lineHead.length > 0)
        ) {
          this.pendingGap = '';
          this.lineHead = null;
          this.dropGapOnEof = false;
          break;
        }
        out += this.flushLineHead();
        break;
      }

      // Pass-through mode until next newline.
      if (this.lineHead === null) {
        const res = this.processPassThrough(queue);
        out += res.out;
        queue = res.remainder;
        if (!queue && !isFinal) break;
        continue;
      }

      // Line-head buffering: decide between blank line, fence, candidate, role line, or prose.
      const nl = queue.indexOf('\n');
      const segment = nl === -1 ? queue : queue.slice(0, nl + 1);
      const rest = nl === -1 ? '' : queue.slice(nl + 1);
      const combined = this.lineHead + segment;

      // Blank line: buffer into `pendingGap` (bounded) so trailing blank lines
      // before a stripped block can be dropped cleanly on EOF while preserving
      // paragraph gaps when more prose follows.
      if (nl !== -1 && /^[ \t]*\r?\n$/.test(combined)) {
        out += this.flushPendingRoleLine();
        this.emittedOpenNotification = false;
        this.emittedLineTail = '';
        this.markdownContext.feed(combined);
        const keepDropOnEof = this.dropGapOnEof;
        if (this.pendingGap.length + combined.length > MAX_LINE_HEAD_CHARS) {
          const prev = this.pendingGap + combined.replace(/\r?\n$/, '');
          if (prev) out += this.emitRaw(prev);
          this.pendingGap = combined.endsWith('\r\n') ? '\r\n' : '\n';
        } else {
          this.pendingGap += combined;
          this.dropGapOnEof = keepDropOnEof;
        }
        this.lineHead = '';
        this.lineIsBlockquote = false;
        this.lineIsIndented = false;
        queue = rest;
        continue;
      }

      if (/^ {0,3}(?:`+|~+)/.test(combined)) {
        if (nl === -1 && combined.length < MAX_LINE_HEAD_CHARS) {
          this.lineHead = combined;
          queue = '';
          break;
        }
        out += this.flushPendingRoleLine();
        const lineToEmit = this.pendingGap + combined;
        this.pendingGap = '';
        this.markdownContext.feed(combined);
        this.lineHead = nl === -1 ? null : '';
        this.lineIsBlockquote = false;
        this.lineIsIndented = false;
        out += this.emitRaw(lineToEmit);
        queue = rest;
        continue;
      }

      const inLiteral = this.markdownContext.inLiteralContext;
      if (!inLiteral) {
        // A whitespace-only line is blank at any indent, so keep buffering an
        // unfinished one; bailing out at the 4th space would make the output
        // depend on how the stream was chunked.
        if (
          combined.length < MAX_LINE_HEAD_CHARS &&
          /^[ \t]*$/.test(combined)
        ) {
          this.lineHead = combined;
          queue = rest;
          continue;
        }
        if (nl === -1 && isLineHeadCandidatePrefix(combined)) {
          this.lineHead = combined;
          queue = '';
          break;
        }
        if (nl !== -1 && ROLE_ONLY_LINE_RE.test(combined)) {
          out += this.flushPendingRoleLine();
          this.pendingRoleLine = combined;
          this.lineHead = '';
          this.lineIsBlockquote = false;
          this.lineIsIndented = false;
          queue = rest;
          continue;
        }
        if (FULL_OPEN_RE.test(combined)) {
          this.holding = 'full';
          this.holdBodyConfirmed = false;
          this.heldRolePrefix = this.pendingRoleLine;
          this.pendingRoleLine = '';
          this.holdBuf = combined;
          this.holdLineStart = 0;
          this.openOrphanTag = null;
          this.lineHead = null;
          this.lineIsBlockquote = false;
          this.lineIsIndented = false;
          queue = rest;
          continue;
        }
        if (!this.emittedOpenNotification && ORPHAN_START_RE.test(combined)) {
          out += this.flushPendingRoleLine();
          this.holding = 'orphan';
          this.holdBodyConfirmed = false;
          this.heldRolePrefix = '';
          this.holdBuf = combined;
          this.holdLineStart = 0;
          this.openOrphanTag = null;
          this.lineHead = null;
          this.lineIsBlockquote = false;
          this.lineIsIndented = false;
          queue = rest;
          continue;
        }
      }

      // Not a line-start leak candidate: flush any pending role line and switch
      // to pass-through (which handles mid-line `<task-notification>`).
      out += this.flushPendingRoleLine();
      this.lineIsBlockquote = BLOCKQUOTE_START_RE.test(combined);
      this.lineIsIndented = /^ {4}|^\t/.test(combined);
      if (this.pendingGap) {
        const gap = this.pendingGap;
        this.pendingGap = '';
        out += this.emitRaw(gap);
      }
      this.lineHead = null;
      // Re-feed only this line through pass-through so a mid-line
      // `<task-notification>` (e.g. `Done. <task-notification>`) is inspected
      // uniformly. Rebuilding the whole remaining queue per line is quadratic.
      const pass = this.processPassThrough(combined);
      out += pass.out;
      queue = pass.remainder + rest;
    }

    return out;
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

  getLeakError(protocolTagLeaked: boolean, hasContent: boolean): string | null {
    if (protocolTagLeaked) {
      return 'Model response started with leaked protocol tags.';
    }
    if (this.stripped && !hasContent) {
      return 'Model response contained only leaked task notification XML.';
    }
    return null;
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
      if (
        typeof part.text !== 'string' ||
        part.thought ||
        (part.text.length === 0 && part.thoughtSignature !== undefined)
      ) {
        if (this.filter.hasPending) filtered.push(...this.flushParts());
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
      if (text) filtered.push({ ...part, text });
      if (this.filter.hasPending) {
        if (!this.heldTemplate) {
          if (text && part.thoughtSignature !== undefined) {
            const copy = { ...part };
            delete copy.thoughtSignature;
            this.heldTemplate = copy;
          } else {
            this.heldTemplate = part;
          }
        }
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
