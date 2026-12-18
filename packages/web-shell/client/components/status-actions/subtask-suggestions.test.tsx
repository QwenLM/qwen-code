// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { statusActions, statusLifetime } from './actions';
import { statusMessages, statusPrompt } from './messages';
import { useStatusTail } from './StatusTail';

const now = Date.parse('2026-12-15T02:00:00Z');
const owner = { sessionId: 'parent', workspaceCwd: '/repo' };

function task(
  overrides: Partial<DaemonSessionSubSessionTaskStatus> = {},
): DaemonSessionSubSessionTaskStatus {
  return {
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
    ...overrides,
  };
}

const kinds = (tasks: DaemonSessionSubSessionTaskStatus[], at = now) =>
  statusActions({ ...owner, tasks }, at);

it('offers summary and integration for multiple completed subtasks', () => {
  const completed = task({ label: '  Release   notes ' });
  const other = task({
    id: 'two',
    sessionId: 'child-two',
    label: 'Docs check',
    startTime: now - 200,
    endTime: now - 50,
    runtimeMs: 150,
  });
  const actions = kinds([completed, other]);
  expect(actions.map((action) => action.kind)).toEqual([
    'draft',
    'integration',
  ]);
  expect(actions[0]).toMatchObject({
    expires: now - 50 + statusLifetime,
    completedTasks: ['Release notes', 'Docs check'],
  });
  expect(actions[1]).toMatchObject({
    expires: now - 50 + statusLifetime,
    completedTasks: ['Release notes', 'Docs check'],
  });
  expect(kinds([completed]).map((action) => action.kind)).toEqual(['draft']);
  expect(kinds([completed, other], now + statusLifetime)).toEqual([]);
});

it('excludes remote tasks at the same path and distinguishes duplicate labels', () => {
  const local = task({ label: 'Docs' });
  const failed = task({ id: 'two', label: ' Docs ', status: 'failed' });
  expect(kinds([local, { ...failed, daemonLink: 'remote' }])).toEqual(
    kinds([local]),
  );
  expect(
    kinds([local, failed]).find((action) => action.kind === 'retry'),
  ).toMatchObject({
    completedTasks: ['Docs (one)'],
    failedTasks: ['Docs (two)'],
  });
  const literal = task({ id: 'three', label: 'Docs (two)' });
  expect(
    kinds([local, failed, literal]).find(({ kind }) => kind === 'retry'),
  ).toMatchObject({
    completedTasks: ['Docs (one)', 'Docs (two)'],
    failedTasks: ['Docs (two) #2'],
  });
});

it('offers analysis and retry only for reliable partial failures', () => {
  const completed = task({ label: 'Alpha', endTime: now - 100 });
  const failed = task({
    id: 'two',
    sessionId: 'child-two',
    label: 'Beta',
    status: 'failed',
    endTime: now,
  });
  const partial = kinds([completed, failed]);
  expect(partial.map((action) => action.kind)).toEqual([
    'failed',
    'analyze',
    'retry',
  ]);
  for (const action of partial.slice(1)) {
    expect(action).toMatchObject({
      expires: now - 100 + statusLifetime,
      completedTasks: ['Alpha'],
      failedTasks: ['Beta'],
    });
  }
  expect(kinds([failed]).map((action) => action.kind)).toEqual(['failed']);
  expect(
    kinds([completed, failed, task({ status: 'running' })]).map(
      (action) => action.kind,
    ),
  ).toEqual(['failed']);
  expect(
    kinds([completed, task({ status: 'failed', lostContact: true })]),
  ).toEqual([]);
  expect(
    kinds([{ ...completed, endTime: now - statusLifetime - 1 }, failed]).map(
      (action) => action.kind,
    ),
  ).toEqual(['failed']);
  expect(kinds([completed, failed], now + statusLifetime)).toEqual([]);
});

it('isolates tasks by workspace and falls back to real task ids', () => {
  expect(kinds([task({ workspaceCwd: '/other', label: 'Elsewhere' })])).toEqual(
    [],
  );
  const local = task({ label: 'Local' });
  const remote = task({
    id: 'two',
    sessionId: 'child-two',
    workspaceCwd: '/other',
    label: 'Elsewhere',
    status: 'failed',
  });
  const actions = kinds([local, remote]);
  expect(actions.map((action) => action.kind)).toEqual(['draft']);
  expect(actions[0]?.completedTasks).toEqual(['Local']);
  expect(
    kinds([task({ label: ' \n\t ', id: 'real-id', sessionId: 'real' })])[0]
      ?.completedTasks,
  ).toEqual(['real-id']);
});

it.each(WEB_SHELL_LANGUAGES)(
  'builds localized deterministic subtask prompts in %s',
  (language) => {
    const text = statusMessages[language];
    expect(
      statusPrompt(text, { kind: 'draft', completedTasks: ['Alpha'] }),
    ).toBe(text.prompt);
    const summary = statusPrompt(text, {
      kind: 'draft',
      completedTasks: ['Alpha', 'Beta'],
    });
    expect(summary).toContain(text.prompt);
    expect(summary).toContain(text.completedList);
    expect(summary).toContain('- Alpha');
    expect(summary).toContain('- Beta');
    const integration = statusPrompt(text, {
      kind: 'integration',
      completedTasks: ['Alpha', 'Beta'],
    });
    expect(integration).toContain(text.integrationPrompt);
    expect(integration).toContain(text.completedList);
    expect(integration).not.toContain(text.failedList);
    const analyze = statusPrompt(text, {
      kind: 'analyze',
      completedTasks: ['Alpha'],
      failedTasks: ['Beta'],
    });
    expect(analyze).toContain(text.analyzePrompt);
    expect(analyze).toContain(text.completedList);
    expect(analyze).toContain(text.failedList);
    expect(analyze).toContain('- Alpha');
    expect(analyze).toContain('- Beta');
    const retry = statusPrompt(text, {
      kind: 'retry',
      completedTasks: ['Alpha'],
      failedTasks: ['Beta'],
    });
    expect(retry).toContain(text.retryPrompt);
    expect(retry).toContain(text.failedList);
    expect(retry).not.toBe(analyze);
    expect(
      statusPrompt(text, { kind: 'integration', completedTasks: [] }),
    ).toBe(text.integrationPrompt);
  },
);

it('keeps subtask prompts explicit about no assumed commits in English', () => {
  const text = statusMessages.en;
  for (const kind of ['integration', 'analyze'] as const) {
    expect(statusPrompt(text, { kind, completedTasks: ['Alpha'] })).toContain(
      'without assuming any commits or changes exist',
    );
  }
  expect(
    statusPrompt(text, {
      kind: 'retry',
      completedTasks: ['Alpha'],
      failedTasks: ['Beta'],
    }),
  ).toContain('Do not assume earlier attempts created commits or changes');
});

it('fills drafts from completed and partial subtasks without sending', () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const host = document.createElement('div');
  const root = createRoot(host);
  const editor = { getText: vi.fn(() => ''), insertText: vi.fn() };
  const expand = vi.fn();
  const onTasks = vi.fn();
  const onGit = vi.fn();
  const base = {
    ...owner,
    language: 'en' as const,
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
    expand,
    onGit,
    onTasks,
    git: undefined,
    summary: undefined,
  };
  function Probe({ props }: { props: Parameters<typeof useStatusTail>[0] }) {
    const { leadingTail, hasStatusActions } = useStatusTail(props);
    return <div data-priority={hasStatusActions}>{leadingTail}</div>;
  }
  const render = (overrides: Partial<Parameters<typeof useStatusTail>[0]>) => {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <Probe props={{ ...base, ...overrides }} />
        </I18nProvider>,
      ),
    );
  };
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find(
      (candidate) => candidate.textContent === name,
    );
  const text = statusMessages.en;
  const completed = task({ label: 'Alpha' });
  const other = task({
    id: 'two',
    sessionId: 'child-two',
    label: 'Beta',
  });
  try {
    render({ tasks: [completed, other] });
    expect(button(text.draft)).toBeDefined();
    expect(button(text.integration)).toBeDefined();
    expect(
      button(text.integration)!.querySelector('.lucide-list-checks'),
    ).not.toBeNull();
    expect(button(text.analyze)).toBeUndefined();
    expect(button(text.retry)).toBeUndefined();
    act(() => button(text.integration)!.click());
    expect(editor.insertText).toHaveBeenLastCalledWith(
      statusPrompt(text, {
        kind: 'integration',
        completedTasks: ['Alpha', 'Beta'],
      }),
    );
    expect(expand).toHaveBeenCalledOnce();
    expect(onTasks).not.toHaveBeenCalled();
    render({ tasks: [completed, other], empty: false });
    expect(host.textContent).toBe('before');
    render({ tasks: [completed, other] });
    editor.getText.mockReturnValueOnce('keep draft');
    act(() => button(text.draft)!.click());
    expect(editor.insertText).toHaveBeenCalledOnce();

    const failed = task({
      id: 'two',
      sessionId: 'child-two',
      label: 'Beta',
      status: 'failed',
    });
    render({ tasks: [completed, failed] });
    expect(button(text.failed)).toBeDefined();
    expect(button(text.analyze)).toBeDefined();
    expect(button(text.retry)).toBeDefined();
    expect(
      button(text.analyze)!.querySelector('.lucide-list-x'),
    ).not.toBeNull();
    expect(button(text.retry)!.querySelector('.lucide-list-x')).not.toBeNull();
    expect(button(text.draft)).toBeUndefined();
    act(() => button(text.analyze)!.click());
    expect(editor.insertText).toHaveBeenLastCalledWith(
      statusPrompt(text, {
        kind: 'analyze',
        completedTasks: ['Alpha'],
        failedTasks: ['Beta'],
      }),
    );
    act(() => button(text.retry)!.click());
    expect(editor.insertText).toHaveBeenLastCalledWith(
      statusPrompt(text, {
        kind: 'retry',
        completedTasks: ['Alpha'],
        failedTasks: ['Beta'],
      }),
    );
    act(() => button(text.failed)!.click());
    expect(onTasks).toHaveBeenCalledOnce();
    render({
      tasks: [completed, failed],
      showTasks: false,
    });
    expect(host.textContent).toBe('before');
    render({ tasks: [completed, failed] });
    act(() => vi.advanceTimersByTime(statusLifetime));
    expect(host.textContent).toBe('before');
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
