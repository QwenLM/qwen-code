/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  audit,
  loadAllow,
  runCli,
  validateAllow,
} from '../session-scan-split-audit.mjs';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

// A minimal monolith and its faithful two-module split. The foundation module
// carries the shared helpers; the capability module carries two subcommands so
// cross-function reordering is observable. Multi-line `use` blocks and attribute
// stacks mirror the real crate, exercising the filter's continuation states.
const MONOLITH = [
  'use std::fs;',
  'use std::{',
  '    io::Write,',
  '    path::Path,',
  '};',
  '',
  '/// Parses a strict ISO-8601 timestamp; callers fall back to V8 Date.parse.',
  '#[inline]',
  'fn parse_ts(s: &str) -> Option<i64> {',
  '    let _ = s;',
  '    None',
  '}',
  '',
  '#[cfg(any(',
  '    test,',
  '    not(any(target_arch = "x86_64"))',
  '))]',
  '#[inline(always)]',
  'fn scalar_mask(x: u64) -> bool {',
  '    x != 0',
  '}',
  '',
  '#[cfg(any(',
  '    test,',
  '    not(any(target_arch = "x86_64"))',
  '))]',
  'fn cmd_scan(dir: &str) -> usize {',
  '    let _ = parse_ts(dir);',
  '    dir.len()',
  '}',
  '',
  'fn cmd_other(n: usize) -> usize {',
  '    n + 1',
  '}',
  '',
  'fn main() {',
  '    let _ = cmd_scan("x");',
  '}',
].join('\n');

const IMPORTS = [
  'use std::fs;',
  'use std::{',
  '    io::Write,',
  '    path::Path,',
  '};',
].join('\n');

const SCAN_ATTR = [
  '#[cfg(any(',
  '    test,',
  '    not(any(target_arch = "x86_64"))',
  '))]',
].join('\n');

const FOUNDATION = [
  '// Copyright 2026 Qwen Team',
  '// SPDX-License-Identifier: Apache-2.0',
  '',
  IMPORTS,
  '',
  '/// Parses a strict ISO-8601 timestamp; callers fall back to V8 Date.parse.',
  '#[inline]',
  'pub(crate) fn parse_ts(s: &str) -> Option<i64> {',
  '    let _ = s;',
  '    None',
  '}',
  '',
  SCAN_ATTR,
  '#[inline(always)]',
  'pub(crate) fn scalar_mask(x: u64) -> bool {',
  '    x != 0',
  '}',
].join('\n');

const SCAN_FN = [
  SCAN_ATTR,
  'pub(crate) fn cmd_scan(dir: &str) -> usize {',
  '    let _ = parse_ts(dir);',
  '    dir.len()',
  '}',
].join('\n');

const OTHER_FN = [
  'pub(crate) fn cmd_other(n: usize) -> usize {',
  '    n + 1',
  '}',
].join('\n');

const CAPABILITY = [
  '// Copyright 2026 Qwen Team',
  '// SPDX-License-Identifier: Apache-2.0',
  '',
  IMPORTS,
  // Multi-line on purpose: the continuation line does not exist in the monolith,
  // so a filter that fails to skip it misaligns the order cursor immediately.
  'use crate::json::{',
  '    parse_ts, scalar_mask,',
  '};',
  '',
  SCAN_FN,
  '',
  OTHER_FN,
].join('\n');

const MAIN = [
  'mod json;',
  'mod catalog;',
  '',
  'use catalog::cmd_scan;',
  '',
  'fn main() {',
  '    let _ = cmd_scan("x");',
  '}',
].join('\n');

const modules = (overrides = {}) =>
  new Map(
    Object.entries({
      'json.rs': FOUNDATION,
      'catalog.rs': CAPABILITY,
      'main.rs': MAIN,
      ...overrides,
    }).map(([k, v]) => [k, v.split('\n')]),
  );

const run = (overrides, allow) =>
  audit({
    monolithLines: MONOLITH.split('\n'),
    moduleMap: modules(overrides),
    allow,
  });

describe('session-scan split audit', () => {
  it('reports a faithful split as clean', () => {
    expect(run()).toEqual([]);
  });

  it('catches a dropped multi-line #[cfg] gate', () => {
    const broken = FOUNDATION.replace(SCAN_ATTR + '\n', '');
    expect(broken).not.toBe(FOUNDATION);
    const findings = run({ 'json.rs': broken });
    expect(
      findings.some((f) => f.startsWith('attribute-stack: fn scalar_mask')),
    ).toBe(true);
  });

  it('catches a dropped #[inline] hint', () => {
    const broken = FOUNDATION.replace(
      '#[inline]\npub(crate) fn parse_ts',
      'pub(crate) fn parse_ts',
    );
    expect(broken).not.toBe(FOUNDATION);
    const findings = run({ 'json.rs': broken });
    expect(
      findings.some((f) => f.startsWith('attribute-stack: fn parse_ts')),
    ).toBe(true);
  });

  it('catches a dropped /// contract comment', () => {
    const broken = FOUNDATION.replace(
      '/// Parses a strict ISO-8601 timestamp; callers fall back to V8 Date.parse.\n',
      '',
    );
    expect(broken).not.toBe(FOUNDATION);
    const findings = run({ 'json.rs': broken });
    expect(
      findings.some((f) => f.startsWith('attribute-stack: fn parse_ts')),
    ).toBe(true);
  });

  it('catches a /// comment left attached to the wrong item', () => {
    // The real slip this gate exists for: the contract comment migrates to a
    // neighbouring function while both lines still exist somewhere in the tree.
    const doc =
      '/// Parses a strict ISO-8601 timestamp; callers fall back to V8 Date.parse.';
    const brokenFoundation = FOUNDATION.replace(doc + '\n', '');
    const brokenCapability = CAPABILITY.replace(
      'pub(crate) fn cmd_scan(',
      doc + '\npub(crate) fn cmd_scan(',
    );
    const findings = run({
      'json.rs': brokenFoundation,
      'catalog.rs': brokenCapability,
    });
    expect(findings.some((f) => f.includes('parse_ts'))).toBe(true);
    expect(findings.some((f) => f.includes('cmd_scan'))).toBe(true);
  });

  it('catches a reordered function body', () => {
    const broken = CAPABILITY.replace(
      '    let _ = parse_ts(dir);\n    dir.len()',
      '    dir.len()\n    let _ = parse_ts(dir);',
    );
    expect(broken).not.toBe(CAPABILITY);
    expect(
      run({ 'catalog.rs': broken }).some((f) => f.startsWith('fn-body:')),
    ).toBe(true);
  });

  it('catches two whole functions swapped, which fn-body and the multiset miss', () => {
    const swapped = CAPABILITY.replace(
      SCAN_FN + '\n\n' + OTHER_FN,
      OTHER_FN + '\n\n' + SCAN_FN,
    );
    expect(swapped).not.toBe(CAPABILITY);
    const findings = run({ 'catalog.rs': swapped });
    expect(findings.some((f) => f.startsWith('order:'))).toBe(true);
    expect(findings.some((f) => f.startsWith('fn-body:'))).toBe(false);
    expect(findings.some((f) => f.startsWith('line-multiset:'))).toBe(false);
  });

  it('catches a missing std import and a missing line', () => {
    // The name check is global, so the import must disappear from every module.
    const findings = run({
      'json.rs': FOUNDATION.replace('use std::fs;\n', ''),
      'catalog.rs': CAPABILITY.replace('use std::fs;\n', ''),
    });
    expect(findings.some((f) => f.startsWith('import-name:'))).toBe(true);
    const gone = run({
      'catalog.rs': CAPABILITY.replace('    dir.len()\n', ''),
    });
    expect(gone.some((f) => f.startsWith('line-multiset:'))).toBe(true);
  });

  it('exempts only the exact reasoned entry, not its neighbours', () => {
    const doc =
      '/// Parses a strict ISO-8601 timestamp; callers fall back to V8 Date.parse.';
    const broken = FOUNDATION.replace(doc + '\n', '');
    const allow = [{ kind: 'line', key: doc, reason: 'deliberate rewrite' }];
    // The line exemption alone does not cover the attribute-stack finding.
    const findings = run({ 'json.rs': broken }, allow);
    expect(findings.some((f) => f.startsWith('line-multiset:'))).toBe(false);
    expect(
      findings.some((f) => f.startsWith('attribute-stack: fn parse_ts')),
    ).toBe(true);
    // An unrelated loss is still reported while the exemption is in force.
    const other = run(
      {
        'json.rs': broken.replace(
          '#[inline]\npub(crate) fn parse_ts',
          'pub(crate) fn parse_ts',
        ),
      },
      allow,
    );
    expect(other.some((f) => f.startsWith('line-multiset:'))).toBe(true);
  });

  it('exempts an item only for the exact stack it names, not for later drift', () => {
    const doc =
      '/// Parses a strict ISO-8601 timestamp; callers fall back to V8 Date.parse.';
    const rewritten = FOUNDATION.replace(doc, '/// Rewritten contract.');
    const allow = [
      { kind: 'line', key: doc, reason: 'deliberate rewrite' },
      {
        kind: 'item',
        key: 'fn parse_ts',
        file: 'json.rs',
        stack: '/// Rewritten contract.|#[inline]',
        reason: 'the same deliberate rewrite',
      },
    ];
    expect(run({ 'json.rs': rewritten }, allow)).toEqual([]);
    // Further drift on the very same item must still be reported.
    const drifted = rewritten.replace(
      '#[inline]\npub(crate) fn parse_ts',
      '#[inline(always)]\npub(crate) fn parse_ts',
    );
    expect(drifted).not.toBe(rewritten);
    const findings = run({ 'json.rs': drifted }, allow);
    expect(
      findings.some((f) => f.startsWith('attribute-stack: fn parse_ts')),
    ).toBe(true);
  });

  it('rejects allow kinds no comparator reads, and item entries without a stack', () => {
    expect(() =>
      validateAllow([{ kind: 'fn-body', key: 'x', reason: 'y' }]),
    ).toThrow(/unknown allow kind/);
    expect(() =>
      validateAllow([{ kind: 'items', key: 'x', reason: 'y' }]),
    ).toThrow(/unknown allow kind/);
    expect(() =>
      validateAllow([{ kind: 'item', key: 'fn parse_ts', reason: 'y' }]),
    ).toThrow(/needs a stack/);
    expect(() => validateAllow([{ kind: 'line', key: 'x' }])).toThrow(
      /needs kind, key and reason/,
    );
    // The line matcher never reads these, so accepting them would let an
    // author believe a crate-wide waiver is scoped to one module.
    expect(() =>
      validateAllow([{ kind: 'line', key: 'x', file: 'json.rs', reason: 'y' }]),
    ).toThrow(/cannot name a stack or file/);
    expect(() =>
      validateAllow([{ kind: 'line', key: 'x', stack: 's', reason: 'y' }]),
    ).toThrow(/cannot name a stack or file/);
    expect(() => validateAllow({})).toThrow(/must be an array/);
    expect(() => validateAllow([null])).toThrow(/must be an object/);
    expect(() =>
      validateAllow([{ kind: 'line', key: 42, reason: 'y' }]),
    ).toThrow(/needs kind, key and reason/);
    expect(() =>
      validateAllow([
        { kind: 'item', key: 'fn parse_ts', stack: 's', file: '', reason: 'y' },
      ]),
    ).toThrow(/needs a file/);
    expect(() =>
      validateAllow([
        { kind: 'line', key: 'x', reason: 'y', files: ['json.rs'] },
      ]),
    ).toThrow(/unknown allow field "files"/);
    expect(() =>
      audit({
        monolithLines: MONOLITH.split('\n'),
        moduleMap: modules(),
        allow: [{ kind: 'order', key: 'x', reason: 'y' }],
      }),
    ).toThrow(/unknown allow kind/);
  });

  it('scopes an item exemption to its module, not to every same-named item', () => {
    // Item names are crate-wide: two modules can both define `fn dup`.
    const mono = ['/// doc', '#[inline]', 'fn dup() {}'].join('\n');
    const good = ['/// doc', '#[inline]', 'pub(crate) fn dup() {}'].join('\n');
    const rewritten = good.replace('/// doc', '/// rewritten');
    // The other module carries the *identical* rewritten stack, so only the
    // exemption's `file` can tell the two apart.
    const leaked = rewritten;
    const allow = [
      {
        kind: 'item',
        key: 'fn dup',
        file: 'json.rs',
        stack: '/// rewritten|#[inline]',
        reason: 'deliberate rewrite in json.rs only',
      },
      { kind: 'line', key: '/// doc', reason: 'same rewrite' },
    ];
    const map = (sha) =>
      new Map([
        ['json.rs', rewritten.split('\n')],
        ['sha256.rs', sha.split('\n')],
      ]);
    // The exempted module's rewrite is accepted...
    expect(
      audit({ monolithLines: mono.split('\n'), moduleMap: map(good), allow }),
    ).toEqual([]);
    // ...but the identical stack drift in the OTHER module is still reported.
    const findings = audit({
      monolithLines: mono.split('\n'),
      moduleMap: map(leaked),
      allow,
    });
    expect(
      findings.some((f) => f.startsWith('attribute-stack: fn dup @ sha256.rs')),
    ).toBe(true);
    expect(() =>
      validateAllow([{ kind: 'item', key: 'fn dup', stack: 's', reason: 'r' }]),
    ).toThrow(/needs a file/);
  });

  it('loads the shipped allow file and reports entries that match nothing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-allow-'));
    try {
      expect(loadAllow(root)).toEqual([]);
      const dir = path.join(root, 'scripts');
      fs.mkdirSync(dir);
      const entry = { kind: 'line', key: 'x', reason: 'r' };
      fs.writeFileSync(
        path.join(dir, 'session-scan-split-audit.allow.json'),
        JSON.stringify([entry]),
      );
      expect(loadAllow(root)).toEqual([entry]);
      fs.writeFileSync(
        path.join(dir, 'session-scan-split-audit.allow.json'),
        JSON.stringify([{ kind: 'fn-body', key: 'x', reason: 'r' }]),
      );
      expect(() => loadAllow(root)).toThrow(/unknown allow kind/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }

    // An entry that matches nothing must be surfaced, not counted as applied.
    const stats = {};
    audit({
      monolithLines: MONOLITH.split('\n'),
      moduleMap: modules(),
      allow: [{ kind: 'line', key: '/// nothing matches this', reason: 'r' }],
      stats,
    });
    expect(stats.used).toEqual([]);
    expect(stats.unused).toHaveLength(1);
    expect(stats.records).toEqual([]);
  });

  it('records the applied exemption and a line-free record for what differs', () => {
    const doc =
      '/// Parses a strict ISO-8601 timestamp; callers fall back to V8 Date.parse.';
    const item = {
      kind: 'item',
      key: 'fn parse_ts',
      file: 'json.rs',
      stack: '/// Rewritten contract.|#[inline]',
      reason: 'deliberate rewrite',
    };
    const stats = {};
    const findings = audit({
      monolithLines: MONOLITH.split('\n'),
      moduleMap: modules({
        'json.rs': FOUNDATION.replace(doc, '/// Rewritten contract.'),
      }),
      allow: [item],
      stats,
    });
    // The rewritten stack is exempted; the monolith's doc line is still gone.
    expect(findings).toEqual([`line-multiset: missing 1x "${doc}"`]);
    expect(stats.used).toEqual([item]);
    expect(stats.unused).toEqual([]);
    expect(stats.records).toEqual([
      { kind: 'line-multiset', key: doc, file: null, missing: 1 },
    ]);
  });

  it('carries the discriminating payload, not just the identity', () => {
    // Two trees that lost different amounts of the same line, or drifted to
    // different stacks/bodies under one name, must not compare equal.
    const dupMono = [
      'fn a() {',
      '    let x = 1;',
      '}',
      'fn b() {',
      '    let x = 1;',
      '}',
    ];
    const deficit = (lines) => {
      const stats = {};
      audit({
        monolithLines: dupMono,
        moduleMap: new Map([['catalog.rs', lines]]),
        stats,
      });
      return stats.records.filter(
        (r) => r.kind === 'line-multiset' && r.key === 'let x = 1;',
      );
    };
    const one = deficit(['fn a() {', '    let x = 1;', '}']);
    const two = deficit(['fn a() {', '}']);
    expect(one).toEqual([
      { kind: 'line-multiset', key: 'let x = 1;', file: null, missing: 1 },
    ]);
    expect(two[0].missing).toBe(2);
    expect(one).not.toEqual(two);

    const doc =
      '/// Parses a strict ISO-8601 timestamp; callers fall back to V8 Date.parse.';
    const stackOf = (replacement) => {
      const stats = {};
      audit({
        monolithLines: MONOLITH.split('\n'),
        moduleMap: modules({ 'json.rs': FOUNDATION.replace(doc, replacement) }),
        stats,
      });
      return stats.records.find((r) => r.kind === 'attribute-stack');
    };
    const a = stackOf('/// First rewrite.');
    const b = stackOf('/// Second rewrite.');
    expect(a.stack).toBe('/// First rewrite.|#[inline]');
    expect(a).not.toEqual(b);

    const bodyOf = (replacement) => {
      const stats = {};
      audit({
        monolithLines: MONOLITH.split('\n'),
        moduleMap: modules({
          'catalog.rs': CAPABILITY.replace('    n + 1', replacement),
        }),
        stats,
      });
      return stats.records.find((r) => r.kind === 'fn-body');
    };
    const c = bodyOf('    n + 2');
    const d = bodyOf('    n + 3');
    expect(c.body).toMatch(/^[0-9a-f]{64}$/);
    expect(c).not.toEqual(d);
  });

  it('reports content that exists only in the baseline crate', () => {
    // Every comparator is one-directional, so an upstream-only function that a
    // port drops is invisible to a monolith run. The reverse run must see it.
    const upstreamOnly = [
      '/// Added upstream after the split.',
      'pub(crate) fn newer() -> usize {',
      '    7',
      '}',
    ];
    const baseline = [...FOUNDATION.split('\n'), '', ...upstreamOnly];
    const ported = FOUNDATION.split('\n');
    const forward = (lines) => {
      const stats = {};
      audit({
        monolithLines: MONOLITH.split('\n'),
        moduleMap: modules({ 'json.rs': lines.join('\n') }),
        stats,
      });
      return stats.records;
    };
    // The forward arrays are identical: the loss is invisible in that direction.
    expect(forward(baseline)).toEqual(forward(ported));

    const reverse = {};
    const findings = audit({
      monolithLines: baseline,
      moduleMap: new Map([['json.rs', ported]]),
      stats: reverse,
    });
    expect(findings.length).toBeGreaterThan(0);
    expect(reverse.records).toContainEqual({
      kind: 'fn-body',
      key: 'newer',
      file: null,
      body: null,
    });
    expect(reverse.records).toContainEqual({
      kind: 'attribute-stack',
      key: 'fn newer',
      file: null,
      stack: null,
    });
  });

  it('catches missing variants and dropped attributes on duplicate item names', () => {
    // Real crate has 10 `fn new` and Unix/non-Unix `fn file_stamp` siblings.
    // A set-membership check would see the surviving sibling and return clean.
    const baseline = [
      '#[inline(always)]',
      'fn new() -> usize {',
      '    1',
      '}',
      '',
      'fn new() -> usize {',
      '    2',
      '}',
      '',
      '#[cfg(unix)]',
      'fn file_stamp() -> usize {',
      '    10',
      '}',
      '',
      '#[cfg(not(unix))]',
      'fn file_stamp() -> usize {',
      '    20',
      '}',
    ];
    // Drop #[inline(always)] from the first `fn new`: both now have empty stack.
    const droppedInline = baseline.filter((l) => l !== '#[inline(always)]');
    const s1 = {};
    audit({
      monolithLines: baseline,
      moduleMap: new Map([['json.rs', droppedInline]]),
      stats: s1,
    });
    expect(s1.records).toContainEqual({
      kind: 'attribute-stack',
      key: 'fn new',
      file: null,
      stack: '#[inline(always)]',
      missing: 1,
    });

    // Delete the entire #[cfg(not(unix))] `fn file_stamp` sibling.
    const idx = baseline.indexOf('#[cfg(not(unix))]');
    const droppedSibling = baseline.slice(0, idx);
    const s2 = {};
    audit({
      monolithLines: baseline,
      moduleMap: new Map([['platform.rs', droppedSibling]]),
      stats: s2,
    });
    expect(s2.records).toContainEqual({
      kind: 'attribute-stack',
      key: 'fn file_stamp',
      file: null,
      stack: '#[cfg(not(unix))]',
      missing: 1,
    });
    expect(
      s2.records.some(
        (r) =>
          r.kind === 'fn-body' &&
          r.key === 'file_stamp' &&
          r.file === null &&
          r.missing === 1 &&
          /^[0-9a-f]{64}$/.test(r.body),
      ),
    ).toBe(true);

    // Same-file siblings drifting to the same replacement stack must still
    // produce distinct record sets depending on which baseline variant was lost.
    const siblings = [
      '/// First.',
      'fn dup() -> usize {',
      '    1',
      '}',
      '/// Second.',
      'fn dup() -> usize {',
      '    2',
      '}',
    ];
    const recordsOf = (from) => {
      const stats = {};
      audit({
        monolithLines: siblings,
        moduleMap: new Map([
          ['json.rs', siblings.map((l) => (l === from ? '/// Third.' : l))],
        ]),
        stats,
      });
      return stats.records.filter((r) => r.kind === 'attribute-stack');
    };
    expect(recordsOf('/// First.')).not.toEqual(recordsOf('/// Second.'));
  });

  it('does not let an item exemption absorb a dropped sibling variant', () => {
    // Two-variant item with identical bodies: dropping #[cfg(not(unix))] while
    // adding an exempted #[cfg(windows)] variant must still report the missing
    // baseline stack, even when #[cfg(not(unix))] exists elsewhere in the crate.
    const baseline = [
      '#[cfg(unix)]',
      'fn file_stamp() -> usize { 1 }',
      '#[cfg(not(unix))]',
      'fn file_stamp() -> usize { 1 }',
    ];
    const ported = [
      '#[cfg(unix)]',
      'fn file_stamp() -> usize { 1 }',
      '#[cfg(windows)]',
      'fn file_stamp() -> usize { 1 }',
      '#[cfg(not(unix))]',
      'fn other() -> usize { 2 }',
    ];
    const allow = [
      {
        kind: 'item',
        key: 'fn file_stamp',
        file: 'platform.rs',
        stack: '#[cfg(windows)]',
        reason: 'new windows variant',
      },
    ];
    const stats = {};
    const findings = audit({
      monolithLines: baseline,
      moduleMap: new Map([['platform.rs', ported]]),
      allow,
      stats,
    });
    expect(findings.length).toBeGreaterThan(0);
    expect(stats.records).toContainEqual({
      kind: 'attribute-stack',
      key: 'fn file_stamp',
      file: null,
      stack: '#[cfg(not(unix))]',
      missing: 1,
    });
  });

  it('tracks Rust visibility/modifier forms, macros, enum variants, and struct fields', () => {
    const decls = [
      ['pub(super) fn a() -> usize { 1 }', 'fn a'],
      ['pub(in crate::json) fn b() -> usize { 1 }', 'fn b'],
      ['pub(crate) async fn c() -> usize { 1 }', 'fn c'],
      ['pub(crate) extern "C" fn d() -> usize { 1 }', 'fn d'],
      ['pub(crate) const unsafe fn e() -> usize { 1 }', 'fn e'],
      ['pub(crate) async unsafe fn f() -> usize { 1 }', 'fn f'],
      ['default fn g() -> usize { 1 }', 'fn g'],
      ['macro_rules! m { () => {}; }', 'macro_rules! m'],
      ['union U { x: u32, y: f32 }', 'union U'],
    ];
    for (const [decl, key] of decls) {
      const stats = {};
      audit({
        monolithLines: ['/// Contract.', decl],
        moduleMap: new Map([['json.rs', [decl]]]),
        stats,
      });
      expect(
        stats.records.some(
          (r) =>
            r.kind === 'attribute-stack' &&
            r.key === key &&
            r.file === 'json.rs',
        ),
      ).toBe(true);
    }

    // Swapping docs between two enum variants (including a char literal '{'
    // in a sibling variant) or between two struct fields must be reported.
    const types = [
      'pub(crate) enum Step {',
      '    /// First variant.',
      "    Quote = b'\"' as isize,",
      '    /// Second variant.',
      "    Brace = b'{' as isize,",
      '}',
      'pub(crate) struct Row {',
      '    /// First field.',
      '    pub(crate) a: Option<usize>,',
      '    /// Second field.',
      '    pub(crate) b: bool,',
      '}',
    ];
    const swapVariants = types
      .join('\n')
      .replace('/// First variant.', '/// __TMP__')
      .replace('/// Second variant.', '/// First variant.')
      .replace('/// __TMP__', '/// Second variant.')
      .split('\n');
    const sv = {};
    audit({
      monolithLines: types,
      moduleMap: new Map([['json.rs', swapVariants]]),
      stats: sv,
    });
    expect(
      sv.records
        .filter((r) => r.kind === 'attribute-stack')
        .map((r) => r.key)
        .sort(),
    ).toEqual(['variant Step::Brace', 'variant Step::Quote']);

    const swapFields = types
      .join('\n')
      .replace('/// First field.', '/// __TMP__')
      .replace('/// Second field.', '/// First field.')
      .replace('/// __TMP__', '/// Second field.')
      .split('\n');
    const sf = {};
    audit({
      monolithLines: types,
      moduleMap: new Map([['usage.rs', swapFields]]),
      stats: sf,
    });
    expect(
      sf.records
        .filter((r) => r.kind === 'attribute-stack')
        .map((r) => r.key)
        .sort(),
    ).toEqual(['field Row::a', 'field Row::b']);

    // A `where` header with a paren-bearing bound is not the tuple-body opener.
    const whereHeader = [
      'pub(crate) struct S<T>',
      'where',
      '    T: Fn(u32),',
      '{',
      '    /// First.',
      '    pub(crate) a: usize,',
      '    /// Second.',
      '    pub(crate) b: bool,',
      '}',
    ];
    const whereSwapped = whereHeader
      .join('\n')
      .replace('/// First.', '/// __TMP__')
      .replace('/// Second.', '/// First.')
      .replace('/// __TMP__', '/// Second.')
      .split('\n');
    const sw = {};
    audit({
      monolithLines: whereHeader,
      moduleMap: new Map([['json.rs', whereSwapped]]),
      stats: sw,
    });
    expect(
      sw.records
        .filter((r) => r.kind === 'attribute-stack')
        .map((r) => r.key)
        .sort(),
    ).toEqual(['field S::a', 'field S::b']);
  });

  it('tracks tuple-struct fields, raw-identifier fields, and inline-struct variant fields', () => {
    const cases = [
      {
        label: 'tuple struct',
        base: [
          'pub(crate) struct Pair(',
          '    /// First.',
          '    pub(crate) usize,',
          '    /// Second.',
          '    pub(crate) bool,',
          ');',
        ],
        port: [
          'pub(crate) struct Pair(',
          '    /// Second.',
          '    pub(crate) usize,',
          '    /// First.',
          '    pub(crate) bool,',
          ');',
        ],
        expected: ['field Pair::0', 'field Pair::1'],
      },
      {
        label: 'raw identifier field',
        base: [
          'pub(crate) struct Raw {',
          '    /// First.',
          '    pub(crate) r#type: usize,',
          '    /// Second.',
          '    pub(crate) r#match: bool,',
          '}',
        ],
        port: [
          'pub(crate) struct Raw {',
          '    /// Second.',
          '    pub(crate) r#type: usize,',
          '    /// First.',
          '    pub(crate) r#match: bool,',
          '}',
        ],
        expected: ['field Raw::r#match', 'field Raw::r#type'],
      },
      {
        label: 'inline struct variant',
        base: [
          'pub(crate) enum Outcome {',
          '    Ready {',
          '        /// First.',
          '        code: usize,',
          '        /// Second.',
          '        flag: bool,',
          '    },',
          '    Skip,',
          '}',
        ],
        port: [
          'pub(crate) enum Outcome {',
          '    Ready {',
          '        /// Second.',
          '        code: usize,',
          '        /// First.',
          '        flag: bool,',
          '    },',
          '    Skip,',
          '}',
        ],
        expected: ['field Outcome::Ready::code', 'field Outcome::Ready::flag'],
      },
    ];
    for (const { base, port, expected } of cases) {
      const stats = {};
      audit({
        monolithLines: base,
        moduleMap: new Map([['json.rs', port]]),
        stats,
      });
      expect(
        stats.records
          .filter((r) => r.kind === 'attribute-stack')
          .map((r) => r.key)
          .sort(),
      ).toEqual(expected.sort());
    }
  });

  it('keys positional fields to tuple declarations, including a paren on the next line', () => {
    // F1: a named struct's multi-line field type is not a tuple body. Wrapping
    // the same type differently must not fabricate `field S::0/1/2` records.
    const noPositional = (base, port) => {
      const stats = {};
      audit({
        monolithLines: base,
        moduleMap: new Map([['json.rs', port]]),
        stats,
      });
      return stats.records.filter((r) => r.kind === 'attribute-stack');
    };
    expect(
      noPositional(
        [
          'pub(crate) struct S {',
          '    /// Wrapped field.',
          '    pub(crate) map: HashMap<',
          '        String,',
          '        Vec<u8>,',
          '    >,',
          '}',
        ],
        [
          'pub(crate) struct S {',
          '    /// Wrapped field.',
          '    pub(crate) map: HashMap<String, Vec<u8>>,',
          '}',
        ],
      ),
    ).toEqual([]);
    // Same negative control with the brace on the following line: a wrong
    // pending-branch classification would turn these into positional keys.
    expect(
      noPositional(
        [
          'pub(crate) struct S',
          '{',
          '    /// Wrapped field.',
          '    pub(crate) map: HashMap<',
          '        String,',
          '        Vec<u8>,',
          '    >,',
          '}',
        ],
        [
          'pub(crate) struct S',
          '{',
          '    /// Wrapped field.',
          '    pub(crate) map: HashMap<String, Vec<u8>>,',
          '}',
        ],
      ),
    ).toEqual([]);

    // Same negative control for a wrapped fn-pointer type, which would also
    // fool a rule keyed on live paren depth instead of the declaration delim.
    expect(
      noPositional(
        [
          'pub(crate) struct S {',
          '    /// Callback.',
          '    pub(crate) cb: fn(',
          '        &str,',
          '        usize,',
          '    ) -> bool,',
          '    /// Other.',
          '    pub(crate) other: bool,',
          '}',
        ],
        [
          'pub(crate) struct S {',
          '    /// Callback.',
          '    pub(crate) cb: fn(&str, usize) -> bool,',
          '    /// Other.',
          '    pub(crate) other: bool,',
          '}',
        ],
      ),
    ).toEqual([]);

    // F2: the paren may sit on the following line, with or without a
    // `pub(...)` group (whose own parentheses are not the tuple body).
    for (const decl of ['struct Pair', 'pub(crate) struct Pair']) {
      const stats = {};
      audit({
        monolithLines: [
          decl,
          '(',
          '    /// First.',
          '    usize,',
          '    /// Second.',
          '    bool,',
          ');',
        ],
        moduleMap: new Map([
          [
            'json.rs',
            [
              decl,
              '(',
              '    /// Second.',
              '    usize,',
              '    /// First.',
              '    bool,',
              ');',
            ],
          ],
        ]),
        stats,
      });
      expect(
        stats.records
          .filter((r) => r.kind === 'attribute-stack')
          .map((r) => r.key)
          .sort(),
      ).toEqual(['field Pair::0', 'field Pair::1']);
    }
  });

  it('records tuple fields only where one starts, across wrapped field types', () => {
    // R5-5 / O6: a wrapped generic element is ONE field, not three records, and
    // re-wrapping it flatter must not fabricate `field P::2`.
    const wrapped = [
      'pub(crate) struct P(',
      '    /// First.',
      '    Vec<',
      '        u8,',
      '    >,',
      '    /// Second.',
      '    bool,',
      ');',
    ];
    const swapped = [
      'pub(crate) struct P(',
      '    /// Second.',
      '    Vec<',
      '        u8,',
      '    >,',
      '    /// First.',
      '    bool,',
      ');',
    ];
    const s1 = {};
    audit({
      monolithLines: wrapped,
      moduleMap: new Map([['json.rs', swapped]]),
      stats: s1,
    });
    expect(
      s1.records
        .filter((r) => r.kind === 'attribute-stack')
        .map((r) => r.key)
        .sort(),
    ).toEqual(['field P::0', 'field P::1']);

    const flat = [
      'pub(crate) struct P(',
      '    /// First.',
      '    Vec<u8>,',
      '    /// Second.',
      '    bool,',
      ');',
    ];
    const s2 = {};
    audit({
      monolithLines: wrapped,
      moduleMap: new Map([['json.rs', flat]]),
      stats: s2,
    });
    expect(s2.records.filter((r) => r.kind === 'attribute-stack')).toEqual([]);
  });

  it('does not count the arrow of `->` as an angle-bracket closer', () => {
    // F1: `fn() -> HashMap<` nets +1 (the `<`) -1 (the `>` of `->`), so the
    // field stayed at payloadDepth 0 and its continuation lines were recorded
    // as positional fields. A correct wrap-to-flat port must report nothing,
    // and the two real fields must keep their own indices.
    const wrapped = [
      'pub(crate) struct P(',
      '    /// First.',
      '    fn() -> HashMap<',
      '        String,',
      '        u8,',
      '    >,',
      '    /// Second.',
      '    bool,',
      ');',
    ];
    const flat = [
      'pub(crate) struct P(',
      '    /// First.',
      '    fn() -> HashMap<String, u8>,',
      '    /// Second.',
      '    bool,',
      ');',
    ];
    const s1 = {};
    audit({
      monolithLines: wrapped,
      moduleMap: new Map([['json.rs', flat]]),
      stats: s1,
    });
    expect(s1.records.filter((r) => r.kind === 'attribute-stack')).toEqual([]);

    const swapped = [
      'pub(crate) struct P(',
      '    /// Second.',
      '    fn() -> HashMap<',
      '        String,',
      '        u8,',
      '    >,',
      '    /// First.',
      '    bool,',
      ');',
    ];
    const s2 = {};
    audit({
      monolithLines: wrapped,
      moduleMap: new Map([['json.rs', swapped]]),
      stats: s2,
    });
    expect(
      s2.records
        .filter((r) => r.kind === 'attribute-stack')
        .map((r) => r.key)
        .sort(),
    ).toEqual(['field P::0', 'field P::1']);
  });

  it('never starts a positional field on a line beginning with a closing token', () => {
    // F2: the closing-token guard is what skips a `>`/`]`/`,` line that sits at
    // payloadDepth 0. Here the generic closes on its own line and the comma
    // follows on the next one, so the comma line is at depth 0; without the
    // guard it is recorded as a field and shifts the real `bool` field.
    const wrapped = [
      'pub(crate) struct P(',
      '    /// First.',
      '    Vec<',
      '        u8,',
      '    >',
      '    ,',
      '    /// Second.',
      '    bool,',
      ');',
    ];
    const flat = [
      'pub(crate) struct P(',
      '    /// First.',
      '    Vec<u8>,',
      '    /// Second.',
      '    bool,',
      ');',
    ];
    const s1 = {};
    audit({
      monolithLines: wrapped,
      moduleMap: new Map([['json.rs', flat]]),
      stats: s1,
    });
    expect(s1.records.filter((r) => r.kind === 'attribute-stack')).toEqual([]);

    const swapped = [
      'pub(crate) struct P(',
      '    /// Second.',
      '    Vec<',
      '        u8,',
      '    >',
      '    ,',
      '    /// First.',
      '    bool,',
      ');',
    ];
    const s2 = {};
    audit({
      monolithLines: wrapped,
      moduleMap: new Map([['json.rs', swapped]]),
      stats: s2,
    });
    expect(
      s2.records
        .filter((r) => r.kind === 'attribute-stack')
        .map((r) => r.key)
        .sort(),
    ).toEqual(['field P::0', 'field P::1']);
  });

  it('keeps generic bounds containing parens in both declaration branches', () => {
    // F3 / M9+M10: `Fn()` inside a generic bound is not the body opener. Both
    // a same-line `{` and a next-line `{` must classify as a named (brace)
    // container, never as a tuple (paren) container.
    for (const decl of [
      'pub(crate) struct S<T: Fn()> {',
      'pub(crate) struct S<T: Fn()>',
    ]) {
      const base = [
        decl,
        ...(!decl.endsWith('{') ? ['{'] : []),
        '    /// First.',
        '    pub(crate) a: usize,',
        '    /// Second.',
        '    pub(crate) b: bool,',
        '}',
      ];
      const port = base
        .join('\n')
        .replace('/// First.', '/// __TMP__')
        .replace('/// Second.', '/// First.')
        .replace('/// __TMP__', '/// Second.')
        .split('\n');
      const stats = {};
      audit({
        monolithLines: base,
        moduleMap: new Map([['json.rs', port]]),
        stats,
      });
      expect(
        stats.records
          .filter((r) => r.kind === 'attribute-stack')
          .map((r) => r.key)
          .sort(),
      ).toEqual(['field S::a', 'field S::b']);
    }
  });

  it('tracks generic impl blocks, const fn, and single-line fn bodies', () => {
    const mono = [
      '/// Releases held budget on drop.',
      "impl<'a> Drop for Guard<'a> {",
      '    fn drop(&mut self) {}',
      '}',
      'const fn limit() -> usize {',
      '    64',
      '}',
      'fn tiny() -> usize { 1 }',
    ];
    const brokenImpl = mono.filter((l) => !l.startsWith('///'));
    const sImpl = {};
    audit({
      monolithLines: mono,
      moduleMap: new Map([['platform.rs', brokenImpl]]),
      stats: sImpl,
    });
    expect(sImpl.records).toContainEqual({
      kind: 'attribute-stack',
      key: 'impl Drop',
      file: 'platform.rs',
      stack: '',
    });

    const brokenConst = mono.map((l) => (l === '    64' ? '    128' : l));
    const sConst = {};
    audit({
      monolithLines: mono,
      moduleMap: new Map([['platform.rs', brokenConst]]),
      stats: sConst,
    });
    expect(
      sConst.records.some((r) => r.kind === 'fn-body' && r.key === 'limit'),
    ).toBe(true);

    const brokenSingle = mono.map((l) =>
      l === 'fn tiny() -> usize { 1 }' ? 'fn tiny() -> usize { 2 }' : l,
    );
    const sSingle = {};
    audit({
      monolithLines: mono,
      moduleMap: new Map([['platform.rs', brokenSingle]]),
      stats: sSingle,
    });
    expect(
      sSingle.records.some((r) => r.kind === 'fn-body' && r.key === 'tiny'),
    ).toBe(true);
  });

  // --json and the printed report exist only in main(), so they are exercised
  // through the real entry point. The monolith is a real crate file at HEAD,
  // which keeps the fixture independent of the split's own history.
  const MONOLITH_PATH = 'packages/core/vendor/session-scan/src/json.rs';
  const cliCrate = (lines) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-cli-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'json.rs'), lines.join('\n'));
    return dir;
  };
  const spawnCli = (dir, extra = []) =>
    spawnSync(
      process.execPath,
      [
        path.join(repoRoot, 'scripts/session-scan-split-audit.mjs'),
        '--monolith',
        'HEAD',
        '--monolith-path',
        MONOLITH_PATH,
        '--crate-dir',
        dir,
        ...extra,
      ],
      { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
  const headJson = () =>
    spawnSync('git', ['show', `HEAD:${MONOLITH_PATH}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }).stdout.split('\n');

  it('emits line-free records and an exit status from the CLI in --json mode', () => {
    const lines = headJson();
    const dirs = [];
    try {
      const clean = cliCrate(lines);
      dirs.push(clean);
      // Pin the loader against the file on disk: comparing it with itself
      // would stay green if the default root broke and both sides returned [].
      const shipped = JSON.parse(
        fs.readFileSync(
          path.join(repoRoot, 'scripts/session-scan-split-audit.allow.json'),
          'utf8',
        ),
      );
      expect(shipped.length).toBeGreaterThan(0);
      expect(loadAllow()).toEqual(shipped);

      const ok = spawnCli(clean, ['--json']);
      expect(ok.status).toBe(0);
      expect(JSON.parse(ok.stdout)).toEqual({
        findings: [],
        used: [],
        unused: shipped,
      });

      const i = lines.findIndex((l) => l.trim().startsWith('///'));
      expect(i).toBeGreaterThan(-1);
      const drifted = cliCrate(lines.filter((_, k) => k !== i));
      dirs.push(drifted);
      const bad = spawnCli(drifted, ['--json']);
      expect(bad.status).toBe(1);
      const report = JSON.parse(bad.stdout);
      // One lost doc line: the multiset deficit and the item's stack drift.
      expect(report.findings).toHaveLength(2);
      const payload = {
        'line-multiset': ['missing'],
        'attribute-stack': ['stack'],
        'fn-body': ['body'],
        'import-name': [],
        order: [],
      };
      for (const r of report.findings)
        expect(Object.keys(r).sort()).toEqual(
          ['file', 'key', 'kind', ...payload[r.kind]].sort(),
        );
      expect(report.findings).toContainEqual({
        kind: 'line-multiset',
        key: lines[i].trim(),
        file: null,
        missing: 1,
      });
      // `file` is the only module discriminator the two-checkout comparison
      // has, so it must survive as the bare basename, not become null.
      expect(
        report.findings.some(
          (r) => r.kind === 'attribute-stack' && r.file === 'json.rs',
        ),
      ).toBe(true);
    } finally {
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('reports which exemptions applied and warns about the ones that did not', () => {
    // Exercise runCli against a real one-commit git repo with its own allow
    // file so --monolith loads exemptions, applies exactly one, and warns on
    // the rest without depending on outer-repo git history depth.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-repo-'));
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const git = (args) => {
      const r = spawnSync('git', args, {
        cwd: root,
        env: gitEnv,
        encoding: 'utf8',
      });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    };
    try {
      const applied = {
        kind: 'line',
        key: '// Stale section note.',
        reason: 'deliberate rewrite',
      };
      const unused = {
        kind: 'line',
        key: '// Never matched.',
        reason: 'unused control',
      };
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(root, 'crate/src'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'scripts/session-scan-split-audit.allow.json'),
        JSON.stringify([applied, unused]),
      );
      fs.writeFileSync(
        path.join(root, 'mono.rs'),
        ['// Stale section note.', 'fn ok() -> usize {', '    1', '}'].join(
          '\n',
        ),
      );
      fs.writeFileSync(
        path.join(root, 'crate/src/json.rs'),
        ['pub(crate) fn ok() -> usize {', '    1', '}'].join('\n'),
      );
      git(['init', '-q']);
      git(['add', 'mono.rs']);
      git([
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '-m',
        'monolith',
      ]);

      const args = [
        '--monolith',
        'HEAD',
        '--monolith-path',
        'mono.rs',
        '--crate-dir',
        path.join(root, 'crate'),
      ];
      const jsonOut = [];
      const jsonErr = [];
      const jsonCode = runCli([...args, '--json'], {
        root,
        stdout: (s) => jsonOut.push(s),
        stderr: (s) => jsonErr.push(s),
      });
      expect(jsonCode).toBe(0);
      expect(JSON.parse(jsonOut.join('\n'))).toEqual({
        findings: [],
        used: [applied],
        unused: [unused],
      });

      const humanOut = [];
      const humanErr = [];
      const humanCode = runCli(args, {
        root,
        stdout: (s) => humanOut.push(s),
        stderr: (s) => humanErr.push(s),
      });
      expect(humanCode).toBe(0);
      expect(humanOut.join('\n')).toContain('1 reasoned exemption(s) applied');
      expect(humanErr.join('\n')).toContain('unused allow entry');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not apply monolith exemptions during a --monolith-dir reverse run', () => {
    // The shipped allow file excuses post-split rewrites against the pre-split
    // monolith (including fn parse_key). A reverse crate-to-crate run must NOT
    // load it, otherwise an upstream attribute added to fn parse_key that a
    // merge drops would be silently waived.
    const lines = headJson();
    const keyIdx = lines.findIndex((l) =>
      l.includes('pub(crate) fn parse_key(&mut self)'),
    );
    expect(keyIdx).toBeGreaterThan(-1);
    const baseline = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-rev-base-'),
    );
    const crate = cliCrate([
      ...lines,
      '#[inline]',
      'fn unrelated_branch_helper() {}',
    ]);
    const cleanCrate = cliCrate(lines);
    const script = path.join(repoRoot, 'scripts/session-scan-split-audit.mjs');
    const opts = {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    };
    try {
      const upstreamWithInline = [
        ...lines.slice(0, keyIdx),
        '    #[inline]',
        ...lines.slice(keyIdx),
      ];
      fs.writeFileSync(
        path.join(baseline, 'json.rs'),
        upstreamWithInline.join('\n'),
      );
      const bad = spawnSync(
        process.execPath,
        [script, '--monolith-dir', baseline, '--crate-dir', crate, '--json'],
        opts,
      );
      expect(bad.status).toBe(1);
      const report = JSON.parse(bad.stdout);
      expect(report.used).toEqual([]);
      expect(report.unused).toEqual([]);
      expect(
        report.findings.some(
          (r) =>
            r.kind === 'attribute-stack' &&
            r.key === 'fn parse_key' &&
            r.file === 'json.rs',
        ),
      ).toBe(true);

      // Identical crate-to-crate reverse run is clean with zero unused noise.
      fs.writeFileSync(path.join(baseline, 'json.rs'), lines.join('\n'));
      const ok = spawnSync(
        process.execPath,
        [script, '--monolith-dir', baseline, '--crate-dir', cleanCrate],
        opts,
      );
      expect(ok.status).toBe(0);
      expect(ok.stderr).not.toContain('unused allow entry');
    } finally {
      fs.rmSync(baseline, { recursive: true, force: true });
      fs.rmSync(crate, { recursive: true, force: true });
      fs.rmSync(cleanCrate, { recursive: true, force: true });
    }
  });

  it('fails closed when --monolith-dir or --crate-dir/src has no .rs files', () => {
    const script = path.join(repoRoot, 'scripts/session-scan-split-audit.mjs');
    const opts = { cwd: repoRoot, encoding: 'utf8' };
    const emptyBase = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-empty-base-'),
    );
    const emptyCrate = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-empty-crate-'),
    );
    fs.mkdirSync(path.join(emptyCrate, 'src'));
    const fCrate = cliCrate(headJson());
    try {
      // Empty baseline against a foundation-only crate would exit 0 without
      // a fail-closed check because `order` skips foundation modules.
      const r1 = spawnSync(
        process.execPath,
        [script, '--monolith-dir', emptyBase, '--crate-dir', fCrate, '--json'],
        opts,
      );
      expect(r1.status).not.toBe(0);
      expect(r1.stderr).toContain('no .rs files found');

      // A directory with no .rs at any depth fails closed with the src hint.
      const r2 = spawnSync(
        process.execPath,
        [script, '--monolith-dir', emptyCrate, '--crate-dir', emptyCrate],
        opts,
      );
      expect(r2.status).not.toBe(0);
      expect(r2.stderr).toContain("pass the crate's src/ directory");

      const r3 = spawnSync(
        process.execPath,
        [
          script,
          '--monolith',
          'HEAD',
          '--monolith-path',
          MONOLITH_PATH,
          '--crate-dir',
          emptyCrate,
        ],
        opts,
      );
      expect(r3.status).not.toBe(0);
      expect(r3.stderr).toContain('no .rs files found');
    } finally {
      fs.rmSync(emptyBase, { recursive: true, force: true });
      fs.rmSync(emptyCrate, { recursive: true, force: true });
      fs.rmSync(fCrate, { recursive: true, force: true });
    }
  });

  it('reads .rs files recursively, so a nested baseline item cannot disappear', () => {
    // R5-1: a baseline src/sub/extra.rs declaring an item the crate lacks must
    // be compared, not silently skipped. Top-level keys stay bare filenames so
    // the shipped allow file keeps matching `"file": "json.rs"`.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-nested-'));
    const base = path.join(root, 'baseline');
    const crate = path.join(root, 'crate');
    fs.mkdirSync(path.join(base, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
    const shared = ['fn baseline_only() -> usize {', '    1', '}'];
    const extra = [
      '/// Upstream only.',
      'fn upstream_only() -> usize {',
      '    2',
      '}',
    ];
    fs.writeFileSync(path.join(base, 'a.rs'), shared.join('\n'));
    fs.writeFileSync(path.join(base, 'sub', 'extra.rs'), extra.join('\n'));
    fs.writeFileSync(path.join(crate, 'src', 'a.rs'), shared.join('\n'));
    try {
      const res = spawnSync(
        process.execPath,
        [
          path.join(repoRoot, 'scripts/session-scan-split-audit.mjs'),
          '--monolith-dir',
          base,
          '--crate-dir',
          crate,
          '--json',
        ],
        { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
      expect(res.status).toBe(1);
      const report = JSON.parse(res.stdout);
      expect(report.findings.length).toBeGreaterThan(0);
      expect(report.findings.some((r) => r.key === 'upstream_only')).toBe(true);
      expect(
        report.findings.some(
          (r) => r.kind === 'attribute-stack' && r.key === 'fn upstream_only',
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a tautological --monolith-dir pointing at the crate under test', () => {
    const script = path.join(repoRoot, 'scripts/session-scan-split-audit.mjs');
    const opts = { cwd: repoRoot, encoding: 'utf8' };
    const lines = headJson();
    const crate = cliCrate(lines);
    const otherCopy = cliCrate(lines);
    const symParent = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-sym-'),
    );
    const sym = path.join(symParent, 'src-link');
    fs.symlinkSync(path.join(crate, 'src'), sym);
    try {
      const direct = spawnSync(
        process.execPath,
        [
          script,
          '--monolith-dir',
          path.join(crate, 'src'),
          '--crate-dir',
          crate,
          '--json',
        ],
        opts,
      );
      expect(direct.status).not.toBe(0);
      expect(direct.stderr).toContain('resolves to the crate under test');

      const viaSymlink = spawnSync(
        process.execPath,
        [script, '--monolith-dir', sym, '--crate-dir', crate, '--json'],
        opts,
      );
      expect(viaSymlink.status).not.toBe(0);
      expect(viaSymlink.stderr).toContain('resolves to the crate under test');

      // An independent directory with byte-identical contents is a genuine
      // clean reverse run and must still exit 0.
      const genuine = spawnSync(
        process.execPath,
        [
          script,
          '--monolith-dir',
          path.join(otherCopy, 'src'),
          '--crate-dir',
          crate,
          '--json',
        ],
        opts,
      );
      expect(genuine.status).toBe(0);
      expect(JSON.parse(genuine.stdout)).toEqual({
        findings: [],
        used: [],
        unused: [],
      });
    } finally {
      fs.rmSync(crate, { recursive: true, force: true });
      fs.rmSync(otherCopy, { recursive: true, force: true });
      fs.rmSync(symParent, { recursive: true, force: true });
    }
  });

  it('requires exactly one baseline and rejects missing or flag-shaped values', () => {
    const script = path.join(repoRoot, 'scripts/session-scan-split-audit.mjs');
    const opts = { cwd: repoRoot, encoding: 'utf8' };
    const none = spawnSync(process.execPath, [script], opts);
    expect(none.status).not.toBe(0);
    expect(none.stderr).toContain('--monolith <git-rev> or --monolith-dir');
    const both = spawnSync(
      process.execPath,
      [script, '--monolith', 'HEAD', '--monolith-dir', os.tmpdir()],
      opts,
    );
    expect(both.status).not.toBe(0);
    expect(both.stderr).toContain('mutually exclusive');
    for (const [argv, flag] of [
      [['--monolith', '--json'], '--monolith'],
      [['--monolith', '-p'], '--monolith'],
      [['--monolith-dir'], '--monolith-dir'],
      [['--monolith-dir', '--json'], '--monolith-dir'],
      [['--crate-dir', '--json'], '--crate-dir'],
      [['--monolith-path', '--json'], '--monolith-path'],
    ]) {
      const res = spawnSync(process.execPath, [script, ...argv], opts);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain(`${flag} requires a value`);
    }
  });

  it('prints every finding, not a truncated prefix', () => {
    const lines = headJson();
    expect(lines.length).toBeGreaterThan(400);
    const dir = cliCrate(lines.filter((_, k) => k < 100 || k >= 300));
    try {
      const res = spawnCli(dir);
      expect(res.status).toBe(1);
      const err = res.stderr.split('\n');
      const total = Number(
        err[0].match(/^session-scan split audit: (\d+) difference\(s\)$/)?.[1],
      );
      expect(total).toBeGreaterThan(40);
      const printed = err.filter(
        (l) => l.startsWith('  ') && !l.includes('unused allow entry'),
      );
      expect(printed).toHaveLength(total);
      // The same fixture through --json: a cap before serialization would
      // otherwise be invisible, since the text path is a separate branch.
      const json = spawnCli(dir, ['--json']);
      expect(json.status).toBe(1);
      expect(JSON.parse(json.stdout).findings).toHaveLength(total);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
