// @vitest-environment jsdom
import { act } from 'react';
import type { type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
  WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import {
  makeEventInboxId,
  readInboxAckMap,
  writeInboxAckMap,
} from '../event-inbox/event-inbox-model';
import { AutofixPrContextValue } from '../autofixPr/AutofixPrContext';
import { SESSION_PR_ACTIONS_FEATURE } from '../sidebar/session-pr-actions';
import { SESSION_PR_REFRESH_FEATURE } from '../sidebar/session-pr-refresh';
import { prMessages } from './pr-messages';
import { resetPrSuggestionDismissForTests } from './pr-suggestion-dismiss';
import { createPrSuggestionFillTracker } from './pr-suggestion-fill';
import type { type PrSuggestionFillTracker } from './pr-suggestion-fill';
import { PrSuggestionBar } from './PrSuggestionBar';
import type { type PrSuggestionBarAction } from './PrSuggestionBar';
import { useStatusTail } from './StatusTail';
import type { type StatusTailPrHost } from './StatusTail';
import { syncSessionPrHandledInEventInbox } from '../event-inbox/event-inbox-pr-sync';
import { usePrSuggestions } from './PrSuggestions';

function btn(root: ParentNode, selector: string): HTMLButtonElement {
  const el = root.querySelector<HTMLButtonElement>(selector);
  expect(el).not.toBeNull();
  return el!;
}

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
  const trigger = btn(host, '[data-web-shell-pr-suggestion-more]');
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
        btn(
          stage.host,
          '[data-web-shell-pr-suggestion-action="conflict"]',
        ).click(),
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-fill-blocked]')
          ?.textContent,
      ).toBe(text.bar.fillBlocked);
      allowFill = true;
      act(() =>
        btn(
          stage.host,
          '[data-web-shell-pr-suggestion-action="analyze"]',
        ).click(),
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-fill-blocked]'),
      ).toBeNull();
      allowFill = false;
      act(() =>
        btn(
          stage.host,
          '[data-web-shell-pr-suggestion-action="conflict"]',
        ).click(),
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
        btn(
          stage.host,
          '[data-web-shell-pr-suggestion-action="analyze"]',
        ).click(),
      );
      expect(draft).toContain(`Context: \n${text.labels.analyze}`);
      act(() =>
        btn(stage.host, '[data-web-shell-pr-suggestion-action="all"]').click(),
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
      const refreshBtn = btn(
        stage.host,
        '[data-web-shell-pr-suggestion-refresh]',
      );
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
      const primaryBtn = btn(
        stage.host,
        '[data-web-shell-pr-suggestion-action="behind"][data-direct-action="update-branch"]',
      );
      act(() => primaryBtn.click());
      expect(updateSessionPrBranch).not.toHaveBeenCalled();
      const confirmDialog = stage.portalRoot.querySelector(
        '[data-web-shell-pr-suggestion-update-branch-confirm="90"]',
      )!;
      expect(confirmDialog).not.toBeNull();
      await act(async () => {
        btn(
          confirmDialog,
          '[data-web-shell-pr-suggestion-update-branch-confirm-submit]',
        ).click();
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
        btn(stage1.host, '[data-web-shell-pr-suggestion-action="ci"]')?.click();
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
        btn(stage2.host, '[data-web-shell-pr-suggestion-dismiss]').click();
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
        btn(stage4.host, '[data-web-shell-pr-suggestion-watch]').click();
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
          btn(stage.host, '[data-web-shell-pr-suggestion-action="ci"]').click();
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

const HEAD_A = 'a'.repeat(40);
const SCOPE = { sessionId: 's1', workspaceCwd: '/repo' };
const cancel123 = { choice: 'cancel', revision: 1, expectedHead: HEAD_A };
const HEAD_B = 'b'.repeat(40);
const admNOW_ISO = '2026-12-25T00:00:00Z';
const PR_A_URL = 'https://github.com/owner/repo/pull/123';
const PR_B_URL = 'https://github.com/owner/repo/pull/999';
const admTRUSTED_WS: readonly DaemonWorkspaceCapability[] = [
  { id: 'ws-1', cwd: '/repo', primary: true, trusted: true },
  { id: 'ws-b', cwd: '/repo-b', primary: false, trusted: true },
];

function admMakePr(
  number: number,
  url: string,
  headSha: string,
): DaemonSessionPrInfo {
  return {
    number,
    url,
    state: 'open',
    activity: {
      headSha,
      observedAt: admNOW_ISO,
      commentsObservedAt: admNOW_ISO,
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
      checks: 'failing',
      failingChecks: ['Lint'],
      failingChecksTotal: 1,
    },
  };
}

function makeSession(
  sessionId: string,
  pr: DaemonSessionPrInfo,
  workspaceCwd = '/repo',
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd,
    displayName: sessionId,
    updatedAt: admNOW_ISO,
    clientCount: 1,
    hasActivePrompt: false,
    prs: [pr],
  } as unknown as DaemonSessionSummary;
}

function HookHarness({
  session,
  watch,
  tracker,
  editor,
  client,
  portalRoot,
  details,
  submit,
  actionTemplates,
}: {
  session: DaemonSessionSummary;
  watch: AutofixPrContextValue;
  tracker: PrSuggestionFillTracker;
  editor: Parameters<PrSuggestionFillTracker['fill']>[0];
  client: DaemonClient;
  portalRoot: HTMLElement;
  details?: boolean;
  submit?: (prompt: string, commit: () => void) => boolean;
  actionTemplates?: Record<string, string>;
}) {
  const result = usePrSuggestions(
    session,
    'en',
    {
      watch,
      actionTemplates,
      fill: () => true,
      clear: () => undefined,
      fillRecord: (record) => tracker.fill(editor, record),
      inboxSyncClient: client,
      inboxSyncWorkspaces: admTRUSTED_WS,
      ...(submit ? { submit } : {}),
    } as Parameters<typeof usePrSuggestions>[2],
    true,
    undefined,
    tracker,
  );
  return (
    <I18nProvider language="en">
      <WebShellPortalRootContext.Provider value={portalRoot}>
        {(details ? result?.details : result?.bar) ?? null}
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
}

function admMountStage() {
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

function createInboxClient(cases: Array<Record<string, unknown>>) {
  const decideInboxCase = vi.fn().mockImplementation(async (id: string) => ({
    ...cases.find((c) => c.id === id),
    state: 'cancelled',
  }));
  const listInboxCases = vi
    .fn()
    .mockImplementation(async (query?: { correlationKey?: string }) => ({
      items: query?.correlationKey
        ? cases.filter((c) => c.correlationKey === query.correlationKey)
        : cases,
    }));
  const client = {
    workspaceByCwd: vi.fn(),
    listInboxCases,
    decideInboxCase,
  } as unknown as DaemonClient;
  return { client, decideInboxCase, listInboxCases };
}

function readyWatch(): AutofixPrContextValue {
  return {
    loaded: true,
    error: null,
    lists: new Map([['', { available: true, root: '/repo', watches: [] }]]),
    watchIndex: new Map(),
    canStartInWorkspace: () => false,
  } as unknown as AutofixPrContextValue;
}

type HarnessProps = Parameters<typeof HookHarness>[0];

function clickCi(stage: ReturnType<typeof admMountStage>) {
  const button = admBtn(
    stage.host,
    '[data-web-shell-pr-suggestion-action="ci"]',
  );
  expect(button).not.toBeNull();
  act(() => button!.click());
}

function admBtn(root: ParentNode, selector: string): HTMLButtonElement {
  const el = root.querySelector<HTMLButtonElement>(selector);
  expect(el).not.toBeNull();
  return el!;
}

async function withStage(
  run: (stage: ReturnType<typeof admMountStage>) => Promise<void>,
) {
  const stage = admMountStage();
  try {
    await run(stage);
  } finally {
    stage.cleanup();
  }
}

function renderHarness(
  stage: ReturnType<typeof admMountStage>,
  session: DaemonSessionSummary,
  tracker: PrSuggestionFillTracker,
  editor: HarnessProps['editor'],
  client: DaemonClient,
  extra?: Pick<HarnessProps, 'details' | 'submit'>,
) {
  return stage.render(
    <HookHarness
      watch={readyWatch()}
      portalRoot={stage.portalRoot}
      session={session}
      tracker={tracker}
      editor={editor}
      client={client}
      {...extra}
    />,
  );
}

function inboxCase(id: string, pr: number, workspaceId = 'ws-1') {
  return {
    id,
    workspaceId,
    correlationKey: JSON.stringify([
      workspaceId,
      'pr',
      'github.com/owner/repo',
      pr,
    ]),
    revision: 1,
    state: 'pending',
  };
}

function makeDraftEditor() {
  let draft = '';
  const editor = {
    getText: () => draft,
    insertText: (chunk: string) => {
      draft += chunk;
    },
    isShellMode: () => false,
    focus: vi.fn(),
  } as unknown as Parameters<PrSuggestionFillTracker['fill']>[0];
  return {
    editor,
    getDraft: () => draft,
    setDraft: (next: string) => {
      draft = next;
    },
  };
}

afterEach(() => {
  resetPrAttentionAckForTests();
  resetPrSuggestionDismissForTests();
  writeInboxAckMap({});
});

describe('usePrSuggestions admission inbox sync on stable identity', () => {
  it.each([
    ['built-in', undefined],
    ['URL line', 'Fix CI\n%url%\nCheck tests\nPush changes'],
    ['PR number', 'Run gh pr checkout %pr%\nCheck tests\nPush changes'],
    ['number line', '%pr%\nCheck tests\nPush changes'],
    [
      'repeated number',
      'Preserve HTTP 123 responses\nRun gh pr checkout %pr%\nCheck tests\nPush changes',
    ],
    [
      'same-line number',
      'Keep port 123 then run gh pr checkout %pr%\nCheck tests\nPush changes',
    ],
  ])('ignores a retargeted %s after a draft and reload', (_, template) => {
    const tracker = createPrSuggestionFillTracker();
    const stage = admMountStage();
    const session = makeSession('s1', admMakePr(123, PR_A_URL, HEAD_A));
    let draft = 'Keep the patch minimal for issue #53.';
    try {
      stage.render(
        <HookHarness
          session={session}
          watch={readyWatch()}
          tracker={tracker}
          editor={{
            getText: () => draft,
            insertText: (chunk) => {
              draft += chunk;
            },
            isShellMode: () => false,
            focus: vi.fn(),
          }}
          client={createInboxClient([]).client}
          portalRoot={stage.portalRoot}
          actionTemplates={
            template ? { 'fix:ci_failure': template } : undefined
          }
        />,
      );
      const button = admBtn(
        stage.host,
        '[data-web-shell-pr-suggestion-action="ci"]',
      );
      act(() => button!.click());
      if (template) {
        expect(draft).toContain(
          template.replace('%pr%', '123').replace('%url%', PR_A_URL),
        );
      }
      const edited = draft.includes(PR_A_URL)
        ? draft.replace(/^.*\/pull\/123.*$/m, '#999')
        : draft.replace('123\nCheck tests', '999\nCheck tests');
      expect(edited).toContain('999');
      const restored = createPrSuggestionFillTracker();
      expect(restored.prepareSubmit(edited, session)).toBeUndefined();
      expect(restored.prepareSubmit(draft, session)).toBeDefined();
      if (draft.includes('HTTP 123')) {
        expect(
          restored.prepareSubmit(
            draft.replace('HTTP 123', 'HTTP 204'),
            session,
          ),
        ).toBeDefined();
      }
    } finally {
      stage.cleanup();
    }
  });

  it('still syncs on unchanged head when watch state becomes unready and volatile keys change', async () => {
    const pr = admMakePr(123, PR_A_URL, HEAD_A);
    const cases = [inboxCase('case-123', 123)];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    const draftEd = makeDraftEditor();
    const editor = draftEd.editor;
    const inboxId = makeEventInboxId('/repo\0s1', 'pr_attention');
    await withStage(async (stage) => {
      const session = makeSession('s1', pr);
      renderHarness(stage, session, tracker, editor, client);
      clickCi(stage);
      const fill = tracker.getLastFill()!;
      expect(fill.prHeadSha).toBe(HEAD_A);

      // Watch reloads (candidates generator yields nothing) and prompt is active.
      const unready = {
        ...readyWatch(),
        loaded: false,
        canStartInWorkspace: () => true,
      } as AutofixPrContextValue;
      stage.render(
        <HookHarness
          session={{ ...session, hasActivePrompt: true }}
          watch={unready}
          tracker={tracker}
          editor={editor}
          client={client}
          portalRoot={stage.portalRoot}
        />,
      );
      expect(
        stage.host.querySelector('[data-web-shell-pr-suggestion-bar]'),
      ).toBeNull();

      const commit = tracker.prepareSubmit(draftEd.getDraft().trim(), SCOPE);
      expect(commit).toBeDefined();
      await act(async () => commit!());
      expect(readInboxAckMap()[inboxId]).toBeDefined();
      expect(decideInboxCase).toHaveBeenCalledExactlyOnceWith(
        'case-123',
        cancel123,
      );
    });
  });
  it('syncs the original session when the user switches sessions before admission', async () => {
    const prA = admMakePr(123, PR_A_URL, HEAD_A);
    const prB = admMakePr(999, PR_B_URL, HEAD_B);
    const cases = [inboxCase('case-123', 123), inboxCase('case-999', 999)];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    const draftEd = makeDraftEditor();
    const editor = draftEd.editor;
    const inboxA = makeEventInboxId('/repo\0s1', 'pr_attention');
    const inboxB = makeEventInboxId('/repo\0s2', 'pr_attention');
    await withStage(async (stage) => {
      renderHarness(stage, makeSession('s1', prA), tracker, editor, client);
      clickCi(stage);
      const fill = tracker.getLastFill()!;

      renderHarness(stage, makeSession('s2', prB), tracker, editor, client);
      const commit = tracker.prepareSubmit(draftEd.getDraft().trim(), SCOPE);
      await act(async () => commit!());
      expect(readInboxAckMap()[inboxA]).toBeDefined();
      expect(readInboxAckMap()[inboxB]).toBeUndefined();
      expect(decideInboxCase).toHaveBeenCalledExactlyOnceWith(
        'case-123',
        cancel123,
      );
      expect(fill.sessionId).toBe('s1');
    });
  });
  it('does not sync a legacy fill that lacks a captured head', async () => {
    const pr = admMakePr(123, PR_A_URL, HEAD_A);
    const cases = [inboxCase('case-123', 123)];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    const draftEd = makeDraftEditor();
    const editor = draftEd.editor;
    const legacyPrompt = `Fix CI & push\nCheck ${PR_A_URL}\nCommit and push after verification.`;
    const legacy = {
      owner: JSON.stringify(['/repo', 's1', PR_A_URL]),
      key: 'ci:legacy',
      kind: 'ci',
      prompt: legacyPrompt,
      sessionId: 's1',
      workspaceCwd: '/repo',
      prUrl: PR_A_URL,
    } as Parameters<PrSuggestionFillTracker['fill']>[1];
    const inboxId = makeEventInboxId('/repo\0s1', 'pr_attention');
    await withStage(async (stage) => {
      expect(tracker.fill(editor, legacy)).toBe(true);
      draftEd.setDraft(legacyPrompt);
      renderHarness(stage, makeSession('s1', pr), tracker, editor, client);
      const commit = tracker.prepareSubmit(draftEd.getDraft(), SCOPE);
      await act(async () => commit?.());
      expect(decideInboxCase).not.toHaveBeenCalled();
      expect(readInboxAckMap()[inboxId]).toBeUndefined();
    });
  });
  it('targets the workspace-qualified original session when sessionId collides across workspaces', async () => {
    const pr = admMakePr(123, PR_A_URL, HEAD_A);
    const cases = [inboxCase('case-A', 123), inboxCase('case-B', 123, 'ws-b')];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    const draftEd = makeDraftEditor();
    const editor = draftEd.editor;
    const inboxA = makeEventInboxId('/repo\0s1', 'pr_attention');
    const inboxB = makeEventInboxId('/repo-b\0s1', 'pr_attention');
    await withStage(async (stage) => {
      renderHarness(
        stage,
        makeSession('s1', pr, '/repo'),
        tracker,
        editor,
        client,
      );
      act(() => {
        admBtn(
          stage.host,
          '[data-web-shell-pr-suggestion-action="ci"]',
        ).click();
      });
      // Switch to another workspace with the SAME sessionId and PR head.
      renderHarness(
        stage,
        makeSession('s1', pr, '/repo-b'),
        tracker,
        editor,
        client,
      );
      const commit = tracker.prepareSubmit(draftEd.getDraft(), SCOPE);
      await act(async () => commit!());
      expect(readInboxAckMap()[inboxA]).toBeDefined();
      expect(readInboxAckMap()[inboxB]).toBeUndefined();
      expect(decideInboxCase).toHaveBeenCalledExactlyOnceWith('case-A', {
        choice: 'cancel',
        revision: 1,
        expectedHead: HEAD_A,
      });
    });
  });
  it('details submit syncs only at admission and skips a retargeted prompt', async () => {
    const pr = admMakePr(123, PR_A_URL, HEAD_A);
    const cases = [inboxCase('case-123', 123)];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    const editor = makeDraftEditor().editor;
    // Like handleSubmit + selectFollowupChip: snapshot fill commit at submit
    // start, then run the editor draft commit synchronously on return.
    let capturedAdmission: (() => void) | undefined;
    const submit = vi.fn((prompt: string, commit: () => void) => {
      capturedAdmission = tracker.prepareSubmit(prompt, SCOPE);
      commit();
      return true;
    });
    const inboxId = makeEventInboxId('/repo\0s1', 'pr_attention');
    const setTextarea = (area: HTMLTextAreaElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(area, value);
        area.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await withStage(async (stage) => {
      renderHarness(stage, makeSession('s1', pr), tracker, editor, client, {
        details: true,
        submit,
      });
      // 1) Edit URL to another PR (#999) and send from details.
      act(() => {
        admBtn(stage.host, '[data-web-shell-followup-edit]').click();
      });
      let area = document.querySelector('textarea')!;
      const retargeted = area.value.replaceAll(PR_A_URL, PR_B_URL);
      setTextarea(area, retargeted);
      act(() => {
        (area.nextElementSibling as HTMLButtonElement).click();
      });
      expect(submit).toHaveBeenCalledWith(retargeted, expect.any(Function));
      expect(capturedAdmission).toBeUndefined();
      expect(tracker.getLastFill()).toBeNull();
      expect(decideInboxCase).not.toHaveBeenCalled();
      expect(readInboxAckMap()).toEqual({});

      // Let FollowupSuggestions' microtask firing guard reset.
      await act(async () => {});

      // 2) Send the intact details prompt: editor commit ran and cleared the
      // tracked record, but no sync happens until admission commit runs.
      act(() => {
        admBtn(stage.host, '[data-web-shell-followup-edit]').click();
      });
      area = document.querySelector('textarea')!;
      act(() => {
        (area.nextElementSibling as HTMLButtonElement).click();
      });
      expect(capturedAdmission).toBeDefined();
      expect(tracker.getLastFill()).toBeNull();
      expect(decideInboxCase).not.toHaveBeenCalled();
      expect(readInboxAckMap()).toEqual({});

      await act(async () => capturedAdmission!());
      expect(readInboxAckMap()[inboxId]).toBeDefined();
      expect(decideInboxCase).toHaveBeenCalledExactlyOnceWith(
        'case-123',
        cancel123,
      );
    });
  });
  it('keeps previous composer fill intact when a details submit is rejected', async () => {
    const pr = admMakePr(123, PR_A_URL, HEAD_A);
    const { client, decideInboxCase } = createInboxClient([]);
    const tracker = createPrSuggestionFillTracker();
    const draftEd = makeDraftEditor();
    const editor = draftEd.editor;
    const submit = vi.fn((_prompt: string, _commit: () => void) => false);
    await withStage(async (stage) => {
      renderHarness(stage, makeSession('s1', pr), tracker, editor, client);
      act(() => {
        admBtn(
          stage.host,
          '[data-web-shell-pr-suggestion-action="ci"]',
        ).click();
      });
      const previous = tracker.getLastFill()!;
      expect(previous).not.toBeNull();

      renderHarness(stage, makeSession('s1', pr), tracker, editor, client, {
        details: true,
        submit,
      });
      act(() => {
        admBtn(stage.host, '[data-web-shell-followup-edit]').click();
      });
      const area = document.querySelector('textarea')!;
      act(() => {
        (area.nextElementSibling as HTMLButtonElement).click();
      });
      expect(submit).toHaveBeenCalled();
      expect(tracker.getLastFill()).toBe(previous);
      expect(decideInboxCase).not.toHaveBeenCalled();
    });
  });
  it('neither acks nor cancels a displaced target outside the aligned window', async () => {
    const p1 = `Resolve conflicts\nRun tests\nPush changes\n${PR_A_URL}`;
    const p2 = `Resolve conflicts\nCheck the current state and head branch of ${PR_A_URL}\nPush changes`;
    const bodyA = 'Resolve conflicts\nRun tests\nPush changes';
    const bodyB = p2.replace(PR_A_URL, '');
    const pairs: Array<[string, string]> = [
      [p1, `#999\n${bodyA}`],
      [p1, `Target #999\n${bodyA}`],
      [p2, `${bodyB}\n#999`],
      [p2, `${bodyB}\nTarget #999`],
    ];
    const cases = [inboxCase('case-123', 123)];
    const { client, decideInboxCase } = createInboxClient(cases);
    const scope = { sessionId: 's1', workspaceCwd: '/repo' };
    const runSubmit = async (prompt: string, text: string) => {
      const tracker = createPrSuggestionFillTracker();
      tracker.subscribeHandled((target) => {
        void syncSessionPrHandledInEventInbox({
          session: makeSession('s1', admMakePr(123, PR_A_URL, HEAD_A)),
          prUrl: target.prUrl!,
          expectedHeadSha: target.prHeadSha,
          client,
          workspaces: admTRUSTED_WS,
        });
      });
      const record = {
        owner: JSON.stringify(['/repo', 's1', PR_A_URL]),
        key: 'ci:edge',
        kind: 'ci',
        prompt,
        sessionId: 's1',
        workspaceCwd: '/repo',
        prUrl: PR_A_URL,
        prHeadSha: HEAD_A,
      } as Parameters<PrSuggestionFillTracker['fill']>[1];
      tracker.fill(makeDraftEditor().editor, record);
      const commit = tracker.prepareSubmit(text, scope);
      await act(async () => {
        commit?.();
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
    };
    await runSubmit(pairs[0]![0], pairs[0]![0]);
    expect(decideInboxCase).toHaveBeenCalledTimes(1);
    expect(Object.keys(readInboxAckMap())).toHaveLength(1);
    decideInboxCase.mockClear();
    writeInboxAckMap({});
    for (const [prompt, text] of pairs) {
      await runSubmit(prompt, text);
      expect(decideInboxCase).not.toHaveBeenCalled();
      expect(readInboxAckMap()).toEqual({});
    }
  });

  it('keeps read-only comment suggestions local-only at admission', async () => {
    const pr = admMakePr(123, PR_A_URL, HEAD_A);
    const cases = [inboxCase('case-123', 123)];
    const { client, decideInboxCase } = createInboxClient(cases);
    const tracker = createPrSuggestionFillTracker();
    const commentRecord = {
      owner: JSON.stringify(['/repo', 's1', PR_A_URL]),
      key: 'comment-key',
      kind: 'comment',
      prompt: `Analyze new comments on ${PR_A_URL}\nRead only: make no local or remote changes.`,
      sessionId: 's1',
      workspaceCwd: '/repo',
      prUrl: PR_A_URL,
      prHeadSha: HEAD_A,
    } as Parameters<PrSuggestionFillTracker['fill']>[1];
    const editor = makeDraftEditor().editor;
    const stage = admMountStage();
    const inboxId = makeEventInboxId('/repo\0s1', 'pr_attention');
    try {
      expect(tracker.fill(editor, commentRecord)).toBe(true);
      renderHarness(stage, makeSession('s1', pr), tracker, editor, client);
      const commit = tracker.prepareSubmit(commentRecord.prompt, SCOPE);
      expect(commit).toBeDefined();
      await act(async () => commit!());
      expect(readInboxAckMap()[inboxId]).toBeUndefined();
      expect(decideInboxCase).not.toHaveBeenCalled();
    } finally {
      stage.cleanup();
    }
  });
});
