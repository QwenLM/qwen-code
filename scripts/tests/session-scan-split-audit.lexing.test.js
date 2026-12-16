/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { audit } from '../session-scan-split-audit.mjs';

// R7-1: every legal Rust construct the lexer does not recognise either hides a
// real drift or accuses a faithful port of dropping an upstream item. Each case
// below pins one entrance, with the control that proves the fixture can fail.
describe('session-scan split audit lexing', () => {
  const keys = (baseline, port) => {
    const stats = {};
    audit({
      monolithLines: baseline,
      moduleMap: new Map([['s.rs', port]]),
      stats,
    });
    return stats.records
      .filter((r) => r.kind === 'attribute-stack')
      .map((r) => r.key)
      .sort();
  };
  const findings = (baseline, port) => {
    const stats = {};
    const f = audit({
      monolithLines: baseline,
      moduleMap: new Map([['s.rs', port]]),
      stats,
    });
    return f;
  };
  const swapLastDocPair = (lines) => {
    const idx = [];
    lines.forEach((l, i) => {
      if (l.trim() === '/// First.' || l.trim() === '/// Second.') idx.push(i);
    });
    const [a, b] = idx.slice(-2);
    const out = [...lines];
    out[a] = lines[b];
    out[b] = lines[a];
    return out;
  };

  it('does not let a block comment move the container boundary', () => {
    for (const comment of ['    /* } */', '    /* { */']) {
      const baseline = [
        'struct S {',
        '    /// First.',
        '    a: u32,',
        comment,
        '    /// Second.',
        '    b: u32,',
        '}',
        'fn later() -> u32 {',
        '    1',
        '}',
      ];
      expect(keys(baseline, swapLastDocPair(baseline))).toEqual([
        'field S::a',
        'field S::b',
      ]);
      expect(keys(baseline, baseline)).toEqual([]);
    }
    // A nested block comment must not close early either. The `}` sits AFTER
    // the inner close, so only the nesting depth keeps it inside the comment:
    // with `depth += 0` on the nested opener the inner `*/` ends the comment
    // and the brace closes the struct early, dropping `field S::b`.
    const nested = [
      'struct S {',
      '    /// First.',
      '    a: u32,',
      '    /* outer /* inner */ } */',
      '    /// Second.',
      '    b: u32,',
      '}',
    ];
    expect(keys(nested, swapLastDocPair(nested))).toEqual([
      'field S::a',
      'field S::b',
    ]);
  });

  it('does not let a multi-line string move the function-body boundary', () => {
    // R7-1 residual: a string content line that is exactly `}` used to read as
    // the body's closing brace, truncating fnBodies so a later statement-level
    // attribute swap compared clean — fn-body was cut short, order skips
    // attribute lines, and a swap leaves the line multiset unchanged.
    const swapAttrs = (lines) => {
      const out = [...lines];
      const a = lines.indexOf('    #[cfg(unix)]');
      const b = lines.indexOf('    #[cfg(not(unix))]');
      out[a] = lines[b];
      out[b] = lines[a];
      return out;
    };
    const body = (open, close) => [
      'fn f() {',
      `    let s = ${open}`,
      '}',
      close,
      '    #[cfg(unix)]',
      '    let x = 1;',
      '    #[cfg(not(unix))]',
      '    let y = 2;',
      '}',
    ];
    const fnBody = (baseline, port) =>
      findings(baseline, port).filter((f) => f.startsWith('fn-body:'));
    for (const [open, close] of [
      ['r#"', '"#;'],
      ['"', '";'],
    ]) {
      const baseline = body(open, close);
      expect(fnBody(baseline, swapAttrs(baseline))).toEqual([
        'fn-body: f @ s.rs:1 differs',
      ]);
      expect(findings(baseline, baseline)).toEqual([]);
    }
    // Control: the same swap with no multi-line string is reported as well, so
    // the assertions above are not carried by an unrelated difference.
    const control = [
      'fn f() {',
      '    let s = 1;',
      '    #[cfg(unix)]',
      '    let x = 1;',
      '    #[cfg(not(unix))]',
      '    let y = 2;',
      '}',
    ];
    expect(fnBody(control, swapAttrs(control))).toEqual([
      'fn-body: f @ s.rs:1 differs',
    ]);
  });

  it('ends an attribute at its bracket close and replays the rest as code', () => {
    // The remainder has to open a container. A `mod` opens none, so its inner
    // items are indexed as top-level whether or not the remainder is replayed;
    // a struct remainder makes the replay load-bearing.
    const baseline = [
      'struct S {',
      '    a: u32,',
      '}',
      '#[cfg(unix)] struct T {',
      '    /// First.',
      '    a: u32,',
      '    /// Second.',
      '    b: u32,',
      '}',
    ];
    expect(keys(baseline, swapLastDocPair(baseline))).toEqual([
      'field T::a',
      'field T::b',
    ]);
    expect(keys(baseline, baseline)).toEqual([]);

    // A trailing comment after the close is not a reason to swallow the file.
    const guarded = [
      'struct S {',
      '    #[cfg(unix)] // guard',
      '    /// First.',
      '    a: u32,',
      '    /// Second.',
      '    b: u32,',
      '}',
      'fn f() -> u32 {',
      '    1',
      '}',
    ];
    expect(keys(guarded, swapLastDocPair(guarded))).toEqual([
      'field S::a',
      'field S::b',
    ]);
    const plain = guarded.map((l) =>
      l === '    #[cfg(unix)] // guard' ? '    #[cfg(unix)]' : l,
    );
    expect(findings(plain, guarded).some((f) => /absent/.test(f))).toBe(false);
  });

  it('keys raw-identifier items by their full name', () => {
    const baseline = [
      '/// First.',
      'struct r#foo {',
      '    a: u32,',
      '}',
      '',
      '/// Second.',
      'struct r#bar {',
      '    b: u32,',
      '}',
    ];
    const swapped = [
      '/// Second.',
      'struct r#foo {',
      '    a: u32,',
      '}',
      '',
      '/// First.',
      'struct r#bar {',
      '    b: u32,',
      '}',
    ];
    expect(keys(baseline, swapped)).toEqual(['struct r#bar', 'struct r#foo']);
    expect(keys(baseline, baseline)).toEqual([]);
  });

  it('indexes items whose generic list nests bounds', () => {
    const baseline = [
      '/// First.',
      '#[cfg(unix)]',
      'impl <T: AsRef<[u8]>> Foo for T {',
      '    fn f() {}',
      '}',
      '/// Second.',
      '#[cfg(windows)]',
      'unsafe impl <T: AsRef<[u8]>> Bar for T {',
      '    fn g() {}',
      '}',
    ];
    expect(keys(baseline, swapLastDocPair(baseline))).toEqual([
      'impl Bar',
      'impl Foo',
    ]);
    expect(keys(baseline, baseline)).toEqual([]);
  });

  it('does not treat a shift in an array return length as a generic opener', () => {
    const baseline = ['fn f() -> [u8; 1 << 10] {', '    [0; 1024]', '}'];
    expect(findings(baseline, baseline)).toEqual([]);
    expect(
      findings(baseline, [
        'fn f() -> [u8; 1 << 11] {',
        '    [0; 2048]',
        '}',
      ]).filter((finding) => finding.startsWith('fn-body:')),
    ).toEqual(['fn-body: f @ s.rs:1 differs']);
  });

  it('keeps a const-generic return type outside the function body', () => {
    for (const type of ['Foo<{ 1 }>', 'Foo <{ 1 }>']) {
      const baseline = [
        'struct Foo<const N: usize>;',
        `fn f() -> ${type}`,
        '{',
        '    #[cfg(unix)]',
        '    let v = 1;',
        '    #[cfg(windows)]',
        '    let v = 2;',
        '    Foo',
        '}',
      ];
      const swapped = [...baseline];
      [swapped[4], swapped[6]] = [swapped[6], swapped[4]];
      expect(findings(baseline, baseline)).toEqual([]);
      expect(
        findings(baseline, swapped).filter((finding) =>
          finding.startsWith('fn-body:'),
        ),
      ).toEqual(['fn-body: f @ s.rs:2 differs']);
    }
  });

  it('keys a positional field whose array type wraps across lines', () => {
    const baseline = [
      'struct S(',
      '    /// First.',
      '    [u8;',
      '        32],',
      '    /// Second.',
      '    u64,',
      ');',
    ];
    expect(keys(baseline, swapLastDocPair(baseline))).toEqual([
      'field S::0',
      'field S::1',
    ]);
    expect(keys(baseline, baseline)).toEqual([]);

    // The trailing comment sits on the `[u8;` line, so the array opener is
    // recognised only after comments are masked: testing the raw line for the
    // `;` loses `field S::1`.
    const commented = baseline.map((l) =>
      l === '    [u8;' ? '    [u8; // first' : l,
    );
    expect(keys(commented, swapLastDocPair(commented))).toEqual([
      'field S::0',
      'field S::1',
    ]);
    expect(keys(commented, commented)).toEqual([]);
  });

  it('does not let a single-line use swallow later reordering', () => {
    // The import filter must stop at the `;` of a one-line `use`. Leaving
    // `inImport` set unconditionally skips every later line, so the order
    // comparator sees nothing and a real swap compares clean.
    const baseline = ['use std::fs;', 'fn a() {}', 'fn b() {}'];
    const swapped = ['use std::fs;', 'fn b() {}', 'fn a() {}'];
    expect(
      findings(baseline, swapped).filter((f) => f.startsWith('order:')),
    ).toEqual(['order: s.rs line "fn a() {}" out of sequence']);
    expect(findings(baseline, baseline)).toEqual([]);
  });

  it('drops a closed attribute continuation from the order comparison', () => {
    const baseline = [
      'const A: u32 = 1;',
      'fn z() {}',
      '#[cfg(any(',
      '    test,',
      '))]',
      'use std::io;',
    ];
    const importMoved = [
      '#[cfg(any(',
      '    test,',
      '))]',
      'use std::io;',
      'const A: u32 = 1;',
      'fn z() {}',
    ];
    expect(findings(baseline, importMoved)).toEqual([]);
    expect(findings(baseline, baseline)).toEqual([]);
  });

  it('decides body-vs-declaration lexically, not by trailing text', () => {
    const plain = ['fn a() -> u32 { 1 }', 'fn b() -> u32 {', '    2', '}'];
    const commented = [
      'fn a() -> u32 { 1 } // note',
      'fn b() -> u32 {',
      '    2',
      '}',
    ];
    expect(
      findings(plain, commented).some((f) => /fn-body: b absent/.test(f)),
    ).toBe(false);
    expect(
      findings(commented, plain).some((f) => /fn-body: b absent/.test(f)),
    ).toBe(false);

    // A brace inside a *block* comment must not open a body. `scanCodeLine`
    // skips `//` tails itself, so only a block comment separates the masking
    // step from the per-line lexer.
    const braceComment = [
      'fn a() -> u32 { 1 } /* { */',
      'fn b() -> u32 {',
      '    2',
      '}',
    ];
    expect(
      findings(plain, braceComment).some((f) => /fn-body: b absent/.test(f)),
    ).toBe(false);

    const flat = [
      'trait T {',
      '    fn a(&self);',
      '}',
      'fn c() -> u32 {',
      '    3',
      '}',
    ];
    const wrapped = [
      'trait T {',
      '    fn a(',
      '        &self,',
      '    );',
      '}',
      'fn c() -> u32 {',
      '    3',
      '}',
    ];
    expect(
      findings(flat, wrapped).some((f) => /fn-body: c absent/.test(f)),
    ).toBe(false);
    expect(
      findings(wrapped, flat).some((f) => /fn-body: c absent/.test(f)),
    ).toBe(false);
  });

  it('ignores a block-commented-out attribute instead of eating the file', () => {
    const baseline = [
      '/*',
      '#[cfg(feature = "legacy")]',
      '*/',
      '/// First.',
      'fn current() -> u32 {',
      '    1',
      '}',
      '/// Second.',
      'fn other() -> u32 {',
      '    2',
      '}',
    ];
    expect(keys(baseline, swapLastDocPair(baseline))).toEqual([
      'fn current',
      'fn other',
    ]);
    expect(keys(baseline, baseline)).toEqual([]);
  });

  it('skips the opening quote of a hashes-less raw string', () => {
    for (const decl of ['const R: &str = r"/*";', 'const R: &[u8] = br"x";']) {
      const baseline = [
        decl,
        '/// First.',
        'struct A {',
        '    a: u32,',
        '}',
        '/// Second.',
        'struct B {',
        '    b: u32,',
        '}',
      ];
      expect(keys(baseline, swapLastDocPair(baseline))).toEqual([
        'struct A',
        'struct B',
      ]);
      expect(keys(baseline, baseline)).toEqual([]);
    }
  });

  it('records both attributes when two share one line', () => {
    const attr = '#[cfg(unix)] #[allow(dead_code)]';
    const baseline = [
      attr,
      'struct A {',
      '    a: u32,',
      '}',
      'struct B {',
      '    b: u32,',
      '}',
    ];
    const moved = [
      'struct A {',
      '    a: u32,',
      '}',
      attr,
      'struct B {',
      '    b: u32,',
      '}',
    ];
    // Moving the line swaps which item owns both attributes.
    expect(keys(baseline, moved)).toEqual(['struct A', 'struct B']);
    const single = attr.replace(' #[allow(dead_code)]', '');
    expect(
      keys(
        baseline.map((l) => (l === attr ? single : l)),
        moved.map((l) => (l === attr ? single : l)),
      ),
    ).toEqual(['struct A', 'struct B']);
  });

  it('indexes tuple fields whose lines carry trailing comments', () => {
    const baseline = [
      'struct S(',
      '    /// First.',
      '    u32, // first',
      '    /// Second.',
      '    u64, // second',
      ');',
    ];
    expect(keys(baseline, swapLastDocPair(baseline))).toEqual([
      'field S::0',
      'field S::1',
    ]);
    expect(keys(baseline, baseline)).toEqual([]);
  });

  it('opens a body only at a top-level brace on the signature line', () => {
    const baseline = [
      'fn f() -> [u8; { N }]',
      '{',
      '    #[cfg(unix)]',
      '    1',
      '    #[cfg(windows)]',
      '    2',
      '}',
    ];
    const swapped = baseline
      .join('\n')
      .replace('#[cfg(unix)]', '#[cfg(__T__)]')
      .replace('#[cfg(windows)]', '#[cfg(unix)]')
      .replace('#[cfg(__T__)]', '#[cfg(windows)]')
      .split('\n');
    expect(findings(baseline, baseline)).toEqual([]);
    expect(
      findings(baseline, swapped).some((f) => f.startsWith('fn-body: f')),
    ).toBe(true);
  });

  it('treats brackets inside an attribute string as text, not as its close', () => {
    for (const attr of [
      '#[doc = "see [u8"]',
      '#[doc = "returns ] on error"]',
    ]) {
      const baseline = [
        attr,
        'fn f() -> u32 {',
        '    1',
        '}',
        'fn g() -> u32 {',
        '    2',
        '}',
      ];
      const moved = [
        'fn f() -> u32 {',
        '    1',
        '}',
        attr,
        'fn g() -> u32 {',
        '    2',
        '}',
      ];
      expect(keys(baseline, moved)).toEqual(['fn f', 'fn g']);
      expect(keys(baseline, baseline)).toEqual([]);
    }
  });

  it('does not carry an escape across a line boundary', () => {
    const baseline = [
      'const S: &str = "abc \\',
      '";',
      '/// First.',
      'struct A {',
      '    a: u32,',
      '}',
      '/// Second.',
      'struct B {',
      '    b: u32,',
      '}',
    ];
    expect(keys(baseline, swapLastDocPair(baseline))).toEqual([
      'struct A',
      'struct B',
    ]);
    expect(keys(baseline, baseline)).toEqual([]);
  });

  it('fails closed on an attribute that never closes its bracket', () => {
    expect(() =>
      keys(['#[cfg(unix)', 'struct S {', 'a: u32,', '}'], []),
    ).toThrow(/attribute .* never closes its bracket/);
  });

  it('reports a body swap when a multiline function close has a comment', () => {
    // Masking preserves columns, so the comment leaves trailing spaces.
    const baseline = [
      'fn f() -> usize {',
      '    #[cfg(unix)]',
      '    let v = 1;',
      '    #[cfg(windows)]',
      '    let v = 2;',
      '    v',
      '} // note',
    ];
    const swapped = baseline
      .join('\n')
      .replace('#[cfg(unix)]', '#[cfg(__T__)]')
      .replace('#[cfg(windows)]', '#[cfg(unix)]')
      .replace('#[cfg(__T__)]', '#[cfg(windows)]')
      .split('\n');
    expect(findings(baseline, baseline)).toEqual([]);
    expect(findings(baseline, swapped)).toEqual([
      'fn-body: f @ s.rs:1 differs',
    ]);
  });

  it('keeps balanced signature blocks nested across signature lines', () => {
    for (const header of [
      ['fn f() -> [u8;', '    { 1 }', '] {'],
      ['fn f(', '    value: (u8, u8),', ') -> usize {'],
      ['fn f', '<', '    T,', '>(value: (T, T)) -> usize where T: Copy {'],
    ]) {
      const baseline = [
        ...header,
        '    #[cfg(unix)]',
        '    let v = [1];',
        '    #[cfg(windows)]',
        '    let v = [2];',
        '    v',
        '}',
      ];
      const swapped = baseline
        .join('\n')
        .replace('#[cfg(unix)]', '#[cfg(__T__)]')
        .replace('#[cfg(windows)]', '#[cfg(unix)]')
        .replace('#[cfg(__T__)]', '#[cfg(windows)]')
        .split('\n');
      expect(findings(baseline, baseline)).toEqual([]);
      expect(findings(baseline, swapped)).toEqual([
        'fn-body: f @ s.rs:1 differs',
      ]);
    }
  });

  it('fails closed on an unterminated function signature or body', () => {
    for (const lines of [['fn f('], ['fn f() {', '    1']]) {
      expect(() => findings(lines, lines)).toThrow(
        /function f is still open at end of file/,
      );
    }
  });

  it('keeps a nested block that shares the function indentation', () => {
    const baseline = [
      'fn f() -> usize {',
      '    {',
      '}',
      '    #[cfg(unix)]',
      '    let v = 1;',
      '    #[cfg(windows)]',
      '    let v = 2;',
      '    v',
      '}',
    ];
    const swapped = baseline
      .join('\n')
      .replace('#[cfg(unix)]', '#[cfg(__T__)]')
      .replace('#[cfg(windows)]', '#[cfg(unix)]')
      .replace('#[cfg(__T__)]', '#[cfg(windows)]')
      .split('\n');
    expect(findings(baseline, baseline)).toEqual([]);
    expect(findings(baseline, swapped)).toEqual([
      'fn-body: f @ s.rs:1 differs',
    ]);
  });

  it('allows a block comment immediately before a function close', () => {
    const lines = ['fn f() {', '/* note */}'];
    expect(findings(lines, lines)).toEqual([]);
  });

  it('keeps the next function after closing a function and impl together', () => {
    const baseline = [
      'struct S;',
      'impl S {',
      '    fn f() {',
      '    } }',
      'fn g() -> usize {',
      '    #[cfg(unix)]',
      '    let v = 1;',
      '    #[cfg(windows)]',
      '    let v = 2;',
      '    v',
      '}',
    ];
    const swapped = baseline
      .join('\n')
      .replace('#[cfg(unix)]', '#[cfg(__T__)]')
      .replace('#[cfg(windows)]', '#[cfg(unix)]')
      .replace('#[cfg(__T__)]', '#[cfg(windows)]')
      .split('\n');
    expect(findings(baseline, baseline)).toEqual([]);
    expect(findings(baseline, swapped)).toEqual([
      'fn-body: g @ s.rs:5 differs',
    ]);
  });

  it('recognises a function name split from its parameter list', () => {
    const baseline = [
      'fn f',
      '() -> usize {',
      '    #[cfg(unix)]',
      '    let v = 1;',
      '    #[cfg(windows)]',
      '    let v = 2;',
      '    v',
      '}',
    ];
    const swapped = baseline
      .join('\n')
      .replace('#[cfg(unix)]', '#[cfg(__T__)]')
      .replace('#[cfg(windows)]', '#[cfg(unix)]')
      .replace('#[cfg(__T__)]', '#[cfg(windows)]')
      .split('\n');
    expect(findings(baseline, baseline)).toEqual([]);
    expect(findings(baseline, swapped)).toEqual([
      'fn-body: f @ s.rs:1 differs',
    ]);
  });

  it('recognises a generic parameter list that spans lines', () => {
    const baseline = [
      'fn f<',
      '    T,',
      '>(_: T) -> usize',
      'where',
      '    T: Copy,',
      '{',
      '    #[cfg(unix)]',
      '    let v = 1;',
      '    #[cfg(windows)]',
      '    let v = 2;',
      '    v',
      '}',
    ];
    const swapped = baseline
      .join('\n')
      .replace('#[cfg(unix)]', '#[cfg(__T__)]')
      .replace('#[cfg(windows)]', '#[cfg(unix)]')
      .replace('#[cfg(__T__)]', '#[cfg(windows)]')
      .split('\n');
    expect(findings(baseline, baseline)).toEqual([]);
    expect(findings(baseline, swapped)).toEqual([
      'fn-body: f @ s.rs:1 differs',
    ]);
  });

  it('allows blank and comment lines before the parameter list', () => {
    for (const [leading, parameters] of [
      ['fn f', '() -> usize {'],
      ['fn', 'f() -> usize {'],
    ]) {
      for (const separator of ['', '// between', '/* between */']) {
        const baseline = [
          leading,
          separator,
          parameters,
          '    #[cfg(unix)]',
          '    let v = 1;',
          '    #[cfg(windows)]',
          '    let v = 2;',
          '    v',
          '}',
        ];
        const swapped = baseline
          .join('\n')
          .replace('#[cfg(unix)]', '#[cfg(__T__)]')
          .replace('#[cfg(windows)]', '#[cfg(unix)]')
          .replace('#[cfg(__T__)]', '#[cfg(windows)]')
          .split('\n');
        expect(findings(baseline, baseline)).toEqual([]);
        expect(findings(baseline, swapped)).toEqual([
          'fn-body: f @ s.rs:1 differs',
        ]);
      }
    }
  });

  it('does not confuse a macro keyword token with a function', () => {
    const lines = [
      'macro_rules! m {',
      '    (',
      '        fn hidden',
      '    ) => {',
      '        1',
      '    };',
      '}',
      'const X: usize = m!(fn hidden);',
    ];
    expect(findings(lines, lines)).toEqual([]);
    const parenthesized = lines.map((line) =>
      line.replaceAll('fn hidden', 'fn hidden()'),
    );
    expect(findings(parenthesized, parenthesized)).toEqual([]);
  });

  it('does not treat fn-like macro tokens as functions', () => {
    const baseline = [
      'macro_rules! m {',
      '    (fn hidden() => {1}) => {1};',
      '}',
      'const X: usize = m!(',
      '    fn hidden() => {1}',
      ');',
    ];
    const changed = baseline.map((line) => line.replaceAll('=> {1}', '=> {2}'));
    const actual = findings(baseline, changed);
    expect(actual).toEqual(
      expect.arrayContaining([
        'line-multiset: missing 1x "(fn hidden() => {1}) => {1};"',
        'line-multiset: missing 1x "fn hidden() => {1}"',
        'order: s.rs line "(fn hidden() => {2}) => {2};" out of sequence',
      ]),
    );
    expect(
      actual.filter((finding) => finding.startsWith('order: macro m body ')),
    ).toHaveLength(2);
    expect(actual).toHaveLength(6);
    expect(actual).toEqual(
      expect.arrayContaining([
        expect.stringContaining('attribute-stack: const X'),
      ]),
    );
    expect(actual.some((finding) => finding.startsWith('fn-body:'))).toBe(
      false,
    );
  });

  it('recognises a function declared after an outer attribute', () => {
    for (const header of [
      '#[allow(dead_code)] fn f() -> usize {',
      '#[allow(dead_code)\n] fn f() -> usize {',
    ]) {
      const baseline = [
        ...header.split('\n'),
        '    #[cfg(unix)]',
        '    let v = 1;',
        '    #[cfg(windows)]',
        '    let v = 2;',
        '    v',
        '}',
      ];
      const swapped = baseline
        .join('\n')
        .replace('#[cfg(unix)]', '#[cfg(__T__)]')
        .replace('#[cfg(windows)]', '#[cfg(unix)]')
        .replace('#[cfg(__T__)]', '#[cfg(windows)]')
        .split('\n');
      expect(findings(baseline, baseline)).toEqual([]);
      const fnLine = header.split('\n').length;
      expect(findings(baseline, swapped)).toEqual([
        `fn-body: f @ s.rs:${fnLine} differs`,
      ]);
    }
  });

  it('does not include standalone outer attributes in function bodies', () => {
    const baseline = [
      'struct S;',
      'impl S {',
      '    #[inline(always)]',
      '    pub(crate) fn skip_ws(&mut self) {',
      '    }',
      '}',
    ];
    const dropped = baseline.filter((line) => line !== '    #[inline(always)]');
    expect(findings(baseline, dropped)).toEqual([
      'line-multiset: missing 1x "#[inline(always)]"',
      'attribute-stack: fn skip_ws @ s.rs:3 differs',
    ]);
  });

  it('fails closed on a container left open at end of file', () => {
    expect(() => keys(['struct S {', '    a: u32,'], [])).toThrow(
      /declaration struct S is still open at end of file/,
    );
  });
});
