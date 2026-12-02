/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeLabel(s) {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

function unescapeCommonMark(s) {
  return s
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, n) => NAMED_ENTITIES[n])
    .replace(/&#(\d+);/g, (m, d) => {
      const cp = Number(d);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&#[xX]([0-9a-fA-F]+);/g, (m, h) => {
      const cp = parseInt(h, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    });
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
    // Prose lines passed through escProse replace `@` with `@&#8203;`, while
    // inline code spans keep raw `@`. Match either spelling in Pass 2.
    const toProsePattern = (raw) =>
      escapeRegex(raw).replaceAll('@', '@(?:&#8203;)?');
    const relPat = toProsePattern(rel);
    const barePat = toProsePattern(origBase);
    hosted.push({
      name,
      origBase,
      alt: name.replace(/\.png$/i, ''),
      url,
      rel,
      allowBare,
      relRefRe: new RegExp(
        `(?<![A-Za-z0-9._/-])(?:\\.\\/)?${relPat}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
      ),
      bareRefRe: allowBare
        ? new RegExp(
            `(?<![A-Za-z0-9._/-])${barePat}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
          )
        : null,
    });
  }
  return hosted;
}

function matchHostedTarget(hosted, rawDest) {
  let d = rawDest.trim();
  if (!d) return null;
  if (d.startsWith('<') && d.endsWith('>')) d = d.slice(1, -1).trim();
  d = unescapeCommonMark(d);
  if (!d || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(d)) return null;
  const hashIdx = d.indexOf('#');
  const frag = hashIdx === -1 ? '' : d.slice(hashIdx);
  if (frag && /[\s()<>]/.test(frag)) return null;
  let pathOnly = hashIdx === -1 ? d : d.slice(0, hashIdx);
  pathOnly = pathOnly.replace(/^(?:\.\/)+/, '');
  if (!pathOnly || pathOnly.split('/').includes('..')) return null;
  for (const img of hosted) {
    if (pathOnly === img.rel) return { img, frag };
    if (img.allowBare && (pathOnly === img.origBase || pathOnly === img.name)) {
      return { img, frag };
    }
  }
  return null;
}

function parseLinkTarget(s, openIdx) {
  let p = openIdx + 1;
  while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p += 1;
  if (p >= s.length) return null;
  let dest = '';
  if (s[p] === '<') {
    const start = p;
    p += 1;
    while (p < s.length && s[p] !== '>' && s[p] !== '\n') {
      if (s[p] === '\\' && p + 1 < s.length) p += 2;
      else if (s[p] === '<') return null;
      else p += 1;
    }
    if (p >= s.length || s[p] !== '>') return null;
    dest = s.slice(start, p + 1);
    p += 1;
  } else {
    const start = p;
    let parens = 0;
    while (p < s.length && s[p] !== '\n') {
      const ch = s[p];
      if (ch === '\\' && p + 1 < s.length) {
        p += 2;
        continue;
      }
      if (ch === ' ' || ch === '\t') break;
      if (ch === '(') {
        parens += 1;
        p += 1;
      } else if (ch === ')') {
        if (parens === 0) break;
        parens -= 1;
        p += 1;
      } else {
        p += 1;
      }
    }
    if (parens !== 0 || p === start) return null;
    dest = s.slice(start, p);
  }
  while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p += 1;
  if (p >= s.length) return null;
  let titlePart = '';
  if (s[p] !== ')') {
    const q = s[p];
    if (q !== '"' && q !== "'" && q !== '(') return null;
    const endCh = q === '(' ? ')' : q;
    const tStart = p;
    p += 1;
    while (p < s.length && s[p] !== endCh && s[p] !== '\n') {
      if (s[p] === '\\' && p + 1 < s.length) p += 2;
      else p += 1;
    }
    if (p >= s.length || s[p] !== endCh) return null;
    titlePart = ` ${s.slice(tStart, p + 1)}`;
    p += 1;
    while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p += 1;
    if (p >= s.length || s[p] !== ')') return null;
  }
  return { dest, titlePart, closeIdx: p };
}

function parseFenceOpen(line) {
  const top = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
  if (top && !(top[2][0] === '`' && top[3].includes('`'))) {
    return { bq: 0, fi: top[1].length, fc: top[2][0], fl: top[2].length };
  }
  let rest = line;
  let bq = 0;
  let listIndent = 0;
  let sawContainer = false;
  while (true) {
    const bqm = rest.match(/^ {0,3}>[ \t]?/);
    if (bqm) {
      bq += 1;
      sawContainer = true;
      rest = rest.slice(bqm[0].length);
      continue;
    }
    const lm = rest.match(/^ {0,3}(?:[-+*]|[0-9]{1,9}[.)])[ \t]+/);
    if (lm) {
      sawContainer = true;
      listIndent += lm[0].length;
      rest = rest.slice(lm[0].length);
      continue;
    }
    break;
  }
  if (!sawContainer) return null;
  const cm = rest.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
  if (!cm || (cm[2][0] === '`' && cm[3].includes('`'))) return null;
  return {
    bq,
    fi: listIndent + cm[1].length,
    fc: cm[2][0],
    fl: cm[2].length,
  };
}

// Single O(n) stack pass mapping every unescaped `[` to its matching `]` so
// nested/hostile `![` runs never scan quadratically.
function indexBracketPairs(s) {
  const stack = [];
  const pairs = new Map();
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\\' && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (s[i] === '[') {
      stack.push(i);
    } else if (s[i] === ']' && stack.length > 0) {
      pairs.set(stack.pop(), i);
    }
    i += 1;
  }
  return pairs;
}

function isEscapedAt(s, pos) {
  let bs = 0;
  let b = pos - 1;
  while (b >= 0 && s[b] === '\\') {
    bs += 1;
    b -= 1;
  }
  return bs % 2 === 1;
}

function collectRefImgLabels(rawStr, targetSet) {
  // Strip matched inline code spans so `` `![example][ref]` and stray ` ``
  // does not treat a code-span example as a live reference image, while any
  // unmatched backtick tail remains prose (matching CommonMark).
  let prose = '';
  let i = 0;
  while (i < rawStr.length) {
    if (rawStr[i] !== '`') {
      prose += rawStr[i];
      i += 1;
      continue;
    }
    if (isEscapedAt(rawStr, i)) {
      prose += rawStr[i];
      i += 1;
      continue;
    }
    let j = i;
    while (j < rawStr.length && rawStr[j] === '`') j += 1;
    const run = j - i;
    let k = j;
    let ce = -1;
    while (k < rawStr.length) {
      if (rawStr[k] === '`') {
        let m = k;
        while (m < rawStr.length && rawStr[m] === '`') m += 1;
        if (m - k === run) {
          ce = m;
          break;
        }
        k = m;
      } else {
        k += 1;
      }
    }
    if (ce === -1) {
      prose += rawStr.slice(i, j);
      i = j;
    } else {
      prose += ' ';
      i = ce;
    }
  }
  const pairs = indexBracketPairs(prose);
  let idx = 0;
  while (idx < prose.length) {
    const hit = prose.indexOf('![', idx);
    if (hit === -1) break;
    if (isEscapedAt(prose, hit)) {
      idx = hit + 2;
      continue;
    }
    const cb = pairs.get(hit + 1);
    if (cb === undefined) {
      idx = hit + 2;
      continue;
    }
    const altRaw = prose.slice(hit + 2, cb);
    if (prose[cb + 1] === '[') {
      const rb = pairs.get(cb + 1);
      if (rb !== undefined) {
        const lbl = normalizeLabel(prose.slice(cb + 2, rb) || altRaw);
        if (lbl) targetSet.add(lbl);
      }
    } else if (prose[cb + 1] !== '(' && altRaw.trim()) {
      targetSet.add(normalizeLabel(altRaw));
    }
    idx = hit + 2;
  }
}

function hasUnclosedImageOpener(line) {
  // Scan outside inline backtick spans for an unescaped `![` with no matching
  // `]` on the same line, so multi-line soft-break alt labels can join across
  // adjacent plain continuation lines.
  let i = 0;
  let prose = '';
  while (i < line.length) {
    if (line[i] !== '`') {
      prose += line[i];
      i += 1;
      continue;
    }
    if (isEscapedAt(line, i)) return false;
    let j = i;
    while (j < line.length && line[j] === '`') j += 1;
    const run = j - i;
    let k = j;
    let ce = -1;
    while (k < line.length) {
      if (line[k] === '`') {
        let m = k;
        while (m < line.length && line[m] === '`') m += 1;
        if (m - k === run) {
          ce = m;
          break;
        }
        k = m;
      } else {
        k += 1;
      }
    }
    if (ce === -1) return false;
    prose += ' ';
    i = ce;
  }
  const pairs = indexBracketPairs(prose);
  let idx = 0;
  while (idx < prose.length) {
    const hit = prose.indexOf('![', idx);
    if (hit === -1) return false;
    if (!isEscapedAt(prose, hit) && !pairs.has(hit + 1)) return true;
    idx = hit + 2;
  }
  return false;
}

function flushPending(out, pending, keepTrailingBlank) {
  if (pending.length === 0) return;
  if (out.length > 0 && out[out.length - 1] !== '') out.push('');
  for (const img of pending) {
    out.push(`![${img.alt}](${img.url})`);
    out.push('');
  }
  pending.length = 0;
  if (!keepTrailingBlank && out[out.length - 1] === '') out.pop();
}

// Pure stateless escaper for prose (allowlists bare, unescaped
// <details>/<summary> tags; backslash-escaped `\</details>` stays escaped).
function escProse(s) {
  // Allowlisted tags are stashed behind a \u0001 sentinel (stripped from
  // input) BEFORE the < pass and restored from it, so a literal &lt;details>
  // the author typed stays escaped text instead of being promoted back to a
  // live tag by the un-escape step.
  return (
    s
      .replace(/<(\/?)(details|summary)>/g, (m, slash, tag, offset, str) =>
        isEscapedAt(str, offset) ? m : `\u0001${slash}${tag}>`,
      )
      .replace(/</g, '&lt;')
      // eslint-disable-next-line no-control-regex
      .replace(/\u0001(\/?)(details|summary)>/g, '<$1$2>')
      .replace(/&lt;!--/g, '&lt;!\\-\\-')
      .replace(/@/g, '@&#8203;')
  );
}

// Pure stateless escaper with NO HTML tag allowlist: used for image alt/title,
// link destinations/titles, reference definitions, and indented paragraph
// continuation lines so inert/attribute text can never move fold depth or
// forge a live <summary>中文摘要</summary>.
function escAttr(s) {
  return s
    .replace(/</g, '&lt;')
    .replace(/&lt;!--/g, '&lt;!\\-\\-')
    .replace(/@/g, '@&#8203;');
}

function escCode(s) {
  return s.replace(/<!--/g, '&lt;!\\-\\-');
}

const LIVE_ZH_SUMMARY_RE = /<summary>[^<\n]*中文摘要[^<\n]*<\/summary>/;
const FOLD_OR_SUMMARY_RE = /<\/?details>|<summary>[^<\n]*<\/summary>/g;

export function sanitizeVerifyReport(rawText, manifestText = '') {
  // eslint-disable-next-line no-control-regex
  const text = rawText.replace(/[\u0000\u0001]/g, '');
  const hosted = manifestText ? parseManifest(manifestText) : [];
  const placed = new Set();
  const usedImgLabels = new Set();
  const seenRefLabels = new Set();
  const refDefs = [];
  let linePlaced = [];
  let lineImgLabels = [];
  // Stack parallel to fold depth: entry `true` once the fold's first <summary>
  // has been seen, so a later <summary> inside <pre><code> cannot spoof
  // hasZhSummary, and one-line <details><summary>中文摘要</summary></details>
  // is evaluated at the summary's exact position.
  let summarySeen = [];
  let inHtml = false;
  let unmatched = false;
  let hasZhSummary = false;

  const applyFoldState = (escapedStr) =>
    escapedStr.replace(FOLD_OR_SUMMARY_RE, (tok) => {
      if (tok === '<details>') {
        summarySeen.push(false);
        return tok;
      }
      if (tok === '</details>') {
        if (summarySeen.length > 0) {
          summarySeen.pop();
          return tok;
        }
        return '';
      }
      if (summarySeen.length > 0 && !summarySeen[summarySeen.length - 1]) {
        summarySeen[summarySeen.length - 1] = true;
        if (LIVE_ZH_SUMMARY_RE.test(tok)) {
          hasZhSummary = true;
        }
      }
      return tok;
    });

  const renderProseText = (raw) => applyFoldState(escProse(raw));

  // Parse CommonMark inline image and link constructs on the RAW prose buffer
  // BEFORE escProse runs:
  // - Hosted image embeds rewrite cleanly without `@` mangling, handling
  //   `<angle>`, entities, fragments, titles, and soft-line-break labels.
  // - Non-hosted image captions/targets and inline link destinations/titles
  //   pass through stateless escAttr so `[t](https://e.com "</details>")`
  //   cannot mutate fold depth or forge `hasZhSummary`.
  const sanitizeAndRewriteProse = (rawBuf, allowImgRewrite) => {
    if (!rawBuf.includes('[')) {
      return renderProseText(rawBuf);
    }
    const pairs = indexBracketPairs(rawBuf);
    if (pairs.size === 0) {
      return renderProseText(rawBuf);
    }
    let res = '';
    let idx = 0;
    let plainStart = 0;
    while (idx < rawBuf.length) {
      const openBr = rawBuf.indexOf('[', idx);
      if (openBr === -1) break;
      if (isEscapedAt(rawBuf, openBr)) {
        idx = openBr + 1;
        continue;
      }
      const isImg =
        openBr > 0 &&
        rawBuf[openBr - 1] === '!' &&
        !isEscapedAt(rawBuf, openBr - 1);
      const startPos = isImg ? openBr - 1 : openBr;
      const cb = pairs.get(openBr);
      if (cb === undefined) {
        idx = openBr + 1;
        continue;
      }
      const innerRaw = rawBuf.slice(openBr + 1, cb);
      if (rawBuf[cb + 1] === '(') {
        const parsed = parseLinkTarget(rawBuf, cb + 1);
        if (parsed) {
          const match =
            isImg && allowImgRewrite && hosted.length > 0
              ? matchHostedTarget(hosted, parsed.dest)
              : null;
          if (startPos > plainStart) {
            res += renderProseText(rawBuf.slice(plainStart, startPos));
          }
          if (match) {
            const safeAlt = escAttr(innerRaw);
            const safeFrag = match.frag ? escAttr(match.frag) : '';
            const safeTitle = parsed.titlePart ? escAttr(parsed.titlePart) : '';
            res += `![${safeAlt}](${match.img.url}${safeFrag}${safeTitle})`;
            if (!linePlaced.includes(match.img.name)) {
              linePlaced.push(match.img.name);
            }
          } else if (isImg) {
            const safeAlt = escAttr(innerRaw);
            const safeTarget = escAttr(rawBuf.slice(cb + 2, parsed.closeIdx));
            res += `![${safeAlt}](${safeTarget})`;
          } else {
            const safeLabel = sanitizeAndRewriteProse(
              innerRaw,
              allowImgRewrite,
            );
            const safeTarget = escAttr(rawBuf.slice(cb + 2, parsed.closeIdx));
            res += `[${safeLabel}](${safeTarget})`;
          }
          idx = parsed.closeIdx + 1;
          plainStart = idx;
          continue;
        }
      } else if (isImg && allowImgRewrite && hosted.length > 0) {
        if (rawBuf[cb + 1] === '[') {
          const rb = pairs.get(cb + 1);
          if (rb !== undefined) {
            const lbl = normalizeLabel(rawBuf.slice(cb + 2, rb) || innerRaw);
            if (lbl) lineImgLabels.push(lbl);
          }
        } else if (innerRaw.trim()) {
          lineImgLabels.push(normalizeLabel(innerRaw));
        }
      }
      idx = openBr + 1;
    }
    if (plainStart < rawBuf.length) {
      res += renderProseText(rawBuf.slice(plainStart));
    }
    return res;
  };

  const proseLine = (line, allowImgRewrite) => {
    let out = '';
    let buf = '';
    let i = 0;
    const flush = () => {
      if (!buf) return;
      out += sanitizeAndRewriteProse(buf, allowImgRewrite);
      buf = '';
    };
    while (i < line.length) {
      if (line[i] !== '`') {
        buf += line[i];
        i += 1;
        continue;
      }
      // A backslash-escaped backtick does not OPEN a code span (the
      // CommonMark escape rule consumes it first) but still CLOSES one
      // — an asymmetry a line-scoped scanner cannot model. Fail closed
      // like an unmatched run so the whole line is prose-escaped.
      if (isEscapedAt(line, i)) {
        unmatched = true;
        buf += line[i];
        i += 1;
        continue;
      }
      let j = i;
      while (j < line.length && line[j] === '`') j += 1;
      const run = j - i;
      let k = j;
      let cs = -1;
      let ce = -1;
      while (k < line.length) {
        if (line[k] === '`') {
          let m = k;
          while (m < line.length && line[m] === '`') m += 1;
          if (m - k === run) {
            cs = k;
            ce = m;
            break;
          }
          k = m;
        } else {
          k += 1;
        }
      }
      if (cs === -1) {
        unmatched = true;
        buf += line.slice(i, j);
        i = j;
      } else {
        flush();
        out += escCode(line.slice(i, ce));
        i = ce;
      }
    }
    flush();
    return out;
  };

  const isPlainContinuation = (s) => {
    if (/^\s*$/.test(s)) return false;
    if (/^(?: {4}|\t)/.test(s)) return false;
    if (parseFenceOpen(s)) return false;
    if (/^\s*<\/?(?:details|summary)>/.test(s)) return false;
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(s)) return false;
    if (/^ {0,3}(?:-[ \t]*){3,}$/.test(s)) return false;
    if (/^ {0,3}\[[^\]\n]+\]:[ \t]*\S/.test(s)) return false;
    return true;
  };

  // Pass 1: sanitize every line and rewrite explicit relative image embeds
  // (inline, soft-line-break, and reference-style, including inside <details>
  // folds once a blank line ends the HTML block) before prose-mention
  // auto-inlining runs. Every 4-space/tab-indented line runs stateless escAttr
  // (so indented code, paragraph continuations, and loose-list continuations
  // can never emit live <details>/<summary> tags or mutate fold depth),
  // container-prefixed fences are tracked fail-closed, and HTML-block opener
  // lines (exact allowlisted tags only) do not rewrite images.
  const lines = text.split('\n');
  const pass1 = [];
  let inFence = false;
  let fenceBq = 0;
  let fc = '';
  let fl = 0;
  let fi = 0;
  let spanUnknown = false;

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    if (!inFence) {
      const blank = /^\s*$/.test(line);
      if (inHtml && blank) inHtml = false;
      if (blank) spanUnknown = false;
      const indented = /^(?: {4}|\t)/.test(line);
      const fenceOpen = inHtml || indented ? null : parseFenceOpen(line);
      if (fenceOpen) {
        inFence = true;
        fenceBq = fenceOpen.bq;
        fc = fenceOpen.fc;
        fl = fenceOpen.fl;
        fi = fenceOpen.fi;
        pass1.push({
          text: escCode(line),
          isBlank: false,
          isBlockStart: true,
          eligible: false,
        });
        continue;
      }
      const wasHtml = inHtml;
      // Only exact allowlisted bare tags open an HTML block here (`<details open>`
      // is escaped by escProse and must NOT arm `inHtml` over a following fence).
      const startsHtmlBlock =
        !indented && /^\s*<\/?(?:details|summary)>/.test(line);
      const depthBefore = summarySeen.length;
      const savedSummarySeen = [...summarySeen];
      const savedHasZh = hasZhSummary;
      // Match reference-style link definitions on the RAW line even with no
      // manifest so `[ref]: https://e.com "</details>"` stays stateless.
      let isRefDef = false;
      let rendered;
      const rawRefMatch =
        !blank && !wasHtml && !startsHtmlBlock && !indented && !spanUnknown
          ? line.match(
              /^( {0,3}\[([^\]\n]+)\]:[ \t]*)(<[^>\n]+>|[^\s]+)([ \t]+.*)?$/,
            )
          : null;
      if (rawRefMatch) {
        isRefDef = true;
        const label = normalizeLabel(rawRefMatch[2]);
        const match =
          hosted.length > 0 && !seenRefLabels.has(label)
            ? matchHostedTarget(hosted, rawRefMatch[3])
            : null;
        if (!seenRefLabels.has(label)) {
          seenRefLabels.add(label);
        }
        if (match) {
          const safePrefix = escAttr(rawRefMatch[1]);
          const safeFrag = match.frag ? escAttr(match.frag) : '';
          const safeTail = rawRefMatch[4] ? escAttr(rawRefMatch[4]) : '';
          rendered = `${safePrefix}${match.img.url}${safeFrag}${safeTail}`;
          refDefs.push({ label, img: match.img });
        } else {
          rendered = escAttr(line);
        }
      } else if (indented) {
        // Every 4-space/tab-indented line (indented code, paragraph
        // continuation, or loose-list continuation) uses stateless escAttr:
        // escapes `<img src=x>`, `<details>`, `</details>`, `<summary>`, `<!--`,
        // and `@` without mutating fold depth or hasZhSummary.
        rendered = escAttr(line);
      } else if (inHtml || startsHtmlBlock || spanUnknown) {
        rendered = renderProseText(line);
        if (spanUnknown && !inHtml && !startsHtmlBlock && hosted.length > 0) {
          collectRefImgLabels(line, usedImgLabels);
        }
      } else {
        // Soft-line-break image labels (`![sh\not](evidence/a.png)`): join
        // bounded plain continuation lines when an unclosed `![` opener closes
        // onto a hosted target on a following continuation line.
        let consumedEnd = li;
        let sourceChunk = line;
        if (hosted.length > 0 && hasUnclosedImageOpener(line)) {
          const maxLook = Math.min(lines.length - 1, li + 5);
          for (let look = li + 1; look <= maxLook; look += 1) {
            if (!isPlainContinuation(lines[look])) break;
            const candidate = lines.slice(li, look + 1).join('\n');
            const probePlaced = [];
            const prevLinePlaced = linePlaced;
            const prevLineLabels = lineImgLabels;
            const prevSummarySeen = [...summarySeen];
            const prevHasZh = hasZhSummary;
            const prevUnmatched = unmatched;
            unmatched = false;
            linePlaced = probePlaced;
            lineImgLabels = [];
            proseLine(candidate, true);
            const matchedHosted = !unmatched && probePlaced.length > 0;
            linePlaced = prevLinePlaced;
            lineImgLabels = prevLineLabels;
            summarySeen = prevSummarySeen;
            hasZhSummary = prevHasZh;
            unmatched = prevUnmatched;
            if (matchedHosted) {
              consumedEnd = look;
              sourceChunk = candidate;
              break;
            }
          }
        }
        unmatched = false;
        linePlaced = [];
        lineImgLabels = [];
        rendered = proseLine(sourceChunk, true);
        if (unmatched) {
          spanUnknown = true;
          summarySeen = savedSummarySeen;
          hasZhSummary = savedHasZh;
          // Discard linePlaced (line is re-rendered unrewritten), but preserve
          // reference-style image uses so rewritten definitions stay marked.
          if (hosted.length > 0) {
            collectRefImgLabels(line, usedImgLabels);
          }
          rendered = renderProseText(line);
        } else {
          li = consumedEnd;
          for (const n of linePlaced) placed.add(n);
          for (const l of lineImgLabels) usedImgLabels.add(l);
        }
      }
      if (
        startsHtmlBlock ||
        (!indented && /^\s*<\/?(?:details|summary)>/.test(rendered))
      ) {
        inHtml = true;
      }
      const isHeadingOrHr =
        /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) ||
        /^ {0,3}(?:-[ \t]*){3,}$/.test(line);
      const isBlockStart =
        isHeadingOrHr || startsHtmlBlock || summarySeen.length > depthBefore;
      pass1.push({
        text: rendered,
        isBlank: blank,
        isBlockStart,
        eligible:
          !blank &&
          !isRefDef &&
          !wasHtml &&
          !inHtml &&
          !startsHtmlBlock &&
          !indented &&
          !spanUnknown &&
          depthBefore === 0 &&
          summarySeen.length === 0,
      });
    } else {
      // Inside a fenced code block (top-level or container-prefixed): require
      // the enclosing blockquote prefix and indentation to hold until closing,
      // failing closed if the container exits before the fence closes.
      let inner = line;
      if (fenceBq > 0) {
        for (let b = 0; b < fenceBq; b += 1) {
          const bqm = inner.match(/^ {0,3}>[ \t]?/);
          if (!bqm) return { ok: false, reason: 'open-fence' };
          inner = inner.slice(bqm[0].length);
        }
      }
      const leadSpaces = inner.match(/^ */)[0].length;
      if (/\S/.test(inner) && leadSpaces < fi) {
        return { ok: false, reason: 'open-fence' };
      }
      const afterFi = inner.slice(Math.min(fi, leadSpaces));
      const cm = afterFi.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (cm && cm[1][0] === fc && cm[1].length >= fl) {
        inFence = false;
        fenceBq = 0;
      }
      pass1.push({
        text: escCode(line),
        isBlank: false,
        isBlockStart: false,
        eligible: false,
      });
    }
  }
  if (inFence) return { ok: false, reason: 'open-fence' };

  for (const rd of refDefs) {
    if (usedImgLabels.has(rd.label)) placed.add(rd.img.name);
  }

  // Pass 2: insert unplaced hosted images right after the first eligible prose
  // paragraph/table (outside folds, HTML blocks, fences, indented code, and
  // spanUnknown paragraphs) that references them.
  const out = [];
  const pending = [];
  for (const item of pass1) {
    if (item.isBlank) {
      if (pending.length > 0) {
        flushPending(out, pending, true);
        continue;
      }
      out.push(item.text);
      continue;
    }
    if (pending.length > 0 && item.isBlockStart) {
      flushPending(out, pending, true);
    }
    out.push(item.text);
    if (item.eligible && hosted.length > 0) {
      const refText = item.text
        .replace(/(^|[^\\])(?:\\\\)*\\!\[[^\]\n]*\]\([^)\n]*\)/g, '$1')
        .replace(/(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|\/\/)[^\s)\]`"'<>]+/g, '');
      for (const img of hosted) {
        if (placed.has(img.name)) continue;
        if (
          img.relRefRe.test(refText) ||
          (img.bareRefRe && img.bareRefRe.test(refText))
        ) {
          placed.add(img.name);
          pending.push(img);
        }
      }
    }
  }
  flushPending(out, pending, false);

  let result = out.join('\n');
  const openDepth = summarySeen.length;
  if (openDepth > 0) {
    if (result && !result.endsWith('\n')) result += '\n';
    result += '</details>\n'.repeat(openDepth);
  } else if (result && !result.endsWith('\n')) {
    result += '\n';
  }
  return { ok: true, output: result, placed: [...placed], hasZhSummary };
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
  if (!res.ok) process.exit(3);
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

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
