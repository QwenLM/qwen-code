# CI Comment-Only Fast-Path Detector for JS/TS Changes

[English](2026-12-26-ci-comment-only-fast-path.md) | [简体中文](2026-12-26-ci-comment-only-fast-path.zh-CN.md)

- **Status** Updated for the PR classifier integration in #18998.
- **Date**: 2026-12-26
- **Related**: PR `#22583` (`docs(sdk,web-shell): align agent identity contract comments with shipped behavior`)

## Problem Statement

PRs that edit only human-readable comments or JSDoc prose inside TypeScript or JavaScript files (such as PR `#22583`, which updated JSDoc and inline test comments across 4 `.ts` files in `packages/sdk-protocol`, `packages/sdk-typescript`, and `packages/web-shell`) currently trigger the full TypeScript CI pipeline (`test_build`, unit test shards, no-AK integration, and/or browser smoke) even though no executable code, type signature, or compiler/linter/test directive changed.

At the same time, any fast-path classifier that skips build or test lanes carries a strict correctness requirement: **zero false positives**. Misclassifying a real code change, a template literal edit, a regex edit, an ASI-sensitive newline change, a JSX text node edit, or a directive comment (`@ts-expect-error`, `@vitest-environment`, `eslint-disable`, `/// <reference`, etc.) as comment-only would silently bypass required tests.

## Goals & Non-Goals

### Goals

1. Provide a standalone, zero-dependency (Node 22 built-ins only) lexical detector at `.github/scripts/ci/comment-only-diff.mjs` that can execute inside `classify_pr` before any `node_modules` installation.
2. Guarantee **fail-closed** classification (`{ commentOnly: false, reason }`) on every ambiguous, malformed, truncated, oversized, or excluded input.
3. Preserve all semantic/directive comments and ASI-relevant line-break boundaries so only genuinely non-directive comment edits compare equal.
4. Allow inert Markdown docs (outside `TEST_READ_MARKDOWN`, `CI_META_READ_MARKDOWN`, and `GITHUB_CI_ONLY_FILES`) alongside modified comment-only JS/TS files.
5. Keep lint and formatting active for eligible PRs and validate intentional skips in both required checks.

### Non-Goals

- Changes to the review profile or to push, merge queue and manual runs.
- Supporting non-JS/TS source languages (Java, Python, Swift, Rust, CSS, JSON, YAML).
- Detecting semantically equivalent code refactors (renaming locals, reordering imports, etc.).

## Why Diff-Hunk Scanning Is Unsafe

Judging comment-only edits from unified diff hunks (`git diff` `+`/`-` lines) alone is unsound:

- A line starting with `*` or `//` inside a multi-line template literal (`` `...\n * text\n // text` ``) or JSX children block (`<div>// visible text</div>`) looks identical to a comment line in a hunk without full-file lexical state.
- Adding or deleting a multi-line block comment (`/*\n*/`) can introduce or remove a `LineTerminator` that triggers or suppresses JavaScript Automatic Semicolon Insertion (ASI).
- A hunk can edit text inside a multi-line directive comment (e.g. a JSDoc block containing `@ts-expect-error`, `@license`, or `@type` in `.js`) whose opening marker lies outside the diff context window.

Therefore, the detector **always lexes the full `before` and `after` source blobs** of every modified JS/TS file.

## Proposed Architecture

### 1. Full-File Lexical Stripper (`stripNonDirectiveComments`)

Implemented in `.github/scripts/ci/comment-only-diff.mjs` using only Node 22 built-ins (`node:child_process`, `node:fs`, `node:path`, `node:url`) plus the existing built-in-only `.github/scripts/ci/classify-profile.mjs`:

- **Literals & Nested Contexts**:
  - Single-quoted `'...'` and double-quoted `"..."` strings (handling `\\`, escaped quotes, and `\<newline>` continuations; failing closed on unescaped newlines or EOF).
  - Template literals `` `...${ ... }...` `` with an explicit context stack tracking arbitrarily nested `${...}` expressions and `{}` braces. Template text is emitted verbatim so `//` and `/*` inside templates are never stripped.
  - Regex literals `/.../[flags]` vs division `/` and `/=`: disambiguated using the previous significant (non-comment) token, property-access tracking (`.` / `?.` before keywords such as `obj.return / 2`), paren-header tracking (`if`/`while`/`for`/`for await`/`with (...)` vs expression parens `(a + b) / 2`), and postfix TypeScript non-null assertion `!` (`a! / 2`) vs prefix logical NOT (`!/re/`). Any genuinely ambiguous `/` (after `}`, `++`, `--`, `yield`, `await`, `of`) **fails closed** with `ambiguous-slash`.
  - JSX/TSX mode (enabled only for `.jsx` and `.tsx`): tracks opening tags (`<Tag ...>`, `<>`), attribute expressions, self-closing tags (`/>`), and matching closing tags (`</Tag>`, `</>`). JSX children text is emitted verbatim as `jsx_text` so `<div>// text</div>` and `<div>/* text */</div>` are never stripped. Empty JSX expressions (`<div>{}</div>`, `<div a={} />`, `<div a={/* note */} />`), ambiguous statement-boundary JSX (e.g. after `}` or `yield`), generic JSX components (`<List<Item> />`), TS generic arrows (`<T,>(...)`), or mismatched/unclosed tags **fail closed** (`invalid-jsx`, `ambiguous-jsx`, `mismatched-jsx-tag`, `unterminated-jsx`).
  - Hashbang `#!...` at byte 0 is preserved verbatim.
- **Preserved Directive / Semantic Comments (`isDirectiveComment`)**:
  - Triple-slash directives (`/// ...`) and legal banners (`/*! ... */`).
  - TypeScript compiler & emit directives: `@ts-expect-error`, `@ts-ignore`, `@ts-nocheck`, `@ts-check`, `@internal` (`stripInternal: true` affects emitted `.d.ts` files).
  - Test & JSX pragmas: `@vitest-environment`, `@jest-environment`, `@jsx`, `@jsxFrag`, `@jsxImportSource`, `@jsxRuntime`.
  - Linter, formatter, coverage, bundler, source-map, and license directives: `eslint`, `/* global(s) */`, `/* exported */`, `oxlint`, `biome-ignore`, `prettier-ignore`, `istanbul`, `c8 ignore` / leading `c8`, `v8 ignore` / leading `v8`, `node:coverage`, `webpack*`, `@vite-ignore` / `vite-ignore`, `@__PURE__` / `#__PURE__`, `@__NO_SIDE_EFFECTS__` / `#__NO_SIDE_EFFECTS__`, `sourceMappingURL`, `sourceURL`, `@license`, `@preserve`, `SPDX-License-Identifier`, `Copyright `.
  - JSDoc type annotations (`@type`, `@param`, `@returns`, `@return`, `@typedef`, `@template`, `@satisfies`, `@import`, `@augments`, `@extends`, `@implements`, `@enum`, `@callback`, `@overload`, `@this`, `@readonly`, `@override`, `@public`, `@private`, `@protected`, `@class`, `@constructor`) are preserved **only** in plain JavaScript extensions (`.js`, `.jsx`, `.mjs`, `.cjs`), where TypeScript `checkJs` or JS tooling may consume them; in `.ts`, `.tsx`, `.mts`, `.cts`, TypeScript uses TS syntax and ignores JSDoc types.
  - Preserved directive comments are emitted as `directive_comment` tokens (without mutating the grammar lookback used for `/` disambiguation), so adding, deleting, moving, or modifying any directive comment makes `before !== after`.
- **Token-Stream Comparison with ASI Line-Break & Directive-Adjacency Preservation (`isCommentOnlySourceDiff`)**:
  - Every emitted token records `{ type, value, hasLineBreakBefore, directiveGapLines, directiveGapHadComment }` (`hasLineBreakBefore` is always `false` on token index `0` so leading file-header comments can be added or removed cleanly).
  - Whenever the immediately preceding emitted token is a `directive_comment`, `directiveGapLines` (exact count of `\r\n` / `\n` / `\r` / `\u2028` / `\u2029` line breaks after the directive) and `directiveGapHadComment` (whether any stripped comment intervened) are recorded and compared. Inserting a blank line or normal comment between a line-targeted directive (`// eslint-disable-next-line`, `// @ts-expect-error`, `// oxlint-disable-next-line`, `// prettier-ignore`, `/* c8 ignore next */`) and its target statement therefore fails closed (`non-comment-diff`), while normal comment edits _above_ a directive still qualify as comment-only.
  - Per ECMA-262 §12.4, a stripped multi-line block comment containing any line terminator (`\n`, `\r`, `\u2028`, `\u2029`) sets `hasLineBreakBefore = true` on the next token, so `return /*\n*/ x` vs `return x` and `return\nx` vs `return x` both fail closed (`non-comment-diff`).
  - Comparing discrete tokens prevents token-merging false positives (`a + +b` vs `a++ b`, `a/* c */b` vs `ab`).

### 2. File-Level & PR-Level Eligibility (`isEligibleCodePath`, `isCommentOnlyChange`)

`isCommentOnlyChange(entries, readPair, options)` returns `{ commentOnly: true, reason: 'comment-only', checkedFiles, inertDocFiles }` **only** when every condition holds:

| Check                      | Limit / Rule                                                                                                                                                                    | Fail-Closed Reason                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Non-empty file list        | `entries.length > 0`                                                                                                                                                            | `empty-file-list`                                                                          |
| Compare API truncation cap | `entries.length < 300` (`MAX_COMPARE_FILES`)                                                                                                                                    | `file-list-truncated`                                                                      |
| Bounded file count         | `entries.length <= 20` (`DEFAULT_MAX_FILES`)                                                                                                                                    | `too-many-files`                                                                           |
| Bounded blob size          | `<= 512 KiB` per blob (`DEFAULT_MAX_BYTES`)                                                                                                                                     | `file-too-large`                                                                           |
| Binary content             | No `\0` byte in `before` or `after`                                                                                                                                             | `binary-content`                                                                           |
| Inert docs coexistence     | `.md` files matching `isInertMarkdownFile` allowed alongside code; pure docs with 0 code files returns `false`                                                                  | `no-code-files`                                                                            |
| Code file status           | Every JS/TS file must be `modified` (never `added`, `removed`, `renamed`)                                                                                                       | `non-modified-code-file`                                                                   |
| Code path allowlist        | Must reside under `packages/` or `integrations/` with extension in `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`                                                 | `outside-product-trees`, `unsupported-extension`                                           |
| Raw-text-read exclusions   | Excludes `CI_META_READ_EXACT`, `CI_META_READ_PREFIXES`, `TEST_READ_MARKDOWN`, `CI_META_READ_MARKDOWN`, `*.config.*`, `scripts/`, `fixtures/`, `__fixtures__/`, `__snapshots__/` | `excluded-ci-meta-read-path`, `excluded-config-or-fixture-path`, `excluded-test-read-file` |
| Blob readability           | `readPair(entry)` must return string `{ before, after }` without throwing                                                                                                       | `read-error`, `missing-blob`                                                               |

### 3. CLI Interface

When executed directly:

```bash
node .github/scripts/ci/comment-only-diff.mjs --base <ref> --head <ref> [--cwd <dir>]
```

It runs `git diff --name-status -z <base> <head>`, reads each modified eligible blob pair via `git show <ref>:<path>`, and prints the JSON classification result to stdout.

## Risks, Limitations & Mitigations

1. **`Function.prototype.toString()` or exact line-number assertions**: Removing or wrapping comments shifts line numbers and changes `fn.toString()` output. Any file known to be read as raw text by CI/product tests is excluded via `CI_META_READ_EXACT` / `CI_META_READ_PREFIXES` / `fixtures/` / `scripts/` / `.github/`. Tests that rely on exact stack-frame line numbers in product files remain a known narrow caveat (and post-merge `main` CI still runs the full suite).
2. **Conservative false negatives**: Ambiguous `/` after `}` / `++` / `--` / `yield` / `await` / `of`, generic JSX tags (`<List<Item> />`), or `.tsx` generic arrow functions (`<T,>(...)`) fail closed to `commentOnly: false`. This is intentional: a false negative only runs standard CI, whereas a false positive would skip required checks.
3. **Shared exclusions**. Both selectors read the same product path exclusions from `classify-profile.mjs`. The detector and its tests receive full CI when edited.

## Validation & Live Proof

### 1. Unit Test Suite (`node:test`)

Verified with pure Node 22 built-ins (`node --check` and `node --test .github/scripts/ci/comment-only-diff.test.mjs`):

- **20/20 tests passed, 0 failed**:
  - JSDoc, `//`, and multi-line `/* ... */` edits in `.ts`
  - Real code edits rejected
  - String literals, escaped quotes/backslashes, and nested template literals containing `//` & `/* */`
  - Regex literals vs division (`/`, `/=`, character classes `/[a/b]/`, `if (s) /re/`, `obj.return / 2`, TS postfix `a! / 2` vs prefix `!/re/`)
  - Ambiguous `/` fail-closed (`} /`, `a++ /`, `yield /`, `await /`, `of /`)
  - ASI newline boundaries (`return\nx`, `return /*\n*/ x` vs `return /* note */ x`) and token separation (`a + +b` vs `a++ b`, `a/* c */b` vs `ab`)
  - Hashbang `#!...` preservation
  - All directive comments (`///`, `@ts-*`, `@internal`, `@vitest-environment`, `@jest-environment`, `@jsx*`, `eslint`, `global`, `oxlint`, `biome-ignore`, `prettier-ignore`, `istanbul`, `c8`, `v8`, `node:coverage`, `webpack*`, `@vite-ignore`, `@__PURE__`, `@__NO_SIDE_EFFECTS__`, `sourceMappingURL`, `sourceURL`, `@license`, `SPDX-License-Identifier`, `Copyright `, `/*!`)
  - Line-targeted directive adjacency (rejects inserting blank lines or comments between a directive and its target statement, while allowing comment edits above a directive)
  - JSDoc type tags preserved in `.js`/`.mjs`/`.cjs`/`.jsx`, stripped in `.ts`/`.tsx`/`.mts`/`.cts`
  - JSX/TSX children text (`<div>// text</div>`, `<div>/* text */</div>`), JSX comments `{/* ... */}`, empty JSX expressions (`<div>{}</div>`, `<div a={} />`), ambiguous JSX boundaries, generic JSX tags, and mismatched tags
  - Unterminated literals/comments and binary `\0` fail-closed
  - File/PR eligibility: empty, truncated (`>= 300`), `> maxFiles`, `> maxBytes`, added/removed/renamed code files, inert docs coexistence, `TEST_READ_MARKDOWN`, `CI_META_READ_*`, configs/fixtures/scripts/`.github/`, missing/throwing `readPair`

### 2. Live Validation Against Real PR `#22583`

Command executed against PR `#22583`'s actual base merge-base (`5501b0f226552f97ee64750abf0033e64e671f4a`) and head (`bd6b8428882adcab2c6c760d84ee6373673dc329`):

```bash
node .github/scripts/ci/comment-only-diff.mjs \
  --base 5501b0f226552f97ee64750abf0033e64e671f4a \
  --head bd6b8428882adcab2c6c760d84ee6373673dc329
```

Observed output:

```json
{
  "commentOnly": true,
  "reason": "comment-only",
  "checkedFiles": [
    "packages/sdk-protocol/src/ui/normalizer.ts",
    "packages/sdk-protocol/src/ui/types.ts",
    "packages/sdk-typescript/test/agent-identity.test.ts",
    "packages/web-shell/client/adapters/messageTypes.ts"
  ],
  "inertDocFiles": []
}
```

Negative control against `origin/main~1..origin/main` (`17bed8095f95cc54fd690501736d3eba5d51425c`, which added a new test file):

```json
{
  "commentOnly": false,
  "reason": "non-modified-code-file",
  "file": "packages/core/src/managed-runtime/http-managed-session-store.settlement-recovery.test.ts"
}
```

## PR workflow integration

The trusted base classifier only considers a successful full-profile PR comparison. Its file count must match the event and the latest trial-merge target must still match the event base. Missing patches and edits without a possible comment marker on a changed line keep normal CI. For remaining candidates the detector reads regular files at the common ancestor and pinned head through GitHub, checks the head blob against the comparison, and requires the base tip to have the same input as the common ancestor. TypeScript and JSX pragmas are matched case-insensitively. Changed modes, ambiguous responses, truncated text, and read errors keep normal CI. PR content is data only. The classifier has a 20-second lookup budget.

A positive result lets the build, unit shards, no-AK shards and browser smoke skip together. Full lint, including Prettier, ESLint and Oxlint, remains active. Both required summaries accept skipped jobs only after successful lint and trusted classification. Both helper lists run the detector tests.

A separate scope rule covers script tests and GitHub metadata, including PR and issue templates. These changes can require compiled output for their tests. They keep their existing build and unit scope and skip the no-AK payload. Changes to CI gates, local actions, and mixed product changes retain their integration coverage. Check both paths of a rename.
