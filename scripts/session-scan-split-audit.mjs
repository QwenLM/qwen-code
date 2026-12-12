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
const ITEM_RE = new RegExp(
  `^(\\s*)${VIS_RE}${MOD_RE}(fn|const|static|struct|enum|type|mod|trait|impl|union|macro_rules!)\\s+((?:r#)?[A-Za-z0-9_]+)`,
);
const FN_RE = new RegExp(
  `^(\\s*)${VIS_RE}${MOD_RE}fn\\s+((?:r#)?[A-Za-z0-9_]+)\\s*(<[^>]*>)?\\(`,
);
const FN_START_RE = new RegExp(`^\\s*${VIS_RE}${MOD_RE}fn\\b`);
const FIELD_RE = new RegExp(`^\\s*${VIS_RE}((?:r#)?[A-Za-z0-9_]+)\\s*:(?!:)`);
const VARIANT_RE = /^\s*((?:r#)?[A-Za-z0-9_]+)\s*(?:[,({=]|$)/;
const TUPLE_FIELD_RE = new RegExp(`^\\s*${VIS_RE}[A-Za-z0-9_:<>, &\\[\\]()]`);

// Blank out comment spans in place so every column index still addresses the
// original line. Rust block comments nest and span lines; a `}` inside one is
// not a delimiter, and an unbalanced one must not pop or pin a container.
// `///` doc lines are kept verbatim because the attribute-stack comparator
// compares them; only non-doc `//` tails are blanked.
function maskComments(lines) {
  let depth = 0;
  // String state spans lines: resetting it per line let a multi-line string's
  // content line `}` read as the body's closing brace, truncating fnBodies and
  // hiding every later statement-level attribute swap from all comparators.
  let inStr = false;
  let esc = false;
  let rawHashes = -1;
  return lines.map((line) => {
    if (
      depth === 0 &&
      !inStr &&
      rawHashes < 0 &&
      line.trimStart().startsWith('///')
    )
      return line;
    const out = [...line];
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (depth > 0) {
        if (ch === '/' && line[i + 1] === '*') {
          depth++;
          out[i] = ' ';
          out[i + 1] = ' ';
          i++;
        } else if (ch === '*' && line[i + 1] === '/') {
          depth--;
          out[i] = ' ';
          out[i + 1] = ' ';
          i++;
        } else out[i] = ' ';
        continue;
      }
      if (rawHashes >= 0) {
        out[i] = ' ';
        if (
          ch === '"' &&
          line.slice(i + 1, i + 1 + rawHashes) === '#'.repeat(rawHashes)
        ) {
          for (let k = 1; k <= rawHashes; k++) out[i + k] = ' ';
          i += rawHashes;
          rawHashes = -1;
        }
        continue;
      }
      if (inStr) {
        out[i] = ' ';
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === 'r' && /^(?:b)?r#*"/.test(line.slice(i))) {
        const m = line.slice(i).match(/^(?:b)?r(#*)"/);
        rawHashes = m[1].length;
        // Blank the opening quote too. Leaving it in place re-examined it as
        // the close, which is vacuously true for a hashes-less raw string and
        // inverted string parity for the rest of the file.
        for (let k = 0; k <= rawHashes + 1; k++) out[i + k] = ' ';
        i += rawHashes + 1;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        out[i] = ' ';
        continue;
      }
      if (ch === "'") {
        if (line[i + 1] === '\\' && line[i + 3] === "'") i += 3;
        else if (line[i + 2] === "'") i += 2;
        continue;
      }
      if (ch === '/' && line[i + 1] === '*') {
        depth++;
        out[i] = ' ';
        out[i + 1] = ' ';
        i++;
        continue;
      }
      if (ch === '/' && line[i + 1] === '/') {
        for (let k = i; k < line.length; k++) out[k] = ' ';
        break;
      }
    }
    // A trailing backslash consumes the newline itself in Rust (a string
    // continuation), so the escape never survives the line end. Carrying it
    // made the next line's closing quote read as escaped and blanked the file.
    esc = false;
    return out.join('');
  });
}

// Blank a balanced generic group so `impl<T: AsRef<[u8]>> Foo for T` reaches
// its name; a non-nesting `<[^>]*>` stops at the inner `>` and loses the item.
function maskGenerics(line) {
  const out = [...line];
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '<' || !/[A-Za-z0-9_]/.test(line[i - 1] ?? '')) continue;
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

// `base` is the depth already accumulated by a declaration header on earlier
// lines. `top` reports the first delimiter that sits at the header's own top
// level, which is what separates a body opener from a brace/paren group that
// merely appears inside the header (`Assert<{ 4 > 0 }>: True`, `T: Fn(u32)`).
function scanCodeLine(line, base) {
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
    } else if (ch === '{') {
      if (atTop && top.brace === null) top.brace = i;
      braces++;
    } else if (ch === '}') {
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
      if (b0 + braces === 0) angleBrackets++;
    } else if (ch === '>' && line[i - 1] !== '-') {
      // The `>` of `->` closes nothing: counting it nets a wrapped
      // `fn() -> HashMap<` tuple field to depth 0, so its continuation lines
      // would be recorded as positional fields.
      if (b0 + braces === 0) angleBrackets--;
    } else if (ch === '[') {
      squareBrackets++;
    } else if (ch === ']') {
      squareBrackets--;
    } else if (ch === ';') {
      if (atTop && top.semi === null) top.semi = i;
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
      !/[A-Za-z0-9_]/.test(line[i + 5] ?? '')
    ) {
      top.where = i;
      i += 4;
    }
  }
  return { braces, parens, angleBrackets, squareBrackets, top };
}

// Declarations (top-level, nested, struct/union fields, enum variants) with
// their attached attribute AND doc-comment stack. Dropping or swapping a `///`
// contract comment is as much a port slip as dropping a `#[cfg]` gate.
function items(lines) {
  const code = maskComments(lines);
  const decl = code.map(maskGenerics);
  const out = new Map();
  let stack = [];
  let pending = null;
  const containers = [];
  let tupleIdx = 0;
  const record = (key, line, indent) => {
    const arr = out.get(key) ?? [];
    arr.push({ attrs: stack.slice(), line, indent });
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
    containers.push({ kind, name, braces, parens, delim, payloadDepth: 0 });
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
  // Balance the attribute's own brackets rather than looking for a trailing
  // `]`: `#[cfg(unix)] // guard` and `#[cfg(test)] mod tests {` both carry code
  // after the close, and swallowing it would unindex everything that follows.
  const attrClose = (text, start) => {
    let bal = start;
    for (let k = 0; k < text.length; k++) {
      if (text[k] === '[') bal++;
      else if (text[k] === ']') {
        bal--;
        if (bal === 0) return { bal, close: k };
      }
    }
    return { bal, close: -1 };
  };
  for (let i = 0; i < lines.length; i++) {
    let cur = lines[i];
    let curCode = code[i];
    let curDecl = decl[i];
    let l = cur.trim();
    // Detect attributes on the masked line: a block-commented-out attribute's
    // raw text also starts with `#[`, and entering the continuation loop on it
    // eats the rest of the file. The loop is re-entrant because two attributes
    // may share one line — replaying ` #[allow(dead_code)]` as if it were a
    // declaration discarded the stack it had just recorded.
    while (curCode.trim().startsWith('#[')) {
      let text = l;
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
        text += ' ' + lines[j].trim();
      }
      stack.push(text.replace(/\s+/g, ' '));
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
      cur = lines[j].slice(close + 1);
      curCode = rem;
      curDecl = maskGenerics(rem);
      l = cur.trim();
    }
    if (!curCode.trim()) continue;
    if (l.startsWith('///')) {
      stack.push(l);
      continue;
    }
    // Plain `//` section/boilerplate comments differ legitimately between a
    // monolith and a module; their presence is covered by the line multiset.
    if (l.startsWith('//')) continue;

    // A declaration whose body opener has not appeared yet is resolved before
    // the enclosing container is examined: an enum variant's `{` or `(` may sit
    // on a later line, and those lines still belong to the variant's header.
    if (pending) {
      const s = scanCodeLine(curCode, pending.depth);
      const pIdx = parenOpener(s.top, pending.sawWhere);
      if (s.top.brace !== null) {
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
      if (s.top.semi !== null) {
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
            record(`variant ${name}`, i + 1, '');
            const s = scanCodeLine(curCode);
            const pIdx = parenOpener(s.top, false);
            if (s.top.brace !== null) {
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
            record(`field ${container.name}::${fm[1]}`, i + 1, '');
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
            record(`field ${container.name}::${tupleIdx++}`, i + 1, '');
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

    const m = curDecl.match(ITEM_RE);
    if (m) {
      record(`${m[2]} ${m[3]}`, i + 1, m[1]);
      if (m[2] === 'struct' || m[2] === 'enum' || m[2] === 'union') {
        // Scan only what follows the item name: parentheses in a `pub(...)`
        // visibility group are not the tuple-struct body.
        const rest = curCode.slice(m.index + m[0].length);
        const s = scanCodeLine(rest);
        const pIdx = parenOpener(s.top, false);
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

// Ordered function bodies, bounded by brace depth in masked code, so comments,
// incidental indentation and nested blocks cannot move the boundary.
function fnBodies(lines) {
  const code = maskComments(lines);
  const decl = code.map(maskGenerics);
  const out = new Map();
  for (let i = 0; i < lines.length; i++) {
    const m =
      decl[i].match(FN_RE) ??
      (FN_START_RE.test(decl[i])
        ? `${decl[i]} ${decl[i + 1] ?? ''}`.match(FN_RE)
        : null);
    if (!m) continue;
    // Body-vs-declaration is a lexical property, not a textual one: a trailing
    // comment must not turn a one-liner into a multi-line body, and a wrapped
    // bodyless signature must not swallow the next function.
    let j = i;
    // Only a top-level `{` opens the body. `fn f() -> [u8; { N }]` carries a
    // balanced const-generic group on the signature line, and counting it left
    // the real body unindexed for every comparator.
    const sig = scanCodeLine(code[i]);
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
        if (s.top.brace !== null) {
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
      if (sawSemi && (k === i || scanCodeLine(code[k]).braces <= 0)) {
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
      const body = lines.slice(i, j).map(norm);
      const arr = out.get(m[2]) ?? [];
      arr.push({ body, line: i + 1 });
      out.set(m[2], arr);
      i = j - 1;
    }
  }
  return out;
}

function stdNames(lines) {
  const names = new Set();
  const re = /^use (std|core)::([^;]+);/gm;
  let m;
  const text = lines.join('\n');
  while ((m = re.exec(text))) {
    const spec = m[2];
    const brace = spec.match(/\{([^}]*)\}/);
    if (brace) {
      const prefix = spec.slice(0, spec.indexOf('{'));
      for (const part of brace[1].split(',')) {
        const p = part.trim();
        if (p) names.add(`${m[1]}::${prefix}${p}`);
      }
    } else names.add(`${m[1]}::${spec.trim()}`);
  }
  return names;
}

// Drop import blocks and attribute lines: both are covered by other checks, and
// highly repeated `#[cfg(unix)]` lines would otherwise match greedily far ahead.
function orderBearing(lines) {
  const out = [];
  let inImport = false;
  let inAttr = false;
  for (const raw of lines) {
    const l = norm(raw);
    if (inAttr) {
      if (l.endsWith(']')) inAttr = false;
      continue;
    }
    if (l.startsWith('#[')) {
      if (!l.endsWith(']')) inAttr = true;
      continue;
    }
    if (inImport) {
      if (l.endsWith(';')) inImport = false;
      continue;
    }
    if (/^use /.test(l)) {
      if (!l.endsWith(';')) inImport = true;
      continue;
    }
    if (l === '' || l.startsWith('//') || l === '}') continue;
    out.push(l);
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
  line: new Set(['kind', 'key', 'reason']),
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
    const known = ALLOWED_KEYS[a.kind];
    for (const k of Object.keys(a))
      if (!known.has(k))
        throw new Error(`unknown allow field "${k}": ${JSON.stringify(a)}`);
  }
  return allow;
}

export function audit({ monolithLines, moduleMap, allow = [], stats }) {
  validateAllow(allow);
  // Deliberate post-migration corrections are exempted by an explicit, reasoned
  // entry; everything else still has to match the monolith byte for byte.
  const used = new Set();
  const allowed = (kind, key, stack, file) => {
    for (const [i, a] of allow.entries()) {
      if (a.kind !== kind || a.key !== key) continue;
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
  const up = tally(monolithLines);
  const ourLines = [...moduleMap.values()].flat();
  const our = tally(ourLines);
  for (const [k, n] of up) {
    const have = our.get(k) ?? 0;
    // Import statements are redistributed across modules by design.
    if (have < n && !/^use (std|core)::/.test(k) && !allowed('line', k))
      add(
        'line-multiset',
        k,
        null,
        `line-multiset: missing ${n - have}x "${k}"`,
        { missing: n - have },
      );
  }

  const upItems = items(monolithLines);
  const ourItems = new Map();
  for (const [file, lines] of moduleMap) {
    for (const [k, v] of items(lines)) {
      const arr = ourItems.get(k) ?? [];
      for (const e of v) arr.push({ ...e, file });
      ourItems.set(k, arr);
    }
  }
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
          add(
            'attribute-stack',
            key,
            e.file,
            `attribute-stack: ${key} @ ${e.file}:${e.line} differs`,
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
  }

  const upFns = fnBodies(monolithLines);
  const ourFns = new Map();
  for (const [file, lines] of moduleMap) {
    for (const [k, v] of fnBodies(lines)) {
      const arr = ourFns.get(k) ?? [];
      for (const e of v) arr.push({ ...e, file });
      ourFns.set(k, arr);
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
  }

  const upNames = stdNames(monolithLines);
  const ourNames = new Set();
  for (const lines of moduleMap.values())
    for (const n of stdNames(lines)) ourNames.add(n);
  for (const n of upNames)
    if (!ourNames.has(n))
      add('import-name', n, null, `import-name: ${n} not imported`);

  for (const [file, lines] of moduleMap) {
    const mod = path.basename(file, '.rs');
    if (mod === 'main' || FOUNDATION.has(mod)) continue;
    const seq = orderBearing(lines);
    let cursor = 0;
    for (const l of seq) {
      let found = -1;
      for (let j = cursor; j < monolithLines.length; j++) {
        if (norm(monolithLines[j]) === l) {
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
    const crateReal = fs.realpathSync(args.crateDir);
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
  const monolith = args.monolithDir
    ? readSourceFiles(
        args.monolithDir,
        " (pass the crate's src/ directory)",
      ).flatMap((f) =>
        fs.readFileSync(path.join(args.monolithDir, f), 'utf8').split('\n'),
      )
    : execFileSync('git', ['show', `${args.rev}:${args.monolithPath}`], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
      }).split('\n');
  const moduleMap = new Map();
  for (const f of readSourceFiles(srcDir))
    moduleMap.set(f, fs.readFileSync(path.join(srcDir, f), 'utf8').split('\n'));
  // The shipped allow file excuses deliberate post-split rewrites against the
  // pre-split monolith; applying it to a crate-to-crate --monolith-dir reverse
  // run would silently waive an upstream edit on an exempted item.
  const allow = args.monolithDir ? loadReverseAllow(root) : loadAllow(root);
  const stats = {};
  const findings = audit({ monolithLines: monolith, moduleMap, allow, stats });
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
