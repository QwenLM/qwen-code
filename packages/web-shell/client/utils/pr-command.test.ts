/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import { getTranslator } from '../i18n';
import {
  canonicalPrUrl,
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

describe('isBuiltinPrCommand', () => {
  it('returns true when commands are absent or pr is a builtin-command', () => {
    expect(isBuiltinPrCommand(undefined)).toBe(true);
    expect(isBuiltinPrCommand([])).toBe(true);
    expect(
      isBuiltinPrCommand([
        { name: 'pr', description: 'Bind PR', source: 'builtin-command' },
      ]),
    ).toBe(true);
  });

  it('returns false when a custom/user/project/extension command shadows /pr', () => {
    for (const source of [
      'project-command',
      'user-command',
      'extension-command',
      'skill',
    ] as const) {
      expect(
        isBuiltinPrCommand([{ name: 'pr', description: 'Custom', source }]),
      ).toBe(false);
    }
  });
});

describe('parsePrCommandInput & canonicalPrUrl', () => {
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
  });

  it.each([
    '0',
    '0123',
    '#0',
    '#0123',
    '-1',
    '--help',
    'main',
    'https://github.com/o/r/PULL/42',
    'https://github.com/o/r/issues/42',
    'https://github.com/o/r/pull/0',
    'https://github.com/o/r/pull/042',
    'https://github.com/a/../o/r/pull/42',
    'https://github.com/o%2Fr/x/pull/42',
    'https://github.com/o/r/pull/42\\evil',
    'file:///o/r/pull/42',
  ])('rejects invalid input: %s', (bad) => {
    expect(parsePrCommandInput(bad)).toEqual({ kind: 'invalid' });
  });
});

describe('executeDirectPrCommand', () => {
  function createHarness(opts?: {
    prs?: DaemonSessionPrInfo[];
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
    const workspaceByCwd = vi.fn(() => ({
      workspaceGitHubResolvePullRequest,
      workspaceGitHubPullRequests,
    }));
    const bindSessionPr = vi.fn(
      async (pr: { number: number; url: string; state?: string }) => ({
        sessionId: 'sess-1',
        prs: [pr as DaemonSessionPrInfo],
      }),
    );
    const client = {
      sessionStatus,
      workspaceByCwd,
    } as unknown as DaemonClient;
    const capabilities = makeCapabilities(
      opts?.features ?? ['workspace_github_pr_resolve', 'workspace_github_prs'],
    );
    return {
      client,
      capabilities,
      sessionStatus,
      workspaceByCwd,
      workspaceGitHubResolvePullRequest,
      workspaceGitHubPullRequests,
      bindSessionPr,
    };
  }

  it('lists bound PRs on bare /pr without calling resolve or bind', async () => {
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
      ],
    });
    const res = await executeDirectPrCommand({
      rawArgs: '',
      sessionId: 'sess-1',
      clientId: 'cli-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      bindSessionPr: h.bindSessionPr,
      t,
    });
    expect(res.message).toBe(
      'Bound PRs: #10 (open), #20 (merged)\nUsage: /pr <number | url>',
    );
    expect(h.sessionStatus).toHaveBeenCalledWith('sess-1', 'cli-1');
    expect(h.workspaceByCwd).not.toHaveBeenCalled();
    expect(h.bindSessionPr).not.toHaveBeenCalled();
  });

  it('lists empty message on bare /pr and handles status read failures', async () => {
    const empty = createHarness({ prs: [] });
    const resEmpty = await executeDirectPrCommand({
      rawArgs: '   ',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: empty.client,
      capabilities: empty.capabilities,
      bindSessionPr: empty.bindSessionPr,
      t,
    });
    expect(resEmpty.message).toBe(
      'No PRs bound to this session.\nUsage: /pr <number | url>',
    );

    const broken = createHarness({ statusError: new Error('disk fail') });
    const resErr = await executeDirectPrCommand({
      rawArgs: '',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: broken.client,
      capabilities: broken.capabilities,
      bindSessionPr: broken.bindSessionPr,
      t,
    });
    expect(resErr.message).toBe(
      'Could not read the PR bindings for this session.\nUsage: /pr <number | url>',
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
      bindSessionPr: h.bindSessionPr,
      t,
    });
    expect(res.message).toBe('Invalid PR reference. Usage: /pr <number | url>');
    expect(h.sessionStatus).not.toHaveBeenCalled();
    expect(h.workspaceByCwd).not.toHaveBeenCalled();
    expect(h.bindSessionPr).not.toHaveBeenCalled();
  });

  it('resolves bare numbers (including merged PRs) via resolve route, propagates worktree cwd, and binds immediately', async () => {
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
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      bindSessionPr: h.bindSessionPr,
      t,
    });

    expect(h.workspaceByCwd).toHaveBeenCalledWith('/work/repo');
    expect(h.workspaceGitHubResolvePullRequest).toHaveBeenCalledWith(
      '16865',
      '/work/repo/.qwen/worktrees/wt-1',
      'sess-1',
    );
    expect(h.bindSessionPr).toHaveBeenCalledWith({
      number: 16865,
      url: 'https://github.com/o/r/pull/16865',
      state: 'merged',
    });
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
  });

  it('distinguishes already-bound PRs from same-number different-repo PRs', async () => {
    const h = createHarness({
      prs: [
        {
          number: 42,
          url: 'https://GITHUB.COM/o/r/pull/42/',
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
        url: 'https://github.com/o/r/pull/42',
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
      bindSessionPr: h.bindSessionPr,
      t,
    });
    expect(same.message).toBe(
      'PR #42 is already bound to this session: https://github.com/o/r/pull/42',
    );

    const otherRepo = await executeDirectPrCommand({
      rawArgs: 'https://github.com/other/repo/pull/42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      bindSessionPr: h.bindSessionPr,
      t,
    });
    expect(otherRepo.message).toBe(
      'Bound PR #42 to this session: https://github.com/other/repo/pull/42',
    );
  });

  it('falls back to canonical URL binding when gh is unavailable/fails for a full URL', async () => {
    const h = createHarness();
    h.workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'error',
      reason: 'unavailable',
    });

    const res = await executeDirectPrCommand({
      rawArgs: 'https://github.com/o/r/pull/88/files',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      bindSessionPr: h.bindSessionPr,
      t,
    });

    expect(h.bindSessionPr).toHaveBeenCalledWith({
      number: 88,
      url: 'https://github.com/o/r/pull/88',
    });
    expect(res.message).toBe(
      'Bound PR #88 to this session: https://github.com/o/r/pull/88',
    );
  });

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
      bindSessionPr: h.bindSessionPr,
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
      bindSessionPr: h.bindSessionPr,
      t,
    });
    expect(timedOut.message).toBe(
      'GitHub CLI (gh) is unavailable or timed out. Pass the full PR URL to bind without it.',
    );
    expect(h.bindSessionPr).not.toHaveBeenCalled();
  });

  it('supports older daemons without workspace_github_pr_resolve (URL direct bind & open-PR list fallback)', async () => {
    const h = createHarness({ features: ['workspace_github_prs'] });
    h.workspaceGitHubPullRequests.mockResolvedValueOnce({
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
    });

    const byUrl = await executeDirectPrCommand({
      rawArgs: 'https://github.com/o/r/pull/12/commits',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      bindSessionPr: h.bindSessionPr,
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
      bindSessionPr: h.bindSessionPr,
      t,
    });
    expect(h.workspaceGitHubPullRequests).toHaveBeenCalledOnce();
    expect(h.bindSessionPr).toHaveBeenLastCalledWith({
      number: 55,
      url: 'https://github.com/o/r/pull/55',
      state: 'open',
    });
    expect(byNumber.message).toBe(
      'Bound PR #55 to this session: https://github.com/o/r/pull/55',
    );
  });

  it('surfaces bindSessionPr errors cleanly', async () => {
    const h = createHarness();
    h.workspaceGitHubResolvePullRequest.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/work/repo',
      status: 'pr',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    h.bindSessionPr.mockRejectedValueOnce(new Error('sidecar locked'));

    const res = await executeDirectPrCommand({
      rawArgs: '42',
      sessionId: 'sess-1',
      workspaceCwd: '/work/repo',
      client: h.client,
      capabilities: h.capabilities,
      bindSessionPr: h.bindSessionPr,
      t,
    });
    expect(res.message).toBe('Failed to bind PR #42: sidecar locked');
  });
});
