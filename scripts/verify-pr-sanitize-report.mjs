/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
    const escName = escapeRegex(name);
    const escRel = escapeRegex(rel);
    const allowBare = !ambiguous && rel === `evidence/${name}`;
    hosted.push({
      name,
      alt: name.replace(/\.png$/i, ''),
      url,
      rel,
      allowBare,
      relRefRe: new RegExp(
        `(?<![A-Za-z0-9._/-])(?:\\.\\/)?${escRel}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
      ),
      bareRefRe: allowBare
        ? new RegExp(
            `(?<![A-Za-z0-9._/-])${escName}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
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
  else if (d.startsWith('&lt;') && d.endsWith('>')) d = d.slice(4, -1).trim();
  if (!d || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(d)) return null;
  d = d.replace(/^(?:\.\/)+/, '');
  if (!d || d.split('/').includes('..')) return null;
  for (const img of hosted) {
    if (d === img.rel) return img;
    if (img.allowBare && d === img.name) return img;
  }
  return null;
}

function parseLinkTarget(s, openIdx) {
  let p = openIdx + 1;
  while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p += 1;
  if (p >= s.length) return null;
  let dest = '';
  if (s[p] === '<' || s.startsWith('&lt;', p)) {
    const start = p;
    p += s[p] === '<' ? 1 : 4;
    while (p < s.length && s[p] !== '>' && s[p] !== '\n') p += 1;
    if (p >= s.length || s[p] !== '>') return null;
    dest = s.slice(start, p + 1);
    p += 1;
  } else {
    const start = p;
    let parens = 0;
    while (p < s.length && s[p] !== '\n') {
      const ch = s[p];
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
      if (s[p] === '\\') p += 2;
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

function escCode(s) {
  return s.replace(/<!--/g, '&lt;!\\-\\-');
}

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
  let depth = 0;
  let inHtml = false;
  let unmatched = false;

  const balance = (s) =>
    s.replace(/<\/?details>/g, (t) => {
      if (t === '<details>') {
        depth += 1;
        return t;
      }
      if (depth > 0) {
        depth -= 1;
        return t;
      }
      return '';
    });

  const rewriteRelImgs = (seg) => {
    let res = '';
    let idx = 0;
    while (idx < seg.length) {
      const hit = seg.indexOf('![', idx);
      if (hit === -1) {
        res += seg.slice(idx);
        break;
      }
      res += seg.slice(idx, hit);
      let cb = hit + 2;
      while (cb < seg.length && seg[cb] !== ']' && seg[cb] !== '\n') {
        if (seg[cb] === '\\') cb += 2;
        else cb += 1;
      }
      if (cb >= seg.length || seg[cb] !== ']') {
        res += seg.slice(hit);
        break;
      }
      const altText = seg.slice(hit + 2, cb);
      if (seg[cb + 1] === '(') {
        const parsed = parseLinkTarget(seg, cb + 1);
        const img = parsed ? matchHostedTarget(hosted, parsed.dest) : null;
        if (img) {
          res += `${seg.slice(hit, cb + 2)}${img.url}${parsed.titlePart})`;
          if (!linePlaced.includes(img.name)) linePlaced.push(img.name);
          idx = parsed.closeIdx + 1;
          continue;
        }
      } else if (seg[cb + 1] === '[') {
        let rb = cb + 2;
        while (rb < seg.length && seg[rb] !== ']' && seg[rb] !== '\n') rb += 1;
        if (rb < seg.length && seg[rb] === ']') {
          const lbl = (seg.slice(cb + 2, rb) || altText).trim().toLowerCase();
          if (lbl) lineImgLabels.push(lbl);
        }
      } else if (altText.trim()) {
        lineImgLabels.push(altText.trim().toLowerCase());
      }
      res += seg.slice(hit, cb + 1);
      idx = cb + 1;
    }
    return res;
  };

  const proseLine = (line, allowImgRewrite) => {
    let out = '';
    let buf = '';
    let i = 0;
    const flush = () => {
      if (!buf) return;
      const depthBeforeSeg = depth;
      let seg = balance(escProse(buf));
      if (
        allowImgRewrite &&
        hosted.length > 0 &&
        depthBeforeSeg === 0 &&
        depth === 0 &&
        !inHtml
      ) {
        seg = rewriteRelImgs(seg);
      }
      out += seg;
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
      let bs = 0;
      let b = i - 1;
      while (b >= 0 && line[b] === '\\') {
        bs += 1;
        b -= 1;
      }
      if (bs % 2 === 1) {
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

  // Pass 1: sanitize every line and rewrite explicit relative image embeds
  // (inline and reference-style) before prose-mention auto-inlining runs, so
  // mention-before-embed never duplicates.
  const lines = text.split('\n');
  const pass1 = [];
  let inFence = false;
  let fc = '';
  let fl = 0;
  let fi = 0;
  let spanUnknown = false;

  for (const line of lines) {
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
      const depthBefore = depth;
      let rendered;
      if (inHtml || spanUnknown) {
        rendered = balance(escProse(line));
      } else {
        unmatched = false;
        linePlaced = [];
        lineImgLabels = [];
        rendered = proseLine(line, !indented);
        if (unmatched) {
          spanUnknown = true;
          depth = depthBefore;
          rendered = balance(escProse(line));
        } else {
          for (const n of linePlaced) placed.add(n);
          for (const l of lineImgLabels) usedImgLabels.add(l);
        }
      }
      if (/^\s*<\/?(details|summary)\b/.test(rendered)) inHtml = true;
      const isBlockStart =
        /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) ||
        /^ {0,3}(?:-[ \t]*){3,}$/.test(line) ||
        /^\s*<\/?(details|summary)\b/.test(line) ||
        depth > depthBefore;
      let isRefDef = false;
      if (
        !blank &&
        hosted.length > 0 &&
        !wasHtml &&
        !inHtml &&
        !indented &&
        depthBefore === 0 &&
        depth === 0
      ) {
        const rm = rendered.match(
          /^( {0,3}\[([^\]\n]+)\]:[ \t]*)(&lt;[^>\n]+>|[^\s]+)([ \t]+.*)?$/,
        );
        if (rm) {
          isRefDef = true;
          const label = rm[2].trim().toLowerCase();
          if (!seenRefLabels.has(label)) {
            seenRefLabels.add(label);
            const img = matchHostedTarget(hosted, rm[3]);
            if (img) {
              refDefs.push({
                idx: pass1.length,
                prefix: rm[1],
                label,
                img,
                tail: rm[4] || '',
              });
            }
          }
        }
      }
      pass1.push({
        text: rendered,
        isBlank: blank,
        isBlockStart,
        eligible:
          !blank &&
          !isRefDef &&
          !wasHtml &&
          !inHtml &&
          !indented &&
          depthBefore === 0 &&
          depth === 0,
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
    pass1[rd.idx].text = `${rd.prefix}${rd.img.url}${rd.tail}`;
    if (usedImgLabels.has(rd.label)) placed.add(rd.img.name);
  }

  // Pass 2: insert unplaced hosted images right after the first eligible prose
  // paragraph/table that references them.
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
      const refText = item.text.replace(
        /(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|\/\/)[^\s)\]`"'<>]+/g,
        '',
      );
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
  if (depth > 0) {
    if (result && !result.endsWith('\n')) result += '\n';
    result += '</details>\n'.repeat(depth);
  } else if (result && !result.endsWith('\n')) {
    result += '\n';
  }
  return { ok: true, output: result, placed: [...placed] };
}

function main() {
  const [, , reportPath, manifestPath = '', placedPath = ''] = process.argv;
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
  process.stdout.write(res.output);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
