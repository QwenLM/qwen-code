/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { audit } from '../session-scan-split-audit.mjs';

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
export {
  MONOLITH,
  SCAN_ATTR,
  FOUNDATION,
  SCAN_FN,
  OTHER_FN,
  CAPABILITY,
  modules,
  run,
};
