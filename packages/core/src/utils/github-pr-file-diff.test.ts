/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

import { execFile } from 'node:child_process';
import {
  GITHUB_PR_FILE_DIFF_MAX_PAGES,
  GITHUB_PR_FILE_DIFF_PAGE_SIZE,
  GITHUB_PR_FILE_DIFF_PATH_MAX,
  fetchGitHubPullRequestFilesPage,
  hasHeadShaConflict,
  isValidGitHubPrFilePath,
  parseGitHubPullRequestFilesPageRest,
  resolveWorkspacePullRequestHead,
  sanitizeBoundedPatch,
} from './github-pr-file-diff.js';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';
const HEAD_SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
type ExecCb = (error: Error | null, stdout: string, stderr: string) => void;

function mockExecOnce(res: {
  error?: Error | null;
  stdout?: string;
  stderr?: string;
}) {
  vi.mocked(execFile).mockImplementationOnce(((
    _f: string,
    _a: readonly string[] | undefined,
    opts: Record<string, unknown> | undefined,
    cb?: ExecCb,
  ) => {
    const fn = typeof opts === 'function' ? (opts as ExecCb) : cb;
    fn?.(res.error ?? null, res.stdout ?? '', res.stderr ?? '');
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}

function lastExecCall() {
  const last = vi.mocked(execFile).mock.calls.at(-1)!;
  return {
    binary: last[0] as string,
    args: last[1] as string[],
    options: last[2] as {
      cwd?: string;
      env?: Record<string, string | undefined>;
    },
  };
}

let tempDir: string;
let repoDir: string;

beforeEach(() => {
  vi.mocked(execFile).mockReset();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pr-file-diff-'));
  repoDir = path.join(tempDir, 'repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('isValidGitHubPrFilePath', () => {
  it('accepts normal repo-relative paths including spaces, brackets, and Unicode', () => {
    expect(isValidGitHubPrFilePath('src/index.ts')).toBe(true);
    expect(isValidGitHubPrFilePath('app/[id]/page.tsx')).toBe(true);
    expect(isValidGitHubPrFilePath('docs/设计 文档 (v2).md')).toBe(true);
    expect(isValidGitHubPrFilePath('@scope/pkg/file+1.ts')).toBe(true);
  });

  it('rejects empty, oversized, control-char, absolute, backslash, and traversal paths', () => {
    expect(isValidGitHubPrFilePath('')).toBe(false);
    expect(isValidGitHubPrFilePath(null)).toBe(false);
    expect(isValidGitHubPrFilePath(['src/a.ts'])).toBe(false);
    expect(
      isValidGitHubPrFilePath('a'.repeat(GITHUB_PR_FILE_DIFF_PATH_MAX + 1)),
    ).toBe(false);
    expect(isValidGitHubPrFilePath('src/\x00a.ts')).toBe(false);
    expect(isValidGitHubPrFilePath('src/\na.ts')).toBe(false);
    expect(isValidGitHubPrFilePath('/etc/passwd')).toBe(false);
    expect(isValidGitHubPrFilePath('src/')).toBe(false);
    expect(isValidGitHubPrFilePath('src\\a.ts')).toBe(false);
    expect(isValidGitHubPrFilePath('src/../secret.ts')).toBe(false);
    expect(isValidGitHubPrFilePath('./src/a.ts')).toBe(false);
    expect(isValidGitHubPrFilePath('src//a.ts')).toBe(false);
  });
});

describe('sanitizeBoundedPatch', () => {
  it('normalizes CRLF, keeps tabs and newlines, and strips other control characters', () => {
    const res = sanitizeBoundedPatch('@@ -1,1 +1,1 @@\r\n-\told\x07\r\n+\tnew');
    expect(res).toEqual({
      patch: '@@ -1,1 +1,1 @@\n-\told\n+\tnew',
      truncated: false,
    });
  });

  it('truncates by UTF-8 byte length at newline boundaries without splitting multi-byte chars or surrogate pairs', () => {
    const patch = '@@ -1,2 +1,2 @@\n+line-one\n+line-two';
    expect(sanitizeBoundedPatch(patch, 26)).toEqual({
      patch: '@@ -1,2 +1,2 @@\n+line-one',
      truncated: true,
    });
    // Exact byte match right before a newline keeps the full first line.
    expect(sanitizeBoundedPatch('12345\n67890', 5)).toEqual({
      patch: '12345',
      truncated: true,
    });

    // 500 lines x 96 CJK chars = 145,018 UTF-8 bytes (> 128 KiB) while UTF-16 length is only 49,000.
    const cjkPatch = Array.from(
      { length: 500 },
      () => `+${'汉'.repeat(96)}`,
    ).join('\n');
    expect(Buffer.byteLength(cjkPatch, 'utf8')).toBeGreaterThan(128 * 1024);
    const bounded = sanitizeBoundedPatch(cjkPatch);
    expect(bounded.truncated).toBe(true);
    expect(Buffer.byteLength(bounded.patch, 'utf8')).toBeLessThanOrEqual(
      128 * 1024,
    );
    expect(bounded.patch.endsWith('汉')).toBe(true);

    // '+' (1B) + 'a'*5 (5B) = 6B, followed by 4-byte emoji surrogate pair (bytes 7..10).
    const singleLine = `+${'a'.repeat(5)}😀tail`;
    const cutBeforeEmoji = sanitizeBoundedPatch(singleLine, 9);
    expect(cutBeforeEmoji.truncated).toBe(true);
    expect(cutBeforeEmoji.patch).toBe('+aaaaa');
    expect(Buffer.byteLength(cutBeforeEmoji.patch, 'utf8')).toBeLessThanOrEqual(
      9,
    );
  });
});

describe('parseGitHubPullRequestFilesPageRest', () => {
  it('parses text patches, renames, binary/empty files, and GitHub-omitted large patches', () => {
    const raw = JSON.stringify([
      {
        filename: 'src/app.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        changes: 3,
        patch:
          '@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;',
        blob_url: `https://github.com/QwenLM/qwen-code/blob/${HEAD_SHA}/src%2Fapp.ts`,
      },
      {
        filename: 'src/moved.ts',
        previous_filename: 'src/old.ts',
        status: 'renamed',
        additions: 0,
        deletions: 0,
        changes: 0,
        blob_url: `https://github.com/QwenLM/qwen-code/blob/${HEAD_SHA}/src%2Fmoved.ts`,
      },
      {
        filename: 'assets/logo.png',
        status: 'added',
        additions: 0,
        deletions: 0,
        changes: 0,
        blob_url: `https://github.com/QwenLM/qwen-code/blob/${HEAD_SHA}/assets%2Flogo.png`,
      },
      {
        filename: 'dist/huge.json',
        status: 'modified',
        additions: 5000,
        deletions: 1000,
        changes: 6000,
        blob_url: 'javascript:alert(1)',
      },
      {
        filename: 'src/deleted.ts',
        status: 'removed',
        additions: 0,
        deletions: 10,
        changes: 10,
        patch: '@@ -1,2 +0,0 @@\n-old1\n-old2',
        blob_url: `https://github.com/QwenLM/qwen-code/blob/${OTHER_SHA}/src%2Fdeleted.ts`,
      },
    ]);

    const res = parseGitHubPullRequestFilesPageRest(raw, 1);
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;

    expect(res.page.hasMore).toBe(false);
    // Removed file's different blob SHA must not poison observedBlobHeadSha.
    expect(res.page.observedBlobHeadSha).toBe(HEAD_SHA);
    expect(res.page.hasInconsistentBlobHeadSha).toBeUndefined();

    expect(res.page.files).toEqual([
      {
        path: 'src/app.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        changes: 3,
        patch:
          '@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;',
        blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_SHA}/src%2Fapp.ts`,
      },
      {
        path: 'src/moved.ts',
        previousPath: 'src/old.ts',
        status: 'renamed',
        additions: 0,
        deletions: 0,
        changes: 0,
        noPatchReason: 'renamed_without_changes',
        blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_SHA}/src%2Fmoved.ts`,
      },
      {
        path: 'assets/logo.png',
        status: 'added',
        additions: 0,
        deletions: 0,
        changes: 0,
        noPatchReason: 'binary_or_empty',
        blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_SHA}/assets%2Flogo.png`,
      },
      {
        path: 'dist/huge.json',
        status: 'modified',
        additions: 5000,
        deletions: 1000,
        changes: 6000,
        truncated: true,
        noPatchReason: 'too_large',
      },
      {
        path: 'src/deleted.ts',
        status: 'removed',
        additions: 0,
        deletions: 10,
        changes: 10,
        patch: '@@ -1,2 +0,0 @@\n-old1\n-old2',
        blobUrl: `https://github.com/QwenLM/qwen-code/blob/${OTHER_SHA}/src%2Fdeleted.ts`,
      },
    ]);
  });

  it('caps hasMore at GITHUB_PR_FILE_DIFF_MAX_PAGES and rejects malformed payloads', () => {
    const fullPage = JSON.stringify(
      Array.from({ length: GITHUB_PR_FILE_DIFF_PAGE_SIZE }, (_, i) => ({
        filename: `src/f${i}.ts`,
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ -1 +1 @@\n+x',
      })),
    );
    const p1 = parseGitHubPullRequestFilesPageRest(fullPage, 1);
    expect(p1).toMatchObject({ kind: 'ok', page: { page: 1, hasMore: true } });
    const pMax = parseGitHubPullRequestFilesPageRest(
      fullPage,
      GITHUB_PR_FILE_DIFF_MAX_PAGES,
    );
    expect(pMax).toMatchObject({
      kind: 'ok',
      page: { page: GITHUB_PR_FILE_DIFF_MAX_PAGES, hasMore: false },
    });

    expect(
      parseGitHubPullRequestFilesPageRest('{"not":"array"}', 1),
    ).toMatchObject({ kind: 'error', reason: 'failed' });
    expect(parseGitHubPullRequestFilesPageRest('not-json', 1)).toMatchObject({
      kind: 'error',
      reason: 'failed',
    });
  });

  it('skips malformed entries, invalid paths, and invalid previous paths while normalizing status and fallback counts', () => {
    const raw = JSON.stringify([
      null,
      'not-an-object',
      {
        filename: '../escape.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ -1 +1 @@\n+escape',
      },
      {
        filename: '/absolute.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ -1 +1 @@\n+abs',
      },
      {
        filename: 'src\\windows.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ -1 +1 @@\n+win',
      },
      {
        filename: 'src/ok.ts',
        previous_filename: '../old.ts',
        status: 'weird',
        additions: 3,
        deletions: 2,
        changes: 'not-a-number',
        patch: '@@ -1 +1 @@\n+ok',
      },
      {
        filename: 'src/numeric.ts',
        status: 'modified',
        additions: 4,
        deletions: 1,
        changes: -3,
        patch: '@@ -1 +1 @@\n+numeric',
      },
    ]);

    const res = parseGitHubPullRequestFilesPageRest(raw, 1);
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;

    expect(res.page.files).toEqual([
      {
        path: 'src/ok.ts',
        status: 'modified',
        additions: 3,
        deletions: 2,
        changes: 5,
        patch: '@@ -1 +1 @@\n+ok',
      },
      {
        path: 'src/numeric.ts',
        status: 'modified',
        additions: 4,
        deletions: 1,
        changes: 5,
        patch: '@@ -1 +1 @@\n+numeric',
      },
    ]);
  });

  it('flags inconsistent blob commit SHAs across non-removed entries', () => {
    const raw = JSON.stringify([
      {
        filename: 'a.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n+a',
        blob_url: `https://github.com/QwenLM/qwen-code/blob/${HEAD_SHA}/a.ts`,
      },
      {
        filename: 'b.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n+b',
        blob_url: `https://github.com/QwenLM/qwen-code/blob/${OTHER_SHA}/b.ts`,
      },
    ]);
    const res = parseGitHubPullRequestFilesPageRest(raw, 1);
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(hasHeadShaConflict(HEAD_SHA, res.page)).toBe(true);
  });

  it('detects an observed blob head mismatch even when page blob SHAs are consistent', () => {
    const raw = JSON.stringify([
      {
        filename: 'a.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n+a',
        blob_url: `https://github.com/QwenLM/qwen-code/blob/${OTHER_SHA}/a.ts`,
      },
    ]);
    const res = parseGitHubPullRequestFilesPageRest(raw, 1);
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(res.page.observedBlobHeadSha).toBe(OTHER_SHA);
    expect(hasHeadShaConflict(HEAD_SHA, res.page)).toBe(true);
    expect(hasHeadShaConflict(OTHER_SHA, res.page)).toBe(false);
  });
});

describe('resolveWorkspacePullRequestHead & fetchGitHubPullRequestFilesPage', () => {
  it('allows explicit repo in a non-git directory and rejects missing repo without git root', async () => {
    const nonGitDir = path.join(tempDir, 'plain');
    fs.mkdirSync(nonGitDir, { recursive: true });

    const noRepo = await resolveWorkspacePullRequestHead(nonGitDir, 42);
    expect(noRepo).toMatchObject({ kind: 'error', reason: 'failed' });
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();

    mockExecOnce({
      stdout: JSON.stringify({
        number: 42,
        url: PR_URL,
        headRefOid: HEAD_SHA,
      }),
    });
    const withRepo = await resolveWorkspacePullRequestHead(nonGitDir, 42, {
      repo: 'QwenLM/qwen-code',
    });
    expect(withRepo).toEqual({
      kind: 'ok',
      number: 42,
      url: PR_URL,
      host: 'github.com',
      headSha: HEAD_SHA,
    });
  });

  it('rejects a gh pr view payload for a different PR number', async () => {
    mockExecOnce({
      stdout: JSON.stringify({
        number: 999,
        url: PR_URL,
        headRefOid: HEAD_SHA,
      }),
    });
    const res = await resolveWorkspacePullRequestHead(repoDir, 42, {
      repo: 'QwenLM/qwen-code',
    });
    expect(res).toMatchObject({ kind: 'error' });
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
  });

  it('dispatches enterprise host with port via GH_HOST on fetchGitHubPullRequestFilesPage', async () => {
    mockExecOnce({ stdout: JSON.stringify([]) });
    const res = await fetchGitHubPullRequestFilesPage(
      'https://ghe.internal:8443/org/repo/pull/7',
      repoDir,
      { page: 1 },
    );
    expect(res.kind).toBe('ok');
    const call = lastExecCall();
    expect(call.args).not.toContain('--hostname');
    expect(call.options.env?.['GH_HOST']).toBe('ghe.internal:8443');
    expect(call.args).toContain(
      'repos/org/repo/pulls/7/files?per_page=100&page=1',
    );
  });
});
