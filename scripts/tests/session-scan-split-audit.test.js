/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { audit } from '../session-scan-split-audit.mjs';

// A minimal monolith and its faithful two-module split. The foundation module
// carries the shared helper; the capability module carries the subcommand.
const MONOLITH = [
  'use std::fs;',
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
  'fn cmd_scan(dir: &str) -> usize {',
  '    let _ = parse_ts(dir);',
  '    dir.len()',
  '}',
  '',
  'fn main() {',
  '    let _ = cmd_scan("x");',
  '}',
].join('\n');

const FOUNDATION = [
  '// Copyright 2026 Qwen Team',
  '// SPDX-License-Identifier: Apache-2.0',
  '',
  'use std::fs;',
  '',
  '/// Parses a strict ISO-8601 timestamp; callers fall back to V8 Date.parse.',
  '#[inline]',
  'pub(crate) fn parse_ts(s: &str) -> Option<i64> {',
  '    let _ = s;',
  '    None',
  '}',
  '',
  '#[cfg(any(',
  '    test,',
  '    not(any(target_arch = "x86_64"))',
  '))]',
  '#[inline(always)]',
  'pub(crate) fn scalar_mask(x: u64) -> bool {',
  '    x != 0',
  '}',
].join('\n');

const CAPABILITY = [
  '// Copyright 2026 Qwen Team',
  '// SPDX-License-Identifier: Apache-2.0',
  '',
  'use crate::json::{parse_ts, scalar_mask};',
  '',
  'pub(crate) fn cmd_scan(dir: &str) -> usize {',
  '    let _ = parse_ts(dir);',
  '    dir.len()',
  '}',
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

const run = (overrides) =>
  audit({ monolithLines: MONOLITH.split('\n'), moduleMap: modules(overrides) });

describe('session-scan split audit', () => {
  it('reports a faithful split as clean', () => {
    expect(run()).toEqual([]);
  });

  it('catches a dropped multi-line #[cfg] gate', () => {
    const broken = FOUNDATION.replace(
      '#[cfg(any(\n    test,\n    not(any(target_arch = "x86_64"))\n))]\n',
      '',
    );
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

  it('catches a missing std import and a missing line', () => {
    const findings = run({
      'json.rs': FOUNDATION.replace('use std::fs;\n', ''),
    });
    expect(findings.some((f) => f.startsWith('import-name:'))).toBe(true);
    const gone = run({
      'catalog.rs': CAPABILITY.replace('    dir.len()\n', ''),
    });
    expect(gone.some((f) => f.startsWith('line-multiset:'))).toBe(true);
  });
});
