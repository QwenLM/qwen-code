/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// Mechanical fidelity gate for the session-scan monolith -> Cargo module split.
// The monolith only exists in git history, so it is taken as a revision.
//
//   node scripts/session-scan-split-audit.mjs --monolith <rev> [--crate-dir <path>]
//
// Exits non-zero when any of the five comparisons reports a difference.

import { execFileSync } from 'node:child_process';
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

function parseArgs(argv) {
  const out = {
    crateDir: path.join(repoRoot, 'packages/core/vendor/session-scan'),
    monolithPath: DEFAULT_MONOLITH_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--monolith') out.rev = argv[++i];
    else if (a === '--crate-dir') out.crateDir = path.resolve(argv[++i]);
    else if (a === '--monolith-path') out.monolithPath = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.rev) throw new Error('--monolith <git-rev> is required');
  return out;
}

// Top-level items with their attached attribute AND doc-comment stack. Dropping
// a `///` contract comment is as much a port slip as dropping a `#[cfg]` gate.
function items(lines) {
  const out = new Map();
  let stack = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l.startsWith('#[')) {
      let text = l;
      let j = i;
      while (!text.endsWith(']') && j + 1 < lines.length)
        text += ' ' + lines[++j].trim();
      stack.push(text.replace(/\s+/g, ' '));
      i = j;
      continue;
    }
    if (l.startsWith('///')) {
      stack.push(l);
      continue;
    }
    // Plain `//` section/boilerplate comments differ legitimately between a
    // monolith and a module; their presence is covered by the line multiset.
    if (l.startsWith('//')) continue;
    const m = lines[i].match(
      /^(\s*)(?:pub(?:\(crate\))?\s+)?(?:unsafe\s+)?(?:const\s+)?(fn|const|static|struct|enum|type|mod|trait|impl)\s+([A-Za-z0-9_]+)/,
    );
    if (m) {
      const key = `${m[2]} ${m[3]}`;
      const arr = out.get(key) ?? [];
      arr.push({ attrs: stack.slice(), line: i + 1, indent: m[1] });
      out.set(key, arr);
      stack = [];
    } else if (l !== '') {
      stack = [];
    }
  }
  return out;
}

// Ordered function bodies, bounded by the closing brace at the signature's own
// indentation so braces inside string literals cannot move the boundary.
function fnBodies(lines) {
  const out = new Map();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(
      /^(\s*)(?:pub(?:\(crate\))?\s+)?(?:unsafe\s+)?fn\s+([A-Za-z0-9_]+)\s*(<[^>]*>)?\(/,
    );
    if (!m) continue;
    const close = m[1] + '}';
    let j = i + 1;
    while (j < lines.length && lines[j] !== close) j++;
    if (j >= lines.length) continue;
    const body = lines.slice(i, j + 1).map(norm);
    const arr = out.get(m[2]) ?? [];
    arr.push({ body, line: i + 1 });
    out.set(m[2], arr);
    i = j;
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

export function validateAllow(allow) {
  for (const a of allow) {
    if (!a.kind || !a.key || !a.reason)
      throw new Error(
        `allow entry needs kind, key and reason: ${JSON.stringify(a)}`,
      );
    if (!ALLOW_KINDS.has(a.kind))
      throw new Error(`unknown allow kind: ${JSON.stringify(a)}`);
    // An item exemption must name the exact stack it excuses, otherwise it
    // would waive every future attribute/doc drift on that item.
    if (a.kind === 'item' && typeof a.stack !== 'string')
      throw new Error(`item allow entry needs a stack: ${JSON.stringify(a)}`);
  }
  return allow;
}

export function audit({ monolithLines, moduleMap, allow = [] }) {
  validateAllow(allow);
  // Deliberate post-migration corrections are exempted by an explicit, reasoned
  // entry; everything else still has to match the monolith byte for byte.
  const allowed = (kind, key, stack) =>
    allow.some(
      (a) =>
        a.kind === kind &&
        a.key === key &&
        (kind !== 'item' || a.stack === stack),
    );
  const findings = [];
  const up = tally(monolithLines);
  const ourLines = [...moduleMap.values()].flat();
  const our = tally(ourLines);
  for (const [k, n] of up) {
    const have = our.get(k) ?? 0;
    // Import statements are redistributed across modules by design.
    if (have < n && !/^use (std|core)::/.test(k) && !allowed('line', k))
      findings.push(`line-multiset: missing ${n - have}x "${k.slice(0, 90)}"`);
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
      findings.push(`attribute-stack: item ${key} absent`);
      continue;
    }
    const upStacks = entries.map((e) => e.attrs.join('|'));
    for (const e of mine) {
      const stack = e.attrs.join('|');
      if (!upStacks.includes(stack) && !allowed('item', key, stack))
        findings.push(`attribute-stack: ${key} @ ${e.file}:${e.line} differs`);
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
      findings.push(`fn-body: ${name} absent`);
      continue;
    }
    for (const e of mine) {
      if (!entries.some((u) => u.body.join('\n') === e.body.join('\n')))
        findings.push(`fn-body: ${name} @ ${e.file}:${e.line} differs`);
    }
  }

  const upNames = stdNames(monolithLines);
  const ourNames = new Set();
  for (const lines of moduleMap.values())
    for (const n of stdNames(lines)) ourNames.add(n);
  for (const n of upNames)
    if (!ourNames.has(n)) findings.push(`import-name: ${n} not imported`);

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
        findings.push(
          `order: ${file} line "${l.slice(0, 80)}" out of sequence`,
        );
        break;
      }
      cursor = found + 1;
    }
  }
  return findings;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const monolith = execFileSync(
    'git',
    ['show', `${args.rev}:${args.monolithPath}`],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    },
  ).split('\n');
  const srcDir = path.join(args.crateDir, 'src');
  const moduleMap = new Map();
  for (const f of fs
    .readdirSync(srcDir)
    .filter((f) => f.endsWith('.rs'))
    .sort())
    moduleMap.set(f, fs.readFileSync(path.join(srcDir, f), 'utf8').split('\n'));
  const allowPath = path.join(
    repoRoot,
    'scripts/session-scan-split-audit.allow.json',
  );
  const allow = validateAllow(
    fs.existsSync(allowPath)
      ? JSON.parse(fs.readFileSync(allowPath, 'utf8'))
      : [],
  );
  const findings = audit({ monolithLines: monolith, moduleMap, allow });
  if (findings.length) {
    console.error(`session-scan split audit: ${findings.length} difference(s)`);
    for (const f of findings.slice(0, 40)) console.error(`  ${f}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `session-scan split audit: clean (${moduleMap.size} modules vs ${args.rev}, ${allow.length} reasoned exemption(s))`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
