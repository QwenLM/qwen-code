/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildPrReviewGuidePrompt,
  classifyMechanicalPrFile,
  extractJsonObjectFromModelText,
  normalizePrReviewGuide,
  PR_REVIEW_GUIDE_MAX_STOPS,
  PR_REVIEW_GUIDE_PROMPT_MAX_BYTES,
  truncateUtf8Bytes,
  type PrReviewGuideInput,
  type PrReviewGuideInputFile,
} from './github-pr-review-guide.js';
import {
  buildPrReviewGuideInputFromGitHub,
  fetchGitHubPullRequestFilesWithPatches,
  parseGitHubPullRequestFilesPage,
  parseGitHubPullRequestFilesPageWithHead,
  parseGitHubPullRequestMetaResponse,
} from './github-pr-review-guide-fetch.js';
import { runGhRaw } from './github-prs.js';

vi.mock('./github-prs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./github-prs.js')>();
  return { ...actual, runGhRaw: vi.fn() };
});

const HEAD_SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const BASE_SHA = '0f1e2d3c4b5a0f1e2d3c4b5a0f1e2d3c4b5a0f1e';

function makeInput(
  files: PrReviewGuideInputFile[],
  overrides: Partial<PrReviewGuideInput> = {},
): PrReviewGuideInput {
  return {
    number: 42,
    title: 'feat(serve): add on-demand PR review guide',
    body: 'Adds structured review guide generation and caching.',
    author: 'octocat',
    baseRefName: 'main',
    headRefName: 'feat/pr-review-guide',
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    files,
    ...overrides,
  };
}

describe('classifyMechanicalPrFile', () => {
  it('classifies lockfiles, snapshots, generated outputs, and pure renames', () => {
    expect(
      classifyMechanicalPrFile({
        path: 'pnpm-lock.yaml',
        status: 'modified',
        additions: 120,
        deletions: 80,
      }),
    ).toBe('lockfile');
    expect(
      classifyMechanicalPrFile({
        path: 'packages/cli/src/__snapshots__/foo.test.ts.snap',
        status: 'modified',
        additions: 10,
        deletions: 5,
      }),
    ).toBe('snapshot');
    expect(
      classifyMechanicalPrFile({
        path: 'packages/api/src/client.generated.ts',
        status: 'modified',
        additions: 500,
        deletions: 100,
      }),
    ).toBe('generated');
    expect(
      classifyMechanicalPrFile({
        path: 'packages/core/src/new-name.ts',
        status: 'renamed',
        additions: 0,
        deletions: 0,
      }),
    ).toBe('rename_only');
  });

  it('does not classify renamed files with edits or regular source files as mechanical', () => {
    expect(
      classifyMechanicalPrFile({
        path: 'packages/core/src/new-name.ts',
        status: 'renamed',
        additions: 12,
        deletions: 3,
      }),
    ).toBeUndefined();
    expect(
      classifyMechanicalPrFile({
        path: 'packages/core/src/utils/github-pr-review-guide.ts',
        status: 'added',
        additions: 220,
        deletions: 0,
      }),
    ).toBeUndefined();
  });

  it('requires a file-level generated signal instead of folding generated or dist directories', () => {
    const classify = (path: string) =>
      classifyMechanicalPrFile({
        path,
        status: 'modified',
        additions: 10,
        deletions: 2,
      });
    expect(classify('dist/index.js')).toBeUndefined();
    expect(classify('src/generated/schema.ts')).toBeUndefined();
    expect(classify('dist/index.min.js')).toBe('generated');
    expect(classify('dist/index.js.map')).toBe('generated');
  });
});

describe('truncateUtf8Bytes', () => {
  it('never slices through a multi-byte UTF-8 character', () => {
    const text = '你好世界🚀abc';
    // Each CJK char is 3 bytes; 7 bytes fits only the first two CJK chars (6 bytes).
    const clipped = truncateUtf8Bytes(text, 7);
    expect(clipped).toBe('你好');
    expect(Buffer.byteLength(clipped, 'utf8')).toBeLessThanOrEqual(7);
  });
});

describe('buildPrReviewGuidePrompt', () => {
  it('stays strictly within the UTF-8 byte budget even with large CJK patches', () => {
    const bigPatch = `@@ -1,3 +1,3 @@\n+${'中文说明内容'.repeat(2500)}`;
    const files: PrReviewGuideInputFile[] = Array.from(
      { length: 40 },
      (_, idx) => ({
        path: `packages/core/src/module-${idx}.ts`,
        status: 'modified',
        additions: 50,
        deletions: 10,
        patch: bigPatch,
      }),
    );
    files.push({
      path: 'pnpm-lock.yaml',
      status: 'modified',
      additions: 3000,
      deletions: 2500,
      patch: bigPatch,
    });

    const prompt = buildPrReviewGuidePrompt(makeInput(files));
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(
      PR_REVIEW_GUIDE_PROMPT_MAX_BYTES,
    );
    expect(prompt).toContain('pnpm-lock.yaml');
    expect(prompt).toContain('[mechanical:lockfile]');
    // Mechanical file patches are never included in Diff Excerpts.
    expect(prompt).not.toContain('### pnpm-lock.yaml');
  });

  it('clamps maxPromptBytes to the 4096-byte floor and keeps the prompt bounded', () => {
    const prompt = buildPrReviewGuidePrompt(
      makeInput(
        [
          {
            path: 'packages/core/src/huge.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: `@@ -1 +1 @@\n+${'代码'.repeat(2000)}`,
          },
        ],
        { body: '说明'.repeat(900) },
      ),
      { maxPromptBytes: 1024 },
    );
    expect(Buffer.byteLength(prompt, 'utf8')).toBeGreaterThan(1_024);
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(4_096);
  });
});

describe('extractJsonObjectFromModelText', () => {
  it('extracts JSON from markdown fences and prose-wrapped responses', () => {
    const fenced =
      'Here is the guide:\n```json\n{"summary":"ok","stops":[]}\n```';
    expect(extractJsonObjectFromModelText(fenced)).toEqual({
      summary: 'ok',
      stops: [],
    });

    const noisy =
      'Sure! {"summary":"braces {inside} string","stops":[]} Thanks.';
    expect(extractJsonObjectFromModelText(noisy)).toEqual({
      summary: 'braces {inside} string',
      stops: [],
    });

    const leadingBraces =
      'Note {not valid json} here:\n{"summary":"second object","stops":[]}';
    expect(extractJsonObjectFromModelText(leadingBraces)).toEqual({
      summary: 'second object',
      stops: [],
    });

    expect(extractJsonObjectFromModelText('not json at all')).toBeNull();
    expect(extractJsonObjectFromModelText('[1,2,3]')).toBeNull();
  });
});

describe('normalizePrReviewGuide', () => {
  const sampleFiles: PrReviewGuideInputFile[] = [
    {
      path: 'packages/core/src/schema.ts',
      status: 'added',
      additions: 80,
      deletions: 0,
    },
    {
      path: 'packages/cli/src/route.ts',
      status: 'modified',
      additions: 45,
      deletions: 12,
    },
    {
      path: 'packages/web/src/View.tsx',
      status: 'modified',
      additions: 60,
      deletions: 5,
    },
    {
      path: 'pnpm-lock.yaml',
      status: 'modified',
      additions: 400,
      deletions: 350,
    },
    {
      path: 'packages/core/src/moved.ts',
      previousPath: 'packages/core/src/old.ts',
      status: 'renamed',
      additions: 0,
      deletions: 0,
    },
  ];

  it('deduplicates paths, filters hallucinations, restores authoritative stats, and guarantees 100% file coverage', () => {
    const rawModelText = JSON.stringify({
      summary: 'Introduces schema and daemon route.',
      stops: [
        {
          id: 'Core Schema!',
          title: 'Core schema and normalization',
          summary: 'Defines the guide types and invariants.',
          files: [
            { path: 'b/packages/core/src/schema.ts', note: 'Main schema' },
            { path: 'packages/does-not-exist.ts', note: 'Hallucinated' },
          ],
          changes: ['Add schema', 'add schema', 'Validate coverage'],
          lookClosely: {
            kind: 'contract',
            note: 'Verify backward compatibility of wire payload.',
          },
          questions: ['Should totalFiles count truncated files?'],
        },
        {
          id: 'duplicate-only-stop',
          title: 'Should be dropped',
          summary: 'Only duplicates an earlier file.',
          files: ['packages/core/src/schema.ts'],
        },
      ],
      mechanicalFiles: [
        { path: 'packages/does-not-exist-2.ts', reason: 'generated' },
      ],
    });

    const guide = normalizePrReviewGuide(rawModelText, makeInput(sampleFiles), {
      generatedAt: '2026-12-22T10:00:00.000Z',
      model: 'qwen3-coder',
    });

    expect(guide).not.toBeNull();
    expect(guide!.headSha).toBe(HEAD_SHA);
    expect(guide!.baseSha).toBe(BASE_SHA);
    expect(guide!.generatedAt).toBe('2026-12-22T10:00:00.000Z');
    expect(guide!.model).toBe('qwen3-coder');
    expect(guide!.totalFiles).toBe(5);

    // Stop 1 kept, duplicate-only stop dropped, trailing fallback stop covers
    // omitted non-mechanical files (`route.ts` and `View.tsx`).
    expect(guide!.stops).toHaveLength(2);
    expect(guide!.stops[0]).toMatchObject({
      id: 'core-schema',
      title: 'Core schema and normalization',
      changes: ['Add schema', 'Validate coverage'],
      lookClosely: {
        kind: 'contract',
        note: 'Verify backward compatibility of wire payload.',
      },
      questions: ['Should totalFiles count truncated files?'],
    });
    expect(guide!.stops[0]!.files).toEqual([
      {
        path: 'packages/core/src/schema.ts',
        status: 'added',
        additions: 80,
        deletions: 0,
        note: 'Main schema',
      },
    ]);

    expect(guide!.stops[1]).toMatchObject({
      id: 'other-changes',
      title: 'Other changed files',
    });
    expect(guide!.stops[1]!.files.map((f) => f.path)).toEqual([
      'packages/cli/src/route.ts',
      'packages/web/src/View.tsx',
    ]);

    // Omitted lockfile and pure rename are automatically folded into mechanicalFiles.
    expect(guide!.mechanicalFiles).toEqual([
      {
        path: 'pnpm-lock.yaml',
        status: 'modified',
        additions: 400,
        deletions: 350,
        reason: 'lockfile',
      },
      {
        path: 'packages/core/src/moved.ts',
        previousPath: 'packages/core/src/old.ts',
        status: 'renamed',
        additions: 0,
        deletions: 0,
        reason: 'rename_only',
      },
    ]);

    // Verify 100% file coverage with zero duplicates and zero hallucinations.
    const covered = [
      ...guide!.stops.flatMap((s) => s.files.map((f) => f.path)),
      ...guide!.mechanicalFiles.map((f) => f.path),
    ];
    expect(new Set(covered).size).toBe(covered.length);
    expect(new Set(covered)).toEqual(new Set(sampleFiles.map((f) => f.path)));
  });

  it('caps model stops at PR_REVIEW_GUIDE_MAX_STOPS while still appending fallback stop for uncovered files', () => {
    const manyFiles: PrReviewGuideInputFile[] = Array.from(
      { length: PR_REVIEW_GUIDE_MAX_STOPS + 3 },
      (_, idx) => ({
        path: `src/file-${idx}.ts`,
        status: 'modified',
        additions: 5,
        deletions: 1,
      }),
    );
    const rawStops = manyFiles.map((f, idx) => ({
      id: `s-${idx}`,
      title: `Stop ${idx}`,
      summary: `Covers ${f.path}`,
      files: [f.path],
    }));

    const guide = normalizePrReviewGuide(
      { summary: 'Big PR', stops: rawStops },
      makeInput(manyFiles),
    );
    expect(guide).not.toBeNull();
    // 12 model stops + 1 fallback stop for the 3 remaining files.
    expect(guide!.stops).toHaveLength(PR_REVIEW_GUIDE_MAX_STOPS + 1);
    const covered = new Set(
      guide!.stops.flatMap((s) => s.files.map((f) => f.path)),
    );
    expect(covered.size).toBe(manyFiles.length);
  });

  it('rejects model-claimed mechanical entries that are not deterministically mechanical', () => {
    const files: PrReviewGuideInputFile[] = [
      {
        path: 'packages/core/src/schema.ts',
        status: 'added',
        additions: 20,
        deletions: 0,
      },
      {
        path: 'packages/core/src/secret.ts',
        status: 'modified',
        additions: 50,
        deletions: 2,
      },
    ];
    const guide = normalizePrReviewGuide(
      {
        summary: 'Guide',
        stops: [
          {
            id: 'core',
            title: 'Core schema',
            summary: 'Covers schema',
            files: ['packages/core/src/schema.ts'],
          },
        ],
        mechanicalFiles: [
          { path: 'packages/core/src/secret.ts', reason: 'mechanical' },
        ],
      },
      makeInput(files),
    );
    expect(guide).not.toBeNull();
    expect(guide!.mechanicalFiles).toEqual([]);
    expect(guide!.stops.at(-1)).toMatchObject({
      id: 'other-changes',
      title: 'Other changed files',
    });
    expect(guide!.stops.at(-1)!.files.map((f) => f.path)).toEqual([
      'packages/core/src/secret.ts',
    ]);
  });

  it('moves deterministic mechanical files model placed inside stops into mechanicalFiles', () => {
    const guide = normalizePrReviewGuide(
      {
        summary: 'Guide',
        stops: [
          {
            id: 'core',
            title: 'Core schema',
            summary: 'Covers schema',
            files: ['pnpm-lock.yaml', 'packages/core/src/schema.ts'],
          },
        ],
      },
      makeInput([
        {
          path: 'packages/core/src/schema.ts',
          status: 'added',
          additions: 10,
          deletions: 0,
        },
        {
          path: 'pnpm-lock.yaml',
          status: 'modified',
          additions: 100,
          deletions: 50,
        },
      ]),
    );
    expect(guide).not.toBeNull();
    expect(guide!.stops).toHaveLength(1);
    expect(guide!.stops[0]!.files.map((f) => f.path)).toEqual([
      'packages/core/src/schema.ts',
    ]);
    expect(guide!.mechanicalFiles).toEqual([
      {
        path: 'pnpm-lock.yaml',
        status: 'modified',
        additions: 100,
        deletions: 50,
        reason: 'lockfile',
      },
    ]);
  });

  it('turns embedded newlines into spaces instead of gluing inline words together', () => {
    const guide = normalizePrReviewGuide(
      JSON.stringify({
        summary: 'Line one\nLine two',
        stops: [
          {
            id: 's',
            title: 'Title A\nTitle B',
            summary: 'Sum one\r\nSum two',
            files: [
              { path: 'packages/core/src/schema.ts', note: 'Note A\nNote B' },
            ],
            changes: ['chg one\nchg two'],
          },
        ],
        mechanicalFiles: [],
      }),
      makeInput([
        {
          path: 'packages/core/src/schema.ts',
          status: 'added',
          additions: 3,
          deletions: 0,
        },
      ]),
    );
    expect(guide).not.toBeNull();
    expect(guide!.summary).toBe('Line one Line two');
    expect(guide!.stops[0]!.title).toBe('Title A Title B');
    expect(guide!.stops[0]!.summary).toBe('Sum one Sum two');
    expect(guide!.stops[0]!.files[0]!.note).toBe('Note A Note B');
    expect(guide!.stops[0]!.changes).toEqual(['chg one chg two']);

    const prompt = buildPrReviewGuidePrompt(
      makeInput([], { title: 'Title A\nTitle B' }),
    );
    expect(prompt).toContain('PR: #42 — Title A Title B');

    const verticalTabAndFormFeed = normalizePrReviewGuide(
      JSON.stringify({
        summary: 'VT\u000bone VT\u000btwo',
        stops: [
          {
            id: 's',
            title: 'T\fA',
            summary: 'S\fB',
            files: [
              {
                path: 'packages/core/src/schema.ts',
                note: 'Note\u000bA\fB',
              },
            ],
            changes: ['C\u000bD'],
          },
        ],
        mechanicalFiles: [],
      }),
      makeInput([
        {
          path: 'packages/core/src/schema.ts',
          status: 'added',
          additions: 1,
          deletions: 0,
        },
      ]),
    );
    expect(verticalTabAndFormFeed).not.toBeNull();
    expect(verticalTabAndFormFeed!.summary).toBe('VT one VT two');
    expect(verticalTabAndFormFeed!.stops[0]!.title).toBe('T A');
    expect(verticalTabAndFormFeed!.stops[0]!.summary).toBe('S B');
    expect(verticalTabAndFormFeed!.stops[0]!.files[0]!.note).toBe('Note A B');
    expect(verticalTabAndFormFeed!.stops[0]!.changes).toEqual(['C D']);

    const separatorControls = normalizePrReviewGuide(
      JSON.stringify({
        summary: 'A\u001cB\u001dC\u001eD\u001fE\u0085F',
        stops: [
          {
            id: 's',
            title: 'T\u001cA',
            summary: 'S\u0085B',
            files: [
              {
                path: 'packages/core/src/schema.ts',
                note: 'N\u001fA',
              },
            ],
            changes: ['C\u001cD'],
          },
        ],
        mechanicalFiles: [],
      }),
      makeInput([
        {
          path: 'packages/core/src/schema.ts',
          status: 'added',
          additions: 1,
          deletions: 0,
        },
      ]),
    );
    expect(separatorControls).not.toBeNull();
    expect(separatorControls!.summary).toBe('A B C D E F');
    expect(separatorControls!.stops[0]!.title).toBe('T A');
    expect(separatorControls!.stops[0]!.summary).toBe('S B');
    expect(separatorControls!.stops[0]!.files[0]!.note).toBe('N A');
    expect(separatorControls!.stops[0]!.changes).toEqual(['C D']);
    expect(
      buildPrReviewGuidePrompt(makeInput([], { title: 'T\u0085A' })),
    ).toContain('PR: #42 — T A');
  });

  it('resolves a diff-prefixed model path to an authoritative top-level a/ or b/ path', () => {
    const files: PrReviewGuideInputFile[] = [
      {
        path: 'a/config.ts',
        status: 'modified',
        additions: 3,
        deletions: 1,
      },
    ];
    const guide = normalizePrReviewGuide(
      JSON.stringify({
        summary: 'Top-level directory',
        stops: [
          {
            id: 'cfg',
            title: 'Config',
            summary: 'Config change',
            files: ['b/a/config.ts'],
          },
        ],
        mechanicalFiles: [],
      }),
      makeInput(files),
    );
    expect(guide?.stops[0]).toMatchObject({ id: 'cfg', title: 'Config' });
    expect(guide?.stops[0]?.files.map((file) => file.path)).toEqual([
      'a/config.ts',
    ]);
    expect(guide?.mechanicalFiles).toEqual([]);
  });

  it('returns null for unparseable or structurally empty model output', () => {
    expect(
      normalizePrReviewGuide('not valid json', makeInput(sampleFiles)),
    ).toBeNull();
    expect(normalizePrReviewGuide('{}', makeInput(sampleFiles))).toBeNull();
  });
});

describe('github-pr-review-guide-fetch parsers', () => {
  it('parses PR metadata and canonicalizes www.github.com host', () => {
    const meta = parseGitHubPullRequestMetaResponse(
      JSON.stringify({
        title: 'Add guide',
        body: 'Body text',
        html_url: 'https://github.com/QwenLM/qwen-code/pull/42',
        changed_files: 7,
        user: { login: 'octocat' },
        head: { ref: 'feat/guide', sha: HEAD_SHA },
        base: { ref: 'main', sha: BASE_SHA },
      }),
      {
        host: 'www.github.com',
        hostname: 'www.github.com',
        hasPort: false,
        owner: 'QwenLM',
        repo: 'qwen-code',
        number: 42,
      },
      'https://github.com/QwenLM/qwen-code/pull/42',
    );
    expect(meta).toEqual({
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      host: 'github.com',
      owner: 'QwenLM',
      repo: 'qwen-code',
      repoSlug: 'QwenLM/qwen-code',
      number: 42,
      title: 'Add guide',
      body: 'Body text',
      author: 'octocat',
      headRefName: 'feat/guide',
      baseRefName: 'main',
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      changedFiles: 7,
    });

    const input = buildPrReviewGuideInputFromGitHub(meta!, [], false);
    expect(input.totalFiles).toBe(7);
    expect(input.filesTruncated).toBe(true);
  });

  it('parses PR files page, drops patches on mechanical files, and truncates huge patches', () => {
    const hugePatch = `+${'x'.repeat(10_000)}`;
    const parsed = parseGitHubPullRequestFilesPage(
      JSON.stringify([
        {
          filename: 'packages/core/src/a.ts',
          status: 'modified',
          additions: 10,
          deletions: 2,
          patch: hugePatch,
        },
        {
          filename: 'pnpm-lock.yaml',
          status: 'modified',
          additions: 900,
          deletions: 800,
          patch: hugePatch,
        },
        {
          filename: 'packages/core/src/new.ts',
          previous_filename: 'packages/core/src/old.ts',
          status: 'renamed',
          additions: 0,
          deletions: 0,
          patch: hugePatch,
        },
      ]),
    );
    expect(parsed).not.toBeNull();
    expect(parsed).toHaveLength(3);
    expect(parsed![0]!.patch).toContain('... (patch truncated)');
    expect(Buffer.byteLength(parsed![0]!.patch!, 'utf8')).toBeLessThan(4000);
    expect(parsed![1]!.patch).toBeUndefined();
    expect(parsed![2]!.previousPath).toBe('packages/core/src/old.ts');
    expect(parsed![2]!.patch).toBeUndefined();
  });

  it('extracts consistent blob commit SHAs and flags inconsistent or removed rows', () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const consistent = parseGitHubPullRequestFilesPageWithHead(
      JSON.stringify([
        {
          filename: 'packages/core/src/a.ts',
          status: 'modified',
          blob_url: `https://github.com/acme/demo/blob/${shaA}/packages/core/src/a.ts`,
        },
        {
          filename: 'packages/core/src/removed.ts',
          status: 'removed',
          blob_url: `https://github.com/acme/demo/blob/${shaB}/packages/core/src/removed.ts`,
        },
      ]),
    );
    expect(consistent).not.toBeNull();
    expect(consistent!.observedHeadSha).toBe(shaA);
    expect(consistent!.hasInconsistentHeadSha).toBe(false);
    expect(consistent!.hasUnconfirmedHeadPage).toBe(false);

    const inconsistent = parseGitHubPullRequestFilesPageWithHead(
      JSON.stringify([
        {
          filename: 'a.ts',
          status: 'modified',
          blob_url: `https://github.com/acme/demo/blob/${shaA}/a.ts`,
        },
        {
          filename: 'b.ts',
          status: 'added',
          blob_url: `https://github.com/acme/demo/blob/${shaB}/b.ts`,
        },
      ]),
    );
    expect(inconsistent).not.toBeNull();
    expect(inconsistent!.observedHeadSha).toBeUndefined();
    expect(inconsistent!.hasInconsistentHeadSha).toBe(true);

    const noBlobUrls = parseGitHubPullRequestFilesPageWithHead(
      JSON.stringify([{ filename: 'a.ts', status: 'added' }]),
    );
    expect(noBlobUrls).toMatchObject({
      hasInconsistentHeadSha: false,
      hasUnconfirmedHeadPage: true,
    });
    expect(noBlobUrls!.observedHeadSha).toBeUndefined();

    const removedOnly = parseGitHubPullRequestFilesPageWithHead(
      JSON.stringify([{ filename: 'deleted.ts', status: 'removed' }]),
    );
    expect(removedOnly).not.toBeNull();
    expect(removedOnly!.observedHeadSha).toBeUndefined();
    expect(removedOnly!.hasInconsistentHeadSha).toBe(false);
    expect(removedOnly!.hasUnconfirmedHeadPage).toBe(true);
  });

  it('flags cross-page divergent blob commit SHAs across paginated file responses', async () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const page1 = JSON.stringify(
      Array.from({ length: 100 }, (_, index) => ({
        filename: `p1-${index}.ts`,
        status: 'modified',
        additions: 1,
        deletions: 0,
        blob_url: `https://github.com/acme/demo/blob/${shaA}/p1-${index}.ts`,
      })),
    );
    const page2 = JSON.stringify([
      {
        filename: 'p2-0.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        blob_url: `https://github.com/acme/demo/blob/${shaB}/p2-0.ts`,
      },
    ]);
    const mocked = vi.mocked(runGhRaw);
    mocked.mockReset();
    mocked.mockResolvedValueOnce({
      error: undefined,
      stdout: page1,
      stderr: '',
    } as never);
    mocked.mockResolvedValueOnce({
      error: undefined,
      stdout: page2,
      stderr: '',
    } as never);

    const result = await fetchGitHubPullRequestFilesWithPatches(
      {
        host: 'github.com',
        hostname: 'github.com',
        hasPort: false,
        owner: 'acme',
        repo: 'demo',
        number: 7,
      },
      process.cwd(),
    );
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.files).toHaveLength(101);
    expect(result.hasInconsistentHeadSha).toBe(true);
    expect(result.observedHeadSha).toBeUndefined();
    expect(mocked).toHaveBeenCalledTimes(2);
  });

  it('marks paginated results unconfirmed when a later page has only removed files', async () => {
    const shaA = 'a'.repeat(40);
    const page1 = JSON.stringify(
      Array.from({ length: 100 }, (_, index) => ({
        filename: `p1-${index}.ts`,
        status: 'modified',
        additions: 1,
        deletions: 0,
        blob_url: `https://github.com/acme/demo/blob/${shaA}/p1-${index}.ts`,
      })),
    );
    const page2 = JSON.stringify([
      {
        filename: 'deleted.ts',
        status: 'removed',
        additions: 0,
        deletions: 5,
      },
    ]);
    const mocked = vi.mocked(runGhRaw);
    mocked.mockReset();
    mocked.mockResolvedValueOnce({
      error: undefined,
      stdout: page1,
      stderr: '',
    } as never);
    mocked.mockResolvedValueOnce({
      error: undefined,
      stdout: page2,
      stderr: '',
    } as never);

    const result = await fetchGitHubPullRequestFilesWithPatches(
      {
        host: 'github.com',
        hostname: 'github.com',
        hasPort: false,
        owner: 'acme',
        repo: 'demo',
        number: 8,
      },
      process.cwd(),
    );
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.files).toHaveLength(101);
    expect(result.observedHeadSha).toBe(shaA);
    expect(result.hasUnconfirmedHeadPages).toBe(true);
    expect(result.hasInconsistentHeadSha).toBeUndefined();
    expect(mocked).toHaveBeenCalledTimes(2);
  });

  it('marks an empty trailing page unconfirmed only when changedFilesHint exceeds fetched files', async () => {
    const shaA = 'a'.repeat(40);
    const page1 = JSON.stringify(
      Array.from({ length: 100 }, (_, index) => ({
        filename: `p1-${index}.ts`,
        status: 'modified',
        additions: 1,
        deletions: 0,
        blob_url: `https://github.com/acme/demo/blob/${shaA}/p1-${index}.ts`,
      })),
    );
    const mocked = vi.mocked(runGhRaw);
    const target = {
      host: 'github.com',
      hostname: 'github.com',
      hasPort: false,
      owner: 'acme',
      repo: 'demo',
      number: 9,
    };

    mocked.mockReset();
    mocked.mockResolvedValueOnce({
      error: undefined,
      stdout: page1,
      stderr: '',
    } as never);
    mocked.mockResolvedValueOnce({
      error: undefined,
      stdout: '[]',
      stderr: '',
    } as never);
    const truncated = await fetchGitHubPullRequestFilesWithPatches(
      target,
      process.cwd(),
      { changedFilesHint: 101 },
    );
    expect(truncated.kind).toBe('ok');
    if (truncated.kind !== 'ok') throw new Error('expected ok result');
    expect(truncated.files).toHaveLength(100);
    expect(truncated.observedHeadSha).toBe(shaA);
    expect(truncated.hasUnconfirmedHeadPages).toBe(true);

    mocked.mockReset();
    mocked.mockResolvedValueOnce({
      error: undefined,
      stdout: page1,
      stderr: '',
    } as never);
    mocked.mockResolvedValueOnce({
      error: undefined,
      stdout: '[]',
      stderr: '',
    } as never);
    const exact = await fetchGitHubPullRequestFilesWithPatches(
      target,
      process.cwd(),
      { changedFilesHint: 100 },
    );
    expect(exact.kind).toBe('ok');
    if (exact.kind !== 'ok') throw new Error('expected ok result');
    expect(exact.files).toHaveLength(100);
    expect(exact.observedHeadSha).toBe(shaA);
    expect(exact.hasUnconfirmedHeadPages).toBeUndefined();
  });

  it('leaves a non-empty short trailing page confirmed when changedFilesHint exceeds fetched files', async () => {
    const shaA = 'a'.repeat(40);
    const page1 = JSON.stringify(
      Array.from({ length: 100 }, (_, index) => ({
        filename: `p1-${index}.ts`,
        status: 'modified',
        additions: 1,
        deletions: 0,
        blob_url: `https://github.com/acme/demo/blob/${shaA}/p1-${index}.ts`,
      })),
    );
    const page2 = JSON.stringify(
      Array.from({ length: 50 }, (_, index) => ({
        filename: `p2-${index}.ts`,
        status: 'modified',
        additions: 1,
        deletions: 0,
        blob_url: `https://github.com/acme/demo/blob/${shaA}/p2-${index}.ts`,
      })),
    );
    const mocked = vi.mocked(runGhRaw);
    mocked.mockReset();
    mocked.mockResolvedValueOnce({
      error: undefined,
      stdout: page1,
      stderr: '',
    } as never);
    mocked.mockResolvedValueOnce({
      error: undefined,
      stdout: page2,
      stderr: '',
    } as never);

    const result = await fetchGitHubPullRequestFilesWithPatches(
      {
        host: 'github.com',
        hostname: 'github.com',
        hasPort: false,
        owner: 'acme',
        repo: 'demo',
        number: 10,
      },
      process.cwd(),
      { changedFilesHint: 151 },
    );
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') throw new Error('expected ok result');
    expect(result.files).toHaveLength(150);
    expect(result.observedHeadSha).toBe(shaA);
    expect(result.hasUnconfirmedHeadPages).toBeUndefined();
    expect(mocked).toHaveBeenCalledTimes(2);
  });
});
