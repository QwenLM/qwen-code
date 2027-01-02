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
import { THOUGHT_SIGNATURE_ORIGIN_METADATA } from '../utils/thoughtUtils.js';

// Covers all in-tree producers (create-sub-session 32 KiB, hosted-child-agent-session 48 KiB).
const MAX_HOLD_CHARS = 48 * 1024;
const MAX_LINE_HEAD_CHARS = 128;
// Known notification tags with attributes (e.g. `<sent-message session="..."
// workspace="..." task-id="...">`) routinely exceed 128 chars before `>`.
const MAX_OPEN_TAG_HEAD_CHARS = 4 * 1024;

// ponytail: only match 0-3 leading spaces so 4-space CommonMark indented code
// blocks and blockquote (`>`) examples are preserved without a Markdown parser.
const FULL_OPEN_RE = /^ {0,3}(?:user)?<task-notification(?:\s[^<>]*)?>/i;
const NOTIFICATION_FIELDS =
  'task-id|tool-use-id|kind|status|event-count|summary|command|cwd|pid|exit-code|signal|completed-at|remaining|all-terminal|result|result-truncated|output-tail|output-file|usage|total_tokens|subagent_tokens|tool_uses|duration_ms|agent_count|agents_done|agents_error|agents_skipped|agents_empty_result|follow-up|failures|reported-failures|recovery|diagnostics|session-link|daemon|message|sent-message|delivery-delay-ms|delivery-note|teammate|workspace|plan-approval-request|agent-id|event|note|worktree|worktreePath|worktreeBranch|untrusted_objective';
const ORPHAN_START_RE = new RegExp(
  `^ {0,3}<(\\/?)(${NOTIFICATION_FIELDS})(?:\\s[^>]*)?>`,
  'i',
);
const KNOWN_OPEN_TAG_PREFIX_RE = new RegExp(
  `^ {0,3}(?:(?:user)?<task-notification|<\\/?(?:${NOTIFICATION_FIELDS}))\\s[^\\n>]*$`,
  'i',
);
const CLOSE_TAG_RE = /<\/task-notification>[ \t]*(?:\r?\n|$)/i;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
// A `user`-prefixed opening tag also matches prose that merely mentions it,
// unlike a bare `<task-notification>`.
const USER_ROLE_OPEN_RE = /^ {0,3}user</i;
// Every in-tree producer writes a notification field right after the opening
// tag or on the first non-blank body line. Anchor field detection to those
// positions only so glued `><field>` blockquotes and `A-><event>` prose stay
// prose (#20807, #21274).
const LINE_FIELD_RE = new RegExp(
  `^ {0,3}<(?!\\/)(${NOTIFICATION_FIELDS})[\\s>/]`,
  'i',
);
const OPENER_FIELD_RE = new RegExp(
  `^ {0,3}(?:user)?<task-notification(?:\\s[^<>]*)?>[ \\t]*<(?!\\/)(${NOTIFICATION_FIELDS})[\\s>/]`,
  'i',
);

function applyTickRun(openTicks: number, run: number): number {
  if (run === 0) return openTicks;
  if (openTicks === 0) return run;
  return openTicks === run ? 0 : openTicks;
}

function scanInlineTicks(
  text: string,
  openTicks: number,
  pendingTicks: number,
  escaped: boolean,
): { openTicks: number; pendingTicks: number; escaped: boolean } {
  let ticks = openTicks;
  let pending = pendingTicks;
  let esc = escaped;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '`' && !esc) {
      pending++;
      continue;
    }
    if (pending > 0) {
      ticks = applyTickRun(ticks, pending);
      pending = 0;
    }
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === '\\' && ticks === 0) {
      esc = true;
    }
  }
  return { openTicks: ticks, pendingTicks: pending, escaped: esc };
}

function updateFenceState(
  line: string,
  fenceChar: '`' | '~' | null,
  fenceLen: number,
): { fenceChar: '`' | '~' | null; fenceLen: number } {
  const clean = line.replace(/\r?\n$/, '');
  if (fenceChar) {
    const m = clean.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if (m && m[1][0] === fenceChar && m[1].length >= fenceLen) {
      return { fenceChar: null, fenceLen: 0 };
    }
    return { fenceChar, fenceLen };
  }
  const m = clean.match(FENCE_OPEN_RE);
  if (!m || (m[1][0] === '`' && m[2].includes('`'))) {
    return { fenceChar: null, fenceLen: 0 };
  }
  return { fenceChar: m[1][0] as '`' | '~', fenceLen: m[1].length };
}

function findUnclosedOrphanTag(line: string): string | null {
  const m = line.match(ORPHAN_START_RE);
  if (!m || m[1] === '/') return null;
  const tag = m[2].toLowerCase();
  return new RegExp(`</${tag}>`, 'i').test(line) ? null : tag;
}

// Prose about the tag carries text after it and no notification field.
function isRoleMention(line: string): boolean {
  if (!USER_ROLE_OPEN_RE.test(line)) return false;
  const open = FULL_OPEN_RE.exec(line);
  return (
    open !== null &&
    line.slice(open[0].length).trim() !== '' &&
    !OPENER_FIELD_RE.test(line)
  );
}

/**
 * Streaming filter that strips leaked `<task-notification>...</task-notification>`
 * envelopes and orphaned notification tails (`</status>...</task-notification>`)
 * from assistant text while preserving Markdown code fences, inline code spans,
 * and 4-space indented code blocks. Fails open if `</task-notification>` does
 * not arrive within the 48 KiB hold budget.
 */
export class TaskNotificationLeakFilter {
  private fenceChar: '`' | '~' | null = null;
  private fenceLen = 0;
  private openTicks = 0;
  private pendingTicks = 0;
  private escaped = false;
  private emittedAny = false;
  private skipLeadingNewlines = false;
  private dropGapOnEof = false;

  private pendingCr = false;
  private pendingGap = '';
  // Buffered prefix of the current line while deciding fence vs candidate vs prose;
  // `null` means pass-through until the next newline.
  private lineHead: string | null = '';

  private holding: 'full' | 'orphan' | null = null;
  private holdBuf = '';
  private holdLineStart = 0;
  private holdHasField = false;
  private openOrphanTag: string | null = null;
  private strippedAny = false;

  get hasPending(): boolean {
    return (
      this.holding !== null ||
      this.pendingCr ||
      this.pendingGap.length > 0 ||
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

  private flushPendingTicks(): void {
    if (this.pendingTicks > 0) {
      this.openTicks = applyTickRun(this.openTicks, this.pendingTicks);
      this.pendingTicks = 0;
    }
  }

  private observeInline(text: string): void {
    if (this.fenceChar) return;
    const next = scanInlineTicks(
      text,
      this.openTicks,
      this.pendingTicks,
      this.escaped,
    );
    this.openTicks = next.openTicks;
    this.pendingTicks = next.pendingTicks;
    this.escaped = next.escaped;
  }

  private observePlainLine(line: string): void {
    this.flushPendingTicks();
    this.escaped = false;
    const prevFence = this.fenceChar;
    const next = updateFenceState(line, this.fenceChar, this.fenceLen);
    this.fenceChar = next.fenceChar;
    this.fenceLen = next.fenceLen;
    if (prevFence || this.fenceChar || /^[ \t]*\r?\n?$/.test(line)) {
      this.openTicks = 0;
      this.pendingTicks = 0;
      return;
    }
    this.observeInline(line);
    this.flushPendingTicks();
  }

  private observeText(text: string): void {
    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf('\n', pos);
      if (nl === -1) {
        this.observeInline(text.slice(pos));
        break;
      }
      this.observePlainLine(text.slice(pos, nl + 1));
      pos = nl + 1;
    }
  }

  private failOpenHold(keepTrailingNewline = false): string {
    const held = this.holdBuf;
    const tailNl =
      keepTrailingNewline && held.endsWith('\r\n')
        ? '\r\n'
        : keepTrailingNewline && held.endsWith('\n')
          ? '\n'
          : '';
    const body = tailNl ? held.slice(0, -tailNl.length) : held;
    const out = this.pendingGap + body;
    this.pendingGap = tailNl;
    this.holdBuf = '';
    this.holdLineStart = 0;
    this.holdHasField = false;
    this.openOrphanTag = null;
    this.holding = null;
    if (held) {
      this.observeText(held);
      this.lineHead = held.endsWith('\n') ? '' : null;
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

      // In orphan mode, a real `<task-notification>` on a later line releases
      // the benign prefix and restarts as a full-envelope hold.
      if (
        this.holding === 'orphan' &&
        this.holdLineStart > 0 &&
        FULL_OPEN_RE.test(line)
      ) {
        const prefixHeld = this.holdBuf.slice(0, this.holdLineStart);
        const tailNl = prefixHeld.endsWith('\r\n')
          ? '\r\n'
          : prefixHeld.endsWith('\n')
            ? '\n'
            : '';
        const body = tailNl ? prefixHeld.slice(0, -tailNl.length) : prefixHeld;
        this.observeText(prefixHeld);
        out += this.emitRaw(this.pendingGap + body);
        this.pendingGap = tailNl;
        this.holding = 'full';
        this.holdBuf = this.holdBuf.slice(this.holdLineStart);
        this.holdLineStart = 0;
        this.holdHasField = false;
        this.openOrphanTag = null;
        continue;
      }

      // On a role-prefixed hold, release as prose unless the opening tag or
      // first non-blank line begins with a notification field (#20807, #21274).
      if (this.holding === 'full' && USER_ROLE_OPEN_RE.test(this.holdBuf)) {
        if (this.holdLineStart === 0) {
          if (isRoleMention(line)) {
            const remainder = this.holdBuf.slice(lineEnd);
            this.holdBuf = this.holdBuf.slice(0, lineEnd);
            return { out: out + this.failOpenHold(true), remainder };
          }
          if (OPENER_FIELD_RE.test(line)) {
            this.holdHasField = true;
          }
        } else if (!this.holdHasField && !/^[ \t]*\r?\n?$/.test(line)) {
          if (LINE_FIELD_RE.test(line)) {
            this.holdHasField = true;
          } else {
            const remainder = this.holdBuf.slice(this.holdLineStart);
            this.holdBuf = this.holdBuf.slice(0, this.holdLineStart);
            return { out: out + this.failOpenHold(true), remainder };
          }
        }
      }

      const closeMatch = CLOSE_TAG_RE.exec(line);
      if (closeMatch) {
        const afterTag =
          this.holdLineStart + closeMatch.index + '</task-notification>'.length;
        const remainder = this.holdBuf.slice(afterTag).replace(/^[ \t]+/, '');
        this.strippedAny = true;
        this.pendingGap = '';
        this.holdBuf = '';
        this.holdLineStart = 0;
        this.holdHasField = false;
        this.openOrphanTag = null;
        this.holding = null;
        this.lineHead = '';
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
    const head = this.lineHead ?? '';
    const out = this.pendingGap + head;
    this.pendingGap = '';
    this.lineHead = null;
    if (head) this.observeText(head);
    return this.emitRaw(out);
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
        if (this.dropGapOnEof && !(this.lineHead && this.lineHead.length > 0)) {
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
        const nl = queue.indexOf('\n');
        if (nl === -1) {
          this.observeInline(queue);
          out += this.emitRaw(queue);
          queue = '';
          break;
        }
        const chunk = queue.slice(0, nl);
        const endsCr = chunk.endsWith('\r');
        const body = endsCr ? chunk.slice(0, -1) : chunk;
        this.observeInline(body);
        this.flushPendingTicks();
        this.escaped = false;
        out += this.emitRaw(body);
        this.pendingGap = endsCr ? '\r\n' : '\n';
        this.lineHead = '';
        queue = queue.slice(nl + 1);
        continue;
      }

      // Line-head buffering: decide between blank line, fence, candidate, or prose.
      const nl = queue.indexOf('\n');
      const segment = nl === -1 ? queue : queue.slice(0, nl + 1);
      const rest = nl === -1 ? '' : queue.slice(nl + 1);
      const combined = this.lineHead + segment;

      if (nl !== -1 && /^[ \t]*\r?\n$/.test(combined)) {
        const prev = this.pendingGap + combined.replace(/\r?\n$/, '');
        if (prev) out += this.emitRaw(prev);
        this.openTicks = 0;
        this.pendingTicks = 0;
        this.escaped = false;
        this.pendingGap = combined.endsWith('\r\n') ? '\r\n' : '\n';
        this.lineHead = '';
        queue = rest;
        continue;
      }

      if (/^ {0,3}(?:`+|~+)/.test(combined)) {
        if (!isFinal && nl === -1 && combined.length < MAX_LINE_HEAD_CHARS) {
          this.lineHead = combined;
          queue = '';
          break;
        }
        const lineToEmit = this.pendingGap + combined;
        this.pendingGap = '';
        this.observePlainLine(combined);
        this.lineHead = nl === -1 ? null : '';
        out += this.emitRaw(lineToEmit);
        queue = rest;
        continue;
      }

      if (!this.fenceChar && this.openTicks === 0) {
        // The echoed user role can arrive one character at a time.
        if (!isFinal && /^ {0,3}(?:u|us|use|user)?$/i.test(combined)) {
          this.lineHead = combined;
          queue = rest;
          continue;
        }
        if (
          !isFinal &&
          nl === -1 &&
          /^ {0,3}(?:user)?<[^\n>]*$/i.test(combined) &&
          (combined.length < MAX_LINE_HEAD_CHARS ||
            (combined.length < MAX_OPEN_TAG_HEAD_CHARS &&
              KNOWN_OPEN_TAG_PREFIX_RE.test(combined)))
        ) {
          this.lineHead = combined;
          queue = '';
          break;
        }
        if (FULL_OPEN_RE.test(combined) || ORPHAN_START_RE.test(combined)) {
          this.holding = FULL_OPEN_RE.test(combined) ? 'full' : 'orphan';
          this.holdBuf = combined;
          this.holdLineStart = 0;
          this.holdHasField = false;
          this.openOrphanTag = null;
          this.lineHead = null;
          queue = rest;
          continue;
        }
      }

      if (nl !== -1) {
        const lineBody = combined.replace(/\r?\n$/, '');
        const nlStr = combined.endsWith('\r\n') ? '\r\n' : '\n';
        const emitText = this.pendingGap + lineBody;
        this.pendingGap = nlStr;
        this.observePlainLine(combined);
        this.lineHead = '';
        out += this.emitRaw(emitText);
        queue = rest;
      } else {
        this.lineHead = combined;
        out += this.flushLineHead();
        queue = '';
      }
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
            if (
              copy.partMetadata &&
              THOUGHT_SIGNATURE_ORIGIN_METADATA in copy.partMetadata
            ) {
              const {
                [THOUGHT_SIGNATURE_ORIGIN_METADATA]: _origin,
                ...remainingMeta
              } = copy.partMetadata;
              if (Object.keys(remainingMeta).length > 0) {
                copy.partMetadata = remainingMeta;
              } else {
                delete copy.partMetadata;
              }
            }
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
