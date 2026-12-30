/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_FILES,
  MAX_COMPARE_FILES,
  isCommentOnlyChange,
  isCommentOnlySourceDiff,
  isDirectiveComment,
  isEligibleCodePath,
  stripNonDirectiveComments,
} from './comment-only-diff.mjs';
import { classifyCommentOnly } from './classify-comment-only.mjs';

describe('trusted comment-only classification', () => {
  const env = {
    GITHUB_REPOSITORY: 'QwenLM/qwen-code',
    SCOPE_BASE: 'a'.repeat(40),
    SCOPE_HEAD: 'b'.repeat(40),
    MERGE_BASE: 'c'.repeat(40),
    PR_CHANGED_FILES: '1',
  };
  const filename = 'packages/core/src/value.ts';
  const sha = 'd'.repeat(40);
  const file = { filename, sha, status: 'modified', patch: '-// old\n+// new' };
  const snapshot = (oid, text) => ({
    file: {
      mode: 0o100644,
      path: filename,
      oid,
      object: {
        text,
        byteSize: Buffer.byteLength(text),
        isBinary: false,
        isTruncated: false,
      },
    },
  });
  const snapshots = (after = '// 新\nexport const value = 1;') => ({
    base: { file: { mode: 0o100644, oid: 'e'.repeat(40) } },
    before: snapshot('e'.repeat(40), '// old\nexport const value = 1;'),
    after: snapshot(sha, after),
  });

  it('uses the pinned merge base, tip and head and checks complete blobs', async () => {
    const accepted = await classifyCommentOnly([file], env, (variables) => {
      assert.deepEqual(variables, {
        owner: 'QwenLM',
        name: 'qwen-code',
        path: filename,
        base: env.SCOPE_BASE,
        head: env.SCOPE_HEAD,
        ancestor: env.MERGE_BASE,
      });
      return snapshots();
    });
    assert.equal(accepted, true);
    for (const after of [
      '// new\nexport const value = 2;',
      '// @ts-ignore\nexport const value = 1;',
    ]) {
      assert.equal(
        await classifyCommentOnly([file], env, () => snapshots(after)),
        false,
      );
    }
  });

  it('rejects base drift, mode changes, missing data and reader failures', async () => {
    for (const change of [
      (s) => {
        s.base.file.oid = 'f'.repeat(40);
      },
      (s) => {
        s.after.file.mode = 0o100755;
      },
      (s) => {
        s.after.file.oid = 'f'.repeat(40);
      },
      (s) => {
        s.before.file.object.isTruncated = true;
      },
      (s) => {
        s.after.file.object.isBinary = true;
      },
      (s) => {
        s.after.file.object.byteSize++;
      },
      (s) => {
        s.before.file = null;
      },
    ]) {
      const data = snapshots();
      change(data);
      assert.equal(await classifyCommentOnly([file], env, () => data), false);
    }
    const fail = () => {
      throw new Error('unavailable');
    };
    assert.equal(await classifyCommentOnly([file], env, fail), false);
  });

  it('avoids blob requests on incomplete listings and ordinary edits', async () => {
    let reads = 0;
    const read = () => {
      reads++;
      return snapshots();
    };
    for (const files of [
      [null],
      [file, file],
      [{ ...file, patch: '-const a = 1;\n+const a = 2;' }],
    ]) {
      assert.equal(await classifyCommentOnly(files, env, read), false);
    }
    assert.equal(reads, 0);
  });
});

describe('stripNonDirectiveComments and isCommentOnlySourceDiff', () => {
  it('detects pure JSDoc, line, and multi-line block comment edits in .ts', () => {
    const before = [
      '/**',
      ' * Old JSDoc summary.',
      ' * @param name old param description',
      ' * @returns old return description',
      ' */',
      'export function greet(name: string): string {',
      '  // old inline note',
      '  /* old block',
      '     comment */',
      '  return `hello ${name}`;',
      '}',
      '',
    ].join('\n');

    const after = [
      '/**',
      ' * Updated JSDoc summary explaining shipped behavior.',
      ' * @param name new param description',
      ' * @returns new return description',
      ' */',
      'export function greet(name: string): string {',
      '  // new inline note',
      '  // second line',
      '  return `hello ${name}`; // trailing explanation',
      '}',
      '',
    ].join('\n');

    const result = isCommentOnlySourceDiff(before, after, {
      filename: 'packages/core/src/greet.ts',
    });
    assert.equal(result.commentOnly, true);
    assert.equal(result.reason, 'comment-only');
  });

  it('rejects any real code change alongside comment edits', () => {
    const before = '// old\nexport const value = 1;\n';
    const after = '// new\nexport const value = 2;\n';
    const result = isCommentOnlySourceDiff(before, after, {
      filename: 'packages/core/src/value.ts',
    });
    assert.equal(result.commentOnly, false);
    assert.equal(result.reason, 'non-comment-diff');
  });

  it('never treats // or /* inside strings as comments', () => {
    const cases = [
      [
        "const url = 'https://old.example.com';",
        "const url = 'https://new.example.com';",
      ],
      ['const s = "/* old */";', 'const s = "/* new */";'],
      ["const s = 'it\\'s // old';", "const s = 'it\\'s // new';"],
      ['const s = "a\\\\"; // old', 'const s = "a\\\\"; // new'],
    ];

    for (let idx = 0; idx < 3; idx += 1) {
      const [before, after] = cases[idx];
      const res = isCommentOnlySourceDiff(before, after, {
        filename: 'packages/core/src/strings.ts',
      });
      assert.equal(res.commentOnly, false, `case ${idx} must be false`);
    }

    // Escaped backslash right before closing quote followed by real comment:
    const [okBefore, okAfter] = cases[3];
    const okRes = isCommentOnlySourceDiff(okBefore, okAfter, {
      filename: 'packages/core/src/strings.ts',
    });
    assert.equal(okRes.commentOnly, true);
  });

  it('handles nested template literals with // and /* safely', () => {
    const before = [
      'const msg = `line 1',
      '  // old fake comment inside template',
      '  /* another fake comment */',
      '  ${`nested /* old */ ${/* real comment */ foo({ a: 1 })}`}',
      '`;',
    ].join('\n');

    const afterTemplateTextChanged = before.replace(
      'old fake comment',
      'new fake comment',
    );
    assert.equal(
      isCommentOnlySourceDiff(before, afterTemplateTextChanged, {
        filename: 'packages/core/src/tpl.ts',
      }).commentOnly,
      false,
    );

    const afterNestedTemplateTextChanged = before.replace(
      'nested /* old */',
      'nested /* new */',
    );
    assert.equal(
      isCommentOnlySourceDiff(before, afterNestedTemplateTextChanged, {
        filename: 'packages/core/src/tpl.ts',
      }).commentOnly,
      false,
    );

    const afterRealExprCommentChanged = before.replace(
      '/* real comment */',
      '/* updated real comment */',
    );
    assert.equal(
      isCommentOnlySourceDiff(before, afterRealExprCommentChanged, {
        filename: 'packages/core/src/tpl.ts',
      }).commentOnly,
      true,
    );
  });

  it('distinguishes regex literals from division and preserves regex contents', () => {
    const before = [
      'export function parse(a: number, b: number, s: string) {',
      '  const ratio = (a + b) / 2;',
      '  const propDiv = { return: 10 }.return / 2;',
      '  const re1 = /https?:\\/\\/example\\.com\\/\\*old\\*\\//gi;',
      '  const re2 = /[a/b]/u;',
      '  const re3 = /=old/i;',
      '  if (s) /old/.test(s);',
      '  return /old-ret/g;',
      '}',
    ].join('\n');

    // Changing only a real comment passes
    const afterComment = `${before}\n// extra trailing note\n`;
    assert.equal(
      isCommentOnlySourceDiff(before, afterComment, {
        filename: 'packages/core/src/re.ts',
      }).commentOnly,
      true,
    );

    // Changing text inside any regex literal MUST return false
    for (const [needle, repl] of [
      ['old', 'new'],
      ['/[a/b]/u', '/[a/c]/u'],
      ['/=old/i', '/=new/i'],
      ['/old/.test', '/new/.test'],
      ['/old-ret/g', '/new-ret/g'],
    ]) {
      const modified = before.replace(needle, repl);
      assert.equal(
        isCommentOnlySourceDiff(before, modified, {
          filename: 'packages/core/src/re.ts',
        }).commentOnly,
        false,
        `regex edit ${needle} -> ${repl} must fail closed`,
      );
    }
  });

  it('fails closed on ambiguous slash tokens', () => {
    const ambiguousSamples = [
      'if (ok) { run(); } /foo/g.test(x);',
      'const y = a++ / 2;',
      'function* g() { yield /foo/; }',
      'async function f() { await /foo/; }',
      'const x = of / 2;',
    ];

    for (const sample of ambiguousSamples) {
      const lexed = stripNonDirectiveComments(sample, {
        filename: 'packages/core/src/ambig.ts',
      });
      assert.equal(lexed.ok, false, `expected ambiguous-slash for: ${sample}`);
      assert.equal(lexed.reason, 'ambiguous-slash');
    }
  });

  it('preserves ASI newline boundaries and token separation', () => {
    assert.equal(
      isCommentOnlySourceDiff('return\nx;', 'return x;', {
        filename: 'packages/core/src/asi.ts',
      }).commentOnly,
      false,
    );

    // Multi-line block comment acts as a LineTerminator in JS ASI!
    assert.equal(
      isCommentOnlySourceDiff('return /*\n*/ x;', 'return x;', {
        filename: 'packages/core/src/asi.ts',
      }).commentOnly,
      false,
    );

    // Single-line inline block comment on same line is safe to remove
    assert.equal(
      isCommentOnlySourceDiff('return /* note */ x;', 'return x;', {
        filename: 'packages/core/src/asi.ts',
      }).commentOnly,
      true,
    );

    // Token separation / operator boundary preservation
    assert.equal(
      isCommentOnlySourceDiff('const v = a + +b;', 'const v = a++ b;', {
        filename: 'packages/core/src/ops.ts',
      }).commentOnly,
      false,
    );
    assert.equal(
      isCommentOnlySourceDiff('a/* c */b;', 'ab;', {
        filename: 'packages/core/src/ops.ts',
      }).commentOnly,
      false,
    );
  });

  it('preserves hashbang lines at byte 0', () => {
    const before = '#!/usr/bin/env node\n// old comment\nconsole.log(1);\n';
    const afterComment =
      '#!/usr/bin/env node\n// new comment\nconsole.log(1);\n';
    const afterHashbang =
      '#!/usr/bin/env tsx\n// old comment\nconsole.log(1);\n';

    assert.equal(
      isCommentOnlySourceDiff(before, afterComment, {
        filename: 'packages/cli/src/bin.ts',
      }).commentOnly,
      true,
    );
    assert.equal(
      isCommentOnlySourceDiff(before, afterHashbang, {
        filename: 'packages/cli/src/bin.ts',
      }).commentOnly,
      false,
    );
  });

  it('preserves every directive / semantic comment across all categories', () => {
    const directiveComments = [
      '/// <reference types="node" />',
      '/// custom triple slash',
      '// @ts-expect-error legacy shape',
      '// @ts-ignore',
      '// @ts-nocheck',
      '// @TS-NOCHECK',
      '// @ts-check',
      '/* @ts-expect-error block form */',
      '/** @internal */',
      '// @vitest-environment jsdom',
      '/** @jest-environment node */',
      '/** @jsxImportSource react */',
      '/** @jsximportsource preact */',
      '// eslint-disable-next-line no-console',
      '/* eslint-disable */',
      '/* global myGlobal */',
      '// oxlint-disable-next-line no-explicit-any',
      '// biome-ignore lint/suspicious/noExplicitAny: legacy',
      '// prettier-ignore',
      '/* istanbul ignore next */',
      '/* c8 ignore next */',
      '/* v8 ignore next */',
      '/* node:coverage disable */',
      '/* webpackChunkName: "lazy" */',
      '/* @vite-ignore */',
      '/* vite-ignore */',
      '/*@__PURE__*/',
      '/*#__PURE__*/',
      '/*@__NO_SIDE_EFFECTS__*/',
      '//# sourceMappingURL=index.js.map',
      '//# sourceURL=virtual.js',
      '/** @license MIT */',
      '// SPDX-License-Identifier: Apache-2.0',
      '/* Copyright 2026 Qwen Team */',
      '/*! Important legal banner */',
    ];

    for (const directive of directiveComments) {
      assert.equal(
        isDirectiveComment(directive, { checkJsDocTypes: false }),
        true,
        `directive should be preserved: ${directive}`,
      );
      const before = `${directive}\nexport const x = 1;\n`;
      const afterRemoved = 'export const x = 1;\n';
      const res = isCommentOnlySourceDiff(before, afterRemoved, {
        filename: 'packages/core/src/dir.ts',
      });
      assert.equal(
        res.commentOnly,
        false,
        `removing directive must return false: ${directive}`,
      );
    }
  });

  it('rejects inserting a comment or blank line after a line-targeted directive', () => {
    const directives = [
      '// eslint-disable-next-line no-console',
      '// @ts-expect-error intentional mismatch',
      '// oxlint-disable-next-line no-explicit-any',
      '// prettier-ignore',
      '/* c8 ignore next */',
    ];

    for (const dir of directives) {
      const base = `${dir}\nconsole.log(1);\n`;
      const withComment = `${dir}\n// note\nconsole.log(1);\n`;
      const withBlankLine = `${dir}\n\nconsole.log(1);\n`;
      const withSameLineComment = `${dir}\n/* note */ console.log(1);\n`;

      assert.equal(
        isCommentOnlySourceDiff(base, withComment, {
          filename: 'packages/core/src/dir-gap.ts',
        }).commentOnly,
        false,
        `inserting comment line after ${dir} must fail closed`,
      );
      assert.equal(
        isCommentOnlySourceDiff(base, withBlankLine, {
          filename: 'packages/core/src/dir-gap.ts',
        }).commentOnly,
        false,
        `inserting blank line after ${dir} must fail closed`,
      );
      assert.equal(
        isCommentOnlySourceDiff(base, withSameLineComment, {
          filename: 'packages/core/src/dir-gap.ts',
        }).commentOnly,
        false,
        `inserting inline comment between ${dir} and target must fail closed`,
      );
    }

    // Editing a normal comment *above* a directive remains comment-only!
    const aboveBefore =
      'const a = 1;\n// old summary\n// eslint-disable-next-line no-console\nconsole.log(a);\n';
    const aboveAfter =
      'const a = 1;\n// updated summary\n// second line\n// eslint-disable-next-line no-console\nconsole.log(a);\n';
    assert.equal(
      isCommentOnlySourceDiff(aboveBefore, aboveAfter, {
        filename: 'packages/core/src/dir-gap.ts',
      }).commentOnly,
      true,
    );
  });

  it('preserves /** @internal */ (stripInternal affects emitted .d.ts)', () => {
    const before = '/** @internal */\nexport const x = 1;\n';
    const after = '/** public */\nexport const x = 1;\n';
    assert.equal(
      isCommentOnlySourceDiff(before, after, {
        filename: 'packages/web-shell/client/api.ts',
      }).commentOnly,
      false,
    );
  });

  it('preserves JSDoc type annotations in .js/.mjs/.cjs/.jsx but strips them in .ts/.tsx', () => {
    const jsDocTags = [
      '/** @type {number} */',
      '/** @param {string} x */',
      '/** @returns {boolean} */',
      '/** @typedef {{ a: number }} Foo */',
      '/** @template T */',
      '/** @satisfies {Record<string, number>} */',
      '/** @import { Foo } from "./foo.js" */',
      '/** @augments Base */',
      '/** @implements {Runnable} */',
      '/** @enum {number} */',
      '/** @callback Handler */',
      '/** @overload */',
    ];

    for (const tag of jsDocTags) {
      const before = `${tag}\nexport const x = 1;\n`;
      const after = 'export const x = 1;\n';

      for (const jsFile of [
        'packages/core/src/a.js',
        'packages/core/src/a.mjs',
        'packages/core/src/a.cjs',
        'packages/core/src/a.jsx',
      ]) {
        assert.equal(
          isCommentOnlySourceDiff(before, after, { filename: jsFile })
            .commentOnly,
          false,
          `${tag} in ${jsFile} must be preserved`,
        );
      }

      for (const tsFile of [
        'packages/core/src/a.ts',
        'packages/core/src/a.tsx',
        'packages/core/src/a.mts',
        'packages/core/src/a.cts',
      ]) {
        assert.equal(
          isCommentOnlySourceDiff(before, after, { filename: tsFile })
            .commentOnly,
          true,
          `${tag} in ${tsFile} is non-directive`,
        );
      }
    }
  });

  it('handles JSX/TSX safely without false positives on JSX text', () => {
    const before = [
      '/**',
      ' * Old component doc',
      ' */',
      'export function Banner({ title }: { title: string }) {',
      '  const ratio = (4 + 2) / 2;',
      '  return (',
      '    <>',
      '      <div data-test-1="ok" title={title}>',
      "        Don't strip // visible text or /* visible block */",
      '        {/* old jsx comment */}',
      '        <input type="text" />',
      '      </div>',
      '    </>',
      '  );',
      '}',
    ].join('\n');

    // Editing doc comment and JSX expression comment is comment-only
    const afterComments = before
      .replace('Old component doc', 'Updated component doc')
      .replace('/* old jsx comment */', '/* new jsx comment */');
    assert.equal(
      isCommentOnlySourceDiff(before, afterComments, {
        filename: 'packages/web-shell/client/Banner.tsx',
      }).commentOnly,
      true,
    );

    // Editing `// visible text` inside JSX children MUST return false!
    const afterJsxSlashText = before.replace(
      '// visible text',
      '// changed visible text',
    );
    assert.equal(
      isCommentOnlySourceDiff(before, afterJsxSlashText, {
        filename: 'packages/web-shell/client/Banner.tsx',
      }).commentOnly,
      false,
    );

    // Editing `/* visible block */` inside JSX children MUST return false!
    const afterJsxBlockText = before.replace(
      '/* visible block */',
      '/* changed visible block */',
    );
    assert.equal(
      isCommentOnlySourceDiff(before, afterJsxBlockText, {
        filename: 'packages/web-shell/client/Banner.tsx',
      }).commentOnly,
      false,
    );

    // Mismatched JSX tags fail closed
    const brokenJsx = 'export const x = <div></span>;';
    assert.equal(
      stripNonDirectiveComments(brokenJsx, {
        filename: 'packages/web-shell/client/Broken.tsx',
      }).ok,
      false,
    );

    // Ambiguous statement boundary before JSX (after `}` or `yield`) MUST fail
    // closed rather than letting `//` inside JSX text be stripped as a comment!
    const afterBlockBefore = 'if (a) { b(); }\n<div>// old text</div>;\n';
    const afterBlockAfter = 'if (a) { b(); }\n<div>// new text</div>;\n';
    const afterBlockRes = isCommentOnlySourceDiff(
      afterBlockBefore,
      afterBlockAfter,
      { filename: 'packages/web-shell/client/AfterBlock.tsx' },
    );
    assert.equal(afterBlockRes.commentOnly, false);
    assert.equal(afterBlockRes.reason, 'before:ambiguous-jsx');

    // TypeScript generic JSX component `<List<Item> />` fails closed safely
    assert.equal(
      stripNonDirectiveComments('export const x = <List<Item> />;', {
        filename: 'packages/web-shell/client/Generic.tsx',
      }).ok,
      false,
    );

    // Removing a comment inside JSX `{/* note */}` leaving empty `{}` MUST
    // fail closed (empty `{}` in JSX is a syntax/compile error!)
    assert.equal(
      isCommentOnlySourceDiff(
        'export const C = () => <div>{/* note */}</div>;',
        'export const C = () => <div>{}</div>;',
        { filename: 'packages/web-shell/client/EmptyExpr.tsx' },
      ).commentOnly,
      false,
    );
    assert.equal(
      isCommentOnlySourceDiff(
        'export const C = () => <div>{// note\n}</div>;',
        'export const C = () => <div>{\n}</div>;',
        { filename: 'packages/web-shell/client/EmptyExpr.tsx' },
      ).commentOnly,
      false,
    );
    assert.equal(
      stripNonDirectiveComments('export const C = () => <div a={} />;', {
        filename: 'packages/web-shell/client/EmptyAttr.tsx',
      }).ok,
      false,
    );
    assert.equal(
      stripNonDirectiveComments(
        'export const C = () => <div a={/* note */} />;',
        { filename: 'packages/web-shell/client/CommentOnlyAttr.tsx' },
      ).ok,
      false,
    );
  });

  it('distinguishes TS postfix non-null assertion `!` from prefix logical NOT `!` before `/`', () => {
    const before = [
      'export function calc(a?: number, s?: string) {',
      '  // old note',
      '  const d = a! / 2;',
      '  const ok = !/foo\\/\\*bar\\*\\//.test(s ?? "");',
      '  return ok ? d : 0;',
      '}',
    ].join('\n');

    assert.equal(
      isCommentOnlySourceDiff(before, before.replace('// old note', '// new'), {
        filename: 'packages/core/src/bang.ts',
      }).commentOnly,
      true,
    );

    // Mutating inside the regex after prefix `!` MUST return false
    assert.equal(
      isCommentOnlySourceDiff(before, before.replace('bar', 'baz'), {
        filename: 'packages/core/src/bang.ts',
      }).commentOnly,
      false,
    );
  });

  it('fails closed on unterminated literals, comments, or binary null bytes', () => {
    const malformed = [
      ["const s = 'unterminated;", 'unterminated-string'],
      ['const t = `unterminated', 'unterminated-template'],
      ['const t = `${foo', 'unterminated-template'],
      ['/* unterminated block comment', 'unterminated-block-comment'],
      ['const r = /unterminated', 'unterminated-regex'],
      ['const a = 1;\0', 'binary-content'],
    ];

    for (const [src, expectedReason] of malformed) {
      const res = stripNonDirectiveComments(src, {
        filename: 'packages/core/src/bad.ts',
      });
      assert.equal(res.ok, false);
      assert.equal(res.reason, expectedReason);
    }
  });
});

describe('isEligibleCodePath and isCommentOnlyChange', () => {
  it('allows pure comment-only modified JS/TS files plus inert markdown docs', async () => {
    const entries = [
      {
        status: 'modified',
        filename: 'packages/sdk-protocol/src/ui/normalizer.ts',
      },
      {
        status: 'modified',
        filename: 'packages/sdk-typescript/test/agent-identity.test.ts',
      },
      {
        status: 'modified',
        filename: 'docs/design/some-notes.md',
      },
      {
        status: 'added',
        filename: 'packages/sdk-protocol/README.md',
      },
    ];

    const blobs = {
      'packages/sdk-protocol/src/ui/normalizer.ts': {
        before: '/** old */\nexport function norm() { return 1; }\n',
        after: '/** new */\nexport function norm() { return 1; }\n',
      },
      'packages/sdk-typescript/test/agent-identity.test.ts': {
        before: '// old test note\nexport const ok = true;\n',
        after: '// new test note\nexport const ok = true;\n',
      },
    };

    const result = await isCommentOnlyChange(entries, (e) => blobs[e.filename]);
    assert.equal(result.commentOnly, true);
    assert.equal(result.reason, 'comment-only');
    assert.deepEqual(result.checkedFiles, [
      'packages/sdk-protocol/src/ui/normalizer.ts',
      'packages/sdk-typescript/test/agent-identity.test.ts',
    ]);
    assert.deepEqual(result.inertDocFiles, [
      'docs/design/some-notes.md',
      'packages/sdk-protocol/README.md',
    ]);
  });

  it('fails closed on empty, truncated, too-many-files, or oversized files', async () => {
    const dummyReader = () => ({
      before: 'const a = 1;',
      after: 'const a = 1;',
    });

    assert.equal(
      (await isCommentOnlyChange([], dummyReader)).reason,
      'empty-file-list',
    );

    const truncated = Array.from({ length: MAX_COMPARE_FILES }, (_, idx) => ({
      status: 'modified',
      filename: `packages/core/src/f${idx}.ts`,
    }));
    assert.equal(
      (await isCommentOnlyChange(truncated, dummyReader)).reason,
      'file-list-truncated',
    );

    const tooMany = Array.from({ length: DEFAULT_MAX_FILES + 1 }, (_, idx) => ({
      status: 'modified',
      filename: `packages/core/src/f${idx}.ts`,
    }));
    assert.equal(
      (await isCommentOnlyChange(tooMany, dummyReader)).reason,
      'too-many-files',
    );

    const huge = `// ${'a'.repeat(DEFAULT_MAX_BYTES + 10)}\nexport const x = 1;`;
    const largeRes = await isCommentOnlyChange(
      [{ status: 'modified', filename: 'packages/core/src/big.ts' }],
      () => ({ before: huge, after: huge }),
    );
    assert.equal(largeRes.commentOnly, false);
    assert.equal(largeRes.reason, 'file-too-large');
  });

  it('fails closed on added, removed, or renamed JS/TS files', async () => {
    const reader = () => ({ before: 'const a = 1;', after: 'const a = 1;' });

    for (const entry of [
      { status: 'added', filename: 'packages/core/src/new.ts' },
      { status: 'removed', filename: 'packages/core/src/old.ts' },
      {
        status: 'renamed',
        filename: 'packages/core/src/b.ts',
        previous_filename: 'packages/core/src/a.ts',
      },
    ]) {
      const res = await isCommentOnlyChange([entry], reader);
      assert.equal(res.commentOnly, false);
      assert.equal(res.reason, 'non-modified-code-file');
    }
  });

  it('fails closed on TEST_READ_MARKDOWN, CI_META_READ_*, configs, scripts, and .github', async () => {
    const reader = () => ({
      before: '// a\nexport const x = 1;',
      after: '// b\nexport const x = 1;',
    });

    const excludedPaths = [
      'AGENTS.md',
      'docs/users/configuration/settings.md',
      '.github/pull_request_template.md',
      '.github/scripts/ci/pr-test-scope.mjs',
      'scripts/lint.js',
      'package.json',
      'packages/core/src/utils/errorParsing.ts',
      'packages/cli/src/ui/utils/textUtils.ts',
      'packages/web-shell/playwright.config.ts',
      'packages/core/src/skills/bundled/review/prompt.ts',
      'packages/core/vitest.config.ts',
      'packages/core/src/__fixtures__/sample.ts',
      'packages/managed-agent-server/foo.ts',
      'integration-tests/cli.test.ts',
      'packages/core/src/data.json',
    ];

    for (const filename of excludedPaths) {
      assert.equal(
        isEligibleCodePath(filename).eligible,
        false,
        `${filename} must not be eligible`,
      );
      const res = await isCommentOnlyChange(
        [
          { status: 'modified', filename: 'packages/core/src/ok.ts' },
          { status: 'modified', filename },
        ],
        reader,
      );
      assert.equal(
        res.commentOnly,
        false,
        `mixing ${filename} must return false`,
      );
    }
  });

  it('fails closed when only inert docs changed or when readPair fails/returns null', async () => {
    const docsOnly = await isCommentOnlyChange(
      [{ status: 'modified', filename: 'docs/guide.md' }],
      () => ({ before: '', after: '' }),
    );
    assert.equal(docsOnly.commentOnly, false);
    assert.equal(docsOnly.reason, 'no-code-files');

    const missing = await isCommentOnlyChange(
      [{ status: 'modified', filename: 'packages/core/src/a.ts' }],
      () => null,
    );
    assert.equal(missing.commentOnly, false);
    assert.equal(missing.reason, 'missing-blob');

    const errored = await isCommentOnlyChange(
      [{ status: 'modified', filename: 'packages/core/src/a.ts' }],
      async () => {
        throw new Error('git show failed');
      },
    );
    assert.equal(errored.commentOnly, false);
    assert.equal(errored.reason, 'read-error');
  });
});
