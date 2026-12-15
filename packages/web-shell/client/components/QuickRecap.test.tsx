// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';
import { returnedReplyRecord } from '../hooks/useRecentSession';
import { getTranslator, I18nProvider, loadLanguage } from '../i18n';
import { QuickRecap, quickRecap } from './QuickRecap';

const user = { role: 'user', id: 'a', content: 'check settings' } as const;
const answer = {
  role: 'assistant' as const,
  id: 'b',
  content: 'theme saved',
  sourceRecordIds: ['answer'],
};
const call = {
  callId: 'c',
  toolName: 'read_file',
  status: 'failed',
  rawOutput: 'private',
} as const;

it('excludes injected, nested, local and unfinished content', () => {
  expect(
    quickRecap([
      user,
      answer,
      { ...user, source: 'cron', content: 'schedule' },
      { ...user, source: 'background_notification', content: 'notification' },
      { ...user, source: 'goal_runtime', content: 'goal' },
      { ...user, author: { name: 'other' }, content: 'agent' },
      { ...answer, parentToolCallId: 'parent', content: 'nested' },
      { ...answer, localCommandId: 'cmd', content: 'local' },
      { ...answer, source: 'slash_command', content: 'local' },
      { ...answer, isStreaming: true, content: 'partial' },
      { role: 'thinking', id: 'thought', content: 'private' },
      {
        role: 'tool_group',
        id: 'tools',
        tools: [
          call,
          { ...call, parentToolCallId: 'parent', toolName: 'nested' },
        ],
      },
    ]),
  ).toEqual({ request: user.content, reply: answer, tool: call });
  expect(quickRecap([answer, user]).reply).toBeUndefined();
  expect(quickRecap([{ ...user, content: '😀'.repeat(300) }]).request).toBe(
    '😀'.repeat(280) + '…',
  );
});

it('requires a unique durable boundary and settled evidence beyond it', () => {
  const block = {
    id: 'b',
    kind: 'assistant',
    text: 'answer',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    sourceRecordIds: ['answer'],
  } as const;
  const tail = { ...block, sourceRecordIds: ['tail'] };
  expect(returnedReplyRecord([tail, block], 'tail')).toBe('answer');
  expect(returnedReplyRecord([tail, block], undefined)).toBeUndefined();
  expect(returnedReplyRecord([block, tail], 'tail')).toBeUndefined();
  expect(returnedReplyRecord([tail, block, tail], 'tail')).toBeUndefined();
  expect(
    returnedReplyRecord([tail, { ...block, streaming: true }], 'tail'),
  ).toBeUndefined();
  expect(
    returnedReplyRecord(
      [tail, { ...block, sourceRecordIds: undefined }],
      'tail',
    ),
  ).toBeUndefined();
});

it('localizes every recap label', async () => {
  for (const [locale, title] of [
    ['en', 'Quick recap'],
    ['zh-CN', '快速回顾'],
    ['zh-TW', '快速回顧'],
    ['ru', 'Краткий обзор'],
    ['ar', 'ملخص سريع'],
  ] as const) {
    await loadLanguage(locale);
    const t = getTranslator(locale);
    expect(t('quickRecap.title')).toBe(title);
    for (const key of [
      'quickRecap.request',
      'quickRecap.reply',
      'quickRecap.recent',
      'quickRecap.away',
    ] as const) {
      expect(t(key)).not.toBe(key);
      if (locale !== 'en') expect(t(key)).not.toBe(getTranslator('en')(key));
    }
  }
});

afterEach(() => vi.unstubAllGlobals());
it('reads only on demand, tracks approval and unmounts across sessions', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await loadLanguage('zh-CN');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const unsubscribe = vi.fn();
  const subscribe = vi.fn(() => unsubscribe);
  const rows: Message[] = [
    user,
    answer,
    { role: 'tool_group', id: 'tools', tools: [call] },
  ];
  const getMessages = vi.fn(() => rows);
  const show = (
    id: string,
    approval = false,
    question = false,
    stopped = false,
  ) =>
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <QuickRecap
            key={id}
            className=""
            running
            stopped={stopped}
            approval={approval}
            question={question}
            subscribe={subscribe}
            getMessages={getMessages}
            replyOnReturn="answer"
          />
        </I18nProvider>,
      ),
    );
  const text = () => document.querySelector('[role=dialog]')?.textContent;
  try {
    show('a');
    expect(getMessages).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    await act(async () => container.querySelector('button')!.click());
    expect(text()).toContain('离开期间有新的助手回复');
    expect(text()).toContain('theme saved');
    expect(text()).toContain('失败');
    expect(text()).not.toContain('private');
    const t = getTranslator('zh-CN');
    expect(text()).toContain(t('sidebar.running'));
    show('a', true);
    expect(text()).toContain('等待批准');
    show('a', true, true);
    expect(text()).toContain(t('capacityChoice.waiting'));
    show('a', false, false, true);
    expect(text()).toContain(t('agentMessage.step.stopped'));
    show('b');
    expect(text()).toBeUndefined();
    expect(unsubscribe).toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
