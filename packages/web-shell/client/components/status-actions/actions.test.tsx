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
import { statusMessages } from './messages';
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
    { ...task, status: 'running' as const },
    { ...task, status: 'cancelled' as const },
    { ...task, endTime: undefined },
    { ...task, status: 'failed' as const, lostContact: true },
  ]) {
    expect(kinds({ ...owner, tasks: [invalid, task] })).toEqual([]);
  }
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
      const { leadingTail, intents, prDetails, hasStatusActions } =
        useStatusTail(props);
      return (
        <I18nProvider language={props.language}>
          <div data-priority={hasStatusActions}>
            {showDetails ? prDetails : leadingTail}
            {!showDetails && (
              <div data-composer>
                <ComposerTaskChips
                  tasks={[]}
                  includeAgents
                  onSelectTask={vi.fn()}
                  intents={intents}
                />
              </div>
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
      const strip = () =>
        host.querySelector<HTMLElement>('[data-web-shell-pr-event-strip]');
      const primaryBtn = () =>
        host.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-event-primary]',
        );
      const openMenu = () => {
        const trigger = host.querySelector<HTMLButtonElement>(
          '[data-web-shell-pr-event-more]',
        )!;
        act(() => {
          trigger.dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
          );
        });
      };
      render({ prOptions, summary: { ...summary, sessionId: 'other' } });
      expect(strip()).toBeNull();
      for (const invalid of [
        { ...pr, source: 'review' as const },
        { ...pr, role: 'verify' as const },
        { ...pr, number: 13 },
        { ...pr, state: 'closed' as const },
        { ...pr, activity: { ...activity, headSha: '' } },
      ]) {
        render({ prOptions, summary: { ...summary, prs: [invalid] } });
        expect(strip()).toBeNull();
      }
      const makeWatch = (overrides: {
        stopped: null | 'closed' | 'merged';
        checkedRecently: boolean;
        fix?: {
          state: 'running';
          startedAt: string;
          reason: string;
        } | null;
      }) => {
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
          checkedRecently: overrides.checkedRecently,
          lastRound: null,
          stopped: overrides.stopped,
          ended: null,
          needsHuman: [],
          worktreeExists: true,
          fix: overrides.fix ?? null,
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
        return {
          loaded: true,
          lists,
          watchIndex: indexAutofixPrWatches(lists),
          error: null,
          reload: vi.fn(),
          canStartInWorkspace: vi.fn(),
          startInNewSession: vi.fn(),
          startInSession: vi.fn(),
          openWatch: vi.fn(),
        };
      };
      // R1-4: non-active idle watch skips the strip but keeps legacy fallback.
      render({
        prOptions: {
          ...prOptions,
          watch: makeWatch({ stopped: null, checkedRecently: false }),
        },
        summary,
      });
      expect.soft(strip(), 'idle watch skips strip').toBeNull();
      expect
        .soft(composer.textContent, 'idle watch keeps legacy PR fallback')
        .toContain(text.review);
      // R1-6: active watches (watching / fixing) and terminal watches (closed /
      // merged) suppress both the strip and legacy PR fallback buttons.
      for (const [label, watchCfg] of [
        ['watching', { stopped: null, checkedRecently: true }],
        [
          'fixing',
          {
            stopped: null,
            checkedRecently: true,
            fix: {
              state: 'running' as const,
              startedAt: observedAt,
              reason: 'ci',
            },
          },
        ],
        ['closed', { stopped: 'closed' as const, checkedRecently: false }],
        ['merged', { stopped: 'merged' as const, checkedRecently: false }],
      ] as const) {
        render({
          prOptions: { ...prOptions, watch: makeWatch(watchCfg) },
          summary,
        });
        expect.soft(strip(), `watch ${label}`).toBeNull();
        expect
          .soft(host.textContent, `watch ${label} no legacy PR`)
          .not.toContain(text.review);
        expect
          .soft(composer.childElementCount, `watch ${label} intents`)
          .toBe(0);
      }
      // R1-9: with two open PRs (#12 conflict produces strip while #13 has
      // higher-priority unresolved review threads for legacy statusActions),
      // hasQuickTail must suppress #13's legacy PR action while the strip shows.
      const conflictOnlyPr = {
        ...pr,
        activity: {
          observedAt,
          commentsObservedAt: observedAt,
          headSha: activity.headSha,
          mergeable: 'conflicting' as const,
        },
      };
      const secondPr = {
        number: 13,
        url: 'https://github.com/test/repo/pull/13',
        state: 'open' as const,
        activity: {
          observedAt,
          commentsObservedAt: observedAt,
          headSha: 'd'.repeat(40),
          unresolvedReviewThreads: 2,
        },
      };
      render({
        prOptions,
        summary: { ...summary, prs: [secondPr, conflictOnlyPr] },
      });
      expect(strip()).not.toBeNull();
      expect(strip()!.textContent).toContain('#12');
      expect(composer.childElementCount).toBe(0);
      expect(host.textContent).not.toContain(text.review);

      render({ prOptions, summary });
      expect(strip()).not.toBeNull();
      expect(composer.childElementCount).toBe(0);
      expect(strip()!.textContent).toContain('#12');
      expect(primaryBtn()!.textContent).toContain(
        prMessages[language].labels.all,
      );
      const preview = () => {
        openMenu();
        act(() =>
          document
            .querySelector<HTMLElement>('[data-web-shell-pr-event-edit]')!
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
      expect(primaryBtn()!.disabled).toBe(true);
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
      expect(strip()).not.toBeNull();
      expect(replaced.isConnected).toBe(false);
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
      expect(strip()).toBeNull();
      expect(host.textContent).not.toContain(text.review);
      render({
        prOptions,
        summary: {
          ...summary,
          prs: [{ ...pr, activity: { ...activity, headSha: 'b'.repeat(40) } }],
        },
      });
      expect(strip()).not.toBeNull();
      openMenu();
      act(() =>
        document
          .querySelector<HTMLElement>(
            '[data-web-shell-pr-event-menu-action="analyze"]',
          )!
          .click(),
      );
      expect(primaryBtn()!.textContent).toContain(
        prMessages[language].labels.all,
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
      expect(strip()).toBeNull();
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
      expect(strip()).not.toBeNull();
      expect(strip()!.textContent).toContain('@reviewer');
      act(() => primaryBtn()!.click());
      const commentPrompt = submit.mock.calls.at(-1)?.[0];
      expect(commentPrompt).toContain(prMessages[language].labels.comment);
      expect(commentPrompt).toContain(prMessages[language].read);
      expect(commentPrompt).not.toContain(prMessages[language].push);
      expect(commentPrompt).not.toContain('reviewer');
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
      vi.useRealTimers();
    }
  },
);
