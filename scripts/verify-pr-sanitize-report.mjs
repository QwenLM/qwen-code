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
    // Prose runs defuse `@` to `@&#8203;`; inline code spans keep it raw. Match
    // either spelling when Pass 2 looks for a filename mention.
    const toProsePattern = (raw) =>
      escapeRegex(raw).replaceAll('@', '@(?:&#8203;)?');
    hosted.push({
      name,
      origBase,
      alt: name.replace(/\.png$/i, ''),
      url,
      rel,
      allowBare,
      relRefRe: new RegExp(
        `(?<![A-Za-z0-9._/-])(?:\\.\\/)?${toProsePattern(rel)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
      ),
      bareRefRe: allowBare
        ? new RegExp(
            `(?<![A-Za-z0-9._/-])${toProsePattern(origBase)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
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

// A container prefix containing a TAB cannot be measured in columns by this
// line model (a tab advances to the next 4-column stop), so the caller fails
// closed rather than guessing an indent the renderer disagrees with.
function parseFenceOpen(line) {
  const top = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
  if (top && !(top[2][0] === '`' && top[3].includes('`'))) {
    return {
      bq: 0,
      container: false,
      fi: top[1].length,
      fc: top[2][0],
      fl: top[2].length,
    };
  }
  let rest = line;
  let bq = 0;
  let listIndent = 0;
  let sawContainer = false;
  let prefixHasTab = false;
  for (;;) {
    const bqm = rest.match(/^ {0,3}>[ \t]?/);
    if (bqm) {
      if (bqm[0].includes('\t')) prefixHasTab = true;
      bq += 1;
      sawContainer = true;
      rest = rest.slice(bqm[0].length);
      continue;
    }
    const lm = rest.match(/^ {0,3}(?:[-+*]|[0-9]{1,9}[.)])[ \t]+/);
    if (lm) {
      if (lm[0].includes('\t')) prefixHasTab = true;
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
  // Only a line that actually OPENS a fence is subject to the tab guard: an
  // ordinary list item or blockquote whose marker is followed by a tab has no
  // fence whose indent could be mismeasured, and must keep rendering.
  if (prefixHasTab) return { tab: true };
  return {
    bq,
    container: true,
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

// End of the inline code span opened by the backtick run at `i`, or -1.
function codeSpanEnd(s, i) {
  let j = i;
  while (j < s.length && s[j] === '`') j += 1;
  const run = j - i;
  let k = j;
  while (k < s.length) {
    if (s[k] === '`') {
      let m = k;
      while (m < s.length && s[m] === '`') m += 1;
      if (m - k === run) return m;
      k = m;
    } else {
      k += 1;
    }
  }
  return -1;
}

function collectRefImgLabels(rawStr, targetSet) {
  // Strip matched inline code spans so a code-span example is not treated as a
  // live reference image; an unmatched backtick tail stays prose.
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
    const end = codeSpanEnd(rawStr, i);
    if (end === -1) {
      let j = i;
      while (j < rawStr.length && rawStr[j] === '`') j += 1;
      prose += rawStr.slice(i, j);
      i = j;
    } else {
      prose += ' ';
      i = end;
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
  let i = 0;
  let prose = '';
  while (i < line.length) {
    if (line[i] !== '`') {
      prose += line[i];
      i += 1;
      continue;
    }
    if (isEscapedAt(line, i)) return false;
    const end = codeSpanEnd(line, i);
    if (end === -1) return false;
    prose += ' ';
    i = end;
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

// Text contexts (prose runs, image alt, opaque continuations). GitHub decodes
// `&#64;` back to `@` before its mention filter runs, so entity spellings are
// normalized to a literal `@` before the zero-width-space rewrite.
function escText(s) {
  return s
    .replace(/</g, '&lt;')
    .replace(/&lt;!--/g, '&lt;!\\-\\-')
    .replace(/&(?:#0*64|#[xX]0*40|commat);/g, '@')
    .replace(/@/g, '@&#8203;');
}

// Destination / title / HTML-attribute contexts. CommonMark decodes character
// references inside a destination, so injecting a zero-width space here would
// corrupt the authored URL (npm scopes, `mailto:`, `git@host`). No `@` rewrite.
function escUrl(s) {
  return s.replace(/</g, '&lt;').replace(/&lt;!--/g, '&lt;!\\-\\-');
}

function escCode(s) {
  return s.replace(/<!--/g, '&lt;!\\-\\-');
}

// A link's `(destination "title")` tail keeps its authored `@`; a reference
// label tail (`[guide]`, `[]`) is rendered text and must go through the `@`
// choke point like prose.
function tailOut(nextChar, tail) {
  return nextChar === '(' ? escUrl(tail) : escText(tail);
}

// CommonMark accepts a reference-definition title on the following line only
// when the opening delimiter also closes on that line and nothing but
// whitespace follows it.
function isRefDefTitleLine(line) {
  const m = line.match(/^[ \t]*(["'(])/);
  if (!m) return false;
  const open = m[1];
  const close = open === '(' ? ')' : open;
  const start = m[0].length;
  let i = start;
  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (line[i] === close) return /^\s*$/.test(line.slice(i + 1));
    i += 1;
  }
  return false;
}

// A leading whitespace run this line model cannot measure in columns (a tab
// anywhere other than a lone leading tab) makes the indent decision unreliable.
function leadingRunUnmeasurable(line) {
  const lead = (line.match(/^[ \t]*/) || [''])[0];
  return lead.includes('\t') && lead !== '\t';
}

const BARE_FOLD_TAG_RE = /<(\/?)(details|summary)>/y;
const ZH_SUMMARY_RE = /<summary>[^<\n]*中文摘要[^<\n]*<\/summary>/y;
const ANY_SUMMARY_RE = /<summary>[^<\n]*<\/summary>/y;

/**
 * Sanitize an untrusted verification report for publication.
 *
 * Fold structure is NOT inferred from raw text. The line tokenizer carves out
 * every region CommonMark keeps inert — inline code spans, bracket constructs
 * (link/image/reference, valid or not), non-allowlisted HTML tags and comments,
 * indented lines, fenced blocks, and multi-line continuations of those — and
 * only a `<details>`/`<summary>` token sitting in a plain-text run outside all
 * of them is emitted live and counted. Everything else is escaped without
 * touching fold depth, so no inert spelling can drop the report's real closer.
 */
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
  // One entry per open fold. `zh` marks a fold whose FIRST summary carried the
  // 中文摘要 label; `body` counts non-whitespace text emitted inside it, so an
  // empty summary cannot pass itself off as the CI Chinese verdict.
  let folds = [];
  let hasZhSummary = false;
  let inHtml = false;
  let spanUnknown = false;
  let bracketOpen = false;
  let commentOpen = false;
  let refDefTitlePending = false;

  const closeFold = () => {
    const f = folds.pop();
    if (f && f.zh && f.body > 0) hasZhSummary = true;
    return '</details>';
  };

  const noteBody = (s) => {
    const n = s.replace(/\s+/g, '').length;
    if (n > 0) for (const f of folds) f.body += n;
  };

  // Rewrite hosted images nested inside a link label. Everything that is not a
  // hosted image stays escaped text, so a fold tag quoted in a label can never
  // reach the fold accounting through this path.
  const rewriteInnerImages = (raw) => {
    const pairs = indexBracketPairs(raw);
    let out = '';
    let plainStart = 0;
    let i = 0;
    while (i < raw.length) {
      // A code span in the label is a syntax EXAMPLE, not a rendered image:
      // keep it verbatim and do not register its path as placed, or the
      // publisher would skip the gallery and the capture would vanish.
      if (raw[i] === '`' && !isEscapedAt(raw, i)) {
        const end = codeSpanEnd(raw, i);
        if (end !== -1) {
          out += escText(raw.slice(plainStart, i));
          out += escCode(raw.slice(i, end));
          i = end;
          plainStart = i;
          continue;
        }
      }
      if (raw[i] === '\\' && i + 1 < raw.length) {
        i += 2;
        continue;
      }
      if (raw[i] === '!' && raw[i + 1] === '[' && !isEscapedAt(raw, i)) {
        const cb = pairs.get(i + 1);
        if (cb !== undefined && raw[cb + 1] === '(') {
          const parsed = parseLinkTarget(raw, cb + 1);
          const match = parsed ? matchHostedTarget(hosted, parsed.dest) : null;
          if (match) {
            out += escText(raw.slice(plainStart, i));
            out += `![${escText(raw.slice(i + 2, cb))}](${match.img.url}${escUrl(match.frag || '')}${escUrl(parsed.titlePart || '')})`;
            if (!linePlaced.includes(match.img.name)) {
              linePlaced.push(match.img.name);
            }
            i = parsed.closeIdx + 1;
            plainStart = i;
            continue;
          }
        }
      }
      i += 1;
    }
    out += escText(raw.slice(plainStart));
    return out;
  };

  const renderLine = (raw, rewriteImages, htmlBlock = false) => {
    // Inside a <details> HTML block, backticks and brackets are literal text
    // per CommonMark/GitHub — not code spans or link constructs.
    const pairs = htmlBlock ? new Map() : indexBracketPairs(raw);
    let out = '';
    let plain = '';
    let i = 0;
    const flushPlain = () => {
      if (!plain) return;
      noteBody(plain);
      out += escText(plain);
      plain = '';
    };
    while (i < raw.length) {
      const ch = raw[i];
      if (ch === '\\' && i + 1 < raw.length) {
        plain += raw.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '`' && !htmlBlock) {
        const end = codeSpanEnd(raw, i);
        flushPlain();
        if (end === -1) {
          // Unmatched run: the span may close on a later line, so the rest of
          // this line stays opaque (and defused) until a blank line ends it.
          out += escText(raw.slice(i));
          spanUnknown = true;
          return out;
        }
        out += escCode(raw.slice(i, end));
        i = end;
        continue;
      }
      if (ch === '[' && !htmlBlock) {
        const isImg = i > 0 && raw[i - 1] === '!' && !isEscapedAt(raw, i - 1);
        const cb = pairs.get(i);
        if (cb === undefined) {
          if (isImg) plain = plain.slice(0, -1);
          flushPlain();
          if (isImg) out += '!';
          out += escText(raw.slice(i));
          bracketOpen = true;
          return out;
        }
        // Consume the whole construct — bracket group plus its destination or
        // reference group — whether or not it parses as a valid link/image.
        let end = cb + 1;
        let parsed = null;
        if (raw[cb + 1] === '(') {
          parsed = parseLinkTarget(raw, cb + 1);
          if (parsed) {
            end = parsed.closeIdx + 1;
          } else {
            let depth = 0;
            let k = cb + 1;
            while (k < raw.length) {
              if (raw[k] === '\\' && k + 1 < raw.length) {
                k += 2;
                continue;
              }
              if (raw[k] === '(') depth += 1;
              else if (raw[k] === ')') {
                depth -= 1;
                if (depth === 0) {
                  k += 1;
                  break;
                }
              }
              k += 1;
            }
            if (depth !== 0) {
              if (isImg) plain = plain.slice(0, -1);
              flushPlain();
              if (isImg) out += '!';
              out += escText(raw.slice(i));
              bracketOpen = true;
              return out;
            }
            end = k;
          }
        } else if (raw[cb + 1] === '[') {
          const rb = pairs.get(cb + 1);
          if (rb === undefined) {
            if (isImg) plain = plain.slice(0, -1);
            flushPlain();
            if (isImg) out += '!';
            out += escText(raw.slice(i));
            bracketOpen = true;
            return out;
          }
          end = rb + 1;
        }
        const altRaw = raw.slice(i + 1, cb);
        const tailRaw = raw.slice(cb + 1, end);
        const match =
          rewriteImages && isImg && hosted.length > 0 && parsed
            ? matchHostedTarget(hosted, parsed.dest)
            : null;
        if (isImg) plain = plain.slice(0, -1);
        flushPlain();
        if (isImg) out += '!';
        noteBody(altRaw);
        if (match) {
          out += `[${escText(altRaw)}](${match.img.url}${escUrl(match.frag || '')}${escUrl(parsed.titlePart || '')})`;
          if (!linePlaced.includes(match.img.name)) {
            linePlaced.push(match.img.name);
          }
        } else if (!isImg && rewriteImages && hosted.length > 0) {
          // A capture nested in a link label. The outer link may be inline
          // (`(https://…)`), full/collapsed reference (`[guide]` / `[]`),
          // shortcut (`[label]` with a definition elsewhere), or not a link at
          // all — in every one of those the INNER image still renders, so
          // rewrite it in place and keep the outer spelling. Registering it as
          // placed stops Pass 2 from appending a detached duplicate.
          out += `[${rewriteInnerImages(altRaw)}]${tailOut(raw[cb + 1], tailRaw)}`;
        } else {
          out += `[${escText(altRaw)}]${tailOut(raw[cb + 1], tailRaw)}`;
          if (rewriteImages && isImg && hosted.length > 0) {
            if (raw[cb + 1] === '[') {
              const lbl = normalizeLabel(raw.slice(cb + 2, end - 1) || altRaw);
              if (lbl) lineImgLabels.push(lbl);
            } else if (!parsed && altRaw.trim()) {
              lineImgLabels.push(normalizeLabel(altRaw));
            }
          }
        }
        i = end;
        continue;
      }
      if (ch === '<') {
        BARE_FOLD_TAG_RE.lastIndex = i;
        const bare = BARE_FOLD_TAG_RE.exec(raw);
        if (bare) {
          flushPlain();
          if (bare[2] === 'details') {
            if (bare[1]) {
              out += folds.length > 0 ? closeFold() : '';
            } else {
              folds.push({ seen: false, zh: false, body: 0 });
              out += '<details>';
            }
          } else {
            // `<summary>` / `</summary>` never open or close a fold; only a
            // complete summary element sets the fold's first-summary flag.
            let tok = bare[0];
            if (!bare[1]) {
              ZH_SUMMARY_RE.lastIndex = i;
              const zh = ZH_SUMMARY_RE.exec(raw);
              ANY_SUMMARY_RE.lastIndex = i;
              const any = zh ? null : ANY_SUMMARY_RE.exec(raw);
              if (zh || any) {
                tok = zh ? zh[0] : any[0];
                if (folds.length > 0 && !folds[folds.length - 1].seen) {
                  folds[folds.length - 1].seen = true;
                  if (zh) folds[folds.length - 1].zh = true;
                }
              } else if (folds.length > 0) {
                folds[folds.length - 1].seen = true;
              }
            }
            // The summary's inner text is rendered, so it goes through the
            // same `@` choke point as prose; only the tags stay raw.
            const inner = tok.slice('<summary>'.length, -'</summary>'.length);
            out += tok.startsWith('<summary>')
              ? `<summary>${escText(inner)}</summary>`
              : tok;
            i += tok.length;
            continue;
          }
          i += bare[0].length;
          continue;
        }
        flushPlain();
        if (raw.startsWith('<!--', i)) {
          const close = raw.indexOf('-->', i + 4);
          if (close === -1) {
            out += escText(raw.slice(i));
            commentOpen = true;
            return out;
          }
          out += escText(raw.slice(i, close + 3));
          i = close + 3;
          continue;
        }
        // Any other HTML tag: consume through its `>` honoring quoted
        // attribute values, so a fold tag quoted in an attribute stays inert.
        let k = i + 1;
        let quote = '';
        while (k < raw.length) {
          const c = raw[k];
          if (quote) {
            if (c === quote) quote = '';
          } else if (c === '"' || c === "'") {
            quote = c;
          } else if (c === '>') {
            break;
          }
          k += 1;
        }
        const end = k < raw.length ? k + 1 : raw.length;
        out += escText(raw.slice(i, end));
        i = end;
        continue;
      }
      plain += ch;
      i += 1;
    }
    flushPlain();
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

  const lines = text.split('\n');
  const pass1 = [];
  let inFence = false;
  let fenceBq = 0;
  let fenceContainer = false;
  let fc = '';
  let fl = 0;
  let fi = 0;
  // Content column of the innermost open list item, or 0. A fence indented to
  // that column belongs to the list item even when its own line carries no
  // container prefix, so it has a boundary its content can fall out of.
  const listStack = [];

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    if (inFence) {
      let inner = line;
      if (fenceBq > 0) {
        for (let b = 0; b < fenceBq; b += 1) {
          const bqm = inner.match(/^ {0,3}>[ \t]?/);
          if (!bqm) return { ok: false, reason: 'open-fence' };
          inner = inner.slice(bqm[0].length);
        }
      }
      const lead = inner.match(/^[ \t]*/)[0];
      if (fenceContainer && lead.includes('\t') && /\S/.test(inner)) {
        return { ok: false, reason: 'open-fence' };
      }
      const leadSpaces = lead.length;
      // Only a container fence has a boundary content can fall out of; a
      // top-level fence just strips up to `fi` spaces (CommonMark).
      if (fenceContainer && /\S/.test(inner) && leadSpaces < fi) {
        return { ok: false, reason: 'open-fence' };
      }
      // A closing fence may be indented at most three columns FROM ITS
      // CONTAINER's start. Inside a container that start is `fi`, so stripping
      // `fi` first is right; at top level the container start is column 0, so
      // the allowance is three columns absolute — stripping `fi` there would
      // grant `fi + 3` and close a fence the renderer keeps open.
      const closerSource = fenceContainer
        ? inner.slice(Math.min(fi, leadSpaces))
        : inner;
      const cm =
        fenceContainer || leadSpaces <= 3
          ? closerSource.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
          : null;
      if (cm && cm[1][0] === fc && cm[1].length >= fl) {
        inFence = false;
        fenceBq = 0;
        fenceContainer = false;
      }
      pass1.push({
        text: escCode(line),
        isBlank: false,
        isBlockStart: false,
        eligible: false,
      });
      continue;
    }

    const blank = /^\s*$/.test(line);
    if (inHtml && blank) inHtml = false;
    if (blank) {
      spanUnknown = false;
      bracketOpen = false;
      commentOpen = false;
      refDefTitlePending = false;
    }
    const indented = /^(?: {4}|\t)/.test(line);
    const lineIndent = (line.match(/^ */) || [''])[0].length;
    const listMarker = blank
      ? null
      : line.match(/^ {0,3}(?:[-+*]|[0-9]{1,9}[.)])[ \t]+/);
    // A stack, not a single slot: a nested marker must not erase the outer
    // item's content column, or a fence opened inside the outer item loses its
    // container and the dedent bail never fires.
    if (listMarker) {
      const contentCol = lineIndent + listMarker[0].length;
      while (
        listStack.length > 0 &&
        listStack[listStack.length - 1] > contentCol
      ) {
        listStack.pop();
      }
      listStack.push(contentCol);
    } else if (!blank) {
      while (
        listStack.length > 0 &&
        lineIndent < listStack[listStack.length - 1]
      ) {
        listStack.pop();
      }
    }
    const inListContext = !listMarker && listStack.length > 0;
    // A fold tag on a line whose indent cannot be measured in columns is not
    // something this model may adjudicate — fail closed to the escaped report.
    if (
      !blank &&
      leadingRunUnmeasurable(line) &&
      /<\/?(?:details|summary)>/.test(line)
    ) {
      return { ok: false, reason: 'open-fence' };
    }
    // Inside a <details> HTML block a fence opener is literal text, not a fence.
    const fenceOpen = inHtml || indented ? null : parseFenceOpen(line);
    if (fenceOpen && fenceOpen.tab) return { ok: false, reason: 'open-fence' };
    if (fenceOpen) {
      inFence = true;
      fenceBq = fenceOpen.bq;
      fenceContainer = fenceOpen.container || inListContext;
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
    const startsHtmlBlock =
      !indented && /^\s*<\/?(?:details|summary)>/.test(line);
    const depthBefore = folds.length;
    let isRefDef = false;
    let rendered;

    if (!blank && commentOpen) {
      const close = line.indexOf('-->');
      if (close === -1) {
        rendered = escUrl(line);
      } else {
        commentOpen = false;
        rendered =
          escUrl(line.slice(0, close + 3)) +
          renderLine(
            line.slice(close + 3),
            !inHtml && !startsHtmlBlock,
            inHtml || startsHtmlBlock,
          );
      }
    } else if (!blank && (spanUnknown || bracketOpen)) {
      // A code span / bracket construct opened earlier has not closed: keep the
      // continuation inert until a blank line ends it. Do NOT register reference
      // labels here — the renderer may still be inside the code span, and a
      // placed-but-unrendered capture would be skipped by the gallery too.
      rendered = escText(line);
    } else if (!blank && refDefTitlePending && isRefDefTitleLine(line)) {
      // Continuation title of a multi-line reference definition. CommonMark
      // accepts it only when the delimiter closes and nothing but whitespace
      // follows; an ordinary paragraph that merely starts with `(`/`'`/`"`
      // stays prose (and keeps its `@` defusal and capture rewriting).
      rendered = escText(line);
      refDefTitlePending = false;
    } else if (indented) {
      rendered = escText(line);
    } else {
      const rawRefMatch =
        !blank && !wasHtml && !startsHtmlBlock && !spanUnknown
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
        if (!seenRefLabels.has(label)) seenRefLabels.add(label);
        if (match) {
          rendered = `${escUrl(rawRefMatch[1])}${match.img.url}${escUrl(match.frag || '')}${escUrl(rawRefMatch[4] || '')}`;
          refDefs.push({ label, img: match.img });
        } else {
          rendered = escUrl(line);
        }
        // A definition without a same-line title may take one on the next line.
        refDefTitlePending = !rawRefMatch[4];
      } else {
        const rewriteImages = !wasHtml && !startsHtmlBlock;
        let consumedEnd = li;
        let sourceChunk = line;
        if (
          rewriteImages &&
          hosted.length > 0 &&
          hasUnclosedImageOpener(line)
        ) {
          const maxLook = Math.min(lines.length - 1, li + 5);
          for (let look = li + 1; look <= maxLook; look += 1) {
            if (!isPlainContinuation(lines[look])) break;
            const candidate = lines.slice(li, look + 1).join('\n');
            const savedFolds = folds;
            const savedZh = hasZhSummary;
            const savedSpan = spanUnknown;
            const savedBracket = bracketOpen;
            const savedComment = commentOpen;
            const savedPlaced = linePlaced;
            const savedLabels = lineImgLabels;
            folds = folds.map((f) => ({ ...f }));
            linePlaced = [];
            lineImgLabels = [];
            renderLine(candidate, true);
            const hit = !spanUnknown && linePlaced.length > 0;
            folds = savedFolds;
            hasZhSummary = savedZh;
            spanUnknown = savedSpan;
            bracketOpen = savedBracket;
            commentOpen = savedComment;
            linePlaced = savedPlaced;
            lineImgLabels = savedLabels;
            if (hit) {
              consumedEnd = look;
              sourceChunk = candidate;
              break;
            }
          }
        }
        linePlaced = [];
        lineImgLabels = [];
        rendered = renderLine(
          sourceChunk,
          rewriteImages,
          wasHtml || startsHtmlBlock,
        );
        li = consumedEnd;
        for (const n of linePlaced) placed.add(n);
        for (const l of lineImgLabels) usedImgLabels.add(l);
        if (spanUnknown && hosted.length > 0) {
          collectRefImgLabels(line, usedImgLabels);
        }
      }
    }

    // Enter the HTML-block state from the EMITTED line, never the raw one: a
    // line diverted through escText (open code span, carried bracket/comment
    // state, indented) is literal text, and arming `inHtml` from its raw
    // spelling would suppress fence detection on the following lines while the
    // renderer still opens a fence there.
    if (!indented && /^\s*<\/?(?:details|summary)>/.test(rendered)) {
      inHtml = true;
    }
    const isHeadingOrHr =
      /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) ||
      /^ {0,3}(?:-[ \t]*){3,}$/.test(line);
    pass1.push({
      text: rendered,
      isBlank: blank,
      isBlockStart:
        isHeadingOrHr || startsHtmlBlock || folds.length > depthBefore,
      eligible:
        !blank &&
        !isRefDef &&
        !wasHtml &&
        !inHtml &&
        !startsHtmlBlock &&
        !indented &&
        !spanUnknown &&
        !bracketOpen &&
        !commentOpen &&
        depthBefore === 0 &&
        folds.length === 0,
    });
  }
  if (inFence) return { ok: false, reason: 'open-fence' };

  for (const rd of refDefs) {
    if (usedImgLabels.has(rd.label)) placed.add(rd.img.name);
  }

  // Pass 2: insert unplaced hosted images right after the first eligible prose
  // paragraph/table that mentions them.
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
  if (folds.length > 0) {
    if (result && !result.endsWith('\n')) result += '\n';
    while (folds.length > 0) result += `${closeFold()}\n`;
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
