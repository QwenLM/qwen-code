/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import MarkdownIt from './vendor/markdown-it.esm.min.mjs';

// Blocking-label classification runs on a real GFM parse instead of a
// hand-rolled model of GitHub's rendering. The parser already normalises
// ATX/Setext headings, list items, blockquotes, emphasis, soft breaks, fenced
// and indented code, inline code spans and table cells, so none of those layouts
// needs its own branch here.
const MD = new MarkdownIt({ html: true, linkify: false, typographer: false });

const SEVERITY = '(?:P0|P1|Critical|Blocker)';
const ZERO_TOKEN = '0\\b|none\\b|n\\/a\\b|无(?:缺陷|问题|阻塞项)?';
const COUNT_NOUN =
  'issues?|findings?|items?|defects?|bugs?|problems?|crash(?:es)?|regressions?|occurrences?|errors?|failures?|hits?|cases?|缺陷|问题|阻塞项?';
const OPEN_CUE =
  '(?![^\\n]*(?:\\bbut\\b|\\bhowever\\b|\\byet\\b|\\bstill\\b|但|仍|却))';

// A label is discharged only by a complete zero-count or resolution assertion
// anchored at end of line. A description merely opening with such a token
// (`0-click RCE`, `fixed-width overread`, `无法启动`) stays blocking, and a
// resolution claim carrying an open cue is not a discharge.
const ZERO_ASSERTION =
  '(?:[(（][ \\t]*(?:' +
  ZERO_TOKEN +
  ')(?:[ \\t]+(?:' +
  COUNT_NOUN +
  '))?[ \\t]*[)）]|(?:' +
  ZERO_TOKEN +
  ')(?:[ \\t]+(?:' +
  COUNT_NOUN +
  '))?)[*_ \\t。.!！]*$';
const RESOLVED_ASSERTION =
  '(?:(?:fixed|closed|resolved|verified|done|addressed|handled|merged|released)(?:[ \\t]+(?:in|by|at|via|as|on|of)\\b' +
  OPEN_CUE +
  '[^\\n]*)?|(?:已修复|已解决|已关闭|已处理)(?:[ \\t]*(?:于|在|由)' +
  OPEN_CUE +
  '[^\\n]*)?)[*_ \\t。.!！]*$';

const BRACKET_TAG_RE =
  /(?:\[|【)\s*(?:P0|P1|Critical|Blocker)\s*(?:\]|】)(?!\()/i;
const HEAD_RE = new RegExp(
  '^([ \\t]*(?:(?:\\p{Extended_Pictographic}|\\uFE0F|\\u200D)[ \\t]*)*' +
    '(?:\\[[ xX]\\][ \\t]+)?(?:\\*\\*|__)?' +
    SEVERITY +
    '(?![A-Za-z0-9_])(?:\\*\\*|__)?)([\\s\\S]*)$',
  'iu',
);
const DELIM_RE = /^[ \t]*([:：—–])?[ \t]*/;
const ZERO_RE = new RegExp('^(?:' + ZERO_ASSERTION + ')', 'iu');
const RESOLVED_RE = new RegExp('^(?:' + RESOLVED_ASSERTION + ')', 'iu');
const NEXT_IS_LABEL_RE = new RegExp(
  '^[ \\t]*(?:\\*\\*|__)?' + SEVERITY + '\\b',
  'i',
);
const CELL_BARE_RE = new RegExp(
  '^' +
    SEVERITY +
    '(?:\\s*[(（](?!\\s*(?:0(?![0-9A-Za-z_-])|none\\b|n\\/a\\b|无))[^)）]{1,32}[)）])?$',
  'i',
);
const CELL_QUALIFIED_RE = new RegExp(
  '^' + SEVERITY + '\\s*[:：—–]?\\s+(?!(?:' + ZERO_ASSERTION + '))\\S[^\\n]*$',
  'i',
);
const MEASUREMENT_RE = new RegExp(
  '^\\d[\\d.,]*\\s*(?!(?:' + COUNT_NOUN + ')$)[a-z%µ]+$',
  'i',
);
const ZERO_CELL_RE = new RegExp(
  '^(?:0(?:\\s+(?:' + COUNT_NOUN + '))?|none|n\\/a|无(?:缺陷|问题|阻塞项)?)$',
  'i',
);

// HTML comments hide their content on GitHub even when they span lines or start
// mid-line, which markdown-it's line-anchored html_block rule does not model.
// Strip them before parsing, protecting inline code spans so a backticked
// opener stays literal text. A backslash-escaped backtick is a literal
// character, not a span delimiter, so it must not protect a following opener.
function maskCodeSpans(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      // Count the escape run only at a delimiter: counting at every character
      // made a long backslash run quadratic.
      let slashes = 0;
      for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) slashes += 1;
      if (slashes % 2 === 1) {
        out += line[i];
        i += 1;
        continue;
      }
      let ticks = 0;
      while (line[i + ticks] === '`') ticks += 1;
      const close = line.indexOf('`'.repeat(ticks), i + ticks);
      if (close !== -1) {
        out += ' '.repeat(close + ticks - i);
        i = close + ticks;
        continue;
      }
      out += ' '.repeat(ticks);
      i += ticks;
      continue;
    }
    out += line[i];
    i += 1;
  }
  return out;
}

export function stripComments(body) {
  const lines = body.split('\n');
  // An opener inside fenced or indented code is literal text and must not
  // truncate the document. The parser resolves which lines are code — including
  // a fence that a preceding comment already swallowed — so no fence model of
  // our own is needed here.
  const codeLines = new Set();
  for (const token of MD.parse(body, {})) {
    if (token.type !== 'fence' && token.type !== 'code_block') continue;
    for (let i = token.map[0]; i < token.map[1]; i++) codeLines.add(i);
  }
  const out = [];
  let inComment = false;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (inComment) {
      const end = line.indexOf('-->');
      if (end === -1) {
        out.push('');
        continue;
      }
      inComment = false;
      out.push(line.slice(end + 3));
      continue;
    }
    if (codeLines.has(idx)) {
      out.push(line);
      continue;
    }
    const masked = maskCodeSpans(line);
    let visible = '';
    let cursor = 0;
    for (const m of masked.matchAll(/<!--[\s\S]*?-->/g)) {
      visible += line.slice(cursor, m.index) + ' ';
      cursor = m.index + m[0].length;
    }
    const open = masked.indexOf('<!--', cursor);
    if (open === -1) {
      visible += line.slice(cursor);
    } else {
      visible += line.slice(cursor, open);
      inComment = true;
    }
    out.push(visible);
  }
  return out.join('\n');
}

function normalizeFullwidth(text) {
  return text
    .replace(/［/g, '[')
    .replace(/］/g, ']')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[Ｐｐ]/g, 'P')
    .replace(/[Ｃｃ]/g, 'C')
    .replace(/[Ｂｂ]/g, 'B')
    .replace(/０/g, '0')
    .replace(/１/g, '1');
}

// Visible text of an inline token: a code span is literal, and link text is a
// reference rather than a label.
function inlineText(token, keepCode) {
  if (!token.children) return token.content ?? '';
  let out = '';
  let linkDepth = 0;
  for (const child of token.children) {
    if (child.type === 'link_open') linkDepth += 1;
    else if (child.type === 'link_close')
      linkDepth = Math.max(0, linkDepth - 1);
    else if (child.type === 'code_inline') {
      // A code span is literal text: not a label, but still visible prose.
      if (keepCode) out += child.content ?? '';
      continue;
    } else if (child.type === 'softbreak' || child.type === 'hardbreak')
      out += '\n';
    else if (linkDepth === 0) out += child.content ?? '';
  }
  return out;
}

/**
 * Rendered blocks of `body`, each with its kind, visible text and fold depth.
 * Fences, indented code and HTML comments produce no block. A `<details>` fold
 * hides what it contains, including a fold opened above a heading.
 */
export function renderedBlocks(body, { keepCode = false } = {}) {
  const tokens = MD.parse(stripComments(normalizeFullwidth(body)), {});
  const blocks = [];
  let fold = 0;
  let kind = null;
  let row = null;
  let cell = null;
  let inHead = false;
  for (const token of tokens) {
    switch (token.type) {
      case 'html_block':
        for (const m of token.content.matchAll(
          /<details\b[^>]*>|<\/details>/gi,
        )) {
          fold += /^<details/i.test(m[0]) ? 1 : -1;
          if (fold < 0) fold = 0;
        }
        break;
      case 'heading_open':
        kind = 'heading';
        break;
      case 'paragraph_open':
        kind = 'paragraph';
        break;
      case 'heading_close':
      case 'paragraph_close':
        kind = null;
        break;
      case 'thead_open':
        inHead = true;
        break;
      case 'thead_close':
        inHead = false;
        break;
      case 'tr_open':
        row = [];
        break;
      case 'th_open':
      case 'td_open':
        cell = '';
        break;
      case 'th_close':
      case 'td_close':
        if (row) row.push(cell);
        cell = null;
        break;
      case 'tr_close':
        // A header row names the column, it does not report a finding.
        if (row && !inHead) blocks.push({ kind: 'row', cells: row, fold });
        row = null;
        break;
      case 'inline': {
        const text = inlineText(token, keepCode);
        if (cell !== null) cell += text;
        else if (kind) blocks.push({ kind, text, fold });
        break;
      }
      default:
        break;
    }
  }
  return blocks;
}

// The severity head is split off and exactly one delimiter consumed before the
// discharge test. Doing this in a single regex let the engine backtrack from a
// discharged dash form into the plain-space form and re-block the label.
function labelHeadBlocking(line) {
  const head = HEAD_RE.exec(line);
  if (!head) return false;
  const delim = DELIM_RE.exec(head[2]);
  const rest = head[2].slice(delim[0].length);
  // A bare severity heading is a label; a delimiter with nothing after it is
  // the empty tail of a zero-count summary.
  if (rest === '') return !delim[1];
  return !ZERO_RE.test(rest) && !RESOLVED_RE.test(rest);
}

function labelBlocking(text) {
  if (BRACKET_TAG_RE.test(text)) return true;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (labelHeadBlocking(lines[i])) return true;
    // A label may put its description on the next rendered line, unless that
    // line is itself a label (a separate entry, not a description).
    if (i + 1 < lines.length && /[:：—–][ \t]*$/.test(lines[i])) {
      const next = lines[i + 1];
      if (
        !NEXT_IS_LABEL_RE.test(next) &&
        labelHeadBlocking(`${lines[i]} ${next.trim()}`)
      ) {
        return true;
      }
    }
  }
  return false;
}

const EDGE_DECORATION_RE =
  /^(?:\p{Extended_Pictographic}|\uFE0F|\u200D|\s)+|(?:\p{Extended_Pictographic}|\uFE0F|\u200D|\s)+$/gu;

function rowBlocking(cells) {
  const blocking = cells.some(
    (c) => CELL_BARE_RE.test(c) || CELL_QUALIFIED_RE.test(c),
  );
  if (!blocking) return false;
  // A two-column row whose other cell is a zero count or a numeric measurement
  // with a unit reports a metric, not a finding. A bare number is a count
  // column and does not discharge.
  const discharged =
    cells.length === 2 &&
    cells.some((c) => ZERO_CELL_RE.test(c) || MEASUREMENT_RE.test(c)) &&
    cells.every(
      (c) =>
        CELL_BARE_RE.test(c) ||
        CELL_QUALIFIED_RE.test(c) ||
        ZERO_CELL_RE.test(c) ||
        MEASUREMENT_RE.test(c),
    );
  return !discharged;
}

/** True when any rendered block carries an undischarged blocking label. */
export function hasBlockingLabel(body) {
  if (typeof body !== 'string' || body.trim() === '') return false;
  for (const block of renderedBlocks(body)) {
    if (block.fold > 0) continue;
    if (block.kind === 'row') {
      if (
        rowBlocking(
          block.cells.map((c) => c.replace(EDGE_DECORATION_RE, '').trim()),
        )
      ) {
        return true;
      }
      continue;
    }
    if (labelBlocking(block.text)) return true;
  }
  return false;
}

/**
 * Per-source-line view of `body`, for callers that extract a document section
 * rather than classify a block: `lines` is the visible text (HTML comments
 * stripped, code blanked), `code` marks fenced and indented code, `rawHtml`
 * marks an HTML block, `heading` carries the heading level on the line that
 * opens it, and `fold` is the `<details>` depth entering the line. Line numbers
 * come from the parser's own source maps, so ATX and Setext headings and quote-
 * or list-nested fences need no branch here. A quoted heading names a section
 * inside a quotation, not a document section, so it carries no level.
 *
 * An HTML block runs to the next blank line and its content is raw passthrough,
 * not rendered markdown: a fence opened after `<details>` on the same line is
 * literal text, so a declaration parked there is not a prose declaration.
 */
export function lineMap(body) {
  const src = stripComments(
    (typeof body === 'string' ? body : '').replace(/\r\n?/g, '\n'),
  );
  const lines = src.split('\n');
  const code = new Array(lines.length).fill(false);
  const rawHtml = new Array(lines.length).fill(false);
  const heading = new Array(lines.length).fill(0);
  const fold = new Array(lines.length).fill(0);
  let quote = 0;
  for (const token of MD.parse(src, {})) {
    if (token.type === 'blockquote_open') quote += 1;
    else if (token.type === 'blockquote_close') quote -= 1;
    else if (token.type === 'fence' || token.type === 'code_block') {
      for (let i = token.map[0]; i < token.map[1]; i++) {
        code[i] = true;
        lines[i] = '';
      }
    } else if (token.type === 'html_block') {
      for (let i = token.map[0]; i < token.map[1]; i++) rawHtml[i] = true;
    } else if (token.type === 'heading_open' && quote === 0) {
      heading[token.map[0]] = Number(token.tag.slice(1));
    }
  }
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    fold[i] = depth;
    if (code[i]) continue;
    for (const tag of lines[i].matchAll(/<details\b[^>]*>|<\/details>/gi)) {
      depth += /^<details/i.test(tag[0]) ? 1 : -1;
      if (depth < 0) depth = 0;
    }
  }
  return { lines, code, rawHtml, heading, fold };
}

/** Visible prose of `body`, one rendered block per line. */
export function visibleText(body) {
  if (typeof body !== 'string') return '';
  return renderedBlocks(body, { keepCode: true })
    .filter((b) => b.fold === 0)
    .map((b) => (b.kind === 'row' ? b.cells.join(' | ') : b.text))
    .join('\n');
}

/** Raw HTML block contents, for machine-readable markers kept in comments. */
export function htmlBlocks(body) {
  if (typeof body !== 'string') return [];
  return MD.parse(normalizeFullwidth(body), {})
    .filter((t) => t.type === 'html_block')
    .map((t) => t.content);
}
