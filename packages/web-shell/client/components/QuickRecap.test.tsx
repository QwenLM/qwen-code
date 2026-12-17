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

it('accepts a local agent mention prompt and excludes agent replies and relays', () => {
  const mention = {
    ...user,
    id: 'mention',
    content: '@reviewer please check',
    source: 'agent_mention',
    agentMessage: {
      kind: 'agent_mention' as const,
      mentionedAgentIds: ['agent-1'],
    },
  };
  expect(quickRecap([user, answer, mention])).toEqual({
    request: '@reviewer please check',
    reply: undefined,
    tool: undefined,
  });
  const agentPost = { ...mention, id: 'post', author: { name: 'reviewer' } };
  const relay = {
    ...mention,
    id: 'relay',
    agentMessage: {
      ...mention.agentMessage,
      sentTo: { sessionId: 'kid', workspaceCwd: '/work' },
    },
  };
  const remote = {
    ...mention,
    id: 'remote',
    agentMessage: {
      ...mention.agentMessage,
      remoteTarget: { kind: 'remote' } as never,
    },
  };
  expect(quickRecap([user, answer, agentPost])).toEqual({
    request: user.content,
    reply: answer,
    tool: undefined,
  });
  expect(quickRecap([user, answer, relay]).request).toBe(user.content);
  expect(quickRecap([user, answer, remote]).request).toBe(user.content);
  expect(
    quickRecap([
      user,
      answer,
      {
        ...answer,
        id: 'agent-reply',
        content: 'agent reply',
        agentMessage: { kind: 'agent_message' },
      },
    ]).reply,
  ).toBe(answer);
});

it('keeps attachment-only prompts and labels them', () => {
  const files = [{ name: 'report.pdf', mimeType: 'application/pdf' }];
  expect(
    quickRecap([
      user,
      answer,
      { role: 'user', id: 'files', content: '', files },
    ]),
  ).toEqual({ request: '', reply: undefined, tool: undefined });
  expect(
    quickRecap(
      [user, answer, { role: 'user', id: 'files', content: ' ', files }],
      (count) => `Attached ${count}`,
    ),
  ).toMatchObject({ request: 'Attached 1', reply: undefined });
  expect(
    quickRecap(
      [
        user,
        answer,
        {
          role: 'user',
          id: 'images',
          content: '',
          images: [{ data: 'x', mimeType: 'image/png' }],
        },
      ],
      (count) => `Attached ${count}`,
    ).request,
  ).toBe('Attached 1');
  expect(
    quickRecap([user, answer, { role: 'user', id: 'blank', content: ' ' }])
      .request,
  ).toBe(user.content);
});

it('skips background turns and picks the newest reply and tool', () => {
  const backgroundTurn = {
    turnId: 'bg',
    taskId: 'task',
    kind: 'agent' as const,
    startedAt: 1,
  };
  const secondCall = {
    ...call,
    callId: 'c2',
    toolName: 'write_file',
    status: 'completed' as const,
  };
  const newer = {
    ...answer,
    id: 'newer',
    content: 'newer reply',
    sourceRecordIds: ['newer'],
  };
  expect(
    quickRecap([
      user,
      { ...user, id: 'bg-user', content: 'background prompt', backgroundTurn },
      answer,
      { role: 'tool_group', id: 'tools', tools: [secondCall] },
      newer,
      {
        ...answer,
        id: 'bg-reply',
        content: 'background reply',
        backgroundTurn,
      },
      {
        role: 'tool_group',
        id: 'bg-tools',
        tools: [call],
        backgroundTurn,
      },
    ]),
  ).toEqual({ request: user.content, reply: newer, tool: secondCall });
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

it('excludes projected background tool groups from recent progress', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const projected = transcriptBlocksToDaemonMessages([
    {
      id: 'user',
      kind: 'user',
      text: 'New question',
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    } as DaemonTranscriptBlock,
    {
      id: 'tool',
      kind: 'tool',
      toolCallId: 'read-1',
      toolName: 'read_file',
      title: 'Read',
      status: 'completed',
      preview: { kind: 'generic' },
      clientReceivedAt: 101,
      createdAt: 101,
      updatedAt: 101,
      backgroundTurn,
    } as DaemonTranscriptBlock,
  ]);
  expect(
    projected.find((message) => message.role === 'tool_group'),
  ).toMatchObject({ backgroundTurn });
  expect(quickRecap(projected)).toEqual({
    request: 'New question',
    reply: undefined,
    tool: undefined,
  });
});

it('keeps foreground progress when background and foreground tools interleave', () => {
  const backgroundTurn = {
    turnId: 'auto-4',
    taskId: 'task-4',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const start = {
    id: 'bg-start',
    kind: 'status',
    source: 'background_notification_turn_started',
    text: '',
    clientReceivedAt: 100,
    createdAt: 100,
    updatedAt: 100,
    backgroundTurn,
  } as DaemonTranscriptBlock;
  const tool = (
    id: string,
    toolCallId: string,
    toolName: string,
    turn?: typeof backgroundTurn,
  ) =>
    ({
      id,
      kind: 'tool',
      toolCallId,
      toolName,
      title: 'Tool',
      status: 'completed',
      preview: { kind: 'generic' },
      clientReceivedAt: 101,
      createdAt: 101,
      updatedAt: 101,
      ...(turn ? { backgroundTurn: turn } : {}),
    }) as DaemonTranscriptBlock;
  const foreground = tool('tool-fg', 'read-1', 'read_file');
  const background = tool('tool-bg', 'write-2', 'write_file', backgroundTurn);
  expect(
    quickRecap(
      transcriptBlocksToDaemonMessages([start, foreground, background]),
    ).tool?.callId,
  ).toBe('read-1');
  expect(
    quickRecap(
      transcriptBlocksToDaemonMessages([start, background, foreground]),
    ).tool?.callId,
  ).toBe('read-1');
});

it('excludes projected background permission tool groups from recent progress', () => {
  const backgroundTurn = {
    turnId: 'auto-perm',
    taskId: 'task-perm',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const projected = transcriptBlocksToDaemonMessages(
    [
      {
        id: 'permission-bg',
        kind: 'permission',
        requestId: 'request-bg',
        title: 'Allow write?',
        options: [],
        preview: { kind: 'generic' },
        toolCallId: 'write-bg',
        toolName: 'write_file',
        resolved: 'rejected',
        backgroundTurn,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      } as DaemonTranscriptBlock,
    ],
    { safeToolProjection: true },
  );
  expect(
    projected.find((message) => message.role === 'tool_group'),
  ).toMatchObject({ backgroundTurn });
  expect(quickRecap(projected).tool).toBeUndefined();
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
  expect(returnedReplyRecord([block], 'evicted-tail')).toBeUndefined();
  expect(returnedReplyRecord([], 'evicted-tail')).toBeUndefined();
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
        extra({
          id: 'background-meta',
          sourceRecordIds: ['bg-meta'],
          meta: {
            backgroundTurn: {
              turnId: 'auto-meta',
              taskId: 'task-meta',
              kind: 'agent',
              startedAt: 1,
            },
          },
        }),
      ],
      'tail',
    ),
  ).toBeUndefined();
  const sharedThought = extra({
    id: 'shared-thought',
    kind: 'thought',
    text: 'thinking',
    sourceRecordIds: ['active'],
  });
  const sharedAnswer = extra({
    id: 'shared-answer',
    text: 'thinking answer',
    sourceRecordIds: ['active'],
  });
  expect(
    returnedReplyRecord(
      [
        sharedThought,
        sharedAnswer,
        extra({ id: 'away', text: 'away', sourceRecordIds: ['away-reply'] }),
      ],
      'active',
    ),
  ).toBe('away-reply');
  expect(
    returnedReplyRecord(
      [
        tail,
        extra({ id: 'first', text: 'first', sourceRecordIds: ['first-reply'] }),
        extra({
          id: 'between',
          kind: 'status',
          text: 'note',
          sourceRecordIds: ['note-record'],
        }),
        extra({
          id: 'second',
          text: 'second',
          sourceRecordIds: ['second-reply'],
        }),
      ],
      'tail',
    ),
  ).toBe('second-reply');
  expect(
    returnedReplyRecord(
      [
        tail,
        main,
        extra({
          id: 'status-only',
          kind: 'status',
          text: 'note',
          sourceRecordIds: ['status-record'],
        }),
      ],
      'tail',
    ),
  ).toBe('answer');
  expect(
    returnedReplyRecord(
      [
        tail,
        extra({
          id: 'status-only',
          kind: 'status',
          text: 'note',
          sourceRecordIds: ['status-record'],
        }),
      ],
      'tail',
    ),
  ).toBeUndefined();
  expect(
    returnedReplyRecord(
      [
        tail,
        extra({
          id: 'peer-only',
          kind: 'user',
          text: 'peer',
          sourceRecordIds: ['peer-record'],
        }),
      ],
      'tail',
    ),
  ).toBeUndefined();
  expect(
    returnedReplyRecord(
      [
        tail,
        main,
        extra({
          id: 'nested',
          parentToolCallId: 'parent',
          sourceRecordIds: ['nested-reply'],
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
        extra({ id: 'multi', sourceRecordIds: ['multi-a', 'multi-b'] }),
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
          id: 'author',
          author: { name: 'other' },
          sourceRecordIds: ['author-reply'],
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
        extra({ id: 'blank', text: '   ', sourceRecordIds: ['blank-reply'] }),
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
          id: 'local-prompt',
          promptId: 'local-command:1',
          sourceRecordIds: ['local-prompt-reply'],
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
          id: 'voice',
          text: 'voice reply',
          sourceRecordIds: ['voice-reply'],
          meta: { source: 'realtime_voice' },
        }),
      ],
      'tail',
    ),
  ).toBe('voice-reply');
  expect(
    returnedReplyRecord(
      [
        tail,
        main,
        extra({
          id: 'echo',
          text: 'echo reply',
          sourceRecordIds: ['echo-reply'],
          meta: { source: 'bridge-echo' },
        }),
      ],
      'tail',
    ),
  ).toBe('echo-reply');
  expect(
    returnedReplyRecord(
      [
        tail,
        main,
        extra({
          id: 'bg-meta-start',
          text: 'background started',
          sourceRecordIds: ['bg-meta-start-record'],
          promptId: 'bg-meta',
          meta: {
            backgroundTurn: {
              turnId: 'bg-meta',
              taskId: 'task',
              kind: 'agent',
              startedAt: 1,
            },
          },
        }),
        extra({
          id: 'bg-meta-late',
          sourceRecordIds: ['bg-meta-reply'],
          promptId: 'bg-meta',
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
  const subscribe = vi.fn((_listener: () => void) => unsubscribe);
  let rows: Message[] = [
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
    const t = getTranslator('zh-CN');
    expect(text()).toContain('离开期间有新的助手回复');
    expect(text()).toContain('theme saved');
    expect(text()).toContain(t('quickRecap.request'));
    expect(text()).toContain(user.content);
    expect(text()).toContain(t('quickRecap.recent'));
    expect(text()).toContain(call.toolName);
    expect(text()).toContain('失败');
    expect(text()).not.toContain('private');
    const dialog = document.querySelector('[role=dialog]');
    expect(dialog?.className).toContain('w-80');
    for (const paragraph of dialog?.querySelectorAll('p') ?? []) {
      expect(paragraph.className).toContain('line-clamp-3');
    }
    expect(text()).toContain(t('sidebar.running'));
    const listener = subscribe.mock.calls[0]?.[0];
    expect(listener).toBeTypeOf('function');
    rows = [
      ...rows,
      {
        ...answer,
        id: 'live',
        content: 'live update',
        sourceRecordIds: ['live'],
      },
    ];
    act(() => listener!());
    expect(text()).toContain('live update');
    show('a', false, false, false, 'different');
    expect(text()).toContain(t('quickRecap.reply'));
    expect(text()).not.toContain(t('quickRecap.away'));
    show('a', true);
    expect(text()).toContain('等待批准');
    show('a', true, true);
    expect(text()).toContain(t('capacityChoice.waiting'));
    show('a', false, false, true);
    expect(text()).toContain(t('agentMessage.step.stopped'));
    show('a', true, false, true);
    expect(text()).toContain(t('agentMessage.step.stopped'));
    show('a', false, true, true);
    expect(text()).toContain(t('agentMessage.step.stopped'));
    expect(text()).not.toContain(t('capacityChoice.waiting'));
    show('b');
    expect(text()).toBeUndefined();
    expect(unsubscribe).toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it('maps tool statuses and shows idle state', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await loadLanguage('zh-CN');
  const t = getTranslator('zh-CN');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const subscribe = () => () => {};
  let rows: Message[] = [user, answer];
  const getMessages = () => rows;
  const render = (running: boolean) =>
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <QuickRecap
            className=""
            running={running}
            stopped={false}
            approval={false}
            question={false}
            subscribe={subscribe}
            getMessages={getMessages}
            replyOnReturn="answer"
          />
        </I18nProvider>,
      ),
    );
  try {
    render(true);
    await act(async () => container.querySelector('button')!.click());
    for (const [status, key] of [
      ['completed', 'turnCalls.completed'],
      ['failed', 'tasks.failed'],
      ['pending', 'turnCalls.pending'],
      ['in_progress', 'turnCalls.running'],
      ['unexpected', 'turnCalls.unknown'],
    ] as const) {
      rows = [
        user,
        answer,
        {
          role: 'tool_group',
          id: 'tools',
          tools: [{ ...call, status: status as never }],
        },
      ];
      render(true);
      expect(
        document.querySelector('[role=dialog]')?.textContent ?? '',
      ).toContain(t(key));
    }
    render(false);
    expect(
      document.querySelector('[role=dialog]')?.textContent ?? '',
    ).toContain(t('daemon.connection.status.idle'));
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
