/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { audit } from '../session-scan-split-audit.mjs';

describe('session-scan split audit declarations', () => {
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

  // R6-1: a header/body opener the scanner cannot classify must never leave the
  // fields unindexed, because a swap between two unindexed fields compares clean.
  const swapDocs = (lines) =>
    lines
      .join('\n')
      .replace('/// First.', '/// __TMP__')
      .replace('/// Second.', '/// First.')
      .replace('/// __TMP__', '/// Second.')
      .split('\n');
  const attrKeys = (baseline, port) => {
    const stats = {};
    audit({
      monolithLines: baseline,
      moduleMap: new Map([['json.rs', port]]),
      stats,
    });
    return stats.records
      .filter((r) => r.kind === 'attribute-stack')
      .map((r) => r.key)
      .sort();
  };

  it('never indexes an orphan closing token with a comma as a field', () => {
    // This is deliberately malformed input, not a claimed legal Rust shape.
    // Payload accounting can reject valid nested types first; each orphan must
    // still be rejected here so best-effort parsing cannot invent field slots.
    for (const close of ['>', ']', ',']) {
      const wrapped = [
        'pub(crate) struct P(',
        `    ${close},`,
        '    /// First.',
        '    bool,',
        '    /// Second.',
        '    char,',
        ');',
      ];
      const flat = wrapped.filter((l) => l !== `    ${close},`);
      expect(attrKeys(wrapped, flat), close).toEqual([]);
      expect(attrKeys(wrapped, swapDocs(wrapped)), close).toEqual([
        'field P::0',
        'field P::1',
      ]);
    }
  });

  it('keeps a missing field visible after a comment-prefixed orphan is removed', () => {
    const baseline = [
      'pub(crate) struct S(',
      '/*a*/ bool,',
      '/*b*/ char,',
      ');',
    ];
    const withOrphan = [
      'pub(crate) struct S(',
      '/*a*/ bool,',
      '/*end*/),',
      '/*b*/ char,',
      ');',
    ];
    // This malformed shape isolates the comment-masked guard from the
    // raw-line ')' shortcut. Dropping the guard would hide the missing field.
    expect(attrKeys(baseline, baseline)).toEqual([]);
    expect(attrKeys(baseline, withOrphan), '/*end*/),').toEqual(['field S::1']);
  });

  it('opens a variant field container when its brace or paren is on the next line', () => {
    const braceNextLine = [
      'enum E {',
      '    Data',
      '    {',
      '        #[cfg(unix)]',
      '        a: u32,',
      '        #[cfg(windows)]',
      '        b: u32,',
      '    },',
      '}',
    ];
    const cfgSwapped = braceNextLine
      .join('\n')
      .replace('#[cfg(unix)]', '#[cfg(__TMP__)]')
      .replace('#[cfg(windows)]', '#[cfg(unix)]')
      .replace('#[cfg(__TMP__)]', '#[cfg(windows)]')
      .split('\n');
    expect(attrKeys(braceNextLine, cfgSwapped)).toEqual([
      'field E::Data::a',
      'field E::Data::b',
    ]);
    expect(attrKeys(braceNextLine, braceNextLine)).toEqual([]);

    for (const head of [['    A('], ['    A', '    (']]) {
      const parenVariant = [
        'enum E {',
        ...head,
        '        /// First.',
        '        u32,',
        '        /// Second.',
        '        u64,',
        '    ),',
        '}',
      ];
      expect(attrKeys(parenVariant, swapDocs(parenVariant))).toEqual([
        'field E::A::0',
        'field E::A::1',
      ]);
      expect(attrKeys(parenVariant, parenVariant)).toEqual([]);
    }

    // A trailing variant without a comma ends at the enum's own closing brace.
    const noComma = ['enum E {', '    Data', '}'];
    expect(attrKeys(noComma, noComma)).toEqual([]);
  });

  it('keeps a balanced brace group in a header from consuming the declaration', () => {
    const bodies = [
      // `>` and `<` inside a const block are comparison operators; each needs
      // its own fixture, since either guard alone nets the other one to zero.
      ['struct S<T>', 'where', '    Assert<{ 4 > 0 }>: True,', '{'],
      ['struct S<T>', 'where', '    Assert<{ 4 < 8 }>: True,', '{'],
      ['struct S<T = Wrapper<{ 4 }>>', '{'],
      ['struct S<T = Wrapper<{', '    4', '}>> {'],
    ];
    for (const header of bodies) {
      const baseline = [
        ...header,
        '    /// First.',
        '    a: u32,',
        '    /// Second.',
        '    b: u32,',
        '}',
      ];
      expect(attrKeys(baseline, swapDocs(baseline))).toEqual([
        'field S::a',
        'field S::b',
      ]);
      expect(attrKeys(baseline, baseline)).toEqual([]);
    }
  });

  it('accepts a tuple struct whose where clause follows the closed body', () => {
    // rustfmt wraps `struct Foo<T>(PhantomData<T>) where T: Clone;` this way; a
    // faithful port must not abort the mandated merge-forward gate.
    for (const faithful of [
      ['struct Foo<T>(PhantomData<T>)', 'where', '    T: Clone;'],
      ['struct S<T> where T: Fn(u32);'],
      // The `;` arrives while the header is still pending, unlike the two
      // single-line forms above where it lands on the declaration line itself.
      ['struct S<T>', 'where', '    T: Clone;'],
      ['struct Unit;'],
    ]) {
      expect(attrKeys(faithful, faithful)).toEqual([]);
    }

    const wrapped = [
      'struct S<T>(',
      '    /// First.',
      '    T,',
      '    /// Second.',
      '    u64,',
      ')',
      'where',
      '    T: Clone;',
    ];
    expect(attrKeys(wrapped, swapDocs(wrapped))).toEqual([
      'field S::0',
      'field S::1',
    ]);
    expect(attrKeys(wrapped, wrapped)).toEqual([]);
  });

  it('keeps later variants indexed after a statement-bearing discriminant block', () => {
    const discriminated = (expression) => [
      '#[repr(usize)]',
      'enum E {',
      ' A = {',
      ...expression,
      ' },',
      ' /// First.',
      ' Data,',
      ' /// Second.',
      ' More,',
      '}',
    ];
    for (const expression of [
      ['    1'],
      ['    const N: usize = 1;', '    N'],
    ]) {
      const baseline = discriminated(expression);
      expect(attrKeys(baseline, baseline)).toEqual([]);
      expect(attrKeys(baseline, swapDocs(baseline))).toEqual([
        'variant E::Data',
        'variant E::More',
      ]);
    }
    const baseline = discriminated(['    const N: usize = 1;', '    N']);
    const withoutMore = baseline.filter((line) => line !== ' More,');
    const absent = audit({
      monolithLines: baseline,
      moduleMap: new Map([['json.rs', withoutMore]]),
      stats: {},
    });
    expect(absent).toContain('attribute-stack: item variant E::More absent');
    expect(absent).toContain('order: variant E::More ordinal 2 missing 1x');
  });

  it('reads the where keyword from code, not from names, strings or comments', () => {
    // `r#where` is a legal declaration name; treating it as the clause keyword
    // would suppress the tuple body opener and leave the fields unindexed.
    for (const variant of ['r#where', 'whereabouts']) {
      const rawVariant = [
        'enum E {',
        `    ${variant}(`,
        '        /// First.',
        '        u32,',
        '        /// Second.',
        '        u64,',
        '    ),',
        '}',
      ];
      expect(attrKeys(rawVariant, swapDocs(rawVariant))).toEqual([
        `field E::${variant}::0`,
        `field E::${variant}::1`,
      ]);
      expect(attrKeys(rawVariant, rawVariant)).toEqual([]);
    }
    const fields = [
      '    /// First.',
      '    u32,',
      '    /// Second.',
      '    u64,',
    ];
    for (const head of [
      'struct r#where(',
      'struct S<const N: usize = { "where".len() }>(',
      'struct S( // where',
    ]) {
      const baseline = [head, ...fields, ');'];
      expect(attrKeys(baseline, swapDocs(baseline))).toHaveLength(2);
      expect(attrKeys(baseline, baseline)).toEqual([]);
    }
  });

  it('fails closed on a declaration header it cannot classify', () => {
    expect(() =>
      attrKeys(['struct S<T>', 'where', '    T: Clone,'], []),
    ).toThrow(/declaration struct S ends without a body opener/);
    expect(() => attrKeys(['struct S<T>', '}', '    a: u32,'], [])).toThrow(
      /declaration struct S has an unbalanced header/,
    );
    // The outer enum and first variant may share a line; the payload's first
    // field may follow immediately on that line too.
    const sameLine = [
      'enum E { Data { x: u32,',
      '    /// First.',
      '    a: u32,',
      '    /// Second.',
      '    b: u32,',
      '    },',
      '}',
    ];
    expect(attrKeys(sameLine, swapDocs(sameLine))).toEqual([
      'field E::Data::a',
      'field E::Data::b',
    ]);
    expect(
      attrKeys(
        sameLine,
        sameLine.map((line) =>
          line === 'enum E { Data { x: u32,' ? 'enum E { Data {' : line,
        ),
      ),
    ).toEqual(['field E::Data::a', 'field E::Data::b', 'field E::Data::x']);
    expect(attrKeys(sameLine, sameLine)).toEqual([]);

    const nextVariant = [
      'enum E { Data { x: u32 }, Other {',
      '    /// Contract.',
      '    y: u32,',
      '    }',
      '}',
    ];
    expect(
      attrKeys(
        nextVariant,
        nextVariant.filter((line) => line !== '    /// Contract.'),
      ),
    ).toEqual(['field E::Other::y']);
    expect(attrKeys(nextVariant, nextVariant)).toEqual([]);
    const sourceLocations = audit({
      monolithLines: nextVariant,
      moduleMap: new Map([
        [
          's.rs',
          nextVariant.map((line) =>
            line === '    /// Contract.' ? '    /// Revised.' : line,
          ),
        ],
      ]),
      stats: {},
    });
    expect(
      sourceLocations.find((finding) => finding.includes('field E::Other::y')),
    ).toBe('attribute-stack: field E::Other::y @ s.rs:3 differs');

    const attributed = sameLine.map((line) =>
      line === 'enum E { Data { x: u32,'
        ? 'enum E { #[cfg(unix)] Data { x: u32,'
        : line,
    );
    expect(
      attrKeys(
        attributed,
        attributed.map((line) => line.replace('#[cfg(unix)] ', '')),
      ),
    ).toEqual(['variant E::Data']);
    expect(attrKeys(attributed, attributed)).toEqual([]);
  });

  it('distinguishes inline discriminants from struct variants', () => {
    const baseline = [
      '#[repr(isize)]',
      'enum E { #[cfg(unix)] Unit = { 1 }, Data {',
      '    /// Contract.',
      '    x: u32,',
      '}',
      '}',
    ];
    expect(attrKeys(baseline, baseline)).toEqual([]);
    expect(
      attrKeys(
        baseline,
        baseline.map((line) => line.replace('#[cfg(unix)] ', '')),
      ),
    ).toEqual(['variant E::Unit']);
  });

  it('retains payload fields after a wrapped discriminant', () => {
    // #[repr(u8)] is required when explicit discriminants coexist with payloads.
    const baseline = [
      '#[repr(u8)]',
      'enum E {',
      '  Unit = {',
      '    1',
      '  },',
      '  Data {',
      '    /// First.',
      '    a: u32,',
      '  },',
      '  More {',
      '    /// Second.',
      '    b: u32,',
      '  },',
      '}',
    ];
    const changed = baseline.map((line) =>
      line
        .replace('/// First.', '/// TEMP.')
        .replace('/// Second.', '/// First.')
        .replace('/// TEMP.', '/// Second.'),
    );
    expect(attrKeys(baseline, baseline)).toEqual([]);
    expect(attrKeys(baseline, changed)).toEqual([
      'field E::Data::a',
      'field E::More::b',
    ]);
  });

  it('retains fieldless variants after a wrapped discriminant', () => {
    const baseline = [
      'enum E {',
      '  Unit = {',
      '    1',
      '  },',
      '  /// First.',
      '  Data,',
      '  /// Second.',
      '  More,',
      '}',
    ];
    const changed = baseline.map((line) =>
      line
        .replace('/// First.', '/// TEMP.')
        .replace('/// Second.', '/// First.')
        .replace('/// TEMP.', '/// Second.'),
    );
    expect(attrKeys(baseline, baseline)).toEqual([]);
    expect(attrKeys(baseline, changed)).toEqual([
      'variant E::Data',
      'variant E::More',
    ]);
  });

  it('attaches embedded field documentation after a wrapped inline discriminant', () => {
    const baseline = [
      '#[repr(u8)]',
      'enum E { Unit = {',
      '  1',
      '}, Data { /** First. */ a: u32 }, More { /** Second. */ b: u32 } }',
    ];
    const changed = baseline.map((line) =>
      line
        .replace('/** First. */', '/** TEMP. */')
        .replace('/** Second. */', '/** First. */')
        .replace('/** TEMP. */', '/** Second. */'),
    );
    expect(attrKeys(baseline, baseline)).toEqual([]);
    expect(attrKeys(baseline, changed)).toEqual([
      'field E::Data::a',
      'field E::More::b',
    ]);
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
});
