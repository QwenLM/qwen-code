/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import MarkdownIt from './vendor/markdown-it.esm.min.mjs';

const md = new MarkdownIt({ html: true, linkify: false });

const FULLWIDTH_MAP = (s) =>
  s
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) - 0xfee0),
    )
    .replace(/［/g, '[')
    .replace(/］/g, ']');

const DETAILS_TAG_RE = /<details(?:\s[^>]*)?>|<\/details\s*>/gi;

// Elements whose content GitHub renders as raw text (or not at all).
const RAW_TEXT_ELEMENT_RE =
  /^\s*<(?:script|style|textarea|title|xmp|iframe|noscript|template|head)\b/i;
const HTML_TAG_RE = /<[^>]*>/g;
const stripHtmlTags = (html) => html.replace(HTML_TAG_RE, ' ');

function updateFold(fold, html) {
  let depth = fold;
  for (const m of html.matchAll(DETAILS_TAG_RE)) {
    depth = m[0].startsWith('</') ? Math.max(0, depth - 1) : depth + 1;
  }
  return depth;
}

/**
 * Splits an `html_block` that contains `<details>` / `</details>` tags into
 * its final fold depth and any visible (fold === 0) text fragments that sit
 * outside `<details>...</details>` on the same CommonMark type-6 HTML block
 * (e.g. `<details>x</details> [P1] real` or `<details>x</details> [ref](url)`).
 */
function splitHtmlBlockDetails(content, foldStart) {
  let depth = foldStart;
  DETAILS_TAG_RE.lastIndex = 0;
  if (!DETAILS_TAG_RE.test(content)) {
    DETAILS_TAG_RE.lastIndex = 0;
    // GitHub passes a raw HTML block through, so its text is visible: a
    // severity label wrapped in <div>/<p>/<table>/<h3> must still be read.
    // Raw-text elements (script/style/...) render nothing and stay invisible.
    if (RAW_TEXT_ELEMENT_RE.test(content)) {
      return { fold: depth, visibleFragments: [] };
    }
    const text = stripHtmlTags(content).trim();
    return { fold: depth, visibleFragments: text === '' ? [] : [text] };
  }
  DETAILS_TAG_RE.lastIndex = 0;
  const visibleFragments = [];
  const push = (raw) => {
    const seg = stripHtmlTags(raw).trim();
    if (seg !== '') visibleFragments.push(seg);
  };
  let cursor = 0;
  for (const m of content.matchAll(DETAILS_TAG_RE)) {
    if (depth === 0 && m.index > cursor) push(content.slice(cursor, m.index));
    depth = m[0].startsWith('</') ? Math.max(0, depth - 1) : depth + 1;
    cursor = m.index + m[0].length;
  }
  if (depth === 0 && cursor < content.length) push(content.slice(cursor));
  return { fold: depth, visibleFragments };
}

/**
 * Skips the next CommonMark §6.1 code span at or after `from` (a backtick run
 * closed by a run of the same length), returning the index just past it, or
 * `from` when there is none. Walking the parser's children in order and
 * skipping their code spans keeps a comment search from landing on identical
 * text that sits *inside* a code span earlier in the same paragraph.
 */
function skipNextCodeSpan(text, from, limit) {
  let i = from;
  while (i < limit) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] !== '`') {
      i += 1;
      continue;
    }
    let openEnd = i;
    while (openEnd < limit && text[openEnd] === '`') openEnd += 1;
    const run = '`'.repeat(openEnd - i);
    let search = openEnd;
    for (;;) {
      const at = text.indexOf(run, search);
      if (at === -1 || at >= limit) return from;
      let closeEnd = at;
      while (closeEnd < limit && text[closeEnd] === '`') closeEnd += 1;
      if (closeEnd - at === run.length) return closeEnd;
      search = closeEnd;
    }
  }
  return from;
}

/**
 * Blanks HTML comments using the parser's own CommonMark classification instead
 * of a hand-rolled scanner: `markdown-it` already decides which `<!--` opens an
 * HTML block (type 2), which is a terminated inline comment, and which is mere
 * text inside a code span, a fence, or mid-sentence. A block-level unterminated
 * opener hides the rest of the document exactly as GitHub renders it, while a
 * mid-sentence opener is literal text and hides nothing. Newlines are preserved
 * so per-line maps never drift.
 */
export function stripComments(src) {
  if (typeof src !== 'string' || src === '') return '';
  const norm = src.replace(/\r\n?/g, '\n');
  const lineStarts = [0];
  for (let i = 0; i < norm.length; i++) {
    if (norm[i] === '\n') lineStarts.push(i + 1);
  }
  const commentEnd = (text, from) => {
    if (text.startsWith('<!-->', from)) return from + 5;
    if (text.startsWith('<!--->', from)) return from + 6;
    const close = text.indexOf('-->', from + 4);
    return close === -1 ? -1 : close + 3;
  };

  const cuts = [];
  let truncateFrom = -1;
  for (const t of md.parse(norm, {})) {
    if (t.type === 'html_block' && t.map) {
      const base = lineStarts[t.map[0]] ?? 0;
      let pos = 0;
      for (;;) {
        const open = t.content.indexOf('<!--', pos);
        if (open === -1) break;
        const end = commentEnd(t.content, open);
        if (end === -1) {
          truncateFrom = base + open;
          break;
        }
        cuts.push([base + open, base + end]);
        pos = end;
      }
      if (truncateFrom !== -1) break;
    } else if (t.type === 'inline' && t.children && t.map) {
      const from = lineStarts[t.map[0]] ?? 0;
      const to = lineStarts[t.map[1]] ?? norm.length;
      let cursor = from;
      for (const c of t.children) {
        if (c.type === 'code_inline') {
          cursor = skipNextCodeSpan(norm, cursor, to);
          continue;
        }
        if (c.type !== 'html_inline' || !c.content.startsWith('<!--')) continue;
        const at = norm.indexOf(c.content, cursor);
        if (at === -1 || at >= to) continue;
        cuts.push([at, at + c.content.length]);
        cursor = at + c.content.length;
      }
    }
  }

  if (truncateFrom === -1 && cuts.length === 0) return norm;
  const blank = (text) => text.replace(/[^\n]/g, '');
  let out = '';
  let cursor = 0;
  for (const [start, end] of cuts.sort((x, y) => x[0] - y[0])) {
    if (start < cursor) continue;
    out += norm.slice(cursor, start) + blank(norm.slice(start, end));
    cursor = end;
  }
  if (truncateFrom === -1) return out + norm.slice(cursor);
  const stop = Math.max(cursor, truncateFrom);
  return out + norm.slice(cursor, stop) + blank(norm.slice(stop));
}

/**
 * Extracts raw HTML blocks (outside fenced and indented code blocks) for
 * machine-readable HTML comments like `<!-- qwen-review-ledger {...} -->`.
 */
export function htmlBlocks(src) {
  if (typeof src !== 'string' || src === '') return [];
  const out = [];
  for (const t of md.parse(src, {})) {
    if (t.type === 'html_block') out.push(t.content);
    else if (t.type === 'inline' && t.children) {
      for (const c of t.children) {
        if (c.type === 'html_inline') out.push(c.content);
      }
    }
  }
  return out;
}

const ANCHOR_HREF_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/**
 * Projects an inline token's children while advancing the live `<details>`
 * fold depth from `html_inline` tokens only (never `code_inline` or `text`).
 */
function projectInlineChildren(
  children,
  foldStart,
  {
    includeLinks = false,
    includeCodeInline = false,
    markStrongClose = false,
    keepTransformEmphasis = false,
  } = {},
) {
  let fold = foldStart;
  let out = '';
  let linkDepth = 0;
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c.type === 'html_inline') {
      fold = updateFold(fold, c.content);
      if (fold === 0 && includeLinks && /^<a\b/i.test(c.content)) {
        const hrefMatch = ANCHOR_HREF_RE.exec(c.content);
        const href = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? '') : '';
        if (href) out += ` ${href} `;
      }
      continue;
    }
    if (c.type === 'link_open') {
      linkDepth++;
      if (fold === 0 && includeLinks) {
        const href = c.attrGet('href');
        if (href) out += ` ${href} `;
      }
      continue;
    }
    if (c.type === 'link_close') {
      linkDepth = Math.max(0, linkDepth - 1);
      continue;
    }
    if (fold > 0) continue;
    if (!includeLinks && linkDepth > 0) continue;

    if (c.type === 'text') {
      out += c.content;
    } else if (c.type === 'softbreak' || c.type === 'hardbreak') {
      out += '\n';
    } else if (c.type === 'code_inline') {
      if (includeCodeInline) {
        if (keepTransformEmphasis && /\*\*Transform/i.test(c.content)) {
          out += ' ';
        } else {
          out += c.content;
        }
      }
    } else if (c.type === 'strong_open' || c.type === 'strong_close') {
      if (keepTransformEmphasis) {
        out += '**';
      } else if (c.type === 'strong_close' && markStrongClose) {
        const next = children[i + 1];
        const after = next?.type === 'text' ? next.content : '';
        if (/^\s+\S/.test(after)) {
          out += ':';
        }
      }
    }
  }
  return { text: out, fold };
}

/**
 * Visible prose/headings/tables rendered by CommonMark/GFM outside comments,
 * code blocks, inline code, links, and `<details>` folds (tracking both block
 * and inline `<details>` / `</details>` tokens).
 */
export function renderedBlocks(
  src,
  { includeCodeInline = false, _fromHtmlTail = false } = {},
) {
  if (typeof src !== 'string' || src === '') {
    return { headings: [], paragraphs: [], tables: [] };
  }
  const tokens = md.parse(_fromHtmlTail ? src : stripComments(src), {});
  const headings = [];
  const paragraphs = [];
  const tables = [];
  let fold = 0;
  let inHeading = false;
  let inTable = false;
  let tableHeader = false;
  let row = null;
  let table = null;

  for (const t of tokens) {
    if (t.type === 'html_block') {
      const split = splitHtmlBlockDetails(t.content, fold);
      fold = split.fold;
      if (!_fromHtmlTail) {
        for (const frag of split.visibleFragments) {
          const sub = renderedBlocks(frag, {
            includeCodeInline,
            _fromHtmlTail: true,
          });
          headings.push(...sub.headings);
          paragraphs.push(...sub.paragraphs);
          tables.push(...sub.tables);
        }
      }
      continue;
    }
    if (t.type === 'heading_open') inHeading = true;
    else if (t.type === 'heading_close') inHeading = false;
    else if (t.type === 'table_open') {
      inTable = true;
      table = [];
    } else if (t.type === 'table_close') {
      if (table && table.length > 0) tables.push(table);
      inTable = false;
      table = null;
    } else if (t.type === 'thead_open') tableHeader = true;
    else if (t.type === 'thead_close') tableHeader = false;
    else if (t.type === 'tr_open' && inTable && !tableHeader) row = [];
    else if (t.type === 'tr_close' && row) {
      if (row.some((cell) => cell !== '')) table.push(row);
      row = null;
    } else if (t.type === 'inline') {
      const projected = projectInlineChildren(t.children ?? [], fold, {
        includeLinks: false,
        includeCodeInline,
        markStrongClose: true,
      });
      fold = projected.fold;
      const text = projected.text;
      if (inTable && row) row.push(text.trim());
      else if (inHeading && text.trim() !== '') headings.push(text.trim());
      else if (!inTable && text.trim() !== '') paragraphs.push(text);
    }
  }
  return { headings, paragraphs, tables };
}

/**
 * Plain visible text outside comments, code blocks, links, and `<details>`
 * folds (retaining inline code spans for lead-line inspection).
 */
export function visibleText(src) {
  if (typeof src !== 'string' || src === '') return '';
  const { headings, paragraphs, tables } = renderedBlocks(src, {
    includeCodeInline: true,
  });
  return [
    ...headings,
    ...paragraphs,
    ...tables.flatMap((t) => t.map((r) => r.join(' | '))),
  ].join('\n');
}

/**
 * Visible text including Markdown link destinations (`[text](href)`, `<href>`),
 * HTML anchor `href` attributes, and inline code spans — still excluding HTML
 * comments, fenced/indented code blocks, and `<details>` folds. Used by
 * `reportMentionsReviewUrl` so formatted Markdown links and backticked anchors
 * both satisfy the citation gate while hidden/fenced URLs do not.
 */
export function visibleTextWithLinks(src, { _fromHtmlTail = false } = {}) {
  if (typeof src !== 'string' || src === '') return '';
  const tokens = md.parse(_fromHtmlTail ? src : stripComments(src), {});
  const out = [];
  let fold = 0;
  for (const t of tokens) {
    if (t.type === 'html_block') {
      const split = splitHtmlBlockDetails(t.content, fold);
      fold = split.fold;
      if (!_fromHtmlTail) {
        for (const frag of split.visibleFragments) {
          const sub = visibleTextWithLinks(frag, { _fromHtmlTail: true });
          if (sub.trim() !== '') out.push(sub);
        }
      }
      continue;
    }
    if (t.type === 'inline') {
      const projected = projectInlineChildren(t.children ?? [], fold, {
        includeLinks: true,
        includeCodeInline: true,
        markStrongClose: false,
      });
      fold = projected.fold;
      if (projected.text.trim() !== '') out.push(projected.text);
    }
  }
  return out.join('\n');
}

/**
 * Per-line structural map of a comment-stripped document derived purely from
 * `markdown-it` tokens:
 * - `code[i]`: fenced or indented code block line
 * - `rawHtml[i]`: raw `html_block` line
 * - `heading[i]`: rendered heading level (1-6) only when outside `<details>`
 *   and outside blockquotes
 * - `fold[i]`: `<details>` nesting depth entering line `i` (updated only by
 *   `html_block` and `html_inline` tokens, never by `code_inline` or `fence`)
 * - `visibleBlocks`: array of `{ startLine, endLine, inQuote, headingLevel, text }`
 *   for each top-level visible inline token (with `<details>` and code spans
 *   wrapping `**Transform` already stripped accurately at the token level).
 */
export function lineMap(src) {
  const cleaned = stripComments(typeof src === 'string' ? src : '');
  const lines = cleaned.split('\n');
  const code = new Array(lines.length).fill(false);
  const rawHtml = new Array(lines.length).fill(false);
  const heading = new Array(lines.length).fill(0);
  const fold = new Array(lines.length).fill(0);
  const visibleBlocks = [];
  const tokens = md.parse(cleaned, {});

  // Compute per-line entering fold depth from token stream events rather than
  // raw-line regex scans so inline code spans like `` `<details>` `` never
  // open a phantom fold and inline `</details>` properly closes one.
  const foldDeltaAfterLine = new Array(lines.length).fill(0);
  let curFold = 0;
  let quoteDepth = 0;
  let currentHeadingLevel = 0;

  for (const t of tokens) {
    if (t.type === 'blockquote_open') {
      quoteDepth++;
      continue;
    }
    if (t.type === 'blockquote_close') {
      quoteDepth = Math.max(0, quoteDepth - 1);
      continue;
    }
    if (t.type === 'fence' || t.type === 'code_block') {
      if (t.map) {
        for (let i = t.map[0]; i < t.map[1]; i++) {
          code[i] = true;
          lines[i] = '';
        }
      }
      continue;
    }
    if (t.type === 'html_block') {
      const start = t.map ? t.map[0] : 0;
      const end = t.map ? t.map[1] : start;
      for (let i = start; i < end; i++) rawHtml[i] = true;
      const split = splitHtmlBlockDetails(t.content, curFold);
      if (end > start && split.fold !== curFold) {
        foldDeltaAfterLine[Math.min(end - 1, lines.length - 1)] +=
          split.fold - curFold;
      }
      for (const frag of split.visibleFragments) {
        const subTokens = md.parseInline(frag, {});
        for (const st of subTokens) {
          if (st.type !== 'inline') continue;
          const projected = projectInlineChildren(st.children ?? [], 0, {
            includeLinks: true,
            includeCodeInline: true,
            keepTransformEmphasis: true,
          });
          if (projected.text.trim() !== '') {
            visibleBlocks.push({
              startLine: start,
              endLine: end,
              inQuote: quoteDepth > 0,
              headingLevel: 0,
              text: projected.text,
            });
          }
        }
      }
      curFold = split.fold;
      continue;
    }
    if (t.type === 'heading_open') {
      currentHeadingLevel = Number(t.tag.slice(1)) || 0;
      if (curFold === 0 && quoteDepth === 0 && t.map) {
        heading[t.map[0]] = currentHeadingLevel;
      }
      continue;
    }
    if (t.type === 'heading_close') {
      currentHeadingLevel = 0;
      continue;
    }
    if (t.type === 'inline') {
      const start = t.map ? t.map[0] : 0;
      const end = t.map ? t.map[1] : start + 1;
      const projected = projectInlineChildren(t.children ?? [], curFold, {
        includeLinks: true,
        includeCodeInline: true,
        keepTransformEmphasis: true,
      });
      if (projected.fold !== curFold && end > start) {
        foldDeltaAfterLine[Math.min(end - 1, lines.length - 1)] +=
          projected.fold - curFold;
      }
      if (projected.text.trim() !== '') {
        visibleBlocks.push({
          startLine: start,
          endLine: end,
          inQuote: quoteDepth > 0,
          headingLevel: currentHeadingLevel,
          text: projected.text,
        });
      }
      curFold = projected.fold;
    }
  }

  let runningFold = 0;
  for (let i = 0; i < lines.length; i++) {
    fold[i] = runningFold;
    runningFold = Math.max(0, runningFold + foldDeltaAfterLine[i]);
  }
  return { lines, code, rawHtml, heading, fold, visibleBlocks };
}

const DECORATION_PREFIX_RE =
  /^(?:(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+|\([ \t]*\)|\[[ xX]\])[ \t]*/u;
const DECORATION_SUFFIX_RE = /(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+$/u;
const STRIP_EDGE_DECORATION = (s) => {
  let out = s.trim();
  for (let i = 0; i < 8; i++) {
    const next = out.replace(DECORATION_PREFIX_RE, '').trim();
    if (next === out) break;
    out = next;
  }
  for (let i = 0; i < 8; i++) {
    const next = out.replace(DECORATION_SUFFIX_RE, '').trim();
    if (next === out) break;
    out = next;
  }
  return out;
};

const SEV = '(?:P0|P1|Critical|Blocker)';
const COUNT_NOUN =
  '(?:issues?|findings?|blockers?|items?|bugs?|defects?|problems?|errors?|failures?|crashes?|regressions?|occurrences?|hits?|cases?|sites?|violations?|leaks?|warnings?|files?|(?:(?:个|条|项|处)[ \\t]*)?(?:问题|缺陷|阻塞|阻塞项|故障|错误|回归|漏洞|风险|告警|项))';
const RESOLVED_PHRASE =
  '(?:(?:fixed|resolved|addressed|closed|cleared|verified|mitigated)(?:\\s+(?:in|by|at|on|via)\\s+[\\w.-]+)?|已(?:修复|解决|合入|验证)(?:于\\s*[\\w.-]+)?)';
const ZERO_TAIL_RE = new RegExp(
  `^(?:(?:[:：=—–-]+\\s*)?(?:\\(\\s*)?(?:0(?:\\s+${COUNT_NOUN})?|none|n\\/a|无|暂无|没有)(?:\\s*\\))?|(?:[:：=—–-]+\\s*)?${RESOLVED_PHRASE}(?:\\s*[—–-]+\\s*(?:no\\s+defect\\s+remains?|fixed|resolved|closed|已修复|已解决))?)\\s*[.。!！]*$`,
  'i',
);
const OPEN_CUE_RE =
  /(?:\b(?:still|(?<!\bno\s+(?:defects?|issues?|bugs?|blockers?)\s+)remains?|remaining|not\s+(?:fixed|resolved|addressed)|unfixed|unresolved|broken|crash(?:es|ing)?|leaks?|fails?|failing|open|reproduces?|regression)\b|仍|尚未|未修复|未解决|崩溃|泄漏|报错|失败|还有)/i;
const BRACKET_TAG_RE = new RegExp(
  `(?:\\[${SEV}\\]|【${SEV}】)(?!\\s*\\()`,
  'i',
);
const LINE_LABEL_RE = new RegExp(
  `^${SEV}(?:\\s*[:：]|\\s+[—–-](?=\\s)|\\s*\\((?!\\s*0\\b))`,
  'i',
);
const HEADING_LABEL_RE = new RegExp(`^${SEV}(?:$|[^a-z0-9_])`, 'i');
const STANDALONE_LABEL_RE = new RegExp(`^${SEV}\\s*[:：]?$`, 'i');
// Closed, positive allowlist of genuine measurement units (time, size, rate,
// ratio, multiplier, display units). Any other `<number> <word>` cell such as
// "4 sites", "1 violation", or "2 leaks" fails closed as a blocking count.
const METRIC_UNIT_RE =
  /^(?:\d+(?:\.\d+)?)\s*(?:ns|us|µs|μs|ms|s|sec|secs|second|seconds|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|b|kb|mb|gb|tb|pb|kib|mib|gib|tib|bytes?|%|pct|percent|hz|khz|mhz|ghz|fps|rps|qps|tps|iops|ops\/s|req\/s|kb\/s|mb\/s|gb\/s|ms\/op|ns\/op|us\/op|x|k|m|g|px|em|rem|pt|dpi|毫秒|微秒|纳秒|秒|分钟|小时|天|字节)$/i;
const CELL_ZERO_RE = new RegExp(
  `^(?:0(?:\\s+${COUNT_NOUN})?|none|n\\/a|无|暂无|没有)$`,
  'i',
);
const CELL_LABEL_RE = new RegExp(`^${SEV}(?:$|[\\s:：(【—–-])`, 'i');
const INLINE_PRIORITY_RE = /(?<![A-Za-z0-9_/-])P[01](?![A-Za-z0-9_/-])/;
const INLINE_PRIORITY_ZERO_RE = new RegExp(
  `(?:\\b(?:0|zero|no|none|without)\\s+(?:open\\s+|remaining\\s+)?P[01]\\b|(?:0|零|无|没有)\\s*(?:个|条|项)?\\s*P[01]\\b|\\bP[01]\\s*(?:[:：=—–-]+\\s*|\\(\\s*)(?:0\\b(?![-a-z])|none\\b|n\\/a\\b|无|零|暂无))`,
  'i',
);
// A resolution discharges an inline label only when the sentence *opens* with
// the resolution assertion, so the label is its object (`Fixed P1 in abc1234.`).
// A verb merely occurring somewhere in the sentence (`The P1 is in the
// closed-socket path.`, `P1 fixed-width overread`) describes the defect instead
// and must stay blocking.
const INLINE_RESOLUTION_LEAD_RE =
  /^\s*(?:(?:we|i|this|it|the|team|author|maintainer)\s+)?(?:(?:have|has|had|was|were|is|now|already|just)\s+)*(?:fixed|resolved|addressed|closed|cleared|verified|mitigated)\b|^\s*已(?:修复|解决|合入|验证)/i;
// The label must be the assertion's object, not an adjective's head noun:
// after it only a resolution complement (`in abc1234`), punctuation, or the
// end of the sentence may follow. `The verified P1 path` describes a defect.
const INLINE_LABEL_OBJECT_RE =
  /\bP[01]\b\**\s*(?:$|[.!?;,。！？；]|(?:in|by|at|via|on|with|as\s+of)\b|[—–-]|(?:问题|缺陷|项|个|条))/i;

function isDischarged(tail) {
  const clean = STRIP_EDGE_DECORATION(tail);
  if (clean === '') return true;
  if (OPEN_CUE_RE.test(clean)) return false;
  return ZERO_TAIL_RE.test(clean);
}

function lineHasBlockingLabel(raw, { isHeading = false } = {}) {
  const line = STRIP_EDGE_DECORATION(FULLWIDTH_MAP(raw));
  if (line === '') return false;
  if (BRACKET_TAG_RE.test(line)) return true;
  const re = isHeading ? HEADING_LABEL_RE : LINE_LABEL_RE;
  const m = re.exec(line);
  if (m) {
    const tail = line.replace(new RegExp(`^${SEV}`, 'i'), '');
    if (isHeading && tail.trim() === '') return true;
    const strippedTail = tail.replace(/^\s*[:：]\s*/, '').trim();
    if (!isHeading && strippedTail === '') return false;
    return !isDischarged(tail);
  }
  // A bare label like `**P1:**` or `P1:` on its own line is judged together
  // with the following line by `hasBlockingLabel`, not treated as an inline
  // prose P1 mention on its own.
  if (!isHeading && STANDALONE_LABEL_RE.test(line)) return false;
  // Inline prose uppercase P0/P1 evaluated per sentence so a resolved first
  // sentence (`Fixed the P1 in abc1234.`) never discharges a new P1 in the
  // second sentence (`Also found a P1 in bar.ts.`).
  if (INLINE_PRIORITY_RE.test(line)) {
    const sentences = line.split(/(?<=[。！？；])\s*|(?<=[.!?;])\s+/);
    for (const sentence of sentences) {
      if (!INLINE_PRIORITY_RE.test(sentence)) continue;
      if (INLINE_PRIORITY_ZERO_RE.test(sentence)) continue;
      if (
        INLINE_RESOLUTION_LEAD_RE.test(sentence) &&
        INLINE_LABEL_OBJECT_RE.test(sentence) &&
        !OPEN_CUE_RE.test(sentence)
      ) {
        continue;
      }
      return true;
    }
    return false;
  }
  return false;
}

function isMetricCell(cell) {
  return METRIC_UNIT_RE.test(cell.trim());
}

function rowBlocking(row) {
  const cells = row.map((c) => STRIP_EDGE_DECORATION(FULLWIDTH_MAP(c)));
  if (cells.some((c) => BRACKET_TAG_RE.test(c))) return true;
  const idx = cells.findIndex((c) => CELL_LABEL_RE.test(c));
  if (idx === -1) return false;
  const tail = cells[idx].replace(new RegExp(`^${SEV}`, 'i'), '');
  if (tail.trim() !== '' && isDischarged(tail)) return false;
  if (cells.length === 2) {
    const other = cells[1 - idx];
    if (CELL_ZERO_RE.test(other) || isMetricCell(other)) return false;
  }
  return true;
}

/**
 * Returns true when a review body carries a visible blocking severity label
 * (P0, P1, Critical, Blocker) in a rendered heading, paragraph, list item,
 * blockquote, or GFM table row — never inside comments, code, links, or
 * `<details>` folds.
 */
export function hasBlockingLabel(src) {
  if (typeof src !== 'string' || src.trim() === '') return false;
  const { headings, paragraphs, tables } = renderedBlocks(src);
  if (headings.some((h) => lineHasBlockingLabel(h, { isHeading: true }))) {
    return true;
  }
  for (const p of paragraphs) {
    const lines = p.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (lineHasBlockingLabel(line)) return true;
      const clean = STRIP_EDGE_DECORATION(FULLWIDTH_MAP(line));
      if (STANDALONE_LABEL_RE.test(clean) && i + 1 < lines.length) {
        const next = STRIP_EDGE_DECORATION(FULLWIDTH_MAP(lines[i + 1]));
        if (
          next !== '' &&
          !STANDALONE_LABEL_RE.test(next) &&
          !LINE_LABEL_RE.test(next) &&
          !isDischarged(next)
        ) {
          return true;
        }
      }
    }
  }
  return tables.some((t) => t.some(rowBlocking));
}
