/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDiffStat,
  hasHunks,
  createPatchSmart,
  createPatchAndDiffStat,
} from './diffOptions.js';

const diffSpies = vi.hoisted(() => ({
  createPatch: vi.fn(),
  structuredPatch: vi.fn(),
}));

vi.mock('diff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('diff')>();
  diffSpies.createPatch.mockImplementation(actual.createPatch);
  diffSpies.structuredPatch.mockImplementation(actual.structuredPatch);
  return {
    ...actual,
    createPatch: diffSpies.createPatch,
    structuredPatch: diffSpies.structuredPatch,
  };
});

describe('hasHunks', () => {
  it('should return false for empty string', () => {
    expect(hasHunks('')).toBe(false);
  });

  it('should return false for header-only patch (no changes)', () => {
    const headerOnly =
      'Index: test.txt\n===================================================================\n--- test.txt\tCurrent\n+++ test.txt\tProposed\n';
    expect(hasHunks(headerOnly)).toBe(false);
  });

  it('should return true when a hunk header is present', () => {
    const withHunk =
      'Index: test.txt\n===================================================================\n--- test.txt\tCurrent\n+++ test.txt\tProposed\n@@ -1,1 +1,1 @@\n-old\n+new\n';
    expect(hasHunks(withHunk)).toBe(true);
  });
});

describe('createPatchSmart', () => {
  it('should show diff for whitespace-only changes', () => {
    const patch = createPatchSmart(
      'test.java',
      '        foo();\n',
      '    foo();\n',
      'Current',
      'Proposed',
    );
    expect(patch).toContain('@@ ');
    expect(patch).toContain('-        foo();');
    expect(patch).toContain('+    foo();');
  });

  it('should show diff for content changes (mixed with whitespace)', () => {
    const patch = createPatchSmart(
      'test.java',
      '    foo();\n',
      '        bar();\n',
      'Current',
      'Proposed',
    );
    expect(patch).toContain('@@ ');
  });

  it('should produce a no-hunk patch when content is identical', () => {
    const patch = createPatchSmart(
      'test.java',
      'foo();\n',
      'foo();\n',
      'Current',
      'Proposed',
    );
    expect(hasHunks(patch)).toBe(false);
  });
});

describe('getDiffStat', () => {
  const fileName = 'test.txt';

  it('should return 0 for all stats when there are no changes', () => {
    const oldStr = 'line1\nline2\n';
    const aiStr = 'line1\nline2\n';
    const userStr = 'line1\nline2\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 0,
      model_removed_lines: 0,
      model_added_chars: 0,
      model_removed_chars: 0,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  it('should correctly report model additions', () => {
    const oldStr = 'line1\nline2\n';
    const aiStr = 'line1\nline2\nline3\n';
    const userStr = 'line1\nline2\nline3\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 0,
      model_added_chars: 5,
      model_removed_chars: 0,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  it('should correctly report model removals', () => {
    const oldStr = 'line1\nline2\nline3\n';
    const aiStr = 'line1\nline3\n';
    const userStr = 'line1\nline3\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 0,
      model_removed_lines: 1,
      model_added_chars: 0,
      model_removed_chars: 5,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  it('should correctly report model modifications', () => {
    const oldStr = 'line1\nline2\nline3\n';
    const aiStr = 'line1\nline_two\nline3\n';
    const userStr = 'line1\nline_two\nline3\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 1,
      model_added_chars: 8,
      model_removed_chars: 5,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  it('should correctly report user additions', () => {
    const oldStr = 'line1\nline2\n';
    const aiStr = 'line1\nline2\nline3\n';
    const userStr = 'line1\nline2\nline3\nline4\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 0,
      model_added_chars: 5,
      model_removed_chars: 0,
      user_added_lines: 1,
      user_removed_lines: 0,
      user_added_chars: 5,
      user_removed_chars: 0,
    });
  });

  it('should correctly report user removals', () => {
    const oldStr = 'line1\nline2\n';
    const aiStr = 'line1\nline2\nline3\n';
    const userStr = 'line1\nline2\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 0,
      model_added_chars: 5,
      model_removed_chars: 0,
      user_added_lines: 0,
      user_removed_lines: 1,
      user_added_chars: 0,
      user_removed_chars: 5,
    });
  });

  it('should correctly report user modifications', () => {
    const oldStr = 'line1\nline2\n';
    const aiStr = 'line1\nline2\nline3\n';
    const userStr = 'line1\nline2\nline_three\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 0,
      model_added_chars: 5,
      model_removed_chars: 0,
      user_added_lines: 1,
      user_removed_lines: 1,
      user_added_chars: 10,
      user_removed_chars: 5,
    });
  });

  it('should handle complex changes from both model and user', () => {
    const oldStr = 'line1\nline2\nline3\nline4\n';
    const aiStr = 'line_one\nline2\nline_three\nline4\n';
    const userStr = 'line_one\nline_two\nline_three\nline4\nline5\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 2,
      model_removed_lines: 2,
      model_added_chars: 18,
      model_removed_chars: 10,
      user_added_lines: 2,
      user_removed_lines: 1,
      user_added_chars: 13,
      user_removed_chars: 5,
    });
  });

  it('should report a single line modification as one addition and one removal', () => {
    const oldStr = 'hello world';
    const aiStr = 'hello universe';
    const userStr = 'hello universe';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 1,
      model_added_chars: 14,
      model_removed_chars: 11,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  it('should count whitespace-only changes', () => {
    const oldStr = '    foo();\n';
    const aiStr = '        foo();\n';
    const userStr = '        foo();\n';
    const diffStat = getDiffStat(fileName, oldStr, aiStr, userStr);
    expect(diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 1,
      model_added_chars: expect.any(Number),
      model_removed_chars: expect.any(Number),
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });
});

describe('createPatchAndDiffStat', () => {
  it('matches createPatchSmart and getDiffStat byte-for-byte for content changes', () => {
    const cases: Array<{
      name: string;
      oldStr: string;
      aiStr: string;
      userStr: string;
      oldHeader: string;
      newHeader: string;
    }> = [
      {
        name: 'modified line',
        oldStr: 'line1\nline2\nline3\n',
        aiStr: 'line1\nline_two\nline3\n',
        userStr: 'line1\nline_two\nline3\n',
        oldHeader: 'Current',
        newHeader: 'Proposed',
      },
      {
        name: 'whitespace-only change',
        oldStr: '        foo();\n',
        aiStr: '    foo();\n',
        userStr: '    foo();\n',
        oldHeader: 'Current',
        newHeader: 'Proposed',
      },
      {
        name: 'two-stage whitespace-only reindent',
        oldStr: '        foo();\n',
        aiStr: '    foo();\n',
        userStr: 'foo();\n',
        oldHeader: 'Current',
        newHeader: 'Proposed',
      },
      {
        name: 'empty to new file',
        oldStr: '',
        aiStr: 'new content\nsecond line\n',
        userStr: 'new content\nsecond line\n',
        oldHeader: 'Original',
        newHeader: 'Written',
      },
      {
        name: 'new file from empty without trailing newline',
        oldStr: '',
        aiStr: 'no newline',
        userStr: 'no newline',
        oldHeader: 'Original',
        newHeader: 'Written',
      },
      {
        name: 'no trailing newline on old and new',
        oldStr: 'a\nb\nc',
        aiStr: 'a\nB\nc',
        userStr: 'a\nB\nc',
        oldHeader: 'Current',
        newHeader: 'Proposed',
      },
      {
        name: 'removed trailing newline',
        oldStr: 'a\nb\n',
        aiStr: 'a\nb',
        userStr: 'a\nb',
        oldHeader: 'Current',
        newHeader: 'Proposed',
      },
      {
        name: 'CRLF line endings',
        oldStr: 'a\r\nb\r\nc\r\n',
        aiStr: 'a\r\nB\r\nc\r\n',
        userStr: 'a\r\nB\r\nc\r\n',
        oldHeader: 'Current',
        newHeader: 'Proposed',
      },
      {
        name: 'multi-hunk change',
        oldStr: 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\n',
        aiStr: 'a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nK\nl\n',
        userStr: 'a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nK\nl\n',
        oldHeader: 'Current',
        newHeader: 'Proposed',
      },
      {
        name: 'identical content',
        oldStr: 'same\n',
        aiStr: 'same\n',
        userStr: 'same\n',
        oldHeader: 'Current',
        newHeader: 'Proposed',
      },
      {
        name: 'user modified content',
        oldStr: 'line1\nline2\n',
        aiStr: 'line1\nline2\nline3\n',
        userStr: 'line1\nedited\nline3\n',
        oldHeader: 'Current',
        newHeader: 'Proposed',
      },
    ];

    for (const c of cases) {
      const combined = createPatchAndDiffStat(
        'test.txt',
        c.oldStr,
        c.aiStr,
        c.userStr,
        c.oldHeader,
        c.newHeader,
      );
      const expectedDiff = createPatchSmart(
        'test.txt',
        c.oldStr,
        c.userStr,
        c.oldHeader,
        c.newHeader,
      );
      const expectedStat = getDiffStat(
        'test.txt',
        c.oldStr,
        c.aiStr,
        c.userStr,
      );
      expect({ case: c.name, fileDiff: combined.fileDiff }).toEqual({
        case: c.name,
        fileDiff: expectedDiff,
      });
      expect({ case: c.name, diffStat: combined.diffStat }).toEqual({
        case: c.name,
        diffStat: expectedStat,
      });
    }
  });

  it('preserves no-newline-at-EOF markers', () => {
    const combined = createPatchAndDiffStat(
      'test.txt',
      'a\nb',
      'a\nB',
      'a\nB',
      'Current',
      'Proposed',
    );
    expect(combined.fileDiff).toContain('\\ No newline at end of file');
    expect(combined.fileDiff).toBe(
      createPatchSmart('test.txt', 'a\nb', 'a\nB', 'Current', 'Proposed'),
    );
  });

  it('reports the same stats for whitespace-only changes as getDiffStat', () => {
    const combined = createPatchAndDiffStat(
      'test.java',
      '        foo();\n',
      '    foo();\n',
      '    foo();\n',
      'Current',
      'Proposed',
    );
    expect(combined.fileDiff).toContain('-        foo();');
    expect(combined.fileDiff).toContain('+    foo();');
    expect(combined.diffStat).toEqual({
      model_added_lines: 1,
      model_removed_lines: 1,
      model_added_chars: 10,
      model_removed_chars: 14,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    });
  });

  it('keeps a two-stage whitespace-only delta visible and counted', () => {
    const combined = createPatchAndDiffStat(
      'test.java',
      '        foo();\n',
      '    foo();\n',
      'foo();\n',
      'Current',
      'Proposed',
    );
    expect(combined.fileDiff).toContain('-        foo();');
    expect(combined.fileDiff).toContain('+foo();');
    expect(combined.diffStat).toMatchObject({
      model_added_lines: 1,
      model_removed_lines: 1,
      user_added_lines: 1,
      user_removed_lines: 1,
    });
  });
});

describe('createPatchAndDiffStat diff computation count', () => {
  beforeEach(() => {
    diffSpies.createPatch.mockClear();
    diffSpies.structuredPatch.mockClear();
  });

  const totalMyersDiffCalls = () =>
    diffSpies.createPatch.mock.calls.length +
    diffSpies.structuredPatch.mock.calls.length;

  it('computes the diff once for a normal change', () => {
    const result = createPatchAndDiffStat(
      'test.txt',
      'line1\nline2\n',
      'line1\nchanged\n',
      'line1\nchanged\n',
      'Current',
      'Proposed',
    );
    expect(result.fileDiff).toContain('@@ ');
    expect(diffSpies.createPatch).not.toHaveBeenCalled();
    expect(diffSpies.structuredPatch).toHaveBeenCalledTimes(1);
    expect(totalMyersDiffCalls()).toBe(1);
  });

  it('falls back at most once for whitespace-only changes', () => {
    createPatchAndDiffStat(
      'test.java',
      '        foo();\n',
      '    foo();\n',
      '    foo();\n',
      'Current',
      'Proposed',
    );
    expect(diffSpies.createPatch).not.toHaveBeenCalled();
    expect(diffSpies.structuredPatch).toHaveBeenCalledTimes(2);
    expect(totalMyersDiffCalls()).toBe(2);
  });

  it('does not repeat the file diff when the user modified the proposal', () => {
    createPatchAndDiffStat(
      'test.txt',
      'line1\nline2\n',
      'line1\nproposed\n',
      'line1\nuser\n',
      'Current',
      'Proposed',
    );
    expect(diffSpies.createPatch).not.toHaveBeenCalled();
    expect(diffSpies.structuredPatch).toHaveBeenCalledTimes(3);
    expect(totalMyersDiffCalls()).toBe(3);
  });
});
