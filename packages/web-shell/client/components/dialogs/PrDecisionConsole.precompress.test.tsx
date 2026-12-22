// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonGitHubPrDecision,
  DaemonGitHubPrDecisionResponse,
  DaemonGitHubPullRequest,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import type {
  PrDecisionPrecompressOptions,
  PrDecisionSessionFixRequest,
} from './PrDecisionConsole';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

const { workspaceJsonRequest, promptMock, workspaceMockState } = vi.hoisted(
  () => {
    const workspaceJsonRequest = vi.fn();
    const promptMock = vi.fn();
    const workspaceMockState = {
      features: ['workspace_github_pr_decision', 'workspace_github_pr_actions'],
    };
    return { workspaceJsonRequest, promptMock, workspaceMockState };
  },
);

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: { workspaceJsonRequest, prompt: promptMock },
    capabilities: { features: workspaceMockState.features },
  }),
}));

const { PrDecisionConsole } = await import('./PrDecisionConsole');

let container: HTMLDivElement | undefined;
let root: Root | undefined;

function samplePr(): DaemonGitHubPullRequest {
  return {
    number: 21894,
    title: 'feat(web-shell): unified changes panel',
    url: 'https://github.com/QwenLM/qwen-code/pull/21894',
    author: 'wenshao',
    headRefName: 'feat/changes-panel',
    baseRefName: 'main',
    state: 'open',
    reviewDecision: 'changes_requested',
    checks: 'failing',
    updatedAt: 1_800_000_000 - 120,
  };
}

function sampleDecision(
  overrides: Partial<DaemonGitHubPrDecision> = {},
): DaemonGitHubPrDecision {
  return {
    viewerPermission: 'maintain',
    viewerLogin: 'wenshao',
    viewerCanMergeAsAdmin: false,
    number: 21894,
    url: 'https://github.com/QwenLM/qwen-code/pull/21894',
    title: 'feat(web-shell): unified changes panel',
    state: 'open',
    isDraft: false,
    author: 'wenshao',
    headSha: HEAD_SHA,
    headRefName: 'feat/changes-panel',
    baseRefName: 'main',
    isCrossRepository: false,
    additions: 120,
    deletions: 14,
    changedFiles: 5,
    labels: [],
    mergeable: 'conflicting',
    mergeStateStatus: 'dirty',
    allowedMergeMethods: ['squash'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    checks: {
      items: [
        {
          name: 'unit-tests',
          status: 'failing',
          conclusion: 'FAILURE',
          workflowName: 'CI',
          isRerunnableActionsRun: false,
        },
      ],
      overall: 'failing',
      passingCount: 0,
      failingCount: 1,
      pendingCount: 0,
      skippedCount: 0,
      totalCount: 1,
    },
    reviewDecision: 'changes_requested',
    approvedBy: [],
    approvedByTotal: 0,
    blockingReviews: [],
    unresolvedReviewThreads: 2,
    bodyExcerpt: 'Summary of changes in this PR.',
    recentComments: [],
    ...overrides,
  };
}

function decisionResponse(
  overrides: Partial<DaemonGitHubPrDecision> = {},
): DaemonGitHubPrDecisionResponse {
  return {
    v: 1,
    workspaceCwd: '/work/repo',
    fetchedAt: 1_800_000_000_000,
    decision: sampleDecision(overrides),
    automationReports: [],
  };
}

async function mountConsole(options: {
  language?: WebShellLanguage;
  onDispatchSessionFix?: (
    request: PrDecisionSessionFixRequest,
  ) => Promise<void> | void;
  precompress?: PrDecisionPrecompressOptions;
  decisionOverrides?: Partial<DaemonGitHubPrDecision>;
}) {
  workspaceJsonRequest.mockResolvedValueOnce(
    decisionResponse(options.decisionOverrides),
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language={options.language ?? 'en'}>
        <PrDecisionConsole
          pr={samplePr()}
          workspaceCwd="/work/repo"
          gitSessionId="67aa096f"
          now={1_800_000_000}
          onDispatchSessionFix={options.onDispatchSessionFix}
          precompress={options.precompress}
        />
      </I18nProvider>,
    );
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

afterEach(async () => {
  vi.useRealTimers();
  workspaceJsonRequest.mockReset();
  promptMock.mockReset();
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = undefined;
  }
  container?.remove();
  container = undefined;
});

describe('PrDecisionConsole session fix pre-compression', () => {
  it('shows compressing loading state, pre-compresses before dispatch, and reports success', async () => {
    const order: string[] = [];
    let releaseCompress!: () => void;
    const compactSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push('compress:start');
          releaseCompress = () => {
            order.push('compress:done');
            resolve();
          };
        }),
    );
    const dispatched: PrDecisionSessionFixRequest[] = [];
    const onDispatchSessionFix = vi.fn(
      async (req: PrDecisionSessionFixRequest) => {
        order.push(`dispatch:${req.kind}`);
        dispatched.push(req);
      },
    );

    const el = await mountConsole({
      onDispatchSessionFix,
      precompress: {
        contextUsageRatio: 0.42,
        modelSwitchedSinceLastTurn: true,
        cooldownStore: new Map(),
        compactSession,
      },
    });

    const conflictBtn = el.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-fix-conflict-btn"]',
    );
    expect(conflictBtn).not.toBeNull();
    expect(conflictBtn!.textContent).toContain('Resolve conflicts');

    // Click and verify compressing state is shown while compactSession is in flight
    await act(async () => {
      conflictBtn!.click();
    });
    expect(compactSession).toHaveBeenCalledTimes(1);
    expect(onDispatchSessionFix).not.toHaveBeenCalled();
    expect(conflictBtn!.getAttribute('data-precompressing')).toBe('true');
    expect(conflictBtn!.textContent).toContain('Compressing context…');
    expect(conflictBtn!.disabled).toBe(true);

    // Finish compression -> dispatches fix action and displays feedback
    await act(async () => {
      releaseCompress();
    });

    expect(order).toEqual([
      'compress:start',
      'compress:done',
      'dispatch:conflict',
    ]);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      kind: 'conflict',
      prNumber: 21894,
      sessionId: '67aa096f',
      precompress: {
        status: 'compressed',
        reason: 'model_switch_cold_cache',
      },
    });
    expect(conflictBtn!.getAttribute('data-precompressing')).toBeNull();
    expect(conflictBtn!.disabled).toBe(false);
    const feedback = el.querySelector('[data-testid="pr-decision-feedback"]');
    expect(feedback?.textContent).toContain('Context compressed');
  });

  it('fails open on pre-compression timeout and still dispatches CI/comments fix', async () => {
    vi.useFakeTimers();
    const onDispatchSessionFix = vi.fn(async () => undefined);
    const compactSession = vi.fn(() => new Promise<void>(() => {}));

    const el = await mountConsole({
      language: 'zh-CN',
      onDispatchSessionFix,
      precompress: {
        contextUsageRatio: 0.78,
        timeoutMs: 1_000,
        cooldownStore: new Map(),
        compactSession,
      },
    });

    const ciBtn = el.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-fix-ci-btn"]',
    );
    expect(ciBtn).not.toBeNull();

    await act(async () => {
      ciBtn!.click();
    });
    expect(ciBtn!.textContent).toContain('压缩上下文中…');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(onDispatchSessionFix).toHaveBeenCalledTimes(1);
    expect(onDispatchSessionFix.mock.calls[0]![0]).toMatchObject({
      kind: 'ci',
      prNumber: 21894,
      sessionId: '67aa096f',
      precompress: {
        status: 'failed_open',
        reason: 'timeout',
      },
    });
    const feedback = el.querySelector('[data-testid="pr-decision-feedback"]');
    expect(feedback?.textContent).toContain('已降级继续');
  });

  it('aborts in-flight pre-compression on unmount without firing a stale dispatch', async () => {
    let observedSignal: AbortSignal | undefined;
    const compactSession = vi.fn(({ signal }: { signal: AbortSignal }) => {
      observedSignal = signal;
      return new Promise<void>(() => {});
    });
    const onDispatchSessionFix = vi.fn(async () => undefined);

    const el = await mountConsole({
      onDispatchSessionFix,
      precompress: {
        contextUsageRatio: 0.9,
        cooldownStore: new Map(),
        compactSession,
      },
    });

    const commentsBtn = el.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-fix-comments-btn"]',
    );
    expect(commentsBtn).not.toBeNull();

    await act(async () => {
      commentsBtn!.click();
    });
    expect(observedSignal?.aborted).toBe(false);

    await act(async () => {
      root!.unmount();
      root = undefined;
    });
    // Flush post-abort microtasks to prove the aborted continuation never dispatches.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(observedSignal?.aborted).toBe(true);
    expect(onDispatchSessionFix).not.toHaveBeenCalled();
  });

  it('falls back to client.prompt("/compress") and fails open when compactSession is omitted', async () => {
    promptMock.mockRejectedValueOnce(new Error('503 busy'));
    const onDispatchSessionFix = vi.fn(async () => undefined);

    const el = await mountConsole({
      onDispatchSessionFix,
      precompress: {
        contextUsageRatio: 0.72,
        cooldownStore: new Map(),
      },
    });

    const commentsBtn = el.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-fix-comments-btn"]',
    );
    expect(commentsBtn).not.toBeNull();

    await act(async () => {
      commentsBtn!.click();
    });

    expect(promptMock).toHaveBeenCalledWith(
      '67aa096f',
      { prompt: [{ type: 'text', text: '/compress' }] },
      expect.any(AbortSignal),
    );
    expect(onDispatchSessionFix).toHaveBeenCalledTimes(1);
    expect(onDispatchSessionFix.mock.calls[0]![0]).toMatchObject({
      kind: 'comments',
      precompress: {
        status: 'failed_open',
        reason: 'error',
        error: '503 busy',
      },
    });
  });
});
