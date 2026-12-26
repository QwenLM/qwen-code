/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  parsePullRequestDiscussionResponse,
  parseThreadSeverity,
  stripTrailingHtmlComments,
} from './github-pr-discussion-summary.js';

function makeGraphqlPayload(prOverrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 42,
          title: 'Add PR discussion sheet',
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
          state: 'OPEN',
          headRefOid: '16cf5e301053abcdef1234567890abcdef123456',
          reviewDecision: 'CHANGES_REQUESTED',
          comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
          reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
          reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
          ...prOverrides,
        },
      },
    },
  });
}

describe('R4 structural projection regressions', () => {
  const verifyHeader = [
    '<!-- qwen-triage:verify -->',
    '<!-- qwen-triage:verify-head=16cf5e301053 -->',
    '<!-- qwen-triage:verify-verdict=failed:findings -->',
    '**Sandboxed verification: ❌ not passed — findings detected**',
    '',
  ];
  const reportOf = (lines: string[]) =>
    parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'IC_r4',
              url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-r4',
              createdAt: '2026-12-13T04:10:00Z',
              author: { __typename: 'User', login: 'qwen-code-review-bot' },
              authorAssociation: 'COLLABORATOR',
              body: [...verifyHeader, ...lines].join('\n'),
            },
          ],
        },
      }),
      '2026-12-13T05:00:00Z',
    ).verificationReport;

  it('keeps findings and a non-empty summary when folds share a line', () => {
    const report = reportOf([
      '## Findings',
      '- F1: first finding.',
      '- F2: second finding.',
      '',
      '</details> <details> <summary>中文摘要</summary> 本次发现 2 个问题。 </details>',
    ]);
    expect(report?.findingsMarkdown).toContain('F1: first finding.');
    expect(report?.findingsMarkdown).toContain('F2: second finding.');
    expect(report?.summaryMarkdown).toContain('本次发现 2 个问题。');
  });

  it('extracts a Chinese summary from a list-indented fold', () => {
    const report = reportOf([
      '## Findings',
      '- F1: first finding.',
      '',
      '- item',
      '    <details>',
      '    <summary>中文摘要</summary>',
      '    列表内折叠的中文摘要。',
      '    </details>',
    ]);
    expect(report?.summaryMarkdown).toContain('列表内折叠的中文摘要。');
    expect(report?.findingsMarkdown).toContain('F1: first finding.');
  });

  it('closes a multi-line HTML comment even when its closing line is indented', () => {
    const report = reportOf([
      '<!--',
      '    indented close of a multi-line comment -->',
      '## Findings',
      '- F1: finding after an indented comment close.',
      '',
      '<details>',
      '<summary>中文摘要</summary>',
      '缩进闭合后的中文摘要。',
      '</details>',
    ]);
    expect(report?.findingsMarkdown).toContain(
      'F1: finding after an indented comment close.',
    );
    expect(report?.summaryMarkdown).toContain('缩进闭合后的中文摘要。');
  });

  it('prefers the outer Chinese summary over a nested closed non-Chinese fold', () => {
    const report = reportOf([
      '## Findings',
      '- F1: finding.',
      '',
      '<details>',
      '<summary>中文摘要</summary>',
      '外层摘要。',
      '<details>',
      '<summary>Suggested fix</summary>',
      'inner body',
      '</details>',
      '</details>',
    ]);
    expect(report?.summaryMarkdown).toContain('外层摘要。');
    expect(report?.findingsMarkdown).toContain('F1: finding.');
  });

  it('does not badge severity from a code span that crosses lines', () => {
    expect(
      parseThreadSeverity('Use `a\n**[Critical]**\nvalue` here.'),
    ).toBeUndefined();
    expect(parseThreadSeverity('Use `**[Critical]**` here.')).toBeUndefined();
  });

  it('never strips a comment that lives inside fenced code', () => {
    const body = 'Example:\n\n```\n<!-- qwen-review critical -->\n```\n';
    expect(stripTrailingHtmlComments(body)).toBe(body.trimEnd());
  });

  it('strips Cf format characters so split markers cannot evade the scan', () => {
    const discussion = parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'IC_cf',
              url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-cf',
              createdAt: '2026-12-13T04:10:00Z',
              author: { __typename: 'User', login: 'u' },
              authorAssociation: 'NONE',
              body: 'cri⁠tical ­ and ⁦bidi⁩ and soft­hyphen',
            },
          ],
        },
      }),
    );
    const body = discussion.recentComments[0]?.body ?? '';
    expect(body).not.toContain('⁠');
    expect(body).not.toContain('­');
    expect(body).not.toContain('⁦');
    expect(body).toContain('critical');
    expect(parseThreadSeverity('body\n\n<!-- qwen-review crit⁠ical -->')).toBe(
      'critical',
    );
  });

  it('does not surface a PENDING draft reply as the published latest reply', () => {
    const discussion = parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        reviewThreads: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'PRRT_draft_last',
              isResolved: false,
              isOutdated: false,
              path: 'src/a.ts',
              line: 3,
              comments: {
                totalCount: 2,
                nodes: [
                  {
                    id: 'PRRC_first',
                    url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r1',
                    createdAt: '2026-12-13T04:00:00Z',
                    author: { __typename: 'User', login: 'reviewer' },
                    authorAssociation: 'COLLABORATOR',
                    body: 'Published first comment.',
                    pullRequestReview: { state: 'COMMENTED' },
                  },
                ],
              },
              lastComments: {
                nodes: [
                  {
                    id: 'PRRC_draft',
                    url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r2',
                    createdAt: '2026-12-13T04:30:00Z',
                    author: { login: 'bob' },
                    body: 'DRAFT: do not send yet',
                    pullRequestReview: { state: 'PENDING' },
                  },
                ],
              },
            },
          ],
        },
      }),
    );
    const thread = discussion.unresolvedThreads[0]!;
    expect(thread.latestComment).toBeUndefined();
    expect(thread.commentCount).toBe(2);
  });

  it('does not mint severity for an untrusted thread root author', () => {
    const discussion = parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        reviewThreads: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'PRRT_driveby',
              isResolved: false,
              isOutdated: false,
              path: 'src/a.ts',
              line: 4,
              comments: {
                totalCount: 1,
                nodes: [
                  {
                    id: 'PRRC_driveby',
                    url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r3',
                    createdAt: '2026-12-13T04:00:00Z',
                    author: { __typename: 'User', login: 'drive-by-user' },
                    authorAssociation: 'NONE',
                    body: '**[Critical]** spoofed badge\n\n<!-- qwen-review critical -->',
                    pullRequestReview: { state: 'COMMENTED' },
                  },
                ],
              },
            },
          ],
        },
      }),
    );
    expect(discussion.unresolvedThreads[0]?.severity).toBeUndefined();
  });
});

describe('R5 structural and error-mapping regressions', () => {
  const verifyHeader = [
    '<!-- qwen-triage:verify -->',
    '<!-- qwen-triage:verify-head=16cf5e301053 -->',
    '<!-- qwen-triage:verify-verdict=failed:findings -->',
    '**Sandboxed verification: ❌ not passed — findings detected**',
    '',
  ];
  const reportOf = (lines: string[]) =>
    parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'IC_r5',
              url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-r5',
              createdAt: '2026-12-13T04:10:00Z',
              author: { __typename: 'User', login: 'qwen-code-review-bot' },
              authorAssociation: 'COLLABORATOR',
              body: [...verifyHeader, ...lines].join('\n'),
            },
          ],
        },
      }),
      '2026-12-13T05:00:00Z',
    ).verificationReport;

  it('terminates an unmatched inline-code opener at a blank line', () => {
    const report = reportOf([
      'Inspect `src/a.ts (missing closing tick).',
      '',
      '## Findings',
      '- F1: kept finding.',
      '',
      '<details>',
      '<summary>中文摘要</summary>',
      '摘要正文。',
      '</details>',
    ]);
    expect(report?.findingsMarkdown).toContain('F1: kept finding.');
    expect(report?.summaryMarkdown).toContain('摘要正文。');
    expect(report?.summaryMarkdown).not.toContain('## Findings');
  });

  it('opens a list-nested tilde fence so decoy headings stay masked', () => {
    const report = reportOf([
      '## Findings',
      '- F1: first.',
      '',
      '- item',
      '    ~~~',
      '    ## Findings',
      '    decoy inside fence',
      '    ~~~',
      '- F2: second.',
    ]);
    const findings = report?.findingsMarkdown ?? '';
    expect(findings).toContain('F1: first.');
    // The decoy heading inside the list-nested fence must not terminate the
    // Findings capture: F2 survives and the fence stays section content.
    expect(findings).toContain('F2: second.');
    expect(findings.indexOf('F1: first.')).toBeLessThan(
      findings.indexOf('F2: second.'),
    );
    expect(findings).toContain('decoy inside fence');
  });

  it('strips verification-log folds from the English summary fallback', () => {
    const report = reportOf([
      '<details>',
      '<summary>Verification log</summary>',
      'Ran 12 assertions in 41s.',
      '</details>',
      '',
      '## Findings',
      '- F1: finding.',
    ]);
    expect(report?.summaryMarkdown ?? '').not.toContain('Verification log');
    expect(report?.summaryMarkdown ?? '').not.toContain('Ran 12 assertions');
    expect(report?.findingsMarkdown).toContain('F1: finding.');
  });

  it('maps repository-level NOT_FOUND to an upstream error, not PR not-found', () => {
    const payload = JSON.stringify({
      data: { repository: null },
      errors: [
        {
          type: 'NOT_FOUND',
          path: ['repository'],
          message:
            'Could not resolve to a Repository with the name owner/repo.',
        },
      ],
    });
    expect(() => parsePullRequestDiscussionResponse(payload)).toThrow(
      /Could not resolve to a Repository/,
    );
  });

  it('keeps pullRequest-level NOT_FOUND as not-found', () => {
    const payload = JSON.stringify({
      data: { repository: { pullRequest: null } },
      errors: [
        {
          type: 'NOT_FOUND',
          path: ['repository', 'pullRequest'],
          message: 'Could not resolve to a PullRequest with the number 42.',
        },
      ],
    });
    try {
      parsePullRequestDiscussionResponse(payload);
      throw new Error('expected throw');
    } catch (err) {
      expect((err as Error).constructor.name).toBe(
        'GhPullRequestNotFoundError',
      );
    }
  });
});

describe('R6 markdown structure and fence regressions', () => {
  const verifyHeader = [
    '<!-- qwen-triage:verify -->',
    '<!-- qwen-triage:verify-head=16cf5e301053 -->',
    '<!-- qwen-triage:verify-verdict=failed:findings -->',
    '**Sandboxed verification: ❌ not passed — findings detected**',
    '',
  ];
  const reportOf = (lines: string[]) =>
    parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'IC_r6',
              url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-r6',
              createdAt: '2026-12-13T04:10:00Z',
              author: { __typename: 'User', login: 'qwen-code-review-bot' },
              authorAssociation: 'COLLABORATOR',
              body: [...verifyHeader, ...lines].join('\n'),
            },
          ],
        },
      }),
      '2026-12-13T05:00:00Z',
    ).verificationReport;

  it('extracts findings under a setext Findings heading and keeps them out of the summary', () => {
    const report = reportOf([
      'Verification passed.',
      '',
      'Findings',
      '--------',
      '- F1: real finding.',
    ]);
    expect(report?.findingsMarkdown).toContain('- F1: real finding.');
    expect(report?.summaryMarkdown).toContain('Verification passed.');
    expect(report?.summaryMarkdown).not.toContain('F1: real finding.');
  });

  it('recognizes inline-code and post-stray-backtick Findings headings', () => {
    const inline = reportOf([
      'Intro paragraph.',
      '',
      '## `Findings`',
      '- F1: inline code heading finding.',
    ]);
    expect(inline?.findingsMarkdown).toContain(
      'F1: inline code heading finding.',
    );
    expect(inline?.summaryMarkdown).not.toContain(
      'F1: inline code heading finding.',
    );

    const stray = reportOf([
      'Intro `stray',
      '## Findings',
      '- F2: finding after a stray backtick line.',
    ]);
    expect(stray?.findingsMarkdown).toContain(
      'F2: finding after a stray backtick line.',
    );
    expect(stray?.summaryMarkdown).not.toContain(
      'F2: finding after a stray backtick line.',
    );
  });

  it('keeps a fold body that mentions a closing details tag in prose', () => {
    const report = reportOf([
      '<details>',
      '<summary>中文摘要</summary>',
      '本次改动保证折叠以 </details> 结束。',
      '后续正文保留。',
      '</details>',
    ]);
    expect(report?.summaryMarkdown).toContain(
      '本次改动保证折叠以 </details> 结束。',
    );
    expect(report?.summaryMarkdown).toContain('后续正文保留。');
  });

  it('closes a list-nested fence with a column-0 body before the trailing severity marker', () => {
    expect(
      parseThreadSeverity(
        [
          'Example:',
          '',
          '- item',
          '    ~~~',
          'body at column zero',
          '    ~~~',
          '',
          '<!-- qwen-review critical -->',
        ].join('\n'),
      ),
    ).toBe('critical');
  });

  it('ends a list-nested fence at a column-0 heading and exposes later findings', () => {
    const report = reportOf([
      '- item',
      '    ~~~',
      '## Findings',
      '- F1: after the fence body.',
    ]);
    expect(report?.findingsMarkdown).toContain('F1: after the fence body.');
  });
});

describe('R7 fence indentation and escaped fold boundary regressions', () => {
  const verifyHeader = [
    '<!-- qwen-triage:verify -->',
    '<!-- qwen-triage:verify-head=16cf5e301053 -->',
    '<!-- qwen-triage:verify-verdict=failed:findings -->',
    '**Sandboxed verification: ❌ not passed — findings detected**',
    '',
  ];
  const reportOf = (lines: string[]) =>
    parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'IC_r7',
              url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-r7',
              createdAt: '2026-12-14T04:10:00Z',
              author: { __typename: 'User', login: 'qwen-code-review-bot' },
              authorAssociation: 'COLLABORATOR',
              body: [...verifyHeader, ...lines].join('\n'),
            },
          ],
        },
      }),
      '2026-12-14T05:00:00Z',
    ).verificationReport;

  it('keeps a four-space-indented fence line inside a top-level fence when classifying severity', () => {
    expect(
      parseThreadSeverity(
        [
          'Example:',
          '',
          '```',
          '    ```',
          '**Critical** inside a code fence',
          '```',
        ].join('\n'),
      ),
    ).toBeUndefined();
  });

  it('keeps markdown after a fenced example whose interior closer is indented four spaces', () => {
    const report = reportOf([
      '<details>',
      '<summary>中文摘要</summary>',
      '正文开始。',
      '',
      '```md',
      '    ```',
      '</details>',
      '```',
      '更多内容保留。',
      '</details>',
    ]);
    expect(report?.summaryMarkdown).toContain('正文开始。');
    expect(report?.summaryMarkdown).toContain('更多内容保留。');
  });

  it('keeps markdown after a backslash-escaped closing details mention at line end', () => {
    const report = reportOf([
      '<details>',
      '<summary>中文摘要</summary>',
      '折叠以 \\</details>',
      '后续正文保留。',
      '</details>',
    ]);
    expect(report?.summaryMarkdown).toContain('折叠以');
    expect(report?.summaryMarkdown).toContain('后续正文保留。');
  });
});

describe('R8 verify prose fold, list fence and inline-code regressions', () => {
  const verifyHeader = [
    '<!-- qwen-triage:verify -->',
    '<!-- qwen-triage:verify-head=16cf5e301053 -->',
    '<!-- qwen-triage:verify-verdict=failed:findings -->',
    '**Sandboxed verification: ❌ not passed — findings detected**',
    '',
  ];
  const reportOf = (lines: string[]) =>
    parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'IC_r8',
              url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-r8',
              createdAt: '2026-12-16T04:10:00Z',
              author: { __typename: 'User', login: 'qwen-code-review-bot' },
              authorAssociation: 'COLLABORATOR',
              body: [...verifyHeader, ...lines].join('\n'),
            },
          ],
        },
      }),
      '2026-12-16T05:00:00Z',
    ).verificationReport;

  it('treats details tags preceded by prose as literal text at line end', () => {
    const closeReport = reportOf([
      '<details>',
      '<summary>中文摘要</summary>',
      '折叠以 </details>',
      '后续正文保留。',
      '</details>',
    ]);
    expect(closeReport?.summaryMarkdown).toContain('折叠以 </details>');
    expect(closeReport?.summaryMarkdown).toContain('后续正文保留。');

    const openReport = reportOf([
      '<details>',
      '<summary>中文摘要</summary>',
      '包裹在 <details>',
      '后续正文保留。',
      '</details>',
    ]);
    expect(openReport?.summaryMarkdown).toContain('包裹在 <details>');
    expect(openReport?.summaryMarkdown).toContain('后续正文保留。');
    expect(openReport?.summaryMarkdown).not.toContain('Sandboxed verification');

    const bothReport = reportOf([
      '<details>',
      '<summary>中文摘要</summary>',
      'Use <details> then close with </details>',
      '后续正文保留。',
      '</details>',
    ]);
    expect(bothReport?.summaryMarkdown).toContain(
      'Use <details> then close with </details>',
    );
    expect(bothReport?.summaryMarkdown).toContain('后续正文保留。');
  });

  it('does not close a list-nested fence on a deeper-indented interior fence line', () => {
    expect(
      parseThreadSeverity(
        [
          '- item',
          '    ~~~',
          '    code',
          '        ~~~',
          '    **Critical** inside a code fence',
          '    ~~~',
        ].join('\n'),
      ),
    ).toBeUndefined();
    expect(
      parseThreadSeverity(
        [
          '- item',
          '    ```',
          '    code',
          '        ```',
          '    **[Critical]** inside a code fence',
          '    ```',
        ].join('\n'),
      ),
    ).toBeUndefined();
  });

  it('does not let a stale list-indented fence opener hide a following heading', () => {
    const report = reportOf([
      '- item',
      '',
      '    ~~~',
      '    code sample',
      '',
      '## Findings',
      '- F1: visible finding.',
    ]);
    expect(report?.findingsMarkdown).toContain('F1: visible finding.');
  });

  it('keeps a loose list continuation paragraph visible', () => {
    const report = reportOf([
      '- item',
      '',
      '    loose continuation paragraph.',
      '',
      '## Findings',
      '- F1: visible finding.',
    ]);
    expect(report?.summaryMarkdown).toContain('loose continuation paragraph.');
    expect(report?.findingsMarkdown).toContain('F1: visible finding.');
  });

  it('keeps an escaped closing tag after a same-line structural open as literal', () => {
    const report = reportOf([
      '<details>',
      '<summary>中文摘要</summary>',
      '<details>\\</details>',
      '第一段。',
      '</details>',
      '第二段应保留。',
      '</details>',
    ]);
    expect(report?.summaryMarkdown).toContain('第二段应保留。');
  });

  it('skips a longer backtick run when closing a single-tick code span', () => {
    expect(
      parseThreadSeverity('Use `code`` and then `**[Critical]**` text'),
    ).toBe('critical');
  });
});

describe('R9 list container exits, indented list code and escaped backticks', () => {
  const verifyHeader = [
    '<!-- qwen-triage:verify -->',
    '<!-- qwen-triage:verify-head=16cf5e301053 -->',
    '<!-- qwen-triage:verify-verdict=failed:findings -->',
    '**Sandboxed verification: ❌ not passed — findings detected**',
    '',
  ];
  const reportOf = (lines: string[]) =>
    parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'IC_r9',
              url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-r9',
              createdAt: '2026-12-16T04:10:00Z',
              author: { __typename: 'User', login: 'qwen-code-review-bot' },
              authorAssociation: 'COLLABORATOR',
              body: [...verifyHeader, ...lines].join('\n'),
            },
          ],
        },
        threads: {
          pageInfo: { hasPreviousPage: false },
          nodes: [],
        },
      }),
      '2026-12-16T05:00:00Z',
    ).verificationReport;

  it('lets a tight-list unclosed fence exit on the blank-line list end', () => {
    const report = reportOf([
      '- item',
      '    ~~~',
      '    code sample',
      '',
      '## Findings',
      '- F1: visible.',
    ]);
    expect(report?.findingsMarkdown).toContain('F1: visible.');
  });

  it('lets a tight-list unclosed fence exit before a sibling item and heading', () => {
    const report = reportOf([
      '- item',
      '    ~~~',
      '    code sample',
      '',
      '- next',
      '',
      '## Findings',
      '- F1.',
    ]);
    expect(report?.findingsMarkdown).toContain('F1.');
  });

  it('covers ordered, two-column-indented and severity tight-list fences', () => {
    expect(
      reportOf(['10. item', '    ~~~', '    code', '', '## Findings', '- F1.'])
        ?.findingsMarkdown,
    ).toContain('F1.');
    expect(
      reportOf(['- item', '  ~~~', '  code', '', '## Findings', '- F1.'])
        ?.findingsMarkdown,
    ).toContain('F1.');
    expect(
      parseThreadSeverity('- item\n    ~~~\n    code sample\n\n**[Critical]**'),
    ).toBe('critical');
  });

  it('keeps the outer list indent when a nested list dedents', () => {
    const report = reportOf([
      '- outer',
      '  - nested',
      '  back',
      '',
      '  ~~~',
      '  code',
      '',
      '## Findings',
      '- F1.',
    ]);
    expect(report?.findingsMarkdown).toContain('F1.');
  });

  it('masks indented code inside a list item', () => {
    expect(
      parseThreadSeverity(
        '- item\n\n      **[Critical]** hidden in indented code.',
      ),
    ).toBeUndefined();
    const report = reportOf([
      '- item',
      '',
      '      <details>',
      '      <summary>中文摘要</summary>',
      '      伪造摘要。',
      '      </details>',
      '',
      '## Findings',
      '- F1 real',
    ]);
    expect(report?.summaryMarkdown ?? '').toContain(
      '**Sandboxed verification: ❌ not passed',
    );
    expect(report?.summaryMarkdown).not.toBe('伪造摘要。');
    expect(report?.findingsMarkdown).toContain('F1 real');
  });

  it('ignores escaped backtick openers while keeping even escapes as code spans', () => {
    expect(parseThreadSeverity('\\`**[Critical]**\\` text')).toBe('critical');
    expect(parseThreadSeverity('\\\\\\`**[Critical]**\\\\\\` text')).toBe(
      'critical',
    );
    expect(
      parseThreadSeverity('\\\\`**[Critical]**\\\\` text'),
    ).toBeUndefined();
  });

  it('requires an exact backtick run to close a double-tick code span', () => {
    expect(
      parseThreadSeverity('``code ` tick **[Critical]**``'),
    ).toBeUndefined();
  });

  it('closes a list-nested fence at an indented closer before visible list content', () => {
    expect(
      parseThreadSeverity(
        ['- item', '    ~~~', '    body', '    ~~~', '    **[Critical]**'].join(
          '\n',
        ),
      ),
    ).toBe('critical');
  });
});

describe('R10 unmatched code spans, fold edges, and list fence containers', () => {
  const verifyHeader = [
    '<!-- qwen-triage:verify -->',
    '<!-- qwen-triage:verify-head=16cf5e301053 -->',
    '<!-- qwen-triage:verify-verdict=failed:findings -->',
    '**Sandboxed verification: ❌ not passed — findings detected**',
    '',
  ];
  const reportOf = (lines: string[]) =>
    parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'IC_r10',
              url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-r10',
              createdAt: '2026-12-16T04:10:00Z',
              author: { __typename: 'User', login: 'qwen-code-review-bot' },
              authorAssociation: 'COLLABORATOR',
              body: [...verifyHeader, ...lines].join('\n'),
            },
          ],
        },
      }),
      '2026-12-16T05:00:00Z',
    ).verificationReport;

  it('keeps severity and trailing markers visible after an unmatched inline-code opener', () => {
    expect(
      parseThreadSeverity('Consider `foo\n**Critical** issue found.'),
    ).toBe('critical');
    expect(
      parseThreadSeverity(
        'Review note with `stray tick\n<!-- qwen-review critical -->',
      ),
    ).toBe('critical');
    expect(
      parseThreadSeverity('Use `a\n**[Critical]**\nvalue` here.'),
    ).toBeUndefined();
    expect(parseThreadSeverity('\\`a` **[Critical]**')).toBe('critical');
  });

  it('closes a same-line fold with trailing prose without leaking markup', () => {
    const report = reportOf([
      '<details><summary>中文摘要</summary>正文</details> 尾部',
    ]);
    expect(report?.summaryMarkdown).toContain('正文');
    expect(report?.summaryMarkdown ?? '').not.toContain('<details');
  });

  it('finds the English Findings section after a Chinese fold heading', () => {
    const report = reportOf([
      '<details>',
      '<summary>中文摘要</summary>',
      '',
      '## 发现',
      '- 问题一',
      '</details>',
      '',
      '## Findings',
      '- Finding one.',
    ]);
    expect(report?.findingsMarkdown).toContain('Finding one.');
    expect(report?.summaryMarkdown).toContain('问题一');
  });

  it('pins exact backtick-run length for double-tick code spans', () => {
    expect(parseThreadSeverity('``a``` **[Critical]**``')).toBeUndefined();
    expect(parseThreadSeverity('``a````` **[Critical]**``')).toBeUndefined();
  });

  it('keeps paragraph-continuation indented lines visible while still masking blank-line code', () => {
    expect(parseThreadSeverity('- item\n      **[Critical]**')).toBe(
      'critical',
    );
    expect(
      parseThreadSeverity('- item\n\n      **[Critical]** hidden'),
    ).toBeUndefined();
  });

  it('attributes nested-list fences to the nested container in both directions', () => {
    expect(
      parseThreadSeverity(
        '- item\n  - nested\n  back\n    ~~~\n    code\n- next\n**[Critical]**',
      ),
    ).toBe('critical');
    expect(
      parseThreadSeverity(
        '- item\n  - nested\n  back\n    ~~~\n    code\n  ~~~\n  **[Critical]**',
      ),
    ).toBeUndefined();
  });

  it('exits tight-list fences before column-0 headings and treats a column-0 closer as a new fence', () => {
    const tight = reportOf([
      '- item',
      '    ~~~',
      '    code',
      '## Findings',
      '- F1: visible.',
    ]);
    expect(tight?.findingsMarkdown).toContain('F1: visible.');
    const tight2 = reportOf([
      '- item',
      '  ~~~',
      '  code',
      '## Findings',
      '- F1: visible.',
    ]);
    expect(tight2?.findingsMarkdown).toContain('F1: visible.');
    expect(
      parseThreadSeverity(
        '- item\n  ```\ncol zero content\n```\n**[Critical]**',
      ),
    ).toBeUndefined();
    expect(parseThreadSeverity('- item\n  ```\n**[Critical]**')).toBe(
      'critical',
    );
  });
});

describe('R11 block-interrupting code spans, dedented list fences and malformed Chinese folds', () => {
  const verifyHeader = [
    '<!-- qwen-triage:verify -->',
    '<!-- qwen-triage:verify-head=16cf5e301053 -->',
    '<!-- qwen-triage:verify-verdict=failed:findings -->',
    '**Sandboxed verification: ❌ not passed — findings detected**',
    '',
  ];
  const reportOf = (lines: string[]) =>
    parsePullRequestDiscussionResponse(
      makeGraphqlPayload({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'IC_r11',
              url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-r11',
              createdAt: '2026-12-17T04:10:00Z',
              author: { __typename: 'User', login: 'qwen-code-review-bot' },
              authorAssociation: 'COLLABORATOR',
              body: [...verifyHeader, ...lines].join('\n'),
            },
          ],
        },
      }),
      '2026-12-17T05:00:00Z',
    ).verificationReport;

  it('keeps severity visible when an unmatched opener is followed by a block-interrupting line', () => {
    const shapes = [
      'Consider `foo **Critical**\n## Heading `bar',
      'Consider `foo **Critical**\n<!-- ` -->',
      'Consider `foo **Critical**\n```\n`\n```',
      'Consider `foo **Critical**\n~~~info `\n~~~',
      'Consider `foo **Critical**\n> quote `bar',
      'Consider `foo **Critical**\n- item `bar',
      'Consider `foo **Critical**\n<div> `bar',
      'Consider `foo **Critical**\n<?php `bar',
    ];
    for (const shape of shapes) {
      expect(parseThreadSeverity(shape)).toBe('critical');
    }
  });

  it('ends an unclosed tight-list fence on a dedented plain line', () => {
    const shapes = [
      '- item\n    ~~~\n    code\nplain\n**[Critical]**',
      '- item\n     ~~~\n     code\nplain\n**[Critical]**',
      '1. item\n     ~~~\n     code\nplain\n**[Critical]**',
      '- item\n  - nested\n  back\n      ~~~\n      code\nplain\n**[Critical]**',
    ];
    for (const shape of shapes) {
      expect(parseThreadSeverity(shape)).toBe('critical');
    }
  });

  it('extracts English Findings past nested, unclosed, and summary-less Chinese folds', () => {
    const fixtures = [
      [
        '<details>',
        '<summary>Review notes</summary>',
        '<details>',
        '<summary>中文摘要</summary>',
        '## 发现',
        '- 问题一',
        '</details>',
        '</details>',
        '## Findings',
        '- english finding',
      ],
      [
        '<details>',
        '<summary>中文摘要</summary>',
        '## 发现',
        '- 问题一',
        '## Findings',
        '- english finding',
      ],
      [
        '<details>',
        '## 发现',
        '- 问题一',
        '</details>',
        '## Findings',
        '- english finding',
      ],
      ['<details>', '## 发现', '- 问题一', '## Findings', '- english finding'],
      [
        '<details>',
        '<summary>Outer notes</summary>',
        '<details>',
        '<summary>中文摘要</summary>',
        '## 发现',
        '- 问题一',
        '</details>',
        '## Findings',
        '- english finding',
      ],
    ];
    for (const lines of fixtures) {
      const report = reportOf(lines);
      expect(report?.findingsMarkdown).toContain('english finding');
      expect(report?.summaryMarkdown ?? '').not.toContain('<details');
      expect(report?.summaryMarkdown ?? '').not.toContain('<summary');
    }
  });
});
