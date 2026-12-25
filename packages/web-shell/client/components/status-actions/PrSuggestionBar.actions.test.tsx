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
import {
  makeEventInboxId,
  readInboxAckMap,
  writeInboxAckMap,
} from '../event-inbox/event-inbox-model';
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
  writeInboxAckMap({});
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
  idle = true,
  portalRoot,
  editorRef = { current: { getText: () => '', insertText: vi.fn() } },
  prFillTracker,
  prHost,
  watch = null,
  settings = [],
  onFill = () => true,
  fillRecord,
}: {
  pr: DaemonSessionPrInfo;
  idle?: boolean;
  portalRoot: HTMLElement;
  editorRef?: Parameters<typeof useStatusTail>[0]['editorRef'];
  prFillTracker?: PrSuggestionFillTracker;
  prHost?: StatusTailPrHost;
  watch?: AutofixPrContextValue | null;
  settings?: Array<{ key: string; values: { effective?: unknown } }>;
  onFill?: (prompt: string) => boolean;
  fillRecord?: (record: {
    owner: string;
    key: string;
    kind: 'ci' | 'conflict' | 'changes' | 'review' | 'verify' | 'analyze';
    prompt: string;
    workspaceCwd: string;
    sessionId: string;
    prUrl?: string;
  }) => boolean;
}) {
  const { prBar } = useStatusTail({
    language: 'en',
    workspaceCwd: '/repo',
    connection: { sessionId: 's1', workspaceCwd: '/repo' },
    summary: { ...makeSummary(pr), hasActivePrompt: !idle },
    primary: true,
    idle,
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
      fillRecord,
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

  it('syncs Event Inbox ack when CI failure is handled via fix submit, rerun CI, PR Watch, or dismiss (and not on analyze)', async () => {
    const ciPr = makePr(
      { number: 123, url: 'https://github.com/owner/repo/pull/123' },
      {
        mergeable: 'mergeable',
        mergeStateStatus: 'clean',
        checks: 'failing',
        failingChecksTotal: 2,
      },
    );
    const inboxId = makeEventInboxId('/repo\0s1', 'pr_attention');
    const expectedFp = `pr:github.com/owner/repo#123:failingCi:2:${HEAD_SHA}`;

    // 1. Submitting a filled "analyze" prompt must NOT ack Event Inbox; submitting "ci" DOES.
    const tracker = createPrSuggestionFillTracker();
    const editor = {
      getText: () => '',
      insertText: vi.fn(),
      isShellMode: () => false,
      focus: vi.fn(),
    } as unknown as Parameters<PrSuggestionFillTracker['fill']>[0];
    let captured: Parameters<PrSuggestionFillTracker['fill']>[1] | undefined;
    const stage1 = mountStage();
    try {
      const onFillRecord = (
        record: Parameters<PrSuggestionFillTracker['fill']>[1],
      ) => {
        captured = record;
        return tracker.fill(editor, record);
      };
      stage1.render(
        <TailHarness
          pr={ciPr}
          portalRoot={stage1.portalRoot}
          prFillTracker={tracker}
          editorRef={{ current: editor }}
          fillRecord={onFillRecord}
        />,
      );
      act(() => {
        stage1.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-action="ci"]',
          )
          ?.click();
      });
      if (!captured) {
        openDropdown(stage1.host);
        await selectDropdownItem(
          stage1.portalRoot.querySelector<HTMLElement>(
            '[data-web-shell-pr-suggestion-menu-action="ci"]',
          )!,
        );
      }
      const ciRecord = captured!;
      expect(ciRecord.kind).toBe('ci');

      const recAnalyze = {
        ...ciRecord,
        kind: 'analyze' as const,
        prompt: 'Analyze CI',
      };
      act(() => {
        tracker.fill(editor, recAnalyze);
        tracker.prepareSubmit('Analyze CI', {
          workspaceCwd: '/repo',
          sessionId: 's1',
        })?.();
      });
      expect(readInboxAckMap()[inboxId]).toBeUndefined();

      // Buffered fill for a different session must not ack the active session.
      act(() => {
        tracker.fill(editor, {
          ...ciRecord,
          owner: JSON.stringify(['/repo', 'other-session', ciPr.url]),
          sessionId: 'other-session',
        });
        tracker.prepareSubmit(ciRecord.prompt, {
          workspaceCwd: '/repo',
          sessionId: 'other-session',
        })?.();
      });
      expect(readInboxAckMap()[inboxId]).toBeUndefined();

      act(() => {
        tracker.fill(editor, ciRecord);
        tracker.prepareSubmit(ciRecord.prompt, {
          workspaceCwd: '/repo',
          sessionId: 's1',
        })?.();
      });
      expect(readInboxAckMap()[inboxId]?.fingerprint).toBe(expectedFp);
    } finally {
      stage1.cleanup();
    }

    // 2. Dismissing the CI suggestion bar syncs Event Inbox ack.
    writeInboxAckMap({});
    const stage2 = mountStage();
    try {
      stage2.render(<TailHarness pr={ciPr} portalRoot={stage2.portalRoot} />);
      act(() => {
        stage2.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-dismiss]',
          )!
          .click();
      });
      expect(readInboxAckMap()[inboxId]?.fingerprint).toBe(expectedFp);
    } finally {
      stage2.cleanup();
    }

    // 3. Rerunning failed CI directly syncs Event Inbox ack.
    writeInboxAckMap({});
    resetPrSuggestionDismissForTests();
    const workspaceJsonRequest = vi.fn(async () => ({
      headSha: HEAD_SHA,
      rerunRunIds: ['901'],
      skippedRunIds: [],
      failedRuns: [],
    }));
    const prHost: StatusTailPrHost = {
      workspaces: TRUSTED_WS,
      workspaceCapabilities: { workspaceCwd: '/repo', workspaces: TRUSTED_WS },
      features: [
        SESSION_PR_ACTIONS_FEATURE,
        SESSION_PR_REFRESH_FEATURE,
        WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
      ],
      client: {
        workspaceJsonRequest,
        workspaceByCwd: () =>
          ({
            refreshSessionPr: vi.fn(async () => ({ pr: ciPr })),
          }) as unknown as ReturnType<DaemonClient['workspaceByCwd']>,
      },
      refreshWorkspace: vi.fn(),
    };
    const stage3 = mountStage();
    try {
      stage3.render(
        <TailHarness
          pr={ciPr}
          portalRoot={stage3.portalRoot}
          prHost={prHost}
        />,
      );
      openDropdown(stage3.host);
      await act(async () => {
        stage3.portalRoot
          .querySelector<HTMLElement>(
            '[data-web-shell-pr-suggestion-menu-rerun-ci]',
          )!
          .click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(workspaceJsonRequest).toHaveBeenCalledOnce();
      expect(readInboxAckMap()[inboxId]?.fingerprint).toBe(expectedFp);
    } finally {
      stage3.cleanup();
    }

    // 4. Starting PR Watch from the suggestion bar syncs Event Inbox ack.
    writeInboxAckMap({});
    resetPrSuggestionDismissForTests();
    const startInSession = vi.fn(async () => undefined);
    const watch = {
      loaded: true,
      lists: new Map([
        ['', { available: true as const, root: '/repo', watches: [] }],
      ]),
      watchIndex: new Map(),
      error: null,
      reload: vi.fn(),
      canStartInWorkspace: () => true,
      startInSession,
      startInNewSession: vi.fn(async () => undefined),
      openWatch: vi.fn(),
      openPrLinks: vi.fn(),
      markLocallyStarted: vi.fn(),
    } as unknown as AutofixPrContextValue;
    const stage4 = mountStage();
    try {
      stage4.render(
        <TailHarness pr={ciPr} portalRoot={stage4.portalRoot} watch={watch} />,
      );
      await act(async () => {
        stage4.host
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-watch]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(startInSession).toHaveBeenCalledOnce();
      expect(readInboxAckMap()[inboxId]?.fingerprint).toBe(expectedFp);
    } finally {
      stage4.cleanup();
    }
  });

  it.each(['unchanged', 'new head', 'new conflict', 'stale draft'] as const)(
    'checks the current event when a Fix CI draft is admitted (%s)',
    async (change) => {
      const ciPrA = makePr(
        { number: 123, url: 'https://github.com/owner/repo/pull/123' },
        {
          headSha: HEAD_SHA,
          mergeable: 'mergeable',
          mergeStateStatus: 'clean',
          checks: 'failing',
          failingChecksTotal: 2,
        },
      );
      const conflict = makePr(
        { number: 123, url: 'https://github.com/owner/repo/pull/123' },
        {
          headSha: change === 'stale draft' ? 'b'.repeat(40) : HEAD_SHA,
          checks: 'passing',
          failingChecksTotal: 0,
          mergeable: 'conflicting',
          mergeStateStatus: 'dirty',
        },
      );
      const inboxId = makeEventInboxId('/repo\0s1', 'pr_attention');
      const tracker = createPrSuggestionFillTracker();
      const editor = {
        getText: () => '',
        insertText: vi.fn(),
        isShellMode: () => false,
        focus: vi.fn(),
      } as unknown as Parameters<PrSuggestionFillTracker['fill']>[0];
      const pending = {
        id: 'case-123',
        workspaceId: 'ws-1',
        correlationKey: JSON.stringify([
          'ws-1',
          'pr',
          'github.com/owner/repo',
          123,
        ]),
        revision: 1,
        state: 'pending',
      };
      const decideInboxCase = vi
        .fn()
        .mockResolvedValue({ ...pending, state: 'cancelled' });
      const prHost: StatusTailPrHost = {
        workspaces: TRUSTED_WS,
        client: {
          workspaceByCwd: vi.fn(),
          listInboxCases: vi.fn().mockResolvedValue({ items: [pending] }),
          decideInboxCase,
        },
        refreshWorkspace: vi.fn(),
      };
      const stage = mountStage();
      const renderTail = (pr: DaemonSessionPrInfo, idle: boolean) =>
        stage.render(
          <TailHarness
            pr={pr}
            idle={idle}
            prHost={prHost}
            portalRoot={stage.portalRoot}
            prFillTracker={tracker}
            editorRef={{ current: editor }}
            fillRecord={(record) => tracker.fill(editor, record)}
          />,
        );
      try {
        renderTail(ciPrA, true);
        act(() => {
          stage.host
            .querySelector<HTMLButtonElement>(
              '[data-web-shell-pr-suggestion-action="ci"]',
            )!
            .click();
        });
        const draft = tracker.getLastFill()!;
        expect(draft.kind).toBe('ci');
        const current =
          change === 'new head'
            ? {
                ...ciPrA,
                activity: { ...ciPrA.activity!, headSha: 'b'.repeat(40) },
              }
            : change === 'unchanged'
              ? ciPrA
              : conflict;
        if (change === 'stale draft') {
          renderTail(current, true);
          expect(stage.host.textContent).toMatch(/conflict/i);
        }
        const commit = tracker.prepareSubmit(draft.prompt, {
          workspaceCwd: '/repo',
          sessionId: 's1',
        });
        expect(commit).toBeDefined();
        if (change !== 'stale draft') {
          renderTail(current, false);
          expect(stage.host.textContent).toBe('');
        }
        expect(readInboxAckMap()[inboxId]).toBeUndefined();
        await act(async () => commit!());
        if (change === 'unchanged' || change === 'new conflict') {
          expect(readInboxAckMap()[inboxId]?.fingerprint).toBe(
            change === 'unchanged'
              ? `pr:github.com/owner/repo#123:failingCi:2:${HEAD_SHA}`
              : `pr:github.com/owner/repo#123:conflict:0:${HEAD_SHA}`,
          );
          expect(decideInboxCase).toHaveBeenCalledExactlyOnceWith(pending.id, {
            choice: 'cancel',
            revision: 1,
            expectedHead: HEAD_SHA,
          });
        } else {
          expect(readInboxAckMap()).toEqual({});
          expect(decideInboxCase).not.toHaveBeenCalled();
          renderTail(current, true);
          expect(stage.host.textContent).toMatch(
            change === 'new head' ? /CI/i : /conflict/i,
          );
        }
      } finally {
        stage.cleanup();
      }
    },
  );
});
