/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { unified } from 'unified';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';

interface MarkdownPoint {
  offset?: number;
}

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string;
  identifier?: string;
  lang?: string | null;
  meta?: string | null;
  children?: MarkdownNode[];
  position?: { start: MarkdownPoint; end: MarkdownPoint };
}

interface Replacement {
  start: number;
  end: number;
  value: string;
}

export interface MarkdownDocumentPolicy {
  normalizeUrl(source: string): string | undefined;
  replaceImage(alt: string, source: string | undefined): string;
  onUrlChange(code: 'url_rejected' | 'url_sanitized'): void;
  onComplexityLimit?(): void;
}

const MARKDOWN_COMPLEXITY_FALLBACK =
  '[markdown omitted: complexity limit exceeded]';
const MAX_MARKDOWN_SOURCE_CHARACTERS = 400 * 1024;
const MAX_MARKDOWN_INLINE_DELIMITERS = 2_048;
const MAX_MARKDOWN_BRACKET_DEPTH = 512;
const MAX_MARKDOWN_BLOCKQUOTE_DEPTH = 512;
const MAX_MARKDOWN_AST_NODES = 20_000;
const MAX_MARKDOWN_AST_DEPTH = 512;
const MAX_MARKDOWN_LEADING_INDENT = 2 * MAX_MARKDOWN_AST_DEPTH;

const markdownParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath);

const MARKDOWN_HTML_IMAGE_PATTERN = /<img\b/i;
// Excluding `:`/`@` from the leading class keeps this a linear-time superset of
// angle-autolink shapes: the first class stops at the first delimiter instead of
// backtracking over every candidate on a long whitespace-free token.
const MARKDOWN_ANGLE_AUTOLINK_PATTERN = /<[^\s<>:@]*[:@][^\s<>]*>/;
const MARKDOWN_URL_LITERAL_PATTERN = /www\.|(?:https?|mailto|xmpp):/i;
// Match every domain shape `micromark-extension-gfm-autolink-literal` accepts,
// including domains that start with `.` (e.g. `a@.b`). The lookbehind anchors the
// local part to a run boundary so a long alphanumeric run before a non-email `@`
// cannot make `.test` re-scan the tail from every offset (quadratic).
const MARKDOWN_EMAIL_AUTOLINK_PATTERN = /(?<![-.\w+])[-.\w+]+@[-.\w.]*\.[-\w]+/;

// CommonMark §4.6 HTML block openers & closers, aligned with
// `micromark-core-commonmark/lib/html-flow.js`.
const HTML_BLOCK_TYPE1_OPEN_PATTERN =
  /^ {0,3}<(?:script|pre|style|textarea)(?:[\s>]|$)/i;
const HTML_BLOCK_TYPE1_CLOSE_PATTERN = /<\/(?:script|pre|style|textarea)>/i;
const HTML_BLOCK_TYPE2_OPEN_PATTERN = /^ {0,3}<!--/;
const HTML_BLOCK_TYPE2_CLOSE_PATTERN = /-->/;
const HTML_BLOCK_TYPE3_OPEN_PATTERN = /^ {0,3}<\?/;
const HTML_BLOCK_TYPE3_CLOSE_PATTERN = /\?>/;
const HTML_BLOCK_TYPE4_OPEN_PATTERN = /^ {0,3}<![A-Za-z]/;
const HTML_BLOCK_TYPE4_CLOSE_PATTERN = />/;
const HTML_BLOCK_TYPE5_OPEN_PATTERN = /^ {0,3}<!\[CDATA\[/;
const HTML_BLOCK_TYPE5_CLOSE_PATTERN = /\]\]>/;
const HTML_BLOCK_TYPE6_OPEN_PATTERN =
  /^ {0,3}<\/?([A-Za-z][A-Za-z0-9-]*)(?:[\s>]|\/>|$)/;
const HTML_BLOCK_TAG_NAMES = new Set([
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

function mayContainNavigableMarkdown(value: string): boolean {
  return (
    value.includes(']') ||
    value.includes('@') ||
    /www\.|(?:https?|mailto|javascript|data):/i.test(value) ||
    (value.includes('<') && value.includes('>'))
  );
}

// Necessary syntactic conditions for CommonMark + GFM nodes that
// `sanitizeMarkdownAst` acts on (`link`, `image`, `imageReference`,
// `definition`, raw `<img` HTML). Checked only after `scanMarkdownSourceBudget`
// succeeds and both `astNodeUpperBound` and `astDepthUpperBound` are within limits.
function mayContainMarkdownSanitizeTarget(value: string): boolean {
  return (
    value.includes('](') ||
    value.includes(']:') ||
    value.includes('![') ||
    MARKDOWN_HTML_IMAGE_PATTERN.test(value) ||
    MARKDOWN_ANGLE_AUTOLINK_PATTERN.test(value) ||
    MARKDOWN_URL_LITERAL_PATTERN.test(value) ||
    (value.includes('@') && MARKDOWN_EMAIL_AUTOLINK_PATTERN.test(value))
  );
}

function mayContainFencedCode(value: string): boolean {
  return value.includes('```') || value.includes('~~~');
}

function parseCheckedMarkdown(value: string): MarkdownNode | undefined {
  try {
    const root = markdownParser.parse(value) as unknown as MarkdownNode;
    return isMarkdownTreeWithinBudget(root) ? root : undefined;
  } catch {
    return undefined;
  }
}

export function parseMarkdown(value: string): MarkdownNode | undefined {
  if (!scanMarkdownSourceBudget(value).withinBudget) return undefined;
  return parseCheckedMarkdown(value);
}

function scanMarkdownSourceBudget(value: string): {
  withinBudget: boolean;
  astNodeUpperBound: number;
  astDepthUpperBound: number;
} {
  if (value.length > MAX_MARKDOWN_SOURCE_CHARACTERS) {
    return {
      withinBudget: false,
      astNodeUpperBound: Number.POSITIVE_INFINITY,
      astDepthUpperBound: Number.POSITIVE_INFINITY,
    };
  }
  const source = value.includes('\r') ? value.replace(/\r\n?/g, '\n') : value;
  let inlineDelimiters = 0;
  let paragraphInlineDelimiters = 0;
  let maxParagraphInlineDelimiters = 0;
  let bracketDepth = 0;
  let maxBracketDepth = 0;
  let maxBlockDepth = 0;
  let astNodeUpperBound = 1;
  let fence:
    | { character: string; length: number; blockquoteDepth: number }
    | undefined;
  let htmlBlock:
    | {
        readonly depth: number;
        readonly minIndent: number;
        readonly closePattern: RegExp | null;
      }
    | undefined;
  let inPlainParagraph = false;
  let prevLineHadHardBreak = false;
  let paragraphOpen = false;
  let paragraphBqDepth = 0;
  let prevBlockquoteDepth = 0;
  let prevLineWasBlank = true;
  // CommonMark §5.2 active list-container stack: each open item defines the
  // minimum column where a nested child list may start (`minChildIndent`) and
  // the maximum column before indentation becomes an indented code block
  // (`maxChildIndent = minChildIndent + 3`).
  const listIndentStack: Array<{
    readonly bq: number;
    readonly minChildIndent: number;
    readonly maxChildIndent: number;
  }> = [];
  // Sound lower bound on the nodes a GFM table alone contributes: one tableRow
  // per row, one tableCell per cell, and at least one inline node per non-empty
  // cell. Used to fail closed before paying for a parse that the post-parse
  // node check would reject anyway.
  let tableNodeLowerBound = 0;
  let inTable = false;
  let tableBlockquoteDepth = 0;
  let pendingHeaderCells: string[] | undefined;
  let pendingHeaderDepth = 0;
  const blockquoteMarkerPattern = / {0,3}>[ \t]?/y;
  const containerTokenPattern =
    /(?:>|[+\-*](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$))/y;
  for (const line of source.split('\n')) {
    const blockquoteOffsets = [0];
    let contentOffset = 0;
    let blockquoteDepth = 0;
    while (!fence || blockquoteDepth < fence.blockquoteDepth) {
      blockquoteMarkerPattern.lastIndex = contentOffset;
      const blockquoteMarker = blockquoteMarkerPattern.exec(line);
      if (!blockquoteMarker) break;
      contentOffset = blockquoteMarkerPattern.lastIndex;
      blockquoteDepth += 1;
      astNodeUpperBound += 2;
      blockquoteOffsets.push(contentOffset);
      if (!fence && blockquoteDepth > MAX_MARKDOWN_BLOCKQUOTE_DEPTH) {
        return {
          withinBudget: false,
          astNodeUpperBound,
          astDepthUpperBound: Number.POSITIVE_INFINITY,
        };
      }
    }
    const contentLine = contentOffset === 0 ? line : line.slice(contentOffset);
    // Exiting a deeper blockquote closes list containers opened inside it,
    // except when this line may be a lazy continuation of an open paragraph
    // inside that deeper blockquote (e.g. `> - a\npara\n>     - - -`).
    const popDeeperBlockquoteLists = (): void => {
      while (
        listIndentStack.length > 0 &&
        listIndentStack[listIndentStack.length - 1]!.bq > blockquoteDepth
      ) {
        listIndentStack.pop();
      }
    };
    if (blockquoteDepth > prevBlockquoteDepth) {
      paragraphOpen = false;
    } else if (blockquoteDepth < prevBlockquoteDepth && !paragraphOpen) {
      popDeeperBlockquoteLists();
    }
    prevBlockquoteDepth = blockquoteDepth;

    if (fence && blockquoteDepth < fence.blockquoteDepth) fence = undefined;
    const fenceText = (
      fence ? line.slice(blockquoteOffsets[fence.blockquoteDepth]) : contentLine
    ).replace(/^ {0,3}/, '');
    const fenceRun = /^(`+|~+)/.exec(fenceText)?.[1];
    if (fence) {
      if (
        fenceRun?.[0] === fence.character &&
        fenceRun.length >= fence.length &&
        fenceText.slice(fenceRun.length).trim() === ''
      ) {
        fence = undefined;
      }
      inPlainParagraph = false;
      prevLineHadHardBreak = false;
      paragraphOpen = false;
      prevLineWasBlank = false;
      continue;
    }

    let leadingIndent = 0;
    let leadingOffset = 0;
    for (; leadingOffset < contentLine.length; leadingOffset += 1) {
      const code = contentLine.charCodeAt(leadingOffset);
      if (code === 32) leadingIndent += 1;
      else if (code === 9) leadingIndent += 4 - (leadingIndent % 4);
      else break;
      if (leadingIndent > MAX_MARKDOWN_LEADING_INDENT) {
        return {
          withinBudget: false,
          astNodeUpperBound,
          astDepthUpperBound: Number.POSITIVE_INFINITY,
        };
      }
    }
    const isBlankContentLine = leadingOffset === contentLine.length;
    if (isBlankContentLine) {
      popDeeperBlockquoteLists();
    }
    const popListsDeeperThan = (indent: number): void => {
      popDeeperBlockquoteLists();
      while (
        listIndentStack.length > 0 &&
        listIndentStack[listIndentStack.length - 1]!.bq === blockquoteDepth &&
        indent < listIndentStack[listIndentStack.length - 1]!.minChildIndent
      ) {
        listIndentStack.pop();
      }
    };

    // Track CommonMark §4.6 HTML block types 1-7 per type:
    // - Types 1-5 close on their own closing token (even on the opening line)
    //   and do NOT close on a blank line; a closing line still belongs to the
    //   closing block and cannot open a new block on the same line.
    // - Type 6 closes on a blank line (or container exit) only.
    // - Type 7 (complete single open/closing tag on its own line) may open when
    //   there is no open paragraph, or on a lazy continuation line (`micromark`
    //   `html-flow.js`: `!interrupt || lazy`), where it belongs to the enclosing
    //   container and closes on container exit or blank line.
    // - Any HTML block opened inside a list item (`minIndent > 0`) also closes
    //   when a non-blank line dedents below `minIndent` and exits that list item.
    if (htmlBlock !== undefined) {
      if (blockquoteDepth < htmlBlock.depth) {
        htmlBlock = undefined;
      } else if (
        !isBlankContentLine &&
        htmlBlock.minIndent > 0 &&
        leadingIndent < htmlBlock.minIndent
      ) {
        htmlBlock = undefined;
      } else if (
        htmlBlock.closePattern === null &&
        line.slice(blockquoteOffsets[htmlBlock.depth]).trim() === ''
      ) {
        htmlBlock = undefined;
      }
    }
    let lineInHtmlBlock = htmlBlock !== undefined;
    if (htmlBlock !== undefined) {
      if (
        htmlBlock.closePattern !== null &&
        htmlBlock.closePattern.test(
          line.slice(blockquoteOffsets[htmlBlock.depth]),
        )
      ) {
        htmlBlock = undefined;
      }
    } else if (!isBlankContentLine) {
      let enclosingMinIndent = 0;
      for (let i = listIndentStack.length - 1; i >= 0; i -= 1) {
        const entry = listIndentStack[i]!;
        if (entry.bq !== blockquoteDepth) break;
        if (leadingIndent >= entry.minChildIndent) {
          enclosingMinIndent = entry.minChildIndent;
          break;
        }
      }
      const topListEntry =
        listIndentStack.length > 0
          ? listIndentStack[listIndentStack.length - 1]
          : undefined;
      const isLazyContainerLine =
        paragraphOpen &&
        (blockquoteDepth < paragraphBqDepth ||
          (topListEntry !== undefined &&
            topListEntry.bq === blockquoteDepth &&
            leadingIndent < topListEntry.minChildIndent));
      const htmlCandidate =
        enclosingMinIndent > 0
          ? stripLeadingColumns(contentLine, enclosingMinIndent)
          : contentLine;
      const closePattern = matchHtmlBlockOpener(
        htmlCandidate,
        !paragraphOpen || isLazyContainerLine,
      );
      if (closePattern !== undefined) {
        lineInHtmlBlock = true;
        // A type-7 tag opened on a lazy continuation line belongs to the
        // enclosing container (matching micromark's lazy htmlFlow behaviour);
        // any non-lazy HTML block opener ends deeper list items.
        const isType7OnLazyLine =
          isLazyContainerLine &&
          closePattern === null &&
          matchHtmlBlockOpener(htmlCandidate, false) === undefined;
        if (isType7OnLazyLine) {
          htmlBlock = {
            depth: Math.max(blockquoteDepth, paragraphBqDepth),
            minIndent:
              topListEntry !== undefined &&
              topListEntry.bq === Math.max(blockquoteDepth, paragraphBqDepth)
                ? topListEntry.minChildIndent
                : enclosingMinIndent,
            closePattern: null,
          };
        } else {
          popListsDeeperThan(leadingIndent);
          if (closePattern === null || !closePattern.test(htmlCandidate)) {
            htmlBlock = {
              depth: blockquoteDepth,
              minIndent: enclosingMinIndent,
              closePattern,
            };
          }
        }
      }
    }
    if (lineInHtmlBlock) {
      inTable = false;
      pendingHeaderCells = undefined;
      inPlainParagraph = false;
      prevLineHadHardBreak = false;
      paragraphOpen = false;
      prevLineWasBlank = false;
    }

    if (!lineInHtmlBlock && fenceRun && fenceRun.length >= 3) {
      const character = fenceRun[0];
      const info = fenceText.slice(fenceRun.length);
      if (character !== '`' || !info.includes('`')) {
        popListsDeeperThan(leadingIndent);
        fence = { character, length: fenceRun.length, blockquoteDepth };
        astNodeUpperBound += 2;
        inTable = false;
        pendingHeaderCells = undefined;
        inPlainParagraph = false;
        prevLineHadHardBreak = false;
        paragraphOpen = false;
        prevLineWasBlank = false;
        continue;
      }
    }

    if (isBlankContentLine) {
      astNodeUpperBound += 1;
      paragraphInlineDelimiters = 0;
      inPlainParagraph = false;
      prevLineHadHardBreak = false;
      paragraphOpen = false;
      prevLineWasBlank = true;
      // A blank line ends a GFM table; without this reset, pipe-bearing prose
      // after the table would keep accruing the table node lower bound.
      inTable = false;
      pendingHeaderCells = undefined;
      continue;
    }

    const thematicBreak = !lineInHtmlBlock && isThematicBreakLine(contentLine);
    const atxHeading =
      !lineInHtmlBlock &&
      leadingIndent <= 3 &&
      ATX_HEADING_PATTERN.test(contentLine);

    if (thematicBreak || atxHeading) {
      popListsDeeperThan(leadingIndent);
    }

    // Resolve container nesting via CommonMark §5.2 list indentation rules:
    // a marker-bearing line opens a list item only when its indentation falls
    // within 0..3 columns of the enclosing list item's content column (or 0..3
    // at top level). Greater indentation is a shallow indented code block, not
    // deep list nesting (F2).
    let containerMarkers = 0;
    let lineListDepth = 0;
    if (!lineInHtmlBlock && !thematicBreak && !atxHeading) {
      containerTokenPattern.lastIndex = leadingOffset;
      const firstMarker = containerTokenPattern.exec(contentLine);
      if (firstMarker) {
        let enclosingIdx = -1;
        for (let i = listIndentStack.length - 1; i >= 0; i -= 1) {
          const entry = listIndentStack[i]!;
          if (entry.bq !== blockquoteDepth) break;
          if (leadingIndent >= entry.minChildIndent) {
            enclosingIdx = i;
            break;
          }
        }
        const canOpenListHere =
          enclosingIdx >= 0
            ? leadingIndent <= listIndentStack[enclosingIdx]!.maxChildIndent
            : leadingIndent <= 3;
        if (canOpenListHere) {
          if (enclosingIdx >= 0) {
            listIndentStack.length = enclosingIdx + 1;
          } else {
            while (
              listIndentStack.length > 0 &&
              listIndentStack[listIndentStack.length - 1]!.bq ===
                blockquoteDepth
            ) {
              listIndentStack.pop();
            }
          }
          let markerOffset = leadingOffset;
          let markerCol = leadingIndent;
          while (markerOffset < contentLine.length) {
            containerTokenPattern.lastIndex = markerOffset;
            const match = containerTokenPattern.exec(contentLine);
            if (!match) break;
            containerMarkers += 1;
            const tokenLen = match[0].length;
            const isBqMarker = match[0] === '>';
            const afterTokenOffset = markerOffset + tokenLen;
            let afterSpaces = 0;
            let nextOffset = afterTokenOffset;
            let nextCol = markerCol + tokenLen;
            while (nextOffset < contentLine.length) {
              const code = contentLine.charCodeAt(nextOffset);
              if (code === 32) {
                afterSpaces += 1;
                nextCol += 1;
                nextOffset += 1;
              } else if (code === 9) {
                const tabAdvance = 4 - (nextCol % 4);
                afterSpaces += tabAdvance;
                nextCol += tabAdvance;
                nextOffset += 1;
              } else {
                break;
              }
            }
            const effectiveSpaces = isBqMarker
              ? Math.min(afterSpaces, 1)
              : afterSpaces >= 1 &&
                  afterSpaces <= 4 &&
                  nextOffset < contentLine.length
                ? afterSpaces
                : 1;
            const minChildIndent = markerCol + tokenLen + effectiveSpaces;
            listIndentStack.push({
              bq: blockquoteDepth,
              minChildIndent,
              maxChildIndent: minChildIndent + 3,
            });
            if (
              blockquoteDepth + listIndentStack.length * 2 >
              MAX_MARKDOWN_AST_DEPTH
            ) {
              return {
                withinBudget: false,
                astNodeUpperBound: astNodeUpperBound + containerMarkers * 2,
                astDepthUpperBound: Number.POSITIVE_INFINITY,
              };
            }
            // Check whether another container marker immediately follows within
            // 0..3 columns of the new item's content start.
            if (
              nextOffset >= contentLine.length ||
              nextCol > minChildIndent + 3
            ) {
              break;
            }
            markerOffset = nextOffset;
            markerCol = nextCol;
          }
        }
      } else if (prevLineWasBlank || !paragraphOpen) {
        // When there is no open paragraph to lazily continue, any dedented
        // non-marker line closes list containers deeper than its indentation.
        popListsDeeperThan(leadingIndent);
      }
      lineListDepth = listIndentStack.length * 2;
    }

    // Track GFM tables after block-interrupting constructs (`thematicBreak`,
    // `atxHeading`, list items, 4+ column indented code) so those constructs
    // properly terminate `inTable` instead of accruing fake table-row nodes.
    if (!lineInHtmlBlock) {
      if (
        thematicBreak ||
        atxHeading ||
        containerMarkers > 0 ||
        leadingIndent > 3
      ) {
        inTable = false;
        pendingHeaderCells = undefined;
      } else {
        const cells = tableCellsOf(contentLine);
        if (inTable) {
          if (cells && blockquoteDepth === tableBlockquoteDepth) {
            tableNodeLowerBound +=
              1 +
              cells.length +
              cells.filter((cell) => cell.trim() !== '').length;
          } else {
            inTable = false;
            pendingHeaderCells = cells;
            pendingHeaderDepth = blockquoteDepth;
          }
        } else if (
          cells &&
          pendingHeaderCells &&
          blockquoteDepth === pendingHeaderDepth &&
          cells.length === pendingHeaderCells.length &&
          MARKDOWN_TABLE_DELIMITER_PATTERN.test(contentLine)
        ) {
          inTable = true;
          tableBlockquoteDepth = blockquoteDepth;
          tableNodeLowerBound +=
            2 +
            pendingHeaderCells.length +
            pendingHeaderCells.filter((cell) => cell.trim() !== '').length;
          pendingHeaderCells = undefined;
        } else {
          pendingHeaderCells = cells;
          pendingHeaderDepth = blockquoteDepth;
        }
        if (tableNodeLowerBound > MAX_MARKDOWN_AST_NODES) {
          return {
            withinBudget: false,
            astNodeUpperBound,
            astDepthUpperBound: Number.POSITIVE_INFINITY,
          };
        }
      }
    }

    const firstNonSpaceCode = contentLine.charCodeAt(leadingOffset);
    const startsBlockConstruct =
      firstNonSpaceCode === 35 || // #
      firstNonSpaceCode === 61 || // =
      firstNonSpaceCode === 45 || // -
      firstNonSpaceCode === 60 || // <
      firstNonSpaceCode === 96 || // `
      firstNonSpaceCode === 126 || // ~
      firstNonSpaceCode === 124; // |
    const isPlainContinuation =
      inPlainParagraph &&
      !prevLineHadHardBreak &&
      !lineInHtmlBlock &&
      !thematicBreak &&
      blockquoteDepth === 0 &&
      leadingIndent < 4 &&
      containerMarkers === 0 &&
      !startsBlockConstruct &&
      !contentLine.includes('|');
    astNodeUpperBound += isPlainContinuation ? 1 : 6;
    inPlainParagraph =
      !lineInHtmlBlock &&
      !thematicBreak &&
      blockquoteDepth === 0 &&
      leadingIndent < 4 &&
      containerMarkers === 0 &&
      !startsBlockConstruct &&
      !contentLine.includes('|');
    prevLineHadHardBreak =
      contentLine.endsWith('  ') || contentLine.endsWith('\\');
    if (!lineInHtmlBlock) {
      if (thematicBreak || atxHeading) {
        paragraphOpen = false;
        paragraphBqDepth = 0;
      } else if (!(leadingIndent >= 4 && !paragraphOpen)) {
        if (!paragraphOpen) {
          paragraphBqDepth = blockquoteDepth;
        }
        paragraphOpen = true;
      }
    }
    prevLineWasBlank = false;

    astNodeUpperBound += containerMarkers * 2;
    const lineBlockDepth = blockquoteDepth + lineListDepth;
    if (lineBlockDepth > maxBlockDepth) maxBlockDepth = lineBlockDepth;
    if (lineBlockDepth > MAX_MARKDOWN_AST_DEPTH && !lineInHtmlBlock) {
      return {
        withinBudget: false,
        astNodeUpperBound,
        astDepthUpperBound: Number.POSITIVE_INFINITY,
      };
    }

    let escaped = false;
    for (let i = 0; i < contentLine.length; i += 1) {
      const code = contentLine.charCodeAt(i);
      if (escaped) {
        escaped = false;
        continue;
      }
      if (code === 92) {
        escaped = true;
        astNodeUpperBound += 2;
        continue;
      }
      if (code === 91) {
        bracketDepth += 1;
        if (bracketDepth > maxBracketDepth) maxBracketDepth = bracketDepth;
        astNodeUpperBound += 3;
        if (bracketDepth > MAX_MARKDOWN_BRACKET_DEPTH) {
          return {
            withinBudget: false,
            astNodeUpperBound,
            astDepthUpperBound: Number.POSITIVE_INFINITY,
          };
        }
      } else if (code === 93) {
        bracketDepth = Math.max(0, bracketDepth - 1);
        astNodeUpperBound += 3;
      } else if (code === 42 || code === 95 || code === 126 || code === 36) {
        inlineDelimiters += 1;
        paragraphInlineDelimiters += 1;
        if (paragraphInlineDelimiters > maxParagraphInlineDelimiters) {
          maxParagraphInlineDelimiters = paragraphInlineDelimiters;
        }
        astNodeUpperBound += 3;
        if (inlineDelimiters > MAX_MARKDOWN_INLINE_DELIMITERS) {
          return {
            withinBudget: false,
            astNodeUpperBound,
            astDepthUpperBound: Number.POSITIVE_INFINITY,
          };
        }
      } else if (
        code === 96 ||
        code === 124 ||
        code === 60 ||
        code === 33 ||
        code === 38
      ) {
        astNodeUpperBound += 3;
      }
    }
  }
  const astDepthUpperBound =
    4 +
    maxBlockDepth +
    maxBracketDepth +
    Math.floor(maxParagraphInlineDelimiters / 2);
  return { withinBudget: true, astNodeUpperBound, astDepthUpperBound };
}

function isAstGuaranteedWithinBudget(scan: {
  astNodeUpperBound: number;
  astDepthUpperBound: number;
}): boolean {
  return (
    scan.astNodeUpperBound <= MAX_MARKDOWN_AST_NODES &&
    scan.astDepthUpperBound <= MAX_MARKDOWN_AST_DEPTH
  );
}

const ATX_HEADING_PATTERN = /^ {0,3}#{1,6}(?:[ \t]|$)/;

function stripLeadingColumns(line: string, columns: number): string {
  let col = 0;
  let i = 0;
  while (i < line.length && col < columns) {
    const code = line.charCodeAt(i);
    if (code === 32) {
      col += 1;
      i += 1;
    } else if (code === 9) {
      const nextCol = col + (4 - (col % 4));
      if (nextCol > columns) {
        return ' '.repeat(nextCol - columns) + line.slice(i + 1);
      }
      col = nextCol;
      i += 1;
    } else {
      break;
    }
  }
  return line.slice(i);
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiAlpha(code) || (code >= 48 && code <= 57);
}

// Linear single-pass CommonMark §4.6 type-7 complete open/closing tag check.
// Mirrors the exact state transitions of `micromark-core-commonmark/lib/html-flow.js`
// (`completeAttributeNameBefore` through `completeEnd`) without regex backtracking:
// notably `/` immediately after `=` (`<a b=/>`) and `=` inside unquoted values
// (`<a href=?page=1>`) transition through `completeAttributeNameAfter` identically
// to micromark. Only called when the line cannot interrupt a paragraph.
function isCompleteType7HtmlTagLine(line: string): boolean {
  const len = line.length;
  let i = 0;
  let spaces = 0;
  while (i < len && line.charCodeAt(i) === 32 && spaces < 3) {
    i += 1;
    spaces += 1;
  }
  if (i >= len || line.charCodeAt(i) !== 60) return false;
  i += 1;
  let closingTag = false;
  if (i < len && line.charCodeAt(i) === 47) {
    closingTag = true;
    i += 1;
  }
  if (i >= len || !isAsciiAlpha(line.charCodeAt(i))) return false;
  i += 1;
  while (i < len) {
    const code = line.charCodeAt(i);
    if (isAsciiAlnum(code) || code === 45) i += 1;
    else break;
  }
  if (closingTag) {
    while (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) {
      i += 1;
    }
    if (i >= len || line.charCodeAt(i) !== 62) return false;
    i += 1;
  } else {
    type State =
      | 'afterTagName'
      | 'attrNameBefore'
      | 'attrName'
      | 'attrNameAfter'
      | 'attrValueBefore'
      | 'attrValueQuoted'
      | 'attrValueUnquoted'
      | 'attrValueQuotedAfter';
    let state: State = 'afterTagName';
    let quoteChar = 0;
    let closed = false;
    while (true) {
      const code = i < len ? line.charCodeAt(i) : -1;
      if (state === 'afterTagName') {
        if (code === 47) {
          i += 1;
          if (i >= len || line.charCodeAt(i) !== 62) return false;
          i += 1;
          closed = true;
          break;
        }
        if (code === 62) {
          i += 1;
          closed = true;
          break;
        }
        if (code === 32 || code === 9) {
          i += 1;
          state = 'attrNameBefore';
          continue;
        }
        return false;
      }
      if (state === 'attrNameBefore') {
        if (code === 32 || code === 9) {
          i += 1;
          continue;
        }
        if (code === 47) {
          i += 1;
          if (i >= len || line.charCodeAt(i) !== 62) return false;
          i += 1;
          closed = true;
          break;
        }
        if (code === 62) {
          i += 1;
          closed = true;
          break;
        }
        if (isAsciiAlpha(code) || code === 95 || code === 58) {
          i += 1;
          state = 'attrName';
          continue;
        }
        return false;
      }
      if (state === 'attrName') {
        if (
          isAsciiAlnum(code) ||
          code === 95 ||
          code === 46 ||
          code === 58 ||
          code === 45
        ) {
          i += 1;
          continue;
        }
        state = 'attrNameAfter';
        continue;
      }
      if (state === 'attrNameAfter') {
        if (code === 32 || code === 9) {
          i += 1;
          continue;
        }
        if (code === 61) {
          i += 1;
          state = 'attrValueBefore';
          continue;
        }
        state = 'attrNameBefore';
        continue;
      }
      if (state === 'attrValueBefore') {
        if (code === 32 || code === 9) {
          i += 1;
          continue;
        }
        if (
          code === -1 ||
          code === 60 ||
          code === 61 ||
          code === 62 ||
          code === 96
        ) {
          return false;
        }
        if (code === 34 || code === 39) {
          quoteChar = code;
          i += 1;
          state = 'attrValueQuoted';
          continue;
        }
        state = 'attrValueUnquoted';
        continue;
      }
      if (state === 'attrValueQuoted') {
        if (code === -1) return false;
        i += 1;
        if (code === quoteChar) {
          state = 'attrValueQuotedAfter';
        }
        continue;
      }
      if (state === 'attrValueQuotedAfter') {
        if (code === 47 || code === 62 || code === 32 || code === 9) {
          state = 'attrNameBefore';
          continue;
        }
        return false;
      }
      // attrValueUnquoted: stop and re-dispatch to `attrNameAfter`, mirroring
      // `micromark`'s `completeAttributeValueUnquoted`.
      if (
        code === -1 ||
        code === 32 ||
        code === 9 ||
        code === 34 ||
        code === 39 ||
        code === 47 ||
        code === 60 ||
        code === 61 ||
        code === 62 ||
        code === 96
      ) {
        state = 'attrNameAfter';
        continue;
      }
      i += 1;
    }
    if (!closed) return false;
  }
  while (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) {
    i += 1;
  }
  return i === len;
}

// Returns the per-type closing pattern for CommonMark §4.6 HTML blocks
// (types 1-5), `null` for types 6 and 7 (which end only on a blank line), or
// `undefined` when the line does not open a block.
function matchHtmlBlockOpener(
  line: string,
  allowType7: boolean,
): RegExp | null | undefined {
  if (HTML_BLOCK_TYPE1_OPEN_PATTERN.test(line)) {
    return HTML_BLOCK_TYPE1_CLOSE_PATTERN;
  }
  if (HTML_BLOCK_TYPE2_OPEN_PATTERN.test(line)) {
    return HTML_BLOCK_TYPE2_CLOSE_PATTERN;
  }
  if (HTML_BLOCK_TYPE3_OPEN_PATTERN.test(line)) {
    return HTML_BLOCK_TYPE3_CLOSE_PATTERN;
  }
  if (HTML_BLOCK_TYPE4_OPEN_PATTERN.test(line)) {
    return HTML_BLOCK_TYPE4_CLOSE_PATTERN;
  }
  if (HTML_BLOCK_TYPE5_OPEN_PATTERN.test(line)) {
    return HTML_BLOCK_TYPE5_CLOSE_PATTERN;
  }
  const tag = HTML_BLOCK_TYPE6_OPEN_PATTERN.exec(line)?.[1];
  if (tag !== undefined && HTML_BLOCK_TAG_NAMES.has(tag.toLowerCase())) {
    return null;
  }
  if (allowType7 && isCompleteType7HtmlTagLine(line)) {
    return null;
  }
  return undefined;
}

function isThematicBreakLine(line: string): boolean {
  return /^(?:-{3,}|_{3,}|\*{3,})$/.test(line.replace(/[ \t]/g, ''));
}

// GFM delimiter row, e.g. `| --- | :--: |`. Only a header followed by this row
// opens a table; pipe-bearing prose must not be counted as table cells.
const MARKDOWN_TABLE_DELIMITER_PATTERN =
  /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

function tableCellsOf(line: string): string[] | undefined {
  if (!line.includes('|')) return undefined;
  const parts: string[] = [];
  let start = 0;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (code === 92) {
      escaped = true;
      continue;
    }
    if (code === 124) {
      parts.push(line.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(line.slice(start));
  if (parts.length < 2) return undefined;
  if (parts[0]!.trim() === '') parts.shift();
  if (parts.length > 0 && parts[parts.length - 1]!.trim() === '') parts.pop();
  return parts;
}

export function walkMarkdown(
  node: MarkdownNode,
  visit: (node: MarkdownNode) => boolean | void,
): void {
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visit(current) === false) continue;
    const children = current.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
}

function isMarkdownTreeWithinBudget(root: MarkdownNode): boolean {
  const stack: Array<{ node: MarkdownNode; depth: number }> = [
    { node: root, depth: 0 },
  ];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    nodes += 1;
    if (
      nodes > MAX_MARKDOWN_AST_NODES ||
      current.depth > MAX_MARKDOWN_AST_DEPTH
    ) {
      return false;
    }
    for (const child of current.node.children ?? []) {
      stack.push({ node: child, depth: current.depth + 1 });
    }
  }
  return true;
}

function rangeOf(
  node: MarkdownNode,
): { start: number; end: number } | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return typeof start === 'number' && typeof end === 'number'
    ? { start, end }
    : undefined;
}

function applyReplacements(value: string, replacements: Replacement[]): string {
  let result = value;
  let previousStart = Number.POSITIVE_INFINITY;
  for (const replacement of replacements.sort(
    (left, right) => right.start - left.start,
  )) {
    if (replacement.end > previousStart) continue;
    result =
      result.slice(0, replacement.start) +
      replacement.value +
      result.slice(replacement.end);
    previousStart = replacement.start;
  }
  return result;
}

function normalizedIdentifier(node: MarkdownNode): string | undefined {
  return node.identifier?.trim().toLowerCase();
}

function markdownText(node: MarkdownNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') {
    return node.value ?? '';
  }
  if (node.type === 'image') return node.alt ?? '';
  return (node.children ?? []).map(markdownText).join('');
}

function escapeLabel(value: string): string {
  return value.replace(/([\\[\]])/g, '\\$1');
}

function safeLinkReplacement(
  original: string,
  node: MarkdownNode,
  safe: string | undefined,
): string {
  if (!safe) {
    return original.trimStart().startsWith('[')
      ? escapeLabel(markdownText(node))
      : '[link omitted]';
  }
  if (!original.trimStart().startsWith('[')) return safe;
  return `[${escapeLabel(markdownText(node))}](${markdownDestination(safe)})`;
}

function markdownDestination(value: string): string {
  return `<${value.replaceAll('<', '%3C').replaceAll('>', '%3E')}>`;
}

function sanitizeMarkdownAst(
  value: string,
  root: MarkdownNode,
  policy: MarkdownDocumentPolicy,
): { text: string; hadImage: boolean } {
  const definitions = new Map<string, MarkdownNode>();
  const imageDefinitionIds = new Set<string>();
  const linkDefinitionIds = new Set<string>();
  walkMarkdown(root, (node) => {
    if (node.type === 'definition') {
      const identifier = normalizedIdentifier(node);
      if (identifier && !definitions.has(identifier)) {
        definitions.set(identifier, node);
      }
    } else if (node.type === 'imageReference') {
      const identifier = normalizedIdentifier(node);
      if (identifier) imageDefinitionIds.add(identifier);
    } else if (node.type === 'linkReference') {
      const identifier = normalizedIdentifier(node);
      if (identifier) linkDefinitionIds.add(identifier);
    }
  });

  const replacements: Replacement[] = [];
  let hadImage = false;
  walkMarkdown(root, (node) => {
    const range = rangeOf(node);
    if (!range) return;
    if (node.type === 'code' || node.type === 'inlineCode') return false;
    if (node.type === 'image') {
      hadImage = true;
      replacements.push({
        ...range,
        value: policy.replaceImage(node.alt ?? '', node.url),
      });
      return false;
    }
    if (node.type === 'imageReference') {
      hadImage = true;
      const definition = definitions.get(normalizedIdentifier(node) ?? '');
      replacements.push({
        ...range,
        value: policy.replaceImage(node.alt ?? '', definition?.url),
      });
      return false;
    }
    if (
      node.type === 'html' &&
      MARKDOWN_HTML_IMAGE_PATTERN.test(node.value ?? '')
    ) {
      hadImage = true;
      replacements.push({
        ...range,
        value: policy.replaceImage('', undefined),
      });
      return false;
    }
    if (node.type === 'definition') {
      const identifier = normalizedIdentifier(node);
      if (
        identifier &&
        imageDefinitionIds.has(identifier) &&
        !linkDefinitionIds.has(identifier)
      ) {
        replacements.push({ ...range, value: '' });
        return false;
      }
      const source = node.url ?? '';
      const safe = policy.normalizeUrl(source);
      if (safe === source) return false;
      policy.onUrlChange(safe ? 'url_sanitized' : 'url_rejected');
      replacements.push({
        ...range,
        value:
          safe && identifier
            ? `[${escapeLabel(identifier)}]: ${markdownDestination(safe)}`
            : '',
      });
      return false;
    }
    if (node.type === 'link') {
      const source = node.url ?? '';
      const safe = policy.normalizeUrl(source);
      if (safe === source) return;
      policy.onUrlChange(safe ? 'url_sanitized' : 'url_rejected');
      replacements.push({
        ...range,
        value: safeLinkReplacement(
          value.slice(range.start, range.end),
          node,
          safe,
        ),
      });
      return false;
    }
    return undefined;
  });
  return {
    text:
      replacements.length === 0
        ? value
        : applyReplacements(value, replacements),
    hadImage,
  };
}

/**
 * @internal Reference oracle for tests only. Production export paths use
 * {@link sanitizeAndTransformMarkdownDocument} / {@link validateMarkdownDocument};
 * do not add new production callers of this single-pass sanitizer.
 */
export function sanitizeMarkdownDocument(
  value: string,
  policy: MarkdownDocumentPolicy,
): string {
  if (!mayContainNavigableMarkdown(value)) return value;
  const scan = scanMarkdownSourceBudget(value);
  if (!scan.withinBudget) {
    policy.onComplexityLimit?.();
    return MARKDOWN_COMPLEXITY_FALLBACK;
  }
  if (
    isAstGuaranteedWithinBudget(scan) &&
    !mayContainMarkdownSanitizeTarget(value)
  ) {
    return value;
  }
  const root = parseCheckedMarkdown(value);
  if (!root) {
    policy.onComplexityLimit?.();
    return MARKDOWN_COMPLEXITY_FALLBACK;
  }
  return sanitizeMarkdownAst(value, root, policy).text;
}

function richLanguage(node: MarkdownNode): string | undefined {
  if (node.type !== 'code' || !node.lang) return undefined;
  const language = node.lang.trim().toLowerCase();
  return ['text', 'plain', 'plaintext'].includes(language)
    ? undefined
    : language;
}

function demoteFence(
  value: string,
  node: MarkdownNode,
  language: string,
): Replacement | undefined {
  const range = rangeOf(node);
  if (!range) return undefined;
  const relativeLineEnd = value.slice(range.start, range.end).search(/[\r\n]/);
  const end =
    relativeLineEnd === -1 ? range.end : range.start + relativeLineEnd;
  const opening = value.slice(range.start, end);
  const match = /^(`{3,}|~{3,})[ \t]*(\S+)(.*)$/.exec(opening);
  if (!match) return undefined;
  return {
    start: range.start,
    end,
    value: `${match[1]}text${match[3]} [source fallback: ${language.slice(0, 32)}]`,
  };
}

function transformRichTasksOnAst(
  value: string,
  root: MarkdownNode,
  keepTask: (language: string) => boolean,
): { text: string; keptRichTasks: number } {
  const replacements: Replacement[] = [];
  let keptRichTasks = 0;
  walkMarkdown(root, (node) => {
    const language = richLanguage(node);
    if (!language) return;
    if (keepTask(language)) {
      keptRichTasks += 1;
      return;
    }
    const replacement = demoteFence(value, node, language);
    if (replacement) replacements.push(replacement);
    else keptRichTasks += 1;
  });
  return {
    text:
      replacements.length === 0
        ? value
        : applyReplacements(value, replacements),
    keptRichTasks,
  };
}

function countRichTasksOnAst(root: MarkdownNode): number {
  let count = 0;
  walkMarkdown(root, (node) => {
    if (richLanguage(node)) count += 1;
  });
  return count;
}

export interface MarkdownSanitizeTransformResult {
  readonly text: string;
  /**
   * True when the URL/image sanitize stage (or complexity fallback) modified
   * the input. Fence-language demotion (`demoteFence`) alone leaves this false:
   * it edits only code-fence opening info lines (skipped by `sanitizeMarkdownAst`),
   * and callers that cache `text` enforce `utf8Bytes(text) <= 400 KiB`, which
   * guarantees `text.length <= MAX_MARKDOWN_SOURCE_CHARACTERS`.
   */
  readonly sanitizeStageChanged: boolean;
  readonly richTasks: number;
  readonly hadImage: boolean;
  readonly hadComplexityLimit: boolean;
}

export function sanitizeAndTransformMarkdownDocument(
  value: string,
  policy: MarkdownDocumentPolicy,
  keepTask: (language: string) => boolean,
): MarkdownSanitizeTransformResult {
  const needsSanitize = mayContainNavigableMarkdown(value);
  const needsRichTasks = mayContainFencedCode(value);
  if (!needsSanitize && !needsRichTasks) {
    return {
      text: value,
      sanitizeStageChanged: false,
      richTasks: 0,
      hadImage: false,
      hadComplexityLimit: false,
    };
  }
  const scan = scanMarkdownSourceBudget(value);
  if (!scan.withinBudget) {
    policy.onComplexityLimit?.();
    return {
      text: MARKDOWN_COMPLEXITY_FALLBACK,
      sanitizeStageChanged: true,
      richTasks: 0,
      hadImage: false,
      hadComplexityLimit: true,
    };
  }
  const mustParseForSanitize =
    needsSanitize &&
    (!isAstGuaranteedWithinBudget(scan) ||
      mayContainMarkdownSanitizeTarget(value));
  if (!mustParseForSanitize && !needsRichTasks) {
    return {
      text: value,
      sanitizeStageChanged: false,
      richTasks: 0,
      hadImage: false,
      hadComplexityLimit: false,
    };
  }
  const root = parseCheckedMarkdown(value);
  if (!root) {
    policy.onComplexityLimit?.();
    return {
      text: MARKDOWN_COMPLEXITY_FALLBACK,
      sanitizeStageChanged: true,
      richTasks: 0,
      hadImage: false,
      hadComplexityLimit: true,
    };
  }
  let current = value;
  let hadImage = false;
  if (mustParseForSanitize) {
    const sanitized = sanitizeMarkdownAst(value, root, policy);
    current = sanitized.text;
    hadImage = sanitized.hadImage;
  }
  const sanitizeStageChanged = current !== value;
  if (!needsRichTasks) {
    return {
      text: current,
      sanitizeStageChanged,
      richTasks: 0,
      hadImage,
      hadComplexityLimit: false,
    };
  }
  if (!sanitizeStageChanged) {
    const transformed = transformRichTasksOnAst(value, root, keepTask);
    return {
      text: transformed.text,
      sanitizeStageChanged: false,
      richTasks: transformed.keptRichTasks,
      hadImage,
      hadComplexityLimit: false,
    };
  }
  if (!mayContainFencedCode(current)) {
    return {
      text: current,
      sanitizeStageChanged: true,
      richTasks: 0,
      hadImage,
      hadComplexityLimit: false,
    };
  }
  const transformedRoot = parseMarkdown(current);
  if (!transformedRoot) {
    policy.onComplexityLimit?.();
    return {
      text: MARKDOWN_COMPLEXITY_FALLBACK,
      sanitizeStageChanged: true,
      richTasks: 0,
      hadImage,
      hadComplexityLimit: true,
    };
  }
  const transformed = transformRichTasksOnAst(
    current,
    transformedRoot,
    keepTask,
  );
  return {
    text: transformed.text,
    sanitizeStageChanged: true,
    richTasks: transformed.keptRichTasks,
    hadImage,
    hadComplexityLimit: false,
  };
}

export function validateMarkdownDocument(
  value: string,
  policy: MarkdownDocumentPolicy,
): { text: string; richTasks: number } {
  const needsSanitize = mayContainNavigableMarkdown(value);
  const needsRichTasks = mayContainFencedCode(value);
  if (!needsSanitize && !needsRichTasks) {
    return { text: value, richTasks: 0 };
  }
  const scan = scanMarkdownSourceBudget(value);
  if (!scan.withinBudget) {
    policy.onComplexityLimit?.();
    return { text: MARKDOWN_COMPLEXITY_FALLBACK, richTasks: 0 };
  }
  const mustParseForSanitize =
    needsSanitize &&
    (!isAstGuaranteedWithinBudget(scan) ||
      mayContainMarkdownSanitizeTarget(value));
  if (!mustParseForSanitize && !needsRichTasks) {
    return { text: value, richTasks: 0 };
  }
  const root = parseCheckedMarkdown(value);
  if (!root) {
    policy.onComplexityLimit?.();
    return { text: MARKDOWN_COMPLEXITY_FALLBACK, richTasks: 0 };
  }
  const richTasks = needsRichTasks ? countRichTasksOnAst(root) : 0;
  const text = mustParseForSanitize
    ? sanitizeMarkdownAst(value, root, policy).text
    : value;
  return { text, richTasks };
}

/**
 * @internal Reference oracle for tests only. Production export paths use
 * {@link sanitizeAndTransformMarkdownDocument}; do not add new production callers.
 */
export function transformRichMarkdownTasks(
  value: string,
  keepTask: (language: string) => boolean,
  onComplexityLimit?: () => void,
): string {
  if (!mayContainFencedCode(value)) return value;
  const root = parseMarkdown(value);
  if (!root) {
    onComplexityLimit?.();
    return MARKDOWN_COMPLEXITY_FALLBACK;
  }
  return transformRichTasksOnAst(value, root, keepTask).text;
}

/**
 * @internal Reference oracle for tests only. Production export paths use
 * {@link validateMarkdownDocument}; do not add new production callers.
 */
export function countRichMarkdownTasks(value: string): number {
  if (!mayContainFencedCode(value)) return 0;
  const root = parseMarkdown(value);
  if (!root) return 0;
  return countRichTasksOnAst(root);
}
