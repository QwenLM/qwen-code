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

// Elements whose content GitHub renders as raw text (or not at all).
const RAW_TEXT_ELEMENTS = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noscript',
  'template',
  'head',
]);

const isAsciiAlpha = (ch) =>
  (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
const isHtmlSpace = (ch) =>
  ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r';
const isTagNameChar = (ch) => /[A-Za-z0-9:-]/.test(ch);
const countNewlines = (text) => {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') n += 1;
  return n;
};

const VOID_ELEMENTS = new Set([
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

// Block-level tags separate words in rendered HTML; inline tags like <span>
// or <b> do not (`<div>P<span>1</span>: leak</div>` renders `P1: leak`).
const BLOCK_BOUNDARY_ELEMENTS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);
function parseHtmlStartTag(html, lt) {
  let j = lt + 1;
  while (j < html.length && isTagNameChar(html[j])) j += 1;
  const name = html.slice(lt + 1, j).toLowerCase();
  const attrs = new Set();
  let selfClosing = false;
  let tagClosed = false;
  while (j < html.length) {
    const ch = html[j];
    if (ch === '>') {
      j += 1;
      tagClosed = true;
      break;
    }
    if (ch === '/') {
      if (html[j + 1] === '>') {
        selfClosing = true;
        j += 2;
        tagClosed = true;
        break;
      }
      j += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      j += 1;
      continue;
    }
    let nameEnd = j;
    while (nameEnd < html.length && !/[\s=/>]/.test(html[nameEnd])) {
      nameEnd += 1;
    }
    const attrName = html.slice(j, nameEnd).toLowerCase();
    if (attrName !== '') attrs.add(attrName);
    j = nameEnd;
    while (j < html.length && /\s/.test(html[j])) j += 1;
    if (html[j] === '=') {
      j += 1;
      while (j < html.length && /\s/.test(html[j])) j += 1;
      if (html[j] === '"' || html[j] === "'") {
        const quote = html[j];
        j += 1;
        const close = html.indexOf(quote, j);
        j = close === -1 ? html.length : close + 1;
      } else {
        while (j < html.length && !/[\s>]/.test(html[j])) j += 1;
      }
    }
  }
  if (!tagClosed) return null;
  return { name, attrs, selfClosing, end: j };
}

function htmlCommentEnd(html, lt) {
  if (html.startsWith('<!-->', lt)) return lt + 5;
  if (html.startsWith('<!--->', lt)) return lt + 6;
  for (let i = lt + 4; i < html.length; i += 1) {
    if (html.startsWith('-->', i)) return i + 3;
    if (html.startsWith('--!>', i)) return i + 4;
  }
  return -1;
}

// Fold state shared across an entire parsed document: a stack of <details>
// elements plus the open HTML element stack. A closed fold keeps its direct
// <summary> child and the text on its opening-tag line visible (GitHub labels
// every fold) and hides the rest of its body; an `open` fold hides nothing.
// Container end tags (and markdown block containers) pop elements opened
// inside them, matching HTML tree construction so a fold never leaks past its
// blockquote/list/cell/heading boundary.
function createHtmlState() {
  return { details: [], stack: [], rawText: null };
}

function isHtmlHidden(state) {
  if (state.rawText) return true;
  for (const frame of state.details) {
    if (frame.open || frame.inSummary) continue;
    return true;
  }
  const inVisibleSummary = state.stack.some(
    (entry) => entry.name === 'summary' && entry.summaryFrame !== null,
  );
  if (inVisibleSummary) return false;
  for (const entry of state.stack) {
    if (entry.hideProse) return true;
  }
  return false;
}

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const LIST_SCOPE_BOUNDARIES = new Set([
  'applet',
  'caption',
  'html',
  'ol',
  'table',
  'td',
  'th',
  'marquee',
  'object',
  'template',
  'ul',
]);
const SCOPE_BOUNDARIES = new Set([
  'applet',
  'caption',
  'html',
  'marquee',
  'object',
  'table',
  'td',
  'th',
  'template',
]);
const BUTTON_SCOPE_BOUNDARIES = new Set([...SCOPE_BOUNDARIES, 'button']);
const TABLE_SCOPE_BOUNDARIES = new Set(['html', 'table', 'template']);
const TABLE_END_TAGS = new Set([
  'caption',
  'colgroup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
]);
// Table-structure start tags are ignored by HTML tree construction outside a
// table (a stray <th>/<tr> must not affect scope for a surrounding <details>).
const TABLE_STRUCTURAL_START_TAGS = new Set([
  'caption',
  'col',
  'colgroup',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
]);
const SELECT_ALLOWED_START_TAGS = new Set([
  'option',
  'optgroup',
  'hr',
  'select',
  'input',
  'keygen',
  'textarea',
  'script',
  'template',
]);
const TABLE_CONTEXT_KEEP = new Set([
  'caption',
  'colgroup',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
]);
const BLOCK_END_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'button',
  'center',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'header',
  'hgroup',
  'listing',
  'main',
  'menu',
  'nav',
  'object',
  'ol',
  'p',
  'pre',
  'section',
  'select',
  'summary',
  'ul',
  'applet',
  'marquee',
]);
const P_CLOSING_START_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'center',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'dd',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'listing',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'ul',
]);
const SPECIAL_ELEMENTS = new Set([
  'address',
  'applet',
  'area',
  'article',
  'aside',
  'base',
  'basefont',
  'bgsound',
  'blockquote',
  'body',
  'br',
  'button',
  'caption',
  'center',
  'col',
  'colgroup',
  'dd',
  'details',
  'dir',
  'div',
  'dl',
  'dt',
  'embed',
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
  'hgroup',
  'hr',
  'html',
  'iframe',
  'img',
  'input',
  'keygen',
  'li',
  'link',
  'listing',
  'main',
  'marquee',
  'menu',
  'meta',
  'nav',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'ol',
  'p',
  'param',
  'plaintext',
  'pre',
  'script',
  'search',
  'section',
  'select',
  'source',
  'style',
  'summary',
  'table',
  'tbody',
  'td',
  'template',
  'textarea',
  'tfoot',
  'th',
  'thead',
  'title',
  'tr',
  'track',
  'ul',
  'wbr',
  'xmp',
]);

function popHtmlStackEntry(state, entry) {
  if (
    entry.name === 'summary' &&
    entry.summaryFrame &&
    entry.summaryFrame.inSummary
  ) {
    entry.summaryFrame.inSummary = false;
    entry.summaryFrame.summarySeen = true;
  }
  if (entry.detailsFrame) {
    const idx = state.details.lastIndexOf(entry.detailsFrame);
    if (idx !== -1) state.details.splice(idx, 1);
  }
}

function popHtmlThrough(state, index) {
  while (state.stack.length > index) {
    popHtmlStackEntry(state, state.stack.pop());
  }
}

function closeInScope(state, names, boundaries) {
  for (let k = state.stack.length - 1; k >= 0; k -= 1) {
    const entryName = state.stack[k].name;
    if (names.has(entryName)) {
      popHtmlThrough(state, k);
      return true;
    }
    if (boundaries.has(entryName)) return false;
  }
  return false;
}

function closeWithSpecialStop(state, names, boundaries) {
  for (let k = state.stack.length - 1; k >= 0; k -= 1) {
    const entryName = state.stack[k].name;
    if (names.has(entryName)) {
      popHtmlThrough(state, k);
      return true;
    }
    if (boundaries.has(entryName)) return false;
    if (
      SPECIAL_ELEMENTS.has(entryName) &&
      entryName !== 'address' &&
      entryName !== 'div' &&
      entryName !== 'p'
    ) {
      return false;
    }
  }
  return false;
}

function clearToTableContext(state) {
  for (let k = state.stack.length - 1; k >= 0; k -= 1) {
    const entryName = state.stack[k].name;
    if (entryName === 'table' || TABLE_CONTEXT_KEEP.has(entryName)) {
      popHtmlThrough(state, k + 1);
      return;
    }
  }
}

function closeHtmlTagInState(state, name) {
  const isTableEnd = TABLE_END_TAGS.has(name);
  const isBlockEnd =
    BLOCK_END_TAGS.has(name) ||
    HEADING_TAGS.has(name) ||
    name === 'li' ||
    name === 'dt' ||
    name === 'dd';
  for (let k = state.stack.length - 1; k >= 0; k -= 1) {
    const entry = state.stack[k];
    if (entry.name === name) {
      popHtmlThrough(state, k);
      return true;
    }
    if (isTableEnd) {
      if (TABLE_SCOPE_BOUNDARIES.has(entry.name)) return false;
    } else if (name === 'li') {
      if (LIST_SCOPE_BOUNDARIES.has(entry.name)) return false;
    } else if (isBlockEnd) {
      if (SCOPE_BOUNDARIES.has(entry.name)) return false;
    } else if (SPECIAL_ELEMENTS.has(entry.name)) {
      return false;
    }
  }
  return false;
}

function applyImpliedStartCloses(state, name) {
  if (P_CLOSING_START_TAGS.has(name)) {
    closeInScope(state, new Set(['p']), BUTTON_SCOPE_BOUNDARIES);
  }
  if (name === 'li') {
    closeWithSpecialStop(state, new Set(['li']), LIST_SCOPE_BOUNDARIES);
  } else if (name === 'dt' || name === 'dd') {
    closeWithSpecialStop(state, new Set(['dt', 'dd']), SCOPE_BOUNDARIES);
  } else if (name === 'td' || name === 'th') {
    clearToTableContext(state);
    closeInScope(state, new Set(['td', 'th']), TABLE_SCOPE_BOUNDARIES);
  } else if (name === 'tr') {
    clearToTableContext(state);
    closeInScope(state, new Set(['td', 'th']), TABLE_SCOPE_BOUNDARIES);
    closeInScope(state, new Set(['tr']), TABLE_SCOPE_BOUNDARIES);
  } else if (name === 'tbody' || name === 'thead' || name === 'tfoot') {
    clearToTableContext(state);
    closeInScope(state, new Set(['td', 'th']), TABLE_SCOPE_BOUNDARIES);
    closeInScope(state, new Set(['tr']), TABLE_SCOPE_BOUNDARIES);
    closeInScope(
      state,
      new Set(['tbody', 'thead', 'tfoot']),
      TABLE_SCOPE_BOUNDARIES,
    );
  }
  if (HEADING_TAGS.has(name)) {
    const top = state.stack[state.stack.length - 1];
    if (top && HEADING_TAGS.has(top.name)) {
      popHtmlThrough(state, state.stack.length - 1);
    }
  }
  if (name === 'option') {
    closeInScope(
      state,
      new Set(['option']),
      new Set([...SCOPE_BOUNDARIES, 'optgroup', 'select']),
    );
  } else if (name === 'optgroup') {
    closeInScope(
      state,
      new Set(['option', 'optgroup']),
      new Set([...SCOPE_BOUNDARIES, 'select']),
    );
  }
}

function isRawTextClose(name, html, from) {
  const re = new RegExp(`</${name}(?=[ \\t\\n\\f\\r/>])`, 'gi');
  re.lastIndex = from;
  let match;
  while ((match = re.exec(html))) {
    const at = match.index;
    let j = at + match[0].length;
    while (j < html.length) {
      const ch = html[j];
      if (ch === '>') return { index: at, length: j - at + 1 };
      if (ch === '/' || isHtmlSpace(ch)) {
        j += 1;
        continue;
      }
      let nameEnd = j;
      while (
        nameEnd < html.length &&
        html[nameEnd] !== '=' &&
        html[nameEnd] !== '/' &&
        html[nameEnd] !== '>' &&
        !isHtmlSpace(html[nameEnd])
      ) {
        nameEnd += 1;
      }
      j = nameEnd;
      while (j < html.length && isHtmlSpace(html[j])) j += 1;
      if (html[j] === '=') {
        j += 1;
        while (j < html.length && isHtmlSpace(html[j])) j += 1;
        if (html[j] === '"' || html[j] === "'") {
          const quote = html[j];
          j += 1;
          while (j < html.length && html[j] !== quote) j += 1;
          if (j < html.length) j += 1;
        } else {
          while (j < html.length && html[j] !== '>' && !isHtmlSpace(html[j])) {
            j += 1;
          }
        }
      }
    }
    return null;
  }
  return null;
}

/**
 * Walks raw HTML with a small HTML tokenizer instead of regexes: quoted
 * attribute values are opaque (a `<details>` inside `title="..."` is text, not
 * a tag), raw-text elements hide their content, comments are skipped, and
 * `<details>` state is tracked per element with HTML implied start/end-tag
 * closure and scope boundaries. Text is reported one source line at a time
 * with its visibility so callers can attribute fold depth to the exact
 * interior line. Emits `onText(segment, line, hidden)` for text and
 * `onBoundary(line, hidden)` at each block-level tag so visible runs keep word
 * boundaries.
 */
function scanHtml(
  html,
  startLine,
  state,
  { onText = () => {}, onBoundary = () => {} } = {},
) {
  const lineStarts = [0];
  for (let i = 0; i < html.length; i += 1) {
    if (html[i] === '\n') lineStarts.push(i + 1);
  }
  const lineAt = (pos) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return startLine + lo;
  };
  const emitText = (from, to, forcedHidden = null) => {
    let cursor = from;
    while (cursor < to) {
      const nl = html.indexOf('\n', cursor);
      const lineEnd = nl === -1 || nl >= to ? to : nl;
      const seg = html.slice(cursor, lineEnd);
      const line = lineAt(cursor);
      if (seg !== '') {
        onText(seg, line, forcedHidden ?? isHtmlHidden(state, line));
      }
      if (nl === -1 || nl >= to) break;
      cursor = nl + 1;
    }
  };
  const boundary = (line, forcedHidden = null) => {
    onBoundary(line, forcedHidden ?? isHtmlHidden(state, line));
  };

  let i = 0;
  let textStart = 0;
  while (i < html.length) {
    if (state.rawText) {
      const closeMatch = isRawTextClose(state.rawText, html, i);
      if (!closeMatch) {
        emitText(i, html.length, true);
        i = html.length;
        textStart = i;
        break;
      }
      emitText(i, closeMatch.index, true);
      state.rawText = null;
      i = closeMatch.index + closeMatch.length;
      textStart = i;
      continue;
    }
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    const after = html[lt + 1] ?? '';
    if (html.startsWith('<!--', lt)) {
      emitText(textStart, lt);
      const end = htmlCommentEnd(html, lt);
      if (end === -1) {
        i = html.length;
        textStart = html.length;
        break;
      }
      i = end;
      textStart = end;
      continue;
    }
    if (after === '!' || after === '?') {
      emitText(textStart, lt);
      const close = html.indexOf('>', lt + 2);
      i = close === -1 ? html.length : close + 1;
      textStart = i;
      continue;
    }
    if (after === '/' && isAsciiAlpha(html[lt + 2] ?? '')) {
      let j = lt + 2;
      while (j < html.length && isTagNameChar(html[j])) j += 1;
      const name = html.slice(lt + 2, j).toLowerCase();
      const close = html.indexOf('>', j);
      emitText(textStart, lt);
      if (close === -1) {
        i = html.length;
        textStart = html.length;
        break;
      }
      if (state.rawText === name) {
        state.rawText = null;
        i = close + 1;
        textStart = i;
        continue;
      }
      const inSelect = state.stack.some((entry) => entry.name === 'select');
      let closed = false;
      if (
        !inSelect ||
        name === 'select' ||
        name === 'option' ||
        name === 'optgroup'
      ) {
        closed = closeHtmlTagInState(state, name);
      }
      i = close + 1;
      textStart = i;
      if (BLOCK_BOUNDARY_ELEMENTS.has(name) && closed) boundary(lineAt(lt));
      continue;
    }
    if (!isAsciiAlpha(after)) {
      i = lt + 1;
      continue;
    }
    const tag = parseHtmlStartTag(html, lt);
    emitText(textStart, lt);
    if (!tag) {
      i = html.length;
      textStart = html.length;
      break;
    }
    const { name, attrs, selfClosing, end: tagEnd } = tag;
    const tagLine = lineAt(lt);
    if (
      TABLE_STRUCTURAL_START_TAGS.has(name) &&
      !state.stack.some((entry) => entry.name === 'table')
    ) {
      i = tagEnd;
      textStart = tagEnd;
      continue;
    }
    const inSelect = state.stack.some((entry) => entry.name === 'select');
    if (inSelect && !SELECT_ALLOWED_START_TAGS.has(name)) {
      i = tagEnd;
      textStart = tagEnd;
      continue;
    }
    applyImpliedStartCloses(state, name);
    if (name === 'details') {
      const frame = {
        open: attrs.has('open'),
        summarySeen: false,
        inSummary: false,
        entry: null,
      };
      const entry = { name: 'details', detailsFrame: frame };
      frame.entry = entry;
      state.details.push(frame);
      state.stack.push(entry);
    } else if (name === 'summary') {
      const top = state.stack[state.stack.length - 1];
      if (
        top &&
        top.name === 'details' &&
        top.detailsFrame &&
        !top.detailsFrame.inSummary &&
        !top.detailsFrame.summarySeen
      ) {
        top.detailsFrame.inSummary = true;
        state.stack.push({
          name: 'summary',
          detailsFrame: null,
          summaryFrame: top.detailsFrame,
        });
      } else if (!selfClosing) {
        state.stack.push({ name: 'summary', summaryFrame: null });
      }
    } else if (!VOID_ELEMENTS.has(name) && !RAW_TEXT_ELEMENTS.has(name)) {
      state.stack.push({ name, hideProse: name === 'code' || name === 'pre' });
    }
    i = tagEnd;
    textStart = tagEnd;
    if (BLOCK_BOUNDARY_ELEMENTS.has(name)) boundary(tagLine);
    if (RAW_TEXT_ELEMENTS.has(name) && !selfClosing) {
      const closeMatch = isRawTextClose(name, html, tagEnd);
      if (closeMatch) {
        i = closeMatch.index + closeMatch.length;
      } else {
        state.rawText = name;
        i = html.length;
      }
      textStart = i;
    }
  }
  emitText(textStart, html.length);
}

function collectHtmlFragments(
  content,
  startLine,
  state,
  { onLineContent = null } = {},
) {
  const fragments = [];
  let buffer = '';
  let bufferLine = null;
  const cut = () => {
    const trimmed = buffer.trim();
    if (trimmed !== '') fragments.push(trimmed);
    buffer = '';
    bufferLine = null;
  };
  scanHtml(content, startLine, state, {
    onText: (seg, line, hidden) => {
      if (onLineContent && seg.trim() !== '') onLineContent(line, hidden);
      if (hidden) {
        cut();
        return;
      }
      if (bufferLine !== null && line > bufferLine) {
        buffer += '\n'.repeat(line - bufferLine);
      }
      buffer += seg;
      bufferLine = line;
    },
    onBoundary: (_line, hidden) => {
      if (hidden) cut();
      else buffer += ' ';
    },
  });
  cut();
  return fragments;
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

function htmlBlockContentToSourceMapping(content, token, norm, lineStarts) {
  const contentLines = content.split('\n');
  const mapping = [];
  let offset = 0;
  for (let k = 0; k < contentLines.length; k += 1) {
    const line = contentLines[k];
    const origIdx = token.map[0] + k;
    let sourceStart = norm.length;
    let baseCol = 0;
    if (lineStarts[origIdx] !== undefined) {
      sourceStart = lineStarts[origIdx];
      const origEnd =
        lineStarts[origIdx + 1] !== undefined
          ? lineStarts[origIdx + 1] - 1
          : norm.length;
      const origText = norm.slice(sourceStart, origEnd);
      if (origText.endsWith(line)) {
        baseCol = origText.length - line.length;
      } else {
        const idx = origText.indexOf(line);
        baseCol = idx !== -1 ? idx : 0;
      }
    }
    mapping.push({
      contentStart: offset,
      contentEnd: offset + line.length,
      sourceStart,
      baseCol,
      len: line.length,
    });
    offset += line.length + 1;
  }
  return mapping;
}

function mapHtmlBlockSpan(start, end, mapping) {
  const cuts = [];
  if (mapping.length === 0) return cuts;
  let lo = 0;
  let hi = mapping.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (mapping[mid].contentEnd < start) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < mapping.length; i += 1) {
    const m = mapping[i];
    if (m.contentStart >= end) break;
    const s = Math.max(start, m.contentStart);
    const e = Math.min(end, m.contentEnd);
    if (e > s) {
      cuts.push([
        m.sourceStart + m.baseCol + (s - m.contentStart),
        m.sourceStart + m.baseCol + (e - m.contentStart),
      ]);
    }
  }
  if (cuts.length === 0) {
    const toSource = (pos) => {
      for (const m of mapping) {
        if (pos <= m.contentEnd) {
          const col = Math.max(0, Math.min(pos - m.contentStart, m.len));
          return m.sourceStart + m.baseCol + col;
        }
      }
      return mapping.length > 0
        ? mapping[mapping.length - 1].sourceStart +
            mapping[mapping.length - 1].baseCol +
            mapping[mapping.length - 1].len
        : 0;
    };
    const s = toSource(start);
    const e = toSource(end);
    if (e > s) cuts.push([s, e]);
  }
  return cuts;
}

function htmlCommentSpans(content) {
  const cuts = [];
  let truncate = -1;
  let i = 0;
  while (i < content.length) {
    const lt = content.indexOf('<', i);
    if (lt === -1) break;
    const after = content[lt + 1] ?? '';
    if (content.startsWith('<!--', lt)) {
      const end = htmlCommentEnd(content, lt);
      if (end === -1) {
        truncate = lt;
        break;
      }
      cuts.push([lt, end]);
      i = end;
      continue;
    }
    if (after === '!' || after === '?') {
      const close = content.indexOf('>', lt + 2);
      i = close === -1 ? content.length : close + 1;
      continue;
    }
    if (after === '/' && isAsciiAlpha(content[lt + 2] ?? '')) {
      const close = content.indexOf('>', lt + 2);
      i = close === -1 ? content.length : close + 1;
      continue;
    }
    if (!isAsciiAlpha(after)) {
      i = lt + 1;
      continue;
    }
    const tag = parseHtmlStartTag(content, lt);
    if (!tag) break;
    i = tag.end;
    if (RAW_TEXT_ELEMENTS.has(tag.name) && !tag.selfClosing) {
      const closeMatch = isRawTextClose(tag.name, content, tag.end);
      i = closeMatch ? closeMatch.index + closeMatch.length : content.length;
    }
  }
  return { cuts, truncate };
}

/**
 * Blanks HTML comments using the parser's own CommonMark classification for
 * block/inline boundaries (`markdown-it` decides which `<!--` opens an HTML
 * block or inline comment, and which is mere text inside a code span, a fence,
 * or mid-sentence), then scans HTML-block content lexically so `<!--` inside a
 * quoted attribute or raw-text element is not a comment and both `-->` and
 * `--!>` close one. A block-level unterminated opener hides the rest of the
 * document exactly as GitHub renders it, while a mid-sentence opener is literal
 * text and hides nothing. Newlines are preserved by default so per-line maps
 * never drift; visible-text callers pass `preserveLines: false` so newlines
 * inside a comment do not become softbreaks between surrounding characters.
 */
export function stripComments(src, { preserveLines = true } = {}) {
  if (typeof src !== 'string' || src === '') return '';
  const norm = src.replace(/\r\n?/g, '\n');
  const lineStarts = [0];
  for (let i = 0; i < norm.length; i++) {
    if (norm[i] === '\n') lineStarts.push(i + 1);
  }
  const cuts = [];
  let truncateFrom = -1;
  for (const t of md.parse(norm, {})) {
    if (t.type === 'html_block' && t.map) {
      const { cuts: blockCuts, truncate } = htmlCommentSpans(t.content);
      const mapping = htmlBlockContentToSourceMapping(
        t.content,
        t,
        norm,
        lineStarts,
      );
      for (const [start, end] of blockCuts) {
        cuts.push(...mapHtmlBlockSpan(start, end, mapping));
      }
      if (truncate !== -1) {
        const first = mapping.find((m) => truncate <= m.contentEnd);
        truncateFrom =
          first !== undefined
            ? first.sourceStart +
              first.baseCol +
              Math.max(0, Math.min(truncate - first.contentStart, first.len))
            : (lineStarts[t.map[0]] ?? 0);
        break;
      }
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
        let at = -1;
        let searchFrom = cursor;
        for (;;) {
          const found = norm.indexOf(c.content, searchFrom);
          if (found === -1 || found >= to) break;
          let backslashes = 0;
          for (let k = found - 1; k >= cursor && norm[k] === '\\'; k -= 1) {
            backslashes += 1;
          }
          if (backslashes % 2 === 1) {
            searchFrom = found + 1;
            continue;
          }
          at = found;
          break;
        }
        if (at === -1) continue;
        cuts.push([at, at + c.content.length]);
        cursor = at + c.content.length;
      }
    }
  }

  if (truncateFrom === -1 && cuts.length === 0) return norm;
  const blank = preserveLines ? (text) => text.replace(/[^\n]/g, '') : () => '';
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
 * Projects an inline token's children while advancing the shared `<details>`
 * state from `html_inline` tokens only (never `code_inline` or `text`). Text
 * visibility is decided per source line so a fold's interior lines are hidden
 * while its opening-line label and closing-line tail stay visible.
 */
function projectInlineChildren(
  children,
  state,
  startLine,
  {
    includeLinks = false,
    includeCodeInline = false,
    markStrongClose = false,
    keepTransformEmphasis = false,
    onLineContent = null,
  } = {},
) {
  let line = startLine;
  let out = '';
  let linkDepth = 0;
  const mark = (l, hidden, segment) => {
    if (!onLineContent || segment.trim() === '') return;
    onLineContent(l, hidden);
  };
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c.type === 'html_inline') {
      const visibleAtTag = !isHtmlHidden(state, line);
      if (visibleAtTag && includeLinks && /^<a\b/i.test(c.content)) {
        const hrefMatch = ANCHOR_HREF_RE.exec(c.content);
        const href = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? '') : '';
        if (href) out += ` ${href} `;
      }
      scanHtml(c.content, line, state, {
        onText: (seg, l, hidden) => {
          if (!hidden) out += seg;
          mark(l, hidden, seg);
        },
        onBoundary: (_l, hidden) => {
          if (!hidden) out += ' ';
        },
      });
      line += countNewlines(c.content);
      continue;
    }
    if (c.type === 'link_open') {
      linkDepth += 1;
      if (!isHtmlHidden(state, line) && includeLinks) {
        const href = c.attrGet('href');
        if (href) out += ` ${href} `;
      }
      continue;
    }
    if (c.type === 'link_close') {
      linkDepth = Math.max(0, linkDepth - 1);
      continue;
    }
    if (c.type === 'softbreak' || c.type === 'hardbreak') {
      if (!isHtmlHidden(state, line)) out += '\n';
      line += 1;
      continue;
    }
    if (c.type === 'text') {
      const parts = c.content.split('\n');
      for (let k = 0; k < parts.length; k += 1) {
        const l = line + k;
        const hidden = isHtmlHidden(state, l);
        const seg = parts[k];
        if (seg !== '' && !hidden) {
          out += seg;
        }
        mark(l, hidden, seg);
      }
      line += parts.length - 1;
      continue;
    }
    if (c.type === 'code_inline') {
      const hidden = isHtmlHidden(state, line);
      mark(line, hidden, c.content);
      if (!hidden && includeCodeInline) {
        if (keepTransformEmphasis && /\*\*Transform/i.test(c.content)) {
          out += ' ';
        } else {
          out += c.content;
        }
      }
      continue;
    }
    if (isHtmlHidden(state, line)) continue;
    if (!includeLinks && linkDepth > 0) continue;
    if (c.type === 'strong_open' || c.type === 'strong_close') {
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
  return { text: out };
}

// Markdown block containers render as HTML elements with real start/end
// tags. Push their element entries on the shared HTML stack so HTML implied
// end-tag closures and scope boundaries apply exactly as in the rendered DOM:
// a fold opened inside a blockquote/list item/cell/heading closes with it, and
// a `</details>` inside a markdown table cell cannot close an outer fold.
const CONTAINER_OPEN_TAGS = new Map([
  ['blockquote_open', 'blockquote'],
  ['list_item_open', 'li'],
  ['bullet_list_open', 'ul'],
  ['ordered_list_open', 'ol'],
  ['table_open', 'table'],
  ['thead_open', 'thead'],
  ['tbody_open', 'tbody'],
  ['tr_open', 'tr'],
  ['th_open', 'th'],
  ['td_open', 'td'],
  ['paragraph_open', 'p'],
]);
const CONTAINER_CLOSE_TAGS = new Map([
  ['blockquote_close', 'blockquote'],
  ['list_item_close', 'li'],
  ['bullet_list_close', 'ul'],
  ['ordered_list_close', 'ol'],
  ['table_close', 'table'],
  ['thead_close', 'thead'],
  ['tbody_close', 'tbody'],
  ['tr_close', 'tr'],
  ['th_close', 'th'],
  ['td_close', 'td'],
  ['paragraph_close', 'p'],
]);

function applyContainerToken(state, token) {
  if (CONTAINER_OPEN_TAGS.has(token.type)) {
    state.stack.push({ name: CONTAINER_OPEN_TAGS.get(token.type) });
    return;
  }
  if (CONTAINER_CLOSE_TAGS.has(token.type)) {
    closeHtmlTagInState(state, CONTAINER_CLOSE_TAGS.get(token.type));
    return;
  }
  if (token.type === 'heading_open') {
    const tag = HEADING_TAGS.has(token.tag) ? token.tag : 'h1';
    state.stack.push({ name: tag });
  } else if (token.type === 'heading_close') {
    if (HEADING_TAGS.has(token.tag)) {
      closeHtmlTagInState(state, token.tag);
    }
  }
}

/**
 * Visible prose/headings/tables rendered by CommonMark/GFM outside comments,
 * code blocks, inline code, link destinations, and `<details>` folds (tracking
 * both block and inline `<details>` / `</details>` tokens).
 */
export function renderedBlocks(
  src,
  { includeCodeInline = false, _fromHtmlTail = false } = {},
) {
  if (typeof src !== 'string' || src === '') {
    return { headings: [], paragraphs: [], tables: [], blocks: [] };
  }
  const tokens = md.parse(
    _fromHtmlTail ? src : stripComments(src, { preserveLines: false }),
    {},
  );
  const headings = [];
  const paragraphs = [];
  const tables = [];
  const blocks = [];
  const state = createHtmlState();
  let currentLine = 0;
  let inHeading = false;
  let inTable = false;
  let tableHeader = false;
  let row = null;
  let table = null;

  for (const t of tokens) {
    if (t.map) currentLine = t.map[0];
    applyContainerToken(state, t);
    if (t.type === 'html_block') {
      const startLine = t.map ? t.map[0] : 0;
      const fragments = collectHtmlFragments(t.content, startLine, state);
      if (!_fromHtmlTail) {
        for (const frag of fragments) {
          const sub = renderedBlocks(frag, {
            includeCodeInline,
            _fromHtmlTail: true,
          });
          headings.push(...sub.headings);
          paragraphs.push(...sub.paragraphs);
          tables.push(...sub.tables);
          blocks.push(...(sub.blocks ?? []));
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
      if (row.some((cell) => cell !== '')) {
        table.push(row);
        blocks.push({ kind: 'row', cells: [...row] });
      }
      row = null;
    } else if (t.type === 'inline') {
      const projected = projectInlineChildren(
        t.children ?? [],
        state,
        t.map ? t.map[0] : currentLine,
        {
          includeLinks: false,
          includeCodeInline,
          markStrongClose: true,
        },
      );
      const text = projected.text;
      const trimmed = text.trim();
      if (inTable && row) row.push(trimmed);
      else if (inHeading && trimmed !== '') {
        headings.push(trimmed);
        blocks.push({ kind: 'heading', text: trimmed });
      } else if (!inTable && trimmed !== '') {
        paragraphs.push(text);
        blocks.push({ kind: 'paragraph', text });
      }
    }
  }
  return { headings, paragraphs, tables, blocks };
}

/**
 * Plain visible text outside comments, code blocks, link destinations, and
 * `<details>` folds (retaining inline code spans for lead-line inspection).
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
  const tokens = md.parse(
    _fromHtmlTail ? src : stripComments(src, { preserveLines: false }),
    {},
  );
  const out = [];
  const state = createHtmlState();
  let currentLine = 0;
  for (const t of tokens) {
    if (t.map) currentLine = t.map[0];
    applyContainerToken(state, t);
    if (t.type === 'html_block') {
      const startLine = t.map ? t.map[0] : 0;
      const fragments = collectHtmlFragments(t.content, startLine, state);
      if (!_fromHtmlTail) {
        for (const frag of fragments) {
          const sub = visibleTextWithLinks(frag, { _fromHtmlTail: true });
          if (sub.trim() !== '') out.push(sub);
        }
      }
      continue;
    }
    if (t.type === 'inline') {
      const projected = projectInlineChildren(
        t.children ?? [],
        state,
        t.map ? t.map[0] : currentLine,
        {
          includeLinks: true,
          includeCodeInline: true,
          markStrongClose: false,
        },
      );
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
 * - `fold[i]`: 1 when line `i`'s text is hidden inside a closed `<details>`
 *   body (and carries no visible text), else 0 — attributed per source line
 *   by the HTML-aware scanner, never by regex on raw lines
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
  const visibleContent = new Array(lines.length).fill(false);
  const hiddenContent = new Array(lines.length).fill(false);
  const visibleBlocks = [];
  const tokens = md.parse(cleaned, {});
  const state = createHtmlState();
  let quoteDepth = 0;
  let currentLine = 0;
  let currentHeadingLevel = 0;
  const markContent = (line, hidden) => {
    if (line < 0 || line >= lines.length) return;
    if (hidden) hiddenContent[line] = true;
    else visibleContent[line] = true;
  };

  for (const t of tokens) {
    if (t.map) currentLine = t.map[0];
    applyContainerToken(state, t);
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
      const fragments = collectHtmlFragments(t.content, start, state, {
        onLineContent: (line, hidden) => markContent(line, hidden),
      });
      for (const frag of fragments) {
        const subTokens = md.parseInline(frag, {});
        const subState = createHtmlState();
        for (const st of subTokens) {
          if (st.type !== 'inline') continue;
          const projected = projectInlineChildren(
            st.children ?? [],
            subState,
            start,
            {
              includeLinks: true,
              includeCodeInline: true,
              keepTransformEmphasis: true,
            },
          );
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
      continue;
    }
    if (t.type === 'heading_open') {
      currentHeadingLevel = Number(t.tag.slice(1)) || 0;
      if (quoteDepth === 0 && t.map && !isHtmlHidden(state, t.map[0])) {
        heading[t.map[0]] = currentHeadingLevel;
      }
      continue;
    }
    if (t.type === 'heading_close') {
      currentHeadingLevel = 0;
      continue;
    }
    if (t.type === 'inline') {
      const start = t.map ? t.map[0] : currentLine;
      const end = t.map ? t.map[1] : start + 1;
      const projected = projectInlineChildren(t.children ?? [], state, start, {
        includeLinks: true,
        includeCodeInline: true,
        keepTransformEmphasis: true,
        onLineContent: (line, hidden) => markContent(line, hidden),
      });
      if (projected.text.trim() !== '') {
        visibleBlocks.push({
          startLine: start,
          endLine: end,
          inQuote: quoteDepth > 0,
          headingLevel: currentHeadingLevel,
          text: projected.text,
        });
      }
    }
  }
  for (let i = 0; i < lines.length; i++) {
    fold[i] = hiddenContent[i] && !visibleContent[i] ? 1 : 0;
  }
  return { lines, code, rawHtml, heading, fold, visibleBlocks };
}

const DECORATION_PREFIX_RE =
  /^(?:(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+|\([ \t]*\)|\[[ xX]\])[ \t]*/u;
const DECORATION_CHAR_RE = /^(?:\p{Extended_Pictographic}|\uFE0F|\u200D)$/u;
const decorationSuffixStart = (s) => {
  let end = s.length;
  while (end > 0) {
    let cp = s.codePointAt(end - 1);
    let width = 1;
    if (cp >= 0xdc00 && cp <= 0xdfff && end >= 2) {
      const high = s.codePointAt(end - 2);
      if (high >= 0x10000) {
        cp = high;
        width = 2;
      }
    }
    const ch = s.slice(end - width, end);
    if (!DECORATION_CHAR_RE.test(ch)) {
      return end === s.length ? -1 : end;
    }
    end -= width;
  }
  return 0;
};
const STRIP_EDGE_DECORATION = (s) => {
  let out = s.trim();
  for (let i = 0; i < 8; i++) {
    const next = out.replace(DECORATION_PREFIX_RE, '').trim();
    if (next === out) break;
    out = next;
  }
  for (let i = 0; i < 8; i++) {
    const start = decorationSuffixStart(out);
    if (start < 0) break;
    const next = out.slice(0, start).trim();
    if (next === out) break;
    out = next;
  }
  return out;
};

const SEV = '(?:P0|P1|Critical|Blocker)';
const COUNT_NOUN =
  '(?:issues?|findings?|blockers?|items?|bugs?|defects?|problems?|errors?|failures?|crashes?|regressions?|occurrences?|hits?|cases?|sites?|violations?|leaks?|warnings?|files?|(?:(?:个|条|项|处)[ \\t]*)?(?:问题|缺陷|阻塞|阻塞项|故障|错误|回归|漏洞|风险|告警|项))';
const ZERO_QUALIFIER =
  '(?:(?:open|remaining|known|outstanding|active|new|unresolved)\\s+)?';
const ZERO_COUNT = `(?:0(?:(?:\\s+|(?=[个条项处问缺阻故错回漏风告]))(?:${ZERO_QUALIFIER}${COUNT_NOUN})|\\s*\\(\\s*none\\s*\\))?|\\bzero\\b(?:\\s+${ZERO_QUALIFIER}${COUNT_NOUN})?)`;
const CHINESE_ZERO_COUNT = `(?:无|暂无|零|没有)(?:\\s*${COUNT_NOUN})?`;
const RESOLVED_PHRASE =
  '(?:(?:fixed|resolved|addressed|closed|cleared|verified|mitigated)(?:\\s+(?:in|by|at|on|via)\\s+[\\w.-]+)?|已(?:修复|解决|合入|验证)(?:于\\s*[\\w.-]+)?)';
const ZERO_TAIL_RE = new RegExp(
  `^(?:(?:[:：=—–-]+\\s*)?(?:\\(\\s*)?(?:${ZERO_COUNT}|none|n\\/a|${CHINESE_ZERO_COUNT})(?:\\s*\\))?|(?:[:：=—–-]+\\s*)?${RESOLVED_PHRASE}(?:\\s*[—–-]+\\s*(?:no\\s+defect\\s+remains?|fixed|resolved|closed|已修复|已解决))?)\\s*[.。!！,，;；]*$`,
  'i',
);
const OPEN_CUE_RE = new RegExp(
  [
    String.raw`(?:\b(?:still(?!\s+(?:no\s+(?:crashes?|leaks?|errors?|failures?|regressions?|issues?|problems?|bugs?)\b|pass(?:es|ing)?\b|works?\b|green\b))|(?<!\b(?:no|zero|0|none)\s+(?:defects?|issues?|bugs?|blockers?|findings?|problems?|errors?|failures?|crashes?|leaks?|regressions?|occurrences?|hits?|cases?|sites?|violations?|warnings?|files?)\s+)remains?|(?<!\b(?:no|zero|0|none|without)\s+)remaining(?!\s+(?:work|tasks?|items?|steps?|docs?|documentation|changes?|files?|budget|time)\b)|not\s+(?:fixed|resolved|addressed|pass(?:ed|es|ing)?|work(?:s|ed|ing)?)|unfixed|unresolved|broken|fails?|failing|failures?|persist(?:s|ed|ing)?|open|(?<!\b(?:no|without|zero|never)\s+(?:\w+\s+or\s+)?)(?:crash(?:es|ing)?|leaks?)|(?<!\b(?:not|no\s+longer|never|unable\s+to|cannot|can't|can\s+not|does\s+not|did\s+not|do\s+not|fails?\s+to|failed\s+to)(?:\s+be)?\s+)reproduc(?:e|es|ed|ing)(?!\s+before\b)|regression(?![- ]?(?:tests?|suites?)\b))\b`,
    String.raw`|仍|尚未|未修复|未解决|(?<!(?:没有|不会|不再|未曾|无法|未能|不能|难以|不可|未|不|无))崩溃|(?<!(?:没有|不会|不再|未曾|无法|未能|不能|难以|不可|未|不|无))泄漏|报错|失败|(?<!(?:没有|未曾|无法|未能|不能|难以|不可|不再|未|不))(?:复现|重现)|未通过|还有)`,
  ].join(''),
  'i',
);
const BRACKET_TAG_RE = new RegExp(
  `(?:\\[${SEV}\\]|【${SEV}】)(?!\\s*\\()`,
  'i',
);
const BRACKET_TAG_GLOBAL_RE = new RegExp(BRACKET_TAG_RE.source, 'gi');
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
  `^(?:${ZERO_COUNT}|none|n\\/a|${CHINESE_ZERO_COUNT})$`,
  'i',
);
const CELL_LABEL_RE = new RegExp(`^${SEV}(?:$|[\\s:：(【—–-])`, 'i');
const INLINE_PRIORITY_RE = /(?<![A-Za-z0-9_/-])P[01](?![A-Za-z0-9_/-])/;
const INLINE_PRIORITY_ALL_RE = /(?<![A-Za-z0-9_/-])P[01](?![A-Za-z0-9_/-])/g;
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
  /\bP[01]\b\**\s*(?:$|[.!?;,。！？；，、（）]|(?:in|by|at|via|on|with|as\s+of)\b|[—–-]|(?:问题|缺陷|项|个|条))/i;

function isDischarged(tail) {
  const clean = STRIP_EDGE_DECORATION(tail);
  if (clean === '') return true;
  return ZERO_TAIL_RE.test(clean);
}

const INLINE_ZERO_END = '\\s*(?:$|[!?;,。！？；，、）)]|\\.(?!\\d))';
const INLINE_ZERO_SUFFIX_RE = new RegExp(
  `\\bP[01]\\b(?:\\s*(?:[,/&、，]|或|和|及|与|\\bor\\b|\\band\\b)\\s*P[01]\\b)*\\s*(?:[:：=—–-]+\\s*|\\(\\s*)(?:${ZERO_COUNT}|none\\b|n\\/a\\b|${CHINESE_ZERO_COUNT})\\s*\\)?(?=${INLINE_ZERO_END})`,
  'gi',
);
const INLINE_ZERO_PREFIX_RE = new RegExp(
  `(?:(?<![A-Za-z0-9.])0|\\b(?:zero|no|none|without))\\s+(?:open\\s+|remaining\\s+)?P[01]\\b(?:\\s*(?:[,/&、，]|或|和|及|与|\\bor\\b|\\band\\b)\\s*P[01]\\b)*(?:\\s+(?:remaining|(?:${COUNT_NOUN})(?:\\s+remains?)?))?`,
  'gi',
);
const INLINE_CHINESE_ZERO_PREFIX_RE = new RegExp(
  `(?:(?<![A-Za-z0-9.])0|零|无|没有)\\s*(?:个|条|项)?\\s*P[01]\\b(?:\\s*(?:[,/&、，]|或|和|及|与)\\s*P[01]\\b)*(?:\\s*(?:${COUNT_NOUN}))?`,
  'gi',
);

function stripZeroPriorityMentions(sentence) {
  return sentence
    .replace(INLINE_ZERO_PREFIX_RE, ' ')
    .replace(INLINE_CHINESE_ZERO_PREFIX_RE, ' ')
    .replace(INLINE_ZERO_SUFFIX_RE, ' ');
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
    const nextSentenceHasOpenCue = (index) => {
      const next = sentences[index + 1];
      if (next === undefined) return false;
      const stripped = stripZeroPriorityMentions(next);
      const probe =
        stripped !== next && !INLINE_PRIORITY_RE.test(stripped)
          ? stripped
          : next;
      return OPEN_CUE_RE.test(probe);
    };
    for (let index = 0; index < sentences.length; index += 1) {
      const sentence = sentences[index];
      if (!INLINE_PRIORITY_RE.test(sentence)) continue;
      const remaining = stripZeroPriorityMentions(sentence);
      if (!INLINE_PRIORITY_RE.test(remaining)) {
        if (
          remaining !== sentence &&
          (OPEN_CUE_RE.test(remaining) || nextSentenceHasOpenCue(index))
        ) {
          return true;
        }
        continue;
      }
      if (
        (remaining.match(INLINE_PRIORITY_ALL_RE) ?? []).length === 1 &&
        INLINE_RESOLUTION_LEAD_RE.test(remaining) &&
        INLINE_LABEL_OBJECT_RE.test(remaining) &&
        !OPEN_CUE_RE.test(remaining) &&
        !nextSentenceHasOpenCue(index)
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
 * blockquote, or GFM table row — never inside comments, code, or
 * `<details>` folds.
 */
export function hasBlockingLabel(src) {
  if (typeof src !== 'string' || src.trim() === '') return false;
  const { headings, tables, blocks } = renderedBlocks(src);
  if (headings.some((h) => lineHasBlockingLabel(h, { isHeading: true }))) {
    return true;
  }
  const standaloneLabel = (line) => {
    const clean = STRIP_EDGE_DECORATION(FULLWIDTH_MAP(line));
    return STANDALONE_LABEL_RE.test(clean);
  };
  const describesDefect = (rawNext) => {
    const next = STRIP_EDGE_DECORATION(FULLWIDTH_MAP(rawNext));
    return (
      next !== '' &&
      !STANDALONE_LABEL_RE.test(next) &&
      !LINE_LABEL_RE.test(next) &&
      !isDischarged(next)
    );
  };
  const orderedBlocks = Array.isArray(blocks) ? blocks : [];
  for (let bi = 0; bi < orderedBlocks.length; bi += 1) {
    const block = orderedBlocks[bi];
    if (block.kind === 'heading') {
      if (lineHasBlockingLabel(block.text, { isHeading: true })) return true;
      continue;
    }
    if (block.kind === 'row') {
      if (Array.isArray(block.cells) && rowBlocking(block.cells)) return true;
      continue;
    }
    const lines = block.text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (lineHasBlockingLabel(line)) return true;
      if (
        standaloneLabel(line) &&
        i + 1 < lines.length &&
        describesDefect(lines[i + 1])
      ) {
        return true;
      }
    }
    // A paragraph that is only a bare label (`**Critical:**`, `P1:`) labels
    // the next visible block even across a blank line, matching GitHub's
    // rendered label-then-description layout.
    const contentLines = lines.filter(
      (l) => STRIP_EDGE_DECORATION(FULLWIDTH_MAP(l)) !== '',
    );
    if (contentLines.length === 1 && standaloneLabel(contentLines[0])) {
      const nextBlock = orderedBlocks[bi + 1];
      if (nextBlock) {
        if (nextBlock.kind === 'paragraph') {
          const nextLine = nextBlock.text
            .split('\n')
            .find((l) => STRIP_EDGE_DECORATION(FULLWIDTH_MAP(l)) !== '');
          if (nextLine !== undefined && describesDefect(nextLine)) return true;
        } else if (nextBlock.kind === 'heading') {
          if (describesDefect(nextBlock.text)) return true;
        } else if (nextBlock.kind === 'row') {
          if (
            Array.isArray(nextBlock.cells) &&
            (rowBlocking(nextBlock.cells) ||
              nextBlock.cells.some((cell) => describesDefect(cell)))
          ) {
            return true;
          }
        }
      }
    }
  }
  return tables.some((t) => t.some(rowBlocking));
}

/**
 * Counts visible blocking labels in a review body, one per labelled line or
 * explicit bracket tag, while ignoring hidden folds/comments/code.
 */
export function countBlockingLabels(src) {
  if (typeof src !== 'string' || src.trim() === '') return 0;
  const { blocks } = renderedBlocks(src);
  const orderedBlocks = Array.isArray(blocks) ? blocks : [];
  const standaloneLabel = (line) =>
    STANDALONE_LABEL_RE.test(STRIP_EDGE_DECORATION(FULLWIDTH_MAP(line)));
  const describesDefect = (rawNext) => {
    const next = STRIP_EDGE_DECORATION(FULLWIDTH_MAP(rawNext));
    return (
      next !== '' &&
      !STANDALONE_LABEL_RE.test(next) &&
      !LINE_LABEL_RE.test(next) &&
      !isDischarged(next)
    );
  };
  const nextBlockDescribesDefect = (nextBlock) => {
    if (!nextBlock) return false;
    if (nextBlock.kind === 'paragraph') {
      const nextLine = nextBlock.text
        .split('\n')
        .find((l) => STRIP_EDGE_DECORATION(FULLWIDTH_MAP(l)) !== '');
      return nextLine !== undefined && describesDefect(nextLine);
    }
    if (nextBlock.kind === 'heading') return describesDefect(nextBlock.text);
    if (nextBlock.kind === 'row' && Array.isArray(nextBlock.cells)) {
      return (
        rowBlocking(nextBlock.cells) ||
        nextBlock.cells.some((cell) => describesDefect(cell))
      );
    }
    return false;
  };
  const lineHits = (line, isHeading = false) => {
    if (!lineHasBlockingLabel(line, { isHeading })) return 0;
    const bracketTags = line.match(BRACKET_TAG_GLOBAL_RE);
    return bracketTags ? Math.max(1, bracketTags.length) : 1;
  };
  let count = 0;
  for (let bi = 0; bi < orderedBlocks.length; bi += 1) {
    const block = orderedBlocks[bi];
    if (block.kind === 'heading') {
      count += lineHits(block.text, true);
      continue;
    }
    if (block.kind === 'row') {
      if (Array.isArray(block.cells) && rowBlocking(block.cells)) {
        const joined = block.cells.join(' ');
        const bracketTags = joined.match(BRACKET_TAG_GLOBAL_RE);
        count += bracketTags ? Math.max(1, bracketTags.length) : 1;
      }
      continue;
    }
    const lines = block.text.split('\n');
    let blockHits = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const hits = lineHits(lines[i]);
      if (hits > 0) {
        count += hits;
        blockHits += hits;
        continue;
      }
      if (
        standaloneLabel(lines[i]) &&
        i + 1 < lines.length &&
        describesDefect(lines[i + 1])
      ) {
        count += 1;
        blockHits += 1;
      }
    }
    const contentLines = lines.filter(
      (l) => STRIP_EDGE_DECORATION(FULLWIDTH_MAP(l)) !== '',
    );
    if (
      blockHits === 0 &&
      contentLines.length === 1 &&
      standaloneLabel(contentLines[0]) &&
      nextBlockDescribesDefect(orderedBlocks[bi + 1])
    ) {
      count += 1;
    }
  }
  return count;
}
