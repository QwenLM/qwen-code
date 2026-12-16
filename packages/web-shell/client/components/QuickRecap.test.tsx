// @vitest-environment jsdom
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { transcriptBlocksToDaemonMessages } from '../adapters/transcriptToMessages';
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
      { ...user, source: 'slash_command', content: 'command' },
      { ...user, author: { name: 'other' }, content: 'agent' },
      { ...user, id: 'blank-user', content: '   ' },
      {
        ...answer,
        id: 'blank-answer',
        content: '\n',
        sourceRecordIds: ['blank'],
      },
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
  expect(quickRecap([{ ...user, content: '😀'.repeat(280) }]).request).toBe(
    '😀'.repeat(280),
  );
});

it('keeps ordinary live echoes, voice records and forwarded requests', () => {
  const forwarded = {
    type: 'source' as const,
    sessionId: 'parent',
    workspaceCwd: '/work',
  };
  expect(
    quickRecap([user, { ...user, source: 'bridge-echo', content: 'peer goal' }])
      .request,
  ).toBe('peer goal');
  expect(
    quickRecap([
      { ...user, source: 'realtime_voice', content: 'voice ask' },
      {
        ...answer,
        source: 'realtime_voice',
        content: 'voice reply',
        sourceRecordIds: ['voice-reply'],
      },
    ]),
  ).toMatchObject({
    request: 'voice ask',
    reply: { content: 'voice reply' },
  });
  expect(
    quickRecap([{ ...user, sentFrom: forwarded, content: 'forwarded task' }])
      .request,
  ).toBe('forwarded task');
  const projected = transcriptBlocksToDaemonMessages([
    {
      id: 'peer-echo',
      kind: 'user',
      text: 'peer prompt',
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
      meta: { source: 'bridge-echo' },
    } as DaemonTranscriptBlock,
  ]);
  expect(quickRecap(projected).request).toBe('peer prompt');
});

it('requires a unique durable boundary and ordinary assistant evidence beyond it', () => {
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
  ).toBe('answer');
  expect(
    returnedReplyRecord(
      [tail, { ...block, sourceRecordIds: undefined }],
      'tail',
    ),
  ).toBeUndefined();
  const main = { ...block, id: 'main', sourceRecordIds: ['answer'] };
  const extra = (overrides: Record<string, unknown>) =>
    ({ ...block, ...overrides }) as DaemonTranscriptBlock;
  expect(
    returnedReplyRecord(
      [
        tail,
        main,
        extra({
          id: 'agent',
          sourceRecordIds: ['agent-reply'],
          meta: {
            qwenAgentMessage: {
              kind: 'agent_message',
              author: { agentId: 'a1', name: 'agent' },
            },
          },
        }),
      ],
      'tail',
    ),
  ).toBe('answer');
  expect(
    returnedReplyRecord(
      [
        tail,
        main,
        extra({
          id: 'local',
          sourceRecordIds: ['local-reply'],
          meta: { localCommandId: 'local-command:1' },
        }),
      ],
      'tail',
    ),
  ).toBe('answer');
  expect(
    returnedReplyRecord(
      [
        tail,
        main,
        extra({
          id: 'bg',
          sourceRecordIds: ['bg-reply'],
          backgroundTurn: {
            turnId: 'bg-turn',
            taskId: 'task',
            kind: 'agent',
            startedAt: 1,
          },
        }),
      ],
      'tail',
    ),
  ).toBe('answer');
  expect(
    returnedReplyRecord(
      [
        tail,
        main,
        extra({
          id: 'sourced',
          sourceRecordIds: ['sourced-reply'],
          meta: { source: 'slash_command' },
        }),
      ],
      'tail',
    ),
  ).toBe('answer');
  expect(
    returnedReplyRecord(
      [
        tail,
        main,
        extra({
          id: 'notice',
          sourceRecordIds: ['notice-reply'],
          meta: {
            contextCompressionNotice: {
              phase: 'notice',
              instructionsLimit: 10,
            },
          },
        }),
      ],
      'tail',
    ),
  ).toBe('answer');
  expect(
    returnedReplyRecord(
      [
        tail,
        main,
        extra({
          id: 'bg-start',
          kind: 'status',
          text: 'background started',
          sourceRecordIds: ['bg-start-record'],
          promptId: 'bg-turn',
          backgroundTurn: {
            turnId: 'bg-turn',
            taskId: 'task',
            kind: 'agent',
            startedAt: 1,
          },
        }),
        extra({
          id: 'bg-late',
          sourceRecordIds: ['bg-late-reply'],
          promptId: 'bg-turn',
        }),
      ],
      'tail',
    ),
  ).toBe('answer');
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
    replyOnReturn = 'answer',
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
            replyOnReturn={replyOnReturn}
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
    const dialog = document.querySelector('[role=dialog]');
    expect(dialog?.className).toContain('w-80');
    for (const paragraph of dialog?.querySelectorAll('p') ?? []) {
      expect(paragraph.className).toContain('line-clamp-3');
    }
    const t = getTranslator('zh-CN');
    expect(text()).toContain(t('sidebar.running'));
    show('a', false, false, false, 'different');
    expect(text()).toContain(t('quickRecap.reply'));
    expect(text()).not.toContain(t('quickRecap.away'));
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

it('withholds away for multi-record replies and labels cancelled tools', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await loadLanguage('zh-CN');
  const t = getTranslator('zh-CN');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const subscribe = () => () => {};
  const multiRows: Message[] = [
    user,
    { ...answer, sourceRecordIds: ['answer', 'extra'] },
    {
      role: 'tool_group',
      id: 'cancelled-tools',
      tools: [{ ...call, wasCancelled: true }],
    },
  ];
  try {
    await act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <QuickRecap
            className=""
            running
            stopped={false}
            approval={false}
            question={false}
            subscribe={subscribe}
            getMessages={() => multiRows}
            replyOnReturn="answer"
          />
        </I18nProvider>,
      ),
    );
    await act(async () => container.querySelector('button')!.click());
    const text = document.querySelector('[role=dialog]')?.textContent ?? '';
    expect(text).toContain(t('quickRecap.reply'));
    expect(text).not.toContain(t('quickRecap.away'));
    expect(text).toContain(t('turnCalls.cancelled'));
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
