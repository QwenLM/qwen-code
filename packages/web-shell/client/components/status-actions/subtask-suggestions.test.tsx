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
import {
  WEB_SHELL_LANGUAGES,
  type WebShellLanguage,
} from '../../i18n-language';
import { statusActions, statusLifetime } from './actions';
import { statusMessages, statusPrompt } from './messages';
import { useStatusTail } from './StatusTail';
import { ComposerTaskChips } from '../ComposerTaskChips';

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
  const failed = task({
    id: 'two',
    sessionId: 'child-two',
    label: ' Docs ',
    status: 'failed',
  });
  expect(kinds([local, { ...failed, daemonLink: 'remote' }])).toEqual(
    kinds([local]),
  );
  expect(
    kinds([local, failed]).find((action) => action.kind === 'retry'),
  ).toMatchObject({
    completedTasks: ['Docs (one)'],
    failedTasks: ['Docs (two)'],
  });
  const literal = task({
    id: 'three',
    sessionId: 'child-three',
    label: 'Docs (two)',
  });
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
    kinds([
      completed,
      {
        ...failed,
        id: 'stale-failed',
        sessionId: 'child-stale-failed',
        startTime: now - statusLifetime - 200,
        endTime: now - statusLifetime - 1,
      },
    ]),
  ).toEqual([]);
  expect(
    kinds([
      completed,
      {
        ...failed,
        id: 'unfinished-failed',
        sessionId: 'child-unfinished-failed',
        endTime: undefined,
      },
    ]),
  ).toEqual([]);
  expect(
    kinds([
      {
        ...completed,
        startTime: now - statusLifetime - 101,
        endTime: now - statusLifetime - 1,
      },
      failed,
    ]).map((action) => action.kind),
  ).toEqual(['failed']);
  expect(
    kinds([{ ...completed, startTime: now + 1, endTime: now }, failed]).map(
      (action) => action.kind,
    ),
  ).toEqual(['failed']);
  expect(kinds([completed, failed], now + statusLifetime)).toEqual([]);
});

it('keeps full-batch synthesis and only hides acknowledged failure entries', () => {
  const completedA = task({
    id: 'a',
    sessionId: 'child-a',
    label: 'Alpha',
    endTime: now - 100,
  });
  const completedB = task({
    id: 'b',
    sessionId: 'child-b',
    label: 'Beta',
    endTime: now - 50,
  });
  const failed = task({
    id: 'c',
    sessionId: 'child-c',
    label: 'Gamma',
    status: 'failed',
    endTime: now,
  });
  const lost = task({
    id: 'd',
    sessionId: 'child-d',
    label: 'Delta',
    status: 'failed',
    lostContact: true,
    endTime: now,
  });
  const all = [completedA, completedB, failed, lost];
  expect(
    statusActions({ ...owner, tasks: all }, now).map((action) => action.kind),
  ).toEqual(['failed']);
  expect(
    statusActions(
      { ...owner, tasks: all, acknowledgedTasks: new Set([lost]) },
      now,
    ).map((action) => action.kind),
  ).toEqual(['failed']);
  expect(
    statusActions(
      { ...owner, tasks: all, acknowledgedTasks: new Set([lost, failed]) },
      now,
    ),
  ).toEqual([]);
});

it('does not synthesize completed drafts after acknowledging a settled failure', () => {
  const completed = task({
    id: 'done',
    sessionId: 'child-done',
    label: 'Alpha',
    endTime: now - 100,
  });
  const failed = task({
    id: 'failed',
    sessionId: 'child-failed',
    label: 'Beta',
    status: 'failed',
    endTime: now,
  });
  expect(
    statusActions({ ...owner, tasks: [completed, failed] }, now).map(
      (action) => action.kind,
    ),
  ).toEqual(['failed', 'analyze', 'retry']);
  expect(
    statusActions(
      {
        ...owner,
        tasks: [completed, failed],
        acknowledgedTasks: new Set([failed]),
      },
      now,
    ),
  ).toEqual([]);
});

it('keeps aggregate drafts unavailable after acknowledging an interrupted task', () => {
  const completed = task({
    id: 'done',
    sessionId: 'child-done',
    label: 'Alpha',
    endTime: now - 100,
  });
  const interrupted = task({
    id: 'stopped',
    sessionId: 'child-stopped',
    label: 'Beta',
    status: 'interrupted',
    endTime: now,
  });
  expect(
    statusActions({ ...owner, tasks: [completed, interrupted] }, now),
  ).toEqual([]);
  expect(
    statusActions(
      {
        ...owner,
        tasks: [completed, interrupted],
        acknowledgedTasks: new Set([interrupted]),
      },
      now,
    ),
  ).toEqual([]);
});

it('retains duplicate-name disambiguation for pending retry targets', () => {
  const completed = task({ label: 'Alpha', endTime: now - 100 });
  const qaA = task({
    id: 'qa-a',
    sessionId: 'child-a',
    label: 'QA',
    status: 'failed',
    endTime: now,
  });
  const qaB = task({
    id: 'qa-b',
    sessionId: 'child-b',
    label: 'QA',
    status: 'failed',
    endTime: now,
  });
  const actions = statusActions(
    {
      ...owner,
      tasks: [completed, qaA, qaB],
      acknowledgedTasks: new Set([qaA]),
    },
    now,
  );
  expect(actions.map((action) => action.kind)).toEqual([
    'failed',
    'analyze',
    'retry',
  ]);
  expect(actions.find((action) => action.kind === 'retry')).toMatchObject({
    completedTasks: ['Alpha'],
    failedTasks: ['QA (qa-b)'],
  });
  expect(
    statusActions(
      {
        ...owner,
        tasks: [completed, qaA, qaB],
        acknowledgedTasks: new Set([qaA, qaB]),
      },
      now,
    ),
  ).toEqual([]);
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

const noAssumedCommitsByLanguage: Record<
  WebShellLanguage,
  { inspect: string; retry: string }
> = {
  en: {
    inspect: 'without assuming any commits or changes exist',
    retry: 'Do not assume earlier attempts created commits or changes',
  },
  'zh-CN': {
    inspect: '在不假定已存在提交或改动的前提下',
    retry: '不要假定之前的尝试已经产生提交或改动',
  },
  'zh-TW': {
    inspect: '在不假定已存在提交或變更的前提下',
    retry: '不要假定先前的嘗試已經產生提交或變更',
  },
  ru: {
    inspect: 'не предполагая наличия коммитов или изменений',
    retry:
      'Не предполагай, что предыдущие попытки создали коммиты или изменения',
  },
  ar: {
    inspect: 'دون افتراض وجود التزامات أو تغييرات',
    retry: 'لا تفترض أن المحاولات السابقة أنشأت التزامات أو تغييرات',
  },
  ja: {
    inspect: 'コミットや変更が存在すると仮定せずに',
    retry: '以前の試行でコミットや変更が作成されたとは仮定せず',
  },
};

it.each(WEB_SHELL_LANGUAGES)(
  'builds localized deterministic subtask prompts in %s',
  (language) => {
    const text = statusMessages[language];
    const guard = noAssumedCommitsByLanguage[language];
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
    expect(integration).toContain(guard.inspect);
    expect(integration).toContain(text.completedList);
    expect(integration).not.toContain(text.failedList);
    const analyze = statusPrompt(text, {
      kind: 'analyze',
      completedTasks: ['Alpha'],
      failedTasks: ['Beta'],
    });
    expect(analyze).toContain(text.analyzePrompt);
    expect(analyze).toContain(guard.inspect);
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
    expect(retry).toContain(guard.retry);
    expect(retry).toContain(text.failedList);
    expect(retry).not.toBe(analyze);
    expect(
      statusPrompt(text, { kind: 'integration', completedTasks: [] }),
    ).toBe(text.integrationPrompt);
  },
);

it('builds exact English subtask prompt text and task lists', () => {
  const text = statusMessages.en;
  expect(
    statusPrompt(text, {
      kind: 'integration',
      completedTasks: ['Alpha', 'Beta'],
    }),
  ).toBe(`${text.integrationPrompt}\n${text.completedList}\n- Alpha\n- Beta`);
  expect(
    statusPrompt(text, {
      kind: 'retry',
      completedTasks: ['Alpha'],
      failedTasks: ['Beta'],
    }),
  ).toBe(
    `${text.retryPrompt}\n${text.completedList}\n- Alpha\n${text.failedList}\n- Beta`,
  );
  expect(statusPrompt(text, { kind: 'integration' })).toBe(
    text.integrationPrompt,
  );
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
    const { leadingTail, intents, hasStatusActions } = useStatusTail(props);
    return (
      <div data-priority={hasStatusActions}>
        <div data-tail>{leadingTail}</div>
        <div data-composer>
          <ComposerTaskChips
            tasks={[]}
            includeAgents
            onSelectTask={vi.fn()}
            intents={intents}
          />
        </div>
      </div>
    );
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
  const tail = () => host.querySelector('[data-tail]')!;
  const composer = () => host.querySelector('[data-composer]')!;
  const button = (name: string, scope: ParentNode = host) =>
    [...scope.querySelectorAll('button')].find(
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
    expect(button(text.draft, tail())).toBeDefined();
    expect(button(text.integration, tail())).toBeDefined();
    expect(composer().childElementCount).toBe(0);
    expect(
      button(text.integration, tail())!.querySelector('.lucide-list-checks'),
    ).not.toBeNull();
    expect(button(text.analyze)).toBeUndefined();
    expect(button(text.retry)).toBeUndefined();
    act(() => button(text.integration, tail())!.click());
    expect(editor.insertText).toHaveBeenLastCalledWith(
      statusPrompt(text, {
        kind: 'integration',
        completedTasks: ['Alpha', 'Beta'],
      }),
    );
    expect(expand).toHaveBeenCalledOnce();
    expect(onTasks).not.toHaveBeenCalled();
    render({ tasks: [completed, other], empty: false });
    expect(tail().textContent).toBe('before');
    expect(composer().childElementCount).toBe(0);
    render({ tasks: [completed, other] });
    editor.getText.mockReturnValueOnce('keep draft');
    act(() => button(text.draft, tail())!.click());
    expect(editor.insertText).toHaveBeenCalledOnce();

    const failed = task({
      id: 'two',
      sessionId: 'child-two',
      label: 'Beta',
      status: 'failed',
    });
    render({ tasks: [completed, failed] });
    expect(button(text.failed, composer())).toBeDefined();
    expect(button(text.failed, tail())).toBeUndefined();
    expect(button(text.analyze, tail())).toBeDefined();
    expect(button(text.retry, tail())).toBeDefined();
    expect(button(text.analyze, composer())).toBeUndefined();
    expect(button(text.retry, composer())).toBeUndefined();
    expect(
      tail().querySelector(`button[aria-label="${text.dismiss}"]`),
    ).toBeNull();
    expect(
      composer().querySelector(`button[aria-label="${text.dismiss}"]`),
    ).not.toBeNull();
    expect(
      button(text.analyze, tail())!.querySelector('.lucide-list-x'),
    ).not.toBeNull();
    expect(
      button(text.retry, tail())!.querySelector('.lucide-list-x'),
    ).not.toBeNull();
    expect(button(text.draft)).toBeUndefined();
    act(() => button(text.analyze, tail())!.click());
    expect(editor.insertText).toHaveBeenLastCalledWith(
      statusPrompt(text, {
        kind: 'analyze',
        completedTasks: ['Alpha'],
        failedTasks: ['Beta'],
      }),
    );
    act(() => button(text.retry, tail())!.click());
    expect(editor.insertText).toHaveBeenLastCalledWith(
      statusPrompt(text, {
        kind: 'retry',
        completedTasks: ['Alpha'],
        failedTasks: ['Beta'],
      }),
    );
    act(() => button(text.failed, composer())!.click());
    expect(onTasks).toHaveBeenCalledOnce();
    render({ tasks: [completed, failed], empty: false });
    expect(tail().textContent).toBe('before');
    expect(button(text.failed, composer())).toBeDefined();
    render({
      tasks: [completed, failed],
      showTasks: false,
    });
    expect(tail().textContent).toBe('before');
    expect(composer().childElementCount).toBe(0);
    render({
      tasks: [completed, failed],
      showTasks: true,
      onTasks: undefined,
    });
    expect(tail().textContent).toBe('before');
    expect(composer().childElementCount).toBe(0);
    render({
      tasks: [completed, other],
      showTasks: false,
      onTasks: undefined,
    });
    expect(button(text.draft, tail())).toBeDefined();
    expect(button(text.integration, tail())).toBeDefined();

    editor.insertText.mockClear();
    expand.mockClear();
    vi.setSystemTime(now + statusLifetime);
    act(() => button(text.integration, tail())!.click());
    expect(editor.insertText).not.toHaveBeenCalled();
    expect(expand).not.toHaveBeenCalled();
    vi.setSystemTime(now);

    render({ tasks: [completed, other], editorRef: { current: null } });
    act(() => button(text.integration, tail())!.click());
    expect(expand).not.toHaveBeenCalled();

    render({ tasks: [completed, failed] });
    act(() =>
      composer()
        .querySelector<HTMLButtonElement>(
          `button[aria-label="${text.dismiss}"]`,
        )!
        .click(),
    );
    expect(tail().textContent).toBe('before');
    expect(composer().childElementCount).toBe(0);
    render({ sessionKey: 'b', tasks: [completed, failed] });
    expect(button(text.failed, composer())).toBeDefined();
    expect(button(text.analyze, tail())).toBeDefined();
    act(() => vi.advanceTimersByTime(statusLifetime));
    expect(tail().textContent).toBe('before');
    expect(composer().childElementCount).toBe(0);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
