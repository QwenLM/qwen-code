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
  it('tries origin/<baseRef> first and falls back to bare <baseRef> on base_ref_not_found', async () => {
    const getGitConflictPreflight = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'unavailable',
        reason: 'base_ref_not_found',
      })
      .mockResolvedValueOnce({
        status: 'conflicting',
        baseRef: 'main',
        behindCount: 404,
        conflictedFiles: ['packages/web-shell/client/App.tsx'],
        totalConflictedFiles: 2,
        truncated: false,
      });
    const clientRef = {
      current: {
        workspaceByCwd: vi.fn(() => ({ getGitConflictPreflight })),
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

    expect(getGitConflictPreflight).toHaveBeenNthCalledWith(1, {
      sessionId: 'sess-1',
      baseRef: 'origin/main',
    });
    expect(getGitConflictPreflight).toHaveBeenNthCalledWith(2, {
      sessionId: 'sess-1',
      baseRef: 'main',
    });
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

  it('builds precompress input honoring configured ratio and daemon prompt compact adapter', async () => {
    const prompt = vi.fn().mockResolvedValue({});
    const clientRef = {
      current: {
        prompt,
      } satisfies WorkspaceConflictPreflightCapableClient,
    };

    const input = buildPrSuggestionPrecompressInput({
      clientRef,
      sessionId: 'sess-1',
      workspaceCwd: '/repo/qwen-code',
      tokenCount: 329_000,
      contextWindow: 400_000,
      settings: {
        settings: [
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
      { prompt: [{ type: 'text', text: '/compress' }] },
      expect.any(AbortSignal),
    );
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
  });
});
