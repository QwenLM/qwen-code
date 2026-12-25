// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonGitHubPrReviewGuideResponse } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  PrReviewGuideSection,
  type PrReviewGuideSectionProps,
} from './PrReviewGuideSection';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: { workspaceJsonRequest: vi.fn() },
    capabilities: { features: ['workspace_github_pr_review_guide'] },
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HEAD_SHA_1 = '1111111111111111111111111111111111111111';
const HEAD_SHA_2 = '2222222222222222222222222222222222222222';

const SAMPLE_GUIDE_RESPONSE: DaemonGitHubPrReviewGuideResponse = {
  v: 1,
  workspaceCwd: '/repo',
  status: 'ready',
  stale: false,
  cached: true,
  inFlight: false,
  currentHeadSha: HEAD_SHA_1,
  guide: {
    headSha: HEAD_SHA_1,
    generatedAt: '2026-12-22T12:00:00.000Z',
    model: 'qwen3-coder',
    summary: 'Adds on-demand AI review guide with headSha caching.',
    stops: [
      {
        id: 'schema-and-normalizer',
        title: 'Schema & 100% file coverage normalizer',
        summary:
          'Defines guide contract and guarantees no changed file is dropped.',
        files: [
          {
            path: 'packages/core/src/utils/github-pr-review-guide.ts',
            status: 'added',
            additions: 240,
            deletions: 0,
            note: 'Prompt budget and normalization',
          },
        ],
        changes: [
          'Add deterministic mechanical file classifier',
          'Add fallback stop for omitted files',
        ],
        lookClosely: {
          kind: 'contract',
          note: 'Confirm hallucinated file paths are dropped before caching.',
        },
        questions: ['Does the prompt cap stay under 32 KiB with CJK diffs?'],
      },
      {
        id: 'daemon-route',
        title: 'Daemon single-flight route & cache',
        summary:
          'Persists guides under sessionRuntimeBaseDir with single-flight dedup.',
        files: [
          {
            path: 'packages/cli/src/serve/routes/workspace-github-pr-review-guide.ts',
            status: 'added',
            additions: 310,
            deletions: 0,
          },
        ],
        changes: ['Enforce workspace trust and host allowlist'],
      },
    ],
    mechanicalFiles: [
      {
        path: 'pnpm-lock.yaml',
        status: 'modified',
        additions: 150,
        deletions: 120,
        reason: 'lockfile',
      },
    ],
    totalFiles: 3,
  },
};

function makeGuideResponseForHead2(
  stopTitle = 'Head B stop',
): DaemonGitHubPrReviewGuideResponse {
  const base = SAMPLE_GUIDE_RESPONSE;
  return {
    ...base,
    currentHeadSha: HEAD_SHA_2,
    guide: {
      ...base.guide!,
      headSha: HEAD_SHA_2,
      stops: [
        { ...base.guide!.stops[0]!, title: stopTitle },
        ...base.guide!.stops.slice(1),
      ],
    },
  };
}

let container: HTMLDivElement;
let root: Root;

function mount(
  props: Partial<PrReviewGuideSectionProps> = {},
  language: 'en' | 'zh-CN' = 'en',
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <PrReviewGuideSection
          workspaceCwd="/repo"
          prNumber={108}
          prUrl="https://github.com/org/repo/pull/108"
          repo="org/repo"
          currentHeadSha={HEAD_SHA_1}
          supported={true}
          onOpenFileDiff={vi.fn()}
          onAddToChatText={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
}

function rerender(
  props: Partial<PrReviewGuideSectionProps> = {},
  language: 'en' | 'zh-CN' = 'en',
) {
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <PrReviewGuideSection
          workspaceCwd="/repo"
          prNumber={108}
          prUrl="https://github.com/org/repo/pull/108"
          repo="org/repo"
          currentHeadSha={HEAD_SHA_1}
          supported={true}
          onOpenFileDiff={vi.fn()}
          onAddToChatText={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
}

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  container.querySelector<T>(`[data-testid="${id}"]`);

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.restoreAllMocks();
});

describe('PrReviewGuideSection', () => {
  it('stays on-demand when cache is empty (zero automatic POST) and generates on click', async () => {
    const fetchGuide = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      status: 'empty',
      stale: false,
      cached: false,
      inFlight: false,
      currentHeadSha: HEAD_SHA_1,
      guide: null,
    } satisfies DaemonGitHubPrReviewGuideResponse);
    const generateGuide = vi.fn().mockResolvedValue(SAMPLE_GUIDE_RESPONSE);

    mount({ fetchGuide, generateGuide });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(1);
    expect(generateGuide).not.toHaveBeenCalled();
    expect(byId('pr-guide-empty')).not.toBeNull();

    await act(async () => byId('pr-guide-generate-btn')!.click());
    await flush();

    expect(generateGuide).toHaveBeenCalledTimes(1);
    expect(byId('pr-guide-active-stop')?.textContent).toContain(
      'Schema & 100% file coverage normalizer',
    );
    expect(byId('pr-guide-look-closely')?.textContent).toContain(
      'Confirm hallucinated file paths are dropped before caching.',
    );
  });

  it('supports stop navigation, collapsible mechanical files, file diff jump, and Ask about this stop without sending', async () => {
    const fetchGuide = vi.fn().mockResolvedValue(SAMPLE_GUIDE_RESPONSE);
    const onOpenFileDiff = vi.fn();
    const onAddToChatText = vi.fn();

    mount({ fetchGuide, onOpenFileDiff, onAddToChatText });
    await flush();

    // Mechanical changes collapsed by default.
    expect(byId('pr-guide-mechanical-list')).toBeNull();
    await act(async () => byId('pr-guide-mechanical-toggle')!.click());
    await flush();
    expect(byId('pr-guide-mechanical-list')?.textContent).toContain(
      'pnpm-lock.yaml',
    );

    // Clicking a file jumps to Changes diff.
    await act(async () => byId('pr-guide-file-btn')!.click());
    expect(onOpenFileDiff).toHaveBeenCalledWith(
      'packages/core/src/utils/github-pr-review-guide.ts',
    );

    // Ask about this stop populates composer text via callback (does not send).
    await act(async () => byId('pr-guide-ask-stop')!.click());
    expect(onAddToChatText).toHaveBeenCalledTimes(1);
    const insertedText = onAddToChatText.mock.calls[0]![0] as string;
    expect(insertedText).toContain('PR #108 — Review Guide (Stop 1/2');
    expect(insertedText).toContain(
      'packages/core/src/utils/github-pr-review-guide.ts',
    );
    expect(insertedText).toContain('Look closely (contract)');

    // Clicking a suggested question populates that specific question.
    await act(async () => byId('pr-guide-question-btn')!.click());
    expect(onAddToChatText).toHaveBeenCalledTimes(2);
    expect(onAddToChatText.mock.calls[1]![0]).toContain(
      'Does the prompt cap stay under 32 KiB with CJK diffs?',
    );

    // Navigate to Stop 2.
    await act(async () => byId('pr-guide-next-stop')!.click());
    await flush();
    expect(byId('pr-guide-active-stop')?.textContent).toContain(
      'Daemon single-flight route & cache',
    );
  });

  it('shows stale banner when currentHeadSha advances and regenerates on demand', async () => {
    const fetchGuide = vi.fn().mockResolvedValue({
      ...SAMPLE_GUIDE_RESPONSE,
      status: 'stale',
      stale: true,
      currentHeadSha: HEAD_SHA_2,
    } satisfies DaemonGitHubPrReviewGuideResponse);
    const generateGuide = vi.fn().mockResolvedValue({
      ...SAMPLE_GUIDE_RESPONSE,
      currentHeadSha: HEAD_SHA_2,
      guide: {
        ...SAMPLE_GUIDE_RESPONSE.guide!,
        headSha: HEAD_SHA_2,
      },
    } satisfies DaemonGitHubPrReviewGuideResponse);

    mount({
      currentHeadSha: HEAD_SHA_2,
      fetchGuide,
      generateGuide,
    });
    await flush();

    expect(byId('pr-guide-stale-banner')?.textContent).toContain('1111111');
    expect(byId('pr-guide-stale-banner')?.textContent).toContain('2222222');
    expect(generateGuide).not.toHaveBeenCalled();

    await act(async () => byId('pr-guide-regenerate-btn')!.click());
    await flush();

    expect(generateGuide).toHaveBeenCalledWith(
      expect.objectContaining({ force: true }),
    );
    expect(byId('pr-guide-stale-banner')).toBeNull();
  });

  it('retries POST generation (not GET) when generate fails from empty state', async () => {
    const fetchGuide = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      status: 'empty',
      stale: false,
      cached: false,
      inFlight: false,
      currentHeadSha: HEAD_SHA_1,
      guide: null,
    } satisfies DaemonGitHubPrReviewGuideResponse);
    const generateGuide = vi
      .fn()
      .mockRejectedValueOnce(new Error('Model timed out'))
      .mockResolvedValueOnce(SAMPLE_GUIDE_RESPONSE);

    mount({ fetchGuide, generateGuide });
    await flush();

    await act(async () => byId('pr-guide-generate-btn')!.click());
    await flush();

    expect(byId('pr-guide-error')?.textContent).toContain('Model timed out');
    expect(fetchGuide).toHaveBeenCalledTimes(1);
    expect(generateGuide).toHaveBeenCalledTimes(1);

    await act(async () => byId('pr-guide-retry-btn')!.click());
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(1);
    expect(generateGuide).toHaveBeenCalledTimes(2);
    expect(byId('pr-guide-active-stop')).not.toBeNull();
  });

  it('does not show a stale banner immediately after generating for a newer headSha than the decision prop', async () => {
    const fetchGuide = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      status: 'empty',
      stale: false,
      cached: false,
      inFlight: false,
      currentHeadSha: HEAD_SHA_1,
      guide: null,
    } satisfies DaemonGitHubPrReviewGuideResponse);
    const generateGuide = vi.fn().mockResolvedValue({
      ...SAMPLE_GUIDE_RESPONSE,
      currentHeadSha: HEAD_SHA_2,
      guide: {
        ...SAMPLE_GUIDE_RESPONSE.guide!,
        headSha: HEAD_SHA_2,
      },
    } satisfies DaemonGitHubPrReviewGuideResponse);

    mount({ fetchGuide, generateGuide, currentHeadSha: HEAD_SHA_1 });
    await flush();
    await act(async () => byId('pr-guide-generate-btn')!.click());
    await flush();

    expect(byId('pr-guide-active-stop')).not.toBeNull();
    expect(byId('pr-guide-stale-banner')).toBeNull();
  });

  it('shows a stale banner and re-queries when the parent headSha prop advances past the cached guide', async () => {
    const staleHead2Response: DaemonGitHubPrReviewGuideResponse = {
      ...SAMPLE_GUIDE_RESPONSE,
      status: 'stale',
      stale: true,
      currentHeadSha: HEAD_SHA_2,
    };
    const fetchGuide = vi.fn(async (options?: { headSha?: string }) =>
      options?.headSha === HEAD_SHA_2
        ? staleHead2Response
        : SAMPLE_GUIDE_RESPONSE,
    );
    mount({ fetchGuide, currentHeadSha: HEAD_SHA_1 });
    await flush();
    expect(byId('pr-guide-stale-banner')).toBeNull();

    rerender({ fetchGuide, currentHeadSha: HEAD_SHA_2 });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(fetchGuide.mock.calls[1]![0]).toMatchObject({
      headSha: HEAD_SHA_2,
    });
    const banner = byId('pr-guide-stale-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('1111111');
    expect(banner?.textContent).toContain('2222222');
  });

  it('retries the cache read instead of generating when a refresh fails with a guide already shown', async () => {
    const fetchGuide = vi
      .fn()
      .mockResolvedValueOnce(SAMPLE_GUIDE_RESPONSE)
      .mockRejectedValueOnce(new Error('Cache read failed'))
      .mockResolvedValueOnce(SAMPLE_GUIDE_RESPONSE);
    const generateGuide = vi.fn();

    mount({
      fetchGuide,
      generateGuide,
      currentHeadSha: HEAD_SHA_1,
      refreshSeq: 0,
    });
    await flush();

    rerender({
      fetchGuide,
      generateGuide,
      currentHeadSha: HEAD_SHA_1,
      refreshSeq: 1,
    });
    await flush();

    expect(byId('pr-guide-error')?.textContent).toContain('Cache read failed');
    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(byId('pr-guide-active-stop')).not.toBeNull();

    await act(async () => byId('pr-guide-retry-btn')!.click());
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(3);
    expect(generateGuide).not.toHaveBeenCalled();
    expect(byId('pr-guide-error')).toBeNull();
  });

  it('ignores cache refreshes during generation and clears generating state on completion', async () => {
    let resolveGenerate!: (value: DaemonGitHubPrReviewGuideResponse) => void;
    const generateGuide = vi.fn(
      () =>
        new Promise<DaemonGitHubPrReviewGuideResponse>((resolve) => {
          resolveGenerate = resolve;
        }),
    );
    const fetchGuide = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      status: 'empty',
      stale: false,
      cached: false,
      inFlight: false,
      currentHeadSha: HEAD_SHA_1,
      guide: null,
    } satisfies DaemonGitHubPrReviewGuideResponse);

    mount({
      fetchGuide,
      generateGuide,
      currentHeadSha: HEAD_SHA_1,
      refreshSeq: 0,
    });
    await flush();
    expect(fetchGuide).toHaveBeenCalledTimes(1);

    await act(async () => byId('pr-guide-generate-btn')!.click());
    expect(byId('pr-guide-generating')).not.toBeNull();

    rerender({
      fetchGuide,
      generateGuide,
      currentHeadSha: HEAD_SHA_1,
      refreshSeq: 1,
    });
    await flush();
    expect(fetchGuide).toHaveBeenCalledTimes(1);
    expect(byId('pr-guide-generating')).not.toBeNull();

    await act(async () => {
      resolveGenerate(SAMPLE_GUIDE_RESPONSE);
      await Promise.resolve();
    });
    await flush();

    expect(byId('pr-guide-active-stop')).not.toBeNull();
    expect(byId('pr-guide-generating')).toBeNull();
  });

  it('discards a late cache read started before headSha advanced and requeries the latest head', async () => {
    let resolveRefresh!: (value: DaemonGitHubPrReviewGuideResponse) => void;
    const refreshPromise = new Promise<DaemonGitHubPrReviewGuideResponse>(
      (resolve) => {
        resolveRefresh = resolve;
      },
    );
    const staleHead2Response: DaemonGitHubPrReviewGuideResponse = {
      ...SAMPLE_GUIDE_RESPONSE,
      status: 'stale',
      stale: true,
      currentHeadSha: HEAD_SHA_2,
    };
    const fetchGuide = vi
      .fn()
      .mockResolvedValueOnce(SAMPLE_GUIDE_RESPONSE)
      .mockReturnValueOnce(refreshPromise)
      .mockResolvedValueOnce(staleHead2Response);

    mount({
      fetchGuide,
      currentHeadSha: HEAD_SHA_1,
      refreshSeq: 0,
    });
    await flush();
    expect(fetchGuide).toHaveBeenCalledTimes(1);

    rerender({
      fetchGuide,
      currentHeadSha: HEAD_SHA_1,
      refreshSeq: 1,
    });
    await flush();
    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(fetchGuide.mock.calls[1]![0]).toMatchObject({
      headSha: HEAD_SHA_1,
    });

    rerender({
      fetchGuide,
      currentHeadSha: HEAD_SHA_2,
      refreshSeq: 1,
    });
    await flush();
    expect(byId('pr-guide-stale-banner')).not.toBeNull();

    await act(async () => {
      resolveRefresh(SAMPLE_GUIDE_RESPONSE);
      await Promise.resolve();
    });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(3);
    expect(fetchGuide.mock.calls[2]![0]).toMatchObject({
      headSha: HEAD_SHA_2,
    });
    expect(byId('pr-guide-stale-banner')).not.toBeNull();
  });

  it('keeps a stale banner when headSha advances during generation and POST returns the older head', async () => {
    let resolveGenerate!: (value: DaemonGitHubPrReviewGuideResponse) => void;
    const generateGuide = vi.fn(
      () =>
        new Promise<DaemonGitHubPrReviewGuideResponse>((resolve) => {
          resolveGenerate = resolve;
        }),
    );
    const fetchGuide = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      status: 'empty',
      stale: false,
      cached: false,
      inFlight: false,
      currentHeadSha: HEAD_SHA_1,
      guide: null,
    } satisfies DaemonGitHubPrReviewGuideResponse);

    mount({
      fetchGuide,
      generateGuide,
      currentHeadSha: HEAD_SHA_1,
      refreshSeq: 0,
    });
    await flush();
    await act(async () => byId('pr-guide-generate-btn')!.click());

    rerender({
      fetchGuide,
      generateGuide,
      currentHeadSha: HEAD_SHA_2,
      refreshSeq: 0,
    });
    await flush();

    await act(async () => {
      resolveGenerate(SAMPLE_GUIDE_RESPONSE);
      await Promise.resolve();
    });
    await flush();

    expect(byId('pr-guide-active-stop')).not.toBeNull();
    const banner = byId('pr-guide-stale-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('1111111');
    expect(banner?.textContent).toContain('2222222');
  });

  it('flags stale when POST omits currentHeadSha and returns an older guide after the first head arrives', async () => {
    let resolveGenerate!: (value: DaemonGitHubPrReviewGuideResponse) => void;
    const generateGuide = vi.fn(
      () =>
        new Promise<DaemonGitHubPrReviewGuideResponse>((resolve) => {
          resolveGenerate = resolve;
        }),
    );
    const fetchGuide = vi
      .fn()
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/repo',
        status: 'empty',
        stale: false,
        cached: false,
        inFlight: false,
        guide: null,
      } satisfies DaemonGitHubPrReviewGuideResponse)
      .mockResolvedValueOnce({
        ...SAMPLE_GUIDE_RESPONSE,
        status: 'stale',
        stale: true,
        currentHeadSha: HEAD_SHA_2,
      } satisfies DaemonGitHubPrReviewGuideResponse);

    mount({
      fetchGuide,
      generateGuide,
      currentHeadSha: undefined,
      refreshSeq: 0,
    });
    await flush();
    await act(async () => byId('pr-guide-generate-btn')!.click());

    rerender({
      fetchGuide,
      generateGuide,
      currentHeadSha: HEAD_SHA_2,
      refreshSeq: 0,
    });
    await flush();

    await act(async () => {
      resolveGenerate({
        ...SAMPLE_GUIDE_RESPONSE,
        currentHeadSha: undefined,
        guide: {
          ...SAMPLE_GUIDE_RESPONSE.guide!,
          headSha: HEAD_SHA_1,
        },
      } satisfies DaemonGitHubPrReviewGuideResponse);
      await Promise.resolve();
    });
    await flush();

    expect(fetchGuide.mock.calls[1]![0]).not.toHaveProperty('headSha');
    const banner = byId('pr-guide-stale-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('1111111');
    expect(banner?.textContent).toContain('2222222');
  });

  it('re-queries and flags stale when the first head arrives while a headless cache read is in flight', async () => {
    let resolveInitial!: (value: DaemonGitHubPrReviewGuideResponse) => void;
    const initialPromise = new Promise<DaemonGitHubPrReviewGuideResponse>(
      (resolve) => {
        resolveInitial = resolve;
      },
    );
    const staleHead2Response: DaemonGitHubPrReviewGuideResponse = {
      ...SAMPLE_GUIDE_RESPONSE,
      status: 'stale',
      stale: true,
      currentHeadSha: HEAD_SHA_2,
    };
    const fetchGuide = vi
      .fn()
      .mockReturnValueOnce(initialPromise)
      .mockResolvedValueOnce(staleHead2Response);

    mount({
      fetchGuide,
      currentHeadSha: undefined,
      refreshSeq: 0,
    });
    await flush();
    expect(fetchGuide).toHaveBeenCalledTimes(1);
    expect(
      (fetchGuide.mock.calls[0]![0] as { headSha?: string }).headSha,
    ).toBeUndefined();

    rerender({
      fetchGuide,
      currentHeadSha: HEAD_SHA_2,
      refreshSeq: 0,
    });
    await flush();

    await act(async () => {
      resolveInitial(SAMPLE_GUIDE_RESPONSE);
      await Promise.resolve();
    });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(fetchGuide.mock.calls[1]![0]).not.toHaveProperty('headSha');
    expect(byId('pr-guide-stale-banner')).not.toBeNull();
  });

  it('re-queries the new head when parent headSha advances and shows the ready guide for B', async () => {
    const guideB = makeGuideResponseForHead2();
    const fetchGuide = vi.fn(async (options?: { headSha?: string }) =>
      options?.headSha === HEAD_SHA_2 ? guideB : SAMPLE_GUIDE_RESPONSE,
    );
    mount({ fetchGuide, currentHeadSha: HEAD_SHA_1 });
    await flush();

    rerender({ fetchGuide, currentHeadSha: HEAD_SHA_2 });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(fetchGuide.mock.calls[1]![0]).toMatchObject({
      headSha: HEAD_SHA_2,
    });
    expect(byId('pr-guide-stale-banner')).toBeNull();
    expect(byId('pr-guide-active-stop')?.textContent).toContain('Head B stop');
  });

  it('clears a stale banner from an old-head refresh response by re-querying B', async () => {
    const guideB = makeGuideResponseForHead2();
    const staleBFromOldRequest: DaemonGitHubPrReviewGuideResponse = {
      ...guideB,
      status: 'stale',
      stale: true,
      currentHeadSha: HEAD_SHA_1,
    };
    const fetchGuide = vi.fn(async (options?: { headSha?: string }) =>
      options?.headSha === HEAD_SHA_2 ? guideB : staleBFromOldRequest,
    );
    mount({ fetchGuide, currentHeadSha: HEAD_SHA_1 });
    await flush();
    expect(byId('pr-guide-stale-banner')).not.toBeNull();

    rerender({ fetchGuide, currentHeadSha: HEAD_SHA_2 });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(fetchGuide.mock.calls[1]![0]).toMatchObject({
      headSha: HEAD_SHA_2,
    });
    expect(byId('pr-guide-stale-banner')).toBeNull();
    expect(byId('pr-guide-active-stop')?.textContent).toContain('Head B stop');
  });

  it('marks an already-displayed guide stale when the first head arrives (undefined -> newer)', async () => {
    const staleHead2Response: DaemonGitHubPrReviewGuideResponse = {
      ...SAMPLE_GUIDE_RESPONSE,
      status: 'stale',
      stale: true,
      currentHeadSha: HEAD_SHA_2,
    };
    const fetchGuide = vi
      .fn()
      .mockResolvedValueOnce(SAMPLE_GUIDE_RESPONSE)
      .mockResolvedValueOnce(staleHead2Response);
    mount({ fetchGuide, currentHeadSha: undefined, refreshSeq: 0 });
    await flush();
    expect(byId('pr-guide-stale-banner')).toBeNull();

    rerender({ fetchGuide, currentHeadSha: HEAD_SHA_2, refreshSeq: 0 });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(2);
    const banner = byId('pr-guide-stale-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('1111111');
    expect(banner?.textContent).toContain('2222222');
  });

  it('does not mark a matching first head stale or issue an extra cache read', async () => {
    const fetchGuide = vi.fn().mockResolvedValue(SAMPLE_GUIDE_RESPONSE);
    mount({ fetchGuide, currentHeadSha: undefined, refreshSeq: 0 });
    await flush();

    rerender({ fetchGuide, currentHeadSha: HEAD_SHA_1, refreshSeq: 0 });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(1);
    expect(byId('pr-guide-stale-banner')).toBeNull();
    expect(byId('pr-guide-active-stop')).not.toBeNull();
  });

  it('does not re-query when a headless cache read already matches the head that arrives', async () => {
    let resolveInitial!: (value: DaemonGitHubPrReviewGuideResponse) => void;
    const initialPromise = new Promise<DaemonGitHubPrReviewGuideResponse>(
      (resolve) => {
        resolveInitial = resolve;
      },
    );
    const fetchGuide = vi.fn().mockReturnValueOnce(initialPromise);
    mount({ fetchGuide, currentHeadSha: undefined, refreshSeq: 0 });
    await flush();

    rerender({ fetchGuide, currentHeadSha: HEAD_SHA_1, refreshSeq: 0 });
    await flush();

    await act(async () => {
      resolveInitial(SAMPLE_GUIDE_RESPONSE);
      await Promise.resolve();
    });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(1);
    expect(byId('pr-guide-stale-banner')).toBeNull();
    expect(byId('pr-guide-active-stop')).not.toBeNull();
  });

  it('localizes the deterministic fallback stop title and summary in non-English locales', async () => {
    const fallbackResponse: DaemonGitHubPrReviewGuideResponse = {
      ...SAMPLE_GUIDE_RESPONSE,
      guide: {
        ...SAMPLE_GUIDE_RESPONSE.guide!,
        stops: [
          {
            id: 'other-changes',
            title: 'Other changed files',
            summary: 'Changed files not grouped into earlier stops.',
            files: [
              {
                path: 'packages/core/src/utils/github-pr-review-guide.ts',
                status: 'modified',
                additions: 5,
                deletions: 1,
              },
            ],
            changes: [],
          },
        ],
      },
    };
    const fetchGuide = vi.fn().mockResolvedValue(fallbackResponse);
    const onAddToChatText = vi.fn();
    mount({ fetchGuide, onAddToChatText }, 'zh-CN');
    await flush();

    const activeStop = byId('pr-guide-active-stop');
    expect(activeStop?.textContent).toContain('其他变更文件');
    expect(activeStop?.textContent).toContain('未归入前述站点的变更文件。');

    await act(async () => byId('pr-guide-ask-stop')!.click());
    expect(onAddToChatText.mock.calls[0]![0]).toContain('其他变更文件');
  });

  it('resets state and reads the new PR cache when prNumber changes during generation', async () => {
    let resolveGenerate!: (value: DaemonGitHubPrReviewGuideResponse) => void;
    const generateGuide = vi.fn(
      () =>
        new Promise<DaemonGitHubPrReviewGuideResponse>((resolve) => {
          resolveGenerate = resolve;
        }),
    );
    const fetchGuide = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      status: 'empty',
      stale: false,
      cached: false,
      inFlight: false,
      currentHeadSha: HEAD_SHA_1,
      guide: null,
    } satisfies DaemonGitHubPrReviewGuideResponse);

    mount({
      fetchGuide,
      generateGuide,
      currentHeadSha: HEAD_SHA_1,
      refreshSeq: 0,
    });
    await flush();
    expect(fetchGuide).toHaveBeenCalledTimes(1);

    await act(async () => byId('pr-guide-generate-btn')!.click());
    expect(byId('pr-guide-generating')).not.toBeNull();

    rerender({
      prNumber: 109,
      fetchGuide,
      generateGuide,
      currentHeadSha: HEAD_SHA_1,
      refreshSeq: 0,
    });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(byId('pr-guide-generating')).toBeNull();
    expect(byId('pr-guide-empty')).not.toBeNull();

    await act(async () => {
      resolveGenerate(SAMPLE_GUIDE_RESPONSE);
      await Promise.resolve();
    });
    await flush();

    expect(byId('pr-guide-active-stop')).toBeNull();
    expect(byId('pr-guide-empty')).not.toBeNull();
  });

  it('shows unsupported notice when daemon lacks capability', async () => {
    const fetchGuide = vi.fn();
    mount({ supported: false, fetchGuide });
    await flush();

    expect(fetchGuide).not.toHaveBeenCalled();
    expect(byId('pr-guide-unsupported')).not.toBeNull();
  });
});
