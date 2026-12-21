// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import type { AutofixPrContextValue } from '../autofixPr/AutofixPrContext';
import { SESSION_PR_ACTIONS_FEATURE } from '../sidebar/session-pr-actions';
import { SESSION_PR_REFRESH_FEATURE } from '../sidebar/session-pr-refresh';
import { prMessages } from './pr-messages';
import { resetPrSuggestionDismissForTests } from './pr-suggestion-dismiss';
import {
  createPrSuggestionFillTracker,
  type PrSuggestionFillTracker,
} from './pr-suggestion-fill';
import { PrSuggestionBar, type PrSuggestionBarAction } from './PrSuggestionBar';
import { useStatusTail, type StatusTailPrHost } from './StatusTail';

afterEach(() => {
  vi.useRealTimers();
  resetPrAttentionAckForTests();
  resetPrSuggestionDismissForTests();
});

const text = prMessages.en;
const HEAD_SHA = 'a'.repeat(40);
const NOW_ISO = '2026-12-21T10:00:00Z';
const TRUSTED_WS: readonly DaemonWorkspaceCapability[] = [
  { id: 'ws-1', cwd: '/repo', primary: true, trusted: true },
];

const makeAction = (
  kind: PrSuggestionBarAction['kind'],
): PrSuggestionBarAction => ({
  kind,
  label: text.labels[kind],
  shortLabel: text.shortLabels[kind],
  prompt: `PROMPT:${kind}`,
});

const makePr = (
  over?: Partial<DaemonSessionPrInfo>,
  actOver?: Partial<NonNullable<DaemonSessionPrInfo['activity']>>,
): DaemonSessionPrInfo => ({
  number: 42,
  url: 'https://github.com/owner/repo/pull/42',
  state: 'open',
  ...over,
  activity: {
    headSha: HEAD_SHA,
    observedAt: NOW_ISO,
    commentsObservedAt: NOW_ISO,
    mergeable: 'conflicting',
    ...actOver,
  },
});

const makeSummary = (pr: DaemonSessionPrInfo): DaemonSessionSummary => ({
  sessionId: 's1',
  workspaceCwd: '/repo',
  displayName: 'Test Session',
  updatedAt: pr.activity?.observedAt ?? NOW_ISO,
  clientCount: 1,
  hasActivePrompt: false,
  prs: [pr],
});

function mountStage() {
  const host = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(host, portalRoot);
  const root = createRoot(host);
  return {
    host,
    portalRoot,
    render: (node: ReactNode) => act(() => root.render(node)),
    cleanup: () => {
      act(() => root.unmount());
      host.remove();
      portalRoot.remove();
    },
  };
}

function openDropdown(host: HTMLElement) {
  const trigger = host.querySelector<HTMLButtonElement>(
    '[data-web-shell-pr-suggestion-more]',
  )!;
  expect(trigger).not.toBeNull();
  act(() => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
      }),
    );
    trigger.click();
  });
}

async function selectDropdownItem(item: HTMLElement): Promise<void> {
  await act(async () => {
    for (const type of ['pointerdown', 'pointerup'] as const) {
      item.dispatchEvent(
        new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }),
      );
    }
    item.click();
    await Promise.resolve();
  });
  if (vi.isFakeTimers()) act(() => vi.advanceTimersByTime(0));
}

function TailHarness({
  pr,
  portalRoot,
  editorRef = { current: { getText: () => '', insertText: vi.fn() } },
  prFillTracker,
  prHost,
  watch = null,
  settings = [],
  onFill = () => true,
}: {
  pr: DaemonSessionPrInfo;
  portalRoot: HTMLElement;
  editorRef?: Parameters<typeof useStatusTail>[0]['editorRef'];
  prFillTracker?: PrSuggestionFillTracker;
  prHost?: StatusTailPrHost;
  watch?: AutofixPrContextValue | null;
  settings?: Array<{ key: string; values: { effective?: unknown } }>;
  onFill?: (prompt: string) => boolean;
}) {
  const { prBar } = useStatusTail({
    language: 'en',
    workspaceCwd: '/repo',
    connection: { sessionId: 's1', workspaceCwd: '/repo' },
    summary: makeSummary(pr),
    primary: true,
    idle: true,
    showTasks: false,
    workspaceSettingsState: { status: { settings } },
    leading: null,
    sessionKey: 's1',
    blocked: false,
    empty: true,
    editorRef,
    expand: vi.fn(),
    onGit: vi.fn(),
    prFillTracker,
    prHost,
    prOptions: {
      watch,
      fill: onFill,
      submit: vi.fn(() => true),
      clear: vi.fn(),
    },
  });
  return (
    <I18nProvider language="en">
      <WebShellPortalRootContext.Provider value={portalRoot}>
        {prBar}
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
}

describe('PrSuggestionBar S1-S3 actions lifecycle', () => {
  it('shows inline status feedback when onFill is blocked and clears on success, dismiss, or PR change', () => {
    const stage = mountStage();
    let allowFill = false;
    const onFill = vi.fn(() => allowFill);
    const renderBar = (prNumber = 10, reasonSummary = 'Conflict') =>
      stage.render(
        <PrSuggestionBar
          prNumber={prNumber}
          reasonSummary={reasonSummary}
          stale={false}
          text={text}
          actions={[makeAction('conflict'), makeAction('analyze')]}
          onFill={onFill}
          onDismiss={vi.fn()}
        />,
      );
    try {
      renderBar();
      act(() =>
        stage.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="conflict"]',
          )!
          .click(),
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-fill-blocked]')
          ?.textContent,
      ).toBe(text.bar.fillBlocked);

      allowFill = true;
      act(() =>
        stage.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="analyze"]',
          )!
          .click(),
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-fill-blocked]'),
      ).toBeNull();

      allowFill = false;
      act(() =>
        stage.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="conflict"]',
          )!
          .click(),
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-fill-blocked]'),
      ).not.toBeNull();

      renderBar(11, 'CI failed');
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-fill-blocked]'),
      ).toBeNull();
    } finally {
      stage.cleanup();
    }
  });

  it('replaces filled draft on action switch, marks handled on submit to prevent ghost revival, and decouples non-watch workspaces', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    const fillTracker = createPrSuggestionFillTracker();
    let draft = 'Context: ';
    const editor = {
      getText: () => draft,
      insertText: vi.fn((chunk: string, opts?: { mode?: string }) => {
        draft = opts?.mode === 'replace' ? chunk : draft + chunk;
      }),
      replaceTextRange: vi.fn((from: number, to: number, chunk: string) => {
        draft = draft.slice(0, from) + chunk + draft.slice(to);
      }),
      focus: vi.fn(),
      isShellMode: () => false,
    };
    const nonWatch = {
      loaded: false,
      lists: new Map(),
      watchIndex: new Map(),
      error: null,
      reload: vi.fn(),
      canStartInWorkspace: () => false,
      startInNewSession: vi.fn(),
      startInSession: vi.fn(),
      openWatch: vi.fn(),
    } as unknown as AutofixPrContextValue;

    const pr1 = makePr(
      { number: 51, url: 'https://github.com/owner/repo/pull/51' },
      { mergeable: 'conflicting', checks: 'failing', failingChecks: ['Lint'] },
    );
    try {
      stage.render(
        <TailHarness
          pr={pr1}
          portalRoot={stage.portalRoot}
          editorRef={{ current: editor }}
          prFillTracker={fillTracker}
          watch={nonWatch}
        />,
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).not.toBeNull();
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-watch]'),
      ).toBeNull();

      act(() =>
        stage.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="analyze"]',
          )!
          .click(),
      );
      expect(draft).toContain(`Context: \n${text.labels.analyze}`);

      act(() =>
        stage.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="all"]',
          )!
          .click(),
      );
      expect(editor.replaceTextRange).toHaveBeenCalledOnce();
      expect(draft).toContain(`Context: \n${text.labels.all}`);
      expect(draft).not.toContain(text.labels.analyze);

      const commit = fillTracker.prepareSubmit(draft, {
        sessionId: 's1',
        workspaceCwd: '/repo',
      });
      expect(commit).toBeTypeOf('function');
      act(() => commit!());
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();

      stage.render(
        <TailHarness
          pr={makePr(
            { number: 51, url: 'https://github.com/owner/repo/pull/51' },
            {
              headSha: 'b'.repeat(40),
              mergeable: 'conflicting',
              checks: 'failing',
              failingChecks: ['Lint'],
            },
          )}
          portalRoot={stage.portalRoot}
          editorRef={{ current: editor }}
          prFillTracker={fillTracker}
          watch={nonWatch}
        />,
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).not.toBeNull();
    } finally {
      stage.cleanup();
    }
  });

  it('renders stale-only in-place refresh with re-entrancy guard and error recovery', async () => {
    const stage = mountStage();
    let rejectRefresh!: (err: Error) => void;
    const onRefresh = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectRefresh = rej;
          }),
      )
      .mockResolvedValueOnce(undefined);
    const renderBar = (stale: boolean) =>
      stage.render(
        <PrSuggestionBar
          prNumber={20}
          reasonSummary="CI failed"
          stale={stale}
          inspectOpensPanel
          text={text}
          actions={[makeAction('ci')]}
          onFill={vi.fn(() => true)}
          onInspect={vi.fn()}
          onRefresh={onRefresh}
          onDismiss={vi.fn()}
        />,
      );
    try {
      renderBar(false);
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-refresh]'),
      ).toBeNull();
      expect(
        stage.host
          .querySelector('[data-web-shell-pr-suggestion-summary]')!
          .getAttribute('aria-label'),
      ).toContain(text.bar.openPrPanel);

      renderBar(true);
      const refreshBtn = stage.host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-refresh]',
      )!;
      act(() => {
        refreshBtn.click();
        refreshBtn.click();
      });
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(refreshBtn.disabled).toBe(true);
      expect(refreshBtn.getAttribute('aria-busy')).toBe('true');

      await act(async () => {
        rejectRefresh(new Error('rate limited'));
        await Promise.resolve();
      });
      expect(refreshBtn.disabled).toBe(false);
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-refresh-error]')
          ?.textContent,
      ).toContain('rate limited');

      await act(async () => {
        refreshBtn.click();
        await Promise.resolve();
      });
      expect(
        stage.host.querySelector(
          '[data-web-shell-pr-suggestion-refresh-error]',
        ),
      ).toBeNull();
    } finally {
      stage.cleanup();
    }
  });

  it('wires split multi-issue menu (without duplicate primary), template resolution on individual fixes, and cross-host rerun CI through StatusTail prHost', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    const workspaceJsonRequest = vi.fn(async () => ({
      headSha: HEAD_SHA,
      rerunRunIds: ['101', '102'],
      skippedRunIds: [],
      failedRuns: [],
    }));
    const prHost: StatusTailPrHost = {
      workspaces: TRUSTED_WS,
      workspaceCapabilities: { workspaceCwd: '/repo', workspaces: TRUSTED_WS },
      features: [
        SESSION_PR_REFRESH_FEATURE,
        SESSION_PR_ACTIONS_FEATURE,
        WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
      ],
      client: {
        workspaceByCwd: () =>
          ({}) as ReturnType<DaemonClient['workspaceByCwd']>,
        workspaceJsonRequest:
          workspaceJsonRequest as unknown as DaemonClient['workspaceJsonRequest'],
      },
      refreshWorkspace: vi.fn(),
    };
    const filled: string[] = [];
    try {
      stage.render(
        <TailHarness
          pr={makePr(
            {
              number: 77,
              url: 'https://git.corp.example:8443/team/app/pull/77',
            },
            {
              mergeable: 'conflicting',
              checks: 'failing',
              failingChecks: ['Unit'],
            },
          )}
          portalRoot={stage.portalRoot}
          prHost={prHost}
          settings={[
            {
              key: 'serve.sessionPrWatch.actions',
              values: {
                effective: {
                  'fix:ci_failure': 'Custom CI fix for %repo% #%pr%',
                },
              },
            },
          ]}
          onFill={(p) => {
            filled.push(p);
            return true;
          }}
        />,
      );
      openDropdown(stage.host);
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-menu-action="all"]',
        ),
      ).toBeNull();
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-menu-action="conflict"]',
        ),
      ).not.toBeNull();
      expect(
        stage.portalRoot.querySelector(
          '[data-web-shell-pr-suggestion-menu-action="deep"]',
        ),
      ).not.toBeNull();

      await act(async () => {
        stage.portalRoot
          .querySelector<HTMLElement>(
            '[data-web-shell-pr-suggestion-menu-rerun-ci]',
          )!
          .click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(workspaceJsonRequest).toHaveBeenCalledWith(
        '%2Frepo',
        '/github/prs/77/rerun-failed-checks?repo=git.corp.example%3A8443%2Fteam%2Fapp',
        'POST /workspaces/:workspace/github/prs/:number/rerun-failed-checks',
        expect.objectContaining({
          method: 'POST',
          body: { expectedHeadSha: HEAD_SHA },
        }),
      );
      expect(
        stage.host.querySelector(
          '[data-web-shell-pr-suggestion-direct-feedback="success"]',
        )?.textContent,
      ).toContain('2');

      openDropdown(stage.host);
      await selectDropdownItem(
        stage.portalRoot.querySelector<HTMLElement>(
          '[data-web-shell-pr-suggestion-menu-action="ci"]',
        )!,
      );
      expect(filled.at(-1)).toBe('Custom CI fix for team/app #77');
    } finally {
      stage.cleanup();
    }
  });

  it('runs direct updateBranch for behind PRs with approval confirmation Dialog and Agent fallback', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW_ISO));
    const stage = mountStage();
    const updateSessionPrBranch = vi.fn(async () => ({
      updated: true,
      headSha: 'c'.repeat(40),
    }));
    const prHost: StatusTailPrHost = {
      workspaces: TRUSTED_WS,
      workspaceCapabilities: { workspaceCwd: '/repo', workspaces: TRUSTED_WS },
      features: [SESSION_PR_ACTIONS_FEATURE],
      client: {
        workspaceByCwd: () =>
          ({ updateSessionPrBranch }) as unknown as ReturnType<
            DaemonClient['workspaceByCwd']
          >,
      },
      refreshWorkspace: vi.fn(),
    };
    const filled: string[] = [];
    try {
      stage.render(
        <TailHarness
          pr={makePr(
            { number: 90, url: 'https://github.com/owner/repo/pull/90' },
            {
              mergeable: 'mergeable',
              mergeStateStatus: 'behind',
              checks: 'passing',
              reviewDecision: 'approved',
            },
          )}
          portalRoot={stage.portalRoot}
          prHost={prHost}
          onFill={(p) => {
            filled.push(p);
            return true;
          }}
        />,
      );
      const primaryBtn = stage.host.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="behind"][data-direct-action="update-branch"]',
      )!;
      act(() => primaryBtn.click());
      expect(updateSessionPrBranch).not.toHaveBeenCalled();

      const confirmDialog = stage.portalRoot.querySelector(
        '[data-web-shell-pr-suggestion-update-branch-confirm="90"]',
      )!;
      expect(confirmDialog).not.toBeNull();
      await act(async () => {
        confirmDialog
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-update-branch-confirm-submit]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(updateSessionPrBranch).toHaveBeenCalledOnce();
      expect(
        stage.host.querySelector(
          '[data-web-shell-pr-suggestion-direct-feedback="success"]',
        )?.textContent,
      ).toBe(text.bar.updateBranchSucceeded);

      openDropdown(stage.host);
      await selectDropdownItem(
        stage.portalRoot.querySelector<HTMLElement>(
          '[data-web-shell-pr-suggestion-menu-action="behind"]',
        )!,
      );
      expect(filled.at(-1)).toContain(text.behind);
    } finally {
      stage.cleanup();
    }
  });
});
