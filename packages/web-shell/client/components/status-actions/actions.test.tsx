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
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { statusActions, type StatusInput } from './actions';
import { statusMessages } from './messages';
import { useStatusTail } from './StatusTail';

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
  'gates, deduplicates, fills but never submits and expires in %s',
  (language) => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const host = document.createElement('div');
    const root = createRoot(host);
    const editor = {
      getText: vi.fn(() => ''),
      isShellMode: vi.fn(() => false),
      insertText: vi.fn(),
    };
    const text = statusMessages[language];
    const onGit = vi.fn(),
      onTasks = vi.fn();
    const options = {
      ...owner,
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
    function Probe({ props }: { props: Parameters<typeof useStatusTail>[0] }) {
      return useStatusTail(props);
    }
    function render(overrides: Partial<Parameters<typeof useStatusTail>[0]>) {
      act(() =>
        root.render(
          <I18nProvider language={language}>
            <Probe props={{ ...options, ...overrides }} />
          </I18nProvider>,
        ),
      );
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
        { suggestions: [`  ${text.prompt} `] },
      ]) {
        render(blocked);
        expect(host.textContent).toBe('before');
      }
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
      const buttons = host.querySelectorAll('button');
      act(() => {
        buttons[0]!.click();
        buttons[1]!.click();
      });
      expect(onGit).toHaveBeenCalledOnce();
      expect(onTasks).toHaveBeenCalledOnce();
      render({});
      expect(host.textContent).toContain(text.draft);
      editor.getText.mockReturnValueOnce('unsaved');
      act(() => host.querySelector('button')!.click());
      expect(editor.insertText).not.toHaveBeenCalled();
      act(() => host.querySelector('button')!.click());
      expect(editor.insertText).toHaveBeenCalledWith(text.prompt);
      act(() => vi.advanceTimersByTime(300000));
      expect(host.textContent).toBe('before');
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  },
);
