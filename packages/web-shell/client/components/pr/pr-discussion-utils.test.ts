/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonGitHubPullRequestDiscussion,
  DaemonGitHubPrUnresolvedThread,
} from '@qwen-code/sdk/daemon';
import { getTranslator } from '../../i18n';
import {
  extractPrDiscussionErrorMessage,
  formatThreadPrefillPrompt,
  parseInspectableGitHubPr,
} from './pr-discussion-utils';

const t = getTranslator('en');

function makeThread(
  overrides: Partial<DaemonGitHubPrUnresolvedThread> = {},
): DaemonGitHubPrUnresolvedThread {
  return {
    id: 'PRRT_1',
    path: 'packages/cli/src/serve/routes/workspace-github-prs.ts',
    line: 512,
    isOutdated: false,
    url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r1',
    commentCount: 2,
    firstComment: {
      id: 'PRRC_1',
      author: 'reviewer',
      createdAt: '2026-12-13T04:00:00Z',
      url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r1',
      body: 'Please assert generationGuard after await.',
      truncated: false,
    },
    ...overrides,
  };
}

function makeDiscussion(): DaemonGitHubPullRequestDiscussion {
  return {
    number: 42,
    title: 'PR discussion sheet',
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    state: 'open',
    headSha: '16cf5e301053',
    reviewDecision: 'changes_requested',
    unresolvedThreads: [makeThread()],
    totalUnresolvedThreads: 1,
    unresolvedThreadsTruncated: false,
    unresolvedThreadsWindowTruncated: false,
    recentComments: [],
    recentCommentsTruncated: false,
  };
}

describe('extractPrDiscussionErrorMessage', () => {
  it('prefers the SDK-curated cause over the opaque JSON-RPC envelope string', () => {
    const error = Object.assign(
      new Error(
        'GET /workspaces/:workspace/github/prs/:number/discussion-summary: gh: API rate limit exceeded',
      ),
      {
        status: 502,
        body: { error: 'Internal error', code: -32603 },
      },
    );
    expect(extractPrDiscussionErrorMessage(error)).toContain(
      'gh: API rate limit exceeded',
    );
    expect(extractPrDiscussionErrorMessage(error)).not.toBe('Internal error');
  });

  it('falls back to the envelope error when no Error message exists', () => {
    expect(
      extractPrDiscussionErrorMessage({
        status: 502,
        body: { error: 'github_pr_discussion_failed' },
      }),
    ).toBe('github_pr_discussion_failed');
    expect(extractPrDiscussionErrorMessage({ status: 503 })).toBe('HTTP 503');
    expect(extractPrDiscussionErrorMessage('boom')).toBe('boom');
  });
});

describe('formatThreadPrefillPrompt omission disclosure', () => {
  it('discloses omitted middle replies when commentCount exceeds two', () => {
    const prompt = formatThreadPrefillPrompt(
      makeDiscussion(),
      makeThread({
        commentCount: 4,
        latestComment: {
          id: 'PRRC_4',
          author: 'reviewer',
          createdAt: '2026-12-13T04:30:00Z',
          url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r4',
          body: 'Latest published reply.',
          truncated: false,
        },
      }),
      t,
    );
    expect(prompt).toContain('4 comments');
    expect(prompt).toContain('only the first and latest are included');
  });

  it('does not claim a latest reply when core omitted the pending one', () => {
    const prompt = formatThreadPrefillPrompt(
      makeDiscussion(),
      makeThread({ commentCount: 4 }),
      t,
    );
    expect(prompt).not.toContain('only the first and latest are included');
    expect(prompt).toContain('3 later comments; only the first is included');
  });

  it('stays silent about omission for two-comment threads', () => {
    const prompt = formatThreadPrefillPrompt(
      makeDiscussion(),
      makeThread({ commentCount: 2 }),
      t,
    );
    expect(prompt).not.toContain('only the first and latest are included');
  });

  it('does not claim omission when a two-comment thread includes its latest reply', () => {
    const prompt = formatThreadPrefillPrompt(
      makeDiscussion(),
      makeThread({
        commentCount: 2,
        latestComment: {
          id: 'PRRC_2',
          author: 'reviewer',
          createdAt: '2026-12-13T04:30:00Z',
          url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r2',
          body: 'Latest published reply.',
          truncated: false,
        },
      }),
      t,
    );
    expect(prompt).not.toContain('only the first is included');
    expect(prompt).not.toContain('only the first and latest are included');
    expect(prompt).toContain('Latest published reply.');
  });

  it('preserves trailing HTML comments inside unclosed fenced code blocks', () => {
    const cases = [
      'Example:\n\n```html\n<!-- keep -->',
      'Fix this:\n\n```html\n<!-- footer -->',
      'Example:\n\n```html\n<!-- qwen-review critical -->',
    ];
    for (const body of cases) {
      const prompt = formatThreadPrefillPrompt(
        makeDiscussion(),
        makeThread({
          commentCount: 1,
          firstComment: {
            id: 'PRRC_fence',
            author: 'reviewer',
            createdAt: '2026-12-26T04:00:00Z',
            url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_rf',
            body,
            truncated: false,
          },
        }),
        t,
      );
      expect(prompt).toContain('```html');
      expect(prompt).toContain(body.split('\n').at(-1)!);
    }
  });
});

describe('parseInspectableGitHubPr hardening', () => {
  it('rejects userinfo-bearing and unsafe-segment PR URLs', () => {
    expect(
      parseInspectableGitHubPr({
        number: 42,
        url: 'https://evil@github.com/QwenLM/qwen-code/pull/42',
      }),
    ).toBeNull();
    expect(
      parseInspectableGitHubPr({
        number: 42,
        url: 'https://github.com/QwenLM%2Fbad/qwen-code/pull/42',
      }),
    ).toBeNull();
    expect(
      parseInspectableGitHubPr({
        number: 42,
        url: 'https://github.com/../qwen-code/pull/42',
      }),
    ).toBeNull();
  });
});
