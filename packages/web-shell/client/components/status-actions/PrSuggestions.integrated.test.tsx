// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { usePrSuggestions, type PrSuggestionOptions } from './PrSuggestions';
import {
  createPrSuggestionFillTracker,
  type PrSuggestionFillTracker,
} from './pr-suggestion-fill';
import type { WebShellLanguage } from '../../i18n-language';

afterEach(() => {
  cleanup();
});

function makeConflictSession(
  observedAt = new Date().toISOString(),
): DaemonSessionSummary {
  return {
    sessionId: 'sess-conflict-int',
    workspaceCwd: '/repo/qwen-code',
    updatedAt: observedAt,
    prs: [
      {
        number: 21894,
        url: 'https://github.com/QwenLM/qwen-code/pull/21894',
        state: 'open',
        source: 'create',
        headRefName: 'feat/web-shell-unified-changes-panel',
        baseRefName: 'main',
        activity: {
          observedAt,
          headSha: '91c4e2b156ed',
          mergeable: 'conflicting',
          mergeStateStatus: 'dirty',
          checks: 'passing',
        },
      },
    ],
  };
}

function Harness({
  session,
  language,
  options,
  tracker,
}: {
  session: DaemonSessionSummary | undefined;
  language: WebShellLanguage;
  options: PrSuggestionOptions | undefined;
  tracker?: PrSuggestionFillTracker;
}) {
  const result = usePrSuggestions(
    session,
    language,
    options,
    true,
    undefined,
    tracker,
  );
  return (
    <div>
      <div data-testid="bar">{result?.bar}</div>
      <div data-testid="details">{result?.details}</div>
      {result?.recovery}
    </div>
  );
}

describe('PrSuggestions C2+C4+C5 integrated flow', () => {
  it('separates UI language from prompt language, shows preflight summary, precompresses before direct submit, and enters optimistic resolving state', async () => {
    const fill = vi.fn(() => true);
    const submit = vi.fn((_prompt: string, commit?: () => void) => {
      commit?.();
      return true;
    });
    const clear = vi.fn();
    const compactSession = vi.fn(async () => undefined);
    const preflightConflict = vi.fn(async () => ({
      status: 'conflicting' as const,
      baseRef: 'origin/main',
      headRef: 'feat/web-shell-unified-changes-panel',
      headSha: '91c4e2b156ed'.padEnd(40, '0'),
      behindCount: 404,
      conflictedFiles: [
        'packages/web-shell/client/App.tsx',
        'packages/web-shell/client/components/artifacts/ArtifactPanel.tsx',
      ],
      totalConflictedFiles: 2,
      truncated: false,
    }));

    const options: PrSuggestionOptions = {
      watch: null,
      fill,
      submit,
      clear,
      promptLanguage: 'zh-CN',
      preflightConflict,
      precompress: {
        sessionId: 'sess-conflict-int',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 329_118,
        modelSwitchedSinceLastTurn: true,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
      },
    };

    const initialObservedAt = new Date().toISOString();
    render(
      <Harness
        session={makeConflictSession(initialObservedAt)}
        language="en"
        options={options}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('2 files · 404 behind')).toBeTruthy();
    });

    // UI button label stays English while filled prompt uses zh-CN output language
    const barContainer = screen.getByTestId('bar');
    const barFixButton = barContainer.querySelector(
      'button[data-web-shell-pr-suggestion-action="conflict"]',
    ) as HTMLButtonElement | null;
    expect(barFixButton).not.toBeNull();
    expect(barFixButton!.textContent).toBe('Fix conflicts');
    fireEvent.click(barFixButton!);
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
      expect(fill).toHaveBeenCalledTimes(1);
    });
    const filledPrompt = String(fill.mock.calls[0]?.[0]);
    expect(filledPrompt).toContain('解决冲突并推送');
    expect(filledPrompt).toContain('feat/web-shell-unified-changes-panel');
    expect(filledPrompt).toContain('落后基线 404 个提交');
    expect(filledPrompt).toContain('packages/web-shell/client/App.tsx');
    expect(filledPrompt).toContain('git diff --name-only --diff-filter=U');

    // Direct submission from FollowupSuggestions runs precompress before submit
    const detailsContainer = screen.getByTestId('details');
    const detailButton = Array.from(
      detailsContainer.querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
    );
    expect(detailButton).toBeTruthy();
    fireEvent.click(detailButton!);

    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
    });
    expect(compactSession.mock.invocationCallOrder[0]!).toBeLessThan(
      submit.mock.invocationCallOrder[0]!,
    );
    const submittedPrompt = String(submit.mock.calls[0]?.[0]);
    expect(submittedPrompt).toContain('解决冲突并推送');
    expect(submittedPrompt).toContain('packages/web-shell/client/App.tsx');
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('reports a blocked composer when fill fails after async pre-compression', async () => {
    const fill = vi.fn(() => false);
    const compactSession = vi.fn(async () => undefined);
    render(
      <Harness
        session={makeConflictSession()}
        language="en"
        options={{
          watch: null,
          fill,
          submit: vi.fn(() => true),
          clear: vi.fn(),
          conflictPreflight: {
            status: 'conflicting',
            headSha: '91c4e2b156ed',
            conflictedFiles: ['a.ts'],
            totalConflictedFiles: 1,
            truncated: false,
          },
          precompress: {
            sessionId: 'sess-conflict-int',
            workspaceCwd: '/repo/qwen-code',
            tokenCount: 329_118,
            modelSwitchedSinceLastTurn: true,
            contextWindow: 1_000_000,
            cooldownStore: new Map(),
            compactSession,
          },
        }}
      />,
    );
    const barFixButton = screen
      .getByTestId('bar')
      .querySelector(
        'button[data-web-shell-pr-suggestion-action="conflict"]',
      ) as HTMLButtonElement | null;
    expect(barFixButton).not.toBeNull();
    fireEvent.click(barFixButton!);
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
      expect(fill).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(
        screen.getByText(
          'Exit shell mode or clear the leading / or ! command to fill the prompt',
        ),
      ).toBeTruthy();
    });
  });

  it('shows optimistic resolving state across re-render at same observedAt and clears when observedAt advances', async () => {
    const submit = vi.fn((_prompt: string, commit?: () => void) => {
      commit?.();
      return true;
    });
    const t0 = new Date(Date.now() - 5_000).toISOString();
    const t1 = new Date().toISOString();
    const baseOptions: PrSuggestionOptions = {
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
      conflictPreflight: {
        status: 'conflicting',
        headSha: '91c4e2b156ed',
        behindCount: 12,
        conflictedFiles: ['a.ts'],
        totalConflictedFiles: 1,
        truncated: false,
      },
    };

    const { rerender } = render(
      <Harness
        session={makeConflictSession(t0)}
        language="en"
        options={baseOptions}
      />,
    );

    expect(screen.getByText('1 file · 12 behind')).toBeTruthy();

    // Submit conflict fix from details -> marks optimistic resolving for observedAt=t0
    const detailsContainer = screen.getByTestId('details');
    const detailButton = Array.from(
      detailsContainer.querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
    );
    expect(detailButton).toBeTruthy();
    fireEvent.click(detailButton!);
    expect(submit).toHaveBeenCalledTimes(1);

    expect(screen.getByText('Resolving…')).toBeTruthy();
    expect(detailsContainer.querySelectorAll('button')).toHaveLength(0);
    expect(screen.getByTestId('bar').textContent).toContain('Summarize');
    rerender(
      <Harness
        session={makeConflictSession(t0)}
        language="en"
        options={baseOptions}
      />,
    );
    expect(screen.getByText('Resolving…').closest('button')?.disabled).toBe(
      true,
    );

    // A failing check changes the fingerprint without advancing the observation.
    const sameObservedSession = makeConflictSession(t0);
    Object.assign(sameObservedSession.prs![0]!.activity!, {
      checks: 'failing',
      failingChecks: ['lint'],
    });
    rerender(
      <Harness
        session={sameObservedSession}
        language="en"
        options={baseOptions}
      />,
    );
    expect(screen.getByText('Resolving…')).toBeTruthy();

    const nextHead = makeConflictSession(t0);
    Object.assign(nextHead.prs![0]!.activity!, { headSha: 'b'.repeat(40) });
    rerender(
      <Harness session={nextHead} language="en" options={baseOptions} />,
    );
    expect(screen.queryByText('Resolving…')).toBeNull();
    const retried = Array.from(
      detailsContainer.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.includes('Resolve conflicts & push'));
    expect(retried).toBeTruthy();
    fireEvent.click(retried!);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Resolving…')).toBeTruthy();

    // Once observedAt advances to t1, optimistic resolving clears automatically
    const refreshedSession = makeConflictSession(t1);
    Object.assign(refreshedSession.prs![0]!.activity!, {
      headSha: 'b'.repeat(40),
      checks: 'failing',
      failingChecks: ['lint'],
    });
    rerender(
      <Harness
        session={refreshedSession}
        language="en"
        options={baseOptions}
      />,
    );
    expect(screen.queryByText('Resolving…')).toBeNull();
    expect(screen.getByText('Fix all').closest('button')?.disabled).toBe(false);
  });

  it('displays shallow indicator in the bar when preflight reports shallow_unrelated_histories', async () => {
    const fill = vi.fn(() => true);
    render(
      <Harness
        session={makeConflictSession()}
        language="zh-CN"
        options={{
          watch: null,
          fill,
          submit: vi.fn(() => true),
          clear: vi.fn(),
          conflictPreflight: {
            status: 'unavailable',
            reason: 'shallow_unrelated_histories',
            headSha: '91c4e2b156ed',
            isShallow: true,
            partialCloneFilter: 'blob:none',
          },
        }}
      />,
    );

    expect(screen.getByText('浅克隆')).toBeTruthy();
    const barFixButton = screen
      .getByTestId('bar')
      .querySelector(
        'button[data-web-shell-pr-suggestion-action="conflict"]',
      ) as HTMLButtonElement | null;
    expect(barFixButton).not.toBeNull();
    fireEvent.click(barFixButton!);
    const prompt = String(fill.mock.calls[0]?.[0]);
    expect(prompt).toContain('git fetch --no-filter --deepen=1000');
    expect(prompt).toContain(
      '严禁使用 `git merge --allow-unrelated-histories`',
    );
    expect(prompt).not.toContain('git merge --allow-unrelated-histories 并');
  });

  it('aborts delayed dispatch if active session switches while precompress is in flight', async () => {
    let resolveCompact!: () => void;
    const compactSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCompact = resolve;
        }),
    );
    const submit = vi.fn(() => true);
    const options: PrSuggestionOptions = {
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
      precompress: {
        sessionId: 'sess-conflict-int',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 329_118,
        modelSwitchedSinceLastTurn: true,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
      },
    };

    const { rerender } = render(
      <Harness
        session={makeConflictSession()}
        language="en"
        options={options}
      />,
    );

    const detailButton = Array.from(
      screen.getByTestId('details').querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
    );
    expect(detailButton).toBeTruthy();
    fireEvent.click(detailButton!);
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });

    const otherSession = {
      ...makeConflictSession(),
      sessionId: 'sess-other',
    } as DaemonSessionSummary;
    rerender(
      <Harness session={otherSession} language="en" options={options} />,
    );

    await act(async () => {
      resolveCompact();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it('re-anchors optimistic resolving to the latest observedAt when precompress outlives a PR refresh', async () => {
    let resolveCompact!: () => void;
    const compactSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCompact = resolve;
        }),
    );
    const submit = vi.fn((_prompt: string, commit?: () => void) => {
      commit?.();
      return true;
    });
    const t0 = new Date(Date.now() - 5_000).toISOString();
    const t1 = new Date().toISOString();
    const options: PrSuggestionOptions = {
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
      sessionTarget: {
        sessionId: 'sess-conflict-int',
        workspaceCwd: '/repo/qwen-code',
      },
      conflictPreflight: {
        status: 'conflicting',
        headSha: '91c4e2b156ed',
        behindCount: 1,
        conflictedFiles: ['a.ts'],
        totalConflictedFiles: 1,
        truncated: false,
      },
      precompress: {
        sessionId: 'sess-conflict-int',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 329_118,
        modelSwitchedSinceLastTurn: true,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
      },
    };
    const { rerender } = render(
      <Harness
        session={makeConflictSession(t0)}
        language="en"
        options={options}
      />,
    );
    const detailButton = Array.from(
      screen.getByTestId('details').querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
    );
    expect(detailButton).toBeTruthy();
    fireEvent.click(detailButton!);
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });

    rerender(
      <Harness
        session={makeConflictSession(t1)}
        language="en"
        options={options}
      />,
    );
    await act(async () => {
      resolveCompact();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(submit).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('Resolving…')).toBeTruthy();
  });

  it('scopes precompress in-flight state per session and aborts the old session run on switch', async () => {
    let resolveFirst!: () => void;
    let firstSignal: AbortSignal | undefined;
    const compactSession = vi.fn(
      (ctx: { sessionId: string; signal: AbortSignal }) => {
        if (ctx.sessionId === 'sess-a') {
          firstSignal = ctx.signal;
          return new Promise<void>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve();
      },
    );
    const submit = vi.fn((_prompt: string, commit?: () => void) => {
      commit?.();
      return true;
    });
    const buildOptions = (sessionId: string): PrSuggestionOptions => ({
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
      sessionTarget: { sessionId, workspaceCwd: '/repo/qwen-code' },
      precompress: {
        sessionId,
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 329_118,
        modelSwitchedSinceLastTurn: true,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
      },
    });
    const sessionA = {
      ...makeConflictSession(),
      sessionId: 'sess-a',
    } as DaemonSessionSummary;
    const sessionB = {
      ...makeConflictSession(),
      sessionId: 'sess-b',
    } as DaemonSessionSummary;
    const { rerender } = render(
      <Harness
        session={sessionA}
        language="en"
        options={buildOptions('sess-a')}
      />,
    );
    const clickDetail = () => {
      const button = Array.from(
        screen.getByTestId('details').querySelectorAll('button'),
      ).find((btn) =>
        btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
      );
      expect(button).toBeTruthy();
      fireEvent.click(button!);
    };
    clickDetail();
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });

    rerender(
      <Harness
        session={sessionB}
        language="en"
        options={buildOptions('sess-b')}
      />,
    );
    await waitFor(() => {
      expect(firstSignal?.aborted).toBe(true);
    });
    clickDetail();
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(2);
      expect(submit).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('dispatches once after precompress when a busy poll hides the bar', async () => {
    let resolveCompact!: () => void;
    const compactSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCompact = resolve;
        }),
    );
    const submit = vi.fn((_prompt: string, commit?: () => void) => {
      commit?.();
      return true;
    });
    const options: PrSuggestionOptions = {
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
      sessionTarget: {
        sessionId: 'sess-conflict-int',
        workspaceCwd: '/repo/qwen-code',
      },
      precompress: {
        sessionId: 'sess-conflict-int',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 329_118,
        modelSwitchedSinceLastTurn: true,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
      },
    };
    const { rerender } = render(
      <Harness
        session={makeConflictSession()}
        language="en"
        options={options}
      />,
    );
    const detailButton = Array.from(
      screen.getByTestId('details').querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
    );
    expect(detailButton).toBeTruthy();
    fireEvent.click(detailButton!);
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });

    rerender(<Harness session={undefined} language="en" options={options} />);
    await act(async () => {
      resolveCompact();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(submit).not.toHaveBeenCalled();

    rerender(
      <Harness
        session={makeConflictSession()}
        language="en"
        options={options}
      />,
    );
    await waitFor(() => {
      expect(submit).toHaveBeenCalledTimes(1);
    });
    expect(compactSession.mock.invocationCallOrder[0]!).toBeLessThan(
      submit.mock.invocationCallOrder[0]!,
    );
    expect(String(submit.mock.calls[0]?.[0])).toContain(
      'Resolve conflicts & push',
    );
  });

  it.each([
    'closed',
    'merged',
    'unbound',
    'rebound',
    'new head',
    'new base',
    'resolved',
    'closed during retry',
  ])('keeps an edited repair for review when the PR is %s', async (change) => {
    const session = makeConflictSession();
    let finish!: () => void;
    const compact = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const fill = vi.fn(() => true);
    const submit = vi.fn(() => false);
    const options: PrSuggestionOptions = {
      watch: null,
      fill,
      submit,
      clear: vi.fn(),
      precompress: {
        sessionId: session.sessionId,
        workspaceCwd: session.workspaceCwd,
        tokenCount: 329_118,
        modelSwitchedSinceLastTurn: true,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession: () => compact,
      },
    };
    const view = (summary: DaemonSessionSummary) => (
      <Harness session={summary} language="en" options={options} />
    );
    const { rerender } = render(view(session));
    const edit = screen
      .getByTestId('details')
      .querySelector('[data-web-shell-followup-edit]')!;
    fireEvent.click(edit);
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'My edited repair' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'userMessage.editSubmit' }),
    );
    const retry = change === 'closed during retry';
    if (retry) {
      await act(async () => finish());
      expect(submit).toHaveBeenCalledTimes(1);
      submit.mockClear();
    }
    const updated = makeConflictSession();
    const pr = updated.prs![0]!;
    if (change === 'unbound') updated.prs = [];
    else if (change === 'rebound')
      pr.url = 'https://github.com/example/repo/pull/21894';
    else if (change === 'new head') pr.activity!.headSha = 'abcdef123456';
    else if (change === 'new base') pr.baseRefName = 'release';
    else if (change === 'resolved') pr.activity!.mergeable = 'mergeable';
    else pr.state = change === 'merged' ? 'merged' : 'closed';

    rerender(view(updated));
    if (!retry) await act(async () => finish());
    expect(submit).not.toHaveBeenCalled();
    expect(fill).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toHaveProperty(
      'value',
      'My edited repair',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Fill input once' }));
    expect(fill).toHaveBeenCalledWith('My edited repair');
    rerender(view(session));
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps conflict actions disabled and shows resolving while pre-compression is in flight', async () => {
    let resolveCompact!: () => void;
    const compactSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCompact = resolve;
        }),
    );
    const fill = vi.fn(() => true);
    const submit = vi.fn((_prompt: string, commit?: () => void) => {
      commit?.();
      return true;
    });
    const options: PrSuggestionOptions = {
      watch: null,
      fill,
      submit,
      clear: vi.fn(),
      sessionTarget: {
        sessionId: 'sess-conflict-int',
        workspaceCwd: '/repo/qwen-code',
      },
      conflictPreflight: {
        status: 'conflicting',
        headSha: '91c4e2b156ed',
        behindCount: 1,
        conflictedFiles: ['a.ts'],
        totalConflictedFiles: 1,
        truncated: false,
      },
      precompress: {
        sessionId: 'sess-conflict-int',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 329_118,
        modelSwitchedSinceLastTurn: true,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
      },
    };

    render(
      <Harness
        session={makeConflictSession()}
        language="en"
        options={options}
      />,
    );
    const detailButton = Array.from(
      screen.getByTestId('details').querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
    );
    expect(detailButton).toBeTruthy();
    fireEvent.click(detailButton!);

    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Resolving…')).toBeTruthy();
    });
    const resolvingButton = screen.getByText('Resolving…').closest('button');
    expect(resolvingButton?.disabled).toBe(true);
    fireEvent.click(resolvingButton!);
    expect(fill).not.toHaveBeenCalled();
    expect(
      screen.getByTestId('details').querySelectorAll('button'),
    ).toHaveLength(0);
    expect(submit).not.toHaveBeenCalled();

    await act(async () => {
      resolveCompact();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(submit).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('Resolving…')).toBeTruthy();
  });

  it('bounds pending dispatch retries when submit keeps returning false', async () => {
    try {
      const observedAt = new Date().toISOString();
      let resolveCompact!: () => void;
      const compactSession = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveCompact = resolve;
          }),
      );
      const submit = vi.fn(() => false);
      const buildOptions = (): PrSuggestionOptions => ({
        watch: null,
        fill: vi.fn(() => true),
        submit,
        clear: vi.fn(),
        sessionTarget: {
          sessionId: 'sess-conflict-int',
          workspaceCwd: '/repo/qwen-code',
        },
        conflictPreflight: {
          status: 'conflicting',
          headSha: '91c4e2b156ed',
          behindCount: 1,
          conflictedFiles: ['a.ts'],
          totalConflictedFiles: 1,
          truncated: false,
        },
        precompress: {
          sessionId: 'sess-conflict-int',
          workspaceCwd: '/repo/qwen-code',
          tokenCount: 329_118,
          modelSwitchedSinceLastTurn: true,
          contextWindow: 1_000_000,
          cooldownStore: new Map(),
          compactSession,
        },
      });
      const { rerender } = render(
        <Harness
          session={makeConflictSession(observedAt)}
          language="en"
          options={buildOptions()}
        />,
      );
      const detailButton = Array.from(
        screen.getByTestId('details').querySelectorAll('button'),
      ).find((btn) =>
        btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
      );
      expect(detailButton).toBeTruthy();
      fireEvent.click(detailButton!);
      await waitFor(() => {
        expect(compactSession).toHaveBeenCalledTimes(1);
      });
      vi.useFakeTimers();

      await act(async () => {
        resolveCompact();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(submit).toHaveBeenCalledTimes(1);

      for (let index = 0; index < 4; index += 1) {
        rerender(
          <Harness
            session={makeConflictSession(observedAt)}
            language="en"
            options={buildOptions()}
          />,
        );
      }
      expect(submit).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(submit).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(submit).toHaveBeenCalledTimes(3);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(submit).toHaveBeenCalledTimes(4);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(submit).toHaveBeenCalledTimes(4);

      for (let index = 0; index < 4; index += 1) {
        rerender(
          <Harness
            session={makeConflictSession(observedAt)}
            language="en"
            options={buildOptions()}
          />,
        );
      }
      expect(submit).toHaveBeenCalledTimes(4);

      rerender(
        <Harness
          session={makeConflictSession(new Date(Date.now()).toISOString())}
          language="en"
          options={buildOptions()}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(submit).toHaveBeenCalledTimes(5);
      expect(screen.getByTestId('bar').querySelector('button')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('parks a queued repair when the composer stays guarded past the retry budget and delivers it on the next observation', async () => {
    try {
      const observedAt = new Date().toISOString();
      let guarded = true;
      let composerBlocked = false;
      let resolveCompact!: () => void;
      const compactSession = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveCompact = resolve;
          }),
      );
      const submit = vi.fn((_prompt: string, commit?: () => void) => {
        if (guarded) return false;
        commit?.();
        return true;
      });
      const parkedFill = vi.fn(() => true);
      const buildOptions = (): PrSuggestionOptions => ({
        watch: null,
        fill: parkedFill,
        submit,
        submitBlocked: composerBlocked,
        clear: vi.fn(),
        sessionTarget: {
          sessionId: 'sess-conflict-int',
          workspaceCwd: '/repo/qwen-code',
        },
        conflictPreflight: {
          status: 'conflicting',
          headSha: '91c4e2b156ed',
          behindCount: 1,
          conflictedFiles: ['a.ts'],
          totalConflictedFiles: 1,
          truncated: false,
        },
        precompress: {
          sessionId: 'sess-conflict-int',
          workspaceCwd: '/repo/qwen-code',
          tokenCount: 329_118,
          modelSwitchedSinceLastTurn: true,
          contextWindow: 1_000_000,
          cooldownStore: new Map(),
          compactSession,
        },
      });
      const { rerender } = render(
        <Harness
          session={makeConflictSession(observedAt)}
          language="en"
          options={buildOptions()}
        />,
      );
      const detailButton = Array.from(
        screen.getByTestId('details').querySelectorAll('button'),
      ).find((btn) =>
        btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
      );
      expect(detailButton).toBeTruthy();
      fireEvent.click(detailButton!);
      await waitFor(() => {
        expect(compactSession).toHaveBeenCalledTimes(1);
      });
      vi.useFakeTimers();

      await act(async () => {
        resolveCompact();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(submit).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(submit).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(submit).toHaveBeenCalledTimes(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(submit).toHaveBeenCalledTimes(4);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(submit).toHaveBeenCalledTimes(4);

      const parkedBarAction = screen
        .getByTestId('bar')
        .querySelector<HTMLButtonElement>(
          'button[data-web-shell-pr-suggestion-action="conflict"]',
        );
      expect(parkedBarAction).not.toBeNull();
      expect(parkedBarAction!.disabled).toBe(true);
      fireEvent.click(parkedBarAction!);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(parkedFill).not.toHaveBeenCalled();
      const parkedDetailAction = Array.from(
        screen
          .getByTestId('details')
          .querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) =>
        btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
      );
      expect(parkedDetailAction).toBeTruthy();
      expect(parkedDetailAction!.disabled).toBe(true);

      composerBlocked = true;
      for (let index = 0; index < 4; index += 1) {
        rerender(
          <Harness
            session={makeConflictSession(observedAt)}
            language="en"
            options={buildOptions()}
          />,
        );
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(submit).toHaveBeenCalledTimes(4);

      composerBlocked = false;
      guarded = false;
      rerender(
        <Harness
          session={makeConflictSession(observedAt)}
          language="en"
          options={buildOptions()}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(submit).toHaveBeenCalledTimes(5);
      expect(screen.getByText('Resolving…')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-arms when a blocked period overlaps a pending retry timer', async () => {
    try {
      const observedAt = new Date().toISOString();
      let composerBlocked = false;
      let resolveCompact!: () => void;
      const compactSession = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveCompact = resolve;
          }),
      );
      const submit = vi.fn((_prompt: string, commit?: () => void) => {
        if (submit.mock.calls.length <= 5) return false;
        commit?.();
        return true;
      });
      const buildOptions = (): PrSuggestionOptions => ({
        watch: null,
        fill: vi.fn(() => true),
        submit,
        submitBlocked: composerBlocked,
        clear: vi.fn(),
        sessionTarget: {
          sessionId: 'sess-conflict-int',
          workspaceCwd: '/repo/qwen-code',
        },
        conflictPreflight: {
          status: 'conflicting',
          headSha: '91c4e2b156ed',
          behindCount: 1,
          conflictedFiles: ['a.ts'],
          totalConflictedFiles: 1,
          truncated: false,
        },
        precompress: {
          sessionId: 'sess-conflict-int',
          workspaceCwd: '/repo/qwen-code',
          tokenCount: 329_118,
          modelSwitchedSinceLastTurn: true,
          contextWindow: 1_000_000,
          cooldownStore: new Map(),
          compactSession,
        },
      });
      const { rerender } = render(
        <Harness
          session={makeConflictSession(observedAt)}
          language="en"
          options={buildOptions()}
        />,
      );
      const detailButton = Array.from(
        screen.getByTestId('details').querySelectorAll('button'),
      ).find((btn) =>
        btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
      );
      expect(detailButton).toBeTruthy();
      fireEvent.click(detailButton!);
      await waitFor(() => {
        expect(compactSession).toHaveBeenCalledTimes(1);
      });
      vi.useFakeTimers();

      await act(async () => {
        resolveCompact();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(submit).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(submit).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(submit).toHaveBeenCalledTimes(3);

      composerBlocked = true;
      rerender(
        <Harness
          session={makeConflictSession(observedAt)}
          language="en"
          options={buildOptions()}
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(submit).toHaveBeenCalledTimes(3);

      composerBlocked = false;
      rerender(
        <Harness
          session={makeConflictSession(observedAt)}
          language="en"
          options={buildOptions()}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(submit).toHaveBeenCalledTimes(4);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(499);
      });
      expect(submit).toHaveBeenCalledTimes(4);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(submit).toHaveBeenCalledTimes(5);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(999);
      });
      expect(submit).toHaveBeenCalledTimes(5);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(submit).toHaveBeenCalledTimes(6);
      expect(screen.getByText('Resolving…')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-queues a details-chip fix submit when pre-compression is aborted instead of dropping it', async () => {
    let compactSignal: AbortSignal | undefined;
    const compactSession = vi.fn((ctx: { signal: AbortSignal }) => {
      compactSignal = ctx.signal;
      return new Promise<void>(() => {});
    });
    const submit = vi.fn(() => true);
    const options: PrSuggestionOptions = {
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
      sessionTarget: {
        sessionId: 'sess-conflict-int',
        workspaceCwd: '/repo/qwen-code',
      },
      conflictPreflight: {
        status: 'conflicting',
        headSha: '91c4e2b156ed',
        behindCount: 1,
        conflictedFiles: ['a.ts'],
        totalConflictedFiles: 1,
        truncated: false,
      },
      precompress: {
        sessionId: 'sess-conflict-int',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 329_118,
        modelSwitchedSinceLastTurn: true,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
      },
    };
    const { rerender } = render(
      <Harness
        session={makeConflictSession()}
        language="en"
        options={options}
      />,
    );
    const detailButton = Array.from(
      screen.getByTestId('details').querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
    );
    expect(detailButton).toBeTruthy();
    fireEvent.click(detailButton!);
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Resolving…')).toBeTruthy();
    });

    const withoutPrecompress: PrSuggestionOptions = { ...options };
    delete withoutPrecompress.precompress;
    rerender(
      <Harness
        session={makeConflictSession()}
        language="en"
        options={withoutPrecompress}
      />,
    );
    await waitFor(() => {
      expect(compactSignal?.aborted).toBe(true);
      expect(submit).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText('Resolving…')).toBeNull();
    expect(String(submit.mock.calls[0]?.[0])).toContain(
      'Resolve conflicts & push',
    );
    expect(
      screen.getByTestId('details').querySelectorAll('button').length,
    ).toBeGreaterThan(0);
    rerender(
      <Harness
        session={makeConflictSession()}
        language="en"
        options={options}
      />,
    );
    await waitFor(() => {
      expect(screen.queryByText('Resolving…')).toBeNull();
      expect(
        screen.getByTestId('details').querySelectorAll('button').length,
      ).toBeGreaterThan(0);
    });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('does not retry a deferred pending dispatch and settles when commit arrives', async () => {
    let deferredCommit: (() => void) | undefined;
    const compactSession = vi.fn(async () => undefined);
    const submit = vi.fn((_prompt: string, commit?: () => void) => {
      deferredCommit = commit;
      return 'deferred' as const;
    });
    render(
      <Harness
        session={makeConflictSession()}
        language="en"
        options={{
          watch: null,
          fill: vi.fn(() => true),
          submit,
          clear: vi.fn(),
          sessionTarget: {
            sessionId: 'sess-conflict-int',
            workspaceCwd: '/repo/qwen-code',
          },
          conflictPreflight: {
            status: 'conflicting',
            headSha: '91c4e2b156ed',
            behindCount: 1,
            conflictedFiles: ['a.ts'],
            totalConflictedFiles: 1,
            truncated: false,
          },
          precompress: {
            sessionId: 'sess-conflict-int',
            workspaceCwd: '/repo/qwen-code',
            tokenCount: 329_118,
            modelSwitchedSinceLastTurn: true,
            contextWindow: 1_000_000,
            cooldownStore: new Map(),
            compactSession,
          },
        }}
      />,
    );
    const detailButton = Array.from(
      screen.getByTestId('details').querySelectorAll('button'),
    ).find((btn) =>
      btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
    );
    expect(detailButton).toBeTruthy();
    fireEvent.click(detailButton!);
    await waitFor(() => {
      expect(submit).toHaveBeenCalledTimes(1);
      expect(deferredCommit).toBeTruthy();
    });

    vi.useFakeTimers();
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    await act(async () => {
      deferredCommit?.();
      await Promise.resolve();
    });
    expect(screen.getByText('Resolving…')).toBeTruthy();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('precompresses non-read-only changes requested fix actions before dispatch', async () => {
    const compactSession = vi.fn(async () => undefined);
    const submit = vi.fn((_prompt: string, commit?: () => void) => {
      commit?.();
      return true;
    });
    const session = makeConflictSession();
    Object.assign(session.prs![0]!.activity!, {
      mergeable: 'clean',
      mergeStateStatus: 'clean',
      checks: 'passing',
      reviewDecision: 'changes_requested',
    });

    render(
      <Harness
        session={session}
        language="en"
        options={{
          watch: null,
          fill: vi.fn(() => true),
          submit,
          clear: vi.fn(),
          precompress: {
            sessionId: 'sess-conflict-int',
            workspaceCwd: '/repo/qwen-code',
            tokenCount: 329_118,
            modelSwitchedSinceLastTurn: true,
            contextWindow: 1_000_000,
            cooldownStore: new Map(),
            compactSession,
          },
        }}
      />,
    );

    const detailButton = Array.from(
      screen.getByTestId('details').querySelectorAll('button'),
    ).find((btn) => btn.textContent?.includes('Apply requests & push'));
    expect(detailButton).toBeTruthy();
    fireEvent.click(detailButton!);

    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
    });
    expect(compactSession.mock.invocationCallOrder[0]!).toBeLessThan(
      submit.mock.invocationCallOrder[0]!,
    );
  });

  it('keeps a parked dispatch across a temporarily-undefined options render', async () => {
    vi.useFakeTimers();
    try {
      const observedAt = new Date().toISOString();
      let resolveCompact!: () => void;
      let acceptSubmit = false;
      const compactSession = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveCompact = resolve;
          }),
      );
      const submit = vi.fn((_prompt: string, commit?: () => void) => {
        if (!acceptSubmit) return false;
        commit?.();
        return true;
      });
      const makeOptions = (): PrSuggestionOptions => ({
        watch: null,
        fill: vi.fn(() => true),
        submit,
        clear: vi.fn(),
        sessionTarget: {
          sessionId: 'sess-conflict-int',
          workspaceCwd: '/repo/qwen-code',
        },
        conflictPreflight: {
          status: 'conflicting',
          headSha: '91c4e2b156ed',
          behindCount: 1,
          conflictedFiles: ['a.ts'],
          totalConflictedFiles: 1,
          truncated: false,
        },
        precompress: {
          sessionId: 'sess-conflict-int',
          workspaceCwd: '/repo/qwen-code',
          tokenCount: 329_118,
          modelSwitchedSinceLastTurn: true,
          contextWindow: 1_000_000,
          cooldownStore: new Map(),
          compactSession,
        },
      });
      const { rerender, unmount } = render(
        <Harness
          session={makeConflictSession(observedAt)}
          language="en"
          options={makeOptions()}
        />,
      );
      const detailButton = Array.from(
        screen.getByTestId('details').querySelectorAll('button'),
      ).find((btn) =>
        btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
      )!;
      fireEvent.click(detailButton);
      await act(async () => {
        await Promise.resolve();
      });
      resolveCompact();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(submit).toHaveBeenCalledTimes(1);

      rerender(
        <Harness
          session={makeConflictSession(observedAt)}
          language="en"
          options={undefined}
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(submit).toHaveBeenCalledTimes(1);

      acceptSubmit = true;
      rerender(
        <Harness
          session={makeConflictSession(observedAt)}
          language="en"
          options={makeOptions()}
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(submit).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers optimistic resolving to admission and ignores retargeted prompts', async () => {
    const tracker = createPrSuggestionFillTracker();
    const scope = {
      sessionId: 'sess-conflict-int',
      workspaceCwd: '/repo/qwen-code',
    };
    let admission: (() => void) | undefined;
    const submit = vi.fn((prompt: string, commit?: () => void) => {
      admission = tracker.prepareSubmit(prompt, scope);
      commit?.();
      return true;
    });
    const options: PrSuggestionOptions = {
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
    };
    const session = makeConflictSession();
    render(
      <Harness
        session={session}
        language="en"
        options={options}
        tracker={tracker}
      />,
    );
    const details = () => screen.getByTestId('details');
    const conflictButton = () =>
      Array.from(details().querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
      );

    fireEvent.click(details().querySelector('[data-web-shell-followup-edit]')!);
    fireEvent.change(screen.getByRole('textbox'), {
      target: {
        value:
          'Resolve conflicts for PR https://github.com/QwenLM/qwen-code/pull/999',
      },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'userMessage.editSubmit' }),
    );
    expect(submit).toHaveBeenCalledTimes(1);
    expect(admission).toBeUndefined();
    expect(screen.queryByText('Resolving…')).toBeNull();
    expect(conflictButton()).toBeTruthy();
    await act(async () => {});

    await act(async () => {
      fireEvent.click(conflictButton()!);
    });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(admission).toBeDefined();
    expect(screen.queryByText('Resolving…')).toBeNull();

    await act(async () => {
      admission!();
    });
    expect(screen.getByText('Resolving…')).toBeTruthy();
  });
});
