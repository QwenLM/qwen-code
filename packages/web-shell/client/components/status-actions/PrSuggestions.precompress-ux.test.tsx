// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { WebShellLanguage } from '../../i18n-language';
import { usePrSuggestions, type PrSuggestionOptions } from './PrSuggestions';

afterEach(() => {
  cleanup();
});

function makeConflictSession(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  const observedAt = new Date().toISOString();
  return {
    sessionId: 'sess-ux',
    workspaceCwd: '/repo/qwen-code',
    updatedAt: observedAt,
    prs: [
      {
        number: 23634,
        url: 'https://github.com/QwenLM/qwen-code/pull/23634',
        state: 'open',
        source: 'create',
        headRefName: 'stack/auto-approval/02-03-main',
        baseRefName: 'main',
        activity: {
          observedAt,
          headSha: 'abc123456789',
          mergeable: 'conflicting',
          mergeStateStatus: 'dirty',
          checks: 'passing',
        },
      },
    ],
    ...overrides,
  };
}

function Harness({
  session,
  language = 'zh-CN',
  options,
  visible = true,
  userIntervened = false,
}: {
  session: DaemonSessionSummary | undefined;
  language?: WebShellLanguage;
  options: PrSuggestionOptions | undefined;
  visible?: boolean;
  userIntervened?: boolean;
}) {
  const result = usePrSuggestions(
    session,
    language,
    options,
    visible,
    undefined,
    undefined,
    userIntervened,
  );
  return (
    <div>
      <div data-testid="bar">{result?.bar}</div>
      <div data-testid="details">{result?.details}</div>
      <div data-testid="precompress-strip">{result?.precompressStrip}</div>
      {result?.recovery}
    </div>
  );
}

function findDetailButton(labelSubstring: string): HTMLButtonElement {
  const button = Array.from(
    screen.getByTestId('details').querySelectorAll('button'),
  ).find((btn) => btn.textContent?.includes(labelSubstring));
  if (!button) {
    throw new Error(`Expected detail button matching "${labelSubstring}"`);
  }
  return button;
}

describe('PrSuggestions pre-compression UX (A+B)', () => {
  it('submits immediately without precompressing a warm 1M session at 78.9% (211K headroom)', () => {
    const compactSession = vi.fn(async () => undefined);
    const submit = vi.fn((_prompt: string, commit?: () => void) => {
      commit?.();
      return true;
    });
    render(
      <Harness
        session={makeConflictSession()}
        options={{
          watch: null,
          fill: vi.fn(() => true),
          submit,
          clear: vi.fn(),
          precompress: {
            sessionId: 'sess-ux',
            workspaceCwd: '/repo/qwen-code',
            tokenCount: 789_017,
            contextWindow: 1_000_000,
            modelSwitchedSinceLastTurn: false,
            cooldownStore: new Map(),
            compactSession,
          },
        }}
      />,
    );

    fireEvent.click(findDetailButton('PR #23634: 解决冲突并推送'));

    expect(compactSession).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(
      screen.getByTestId('precompress-strip').querySelector('[role="status"]'),
    ).toBeNull();
  });

  it('never precompresses when clicking PrSuggestionBar fill even at 95% context', () => {
    const compactSession = vi.fn(async () => undefined);
    const fill = vi.fn(() => true);
    render(
      <Harness
        session={makeConflictSession()}
        options={{
          watch: null,
          fill,
          submit: vi.fn(() => true),
          clear: vi.fn(),
          precompress: {
            sessionId: 'sess-ux',
            workspaceCwd: '/repo/qwen-code',
            tokenCount: 950_000,
            contextWindow: 1_000_000,
            modelSwitchedSinceLastTurn: true,
            cooldownStore: new Map(),
            compactSession,
          },
        }}
      />,
    );

    const barButton = screen
      .getByTestId('bar')
      .querySelector(
        'button[data-web-shell-pr-suggestion-action="conflict"]',
      ) as HTMLButtonElement | null;
    expect(barButton).not.toBeNull();
    fireEvent.click(barButton!);

    expect(fill).toHaveBeenCalledTimes(1);
    expect(compactSession).not.toHaveBeenCalled();
    expect(
      screen.getByTestId('precompress-strip').querySelector('[role="status"]'),
    ).toBeNull();
  });

  it('keeps the two-stage status strip visible while /compress hides the PR bar and supports Skip & send now', async () => {
    let resolveCompact!: () => void;
    const compactSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCompact = resolve;
        }),
    );
    const cancelSession = vi.fn(async () => undefined);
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
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
      },
      precompress: {
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 880_000,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
        cancelSession,
      },
    };
    const { rerender } = render(
      <Harness session={makeConflictSession()} options={options} />,
    );

    fireEvent.click(findDetailButton('PR #23634: 解决冲突并推送'));
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });

    // Simulate /compress starting on daemon: session turns busy and StatusTail hides bar/details.
    rerender(
      <Harness
        session={makeConflictSession({ hasActivePrompt: true })}
        options={options}
        visible={false}
      />,
    );
    const strip = screen
      .getByTestId('precompress-strip')
      .querySelector('[data-web-shell-pr-precompress-status]');
    expect(strip).not.toBeNull();
    expect(strip?.textContent).toContain('上下文已占 88%');
    expect(strip?.textContent).toContain('PR #23634: 解决冲突并推送');

    // User clicks "Skip & send now"
    const skipBtn = screen
      .getByTestId('precompress-strip')
      .querySelector(
        'button[data-web-shell-pr-precompress-skip]',
      ) as HTMLButtonElement;
    expect(skipBtn).not.toBeNull();
    fireEvent.click(skipBtn);

    expect(cancelSession).toHaveBeenCalledWith('sess-ux');
    await waitFor(() => {
      expect(screen.getByTestId('precompress-strip').textContent).toContain(
        '正在跳过压缩并发送',
      );
    });
    expect(submit).not.toHaveBeenCalled();

    // Daemon finishes cancelling /compress -> session returns to idle -> conflict prompt dispatches.
    rerender(
      <Harness
        session={makeConflictSession({ hasActivePrompt: false })}
        options={options}
        visible
      />,
    );
    await waitFor(() => {
      expect(submit).toHaveBeenCalledTimes(1);
    });
    expect(
      screen.getByTestId('precompress-strip').querySelector('[role="status"]'),
    ).toBeNull();
    // Clean up unresolved promise
    resolveCompact();
  });

  it('cancels both /compress and the queued conflict fix when clicking Cancel on the strip', async () => {
    const compactSession = vi.fn(() => new Promise<void>(() => {}));
    const cancelSession = vi.fn(async () => undefined);
    const submit = vi.fn(() => true);
    const options: PrSuggestionOptions = {
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
      sessionTarget: {
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
      },
      precompress: {
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 330_000,
        contextWindow: 1_000_000,
        modelSwitchedSinceLastTurn: true,
        cooldownStore: new Map(),
        compactSession,
        cancelSession,
      },
    };
    const { rerender } = render(
      <Harness
        session={makeConflictSession()}
        language="en"
        options={options}
      />,
    );

    fireEvent.click(findDetailButton('PR #23634: Resolve conflicts & push'));
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('precompress-strip').textContent).toContain(
      'Model switched (33% context)',
    );

    const cancelBtn = screen
      .getByTestId('precompress-strip')
      .querySelector(
        'button[data-web-shell-pr-precompress-cancel]',
      ) as HTMLButtonElement;
    fireEvent.click(cancelBtn);

    expect(cancelSession).toHaveBeenCalledWith('sess-ux');
    await waitFor(() => {
      expect(
        screen
          .getByTestId('precompress-strip')
          .querySelector('[role="status"]'),
      ).toBeNull();
    });

    rerender(
      <Harness
        session={makeConflictSession({ hasActivePrompt: false })}
        language="en"
        options={options}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it('does not ghost-dispatch when daemon /compress resolves with stopReason cancelled', async () => {
    let resolveCompact!: (value: { stopReason: string }) => void;
    const compactSession = vi.fn(
      () =>
        new Promise<{ stopReason: string }>((resolve) => {
          resolveCompact = resolve;
        }),
    );
    const submit = vi.fn(() => true);
    const cooldownStore = new Map<string, number>();
    const options: PrSuggestionOptions = {
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
      sessionTarget: {
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
      },
      precompress: {
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 900_000,
        contextWindow: 1_000_000,
        cooldownStore,
        compactSession,
      },
    };
    const { rerender } = render(
      <Harness session={makeConflictSession()} options={options} />,
    );

    fireEvent.click(findDetailButton('PR #23634: 解决冲突并推送'));
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });

    rerender(
      <Harness
        session={makeConflictSession({ hasActivePrompt: true })}
        options={options}
        visible={false}
      />,
    );

    await act(async () => {
      resolveCompact({ stopReason: 'cancelled' });
      await Promise.resolve();
      await Promise.resolve();
    });

    rerender(
      <Harness
        session={makeConflictSession({ hasActivePrompt: false })}
        options={options}
        visible
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(submit).not.toHaveBeenCalled();
    expect(cooldownStore.size).toBe(0);
    expect(
      screen.getByTestId('precompress-strip').querySelector('[role="status"]'),
    ).toBeNull();
  });

  it('aborts precompress and discards pending dispatch on user takeover (queued prompt)', async () => {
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
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
      },
      precompress: {
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 900_000,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
      },
    };
    const { rerender } = render(
      <Harness session={makeConflictSession()} options={options} />,
    );

    fireEvent.click(findDetailButton('PR #23634: 解决冲突并推送'));
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });

    // User queues their own prompt (App.tsx drops prOptions and flips userIntervened=true)
    rerender(
      <Harness
        session={makeConflictSession({ hasActivePrompt: true })}
        options={undefined}
        visible={false}
        userIntervened
      />,
    );
    await waitFor(() => {
      expect(compactSignal?.aborted).toBe(true);
    });

    // Later session returns to idle and queue empties -> old PR fix must never ghost-dispatch
    rerender(
      <Harness
        session={makeConflictSession({ hasActivePrompt: false })}
        options={options}
        visible
        userIntervened={false}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(submit).not.toHaveBeenCalled();
    expect(
      screen.getByTestId('precompress-strip').querySelector('[role="status"]'),
    ).toBeNull();
  });

  it('allows cancelling a parked dispatch while waiting for the session to become idle', async () => {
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
      sessionTarget: {
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
      },
      precompress: {
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 900_000,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
      },
    };
    const { rerender } = render(
      <Harness session={makeConflictSession()} options={options} />,
    );

    fireEvent.click(findDetailButton('PR #23634: 解决冲突并推送'));
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });

    rerender(
      <Harness
        session={makeConflictSession({ hasActivePrompt: true })}
        options={options}
        visible={false}
      />,
    );
    await act(async () => {
      resolveCompact();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Now in dispatching phase while waiting for session idle: Cancel button stays available
    await waitFor(() => {
      expect(screen.getByTestId('precompress-strip').textContent).toContain(
        '压缩完成，正在自动发送',
      );
    });
    expect(
      screen
        .getByTestId('precompress-strip')
        .querySelector('button[data-web-shell-pr-precompress-skip]'),
    ).toBeNull();

    const cancelBtn = screen
      .getByTestId('precompress-strip')
      .querySelector(
        'button[data-web-shell-pr-precompress-cancel]',
      ) as HTMLButtonElement;
    fireEvent.click(cancelBtn);

    rerender(
      <Harness
        session={makeConflictSession({ hasActivePrompt: false })}
        options={options}
        visible
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(submit).not.toHaveBeenCalled();
    expect(
      screen.getByTestId('precompress-strip').querySelector('[role="status"]'),
    ).toBeNull();
  });

  it('uses neutral fallback sending copy instead of claiming compression succeeded when precompress fails open', async () => {
    let rejectCompact!: (err: Error) => void;
    const compactSession = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCompact = reject;
        }),
    );
    const submit = vi.fn(() => true);
    const options: PrSuggestionOptions = {
      watch: null,
      fill: vi.fn(() => true),
      submit,
      clear: vi.fn(),
      sessionTarget: {
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
      },
      precompress: {
        sessionId: 'sess-ux',
        workspaceCwd: '/repo/qwen-code',
        tokenCount: 900_000,
        contextWindow: 1_000_000,
        cooldownStore: new Map(),
        compactSession,
      },
    };
    const { rerender } = render(
      <Harness session={makeConflictSession()} options={options} />,
    );

    fireEvent.click(findDetailButton('PR #23634: 解决冲突并推送'));
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });

    rerender(
      <Harness
        session={makeConflictSession({ hasActivePrompt: true })}
        options={options}
        visible={false}
      />,
    );
    await act(async () => {
      rejectCompact(new Error('network error'));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      const text = screen.getByTestId('precompress-strip').textContent ?? '';
      expect(text).toContain('正在发送：PR #23634: 解决冲突并推送');
      expect(text).not.toContain('压缩完成');
    });
  });
});
