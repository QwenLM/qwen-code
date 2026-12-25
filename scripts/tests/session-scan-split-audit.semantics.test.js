/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { audit } from '../session-scan-split-audit.mjs';

const findings = (baseline, changed, filename = 's.rs') =>
  audit({
    monolithLines: baseline.split('\n'),
    moduleMap: new Map([[filename, changed.split('\n')]]),
    stats: {},
  });
const swapCfg = (text) =>
  text
    .replaceAll('#[cfg(unix)]', '#[cfg(TEMP)]')
    .replaceAll('#[cfg(not(unix))]', '#[cfg(unix)]')
    .replaceAll('#[cfg(TEMP)]', '#[cfg(not(unix))]');

describe('session-scan split audit semantic ownership', () => {
  it('preserves cfg/body bindings of same-named sibling functions', () => {
    const baseline = [
      '#[cfg(unix)]',
      'fn file_stamp() -> u32 { 1 }',
      '#[cfg(not(unix))]',
      'fn',
      'file_stamp() -> u32 { 2 }',
    ].join('\n');
    expect(findings(baseline, baseline)).toEqual([]);
    const changed = findings(baseline, swapCfg(baseline));
    expect(changed).toHaveLength(2);
    for (const finding of changed) {
      expect(finding).toContain('fn-body: file_stamp');
      expect(finding).toContain(
        'binds the body to a different attribute stack',
      );
    }
  });

  it('retains attribute bindings for scalar items, macro invocations and impls', () => {
    for (const [first, second] of [
      ['const FLAG: i32 = 1;', 'const FLAG: i32 = 2;'],
      ['static FLAG: i32 = 1;', 'static FLAG: i32 = 2;'],
      ['type Flag = u8;', 'type Flag = u16;'],
      ['const FLAG: i32 = 1 << 16;', 'const FLAG: i32 = 1 << 15;'],
    ]) {
      const baseline = `#[cfg(unix)]\n${first}\n#[cfg(not(unix))]\n${second}`;
      expect(findings(baseline, baseline)).toEqual([]);
      const actual = findings(baseline, swapCfg(baseline));
      expect(actual).toHaveLength(2);
      for (const finding of actual) {
        expect(finding).toMatch(
          /^attribute-stack: (?:const|static|type) FLAG/i,
        );
        expect(finding).toContain('has a different declaration value');
      }
    }

    const baseline = [
      'macro_rules! a { () => { const X: u8 = 1; }; }',
      'macro_rules! b { () => { const X: u8 = 2; }; }',
      '#[cfg(unix)]',
      'a!();',
      '#[cfg(not(unix))]',
      'b!();',
      'struct Core;',
      '#[cfg(unix)]',
      'impl Core {',
      '    fn current(&self) -> u8 { 1 }',
      '}',
      '#[cfg(not(unix))]',
      'impl Core {',
      '    fn current(&self) -> u8 { 2 }',
      '}',
    ].join('\n');
    expect(findings(baseline, baseline)).toEqual([]);
    const actual = findings(baseline, swapCfg(baseline));
    for (const [kind, key] of [
      ['attribute-stack', 'call a'],
      ['attribute-stack', 'call b'],
      ['order', 'impl Core'],
    ])
      expect(
        actual.some((finding) => finding.startsWith(`${kind}: ${key} @`)),
      ).toBe(true);
  });

  it('keeps same-named function documentation with its own implementation', () => {
    const baseline = [
      'struct A;',
      'struct B;',
      'impl A {',
      '    /// A contract.',
      '    fn new() -> Self { Self }',
      '}',
      'impl B {',
      '    /// B contract.',
      '    fn new() -> Self { Self }',
      '}',
    ].join('\n');
    const changed = baseline
      .replace('/// A contract.', '/// TEMP contract.')
      .replace('/// B contract.', '/// A contract.')
      .replace('/// TEMP contract.', '/// B contract.');
    expect(findings(baseline, baseline)).toEqual([]);
    const actual = findings(baseline, changed);
    expect(actual).toHaveLength(2);
    for (const finding of actual) {
      expect(finding).toContain('fn-body: new');
      expect(finding).toContain('different attribute stack');
    }
  });

  it('attributes imported symbols to their cfg gate', () => {
    const baseline = [
      'mod a { pub const X: u8 = 1; }',
      'mod b { pub const X: u8 = 2; }',
      '#[cfg(unix)]',
      'use a::X;',
      '#[cfg(not(unix))]',
      'use b::X;',
      'fn current() -> u8 { X }',
    ].join('\n');
    expect(findings(baseline, baseline)).toEqual([]);
    expect(findings(baseline, swapCfg(baseline))).toEqual([
      'attribute-stack: use a::X @ s.rs:4 differs',
      'attribute-stack: use b::X @ s.rs:6 differs',
    ]);
    for (const visibility of ['pub', 'pub(crate)']) {
      const present = `${visibility} use std::fs;\nconst X: usize = 1;`;
      const actual = findings(present, 'const X: usize = 1;');
      expect(actual).toEqual([
        `attribute-stack: item use ${visibility} std::fs absent`,
        'import-name: std::fs not imported',
      ]);
    }
    const rootless = baseline
      .replace('use a::X;', 'use {a::X};')
      .replace('use b::X;', 'use {b::X};');
    expect(findings(rootless, rootless)).toEqual([]);
    expect(findings(rootless, swapCfg(rootless))).toEqual([
      'attribute-stack: use a::X @ s.rs:4 differs',
      'attribute-stack: use b::X @ s.rs:6 differs',
    ]);
    const inline =
      '#[cfg(unix)] use std::fs;\nfn f() { let _ = &fs::metadata; }';
    const folded =
      '#[cfg(unix)]\nuse std::fs;\nfn f() { let _ = &fs::metadata; }';
    expect(findings(inline, folded)).toEqual([]);
  });

  it('retains field, enum-variant and macro-arm order in foundation modules', () => {
    const cases = [
      ['enum E {\n    A,\n    B,\n}', 'enum E {\n    B,\n    A,\n}'],
      ['struct P(\n    u8,\n    u16,\n);', 'struct P(\n    u16,\n    u8,\n);'],
      [
        'macro_rules! m {\n    (a) => { 1 };\n    (b) => { 2 };\n}',
        'macro_rules! m {\n    (b) => { 2 };\n    (a) => { 1 };\n}',
      ],
    ];
    for (const [baseline, changed] of cases) {
      expect(findings(baseline, baseline, 'platform.rs')).toEqual([]);
      const actual = findings(baseline, changed, 'platform.rs');
      expect(actual.some((finding) => finding.startsWith('order:'))).toBe(true);
    }
    const attributedBareMacro = [
      'macro_rules! m {',
      '    (',
      '        #[cfg(unix)]',
      '        fn',
      '    ) => { 1 };',
      '}',
      'const X: usize = m!(1);',
    ].join('\n');
    expect(
      findings(attributedBareMacro, attributedBareMacro, 'platform.rs'),
    ).toEqual([]);
    expect(() => findings('#[cfg(unix)]\nfn', '#[cfg(unix)]\nfn')).toThrow(
      /function header at line 2 has no parameter list/,
    );
  });

  it('does not swallow order after attributes or commented imports', () => {
    const functions = [
      '#[cfg(unix)] fn a() { 1 }',
      '#[cfg(unix)] fn b() { 2 }',
    ];
    for (const [baseline, changed] of [
      [functions.join('\n'), functions.slice().reverse().join('\n')],
      [
        '#[cfg(unix)] // guard\nfn a() { 1 }\n#[cfg(unix)] // other\nfn b() { 2 }',
        '#[cfg(unix)] // other\nfn b() { 2 }\n#[cfg(unix)] // guard\nfn a() { 1 }',
      ],
      [
        'use std::{io, fmt}; // imports\nfn a() { 1 }\nfn b() { 2 }',
        'use std::{io, fmt}; // imports\nfn b() { 2 }\nfn a() { 1 }',
      ],
    ]) {
      expect(findings(baseline, baseline)).toEqual([]);
      expect(
        findings(baseline, changed).some((finding) =>
          finding.startsWith('order:'),
        ),
      ).toBe(true);
    }
  });

  it('retains unsafe generic impl cfg bindings for same-named methods', () => {
    const baseline = [
      'unsafe trait A { fn get(&self) -> u8; }',
      'unsafe trait B { fn get(&self) -> u8; }',
      '#[cfg(unix)]',
      'unsafe impl <T> A for T {',
      '    fn get(&self) -> u8 { 1 }',
      '}',
      '#[cfg(windows)]',
      'unsafe impl <T> B for T {',
      '    fn get(&self) -> u8 { 2 }',
      '}',
    ];
    const swapped = [...baseline];
    [swapped[2], swapped[4], swapped[6], swapped[8]] = [
      swapped[6],
      swapped[8],
      swapped[2],
      swapped[4],
    ];
    expect(findings(baseline.join('\n'), baseline.join('\n'))).toEqual([]);
    expect(
      findings(baseline.join('\n'), swapped.join('\n')).filter(
        (finding) =>
          finding.startsWith('fn-body:') && finding.includes('binds'),
      ),
    ).toEqual([
      'fn-body: get @ s.rs:5 binds the body to a different attribute stack or enclosing scope',
      'fn-body: get @ s.rs:9 binds the body to a different attribute stack or enclosing scope',
    ]);
  });

  it('keeps later impl ownership and locations after inline enum expansion', () => {
    const baseline = [
      'enum E { Data { x: u32 } }',
      'trait A {}',
      'trait B {}',
      'impl<T> A for T {',
      '    fn shared() -> u8 { 1 }',
      '}',
      'impl<T> B for T {',
      '    fn shared() -> u8 { 2 }',
      '}',
    ];
    const swapped = [...baseline];
    [swapped[4], swapped[7]] = [baseline[7], baseline[4]];
    expect(findings(baseline.join('\n'), baseline.join('\n'))).toEqual([]);
    expect(
      findings(baseline.join('\n'), swapped.join('\n')).filter(
        (finding) =>
          finding.startsWith('fn-body:') && finding.includes('binds'),
      ),
    ).toEqual([
      'fn-body: shared @ s.rs:5 binds the body to a different attribute stack or enclosing scope',
      'fn-body: shared @ s.rs:8 binds the body to a different attribute stack or enclosing scope',
    ]);
  });

  it('retains outer enum attributes and pending-function locations', () => {
    const outer = [
      '#[repr(isize)] enum E { Unit = { 1 }, Data {',
      '    /// Contract.',
      '    x: u32,',
      '}',
      '}',
    ].join('\n');
    expect(findings(outer, outer)).toEqual([]);
    expect(
      findings(outer, outer.replace('    /// Contract.\n', '\n')),
    ).toContain('attribute-stack: field E::Data::x @ s.rs:3 differs');

    const pending = [
      'enum E { Data { x: u32 }, Other {',
      '    y: u32,',
      '}',
      '}',
      '#[inline]',
      'fn',
      'skip_ws() {}',
    ].join('\n');
    const changed = pending.replace('#[inline]', '#[cold]');
    expect(findings(pending, pending)).toEqual([]);
    expect(findings(pending, changed)).toContain(
      'attribute-stack: fn skip_ws @ s.rs:6 differs',
    );
  });

  it('accepts non-BMP Unicode in a balanced attribute', () => {
    const baseline = '#[doc = "😀"]\nfn f() {}';
    expect(findings(baseline, baseline)).toEqual([]);
  });

  it('keeps block and inner documentation attached to their owners', () => {
    const outer =
      '/** First contract */\nfn one() {}\n/** Second contract */\nfn two() {}';
    const changed = outer
      .replace('First contract', 'TEMP')
      .replace('Second contract', 'First contract')
      .replace('TEMP', 'Second contract');
    expect(findings(outer, outer, 'json.rs')).toEqual([]);
    expect(findings(outer, changed, 'json.rs')).toEqual([
      'attribute-stack: fn one @ json.rs:2 differs',
      'attribute-stack: fn two @ json.rs:4 differs',
    ]);

    const inner = '//! Contract A\n//! Contract B\nfn one() {}';
    expect(findings(inner, inner, 'json.rs')).toEqual([]);
    const reordered = findings(
      inner,
      '//! Contract B\n//! Contract A\nfn one() {}',
      'json.rs',
    );
    expect(reordered).toHaveLength(2);
    expect(reordered.every((finding) => finding.includes('doc <crate>'))).toBe(
      true,
    );
    // A closed block doc comment on the same line as its item now binds to that
    // item: the comparators flag a swapped owner instead of refusing the form.
    const innerMultiLine = '/** Outer contract */ fn one() {}';
    expect(findings(innerMultiLine, innerMultiLine)).toEqual([]);
    const innerSplit = '/** A */ fn one() {}\n/** B */ fn two() {}';
    const innerSwapped = '/** B */ fn one() {}\n/** A */ fn two() {}';
    expect(
      findings(innerSplit, innerSwapped).filter((f) =>
        f.startsWith('attribute-stack:'),
      ),
    ).toEqual([
      'attribute-stack: fn one @ s.rs:1 differs',
      'attribute-stack: fn two @ s.rs:2 differs',
    ]);
  });

  it('preserves Unicode function identifiers and fails named wrapped headers', () => {
    const source = '/// Contract\nfn café() {}';
    expect(findings(source, source, 'json.rs')).toEqual([]);
    expect(findings(source, 'fn café() {}', 'json.rs')).toContain(
      'attribute-stack: fn café @ json.rs:1 differs',
    );
    const wrapped = 'impl<\n    T: AsRef<[u8]>\n> A for T {\n}\n';
    expect(() => findings(wrapped, wrapped)).toThrow(
      'unsupported wrapped impl header at line 1',
    );
  });

  it('binds Unicode fields and enum variants to their own metadata', () => {
    const baseline = `struct S {
    /// First
    café: u8,
    /// Second
    naïve: u8,
}
enum E {
    /// First
    Été,
    /// Second
    冬,
}`;
    const changed = baseline
      .replaceAll('/// First', '/// TEMP')
      .replaceAll('/// Second', '/// First')
      .replaceAll('/// TEMP', '/// Second');
    expect(findings(baseline, baseline, 'json.rs')).toEqual([]);
    expect(findings(baseline, changed, 'json.rs')).toHaveLength(4);
    const stats = {};
    audit({
      monolithLines: baseline.split('\n'),
      moduleMap: new Map([['json.rs', changed.split('\n')]]),
      stats,
    });
    expect(stats.records).toHaveLength(4);
    expect(
      stats.records.every((record) => record.kind === 'attribute-stack'),
    ).toBe(true);
    expect(new Set(stats.records.map((record) => record.key))).toEqual(
      new Set([
        'field S::café',
        'field S::naïve',
        'variant E::Été',
        'variant E::冬',
      ]),
    );
    expect(
      Object.fromEntries(
        stats.records.map((record) => [record.key, record.stack]),
      ),
    ).toEqual({
      'field S::café': '/// Second',
      'field S::naïve': '/// First',
      'variant E::Été': '/// Second',
      'variant E::冬': '/// First',
    });
  });

  it('keeps a complete Unicode name through a pending function header', () => {
    const pending = `#[inline]
fn
café() -> u8 { 1 }
fn caller() -> u8 { café() }
mod tests {
}`;
    const moved = `mod tests {
    #[inline]
    fn
    café() -> u8 { 1 }
}
fn caller() -> u8 { café() }`;
    expect(findings(pending, pending, 'json.rs')).toEqual([]);
    const actual = findings(pending, moved, 'json.rs');
    expect(actual).toHaveLength(1);
    expect(actual[0]).toMatch(/^fn-body: café @ json\.rs:\d+ binds/);
  });

  it('retains documentation after ordinary comment prefixes', () => {
    const baseline = `/* ordinary */ /// First
fn one() {}
/* ordinary */ /// Second
fn two() {}`;
    const changed = baseline
      .replace('First', 'TEMP')
      .replace('Second', 'First')
      .replace('TEMP', 'Second');
    expect(findings(baseline, baseline, 'json.rs')).toEqual([]);
    expect(findings(baseline, changed, 'json.rs')).toEqual([
      'attribute-stack: fn one @ json.rs:2 differs',
      'attribute-stack: fn two @ json.rs:4 differs',
    ]);
    const block = '/* ordinary */ /** Contract */\nfn one() {}';
    expect(findings(block, block, 'json.rs')).toEqual([]);
    expect(findings(block, 'fn one() {}', 'json.rs')).toContain(
      'attribute-stack: fn one @ json.rs:1 differs',
    );
    const module =
      '/* ordinary */ //! Contract A\n/* ordinary */ //! Contract B\nfn one() {}';
    expect(
      findings(
        module,
        '/* ordinary */ //! Contract B\n/* ordinary */ //! Contract A\nfn one() {}',
        'json.rs',
      ),
    ).toHaveLength(2);
    expect(() =>
      findings('fn one() {} /// Contract', 'fn one() {} /// Contract'),
    ).toThrow('unsupported inline documentation');
  });

  it('indexes every same-line use statement without retagging the next item', () => {
    const baseline =
      'use a::b; #[cfg(unix)] use c::d; use e::f;\nfn f() -> usize { 1 }';
    expect(findings(baseline, baseline)).toEqual([]);
    const dropped = 'use a::b;\nfn f() -> usize { 1 }';
    const result = findings(baseline, dropped);
    expect(result).toContain('attribute-stack: item use c::d absent');
    expect(result).toContain('attribute-stack: item use e::f absent');
    expect(result).not.toContain('attribute-stack: fn f differs');
  });

  it('does not derive inline doc depth from an earlier raw comment', () => {
    const statement =
      'fn one() { let x = 1; /// Contract\nconst Y: usize = 2; }';
    expect(findings(`use std::fs; // note\n${statement}`, statement)).toEqual([
      'line-multiset: missing 1x "// note"',
      'attribute-stack: item use std::fs absent',
      'import-name: std::fs not imported',
    ]);
    expect(findings(statement, statement)).toEqual([]);
    const comment = '/* { */\nfn one() {} /// Contract';
    expect(() => findings(comment, comment)).toThrow(
      'unsupported inline documentation at line 2',
    );
  });

  it('preserves raw declaration text across repeated same-line attributes', () => {
    const impls = (a, b) =>
      [
        '#[cfg(unix)] #[allow(dead_code)] impl A {',
        ` fn f() -> u8 { ${a} }`,
        '}',
        '#[cfg(unix)] #[allow(dead_code)] impl B {',
        ` fn f() -> u8 { ${b} }`,
        '}',
      ].join('\n');
    expect(
      findings(impls(1, 2), impls(2, 1)).filter((finding) =>
        finding.startsWith('fn-body: f'),
      ),
    ).toHaveLength(2);
    const scalar =
      '#[cfg(unix)] #[allow(dead_code)] #[must_use] const A: &str = "#[allow(dead_code)]";';
    expect(findings(scalar, scalar)).toEqual([]);
    expect(
      findings(scalar, scalar.replace('#[allow(dead_code)]', '#[deprecated]')),
    ).toContain('attribute-stack: const A @ s.rs:1 differs');
  });

  it('binds swapped cfg gates on bodyless foreign functions', () => {
    const baseline = [
      'trait A {',
      '  #[cfg(unix)]',
      '  fn get(&self) -> u8;',
      '}',
      'trait B {',
      '  #[cfg(windows)]',
      '  fn get(&self) -> u8;',
      '}',
    ].join('\n');
    const changed = baseline
      .replace('#[cfg(unix)]', '#[cfg(TEMP)]')
      .replace('#[cfg(windows)]', '#[cfg(unix)]')
      .replace('#[cfg(TEMP)]', '#[cfg(windows)]');
    expect(findings(baseline, changed, 'json.rs')).toEqual([
      'attribute-stack: fn get @ json.rs:3 binds the attributes to a different enclosing scope or ordinal',
      'attribute-stack: fn get @ json.rs:7 binds the attributes to a different enclosing scope or ordinal',
    ]);
  });

  it('binds bodyless signatures to their own cfg gate in both directions', () => {
    const signature = (value, result, wrapped, receiver) =>
      `fn convert(${wrapped ? '\n' : ''}${receiver ? '&self, ' : ''}value: ${value}${wrapped ? '\n' : ''}) -> ${result};`;
    for (const wrapped of [false, true]) {
      for (const container of ['pub trait Convert {', 'extern "C" {']) {
        const receiver = container.startsWith('pub trait');
        const first = signature('u8', 'u16', wrapped, receiver);
        const second = signature('u16', 'u8', wrapped, receiver);
        const source = (a, b, c, d) =>
          `${container}\n#[cfg(${a})]\n${b}\n#[cfg(${c})]\n${d}\n}`;
        const baseline = source('unix', first, 'windows', second);
        const changed = baseline
          .replace('#[cfg(unix)]', '#[cfg(TEMP)]')
          .replace('#[cfg(windows)]', '#[cfg(unix)]')
          .replace('#[cfg(TEMP)]', '#[cfg(windows)]');
        for (const reverse of [false, true]) {
          const actual = audit({
            monolithLines: baseline.split('\n'),
            moduleMap: new Map([['s.rs', changed.split('\n')]]),
            ...(reverse
              ? { monolithModuleMap: new Map([['s.rs', baseline.split('\n')]]) }
              : {}),
            stats: {},
          });
          expect({ container, wrapped, reverse, actual }).toEqual({
            container,
            wrapped,
            reverse,
            actual: [
              'attribute-stack: fn convert @ s.rs:3 binds the attributes to a different enclosing scope or ordinal',
              `attribute-stack: fn convert @ s.rs:${4 + first.split('\n').length} binds the attributes to a different enclosing scope or ordinal`,
            ],
          });
        }
        expect(findings(baseline, baseline)).toEqual([]);
      }
    }
  });

  it('preserves string content whitespace instead of normalizing it as source layout', () => {
    const program = (middle, raw = true) =>
      [
        `static TEXT: &str = ${raw ? 'r#' : ''}"FIRST`,
        ...middle,
        `LAST"${raw ? '#' : ''};`,
        'fn main() { print!("{TEXT}"); }',
      ].join('\n');
    for (const raw of [true, false]) {
      const baseline = program(['  alpha', ' ', 'beta  ', '// a string'], raw);
      expect(findings(baseline, baseline)).toEqual([]);
      const changed = program(['alpha', '  ', 'beta', '// a string'], raw);
      const actual = findings(baseline, changed);
      expect(actual).toEqual([
        'line-multiset: missing 1x string content "  alpha"',
        'line-multiset: missing 1x string content " "',
        'line-multiset: missing 1x string content "beta  "',
      ]);
    }
    expect(
      findings(program(['pub(crate) delegated']), program(['delegated'])),
    ).toEqual([
      'line-multiset: missing 1x string content "pub(crate) delegated"',
      'attribute-stack: static TEXT @ s.rs:1 has a different declaration value',
    ]);
  });

  it('binds swapped literal values to their owning scalar declarations', () => {
    const sources = (left, right) =>
      `const LEFT: &str = "BEGIN\n${left}\nEND";\nconst RIGHT: &str = "BEGIN\n${right}\nEND";\nfn main() { print!("{}|{}", LEFT, RIGHT); }`;
    const baseline = sources('left-secret\n', 'right-secret\t');
    const changed = sources('right-secret\t', 'left-secret\n');
    for (const reverse of [false, true]) {
      expect(
        audit({
          monolithLines: baseline.split('\n'),
          moduleMap: new Map([['json.rs', changed.split('\n')]]),
          ...(reverse
            ? {
                monolithModuleMap: new Map([['json.rs', baseline.split('\n')]]),
              }
            : {}),
          stats: {},
        }),
      ).toEqual([
        expect.stringContaining('attribute-stack: const LEFT'),
        expect.stringContaining('attribute-stack: const RIGHT'),
      ]);
    }

    const scoped = (left, right) =>
      `mod left {\n#[cfg(unix)]\npub const TEXT: &str = "${left}";\n}\nmod right {\n#[cfg(unix)]\npub const TEXT: &str = "${right}";\n}`;
    const scopedBaseline = scoped('left-value', 'right-value');
    const scopedChanged = scoped('right-value', 'left-value');
    expect(findings(scopedBaseline, scopedBaseline, 'json.rs')).toEqual([]);
    expect(findings(scopedBaseline, scopedChanged, 'json.rs')).toEqual([
      expect.stringContaining('attribute-stack: const TEXT @ json.rs:3'),
      expect.stringContaining('attribute-stack: const TEXT @ json.rs:7'),
    ]);
  });

  it('binds same-named scalar values to their source files', () => {
    const files = (left, right) =>
      new Map([
        ['a.rs', [`#[cfg(unix)] pub const TEXT: &str = "${left}";`]],
        ['b.rs', [`#[cfg(unix)] pub const TEXT: &str = "${right}";`]],
      ]);
    const baseline = files('left-value', 'right-value');
    const monolithLines = [...baseline.values()].flat();
    const run = (changed, monolithModuleMap) =>
      audit({
        monolithLines,
        moduleMap: changed,
        ...(monolithModuleMap ? { monolithModuleMap } : {}),
        stats: {},
      });
    expect(run(baseline, baseline)).toEqual([]);
    const changed = files('right-value', 'left-value');
    const expected = [
      'attribute-stack: const TEXT @ a.rs:1 has a different declaration value',
      'attribute-stack: const TEXT @ b.rs:1 has a different declaration value',
    ];
    expect(run(changed)).toEqual([
      'attribute-stack: const TEXT @ a.rs:1 requires a file-aware baseline to compare same-named scalar owners',
      'attribute-stack: const TEXT @ b.rs:1 requires a file-aware baseline to compare same-named scalar owners',
    ]);
    expect(run(changed, baseline)).toEqual(expected);
  });

  it('does not bind signatures inside macro replacement bodies as real functions', () => {
    const program = (type) =>
      `macro_rules! token_only {\n($name:ident) => {\nfn macroed(&self) -> ${type};\n};\n}\ntrait Real {\n#[cfg(unix)]\nfn real(&self) -> u8;\n}`;
    const check = (baseline, changed) => {
      const stats = {};
      expect(
        audit({
          monolithLines: baseline.split('\n'),
          moduleMap: new Map([['json.rs', changed.split('\n')]]),
          monolithModuleMap: new Map([['json.rs', baseline.split('\n')]]),
          stats,
        }),
      ).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            'line-multiset: missing 1x "fn macroed(&self) -> u8;"',
          ),
          expect.stringContaining('order: macro'),
        ]),
      );
      expect(
        stats.records.filter((record) => record.key === 'fn macroed'),
      ).toEqual([]);
      expect(findings(baseline, baseline, 'json.rs')).toEqual([]);
    };
    check(program('u8'), program('u16'));
    const nested = (type) =>
      `macro_rules! outer {\n() => {\nmacro_rules! nested {\n() => { 1 };\n};\nfn macroed(&self) -> ${type};\n};\n}`;
    check(nested('u8'), nested('u16'));
  });

  it('keeps macro matching in expanded enum line indices', () => {
    const trait = (result) =>
      `#[cfg(unix)]\ntrait T {\nfn real_sig(&self, value: u8) -> ${result};\n}`;
    const program = (result, macroResult = 'u8') =>
      `enum E { A { x: u32, }, B }\nmacro_rules! m {\n() => {\nfn macroed(&self) -> ${macroResult};\n};\n}\n${trait(result)}`;
    const run = (result, macroResult, allow = []) =>
      audit({
        monolithLines: program('u16').split('\n'),
        moduleMap: new Map([
          ['json.rs', program(result, macroResult).split('\n')],
        ]),
        allow,
        stats: {},
      });
    expect(run('u16')).toEqual([]);
    expect(
      run('u8', 'u8', [
        {
          kind: 'line',
          key: 'fn real_sig(&self, value: u8) -> u16;',
          reason: 'waiver for only the original textual signature drift',
        },
      ]),
    ).toEqual([
      'attribute-stack: fn real_sig @ json.rs:9 binds the attributes to a different enclosing scope or ordinal',
    ]);
    const stats = {};
    expect(
      audit({
        monolithLines: program('u16').split('\n'),
        moduleMap: new Map([['json.rs', program('u16', 'u16').split('\n')]]),
        stats,
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining('line-multiset:'),
        expect.stringContaining('order: macro m body'),
      ]),
    );
    expect(
      stats.records.filter(
        (record) =>
          record.kind === 'attribute-stack' && record.key === 'fn macroed',
      ),
    ).toEqual([]);
  });

  it('does not own the declaration following a macro as its body', () => {
    const oneLineMacro = 'macro_rules! m { () => { fn helper(); }; }';
    const program = (result) =>
      `${oneLineMacro}\nfn real_sig(&self) -> ${result};`;
    const run = (result, allow = []) =>
      audit({
        monolithLines: program('u16').split('\n'),
        moduleMap: new Map([['json.rs', program(result).split('\n')]]),
        allow,
        stats: {},
      });
    expect(run('u16')).toEqual([]);
    expect(
      run('u8', [
        {
          kind: 'line',
          key: 'fn real_sig(&self) -> u16;',
          reason:
            'waiver for only the original signature text, not its ownership',
        },
      ]),
    ).toEqual([
      'attribute-stack: fn real_sig @ json.rs:2 binds the attributes to a different enclosing scope or ordinal',
    ]);
  });

  it('never uses a null deduction to hide later non-scalar drift', () => {
    expect(
      audit({
        monolithLines: ['fn alpha();', 'fn beta();'],
        monolithModuleMap: new Map([
          ['a.rs', ['fn alpha();']],
          ['b.rs', ['fn beta();']],
        ]),
        moduleMap: new Map([
          ['a.rs', ['fn beta();']],
          ['b.rs', ['fn alpha();']],
        ]),
        allow: [
          {
            kind: 'item',
            key: 'fn alpha',
            stack: '',
            file: 'b.rs',
            reason: 'alpha intentionally moves into the existing b.rs module',
          },
        ],
        stats: {},
      }),
    ).toEqual([
      'attribute-stack: fn beta @ a.rs:1 binds the attributes to a different source module',
    ]);
  });

  it('does not duplicate a module binding for a body-bearing sibling', () => {
    const baseline = [
      'mod a {',
      ' #[cfg(unix)] fn get() -> u8 { 1 }',
      '}',
      'trait B {',
      ' #[cfg(windows)]',
      ' fn get(&self) -> u8;',
      '}',
    ].join('\n');
    const changed = [
      'mod a {',
      ' #[cfg(windows)] fn get() -> u8 { 1 }',
      '}',
      'trait B {',
      ' #[cfg(unix)]',
      ' fn get(&self) -> u8;',
      '}',
    ].join('\n');
    const result = audit({
      monolithLines: baseline.split('\n'),
      moduleMap: new Map([['lib.rs', changed.split('\n')]]),
      monolithModuleMap: new Map([['lib.rs', baseline.split('\n')]]),
      stats: {},
    });
    const bindings = result.filter((finding) =>
      finding.startsWith('attribute-stack:'),
    );
    expect(bindings).toEqual([
      'attribute-stack: fn get @ lib.rs:2 binds the attributes to a different source module',
      'attribute-stack: fn get @ lib.rs:6 binds the attributes to a different source module',
    ]);
  });

  it('deduplicates only equivalent normalized scalar declarations', () => {
    const allowEntry = {
      kind: 'item',
      key: 'const A',
      file: 'c.rs',
      stack: '',
      reason:
        'two private baseline constants become one shared pub(crate) constant',
    };
    const baseFiles = new Map([
      ['a.rs', ['const A: u8 = 1;']],
      ['b.rs', ['const A: u8 = 1;']],
    ]);
    const run = (value) =>
      audit({
        monolithLines: [...baseFiles.values()].flat(),
        moduleMap: new Map([['c.rs', [`pub(crate) const A: u8 = ${value};`]]]),
        monolithModuleMap: baseFiles,
        allow: [
          {
            kind: 'line',
            key: 'const A: u8 = 1;',
            maxMissing: 1,
            reason: 'one duplicate source line is intentionally removed',
          },
          allowEntry,
        ],
        stats: {},
      });
    expect(run(1)).toEqual([]);
    expect(run(2).some((finding) => finding.startsWith('line-multiset:'))).toBe(
      true,
    );
  });

  it('scopes scalar relocation exemptions to the actual source owner', () => {
    const baseline = new Map([
      ['a.rs', ['const A: u8 = 1;']],
      ['b.rs', ['const A: u8 = 1;']],
    ]);
    const actual = new Map([
      ['c.rs', ['pub(crate) const A: u8 = 1;']],
      ['d.rs', ['pub(crate) const A: u8 = 1;']],
    ]);
    const run = (allow) => {
      const stats = {};
      const result = audit({
        monolithLines: [...baseline.values()].flat(),
        monolithModuleMap: baseline,
        moduleMap: actual,
        allow,
        stats,
      });
      return { result, stats };
    };
    expect(run([]).result).toEqual([
      'attribute-stack: const A @ c.rs:1 binds the attributes to a different source module',
      'attribute-stack: const A @ d.rs:1 binds the attributes to a different source module',
    ]);
    expect(
      run([
        {
          kind: 'item',
          key: 'const A',
          file: 'c.rs',
          stack: '',
          reason: 'only c.rs relocation is reviewed',
        },
      ]).result,
    ).toEqual([
      'attribute-stack: const A @ d.rs:1 binds the attributes to a different source module',
    ]);
  });

  it('keeps four-slash comments out of the documentation stack', () => {
    const baseline = '//// Alpha\nfn one() {}\n//// Beta\nfn two() {}';
    const changed = '//// Beta\nfn one() {}\n//// Alpha\nfn two() {}';
    expect(findings(baseline, changed)).toEqual([]);
  });

  it('matches block inner documentation per line, not per character', () => {
    const block = [
      'mod x {',
      '/*! Alpha */',
      '/*! Beta */',
      'fn f() {}',
      '}',
    ].join('\n');
    const line = ['mod x {', '//! Alpha', '//! Beta', 'fn f() {}', '}'].join(
      '\n',
    );
    const swapDocs = (text) =>
      text
        .replace('Alpha', 'TEMP')
        .replace('Beta', 'Alpha')
        .replace('TEMP', 'Beta');
    const blockFindings = findings(block, swapDocs(block)).map((finding) =>
      finding.startsWith('order:') ? 'order' : finding,
    );
    const lineFindings = findings(line, swapDocs(line)).map((finding) =>
      finding.startsWith('order:') ? 'order' : finding,
    );
    expect(blockFindings).toEqual(lineFindings);
  });

  it('fails closed for a declaration opener with a nested const-expression body', () => {
    const source = ['struct S { field: [u8; {', '  1', '}] }'].join('\n');
    expect(() => findings(source, source)).toThrow(
      'declaration struct S opens its body on a line that nests further content',
    );
  });

  it('binds declarations that share a multiline attribute closing line', () => {
    const program = (a, b) =>
      [
        '#[cfg(all(',
        '    unix,',
        `))] const A: u8 = ${a};`,
        '#[cfg(all(',
        '    not(unix),',
        `))] const B: u8 = ${b};`,
      ].join('\n');
    const baseline = program(1, 2);
    expect(findings(baseline, baseline)).toEqual([]);
    const actual = findings(baseline, program(2, 1));
    expect(
      actual.filter((finding) =>
        finding.includes('has a different declaration value'),
      ),
    ).toHaveLength(2);
    expect(actual).toEqual(
      expect.arrayContaining([
        expect.stringContaining('attribute-stack: const A'),
        expect.stringContaining('attribute-stack: const B'),
      ]),
    );
  });

  it('hashes the whole body of parenthesized and bracketed macro_rules', () => {
    const program = (open, close, second) =>
      [
        `macro_rules! m ${open}`,
        '    () => { a };',
        `    ($x:expr) => { ${second} };`,
        `${close}${open === '{' ? '' : ';'}`,
        'fn after() {}',
      ].join('\n');
    for (const [open, close] of [
      ['(', ')'],
      ['[', ']'],
    ]) {
      const baseline = program(open, close, 'b');
      expect(findings(baseline, baseline)).toEqual([]);
      const actual = findings(baseline, program(open, close, 'c'));
      expect(actual).toEqual(
        expect.arrayContaining([
          expect.stringContaining('order: macro m body'),
        ]),
      );
    }
    const delimiterOnly = 'macro_rules! m ( () => ( 1 ); );';
    expect(findings(delimiterOnly, delimiterOnly)).toEqual([]);
  });

  it('assigns exact source-owner matches before cross-file fallbacks', () => {
    const baseline = new Map([
      ['json.rs', ['#[cfg(unix)] fn helper() -> u8 { 1 }']],
      ['sha256.rs', ['fn helper() -> u8 { 2 }', 'fn caller() {}']],
    ]);
    const actual = new Map([
      ['json.rs', []],
      ['sha256.rs', ['fn helper() -> u8 { 2 }', 'fn caller() {}']],
    ]);
    const monolithLines = [...baseline.values()].flat();
    const run = (allow, stats = {}) => ({
      findings: audit({
        monolithLines,
        moduleMap: actual,
        monolithModuleMap: baseline,
        allow,
        stats,
      }),
      stats,
    });
    const withoutWaiver = run([]);
    expect(
      withoutWaiver.findings.filter(
        (finding) =>
          finding.startsWith('attribute-stack: fn helper') &&
          finding.includes('@ sha256.rs'),
      ),
    ).toEqual([]);
    const allow = [
      {
        kind: 'item',
        key: 'fn helper',
        stack: '',
        file: 'sha256.rs',
        reason: 'the surviving file must not need a waiver',
      },
    ];
    const withWaiver = run(allow);
    expect(withWaiver.stats.used).toEqual([]);
    expect(withWaiver.stats.unused).toEqual(allow);
  });

  it('excludes source indentation from string-content keys', () => {
    const baseline = 'fn f() -> u32 { let s = "hi"; 1 }';
    expect(findings(baseline, `        ${baseline}`)).toEqual([]);
    expect(findings(baseline, baseline.replace('"hi"', '"ho"'))).toEqual(
      expect.arrayContaining([expect.stringContaining('string content "hi"')]),
    );
    const rawQuote = 'fn f() -> u32 { let s = r#"a"b"#; 1 }';
    expect(findings(rawQuote, rawQuote)).toEqual([]);
    expect(
      findings(rawQuote, rawQuote.replace('a"b', 'a b')).filter((finding) =>
        finding.includes('string content'),
      ),
    ).toHaveLength(1);
  });

  it('clears macro body ownership after a one-line macro before a braced trait', () => {
    const program = (result) =>
      [
        'macro_rules! m { () => { fn helper(); }; }',
        'trait T {',
        `    fn real_sig(&self) -> ${result};`,
        '}',
      ].join('\n');
    expect(findings(program('u16'), program('u16'))).toEqual([]);
    expect(findings(program('u16'), program('u8'))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('attribute-stack: fn real_sig'),
      ]),
    );
  });

  it('accepts equivalent recursive use-tree grouping', () => {
    const baseline = [
      'use std::{',
      '    fmt,',
      '    io::{self, Read},',
      '};',
    ].join('\n');
    const changed = [
      'use std::fmt;',
      'use std::io;',
      'use std::io::Read;',
    ].join('\n');
    expect(findings(baseline, baseline)).toEqual([]);
    expect(findings(baseline, changed)).toEqual([]);
  });
});
