/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  type DaemonCapabilities,
  type DaemonClient,
  type DaemonSessionPrInfo,
  type DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import { getTranslator } from '../i18n';
import { hasPendingLocalCommands } from './message-deletion';
import {
  BARE_PR_NUMBER_PATTERN,
  canRunDirectPrCommand,
  canonicalPrUrl,
  canonicalDependencyBindingUrl,
  canonicalSessionPrBindingUrl,
  canonicalSessionPrUrl,
  dispatchDirectPrCommand,
  executeDirectPrCommand,
  isBuiltinPrCommand,
  parsePrCommandInput,
} from './pr-command';

const t = getTranslator('en');

function makeCapabilities(features: string[]): DaemonCapabilities {
  return {
    v: 1,
    version: '0.29.1',
    protocolVersion: '1',
    features,
  } as DaemonCapabilities;
}

describe('isBuiltinPrCommand & canRunDirectPrCommand', () => {
  it('requires positive evidence that /pr is active as builtin-command (rejects absent/disabled)', () => {
    expect(isBuiltinPrCommand(undefined)).toBe(false);
    expect(isBuiltinPrCommand([])).toBe(false);
    expect(
      isBuiltinPrCommand([{ name: 'help', source: 'builtin-command' }]),
    ).toBe(false);
    expect(
      isBuiltinPrCommand([{ name: 'pr', source: 'builtin-command' }]),
    ).toBe(true);
  });

  it('returns false when a real non-builtin command source shadows /pr', () => {
    // Mirrors packages/cli/src/ui/commands/types.ts CommandSource union.
    type RealCommandSource =
      | 'builtin-command'
      | 'bundled-skill'
      | 'skill-dir-command'
      | 'plugin-command'
      | 'mcp-prompt'
      | 'workflow-command';
    const shadowing: ReadonlyArray<
      Exclude<RealCommandSource, 'builtin-command'>
    > = [
      'skill-dir-command',
      'plugin-command',
      'bundled-skill',
      'mcp-prompt',
      'workflow-command',
    ];
    for (const source of shadowing) {
      expect(isBuiltinPrCommand([{ name: 'pr', source }])).toBe(false);
    }
  });

  it('gates direct execution to workspace sessions with a workspaceCwd and active builtin /pr', () => {
    const builtinPr = [{ name: 'pr', source: 'builtin-command' as const }];
    expect(
      canRunDirectPrCommand({
        workspaceCwd: '/work/repo',
        commands: builtinPr,
        rawArgs: ' depends https://github.com/o/r/pull/2 clear',
      }),
    ).toBe(false);
    for (const rawArgs of [
      '',
      ' 42',
      ' unbind 42',
      ' ~42',
      ' https://github.com/o/r/pull/2',
    ]) {
      expect(
        canRunDirectPrCommand({
          workspaceCwd: '/work/repo',
          commands: builtinPr,
          rawArgs,
        }),
      ).toBe(true);
    }
    expect(
      canRunDirectPrCommand({
        sessionContextKind: 'workspace',
        workspaceCwd: '/work/repo',
        commands: builtinPr,
      }),
    ).toBe(true);
    expect(
      canRunDirectPrCommand({
        sessionContextKind: undefined,
        workspaceCwd: '/work/repo',
        commands: builtinPr,
      }),
    ).toBe(true);
    expect(
      canRunDirectPrCommand({
        sessionContextKind: 'workspace',
        workspaceCwd: '/work/repo',
        commands: [{ name: 'help', source: 'builtin-command' }],
      }),
    ).toBe(false);
    expect(
      canRunDirectPrCommand({
        sessionContextKind: 'standalone',
        workspaceCwd: '/work/repo',
        commands: builtinPr,
      }),
    ).toBe(false);
    expect(
      canRunDirectPrCommand({
        sessionContextKind: 'live',
        workspaceCwd: '/work/repo',
        commands: builtinPr,
      }),
    ).toBe(false);
    expect(
      canRunDirectPrCommand({
        sessionContextKind: 'workspace',
        workspaceCwd: undefined,
        commands: builtinPr,
      }),
    ).toBe(false);
    expect(
      canRunDirectPrCommand({
        sessionContextKind: 'workspace',
        workspaceCwd: '/work/repo',
        commands: [{ name: 'pr', source: 'skill-dir-command' }],
      }),
    ).toBe(false);
  });
});

describe('parsePrCommandInput & canonicalPrUrl & canonicalSessionPrUrl', () => {
  it('parses empty input as list', () => {
    expect(parsePrCommandInput('')).toEqual({ kind: 'list' });
    expect(parsePrCommandInput('   ')).toEqual({ kind: 'list' });
  });

  it('parses positive bare numbers and #N references', () => {
    expect(parsePrCommandInput('42')).toEqual({ kind: 'number', number: 42 });
    expect(parsePrCommandInput('  #16865  ')).toEqual({
      kind: 'number',
      number: 16865,
    });
  });

  it('canonicalizes full PR URLs and strips credentials, query, fragment, and subpaths', () => {
    expect(
      parsePrCommandInput(
        'https://user:secret@github.com/QwenLM/qwen-code/pull/18653/files?w=1#diff',
      ),
    ).toEqual({
      kind: 'url',
      number: 18653,
      url: 'https://github.com/QwenLM/qwen-code/pull/18653',
    });
    expect(
      canonicalPrUrl('https://ghe.internal:8443/org/repo/pull/7.diff'),
    ).toEqual({
      number: 7,
      url: 'https://ghe.internal:8443/org/repo/pull/7',
    });
    expect(parsePrCommandInput('https://github.com/o/r/pull/042')).toEqual({
      kind: 'url',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
    });
    expect(canonicalPrUrl('file:///o/r/pull/42')).toBeUndefined();
    expect(canonicalPrUrl('ftp://github.com/o/r/pull/42')).toBeUndefined();
  });

  it('canonicalizes session PR URLs across case, trailing slashes, query, fragment, and whitespace', () => {
    expect(
      canonicalSessionPrUrl('https://GITHUB.COM/QwenLM/qwen-code/pull/42/'),
    ).toBe('https://github.com/qwenlm/qwen-code/pull/42');
    expect(
      canonicalSessionPrUrl('https://github.com/qwenlm/qwen-code/pull/42'),
    ).toBe('https://github.com/qwenlm/qwen-code/pull/42');
    // An out-of-range port makes `new URL()` throw, so the fallback answers;
    // it lowercases and strips trailing slashes the same way core does.
    expect(canonicalSessionPrUrl('HTTPS://GitHub.com:99999/o/r/pull/42/')).toBe(
      'https://github.com:99999/o/r/pull/42',
    );
    // The fallback drops the query and the fragment like the parse branch:
    // a parser-refused URL and its cache-buster name the same PR.
    expect(
      canonicalSessionPrUrl('HTTPS://GitHub.com:99999/o/r/pull/42/?w=1#diff'),
    ).toBe('https://github.com:99999/o/r/pull/42');
    // The fallback also ignores surrounding whitespace, as the parser does.
    expect(
      canonicalSessionPrUrl('  HTTPS://GitHub.com:99999/o/r/pull/42/  '),
    ).toBe('https://github.com:99999/o/r/pull/42');
  });

  it('matches core dependency binding identity across case and suffix variants', () => {
    for (const [input, expected] of [
      ['http://github.com/o/r/PULL/42', 'https://github.com/o/r/pull/42'],
      ['https://github.com/o/r/pull/42.DIFF', 'https://github.com/o/r/pull/42'],
      [
        'https://github.com/o/r/pull/42.patch',
        'https://github.com/o/r/pull/42',
      ],
      [
        'https://github.com/o/r/PULL/42/files',
        'https://github.com/o/r/pull/42',
      ],
      [
        'https://github.com/o/r/pull/42/?w=1#diff',
        'https://github.com/o/r/pull/42',
      ],
      // Core's validated binding regex rejects leading zeroes, so identity
      // falls back to the lowercase canonical path rather than renumbering.
      ['https://github.com/o/r/pull/042', 'https://github.com/o/r/pull/042'],
    ] as const) {
      expect(canonicalSessionPrBindingUrl(input)).toBe(expected);
    }
  });

  it('does not depend on URL.canParse for binding identity', () => {
    const descriptor = Object.getOwnPropertyDescriptor(URL, 'canParse');
    Reflect.deleteProperty(URL, 'canParse');
    try {
      expect(
        canonicalSessionPrBindingUrl('https://github.com/o/r/pull/5'),
      ).toBe('https://github.com/o/r/pull/5');
    } finally {
      if (descriptor) Object.defineProperty(URL, 'canParse', descriptor);
    }
  });

  it('folds www.github.com only for GitHub binding identity', () => {
    expect(canonicalSessionPrUrl('https://www.github.com/o/r/pull/42/')).toBe(
      'https://www.github.com/o/r/pull/42',
    );
    expect(
      canonicalSessionPrBindingUrl('https://www.github.com/o/r/pull/42/files'),
    ).toBe('https://github.com/o/r/pull/42');
    expect(
      canonicalSessionPrBindingUrl('https://www.ghe.example/o/r/pull/42'),
    ).toBe('https://www.ghe.example/o/r/pull/42');
  });

  it('guards non-string inputs in canonicalizers', () => {
    expect(canonicalSessionPrUrl(null as never)).toBe('');
    expect(canonicalDependencyBindingUrl(null as never)).toBeUndefined();
  });

  it.each([
    '0',
    '0123',
    '#0',
    '#0123',
    '#9007199254740993',
    '-1',
    '--help',
    'main',
    'https://github.com/o/r/PULL/42',
    'https://github.com/o/r/issues/42',
    'https://github.com/o/r/pull/0',
    'https://github.com/o%2Fr/x/pull/42',
    'https://github.com/o/r/pull/42\x00',
    `https://github.com/o/${'r'.repeat(2040)}/pull/42`,
    'file:///o/r/pull/42',
  ])('rejects invalid input: %s', (bad) => {
    expect(parsePrCommandInput(bad)).toEqual({ kind: 'invalid' });
  });
});

function createHarness(opts?: {
  prs?: DaemonSessionPrInfo[];
  fallbackPrs?: DaemonSessionPrInfo[];
  worktreePath?: string;
  statusError?: Error;
  features?: string[];
}) {
  const sessionStatus = opts?.statusError
    ? vi.fn().mockRejectedValue(opts.statusError)
    : vi.fn().mockResolvedValue({
        sessionId: 'sess-1',
        prs: opts?.prs ?? [],
        ...(opts?.worktreePath
          ? { worktree: { path: opts.worktreePath } }
          : {}),
      });
  const workspaceGitHubResolvePullRequest = vi.fn();
  const workspaceGitHubPullRequests = vi.fn();
  const updateSessionMetadata = vi.fn(
    async (
      sessionId: string,
      body: {
        pr?: { number: number; url: string; state?: string };
        unbindPr?: { number: number; url?: string };
      },
    ) => ({
      sessionId,
      prs: body.pr
        ? [body.pr as DaemonSessionPrInfo]
        : body.unbindPr
          ? (opts?.prs ?? []).filter(
              (entry) => entry.number !== body.unbindPr!.number,
            )
          : [],
    }),
  );
  const workspaceByCwd = vi.fn(() => ({
    workspaceGitHubResolvePullRequest,
    workspaceGitHubPullRequests,
    updateSessionMetadata,
  }));
  const listWorkspaceSessionsPage = opts?.fallbackPrs
    ? vi
        .fn()
        .mockResolvedValueOnce({
          sessions: [{ sessionId: 'other-session', prs: [] }],
          nextCursor: 'cursor-2',
        })
        .mockResolvedValueOnce({
          sessions: [{ sessionId: 'sess-1', prs: opts.fallbackPrs }],
        })
    : undefined;
  const legacyUpdateSessionMetadata = vi.fn(
    async (
      sessionId: string,
      body: {
        pr?: { number: number; url: string; state?: string };
        unbindPr?: { number: number; url?: string };
      },
    ) => ({
      sessionId,
      prs: body.pr
        ? [body.pr as DaemonSessionPrInfo]
        : body.unbindPr
          ? (opts?.prs ?? []).filter(
              (entry) => entry.number !== body.unbindPr!.number,
            )
          : [],
    }),
  );
  const client = {
    sessionStatus,
    workspaceByCwd,
    updateSessionMetadata: legacyUpdateSessionMetadata,
    ...(listWorkspaceSessionsPage ? { listWorkspaceSessionsPage } : {}),
  } as unknown as DaemonClient;
  const capabilities = makeCapabilities(
    opts?.features ?? [
      'workspace_qualified_rest_core',
      'workspace_github_pr_resolve',
      'workspace_github_prs',
      'session_pr_unbind',
    ],
  );
  return {
    client,
    capabilities,
    sessionStatus,
    workspaceByCwd,
    workspaceGitHubResolvePullRequest,
    workspaceGitHubPullRequests,
    updateSessionMetadata,
    legacyUpdateSessionMetadata,
  };
}

describe('executeDirectPrCommand', () => {
  it('lists bound PRs on bare /pr without calling resolve or metadata write', async () => {
    const h = createHarness({
      prs: [
        {
          number: 10,
          url: 'https://github.com/o/r/pull/10',
          state: 'open',
        },
        {
          number: 20,
          url: 'https://github.com/o/r/pull/20',
          state: 'merged',
        },
        {
          number: 30,
          url: 'https://github.com/o/r/pull/30',
          dependsOnPrs: [
            { number: 10, url: 'https://github.com/other/r/pull/10' },
          ],
        },
      ],
    });
    const res = await executeDirectPrCommand({
      rawArgs: '',
      sessionId: 'sess-1',
      clientId: 'cli-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(res.message).toBe(
      'Bound PRs: #10 (open), #20 (merged), #30 https://github.com/o/r/pull/30 → https://github.com/other/r/pull/10\nUsage: /pr [number|url|~number|unbind <number|url>|depends <delivery-url> (<upstream-url> [--if-empty]|clear)]',
    );
    expect(h.sessionStatus).toHaveBeenCalledWith('sess-1', 'cli-1');
    expect(h.workspaceByCwd).not.toHaveBeenCalled();
    expect(h.updateSessionMetadata).not.toHaveBeenCalled();
  });

  it('lists empty message on bare /pr and handles status read failures', async () => {
    const empty = createHarness({ prs: [] });
    const resEmpty = await executeDirectPrCommand({
      rawArgs: '   ',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: empty.client,
      capabilities: empty.capabilities,
      t,
    });
    expect(resEmpty.message).toBe(
      'No PRs bound to this session.\nUsage: /pr [number|url|~number|unbind <number|url>|depends <delivery-url> (<upstream-url> [--if-empty]|clear)]',
    );

    const broken = createHarness({ statusError: new Error('disk fail') });
    const resErr = await executeDirectPrCommand({
      rawArgs: '',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: broken.client,
      capabilities: broken.capabilities,
      t,
    });
    expect(resErr.message).toBe(
      'Could not read the PR bindings for this session.\nUsage: /pr [number|url|~number|unbind <number|url>|depends <delivery-url> (<upstream-url> [--if-empty]|clear)]',
    );

    const corrupt = createHarness();
    corrupt.sessionStatus.mockResolvedValueOnce({
      sessionId: 'sess-1',
      prsUnreadable: true,
    });
    const resCorrupt = await executeDirectPrCommand({
      rawArgs: '',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: corrupt.client,
      capabilities: corrupt.capabilities,
      t,
    });
    expect(resCorrupt.message).toBe(
      'Could not read the PR bindings for this session.\nUsage: /pr [number|url|~number|unbind <number|url>|depends <delivery-url> (<upstream-url> [--if-empty]|clear)]',
    );

    // Explicit `/pr <number | url>` recovers a corrupt sidecar (matching CLI
    // `/pr` and `BindSessionPrDialog`) instead of deadlocking on the same
    // unreadable-sidecar error as bare `/pr`.
    corrupt.sessionStatus.mockResolvedValueOnce({
      sessionId: 'sess-1',
      prsUnreadable: true,
      worktree: { path: '/work/repo/.qwen/worktrees/wt-corrupt' },
    });
    corrupt.workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'pr',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    const bindOnCorrupt = await executeDirectPrCommand({
      rawArgs: '42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: corrupt.client,
      capabilities: corrupt.capabilities,
      t,
    });
    expect(corrupt.workspaceGitHubResolvePullRequest).toHaveBeenCalledWith(
      '42',
      '/work/repo/.qwen/worktrees/wt-corrupt',
      'sess-1',
    );
    expect(corrupt.updateSessionMetadata).toHaveBeenCalledWith(
      'sess-1',
      {
        pr: {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'open',
        },
      },
      undefined,
    );
    expect(bindOnCorrupt.message).toBe(
      'Bound PR #42 to this session: https://github.com/o/r/pull/42',
    );
    expect(bindOnCorrupt.boundPrs).toEqual([
      {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      },
    ]);

    // Real sidecar I/O failures (e.g. EACCES) still surface through the PATCH
    // error path rather than reporting a silent success.
    corrupt.sessionStatus.mockResolvedValueOnce({
      sessionId: 'sess-1',
      prsUnreadable: true,
    });
    corrupt.workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'pr',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    corrupt.updateSessionMetadata.mockRejectedValueOnce(new Error('EACCES'));
    const bindOnIoFailure = await executeDirectPrCommand({
      rawArgs: '42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: corrupt.client,
      capabilities: corrupt.capabilities,
      t,
    });
    expect(bindOnIoFailure.message).toBe('Failed to bind PR #42: EACCES');
    expect(bindOnIoFailure.boundPrs).toBeUndefined();

    // Transient sessionStatus failure during bind must not abort binding.
    const transient = createHarness({ statusError: new Error('status 503') });
    transient.workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'pr',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    const bindAfterStatusErr = await executeDirectPrCommand({
      rawArgs: '42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: transient.client,
      capabilities: transient.capabilities,
      t,
    });
    expect(transient.updateSessionMetadata).toHaveBeenCalledWith(
      'sess-1',
      {
        pr: {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'open',
        },
      },
      undefined,
    );
    expect(bindAfterStatusErr.message).toBe(
      'Bound PR #42 to this session: https://github.com/o/r/pull/42',
    );
  });

  it('rejects invalid PR references locally without network requests', async () => {
    const h = createHarness();
    const res = await executeDirectPrCommand({
      rawArgs: 'not-a-pr',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(res.message).toBe(
      'Invalid PR reference. Usage: /pr [number|url|~number|unbind <number|url>|depends <delivery-url> (<upstream-url> [--if-empty]|clear)]',
    );
    expect(h.sessionStatus).not.toHaveBeenCalled();
    expect(h.workspaceByCwd).not.toHaveBeenCalled();
    expect(h.updateSessionMetadata).not.toHaveBeenCalled();
  });

  it('resolves bare numbers (including merged PRs), propagates worktree cwd, and binds to the captured sessionId explicitly', async () => {
    const h = createHarness({
      prs: [],
      worktreePath: '/work/repo/.qwen/worktrees/wt-1',
    });
    h.workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'pr',
      number: 16865,
      url: 'https://github.com/o/r/pull/16865',
      state: 'merged',
    });

    const res = await executeDirectPrCommand({
      rawArgs: '16865',
      sessionId: 'sess-captured',
      clientId: 'cli-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });

    expect(h.workspaceByCwd).toHaveBeenCalledWith('/work/repo');
    expect(h.workspaceGitHubResolvePullRequest).toHaveBeenCalledWith(
      '16865',
      '/work/repo/.qwen/worktrees/wt-1',
      'sess-captured',
    );
    expect(h.updateSessionMetadata).toHaveBeenCalledWith(
      'sess-captured',
      {
        pr: {
          number: 16865,
          url: 'https://github.com/o/r/pull/16865',
          state: 'merged',
        },
      },
      'cli-1',
    );
    expect(res).toEqual({
      message:
        'Bound PR #16865 to this session: https://github.com/o/r/pull/16865',
      boundPrs: [
        {
          number: 16865,
          url: 'https://github.com/o/r/pull/16865',
          state: 'merged',
        },
      ],
    });

    // Explicit worktreePath from the caller takes precedence over status.worktree.path.
    h.workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'pr',
      number: 16865,
      url: 'https://github.com/o/r/pull/16865',
      state: 'merged',
    });
    await executeDirectPrCommand({
      rawArgs: '16865',
      sessionId: 'sess-captured',
      clientId: 'cli-1',
      workspaceCwd: '/work/repo',
      worktreePath: '/work/repo/.qwen/worktrees/explicit-wt',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(h.workspaceGitHubResolvePullRequest).toHaveBeenLastCalledWith(
      '16865',
      '/work/repo/.qwen/worktrees/explicit-wt',
      'sess-captured',
    );
  });

  it('treats case-only owner/repo URL differences as already bound while keeping different repos distinct', async () => {
    const h = createHarness({
      prs: [
        {
          number: 42,
          url: 'https://GITHUB.COM/QwenLM/qwen-code/pull/42/',
          state: 'open',
        },
      ],
    });
    h.workspaceGitHubResolvePullRequest
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/repo',
        status: 'pr',
        number: 42,
        url: 'https://github.com/qwenlm/qwen-code/pull/42',
        state: 'open',
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/repo',
        status: 'pr',
        number: 42,
        url: 'https://github.com/other/repo/pull/42',
        state: 'open',
      });

    const same = await executeDirectPrCommand({
      rawArgs: '42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(same.message).toBe(
      'PR #42 is already bound to this session: https://github.com/qwenlm/qwen-code/pull/42',
    );

    const otherRepo = await executeDirectPrCommand({
      rawArgs: 'https://github.com/other/repo/pull/42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(otherRepo.message).toBe(
      'Bound PR #42 to this session: https://github.com/other/repo/pull/42',
    );
  });

  it('reuses a stored www URL when live status is unavailable', async () => {
    const stored = 'https://www.github.com/qwenlm/qwen-code/pull/42';
    const h = createHarness({
      statusError: new Error('offline'),
      fallbackPrs: [{ number: 42, url: stored, state: 'open' }],
    });
    h.workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'pr',
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      state: 'open',
    });

    const res = await executeDirectPrCommand({
      rawArgs: '42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(res.message).toBe(
      'PR #42 is already bound to this session: https://github.com/QwenLM/qwen-code/pull/42',
    );
    expect(h.updateSessionMetadata).toHaveBeenCalledWith(
      'sess-1',
      {
        pr: expect.objectContaining({ number: 42, url: stored }),
      },
      undefined,
    );
  });

  it.each(['unavailable', 'failed', 'timeout'] as const)(
    'falls back to canonical URL binding when gh returns %s for a full URL',
    async (reason) => {
      const h = createHarness();
      h.workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/repo',
        status: 'error',
        reason,
      });

      const res = await executeDirectPrCommand({
        rawArgs: 'https://github.com/o/r/pull/88/files',
        sessionId: 'sess-1',
        workspaceCwd: '/work/repo',
        client: h.client,
        capabilities: h.capabilities,
        t,
      });

      expect(h.updateSessionMetadata).toHaveBeenCalledWith(
        'sess-1',
        {
          pr: {
            number: 88,
            url: 'https://github.com/o/r/pull/88',
          },
        },
        undefined,
      );
      expect(res.message).toBe(
        'Bound PR #88 to this session: https://github.com/o/r/pull/88',
      );
    },
  );

  it('reports distinct messages when bare-number resolution fails vs gh unavailable/timeout', async () => {
    const h = createHarness();
    h.workspaceGitHubResolvePullRequest
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/repo',
        status: 'error',
        reason: 'failed',
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/repo',
        status: 'error',
        reason: 'timeout',
      });

    const failed = await executeDirectPrCommand({
      rawArgs: '999',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(failed.message).toBe(
      'Could not resolve PR #999 via gh. Pass the full PR URL instead.',
    );

    const timedOut = await executeDirectPrCommand({
      rawArgs: '999',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(timedOut.message).toBe(
      'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.',
    );
    expect(h.updateSessionMetadata).not.toHaveBeenCalled();
  });

  it('handles thrown DaemonHttpError from resolve differently for URL fallback vs bare number', async () => {
    const h = createHarness();
    h.workspaceGitHubResolvePullRequest
      .mockRejectedValueOnce(
        new DaemonHttpError(503, { code: 'gh_unavailable' }, 'service down'),
      )
      .mockRejectedValueOnce(
        new DaemonHttpError(503, { code: 'gh_unavailable' }, 'service down'),
      );

    const urlRes = await executeDirectPrCommand({
      rawArgs: 'https://github.com/o/r/pull/91.diff',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(h.updateSessionMetadata).toHaveBeenCalledWith(
      'sess-1',
      {
        pr: {
          number: 91,
          url: 'https://github.com/o/r/pull/91',
        },
      },
      undefined,
    );
    expect(urlRes.message).toBe(
      'Bound PR #91 to this session: https://github.com/o/r/pull/91',
    );

    h.updateSessionMetadata.mockClear();
    const numRes = await executeDirectPrCommand({
      rawArgs: '91',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(h.updateSessionMetadata).not.toHaveBeenCalled();
    expect(numRes.message).toBe(
      'Could not resolve PR #91 via gh. Pass the full PR URL instead.',
    );
  });

  it('supports older daemons without workspace_github_pr_resolve (URL bind, open-PR match, and DaemonHttpError gh-unavailable)', async () => {
    const h = createHarness({ features: ['workspace_github_prs'] });
    h.workspaceGitHubPullRequests
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/repo',
        available: true,
        pullRequests: [
          {
            number: 55,
            url: 'https://github.com/o/r/pull/55',
            state: 'OPEN',
          },
        ],
      })
      .mockRejectedValueOnce(
        new DaemonHttpError(
          502,
          { code: 'github_cli_unavailable', error: 'gh not installed' },
          'GET /workspaces/:workspace/github/prs failed',
        ),
      );

    const byUrl = await executeDirectPrCommand({
      rawArgs: 'https://github.com/o/r/pull/12/commits',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(byUrl.message).toBe(
      'Bound PR #12 to this session: https://github.com/o/r/pull/12',
    );
    expect(h.workspaceGitHubResolvePullRequest).not.toHaveBeenCalled();

    const byNumber = await executeDirectPrCommand({
      rawArgs: '55',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(h.legacyUpdateSessionMetadata).toHaveBeenLastCalledWith(
      'sess-1',
      {
        pr: {
          number: 55,
          url: 'https://github.com/o/r/pull/55',
          state: 'open',
        },
      },
      undefined,
    );
    expect(h.updateSessionMetadata).not.toHaveBeenCalled();
    expect(byNumber.message).toBe(
      'Bound PR #55 to this session: https://github.com/o/r/pull/55',
    );

    const ghMissing = await executeDirectPrCommand({
      rawArgs: '77',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(ghMissing.message).toBe(
      'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.',
    );
  });

  it('surfaces updateSessionMetadata errors cleanly', async () => {
    const h = createHarness();
    h.workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'pr',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    h.updateSessionMetadata.mockRejectedValueOnce(new Error('sidecar locked'));

    const res = await executeDirectPrCommand({
      rawArgs: '42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
    });
    expect(res.message).toBe('Failed to bind PR #42: sidecar locked');
  });
});

describe('BARE_PR_NUMBER_PATTERN and dispatchDirectPrCommand', () => {
  it('exports BARE_PR_NUMBER_PATTERN with the shared 1-9 digit non-zero rule', () => {
    expect(BARE_PR_NUMBER_PATTERN.test('1')).toBe(true);
    expect(BARE_PR_NUMBER_PATTERN.test('999999999')).toBe(true);
    expect(BARE_PR_NUMBER_PATTERN.test('0')).toBe(false);
    expect(BARE_PR_NUMBER_PATTERN.test('042')).toBe(false);
    expect(BARE_PR_NUMBER_PATTERN.test('1000000000')).toBe(false);
    expect(BARE_PR_NUMBER_PATTERN.test('#42')).toBe(false);
  });

  it('settles explicitly before dispatchStatus even when dispatchStatus does not call finishLocalCommand', async () => {
    const h = createHarness();
    let resolvePr!: (value: unknown) => void;
    h.workspaceGitHubResolvePullRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePr = resolve;
        }),
    );
    h.updateSessionMetadata.mockResolvedValueOnce({
      sessionId: 'sess-1',
      prs: [
        {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'open',
        },
      ],
    });
    const appendLocalUserMessage = vi.fn();
    const store = {
      appendLocalUserMessage,
    } as unknown as DaemonTranscriptStore;
    const onBoundPrs = vi.fn();
    let pendingInsideDispatch: boolean | undefined;
    const dispatchStatus = vi.fn(() => {
      pendingInsideDispatch = hasPendingLocalCommands(store);
    });

    const pending = dispatchDirectPrCommand({
      inputText: '/pr 42',
      rawArgs: ' 42',
      echoInput: true,
      store,
      isOwnerCurrent: () => true,
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
      onBoundPrs,
      dispatchStatus,
    });

    expect(hasPendingLocalCommands(store)).toBe(true);
    expect(appendLocalUserMessage).toHaveBeenCalledWith(
      '/pr 42',
      undefined,
      expect.objectContaining({
        source: 'local_command',
        localCommandId: expect.stringMatching(/^local-command:echo:/),
      }),
    );

    await vi.waitFor(() => {
      expect(resolvePr).toBeDefined();
    });
    resolvePr({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'pr',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    await pending;

    expect(onBoundPrs).toHaveBeenCalledTimes(1);
    expect(dispatchStatus).toHaveBeenCalledWith(
      'Bound PR #42 to this session: https://github.com/o/r/pull/42',
      expect.stringMatching(/^local-command:echo:/),
    );
    expect(pendingInsideDispatch).toBe(false);
    expect(hasPendingLocalCommands(store)).toBe(false);
  });

  it('skips echo when echoInput is false and settles without dispatching when ownership changes mid-flight', async () => {
    const h = createHarness();
    let resolvePr!: (value: unknown) => void;
    h.workspaceGitHubResolvePullRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePr = resolve;
        }),
    );
    h.updateSessionMetadata.mockResolvedValueOnce({
      sessionId: 'sess-1',
      prs: [
        {
          number: 99,
          url: 'https://github.com/o/r/pull/99',
          state: 'merged',
        },
      ],
    });
    const appendLocalUserMessage = vi.fn();
    const store = {
      appendLocalUserMessage,
    } as unknown as DaemonTranscriptStore;
    const onBoundPrs = vi.fn();
    const dispatchStatus = vi.fn();
    let ownerCurrent = true;

    const pending = dispatchDirectPrCommand({
      inputText: '/pr 99',
      rawArgs: ' 99',
      echoInput: false,
      store,
      isOwnerCurrent: () => ownerCurrent,
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      t,
      onBoundPrs,
      dispatchStatus,
    });

    expect(appendLocalUserMessage).not.toHaveBeenCalled();
    expect(hasPendingLocalCommands(store)).toBe(true);

    await vi.waitFor(() => {
      expect(resolvePr).toBeDefined();
    });
    ownerCurrent = false;
    resolvePr({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'pr',
      number: 99,
      url: 'https://github.com/o/r/pull/99',
      state: 'merged',
    });
    await pending;

    expect(onBoundPrs).toHaveBeenCalledTimes(1);
    expect(dispatchStatus).not.toHaveBeenCalled();
    expect(hasPendingLocalCommands(store)).toBe(false);
  });
});
