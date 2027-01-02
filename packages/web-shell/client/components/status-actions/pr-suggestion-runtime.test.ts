/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildConflictBarSummaryFromPreflight,
  buildPrSuggestionPrecompressInput,
  createWorkspaceConflictPreflightFetcher,
  hasModelSwitchSinceLastTurn,
  type WorkspaceConflictPreflightCapableClient,
} from './pr-suggestion-runtime';

describe('pr-suggestion-runtime', () => {
  it('resolves the base ref from the Git remote matching the PR repository', async () => {
    const getGitConflictPreflight = vi.fn().mockResolvedValueOnce({
      status: 'conflicting',
      baseRef: 'upstream/main',
      behindCount: 404,
      conflictedFiles: ['packages/web-shell/client/App.tsx'],
      totalConflictedFiles: 2,
      truncated: false,
    });
    const workspaceGitRemotes = vi.fn(async () => ({
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'git@github.com:wenshao/qwen-code.git',
        },
        {
          name: 'upstream',
          fetchUrl: 'https://github.com/QwenLM/qwen-code.git',
        },
      ],
    }));
    const clientRef = {
      current: {
        workspaceByCwd: vi.fn(() => ({
          getGitConflictPreflight,
          workspaceGitRemotes,
        })),
      } satisfies WorkspaceConflictPreflightCapableClient,
    };

    const fetcher = createWorkspaceConflictPreflightFetcher(clientRef);
    const result = await fetcher({
      workspaceCwd: '/repo/qwen-code',
      sessionId: 'sess-1',
      prNumber: 21894,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21894',
      baseRef: 'main',
    });

    expect(workspaceGitRemotes).toHaveBeenCalledWith('/repo/qwen-code');
    expect(getGitConflictPreflight).toHaveBeenCalledTimes(1);
    expect(getGitConflictPreflight).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      baseRef: 'refs/remotes/upstream/main',
    });
    expect(result?.status).toBe('conflicting');
  });

  it('matches an ssh remote with an explicit port to the PR host', async () => {
    const getGitConflictPreflight = vi.fn().mockResolvedValueOnce({
      status: 'conflicting',
      baseRef: 'upstream/main',
      behindCount: 1,
      conflictedFiles: ['a.ts'],
    });
    const clientRef = {
      current: {
        workspaceByCwd: vi.fn(() => ({
          getGitConflictPreflight,
          workspaceGitRemotes: vi.fn(async () => ({
            available: true,
            remotes: [
              {
                name: 'upstream',
                fetchUrl: 'ssh://git@github.com:2222/QwenLM/qwen-code.git',
              },
            ],
          })),
        })),
      } satisfies WorkspaceConflictPreflightCapableClient,
    };

    const fetcher = createWorkspaceConflictPreflightFetcher(clientRef);
    const result = await fetcher({
      workspaceCwd: '/repo/qwen-code',
      sessionId: 'sess-1',
      prNumber: 21894,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21894',
      baseRef: 'main',
    });
    expect(getGitConflictPreflight).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      baseRef: 'refs/remotes/upstream/main',
    });
    expect(result?.status).toBe('conflicting');
  });

  it('uses the daemon-resolved effectiveFetchUrl for url.insteadOf aliases', async () => {
    const getGitConflictPreflight = vi.fn().mockResolvedValueOnce({
      status: 'conflicting',
      baseRef: 'main-alias/main',
      conflictedFiles: ['a.ts'],
    });
    const clientRef = {
      current: {
        workspaceByCwd: vi.fn(() => ({
          getGitConflictPreflight,
          workspaceGitRemotes: vi.fn(async () => ({
            available: true,
            remotes: [
              {
                name: 'main-alias',
                fetchUrl: 'work:QwenLM/qwen-code.git',
                effectiveFetchUrl: 'https://github.com/QwenLM/qwen-code.git',
              },
            ],
          })),
        })),
      } satisfies WorkspaceConflictPreflightCapableClient,
    };
    const fetcher = createWorkspaceConflictPreflightFetcher(clientRef);
    const result = await fetcher({
      workspaceCwd: '/repo/qwen-code',
      sessionId: 'sess-1',
      prNumber: 21894,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21894',
      baseRef: 'main',
    });
    expect(getGitConflictPreflight).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      baseRef: 'refs/remotes/main-alias/main',
    });
    expect(result?.status).toBe('conflicting');
  });

  it('prefers effectiveFetchUrl over a raw alias that happens to look like the PR repo', async () => {
    const getGitConflictPreflight = vi.fn();
    const clientRef = {
      current: {
        workspaceByCwd: vi.fn(() => ({
          getGitConflictPreflight,
          workspaceGitRemotes: vi.fn(async () => ({
            available: true,
            remotes: [
              {
                name: 'origin',
                fetchUrl: 'https://github.com/QwenLM/qwen-code.git',
                effectiveFetchUrl: 'https://github.com/other/repo.git',
              },
            ],
          })),
        })),
      } satisfies WorkspaceConflictPreflightCapableClient,
    };
    const fetcher = createWorkspaceConflictPreflightFetcher(clientRef);
    expect(
      await fetcher({
        workspaceCwd: '/repo/qwen-code',
        sessionId: 'sess-1',
        prNumber: 21894,
        prUrl: 'https://github.com/QwenLM/qwen-code/pull/21894',
        baseRef: 'main',
      }),
    ).toBeNull();
    expect(getGitConflictPreflight).not.toHaveBeenCalled();
  });

  it('omits local hints when no Git remote matches the PR base repository', async () => {
    const getGitConflictPreflight = vi.fn();
    const clientRef = {
      current: {
        workspaceByCwd: vi.fn(() => ({
          getGitConflictPreflight,
          workspaceGitRemotes: vi.fn(async () => ({
            available: true,
            remotes: [
              {
                name: 'origin',
                fetchUrl: 'git@github.com:someone-else/qwen-code.git',
              },
            ],
          })),
        })),
      } satisfies WorkspaceConflictPreflightCapableClient,
    };

    const fetcher = createWorkspaceConflictPreflightFetcher(clientRef);
    expect(
      await fetcher({
        workspaceCwd: '/repo/qwen-code',
        sessionId: 'sess-1',
        prNumber: 21894,
        prUrl: 'https://github.com/QwenLM/qwen-code/pull/21894',
        baseRef: 'main',
      }),
    ).toBeNull();
    expect(getGitConflictPreflight).not.toHaveBeenCalled();
  });

  it('tries matching remotes in order when the first ref is not fetched', async () => {
    const getGitConflictPreflight = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'unavailable',
        reason: 'base_ref_not_found',
      })
      .mockResolvedValueOnce({
        status: 'conflicting',
        baseRef: 'upstream/main',
        behindCount: 1,
        conflictedFiles: ['a.ts'],
      });
    const clientRef = {
      current: {
        workspaceByCwd: vi.fn(() => ({
          getGitConflictPreflight,
          workspaceGitRemotes: vi.fn(async () => ({
            available: true,
            remotes: [
              {
                name: 'origin',
                fetchUrl: 'https://github.com/QwenLM/qwen-code',
              },
              {
                name: 'upstream',
                fetchUrl: 'ssh://git@github.com/QwenLM/qwen-code.git',
              },
            ],
          })),
        })),
      } satisfies WorkspaceConflictPreflightCapableClient,
    };
    const fetcher = createWorkspaceConflictPreflightFetcher(clientRef);
    const result = await fetcher({
      workspaceCwd: '/repo/qwen-code',
      sessionId: 'sess-1',
      prNumber: 21894,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21894',
      baseRef: 'main',
    });
    expect(
      getGitConflictPreflight.mock.calls.map(([arg]) => arg.baseRef),
    ).toEqual(['refs/remotes/origin/main', 'refs/remotes/upstream/main']);
    expect(result?.status).toBe('conflicting');
  });

  it('builds compact conflict bar summary for conflicting and shallow-unrelated states', () => {
    expect(
      buildConflictBarSummaryFromPreflight({
        status: 'conflicting',
        behindCount: 404,
        conflictedFiles: ['a.ts', 'b.ts'],
        totalConflictedFiles: 2,
        truncated: false,
      }),
    ).toEqual({
      conflictingFileCount: 2,
      behindCount: 404,
    });

    expect(
      buildConflictBarSummaryFromPreflight({
        status: 'conflicting',
        conflictedFiles: ['a.ts'],
        totalConflictedFiles: 40,
        truncated: true,
      }),
    ).toEqual({
      conflictingFileCount: 40,
    });

    expect(
      buildConflictBarSummaryFromPreflight({
        status: 'conflicting',
        conflictedFiles: ['a.ts'],
        truncated: true,
      }),
    ).toEqual({
      conflictingFileCount: 1,
      truncated: true,
    });

    expect(
      buildConflictBarSummaryFromPreflight({
        status: 'unavailable',
        reason: 'shallow_unrelated_histories',
        isShallow: true,
      }),
    ).toEqual({
      shallowUnrelatedHistories: true,
    });

    expect(
      buildConflictBarSummaryFromPreflight({
        status: 'clean',
        behindCount: 0,
      }),
    ).toBeUndefined();
  });

  it('builds precompress input honoring configured ratio only when autoCompressBeforeRound is enabled and wires cancelSession', async () => {
    const prompt = vi.fn().mockResolvedValue({});
    const cancel = vi.fn().mockResolvedValue(undefined);
    const clientRef = {
      current: {
        prompt,
        cancel,
      } satisfies WorkspaceConflictPreflightCapableClient,
    };

    // Schema default (0.65) must NOT leak into manual clicks when
    // autofixPr.autoCompressBeforeRound is disabled or omitted.
    const defaultInput = buildPrSuggestionPrecompressInput({
      clientRef,
      sessionId: 'sess-1',
      workspaceCwd: '/repo/qwen-code',
      tokenCount: 789_017,
      contextWindow: 1_000_000,
      settings: {
        settings: [
          {
            key: 'autofixPr.autoCompressBeforeRound',
            values: { effective: false },
          },
          {
            key: 'autofixPr.autoCompressContextRatio',
            values: { effective: 0.65 },
          },
        ],
      },
    });
    expect(defaultInput?.threshold).toBeUndefined();

    const input = buildPrSuggestionPrecompressInput({
      clientRef,
      sessionId: 'sess-1',
      workspaceCwd: '/repo/qwen-code',
      tokenCount: 329_000,
      contextWindow: 400_000,
      settings: {
        settings: [
          {
            key: 'autofixPr.autoCompressBeforeRound',
            values: { user: true, effective: true },
          },
          {
            key: 'autofixPr.autoCompressContextRatio',
            values: { effective: 0.7 },
          },
        ],
      },
    });

    expect(input).toBeDefined();
    expect(input?.threshold).toBe(0.7);
    expect(input?.tokenCount).toBe(329_000);
    expect(input?.contextWindow).toBe(400_000);
    await input?.compactSession?.({
      sessionId: 'sess-1',
      workspaceCwd: '/repo/qwen-code',
      signal: new AbortController().signal,
      reason: 'context_ratio',
      contextUsageRatio: 0.8225,
    });
    expect(prompt).toHaveBeenCalledWith(
      'sess-1',
      {
        prompt: [{ type: 'text', text: '/compress' }],
        suppressInputHistory: true,
      },
      expect.any(AbortSignal),
    );
    await input?.cancelSession?.('sess-1');
    expect(cancel).toHaveBeenCalledWith('sess-1', undefined, {
      cancelReason: 'interrupted',
    });
  });

  it('forwards sessionIdle/model-switch state and resolves workspace compactSession fallback', () => {
    const wsCompact = vi.fn(async () => undefined);
    const clientRef = {
      current: {
        workspaceByCwd: vi.fn(() => ({ compactSession: wsCompact })),
      } satisfies WorkspaceConflictPreflightCapableClient,
    };
    const input = buildPrSuggestionPrecompressInput({
      clientRef,
      sessionId: 'sess-ws',
      workspaceCwd: '/repo/qwen-code',
      sessionIdle: false,
      tokenCount: 100_000,
      contextWindow: 400_000,
      modelSwitchedSinceLastTurn: true,
    });
    expect(input).toBeDefined();
    expect(input?.sessionIdle).toBe(false);
    expect(input?.modelSwitchedSinceLastTurn).toBe(true);
    expect(typeof input?.compactSession).toBe('function');
  });

  it('fails open to null when preflight returns null or undefined', async () => {
    const getGitConflictPreflight = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(undefined);
    const clientRef = {
      current: {
        workspaceByCwd: vi.fn(() => ({
          getGitConflictPreflight,
          workspaceGitRemotes: vi.fn(async () => ({
            available: true,
            remotes: [
              {
                name: 'origin',
                fetchUrl: 'https://github.com/QwenLM/qwen-code.git',
              },
            ],
          })),
        })),
      } satisfies WorkspaceConflictPreflightCapableClient,
    };
    const fetcher = createWorkspaceConflictPreflightFetcher(clientRef);
    const request = {
      workspaceCwd: '/repo/qwen-code',
      sessionId: 'sess-1',
      prNumber: 21894,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21894',
      baseRef: 'main',
    };

    await expect(fetcher(request)).resolves.toBeNull();
    await expect(fetcher(request)).resolves.toBeNull();
  });

  it('detects a model switch only when it happened after the last user/assistant turn', () => {
    expect(hasModelSwitchSinceLastTurn([])).toBe(false);
    expect(
      hasModelSwitchSinceLastTurn([
        { kind: 'user' },
        { kind: 'assistant' },
        { kind: 'status', text: 'Model switched: deepseek' },
      ]),
    ).toBe(true);
    expect(
      hasModelSwitchSinceLastTurn([
        { kind: 'user' },
        { kind: 'status', text: 'Model switched: deepseek' },
        { kind: 'assistant' },
      ]),
    ).toBe(false);
    expect(
      hasModelSwitchSinceLastTurn([
        { kind: 'user' },
        { kind: 'assistant' },
        { kind: 'assistant', meta: { source: 'model_change' } },
        { kind: 'assistant', meta: { source: 'reasoning_effort_change' } },
      ]),
    ).toBe(true);
  });
});
