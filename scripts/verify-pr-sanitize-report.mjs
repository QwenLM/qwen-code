/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isEntryPoint } from './lib/entry-point.js';
import MarkdownIt from './lib/vendor/markdown-it.esm.min.mjs';

const FOOTNOTE_LABEL_RE = /^[^\s[\]<>@`\\|*~;&"]+$/;
const FOOTNOTE_DEF_HEAD_RE = /^\[\^([^\s[\]<>@`\\|*~;&"]+)\]:/;
const GFM_AUTOLINK_TEST_RE = /(?:https?|ftp):\/\/|www\.|(?:mailto|xmpp):/i;

// Plain CommonMark/GFM parser (no footnote plugin) used as a non-recursive
// oracle matching cmark-gfm's container lazy-continuation rules:
// 1. The full accumulated footnote body must end in an open paragraph (never
//    slicing after blank lines, so multi-line `<pre>`/`<!--` HTML blocks and
//    fences spanning blank lines stay intact).
// 2. When an unindented line fails the 4-space footnote indent (`all_matched
//    = false`), cmark-gfm opens new blocks at the parent container first: any
//    standalone non-paragraph block (`2. item`, `-`, `---`, `#`, `>`, fence,
//    HTML block, or another `[^id]:`) ends the footnote, while standalone
//    paragraph text (including `===` or `| --- |` or `:---`) stays a lazy
//    continuation marked natively via `sCount[line] = -1`.
const mdBlockProbe = new MarkdownIt({ html: true, linkify: false });
mdBlockProbe.disable('reference');

function isGfmTableDelimiterLine(line) {
  const s = line.trim();
  if (!s || !s.includes('-')) return false;
  return /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$/.test(s);
}

function parseBlocksOnly(src, lazyFlags = null) {
  const tokens = [];
  const state = new mdBlockProbe.block.State(src, mdBlockProbe, {}, tokens);
  if (lazyFlags) {
    for (let l = 0; l < lazyFlags.length && l < state.lineMax; l += 1) {
      if (lazyFlags[l]) state.sCount[l] = -1;
    }
  }
  mdBlockProbe.block.tokenize(state, 0, state.lineMax);
  return tokens;
}

function endsInOpenParagraph(bodyLines, lazyFlags) {
  if (bodyLines.length === 0) return false;
  const tokens = parseBlocksOnly(`${bodyLines.join('\n')}\n`, lazyFlags);
  if (tokens.length === 0) return false;
  let leafIdx = tokens.length - 1;
  while (
    leafIdx >= 0 &&
    (tokens[leafIdx].type === 'blockquote_close' ||
      tokens[leafIdx].type === 'list_item_close' ||
      tokens[leafIdx].type === 'bullet_list_close' ||
      tokens[leafIdx].type === 'ordered_list_close')
  ) {
    leafIdx -= 1;
  }
  return leafIdx >= 0 && tokens[leafIdx].type === 'paragraph_close';
}

function isStandaloneParagraph(lineText) {
  if (!lineText || FOOTNOTE_DEF_HEAD_RE.test(lineText)) return false;
  const tokens = parseBlocksOnly(`${lineText}\n`);
  return (
    tokens.length === 3 &&
    tokens[0].type === 'paragraph_open' &&
    tokens[2].type === 'paragraph_close'
  );
}

function registerGfmFootnotes(parser) {
  parser.block.ruler.before(
    'table',
    'gfm_footnote_def',
    (state, startLine, endLine, silent) => {
      if (state.parentType === 'footnote') return false;
      if (state.sCount[startLine] - state.blkIndent >= 4) return false;
      const pos = state.bMarks[startLine] + state.tShift[startLine];
      const max = state.eMarks[startLine];
      if (pos + 4 > max) return false;
      const firstLine = state.src.slice(pos, max);
      const m = firstLine.match(FOOTNOTE_DEF_HEAD_RE);
      if (!m) return false;
      if (silent) return true;

      const label = m[1];
      let firstContentOffset = m[0].length;
      while (
        firstContentOffset < firstLine.length &&
        (firstLine[firstContentOffset] === ' ' ||
          firstLine[firstContentOffset] === '\t')
      ) {
        firstContentOffset += 1;
      }
      const firstBody = firstLine.slice(firstContentOffset);
      const hasFirstLineContent = firstBody.length > 0;
      const bodyIndent = state.blkIndent + 4;

      const bodyLines = hasFirstLineContent ? [firstBody] : [];
      const lazyFlags = hasFirstLineContent ? [false] : [];
      let nextLine = startLine + 1;
      let sawBlank = false;
      let inLazyPara = false;
      while (nextLine < endLine) {
        if (state.isEmpty(nextLine)) {
          sawBlank = true;
          inLazyPara = false;
          bodyLines.push('');
          lazyFlags.push(false);
          nextLine += 1;
          continue;
        }
        const lineIndent = state.sCount[nextLine] - state.blkIndent;
        if (lineIndent >= 4) {
          // Strip only the footnote container's 4 columns so inner literal tabs
          // (e.g. Makefile recipes in fenced or indented code blocks) survive.
          bodyLines.push(
            state.getLines(nextLine, nextLine + 1, bodyIndent, false),
          );
          lazyFlags.push(false);
          sawBlank = false;
          inLazyPara = false;
          nextLine += 1;
          continue;
        }
        const lp = state.bMarks[nextLine] + state.tShift[nextLine];
        const lm = state.eMarks[nextLine];
        const lt = state.src.slice(lp, lm);
        if (sawBlank) break;
        if (!inLazyPara && !endsInOpenParagraph(bodyLines, lazyFlags)) break;
        if (!isStandaloneParagraph(lt)) break;
        inLazyPara = true;
        bodyLines.push(lt);
        lazyFlags.push(true);
        nextLine += 1;
      }
      while (nextLine > startLine + 1 && state.isEmpty(nextLine - 1)) {
        nextLine -= 1;
        bodyLines.pop();
        lazyFlags.pop();
      }

      const openTok = state.push('gfm_footnote_def_open', '', 1);
      openTok.meta = { label };
      openTok.map = [startLine, nextLine];

      if (bodyLines.length > 0) {
        const bodySrc = `${bodyLines.join('\n')}\n`;
        const subState = new state.md.block.State(
          bodySrc,
          state.md,
          state.env,
          state.tokens,
        );
        for (let l = 0; l < lazyFlags.length && l < subState.lineMax; l += 1) {
          if (lazyFlags[l]) subState.sCount[l] = -1;
        }
        subState.parentType = 'footnote';
        let cur = 0;
        while (cur < subState.lineMax) {
          cur = subState.skipEmptyLines(cur);
          if (cur >= subState.lineMax) {
            subState.line = subState.lineMax;
            break;
          }
          if (subState.sCount[cur] < 0) {
            // A preceding block (such as a link reference definition `[log]: …`)
            // ended right before a lazy line, causing tokenize() to stop at
            // `sCount < blkIndent`. Promote only this new block's opening line
            // back to 0 so it parses normally while later lazy lines keep `-1`.
            subState.sCount[cur] = 0;
          }
          state.md.block.tokenize(subState, cur, subState.lineMax);
          if (subState.line <= cur) {
            state.env._footnoteIncomplete = true;
            break;
          }
          cur = subState.line;
        }
        if (subState.line < subState.lineMax) {
          state.env._footnoteIncomplete = true;
        }
      }

      const closeTok = state.push('gfm_footnote_def_close', '', -1);
      closeTok.meta = { label };
      state.line = nextLine;
      return true;
    },
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  );

  parser.inline.ruler.after('link', 'gfm_footnote_ref', (state, silent) => {
    const pos = state.pos;
    const max = state.posMax;
    if (pos + 4 > max) return false;
    if (
      state.src.charCodeAt(pos) !== 0x5b ||
      state.src.charCodeAt(pos + 1) !== 0x5e
    ) {
      return false;
    }
    const close = state.src.indexOf(']', pos + 2);
    if (close === -1 || close >= max) return false;
    const label = state.src.slice(pos + 2, close);
    if (!FOOTNOTE_LABEL_RE.test(label)) return false;
    if (close + 1 < max) {
      const nextCh = state.src.charCodeAt(close + 1);
      if (nextCh === 0x28 || nextCh === 0x5b) return false;
    }
    if (!silent) {
      const tok = state.push('gfm_footnote_ref', '', 0);
      tok.meta = { label };
      tok.content = `[^${label}]`;
    }
    state.pos = close + 1;
    return true;
  });
}

const mdInput = new MarkdownIt({ html: true, linkify: false });
const md = new MarkdownIt({ html: true, linkify: false });
const mdLinkify = new MarkdownIt({ html: true, linkify: true });
registerGfmFootnotes(mdInput);
registerGfmFootnotes(md);
registerGfmFootnotes(mdLinkify);

const EXTERNAL_URL_RE = /(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|\/\/)[^\s)\]`"'<>]+/g;
const GFM_AUTOLINK_HEAD_RE = /(https?|ftp):\/\/|(www)\.|(mailto|xmpp):/gi;
const GFM_AT_AUTOLINK_CANDIDATE_RE = /(https?|ftp):\/\/|www\./gi;
const HTML_ENTITY_HEAD_RE =
  /&(?=#\d+;?|#[xX][0-9a-fA-F]+;?|[A-Za-z][A-Za-z0-9]+;)/g;
const HTML_AT_ENTITY_RE =
  /@|&#0*64;?(?![0-9])|&#[xX]0*40;?(?![0-9a-fA-F])|&commat;/gi;
const HTML_AT_ENTITY_TEST_RE =
  /@|&#0*64;?(?![0-9])|&#[xX]0*40;?(?![0-9a-fA-F])|&commat;/i;
const INVISIBLE_WS_RE =
  /[\s\u00a0\u00ad\u115f\u1160\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u2800\u3000\u3164\ufeff\uffa0]+/g;
const ASCII_PUNCT_RE = /\\(?=[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]|$)/g;

function decodeHtmlEntities(s) {
  return s.replace(
    /&(?:#(\d+);?|#[xX]([0-9a-fA-F]+);?|[A-Za-z][A-Za-z0-9]+;|nbsp(?![A-Za-z0-9;]))/g,
    (m, dec, hex) => {
      if (dec !== undefined) {
        const cp = Number(dec);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      }
      if (hex !== undefined) {
        const cp = parseInt(hex, 16);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      }
      if (m === '&nbsp') return '\u00a0';
      return md.utils.unescapeAll(m);
    },
  );
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function breakComments(s) {
  return s.replace(/<!--/g, '&lt;!\\-\\-');
}

function defuseAtPlain(s) {
  return s.replace(/@/g, '@&#8203;');
}

function defuseAtHtml(s) {
  return s.replace(HTML_AT_ENTITY_RE, '@&#8203;');
}

function parseManifest(manifestText) {
  const hosted = [];
  for (const row of manifestText.split('\n')) {
    if (!row) continue;
    const cols = row.split('\t');
    if (cols.length < 2 || !cols[0] || !cols[1]) continue;
    const name = cols[0];
    const url = cols[1];
    const rel = (cols[2] || `evidence/${name}`).replace(/^(?:\.\/)+/, '');
    const ambiguous = cols[3] === '1';
    const origBase = rel.includes('/')
      ? rel.slice(rel.lastIndexOf('/') + 1)
      : rel;
    const allowBare = !ambiguous && rel === `evidence/${origBase}`;
    hosted.push({
      name,
      origBase,
      alt: name.replace(/\.png$/i, ''),
      url,
      rel,
      allowBare,
      relRefRe: new RegExp(
        `(?<![A-Za-z0-9._/-])(?:\\.\\/)?${escapeRegex(rel)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
      ),
      bareRefRe: allowBare
        ? new RegExp(
            `(?<![A-Za-z0-9._/-])${escapeRegex(origBase)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
          )
        : null,
    });
  }
  return hosted;
}

function matchHostedTarget(hosted, rawSrc) {
  const d = (rawSrc || '').trim();
  if (!d || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(d)) return null;
  const hashIdx = d.indexOf('#');
  const frag = hashIdx === -1 ? '' : d.slice(hashIdx);
  if (frag && /[\s()<>]/.test(frag)) return null;
  let pathOnly = hashIdx === -1 ? d : d.slice(0, hashIdx);
  const queryIdx = pathOnly.indexOf('?');
  if (queryIdx !== -1) pathOnly = pathOnly.slice(0, queryIdx);
  pathOnly = pathOnly.replace(/^(?:\.\/)+/, '');
  if (!pathOnly) return null;

  const candidates = [pathOnly];
  if (pathOnly.includes('%')) {
    try {
      const decoded = decodeURIComponent(pathOnly).replace(/^(?:\.\/)+/, '');
      if (decoded && decoded !== pathOnly) candidates.push(decoded);
    } catch {
      // Malformed percent-encoding stays as raw pathOnly.
    }
  }
  for (const cand of candidates) {
    if (cand.split('/').includes('..')) continue;
    for (const img of hosted) {
      if (cand === img.rel) return { img, frag };
      if (img.allowBare && (cand === img.origBase || cand === img.name)) {
        return { img, frag };
      }
    }
  }
  return null;
}

// In markdown-it's fence block rule, `token.map` spans [startLine, nextLine + (haveEndMarker ? 1 : 0)]
// while `token.content` holds `nextLine - (startLine + 1)` lines, so an explicitly closed fence
// satisfies `span - contentLines === 2` and an auto-closed fence (EOF or container dedent) has `1`.
function isFenceClosed(token) {
  if (!token.map) return false;
  const span = token.map[1] - token.map[0];
  const contentLines =
    token.content === ''
      ? 0
      : token.content.split('\n').length -
        (token.content.endsWith('\n') ? 1 : 0);
  return span - contentLines === 2;
}

function longestCharRun(s, ch) {
  let best = 0;
  let cur = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === ch) {
      cur += 1;
      if (cur > best) best = cur;
    } else {
      cur = 0;
    }
  }
  return best;
}

function renderFencedCode(content, rawInfo = '') {
  const safeContent = breakComments(content);
  const safeInfo = breakComments(rawInfo.replace(/[\r\n]+/g, ' ').trim());
  const fenceChar = safeInfo.includes('`') ? '~' : '`';
  const fenceLen = Math.max(3, longestCharRun(safeContent, fenceChar) + 1);
  const fence = fenceChar.repeat(fenceLen);
  const body =
    safeContent === ''
      ? ''
      : safeContent.endsWith('\n')
        ? safeContent
        : `${safeContent}\n`;
  return `${fence}${safeInfo}\n${body}${fence}`;
}

function renderCodeInline(content, { inTableCell = false } = {}) {
  let safe = breakComments(content);
  if (inTableCell) safe = safe.replace(/\|/g, '\\|');
  const maxTicks = longestCharRun(safe, '`');
  const delim = '`'.repeat(maxTicks + 1);
  const needsPad =
    safe.startsWith('`') ||
    safe.endsWith('`') ||
    (safe.length > 0 &&
      safe.startsWith(' ') &&
      safe.endsWith(' ') &&
      /[^ ]/.test(safe));
  return needsPad ? `${delim} ${safe} ${delim}` : `${delim}${safe}${delim}`;
}

function isCommonMarkRefDef(line, nextLine = '') {
  const probe =
    /^ {0,3}\[[^\]]+\]:[ \t]*$/.test(line) && nextLine
      ? `${line}\n${nextLine}\n`
      : `${line}\n`;
  const env = {};
  const toks = md.parse(probe, env);
  return toks.length === 0 && Boolean(env.references);
}

function escapeLineStart(line, nextLine = '') {
  if (/^(?: {4,}|\t)/.test(line)) {
    return line.replace(/^[ \t]/, (ch) => (ch === '\t' ? '&#9;' : '&#32;'));
  }
  let m = line.match(/^( {0,3})(\d{1,9})([.)])(?=[ \t]|$)/);
  if (m) return `${m[1]}${m[2]}\\${m[3]}${line.slice(m[0].length)}`;
  m = line.match(
    /^( {0,3})(~{3,}|#{1,6}(?=[ \t]|$)|>|[-+*](?=[ \t]|$)|-[ \t-]*$|=[ \t=]*$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$)/,
  );
  if (m) return `${m[1]}\\${line.slice(m[1].length)}`;
  if (isGfmTableDelimiterLine(line)) {
    const lead = line.match(/^( {0,3})/);
    return `${lead[1]}\\${line.slice(lead[1].length)}`;
  }
  m = line.match(/^( {0,3})\[(?=[^\]]+\]:)/);
  if (m && isCommonMarkRefDef(line, nextLine)) {
    return `${m[1]}\\${line.slice(m[1].length)}`;
  }
  return line;
}

function escapeTildeRuns(s) {
  return s.replace(/~{2,}/g, (m) => m.replace(/~/g, '\\~'));
}

function breakGfmAutolinks(s) {
  return s.replace(GFM_AUTOLINK_HEAD_RE, (m, proto, www, scheme) =>
    proto ? `${proto}:&#8203;//` : www ? `${www}&#8203;.` : `${scheme}:&#8203;`,
  );
}

function followedByCodeInlineWithoutSpace(children, idx) {
  for (let j = idx + 1; j < children.length; j += 1) {
    const tok = children[j];
    if (tok.type === 'code_inline') return true;
    if (tok.type === 'softbreak' || tok.type === 'hardbreak') return false;
    if (tok.type === 'text' && /\s/.test(tok.content)) return false;
  }
  return false;
}

function escapeMarkdownText(
  s,
  {
    inTableCell = false,
    nextStartsBracket = false,
    nextIsCodeInline = false,
    prevIsStrike = false,
    nextIsStrike = false,
    inLinkLabel = false,
    escapeUnderscore = false,
  } = {},
) {
  let out = escapeTildeRuns(
    defuseAtPlain(
      s
        .replace(ASCII_PUNCT_RE, '\\\\')
        .replace(HTML_ENTITY_HEAD_RE, '&amp;')
        .replace(/</g, '&lt;'),
    )
      .replace(/`/g, '\\`')
      .replace(/\*/g, '\\*'),
  );
  if (escapeUnderscore) {
    out = out.replace(/_/g, '\\_');
  }
  if (prevIsStrike && out.startsWith('~')) {
    out = `\\${out}`;
  }
  if (nextIsStrike && out.endsWith('~') && !out.endsWith('\\~')) {
    out = `${out.slice(0, -1)}\\~`;
  }
  if (nextIsCodeInline && !/\s$/.test(out)) {
    out = breakGfmAutolinks(out);
  }
  if (inLinkLabel) {
    // Entity-encode quotes and brackets inside link/image labels so neither
    // CommonMark bracket matching nor linkify-it's quote/bracket pairing across
    // `](dest)` can split or hijack the link.
    out = out
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/\[/g, '&#91;')
      .replace(/\]/g, '&#93;');
  } else {
    out = out
      .replace(/!\[/g, '\\![')
      .replace(/\[\^/g, '\\[^')
      .replace(/\]\(/g, ']\\(');
  }
  if (nextStartsBracket && out.endsWith('!')) {
    out = `${out.slice(0, -1)}\\!`;
  }
  if (inTableCell) out = out.replace(/\|/g, '\\|');
  return out;
}

// Match GitHub cmark-gfm extended autolink domain check (`extensions/autolink.c`):
// consumes `[A-Za-z0-9._-]+`, starts with `[A-Za-z0-9]`, and forbids `_` in the
// last two dot-separated segments (ignoring trailing empty segments such as
// `example.com.`).
function scanGfmDomainEnd(s, start) {
  let i = start;
  while (i < s.length && /[A-Za-z0-9._-]/.test(s[i])) i += 1;
  if (i === start || !/[A-Za-z0-9]/.test(s[start])) return -1;
  const segs = s.slice(start, i).split('.');
  while (segs.length > 0 && segs[segs.length - 1] === '') segs.pop();
  if (segs.length === 0) return -1;
  for (let k = Math.max(0, segs.length - 2); k < segs.length; k += 1) {
    if (segs[k].includes('_')) return -1;
  }
  return i;
}

// Trim trailing punctuation, unmatched closing `)`, and trailing HTML entity
// references per GFM spec §6.9 (`cmark-gfm` `autolink_delim`) in strictly O(n).
function trimGfmAutolinkEnd(s, start, rawEnd) {
  let end = rawEnd;
  let parenDelta = null;
  const countParenDelta = () => {
    let delta = 0;
    for (let k = start; k < end; k += 1) {
      if (s[k] === ')') delta += 1;
      else if (s[k] === '(') delta -= 1;
    }
    return delta;
  };
  while (end > start) {
    const last = s[end - 1];
    if ('?!.,:*_~\'"'.includes(last)) {
      end -= 1;
      continue;
    }
    if (last === ';') {
      let amp = end - 2;
      while (amp >= start && /[A-Za-z0-9]/.test(s[amp])) amp -= 1;
      end = amp >= start && amp < end - 2 && s[amp] === '&' ? amp : end - 1;
      continue;
    }
    if (last === ')') {
      if (parenDelta === null) parenDelta = countParenDelta();
      if (parenDelta > 0) {
        parenDelta -= 1;
        end -= 1;
        continue;
      }
    }
    break;
  }
  return end;
}

function prevTokenAllowsWww(prev) {
  return (
    !prev ||
    prev.type === 'softbreak' ||
    prev.type === 'hardbreak' ||
    prev.type === 'em_open' ||
    prev.type === 'strong_open' ||
    prev.type === 's_open'
  );
}

function updateOpenBrackets(s, openBrackets) {
  if (!s.includes('[') && !s.includes(']')) return openBrackets;
  let brackets = openBrackets;
  for (let k = 0; k < s.length; k += 1) {
    if (s[k] === '[') brackets += 1;
    else if (s[k] === ']' && brackets > 0) brackets -= 1;
  }
  return brackets;
}

// Locate GFM extended autolinks inside a plain text token (used as a fallback
// for entity-decoded `@` such as `&#64;` / `&commat;`, and to terminate a bare
// URL cleanly before an escaped `html_inline` token whose `<` becomes `&lt;`).
function scanGfmAtAutolinks(
  s,
  { prevAllowsWww = true, openBrackets = 0, requireAt = true } = {},
) {
  const matches = [];
  let brackets = openBrackets;
  let scannedTo = 0;
  const advanceBrackets = (limit) => {
    for (let k = scannedTo; k < limit; k += 1) {
      if (s[k] === '[') brackets += 1;
      else if (s[k] === ']' && brackets > 0) brackets -= 1;
    }
    scannedTo = limit;
  };

  const re = new RegExp(GFM_AT_AUTOLINK_CANDIDATE_RE.source, 'gi');
  let m;
  while ((m = re.exec(s)) !== null) {
    const start = m.index;
    const prefix = m[0];
    advanceBrackets(start);

    if (m[1]) {
      if (start > 0 && /[A-Za-z]/.test(s[start - 1])) continue;
      const scheme = m[1];
      const schemeEnd = start + prefix.length;
      if (scheme.toLowerCase() === 'ftp') {
        let rawEnd = schemeEnd;
        while (rawEnd < s.length && !/[\s<]/.test(s[rawEnd])) rawEnd += 1;
        if (!requireAt || s.slice(schemeEnd, rawEnd).includes('@')) {
          matches.push({
            kind: 'ftp',
            start,
            end: schemeEnd,
            urlEnd: rawEnd,
            scheme,
          });
          scannedTo = schemeEnd;
          re.lastIndex = schemeEnd;
        }
        continue;
      }
      if (brackets > 0) continue;
      const domEnd = scanGfmDomainEnd(s, schemeEnd);
      if (domEnd === -1) continue;
      let rawEnd = domEnd;
      while (rawEnd < s.length && !/[\s<]/.test(s[rawEnd])) rawEnd += 1;
      const end = trimGfmAutolinkEnd(s, start, rawEnd);
      if (end <= schemeEnd) continue;
      const urlText = s.slice(start, end);
      if (requireAt && !urlText.includes('@')) {
        scannedTo = end;
        re.lastIndex = end;
        continue;
      }
      matches.push({ kind: 'url', start, end, text: urlText, href: urlText });
      scannedTo = end;
      re.lastIndex = end;
      continue;
    }

    // Strictly lowercase `www.` per GFM spec §6.9 (`WWW.` is not autolinked).
    if (prefix !== 'www.') continue;
    if (brackets > 0) continue;
    if (start > 0) {
      if (!/[\s(*_~]/.test(s[start - 1])) continue;
    } else if (!prevAllowsWww) {
      continue;
    }
    const domEnd = scanGfmDomainEnd(s, start);
    if (domEnd === -1) continue;
    let rawEnd = domEnd;
    while (rawEnd < s.length && !/[\s<]/.test(s[rawEnd])) rawEnd += 1;
    const end = trimGfmAutolinkEnd(s, start, rawEnd);
    if (end <= start + 4) continue;
    const urlText = s.slice(start, end);
    if (requireAt && !urlText.includes('@')) {
      scannedTo = end;
      re.lastIndex = end;
      continue;
    }
    matches.push({
      kind: 'url',
      start,
      end,
      text: urlText,
      href: `http://${urlText}`,
    });
    scannedTo = end;
    re.lastIndex = end;
  }

  advanceBrackets(s.length);
  return { matches, openBrackets: brackets };
}

function escapeHtmlInlineAsText(
  raw,
  { inTableCell = false, inLinkLabel = false } = {},
) {
  let out = breakGfmAutolinks(
    escapeTildeRuns(
      defuseAtHtml(
        breakComments(raw.replace(ASCII_PUNCT_RE, '\\\\')).replace(
          /</g,
          '&lt;',
        ),
      )
        .replace(/`/g, '\\`')
        .replace(/\*/g, '\\*'),
    ),
  );
  if (inLinkLabel) {
    out = out
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/\[/g, '&#91;')
      .replace(/\]/g, '&#93;');
  } else {
    out = out
      .replace(/!\[/g, '\\![')
      .replace(/\[\^/g, '\\[^')
      .replace(/\]\(/g, ']\\(');
  }
  if (inTableCell) out = out.replace(/\|/g, '\\|');
  return out;
}

function escapeInertHtmlBlock(raw) {
  const text = breakGfmAutolinks(
    escapeTildeRuns(
      defuseAtHtml(
        breakComments(raw.replace(ASCII_PUNCT_RE, '\\\\')).replace(
          /</g,
          '&lt;',
        ),
      )
        .replace(/`/g, '\\`')
        .replace(/\*/g, '\\*'),
    ),
  )
    .replace(/!\[/g, '\\![')
    .replace(/\[\^/g, '\\[^')
    .replace(/\]\(/g, ']\\(');
  return text
    .replace(/\n$/, '')
    .split('\n')
    .map((line, idx, arr) => escapeLineStart(line, arr[idx + 1] || ''))
    .join('\n');
}

function encodeControlChars(s) {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += `%${code.toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      out += s[i];
    }
  }
  return out;
}

function formatDest(dest, { inTableCell = false } = {}) {
  let safe = encodeControlChars(dest.replace(/[\r\n]/g, ''))
    .replace(/<!--/g, '%3C!--')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(HTML_ENTITY_HEAD_RE, '&amp;');
  if (!safe) return '';
  if (inTableCell) safe = safe.replace(/\|/g, '%7C');
  let parens = 0;
  let balanced = true;
  for (let i = 0; i < safe.length; i += 1) {
    if (safe[i] === '(') parens += 1;
    else if (safe[i] === ')') {
      parens -= 1;
      if (parens < 0) {
        balanced = false;
        break;
      }
    }
  }
  if (parens !== 0) balanced = false;
  if (!balanced || /[\s\\]/.test(safe)) {
    return `<${safe.replace(/\\/g, '%5C')}>`;
  }
  return safe;
}

function formatTitle(title, { inTableCell = false } = {}) {
  let safe = defuseAtPlain(
    title
      .replace(/[\r\n]+/g, ' ')
      .replace(HTML_ENTITY_HEAD_RE, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"'),
  );
  if (inTableCell) safe = safe.replace(/\|/g, '\\|');
  return `"${safe}"`;
}

// Tokenize raw HTML into comments, tags (respecting quoted attribute values), and text.
function tokenizeHtml(src) {
  const parts = [];
  let i = 0;
  let textStart = 0;
  const flushText = (end) => {
    if (end > textStart) {
      parts.push({ kind: 'text', raw: src.slice(textStart, end) });
    }
  };
  while (i < src.length) {
    if (src[i] !== '<') {
      i += 1;
      continue;
    }
    if (src.startsWith('<!--', i)) {
      flushText(i);
      const end = src.indexOf('-->', i + 4);
      if (end === -1) {
        parts.push({ kind: 'comment', raw: src.slice(i) });
        textStart = src.length;
        i = src.length;
      } else {
        parts.push({ kind: 'comment', raw: src.slice(i, end + 3) });
        i = end + 3;
        textStart = i;
      }
      continue;
    }
    if (i + 1 < src.length && /[A-Za-z/!?]/.test(src[i + 1])) {
      let j = i + 1;
      let quote = '';
      while (j < src.length) {
        const ch = src[j];
        if (quote) {
          if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '>') {
          break;
        }
        j += 1;
      }
      if (j < src.length && src[j] === '>') {
        flushText(i);
        parts.push({ kind: 'tag', raw: src.slice(i, j + 1) });
        i = j + 1;
        textStart = i;
        continue;
      }
    }
    i += 1;
  }
  flushText(src.length);
  return parts;
}

function parseAllowlistedTag(raw) {
  const m = raw.match(/^<(\/?)(details|summary)>$/i);
  if (!m) return null;
  return { close: m[1] === '/', name: m[2].toLowerCase() };
}

function sanitizeHtmlBlock(content, state) {
  if (state.containerDepth > 0) {
    return escapeInertHtmlBlock(content);
  }
  const parts = tokenizeHtml(content);
  let startedLive = false;
  let out = '';
  let idx = 0;

  while (idx < parts.length && !startedLive) {
    const p = parts[idx];
    if (p.kind === 'text' && /^[ \t\n]*$/.test(p.raw)) {
      idx += 1;
      continue;
    }
    if (p.kind === 'tag') {
      const allow = parseAllowlistedTag(p.raw);
      if (allow) {
        if (allow.name === 'details' && allow.close) {
          if (state.folds.length === 0) {
            idx += 1;
            continue;
          }
          const top = state.folds.pop();
          if (top.inSummary) out += '</summary>';
          out += '</details>';
          startedLive = true;
          idx += 1;
          break;
        }
        if (allow.name === 'details' && !allow.close) {
          const top = state.folds[state.folds.length - 1];
          if (top && top.inSummary) {
            out += '</summary>';
            top.inSummary = false;
          }
          state.folds.push({ inSummary: false });
          out += '<details>';
          startedLive = true;
          idx += 1;
          break;
        }
        if (allow.name === 'summary' && !allow.close) {
          const top = state.folds[state.folds.length - 1];
          if (top && !top.inSummary) {
            top.inSummary = true;
            out += '<summary>';
            startedLive = true;
            idx += 1;
            break;
          }
        }
        if (allow.name === 'summary' && allow.close) {
          const top = state.folds[state.folds.length - 1];
          if (top && top.inSummary) {
            top.inSummary = false;
            out += '</summary>';
            startedLive = true;
            idx += 1;
            break;
          }
        }
      }
    }
    const rest = parts
      .slice(idx)
      .map((x) => x.raw)
      .join('');
    return escapeInertHtmlBlock(rest);
  }

  if (!startedLive) return '';

  for (; idx < parts.length; idx += 1) {
    const p = parts[idx];
    if (p.kind === 'tag') {
      const allow = parseAllowlistedTag(p.raw);
      if (allow) {
        if (allow.name === 'details' && !allow.close) {
          const top = state.folds[state.folds.length - 1];
          if (top && top.inSummary) {
            out += '</summary>';
            top.inSummary = false;
          }
          state.folds.push({ inSummary: false });
          out += '<details>';
          continue;
        }
        if (allow.name === 'details' && allow.close) {
          if (state.folds.length === 0) continue;
          const top = state.folds.pop();
          if (top.inSummary) out += '</summary>';
          out += '</details>';
          continue;
        }
        if (allow.name === 'summary' && !allow.close) {
          const top = state.folds[state.folds.length - 1];
          if (top && !top.inSummary) {
            top.inSummary = true;
            out += '<summary>';
          } else {
            out += '&lt;summary>';
          }
          continue;
        }
        if (allow.name === 'summary' && allow.close) {
          const top = state.folds[state.folds.length - 1];
          if (top && top.inSummary) {
            top.inSummary = false;
            out += '</summary>';
          } else {
            out += '&lt;/summary>';
          }
          continue;
        }
      }
    }
    out += defuseAtHtml(breakComments(p.raw).replace(/</g, '&lt;'));
  }

  out = out.replace(/\n+$/, '');
  const top = state.folds[state.folds.length - 1];
  if (top && top.inSummary) {
    out += '</summary>';
    top.inSummary = false;
  }
  return out;
}

function renderAltChildren(children, { inTableCell = false } = {}) {
  if (!children) return '';
  let out = '';
  for (const c of children) {
    switch (c.type) {
      case 'text':
        out += escapeMarkdownText(c.content, {
          inTableCell,
          inLinkLabel: true,
        });
        break;
      case 'code_inline':
        out += escapeMarkdownText(c.content, {
          inTableCell,
          inLinkLabel: true,
        });
        break;
      case 'softbreak':
        out += inTableCell ? ' ' : '\n';
        break;
      case 'hardbreak':
        out += ' ';
        break;
      case 'html_inline':
        out += escapeHtmlInlineAsText(c.content, {
          inTableCell,
          inLinkLabel: true,
        });
        break;
      case 'image':
        out += renderAltChildren(c.children, { inTableCell });
        break;
      case 'gfm_at_autolink':
        out += escapeMarkdownText(c.meta.text, {
          inTableCell,
          inLinkLabel: true,
        });
        break;
      case 'gfm_at_ftp':
        out += escapeMarkdownText(c.content, {
          inTableCell,
          inLinkLabel: true,
        });
        break;
      case 'gfm_footnote_ref':
        out += `\\[^${c.meta.label}\\]`;
        break;
      default:
        break;
    }
  }
  return out;
}

function strikeEnclosesTildeCode(children, openIdx) {
  let depth = 0;
  for (let j = openIdx; j < children.length; j += 1) {
    const tok = children[j];
    if (tok.type === 's_open') depth += 1;
    else if (tok.type === 's_close') {
      depth -= 1;
      if (depth === 0) return false;
    } else if (tok.type === 'code_inline' && tok.content.includes('~')) {
      return true;
    }
  }
  return false;
}

function countOpenBracketsBefore(state, pendingCut) {
  let cache = state.env._gfmBracketCache;
  if (
    !cache ||
    cache.tokens !== state.tokens ||
    cache.idx > state.tokens.length
  ) {
    cache = { tokens: state.tokens, idx: 0, brackets: 0 };
    state.env._gfmBracketCache = cache;
  }
  while (cache.idx < state.tokens.length) {
    const tok = state.tokens[cache.idx];
    if (tok.type === 'text') {
      cache.brackets = updateOpenBrackets(tok.content, cache.brackets);
    }
    cache.idx += 1;
  }
  return updateOpenBrackets(
    pendingCut > 0 ? state.pending.slice(0, pendingCut) : '',
    cache.brackets,
  );
}

// First-class inline rule (registered only on `mdInput`, before `strikethrough`
// and `emphasis`, after `backticks` and `escape`) matching GitHub cmark-gfm's
// extended autolinks carrying `@`. Running before emphasis/strikethrough keeps
// intra-URL `_`, `*`, and `~~` intact (matching GitHub's own parser) while
// stopping before `` ` `` so code spans are never swallowed.
function registerGfmAtAutolinks(parser) {
  parser.inline.ruler.before(
    'strikethrough',
    'gfm_at_autolink',
    (state, silent) => {
      if (silent || state.linkLevel > 0) return false;
      const pos = state.pos;
      const max = state.posMax;
      const src = state.src;
      const ch = src.charCodeAt(pos);

      // Branch 1: `http://`, `https://`, or `ftp://` triggered at `:`
      if (ch === 0x3a /* : */ && src.startsWith('://', pos)) {
        const sm = state.pending.match(/(https?|ftp)$/i);
        if (sm) {
          const scheme = sm[1];
          const pendingCut = state.pending.length - scheme.length;
          const urlStart = pos - scheme.length;
          if (
            urlStart >= 0 &&
            src.slice(urlStart, pos) === scheme &&
            (urlStart === 0 || !/[A-Za-z]/.test(src[urlStart - 1]))
          ) {
            const schemeEnd = pos + 3;
            if (scheme.toLowerCase() === 'ftp') {
              let rawEnd = schemeEnd;
              while (rawEnd < max && !/[\s<`]/.test(src[rawEnd])) rawEnd += 1;
              if (src.slice(schemeEnd, rawEnd).includes('@')) {
                state.pending = state.pending.slice(0, pendingCut);
                const tok = state.push('gfm_at_ftp', '', 0);
                tok.content = `${scheme}://`;
                tok.meta = { scheme };
                state.pos = schemeEnd;
                return true;
              }
            } else if (countOpenBracketsBefore(state, pendingCut) === 0) {
              const domEnd = scanGfmDomainEnd(src, schemeEnd);
              if (domEnd !== -1) {
                let rawEnd = domEnd;
                while (rawEnd < max && !/[\s<`]/.test(src[rawEnd])) rawEnd += 1;
                const end = trimGfmAutolinkEnd(src, urlStart, rawEnd);
                if (end > schemeEnd) {
                  const urlText = src.slice(urlStart, end);
                  if (urlText.includes('@')) {
                    state.pending = state.pending.slice(0, pendingCut);
                    const tok = state.push('gfm_at_autolink', '', 0);
                    tok.meta = { text: urlText, href: urlText };
                    state.pos = end;
                    return true;
                  }
                }
              }
            }
          }
        }
      }

      // Branch 2: strictly lowercase `www.` sitting in `state.pending` right
      // before any terminator char (`@`, `_`, `*`, `~`, `-`, etc.).
      const wwwIdx = state.pending.lastIndexOf('www.');
      if (wwwIdx !== -1) {
        const suffix = state.pending.slice(wwwIdx);
        if (!/[\s<`]/.test(suffix)) {
          const urlStart = pos - suffix.length;
          if (
            urlStart >= 0 &&
            src.slice(urlStart, pos) === suffix &&
            (urlStart === 0 || /[\s(*_~]/.test(src[urlStart - 1])) &&
            countOpenBracketsBefore(state, wwwIdx) === 0
          ) {
            const domEnd = scanGfmDomainEnd(src, urlStart);
            if (domEnd !== -1) {
              let rawEnd = domEnd;
              while (rawEnd < max && !/[\s<`]/.test(src[rawEnd])) rawEnd += 1;
              const end = trimGfmAutolinkEnd(src, urlStart, rawEnd);
              if (end > urlStart + 4) {
                const urlText = src.slice(urlStart, end);
                if (urlText.includes('@')) {
                  state.pending = state.pending.slice(0, wwwIdx);
                  const tok = state.push('gfm_at_autolink', '', 0);
                  tok.meta = { text: urlText, href: `http://${urlText}` };
                  state.pos = end;
                  return true;
                }
              }
            }
          }
        }
      }

      return false;
    },
  );
}

registerGfmAtAutolinks(mdInput);

function followedByHtmlInlineWithoutSpace(children, idx) {
  for (let j = idx + 1; j < children.length; j += 1) {
    const tok = children[j];
    if (tok.type === 'html_inline') return true;
    if (
      tok.type === 'softbreak' ||
      tok.type === 'hardbreak' ||
      tok.type === 'code_inline' ||
      tok.type === 'gfm_at_autolink'
    ) {
      return false;
    }
    if (tok.type === 'text' && /\s/.test(tok.content)) return false;
  }
  return false;
}

function renderInlineChildren(children, state, opts = {}) {
  const { inTableCell = false, collapseBreaks = false } = opts;
  if (!children || children.length === 0) return '';
  let out = '';
  const linkStack = [];
  const strikeStack = [];
  let openBrackets = 0;

  for (let i = 0; i < children.length; i += 1) {
    const prev = i > 0 ? children[i - 1] : null;
    const c = children[i];
    const next = children[i + 1];
    const inLinkLabel = linkStack.length > 0;
    switch (c.type) {
      case 'text': {
        const nextStartsBracket = Boolean(
          next &&
            (next.type === 'link_open' ||
              next.type === 'image' ||
              next.type === 'gfm_at_autolink'),
        );
        const nextIsCodeInline =
          !/\s$/.test(c.content) &&
          followedByCodeInlineWithoutSpace(children, i);
        const nextIsDirectHtml = Boolean(
          !inLinkLabel &&
            !/\s$/.test(c.content) &&
            next &&
            next.type === 'html_inline',
        );
        const nextIsIndirectHtml = Boolean(
          !inLinkLabel &&
            !nextIsDirectHtml &&
            !/\s$/.test(c.content) &&
            followedByHtmlInlineWithoutSpace(children, i),
        );
        const prevIsStrike = Boolean(
          prev && (prev.type === 's_open' || prev.type === 's_close'),
        );
        const nextIsStrike = Boolean(
          next && (next.type === 's_open' || next.type === 's_close'),
        );
        if (!inLinkLabel && (c.content.includes('@') || nextIsDirectHtml)) {
          const scanned = scanGfmAtAutolinks(c.content, {
            prevAllowsWww: prevTokenAllowsWww(prev),
            openBrackets,
            requireAt: !nextIsDirectHtml,
          });
          openBrackets = scanned.openBrackets;
          const activeMatches = nextIsDirectHtml
            ? scanned.matches.filter(
                (mt) =>
                  (mt.kind === 'url' && mt.text.includes('@')) ||
                  mt.kind === 'ftp' ||
                  (mt.kind === 'url' && mt.end === c.content.length),
              )
            : scanned.matches;
          if (activeMatches.length > 0) {
            let cursor = 0;
            for (const match of activeMatches) {
              const prefix = c.content.slice(cursor, match.start);
              if (prefix) {
                out += escapeMarkdownText(prefix, {
                  inTableCell,
                  nextStartsBracket: match.kind === 'url',
                  prevIsStrike: cursor === 0 && prevIsStrike,
                });
              }
              if (match.kind === 'url') {
                const label = escapeMarkdownText(match.text, {
                  inTableCell,
                  inLinkLabel: true,
                  escapeUnderscore: true,
                });
                const dest = formatDest(match.href, { inTableCell });
                out += `[${label}](${dest})`;
              } else {
                out += `${match.scheme}:&#8203;//`;
              }
              cursor = match.end;
            }
            const tail = c.content.slice(cursor);
            if (tail) {
              out += escapeMarkdownText(tail, {
                inTableCell,
                nextStartsBracket,
                nextIsCodeInline: nextIsCodeInline || nextIsIndirectHtml,
                nextIsStrike,
              });
            }
            break;
          }
        } else if (!inLinkLabel) {
          openBrackets = updateOpenBrackets(c.content, openBrackets);
        }
        out += escapeMarkdownText(c.content, {
          inTableCell,
          nextStartsBracket,
          nextIsCodeInline: nextIsCodeInline || nextIsIndirectHtml,
          prevIsStrike,
          nextIsStrike,
          inLinkLabel,
        });
        break;
      }
      case 'gfm_at_autolink': {
        const label = escapeMarkdownText(c.meta.text, {
          inTableCell,
          inLinkLabel: true,
          escapeUnderscore: true,
        });
        const dest = formatDest(c.meta.href, { inTableCell });
        out += `[${label}](${dest})`;
        break;
      }
      case 'gfm_at_ftp':
        out += `${c.meta.scheme}:&#8203;//`;
        break;
      case 'code_inline':
        out += renderCodeInline(c.content, { inTableCell });
        break;
      case 'softbreak':
        out += inTableCell || collapseBreaks ? ' ' : '\n';
        break;
      case 'hardbreak':
        out += inTableCell || collapseBreaks ? ' ' : '  \n';
        break;
      case 'strong_open':
        out += '**';
        break;
      case 'strong_close':
        out += '**';
        break;
      case 'em_open':
        out += c.markup === '_' ? '_' : '*';
        break;
      case 'em_close':
        out += c.markup === '_' ? '_' : '*';
        break;
      case 's_open': {
        const emit = !strikeEnclosesTildeCode(children, i);
        strikeStack.push(emit);
        if (emit) out += '~~';
        break;
      }
      case 's_close':
        if (strikeStack.pop()) out += '~~';
        break;
      case 'link_open':
        linkStack.push({
          href: c.attrGet('href') || '',
          title: c.attrGet('title') || '',
        });
        out += '[';
        break;
      case 'link_close': {
        const info = linkStack.pop() || { href: '', title: '' };
        const dest = formatDest(info.href, { inTableCell });
        const title = info.title
          ? ` ${formatTitle(info.title, { inTableCell })}`
          : '';
        out += `](${dest}${title})`;
        break;
      }
      case 'image': {
        const src = c.attrGet('src') || '';
        const title = c.attrGet('title') || '';
        const alt = renderAltChildren(c.children, { inTableCell });
        const matched =
          state.hosted.length > 0 ? matchHostedTarget(state.hosted, src) : null;
        if (matched) {
          state.placed.add(matched.img.name);
          const dest = formatDest(`${matched.img.url}${matched.frag || ''}`, {
            inTableCell,
          });
          const tStr = title ? ` ${formatTitle(title, { inTableCell })}` : '';
          out += `![${alt}](${dest}${tStr})`;
        } else {
          const dest = formatDest(src, { inTableCell });
          const tStr = title ? ` ${formatTitle(title, { inTableCell })}` : '';
          out += `![${alt}](${dest}${tStr})`;
        }
        break;
      }
      case 'html_inline': {
        if (/^<\/details>$/i.test(c.content)) {
          // Drop inline closing </details> so surplus closers never leak out.
          break;
        }
        out += escapeHtmlInlineAsText(c.content, { inTableCell, inLinkLabel });
        break;
      }
      case 'gfm_footnote_ref': {
        const rawLabel = c.meta.label;
        const norm = normalizeFootnoteLabel(rawLabel);
        const mapped = state.footnoteLabelMap?.get(norm);
        const abutsCode = followedByCodeInlineWithoutSpace(children, i);
        if (inLinkLabel) {
          const escaped = `\\[^${mapped || rawLabel}\\]`;
          out +=
            abutsCode && GFM_AUTOLINK_TEST_RE.test(escaped)
              ? breakGfmAutolinks(escaped)
              : escaped;
        } else if (mapped) {
          out += `[^${mapped}]`;
        } else if (abutsCode && GFM_AUTOLINK_TEST_RE.test(rawLabel)) {
          out += breakGfmAutolinks(`\\[^${rawLabel}]`);
        } else {
          out += `[^${rawLabel}]`;
        }
        break;
      }
      default:
        if (c.content) {
          out += escapeMarkdownText(c.content, { inTableCell, inLinkLabel });
        }
        break;
    }
  }
  return out;
}

function collectMentionText(tokens, start, end) {
  const chunks = [];
  for (let i = start; i < end; i += 1) {
    const t = tokens[i];
    if (t.type !== 'inline' || !t.children) continue;
    let inExternalAuto = 0;
    for (const c of t.children) {
      if (c.type === 'link_open') {
        const href = c.attrGet('href') || '';
        if (
          c.markup === 'autolink' &&
          /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(href)
        ) {
          inExternalAuto += 1;
        }
      } else if (c.type === 'link_close') {
        if (inExternalAuto > 0) inExternalAuto -= 1;
      } else if (c.type === 'text' && inExternalAuto === 0) {
        chunks.push(c.content.replace(EXTERNAL_URL_RE, ''));
      } else if (c.type === 'code_inline') {
        chunks.push(c.content.replace(EXTERNAL_URL_RE, ''));
      }
    }
  }
  return chunks.join('\n');
}

function findClosingIndex(tokens, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    depth += tokens[i].nesting;
    if (depth === 0) return i;
  }
  return tokens.length - 1;
}

function renderTable(tokens, start, end, state) {
  const rows = [];
  const aligns = [];
  let inHead = false;
  let curRow = null;

  for (let i = start + 1; i < end; i += 1) {
    const t = tokens[i];
    if (t.type === 'thead_open') inHead = true;
    else if (t.type === 'thead_close') inHead = false;
    else if (t.type === 'tr_open') curRow = [];
    else if (t.type === 'tr_close') {
      if (curRow) rows.push({ head: inHead, cells: curRow });
      curRow = null;
    } else if (t.type === 'th_open' || t.type === 'td_open') {
      if (inHead) {
        const style = t.attrGet('style') || '';
        if (style.includes('text-align:center')) aligns.push(':---:');
        else if (style.includes('text-align:right')) aligns.push('---:');
        else if (style.includes('text-align:left')) aligns.push(':---');
        else aligns.push('---');
      }
      const inlineTok = tokens[i + 1];
      const cell =
        inlineTok && inlineTok.type === 'inline'
          ? renderInlineChildren(inlineTok.children, state, {
              inTableCell: true,
              collapseBreaks: true,
            })
          : '';
      if (curRow) curRow.push(cell);
    }
  }
  if (rows.length === 0) return '';
  const colCount = Math.max(aligns.length, ...rows.map((r) => r.cells.length));
  while (aligns.length < colCount) aligns.push('---');
  const formatRow = (cells) => {
    const padded = [...cells];
    while (padded.length < colCount) padded.push('');
    return `| ${padded.join(' | ')} |`;
  };
  const out = [];
  out.push(formatRow(rows[0].cells));
  out.push(`| ${aligns.join(' | ')} |`);
  for (let r = 1; r < rows.length; r += 1) {
    out.push(formatRow(rows[r].cells));
  }
  return out.join('\n');
}

function renderBlocks(tokens, start, end, state) {
  const blocks = [];
  let prevWasList = false;

  for (let i = start; i < end; ) {
    const t = tokens[i];
    const foldBefore = state.folds.length;

    if (t.type === 'paragraph_open') {
      const closeIdx = findClosingIndex(tokens, i);
      const inlineTok = tokens[i + 1];
      const rendered =
        inlineTok && inlineTok.type === 'inline'
          ? renderInlineChildren(inlineTok.children, state)
              .split('\n')
              .map((line, idx, arr) =>
                escapeLineStart(line, arr[idx + 1] || ''),
              )
              .join('\n')
          : '';
      const mentionText =
        state.containerDepth === 0 && foldBefore === 0
          ? collectMentionText(tokens, i, closeIdx + 1)
          : '';
      if (rendered) {
        blocks.push({
          text: rendered,
          tight: Boolean(t.hidden),
          mentionText,
        });
        prevWasList = false;
      }
      i = closeIdx + 1;
      continue;
    }

    if (t.type === 'heading_open') {
      const closeIdx = findClosingIndex(tokens, i);
      const level = Math.min(6, Math.max(1, Number(t.tag.slice(1)) || 1));
      const inlineTok = tokens[i + 1];
      const rendered =
        inlineTok && inlineTok.type === 'inline'
          ? renderInlineChildren(inlineTok.children, state, {
              collapseBreaks: true,
            })
          : '';
      const mentionText =
        state.containerDepth === 0 && foldBefore === 0
          ? collectMentionText(tokens, i, closeIdx + 1)
          : '';
      blocks.push({
        text: `${'#'.repeat(level)} ${rendered}`.trimEnd(),
        tight: false,
        mentionText,
      });
      prevWasList = false;
      i = closeIdx + 1;
      continue;
    }

    if (t.type === 'fence') {
      blocks.push({
        text: renderFencedCode(t.content, t.info),
        tight: false,
        mentionText: '',
      });
      prevWasList = false;
      i += 1;
      continue;
    }

    if (t.type === 'code_block') {
      const safe = breakComments(t.content);
      const text =
        prevWasList || state.containerDepth > 0
          ? renderFencedCode(safe, '')
          : safe
              .replace(/\n$/, '')
              .split('\n')
              .map((line) => `    ${line}`)
              .join('\n');
      blocks.push({ text, tight: false, mentionText: '' });
      prevWasList = false;
      i += 1;
      continue;
    }

    if (t.type === 'hr') {
      blocks.push({ text: '---', tight: false, mentionText: '' });
      prevWasList = false;
      i += 1;
      continue;
    }

    if (t.type === 'html_block') {
      const rendered = sanitizeHtmlBlock(t.content, state);
      if (rendered) {
        blocks.push({ text: rendered, tight: false, mentionText: '' });
        prevWasList = false;
      }
      i += 1;
      continue;
    }

    if (t.type === 'table_open') {
      const closeIdx = findClosingIndex(tokens, i);
      const rendered = renderTable(tokens, i, closeIdx, state);
      const mentionText =
        state.containerDepth === 0 && foldBefore === 0
          ? collectMentionText(tokens, i, closeIdx + 1)
          : '';
      if (rendered) {
        blocks.push({ text: rendered, tight: false, mentionText });
        prevWasList = false;
      }
      i = closeIdx + 1;
      continue;
    }

    if (t.type === 'blockquote_open') {
      const closeIdx = findClosingIndex(tokens, i);
      const inner = renderBlocks(tokens, i + 1, closeIdx, {
        ...state,
        containerDepth: state.containerDepth + 1,
      });
      const joined = joinRenderedBlocks(inner);
      const quoted = joined
        ? joined
            .split('\n')
            .map((line) => (line === '' ? '>' : `> ${line}`))
            .join('\n')
        : '>';
      const mentionText =
        state.containerDepth === 0 && foldBefore === 0
          ? collectMentionText(tokens, i, closeIdx + 1)
          : '';
      blocks.push({ text: quoted, tight: false, mentionText });
      prevWasList = false;
      i = closeIdx + 1;
      continue;
    }

    if (t.type === 'gfm_footnote_def_open') {
      const closeIdx = findClosingIndex(tokens, i);
      const rawLabel = t.meta?.label || '';
      const label =
        state.footnoteLabelMap?.get(normalizeFootnoteLabel(rawLabel)) ||
        rawLabel;
      const inner = renderBlocks(tokens, i + 1, closeIdx, {
        ...state,
        containerDepth: state.containerDepth + 1,
      });
      const body = joinRenderedBlocks(inner);
      let rendered;
      if (!body) {
        rendered = `[^${label}]:`;
      } else {
        const firstBlock = tokens[i + 1];
        const firstIsPara = firstBlock && firstBlock.type === 'paragraph_open';
        const lines = body.split('\n');
        if (firstIsPara) {
          rendered = lines
            .map((line, idx) =>
              idx === 0
                ? `[^${label}]: ${line}`
                : line === ''
                  ? ''
                  : `    ${line}`,
            )
            .join('\n');
        } else {
          rendered = `[^${label}]:\n${lines
            .map((line) => (line === '' ? '' : `    ${line}`))
            .join('\n')}`;
        }
      }
      blocks.push({ text: rendered, tight: false, mentionText: '' });
      prevWasList = false;
      i = closeIdx + 1;
      continue;
    }

    if (t.type === 'bullet_list_open' || t.type === 'ordered_list_open') {
      const closeIdx = findClosingIndex(tokens, i);
      const ordered = t.type === 'ordered_list_open';
      let num = ordered ? Number(t.attrGet('start') || '1') : 1;
      const items = [];
      let isTightList = true;

      for (let k = i + 1; k < closeIdx; ) {
        if (tokens[k].type !== 'list_item_open') {
          k += 1;
          continue;
        }
        const itemClose = findClosingIndex(tokens, k);
        const innerBlocks = renderBlocks(tokens, k + 1, itemClose, {
          ...state,
          containerDepth: state.containerDepth + 1,
        });
        if (
          innerBlocks.some((b) => !b.tight && !b.isTightList) ||
          innerBlocks.filter((b) => !b.isTightList).length > 1
        ) {
          isTightList = false;
        }
        const marker = ordered ? `${num}. ` : '- ';
        num += 1;
        const pad = ' '.repeat(marker.length);
        const body = joinRenderedBlocks(innerBlocks);
        if (!body) {
          items.push(marker.trimEnd());
        } else {
          const lines = body.split('\n');
          items.push(
            lines
              .map((line, idx) =>
                idx === 0
                  ? `${marker}${line}`
                  : line === ''
                    ? ''
                    : `${pad}${line}`,
              )
              .join('\n'),
          );
        }
        k = itemClose + 1;
      }

      const mentionText =
        state.containerDepth === 0 && foldBefore === 0
          ? collectMentionText(tokens, i, closeIdx + 1)
          : '';
      blocks.push({
        text: items.join(isTightList ? '\n' : '\n\n'),
        tight: false,
        isTightList,
        mentionText,
      });
      prevWasList = true;
      i = closeIdx + 1;
      continue;
    }

    i += 1;
  }

  return blocks;
}

function joinRenderedBlocks(blocks) {
  if (blocks.length === 0) return '';
  let out = blocks[0].text;
  for (let i = 1; i < blocks.length; i += 1) {
    const tightPair =
      blocks[i - 1].tight && (blocks[i].tight || blocks[i].isTightList);
    out += (tightPair ? '\n' : '\n\n') + blocks[i].text;
  }
  return out;
}

function hasVisibleInlineContent(children) {
  if (!children) return false;
  for (const c of children) {
    if (c.type === 'image' || c.type === 'gfm_footnote_ref') return true;
    if (
      (c.type === 'text' || c.type === 'code_inline') &&
      c.content.replace(INVISIBLE_WS_RE, '') !== ''
    ) {
      return true;
    }
  }
  return false;
}

function normalizeFootnoteLabel(label) {
  return md.utils.normalizeReference(label || '');
}

// Match GitHub cmark-gfm footnote visibility: case-insensitive labels,
// first-definition-wins for duplicates, and any parsed footnote reference
// anywhere in the AST activates the first definition for that label (matching
// cmark-gfm's S_process_footnotes, which counts references before pruning
// duplicate/unreferenced definitions).
function collectVisibleFootnoteDefIndices(tokens, limit) {
  const allRefs = new Set();
  const firstDefByLabel = new Map();

  const collectRefs = (children) => {
    if (!children) return;
    for (const c of children) {
      if (c.type === 'gfm_footnote_ref' && c.meta?.label) {
        allRefs.add(normalizeFootnoteLabel(c.meta.label));
      }
      if (c.children) collectRefs(c.children);
    }
  };

  for (let i = 0; i < limit; i += 1) {
    const t = tokens[i];
    if (t.type === 'gfm_footnote_def_open') {
      const norm = normalizeFootnoteLabel(t.meta?.label);
      if (norm && !firstDefByLabel.has(norm)) {
        firstDefByLabel.set(norm, i);
      }
      continue;
    }
    if (t.type === 'inline') {
      collectRefs(t.children);
    }
  }

  const visibleDefIndices = new Set();
  for (const norm of allRefs) {
    const openIdx = firstDefByLabel.get(norm);
    if (openIdx !== undefined) visibleDefIndices.add(openIdx);
  }
  return visibleDefIndices;
}

function verifyInlineTokens(children, renderedImageSrcs, collectImages = true) {
  if (!children) return true;
  let linkifyDepth = 0;
  for (const c of children) {
    if (c.type === 'link_open' && c.markup === 'linkify') {
      linkifyDepth += 1;
      continue;
    }
    if (c.type === 'link_close' && c.markup === 'linkify') {
      linkifyDepth = Math.max(0, linkifyDepth - 1);
      continue;
    }
    if (c.type === 'html_inline') return false;
    if (c.type === 'text') {
      // markdown-it's linkify rule keeps URL text undecoded (literal `@&#8203;`)
      // whereas standard inline entity decoding turns it into `@\u200b`.
      const bareAtRe = linkifyDepth > 0 ? /@(?!\u200b|&#8203;)/ : /@(?!\u200b)/;
      if (bareAtRe.test(c.content)) return false;
    }
    if (c.type === 'image') {
      if (collectImages) renderedImageSrcs.add(c.attrGet('src') || '');
      if (!verifyInlineTokens(c.children, renderedImageSrcs, collectImages)) {
        return false;
      }
    }
  }
  return true;
}

// Re-parse the emitted Markdown with the real CommonMark parser and verify
// every security and structural invariant on the parsed result itself.
function verifyEmittedOutput(output, hosted, candidatePlaced) {
  if (output.includes('\u0000')) return { ok: false, reason: 'post-nul' };
  if (output.includes('<!--')) return { ok: false, reason: 'post-comment' };

  let sentinel = 'QWENVERIFYPOSTCHECKSENTINEL';
  while (output.includes(sentinel)) sentinel += 'X';

  const probe = output ? `${output}\n\n### ${sentinel}\n` : `### ${sentinel}\n`;

  const verifyWithParser = (parser) => {
    const verifyEnv = {};
    const tokens = parser.parse(probe, verifyEnv);
    if (verifyEnv._footnoteIncomplete) {
      return { ok: false, reason: 'post-footnote-incomplete' };
    }
    if (tokens.length < 3)
      return { ok: false, reason: 'post-sentinel-missing' };

    const tail = tokens.slice(-3);
    if (
      tail[0].type !== 'heading_open' ||
      tail[0].tag !== 'h3' ||
      tail[1].type !== 'inline' ||
      tail[1].content !== sentinel ||
      tail[2].type !== 'heading_close'
    ) {
      return { ok: false, reason: 'post-sentinel-swallowed' };
    }

    const visibleFootnoteDefs = collectVisibleFootnoteDefIndices(
      tokens,
      tokens.length - 3,
    );
    let containerDepth = 0;
    let inFootnoteDef = 0;
    let footnoteVisible = true;
    const folds = [];
    let hasZhSummary = false;
    const renderedImageSrcs = new Set();

    for (let i = 0; i < tokens.length - 3; i += 1) {
      const t = tokens[i];
      if (
        t.type === 'blockquote_open' ||
        t.type === 'list_item_open' ||
        t.type === 'gfm_footnote_def_open'
      ) {
        containerDepth += 1;
        if (t.type === 'gfm_footnote_def_open') {
          inFootnoteDef += 1;
          footnoteVisible = visibleFootnoteDefs.has(i);
        }
        continue;
      }
      if (
        t.type === 'blockquote_close' ||
        t.type === 'list_item_close' ||
        t.type === 'gfm_footnote_def_close'
      ) {
        containerDepth -= 1;
        if (t.type === 'gfm_footnote_def_close') {
          inFootnoteDef -= 1;
          if (inFootnoteDef === 0) footnoteVisible = true;
        }
        continue;
      }
      if (t.type === 'fence') {
        if (!isFenceClosed(t)) return { ok: false, reason: 'post-open-fence' };
        continue;
      }
      if (t.type === 'html_inline') {
        return { ok: false, reason: 'post-html-inline' };
      }
      if (t.type === 'html_block') {
        if (containerDepth !== 0) {
          return { ok: false, reason: 'post-nested-html-block' };
        }
        const parts = tokenizeHtml(t.content);
        for (const p of parts) {
          if (p.kind === 'comment') {
            return { ok: false, reason: 'post-html-comment' };
          }
          if (p.kind === 'tag') {
            if (!/^<(?:\/?details|\/?summary)>$/.test(p.raw)) {
              return { ok: false, reason: 'post-disallowed-html' };
            }
            if (p.raw === '<details>') {
              folds.push({
                firstSummarySeen: false,
                inSummary: false,
                ignoreSummary: false,
                summaryText: '',
                isZh: false,
                hasBody: false,
              });
            } else if (p.raw === '</details>') {
              if (folds.length === 0 || folds[folds.length - 1].inSummary) {
                return { ok: false, reason: 'post-unbalanced-fold' };
              }
              const closed = folds.pop();
              if (folds.length === 0 && closed.isZh && closed.hasBody) {
                hasZhSummary = true;
              }
              if (
                folds.length > 0 &&
                (closed.hasBody ||
                  decodeHtmlEntities(closed.summaryText).replace(
                    INVISIBLE_WS_RE,
                    '',
                  ) !== '')
              ) {
                folds[folds.length - 1].hasBody = true;
              }
            } else if (p.raw === '<summary>') {
              const top = folds[folds.length - 1];
              if (!top || top.inSummary) {
                return { ok: false, reason: 'post-unbalanced-summary' };
              }
              top.inSummary = true;
              if (!top.firstSummarySeen) {
                top.firstSummarySeen = true;
              } else {
                top.ignoreSummary = true;
              }
            } else if (p.raw === '</summary>') {
              const top = folds[folds.length - 1];
              if (!top || !top.inSummary) {
                return { ok: false, reason: 'post-unbalanced-summary' };
              }
              if (!top.ignoreSummary && top.summaryText.includes('中文摘要')) {
                top.isZh = true;
              }
              top.inSummary = false;
              top.ignoreSummary = false;
            }
          } else {
            if (p.raw.includes('<')) {
              return { ok: false, reason: 'post-raw-lt-in-html' };
            }
            const stripped = p.raw.replace(/@&#8203;/g, ' ');
            if (HTML_AT_ENTITY_TEST_RE.test(stripped)) {
              return { ok: false, reason: 'post-mention-in-html' };
            }
            const top = folds[folds.length - 1];
            if (top) {
              if (top.inSummary && !top.ignoreSummary) {
                top.summaryText += p.raw;
              } else if (
                !top.inSummary &&
                decodeHtmlEntities(p.raw).replace(INVISIBLE_WS_RE, '') !== ''
              ) {
                top.hasBody = true;
              }
            }
          }
        }
        const topAfter = folds[folds.length - 1];
        if (topAfter && topAfter.inSummary) {
          return { ok: false, reason: 'post-unclosed-summary' };
        }
        continue;
      }
      if (t.type === 'inline') {
        const collectImages = inFootnoteDef === 0 || footnoteVisible;
        if (!verifyInlineTokens(t.children, renderedImageSrcs, collectImages)) {
          return { ok: false, reason: 'post-inline-check-failed' };
        }
        const top = folds[folds.length - 1];
        if (
          top &&
          !top.inSummary &&
          inFootnoteDef === 0 &&
          hasVisibleInlineContent(t.children)
        ) {
          top.hasBody = true;
        }
      }
    }

    if (containerDepth !== 0 || folds.length !== 0) {
      return { ok: false, reason: 'post-unbalanced-depth' };
    }
    return { ok: true, hasZhSummary, renderedImageSrcs };
  };

  const baseCheck = verifyWithParser(md);
  if (!baseCheck.ok) return baseCheck;
  const linkifyCheck = verifyWithParser(mdLinkify);
  if (!linkifyCheck.ok) return linkifyCheck;

  const { hasZhSummary, renderedImageSrcs } = baseCheck;

  const hostedByName = new Map(hosted.map((img) => [img.name, img]));
  const verifiedPlaced = [];
  for (const name of candidatePlaced) {
    const img = hostedByName.get(name);
    if (!img) continue;
    let rendered = false;
    for (const src of renderedImageSrcs) {
      if (src === img.url || src.startsWith(`${img.url}#`)) {
        rendered = true;
        break;
      }
    }
    if (rendered) verifiedPlaced.push(name);
  }

  return { ok: true, hasZhSummary, placed: verifiedPlaced };
}

// When a defined footnote carries an autolink-shaped label (e.g. `www.example.org`
// or `https://...`) AND one of its references directly abuts a code span without
// whitespace, remap that label consistently across all refs and defs to a safe
// collision-free identifier so GFM autolinkers cannot swallow the code span's
// opening backtick while preserving the clickable footnote and its body.
function buildSafeFootnoteLabelMap(tokens) {
  const defined = new Set();
  const used = new Set();
  const hazardousRefs = new Set();

  for (const t of tokens) {
    if (t.type === 'gfm_footnote_def_open' && t.meta?.label) {
      const norm = normalizeFootnoteLabel(t.meta.label);
      defined.add(norm);
      used.add(norm);
    } else if (t.type === 'inline' && t.children) {
      for (let i = 0; i < t.children.length; i += 1) {
        const c = t.children[i];
        if (c.type !== 'gfm_footnote_ref' || !c.meta?.label) continue;
        const norm = normalizeFootnoteLabel(c.meta.label);
        used.add(norm);
        if (
          GFM_AUTOLINK_TEST_RE.test(c.meta.label) &&
          followedByCodeInlineWithoutSpace(t.children, i)
        ) {
          hazardousRefs.add(norm);
        }
      }
    }
  }

  const map = new Map();
  let seq = 1;
  for (const norm of hazardousRefs) {
    if (!defined.has(norm)) continue;
    while (used.has(normalizeFootnoteLabel(`fn-${seq}`))) seq += 1;
    const safe = `fn-${seq}`;
    used.add(normalizeFootnoteLabel(safe));
    map.set(norm, safe);
    seq += 1;
  }
  return map;
}

export function sanitizeVerifyReport(rawText, manifestText = '') {
  const normalized = rawText
    .replaceAll('\u0000', '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const hosted = parseManifest(manifestText);
  const parseEnv = {};
  const tokens = mdInput.parse(normalized, parseEnv);
  if (parseEnv._footnoteIncomplete) {
    return { ok: false, reason: 'footnote-incomplete' };
  }

  for (const t of tokens) {
    if (t.type === 'fence' && !isFenceClosed(t)) {
      return { ok: false, reason: 'open-fence' };
    }
  }

  const state = {
    hosted,
    placed: new Set(),
    folds: [],
    containerDepth: 0,
    footnoteLabelMap: buildSafeFootnoteLabelMap(tokens),
  };

  const topBlocks = renderBlocks(tokens, 0, tokens.length, state);

  // Pass 2: insert unplaced hosted images right after the first top-level
  // non-code, outside-<details> block whose prose or code span mentions them.
  const outBlocks = [];
  for (const block of topBlocks) {
    outBlocks.push(block.text);
    if (hosted.length > 0 && block.mentionText) {
      for (const img of hosted) {
        if (state.placed.has(img.name)) continue;
        if (
          img.relRefRe.test(block.mentionText) ||
          (img.bareRefRe && img.bareRefRe.test(block.mentionText))
        ) {
          state.placed.add(img.name);
          outBlocks.push(`![${img.alt}](${img.url})`);
        }
      }
    }
  }

  while (state.folds.length > 0) {
    const open = state.folds.pop();
    outBlocks.push(open.inSummary ? '</summary>\n</details>' : '</details>');
  }

  const output = outBlocks.length > 0 ? `${outBlocks.join('\n\n')}\n` : '';
  const verified = verifyEmittedOutput(output, hosted, state.placed);
  if (!verified.ok) {
    return { ok: false, reason: verified.reason };
  }

  return {
    ok: true,
    output,
    placed: verified.placed,
    hasZhSummary: verified.hasZhSummary,
  };
}

function main() {
  const [, , reportPath, manifestPath = '', placedPath = '', zhPath = ''] =
    process.argv;
  if (!reportPath) process.exit(2);
  const raw = readFileSync(reportPath, 'utf8');
  const manifest =
    manifestPath && existsSync(manifestPath)
      ? readFileSync(manifestPath, 'utf8')
      : '';
  const res = sanitizeVerifyReport(raw, manifest);
  if (!res.ok) {
    process.stderr.write(`${res.reason || 'sanitizer-rejected'}\n`);
    process.exit(3);
  }
  if (placedPath) {
    writeFileSync(
      placedPath,
      res.placed.join('\n') + (res.placed.length ? '\n' : ''),
    );
  }
  if (zhPath) {
    writeFileSync(zhPath, res.hasZhSummary ? '1\n' : '0\n');
  }
  process.stdout.write(res.output);
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main();
}
