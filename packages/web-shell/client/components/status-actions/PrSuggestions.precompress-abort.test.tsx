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
}: {
  session: DaemonSessionSummary | undefined;
  language: WebShellLanguage;
  options: PrSuggestionOptions | undefined;
}) {
  const result = usePrSuggestions(
    session,
    language,
    options,
    true,
    undefined,
    undefined,
  );
  return (
    <div>
      <div data-testid="bar">{result?.bar}</div>
      <div data-testid="details">{result?.details}</div>
      {result?.recovery}
    </div>
  );
}

describe('PrSuggestions pre-compression abort handling', () => {
  it('does not re-queue a details-chip fix when pre-compression is aborted by unmount', async () => {
    let compactSignal: AbortSignal | undefined;
    const compactSession = vi.fn((ctx: { signal: AbortSignal }) => {
      compactSignal = ctx.signal;
      return new Promise<void>(() => {});
    });
    const submit = vi.fn(() => true);
    const view = render(
      <Harness
        session={makeConflictSession()}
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
    ).find((btn) =>
      btn.textContent?.includes('PR #21894: Resolve conflicts & push'),
    );
    expect(detailButton).toBeTruthy();
    fireEvent.click(detailButton!);
    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledTimes(1);
    });
    view.unmount();
    await waitFor(() => {
      expect(compactSignal?.aborted).toBe(true);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it('does not re-queue a details-chip fix when pre-compression aborts for an invalidated session', async () => {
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
    rerender(
      <Harness
        session={{ ...makeConflictSession(), isArchived: true }}
        language="en"
        options={options}
      />,
    );
    await waitFor(() => {
      expect(compactSignal?.aborted).toBe(true);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(submit).not.toHaveBeenCalled();
    expect(
      screen.queryByText('PR #21894 changed. Review your unsent prompt.'),
    ).toBeNull();
  });
});
