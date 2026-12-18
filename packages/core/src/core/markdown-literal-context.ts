/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type HtmlBlockKind =
  | 'pre'
  | 'comment'
  | 'pi'
  | 'decl'
  | 'cdata'
  | 'blank';

export interface MarkdownLiteralContextOptions {
  /**
   * Lowercase HTML tag names excluded from CommonMark Type 6 HTML block
   * matching (e.g. `'summary'` when filtering `<task-notification>` leaks so a
   * standalone `<summary>...</summary>` does not suppress detection on later
   * lines without an intervening blank line).
   */
  excludeHtmlBlockTags?: ReadonlySet<string>;
  /**
   * Whether a bare Type 6 tag name terminated directly by EOL (e.g. `<th\n`
   * with no space or `>`) starts an HTML block. Defaults to `true` per
   * CommonMark §4.6; set to `false` when `<th` must remain an unresolved
   * `<think>` prefix for converter quarantine.
   */
  allowBareType6Eol?: boolean;
  /**
   * Whether a Type 6/7 block ends at its own matching close tag on any line
   * (`<div>\n...\n</div>`) or at a self-closing start tag (`<div/>`), instead of
   * only at a blank line. Defaults to `false` per CommonMark §4.6; set to `true`
   * when a demonstrably closed element must not shield later lines from
   * protocol-tag filtering.
   */
  endHtmlBlockAtCloseTag?: boolean;
}

const MAX_LINE_PREFIX = 256;
const HTML_END_TAIL_LEN = 16;

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

// CommonMark 0.31.2 §4.6 HTML block start conditions.
const HTML_TYPE1_START_RE =
  /^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const HTML_TYPE1_STREAMING_START_RE =
  /^ {0,3}<(?:pre|script|style|textarea)[ \t>]/i;
const HTML_TYPE1_END_RE = /<\/(?:pre|script|style|textarea)>/i;
const HTML_TYPE2_START_RE = /^ {0,3}<!--/;
const HTML_TYPE3_START_RE = /^ {0,3}<\?/;
const HTML_TYPE4_START_RE = /^ {0,3}<![A-Z]/;
const HTML_TYPE5_START_RE = /^ {0,3}<!\[CDATA\[/;
const HTML_TYPE6_START_RE = /^ {0,3}<\/?([a-z][a-z0-9-]*)(?:[ \t>]|\/?>|$)/i;
const HTML_TYPE6_STREAMING_START_RE =
  /^ {0,3}<\/?([a-z][a-z0-9-]*)(?:[ \t>]|\/?>)/i;
const HTML_TYPE7_LINE_RE =
  /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;
const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK_RE =
  /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const HTML_TAG_NAME_RE = /^ {0,3}<\/?([a-z][a-z0-9-]*)/i;
const SELF_CLOSING_HTML_START_RE =
  /^ {0,3}<[a-z][a-z0-9-]*(?:[^>"']|"[^"]*"|'[^']*')*\/>/i;
// HTML void elements have no close tag, so nothing on a later line can end them.
const HTML_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const HTML_TYPE6_TAGS = new Set([
  'address',
  'article',
  'aside',
  'base',
  'basefont',
  'blockquote',
  'body',
  'caption',
  'center',
  'col',
  'colgroup',
  'dd',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'frame',
  'frameset',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hr',
  'html',
  'iframe',
  'legend',
  'li',
  'link',
  'main',
  'menu',
  'menuitem',
  'nav',
  'noframes',
  'ol',
  'optgroup',
  'option',
  'p',
  'param',
  'search',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'title',
  'tr',
  'track',
  'ul',
]);

export function applyTickRun(openTicks: number, run: number): number {
  if (run === 0) return openTicks;
  if (openTicks === 0) return run;
  return openTicks === run ? 0 : openTicks;
}

// `tag` comes from HTML_TAG_NAME_RE, so it holds no regex metacharacters.
// The boundary character keeps `</picture>` from counting as a close of `<p>`,
// and requiring it avoids matching a partial tag at the rolling-tail edge.
function htmlTagEndMatcher(tag: string): RegExp {
  return new RegExp(`</${tag}\\s*>\\s*$`, 'i');
}

export function measureLeadingIndent(line: string): number {
  let indent = 0;
  for (let i = 0; i < line.length && indent < 4; i++) {
    const ch = line[i];
    if (ch === ' ') {
      indent += 1;
    } else if (ch === '\t') {
      indent = Math.min(4, indent + (4 - (indent % 4)));
    } else {
      break;
    }
  }
  return indent;
}

function matchesHtmlEnd(kind: HtmlBlockKind, text: string): boolean {
  switch (kind) {
    case 'pre':
      return HTML_TYPE1_END_RE.test(text);
    case 'comment':
      return text.includes('-->');
    case 'pi':
      return text.includes('?>');
    case 'decl':
      return text.includes('>');
    case 'cdata':
      return text.includes(']]>');
    case 'blank':
      return false;
    default: {
      const exhaustiveCheck: never = kind;
      return exhaustiveCheck;
    }
  }
}

/**
 * Streaming, O(1)-memory CommonMark literal-context tracker.
 *
 * Tracks fenced code blocks, inline backtick code spans, blank-separated
 * indented code blocks, and CommonMark raw HTML blocks (Types 1-7). Every
 * construct is scoped to its own lifetime and resets once closed, so an
 * earlier code span, fenced block, indented block, or HTML block never
 * permanently disables downstream protocol-tag filtering.
 */
export class MarkdownLiteralContextTracker {
  private readonly excludeHtmlBlockTags?: ReadonlySet<string>;
  private readonly allowBareType6Eol: boolean;
  private readonly endHtmlBlockAtCloseTag: boolean;

  private fenceChar: '`' | '~' | null = null;
  private fenceLen = 0;
  private htmlBlock: HtmlBlockKind | null = null;
  // Matching close tag of an open Type 6/7 block, tracked only when
  // `endHtmlBlockAtCloseTag` opts out of CommonMark's blank-line rule.
  private htmlBlockCloseEnd: RegExp | null = null;
  private openTicks = 0;
  private pendingTicks = 0;
  private escaped = false;
  private inParagraph = false;
  private inIndentedCode = false;

  // Incremental state for the currently unfinished line.
  private linePrefix = '';
  private lineTruncated = false;
  private lineOnlyTrailingWsAfterPrefix = true;
  private lineBlank = true;
  private lineIndent = 0;
  private lineHasContent = false;
  private lineHtmlStart: HtmlBlockKind | null = null;
  private lineHtmlClosed = false;
  private lineHtmlEndTail = '';
  private lineHtmlCloseEnd: RegExp | null = null;

  constructor(options?: MarkdownLiteralContextOptions) {
    this.excludeHtmlBlockTags = options?.excludeHtmlBlockTags;
    this.allowBareType6Eol = options?.allowBareType6Eol ?? true;
    this.endHtmlBlockAtCloseTag = options?.endHtmlBlockAtCloseTag ?? false;
  }

  clone(): MarkdownLiteralContextTracker {
    const copy = new MarkdownLiteralContextTracker({
      excludeHtmlBlockTags: this.excludeHtmlBlockTags,
      allowBareType6Eol: this.allowBareType6Eol,
      endHtmlBlockAtCloseTag: this.endHtmlBlockAtCloseTag,
    });
    copy.fenceChar = this.fenceChar;
    copy.fenceLen = this.fenceLen;
    copy.htmlBlock = this.htmlBlock;
    copy.htmlBlockCloseEnd = this.htmlBlockCloseEnd;
    copy.openTicks = this.openTicks;
    copy.pendingTicks = this.pendingTicks;
    copy.escaped = this.escaped;
    copy.inParagraph = this.inParagraph;
    copy.inIndentedCode = this.inIndentedCode;
    copy.linePrefix = this.linePrefix;
    copy.lineTruncated = this.lineTruncated;
    copy.lineOnlyTrailingWsAfterPrefix = this.lineOnlyTrailingWsAfterPrefix;
    copy.lineBlank = this.lineBlank;
    copy.lineIndent = this.lineIndent;
    copy.lineHasContent = this.lineHasContent;
    copy.lineHtmlStart = this.lineHtmlStart;
    copy.lineHtmlClosed = this.lineHtmlClosed;
    copy.lineHtmlEndTail = this.lineHtmlEndTail;
    copy.lineHtmlCloseEnd = this.lineHtmlCloseEnd;
    return copy;
  }

  /** Whether the stream is currently inside a fenced code block. */
  get inFence(): boolean {
    return this.fenceChar !== null;
  }

  /** Whether the stream is currently inside a raw HTML block. */
  get inHtmlBlock(): boolean {
    return this.htmlBlock !== null;
  }

  /** Whether the stream is currently inside an open inline backtick code span. */
  get inInlineCode(): boolean {
    return this.openTicks > 0;
  }

  /** Whether the immediately preceding character outside code was an unescaped backslash. */
  get isEscaped(): boolean {
    return this.escaped;
  }

  /**
   * Whether the stream is currently inside an open block or inline code
   * construct (excluding blank-separated indented code, which depends on the
   * next line's indentation).
   */
  get inLiteralContext(): boolean {
    return (
      this.fenceChar !== null || this.htmlBlock !== null || this.openTicks > 0
    );
  }

  /**
   * Whether a new line starting right now with `indent` leading columns (and
   * non-whitespace content if `hasNonWhitespace` is true) lies inside a
   * Markdown literal context (fence, raw HTML block, open inline code span, or
   * CommonMark indented code block).
   */
  isLineInLiteralContext(indent: number, hasNonWhitespace = true): boolean {
    if (this.fenceChar !== null || this.htmlBlock !== null) {
      return true;
    }
    const effectiveTicks = applyTickRun(this.openTicks, this.pendingTicks);
    if (effectiveTicks > 0) {
      return true;
    }
    if (
      hasNonWhitespace &&
      indent >= 4 &&
      (this.inIndentedCode || !this.inParagraph)
    ) {
      return true;
    }
    return false;
  }

  /**
   * Whether a mid-line position right now (before a non-backtick character such
   * as `<`) lies inside a literal construct (fence, HTML block, open inline
   * code span, or active indented code line).
   */
  isMidLineInLiteralContext(): boolean {
    if (this.fenceChar !== null || this.htmlBlock !== null) {
      return true;
    }
    if (this.lineHtmlStart !== null) {
      return true;
    }
    if (this.lineIndent >= 4 && (this.inIndentedCode || !this.inParagraph)) {
      return true;
    }
    return applyTickRun(this.openTicks, this.pendingTicks) > 0;
  }

  /** Feeds already-released text into the tracker. */
  feed(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === '\n') {
        this.finishLine();
      } else if (ch !== '\r') {
        this.feedLineChar(ch);
      }
    }
  }

  private get tracksLineHtmlEnd(): boolean {
    return (
      this.lineHtmlStart !== null &&
      (this.lineHtmlStart !== 'blank' || this.lineHtmlCloseEnd !== null)
    );
  }

  private matchesLineHtmlEnd(tail: string): boolean {
    if (this.lineHtmlStart === 'blank') {
      return this.lineHtmlCloseEnd?.test(tail) ?? false;
    }
    return (
      this.lineHtmlStart !== null && matchesHtmlEnd(this.lineHtmlStart, tail)
    );
  }

  private feedLineChar(ch: string): void {
    if (!this.lineHasContent) {
      if (ch === ' ') {
        this.lineIndent = Math.min(4, this.lineIndent + 1);
      } else if (ch === '\t') {
        this.lineIndent = Math.min(
          4,
          this.lineIndent + (4 - (this.lineIndent % 4)),
        );
      } else {
        this.lineHasContent = true;
        this.lineBlank = false;
      }
    }

    if (!this.lineTruncated) {
      if (this.linePrefix.length < MAX_LINE_PREFIX) {
        this.linePrefix += ch;
      } else {
        this.lineTruncated = true;
        this.lineOnlyTrailingWsAfterPrefix = ch === ' ' || ch === '\t';
      }
    } else if (this.lineOnlyTrailingWsAfterPrefix) {
      this.lineOnlyTrailingWsAfterPrefix = ch === ' ' || ch === '\t';
    }

    // Track Type 1-5 HTML block end condition on the current line in O(1) memory.
    if (this.htmlBlock !== null && this.htmlBlock !== 'blank') {
      this.lineHtmlEndTail = (this.lineHtmlEndTail + ch).slice(
        -HTML_END_TAIL_LEN,
      );
      if (matchesHtmlEnd(this.htmlBlock, this.lineHtmlEndTail)) {
        this.lineHtmlClosed = true;
      }
    } else if (this.htmlBlock === 'blank' && this.htmlBlockCloseEnd !== null) {
      // Opt-in close-tag rule: an open Type 6/7 block also ends on the line
      // that carries its own `</tag>`.
      this.lineHtmlEndTail = (this.lineHtmlEndTail + ch).slice(
        -HTML_END_TAIL_LEN,
      );
      // A quoted tag or a prose example can continue after the closing '>'.
      this.lineHtmlClosed = this.htmlBlockCloseEnd.test(this.lineHtmlEndTail);
    } else if (
      this.fenceChar === null &&
      this.htmlBlock === null &&
      !(this.lineIndent >= 4 && (this.inIndentedCode || !this.inParagraph))
    ) {
      if (this.lineHtmlStart === null && !this.lineTruncated) {
        const started = this.detectStreamingHtmlStart(this.linePrefix);
        if (started !== null) {
          this.lineHtmlStart = started;
          // A Type 6 block ends at a blank line, except that with
          // `endHtmlBlockAtCloseTag` a start line that also closes its own
          // element (`<div>Done.</div>`) leaves nothing open. Track that close
          // tag incrementally so it is still found past MAX_LINE_PREFIX.
          if (started === 'blank' && this.endHtmlBlockAtCloseTag) {
            const tag = HTML_TAG_NAME_RE.exec(this.linePrefix)?.[1];
            this.lineHtmlCloseEnd = tag ? htmlTagEndMatcher(tag) : null;
          }
          if (this.tracksLineHtmlEnd) {
            this.lineHtmlEndTail = this.linePrefix.slice(-HTML_END_TAIL_LEN);
            if (this.matchesLineHtmlEnd(this.lineHtmlEndTail)) {
              this.lineHtmlClosed = true;
            }
          }
        }
      } else if (
        this.tracksLineHtmlEnd &&
        (!this.lineHtmlClosed || this.lineHtmlStart === 'blank')
      ) {
        this.lineHtmlEndTail = (this.lineHtmlEndTail + ch).slice(
          -HTML_END_TAIL_LEN,
        );
        this.lineHtmlClosed = this.matchesLineHtmlEnd(this.lineHtmlEndTail);
      }
    }

    // Inline backtick tracking (inactive inside fences, HTML blocks, or indented code).
    if (
      this.fenceChar === null &&
      this.htmlBlock === null &&
      !(this.lineIndent >= 4 && (this.inIndentedCode || !this.inParagraph))
    ) {
      if (ch === '`' && !this.escaped) {
        this.pendingTicks++;
      } else {
        if (this.pendingTicks > 0) {
          this.openTicks = applyTickRun(this.openTicks, this.pendingTicks);
          this.pendingTicks = 0;
        }
        if (this.escaped) {
          this.escaped = false;
        } else if (ch === '\\' && this.openTicks === 0) {
          this.escaped = true;
        }
      }
    }
  }

  private detectStreamingHtmlStart(prefix: string): HtmlBlockKind | null {
    if (prefix.length < 2 || !prefix.includes('<')) return null;
    if (HTML_TYPE5_START_RE.test(prefix)) return 'cdata';
    if (HTML_TYPE2_START_RE.test(prefix)) return 'comment';
    if (HTML_TYPE3_START_RE.test(prefix)) return 'pi';
    if (HTML_TYPE4_START_RE.test(prefix)) return 'decl';
    if (HTML_TYPE1_STREAMING_START_RE.test(prefix)) return 'pre';
    const type6 = HTML_TYPE6_STREAMING_START_RE.exec(prefix);
    if (type6) {
      const tag = type6[1]!.toLowerCase();
      if (HTML_TYPE6_TAGS.has(tag) && !this.excludeHtmlBlockTags?.has(tag)) {
        return 'blank';
      }
    }
    return null;
  }

  private detectLineHtmlBlock(
    line: string,
    lineTruncated: boolean,
  ): HtmlBlockKind | null {
    if (HTML_TYPE5_START_RE.test(line)) return 'cdata';
    if (HTML_TYPE2_START_RE.test(line)) return 'comment';
    if (HTML_TYPE3_START_RE.test(line)) return 'pi';
    if (HTML_TYPE4_START_RE.test(line)) return 'decl';
    if (HTML_TYPE1_START_RE.test(line)) return 'pre';

    const type6Re = this.allowBareType6Eol
      ? HTML_TYPE6_START_RE
      : HTML_TYPE6_STREAMING_START_RE;
    const type6 = type6Re.exec(line);
    if (type6) {
      const tag = type6[1]!.toLowerCase();
      if (HTML_TYPE6_TAGS.has(tag) && !this.excludeHtmlBlockTags?.has(tag)) {
        return 'blank';
      }
    }

    // Type 7 cannot interrupt a paragraph.
    if (!this.inParagraph && !lineTruncated && HTML_TYPE7_LINE_RE.test(line)) {
      const tagMatch = /^ {0,3}<\/?([A-Za-z][A-Za-z0-9-]*)/.exec(line);
      const tag = tagMatch?.[1]?.toLowerCase();
      if (!tag || !this.excludeHtmlBlockTags?.has(tag)) {
        return 'blank';
      }
    }

    return null;
  }

  private finishLine(): void {
    const line = this.linePrefix;
    const isBlank = this.lineBlank;
    const indent = this.lineIndent;
    const truncated = this.lineTruncated;
    const onlyTrailingWs = this.lineOnlyTrailingWsAfterPrefix;
    const lineHtmlStart = this.lineHtmlStart;
    const lineHtmlClosed = this.lineHtmlClosed;

    // Reset per-line accumulators before updating block state.
    this.linePrefix = '';
    this.lineTruncated = false;
    this.lineOnlyTrailingWsAfterPrefix = true;
    this.lineBlank = true;
    this.lineIndent = 0;
    this.lineHasContent = false;
    this.lineHtmlStart = null;
    this.lineHtmlClosed = false;
    this.lineHtmlEndTail = '';
    this.lineHtmlCloseEnd = null;

    // Flush pending inline backticks at line break; backslash never escapes newline for backticks.
    if (this.pendingTicks > 0) {
      this.openTicks = applyTickRun(this.openTicks, this.pendingTicks);
      this.pendingTicks = 0;
    }
    this.escaped = false;

    // 1. Inside an open fenced code block.
    if (this.fenceChar !== null) {
      const close =
        !truncated || onlyTrailingWs ? FENCE_CLOSE_RE.exec(line) : null;
      if (
        close &&
        close[1]![0] === this.fenceChar &&
        close[1]!.length >= this.fenceLen
      ) {
        this.fenceChar = null;
        this.fenceLen = 0;
      }
      this.openTicks = 0;
      this.inIndentedCode = false;
      this.inParagraph = false;
      return;
    }

    // 2. Inside an open raw HTML block.
    if (this.htmlBlock !== null) {
      if (this.htmlBlock === 'blank') {
        if (isBlank || lineHtmlClosed) {
          this.htmlBlock = null;
          this.htmlBlockCloseEnd = null;
        }
      } else if (lineHtmlClosed) {
        this.htmlBlock = null;
      }
      this.openTicks = 0;
      this.inIndentedCode = false;
      this.inParagraph = false;
      return;
    }

    // 3. Blank line.
    if (isBlank) {
      this.openTicks = 0;
      this.inParagraph = false;
      // An indented code block can contain blank lines; keep `inIndentedCode`
      // as-is until a non-blank line with < 4 indent ends it.
      return;
    }

    // 4. Indented code block continuation or start (cannot interrupt a paragraph).
    if (indent >= 4 && (this.inIndentedCode || !this.inParagraph)) {
      this.inIndentedCode = true;
      this.openTicks = 0;
      this.inParagraph = false;
      return;
    }
    this.inIndentedCode = false;

    // 5. Fenced code block opener (0-3 leading spaces; backtick info string may not contain `` ` ``).
    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (
      fenceOpen &&
      !(fenceOpen[1]![0] === '`' && fenceOpen[2]!.includes('`'))
    ) {
      this.fenceChar = fenceOpen[1]![0] as '`' | '~';
      this.fenceLen = fenceOpen[1]!.length;
      this.openTicks = 0;
      this.inParagraph = false;
      return;
    }

    // 6. Raw HTML block opener (CommonMark Types 1-7).
    const startedHtml =
      lineHtmlStart ?? this.detectLineHtmlBlock(line, truncated);
    if (startedHtml !== null) {
      if (startedHtml === 'blank') {
        const tag = this.endHtmlBlockAtCloseTag
          ? HTML_TAG_NAME_RE.exec(line)?.[1]?.toLowerCase()
          : undefined;
        const closeEnd = tag ? htmlTagEndMatcher(tag) : null;
        // An element already closed on its start line — its own `</tag>`, a
        // self-closing `<div/>`, or a void `<hr>` — leaves nothing open, so it
        // must not shield later lines.
        const closedOnStartLine =
          lineHtmlClosed ||
          (!truncated && (closeEnd?.test(line) ?? false)) ||
          (tag !== undefined &&
            (HTML_VOID_TAGS.has(tag) || SELF_CLOSING_HTML_START_RE.test(line)));
        this.htmlBlock = closedOnStartLine ? null : 'blank';
        this.htmlBlockCloseEnd = closedOnStartLine ? null : closeEnd;
      } else {
        const closedOnStartLine =
          lineHtmlClosed || matchesHtmlEnd(startedHtml, line);
        this.htmlBlock = closedOnStartLine ? null : startedHtml;
      }
      this.openTicks = 0;
      this.inParagraph = false;
      return;
    }

    // 7. Non-paragraph leaf blocks (ATX heading, thematic break, setext underline).
    if (
      ATX_HEADING_RE.test(line) ||
      (!truncated && THEMATIC_BREAK_RE.test(line)) ||
      (this.inParagraph && !truncated && SETEXT_UNDERLINE_RE.test(line))
    ) {
      this.inParagraph = false;
      return;
    }

    // 8. Ordinary paragraph line.
    this.inParagraph = true;
  }
}
