// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { StrictMode, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import { resetPrSuggestionDismissForTests } from './pr-suggestion-dismiss';
import {
  buildConflictPromptDetails,
  probePrConflictPreflight,
  usePrSuggestions,
  type PrConflictPreflightData,
  type PrSuggestionOptions,
} from './PrSuggestions';

afterEach(() => {
  resetPrAttentionAckForTests();
  resetPrSuggestionDismissForTests();
  vi.useRealTimers();
});

function makeConflictingSession(
  observedAt: string,
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionSummary {
  return {
    sessionId: 'sess-conflict',
    workspaceCwd: '/repo',
    prs: [
      {
        number: 21894,
        url: 'https://github.com/QwenLM/qwen-code/pull/21894',
        state: 'open',
        headRefName: 'feat/web-shell-unified-changes-panel',
        baseRefName: 'main',
        activity: {
          observedAt,
          commentsObservedAt: observedAt,
          headSha: 'a'.repeat(40),
          mergeable: 'conflicting',
          mergeStateStatus: 'dirty',
        },
        ...overrides,
      },
    ],
  };
}

describe('PrSuggestions conflict preflight & structured prompt wiring', () => {
  it('fails open on probe errors or timeouts', async () => {
    const request = {
      workspaceCwd: '/repo',
      sessionId: 'sess-1',
      prNumber: 21894,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21894',
      baseRef: 'main',
    };

    expect(
      await probePrConflictPreflight(async () => {
        throw new Error('network error');
      }, request),
    ).toBeNull();

    vi.useFakeTimers();
    const slowPromise = probePrConflictPreflight(
      () => new Promise(() => {}),
      request,
      { timeoutMs: 200 },
    );
    vi.advanceTimersByTime(250);
    expect(await slowPromise).toBeNull();
  });

  it('only uses well-formed snapshots for the requested PR head', async () => {
    const request = {
      workspaceCwd: '/repo',
      sessionId: 's1',
      prNumber: 1,
      prUrl: 'https://github.com/o/r/pull/1',
      headSha: 'ABCDEF123456',
    };
    const snapshot = {
      status: 'conflicting' as const,
      headSha: 'abcdef123456'.padEnd(40, '0'),
      conflictedFiles: ['right.ts'],
    };
    const probe = (data: unknown) =>
      probePrConflictPreflight(
        async () => data as PrConflictPreflightData,
        request,
      );
    expect(await probe(snapshot)).toEqual(snapshot);
    for (const change of [
      { headSha: 'b'.repeat(40) },
      { headSha: undefined },
      { conflictedFiles: [null] },
      { conflictedFiles: 'not-an-array' },
      { headRef: 7 },
      { baseRefRemoteName: {} },
      { partialCloneFilter: {} },
    ]) {
      expect(await probe({ ...snapshot, ...change })).toBeNull();
    }
  });

  it('merges PR branch refs with preflight results including shallow_unrelated_histories', () => {
    expect(
      buildConflictPromptDetails(
        { headRefName: 'feat/x', baseRefName: 'main' },
        {
          status: 'unavailable',
          reason: 'shallow_unrelated_histories',
          isShallow: true,
          partialCloneFilter: 'blob:none',
        },
      ),
    ).toEqual({
      headRefName: 'feat/x',
      baseRefName: 'main',
      shallowUnrelatedHistories: true,
      partialCloneFilter: 'blob:none',
    });
  });

  it('uses the resolved remote base ref from preflight instead of the PR branch name', () => {
    expect(
      buildConflictPromptDetails(
        { headRefName: 'feat/fork', baseRefName: 'main' },
        {
          status: 'conflicting',
          baseRef: 'upstream/main',
          baseRefRemoteName: 'upstream',
          behindCount: 2,
          conflictedFiles: ['a.ts'],
        },
      ),
    ).toMatchObject({
      baseRefName: 'upstream/main',
      baseRemoteName: 'upstream',
      baseRefResolved: true,
      behindCount: 2,
    });
  });

  it('injects branch refs, async preflighted conflict files, and --diff-filter=U guardrails into conflict prompts', async () => {
    const now = Date.parse('2026-12-22T07:30:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const fill = vi.fn(() => true);
    const submit = vi.fn(() => true);
    const preflightConflict = vi.fn(
      async (): Promise<PrConflictPreflightData> => ({
        status: 'conflicting',
        baseRef: 'origin/main',
        headRef: 'feat/web-shell-unified-changes-panel',
        headSha: 'a'.repeat(40),
        behindCount: 404,
        isShallow: false,
        conflictedFiles: [
          'packages/web-shell/client/App.tsx',
          'packages/web-shell/client/components/ArtifactPanel.tsx',
        ],
        totalConflictedFiles: 2,
        truncated: false,
      }),
    );

    function Probe({
      language,
      options,
    }: {
      language: 'en' | 'zh-CN';
      options: PrSuggestionOptions;
    }) {
      const result = usePrSuggestions(
        makeConflictingSession(observedAt),
        language,
        options,
        true,
      );
      return <I18nProvider language={language}>{result?.bar}</I18nProvider>;
    }

    try {
      await act(async () => {
        root.render(
          <Probe
            language="zh-CN"
            options={{
              watch: null,
              fill,
              submit,
              clear: vi.fn(),
              preflightConflict,
            }}
          />,
        );
        await Promise.resolve();
      });

      expect(preflightConflict).toHaveBeenCalledOnce();
      expect(preflightConflict.mock.calls[0]?.[0]).toMatchObject({
        workspaceCwd: '/repo',
        sessionId: 'sess-conflict',
        prNumber: 21894,
        baseRef: 'main',
        headRefName: 'feat/web-shell-unified-changes-panel',
      });

      const fixBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="conflict"]',
      )!;
      expect(fixBtn).not.toBeNull();
      act(() => fixBtn.click());

      expect(fill).toHaveBeenCalledOnce();
      const prompt = fill.mock.calls[0]![0];
      expect(prompt).toContain('feat/web-shell-unified-changes-panel');
      expect(prompt).toContain('main');
      expect(prompt).toContain('404');
      expect(prompt).toContain('packages/web-shell/client/App.tsx');
      expect(prompt).toContain(
        'packages/web-shell/client/components/ArtifactPanel.tsx',
      );
      expect(prompt).toContain('git diff --name-only --diff-filter=U');
      expect(prompt).toContain('git status');
      expect(prompt).toContain('mergeable');
      expect(prompt).toContain('mergeStateStatus');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('injects shallow-clone recovery guardrails when preflight reports shallow_unrelated_histories and stays fail-open when probe fails', async () => {
    const now = Date.parse('2026-12-22T07:30:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const fill = vi.fn(() => true);

    function Probe({ options }: { options: PrSuggestionOptions }) {
      const result = usePrSuggestions(
        makeConflictingSession(observedAt),
        'en',
        options,
        true,
      );
      return <I18nProvider language="en">{result?.bar}</I18nProvider>;
    }

    try {
      act(() => {
        root.render(
          <Probe
            options={{
              watch: null,
              fill,
              submit: vi.fn(() => true),
              clear: vi.fn(),
              conflictPreflight: {
                status: 'unavailable',
                reason: 'shallow_unrelated_histories',
                headSha: 'a'.repeat(40),
                isShallow: true,
                partialCloneFilter: 'blob:none',
              },
            }}
          />,
        );
      });

      const fixBtn = host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="conflict"]',
      )!;
      act(() => fixBtn.click());
      const shallowPrompt = fill.mock.calls[0]![0];
      expect(shallowPrompt).toContain('feat/web-shell-unified-changes-panel');
      expect(shallowPrompt).toContain('main');
      expect(shallowPrompt).toContain('blob:none');
      expect(shallowPrompt).toContain('--no-filter --deepen=1000');
      expect(shallowPrompt).toContain('git merge --allow-unrelated-histories');
      expect(shallowPrompt).toContain('git diff --name-only --diff-filter=U');

      fill.mockClear();
      act(() => {
        root.render(
          <Probe
            options={{
              watch: null,
              fill,
              submit: vi.fn(() => true),
              clear: vi.fn(),
              conflictPreflight: {
                status: 'unavailable',
                reason: 'shallow_unrelated_histories',
                headSha: 'a'.repeat(40),
                baseRef: 'origin/release/2.0',
                baseRefRemoteName: 'origin',
                isShallow: true,
                partialCloneFilter: 'blob:none',
              },
            }}
          />,
        );
      });
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="conflict"]',
          )!
          .click(),
      );
      expect(fill.mock.calls[0]![0]).toContain(
        'git fetch --no-filter --deepen=1000 origin release/2.0 && git fetch --no-filter --deepen=1000 <head-remote> feat/web-shell-unified-changes-panel',
      );

      // Fail-open when async probe rejects: bar still works with branch refs + guardrails.
      fill.mockClear();
      const failingProbe = vi.fn(async () => {
        throw new Error('offline');
      });
      await act(async () => {
        root.render(
          <Probe
            options={{
              watch: null,
              fill,
              submit: vi.fn(() => true),
              clear: vi.fn(),
              preflightConflict: failingProbe,
            }}
          />,
        );
        await Promise.resolve();
      });
      expect(failingProbe).toHaveBeenCalledOnce();
      expect(failingProbe.mock.calls[0]?.[0]).toMatchObject({
        prNumber: 21894,
        baseRef: 'main',
      });
      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="conflict"]',
          )!
          .click(),
      );
      const fallbackPrompt = fill.mock.calls[0]![0];
      expect(fallbackPrompt).toContain('feat/web-shell-unified-changes-panel');
      expect(fallbackPrompt).toContain('git diff --name-only --diff-filter=U');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('reprobes on a fresh observation and retries after a failed first probe', async () => {
    const t0 = '2026-12-22T07:30:00.000Z';
    const t1 = '2026-12-22T07:31:00.000Z';
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(t0));
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const fill = vi.fn(() => true);
    const preflightConflict = vi
      .fn<() => Promise<PrConflictPreflightData>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        status: 'conflicting',
        baseRef: 'origin/main',
        headSha: 'a'.repeat(40),
        behindCount: 1,
        isShallow: false,
        conflictedFiles: ['src/first.ts'],
        totalConflictedFiles: 1,
        truncated: false,
      })
      .mockResolvedValueOnce({
        status: 'conflicting',
        baseRef: 'origin/main',
        headSha: 'a'.repeat(40),
        behindCount: 2,
        isShallow: false,
        conflictedFiles: ['src/second.ts'],
        totalConflictedFiles: 1,
        truncated: false,
      });

    function Probe({ observedAt }: { observedAt: string }) {
      const result = usePrSuggestions(
        makeConflictingSession(observedAt),
        'en',
        {
          watch: null,
          fill,
          submit: vi.fn(() => true),
          clear: vi.fn(),
          preflightConflict,
        },
        true,
      );
      return <I18nProvider language="en">{result?.bar}</I18nProvider>;
    }

    try {
      await act(async () => {
        root.render(<Probe observedAt={t0} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(preflightConflict).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(2000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(preflightConflict).toHaveBeenCalledTimes(2);
      expect(host.textContent).toContain('1 file · 1 behind');

      vi.setSystemTime(Date.parse(t1));
      await act(async () => {
        root.render(<Probe observedAt={t1} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(preflightConflict).toHaveBeenCalledTimes(3);
      expect(host.textContent).toContain('1 file · 2 behind');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('stops retrying a permanently failing preflight after bounded backoff attempts', async () => {
    const now = Date.parse('2026-12-22T07:30:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const fill = vi.fn(() => true);
    const preflightConflict = vi.fn(async () => {
      throw new Error('no matching remote');
    });

    function Probe() {
      const result = usePrSuggestions(
        makeConflictingSession(observedAt),
        'en',
        {
          watch: null,
          fill,
          submit: vi.fn(() => true),
          clear: vi.fn(),
          preflightConflict,
        },
        true,
      );
      return <I18nProvider language="en">{result?.bar}</I18nProvider>;
    }

    try {
      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(preflightConflict).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(2000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(preflightConflict).toHaveBeenCalledTimes(2);

      await act(async () => {
        vi.advanceTimersByTime(4000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(preflightConflict).toHaveBeenCalledTimes(3);

      await act(async () => {
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(preflightConflict).toHaveBeenCalledTimes(3);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('preflights the visible fallback conflict PR instead of a dismissed newer PR', async () => {
    const now = Date.parse('2026-12-22T07:30:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const fill = vi.fn(() => true);
    const pr11: DaemonSessionPrInfo = {
      number: 11,
      url: 'https://github.com/QwenLM/qwen-code/pull/11',
      state: 'open',
      headRefName: 'feat/eleven',
      baseRefName: 'main',
      activity: {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: 'b'.repeat(40),
        mergeable: 'conflicting',
        mergeStateStatus: 'dirty',
      },
    };
    const pr12: DaemonSessionPrInfo = {
      ...pr11,
      number: 12,
      url: 'https://github.com/QwenLM/qwen-code/pull/12',
      headRefName: 'feat/twelve',
      activity: {
        ...pr11.activity!,
        headSha: 'a'.repeat(40),
      },
    };
    const session = {
      ...makeConflictingSession(observedAt),
      prs: [pr11, pr12],
    } as DaemonSessionSummary;
    const preflightConflict = vi.fn(
      async (request: { prNumber: number; headSha?: string }) => ({
        status: 'conflicting' as const,
        baseRef: 'origin/main',
        headSha: request.headSha,
        behindCount: request.prNumber === 12 ? 12 : 7,
        conflictedFiles: ['src/f.ts'],
        totalConflictedFiles: 1,
        truncated: false,
      }),
    );

    function Probe() {
      const result = usePrSuggestions(
        session,
        'en',
        {
          watch: null,
          fill,
          submit: vi.fn(() => true),
          clear: vi.fn(),
          preflightConflict,
        },
        true,
      );
      return <I18nProvider language="en">{result?.bar}</I18nProvider>;
    }

    try {
      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        host
          .querySelector('[data-web-shell-pr-suggestion-bar]')
          ?.getAttribute('data-pr-number'),
      ).toBe('12');
      expect(preflightConflict).toHaveBeenCalledTimes(1);
      expect(preflightConflict.mock.calls[0]?.[0]).toMatchObject({
        prNumber: 12,
      });

      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-dismiss]',
          )!
          .click(),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        host
          .querySelector('[data-web-shell-pr-suggestion-bar]')
          ?.getAttribute('data-pr-number'),
      ).toBe('11');
      expect(preflightConflict).toHaveBeenCalledTimes(2);
      expect(preflightConflict.mock.calls[1]?.[0]).toMatchObject({
        prNumber: 11,
      });
      expect(host.textContent).toContain('1 file · 7 behind');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('recovers and completes async conflict preflight under React StrictMode double-mount', async () => {
    const now = Date.parse('2026-12-22T07:30:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const fill = vi.fn(() => true);
    const preflightConflict = vi.fn(
      async (): Promise<PrConflictPreflightData> => ({
        status: 'conflicting',
        baseRef: 'origin/main',
        headSha: 'a'.repeat(40),
        behindCount: 12,
        isShallow: false,
        conflictedFiles: ['src/strict-mode.ts'],
        totalConflictedFiles: 1,
        truncated: false,
      }),
    );

    function Probe() {
      const result = usePrSuggestions(
        makeConflictingSession(observedAt),
        'en',
        {
          watch: null,
          fill,
          submit: vi.fn(() => true),
          clear: vi.fn(),
          preflightConflict,
        },
        true,
      );
      return <I18nProvider language="en">{result?.bar}</I18nProvider>;
    }

    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <Probe />
          </StrictMode>,
        );
        await Promise.resolve();
      });

      act(() =>
        host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="conflict"]',
          )!
          .click(),
      );
      expect(fill).toHaveBeenCalledOnce();
      expect(fill.mock.calls[0]![0]).toContain('src/strict-mode.ts');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('keeps a pending preflight probe across parent re-renders with a new fetcher wrapper', async () => {
    const now = Date.parse('2026-12-22T07:30:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const observedAt = new Date(now).toISOString();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const deferred = Promise.withResolvers<PrConflictPreflightData>();
    const fetcher = vi.fn(() => deferred.promise);
    function Probe({ tick }: { tick: number }) {
      const result = usePrSuggestions(
        makeConflictingSession(observedAt),
        'en',
        {
          watch: null,
          fill: vi.fn(() => true),
          submit: vi.fn(() => true),
          clear: vi.fn(),
          preflightConflict: (request) => fetcher(request),
        },
        true,
      );
      return (
        <I18nProvider language="en">
          <div data-tick={tick}>{result?.bar}</div>
        </I18nProvider>
      );
    }
    try {
      await act(async () => {
        root.render(<Probe tick={0} />);
        await Promise.resolve();
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      await act(async () => {
        root.render(<Probe tick={1} />);
        await Promise.resolve();
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      await act(async () => {
        deferred.resolve({
          status: 'conflicting',
          headSha: 'a'.repeat(40),
          behindCount: 2,
          conflictedFiles: ['src/app.ts'],
          totalConflictedFiles: 1,
          truncated: false,
        });
        await Promise.resolve();
      });
      expect(host.textContent).toContain('1 file');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
