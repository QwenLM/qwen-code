/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AgentStatus } from '../runtime/agent-types.js';
import {
  buildFallbackApproachSummary,
  summarizeUnifiedDiff,
} from './diff-summary.js';
import type { ArenaAgentResult } from './types.js';

describe('summarizeUnifiedDiff', () => {
  it('parses file and line counts from a unified diff', () => {
    const summary = summarizeUnifiedDiff(`diff --git a/src/auth.ts b/src/auth.ts
index 111..222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -1,3 +1,4 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
diff --git a/tests/auth.test.ts b/tests/auth.test.ts
index 333..444 100644
--- a/tests/auth.test.ts
+++ b/tests/auth.test.ts
@@ -10,2 +10,2 @@
-old
+new`);

    expect(summary).toEqual({
      files: [
        { path: 'src/auth.ts', additions: 2, deletions: 1 },
        { path: 'tests/auth.test.ts', additions: 1, deletions: 1 },
      ],
      additions: 3,
      deletions: 2,
    });
  });

  it('returns zero counts for an empty diff', () => {
    expect(summarizeUnifiedDiff('')).toEqual({
      files: [],
      additions: 0,
      deletions: 0,
    });
  });

  it('parses repeated diff header text without relying on regex backtracking', () => {
    const repeated = Array.from({ length: 200 }, () => 'a b/a').join('');
    const path = `${repeated}.ts`;
    const summary = summarizeUnifiedDiff(`diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1 +1 @@
-old
+new`);

    expect(summary).toEqual({
      files: [{ path, additions: 1, deletions: 1 }],
      additions: 1,
      deletions: 1,
    });
  });

  it('keeps files with quoted non-ASCII paths separate', () => {
    const summary =
      summarizeUnifiedDiff(String.raw`diff --git "a/\344\270\200.txt" "b/\344\270\200.txt"
index 111..222 100644
--- "a/\344\270\200.txt"
+++ "b/\344\270\200.txt"
@@ -1 +1 @@
-old
+new
diff --git a/plain.txt "b/\344\272\214.txt"
similarity index 100%
rename from plain.txt
rename to "\344\272\214.txt"`);

    expect(summary).toEqual({
      files: [
        { path: '一.txt', additions: 1, deletions: 1 },
        { path: '二.txt', additions: 0, deletions: 0 },
      ],
      additions: 1,
      deletions: 1,
    });
  });

  it('uses the new path when Git quotes only the old path', () => {
    const summary =
      summarizeUnifiedDiff(String.raw`diff --git "a/\344\270\200.txt" b/plain.txt
similarity index 100%
rename from "\344\270\200.txt"
rename to plain.txt`);

    expect(summary.files).toEqual([
      { path: 'plain.txt', additions: 0, deletions: 0 },
    ]);
  });

  it('uses the rename target when the new path contains " b/"', () => {
    const summary = summarizeUnifiedDiff(`diff --git a/foo.txt b/a b/c.txt
similarity index 100%
rename from foo.txt
rename to a b/c.txt`);

    expect(summary.files).toEqual([
      { path: 'a b/c.txt', additions: 0, deletions: 0 },
    ]);
  });

  it('keeps a trailing space in a renamed path', () => {
    const summary = summarizeUnifiedDiff(
      [
        'diff --git a/old.txt b/new ',
        'old mode 100644',
        'new mode 100755',
      ].join('\n'),
    );

    expect(summary.files).toEqual([
      { path: 'new ', additions: 0, deletions: 0 },
    ]);
  });

  it('reads paths from the file headers when the diff has no prefixes', () => {
    const summary = summarizeUnifiedDiff(`diff --git gone.txt gone.txt
deleted file mode 100644
index 111..000
--- gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-old
diff --git old.txt new.txt
similarity index 100%
rename from old.txt
rename to new.txt`);

    expect(summary.files).toEqual([
      { path: 'gone.txt', additions: 0, deletions: 1 },
      { path: 'new.txt', additions: 0, deletions: 0 },
    ]);
  });

  it.each([
    ['a/a b/c b/a b/c', 'a b/c'],
    ['"a/x.txt" "b/y.txt"', 'y.txt'],
    ['i/src/file w/src/file', 'src/file'],
    ['a/file a/file', 'a/file'],
    ['two words two words', 'two words'],
    [String.raw`"a/\344\270\200.txt" "b/\344\270\200.txt"`, '一.txt'],
    [String.raw`"a/\344\270\200.txt" b/plain.txt`, 'plain.txt'],
  ])('reads a mode-only header %s', (header, path) => {
    const summary = summarizeUnifiedDiff(
      `diff --git ${header}\nold mode 100644\nnew mode 100755`,
    );
    expect(summary.files).toEqual([{ path, additions: 0, deletions: 0 }]);
  });

  it('uses the old path for deletions and preserves trailing spaces before a tab', () => {
    const summary = summarizeUnifiedDiff(
      'diff --git a/a b/c  b/a b/c \n--- a/a b/c \t\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone',
    );
    expect(summary.files).toEqual([
      { path: 'a b/c ', additions: 0, deletions: 1 },
    ]);
  });

  it('keeps real directories named a and b in prefix-free diffs', () => {
    const summary = summarizeUnifiedDiff(
      'diff --git b/file b/file\n--- b/file\n+++ b/file\n@@ -0,0 +1 @@\n+line',
    );
    expect(summary.files).toEqual([
      { path: 'b/file', additions: 1, deletions: 0 },
    ]);
  });

  it('uses the copy target even when it contains a prefix-like substring', () => {
    const summary = summarizeUnifiedDiff(
      'diff --git a/old b/name b/file\ncopy from old\ncopy to name b/file',
    );
    expect(summary.files).toEqual([
      { path: 'name b/file', additions: 0, deletions: 0 },
    ]);
  });

  it('keeps paths in a plain unified diff without a Git header', () => {
    const summary = summarizeUnifiedDiff(
      '--- old.txt\n+++ new.txt\n@@ -1 +1 @@\n-old\n+new',
    );
    expect(summary.files).toEqual([
      { path: 'new.txt', additions: 1, deletions: 1 },
    ]);
  });

  it('recognizes multi-character Git prefixes', () => {
    const summary = summarizeUnifiedDiff(`diff --git old/f.txt new/f.txt
--- old/f.txt
+++ new/f.txt
@@ -1 +1 @@
-a
+b`);
    expect(summary.files).toEqual([
      { path: 'f.txt', additions: 1, deletions: 1 },
    ]);
  });

  it('separates files in plain diffs even with header-like hunk lines', () => {
    const summary = summarizeUnifiedDiff(`--- old1.txt
+++ new1.txt
@@ -1 +1 @@
--- removed comment
+++ added
--- old2.txt
+++ new2.txt
@@ -1 +1 @@
-c
+d`);
    expect(summary).toEqual({
      files: [
        { path: 'new1.txt', additions: 1, deletions: 1 },
        { path: 'new2.txt', additions: 1, deletions: 1 },
      ],
      additions: 2,
      deletions: 2,
    });
  });

  it('counts changed lines that look like file headers', () => {
    const summary = summarizeUnifiedDiff(`diff --git a/query.sql b/query.sql
index 111..222 100644
--- a/query.sql
+++ b/query.sql
@@ -1,2 +1,2 @@
--- removed comment
+++ added
 select 1;`);

    expect(summary).toEqual({
      files: [{ path: 'query.sql', additions: 1, deletions: 1 }],
      additions: 1,
      deletions: 1,
    });
  });

  it('includes binary diffs without textual line changes', () => {
    const summary =
      summarizeUnifiedDiff(`diff --git a/assets/logo.png b/assets/logo.png
new file mode 100644
index 0000000..abc1234
Binary files /dev/null and b/assets/logo.png differ`);

    expect(summary).toEqual({
      files: [{ path: 'assets/logo.png', additions: 0, deletions: 0 }],
      additions: 0,
      deletions: 0,
    });
  });

  it('includes rename-only diffs without textual line changes', () => {
    const summary = summarizeUnifiedDiff(`diff --git a/src/old.ts b/src/new.ts
similarity index 100%
rename from src/old.ts
rename to src/new.ts`);

    expect(summary).toEqual({
      files: [{ path: 'src/new.ts', additions: 0, deletions: 0 }],
      additions: 0,
      deletions: 0,
    });
  });

  it('includes mode-only diffs without textual line changes', () => {
    const summary =
      summarizeUnifiedDiff(`diff --git a/scripts/run.sh b/scripts/run.sh
old mode 100644
new mode 100755`);

    expect(summary).toEqual({
      files: [{ path: 'scripts/run.sh', additions: 0, deletions: 0 }],
      additions: 0,
      deletions: 0,
    });
  });
});

describe('buildFallbackApproachSummary', () => {
  it('summarizes changed files and tool usage', () => {
    const result = {
      status: AgentStatus.IDLE,
      stats: { toolCalls: 3 },
      diffSummary: {
        files: [{ path: 'src/auth.ts', additions: 2, deletions: 1 }],
        additions: 2,
        deletions: 1,
      },
    } as unknown as ArenaAgentResult;

    expect(buildFallbackApproachSummary(result)).toBe(
      'Changed 1 file with 3 tool calls (+2/-1).',
    );
  });

  it('reports no changes when the diff is empty', () => {
    const result = {
      status: AgentStatus.IDLE,
      stats: { toolCalls: 0 },
      diffSummary: { files: [], additions: 0, deletions: 0 },
    } as unknown as ArenaAgentResult;

    expect(buildFallbackApproachSummary(result)).toBe(
      'No code changes detected.',
    );
  });
});
