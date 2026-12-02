import { describe, expect, it } from 'vitest';
import {
  createDaemonToolPreview,
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonShellTranscriptBlock,
  DaemonStatusTranscriptBlock,
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
  DaemonUserShellTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { extractTodosFromToolCall } from '../utils/todos.js';
import { groupParallelAgents } from './parallelAgentGrouping.js';
import {
  assistantBlockRendersAsSystemNotice,
  transcriptBlocksToDaemonMessages,
} from './transcriptToMessages.js';
import {
  getToolDescription,
  isMachineToolDescription,
} from '../components/messages/toolFormatting';
import { modReplyRows } from '../components/messages/mod-rows';

it('keeps title provenance across status-only ACP updates, never across replacement titles', () => {
  let state = createDaemonTranscriptState();
  const emit = (update: Record<string, unknown>) => {
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: { sessionId: 'test', update: { toolCallId: 'edit', ...update } },
      }),
    );
  };
  const expectTitle = (title: string, titleIsMachine: boolean | undefined) => {
    for (const safeToolProjection of [false, true]) {
      const messages = transcriptBlocksToDaemonMessages(state.blocks, {
        safeToolProjection,
      });
      expect(messages).toMatchObject([{ tools: [{ title, titleIsMachine }] }]);
      const message = messages[0];
      if (message?.role !== 'tool_group')
        throw new Error('Missing tool message');
      const tool = message.tools[0]!;
      expect(isMachineToolDescription(tool, getToolDescription(tool))).toBe(
        titleIsMachine === true,
      );
    }
  };

  const title = 'Edit: Create مجلد/ملف.ts';
  emit({
    sessionUpdate: 'tool_call',
    title,
    rawInput: { file_path: 'مجلد/ملف.ts' },
    _meta: { toolName: 'edit', titleIsMachine: true },
  });
  expectTitle(title, true);
  emit({
    sessionUpdate: 'tool_call_update',
    status: 'in_progress',
    _meta: { titleIsMachine: false },
  });
  expectTitle(title, true);
  emit({
    sessionUpdate: 'tool_call_update',
    title,
    _meta: { titleIsMachine: false },
  });
  expectTitle(title, false);
  emit({ sessionUpdate: 'tool_call_update', title: 'شرح رصد المشروع' });
  expectTitle('شرح رصد المشروع', undefined);
});

it('does not replace a canonical title with permission display metadata', () => {
  const title = 'Edit: Create مجلد/ملف.ts';
  const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
    {
      type: 'tool.update',
      toolCallId: 'edit',
      toolName: 'edit',
      title,
      titleIsMachine: true,
    },
    {
      type: 'permission.request',
      requestId: 'approval',
      title: 'Create مجلد/ملف.ts',
      options: [],
      toolCall: {
        toolCallId: 'edit',
        title: 'Create مجلد/ملف.ts',
        _meta: { toolName: 'edit' },
      },
    },
    { type: 'permission.resolved', requestId: 'approval', outcome: 'accepted' },
  ]);
  for (const safeToolProjection of [false, true]) {
    expect(
      transcriptBlocksToDaemonMessages(state.blocks, { safeToolProjection }),
    ).toMatchObject([{ tools: [{ title, titleIsMachine: true }] }]);
  }
});

it('preserves marked quota data when projecting a terminal error', () => {
  const subscriptionQuota = { type: 'subscription_quota', memberType: 'pro' };
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState(),
    normalizeDaemonEvent({
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session',
        message: 'quota fallback',
        subscriptionQuota,
      },
    }),
  );
  expect(transcriptBlocksToDaemonMessages(state.blocks)).toContainEqual(
    expect.objectContaining({
      role: 'system',
      variant: 'error',
      data: { subscriptionQuota },
    }),
  );
});

function textBlock(
  id: string,
  kind: 'user' | 'assistant' | 'thought',
  text: string,
  createdAt: number,
  streaming = false,
  overrides: Partial<DaemonTextTranscriptBlock> = {},
): DaemonTextTranscriptBlock {
  return {
    id,
    kind,
    text,
    streaming,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

it.each([true, false])(
  'retains queue overflow summaries with background provenance: %s',
  (withBackground) => {
    const text =
      'Dropped 1 background notification (queue full): 1 shell result (shell-0).';
    const backgroundTurn = {
      turnId: 'automatic-1',
      taskId: 'shell-1',
      kind: 'shell',
      startedAt: 100,
    };
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
            _meta: {
              source: 'background_notification',
              qwenDiscreteMessage: true,
              backgroundTask: { kind: 'queue', status: 'dropped' },
              ...(withBackground ? { backgroundTurn } : {}),
            },
          },
        },
      }),
    );
    expect(transcriptBlocksToDaemonMessages(state.blocks)).toContainEqual(
      expect.objectContaining({
        role: 'system',
        source: 'background_notification',
        content: text,
        data: { kind: 'queue', status: 'dropped' },
      }),
    );
  },
);

it('preserves literal slash-command output and artifact references when a directory resembles insight JSON', () => {
  const workspacePath = '{"insight_ready":{"path":"fixture"}}/export.md';
  const descriptor = {
    kind: 'file',
    storage: 'workspace',
    title: 'export.md',
    workspacePath,
  };
  const text = `Session exported to Markdown: ${workspacePath}`;
  const block = {
    ...textBlock('export-result', 'assistant', text, 1),
    meta: { source: 'slash_command', sessionArtifacts: [descriptor] },
  };
  const messages = transcriptBlocksToDaemonMessages([block]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    role: 'assistant',
    content: text,
    // Not the model's reply, so no Mod row.
    source: 'slash_command',
    reportedArtifacts: [descriptor],
  });
  expect(
    transcriptBlocksToDaemonMessages([
      textBlock('answer', 'assistant', 'The answer', 1),
    ])[0],
  ).not.toHaveProperty('source');
});

it('leaves a message row unchipped when it carries no author', () => {
  // The wire `agent` names the recipient on a message row, so chipping it
  // would attribute the message to the wrong teammate. With no structured
  // author the row stays unattributed instead.
  const recipientOnly = statusBlock(
    'activity-message',
    'writer → checker: sky sentence',
    1,
    {
      source: 'teammate_activity',
      data: { status: 'message', kind: 'peer' },
      agent: { agentName: '/root/checker', depth: 1, kind: 'teammate' },
    },
  );
  const [message] = transcriptBlocksToDaemonMessages([recipientOnly]);
  expect(message).not.toHaveProperty('teammate');

  // A tool row's actor and recipient coincide, so the wire field still names
  // the right teammate there.
  const toolRow = {
    ...recipientOnly,
    id: 'activity-tool',
    text: 'checker started read_file',
    data: { status: 'call', kind: 'peer' },
  };
  const [toolMessage] = transcriptBlocksToDaemonMessages([toolRow]);
  expect(toolMessage).toMatchObject({ teammate: { name: 'checker' } });
});

it('retains slash-command insight cards when no export descriptor is reported', () => {
  const messages = transcriptBlocksToDaemonMessages([
    {
      ...textBlock(
        'insight-result',
        'assistant',
        '{"insight_ready":{"path":"/tmp/report.md"}}',
        1,
      ),
      meta: { source: 'slash_command' },
    },
  ]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    role: 'insight_ready',
    path: '/tmp/report.md',
  });
});

describe('Assistant branch anchors', () => {
  it('preserves the checkpoint on the rendered Assistant message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('assistant-1', 'assistant', 'answer', 1, false, {
        branchRecordId: 'checkpoint-1',
      }),
    ]);

    expect(messages[0]).toMatchObject({
      role: 'assistant',
      branchRecordId: 'checkpoint-1',
    });
  });

  it('does not anchor an insight-only block onto the previous reply', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('assistant-1', 'assistant', 'first answer', 1),
      textBlock(
        'insight-1',
        'assistant',
        '{"insight_ready":{"path":"/tmp/report.md"}}',
        2,
        false,
        { branchRecordId: 'checkpoint-2' },
      ),
    ]);

    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'first answer',
    });
    expect(messages[0]).not.toHaveProperty('branchRecordId');
    expect(messages.some((message) => message.role === 'insight_ready')).toBe(
      true,
    );
    expect(messages.some((message) => 'branchRecordId' in message)).toBe(false);
  });

  it("anchors a checkpoint onto the insight block's own text segment", () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('assistant-1', 'assistant', 'first answer', 1),
      textBlock(
        'insight-1',
        'assistant',
        '{"insight_ready":{"path":"/tmp/report.md"}} done',
        2,
        false,
        { branchRecordId: 'checkpoint-2' },
      ),
    ]);

    expect(messages[0]).not.toHaveProperty('branchRecordId');
    const anchored = messages.find(
      (message) => message.role === 'assistant' && message.content === 'done',
    );
    expect(anchored).toMatchObject({
      role: 'assistant',
      content: 'done',
      branchRecordId: 'checkpoint-2',
    });
  });
});

function statusBlock(
  id: string,
  text: string,
  createdAt: number,
  overrides: Partial<DaemonStatusTranscriptBlock> = {},
): DaemonStatusTranscriptBlock {
  return {
    id,
    kind: 'status',
    text,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function promptCancelledBlock(
  id: string,
  createdAt: number,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'prompt_cancelled',
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
  };
}

function shellBlock(
  id: string,
  text: string,
  createdAt: number,
  overrides: Partial<DaemonShellTranscriptBlock> = {},
): DaemonShellTranscriptBlock {
  return {
    id,
    kind: 'shell',
    text,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function userShellBlock(
  id: string,
  text: string,
  command: string,
  createdAt: number,
  overrides: Partial<DaemonUserShellTranscriptBlock> = {},
): DaemonUserShellTranscriptBlock {
  return {
    id,
    kind: 'user_shell',
    text,
    command,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function toolBlock(
  id: string,
  toolCallId: string,
  status: string,
  createdAt: number,
  overrides: Partial<DaemonToolTranscriptBlock> = {},
): DaemonToolTranscriptBlock {
  return {
    id,
    kind: 'tool',
    toolCallId,
    title: overrides.title ?? 'Tool',
    status,
    toolName: overrides.toolName ?? 'Read',
    toolKind: overrides.toolKind,
    preview: overrides.preview ?? { kind: 'generic' },
    resultPreview: overrides.resultPreview,
    background: overrides.background,
    rawInput: overrides.rawInput,
    rawOutput: overrides.rawOutput,
    content: overrides.content,
    locations: overrides.locations,
    details: overrides.details,
    parentToolCallId: overrides.parentToolCallId,
    subagentType: overrides.subagentType,
    subagentSessionReady: overrides.subagentSessionReady,
    agent: overrides.agent,
    serverTimestamp: overrides.serverTimestamp,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
  };
}

describe('transcriptBlocksToDaemonMessages', () => {
  it('keeps producer identity across live/history projections and separates identical tool results', () => {
    const output = {
      resultDisplay: { type: 'mcp_app', documentId: 'same-content' },
    };
    const live = transcriptBlocksToDaemonMessages([
      toolBlock('live-block', 'producer-a', 'completed', 1, {
        rawOutput: output,
      }),
    ]);
    const history = transcriptBlocksToDaemonMessages([
      toolBlock('history-block', 'producer-a', 'completed', 1, {
        rawOutput: output,
      }),
      toolBlock('history-block-2', 'producer-b', 'completed', 2, {
        rawOutput: output,
      }),
    ]);
    const ids = (
      messages: ReturnType<typeof transcriptBlocksToDaemonMessages>,
    ) =>
      messages.flatMap((message) =>
        message.role === 'tool_group'
          ? message.tools.map((tool) => tool.generatedUiToolCallId)
          : [],
      );
    expect(ids(live)).toEqual(['producer-a']);
    expect(ids(history)).toEqual(['producer-a', 'producer-b']);
  });

  it('keeps shell input previews out of output while preserving actual content', () => {
    const block = toolBlock('shell-live', 'shell-1', 'in_progress', 1000, {
      toolName: 'run_shell_command',
      serverTimestamp: 500,
      rawInput: { command: 'sleep 10' },
      details: '{"command":"sleep 10"}',
    });
    const getTool = (value: typeof block) =>
      transcriptBlocksToDaemonMessages([value]).find(
        (m) => m.role === 'tool_group',
      )?.tools[0];
    expect(getTool(block)?.rawOutput).toBeUndefined();
    expect(getTool(block)?.startTime).toBe(500);
    expect(getTool({ ...block, rawOutput: 'actual output' })?.rawOutput).toBe(
      'actual output',
    );
    // `details` is a redacted dump of the input, so it must never surface as
    // the result of a completed or failed call either.
    expect(getTool({ ...block, status: 'completed' })?.rawOutput).toBe(
      undefined,
    );
    expect(
      getTool({ ...block, status: 'failed', details: 'Timed out' })?.rawOutput,
    ).toBeUndefined();
  });

  it('does not treat a historical background launch as agent completion', () => {
    const block = toolBlock('agent-history', 'agent-1', 'completed', 1000, {
      toolName: 'agent',
      rawInput: { prompt: 'inspect history' },
      rawOutput: {
        type: 'task_execution',
        status: 'background',
        result: 'kept detail',
      },
      updatedAt: 1005,
    });
    const messages = transcriptBlocksToDaemonMessages([block]);
    const tool = messages.find((message) => message.role === 'tool_group')
      ?.tools[0];

    expect(tool).toMatchObject({
      status: 'pending',
      startTime: 1000,
      endTime: undefined,
      args: { prompt: 'inspect history' },
      rawOutput: { result: 'kept detail' },
    });
    expect(tool?.endTime).toBeUndefined();
  });

  it.each(['completed', 'failed'] as const)(
    'uses an in-range background notification for historical %s status',
    (status) => {
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('agent-history', 'agent-1', 'completed', 1000, {
          toolName: 'agent',
          rawInput: { prompt: 'inspect history' },
          rawOutput: {
            type: 'task_execution',
            status: 'background',
            result: 'kept detail',
          },
          updatedAt: 1005,
        }),
        textBlock(
          'agent-result',
          'assistant',
          `agent ${status}`,
          60000,
          false,
          {
            meta: {
              source: 'background_notification',
              qwenDiscreteMessage: true,
              backgroundTask: {
                kind: 'agent',
                taskId: 'task-1',
                toolUseId: 'agent-1',
                status,
              },
            },
          },
        ),
      ]);
      const tool = messages.find((message) => message.role === 'tool_group')
        ?.tools[0];

      expect(tool).toMatchObject({
        status,
        startTime: 1000,
        endTime: 60000,
        args: { prompt: 'inspect history' },
        rawOutput: { result: 'kept detail' },
      });
    },
  );

  it('preserves user source metadata', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', 'scheduled prompt', 1, false, {
        meta: { source: 'cron' },
      }),
    ]);

    expect(messages[0]).toMatchObject({
      id: 'user-1',
      role: 'user',
      content: 'scheduled prompt',
      source: 'cron',
    });
  });

  it('normalizes an unchanged tool block content to a stable reference', () => {
    const block = toolBlock('t1', 'call-1', 'running', 0, {
      content: [{ type: 'content', content: { type: 'text', text: 'body' } }],
    });
    const first = transcriptBlocksToDaemonMessages([block]);
    const second = transcriptBlocksToDaemonMessages([block]);

    const firstContent = (first[0] as { tools: { content: unknown }[] })
      .tools[0].content;
    const secondContent = (second[0] as { tools: { content: unknown }[] })
      .tools[0].content;
    // The normalizer caches by the original block reference, so a block that
    // did not change yields the same content array across frames,
    // allowing MessageItem's JSON cache to avoid re-serializing the output.
    expect(secondContent).toBe(firstContent);
    expect(Object.isFrozen(firstContent)).toBe(true);
  });

  it('renormalizes content when a caller replaces the tool block', () => {
    const block = toolBlock('t1', 'call-1', 'running', 0, {
      content: [{ type: 'content', content: { type: 'text', text: 'before' } }],
    });
    const first = transcriptBlocksToDaemonMessages([block]);
    const content = block.content as Array<{
      type: 'content';
      content: { type: 'text'; text: string };
    }>;
    content[0].content.text = 'after';
    const second = transcriptBlocksToDaemonMessages([{ ...block }]);

    expect(
      (first[0] as { tools: { content: unknown }[] }).tools[0].content,
    ).toMatchObject([{ content: { text: 'before' } }]);
    expect(
      (second[0] as { tools: { content: unknown }[] }).tools[0].content,
    ).toMatchObject([{ content: { text: 'after' } }]);
  });

  it('preserves user file attachment metadata', () => {
    const data = new Blob(['line one']);
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', 'check this', 1, false, {
        files: [
          {
            name: 'app.log',
            mimeType: 'text/plain',
            data,
            text: 'line one',
            attachmentId: 'app.log',
          },
        ],
      }),
    ]);

    expect(messages[0]).toMatchObject({
      id: 'user-1',
      role: 'user',
      content: 'check this',
      files: [
        {
          name: 'app.log',
          mimeType: 'text/plain',
          data,
          text: 'line one',
          attachmentId: 'app.log',
        },
      ],
    });
  });

  it('preserves literal attachment-looking user text', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', 'check this\n\n@attachment:///data.json', 1),
    ]);

    expect(messages[0]).toMatchObject({
      id: 'user-1',
      role: 'user',
      content: 'check this\n\n@attachment:///data.json',
    });
    expect(messages[0]).not.toHaveProperty('files');
  });

  it('preserves user input annotations metadata', () => {
    const inputAnnotations = [
      {
        type: 'reference' as const,
        start: 0,
        end: 14,
        text: '@dataset:users',
        reference: {
          id: 'dataset:users',
          kind: 'dataset',
          label: 'Dataset',
          value: 'users',
          serialized: '@dataset:users',
        },
      },
    ];
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', '@dataset:users', 1, false, {
        meta: { inputAnnotations },
      }),
    ]);

    expect(messages[0]).toMatchObject({
      id: 'user-1',
      role: 'user',
      content: '@dataset:users',
      inputAnnotations,
    });
  });

  it('shows the normalized sending session beside reference annotations', () => {
    const reference = {
      type: 'reference' as const,
      start: 0,
      end: 5,
      text: '@file',
      reference: { id: 'file', serialized: '@file' },
    };
    const source = {
      type: 'source' as const,
      sessionId: 'caller',
      workspaceCwd: '/work/a',
      title: 'Caller',
    };
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', '@file look', 1, false, {
        meta: { sourceAnnotation: source, inputAnnotations: [reference] },
      }),
      textBlock('user-2', 'user', 'plain', 2, false, {
        meta: { sourceAnnotation: source },
      }),
    ]);

    expect(messages[0]).toMatchObject({
      sentFrom: source,
      inputAnnotations: [reference],
    });
    expect(messages[1]).toMatchObject({ sentFrom: source });
    expect(messages[1]).not.toHaveProperty('inputAnnotations');
  });

  it('renders live background task notifications as system messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'bg-1',
        'assistant',
        'Background agent "general-purpose: 查询百度云活动信息" completed.',
        1,
        false,
        {
          meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: { taskId: 'task-1', status: 'completed' },
          },
        },
      ),
      textBlock('assistant-1', 'assistant', '正常回复', 2),
    ]);

    expect(messages).toEqual([
      {
        id: 'bg-1',
        role: 'system',
        content:
          'Background agent "general-purpose: 查询百度云活动信息" completed.',
        variant: 'info',
        source: 'background_notification',
        data: { taskId: 'task-1', status: 'completed' },
        timestamp: 1,
      },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '正常回复',
        isStreaming: false,
        timestamp: 2,
      },
    ]);
  });

  it('attributes a peer notification to its teammate author', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'peer-1',
        'user',
        '[team] correctness: the workspace is empty PEERMARK-9902',
        1,
        false,
        {
          meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: {
              taskId: 'teammate-message-2',
              status: 'message',
              kind: 'peer',
            },
          },
          agent: {
            agentName: '/root/correctness',
            depth: 1,
            kind: 'teammate',
          },
        },
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'peer-1',
        role: 'system',
        content: '[team] correctness: the workspace is empty PEERMARK-9902',
        variant: 'info',
        source: 'background_notification',
        data: {
          taskId: 'teammate-message-2',
          status: 'message',
          kind: 'peer',
        },
        teammate: { name: 'correctness' },
        timestamp: 1,
      },
    ]);
  });

  it('renders teammate activity as attributed notices without splitting leader text or taking its usage', () => {
    const author = {
      agentName: '/root/writer',
      depth: 1,
      kind: 'teammate',
    };
    const updates = [
      {
        text: 'Leader ',
        meta: {
          promptId: 'leader-1',
          qwenTranscript: { sourceRecordIds: ['leader-record-1'] },
        },
      },
      {
        text: 'researcher started read_file: Read notes.md',
        meta: {
          source: 'teammate_activity',
          qwenDiscreteMessage: true,
          backgroundTask: {
            taskId: 'teammate-activity-1',
            status: 'call',
            kind: 'peer',
          },
          agent: {
            agentName: '/root/researcher',
            depth: 1,
            kind: 'teammate',
          },
          backgroundTurn: {
            turnId: 'automatic-1',
            taskId: 'teammate-message-1',
            kind: 'peer',
            startedAt: 2,
          },
        },
      },
      {
        text: 'answer',
        meta: {
          promptId: 'leader-1',
          qwenTranscript: { sourceRecordIds: ['leader-record-2'] },
        },
      },
      {
        text: 'writer → checker: sky sentence',
        meta: {
          source: 'teammate_activity',
          qwenDiscreteMessage: true,
          backgroundTask: {
            taskId: 'teammate-activity-2',
            status: 'message',
            kind: 'peer',
            author,
          },
          agent: {
            agentName: '/root/checker',
            depth: 1,
            kind: 'teammate',
          },
        },
      },
      {
        text: '',
        meta: {
          promptId: 'leader-1',
          usage: { inputTokens: 7, outputTokens: 3 },
        },
      },
    ];
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      updates.flatMap(({ text, meta }, index) =>
        normalizeDaemonEvent({
          id: index + 1,
          v: 1,
          type: 'session_update',
          _meta: { serverTimestamp: index + 1 },
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
              _meta: meta,
            },
          },
        }),
      ),
    );
    expect(state.blocks.map((block) => block.kind)).toEqual([
      'assistant',
      'status',
      'assistant',
      'status',
    ]);
    const messages = transcriptBlocksToDaemonMessages(state.blocks);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'Leader answer',
        promptId: 'leader-1',
        usage: { inputTokens: 7, outputTokens: 3 },
      },
      {
        role: 'system',
        content: 'researcher started read_file: Read notes.md',
        variant: 'info',
        source: 'teammate_activity',
        data: {
          taskId: 'teammate-activity-1',
          status: 'call',
          kind: 'peer',
        },
        teammate: { name: 'researcher' },
        timestamp: 2,
      },
      {
        role: 'system',
        content: 'writer → checker: sky sentence',
        variant: 'info',
        source: 'teammate_activity',
        data: {
          taskId: 'teammate-activity-2',
          status: 'message',
          kind: 'peer',
          author,
        },
        // The row reads `writer → checker`; the chip names the author, not
        // the recipient the wire's `agent` field carries for this frame.
        teammate: { name: 'writer' },
        timestamp: 4,
      },
    ]);
    for (const message of messages.filter(
      (message) => message.role === 'system',
    )) {
      expect(message).not.toHaveProperty('usage');
    }
  });

  it('attributes a teammate roster change delivered as background_task_completed', () => {
    // Real peer frames carry `_meta.source: 'background_task_completed'`, so
    // the attribution must live on that push site too, not only on the
    // 'background_notification' one.
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'teammate correctness joined the team',
            },
            _meta: {
              source: 'background_task_completed',
              qwenDiscreteMessage: true,
              backgroundTask: {
                taskId: 'teammate-roster-1',
                status: 'joined',
                kind: 'peer',
              },
              agent: {
                agentName: '/root/correctness',
                depth: 1,
                kind: 'teammate',
              },
            },
          },
        },
      }),
    );
    expect(state.blocks[0]).toMatchObject({ kind: 'status' });
    const messages = transcriptBlocksToDaemonMessages(state.blocks);

    expect(messages[0]).toMatchObject({
      role: 'system',
      content: 'teammate correctness joined the team',
      source: 'background_task_completed',
      teammate: { name: 'correctness' },
    });
  });

  it('names the teammate on the turn-started marker via task-id correlation', () => {
    // The turn-started marker carries no identity of its own; the display
    // frame that precedes it does, keyed by the same background task id. In a
    // live session the consumed display row is suppressed, so this marker is
    // the row the user actually sees.
    const updates = [
      {
        text: 'report text',
        meta: {
          source: 'background_task_completed',
          qwenDiscreteMessage: true,
          backgroundTask: {
            taskId: 'teammate-message-2',
            status: 'message',
            kind: 'peer',
          },
          agent: {
            agentName: '/root/correctness',
            depth: 1,
            kind: 'teammate',
          },
        },
      },
      {
        text: '',
        meta: {
          source: 'background_notification_turn_started',
          backgroundTurn: {
            turnId: 'automatic-1',
            taskId: 'teammate-message-2',
            kind: 'peer',
            startedAt: 2,
          },
        },
      },
    ];
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      updates.flatMap(({ text, meta }, index) =>
        normalizeDaemonEvent({
          id: index + 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
              _meta: meta,
            },
          },
        }),
      ),
    );
    expect(state.blocks.map((block) => block.kind)).toEqual([
      'status',
      'status',
    ]);
    const messages = transcriptBlocksToDaemonMessages(state.blocks);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'system',
      source: 'background_notification_turn_started',
      teammate: { name: 'correctness' },
    });
  });

  it('names the teammate when the turn-started marker arrives before the display frame', () => {
    // This is the live wire order: `_qwencode/start_turn` publishes the marker
    // before `#emitBackgroundNotificationDisplay` emits the identity-carrying
    // frame. Filling the task-id map inside the projection loop would leave
    // this marker — the row the user sees — anonymous, which is why the
    // correlation is a pre-pass over the whole block list.
    const updates = [
      {
        text: '',
        meta: {
          source: 'background_notification_turn_started',
          backgroundTurn: {
            turnId: 'automatic-1',
            taskId: 'teammate-message-3',
            kind: 'peer',
            startedAt: 1,
          },
        },
      },
      {
        text: 'report text',
        meta: {
          source: 'background_task_completed',
          qwenDiscreteMessage: true,
          backgroundTask: {
            taskId: 'teammate-message-3',
            status: 'message',
            kind: 'peer',
          },
          agent: {
            agentName: '/root/correctness',
            depth: 1,
            kind: 'teammate',
          },
        },
      },
    ];
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      updates.flatMap(({ text, meta }, index) =>
        normalizeDaemonEvent({
          id: index + 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
              _meta: meta,
            },
          },
        }),
      ),
    );
    expect(state.blocks.map((block) => block.kind)).toEqual([
      'status',
      'status',
    ]);
    const messages = transcriptBlocksToDaemonMessages(state.blocks);

    // The point of the pre-pass: the marker row is named even though the
    // identity-carrying frame only shows up later. (This fixture keeps both
    // rows — the later display row is only consumed into the marker when it
    // precedes it, as in the case above — so assert on the marker itself.)
    const marker = messages.find(
      (message) => message.source === 'background_notification_turn_started',
    );
    expect(marker).toMatchObject({
      role: 'system',
      source: 'background_notification_turn_started',
      teammate: { name: 'correctness' },
    });
  });

  it('keeps vision bridge notices separate from assistant output', () => {
    const notice = {
      status: 'skipped',
      convertedCount: 0,
      omittedCount: 0,
      modelName: 'qwen3.6-plus',
      modelEndpoint: 'idealab.alibaba-inc.com',
      egressOccurred: true,
    };
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('assistant-0', 'assistant', 'Earlier reply', 0),
      textBlock(
        'vision-notice',
        'assistant',
        'Vision bridge cancelled.',
        1,
        false,
        {
          meta: {
            source: 'vision_bridge_notice',
            qwenDiscreteMessage: true,
            visionBridgeNotice: notice,
          },
        },
      ),
      textBlock('assistant-1', 'assistant', 'Normal reply', 2),
    ]);

    expect(messages).toEqual([
      {
        id: 'assistant-0',
        role: 'assistant',
        content: 'Earlier reply',
        isStreaming: false,
        timestamp: 0,
      },
      {
        id: 'vision-notice',
        role: 'system',
        content: 'Vision bridge cancelled.',
        variant: 'info',
        source: 'vision_bridge_notice',
        data: notice,
        timestamp: 1,
      },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: 'Normal reply',
        isStreaming: false,
        timestamp: 2,
      },
    ]);
  });

  it('keeps Stop hook notices separate from assistant output', () => {
    const answer = '{"ok":true}';
    const stopReason = 'Model switched: verification still required';
    expect(
      transcriptBlocksToDaemonMessages([
        textBlock('reply', 'assistant', answer, 1),
        statusBlock('stop-notice', stopReason, 2, {
          source: 'stop_hook_notice',
        }),
      ]),
    ).toEqual([
      {
        id: 'reply',
        role: 'assistant',
        content: answer,
        isStreaming: false,
        timestamp: 1,
      },
      {
        id: 'stop-notice',
        role: 'system',
        content: stopReason,
        variant: 'info',
        source: 'stop_hook_notice',
        timestamp: 2,
      },
    ]);
  });

  it('projects a compression result as a structured system row', () => {
    const result = {
      originalTokenCount: 263195,
      newTokenCount: 99799,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
    };
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('compression', 'assistant', 'Context compressed.', 1, false, {
        meta: {
          source: 'slash_command',
          contextCompression: { phase: 'done', ...result },
        },
      }),
    ]);

    // The daemon's own English sentence is ignored in favour of the payload,
    // which SystemMessage renders in this UI's language.
    expect(messages).toEqual([
      {
        id: 'compression',
        role: 'system',
        content: 'Context compressed.',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'done', ...result },
        timestamp: 1,
      },
    ]);
  });

  it('shows the compression row while it streams, on the id the result reuses', () => {
    // The daemon streams one block: the progress frame creates it and the
    // result merges into the same id, so the row is replaced in place.
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('compression', 'assistant', 'Compressing context...', 1, true, {
        meta: {
          source: 'slash_command',
          contextCompression: { phase: 'progress' },
        },
      }),
    ]);

    expect(messages).toEqual([
      {
        id: 'compression',
        role: 'system',
        content: 'Compressing context...',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'progress' },
        timestamp: 1,
      },
    ]);
  });

  it('hides a compression row whose turn ended without a result', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'compression',
        'assistant',
        'Compressing context...',
        1,
        false,
        {
          meta: {
            source: 'slash_command',
            contextCompression: { phase: 'progress' },
          },
        },
      ),
      textBlock('assistant-1', 'assistant', 'Normal reply', 2),
    ]);

    expect(messages).toEqual([
      {
        id: 'assistant-1',
        role: 'assistant',
        content: 'Normal reply',
        isStreaming: false,
        timestamp: 2,
      },
    ]);
  });

  it('keeps a terminal no-op row after the turn ends', () => {
    // /compress-fast with nothing to strip merges a terminal no-op payload into
    // the progress block. Unlike a stray progress row it must survive, or the
    // user never learns that nothing needed compressing.
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'compression',
        'assistant',
        'Compressing context (fast)...No compression needed.',
        1,
        false,
        {
          meta: {
            source: 'slash_command',
            contextCompression: { phase: 'noop' },
          },
        },
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'compression',
        role: 'system',
        content: 'Compressing context (fast)...No compression needed.',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'noop' },
        timestamp: 1,
      },
    ]);
  });

  it('splits a folded compression block into a notice row and a result row', () => {
    // The reducer folds this turn's frames into one block and spreads `_meta`
    // key by key, so the notice keeps its own key while the result overwrites
    // the shared one. Both rows come out of that single block.
    const result = {
      originalTokenCount: 263195,
      newTokenCount: 99799,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
    };
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'compression',
        'assistant',
        'Compression instructions were truncated to 2000 characters.\nCompressing context...\nContext compressed (263195 -> ~99799).',
        1,
        true,
        {
          meta: {
            source: 'slash_command',
            contextCompressionNotice: {
              phase: 'notice',
              instructionsLimit: 2000,
            },
            contextCompression: { phase: 'done', ...result },
          },
        },
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'compression-notice',
        role: 'system',
        content:
          'Compression instructions were truncated to 2000 characters.\nCompressing context...\nContext compressed (263195 -> ~99799).',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'notice', instructionsLimit: 2000 },
        timestamp: 1,
      },
      {
        id: 'compression',
        role: 'system',
        content:
          'Compression instructions were truncated to 2000 characters.\nCompressing context...\nContext compressed (263195 -> ~99799).',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'done', ...result },
        timestamp: 1,
      },
    ]);
  });

  it('shows a notice-only block when the compression never reported', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'compression',
        'assistant',
        'Compression instructions were truncated to 2000 characters.\n',
        1,
        false,
        {
          meta: {
            source: 'slash_command',
            contextCompressionNotice: {
              phase: 'notice',
              instructionsLimit: 2000,
            },
          },
        },
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'compression-notice',
        role: 'system',
        content:
          'Compression instructions were truncated to 2000 characters.\n',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'notice', instructionsLimit: 2000 },
        timestamp: 1,
      },
    ]);
  });

  it.each<[string, unknown, unknown]>([
    [
      'the notice parses and the result does not',
      { phase: 'notice', instructionsLimit: 2000 },
      { phase: 'done', originalTokenCount: 'many' },
    ],
    [
      'the notice does not parse and the result does',
      { phase: 'later' },
      { phase: 'done', originalTokenCount: 263195, newTokenCount: 99799 },
    ],
  ])(
    'falls back to the block text when %s',
    (_label, contextCompressionNotice, contextCompression) => {
      // Rendering only the half that parses would drop the other half's
      // sentence; the block's own text carries both.
      const messages = transcriptBlocksToDaemonMessages([
        textBlock(
          'compression',
          'assistant',
          'Compression instructions were truncated to 2000 characters.\nContext compressed (263195 -> 99799).',
          1,
          false,
          {
            meta: {
              source: 'slash_command',
              contextCompressionNotice,
              contextCompression,
            },
          },
        ),
      ]);

      expect(messages).toEqual([
        {
          id: 'compression',
          role: 'assistant',
          content:
            'Compression instructions were truncated to 2000 characters.\nContext compressed (263195 -> 99799).',
          source: 'slash_command',
          isStreaming: false,
          timestamp: 1,
        },
      ]);
    },
  );

  it.each([
    ['an unreadable count', { phase: 'done', originalTokenCount: 'many' }],
    ['an unknown phase', { phase: 'later' }],
  ])(
    'keeps %s as plain slash-command text (older daemons ship no payload)',
    (_label, contextCompression) => {
      const messages = transcriptBlocksToDaemonMessages([
        textBlock('compression', 'assistant', 'Context compressed.', 1, false, {
          meta: { source: 'slash_command', contextCompression },
        }),
      ]);

      expect(messages).toEqual([
        {
          id: 'compression',
          role: 'assistant',
          content: 'Context compressed.',
          source: 'slash_command',
          isStreaming: false,
          timestamp: 1,
        },
      ]);
    },
  );

  it('keeps a slash-command block without any compression payload untouched', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('command', 'assistant', 'Plain command output.', 1),
    ]);

    expect(messages).toEqual([
      {
        id: 'command',
        role: 'assistant',
        content: 'Plain command output.',
        isStreaming: false,
        timestamp: 1,
      },
    ]);
  });

  it.each([
    ['completed', 'completed'],
    ['failed', 'failed'],
    ['cancelled', 'completed'],
  ] as const)(
    'projects a background agent %s notification onto its tool',
    (notificationStatus, expectedStatus) => {
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('agent-block', 'agent-call', 'completed', 1, {
          toolName: 'agent',
          rawInput: { run_in_background: true },
          rawOutput: { type: 'task_execution', status: 'background' },
        }),
        textBlock(
          'agent-terminal',
          'assistant',
          'background agent finished',
          2,
          false,
          {
            meta: {
              source: 'background_notification',
              qwenDiscreteMessage: true,
              backgroundTask: {
                kind: 'agent',
                status: notificationStatus,
                taskId: 'agent-task',
                toolUseId: 'agent-call',
              },
            },
          },
        ),
      ]);

      expect(messages).toHaveLength(2);
      expect(messages[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ callId: 'agent-call', status: expectedStatus, endTime: 2 }],
      });
      expect(messages[1]).toMatchObject({
        role: 'system',
        source: 'background_notification',
        data: {
          kind: 'agent',
          status: notificationStatus,
          taskId: 'agent-task',
          toolUseId: 'agent-call',
        },
      });
      if (notificationStatus === 'cancelled') {
        expect(
          messages[0]?.role === 'tool_group'
            ? messages[0].tools[0]?.rawOutput
            : undefined,
        ).toMatchObject({ status: 'cancelled' });
      }
    },
  );

  it('projects a replayed user background agent notification onto its tool', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-block', 'agent-call', 'completed', 1, {
        toolName: 'agent',
        rawInput: { run_in_background: true },
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
      textBlock(
        'agent-terminal',
        'user',
        'background agent finished',
        2,
        false,
        {
          meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: {
              kind: 'agent',
              status: 'completed',
              taskId: 'agent-task',
              toolUseId: 'agent-call',
            },
          },
        },
      ),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'agent-call', status: 'completed', endTime: 2 }],
    });
    expect(messages[1]).toMatchObject({
      role: 'system',
      source: 'background_notification',
      data: {
        kind: 'agent',
        status: 'completed',
        taskId: 'agent-task',
        toolUseId: 'agent-call',
      },
    });
  });

  it('does not apply a non-agent background notification to an agent tool', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-block', 'agent-call', 'completed', 1, {
        toolName: 'agent',
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
      textBlock('shell-terminal', 'assistant', 'shell completed', 2, false, {
        meta: {
          source: 'background_notification',
          qwenDiscreteMessage: true,
          backgroundTask: {
            kind: 'shell',
            status: 'completed',
            toolUseId: 'agent-call',
          },
        },
      }),
    ]);

    expect(messages).toMatchObject([
      { role: 'tool_group', tools: [{ status: 'pending' }] },
      {
        role: 'system',
        source: 'background_notification',
        data: {
          kind: 'shell',
          status: 'completed',
          toolUseId: 'agent-call',
        },
      },
    ]);
  });

  it('renders replayed background notifications without task metadata', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('bg-replay', 'user', 'Monitor completed.', 1, false, {
        meta: {
          source: 'background_notification',
          qwenDiscreteMessage: true,
        },
      }),
    ]);

    expect(messages).toEqual([
      {
        id: 'bg-replay',
        role: 'system',
        content: 'Monitor completed.',
        variant: 'info',
        source: 'background_notification',
        timestamp: 1,
      },
    ]);
  });

  it('renders daemon plan status blocks as plan messages', () => {
    const plan = {
      sessionUpdate: 'plan',
      entries: [
        {
          content: '检查项目结构',
          priority: 'medium',
          status: 'pending',
          _meta: { qwenTodo: { id: 'inspect' } },
        },
        {
          content: '运行类型检查',
          priority: 'high',
          status: 'in_progress',
          _meta: {
            qwenTodo: { id: 'typecheck', blockedBy: ['inspect'] },
          },
        },
      ],
    };

    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('plan-1', `plan: ${JSON.stringify(plan)}`, 1),
    ]);

    expect(messages).toEqual([
      {
        id: 'plan-1',
        role: 'plan',
        timestamp: 1,
        todos: [
          {
            id: 'inspect',
            content: '检查项目结构',
            priority: 'medium',
            status: 'pending',
          },
          {
            id: 'typecheck',
            content: '运行类型检查',
            priority: 'high',
            status: 'in_progress',
            blockedBy: ['inspect'],
          },
        ],
      },
    ]);
  });

  it('localizes structured session branch status blocks', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        statusBlock('branch-1', 'Branched conversation "old"', 1, {
          source: 'session_branched',
          data: {
            sourceSessionId: 'source',
            newSessionId: 'new',
            displayName: 'support-branch-new3 (Branch 2)',
          },
        }),
      ],
      {
        labels: {
          branchSuccess: (name) =>
            `已复制会话，新会话名称为： "${name}"，当前已切换到新的会话。`,
        },
      },
    );

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content:
          '已复制会话，新会话名称为： "support-branch-new3 (Branch 2)"，当前已切换到新的会话。',
        source: 'session_branched',
        data: {
          sourceSessionId: 'source',
          newSessionId: 'new',
          displayName: 'support-branch-new3 (Branch 2)',
        },
      }),
    ]);
  });

  it('shows structured mid-turn inserted text without a status prefix', () => {
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', '你好', 1, {
        source: 'mid_turn_message_injected',
        data: { sessionId: 's1', messages: ['你好'] },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: '你好',
        source: 'mid_turn_message_injected',
        data: { sessionId: 's1', messages: ['你好'] },
      }),
    ]);
  });

  it('extracts images from mid-turn injected message items', () => {
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', 'look at this', 1, {
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 's1',
          messages: ['look at this'],
          items: [
            {
              content: [
                { type: 'image', data: 'base64data', mimeType: 'image/png' },
              ],
            },
          ],
        },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: 'look at this',
        source: 'mid_turn_message_injected',
        images: [{ data: 'base64data', mimeType: 'image/png' }],
      }),
    ]);
  });

  it('extracts file attachments from mid-turn injected message items', () => {
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', 'explain this', 1, {
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 's1',
          messages: ['explain this'],
          items: [
            {
              content: [
                {
                  type: 'resource',
                  attachmentId: 'notes.txt',
                  mimeType: 'text/plain',
                  size: 5,
                },
              ],
            },
          ],
        },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: 'explain this',
        source: 'mid_turn_message_injected',
        files: [
          {
            name: 'notes.txt',
            attachmentId: 'notes.txt',
            mimeType: 'text/plain',
          },
        ],
      }),
    ]);
  });

  it('shows the degraded-media notice when the echo text is empty', () => {
    // When the stored media is gone at drain, the daemon echoes an empty
    // messages array whose items carry only the placeholder text block; the
    // notice must be surfaced instead of rendering an empty bubble.
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', '', 1, {
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 's1',
          messages: [''],
          messageIds: ['mid-gone'],
          items: [
            {
              content: [
                {
                  type: 'text',
                  text: '[Attachment is no longer available]',
                },
              ],
            },
          ],
        },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: '[Attachment is no longer available]',
        source: 'mid_turn_message_injected',
      }),
    ]);
  });

  it('keeps mid-turn injected echoes that look like status noise', () => {
    // User content that merely starts like a filtered status line must not be
    // dropped by the noise filter.
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', 'Model switched: check this too', 1, {
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 's1',
          messages: ['Model switched: check this too'],
        },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: 'Model switched: check this too',
        source: 'mid_turn_message_injected',
      }),
    ]);
  });

  it('keeps mid-turn injected echoes that start like plan JSON', () => {
    // User content starting with the plan projection shape must not be
    // misrendered as a plan card (which also drops the attached images).
    const planLikeText =
      'plan: {"sessionUpdate":"plan","entries":[{"content":"step"}]}';
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', planLikeText, 1, {
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 's1',
          messages: [planLikeText],
          items: [
            {
              content: [
                { type: 'image', data: 'base64data', mimeType: 'image/png' },
              ],
            },
          ],
        },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: planLikeText,
        source: 'mid_turn_message_injected',
        images: [{ data: 'base64data', mimeType: 'image/png' }],
      }),
    ]);
  });

  it('keeps replayed mid-turn user blocks as inserted messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('mid-1', 'user', 'with image', 1, false, {
        meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
        images: [{ data: 'AQID', mimeType: 'image/png' }],
      }),
      textBlock('mid-2', 'user', 'text only', 2, false, {
        meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'system',
        content: 'with image',
        source: 'mid_turn_message_injected',
        images: [{ data: 'AQID', mimeType: 'image/png' }],
      },
      {
        role: 'system',
        content: 'text only',
        source: 'mid_turn_message_injected',
      },
    ]);
  });

  it('ignores daemon plan entries without content', () => {
    const plan = {
      sessionUpdate: 'plan',
      entries: [
        { content: '', priority: 'high', status: 'in_progress' },
        { content: '运行类型检查', priority: 'high', status: 'in_progress' },
      ],
    };

    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('plan-1', `plan: ${JSON.stringify(plan)}`, 1),
    ]);

    expect(messages).toEqual([
      {
        id: 'plan-1',
        role: 'plan',
        timestamp: 1,
        todos: [
          {
            id: 'plan-1',
            content: '运行类型检查',
            priority: 'high',
            status: 'in_progress',
          },
        ],
      },
    ]);
  });

  it('merges adjacent TodoWrite calls into one tool group like any tool', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('todo-1', 'todo-call-1', 'completed', 1, {
        title: 'Update Todos',
        toolName: 'TodoWrite',
        rawInput: {
          todos: [
            {
              content: '检查项目结构',
              priority: 'medium',
              status: 'completed',
            },
          ],
        },
      }),
      toolBlock('todo-2', 'todo-call-2', 'completed', 2, {
        title: 'Update Todos',
        toolName: 'TodoWrite',
        rawInput: {
          todos: [
            {
              content: '运行类型检查',
              priority: 'high',
              status: 'in_progress',
            },
          ],
        },
      }),
    ]);

    // TodoWrite is an ordinary tool: adjacent calls share one group box.
    expect(messages).toEqual([
      {
        id: 'tg-todo-1',
        role: 'tool_group',
        timestamp: 1,
        tools: [
          expect.objectContaining({
            callId: 'todo-call-1',
            toolName: 'TodoWrite',
          }),
          expect.objectContaining({
            callId: 'todo-call-2',
            toolName: 'TodoWrite',
          }),
        ],
      },
    ]);
  });

  it('merges adjacent top-level tool blocks into one tool_group', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'Read' }),
      toolBlock('t2', 'tc2', 'completed', 2, { toolName: 'Grep' }),
    ]);

    expect(messages).toEqual([
      {
        id: 'tg-t1',
        role: 'tool_group',
        timestamp: 1,
        tools: [
          expect.objectContaining({ callId: 'tc1', toolName: 'Read' }),
          expect.objectContaining({ callId: 'tc2', toolName: 'Grep' }),
        ],
      },
    ]);
  });

  it('starts a new tool_group after intervening assistant text', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'Read' }),
      textBlock('a1', 'assistant', 'found it, editing now', 2),
      toolBlock('t2', 'tc2', 'completed', 3, { toolName: 'Edit' }),
    ]);

    expect(messages).toMatchObject([
      { role: 'tool_group', tools: [{ callId: 'tc1' }] },
      { role: 'assistant', content: 'found it, editing now' },
      { role: 'tool_group', tools: [{ callId: 'tc2' }] },
    ]);
  });

  it('carries token usage from an assistant block onto the message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'final answer', 1, false, {
        usage: { inputTokens: 200, outputTokens: 80 },
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'final answer',
        usage: { inputTokens: 200, outputTokens: 80 },
      },
    ]);
  });

  it('sums usage when consecutive assistant blocks merge into one message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'hi ', 1, false, {
        usage: { inputTokens: 100, outputTokens: 40 },
      }),
      textBlock('a2', 'assistant', 'there', 2, false, {
        usage: { inputTokens: 20, outputTokens: 8 },
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'hi there',
        usage: { inputTokens: 120, outputTokens: 48 },
      },
    ]);
  });

  it('leaves usage undefined when no assistant block reports it', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'no usage here', 1),
    ]);

    expect((messages[0] as { usage?: unknown }).usage).toBeUndefined();
  });

  it('carries cached-read tokens through onto the message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'answer', 1, false, {
        usage: { inputTokens: 200, outputTokens: 80, cachedTokens: 150 },
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        usage: { inputTokens: 200, outputTokens: 80, cachedTokens: 150 },
      },
    ]);
  });

  it('starts a new tool_group after an intervening thought block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'Read' }),
      textBlock('th1', 'thought', 'next I should grep', 2),
      toolBlock('t2', 'tc2', 'completed', 3, { toolName: 'Grep' }),
    ]);

    expect(messages).toMatchObject([
      { role: 'tool_group', tools: [{ callId: 'tc1' }] },
      { role: 'thinking', content: 'next I should grep' },
      { role: 'tool_group', tools: [{ callId: 'tc2' }] },
    ]);
  });

  it('keeps merged groups intact when a member tool completes later', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'in_progress', 1, { toolName: 'Read' }),
      toolBlock('t2', 'tc2', 'in_progress', 2, { toolName: 'Grep' }),
      toolBlock('t1-done', 'tc1', 'completed', 3, {
        toolName: 'Read',
        updatedAt: 4,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    expect(tools).toHaveLength(2);
    expect(tools?.[0]).toMatchObject({ callId: 'tc1', status: 'completed' });
    expect(tools?.[1]).toMatchObject({ callId: 'tc2', status: 'in_progress' });
  });

  it('never merges subagent calls into or after a regular tool_group', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'Read' }),
      toolBlock('agent-1', 'agent-call-1', 'in_progress', 2, {
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('t2', 'tc2', 'completed', 3, { toolName: 'Grep' }),
    ]);

    expect(messages).toMatchObject([
      { role: 'tool_group', tools: [{ callId: 'tc1' }] },
      { role: 'tool_group', tools: [{ callId: 'agent-call-1' }] },
      { role: 'tool_group', tools: [{ callId: 'tc2' }] },
    ]);
  });

  it('merges todo_write updates with adjacent tool calls like any tool', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'Read' }),
      toolBlock('todo-1', 'todo-call-1', 'completed', 2, {
        toolName: 'todo_write',
        toolKind: 'think',
        rawInput: { todos: [{ id: '1', content: 'A', status: 'in_progress' }] },
      }),
      toolBlock('t2', 'tc2', 'completed', 3, { toolName: 'Edit' }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        tools: [
          { callId: 'tc1' },
          { callId: 'todo-call-1' },
          { callId: 'tc2' },
        ],
      },
    ]);
  });

  it('does not merge real tool calls into synthetic raw-shell groups', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('u1', 'user', 'run it', 1),
      shellBlock('sh1', 'raw shell output\n', 2),
      toolBlock('t1', 'tc1', 'completed', 3, { toolName: 'Read' }),
    ]);

    expect(messages).toMatchObject([
      { role: 'user', content: 'run it' },
      { id: 'sh1', role: 'tool_group', tools: [{ toolName: 'shell' }] },
      { id: 'tg-t1', role: 'tool_group', tools: [{ callId: 'tc1' }] },
    ]);
  });

  it('preserves tool block titles on message tool calls', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('ask-1', 'ask-call-1', 'completed', 1, {
        toolName: 'AskUserQuestion',
        title: 'Ask user 2 questions',
        rawOutput:
          'User has provided the following answers:\n\n**班级**: 一班\n**学号**: 001',
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        tools: [
          {
            callId: 'ask-call-1',
            toolName: 'AskUserQuestion',
            title: 'Ask user 2 questions',
          },
        ],
      },
    ]);
  });

  it('renders insight progress messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'insight-1',
        'assistant',
        '{"insight_progress":{"stage":"scan","progress":0.5,"detail":"reading"}}',
        1,
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'insight-1-ip',
        role: 'insight_progress',
        timestamp: 1,
        stage: 'scan',
        progress: 0.5,
        detail: 'reading',
      },
    ]);
  });

  it('preserves source and streaming when splitting /insight output', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'insight-1',
        'assistant',
        'Generating insights... {"insight_progress":{"stage":"scan","progress":0.5,"detail":"reading"}}',
        1,
        true,
        { meta: { source: 'slash_command' } },
      ),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'Generating insights...',
        source: 'slash_command',
        isStreaming: true,
      },
      { role: 'insight_progress', stage: 'scan' },
    ]);
  });

  it('renders terminal insight messages with surrounding text', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'insight-1',
        'assistant',
        'before {"insight_ready":{"path":"/tmp/report.md"}} middle {"insight_error":{"error":"boom"}} after',
        1,
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'insight-1-t-0',
        role: 'assistant',
        content: 'before',
        isStreaming: false,
        timestamp: 1,
      },
      {
        id: 'insight-1-ir-0',
        role: 'insight_ready',
        path: '/tmp/report.md',
        timestamp: 1,
      },
      {
        id: 'insight-1-t-2',
        role: 'assistant',
        content: 'middle',
        isStreaming: false,
        timestamp: 1,
      },
      {
        id: 'insight-1-ie-0',
        role: 'insight_error',
        error: 'boom',
        timestamp: 1,
      },
      {
        id: 'insight-1-t-4',
        role: 'assistant',
        content: 'after',
        isStreaming: false,
        timestamp: 1,
      },
    ]);
  });

  it('uses source-local insight text IDs for identity probes', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        textBlock(
          'insight-1',
          'assistant',
          'before {"insight_ready":{"path":"/tmp/report.md"}} middle {"insight_error":{"error":"boom"}} after',
          1,
        ),
      ],
      { includeSourceIdentity: true },
    );

    expect(
      messages
        .filter((message) => message.role === 'assistant')
        .map((message) => message.id),
    ).toEqual(['insight-1-t-0', 'insight-1-t-1', 'insight-1-t-2']);
  });

  it('keeps malformed insight JSON as assistant text', () => {
    const content = 'before {"insight_ready": bad} after';
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('insight-1', 'assistant', content, 1),
    ]);

    expect(messages).toMatchObject([
      { id: 'insight-1', role: 'assistant', content },
    ]);
  });

  it('keeps an incomplete-history warning out of the model reply rows', () => {
    const warning = 'Some earlier messages are unavailable.';
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('gap', 'assistant', warning, 1, false, {
        segmentId: 'record:0',
        meta: { source: 'history_gap' },
      }),
      textBlock('answer', 'assistant', 'Model reply', 2, false, {
        segmentId: 'record:1',
      }),
    ]);

    expect(messages).toMatchObject([
      { id: 'gap', role: 'assistant', content: warning, source: 'history_gap' },
      { id: 'answer', role: 'assistant', content: 'Model reply' },
    ]);
    expect([...modReplyRows(messages)]).toEqual([['answer', true]]);
  });

  it('keeps assistant text from a missing parent separate from the model reply', () => {
    const parentToolCallId = 'missing-call';
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('first', 'assistant', 'Model before', 1),
      textBlock('nested', 'assistant', 'Subagent', 2, false, {
        parentToolCallId,
      }),
      textBlock('nested-continuation', 'assistant', ' output', 3, false, {
        parentToolCallId,
      }),
      textBlock('answer', 'assistant', 'Model after', 4),
    ]);

    expect(messages).toMatchObject([
      { id: 'first', role: 'assistant', content: 'Model before' },
      {
        id: 'nested',
        role: 'assistant',
        content: 'Subagent output',
        parentToolCallId,
      },
      { id: 'answer', role: 'assistant', content: 'Model after' },
    ]);
    expect([...modReplyRows(messages)]).toEqual([
      ['first', true],
      ['answer', true],
    ]);
  });

  it("keeps a thought from a missing parent apart from the model's thought", () => {
    const parentToolCallId = 'missing-call';
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('own', 'thought', 'Model thought', 1),
      textBlock('nested', 'thought', 'Subagent', 2, false, {
        parentToolCallId,
      }),
      textBlock('nested-continuation', 'thought', ' thought', 3, false, {
        parentToolCallId,
      }),
      textBlock('answer', 'assistant', 'Model reply', 4),
    ]);

    expect(messages).toMatchObject([
      { id: 'own', role: 'thinking', content: 'Model thought' },
      {
        id: 'nested',
        role: 'thinking',
        content: 'Subagent thought',
        parentToolCallId,
      },
      { id: 'answer', role: 'assistant', content: 'Model reply' },
    ]);
    expect(messages[0]).not.toHaveProperty('parentToolCallId');
  });

  it('keeps the parent on assistant text split around an insight', () => {
    const parentToolCallId = 'missing-call';
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'nested',
        'assistant',
        'Before {"insight_ready":{"path":"/tmp/report.md"}} after',
        1,
        false,
        { parentToolCallId },
      ),
      textBlock('answer', 'assistant', 'Model reply', 2),
    ]);

    expect(messages).toMatchObject([
      { role: 'assistant', content: 'Before', parentToolCallId },
      { role: 'insight_ready', path: '/tmp/report.md' },
      { role: 'assistant', content: 'after', parentToolCallId },
      { id: 'answer', role: 'assistant', content: 'Model reply' },
    ]);
    expect([...modReplyRows(messages)]).toEqual([['answer', true]]);
  });

  it('keeps parented assistant chunks inside a subagent', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: 分析项目',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      textBlock('assistant-sub', 'assistant', 'subagent output', 20, true, {
        parentToolCallId: 'agent-1',
      }),
      toolBlock('read-sub', 'read-1', 'completed', 30, {
        title: 'Read file',
        toolName: 'Read',
        parentToolCallId: 'agent-1',
      }),
      toolBlock('agent-end', 'agent-1', 'completed', 40, {
        title: 'Agent: 分析项目',
        toolName: 'agent',
        rawOutput: { type: 'task_execution' },
      }),
      textBlock('assistant-main', 'assistant', 'main output', 50, false),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'completed',
          subContent: 'subagent output',
          subTools: [{ callId: 'read-1', status: 'completed' }],
        },
      ],
    });
    expect(messages[1]).toMatchObject({
      id: 'assistant-main',
      role: 'assistant',
      content: 'main output',
    });
  });

  it('keeps parented compacted replay subagent content nested', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-completed', 'agent-1', 'completed', 10, {
        title: 'Agent: 查询官网活动',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          result: 'subagent final answer',
        },
        updatedAt: 100,
      }),
      textBlock('sub-thought', 'thought', 'subagent thinking', 20, false, {
        parentToolCallId: 'agent-1',
      }),
      textBlock('sub-assistant', 'assistant', 'subagent answer', 30, false, {
        parentToolCallId: 'agent-1',
      }),
      toolBlock('sub-fetch', 'fetch-1', 'completed', 40, {
        title: 'WebFetch',
        toolName: 'WebFetch',
        parentToolCallId: 'agent-1',
      }),
      textBlock('main-assistant', 'assistant', 'main answer', 110),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'completed',
          subContent: 'subagent thinkingsubagent answer',
          subTools: [{ callId: 'fetch-1', status: 'completed' }],
        },
      ],
    });
    expect(messages[1]).toMatchObject({
      id: 'main-assistant',
      role: 'assistant',
      content: 'main answer',
    });
    expect(
      messages.some(
        (message) =>
          message.role === 'assistant' &&
          message.content.includes('subagent answer'),
      ),
    ).toBe(false);
  });

  it('keeps parallel top-level subagents as sibling tool messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1', 'agent-call-1', 'in_progress', 10, {
        title: 'Agent: Correctness review agent',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-2', 'agent-call-2', 'in_progress', 20, {
        title: 'Agent: Security review agent',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-3', 'agent-call-3', 'in_progress', 30, {
        title: 'Agent: Performance review agent',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        tools: [{ callId: 'agent-call-1' }],
      },
      {
        role: 'tool_group',
        tools: [{ callId: 'agent-call-2' }],
      },
      {
        role: 'tool_group',
        tools: [{ callId: 'agent-call-3' }],
      },
    ]);
    expect(
      messages[0]?.role === 'tool_group' && messages[0].tools[0],
    ).not.toHaveProperty('subTools');
    expect(
      messages[1]?.role === 'tool_group' && messages[1].tools[0],
    ).not.toHaveProperty('subTools');
    expect(
      messages[2]?.role === 'tool_group' && messages[2].tools[0],
    ).not.toHaveProperty('subTools');
  });

  it('merges parallel subagent completion by callId instead of stack order', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: first',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-2-start', 'agent-2', 'in_progress', 20, {
        title: 'Agent: second',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-1-end', 'agent-1', 'completed', 30, {
        title: 'Agent: first done',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          result: 'first result',
        },
        updatedAt: 35,
      }),
      toolBlock('agent-2-end', 'agent-2', 'completed', 40, {
        title: 'Agent: second done',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          result: 'second result',
        },
        updatedAt: 45,
      }),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages).toMatchObject([
      {
        id: 'tg-agent-1-start',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-1',
            status: 'completed',
            title: 'Agent: first done',
            rawOutput: { result: 'first result' },
          },
        ],
      },
      {
        id: 'tg-agent-2-start',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-2',
            status: 'completed',
            title: 'Agent: second done',
            rawOutput: { result: 'second result' },
          },
        ],
      },
    ]);
  });

  it('merges cancelled parallel subagent by callId without closing sibling', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: first',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-2-start', 'agent-2', 'in_progress', 20, {
        title: 'Agent: second',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-1-cancel', 'agent-1', 'cancelled', 30, {
        title: 'Agent: first',
        toolName: 'agent',
        details: 'Agent was cancelled by user',
        updatedAt: 35,
      }),
      toolBlock('agent-2-end', 'agent-2', 'completed', 40, {
        title: 'Agent: second done',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          result: 'second result',
        },
        updatedAt: 45,
      }),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages).toMatchObject([
      {
        id: 'tg-agent-1-start',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-1',
            status: 'completed',
            endTime: 35,
            rawOutput: {
              status: 'cancelled',
              reason: 'Agent was cancelled by user',
              text: 'Agent was cancelled by user',
            },
          },
        ],
      },
      {
        id: 'tg-agent-2-start',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-2',
            status: 'completed',
            title: 'Agent: second done',
            endTime: 45,
            rawOutput: { result: 'second result' },
          },
        ],
      },
    ]);
  });

  it('keeps background subagent launches pending and resumes main thread', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: Correctness review',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-background', 'agent-1', 'completed', 20, {
        title: 'Agent: Correctness review',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          taskDescription: 'Agent 1: Correctness review',
          status: 'background',
        },
        updatedAt: 25,
      }),
      textBlock('thought-main', 'thought', 'wait for background agent', 30),
      textBlock('assistant-main', 'assistant', 'main continues', 40),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      id: 'tg-agent-start',
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'pending',
          rawOutput: {
            status: 'background',
            taskDescription: 'Agent 1: Correctness review',
          },
        },
      ],
    });
    expect(
      messages[0].role === 'tool_group'
        ? messages[0].tools[0].endTime
        : undefined,
    ).toBeUndefined();
    expect(messages[1]).toMatchObject({
      id: 'thought-main',
      role: 'thinking',
      content: 'wait for background agent',
    });
    expect(messages[2]).toMatchObject({
      id: 'assistant-main',
      role: 'assistant',
      content: 'main continues',
    });
  });

  it('preserves safe background identity without raw output', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('agent-background-safe', 'agent-safe', 'completed', 20, {
          toolName: 'agent',
          background: true,
          rawInput: undefined,
          rawOutput: undefined,
          preview: {
            kind: 'subagent_delegation',
            agentName: 'reviewer',
            task: 'Review safely',
          },
          resultPreview: {
            kind: 'text',
            text: 'Background agent started',
          },
        }),
      ],
      { safeToolProjection: true },
    );
    const tool = messages.find((message) => message.role === 'tool_group')
      ?.tools[0];

    expect(tool).toMatchObject({
      callId: 'agent-safe',
      status: 'completed',
    });
    expect(tool?.endTime).toBe(20);
  });

  it.each(['failed', 'cancelled', 'canceled'] as const)(
    'keeps terminal background agent status %s in safe projection',
    (status) => {
      const messages = transcriptBlocksToDaemonMessages(
        [
          toolBlock('agent-background-terminal', 'agent-terminal', status, 20, {
            toolName: 'agent',
            background: true,
            preview: {
              kind: 'subagent_delegation',
              agentName: 'reviewer',
              task: 'Review safely',
            },
            resultPreview: { kind: 'text', text: 'Terminal result' },
          }),
        ],
        { safeToolProjection: true },
      );
      const tool = messages.find((message) => message.role === 'tool_group')
        ?.tools[0];

      expect(tool).toMatchObject({ status: 'failed', endTime: 20 });
    },
  );

  it('preserves a cancelled background agent result in safe projection', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('agent-background-result', 'agent-result', 'completed', 20, {
          toolName: 'agent',
          background: true,
          preview: {
            kind: 'subagent_delegation',
            agentName: 'reviewer',
            task: 'Review safely',
          },
          resultPreview: { kind: 'text', text: 'Terminal result' },
        }),
        textBlock(
          'agent-cancelled',
          'assistant',
          'background agent cancelled',
          21,
          false,
          {
            meta: {
              source: 'background_notification',
              qwenDiscreteMessage: true,
              backgroundTask: {
                kind: 'agent',
                status: 'cancelled',
                taskId: 'agent-task',
                toolUseId: 'agent-result',
              },
            },
          },
        ),
      ],
      { safeToolProjection: true },
    );
    const tool = messages.find((message) => message.role === 'tool_group')
      ?.tools[0];

    expect(tool).toMatchObject({
      status: 'failed',
      wasCancelled: true,
      rawOutput: { text: 'Terminal result', status: 'cancelled' },
    });
  });

  it('does not classify non-agent background tools as subagents', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('shell-background-safe', 'shell-safe', 'completed', 20, {
          toolName: 'shell',
          background: true,
          rawInput: undefined,
          rawOutput: undefined,
          preview: { kind: 'command', command: 'npm test &' },
          resultPreview: { kind: 'text', text: 'Started in background' },
        }),
      ],
      { safeToolProjection: true },
    );
    const tool = messages.find((message) => message.role === 'tool_group')
      ?.tools[0];

    expect(tool).toMatchObject({ callId: 'shell-safe', status: 'completed' });
    expect(tool?.endTime).toBe(20);
  });

  it('keeps merged background subagent blocks from capturing main-thread text', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-background', 'agent-1', 'completed', 20, {
        title: 'Agent: Correctness review',
        toolName: 'agent',
        rawInput: {
          description: 'Agent 1: Correctness review',
          subagent_type: 'general-purpose',
          run_in_background: true,
        },
        rawOutput: {
          type: 'task_execution',
          taskDescription: 'Agent 1: Correctness review',
          status: 'background',
        },
        updatedAt: 25,
      }),
      textBlock('thought-main', 'thought', 'server diff looks clean', 30),
      textBlock('assistant-main', 'assistant', 'waiting for agents', 40),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      id: 'tg-agent-background',
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'pending',
          rawOutput: {
            status: 'background',
            taskDescription: 'Agent 1: Correctness review',
          },
        },
      ],
    });
    expect(messages[1]).toMatchObject({
      id: 'thought-main',
      role: 'thinking',
      content: 'server diff looks clean',
    });
    expect(messages[2]).toMatchObject({
      id: 'assistant-main',
      role: 'assistant',
      content: 'waiting for agents',
    });
  });

  it('keeps foreground subagent launches separate from intervening thinking in safe projection', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('agent-fg-1', 'agent-fg-call-1', 'completed', 1, {
          toolName: 'agent',
          rawInput: undefined,
          rawOutput: undefined,
          preview: {
            kind: 'subagent_delegation',
            agentName: 'reviewer',
            task: 'Review A',
          },
        }),
        textBlock('thought-between', 'thought', 'thinking between agents', 2),
        toolBlock('agent-fg-2', 'agent-fg-call-2', 'completed', 3, {
          toolName: 'agent',
          rawInput: undefined,
          rawOutput: undefined,
          preview: {
            kind: 'subagent_delegation',
            agentName: 'reviewer',
            task: 'Review B',
          },
        }),
      ],
      { safeToolProjection: true },
    );

    const items = groupParallelAgents(messages);

    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      type: 'message',
      message: { role: 'tool_group' },
    });
    expect(items[1]).toMatchObject({
      type: 'message',
      message: { role: 'thinking', content: 'thinking between agents' },
    });
    expect(items[2]).toMatchObject({
      type: 'message',
      message: { role: 'tool_group' },
    });
    expect(items.some((item) => item.type === 'parallel_agents')).toBe(false);
  });

  it('keeps unparented assistant text in the main transcript', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1', 'agent-call-1', 'in_progress', 10, {
        title: 'Agent: first',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-2', 'agent-call-2', 'in_progress', 20, {
        title: 'Agent: second',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      textBlock('a1', 'assistant', 'unparented stream', 30),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'agent-call-1' }],
    });
    expect(messages[1]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'agent-call-2' }],
    });
    const assistant = messages.find((message) => message.role === 'assistant');
    expect(assistant).toMatchObject({ content: 'unparented stream' });
    expect(
      messages[1]?.role === 'tool_group' && messages[1].tools[0],
    ).not.toHaveProperty('subContent');
  });

  it('merges streaming assistant chunks into one message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'hello ', 1, true),
      textBlock('a2', 'assistant', 'world', 2, false),
    ]);

    expect(messages).toEqual([
      {
        id: 'a1',
        role: 'assistant',
        content: 'hello world',
        isStreaming: false,
        timestamp: 1,
      },
    ]);
  });

  it('keeps adjacent slash-command output and model replies separate', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'Earlier model text.', 1),
      textBlock('command', 'assistant', 'Skill notice.', 2, false, {
        meta: { source: 'slash_command' },
      }),
      textBlock('a2', 'assistant', 'Model reply.', 3, true),
    ]);

    expect(messages).toMatchObject([
      { role: 'assistant', content: 'Earlier model text.' },
      { role: 'assistant', content: 'Skill notice.', source: 'slash_command' },
      { role: 'assistant', content: 'Model reply.', isStreaming: true },
    ]);
    expect(messages[0]).not.toHaveProperty('source');
    expect(messages[2]).not.toHaveProperty('source');
  });

  it('keeps identity-tagged assistant segments as separate messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'first', 1, false, {
        segmentId: 'record-1:0',
      }),
      textBlock('a2', 'assistant', 'second', 2, false, {
        segmentId: 'record-2:0',
      }),
    ]);

    expect(messages).toMatchObject([
      { id: 'a1', role: 'assistant', content: 'first' },
      { id: 'a2', role: 'assistant', content: 'second' },
    ]);
  });

  it('creates standalone user_shell message for user shell output', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('u1', 'user', '! ls', 1),
      userShellBlock('sh1', 'file1.ts\nfile2.ts\n', 'ls', 2),
      statusBlock('st1', 'Shell command exited with code 0', 3),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ role: 'user', content: '! ls' });
    expect(messages[1]).toMatchObject({
      id: 'sh1',
      role: 'user_shell',
      command: 'ls',
      output: 'file1.ts\nfile2.ts\n',
    });
    expect(messages[2]).toMatchObject({
      role: 'system',
      content: 'Shell command exited with code 0',
    });
  });

  it('filters language_changed daemon debug noise', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'debug-1',
        kind: 'debug',
        debugReason: 'unrecognized_event',
        text:
          'language_changed (unrecognized daemon event): ' +
          '{"sessionId":"dd699cc0-6ef7-4882-92d9-1076ac5b87e9",' +
          '"language":"en","outputLanguage":"English","refreshed":true}',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as DaemonTranscriptBlock,
    ]);

    expect(messages).toEqual([]);
  });

  it('filters legacy unrecognized-event blocks that carry no debugReason', () => {
    // `WebShellTranscript` takes already-projected blocks from its caller, so
    // blocks projected or persisted by an SDK older than `debugReason` still
    // arrive with no reason. They must keep being filtered — and not only the
    // two event types that used to be suppressed by name.
    const legacy = (id: string, text: string) =>
      ({
        id,
        kind: 'debug',
        text,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }) as DaemonTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([
      legacy(
        'legacy-1',
        'language_changed (unrecognized daemon event): {"language":"en"}',
      ),
      legacy(
        'legacy-2',
        'session_cwd_changed (unrecognized daemon event): {"cwd":"/work"}',
      ),
      legacy(
        'legacy-3',
        'some_future_event (unrecognized daemon event): {"a":1}',
      ),
    ]);

    expect(messages).toEqual([]);
  });

  it('filters unrecognized session_update kinds the daemon adds later', () => {
    // The event kind here is deliberately one no normalizer case handles: the
    // filter must key off `debugReason`, not a list of known-noisy prefixes.
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'debug-2',
        kind: 'debug',
        debugReason: 'unrecognized_session_update',
        text: 'some_future_kind: {"payload":{"nested":"json"}}',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as DaemonTranscriptBlock,
    ]);

    expect(messages).toEqual([]);
  });

  it('keys the filter off the unrecognized_ category prefix, not the enum', () => {
    // A newer SDK may stamp reasons this build's `DaemonUiDebugReason` does
    // not list; the category prefix is the contract. `unrecognized_*` noise
    // hides, `malformed_*` defect signals keep rendering.
    const block = (id: string, debugReason: string, text: string) =>
      ({
        id,
        kind: 'debug',
        debugReason,
        text,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }) as DaemonTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([
      block(
        'future-unrecognized',
        'unrecognized_tool_frame',
        'tool_frame: {"frameId":"f1"}',
      ),
      block(
        'future-malformed',
        'malformed_tool_frame',
        'tool_frame: broken frame payload',
      ),
    ]);

    expect(messages.map((m) => m.id)).toEqual(['future-malformed']);
  });

  it('keeps malformed-payload debug blocks visible', () => {
    // A frame the client *does* know about arrived broken — that is a real
    // defect signal, not forward-compatibility noise.
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'debug-3',
        kind: 'debug',
        debugReason: 'malformed_payload',
        text: 'memory_changed: malformed memory_changed payload',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as DaemonTranscriptBlock,
    ]);

    expect(messages).toEqual([
      {
        id: 'debug-3',
        role: 'system',
        content: 'memory_changed: malformed memory_changed payload',
        variant: 'info',
        timestamp: 1,
      },
    ]);
  });

  it('filters legacy usage_update and a2ui blocks that carry no debugReason', () => {
    // The original spam report. #8790 stopped the SDK inserting new
    // `usage_update` blocks, but a transcript persisted or projected before
    // that still holds them, and `WebShellTranscript` renders whatever its
    // caller passes — so without this the reported spam returns on upgrade.
    const legacy = (id: string, text: string) =>
      ({
        id,
        kind: 'debug',
        text,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }) as DaemonTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([
      legacy('legacy-usage', 'usage_update: {"used":46351,"size":1000000}'),
      legacy('legacy-a2ui', 'a2ui: {"surfaceId":"s1","commands":[]}'),
    ]);

    expect(messages).toEqual([]);
  });

  it('filters legacy projections whose payload is not an object', () => {
    // `DaemonEvent.data` is `unknown`, and `stringifyJson` returns strings
    // verbatim, primitives as `42` / `true` / `null`, and `''` for undefined.
    // Keying the match on a leading `{` let all of those through.
    const legacy = (id: string, payload: string) =>
      ({
        id,
        kind: 'debug',
        text: `some_future_event (unrecognized daemon event): ${payload}`,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }) as DaemonTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([
      legacy('obj', '{"a":1}'),
      legacy('arr', '[1,2]'),
      legacy('str', 'plain text payload'),
      legacy('num', '42'),
      legacy('bool', 'true'),
      legacy('null', 'null'),
      legacy('empty', ''),
    ]);

    expect(messages).toEqual([]);
  });

  it('only matches the legacy shape, never a quoted marker or a status block', () => {
    // The text match is a compatibility shim, so it must be scoped to `debug`
    // blocks and anchored to the whole projection. Matching the marker as a
    // substring would hide any block that merely relays it.
    const block = (
      id: string,
      kind: string,
      text: string,
      extra: Record<string, unknown> = {},
    ) =>
      ({
        id,
        kind,
        text,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
        ...extra,
      }) as DaemonTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([
      // A status line is real content even when it quotes the marker.
      block(
        'status-1',
        'status',
        'peer reported (unrecognized daemon event): malformed frame',
      ),
      // A legacy malformed payload relaying an upstream message.
      block(
        'legacy-malformed',
        'debug',
        'permission_request: {"message":"peer said (unrecognized daemon event): x"}',
      ),
      // A client-dispatched summary that happens to quote it.
      block(
        'client-1',
        'debug',
        'Model switch failed: upstream said (unrecognized daemon event): x',
        { source: 'model_switch_summary' },
      ),
      // A status block whose text starts with a suppressed session-update kind.
      block('status-2', 'status', 'usage_update: {"used":1}'),
    ]);

    expect(messages.map((m) => m.id)).toEqual([
      'status-1',
      'legacy-malformed',
      'client-1',
      'status-2',
    ]);
  });

  it('does not let the legacy prefixes swallow prose or classified blocks', () => {
    // The prefix list is a compatibility shim for a specific projection
    // shape, not a content filter: it must not hide a block the normalizer
    // explicitly classified, nor text that merely starts with the word.
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'malformed-1',
        kind: 'debug',
        debugReason: 'malformed_payload',
        text: 'usage_update: {"used":1}',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as DaemonTranscriptBlock,
      {
        id: 'prose-1',
        kind: 'debug',
        text: 'usage_update: rejected by the proxy',
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      } as DaemonTranscriptBlock,
    ]);

    expect(messages.map((m) => m.id)).toEqual(['malformed-1', 'prose-1']);
  });

  it('keeps client-dispatched debug blocks that carry no debugReason', () => {
    // Web Shell dispatches its own `debug` event for the model-switch summary.
    // Only the normalizer stamps `debugReason`, so client-side debug blocks
    // must not be swept up by the unrecognized-event filter.
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'debug-4',
        kind: 'debug',
        text: 'Model switched to qwen3-coder-plus',
        source: 'model_switch_summary',
        data: { modelId: 'qwen3-coder-plus' },
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as DaemonTranscriptBlock,
    ]);

    expect(messages).toEqual([
      {
        id: 'debug-4',
        role: 'system',
        content: 'Model switched to qwen3-coder-plus',
        variant: 'info',
        timestamp: 1,
        source: 'model_switch_summary',
        data: { modelId: 'qwen3-coder-plus' },
      },
    ]);
  });

  it('filters SDK model switch status noise', () => {
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('st1', 'Model switched: qwen3-coder-plus(openai)', 1),
    ]);

    expect(messages).toEqual([]);
  });

  it('preserves structured status source and data', () => {
    const data = {
      kind: 'set',
      condition: 'ship goal sync',
      setAt: 1234,
    };
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('goal-1', '', 1, {
        source: 'goal',
        data,
      }),
    ]);

    expect(messages).toEqual([
      {
        id: 'goal-1',
        role: 'system',
        content: '',
        variant: 'info',
        source: 'goal',
        data,
        timestamp: 1,
      },
    ]);
  });

  it('appends shell output to preceding tool_group', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('t1', 'tc1', 'completed', 1, {
          toolName: 'bash',
          toolKind: 'execute',
        }),
        shellBlock('sh1', 'output text', 2),
      ],
      { includeSourceIdentity: true },
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      sourceBlockIds: ['t1', 'sh1'],
      tools: [
        {
          callId: 'tc1',
          rawOutput: 'output text',
          sourceBlockIds: ['t1', 'sh1'],
        },
      ],
    });
  });

  it('keeps shell output attached when the tool later completes', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'in_progress', 1, {
        toolName: 'bash',
        toolKind: 'execute',
      }),
      shellBlock('sh1', 'output text', 2),
      toolBlock('t2', 'tc1', 'completed', 3, {
        toolName: 'bash',
        toolKind: 'execute',
        title: 'Shell complete',
        updatedAt: 4,
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toMatchObject({
      callId: 'tc1',
      title: 'Shell complete',
      status: 'completed',
      rawOutput: 'output text',
      endTime: 4,
    });
  });

  it('does not stringify structured raw output before shell text', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, {
        toolName: 'bash',
        toolKind: 'execute',
        rawOutput: { type: 'structured' },
      }),
      shellBlock('sh1', 'output text', 2),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.rawOutput).toBe('output text');
  });

  it('concatenates multiple shell blocks after user message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('u1', 'user', '! find .', 1),
      shellBlock('sh1', 'chunk1\n', 2),
      shellBlock('sh2', 'chunk2\n', 3),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: 'tool_group',
      tools: [{ rawOutput: 'chunk1\nchunk2\n' }],
    });
  });

  it('attaches shell output to the running execute tool in a merged group', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc-bash', 'running', 1, {
        toolName: 'bash',
        toolKind: 'execute',
      }),
      toolBlock('t2', 'tc-read', 'completed', 2, { toolName: 'Read' }),
      shellBlock('sh1', 'bash output', 3),
    ]);

    expect(messages).toHaveLength(1);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    expect(tools?.[0]).toMatchObject({
      callId: 'tc-bash',
      rawOutput: 'bash output',
    });
    expect(tools?.[1]?.rawOutput).toBeUndefined();
  });

  it('attaches shell output to the most recent running execute tool', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc-bash-1', 'completed', 1, {
        toolName: 'bash',
        toolKind: 'execute',
        rawOutput: 'first output',
      }),
      toolBlock('t2', 'tc-bash-2', 'running', 2, {
        toolName: 'bash',
        toolKind: 'execute',
      }),
      shellBlock('sh1', 'second output', 3),
    ]);

    expect(messages).toHaveLength(1);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    expect(tools?.[0]).toMatchObject({
      callId: 'tc-bash-1',
      rawOutput: 'first output',
    });
    expect(tools?.[1]).toMatchObject({
      callId: 'tc-bash-2',
      rawOutput: 'second output',
    });
  });

  it('falls back to the last execute tool when every status is terminal', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc-bash', 'completed', 1, {
        toolName: 'bash',
        toolKind: 'execute',
      }),
      toolBlock('t2', 'tc-read', 'completed', 2, { toolName: 'Read' }),
      shellBlock('sh1', 'replayed output', 3),
    ]);

    expect(messages).toHaveLength(1);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    expect(tools?.[0]).toMatchObject({
      callId: 'tc-bash',
      rawOutput: 'replayed output',
    });
    expect(tools?.[1]?.rawOutput).toBeUndefined();
  });

  it('merges thought across interleaved tool blocks but splits content after tools', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'thinking part 1', 1),
      toolBlock('tool1', 'tc1', 'completed', 2, { toolName: 'Read' }),
      textBlock('t2', 'thought', ' thinking part 2', 3),
      textBlock('a1', 'assistant', 'response part 1', 4),
      toolBlock('tool2', 'tc2', 'completed', 5, { toolName: 'Edit' }),
      textBlock('a2', 'assistant', ' response part 2', 6),
    ]);

    expect(messages).toMatchObject([
      { role: 'thinking', content: 'thinking part 1' },
      { role: 'tool_group', tools: [{ callId: 'tc1' }] },
      { role: 'thinking', content: ' thinking part 2' },
      { role: 'assistant', content: 'response part 1' },
      { role: 'tool_group', tools: [{ callId: 'tc2' }] },
      { role: 'assistant', content: ' response part 2' },
    ]);
  });

  it('keeps thought blocks after tool groups in transcript order', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'first thought', 1),
      toolBlock('tool1', 'tc1', 'completed', 2, { toolName: 'Read' }),
      textBlock('t2', 'thought', 'second thought', 3),
      toolBlock('tool2', 'tc2', 'completed', 4, { toolName: 'ListFiles' }),
      textBlock('t3', 'thought', 'third thought', 5),
      toolBlock('tool3', 'tc3', 'completed', 6, { toolName: 'Glob' }),
      textBlock('t4', 'thought', 'final thought', 7),
    ]);

    expect(messages).toMatchObject([
      { role: 'thinking', content: 'first thought' },
      { role: 'tool_group', tools: [{ callId: 'tc1' }] },
      { role: 'thinking', content: 'second thought' },
      { role: 'tool_group', tools: [{ callId: 'tc2' }] },
      { role: 'thinking', content: 'third thought' },
      { role: 'tool_group', tools: [{ callId: 'tc3' }] },
      { role: 'thinking', content: 'final thought' },
    ]);
  });

  it('preserves title, args, and rawOutput on completed parallel agents', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1', 'call-1', 'completed', 10, {
        title: 'Agent: 分析项目核心原理',
        toolName: 'agent',
        rawInput: {
          description: '分析项目核心原理',
          prompt: '请分析...',
          subagent_type: 'general-purpose',
          run_in_background: true,
        },
        rawOutput: {
          type: 'task_execution',
          subagentName: 'general-purpose',
          taskDescription: '分析项目核心原理',
          status: 'background',
        },
        updatedAt: 11,
      }),
      toolBlock('agent-2', 'call-2', 'completed', 10, {
        title: 'Agent: 分析项目使用场景和性能',
        toolName: 'agent',
        rawInput: {
          description: '分析项目使用场景和性能',
          prompt: '请分析...',
          subagent_type: 'general-purpose',
          run_in_background: true,
        },
        rawOutput: {
          type: 'task_execution',
          subagentName: 'general-purpose',
          taskDescription: '分析项目使用场景和性能',
          status: 'background',
        },
        updatedAt: 11,
      }),
    ]);

    expect(messages).toHaveLength(2);
    const tool1 =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    const tool2 =
      messages[1].role === 'tool_group' ? messages[1].tools[0] : undefined;
    expect(tool1).toMatchObject({
      callId: 'call-1',
      title: 'Agent: 分析项目核心原理',
      args: { description: '分析项目核心原理' },
      rawOutput: { taskDescription: '分析项目核心原理' },
    });
    expect(tool2).toMatchObject({
      callId: 'call-2',
      title: 'Agent: 分析项目使用场景和性能',
      args: { description: '分析项目使用场景和性能' },
      rawOutput: { taskDescription: '分析项目使用场景和性能' },
    });
  });

  it('keeps cancelled subagent tools complete with cancellation reason', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: Analyze TanStack Virtual architecture',
        toolName: 'agent',
        rawInput: {
          description: 'Analyze TanStack Virtual architecture',
          subagent_type: 'general-purpose',
        },
      }),
      toolBlock('agent-end', 'agent-1', 'cancelled', 20, {
        title: 'Agent: Analyze TanStack Virtual architecture',
        toolName: 'agent',
        details: 'Agent was cancelled by user',
        updatedAt: 30,
      }),
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'completed',
          wasCancelled: true,
          endTime: 30,
          rawOutput: {
            status: 'cancelled',
            reason: 'Agent was cancelled by user',
            text: 'Agent was cancelled by user',
          },
        },
      ],
    });
  });

  it('does not merge assistant text across user message boundaries', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'first reply', 1),
      toolBlock('tool1', 'tc1', 'completed', 2, { toolName: 'Read' }),
      textBlock('u1', 'user', 'follow up', 3),
      textBlock('a2', 'assistant', 'second reply', 4),
    ]);

    const assistantMsgs = messages.filter((m) => m.role === 'assistant');
    expect(assistantMsgs).toHaveLength(2);
    expect(assistantMsgs[0]).toMatchObject({ content: 'first reply' });
    expect(assistantMsgs[1]).toMatchObject({ content: 'second reply' });
  });

  it('skips non-agent permission blocks', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'let me run that', 1),
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Allow Bash?',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: { toolCallId: 'tc-1', rawInput: { command: 'ls' } },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      textBlock('a2', 'assistant', ' done', 3),
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'let me run that done',
    });
  });

  it('renders typed todo results after raw fields are removed', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('todo-typed', 'todo-call', 'completed', 1, {
          toolName: 'todo_write',
          preview: {
            kind: 'todo_list',
            entries: [
              {
                id: 'implement',
                content: 'Implement contract',
                status: 'completed',
                blockedBy: ['audit'],
              },
            ],
            planId: 'plan-1',
            revision: 2,
          },
          resultPreview: {
            kind: 'todo_list',
            entries: [
              {
                id: 'implement',
                content: 'Implement contract',
                status: 'completed',
                blockedBy: ['audit'],
              },
            ],
            planId: 'plan-1',
            revision: 2,
          },
          rawInput: undefined,
          rawOutput: undefined,
          content: undefined,
        }),
      ],
      { includeSourceIdentity: true, safeToolProjection: true },
    );

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        sourceBlockIds: ['todo-typed'],
        tools: [
          {
            callId: 'todo-call',
            sourceBlockIds: ['todo-typed'],
            rawOutput: {
              entries: [
                {
                  content: 'Implement contract',
                  status: 'completed',
                },
              ],
              plan: { id: 'plan-1', revision: 2 },
            },
          },
        ],
      },
    ]);
  });

  it('keeps safe todo preview entries extractable with a text result', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('todo-safe', 'todo-call', 'failed', 1, {
          toolName: 'todo_write',
          preview: {
            kind: 'todo_list',
            entries: [
              {
                id: 'implement',
                content: 'Implement contract',
                status: 'pending',
              },
            ],
            planId: 'plan-1',
            revision: 2,
          },
          resultPreview: {
            kind: 'text',
            text: 'Todo completion blocked',
          },
        }),
      ],
      { safeToolProjection: true },
    );
    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;

    expect(tool?.args).toMatchObject({
      entries: [{ content: 'Implement contract', status: 'pending' }],
    });
    expect(tool && extractTodosFromToolCall(tool)).toEqual([
      {
        id: 'implement',
        content: 'Implement contract',
        status: 'pending',
      },
    ]);
  });

  it('preserves typed file diff previews after raw fields are removed', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('diff-typed', 'diff-call', 'completed', 1, {
          toolName: 'edit',
          preview: {
            kind: 'file_diff',
            path: 'document.ts',
            oldText: 'old content',
            newText: 'DOCUMENT_DIFF_DETAIL',
          },
          resultPreview: { kind: 'text', text: 'Diff completed' },
          rawInput: undefined,
          rawOutput: undefined,
          content: undefined,
        }),
      ],
      { safeToolProjection: true },
    );

    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toMatchObject({
      args: {
        path: 'document.ts',
        oldText: 'old content',
        newText: 'DOCUMENT_DIFF_DETAIL',
      },
      rawOutput: 'Diff completed',
    });
  });

  it.each([
    { name: 'missing input', input: undefined },
    { name: 'null input', input: null },
    { name: 'name argument', input: { name: 'health' } },
    { name: 'toolName argument', input: { toolName: 'health' } },
  ])('does not infer empty MCP args from a preview: $name', ({ input }) => {
    const toolName = 'mcp__sample__ping';
    const title = 'ping (sample MCP Server): {}';
    const preview = createDaemonToolPreview(input, { toolName, title });
    expect(preview).toEqual({
      kind: 'mcp_invocation',
      serverId: 'sample',
      toolName: 'ping',
    });
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('mcp-safe', 'mcp-call', 'completed', 1, {
          toolName,
          title,
          preview,
          rawInput: undefined,
        }),
      ],
      { safeToolProjection: true },
    );
    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;

    expect(tool).toBeDefined();
    expect(tool?.args).toBeUndefined();
    expect(getToolDescription(tool!)).toBe(title);
  });

  it.each(['cancelled', 'canceled'])(
    'keeps %s edits unapplied in safe projection',
    (status) => {
      const messages = transcriptBlocksToDaemonMessages(
        [
          toolBlock('diff-cancelled', 'diff-call', status, 1, {
            toolName: 'edit',
            preview: {
              kind: 'file_diff',
              path: 'document.ts',
              oldText: 'old content',
              newText: 'attempted content',
            },
            resultPreview: { kind: 'text', text: 'Edit cancelled' },
          }),
        ],
        { safeToolProjection: true },
      );

      const tool =
        messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
      expect(tool).toMatchObject({ status: 'failed' });
    },
  );

  it('keeps raw tool data authoritative in the default projection', () => {
    const rawInput = {
      file_path: 'src/generated.ts',
      content: 'RAW_INPUT_CONTENT\nSECOND_LINE\n',
    };
    const rawOutput = {
      returnDisplay: 'RAW_RESULT',
      audit: 'KEEP_ME',
    };
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('write-raw', 'write-call', 'completed', 1, {
        toolName: 'write_file',
        rawInput,
        rawOutput,
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'PREVIEW_NEW_TEXT\n',
        },
        resultPreview: { kind: 'text', text: 'SAFE_RESULT' },
      }),
    ]);

    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.args).toEqual(rawInput);
    expect(tool?.rawOutput).toEqual(rawOutput);
  });

  it('does not inspect typed projections in the default projection', () => {
    const malformedTypedBlock = {
      ...toolBlock('write-malformed', 'write-call', 'completed', 1, {
        toolName: 'write_file',
        rawInput: { content: 'RAW_INPUT' },
        rawOutput: 'RAW_OUTPUT',
      }),
      preview: { kind: 'todo_list' },
      resultPreview: { kind: 'todo_list' },
    } as unknown as DaemonToolTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([malformedTypedBlock]);
    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.args).toEqual({ content: 'RAW_INPUT' });
    expect(tool?.rawOutput).toBe('RAW_OUTPUT');
  });

  it('does not consume typed tool projections in the default projection', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('write-preview-only', 'write-call', 'completed', 1, {
        toolName: 'write_file',
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'SAFE_CONTENT\n',
        },
        resultPreview: { kind: 'text', text: 'SAFE_RESULT' },
      }),
    ]);

    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(messages).toHaveLength(1);
    expect(tool).toBeDefined();
    expect(tool?.args).toBeUndefined();
    expect(tool?.rawOutput).toBeUndefined();
  });

  it('does not replace raw tool data with completion previews', () => {
    const rawInput = {
      file_path: 'src/generated.ts',
      content: 'RAW_START_CONTENT\n',
    };
    const rawOutput = { audit: 'RAW_START_RESULT' };
    const blocks = [
      toolBlock('write-start', 'write-call', 'in_progress', 1, {
        toolName: 'write_file',
        rawInput,
        rawOutput,
      }),
      toolBlock('write-complete', 'write-call', 'completed', 2, {
        toolName: 'write_file',
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'SAFE_COMPLETION_CONTENT\n',
        },
        resultPreview: { kind: 'text', text: 'SAFE_COMPLETION_RESULT' },
      }),
    ];

    const messages = transcriptBlocksToDaemonMessages(blocks);
    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.args).toEqual(rawInput);
    expect(tool?.rawOutput).toEqual(rawOutput);
  });

  it('uses completion previews when multi-block safe projection is explicit', () => {
    const blocks = [
      toolBlock('write-start', 'write-call', 'in_progress', 1, {
        toolName: 'write_file',
        rawInput: {
          file_path: 'src/generated.ts',
          content: 'RAW_START_CONTENT\n',
        },
        rawOutput: { audit: 'RAW_START_RESULT' },
      }),
      toolBlock('write-complete', 'write-call', 'completed', 2, {
        toolName: 'write_file',
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'SAFE_COMPLETION_CONTENT\n',
        },
        resultPreview: { kind: 'text', text: 'SAFE_COMPLETION_RESULT' },
      }),
    ];

    const messages = transcriptBlocksToDaemonMessages(blocks, {
      safeToolProjection: true,
    });
    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.args).toEqual({
      path: 'src/generated.ts',
      newText: 'SAFE_COMPLETION_CONTENT\n',
    });
    expect(tool?.rawOutput).toBe('SAFE_COMPLETION_RESULT');
  });

  it('uses typed tool projections when safe projection is explicit', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('write-safe', 'write-call', 'completed', 1, {
          toolName: 'write_file',
          rawInput: {
            file_path: 'src/generated.ts',
            content: 'RAW_INPUT_CONTENT\n',
          },
          rawOutput: { audit: 'DO_NOT_EXPORT' },
          preview: {
            kind: 'file_diff',
            path: 'src/generated.ts',
            newText: 'SAFE_CONTENT\n',
          },
          resultPreview: { kind: 'text', text: 'SAFE_RESULT' },
        }),
      ],
      { safeToolProjection: true },
    );

    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.args).toEqual({
      path: 'src/generated.ts',
      newText: 'SAFE_CONTENT\n',
    });
    expect(tool?.rawOutput).toBe('SAFE_RESULT');
  });

  it('never falls back to raw tool data in safe projection', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('raw-only', 'raw-only-call', 'completed', 1, {
          toolName: 'custom_tool',
          rawInput: { secret: 'RAW_INPUT' },
          rawOutput: { secret: 'RAW_OUTPUT' },
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'RAW_CONTENT' },
            },
          ],
          preview: { kind: 'generic' },
          resultPreview: undefined,
        }),
      ],
      { safeToolProjection: true },
    );

    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(messages).toHaveLength(1);
    expect(tool).toMatchObject({ callId: 'raw-only-call' });
    expect(tool?.args).toBeUndefined();
    expect(tool?.rawOutput).toBeUndefined();
    expect(tool?.content).toBeUndefined();
  });

  it('renders resolved permission history from safe identity fields', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'permission-safe',
          kind: 'permission',
          requestId: 'request-safe',
          title: 'Allow file read?',
          options: [{ optionId: 'reject', label: 'Reject', raw: null }],
          preview: { kind: 'file_read', path: 'src/index.ts' },
          toolCallId: 'read-safe',
          toolName: 'read',
          toolKind: 'read',
          resolved: 'rejected',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      { includeSourceIdentity: true, safeToolProjection: true },
    );

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        sourceBlockIds: ['permission-safe'],
        tools: [
          {
            callId: 'read-safe',
            toolName: 'read',
            status: 'failed',
            args: { path: 'src/index.ts' },
          },
        ],
      },
    ]);

    const neutral = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'permission-neutral',
          kind: 'permission',
          requestId: 'request-neutral',
          title: 'Permission resolved',
          options: [],
          preview: { kind: 'file_read', path: 'src/index.ts' },
          toolCallId: 'read-neutral',
          toolName: 'read',
          resolved: 'resolved',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      { safeToolProjection: true },
    );
    expect(neutral).toMatchObject([
      {
        role: 'tool_group',
        tools: [{ callId: 'read-neutral', status: 'completed' }],
      },
    ]);

    const runtimeNeutral = transcriptBlocksToDaemonMessages([
      {
        id: 'permission-neutral-runtime',
        kind: 'permission',
        requestId: 'request-neutral-runtime',
        title: 'Permission resolved',
        options: [],
        preview: { kind: 'file_read', path: 'src/index.ts' },
        toolCallId: 'read-neutral-runtime',
        toolName: 'read',
        resolved: 'resolved',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);
    expect(runtimeNeutral).toEqual([]);
  });

  it('retains every source block when assistant blocks merge', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        textBlock('assistant-a', 'assistant', 'A', 1),
        textBlock('assistant-b', 'assistant', 'B', 2),
      ],
      { includeSourceIdentity: true },
    );

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'AB',
        sourceBlockIds: ['assistant-a', 'assistant-b'],
      },
    ]);
  });

  it('retains nested subagent sources on the top-level rendered item', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('agent-block', 'agent-call', 'completed', 1, {
          toolName: 'agent',
        }),
        textBlock('agent-text', 'assistant', 'Subagent result', 2, false, {
          parentToolCallId: 'agent-call',
        }),
        toolBlock('agent-child-tool', 'child-call', 'completed', 3, {
          toolName: 'read',
          parentToolCallId: 'agent-call',
        }),
      ],
      { includeSourceIdentity: true },
    );

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        sourceBlockIds: ['agent-block', 'agent-text', 'agent-child-tool'],
        tools: [
          {
            callId: 'agent-call',
            sourceBlockIds: ['agent-block', 'agent-text', 'agent-child-tool'],
            subTools: [
              {
                callId: 'child-call',
                sourceBlockIds: ['agent-child-tool'],
              },
            ],
          },
        ],
      },
    ]);
  });

  it('does not synthesize a generic tool card for AskUserQuestion permissions', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'I will ask for student info.', 1),
      {
        id: 'perm-ask-1',
        kind: 'permission',
        requestId: 'req-ask-1',
        sessionId: 'sess-1',
        title: 'Ask user 4 questions',
        options: [{ optionId: 'proceed_once', label: 'Submit', raw: {} }],
        toolCall: {
          toolCallId: 'ask-call-1',
          kind: 'think',
          status: 'pending',
          title: 'Ask user 4 questions',
          rawInput: {
            questions: [
              {
                header: '姓名',
                question: '请输入学生的姓名：',
                options: [{ label: '张三', description: '示例姓名' }],
              },
            ],
          },
        },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'I will ask for student info.',
    });
  });

  it.each([false, true])(
    'uses AskUserQuestion permission details regardless of block order (tool first=%s)',
    (toolFirst) => {
      const blocks: DaemonTranscriptBlock[] = [
        {
          id: 'perm-ask-1',
          kind: 'permission',
          requestId: 'req-ask-1',
          sessionId: 'sess-1',
          title: 'Ask user 4 questions',
          options: [{ optionId: 'proceed_once', label: 'Submit', raw: {} }],
          toolCall: {
            toolCallId: 'ask-call-1',
            kind: 'think',
            status: 'pending',
            title: 'Ask user 4 questions',
            rawInput: {
              questions: [
                {
                  header: '姓名',
                  question: '请输入学生的姓名：',
                  options: [{ label: '张三', description: '示例姓名' }],
                },
              ],
            },
          },
          preview: { kind: 'generic' as const },
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 2,
          resolved: 'selected:proceed_once',
        },
        toolBlock('ask-tool-1', 'ask-call-1', 'completed', 3, {
          toolName: 'ask_user_question',
          title: 'ask_user_question',
          rawInput: {},
          rawOutput:
            'User has provided the following answers:\n\n**姓名**: 张三',
        }),
      ];
      const messages = transcriptBlocksToDaemonMessages(
        toolFirst ? blocks.reverse() : blocks,
      );

      expect(messages).toMatchObject([
        {
          role: 'tool_group',
          tools: [
            {
              callId: 'ask-call-1',
              title: 'Ask user 4 questions',
              args: {
                questions: [
                  {
                    header: '姓名',
                    question: '请输入学生的姓名：',
                    options: [{ label: '张三', description: '示例姓名' }],
                  },
                ],
              },
              rawOutput:
                'User has provided the following answers:\n\n**姓名**: 张三',
            },
          ],
        },
      ]);
    },
  );

  it('uses text content as raw output when a tool has no raw output', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('ask-failed', 'ask-call-failed', 'failed', 1, {
        toolName: 'ask_user_question',
        title: 'ask_user_question',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Question 1: "options" must contain between 2 and 4 options.',
            },
          },
        ] as DaemonToolTranscriptBlock['content'],
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        tools: [
          {
            callId: 'ask-call-failed',
            status: 'failed',
            rawOutput:
              'Question 1: "options" must contain between 2 and 4 options.',
          },
        ],
      },
    ]);
  });

  it('prefers AskUserQuestion failure text over echoed input', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('ask-failed', 'ask-call-failed', 'failed', 1, {
        toolName: 'ask_user_question',
        title: 'ask_user_question',
        rawInput: {
          questions: [
            {
              header: '学生姓名',
              question: '请输入学生姓名',
              options: [
                {
                  label: '输入姓名',
                  description: '请输入学生的完整姓名',
                },
              ],
            },
          ],
        },
        rawOutput: JSON.stringify({
          questions: [
            {
              header: '学生姓名',
              question: '请输入学生姓名',
            },
          ],
        }),
        details: JSON.stringify({
          questions: [
            {
              header: '学生姓名',
              question: '请输入学生姓名',
            },
          ],
        }),
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Question 1: "options" must contain between 2 and 4 options.',
            },
          },
        ] as DaemonToolTranscriptBlock['content'],
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        tools: [
          {
            callId: 'ask-call-failed',
            status: 'failed',
            rawOutput:
              'Question 1: "options" must contain between 2 and 4 options.',
          },
        ],
      },
    ]);
  });

  it('does not render pending permission blocks as tool messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-agent-1',
        kind: 'permission',
        requestId: 'req-agent-1',
        sessionId: 'sess-1',
        title: '查询阿里云官网活动',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-call-1',
          kind: 'other',
          status: 'pending',
          title: '查询阿里云官网活动',
          rawInput: {
            description: '查询阿里云官网活动',
            prompt: '请查询阿里云官网当前的活动信息。',
            subagent_type: 'general-purpose',
          },
        },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: 'perm-agent-2',
        kind: 'permission',
        requestId: 'req-agent-2',
        sessionId: 'sess-1',
        title: '查询百度云官网活动',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-call-2',
          kind: 'other',
          status: 'pending',
          title: '查询百度云官网活动',
          rawInput: {
            description: '查询百度云官网活动',
            prompt: '请查询百度云官网当前的活动信息。',
            subagent_type: 'general-purpose',
          },
        },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ]);

    expect(messages).toEqual([]);
  });

  it('merges the real subagent tool update after a permission block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-agent-1',
        kind: 'permission',
        requestId: 'req-agent-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'Explore', prompt: 'a' },
        },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      toolBlock('t1', 'agent-1', 'in_progress', 2, {
        toolName: 'Agent',
        title: 'Agent A running',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      toolBlock('t2', 'sub-a1', 'completed', 3, {
        toolName: 'web_fetch',
        parentToolCallId: 'agent-1',
        rawOutput: 'data-a',
      }),
    ]);

    expect(messages).toHaveLength(1);
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent).toMatchObject({
      callId: 'agent-1',
      toolName: 'Agent',
      title: 'Agent A running',
      status: 'in_progress',
    });
    expect(agent?.subTools).toHaveLength(1);
    expect(agent?.subTools?.[0]).toMatchObject({ callId: 'sub-a1' });
  });

  it('does not duplicate a permission block when the synthetic agent tool already exists', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'confirming', 1, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      {
        id: 'perm-agent-1',
        kind: 'permission',
        requestId: 'req-agent-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'Explore', prompt: 'a' },
        },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      toolBlock('t2', 'sub-a1', 'completed', 3, {
        toolName: 'web_fetch',
        parentToolCallId: 'agent-1',
        rawOutput: 'data-a',
      }),
    ]);

    expect(messages).toHaveLength(1);
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent).toMatchObject({
      callId: 'agent-1',
      toolName: 'Agent',
      title: 'Agent A',
      status: 'pending',
    });
    expect(agent?.subTools).toHaveLength(1);
    expect(agent?.subTools?.[0]).toMatchObject({ callId: 'sub-a1' });
  });

  it('keeps existing subagent status after approved permission resolves', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'in_progress', 1, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      {
        id: 'perm-agent-1',
        kind: 'permission',
        requestId: 'req-agent-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'Explore', prompt: 'a' },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:allow',
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ]);

    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent).toMatchObject({
      callId: 'agent-1',
      status: 'in_progress',
    });
  });

  it('uses resolved approved permission as agent placeholder until final update', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'Explore', prompt: 'a' },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:allow',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
      textBlock('thought-1', 'thought', 'inside agent', 3, false, {
        parentToolCallId: 'agent-1',
      }),
      toolBlock('child-1', 'child-tool-1', 'completed', 4, {
        toolName: 'web_fetch',
        parentToolCallId: 'agent-1',
        rawOutput: 'child output',
      }),
      toolBlock('t1', 'agent-1', 'completed', 5, {
        toolName: 'agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
        rawOutput: { type: 'task_execution', result: 'done' },
        updatedAt: 6,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent?.callId).toBe('agent-1');
    expect(agent?.status).toBe('completed');
    expect(agent?.subContent).toBe('inside agent');
    expect(agent?.subTools?.[0]).toMatchObject({
      callId: 'child-tool-1',
      toolName: 'web_fetch',
    });
  });

  it('does not put approved background permission placeholders on the active subagent stack', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: {
            subagent_type: 'Explore',
            prompt: 'a',
            run_in_background: true,
          },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:allow',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
      textBlock('thought-1', 'thought', 'background agent is running', 3),
      textBlock('assistant-1', 'assistant', 'main turn continues', 4),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'pending',
        },
      ],
    });
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent?.subContent).toBeUndefined();
    expect(messages[1]).toMatchObject({
      role: 'thinking',
      content: 'background agent is running',
    });
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: 'main turn continues',
    });
  });

  it('keeps approved regular tool permission visible until tool update arrives', () => {
    const pendingMessages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title:
          'Fetching content from https://www.aliyun.com/activity (format: markdown)',
        options: [{ optionId: 'proceed_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'webfetch-1',
          kind: 'fetch',
          rawInput: {
            url: 'https://www.aliyun.com/activity',
            prompt: 'list activities',
            format: 'markdown',
          },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:proceed_once',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);

    expect(pendingMessages).toHaveLength(1);
    const pendingTool =
      pendingMessages[0].role === 'tool_group'
        ? pendingMessages[0].tools[0]
        : undefined;
    expect(pendingTool).toMatchObject({
      callId: 'webfetch-1',
      toolName: 'web_fetch',
      status: 'in_progress',
      kind: 'fetch',
    });
    expect(pendingTool?.generatedUiToolCallId).toBeUndefined();

    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title:
          'Fetching content from https://www.aliyun.com/activity (format: markdown)',
        options: [{ optionId: 'proceed_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'webfetch-1',
          kind: 'fetch',
          rawInput: {
            url: 'https://www.aliyun.com/activity',
            prompt: 'list activities',
            format: 'markdown',
          },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:proceed_once',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
      toolBlock('t1', 'webfetch-1', 'completed', 3, {
        toolName: 'web_fetch',
        toolKind: 'fetch',
        title: 'WebFetch result',
        rawOutput: 'Content processed successfully.',
        updatedAt: 4,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toMatchObject({
      callId: 'webfetch-1',
      toolName: 'web_fetch',
      status: 'completed',
      rawOutput: 'Content processed successfully.',
      generatedUiToolCallId: 'webfetch-1',
    });
  });

  it('treats compound allow permission resolutions as approved', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Fetch page',
        options: [{ optionId: 'allow_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'webfetch-1',
          kind: 'fetch',
          rawInput: {
            url: 'https://example.com',
            prompt: 'read',
          },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:allow_once',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toMatchObject({
      callId: 'webfetch-1',
      status: 'in_progress',
    });
  });

  it('treats switch-to-default permission resolutions as approved', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Present HTML',
        options: [
          {
            optionId: 'proceed_once_and_switch_to_default',
            label: 'Switch to Default Mode and allow once (recommended)',
            raw: { kind: 'allow_once' },
          },
        ],
        toolCall: {
          toolCallId: 'mcp-1',
          kind: 'other',
          _meta: { toolName: 'mcp__agentic-pai__present_html' },
          rawInput: { path: 'interactive.html' },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:proceed_once_and_switch_to_default',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toMatchObject({
      callId: 'mcp-1',
      status: 'in_progress',
    });
  });

  it.each([
    'selected:proceed_once',
    'selected:proceed_once_and_switch_to_default',
  ])(
    'does not overwrite a completed tool with a later %s permission block',
    (resolved) => {
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('tool-1', 'mcp-1', 'completed', 1, {
          toolName: 'mcp__agentic-pai__present_html',
          rawOutput: '{"approved":true}',
          updatedAt: 3,
        }),
        {
          id: 'perm-1',
          kind: 'permission',
          requestId: 'req-1',
          sessionId: 'sess-1',
          title: 'Present HTML',
          options: [
            {
              optionId: resolved.slice('selected:'.length),
              label: 'Allow',
              raw: { kind: 'allow_once' },
            },
          ],
          toolCall: {
            toolCallId: 'mcp-1',
            kind: 'other',
            _meta: { toolName: 'mcp__agentic-pai__present_html' },
            rawInput: { path: 'interactive.html' },
          },
          preview: { kind: 'generic' as const },
          resolved,
          clientReceivedAt: 2,
          createdAt: 2,
          updatedAt: 4,
        },
      ]);

      const tool =
        messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
      expect(tool).toMatchObject({
        callId: 'mcp-1',
        status: 'completed',
        rawOutput: '{"approved":true}',
        endTime: 3,
      });
    },
  );

  it('renders rejected permission as completed agent card', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'first thinking', 1),
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: '查询阿里云官网活动',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'general-purpose', prompt: 'query' },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:cancel',
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 3,
      },
      textBlock('t2', 'thought', 'second thinking', 4),
      textBlock('a1', 'assistant', 'response text', 5),
    ]);

    expect(messages).toHaveLength(4);
    // First: thinking message
    expect(messages[0]).toMatchObject({
      role: 'thinking',
      content: 'first thinking',
    });
    // Second: completed agent card (not pending)
    const agentGroup = messages[1];
    expect(agentGroup.role).toBe('tool_group');
    if (agentGroup.role === 'tool_group') {
      expect(agentGroup.tools[0]).toMatchObject({
        callId: 'agent-1',
        status: 'failed',
        endTime: 3,
      });
    }
    // Third: second thinking, fourth: response (not absorbed into agent subContent)
    expect(messages[2]).toMatchObject({
      role: 'thinking',
      content: 'second thinking',
    });
    expect(messages[3]).toMatchObject({
      role: 'assistant',
      content: 'response text',
    });
  });

  it('does not treat negative approval words as approved permissions', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Deny', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'Explore', prompt: 'a' },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:not_approved',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);

    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent).toMatchObject({
      callId: 'agent-1',
      status: 'failed',
      endTime: 2,
    });
  });

  it('splits thought across permission boundary when content already exists', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'first thinking', 1),
      textBlock('a1', 'assistant', 'let me try this', 2),
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Allow Skill?',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: { toolCallId: 'tc-1', rawInput: { skill: 'codegraph' } },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 3,
        createdAt: 3,
        updatedAt: 3,
      },
      textBlock('t2', 'thought', 'second thinking', 4),
      textBlock('a2', 'assistant', 'different approach', 5),
    ]);

    expect(messages).toMatchObject([
      { role: 'thinking', content: 'first thinking' },
      { role: 'assistant', content: 'let me try this' },
      { role: 'thinking', content: 'second thinking' },
      { role: 'assistant', content: 'different approach' },
    ]);
  });

  it('converts error blocks to system error messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'err-1',
        kind: 'error' as const,
        text: 'Connection lost',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);

    expect(messages).toEqual([
      {
        id: 'err-1',
        role: 'system',
        content: 'Connection lost',
        variant: 'error',
        retryable: false,
        timestamp: 1,
      },
    ]);
  });

  it('marks turn_error blocks as retryable system errors', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'err-1',
        kind: 'error' as const,
        source: 'turn_error' as const,
        text: 'Request failed',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);

    expect(messages).toEqual([
      {
        id: 'err-1',
        role: 'system',
        content: 'Request failed',
        variant: 'error',
        retryable: true,
        source: 'turn_error',
        timestamp: 1,
      },
    ]);
  });

  it('renders loop detection errors from a structured localized label', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'err-loop',
          kind: 'error' as const,
          source: 'turn_error' as const,
          errorKind: 'loop_detected' as const,
          text: 'internal fallback',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      { labels: { loopDetected: 'Localized loop guidance.' } },
    );

    expect(messages[0]).toMatchObject({
      content: 'Localized loop guidance.',
      retryable: false,
      source: 'turn_error',
    });
  });

  it('prefers the cause label for a loop stop and falls back without one', () => {
    const loopError = (loop?: { loopType: string; loopReason?: string }) => ({
      id: 'err-loop',
      kind: 'error' as const,
      source: 'turn_error' as const,
      errorKind: 'loop_detected' as const,
      text: 'internal fallback',
      ...(loop ? { loop } : {}),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const labels = {
      loopDetected: 'Generic loop guidance.',
      loopDetectedFor: (loop: { loopType?: string; loopReason?: string }) =>
        loop.loopReason ? `Cause: ${loop.loopReason}` : undefined,
    };

    const [withCause] = transcriptBlocksToDaemonMessages(
      [
        loopError({
          loopType: 'turn_tool_call_cap',
          loopReason: 'explicit_cap',
        }),
      ],
      { labels },
    );
    const [unknownCause] = transcriptBlocksToDaemonMessages(
      [loopError({ loopType: 'turn_tool_call_cap' })],
      { labels },
    );
    const [noLoop] = transcriptBlocksToDaemonMessages([loopError()], {
      labels,
    });

    expect(withCause.content).toBe('Cause: explicit_cap');
    expect(unknownCause.content).toBe('Generic loop guidance.');
    expect(noLoop.content).toBe('Generic loop guidance.');
  });

  it('renders model stream interruption errors from structured errorKind labels', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'err-1',
          kind: 'error' as const,
          source: 'turn_error' as const,
          errorKind: 'model_stream_interrupted' as const,
          text: 'terminated',
          data: { diagnosticId: 'abc' },
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      {
        labels: {
          modelStreamInterrupted: 'Localized stream interruption.',
        },
      },
    );

    expect(messages).toEqual([
      {
        id: 'err-1',
        role: 'system',
        content: 'Localized stream interruption.',
        variant: 'error',
        retryable: true,
        source: 'turn_error',
        data: {
          diagnosticId: 'abc',
          errorKind: 'model_stream_interrupted',
        },
        timestamp: 1,
      },
    ]);
  });

  it('upgrades older daemon terminated turn errors to localized text', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'err-1',
          kind: 'error' as const,
          source: 'turn_error' as const,
          text: 'terminated',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      {
        labels: {
          modelStreamInterrupted: 'Localized stream interruption.',
        },
      },
    );

    expect(messages[0]).toMatchObject({
      content: 'Localized stream interruption.',
      retryable: true,
      source: 'turn_error',
    });
  });

  it('does not add data solely for structured errorKind labels', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'err-1',
          kind: 'error' as const,
          source: 'turn_error' as const,
          errorKind: 'model_stream_interrupted' as const,
          text: 'terminated',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      {
        labels: {
          modelStreamInterrupted: 'Localized stream interruption.',
        },
      },
    );

    expect(messages[0]).toMatchObject({
      content: 'Localized stream interruption.',
      retryable: true,
      source: 'turn_error',
    });
    expect(messages[0]).not.toHaveProperty('data');
  });

  it('preserves non-object error data when adding structured errorKind', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'err-1',
          kind: 'error' as const,
          source: 'turn_error' as const,
          errorKind: 'model_stream_interrupted' as const,
          text: 'terminated',
          data: 'diagnostic text',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      {
        labels: {
          modelStreamInterrupted: 'Localized stream interruption.',
        },
      },
    );

    expect(messages[0]).toMatchObject({
      data: {
        value: 'diagnostic text',
        errorKind: 'model_stream_interrupted',
      },
    });
  });

  it('converts debug blocks to system messages with info variant', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'dbg-1',
        kind: 'debug' as const,
        text: 'Session initialized',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);

    expect(messages).toEqual([
      {
        id: 'dbg-1',
        role: 'system',
        content: 'Session initialized',
        variant: 'info',
        timestamp: 1,
      },
    ]);
  });

  it('creates thinking message for thought-only blocks', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'let me think about this', 1),
    ]);

    expect(messages).toEqual([
      {
        id: 't1',
        role: 'thinking',
        content: 'let me think about this',
        isStreaming: false,
        timestamp: 1,
      },
    ]);
  });

  it('handles nested subagent via parentToolCallId', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('parent-start', 'parent-1', 'in_progress', 10, {
        title: 'Agent: outer',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      {
        id: 'child-start',
        kind: 'tool' as const,
        toolCallId: 'child-1',
        title: 'Agent: inner',
        status: 'in_progress',
        toolName: 'agent',
        preview: { kind: 'generic' as const },
        rawInput: { subagent_type: 'Explore' },
        parentToolCallId: 'parent-1',
        clientReceivedAt: 20,
        createdAt: 20,
        updatedAt: 20,
      },
      toolBlock('read-inner', 'read-1', 'completed', 30, {
        toolName: 'Read',
        title: 'Read file.ts',
        parentToolCallId: 'child-1',
      }),
      {
        id: 'child-end',
        kind: 'tool' as const,
        toolCallId: 'child-1',
        title: 'Agent: inner',
        status: 'completed',
        toolName: 'agent',
        preview: { kind: 'generic' as const },
        rawOutput: { type: 'task_execution' },
        parentToolCallId: 'parent-1',
        clientReceivedAt: 40,
        createdAt: 40,
        updatedAt: 40,
      },
      toolBlock('parent-end', 'parent-1', 'completed', 50, {
        title: 'Agent: outer',
        toolName: 'agent',
        rawOutput: { type: 'task_execution' },
      }),
    ]);

    expect(messages).toHaveLength(1);
    const parentTool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(parentTool?.callId).toBe('parent-1');
    expect(parentTool?.subTools).toHaveLength(1);
    const childTool = parentTool?.subTools?.[0];
    expect(childTool?.callId).toBe('child-1');
    expect(childTool?.subTools).toHaveLength(1);
    expect(childTool?.subTools?.[0]?.callId).toBe('read-1');
  });

  it('user message resets assistant merge state', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'first', 1),
      textBlock('u1', 'user', 'question', 2),
      textBlock('a2', 'assistant', 'second', 3),
    ]);

    expect(messages).toEqual([
      {
        id: 'a1',
        role: 'assistant',
        content: 'first',
        isStreaming: false,
        timestamp: 1,
      },
      { id: 'u1', role: 'user', content: 'question', timestamp: 2 },
      {
        id: 'a2',
        role: 'assistant',
        content: 'second',
        isStreaming: false,
        timestamp: 3,
      },
    ]);
  });

  it('keeps thought and assistant as separate messages without tools', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'analyzing...', 1),
      textBlock('a1', 'assistant', 'here is my answer', 2),
    ]);

    expect(messages).toEqual([
      {
        id: 't1',
        role: 'thinking',
        content: 'analyzing...',
        isStreaming: false,
        timestamp: 1,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'here is my answer',
        isStreaming: false,
        timestamp: 2,
      },
    ]);
  });

  it('returns empty array for empty blocks', () => {
    const messages = transcriptBlocksToDaemonMessages([]);
    expect(messages).toEqual([]);
  });

  it.each([' ', '\n', '\r\n', '\t'])(
    'omits a standalone whitespace assistant between tools and thinking: %j',
    (whitespace) => {
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('tool-1', 'call-1', 'completed', 1),
        textBlock('blank', 'assistant', whitespace, 2, true),
        textBlock('thought', 'thought', 'Check the next file.', 3, true),
        toolBlock('tool-2', 'call-2', 'completed', 4),
      ]);

      expect(messages.map((message) => message.role)).toEqual([
        'tool_group',
        'thinking',
        'tool_group',
      ]);
    },
  );

  it('preserves whitespace chunks within existing assistant prose and usage', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('first', 'assistant', 'First paragraph.', 1, true),
      textBlock('spacing', 'assistant', '\n\n', 2, true, {
        usage: { inputTokens: 10, outputTokens: 2 },
      }),
      textBlock('last', 'assistant', 'Second paragraph.\n', 3),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'First paragraph.\n\nSecond paragraph.\n',
        usage: { inputTokens: 10, outputTokens: 2 },
      },
    ]);
  });

  it('keeps status blocks in the main transcript while subagent is active', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: analyze',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      statusBlock('st1', 'Working on it...', 20),
      toolBlock('agent-end', 'agent-1', 'completed', 30, {
        title: 'Agent: analyze',
        toolName: 'agent',
        rawOutput: { type: 'task_execution' },
      }),
    ]);

    expect(messages).toHaveLength(2);
    const agentTool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agentTool?.subContent).toBeUndefined();
    expect(messages[1]).toMatchObject({
      id: 'st1',
      role: 'system',
      content: 'Working on it...',
      variant: 'info',
    });
  });

  it('renders prompt cancellation blocks as system messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      promptCancelledBlock('cancel-1', 20),
    ]);

    expect(messages).toEqual([
      {
        id: 'cancel-1',
        role: 'system',
        content: 'Request cancelled.',
        variant: 'info',
        source: 'prompt_cancelled',
        timestamp: 20,
      },
    ]);
  });

  it('preserves cancellation duration for rendering', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        ...promptCancelledBlock('cancel-1', 20),
        elapsedMs: 10999,
        promptId: 'p1',
      },
    ]);
    expect(messages[0]).toMatchObject({
      source: 'prompt_cancelled',
      data: { elapsedMs: 10999 },
    });
  });

  it('renders localized prompt cancellation messages', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [promptCancelledBlock('cancel-1', 20)],
      { labels: { promptCancelled: '请求已取消。' } },
    );

    expect(messages).toEqual([
      {
        id: 'cancel-1',
        role: 'system',
        content: '请求已取消。',
        variant: 'info',
        source: 'prompt_cancelled',
        timestamp: 20,
      },
    ]);
  });

  it('keeps assistant text after a completed agent in the main transcript', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1', 'call-1', 'completed', 10, {
        title: 'Agent: quick',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
        rawOutput: { type: 'task_execution' },
        updatedAt: 20,
      }),
      textBlock('a1', 'assistant', 'after agent', 25),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'call-1', status: 'completed' }],
    });
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'after agent',
    });
  });

  it('creates sibling tool groups for top-level subagents', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: first',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-2-start', 'agent-2', 'in_progress', 20, {
        title: 'Agent: second',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'agent-1' }],
    });
    expect(messages[1]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'agent-2' }],
    });
  });

  it('cancelled agent without details returns rawOutput as-is', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: working',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-end', 'agent-1', 'cancelled', 20, {
        title: 'Agent: working',
        toolName: 'agent',
        updatedAt: 25,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.status).toBe('completed');
    expect(tool?.endTime).toBe(25);
    expect(tool?.rawOutput).toBeUndefined();
  });

  it('cancelled agent with existing rawOutput object spreads and adds status/reason', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: analyze',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-end', 'agent-1', 'cancelled', 20, {
        title: 'Agent: analyze',
        toolName: 'agent',
        rawOutput: { type: 'task_execution', subagentName: 'general-purpose' },
        details: 'User cancelled',
        updatedAt: 30,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.rawOutput).toEqual({
      type: 'task_execution',
      subagentName: 'general-purpose',
      status: 'cancelled',
      reason: 'User cancelled',
    });
  });

  it('inferToolKind uses toolKind over toolName when both present', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, {
        toolName: 'bash',
        toolKind: 'search',
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.kind).toBe('search');
  });

  it('inferToolKind uses exact match for grep and glob', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'grep' }),
      toolBlock('t2', 'tc2', 'completed', 2, { toolName: 'glob' }),
      toolBlock('t3', 'tc3', 'completed', 3, { toolName: 'mygrep' }),
    ]);

    expect(messages).toHaveLength(1);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    expect(tools?.[0]?.kind).toBe('search');
    expect(tools?.[1]?.kind).toBe('search');
    expect(tools?.[2]?.kind).toBeUndefined();
  });

  it('does not fall back to input details as a non-cancelled tool result', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, {
        toolName: 'Read',
        rawOutput: undefined,
        details: 'some detail info',
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.rawOutput).toBeUndefined();
  });

  it('does not use content text as generic raw output', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, {
        toolName: 'custom_tool',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'rendered elsewhere' },
          },
        ] as DaemonToolTranscriptBlock['content'],
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.rawOutput).toBeUndefined();
    expect(tool?.content).toEqual([
      {
        type: 'content',
        content: { type: 'text', text: 'rendered elsewhere' },
      },
    ]);
  });

  it.each([false, undefined])(
    'keeps merged readiness true when a later block supplies %s',
    (subagentSessionReady) => {
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('ready', 'agent-1', 'in_progress', 10, {
          toolName: 'agent',
          subagentSessionReady: true,
        }),
        toolBlock('later', 'agent-1', 'in_progress', 20, {
          toolName: 'agent',
          subagentSessionReady,
        }),
      ]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ callId: 'agent-1', subagentSessionReady: true }],
      });
      if (messages[0].role === 'tool_group')
        expect(messages[0].tools).toHaveLength(1);
    },
  );

  it('mergeToolCall updates fields from completion block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: work',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-end', 'agent-1', 'completed', 20, {
        title: 'Agent: work done',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          executionMode: 'background',
          totalTokens: 500,
        },
        updatedAt: 25,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.title).toBe('Agent: work done');
    expect(tool?.status).toBe('completed');
    expect(tool?.endTime).toBe(25);
    expect(tool?.executionMode).toBe('background');
    expect(tool?.rawOutput).toEqual({
      type: 'task_execution',
      executionMode: 'background',
      totalTokens: 500,
    });
  });

  it('rejects an unknown executionMode literal from task_execution rawOutput', () => {
    // Only the two known literals may flow through as authoritative; any
    // other value (corrupted recording, future runtime mode) must fall back
    // to the compatibility heuristic instead of forcing a classification.
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: work',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
        rawOutput: { type: 'task_execution', executionMode: 'detached' },
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.executionMode).toBeUndefined();
    expect(tool?.rawOutput).toEqual({
      type: 'task_execution',
      executionMode: 'detached',
    });
  });

  it('accepts the foreground executionMode literal over the frozen heuristic', () => {
    // Shaped as a downgraded nested agent's block in the child session's
    // transcript: top-level-shaped (no parentToolCallId) with an empty arg
    // object. Without the authoritative literal, the frozen compatibility
    // heuristic's defaultsToBackground branch would classify exactly this
    // block background and hide the inline result — the literal must win so
    // the downgrade direction stays pinned end-to-end.
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: work',
        toolName: 'agent',
        rawInput: {},
        rawOutput: { type: 'task_execution', executionMode: 'foreground' },
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.executionMode).toBe('foreground');
    expect(tool?.status).toBe('in_progress');
  });

  it('does not merge assistant across error block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'analyzing...', 1),
      {
        id: 'err-1',
        kind: 'error' as const,
        text: 'Connection lost',
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      textBlock('a2', 'assistant', 'recovered', 3),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'analyzing...',
    });
    expect(messages[1]).toMatchObject({
      role: 'system',
      content: 'Connection lost',
      variant: 'error',
    });
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: 'recovered',
    });
  });

  it('does not merge assistant across plan status block', () => {
    const plan = {
      sessionUpdate: 'plan',
      entries: [{ content: 'Step 1', status: 'in_progress' }],
    };
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'let me plan', 1),
      statusBlock('plan-1', `plan: ${JSON.stringify(plan)}`, 2),
      textBlock('a2', 'assistant', 'executing', 3),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'let me plan',
    });
    expect(messages[1]).toMatchObject({ role: 'plan' });
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: 'executing',
    });
  });

  it('does not merge assistant across system status block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'working...', 1),
      statusBlock('st1', 'Model switched to opus', 2),
      textBlock('a2', 'assistant', 'continuing', 3),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'working...',
    });
    expect(messages[1]).toMatchObject({
      role: 'system',
      content: 'Model switched to opus',
    });
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: 'continuing',
    });
  });

  it('does not merge assistant across standalone shell block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'before shell', 1),
      textBlock('u1', 'user', '! ls', 2),
      shellBlock('sh1', 'file.ts\n', 3),
      textBlock('a2', 'assistant', 'after shell', 4),
    ]);

    const assistantMsgs = messages.filter((m) => m.role === 'assistant');
    expect(assistantMsgs).toHaveLength(2);
    expect(assistantMsgs[0]).toMatchObject({ content: 'before shell' });
    expect(assistantMsgs[1]).toMatchObject({ content: 'after shell' });
  });

  it('failed subAgent keeps parented content and allows assistant to return to main thread', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: investigate',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      textBlock('sub-a1', 'assistant', 'Looking into it', 15, false, {
        parentToolCallId: 'agent-1',
      }),
      toolBlock('agent-end', 'agent-1', 'failed', 20, {
        title: 'Agent: investigate',
        toolName: 'agent',
        rawOutput: { error: 'Context limit exceeded' },
        updatedAt: 25,
      }),
      textBlock('a1', 'assistant', 'The agent failed, let me try directly', 30),
    ]);

    expect(messages).toHaveLength(2);
    const agentTool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agentTool?.status).toBe('failed');
    expect(agentTool?.endTime).toBe(25);
    expect(agentTool?.subContent).toBe('Looking into it');
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'The agent failed, let me try directly',
    });
  });

  it('status mapping covers running, pending, failed, and canceled (alternate spelling)', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'running', 1, { toolName: 'Bash' }),
      toolBlock('t2', 'tc2', 'pending', 2, { toolName: 'Read' }),
      toolBlock('t3', 'tc3', 'failed', 3, { toolName: 'Edit' }),
      toolBlock('t4', 'tc4', 'canceled', 4, {
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
        updatedAt: 5,
      }),
    ]);

    // tc1-tc3 are adjacent regular tools and share one group; the trailing
    // subagent call stays in its own single-tool group.
    expect(messages).toHaveLength(2);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    const tool4 =
      messages[1].role === 'tool_group' ? messages[1].tools[0] : undefined;
    expect(tools?.[0]?.status).toBe('in_progress');
    expect(tools?.[1]?.status).toBe('pending');
    expect(tools?.[2]?.status).toBe('failed');
    expect(tool4?.status).toBe('completed');
    expect(tool4?.endTime).toBe(5);
  });

  it('parented blocks after completed subAgent remain nested', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1', 'call-1', 'completed', 10, {
        title: 'Agent: fast',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
        rawOutput: { type: 'task_execution' },
        updatedAt: 30,
      }),
      textBlock('a1', 'assistant', 'inside agent', 25, false, {
        parentToolCallId: 'call-1',
      }),
      textBlock('a2', 'assistant', 'after agent', 35),
    ]);

    expect(messages).toHaveLength(2);
    const agentTool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agentTool?.subContent).toBe('inside agent');
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'after agent',
    });
  });

  it('identifies subAgent by toolName task and rawOutput.type task_execution', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('task-start', 'task-1', 'in_progress', 10, {
        title: 'Task: build',
        toolName: 'task',
      }),
      textBlock('sub-text', 'assistant', 'Building...', 15, false, {
        parentToolCallId: 'task-1',
      }),
      toolBlock('sub-tool', 'sub-tc', 'completed', 20, {
        toolName: 'Bash',
        parentToolCallId: 'task-1',
      }),
      toolBlock('task-end', 'task-1', 'completed', 30, {
        title: 'Task: build',
        toolName: 'task',
        rawOutput: { type: 'task_execution', result: 'Build passed' },
        updatedAt: 35,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const taskTool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(taskTool?.toolName).toBe('task');
    expect(taskTool?.status).toBe('completed');
    expect(taskTool?.subContent).toBe('Building...');
    expect(taskTool?.subTools).toHaveLength(1);
    expect(taskTool?.subTools?.[0].callId).toBe('sub-tc');

    const taskExecByRawOutput = transcriptBlocksToDaemonMessages([
      toolBlock('exec-start', 'exec-1', 'in_progress', 10, {
        title: 'Custom Tool',
        toolName: 'my_runner',
        rawOutput: { type: 'task_execution' },
      }),
      textBlock('sub-text2', 'assistant', 'Running...', 15, false, {
        parentToolCallId: 'exec-1',
      }),
      toolBlock('exec-end', 'exec-1', 'completed', 20, {
        toolName: 'my_runner',
        rawOutput: { type: 'task_execution', result: 'done' },
        updatedAt: 25,
      }),
    ]);

    expect(taskExecByRawOutput).toHaveLength(1);
    const execTool =
      taskExecByRawOutput[0].role === 'tool_group'
        ? taskExecByRawOutput[0].tools[0]
        : undefined;
    expect(execTool?.subContent).toBe('Running...');
  });

  it('passes content but not locations or preview to DaemonMessageToolCall', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, {
        toolName: 'Edit',
        content: [
          {
            type: 'diff',
            path: '/path/file.ts',
            oldText: 'old',
            newText: 'new',
          },
        ] as DaemonToolTranscriptBlock['content'],
        locations: [{ file: '/path/file.ts', line: 10 }],
        preview: { kind: 'generic', summary: 'Edit file.ts' },
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toBeDefined();
    expect(tool?.callId).toBe('tc1');
    expect(tool?.content).toEqual([
      {
        type: 'diff',
        path: '/path/file.ts',
        oldText: 'old',
        newText: 'new',
      },
    ]);
    expect('locations' in tool!).toBe(false);
    expect('preview' in tool!).toBe(false);
  });

  it('Agent tool with confirming status (from permission_request) nests sub-tools via parentToolCallId', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-call-1', 'confirming', 100, {
        toolName: 'Agent',
        title: 'Query website',
        rawInput: {
          description: 'Query website',
          prompt: 'fetch data',
          subagent_type: 'Explore',
        },
      }),
      toolBlock('t2', 'sub-tool-1', 'completed', 200, {
        toolName: 'web_fetch',
        title: 'Fetch page',
        parentToolCallId: 'agent-call-1',
        rawOutput: 'page content',
      }),
      toolBlock('t3', 'sub-tool-2', 'in_progress', 300, {
        toolName: 'web_fetch',
        title: 'Fetch another page',
        parentToolCallId: 'agent-call-1',
      }),
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('tool_group');
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent).toBeDefined();
    expect(agent!.callId).toBe('agent-call-1');
    expect(agent!.toolName).toBe('Agent');
    expect(agent!.status).toBe('pending');
    expect(agent!.subTools).toHaveLength(2);
    expect(agent!.subTools![0].callId).toBe('sub-tool-1');
    expect(agent!.subTools![1].callId).toBe('sub-tool-2');
  });

  it('two parallel Agents from permission_request each nest their own sub-tools', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'confirming', 100, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      toolBlock('t2', 'agent-2', 'confirming', 100, {
        toolName: 'Agent',
        title: 'Agent B',
        rawInput: { subagent_type: 'Explore', prompt: 'b' },
      }),
      toolBlock('t3', 'sub-a1', 'completed', 200, {
        toolName: 'web_fetch',
        parentToolCallId: 'agent-1',
        rawOutput: 'data-a',
      }),
      toolBlock('t4', 'sub-b1', 'completed', 200, {
        toolName: 'web_fetch',
        parentToolCallId: 'agent-2',
        rawOutput: 'data-b',
      }),
    ]);

    expect(messages).toHaveLength(2);
    const agentA =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    const agentB =
      messages[1].role === 'tool_group' ? messages[1].tools[0] : undefined;
    expect(agentA!.callId).toBe('agent-1');
    expect(agentA!.subTools).toHaveLength(1);
    expect(agentA!.subTools![0].callId).toBe('sub-a1');
    expect(agentB!.callId).toBe('agent-2');
    expect(agentB!.subTools).toHaveLength(1);
    expect(agentB!.subTools![0].callId).toBe('sub-b1');
  });

  it('nests parented text inside the matching parallel subagent', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'running', 100, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      toolBlock('t2', 'agent-2', 'running', 100, {
        toolName: 'Agent',
        title: 'Agent B',
        rawInput: { subagent_type: 'Security', prompt: 'b' },
      }),
      textBlock('th1', 'thought', 'A thinking. ', 150, false, {
        parentToolCallId: 'agent-1',
      }),
      textBlock('msg1', 'assistant', 'B answer. ', 160, false, {
        parentToolCallId: 'agent-2',
      }),
    ]);

    expect(messages).toHaveLength(2);
    const agentA =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    const agentB =
      messages[1].role === 'tool_group' ? messages[1].tools[0] : undefined;
    expect(agentA?.subContent).toBe('A thinking. ');
    expect(agentB?.subContent).toBe('B answer. ');
    expect(messages.find((message) => message.role === 'assistant')).toBe(
      undefined,
    );
  });

  it('nests parented shell tools inside the matching failed subagent', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-failed', 'agent-1', 'failed', 100, {
        toolName: 'agent',
        title: 'Agent: review PR',
        rawOutput: { type: 'task_execution', result: 'failed' },
      }),
      toolBlock('shell-child', 'shell-1', 'completed', 110, {
        toolName: 'run_shell_command',
        title: 'Shell: git diff',
        rawInput: {
          command: 'git diff FETCH_HEAD...HEAD',
          description: '获取 PR diff',
        },
        rawOutput: 'No such file or directory',
        parentToolCallId: 'agent-1',
      }),
    ]);

    expect(messages).toHaveLength(1);
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent?.callId).toBe('agent-1');
    expect(agent?.subTools).toHaveLength(1);
    expect(agent?.subTools?.[0]).toMatchObject({
      callId: 'shell-1',
      toolName: 'run_shell_command',
      rawOutput: 'No such file or directory',
    });
  });

  it('nests parented replay text after a completed subagent update', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'completed', 100, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
        rawOutput: { type: 'task_execution', result: 'done' },
        updatedAt: 120,
      }),
      textBlock('th1', 'thought', 'late parented thought', 150, false, {
        parentToolCallId: 'agent-1',
      }),
    ]);

    expect(messages).toHaveLength(1);
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent?.subContent).toBe('late parented thought');
  });

  it('keeps unparented thought text in the main transcript', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'running', 100, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      toolBlock('t2', 'agent-2', 'running', 100, {
        toolName: 'Agent',
        title: 'Agent B',
        rawInput: { subagent_type: 'Security', prompt: 'b' },
      }),
      textBlock('th1', 'thought', 'I need to review the PR diff.', 150),
    ]);

    expect(messages).toHaveLength(3);
    const thinking = messages.find((message) => message.role === 'thinking');
    expect(thinking).toMatchObject({
      content: 'I need to review the PR diff.',
    });
    const agentA =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    const agentB =
      messages[1].role === 'tool_group' ? messages[1].tools[0] : undefined;
    expect(agentA!.subContent).toBeUndefined();
    expect(agentB!.subContent).toBeUndefined();
  });
});

describe('replayed agent identity', () => {
  function firstTool(blocks: DaemonTranscriptBlock[]) {
    return transcriptBlocksToDaemonMessages(blocks).find(
      (message) => message.role === 'tool_group',
    )?.tools[0];
  }

  it('adopts the block agent path for a replayed Agent result', () => {
    const tool = firstTool([
      toolBlock('agent', 'agent-1', 'completed', 1_000, {
        toolName: 'Agent',
        agent: {
          agentName: '/root/general-purpose',
          depth: 1,
          kind: 'subagent',
        },
      }),
    ]);
    expect(tool?.agentPath).toBe('/root/general-purpose');
  });

  it('stays unattributed when the replay carried no identity', () => {
    const tool = firstTool([
      toolBlock('agent', 'agent-1', 'completed', 1_000, {
        toolName: 'Agent',
      }),
    ]);
    expect(tool?.agentPath).toBeUndefined();
  });
});

describe('running subagent replay start time', () => {
  function firstTool(blocks: DaemonTranscriptBlock[]) {
    return transcriptBlocksToDaemonMessages(blocks).find(
      (message) => message.role === 'tool_group',
    )?.tools[0];
  }

  it.each([10_000, 20_000])(
    'keeps the server start when reopened at %s',
    (receivedAt) => {
      const tool = firstTool([
        toolBlock('agent', 'agent-1', 'in_progress', receivedAt, {
          toolName: 'Agent',
          serverTimestamp: 1_000,
        }),
      ]);
      expect(tool?.startTime).toBe(1_000);
    },
  );

  it.each([
    ['Agent', 'completed', 1_000],
    ['Agent', 'failed', 1_000],
    ['Read', 'in_progress', 1_000],
    ['Agent', 'in_progress', undefined],
  ])(
    'preserves existing timing for %s/%s/%s',
    (toolName, status, serverTimestamp) => {
      const tool = firstTool([
        toolBlock('tool', 'tool-1', status, 10_000, {
          toolName,
          serverTimestamp,
        }),
      ]);
      expect(tool?.startTime).toBe(10_000);
    },
  );
});

it.each(['selected:allow', 'selected:cancel'])(
  'keeps permission merging compatible with the running clock (%s)',
  (resolved) => {
    const permission: DaemonTranscriptBlock = {
      id: 'permission',
      kind: 'permission',
      requestId: 'req',
      sessionId: 'session',
      title: 'Agent',
      options: [],
      preview: { kind: 'generic' },
      resolved,
      toolCall: {
        toolCallId: 'agent-1',
        rawInput: { subagent_type: 'general-purpose' },
      },
      serverTimestamp: 1_000,
      clientReceivedAt: 10_000,
      createdAt: 10_000,
      updatedAt: 11_000,
    };
    const real = toolBlock('real', 'agent-1', 'in_progress', 12_000, {
      toolName: 'Agent',
      serverTimestamp: 2_000,
    });
    for (const blocks of [
      [permission],
      [permission, real],
      [real, permission],
    ]) {
      const tool = transcriptBlocksToDaemonMessages(blocks).find(
        (message) => message.role === 'tool_group',
      )?.tools[0];
      if (tool?.endTime !== undefined) {
        expect(tool.endTime).toBe(11_000);
        expect(tool.startTime).toBe(blocks[0].createdAt);
      } else {
        expect(tool?.startTime).toBe(blocks.includes(real) ? 2_000 : 1_000);
      }
    }
  },
);

it.each([true, false])(
  'preserves subagent readiness with safeToolProjection=%s',
  (safeToolProjection) => {
    for (const subagentSessionReady of [false, true, undefined]) {
      const messages = transcriptBlocksToDaemonMessages(
        [
          toolBlock('agent', 'agent-1', 'running', 1, {
            toolName: 'agent',
            subagentSessionReady,
          }),
        ],
        { safeToolProjection },
      );
      expect(messages).toMatchObject([
        { role: 'tool_group', tools: [{ subagentSessionReady }] },
      ]);
    }
  },
);

describe('background execution identity', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    toolUseId: 'tool-1',
    sourceTurnId: 'user-1',
    label: 'Explore',
    startedAt: 10,
  };
  it.each([true, false])(
    'retains a result marker and main replies (explicit start: %s)',
    (withStart) => {
      const meta = {
        backgroundTurn,
        source: 'background_notification_response',
      };
      const messages = transcriptBlocksToDaemonMessages([
        textBlock('user', 'user', 'Another question', 1, false, {
          promptId: 'user-2',
        }),
        textBlock('answer', 'assistant', 'User answer', 2, false, {
          promptId: 'user-2',
        }),
        ...(withStart
          ? [
              textBlock('start', 'assistant', 'Continue', 10, false, {
                meta: {
                  ...meta,
                  source: 'background_notification_turn_started',
                  qwenDiscreteMessage: true,
                },
              }),
            ]
          : []),
        textBlock('auto-answer', 'assistant', 'Background answer', 11, false, {
          meta,
        }),
        textBlock('steering', 'user', 'Please verify', 12, false, {
          meta: { ...meta, source: 'mid_turn_message_injected' },
        }),
        textBlock('auto-followup', 'assistant', 'Verified', 13, false, {
          meta,
        }),
      ]);
      expect(messages.map((message) => message.role)).toEqual([
        'user',
        'assistant',
        'system',
        'assistant',
        'system',
        'assistant',
      ]);
      expect(messages[2]).toMatchObject({
        id: 'background-turn:auto-1',
        source: 'background_notification_turn_started',
        backgroundTurn,
        timestamp: 10,
      });
      expect(messages[3]).toMatchObject({
        content: 'Background answer',
      });
      expect(messages[4]).toMatchObject({
        source: 'mid_turn_message_injected',
      });
      expect(messages[5]).toMatchObject({
        content: 'Verified',
      });
    },
  );
  it.each(['completed', 'failed', 'cancelled'])(
    'shows one result marker with %s status and preserves the main reply',
    (status) => {
      const task = {
        taskId: 'task-1',
        toolUseId: 'tool-1',
        kind: 'agent',
        status,
      };
      const source = toolBlock('source', 'tool-1', 'completed', 1, {
        toolName: 'agent',
        background: true,
        preview: {
          kind: 'subagent_delegation',
          agentName: 'Explore',
          task: 'Search',
        },
      });
      const completed = textBlock(
        'completed',
        'assistant',
        'Task done',
        5,
        false,
        {
          meta: {
            source: 'background_task_completed',
            qwenDiscreteMessage: true,
            backgroundTask: task,
          },
        },
      );
      const pending = transcriptBlocksToDaemonMessages([source, completed]);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ endTime: 5 }],
      });
      expect(
        pending[0].role === 'tool_group' &&
          pending[0].tools[0].backgroundResultPending,
      ).toBe(true);
      const messages = transcriptBlocksToDaemonMessages([
        source,
        completed,
        textBlock('start', 'assistant', 'Continue', 10, false, {
          meta: {
            source: 'background_notification_turn_started',
            backgroundTurn,
          },
        }),
        textBlock('consumed', 'assistant', 'Raw notification', 11, false, {
          meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTurn,
            backgroundTask: task,
          },
        }),
        textBlock('answer', 'assistant', 'Main agent summary', 12, false, {
          backgroundTurn,
        }),
      ]);
      expect(messages.map((message) => message.role)).toEqual([
        'tool_group',
        'system',
        'assistant',
      ]);
      expect(
        messages[0].role === 'tool_group' &&
          messages[0].tools[0].backgroundResultPending,
      ).toBe(false);
      expect(messages[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ endTime: 5 }],
      });
      expect(messages[1]).toMatchObject({
        source: 'background_notification_turn_started',
        data: { backgroundTask: { status } },
      });
      expect(messages[2]).toMatchObject({
        content: 'Main agent summary',
      });
    },
  );
  it.each(['completion', 'notification', 'none'])(
    'reads the replying session from %s metadata',
    (source) => {
      const fromSession = { sessionId: 'kid', workspaceCwd: '/w/b' };
      const task = {
        taskId: 'task-1',
        kind: source === 'none' ? 'shell' : 'agent',
        status: 'completed',
        ...(source === 'none' ? {} : { fromSession }),
      };
      const turn = { ...backgroundTurn, toolUseId: undefined };
      const messages = transcriptBlocksToDaemonMessages([
        ...(source !== 'notification'
          ? [
              textBlock(
                'completed',
                'assistant',
                'Task mentioned [a session](qwen-session://other%id).',
                5,
                false,
                {
                  meta: {
                    source: 'background_task_completed',
                    qwenDiscreteMessage: true,
                    backgroundTask: task,
                  },
                },
              ),
            ]
          : []),
        textBlock('start', 'assistant', 'Continue', 10, false, {
          meta: {
            source: 'background_notification_turn_started',
            backgroundTurn: turn,
          },
        }),
        ...(source === 'notification'
          ? [
              textBlock('notice', 'assistant', 'Task notified', 11, false, {
                meta: {
                  source: 'background_notification',
                  qwenDiscreteMessage: true,
                  backgroundTurn: turn,
                  backgroundTask: task,
                },
              }),
            ]
          : []),
        textBlock('answer', 'assistant', 'It said MARIGOLD.', 12, false, {
          backgroundTurn: turn,
        }),
      ]);
      const marker = messages.find(
        (message) => message.source === 'background_notification_turn_started',
      );
      expect(
        (marker?.data as { backgroundTask?: { fromSession?: unknown } })
          ?.backgroundTask?.fromSession,
      ).toEqual(source === 'none' ? undefined : fromSession);
    },
  );
  it.each([false, true])(
    'reconciles a persisted daemon notification before completion and automatic reply (tool first: %s)',
    (toolFirst) => {
      const task = {
        taskId: 'task-1',
        toolUseId: 'tool-1',
        kind: 'agent',
        status: 'completed',
      };
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('source', 'tool-1', 'completed', 1, {
          toolName: 'agent',
          background: true,
        }),
        textBlock('persisted-notification', 'user', 'Task done', 4, false, {
          meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: task,
          },
        }),
        statusBlock('completed', 'Task done', 5, {
          source: 'background_task_completed',
          data: task,
        }),
        ...(toolFirst
          ? [
              {
                ...toolBlock('automatic-tool', 'read-1', 'completed', 11, {
                  toolName: 'read_file',
                }),
                backgroundTurn,
              },
            ]
          : []),
        textBlock('answer', 'assistant', 'Main agent summary', 12, false, {
          backgroundTurn,
        }),
      ]);
      expect
        .soft(messages.map((message) => message.role))
        .toEqual([
          'tool_group',
          'system',
          ...(toolFirst ? ['tool_group'] : []),
          'assistant',
        ]);
      expect.soft(messages[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ backgroundResultPending: false }],
      });
      const marker = messages.find(
        (message) =>
          message.role === 'system' &&
          message.source === 'background_notification_turn_started',
      );
      expect.soft(marker).toMatchObject({
        data: { backgroundTask: { status: 'completed' } },
      });
      expect(messages.at(-1)).toMatchObject({
        role: 'assistant',
        content: 'Main agent summary',
      });
    },
  );
  it('does not merge neighboring replies from different executions', () => {
    expect(
      transcriptBlocksToDaemonMessages([
        textBlock('first', 'assistant', 'First', 1, false, { promptId: 'one' }),
        textBlock('second', 'assistant', 'Second', 2, false, {
          promptId: 'two',
        }),
      ]).map((message) => ('content' in message ? message.content : '')),
    ).toEqual(['First', 'Second']);
  });
  it('shows completion before consumption without starting an automatic group', () => {
    const completed = textBlock(
      'completed',
      'assistant',
      'Explore done',
      5,
      false,
      {
        meta: {
          source: 'background_task_completed',
          qwenDiscreteMessage: true,
          backgroundTask: {
            taskId: 'task-1',
            kind: 'agent',
            status: 'completed',
            toolUseId: 'tool-1',
          },
        },
      },
    );
    expect(transcriptBlocksToDaemonMessages([completed])).toMatchObject([
      {
        role: 'system',
        source: 'background_task_completed',
        data: { awaitingProcessing: true },
      },
    ]);
    const consumed = textBlock(
      'consumed',
      'assistant',
      'Result received',
      8,
      false,
      {
        meta: {
          source: 'background_notification',
          backgroundTask: { taskId: 'task-1' },
        },
      },
    );
    expect(transcriptBlocksToDaemonMessages([completed, consumed])).toEqual([]);
  });
});

it('restores a background result marker before its first tool', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const messages = transcriptBlocksToDaemonMessages([
    textBlock('user', 'user', 'New question', 1),
    { ...toolBlock('tool', 'read-1', 'completed', 101), backgroundTurn },
  ]);
  expect(messages.map((message) => message.role)).toEqual([
    'user',
    'system',
    'tool_group',
  ]);
  expect(messages[1]).toMatchObject({
    source: 'background_notification_turn_started',
    backgroundTurn,
  });
  expect(messages[2]).toMatchObject({ role: 'tool_group' });
});

it('does not mark a restarted task completion consumed by its previous run', () => {
  const backgroundTask = {
    taskId: 'reused-task',
    kind: 'agent',
    status: 'completed',
  };
  const completed = textBlock(
    'completed',
    'assistant',
    'Finished again',
    3,
    false,
    { meta: { source: 'background_task_completed', backgroundTask } },
  );
  const consumed = textBlock(
    'consumed',
    'assistant',
    'Previous result received',
    2,
    false,
    { meta: { source: 'background_notification', backgroundTask } },
  );
  expect(
    transcriptBlocksToDaemonMessages([consumed, completed])[1],
  ).toMatchObject({ data: { awaitingProcessing: true } });
  expect(transcriptBlocksToDaemonMessages([completed, consumed])).toEqual([]);
});

it('does not let old execution output consume or relabel a newer result for the same task', () => {
  const backgroundTurn = {
    turnId: 'old-execution',
    taskId: 'same-task',
    kind: 'agent' as const,
    startedAt: 2,
  };
  const firstTask = { taskId: 'same-task', kind: 'agent', status: 'completed' };
  const secondTask = { ...firstTask, status: 'failed' };
  const first = textBlock('first', 'assistant', 'First done', 1, false, {
    meta: { source: 'background_task_completed', backgroundTask: firstTask },
  });
  const start = textBlock('start', 'assistant', 'Start', 2, false, {
    backgroundTurn,
    meta: { source: 'background_notification_turn_started', backgroundTurn },
  });
  const second = textBlock('second', 'assistant', 'Second done', 3, false, {
    meta: { source: 'background_task_completed', backgroundTask: secondTask },
  });
  const oldOutput = textBlock(
    'old-output',
    'assistant',
    'Still processing first',
    4,
    true,
    { backgroundTurn },
  );
  const messages = transcriptBlocksToDaemonMessages([
    first,
    start,
    second,
    oldOutput,
  ]);
  expect(messages[0]).toMatchObject({ data: { backgroundTask: firstTask } });
  expect(messages[1]).toMatchObject({
    source: 'background_task_completed',
    data: { ...secondTask, awaitingProcessing: true },
  });
  const consumed = textBlock(
    'consumed-second',
    'assistant',
    'Received second',
    5,
    false,
    {
      meta: { source: 'background_notification', backgroundTask: secondTask },
    },
  );
  const after = transcriptBlocksToDaemonMessages([
    first,
    start,
    second,
    oldOutput,
    consumed,
  ]);
  expect(
    after.some(
      (message) =>
        message.role === 'system' &&
        message.source === 'background_task_completed',
    ),
  ).toBe(false);
  expect(after[0]).toMatchObject({ data: { backgroundTask: firstTask } });
});

describe('transcript message prompt ids', () => {
  it('carries the daemon-stamped prompt id onto the messages it built', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', 'hello', 1000, false, {
        promptId: 'prompt-1',
      }),
      textBlock('assistant-2', 'assistant', 'hi', 1100),
      textBlock('user-3', 'user', 'again', 2000, false, {
        promptId: 'prompt-2',
      }),
      textBlock('assistant-4', 'assistant', 'sure', 2100, false, {
        promptId: 'prompt-2',
      }),
    ]);
    const promptIdOf = (id: string) =>
      messages.find((message) => message.id === id)?.promptId;

    // A replayed turn stamps the prompt's own block; a live turn may stamp the
    // answer instead. Both carry the same value.
    expect(promptIdOf('user-1')).toBe('prompt-1');
    expect(promptIdOf('assistant-4')).toBe('prompt-2');
    // A block without a stamp must not have one invented for it.
    expect(promptIdOf('assistant-2')).toBeUndefined();
  });
});

describe('assistantBlockRendersAsSystemNotice', () => {
  // The predicate the settlement guard and the turn-notification scanner
  // consult instead of each keeping a `meta.source` list, so a notice source
  // added to the renderer reaches both without editing either. The compression
  // rows are the case a list cannot express: their `meta.source` stays
  // `slash_command` and the renderer decides from the payload keys (#12141).
  const cases: Array<[string, Partial<DaemonTextTranscriptBlock>, boolean]> = [
    [
      'a background notification',
      { meta: { source: 'background_notification' } },
      true,
    ],
    [
      'a vision bridge notice',
      { meta: { source: 'vision_bridge_notice' } },
      true,
    ],
    [
      'a compression result',
      {
        meta: {
          source: 'slash_command',
          contextCompression: {
            phase: 'done',
            originalTokenCount: 2123,
            newTokenCount: 58,
          },
        },
      },
      true,
    ],
    [
      'a compression invocation note',
      {
        meta: {
          source: 'slash_command',
          contextCompressionNotice: {
            phase: 'notice',
            instructionsLimit: 2000,
          },
        },
      },
      true,
    ],
    // An unreadable payload means this client and the daemon disagree on the
    // schema, and the renderer lets the block's own text through as an answer.
    [
      'a compression payload this client cannot read',
      {
        meta: {
          source: 'slash_command',
          contextCompression: { phase: 'done' },
        },
      },
      false,
    ],
    ['a plain answer', {}, false],
    [
      'another slash command answer',
      { meta: { source: 'slash_command' } },
      false,
    ],
  ];

  for (const [label, overrides, expected] of cases) {
    it(`reports ${label}`, () => {
      expect(
        assistantBlockRendersAsSystemNotice(
          textBlock('b-1', 'assistant', 'text', 1, false, overrides),
        ),
      ).toBe(expected);
    });
  }

  it('reports a block of another kind as no notice', () => {
    expect(
      assistantBlockRendersAsSystemNotice(textBlock('u-1', 'user', 'hi', 1)),
    ).toBe(false);
  });
});

it('projects generic tool wrappers into real names and arguments in chat messages', () => {
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState(),
    normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'tool_call',
        toolCallId: 'wrapped',
        status: 'completed',
        rawInput: {
          name: 'mcp__server__lookup',
          arguments: { query: 'value' },
        },
        _meta: { toolName: 'tool_call' },
      },
    }),
  );
  const message = transcriptBlocksToDaemonMessages(state.blocks).find(
    (message) => message.role === 'tool_group',
  );
  expect(message?.role === 'tool_group' && message.tools[0]).toMatchObject({
    toolName: 'mcp__server__lookup',
    title: 'mcp__server__lookup',
    args: { query: 'value' },
  });
});

describe('session agent messages', () => {
  const update = (update: Record<string, unknown>) =>
    normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: { update },
    });
  const author = {
    agentId: 'agent-1',
    name: 'reviewer',
    color: '#ff8800',
    program: 'claude',
  };

  it('renders an agent reply as its own authored message, apart from the main assistant text around it', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Main answer.' },
        }),
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Looks good to me.' },
          _meta: {
            source: 'agent_message',
            qwenDiscreteMessage: true,
            qwenTranscript: { segmentId: 'agent:run-1' },
            qwenAgentMessage: {
              kind: 'agent_message',
              author,
              runId: 'run-1',
              status: 'completed',
              steps: [{ id: 's1', title: 'Read: a.ts', status: 'completed' }],
              totalTokens: 1234,
            },
          },
        }),
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Main follow-up.' },
        }),
      ].flat(),
    );
    const assistants = transcriptBlocksToDaemonMessages(state.blocks).filter(
      (message) => message.role === 'assistant',
    );
    expect(assistants.map((message) => message.content)).toEqual([
      'Main answer.',
      'Looks good to me.',
      'Main follow-up.',
    ]);
    expect(assistants[1]).toMatchObject({
      author: { name: 'reviewer', color: '#ff8800' },
      agentMessage: {
        kind: 'agent_message',
        runId: 'run-1',
        status: 'completed',
        totalTokens: 1234,
        steps: [{ id: 's1', title: 'Read: a.ts', status: 'completed' }],
      },
    });
    expect(assistants[0]).not.toHaveProperty('author');
    expect(assistants[2]).not.toHaveProperty('author');
    expect(assistants[2]).not.toHaveProperty('agentMessage');
  });

  it('keeps a failed agent reply with no text, so its status still shows', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('agent-block', 'assistant', '', 1, false, {
        segmentId: 'agent:run-2',
        meta: {
          source: 'agent_message',
          qwenDiscreteMessage: true,
          qwenAgentMessage: {
            kind: 'agent_message',
            author,
            runId: 'run-2',
            status: 'offline',
            error: 'runtime went away',
          },
        },
      }),
    ]);
    expect(messages).toEqual([
      expect.objectContaining({
        id: 'agent-block',
        role: 'assistant',
        content: '',
        author: { name: 'reviewer', color: '#ff8800' },
        agentMessage: expect.objectContaining({
          status: 'offline',
          error: 'runtime went away',
        }),
      }),
    ]);
  });

  it('renders an @-mention as an ordinary user message', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        update({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '@reviewer please check' },
          _meta: {
            source: 'agent_mention',
            qwenDiscreteMessage: true,
            qwenAgentMessage: {
              kind: 'agent_mention',
              mentionedAgentIds: ['agent-1'],
            },
          },
        }),
      ].flat(),
    );
    const [message] = transcriptBlocksToDaemonMessages(state.blocks);
    expect(message).toMatchObject({
      role: 'user',
      content: '@reviewer please check',
      source: 'agent_mention',
      agentMessage: { kind: 'agent_mention', mentionedAgentIds: ['agent-1'] },
    });
    expect(message).not.toHaveProperty('author');
  });

  it('names the agent on a post an agent made into the session', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        update({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '@writer your turn' },
          _meta: {
            source: 'agent_mention',
            qwenDiscreteMessage: true,
            qwenAgentMessage: {
              kind: 'agent_mention',
              author,
              mentionedAgentIds: ['agent-2'],
            },
          },
        }),
      ].flat(),
    );
    const [message] = transcriptBlocksToDaemonMessages(state.blocks);
    expect(message).toMatchObject({
      role: 'user',
      author: { name: 'reviewer', color: '#ff8800' },
    });
  });

  it("names the agent from an exported block's author, which carries no meta", () => {
    // The export document strips `meta` and keeps the agent as `author`.
    const exported = (
      id: string,
      kind: 'user' | 'assistant',
      text: string,
      author?: { name: string },
    ) =>
      ({
        id,
        kind,
        text,
        clientReceivedAt: 0,
        createdAt: 0,
        updatedAt: 0,
        streaming: false,
        ...(author ? { author } : {}),
      }) as unknown as DaemonTranscriptBlock;
    const messages = transcriptBlocksToDaemonMessages([
      exported('u1', 'user', '@claude-B check', { name: 'lead' }),
      exported('a1', 'assistant', 'Main answer.'),
      exported('a2', 'assistant', 'Agent reply.', { name: 'claude-B' }),
      exported('a3', 'assistant', 'Main follow-up.'),
    ]);
    expect(messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'assistant',
      'assistant',
    ]);
    expect(messages[0]).toMatchObject({
      author: { name: 'lead' },
      agentMessage: { kind: 'agent_mention' },
    });
    expect(messages[2]).toMatchObject({
      content: 'Agent reply.',
      author: { name: 'claude-B' },
      agentMessage: { kind: 'agent_message', author: { name: 'claude-B' } },
    });
    expect(messages[1]).not.toHaveProperty('author');
    expect(messages[3]).not.toHaveProperty('agentMessage');
  });

  it('correlates historical shell background turns with launching tool blocks for label, toolUseId, and duration', () => {
    const launchBlock: DaemonTranscriptBlock = {
      id: 'tool-launch-1',
      kind: 'tool',
      toolCallId: 'call_stage20',
      toolName: 'run_shell_command',
      title: 'run_shell_command: Capture review-pr completion (stage 20)',
      status: 'completed',
      rawInput: {
        command: 'sleep 590 && gh run view 46228674086',
        description: 'Capture review-pr completion (stage 20)',
        is_background: true,
      },
      rawOutput: 'Background shell bg_ec44372e started (pid 52803).',
      serverTimestamp: 1_795_941_120_000,
      clientReceivedAt: 1_795_941_120_000,
      createdAt: 1_795_941_120_000,
      updatedAt: 1_795_941_120_000,
      streaming: false,
    } as unknown as DaemonTranscriptBlock;
    const backgroundTurn = {
      turnId: 'session########notification20',
      taskId: 'bg_ec44372e',
      kind: 'shell' as const,
      startedAt: 1_795_941_717_000,
    };
    const notifBlock = textBlock(
      'notif-20',
      'assistant',
      'Background shell completed.',
      1_795_941_717_000,
      false,
      {
        backgroundTurn,
        meta: {
          source: 'background_notification',
          backgroundTurn,
          backgroundTask: {
            taskId: 'bg_ec44372e',
            kind: 'shell',
            status: 'completed',
            commandLabel: 'sleep 590 && gh run view 46228674086',
          },
        },
      },
    );
    const replyBlock = textBlock(
      'reply-20',
      'assistant',
      '仍 in_progress',
      1_795_941_718_000,
      false,
      { backgroundTurn },
    );

    const messages = transcriptBlocksToDaemonMessages([
      launchBlock,
      notifBlock,
      replyBlock,
    ]);
    const marker = messages.find(
      (m) =>
        m.role === 'system' &&
        m.source === 'background_notification_turn_started',
    );
    expect(marker).toMatchObject({
      content: 'Capture review-pr completion (stage 20)',
      backgroundTurn: {
        turnId: 'session########notification20',
        taskId: 'bg_ec44372e',
        kind: 'shell',
        label: 'Capture review-pr completion (stage 20)',
        toolUseId: 'call_stage20',
      },
      data: {
        durationMs: 597_000,
      },
    });
  });

  it('falls back to backgroundTask.commandLabel when shell launch block is outside the loaded page', () => {
    const backgroundTurn = {
      turnId: 'session########notification-page-edge',
      taskId: 'bg_earlier',
      kind: 'shell' as const,
      startedAt: 1_795_941_717_000,
    };
    const notifBlock = textBlock(
      'notif-edge',
      'assistant',
      'Background shell completed.',
      1_795_941_717_000,
      false,
      {
        backgroundTurn,
        meta: {
          source: 'background_notification',
          backgroundTurn,
          backgroundTask: {
            taskId: 'bg_earlier',
            kind: 'shell',
            status: 'completed',
            commandLabel: 'sleep 590 && gh run view',
          },
        },
      },
    );
    const messages = transcriptBlocksToDaemonMessages([notifBlock]);
    expect(messages[0]).toMatchObject({
      source: 'background_notification_turn_started',
      content: 'sleep 590 && gh run view',
      backgroundTurn: {
        label: 'sleep 590 && gh run view',
      },
    });
  });

  it('unwraps bridged tool_call argument envelopes when correlating historical shell launch descriptions', () => {
    const launchBlock: DaemonTranscriptBlock = {
      id: 'tool-launch-bridged',
      kind: 'tool',
      toolCallId: 'call_bridged_stage5',
      toolName: 'tool_call',
      title: 'run_shell_command',
      status: 'completed',
      rawInput: {
        name: 'run_shell_command',
        arguments: {
          command: 'sleep 590 && gh run view 123',
          description: 'Capture review-pr completion (stage 5)',
          is_background: true,
        },
      },
      rawOutput: 'Background shell bg_bridged5 started (pid 9911).',
      serverTimestamp: 1_795_941_000_000,
      clientReceivedAt: 1_795_941_000_000,
      createdAt: 1_795_941_000_000,
      updatedAt: 1_795_941_000_000,
      streaming: false,
    } as unknown as DaemonTranscriptBlock;
    const backgroundTurn = {
      turnId: 'session########notification-bridged5',
      taskId: 'bg_bridged5',
      kind: 'shell' as const,
      startedAt: 1_795_941_600_000,
    };
    const notifBlock = textBlock(
      'notif-bridged5',
      'assistant',
      'Background shell completed.',
      1_795_941_600_000,
      false,
      {
        backgroundTurn,
        meta: {
          source: 'background_notification',
          backgroundTurn,
          backgroundTask: {
            taskId: 'bg_bridged5',
            kind: 'shell',
            status: 'completed',
            commandLabel: 'sleep 590 && gh run view 123',
          },
        },
      },
    );

    const messages = transcriptBlocksToDaemonMessages([
      launchBlock,
      notifBlock,
    ]);
    const marker = messages.find(
      (m) =>
        m.role === 'system' &&
        m.source === 'background_notification_turn_started',
    );
    expect(marker).toMatchObject({
      content: 'Capture review-pr completion (stage 5)',
      backgroundTurn: {
        label: 'Capture review-pr completion (stage 5)',
        toolUseId: 'call_bridged_stage5',
      },
    });
  });
});
