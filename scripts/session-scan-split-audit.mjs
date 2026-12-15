/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// Mechanical fidelity gate for the session-scan monolith -> Cargo module split.
// The monolith only exists in git history, so it is taken as a revision.
//
//   node scripts/session-scan-split-audit.mjs --monolith <rev> [--crate-dir <path>]
//   node scripts/session-scan-split-audit.mjs --monolith-dir <baseline src dir>
//
// The four deficit comparators (line-multiset, attribute-stack, fn-body,
// import-name) are one-directional: they only report what the baseline has and
// the crate lacks. The order comparator runs the other way — it reports crate
// lines the baseline lacks, so it never proves an upstream port was preserved.
// Content that exists only in a newer baseline crate is therefore invisible to
// the deficit comparators of a monolith run, so a merge forward needs a second
// run with --monolith-dir pointing at that crate's src to cover that direction.
//
// Exits non-zero when any of the five comparisons reports a difference.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const DEFAULT_MONOLITH_PATH =
  'packages/core/vendor/session-scan/src/qwen-session-scan.rs';
const FOUNDATION = new Set(['platform', 'json', 'sha256']);

const norm = (l) => l.trim().replace(/^pub\(crate\)\s+/, '');

function takeValue(argv, i, flag, { allowLeadingDash = false } = {}) {
  const v = argv[i + 1];
  if (
    v === undefined ||
    v === '' ||
    (allowLeadingDash ? v.startsWith('--') : v.startsWith('-'))
  )
    throw new Error(`${flag} requires a value`);
  return v;
}

function parseArgs(argv, root = repoRoot) {
  const out = {
    crateDir: path.join(root, 'packages/core/vendor/session-scan'),
    monolithPath: DEFAULT_MONOLITH_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--monolith') {
      out.rev = takeValue(argv, i, a);
      i++;
    } else if (a === '--monolith-dir') {
      out.monolithDir = path.resolve(
        takeValue(argv, i, a, { allowLeadingDash: true }),
      );
      i++;
    } else if (a === '--crate-dir') {
      out.crateDir = path.resolve(
        takeValue(argv, i, a, { allowLeadingDash: true }),
      );
      i++;
    } else if (a === '--monolith-path') {
      out.monolithPath = takeValue(argv, i, a, { allowLeadingDash: true });
      i++;
    } else if (a === '--json') {
      out.json = true;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!out.rev && !out.monolithDir)
    throw new Error('--monolith <git-rev> or --monolith-dir <dir> is required');
  if (out.rev && out.monolithDir)
    throw new Error('--monolith and --monolith-dir are mutually exclusive');
  return out;
}

function readSourceFiles(dir, hint = '') {
  const files = [];
  const walk = (d) => {
    for (const e of fs
      .readdirSync(d, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink())
        throw new Error(`symbolic link in source tree is unsupported: ${p}`);
      if (e.name.endsWith('.rs') && !e.isFile() && !e.isDirectory())
        throw new Error(`non-regular source entry is unsupported: ${p}`);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith('.rs'))
        files.push(path.relative(dir, p));
    }
  };
  walk(dir);
  if (files.length === 0)
    throw new Error(`no .rs files found in ${dir}${hint}`);
  return files.sort();
}

const VIS_RE = '(?:pub(?:\\([^)]*\\))?\\s+)?';
const MOD_RE =
  '(?:default\\s+)?(?:const\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:extern(?:\\s+"[^"]*")?\\s+)?';
const IMPL_GENERIC_RE = new RegExp(`^\\s*${MOD_RE}impl\\s+$`);
const IDENTIFIER = '(?:r#)?[\\p{ID_Start}_][\\p{ID_Continue}]*';
const IDENTIFIER_RE = new RegExp(`^${IDENTIFIER}`, 'u');
const IDENTIFIER_CONTINUING_RE = /[\p{ID_Continue}#]/u;
const FN_GENERIC_PREFIX_RE = new RegExp(
  `^\\s*${VIS_RE}${MOD_RE}fn\\s+(${IDENTIFIER})\\s*$`,
  'u',
);
const ITEM_RE = new RegExp(
  `^(\\s*)${VIS_RE}${MOD_RE}(fn|const|static|struct|enum|type|mod|trait|impl|union|macro_rules!)\\s+(${IDENTIFIER})`,
  'u',
);
const FN_RE = new RegExp(
  `^(\\s*)${VIS_RE}${MOD_RE}fn\\s+(${IDENTIFIER})\\s*(<[^>]*>)?\\(`,
  'u',
);
const FN_HEAD_RE = new RegExp(
  `^(\\s*)${VIS_RE}${MOD_RE}fn\\s+(${IDENTIFIER})`,
  'u',
);
const FN_PREFIX_RE = new RegExp(`^\\s*${VIS_RE}${MOD_RE}fn\\b`);
const FN_ALONE_RE = new RegExp(`^\\s*${VIS_RE}${MOD_RE}fn\\s*$`);
const USE_RE = new RegExp(`^\\s*${VIS_RE}use\\s+([^;]+)`);
const MACRO_CALL_RE = new RegExp(
  `^\\s*(${IDENTIFIER}(?:::${IDENTIFIER})*)\\s*!\\s*[[({]`,
  'u',
);
const FIELD_RE = new RegExp(`^\\s*${VIS_RE}(${IDENTIFIER})\\s*:(?!:)`, 'u');
const VARIANT_RE = new RegExp(`^\\s*(${IDENTIFIER})\\s*(?:[,({=]|$)`, 'u');
const TUPLE_FIELD_RE = new RegExp(`^\\s*${VIS_RE}[A-Za-z0-9_:<>, &\\[\\]()]`);

// Blank out comment spans in place so every column index still addresses the
// original line. Rust block comments nest and span lines; a `}` inside one is
// not a delimiter, and an unbalanced one must not pop or pin a container.
// `///` doc lines are kept verbatim because the attribute-stack comparator
// compares them; only non-doc `//` tails are blanked.
function maskComments(lines, documentation = [], literals = []) {
  let depth = 0;
  let documentBlock = null;
  const assertSupportedDocumentationPrefix = (out, i, lineIndex) => {
    const prefix = out.slice(0, i).join('');
    if (!prefix.trim()) return;
    const state = scanCodeLine([...maskedLines, prefix].join('\n'));
    if (state.braces <= 0 && state.parens <= 0 && state.squareBrackets <= 0)
      throw new Error(
        `unsupported inline documentation at line ${lineIndex + 1}`,
      );
  };
  // String state spans lines: resetting it per line let a multi-line string's
  // content line `}` read as the body's closing brace, truncating fnBodies and
  // hiding every later statement-level attribute swap from all comparators.
  let inStr = false;
  let esc = false;
  let rawHashes = -1;
  const maskedLines = [];
  return lines.map((line, lineIndex) => {
    let openColumn = inStr || rawHashes >= 0 ? 0 : -1;
    const literalLine = Array(line.length).fill(' ');
    if (
      depth === 0 &&
      !inStr &&
      rawHashes < 0 &&
      line.trimStart().startsWith('///')
    ) {
      maskedLines.push(line);
      return line;
    }
    const out = line.split('');
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (depth > 0) {
        if (documentBlock && i === 0)
          documentation.push({
            line: lineIndex,
            text: lines[lineIndex],
            kind: documentBlock.kind,
          });
        if (ch === '/' && line[i + 1] === '*') {
          depth++;
          out[i] = ' ';
          out[i + 1] = ' ';
          i++;
        } else if (ch === '*' && line[i + 1] === '/') {
          depth--;
          if (depth === 0) documentBlock = null;
          out[i] = ' ';
          out[i + 1] = ' ';
          i++;
        } else out[i] = ' ';
        continue;
      }
      if (rawHashes >= 0) {
        out[i] = ' ';
        if (ch !== '"') literalLine[i] = ch;
        if (
          ch === '"' &&
          line.slice(i + 1, i + 1 + rawHashes) === '#'.repeat(rawHashes)
        ) {
          if (openColumn !== -1)
            literals.push({
              line: lineIndex,
              text: literalLine.slice(openColumn, i).join(''),
            });
          openColumn = -1;
          for (let k = 0; k <= rawHashes; k++) {
            out[i + k] = ' ';
            literalLine[i + k] = ' ';
          }
          i += rawHashes;
          rawHashes = -1;
        }
        continue;
      }
      if (inStr) {
        out[i] = ' ';
        if (ch !== '"' || esc) literalLine[i] = ch;
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') {
          if (openColumn !== -1)
            literals.push({
              line: lineIndex,
              text: literalLine.slice(openColumn, i).join(''),
            });
          openColumn = -1;
          inStr = false;
        }
        continue;
      }
      if (ch === 'r' && /^(?:b)?r#*"/.test(line.slice(i))) {
        const m = line.slice(i).match(/^(?:b)?r(#*)"/);
        rawHashes = m[1].length;
        openColumn = i + m[0].length;
        // Blank the opening quote too. Leaving it in place re-examined it as
        // the close, which is vacuously true for a hashes-less raw string and
        // inverted string parity for the rest of the file.
        for (let k = 0; k <= rawHashes + 1; k++) out[i + k] = ' ';
        i += rawHashes + 1;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        openColumn = i + 1;
        out[i] = ' ';
        continue;
      }
      if (ch === "'") {
        if (line[i + 1] === '\\' && line[i + 3] === "'") i += 3;
        else if (line[i + 2] === "'") i += 2;
        continue;
      }
      if (ch === '/' && line[i + 1] === '*') {
        const innerDoc = line[i + 2] === '!';
        const outerDoc = line[i + 2] === '*' && line[i + 3] !== '*';
        if (innerDoc || outerDoc) {
          assertSupportedDocumentationPrefix(out, i, lineIndex);
          documentBlock = { kind: innerDoc ? 'inner' : 'outer' };
          documentation.push({
            line: lineIndex,
            text: line.slice(i),
            kind: documentBlock.kind,
          });
        }
        depth++;
        out[i] = ' ';
        out[i + 1] = ' ';
        i++;
        continue;
      }
      if (ch === '/' && line[i + 1] === '/') {
        const innerDoc = line[i + 2] === '!';
        const lineDoc = line[i + 2] === '/' && line[i + 3] !== '/';
        if (innerDoc || lineDoc) {
          assertSupportedDocumentationPrefix(out, i, lineIndex);
          documentation.push({
            line: lineIndex,
            text: line.slice(i),
            kind: innerDoc ? 'inner' : 'outer',
          });
        }
        for (let k = i; k < line.length; k++) out[k] = ' ';
        break;
      }
    }
    // A trailing backslash consumes the newline itself in Rust (a string
    // continuation), so the escape never survives the line end. Carrying it
    // made the next line's closing quote read as escaped and blanked the file.
    esc = false;
    if (openColumn !== -1 && (inStr || rawHashes >= 0))
      literals.push({
        line: lineIndex,
        text: literalLine.slice(openColumn).join(''),
      });
    const maskedLine = out.join('');
    maskedLines.push(maskedLine);
    return maskedLine;
  });
}

// Blank a balanced generic group so `impl<T: AsRef<[u8]>> Foo for T` reaches
// its name; a non-nesting `<[^>]*>` stops at the inner `>` and loses the item.
function maskGenerics(line) {
  const out = line.split('');
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '<') continue;
    const implSpace = IMPL_GENERIC_RE.test(line.slice(0, i));
    if (!IDENTIFIER_CONTINUING_RE.test(line[i - 1] ?? '') && !implSpace)
      continue;
    let depth = 0;
    let end = -1;
    for (let j = i; j < line.length; j++) {
      if (line[j] === '<') depth++;
      else if (line[j] === '>' && line[j - 1] !== '-') {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) continue;
    for (let k = i; k <= end; k++) out[k] = ' ';
    i = end;
  }
  return out.join('');
}

const lexicalMaskCache = new WeakMap();

function lexicalMasks(lines) {
  let cached = lexicalMaskCache.get(lines);
  if (!cached) {
    const documentation = [];
    const literals = [];
    const code = maskComments(lines, documentation, literals);
    let braceDepth = 0;
    let macroDepth = null;
    const macroBodies = new Set();
    code.forEach((line, index) => {
      const before = braceDepth;
      const macroDefinition = /^\s*macro_rules\s*!/.test(
        stripLeadingAttributes(line),
      );
      // Include only lines that start within the macro body, not the
      // declaration following a macro that already ended on the previous line.
      if (macroDefinition || (macroDepth !== null && before >= macroDepth))
        macroBodies.add(index);
      braceDepth += scanCodeLine(line).braces;
      // A nested replacement must not clear the outer macro's body ownership.
      if (macroDefinition && macroDepth === null) macroDepth = before + 1;
      if (macroDepth !== null && braceDepth < macroDepth) macroDepth = null;
    });
    cached = {
      code,
      decl: code.map(maskGenerics),
      documentation,
      literals,
      macroBodies,
    };
    lexicalMaskCache.set(lines, cached);
  }
  return cached;
}

// `base` is the depth already accumulated by a declaration header on earlier
// lines. `top` reports the first delimiter that sits at the header's own top
// level, which is what separates a body opener from a brace/paren group that
// merely appears inside the header (`Assert<{ 4 > 0 }>: True`, `T: Fn(u32)`).
function scanCodeLine(line, base, trackAngles = true) {
  let braces = 0;
  let parens = 0;
  let angleBrackets = 0;
  let squareBrackets = 0;
  const top = {
    brace: null,
    paren: null,
    semi: null,
    comma: null,
    where: null,
    arrow: null,
    groupClose: null,
    close: null,
  };
  const b0 = base?.braces ?? 0;
  const p0 = base?.parens ?? 0;
  const a0 = base?.angleBrackets ?? 0;
  const s0 = base?.squareBrackets ?? 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const atTop =
      b0 + braces === 0 &&
      p0 + parens === 0 &&
      a0 + angleBrackets === 0 &&
      s0 + squareBrackets === 0;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === "'") {
      // Skip Rust char literals ('{', '"', '\'') without touching lifetimes ('a).
      if (line[i + 1] === '\\' && line[i + 3] === "'") i += 3;
      else if (line[i + 2] === "'") i += 2;
    } else if (ch === '/' && line[i + 1] === '/') {
      break;
    } else if (
      ch === '=' &&
      line[i + 1] === '>' &&
      (atTop || top.groupClose !== null)
    ) {
      if (top.arrow === null) top.arrow = i;
      i++;
    } else if (ch === '{') {
      if (atTop && top.brace === null) top.brace = i;
      braces++;
    } else if (ch === '}') {
      if (atTop && top.close === null) top.close = i;
      braces--;
    } else if (ch === '(') {
      if (atTop && top.paren === null) top.paren = i;
      parens++;
    } else if (ch === ')') {
      parens--;
    } else if (ch === '<') {
      // Inside a const-generic block `<` and `>` are comparison operators, not
      // generic delimiters; counting them would leave the header's angle depth
      // negative and hide the real body opener on a later line.
      if (
        trackAngles &&
        b0 + braces === 0 &&
        (trackAngles !== 'fn' ||
          a0 + angleBrackets > 0 ||
          /[A-Za-z_]\s*$/.test(line.slice(0, i)) ||
          FN_GENERIC_PREFIX_RE.test(line.slice(0, i)))
      )
        angleBrackets++;
    } else if (ch === '>' && !['-', '='].includes(line[i - 1])) {
      // Neither arrow's `>` closes a generic group: counting it nets a wrapped
      // `fn() -> HashMap<` tuple field to depth 0, so its continuation lines
      // would be recorded as positional fields.
      if (
        trackAngles &&
        b0 + braces === 0 &&
        (trackAngles !== 'fn' || a0 + angleBrackets > 0)
      )
        angleBrackets--;
    } else if (ch === '[') {
      squareBrackets++;
    } else if (ch === ']') {
      squareBrackets--;
    } else if (ch === ';') {
      if ((atTop || top.groupClose !== null) && top.semi === null) top.semi = i;
    } else if (ch === ',') {
      if (atTop && top.comma === null) top.comma = i;
    } else if (
      ch === 'w' &&
      atTop &&
      top.where === null &&
      line.startsWith('where', i) &&
      // Neither a longer identifier (`somewhere`, `where_`) nor the raw
      // identifier `r#where`, which is a legal declaration name.
      !/[A-Za-z0-9_#]/.test(line[i - 1] ?? '') &&
      !IDENTIFIER_CONTINUING_RE.test(line[i + 5] ?? '')
    ) {
      top.where = i;
      i += 4;
    }
    // A matcher opened earlier can close here, leaving one locally unmatched
    // delimiter. Its following `=>` belongs to the macro, not to an `fn` token.
    if (
      [')', ']', '}'].includes(ch) &&
      b0 + braces + (ch === '}' ? 1 : 0) === 0 &&
      p0 + parens + (ch === ')' ? 1 : 0) === 0 &&
      a0 + angleBrackets === 0 &&
      s0 + squareBrackets + (ch === ']' ? 1 : 0) === 0
    ) {
      if (top.groupClose === null) top.groupClose = i;
    }
  }
  return { braces, parens, angleBrackets, squareBrackets, top };
}

function declarationSpan(lines, code, start, firstCode, firstRaw, mode) {
  const braced = mode !== 'scalar';
  const raw = [];
  let base;
  let open = false;
  let scope;
  for (let i = start; i < lines.length; i++) {
    const line = i === start ? firstCode : code[i];
    const source = i === start ? firstRaw : lines[i];
    const s = scanCodeLine(line, base, mode === 'impl');
    if (s.top.brace !== null) {
      if (!open)
        scope = [...raw, source.slice(0, s.top.brace).trim()].join('\n');
      open = true;
    }
    const endAt = braced && open ? null : s.top.semi;
    raw.push((endAt === null ? source : source.slice(0, endAt + 1)).trim());
    const braces = (base?.braces ?? 0) + s.braces;
    if (braced && open && braces <= 0)
      return { text: raw.join('\n'), end: i, scope };
    if (endAt !== null) return { text: raw.join('\n'), end: i };
    base = {
      braces,
      parens: (base?.parens ?? 0) + s.parens,
      angleBrackets: (base?.angleBrackets ?? 0) + s.angleBrackets,
      squareBrackets: (base?.squareBrackets ?? 0) + s.squareBrackets,
    };
  }
  throw new Error(`declaration at line ${start + 1} has no terminator`);
}

// Only a completed declaration without a body has a signature to bind.
// Macro matcher/replacement tokens and const blocks remain owned by the other
// scanners rather than being reclassified as trait functions.
function fnSignatureText(lines, code, start, firstCode, firstRaw) {
  const { macroBodies } = lexicalMasks(lines);
  if (macroBodies.has(start)) return undefined;
  let base;
  for (let i = start; i < lines.length; i++) {
    const line = i === start ? firstCode : code[i];
    if (line.includes('=>')) return undefined;
    const s = scanCodeLine(line, base, 'fn');
    if (s.top.brace !== null) return undefined;
    if (s.top.semi !== null)
      return declarationSpan(lines, code, start, firstCode, firstRaw, 'scalar')
        .text;
    base = {
      braces: (base?.braces ?? 0) + s.braces,
      parens: (base?.parens ?? 0) + s.parens,
      angleBrackets: (base?.angleBrackets ?? 0) + s.angleBrackets,
      squareBrackets: (base?.squareBrackets ?? 0) + s.squareBrackets,
    };
  }
  return undefined;
}

function tupleFieldText(lines, code, start, firstCode, firstRaw) {
  const raw = [];
  let base;
  for (let i = start; i < lines.length; i++) {
    const source = i === start ? firstRaw : lines[i];
    const s = scanCodeLine(i === start ? firstCode : code[i], base);
    if (s.top.comma !== null) {
      raw.push(source.slice(0, s.top.comma).trim());
      return raw.join(' ');
    }
    const parens = (base?.parens ?? 0) + s.parens;
    if (parens < 0) {
      raw.push(source.slice(0, source.lastIndexOf(')')).trim());
      return raw.join(' ');
    }
    raw.push(source.trim());
    base = {
      braces: (base?.braces ?? 0) + s.braces,
      parens,
      angleBrackets: (base?.angleBrackets ?? 0) + s.angleBrackets,
      squareBrackets: (base?.squareBrackets ?? 0) + s.squareBrackets,
    };
  }
  return raw.join(' ');
}

// Present inline struct variants through the ordinary item parser as separate
// outer-enum, variant-header, and field units. The raw text survives; masked
// code only locates delimiters. Unknown nested payloads stay fail-closed.
const inlineSourceLines = new WeakMap();
const sourceLineAt = (lines, index) =>
  inlineSourceLines.get(lines)?.[index - 1] ?? index;

function expandInlineEnums(lines) {
  const { code, decl } = lexicalMasks(lines);
  const inheritedLines = inlineSourceLines.get(lines);
  let expanded = false;
  const out = [];
  const sourceLines = [];
  for (let i = 0; i < lines.length; i++) {
    const emit = (text) => {
      out.push(text);
      sourceLines.push(inheritedLines?.[i] ?? i + 1);
    };
    const m = stripLeadingAttributes(decl[i]).match(ITEM_RE);
    if (m?.[2] !== 'enum') {
      emit(lines[i]);
      continue;
    }
    const restOffset = m.index + m[0].length;
    const signature = scanCodeLine(code[i].slice(restOffset));
    if (signature.top.brace === null) {
      emit(lines[i]);
      continue;
    }
    const outerEnd = restOffset + signature.top.brace + 1;
    let codePart = code[i].slice(outerEnd);
    let rawPart = lines[i].slice(outerEnd);
    emit(lines[i].slice(0, outerEnd));
    let inVariant = false;
    while (codePart.trim()) {
      const scan = scanCodeLine(codePart);
      const positions = [scan.top.brace, scan.top.comma, scan.top.close].filter(
        (position) => position !== null,
      );
      const boundary = positions.length ? Math.min(...positions) : null;
      if (boundary === null) {
        emit(rawPart);
        codePart = '';
        rawPart = '';
        break;
      }
      const rawPrefix = rawPart.slice(0, boundary);
      const codePrefix = codePart.slice(0, boundary);
      if (
        scan.top.brace === boundary &&
        /^(?:r#)?[A-Za-z0-9_]+\s*=/.test(
          stripLeadingAttributes(codePrefix).trim(),
        )
      ) {
        let depth = 1;
        let end = null;
        for (let j = boundary + 1; j < codePart.length; j++) {
          if (codePart[j] === '{') depth++;
          else if (codePart[j] === '}') {
            depth--;
            if (depth === 0) {
              end = j;
              break;
            }
          }
        }
        if (end === null && i + 1 < code.length) {
          i++;
          codePart += `\n${code[i]}`;
          rawPart += `\n${lines[i]}`;
          continue;
        }
        if (end === null)
          throw new Error(
            `unsupported inline enum discriminant at line ${i + 1}`,
          );
        emit(rawPart.slice(0, end + 1));
        codePart = codePart.slice(end + 1);
        rawPart = rawPart.slice(end + 1);
        continue;
      }
      if (scan.top.brace === boundary) {
        if (!VARIANT_RE.test(stripLeadingAttributes(codePrefix).trim()))
          throw new Error(`unsupported inline enum payload at line ${i + 1}`);
        emit(`${rawPrefix}{`);
        inVariant = true;
      } else if (scan.top.comma === boundary) {
        if (
          inVariant &&
          codePrefix.trim() &&
          !FIELD_RE.test(stripLeadingAttributes(codePrefix).trim())
        )
          throw new Error(`unsupported inline enum field at line ${i + 1}`);
        emit(rawPart.slice(0, boundary + 1));
      } else {
        if (
          inVariant &&
          codePrefix.trim() &&
          !FIELD_RE.test(stripLeadingAttributes(codePrefix).trim())
        )
          throw new Error(`unsupported inline enum field at line ${i + 1}`);
        if (rawPrefix.trim()) emit(rawPrefix);
        emit('}');
        inVariant = false;
      }
      codePart = codePart.slice(boundary + 1);
      rawPart = rawPart.slice(boundary + 1);
    }
    expanded = true;
  }
  if (expanded) inlineSourceLines.set(out, sourceLines);
  return expanded ? out : lines;
}

// Declarations (top-level, nested, struct/union fields, enum variants) with
// their attached attribute AND doc-comment stack. Dropping or swapping a `///`
// contract comment is as much a port slip as dropping a `#[cfg]` gate.
function items(lines) {
  lines = expandInlineEnums(lines);
  const { code, decl, documentation } = lexicalMasks(lines);
  const documentationByLine = new Map();
  for (const entry of documentation) {
    const values = documentationByLine.get(entry.line) ?? [];
    values.push(entry);
    documentationByLine.set(entry.line, values);
  }
  const out = new Map();
  let stack = [];
  let pending = null;
  const containers = [];
  let tupleIdx = 0;
  let pendingFnAttributes = null;
  const scopeEntries = [];
  const enclosingScope = (line) =>
    scopeEntries
      .filter((entry) => entry.line <= line && entry.end >= line - 1)
      .map((entry) => entry.scope)
      .join('\n');
  const record = (key, line, indent, extra = {}) => {
    const arr = out.get(key) ?? [];
    const entry = {
      attrs: stack.slice(),
      line,
      sourceLine: sourceLineAt(lines, line),
      indent,
      ...extra,
    };
    const moduleScope = enclosingScope(line);
    entry.moduleScope = moduleScope;
    if (entry.scope === undefined && /^(?:fn|use|field|variant) /.test(key))
      entry.scope = moduleScope;
    arr.push(entry);
    if (entry.end !== undefined && typeof entry.scope === 'string')
      scopeEntries.push(entry);
    out.set(key, arr);
    stack = [];
  };
  const pushContainer = (kind, name, braces, parens, delim) => {
    // Fields are only indexed at the container's own body depth. A body opener
    // that shares its line with nested content (`enum E { Data {`) leaves the
    // container deeper than that, so nothing inside it would be compared.
    const indexable =
      delim === 'brace'
        ? braces === 1 && parens === 0
        : braces === 0 && parens === 1;
    if (!indexable)
      throw new Error(
        `declaration ${kind} ${name} opens its body on a line that nests further content`,
      );
    containers.push({
      kind,
      name,
      braces,
      parens,
      delim,
      payloadDepth: 0,
      variantOrdinal: 0,
      fieldOrdinal: 0,
    });
    tupleIdx = 0;
  };
  // Open a body at `idx` inside `text` and account for the rest of that line, so
  // a body that opens and closes on one line leaves no container behind.
  const openBody = (kind, name, delim, text, idx) => {
    const rest = scanCodeLine(text.slice(idx + 1));
    const braces = (delim === 'brace' ? 1 : 0) + rest.braces;
    const parens = (delim === 'paren' ? 1 : 0) + rest.parens;
    if (braces > 0 || parens > 0)
      pushContainer(kind, name, braces, parens, delim);
  };
  // A `(` only opens a tuple body ahead of any `where` clause; past it, parens
  // belong to bounds such as `T: Fn(u32)`.
  const parenOpener = (top, sawWhere) => {
    if (top.paren === null || sawWhere) return null;
    return top.where === null || top.paren < top.where ? top.paren : null;
  };
  const headerDepth = (s) => ({
    braces: s.braces,
    parens: s.parens,
    angleBrackets: s.angleBrackets,
    squareBrackets: s.squareBrackets,
  });
  for (let i = 0; i < lines.length; i++) {
    let cur = lines[i];
    let curCode = code[i];
    let curDecl = decl[i];
    let l = cur.trim();
    for (const doc of documentationByLine.get(i) ?? []) {
      if (doc.kind === 'outer') {
        stack.push(norm(doc.text));
      } else {
        const scope = enclosingScope(i + 1);
        const key = `doc ${scope || '<crate>'}`;
        const values = out.get(key) ?? [];
        values.push({
          attrs: [norm(doc.text)],
          line: i + 1,
          sourceLine: sourceLineAt(lines, i + 1),
          indent: '',
          scope,
          ordinal: values.length,
        });
        out.set(key, values);
      }
    }
    // Detect attributes on the masked line: a block-commented-out attribute's
    // raw text also starts with `#[`, and entering the continuation loop on it
    // eats the rest of the file. The loop is re-entrant because two attributes
    // may share one line — replaying ` #[allow(dead_code)]` as if it were a
    // declaration discarded the stack it had just recorded.
    while (curCode.trim().startsWith('#[')) {
      const attributeParts = [cur];
      let j = i;
      let bal = 0;
      let close = -1;
      for (;;) {
        // Balance on the masked *remainder*, not the original line: after a
        // replay the close found would otherwise be the first attribute's
        // close again, and the loop would never advance.
        const r = attrClose(curCode, bal);
        bal = r.bal;
        close = r.close;
        if (close !== -1 || j + 1 >= lines.length) break;
        j++;
        curCode = code[j];
        cur = lines[j];
        attributeParts.push(cur);
      }
      const text = attributeParts
        .map((part, index) =>
          index === attributeParts.length - 1 && close !== -1
            ? part.slice(0, close + 1)
            : part,
        )
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      stack.push(text);
      i = j;
      if (close === -1)
        throw new Error(
          `attribute ${text.slice(0, 40)} never closes its bracket`,
        );
      const rem = curCode.slice(close + 1);
      if (!rem.trim()) {
        curCode = '';
        break;
      }
      cur = cur.slice(close + 1);
      curCode = rem;
      curDecl = maskGenerics(rem);
      l = cur.trim();
    }
    if (!curCode.trim()) continue;
    if (l.startsWith('///') && !l.startsWith('////')) {
      stack.push(l);
      continue;
    }
    // Plain `//` section/boilerplate comments differ legitimately between a
    // monolith and a module; their presence is covered by the line multiset.
    if (l.startsWith('//')) continue;

    if (pendingFnAttributes) {
      if (scanCodeLine(curCode).top.arrow !== null) {
        pendingFnAttributes = null;
        stack = [];
        continue;
      }
      pendingFnAttributes.header += ' ' + curCode;
      const open = scanCodeLine(pendingFnAttributes.header).top.paren;
      if (open !== null) {
        const name = pendingFnAttributes.header
          .trimStart()
          .match(IDENTIFIER_RE)?.[0];
        if (!name)
          throw new Error(
            `function header at line ${pendingFnAttributes.line} has no name`,
          );
        const arr = out.get(`fn ${name}`) ?? [];
        arr.push({
          ...pendingFnAttributes,
          sourceLine: sourceLineAt(lines, pendingFnAttributes.line),
          value: fnSignatureText(
            lines,
            code,
            pendingFnAttributes.line - 1,
            code[pendingFnAttributes.line - 1],
            lines[pendingFnAttributes.line - 1],
          ),
          indent: '',
          ordinal: undefined,
          scope: enclosingScope(pendingFnAttributes.line),
        });
        out.set(`fn ${name}`, arr);
        pendingFnAttributes = null;
        stack = [];
        continue;
      }
      continue;
    }
    if (stack.length > 0 && FN_ALONE_RE.test(curDecl)) {
      pendingFnAttributes = {
        attrs: stack.slice(),
        line: i + 1,
        header: '',
      };
      stack = [];
      continue;
    }

    const macroCall = curDecl.match(MACRO_CALL_RE);
    if (macroCall && stack.length > 0) {
      record(`call ${macroCall[1]}`, i + 1, '', {
        value: declarationSpan(lines, code, i, curCode, cur, 'macro').text,
      });
      continue;
    }

    const useMatch = curDecl.match(USE_RE);
    if (useMatch) {
      const attrs = stack.slice();
      let statement = curCode;
      while (scanCodeLine(statement).top.semi === null && i + 1 < lines.length)
        statement += ' ' + code[++i];
      if (scanCodeLine(statement).top.semi === null)
        throw new Error(`use statement at line ${i + 1} has no terminator`);
      const collectImports = (statement, attributes) => {
        const visibility = statement.match(
          /^\s*(pub(?:\([^)]*\))?)\s+use\b/,
        )?.[1];
        for (const name of importNames(statement.split('\n'), true)) {
          const key = `use ${visibility ? `${visibility} ` : ''}${name}`;
          const arr = out.get(key) ?? [];
          arr.push({
            attrs: attributes,
            line: i + 1,
            sourceLine: sourceLineAt(lines, i + 1),
            indent: '',
            ordinal: undefined,
            scope: enclosingScope(i + 1),
          });
          out.set(key, arr);
        }
      };
      collectImports(statement, attrs);
      const semicolon = scanCodeLine(curCode).top.semi;
      if (semicolon !== null && curCode.slice(semicolon + 1).trim()) {
        for (const [key, entries] of items([cur.slice(semicolon + 1)])) {
          if (!key.startsWith('use ')) continue;
          const arr = out.get(key) ?? [];
          for (const entry of entries) {
            arr.push({
              ...entry,
              line: i + 1,
              sourceLine: sourceLineAt(lines, i + 1),
              scope: enclosingScope(i + 1),
            });
          }
          out.set(key, arr);
        }
      }
      stack = [];
      continue;
    }

    // A declaration whose body opener has not appeared yet is resolved before
    // the enclosing container is examined: an enum variant's `{` or `(` may sit
    // on a later line, and those lines still belong to the variant's header.
    if (pending) {
      const s = scanCodeLine(curCode, pending.depth);
      const pIdx = parenOpener(s.top, pending.sawWhere);
      if (
        pending.inEnum &&
        pending.depth.braces > 0 &&
        s.braces === -pending.depth.braces
      ) {
        const close = curCode.indexOf('}');
        pending = null;
        stack = [];
        const rest = curCode.slice(close + 1).replace(/^\s*,\s*/, '');
        if (!rest) continue;
        curCode = rest;
        cur = rest;
        curDecl = maskGenerics(rest);
        l = norm(rest);
      } else if (s.top.brace !== null) {
        openBody(pending.kind, pending.name, 'brace', curCode, s.top.brace);
        pending = null;
        stack = [];
        continue;
      }
      if (pIdx !== null) {
        openBody(pending.kind, pending.name, 'paren', curCode, pIdx);
        pending = null;
        stack = [];
        continue;
      }
      if (
        s.top.semi !== null &&
        !(pending.inEnum && pending.depth.braces > 0)
      ) {
        // `struct S;` and `struct S<T>(u32) where T: Clone;` end here with no
        // field body to compare.
        pending = null;
        stack = [];
        continue;
      }
      const depth = {
        braces: pending.depth.braces + s.braces,
        parens: pending.depth.parens + s.parens,
        angleBrackets: pending.depth.angleBrackets + s.angleBrackets,
        squareBrackets: pending.depth.squareBrackets + s.squareBrackets,
      };
      if (
        pending.inEnum &&
        pending.depth.braces <= 0 &&
        (s.top.comma !== null || depth.braces < 0 || VARIANT_RE.test(curDecl))
      ) {
        // A unit variant ends at its comma or at the enum's own closing brace;
        // let the container pass below see that line.
        pending = null;
      } else if (depth.braces < 0 || depth.parens < 0) {
        throw new Error(
          `declaration ${pending.kind} ${pending.name} has an unbalanced header`,
        );
      } else {
        pending.depth = depth;
        if (s.top.where !== null) pending.sawWhere = true;
        continue;
      }
    }

    if (containers.length > 0) {
      const container = containers.at(-1);
      const { braces, parens, angleBrackets, squareBrackets } =
        scanCodeLine(curCode);
      const inBody =
        (container.braces === 1 && container.parens === 0) ||
        (container.braces === 0 && container.parens === 1);
      if (inBody && !l.startsWith('}') && !l.startsWith(')')) {
        if (container.kind === 'enum') {
          const vm = curDecl.match(VARIANT_RE);
          if (vm) {
            const name = `${container.name}::${vm[1]}`;
            record(`variant ${name}`, i + 1, '', {
              ordinal: container.variantOrdinal++,
            });
            const s = scanCodeLine(curCode);
            const pIdx = parenOpener(s.top, false);
            const discriminant =
              s.top.brace !== null &&
              new RegExp(`^\\s*${IDENTIFIER}\\s*=`, 'u').test(
                curCode.slice(0, s.top.brace),
              );
            if (s.top.brace !== null && !discriminant) {
              openBody('struct', name, 'brace', curCode, s.top.brace);
              continue;
            }
            if (pIdx !== null) {
              openBody('struct', name, 'paren', curCode, pIdx);
              continue;
            }
            if (s.top.comma === null) {
              pending = {
                kind: 'struct',
                name,
                inEnum: true,
                sawWhere: false,
                depth: headerDepth(s),
              };
              continue;
            }
          } else if (l !== '') {
            stack = [];
          }
        } else {
          const fm = curDecl.match(FIELD_RE);
          if (fm) {
            record(`field ${container.name}::${fm[1]}`, i + 1, '', {
              ordinal: container.fieldOrdinal++,
            });
          } else if (
            container.delim === 'paren' &&
            container.payloadDepth === 0 &&
            !/^[>)\],]/.test(curCode.trim()) &&
            (curCode.trim().endsWith(',') ||
              /[<([]\s*$/.test(curCode) ||
              (scanCodeLine(curCode).squareBrackets > 0 &&
                curCode.trim().endsWith(';'))) &&
            TUPLE_FIELD_RE.test(curCode)
          ) {
            record(`field ${container.name}::${tupleIdx}`, i + 1, '', {
              ordinal: tupleIdx++,
              content: norm(tupleFieldText(lines, code, i, curCode, cur)),
            });
          } else if (l !== '') {
            stack = [];
          }
        }
      } else if (l !== '') {
        stack = [];
      }
      if (container.delim === 'paren')
        container.payloadDepth = Math.max(
          0,
          container.payloadDepth + parens + angleBrackets + squareBrackets,
        );
      container.braces += braces;
      container.parens += parens;
      if (container.braces <= 0 && container.parens <= 0) {
        containers.pop();
        tupleIdx = 0;
      }
      continue;
    }

    if (
      new RegExp(`^\\s*${VIS_RE}${MOD_RE}impl\\b`, 'u').test(curDecl) &&
      !ITEM_RE.test(curDecl) &&
      (/\bimpl\s*$/.test(curDecl) || scanCodeLine(curDecl).angleBrackets > 0)
    )
      throw new Error(
        `unsupported wrapped impl header at line ${sourceLineAt(lines, i + 1)}`,
      );
    const m = curDecl.match(ITEM_RE);
    if (m) {
      const start = i;
      let name = m[3];
      if (m[2] === 'static' && m[3] === 'mut') {
        name = curDecl
          .slice(m.index + m[0].length)
          .trimStart()
          .match(IDENTIFIER_RE)?.[0];
        for (let next = i + 1; !name && next < lines.length; next++) {
          if (!code[next].trim()) continue;
          name = code[next].trimStart().match(IDENTIFIER_RE)?.[0];
          break;
        }
        if (!name)
          throw new Error(
            `static mut declaration at line ${i + 1} has no identifier`,
          );
      }
      const scalar = ['const', 'static', 'type'].includes(m[2]);
      const scoped = ['impl', 'trait', 'mod'].includes(m[2]);
      const span =
        scalar || scoped
          ? declarationSpan(
              lines,
              code,
              i,
              curCode,
              cur,
              scalar ? 'scalar' : m[2] === 'mod' ? 'macro' : 'impl',
            )
          : null;
      record(`${m[2]} ${name}`, start + 1, m[1], {
        value: scalar
          ? span.text
          : m[2] === 'fn' && FN_RE.test(curDecl)
            ? fnSignatureText(lines, code, i, curCode, cur)
            : undefined,
        end: scoped ? span.end : undefined,
        scope: scoped ? span.scope : undefined,
      });
      if (m[2] === 'static' && m[3] === 'mut') i = span.end;
      if (m[2] === 'struct' || m[2] === 'enum' || m[2] === 'union') {
        // Scan only what follows the item name: parentheses in a `pub(...)`
        // visibility group are not the tuple-struct body.
        const rest = curCode.slice(m.index + m[0].length);
        const s = scanCodeLine(rest);
        const pIdx = parenOpener(s.top, false);
        if (s.braces > 1 && m[2] === 'enum')
          throw new Error(`unsupported inline enum payload at line ${i + 1}`);
        if (s.top.brace !== null) {
          openBody(m[2], m[3], 'brace', rest, s.top.brace);
        } else if (pIdx !== null) {
          openBody(m[2], m[3], 'paren', rest, pIdx);
        } else if (s.top.semi === null) {
          pending = {
            kind: m[2],
            name: m[3],
            inEnum: false,
            sawWhere: s.top.where !== null,
            depth: headerDepth(s),
          };
        }
      }
    } else if (l !== '') {
      stack = [];
    }
  }
  if (pendingFnAttributes)
    throw new Error(
      `function header at line ${pendingFnAttributes.line} has no parameter list`,
    );
  // Fail closed: a header that never reached a classifiable body opener must
  // not be reported as a clean comparison of fields it never indexed.
  if (pending)
    throw new Error(
      `declaration ${pending.kind} ${pending.name} ends without a body opener`,
    );
  if (containers.length > 0)
    throw new Error(
      `declaration ${containers[0].kind} ${containers[0].name} is still open at end of file`,
    );
  return out;
}

// Balance the attribute's own brackets rather than looking for a trailing
// `]`: `#[cfg(unix)] // guard` and `#[cfg(test)] mod tests {` both carry code
// after the close, and swallowing it would unindex everything that follows.
function attrClose(text, start) {
  let bal = start;
  for (let k = 0; k < text.length; k++) {
    if (text[k] === '[') bal++;
    else if (text[k] === ']') {
      bal--;
      if (bal === 0) return { bal, close: k };
    }
  }
  return { bal, close: -1 };
}

function stripLeadingAttributes(text) {
  const chars = text.split('');
  let offset = 0;
  while (true) {
    const prefix = text.slice(offset).match(/^\s*#\[/);
    if (!prefix) return chars.join('');
    const { close } = attrClose(text.slice(offset), 0);
    if (close === -1) return chars.join('');
    for (let i = offset + prefix[0].length - 2; i <= offset + close; i++) {
      if (chars[i] !== '\n') chars[i] = ' ';
    }
    offset += close + 1;
  }
}

// Ordered function bodies, bounded by brace depth in masked code, so comments,
// incidental indentation and nested blocks cannot move the boundary.
function fnBodies(lines, itemIndex = items(lines)) {
  lines = expandInlineEnums(lines);
  const { code, decl } = lexicalMasks(lines);
  const scopeEntries = [...itemIndex.values()]
    .flat()
    .filter((entry) => typeof entry.scope === 'string')
    .sort((a, b) => a.line - b.line);
  const out = new Map();
  for (let i = 0; i < lines.length; i++) {
    let m = decl[i].match(FN_RE);
    if (
      !m &&
      code[i].trim() &&
      !(FN_PREFIX_RE.test(decl[i]) || code[i].trimStart().startsWith('#['))
    )
      continue;
    const sig = scanCodeLine(code[i], undefined, m ? 'fn' : true);
    let bodyStart = i;
    let sawBody = sig.top.brace !== null;
    let macroArrow = sig.top.arrow !== null;
    if (
      !m &&
      code[i].trim() &&
      (FN_PREFIX_RE.test(decl[i]) || code[i].trimStart().startsWith('#['))
    ) {
      const header = [code[i]];
      let base;
      for (let k = i; !m && k < lines.length; k++) {
        const s = k === i ? sig : scanCodeLine(code[k], base);
        const depth = {
          braces: (base?.braces ?? 0) + s.braces,
          parens: (base?.parens ?? 0) + s.parens,
          angleBrackets: (base?.angleBrackets ?? 0) + s.angleBrackets,
          squareBrackets: (base?.squareBrackets ?? 0) + s.squareBrackets,
        };
        if (s.top.arrow !== null) {
          macroArrow = true;
          break;
        }
        if (s.top.paren !== null) {
          const declaration = stripLeadingAttributes(header.join(' '));
          m = declaration.match(FN_HEAD_RE);
          if (m) {
            let offset = m.index + m[0].search(/\bfn\b/);
            while (
              bodyStart < lines.length &&
              offset > code[bodyStart].length
            ) {
              offset -= code[bodyStart].length + 1;
              bodyStart++;
            }
          }
          break;
        }
        if (depth.parens < 0 || s.top.brace !== null) break;
        if (s.top.semi !== null) break;
        base = depth;
        if (k + 1 < lines.length) header.push(code[k + 1]);
      }
    }
    if (!m || macroArrow) continue;
    // Body-vs-declaration is a lexical property, not a textual one: a trailing
    // comment must not turn a one-liner into a multi-line body, and a wrapped
    // bodyless signature must not swallow the next function.
    let j = i;
    // Only a top-level `{` opens the body. `fn f() -> [u8; { N }]` carries a
    // balanced const-generic group on the signature line, and counting it left
    // the real body unindexed for every comparator.
    let open = sig.top.brace;
    const opensHere = open !== null;
    if (!opensHere) {
      let k = i;
      let sawSemi = sig.top.semi !== null;
      let base = sig;
      while (!sawSemi && k < lines.length) {
        k++;
        if (k >= lines.length) break;
        const s = scanCodeLine(code[k], base);
        if (s.top.arrow !== null) {
          macroArrow = true;
          break;
        }
        if (s.top.brace !== null) {
          sawBody = true;
          open = s.top.brace;
          break;
        }
        if (s.top.semi !== null) sawSemi = true;
        base = {
          braces: base.braces + s.braces,
          parens: base.parens + s.parens,
          angleBrackets: base.angleBrackets + s.angleBrackets,
          squareBrackets: base.squareBrackets + s.squareBrackets,
        };
      }
      if (
        macroArrow ||
        (sawSemi && (k === i || scanCodeLine(code[k]).braces <= 0))
      ) {
        i = k;
        continue;
      }
      if (k >= lines.length)
        throw new Error(`function ${m[2]} is still open at end of file`);
      j = k;
    }
    if (open !== null) {
      let depth = 1 + scanCodeLine(code[j].slice(open + 1)).braces;
      j++;
      while (j < lines.length && depth > 0) {
        depth += scanCodeLine(code[j]).braces;
        j++;
      }
      if (depth > 0)
        throw new Error(`function ${m[2]} is still open at end of file`);
      const body = lines.slice(bodyStart, j).map(norm);
      const item = (itemIndex.get(`fn ${m[2]}`) ?? [])
        .filter((entry) => entry.line <= bodyStart + 1)
        .at(-1);
      const attrs = item?.attrs ?? [];
      if (item) item.hasBody = sawBody;
      const scope = scopeEntries
        .filter((entry) => entry.line <= bodyStart + 1 && entry.end >= j - 1)
        .map((entry) => entry.scope)
        .join(' > ');
      const arr = out.get(m[2]) ?? [];
      arr.push({
        body,
        attrs,
        line: sourceLineAt(lines, bodyStart + 1),
        scope,
        start: i,
        end: j - 1,
      });
      out.set(m[2], arr);
      i = j - 1;
    }
  }
  return out;
}

function sequenceEntries(lines, itemIndex = items(lines)) {
  const entries = [];
  for (const [name, items] of itemIndex)
    for (const item of items)
      if (typeof item.ordinal === 'number')
        entries.push(
          `${name} ordinal ${item.ordinal}` +
            (item.content === undefined
              ? ''
              : ` content ${sha256Hex(item.content)}`),
        );
  const { code, decl } = lexicalMasks(lines);
  const charLiteralWidth = (line, i) => {
    if (line[i] !== "'") return 0;
    if (line[i + 1] === '\\' && line[i + 3] === "'") return 4;
    if (line[i + 2] === "'") return 3;
    return 0;
  };
  const findOpener = (line, start) => {
    for (let i = start; i < line.length; ) {
      const width = charLiteralWidth(line, i);
      if (width) {
        i += width;
        continue;
      }
      if (line[i] === '{' || line[i] === '(' || line[i] === '[') return i;
      i++;
    }
    return -1;
  };
  for (let i = 0; i < lines.length; i++) {
    if (!decl[i].includes('macro_rules!')) continue;
    const m = stripLeadingAttributes(decl[i]).match(
      new RegExp(`^\\s*macro_rules!\\s+(${IDENTIFIER})`, 'u'),
    );
    if (!m) continue;
    let j = i;
    let openCol = findOpener(code[j], m[0].length);
    while (openCol === -1 && ++j < lines.length)
      openCol = findOpener(code[j], 0);
    if (openCol === -1)
      throw new Error(`macro ${m[1]} ends without a supported body opener`);
    const openChar = code[j][openCol];
    const closeChar = openChar === '{' ? '}' : openChar === '(' ? ')' : ']';
    let depth = 1;
    let closeLine = -1;
    let closeCol = -1;
    for (let k = j; k < lines.length && closeLine === -1; k++) {
      const line = code[k];
      for (let c = k === j ? openCol + 1 : 0; c < line.length; ) {
        const width = charLiteralWidth(line, c);
        if (width) {
          c += width;
          continue;
        }
        if (line[c] === openChar) depth++;
        else if (line[c] === closeChar) {
          depth--;
          if (depth === 0) {
            closeLine = k;
            closeCol = c;
            break;
          }
        }
        c++;
      }
    }
    if (closeLine === -1)
      throw new Error(`macro ${m[1]} is still open at end of file`);
    let endLine = closeLine;
    let endCol = closeCol + 1;
    const trailing = code[closeLine].slice(closeCol + 1);
    const semi = trailing.match(/^\s*;/);
    if (semi) endCol = closeCol + 1 + semi[0].length;
    else if (openChar !== '{') {
      let next = closeLine + 1;
      while (next < lines.length && !code[next].trim()) next++;
      if (next < lines.length) {
        const nextSemi = code[next].match(/^\s*;/);
        if (nextSemi) {
          endLine = next;
          endCol = nextSemi[0].length;
        }
      }
    }
    const digestLines = lines.slice(i, endLine + 1);
    digestLines[digestLines.length - 1] = lines[endLine].slice(0, endCol);
    entries.push(
      `macro ${m[1]} body ${sha256Hex(digestLines.map(norm).join('\n'))}`,
    );
  }
  return entries;
}

function importNames(lines, keepAlias = false) {
  const names = new Set();
  const append = (text, prefix) => {
    const open = text.indexOf('{');
    if (open === -1) {
      const pathText = text.trimStart().startsWith('::')
        ? text.trimStart().slice(2)
        : text;
      const aliasMatch = pathText.match(
        new RegExp(`\\s+as\\s+(${IDENTIFIER}|_)\\s*$`, 'u'),
      );
      const target = (
        aliasMatch ? pathText.slice(0, aliasMatch.index) : pathText
      )
        .trim()
        .replace(/\s+/g, '');
      if (target) {
        const name = target === 'self' ? prefix.slice(0, -2) : prefix + target;
        const alias =
          keepAlias &&
          aliasMatch &&
          aliasMatch[1].replace(/^r#/, '') !==
            name.split('::').at(-1).replace(/^r#/, '')
            ? aliasMatch[1]
            : null;
        names.add(alias ? `${name} as ${alias}` : name);
      }
      return;
    }
    const nextPrefix = text
      .slice(0, open)
      .replace(/^\s*::/, '')
      .replace(/\s+/g, '');
    let depth = 1;
    let part = '';
    for (let i = open + 1; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') depth--;
      if (depth === 0) {
        append(part, prefix + nextPrefix);
        return;
      }
      if (text[i] === ',' && depth === 1) {
        append(part, prefix + nextPrefix);
        part = '';
      } else part += text[i];
    }
  };
  const text = stripLeadingAttributes(lexicalMasks(lines).code.join('\n'));
  const re = new RegExp(
    `(?:^|\\n)[ \\t]*${VIS_RE}use[ \\t]+((?:(?:::)?${IDENTIFIER}(?:::${IDENTIFIER})*::)?[^;]*?);`,
    'gu',
  );
  let m;
  while ((m = re.exec(text))) append(m[1], '');
  return names;
}

function stdNames(lines) {
  return new Set(
    [...importNames(lines)].filter((name) => /^(?:std|core)::/.test(name)),
  );
}

// A continuation line may terminate an import and begin another declaration.
// Preserve that tail as a separate physical statement for every comparator.
function separateTrailingDeclarations(lines) {
  const { code, literals } = lexicalMasks(lines);
  const literalLines = new Set(literals.map((entry) => entry.line));
  const sourceLines = lines.map((_, index) => sourceLineAt(lines, index + 1));
  const out = [];
  const mappedSourceLines = [];
  let inImport = false;
  for (let i = 0; i < lines.length; i++) {
    let offset = 0;
    let remainder = code[i];
    while (remainder.trim() || inImport) {
      if (!inImport && !USE_RE.test(stripLeadingAttributes(remainder))) break;
      const semi = scanCodeLine(remainder).top.semi;
      inImport = semi === null;
      if (semi === null) break;
      out.push(lines[i].slice(offset, offset + semi + 1));
      mappedSourceLines.push(sourceLines[i]);
      offset += semi + 1;
      remainder = remainder.slice(semi + 1);
    }
    if (lines[i].trim() || literalLines.has(i)) {
      out.push(lines[i].slice(offset));
      mappedSourceLines.push(sourceLines[i]);
    }
  }
  inlineSourceLines.set(out, mappedSourceLines);
  return out;
}

// The expanded use-tree declaration comparison owns imports, including aliases,
// visibility and cfg. Equivalent regrouping and wrapping don't fake code drift.
function withoutImportBlocks(lines) {
  const { code } = lexicalMasks(lines);
  const out = [];
  let inImport = false;
  for (let i = 0; i < lines.length; i++) {
    if (inImport) {
      if (scanCodeLine(code[i]).top.semi !== null) inImport = false;
      continue;
    }
    if (USE_RE.test(stripLeadingAttributes(code[i]))) {
      if (scanCodeLine(code[i]).top.semi === null) inImport = true;
      continue;
    }
    out.push(lines[i]);
  }
  return out;
}

// Drop import blocks and attribute lines: both are covered by other checks, and
// highly repeated `#[cfg(unix)]` lines would otherwise match greedily far ahead.
function orderBearing(lines) {
  const out = [];
  const { code: maskedCode, documentation } = lexicalMasks(lines);
  const code = maskedCode.slice();
  const innerDocumentation = new Set();
  for (const doc of documentation) {
    if (doc.kind === 'inner') {
      code[doc.line] = lines[doc.line];
      innerDocumentation.add(doc.line);
    }
  }
  let inImport = false;
  let inAttr = false;
  for (let index = 0; index < code.length; index++) {
    const line = code[index];
    let l = norm(line);
    if (inAttr) {
      const { close } = attrClose(line, 1);
      if (close === -1) continue;
      inAttr = false;
      l = norm(line.slice(close + 1));
    }
    let remainder = l;
    while (/^\s*#\[/.test(remainder)) {
      const { close } = attrClose(remainder, 0);
      if (close === -1) {
        inAttr = true;
        break;
      }
      remainder = remainder.slice(close + 1);
    }
    l = norm(remainder);
    if (!inAttr) {
      if (inImport) {
        if (scanCodeLine(line).top.semi !== null) inImport = false;
        continue;
      }
      if (USE_RE.test(l)) {
        if (scanCodeLine(line).top.semi === null) inImport = true;
        continue;
      }
      if (
        l === '' ||
        (l.startsWith('//') && !innerDocumentation.has(index)) ||
        l === '}'
      )
        continue;
      out.push(l);
    }
  }
  return out;
}

function tally(lines) {
  const m = new Map();
  for (const l of lines) {
    const k = norm(l);
    if (k) m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

// Only these two comparators honour exemptions; anything else would validate
// and then be silently ignored.
const ALLOW_KINDS = new Set(['line', 'item']);
const ALLOWED_KEYS = {
  line: new Set(['kind', 'key', 'reason', 'maxMissing']),
  item: new Set(['kind', 'key', 'reason', 'stack', 'file']),
};

const sha256Hex = (text) =>
  crypto.createHash('sha256').update(text).digest('hex');

// The shipped allow file's only consumer is runCli(); exporting the loader keeps
// it reachable from the suite so a rename or repoRoot change cannot go silent.
export function loadAllow(root = repoRoot) {
  const p = path.join(root, 'scripts/session-scan-split-audit.allow.json');
  if (!fs.existsSync(p)) return [];
  return validateAllow(JSON.parse(fs.readFileSync(p, 'utf8')));
}

// The reverse arm's contract is "empty modulo its reasoned exclusions", not
// "every record is attributable to this branch's diff" — a dropped upstream
// port is itself a removed line in that diff, so the prose rule excused the
// very evidence it was meant to catch. Each deliberate divergence is listed
// once here, in a file a reviewer sees, and anything unlisted is a port slip.
export function loadReverseAllow(root = repoRoot) {
  const p = path.join(
    root,
    'scripts/session-scan-split-audit.reverse-allow.json',
  );
  if (!fs.existsSync(p)) return [];
  return validateAllow(JSON.parse(fs.readFileSync(p, 'utf8')));
}

export function validateAllow(allow) {
  if (!Array.isArray(allow))
    throw new Error(`allow list must be an array: ${JSON.stringify(allow)}`);
  for (const a of allow) {
    if (!a || typeof a !== 'object' || Array.isArray(a))
      throw new Error(`allow entry must be an object: ${JSON.stringify(a)}`);
    if (
      typeof a.kind !== 'string' ||
      !a.kind ||
      typeof a.key !== 'string' ||
      !a.key ||
      typeof a.reason !== 'string' ||
      !a.reason
    )
      throw new Error(
        `allow entry needs kind, key and reason: ${JSON.stringify(a)}`,
      );
    if (!ALLOW_KINDS.has(a.kind))
      throw new Error(`unknown allow kind: ${JSON.stringify(a)}`);
    // An item exemption must name the exact stack it excuses, otherwise it
    // would waive every future attribute/doc drift on that item.
    if (a.kind === 'item' && typeof a.stack !== 'string')
      throw new Error(`item allow entry needs a stack: ${JSON.stringify(a)}`);
    // Item names are crate-wide (fn new appears in several modules), so an
    // exemption without a file would waive same-named items everywhere.
    if (a.kind === 'item' && (typeof a.file !== 'string' || !a.file))
      throw new Error(`item allow entry needs a file: ${JSON.stringify(a)}`);
    // The line matcher is crate-wide and never reads these, so accepting them
    // would let an author believe a waiver is module-scoped when it is not.
    if (a.kind === 'line' && ('stack' in a || 'file' in a))
      throw new Error(
        `line allow entry cannot name a stack or file: ${JSON.stringify(a)}`,
      );
    if (
      a.kind === 'line' &&
      'maxMissing' in a &&
      (!Number.isInteger(a.maxMissing) || a.maxMissing < 1)
    )
      throw new Error(
        `line allow maxMissing must be a positive integer: ${JSON.stringify(a)}`,
      );
    const known = ALLOWED_KEYS[a.kind];
    for (const k of Object.keys(a))
      if (!known.has(k))
        throw new Error(`unknown allow field "${k}": ${JSON.stringify(a)}`);
  }
  return allow;
}

function sourceNamespaces(files) {
  const namespaces = new Map();
  const ordinals = new Map();
  for (const [file, lines] of files) {
    for (const [key, entries] of items(lines)) {
      if (/^use /.test(key)) continue;
      const list = namespaces.get(key) ?? [];
      for (const entry of entries) {
        // Repeat declarations need a stable sibling index, not a shared
        // nullable item ordinal, even within one file and enclosing scope.
        const moduleScope = entry.moduleScope ?? entry.scope ?? '';
        const owner = JSON.stringify([file, moduleScope, key]);
        const ordinal = ordinals.get(owner) ?? 0;
        ordinals.set(owner, ordinal + 1);
        const attributes = entry.attrs.slice().sort().join('|');
        list.push({
          file,
          line: entry.sourceLine ?? entry.line,
          position: JSON.stringify([file, moduleScope, ordinal]),
          binding: JSON.stringify([moduleScope, ordinal]),
          attributes,
          value: entry.value === undefined ? undefined : norm(entry.value),
        });
      }
      namespaces.set(key, list);
    }
  }
  return namespaces;
}

function unmatchedSourceOwners(expected, actual) {
  const mismatches = [];
  for (const [key, baseline] of expected) {
    const mine = (actual.get(key) ?? []).map((entry) => ({
      ...entry,
      matched: false,
    }));
    const sameValueFor = (base) => (candidate) =>
      !/^(?:const|static|type) /.test(key) ||
      base.value === undefined ||
      candidate.value === base.value;
    const exact = new Array(baseline.length).fill(false);
    for (let idx = 0; idx < baseline.length; idx++) {
      const base = baseline[idx];
      const sameValue = sameValueFor(base);
      const match = mine.find(
        (candidate) =>
          !candidate.matched &&
          candidate.position === base.position &&
          candidate.attributes === base.attributes &&
          sameValue(candidate),
      );
      if (match) {
        match.matched = true;
        exact[idx] = true;
      }
    }
    for (let idx = 0; idx < baseline.length; idx++) {
      if (exact[idx]) continue;
      const base = baseline[idx];
      const sameValue = sameValueFor(base);
      const candidate =
        // A same-owner scalar value change is not a cross-file relocation.
        mine.find(
          (entry) =>
            !entry.matched &&
            entry.position === base.position &&
            entry.attributes === base.attributes,
        ) ??
        mine.find(
          (entry) =>
            !entry.matched &&
            entry.position === base.position &&
            sameValue(entry),
        ) ??
        mine.find(
          (entry) =>
            !entry.matched &&
            entry.file === base.file &&
            entry.binding === base.binding &&
            sameValue(entry),
        ) ??
        mine.find(
          (entry) =>
            !entry.matched &&
            entry.binding === base.binding &&
            sameValue(entry),
        ) ??
        mine.find(
          (entry) =>
            !entry.matched && entry.file === base.file && sameValue(entry),
        ) ??
        mine.find((entry) => !entry.matched && sameValue(entry)) ??
        mine.find(
          (entry) => !entry.matched && entry.position === base.position,
        );
      if (candidate) candidate.matched = true;
      mismatches.push({
        key,
        file: candidate?.file ?? base.file,
        line: candidate?.line ?? base.line,
        position: candidate?.position ?? base.position,
        value: base.value,
        candidateValue: candidate?.value,
        hasCandidate: candidate !== undefined,
        actualStack: candidate?.attributes ?? '',
        stack: base.attributes,
      });
    }
  }
  return mismatches;
}

export function audit({
  monolithLines,
  moduleMap,
  monolithModuleMap,
  allow = [],
  stats,
}) {
  monolithLines = separateTrailingDeclarations(monolithLines);
  moduleMap = new Map(
    [...moduleMap].map(([file, lines]) => [
      file,
      separateTrailingDeclarations(lines),
    ]),
  );
  if (monolithModuleMap)
    monolithModuleMap = new Map(
      [...monolithModuleMap].map(([file, lines]) => [
        file,
        separateTrailingDeclarations(lines),
      ]),
    );
  validateAllow(allow);
  // Deliberate post-migration corrections are exempted by an explicit, reasoned
  // entry; everything else still has to match the monolith byte for byte.
  const used = new Set();
  const allowed = (kind, key, stack, file, missing = 0) => {
    for (const [i, a] of allow.entries()) {
      if (a.kind !== kind || a.key !== key) continue;
      if (kind === 'line' && missing > (a.maxMissing ?? 1)) continue;
      if (kind === 'item' && (a.stack !== stack || a.file !== file)) continue;
      used.add(i);
      return true;
    }
    return false;
  };
  const findings = [];
  // Structured records carry no line numbers, so two trees can be compared
  // exactly even when a deletion shifts every later line. Identity alone is not
  // enough: two trees that lost different numbers of copies of the same line,
  // or drifted to different stacks/bodies under the same name, must not compare
  // equal, so each record also carries the discriminating payload.
  const records = [];
  const add = (kind, key, file, msg, extra) => {
    findings.push(msg);
    records.push({ kind, key, file: file ?? null, ...extra });
  };
  const up = tally(withoutImportBlocks(monolithLines));
  const tallyLiterals = (lines) => {
    const counts = new Map();
    for (const { text } of lexicalMasks(lines).literals)
      counts.set(text, (counts.get(text) ?? 0) + 1);
    return counts;
  };
  const upLiterals = tallyLiterals(monolithLines);
  const ourLiterals = tallyLiterals([...moduleMap.values()].flat());
  for (const [literal, count] of upLiterals) {
    const missing = count - (ourLiterals.get(literal) ?? 0);
    if (missing > 0)
      add(
        'line-multiset',
        literal,
        null,
        `line-multiset: missing ${missing}x string content ${JSON.stringify(literal)}`,
        { missing },
      );
  }
  const ourLines = [...moduleMap.values()].flat();
  const our = tally(withoutImportBlocks(ourLines));
  for (const [k, n] of up) {
    const have = our.get(k) ?? 0;
    // Import statements are redistributed across modules by design.
    if (have < n && !allowed('line', k, null, null, n - have))
      add(
        'line-multiset',
        k,
        null,
        `line-multiset: missing ${n - have}x "${k}"`,
        { missing: n - have },
      );
  }

  const upItems = items(monolithLines);
  const ourItemIndexes = new Map();
  const ourItems = new Map();
  for (const [file, lines] of moduleMap) {
    const index = items(lines);
    ourItemIndexes.set(file, index);
    for (const [k, v] of index) {
      const arr = ourItems.get(k) ?? [];
      for (const e of v) arr.push({ ...e, file });
      ourItems.set(k, arr);
    }
  }
  const upFns = fnBodies(monolithLines, upItems);
  const ourFns = new Map();
  const ourFnIndexes = new Map();
  for (const [file, lines] of moduleMap) {
    const index = fnBodies(lines, ourItemIndexes.get(file));
    ourFnIndexes.set(file, index);
    for (const [k, v] of index) {
      const arr = ourFns.get(k) ?? [];
      for (const e of v) arr.push({ ...e, file });
      ourFns.set(k, arr);
    }
  }
  const attrSignature = (rows) =>
    rows
      .map((row) => row.attrs.slice().sort().join('|'))
      .sort()
      .join('\n');
  const reportedDrifts = new Set();
  const driftKey = (key, file, line, attributes) =>
    JSON.stringify([key, file, line, attributes]);
  for (const [key, entries] of upItems) {
    const mine = ourItems.get(key);
    if (!mine) {
      add('attribute-stack', key, null, `attribute-stack: item ${key} absent`, {
        stack: null,
      });
      continue;
    }
    const upCounts = new Map();
    for (const e of entries) {
      const s = e.attrs.join('|');
      upCounts.set(s, (upCounts.get(s) ?? 0) + 1);
    }
    const ourCounts = new Map();
    let drifted = 0;
    let exempted = 0;
    for (const e of mine) {
      const stack = e.attrs.join('|');
      ourCounts.set(stack, (ourCounts.get(stack) ?? 0) + 1);
      if (!upCounts.has(stack)) {
        if (allowed('item', key, stack, e.file)) {
          exempted++;
        } else {
          drifted++;
          reportedDrifts.add(
            driftKey(
              key,
              e.file,
              e.sourceLine ?? e.line,
              e.attrs.slice().sort().join('|'),
            ),
          );
          add(
            'attribute-stack',
            key,
            e.file,
            `attribute-stack: ${key} @ ${e.file}:${e.sourceLine ?? e.line} differs`,
            { stack },
          );
        }
      }
    }
    const missingStacks = [];
    let totalMissing = 0;
    for (const [s, need] of upCounts) {
      const have = ourCounts.get(s) ?? 0;
      if (have < need) {
        missingStacks.push([s, need - have]);
        totalMissing += need - have;
      }
    }
    // Single-stack drift is already reported above with its exact file; report
    // missing baseline stacks when multiplicity drops or a multi-variant item
    // (such as #[cfg(unix)] / #[cfg(not(unix))] siblings) loses a variant.
    // Only net `exempted` against a single-stack baseline (e.g. fn parse_key);
    // for multi-variant items an item exemption cannot excuse dropping a
    // different sibling variant.
    // A deliberate de-duplication keeps one copy whose stack still matches the
    // baseline, so no drift record exists to carry the exemption. Only consult
    // the list when there is an actual deficit, so a clean tree still reports
    // the entry as unused rather than silently consuming it.
    let dedupExempted = 0;
    if (totalMissing > exempted && upCounts.size === 1) {
      for (const e of mine) {
        const stack = e.attrs.join('|');
        if (upCounts.has(stack) && allowed('item', key, stack, e.file)) {
          dedupExempted = 1;
          break;
        }
      }
    }
    const netted = upCounts.size === 1 ? exempted + dedupExempted : 0;
    if (
      totalMissing > netted &&
      (upCounts.size > 1 || totalMissing > drifted + exempted)
    ) {
      for (const [s, deficit] of missingStacks)
        add(
          'attribute-stack',
          key,
          null,
          `attribute-stack: ${key} missing ${deficit}x stack "${s}"`,
          { stack: s, missing: deficit },
        );
    }
    let bindingUp = entries;
    let bindingMine = mine;
    if (key.startsWith('fn ')) {
      bindingUp = entries.filter((entry) => !entry.hasBody);
      bindingMine = mine.filter(
        (entry) =>
          !ourItemIndexes
            .get(entry.file)
            .get(key)
            .find((candidate) => candidate.line === entry.line)?.hasBody,
      );
    }
    const hasValueBinding =
      /^(?:const|static|type) /.test(key) ||
      (key.startsWith('fn ') &&
        [...bindingUp, ...bindingMine].every((entry) => !entry.hasBody));
    const scalar = /^(?:const|static|type) /.test(key);
    if (
      scalar &&
      !monolithModuleMap &&
      new Set(bindingUp.map((entry) => entry.moduleScope ?? '')).size === 1 &&
      new Set(bindingMine.map((entry) => entry.file)).size > 1
    ) {
      // A flattened baseline has no file identity with which to prove that
      // same-named scalars retained their values across a file split.
      for (const entry of bindingMine) {
        if (
          reportedDrifts.has(
            driftKey(
              key,
              entry.file,
              entry.sourceLine ?? entry.line,
              entry.attrs.slice().sort().join('|'),
            ),
          )
        )
          continue;
        add(
          'attribute-stack',
          key,
          entry.file,
          `attribute-stack: ${key} @ ${entry.file}:${entry.sourceLine ?? entry.line} requires a file-aware baseline to compare same-named scalar owners`,
          { stack: entry.attrs.join('|') },
        );
      }
      continue;
    }
    if (
      (/^(?:doc|use|field|variant) /.test(key) || hasValueBinding) &&
      (attrSignature(bindingUp) === attrSignature(bindingMine) ||
        new Set([...bindingUp, ...bindingMine].map((e) => e.scope ?? '')).size >
          1)
    ) {
      const binding = (e) =>
        JSON.stringify([
          e.attrs.slice().sort(),
          scalar ? (e.moduleScope ?? '') : (e.scope ?? ''),
          e.ordinal ?? null,
          ...(hasValueBinding ? [norm(e.value ?? '')] : []),
        ]);
      const expected = new Set(bindingUp.map(binding));
      for (const e of bindingMine) {
        if (!expected.has(binding(e))) {
          const hasDeclarationValueDrift =
            scalar &&
            e.value !== undefined &&
            bindingUp.some(
              (base) =>
                base.value !== undefined &&
                base.moduleScope === e.moduleScope &&
                (base.ordinal ?? null) === (e.ordinal ?? null) &&
                base.attrs.slice().sort().join('|') ===
                  e.attrs.slice().sort().join('|') &&
                norm(base.value) !== norm(e.value),
            );
          reportedDrifts.add(
            driftKey(
              key,
              e.file,
              e.sourceLine ?? e.line,
              e.attrs.slice().sort().join('|'),
            ),
          );
          add(
            'attribute-stack',
            key,
            e.file,
            hasDeclarationValueDrift
              ? `attribute-stack: ${key} @ ${e.file}:${e.sourceLine ?? e.line} has a different declaration value`
              : `attribute-stack: ${key} @ ${e.file}:${e.sourceLine ?? e.line} binds the attributes to a different enclosing scope or ordinal`,
            { stack: e.attrs.join('|'), position: binding(e) },
          );
        }
      }
    }
  }

  for (const [name, entries] of upFns) {
    const mine = ourFns.get(name);
    if (!mine) {
      add('fn-body', name, null, `fn-body: ${name} absent`, { body: null });
      continue;
    }
    const upCounts = new Map();
    for (const u of entries) {
      const b = u.body.join('\n');
      upCounts.set(b, (upCounts.get(b) ?? 0) + 1);
    }
    const ourCounts = new Map();
    let drifted = 0;
    for (const e of mine) {
      const b = e.body.join('\n');
      ourCounts.set(b, (ourCounts.get(b) ?? 0) + 1);
      if (!upCounts.has(b)) {
        drifted++;
        add(
          'fn-body',
          name,
          e.file,
          `fn-body: ${name} @ ${e.file}:${e.line} differs`,
          { body: sha256Hex(b) },
        );
      }
    }
    const missingBodies = [];
    let totalMissing = 0;
    for (const [b, need] of upCounts) {
      const have = ourCounts.get(b) ?? 0;
      if (have < need) {
        missingBodies.push([b, need - have]);
        totalMissing += need - have;
      }
    }
    if (totalMissing > 0 && (upCounts.size > 1 || totalMissing > drifted)) {
      for (const [b, deficit] of missingBodies) {
        const digest = sha256Hex(b);
        add(
          'fn-body',
          name,
          null,
          `fn-body: ${name} missing ${deficit}x body ${digest.slice(0, 12)}`,
          { body: digest, missing: deficit },
        );
      }
    }
    // An enclosing scope change invalidates a mapping even with an allowed
    // attribute rewrite. The other binding checks need equal attribute
    // multisets, so an attribute difference is not counted as a body change.
    if (
      new Set([...entries, ...mine].map((e) => e.scope ?? '')).size > 1 ||
      (attrSignature(entries) === attrSignature(mine) &&
        entries.length > 1 &&
        mine.length > 1)
    ) {
      const bindings = (list) =>
        list
          .map(
            (e) =>
              `${e.body.join('\n')}\0${e.attrs.slice().sort().join('|')}\0${e.scope ?? ''}`,
          )
          .sort();
      const expected = new Set(bindings(entries));
      for (const e of mine) {
        const binding = bindings([e])[0];
        if (!expected.has(binding))
          add(
            'fn-body',
            name,
            e.file,
            `fn-body: ${name} @ ${e.file}:${e.line} binds the body to a different attribute stack or enclosing scope`,
            { body: sha256Hex(binding) },
          );
      }
    }
  }

  const withImplValues = (indexed, functionsFor) =>
    new Map(
      [...indexed].map(([key, rows]) => [
        key,
        rows.map((row) => {
          if (row.end === undefined) return row;
          const members = [...functionsFor(row.file)]
            .flatMap(([name, bodies]) =>
              bodies
                .filter(
                  (body) => body.start >= row.line - 1 && body.end <= row.end,
                )
                .map(
                  (body) =>
                    `${name}\0${body.attrs.slice().sort().join('|')}\0${body.body.join('\n')}`,
                ),
            )
            .sort();
          return { ...row, value: JSON.stringify(members) };
        }),
      ]),
    );
  const upBoundValues = withImplValues(upItems, () => upFns);
  const ourBoundValues = withImplValues(ourItems, (file) =>
    ourFnIndexes.get(file),
  );
  for (const [key, rows] of upBoundValues) {
    const mine = ourBoundValues.get(key);
    if (
      !mine ||
      key.startsWith('fn ') ||
      /^(?:const|static|type) /.test(key) ||
      rows.length < 2 ||
      mine.length < 2 ||
      !mine.some((row) => row.attrs.length > 0) ||
      attrSignature(rows) !== attrSignature(mine)
    )
      continue;
    const expected = new Set(
      rows.map((row) => JSON.stringify([row.attrs.slice().sort(), row.value])),
    );
    for (const row of mine) {
      const binding = JSON.stringify([row.attrs.slice().sort(), row.value]);
      if (!expected.has(binding))
        add(
          'order',
          key,
          row.file,
          `order: ${key} @ ${row.file}:${row.line} binds declaration content to a different attribute stack`,
        );
    }
  }

  if (monolithModuleMap) {
    const expected = sourceNamespaces(monolithModuleMap);
    const actual = sourceNamespaces(moduleMap);
    const coveredDeductions = new Set();
    const signature = (mismatch) =>
      /^(?:const|static|type) /.test(mismatch.key)
        ? JSON.stringify([
            mismatch.key,
            mismatch.stack,
            mismatch.value,
            // An exemption for one actual owner must not absorb a second
            // relocated declaration merely because its content is identical.
            mismatch.position,
          ])
        : null;
    for (const mismatch of unmatchedSourceOwners(expected, actual)) {
      // With no actual declaration there is no source-module attribute drift
      // to compare; the item/body/line presence comparators already report it.
      if (!mismatch.hasCandidate) continue;
      const deduction = signature(mismatch);
      if (coveredDeductions.has(deduction)) continue;
      if (
        reportedDrifts.has(
          driftKey(
            mismatch.key,
            mismatch.file,
            mismatch.line,
            mismatch.actualStack,
          ),
        )
      )
        continue;
      if (allowed('item', mismatch.key, mismatch.actualStack, mismatch.file)) {
        // One actual declaration can absorb multiple baseline copies only
        // when their scalar declarations, apart from visibility, are identical.
        if (
          deduction !== null &&
          mismatch.hasCandidate &&
          mismatch.value !== undefined &&
          mismatch.value === mismatch.candidateValue
        )
          coveredDeductions.add(deduction);
        continue;
      }
      const hasDeclarationValueDrift =
        /^(?:const|static|type) /.test(mismatch.key) &&
        mismatch.value !== undefined &&
        mismatch.candidateValue !== undefined &&
        mismatch.value !== mismatch.candidateValue;
      add(
        'attribute-stack',
        mismatch.key,
        mismatch.file,
        hasDeclarationValueDrift
          ? `attribute-stack: ${mismatch.key} @ ${mismatch.file}:${mismatch.line} has a different declaration value`
          : `attribute-stack: ${mismatch.key} @ ${mismatch.file}:${mismatch.line} binds the attributes to a different source module`,
        { stack: mismatch.stack, position: mismatch.position },
      );
    }
  }

  const upNames = stdNames(monolithLines);
  const ourNames = new Set();
  for (const lines of moduleMap.values())
    for (const n of stdNames(lines)) ourNames.add(n);
  for (const n of upNames)
    if (!ourNames.has(n))
      add('import-name', n, null, `import-name: ${n} not imported`);

  const upSequence = new Map(tally(sequenceEntries(monolithLines, upItems)));
  for (const [file, lines] of moduleMap) {
    const sequence = new Map(
      tally(sequenceEntries(lines, ourItemIndexes.get(file))),
    );
    for (const [entry, have] of sequence) {
      const expected = upSequence.get(entry) ?? 0;
      if (have <= expected) {
        if (have === expected) upSequence.delete(entry);
        else upSequence.set(entry, expected - have);
      } else {
        add('order', entry, file, `order: ${entry} differs in ${file}`);
      }
    }
  }
  for (const [entry, missing] of upSequence)
    add('order', entry, null, `order: ${entry} missing ${missing}x`);

  const monolithOrder = orderBearing(monolithLines);
  for (const [file, lines] of moduleMap) {
    const mod = path.basename(file, '.rs');
    if (mod === 'main' || FOUNDATION.has(mod)) continue;
    const seq = orderBearing(lines);
    let cursor = 0;
    for (const l of seq) {
      let found = -1;
      for (let j = cursor; j < monolithOrder.length; j++) {
        if (monolithOrder[j] === l) {
          found = j;
          break;
        }
      }
      if (found < 0) {
        add('order', l, file, `order: ${file} line "${l}" out of sequence`);
        break;
      }
      cursor = found + 1;
    }
  }
  if (stats) {
    stats.records = records;
    stats.used = allow.filter((_, i) => used.has(i));
    stats.unused = allow.filter((_, i) => !used.has(i));
  }
  return findings;
}

export function runCli(
  argv,
  { root = repoRoot, stdout = console.log, stderr = console.error } = {},
) {
  const args = parseArgs(argv, root);
  const baseline = args.monolithDir ?? args.rev;
  const srcDir = path.join(args.crateDir, 'src');
  if (
    args.monolithDir &&
    fs.existsSync(args.monolithDir) &&
    fs.existsSync(srcDir)
  ) {
    // Containment in both directions, not equality: readSourceFiles recurses,
    // so the crate root, `src/..` and a symlink to the crate read the crate's
    // own file set, and so does an ancestor that holds no other .rs files
    // (`packages/core/vendor` in this repo). Either way the audit would
    // certify a self-comparison as clean.
    const crateReal = fs.realpathSync(srcDir);
    const baseReal = fs.realpathSync(args.monolithDir);
    const contains = (from, to) => {
      const r = path.relative(from, to);
      return (
        r === '' ||
        (r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r))
      );
    };
    if (contains(crateReal, baseReal) || contains(baseReal, crateReal))
      throw new Error(
        `--monolith-dir resolves to the crate under test (${crateReal}), a directory inside it, or an ancestor of it; pass the baseline crate's src/ directory`,
      );
  }
  const baselineFiles = args.monolithDir
    ? readSourceFiles(args.monolithDir, " (pass the crate's src/ directory)")
    : null;
  const sourceFiles = readSourceFiles(srcDir);
  if (baselineFiles) {
    const candidateFiles = new Map();
    for (const file of sourceFiles) {
      const stat = fs.lstatSync(path.join(srcDir, file), { bigint: true });
      candidateFiles.set(`${stat.dev}:${stat.ino}`, file);
    }
    for (const file of baselineFiles) {
      const stat = fs.lstatSync(path.join(args.monolithDir, file), {
        bigint: true,
      });
      const shared = candidateFiles.get(`${stat.dev}:${stat.ino}`);
      if (shared)
        throw new Error(
          `--monolith-dir and the crate source share the same file (${file} and ${shared}); pass independent source snapshots, not hard links`,
        );
    }
  }
  const monolithModuleMap = baselineFiles
    ? new Map(
        baselineFiles.map((f) => [
          f,
          fs.readFileSync(path.join(args.monolithDir, f), 'utf8').split('\n'),
        ]),
      )
    : undefined;
  const monolith = baselineFiles
    ? baselineFiles.flatMap((f) =>
        fs.readFileSync(path.join(args.monolithDir, f), 'utf8').split('\n'),
      )
    : execFileSync('git', ['show', `${args.rev}:${args.monolithPath}`], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
      }).split('\n');
  const moduleMap = new Map();
  for (const f of sourceFiles)
    moduleMap.set(f, fs.readFileSync(path.join(srcDir, f), 'utf8').split('\n'));
  // The shipped allow file excuses deliberate post-split rewrites against the
  // pre-split monolith; applying it to a crate-to-crate --monolith-dir reverse
  // run would silently waive an upstream edit on an exempted item.
  const allow = args.monolithDir ? loadReverseAllow(root) : loadAllow(root);
  const stats = {};
  const findings = audit({
    monolithLines: monolith,
    moduleMap,
    monolithModuleMap,
    allow,
    stats,
  });
  if (args.json) {
    // Line-free records so two trees compare exactly despite line shifts.
    stdout(
      JSON.stringify(
        { findings: stats.records, used: stats.used, unused: stats.unused },
        null,
        2,
      ),
    );
    return findings.length ? 1 : 0;
  }
  if (findings.length) {
    stderr(`session-scan split audit: ${findings.length} difference(s)`);
    for (const f of findings) stderr(`  ${f}`);
    for (const u of stats.unused)
      stderr(`  unused allow entry: ${JSON.stringify(u)}`);
    return 1;
  }
  for (const u of stats.unused)
    stderr(`unused allow entry: ${JSON.stringify(u)}`);
  stdout(
    `session-scan split audit: clean (${moduleMap.size} modules vs ${baseline}, ${stats.used.length} reasoned exemption(s) applied${stats.unused.length ? `, ${stats.unused.length} unused` : ''})`,
  );
  return 0;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  process.exitCode = runCli(process.argv.slice(2));
