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

// Pure stateless escaper for prose (allowlists bare <details>/<summary> tags).
function escProse(s) {
  // Allowlisted tags are stashed behind a \u0001 sentinel (stripped from
  // input) BEFORE the < pass and restored from it, so a literal &lt;details>
  // the author typed stays escaped text instead of being promoted back to a
  // live tag by the un-escape step.
  return (
    s
      .replace(/<(\/?)(details|summary)>/g, '\u0001$1$2>')
      .replace(/</g, '&lt;')
      // eslint-disable-next-line no-control-regex
      .replace(/\u0001(\/?)(details|summary)>/g, '<$1$2>')
      .replace(/&lt;!--/g, '&lt;!\\-\\-')
      .replace(/@/g, '@&#8203;')
  );
}

// Pure stateless escaper for attribute/caption text (no HTML tag allowlist so
// image alt/title and ref-definition text can never move fold depth or forge
// a live <summary>中文摘要</summary>).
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

  // Parse CommonMark inline image constructs on the RAW prose buffer BEFORE
  // escProse runs, so `@` in filenames (e.g. `shot@2x.png`), `<angle>`
  // destinations, entities (`&amp;`), fragments (`#frag`), and soft-line-break
  // labels are never mangled by the prose neutralizer, while every non-URL
  // text run is still escaped (and attribute/caption runs stay stateless).
  const sanitizeAndRewriteProse = (rawBuf, allowImgRewrite) => {
    if (!allowImgRewrite || hosted.length === 0) {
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
      const hit = rawBuf.indexOf('![', idx);
      if (hit === -1) break;
      if (isEscapedAt(rawBuf, hit)) {
        idx = hit + 2;
        continue;
      }
      const cb = pairs.get(hit + 1);
      if (cb === undefined) {
        idx = hit + 2;
        continue;
      }
      const altRaw = rawBuf.slice(hit + 2, cb);
      if (rawBuf[cb + 1] === '(') {
        const parsed = parseLinkTarget(rawBuf, cb + 1);
        const match = parsed ? matchHostedTarget(hosted, parsed.dest) : null;
        if (match) {
          if (hit > plainStart) {
            res += renderProseText(rawBuf.slice(plainStart, hit));
          }
          const safeAlt = escAttr(altRaw);
          const safeFrag = match.frag ? escAttr(match.frag) : '';
          const safeTitle = parsed.titlePart ? escAttr(parsed.titlePart) : '';
          res += `![${safeAlt}](${match.img.url}${safeFrag}${safeTitle})`;
          if (!linePlaced.includes(match.img.name)) {
            linePlaced.push(match.img.name);
          }
          idx = parsed.closeIdx + 1;
          plainStart = idx;
          continue;
        }
      } else if (rawBuf[cb + 1] === '[') {
        const rb = pairs.get(cb + 1);
        if (rb !== undefined) {
          const lbl = normalizeLabel(rawBuf.slice(cb + 2, rb) || altRaw);
          if (lbl) lineImgLabels.push(lbl);
        }
      } else if (altRaw.trim()) {
        lineImgLabels.push(normalizeLabel(altRaw));
      }
      idx = hit + 2;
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
    if (/^ {0,3}(`{3,}|~{3,})/.test(s)) return false;
    if (/^\s*<\/?(details|summary)\b/.test(s)) return false;
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(s)) return false;
    if (/^ {0,3}(?:-[ \t]*){3,}$/.test(s)) return false;
    if (/^ {0,3}\[[^\]\n]+\]:[ \t]*\S/.test(s)) return false;
    return true;
  };

  // Pass 1: sanitize every line and rewrite explicit relative image embeds
  // (inline, soft-line-break, and reference-style, including inside <details>
  // folds once a blank line ends the HTML block) before prose-mention
  // auto-inlining runs. Indented code lines stay escaped without mutating
  // fold depth, and HTML-block opener lines do not rewrite images.
  const lines = text.split('\n');
  const pass1 = [];
  let inFence = false;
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
      const m =
        inHtml || indented ? null : line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        inFence = true;
        fc = m[1][0];
        fl = m[1].length;
        fi = line.match(/^ */)[0].length;
        pass1.push({
          text: escCode(line),
          isBlank: false,
          isBlockStart: true,
          eligible: false,
        });
        continue;
      }
      const wasHtml = inHtml;
      const startsHtmlBlock =
        !indented && /^\s*<\/?(details|summary)\b/.test(line);
      const depthBefore = summarySeen.length;
      const savedSummarySeen = [...summarySeen];
      const savedHasZh = hasZhSummary;
      // Match reference-style link definitions on the RAW line before escProse
      // can alter `@`, `<...>`, or entities in the destination.
      let isRefDef = false;
      let rendered;
      const rawRefMatch =
        !blank &&
        hosted.length > 0 &&
        !wasHtml &&
        !startsHtmlBlock &&
        !indented &&
        !spanUnknown
          ? line.match(
              /^( {0,3}\[([^\]\n]+)\]:[ \t]*)(<[^>\n]+>|[^\s]+)([ \t]+.*)?$/,
            )
          : null;
      if (rawRefMatch) {
        isRefDef = true;
        const label = normalizeLabel(rawRefMatch[2]);
        const match = !seenRefLabels.has(label)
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
        // 4-space/tab indented code: escape HTML/mentions/comments without
        // mutating fold depth or hasZhSummary (prevents a quoted `</details>`
        // from dropping the real closer and swallowing the footer).
        rendered = escProse(line);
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
        (!indented && /^\s*<\/?(details|summary)\b/.test(rendered))
      ) {
        inHtml = true;
      }
      const isBlockStart =
        /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) ||
        /^ {0,3}(?:-[ \t]*){3,}$/.test(line) ||
        startsHtmlBlock ||
        summarySeen.length > depthBefore;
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
      if (/\S/.test(line) && line.match(/^ */)[0].length < fi) {
        return { ok: false, reason: 'open-fence' };
      }
      const cm = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (cm && cm[1][0] === fc && cm[1].length >= fl) inFence = false;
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
