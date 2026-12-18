// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import type { WebShellLanguage } from '../../i18n-language';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import { prMessages } from './pr-messages';
import { usePrSuggestions, type PrSuggestionOptions } from './PrSuggestions';
import { useStatusTail } from './StatusTail';

const now = Date.parse('2026-12-15T02:00:00Z');
const observedAt = new Date(now).toISOString();
const owner = { sessionId: 'session-1', workspaceCwd: '/repo' };
const prUrl = 'https://github.com/test/repo/pull/42';

function makePr(activity: Partial<DaemonSessionPrActivity>) {
  return {
    number: 42,
    url: prUrl,
    state: 'open' as const,
    activity: {
      observedAt,
      commentsObservedAt: observedAt,
      headSha: 'a'.repeat(40),
      ...activity,
    },
  };
}

describe('PrSuggestions compact pill bar', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    resetPrAttentionAckForTests();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetPrAttentionAckForTests();
    vi.useRealTimers();
  });

  function createStatusHarness(language: WebShellLanguage = 'en') {
    const fill = vi.fn((_prompt: string) => true);
    const submit = vi.fn((_prompt: string, commit: () => void) => {
      commit();
      return true;
    });
    const clear = vi.fn();
    const prOptions: PrSuggestionOptions = {
      watch: null,
      compact: true,
      fill,
      submit,
      clear,
    };
    const baseOptions = {
      ...owner,
      language,
      prOptions,
      connection: owner,
      primary: true,
      idle: true,
      showTasks: false,
      workspaceSettingsState: { status: { settings: [] } },
      leading: null,
      sessionKey: 'session-1',
      blocked: false,
      empty: true,
      editorRef: { current: { getText: () => '', insertText: vi.fn() } },
      expand: vi.fn(),
      onGit: vi.fn(),
      tasks: [],
    };
    let latestState: {
      hasStatusActions: boolean;
      hasDetails: boolean;
    } = { hasStatusActions: false, hasDetails: false };

    function Probe({
      props,
      showDetails = false,
    }: {
      props: Parameters<typeof useStatusTail>[0];
      showDetails?: boolean;
    }) {
      const { leadingTail, prDetails, hasStatusActions } = useStatusTail(props);
      latestState = { hasStatusActions, hasDetails: !!prDetails };
      return (
        <I18nProvider language={props.language}>
          <div data-testid="tail">{leadingTail}</div>
          {showDetails ? <div data-testid="details">{prDetails}</div> : null}
        </I18nProvider>
      );
    }

    function render(
      overrides: Partial<Parameters<typeof useStatusTail>[0]> = {},
      showDetails = false,
    ) {
      act(() =>
        root.render(
          <Probe
            props={{ ...baseOptions, ...overrides }}
            showDetails={showDetails}
          />,
        ),
      );
    }

    return {
      render,
      fill,
      submit,
      clear,
      prOptions,
      getState: () => latestState,
    };
  }

  it('renders a single PR header with concise multi-signal summary, draft-filling tail pills, and split-pill details', () => {
    const harness = createStatusHarness('en');
    harness.render(
      {
        summary: {
          ...owner,
          prs: [
            makePr({
              checks: 'failing',
              failingChecks: ['unit'],
              failingChecksTotal: 1,
              pendingChecks: ['e2e'],
              pendingChecksTotal: 1,
              mergeable: 'conflicting',
              reviewDecision: 'changes_requested',
              unresolvedReviewThreads: 2,
            }),
          ],
        },
      },
      true,
    );

    const tail = host.querySelector('[data-testid="tail"]')!;
    const header = tail.querySelector('[data-web-shell-pr-suggestions-header]');
    expect(header?.textContent).toContain('PR #42');
    expect(header?.textContent).toContain(
      'conflict · 1 CI failed · running · changes requested · 2 unresolved reviews',
    );

    // Compact mode keeps all 3 actions without truncating the 3rd, and omits edit controls below a reply.
    const tailChips = tail.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    expect(tailChips).toHaveLength(3);
    expect([...tailChips].map((chip) => chip.textContent)).toEqual([
      prMessages.en.labels.all,
      prMessages.en.labels.analyze,
      prMessages.en.labels.deep,
    ]);
    expect(
      tail.querySelectorAll('[data-web-shell-followup-edit]'),
    ).toHaveLength(0);
    for (const chip of tailChips) {
      expect(chip.textContent).not.toContain('PR #42');
    }
    act(() => tailChips[0]!.click());
    expect(harness.fill).toHaveBeenCalledOnce();
    expect(harness.fill.mock.calls[0]![0]).toContain(prUrl);
    expect(harness.submit).not.toHaveBeenCalled();

    // Details surface omits repeated header and dismiss button while keeping split-pill edit actions.
    const details = host.querySelector('[data-testid="details"]')!;
    expect(
      details.querySelector('[data-web-shell-pr-suggestions-header]'),
    ).toBeNull();
    expect(
      details.querySelector('[data-web-shell-pr-suggestions-dismiss]'),
    ).toBeNull();
    const detailChips = details.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    expect(detailChips).toHaveLength(3);
    expect([...detailChips].map((chip) => chip.textContent)).toEqual([
      prMessages.en.labels.all,
      prMessages.en.labels.analyze,
      prMessages.en.labels.deep,
    ]);
    for (const chip of detailChips) {
      const li = chip.closest('li');
      expect(li).not.toBeNull();
      expect(
        li!.querySelectorAll('[data-web-shell-followup-edit]'),
      ).toHaveLength(1);
    }
  });

  it('shows running indicator alongside single failing CI and surfaces new comment summary', () => {
    const harness = createStatusHarness('en');
    // Baseline initial empty activity so a subsequent comment registers as new.
    harness.render({
      summary: {
        ...owner,
        prs: [makePr({})],
      },
    });

    harness.render({
      summary: {
        ...owner,
        prs: [
          makePr({
            checks: 'failing',
            failingChecks: ['lint'],
            pendingChecks: ['build'],
            latestComment: {
              id: 'c-new',
              createdAt: observedAt,
              author: 'reviewer',
            },
          }),
        ],
      },
    });

    const header = host.querySelector('[data-web-shell-pr-suggestions-header]');
    expect(header?.textContent).toContain('1 CI failed · running');
    expect(header?.textContent).toContain('new comment');
  });

  it('dismisses PR suggestions, flips hasStatusActions to false without clearing model follow-ups, and re-shows on key change', () => {
    const harness = createStatusHarness('en');
    const summaryWithCi = {
      ...owner,
      prs: [
        makePr({
          checks: 'failing',
          failingChecks: ['lint'],
          failingChecksTotal: 1,
        }),
      ],
    };
    harness.render({ summary: summaryWithCi });
    expect(harness.getState().hasStatusActions).toBe(true);
    expect(
      host.querySelectorAll('[data-web-shell-followup-chip]'),
    ).toHaveLength(3);

    // Dismiss button is disabled while preparing.
    harness.render({
      summary: summaryWithCi,
      prOptions: { ...harness.prOptions, preparing: true },
      blocked: true,
    });
    const disabledDismiss = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-suggestions-dismiss]',
    )!;
    expect(disabledDismiss.disabled).toBe(true);
    act(() => disabledDismiss.click());
    expect(
      host.querySelectorAll('[data-web-shell-followup-chip]'),
    ).toHaveLength(3);

    // Re-enable and click dismiss.
    harness.render({ summary: summaryWithCi });
    const dismissButton = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-pr-suggestions-dismiss]',
    )!;
    expect(dismissButton.getAttribute('aria-label')).toBe(
      prMessages.en.dismiss,
    );
    act(() => dismissButton.click());

    // Bar disappears, fallback PR status action is NOT shown, hasStatusActions flips false,
    // and clear() is NOT called so model follow-ups can resurface.
    expect(
      host.querySelectorAll('[data-web-shell-followup-chip]'),
    ).toHaveLength(0);
    expect(host.querySelector('[role="group"]')).toBeNull();
    expect(harness.getState().hasStatusActions).toBe(false);
    expect(harness.getState().hasDetails).toBe(false);
    expect(harness.clear).not.toHaveBeenCalled();

    // New failing check changes attention key -> suggestions reappear.
    harness.render({
      summary: {
        ...owner,
        prs: [
          makePr({
            checks: 'failing',
            failingChecks: ['lint', 'unit'],
            failingChecksTotal: 2,
          }),
        ],
      },
    });
    expect(harness.getState().hasStatusActions).toBe(true);
    expect(
      host.querySelector('[data-web-shell-pr-suggestions-header]')?.textContent,
    ).toContain('2 CI failed');
    expect(
      host.querySelectorAll('[data-web-shell-followup-chip]'),
    ).toHaveLength(3);

    // Dismiss again, then advance headSha -> suggestions reappear.
    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestions-dismiss]',
        )!
        .click(),
    );
    expect(harness.getState().hasStatusActions).toBe(false);

    harness.render({
      summary: {
        ...owner,
        prs: [
          makePr({
            headSha: 'b'.repeat(40),
            checks: 'failing',
            failingChecks: ['lint', 'unit'],
            failingChecksTotal: 2,
          }),
        ],
      },
    });
    expect(harness.getState().hasStatusActions).toBe(true);
    expect(
      host.querySelectorAll('[data-web-shell-followup-chip]'),
    ).toHaveLength(3);
  });

  it('keeps non-PR status actions visible when PR suggestions are dismissed', () => {
    const harness = createStatusHarness('en');
    harness.render({
      summary: {
        ...owner,
        prs: [makePr({ mergeable: 'conflicting' })],
      },
      git: {
        v: 2,
        workspaceCwd: '/repo',
        branch: 'topic',
        computedAt: now,
        conflicted: 1,
      },
      worktreeResolvedSessionId: owner.sessionId,
      gitDiffWorkspaceCwd: owner.workspaceCwd,
    });

    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestions-dismiss]',
        )!
        .click(),
    );

    expect(
      host.querySelectorAll('[data-web-shell-followup-chip]'),
    ).toHaveLength(0);
    // Non-PR local git conflict status action remains active, keeping hasStatusActions true.
    expect(harness.getState().hasStatusActions).toBe(true);
    expect(host.textContent).toContain('View local conflicts');
    expect(host.textContent).not.toContain('View merge conflict');
  });

  it('returns undefined from usePrSuggestions directly once dismissed', () => {
    let observedResult: ReturnType<typeof usePrSuggestions>;
    const summaryWithConflict = {
      ...owner,
      prs: [makePr({ mergeable: 'conflicting' })],
    };

    function DirectProbe() {
      observedResult = usePrSuggestions(summaryWithConflict, 'en', {
        watch: null,
        compact: true,
        fill: () => true,
        submit: () => true,
        clear: () => {},
      });
      return <I18nProvider language="en">{observedResult?.tail}</I18nProvider>;
    }

    act(() => root.render(<DirectProbe />));
    expect(observedResult).toBeDefined();

    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-suggestions-dismiss]',
        )!
        .click(),
    );
    expect(observedResult).toBeUndefined();
  });
});
