// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { prMessages } from './pr-messages';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { resetPrAttentionAckForTests } from '../../utils/prAttention';
import { statusActions, type StatusInput } from './actions';
import { subSessionSummaryKey } from '../panels/sub-session-fleet-model';
import { statusMessages } from './messages';
import { resetPrSuggestionDismissForTests } from './pr-suggestion-dismiss';
import { useStatusTail } from './StatusTail';
import { ComposerTaskChips } from '../ComposerTaskChips';

const now = Date.parse('2026-12-15T02:00:00Z');
const observedAt = new Date(now).toISOString();
const owner = { sessionId: 'parent', workspaceCwd: '/repo' };
const activity = {
  observedAt,
  commentsObservedAt: observedAt,
  headSha: 'a'.repeat(40),
  unresolvedReviewThreads: 1,
  checks: 'failing',
  mergeable: 'conflicting',
} as const;
const pr = {
  number: 12,
  url: 'https://github.com/test/repo/pull/12',
  state: 'open',
  activity,
} as const;
const summary = { ...owner, prs: [pr] };
const git = {
  v: 2,
  workspaceCwd: '/tree',
  branch: 'topic',
  computedAt: now,
  conflicted: 1,
} as const;
const task = {
  kind: 'session',
  id: 'one',
  sessionId: 'child',
  workspaceCwd: '/repo',
  label: 'child',
  status: 'completed',
  startTime: now - 100,
  endTime: now,
  runtimeMs: 100,
  byPerson: false,
} as const;
const input = {
  ...owner,
  summary,
  git,
  checkout: '/tree',
  tasks: [{ ...task, status: 'failed' }],
} satisfies StatusInput;
const kinds = (data: StatusInput) =>
  statusActions(data, now).map((a) => a.kind);

it('ranks signals and keeps only one entry per destination', () => {
  expect(kinds(input)).toEqual(['review', 'git', 'failed']);
  expect(
    kinds({
      ...owner,
      summary: {
        ...summary,
        prs: [
          pr,
          {
            ...pr,
            activity: {
              ...activity,
              commentsObservedAt: new Date(now - 1).toISOString(),
            },
          },
        ],
      },
    }),
  ).toEqual(['checks']);
  expect(
    kinds({
      ...owner,
      summary: {
        ...summary,
        prs: [
          {
            ...pr,
            activity: {
              ...activity,
              commentsObservedAt: undefined,
              checks: 'pending',
            },
          },
        ],
      },
    }),
  ).toEqual(['conflict']);
});

it('rejects unreadable, inactive, mismatched and expired snapshots', () => {
  expect(statusActions(input, now + 300000)).toEqual([]);
  expect(statusActions(input, now - 1)).toEqual([]);
  expect(kinds({ ...input, sessionId: undefined })).toEqual([]);
  for (const invalid of [
    { ...summary, prsUnreadable: true },
    { ...summary, sessionId: 'other' },
    { ...summary, workspaceCwd: '/else' },
    { ...summary, prs: [{ ...pr, state: 'merged' as const }] },
    {
      ...summary,
      prs: [{ ...pr, activity: { ...activity, headSha: undefined } }],
    },
  ]) {
    expect(
      kinds({ ...owner, summary: invalid, git, checkout: '/repo' }),
    ).toEqual([]);
  }
});

it('requires reliable completion of every task for synthesis', () => {
  expect(kinds({ ...owner, tasks: [task] })).toEqual(['draft']);
  for (const invalid of [
    {
      ...task,
      id: 'invalid',
      sessionId: 'child-invalid',
      status: 'running' as const,
    },
    {
      ...task,
      id: 'invalid',
      sessionId: 'child-invalid',
      status: 'cancelled' as const,
    },
    { ...task, id: 'invalid', sessionId: 'child-invalid', endTime: undefined },
    {
      ...task,
      id: 'invalid',
      sessionId: 'child-invalid',
      status: 'failed' as const,
      lostContact: true,
    },
  ]) {
    expect(kinds({ ...owner, tasks: [invalid, task] })).toEqual([]);
  }
});

it('drops the failed status action once a sub-session recovers via a later dispatch or live summary', () => {
  const earlierFailure = {
    ...task,
    id: 'child:p1',
    status: 'failed' as const,
    startTime: now - 5_000,
    endTime: now - 3_000,
  };
  const laterSuccess = {
    ...task,
    id: 'child:p2',
    status: 'completed' as const,
    startTime: now - 2_000,
    endTime: now - 1_000,
  };
  expect(kinds({ ...owner, tasks: [earlierFailure, laterSuccess] })).toEqual([
    'draft',
  ]);
  expect(
    statusActions(
      { ...owner, tasks: [earlierFailure, laterSuccess] },
      now,
    ).find((action) => action.kind === 'draft')?.completedTasks,
  ).toEqual(['child']);
  expect(
    kinds({
      ...owner,
      tasks: [earlierFailure],
      catalogSummaries: new Map([
        [
          subSessionSummaryKey('child', '/repo'),
          {
            sessionId: 'child',
            workspaceCwd: '/repo',
            hasActivePrompt: false,
            hasTurnError: false,
            recencyAt: new Date(now - 2_000).toISOString(),
            updatedAt: new Date(now - 1_000).toISOString(),
          },
        ],
      ]),
    }),
  ).toEqual([]);
  expect(
    kinds({
      ...owner,
      tasks: [earlierFailure],
      catalogSummaries: new Map([
        [
          subSessionSummaryKey('child', '/repo'),
          {
            sessionId: 'child',
            workspaceCwd: '/repo',
            hasActivePrompt: false,
            hasTurnError: true,
            updatedAt: new Date(now - 1_000).toISOString(),
          },
        ],
      ]),
    }),
  ).toEqual(['failed']);

  const lostContactFailure = {
    ...task,
    id: 'lost',
    sessionId: 'lost',
    label: 'Lost',
    status: 'failed' as const,
    lostContact: true,
    startTime: now - 5_000,
    endTime: now - 3_000,
  };
  const completedSibling = {
    ...task,
    id: 'done',
    sessionId: 'done',
    label: 'Done',
    status: 'completed' as const,
    startTime: now - 2_000,
    endTime: now - 1_000,
  };
  expect(
    kinds({ ...owner, tasks: [lostContactFailure, completedSibling] }),
  ).toEqual([]);
  expect(
    kinds({
      ...owner,
      tasks: [lostContactFailure, completedSibling],
      catalogSummaries: new Map([
        [
          subSessionSummaryKey('lost', '/repo'),
          {
            sessionId: 'lost',
            workspaceCwd: '/repo',
            hasActivePrompt: true,
            hasTurnError: false,
          },
        ],
      ]),
    }),
  ).toEqual([]);
  expect(
    kinds({
      ...owner,
      tasks: [lostContactFailure, completedSibling],
      catalogSummaries: new Map([
        [
          subSessionSummaryKey('lost', '/repo'),
          {
            sessionId: 'lost',
            workspaceCwd: '/repo',
            hasActivePrompt: false,
            hasTurnError: false,
            recencyAt: new Date(now - 2_500).toISOString(),
          },
        ],
      ]),
    }),
  ).toEqual(['draft']);

  // A completed sub-session does not draft while a resumed sibling is running.
  expect(
    kinds({
      ...owner,
      tasks: [earlierFailure, completedSibling],
      catalogSummaries: new Map([
        [
          subSessionSummaryKey('child', '/repo'),
          {
            sessionId: 'child',
            workspaceCwd: '/repo',
            hasActivePrompt: true,
            hasTurnError: false,
          },
        ],
      ]),
    }),
  ).toEqual([]);

  // Two completed dispatches to one sub-session count once and avoid integration.
  const firstDone = {
    ...task,
    id: 'child:p1',
    startTime: now - 5_000,
    endTime: now - 2_000,
  };
  const secondDone = {
    ...task,
    id: 'child:p2',
    startTime: now - 1_500,
    endTime: now - 1_000,
  };
  const collapsedDraft = statusActions(
    { ...owner, tasks: [firstDone, secondDone] },
    now,
  ).find((action) => action.kind === 'draft');
  expect(collapsedDraft?.completedTasks).toEqual(['child']);
  expect(kinds({ ...owner, tasks: [firstDone, secondDone] })).toEqual([
    'draft',
  ]);

  // Superseded interrupted dispatches no longer block a completed follow-up.
  expect(
    kinds({
      ...owner,
      tasks: [{ ...firstDone, status: 'interrupted' }, secondDone],
    }),
  ).toEqual(['draft']);

  // A newer lost-contact dispatch does not hide an earlier reliable failure.
  expect(
    kinds({
      ...owner,
      tasks: [
        { ...firstDone, status: 'failed', label: 'Failed' },
        {
          ...secondDone,
          status: 'failed',
          lostContact: true,
          label: 'Lost',
        },
      ],
    }),
  ).toEqual(['failed']);
});

it.each(WEB_SHELL_LANGUAGES)(
  'gates status actions, submits PR suggestions and only fills drafts in %s',
  async (language) => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const host = document.createElement('div');
    const root = createRoot(host);
    const editor = { getText: vi.fn(() => ''), insertText: vi.fn() };
    const text = statusMessages[language];
    const onGit = vi.fn(),
      onTasks = vi.fn();
    const options = {
      ...owner,
      language,
      connection: owner,
      primary: true,
      idle: true,
      showTasks: true,
      workspaceSettingsState: { status: { settings: [] } },
      leading: 'before',
      sessionKey: 'a',
      blocked: false,
      empty: true,
      editorRef: { current: editor },
      expand: vi.fn(),
      onGit,
      onTasks,
      tasks: [task],
    };
    let showDetails = false;
    function Probe({ props }: { props: Parameters<typeof useStatusTail>[0] }) {
      const { leadingTail, intents, prBar, prDetails, hasStatusActions } =
        useStatusTail(props);
      return (
        <I18nProvider language={props.language}>
          <div data-priority={hasStatusActions}>
            {showDetails ? prDetails : leadingTail}
            {!showDetails && (
              <>
                <div data-composer>
                  <ComposerTaskChips
                    tasks={[]}
                    includeAgents
                    onSelectTask={vi.fn()}
                    intents={intents}
                  />
                </div>
                <div data-pr-bar>{prBar}</div>
              </>
            )}
          </div>
        </I18nProvider>
      );
    }
    function render(overrides: Partial<Parameters<typeof useStatusTail>[0]>) {
      act(() => root.render(<Probe props={{ ...options, ...overrides }} />));
    }
    const off = {
      settings: [
        { key: 'ui.enableFollowupSuggestions', values: { effective: false } },
      ],
    };
    try {
      for (const blocked of [
        { blocked: true },
        { connection: { ...owner, catchingUp: true } },
        { connection: { ...owner, runtimeStopped: true } },
        { connection: { ...owner, loadingTranscript: true } },
        { connection: { ...owner, workspaceCwd: '/other' } },
        { idle: false },
        { workspaceSettingsState: {} },
        {
          workspaceSettingsState: {
            ...options.workspaceSettingsState,
            error: new Error('offline'),
          },
        },
        { primary: false },
        { primary: false, qualifiedWorkspaceSettings: off },
        { workspaceSettingsState: { status: off } },
        { showTasks: false, tasks: input.tasks },
        {
          git,
          gitDiffWorkspaceCwd: '/tree',
          worktreeResolvedSessionId: 'other',
          tasks: [],
        },
        { empty: false },
        { tasks: [{ ...task, status: 'running' as const }] },
        { tasks: [], summary: { ...summary, workspaceCwd: '/other' } },
      ]) {
        render(blocked);
        expect(host.textContent).toBe('before');
        expect(host.firstElementChild?.getAttribute('data-priority')).toBe(
          'false',
        );
      }
      const composer = host.querySelector('[data-composer]')!;
      render({ tasks: [], summary });
      expect(composer.textContent).toContain(text.review);
      expect(composer.querySelector('.lucide-git-pull-request')).not.toBeNull();
      expect(host.firstElementChild?.getAttribute('data-priority')).toBe(
        'true',
      );
      render({});
      expect(composer.childElementCount).toBe(0);
      expect(host.firstElementChild?.getAttribute('data-priority')).toBe(
        'true',
      );
      render({
        primary: false,
        workspaceSettingsState: { status: off },
        qualifiedWorkspaceSettings: { settings: [] },
        git,
        worktreeResolvedSessionId: owner.sessionId,
        gitDiffWorkspaceCwd: owner.workspaceCwd,
        worktreePath: '/tree',
        tasks: input.tasks,
      });
      const buttons = composer.querySelectorAll('button');
      expect(buttons[0]!.querySelector('.lucide-git-branch')).not.toBeNull();
      expect(buttons[1]!.querySelector('.lucide-list-x')).not.toBeNull();
      act(() => {
        buttons[0]!.click();
        buttons[1]!.click();
      });
      expect(onGit).toHaveBeenCalledOnce();
      expect(onTasks).toHaveBeenCalledOnce();
      expect(editor.insertText).not.toHaveBeenCalled();
      const submit = vi.fn((_prompt: string, commit: () => void) => {
        commit();
        return true;
      });
      const prOptions = {
        watch: null,
        fill: vi.fn((_prompt: string) => true),
        submit,
        clear: vi.fn(),
      };
      const chips = () =>
        host.querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-followup-chip]',
        );
      const prBarNode = () =>
        host.querySelector<HTMLElement>('[data-web-shell-pr-suggestion-bar]');
      render({ prOptions, summary: { ...summary, sessionId: 'other' } });
      expect(prBarNode()).toBeNull();
      for (const invalid of [
        { ...pr, source: 'review' as const },
        { ...pr, role: 'verify' as const },
        { ...pr, number: 13 },
        { ...pr, state: 'closed' as const },
        { ...pr, activity: { ...activity, headSha: '' } },
      ]) {
        render({ prOptions, summary: { ...summary, prs: [invalid] } });
        expect(prBarNode()).toBeNull();
      }
      for (const stopped of [null, 'closed', 'merged'] as const) {
        const record = {
          pr: pr.number,
          repo: 'test/repo',
          host: 'github.com',
          url: pr.url,
          headRefName: 'feature',
          headSha: activity.headSha,
          pushes: 0,
          maxPushes: 10,
          session: 'other',
          preparedAt: null,
          lastCheck: null,
          checkedRecently: false,
          lastRound: null,
          stopped,
          ended: null,
          needsHuman: [],
          worktreeExists: true,
          fix: null,
          watch: {
            every: 2,
            reply: true,
            instructions: '',
            task: 'feedc0ffee12',
          },
        };
        const lists = new Map([
          ['', { available: true as const, root: '/repo', watches: [record] }],
        ]);
        const watch = {
          loaded: true,
          lists,
          watchIndex: indexAutofixPrWatches(lists),
          error: null,
          reload: vi.fn(),
          canStartInWorkspace: vi.fn(() => true),
          startInNewSession: vi.fn(),
          startInSession: vi.fn(),
          openWatch: vi.fn(),
        };
        render({ prOptions: { ...prOptions, watch }, summary });
        expect.soft(prBarNode(), `watch ${stopped ?? 'pending'}`).toBeNull();
      }
      render({ prOptions, summary, tasks: [] });
      expect(prBarNode()).not.toBeNull();
      expect(chips()).toHaveLength(0);
      expect(composer.childElementCount).toBe(0);
      // PR suggestion bar sits above the composer and does not suppress reply model follow-ups.
      expect(host.firstElementChild?.getAttribute('data-priority')).toBe(
        'false',
      );
      expect(prBarNode()!.textContent).toContain('#12');
      expect(prBarNode()!.textContent).toContain(
        prMessages[language].reasons.conflict,
      );
      expect(prBarNode()!.getAttribute('data-stale')).toBeNull();
      expect(host.querySelector('[data-web-shell-followup-edit]')).toBeNull();
      const fixBtn = prBarNode()!.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="all"]',
      )!;
      const analyzeBtn = prBarNode()!.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-action="analyze"]',
      )!;
      expect(fixBtn).not.toBeNull();
      expect(analyzeBtn).not.toBeNull();
      act(() => fixBtn.click());
      expect(prOptions.fill).toHaveBeenCalledOnce();
      const filled = prOptions.fill.mock.calls[0]![0];
      expect(filled).toContain(pr.url);
      expect(filled).toContain(prMessages[language].push);
      expect(filled).toContain(prMessages[language].clues.prefix);
      expect(submit).not.toHaveBeenCalled();

      // Past 5 minutes, the bar remains visible with a stale cue instead of disappearing.
      act(() => vi.advanceTimersByTime(300000));
      expect(prBarNode()).not.toBeNull();
      expect(prBarNode()!.getAttribute('data-stale')).toBe('true');
      act(() => analyzeBtn.click());
      expect(prOptions.fill).toHaveBeenCalledTimes(2);
      expect(prOptions.fill.mock.calls[1]![0]).toContain(
        prMessages[language].read,
      );

      // Dismissing hides the bar for the current fingerprint and reappears on state change.
      act(() =>
        prBarNode()!
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-pr-suggestion-dismiss]',
          )!
          .click(),
      );
      expect(prBarNode()).toBeNull();
      render({ prOptions, summary, tasks: [] });
      expect(prBarNode()).toBeNull();
      render({
        prOptions,
        tasks: [],
        summary: {
          ...summary,
          prs: [
            {
              ...pr,
              activity: {
                ...activity,
                headSha: 'd'.repeat(40),
                observedAt: new Date(Date.now()).toISOString(),
              },
            },
          ],
        },
      });
      expect(prBarNode()).not.toBeNull();

      // Watch trigger dispatches safely when watch state allows starting in session.
      const startWatchNonPreemptive = vi.fn().mockResolvedValue({
        ok: true,
        transport: 'rest' as const,
      });
      const markLocallyStarted = vi.fn();
      const emptyLists = new Map([
        ['', { available: true as const, root: '/repo', watches: [] }],
      ]);
      const watchReady = {
        loaded: true,
        lists: emptyLists,
        watchIndex: indexAutofixPrWatches(emptyLists),
        error: null,
        reload: vi.fn(),
        markLocallyStarted,
        canStartInWorkspace: vi.fn(() => true),
        startInNewSession: vi.fn(),
        startInSession: vi.fn(),
        openWatch: vi.fn(),
        fleet: {
          preferences: {
            mode: 'auto' as const,
            auditOnStart: false,
            strict: false,
          },
          setMode: vi.fn(),
          setAuditOnStart: vi.fn(),
          setStrict: vi.fn(),
          snapshot: null,
          fleetApiAvailable: true,
          fleetMutationAvailable: true,
          directStartAvailable: true,
          pendingPrKeys: new Set<string>(),
          admittedPrKeys: new Set<string>(),
          queuedPrKeys: new Set<string>(),
          busyAction: null,
          batchProgress: null,
          lastNotice: null,
          clearNotice: vi.fn(),
          startWatchNonPreemptive,
          startBatchWatch: vi.fn(),
          pauseFleet: vi.fn(),
          resumeFleet: vi.fn(),
          reloadFleet: vi.fn(),
        },
      };
      vi.setSystemTime(now);
      act(() => resetPrSuggestionDismissForTests());
      render({
        prOptions: { ...prOptions, watch: watchReady },
        summary,
        tasks: [],
      });
      const watchBtn = prBarNode()!.querySelector<HTMLButtonElement>(
        '[data-web-shell-pr-suggestion-watch]',
      )!;
      expect(watchBtn).not.toBeNull();
      await act(async () => {
        watchBtn.click();
      });
      expect(startWatchNonPreemptive).toHaveBeenCalledOnce();
      expect(startWatchNonPreemptive.mock.calls[0]![0]).toMatchObject({
        prUrl: pr.url,
        prNumber: pr.number,
        sessionId: owner.sessionId,
        workspaceCwd: owner.workspaceCwd,
      });
      expect(markLocallyStarted).toHaveBeenCalledOnce();

      vi.setSystemTime(now);
      act(() => resetPrSuggestionDismissForTests());
      showDetails = true;
      render({ prOptions, summary });
      const preview = () => {
        act(() =>
          host
            .querySelector<HTMLButtonElement>('[data-web-shell-followup-edit]')!
            .click(),
        );
        const area = document.querySelector('textarea')!;
        expect(area.value).toContain(pr.url);
        expect(area.value).toContain(prMessages[language].push);
        return area;
      };
      const original = preview();
      render({
        prOptions: { ...prOptions, preparing: true },
        summary,
        blocked: true,
      });
      expect(original.isConnected).toBe(true);
      expect(original.readOnly).toBe(true);
      expect(chips()[0]!.disabled).toBe(true);
      render({ prOptions, summary: { ...summary } });
      expect(original.readOnly).toBe(false);
      expect(original.isConnected).toBe(true);
      render({
        prOptions,
        summary: {
          ...summary,
          prs: [{ ...pr, activity: { ...activity, headSha: 'c'.repeat(40) } }],
        },
      });
      expect(original.isConnected).toBe(false);
      const replaced = preview();
      const other = { ...owner, sessionId: 'other' };
      render({
        prOptions,
        connection: other,
        summary: {
          ...summary,
          ...other,
          prs: [{ ...pr, activity: { ...activity, headSha: 'c'.repeat(40) } }],
        },
      });
      expect(chips()).toHaveLength(3);
      expect(replaced.isConnected).toBe(false);
      vi.setSystemTime(now);
      render({ prOptions, summary });
      const area = preview();
      const send = area.nextElementSibling as HTMLButtonElement;
      const edit = (value: string) =>
        act(() => {
          Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype,
            'value',
          )!.set!.call(area, value);
          area.dispatchEvent(new Event('input', { bubbles: true }));
        });
      const edited = area.value + '\nCheck tests first.';
      edit(' \n ');
      expect(send.disabled).toBe(true);
      act(() => send.click());
      expect(submit).not.toHaveBeenCalled();
      edit(edited);
      submit.mockReturnValueOnce(false);
      await act(async () => send.click());
      expect(area.isConnected).toBe(true);
      expect(area.value).toBe(edited);
      expect(prOptions.clear).not.toHaveBeenCalled();
      act(() => send.click());
      expect(submit.mock.calls.map(([prompt]) => prompt)).toEqual([
        edited,
        edited,
      ]);
      expect(area.isConnected).toBe(false);
      expect(prOptions.clear).toHaveBeenCalled();
      render({
        prOptions,
        summary: {
          ...summary,
          prs: [{ ...pr, activity: { ...activity, headSha: 'b'.repeat(40) } }],
        },
      });
      expect(chips()).toHaveLength(3);
      act(() => chips()[1]!.click());
      expect(chips()[0]!.textContent).toBe(
        `PR #12: ${prMessages[language].labels.all}`,
      );
      expect(submit.mock.calls.at(-1)?.[0]).toContain(
        prMessages[language].read,
      );
      const fresh = {
        observedAt,
        commentsObservedAt: observedAt,
        headSha: activity.headSha,
      };
      render({
        prOptions,
        summary: { ...summary, prs: [{ ...pr, activity: fresh }] },
      });
      expect(chips()).toHaveLength(0);
      const latestComment = {
        id: 'new',
        createdAt: observedAt,
        author: 'reviewer',
      };
      render({
        prOptions,
        summary: {
          ...summary,
          prs: [{ ...pr, activity: { ...fresh, latestComment } }],
        },
      });
      expect(chips()).toHaveLength(1);
      act(() => chips()[0]!.click());
      const commentPrompt = submit.mock.calls.at(-1)?.[0];
      expect(commentPrompt).toContain(prMessages[language].labels.comment);
      expect(commentPrompt).toContain(prMessages[language].read);
      expect(commentPrompt).not.toContain(prMessages[language].push);
      showDetails = false;
      render({});
      const group = host.querySelector('[role="group"]')!;
      expect(group.textContent).not.toContain(text.title);
      expect(group.querySelector('.lucide-list-checks')).not.toBeNull();
      expect(group.getAttribute('aria-label')).toBe(text.title);
      const dismiss = group.querySelector('button[aria-label]')!;
      expect(dismiss.getAttribute('aria-label')).toBe(text.dismiss);
      expect(group.textContent).toContain(text.draft);
      editor.getText.mockReturnValueOnce('unsaved');
      act(() => host.querySelector('button')!.click());
      expect(editor.insertText).not.toHaveBeenCalled();
      act(() => host.querySelector('button')!.click());
      expect(editor.insertText).toHaveBeenCalledWith(text.prompt);
      act(() => vi.advanceTimersByTime(300000));
      expect(host.textContent).toBe('before');
    } finally {
      act(() => root.unmount());
      resetPrAttentionAckForTests();
      resetPrSuggestionDismissForTests();
      vi.useRealTimers();
    }
  },
);
