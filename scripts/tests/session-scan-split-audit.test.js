/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  audit,
  loadAllow,
  validateAllow,
} from '../session-scan-split-audit.mjs';
import {
  CAPABILITY,
  FOUNDATION,
  MONOLITH,
  OTHER_FN,
  SCAN_ATTR,
  SCAN_FN,
  modules,
  run,
} from './session-scan-split-audit-fixtures.js';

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

  it('bounds line exemptions by the documented missing-copy count', () => {
    const baseline = ['marker_re', 'marker_re'];
    const run = (port, cap) => {
      const entry = {
        kind: 'line',
        key: 'marker_re',
        ...(cap === undefined ? {} : { maxMissing: cap }),
        reason: 'one duplicate line was deliberately consolidated',
      };
      return audit({
        monolithLines: baseline,
        moduleMap: new Map([['json.rs', port]]),
        allow: [entry],
        stats: {},
      });
    };
    expect(run(['marker_re'])).toEqual([]);
    expect(run(['rewritten'])).toEqual([
      'line-multiset: missing 2x "marker_re"',
    ]);
    expect(run(['rewritten'], 2)).toEqual([]);
    expect(() =>
      validateAllow([
        {
          kind: 'line',
          key: 'marker_re',
          maxMissing: 0,
          reason: 'zero is not a valid tolerance',
        },
      ]),
    ).toThrow('maxMissing must be a positive integer');
  });
});
