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
      { kind: 'line-multiset', key: doc, file: null },
    ]);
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
  const runCli = (dir, extra = []) =>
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
      const ok = runCli(clean, ['--json']);
      expect(ok.status).toBe(0);
      expect(JSON.parse(ok.stdout)).toEqual({
        findings: [],
        used: [],
        unused: loadAllow(),
      });

      const i = lines.findIndex((l) => l.trim().startsWith('///'));
      expect(i).toBeGreaterThan(-1);
      const drifted = cliCrate(lines.filter((_, k) => k !== i));
      dirs.push(drifted);
      const bad = runCli(drifted, ['--json']);
      expect(bad.status).toBe(1);
      const report = JSON.parse(bad.stdout);
      expect(report.findings.length).toBeGreaterThan(0);
      for (const r of report.findings)
        expect(Object.keys(r).sort()).toEqual(['file', 'key', 'kind']);
      expect(report.findings).toContainEqual({
        kind: 'line-multiset',
        key: lines[i].trim(),
        file: null,
      });
    } finally {
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('prints every finding, not a truncated prefix', () => {
    const lines = headJson();
    expect(lines.length).toBeGreaterThan(400);
    const dir = cliCrate(lines.filter((_, k) => k < 100 || k >= 300));
    try {
      const res = runCli(dir);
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
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
