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

function guideResponse(
  sha: string,
  title: string,
): DaemonGitHubPrReviewGuideResponse {
  return {
    v: 1,
    workspaceCwd: '/repo',
    status: 'ready',
    stale: false,
    cached: true,
    inFlight: false,
    currentHeadSha: sha,
    guide: {
      headSha: sha,
      generatedAt: '2026-12-22T12:00:00.000Z',
      model: 'qwen3-coder',
      summary: `Summary for ${title}`,
      stops: [
        {
          id: 'stop-one',
          title,
          summary: 'Stop summary',
          files: [
            {
              path: 'packages/core/src/utils/guide.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
            },
          ],
          changes: ['Change'],
          lookClosely: { kind: 'contract', note: 'Check contract' },
          questions: [],
        },
      ],
      mechanicalFiles: [],
      totalFiles: 1,
    },
  };
}

let container: HTMLDivElement;
let root: Root;

function mount(props: Partial<PrReviewGuideSectionProps> = {}): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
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

function rerender(props: Partial<PrReviewGuideSectionProps> = {}): void {
  act(() => {
    root.render(
      <I18nProvider language="en">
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

describe('PrReviewGuideSection head guards', () => {
  it.each(['before GET', 'after GET', 'during POST', 'after POST'])(
    'keeps the newer guide when cached metadata arrives %s',
    async (order) => {
      const fresh = guideResponse(HEAD_SHA_2, 'Head B stop');
      const old = guideResponse(HEAD_SHA_1, 'Head A stop');
      const fetchGuide = vi.fn(async (options?: { headSha?: string }) =>
        options?.headSha === HEAD_SHA_1 ? old : fresh,
      );
      const generateGuide = vi.fn(async () => fresh);
      const props = { fetchGuide, generateGuide };
      mount({ ...props, currentHeadSha: undefined });
      if (order !== 'before GET') await flush();
      if (order.endsWith('POST')) {
        act(() => byId('pr-guide-regenerate-btn')!.click());
        if (order === 'after POST') await flush();
      }
      rerender({ ...props, currentHeadSha: HEAD_SHA_1 });
      await flush();

      expect(byId('pr-guide-active-stop')?.textContent).toContain(
        'Head B stop',
      );
      expect(byId('pr-guide-stale-banner')).toBeNull();
      expect(fetchGuide).toHaveBeenCalledTimes(2);
      expect(fetchGuide.mock.calls[1]![0]).not.toHaveProperty('headSha');
      expect(generateGuide).toHaveBeenCalledTimes(
        order.endsWith('POST') ? 1 : 0,
      );
    },
  );

  it('does not reuse a conflicting head on retry or refresh', async () => {
    const fresh = guideResponse(HEAD_SHA_2, 'Head B stop');
    const fetchGuide = vi
      .fn()
      .mockResolvedValueOnce(fresh)
      .mockRejectedValueOnce(new Error('Metadata unavailable'))
      .mockImplementation(async (options?: { headSha?: string }) =>
        options?.headSha === HEAD_SHA_1
          ? guideResponse(HEAD_SHA_1, 'Head A stop')
          : fresh,
      );
    mount({ fetchGuide, currentHeadSha: undefined });
    await flush();
    rerender({ fetchGuide, currentHeadSha: HEAD_SHA_1 });
    await flush();
    expect(byId('pr-guide-error')?.textContent).toContain(
      'Metadata unavailable',
    );
    await act(async () => byId('pr-guide-retry-btn')!.click());
    expect(byId('pr-guide-active-stop')?.textContent).toContain('Head B stop');
    rerender({ fetchGuide, currentHeadSha: HEAD_SHA_1, refreshSeq: 1 });
    await flush();
    expect(fetchGuide).toHaveBeenCalledTimes(4);
    expect(byId('pr-guide-active-stop')?.textContent).toContain('Head B stop');
  });

  it('re-queries when a headless cache read returns an older guide without currentHeadSha after the head arrives', async () => {
    let resolveInitial!: (value: DaemonGitHubPrReviewGuideResponse) => void;
    const initialPromise = new Promise<DaemonGitHubPrReviewGuideResponse>(
      (resolve) => {
        resolveInitial = resolve;
      },
    );
    const newerResponse = guideResponse(HEAD_SHA_2, 'Head B stop');
    const fetchGuide = vi
      .fn()
      .mockReturnValueOnce(initialPromise)
      .mockResolvedValueOnce(newerResponse);

    mount({ fetchGuide, currentHeadSha: undefined });
    await flush();
    rerender({ fetchGuide, currentHeadSha: HEAD_SHA_2 });
    await flush();

    await act(async () => {
      resolveInitial({
        ...guideResponse(HEAD_SHA_1, 'Head A stop'),
        currentHeadSha: undefined,
      });
      await Promise.resolve();
    });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(fetchGuide.mock.calls[1]![0]).not.toHaveProperty('headSha');
    expect(byId('pr-guide-stale-banner')).toBeNull();
    expect(byId('pr-guide-active-stop')?.textContent).toContain('Head B stop');
  });

  it('shows no stale banner when headSha advances during generation and POST returns the newest head', async () => {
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

    mount({ fetchGuide, generateGuide, currentHeadSha: HEAD_SHA_1 });
    await flush();
    await act(async () => byId('pr-guide-generate-btn')!.click());

    rerender({ fetchGuide, generateGuide, currentHeadSha: HEAD_SHA_2 });
    await flush();

    await act(async () => {
      resolveGenerate(guideResponse(HEAD_SHA_2, 'Head B stop'));
      await Promise.resolve();
    });
    await flush();

    expect(byId('pr-guide-active-stop')).not.toBeNull();
    expect(byId('pr-guide-active-stop')?.textContent).toContain('Head B stop');
    expect(byId('pr-guide-stale-banner')).toBeNull();
  });

  it('trusts a server stale response for a different head when the requested head has not moved', async () => {
    const fetchGuide = vi
      .fn()
      .mockResolvedValueOnce({
        ...guideResponse(HEAD_SHA_2, 'Head B stale stop'),
        status: 'stale',
        stale: true,
      })
      .mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        status: 'empty',
        stale: false,
        cached: false,
        inFlight: false,
        currentHeadSha: HEAD_SHA_1,
        guide: null,
      } satisfies DaemonGitHubPrReviewGuideResponse);

    mount({ fetchGuide, currentHeadSha: HEAD_SHA_1 });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(1);
    expect(byId('pr-guide-stale-banner')).not.toBeNull();
  });

  it('preserves the active stop and open stop list when a refresh returns the same guide', async () => {
    const response = guideResponse(HEAD_SHA_1, 'Head A stop');
    response.guide!.stops.push({
      ...response.guide!.stops[0]!,
      id: 'stop-two',
      title: 'Second stop',
    });
    const fetchGuide = vi.fn().mockResolvedValue(response);

    mount({ fetchGuide, currentHeadSha: HEAD_SHA_1 });
    await flush();
    await act(async () => byId('pr-guide-next-stop')!.click());
    await flush();
    await act(async () => byId('pr-guide-stop-list-toggle')!.click());
    await flush();
    expect(byId('pr-guide-active-stop')?.textContent).toContain('Second stop');
    expect(byId('pr-guide-stop-list')).not.toBeNull();

    rerender({ fetchGuide, currentHeadSha: HEAD_SHA_1, refreshSeq: 1 });
    await flush();

    expect(fetchGuide).toHaveBeenCalledTimes(2);
    expect(byId('pr-guide-active-stop')?.textContent).toContain('Second stop');
    expect(byId('pr-guide-stop-list')).not.toBeNull();
  });
});
