import { describe, expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';
import { copyFromLastAssistantMessage } from './copyCommand';

function assistant(content: string): Message {
  return {
    id: `assistant-${content.length}`,
    role: 'assistant',
    content,
  };
}

function user(content: string): Message {
  return {
    id: `user-${content.length}`,
    role: 'user',
    content,
  };
}

describe('copyFromLastAssistantMessage', () => {
  it('returns an info message when there is no assistant output', async () => {
    const writeText = vi.fn();

    const result = await copyFromLastAssistantMessage(
      [user('hello')],
      '',
      writeText,
    );

    expect(result).toEqual({
      status: 'info',
      message: 'No output in history',
    });
    expect(writeText).not.toHaveBeenCalled();
  });

  it('copies the last assistant text by default', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    const result = await copyFromLastAssistantMessage(
      [assistant('first'), user('again'), assistant('second')],
      '',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('second');
    expect(result).toEqual({
      status: 'info',
      message: 'Last output copied to the clipboard',
    });
  });

  it('copies the main reply, not the bookkeeping ack after a background shell marker', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    const result = await copyFromLastAssistantMessage(
      [
        user('hello'),
        assistant('The deliverable report.'),
        {
          id: 'marker',
          role: 'system',
          variant: 'info',
          source: 'background_notification_turn_started',
          content: 'shell',
          backgroundTurn: {
            turnId: 'auto-task',
            taskId: 'task',
            kind: 'shell',
            startedAt: 100,
          },
        },
        {
          id: 'ack',
          role: 'assistant',
          content: 'Done.',
          source: 'background_notification_response',
        },
      ],
      '',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('The deliverable report.');
    expect(result).toEqual({
      status: 'info',
      message: 'Last output copied to the clipboard',
    });
  });

  const shellMarker = (id: string): Message => ({
    id,
    role: 'system',
    variant: 'info',
    source: 'background_notification_turn_started',
    content: 'shell',
    backgroundTurn: {
      turnId: `auto-${id}`,
      taskId: id,
      kind: 'shell',
      startedAt: 100,
    },
  });

  const taskCompleted = (id: string): Message => ({
    id: `${id}-completed`,
    role: 'system',
    variant: 'info',
    source: 'background_task_completed',
    content: 'Background shell finished',
    data: { kind: 'shell', taskId: id, status: 'completed' },
  });

  const taggedAck = (id: string): Message => ({
    id,
    role: 'assistant',
    content: 'Done.',
    source: 'background_notification_response',
  });

  it('copies the main reply when the next turn starts after the ack', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    const result = await copyFromLastAssistantMessage(
      [
        user('hello'),
        assistant('The deliverable report.'),
        shellMarker('task-1'),
        taggedAck('ack-1'),
        { id: 'next-turn', role: 'user', content: 'thanks' },
      ],
      '',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('The deliverable report.');
    expect(result.status).toBe('info');
  });

  it('copies the main reply when the next shell prompt follows the ack', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    const result = await copyFromLastAssistantMessage(
      [
        user('hello'),
        assistant('The deliverable report.'),
        shellMarker('task-1'),
        taggedAck('ack-1'),
        { id: 'next-shell', role: 'user_shell', command: 'ls', output: '' },
      ],
      '',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('The deliverable report.');
    expect(result.status).toBe('info');
  });

  it('copies the main reply when two background completions are acknowledged', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    const result = await copyFromLastAssistantMessage(
      [
        user('hello'),
        assistant('The deliverable report.'),
        shellMarker('task-1'),
        taskCompleted('task-1'),
        taggedAck('ack-1'),
        shellMarker('task-2'),
        taskCompleted('task-2'),
        taggedAck('ack-2'),
      ],
      '',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('The deliverable report.');
    expect(result.status).toBe('info');
  });

  it('copies the tagged ack when the turn answered nothing before the marker', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    const result = await copyFromLastAssistantMessage(
      [user('hello'), shellMarker('task-1'), taggedAck('ack-1')],
      '',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('Done.');
    expect(result.status).toBe('info');
  });

  it('copies the main reply, not an agent reply, when the ack folds', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    const result = await copyFromLastAssistantMessage(
      [
        user('hello'),
        assistant('The deliverable report.'),
        {
          id: 'agent-reply',
          role: 'assistant',
          content: 'AGENT WORKSPACE REPLY',
          agentMessage: { kind: 'agent_message' },
        },
        shellMarker('task-1'),
        taggedAck('ack-1'),
      ],
      '',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('The deliverable report.');
    expect(result.status).toBe('info');
  });

  it('copies the last fenced code block with /copy code', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      'Example:',
      '```js',
      'const first = true;',
      '```',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'code',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('flowchart TD\n  A --> B');
    expect(result).toEqual({
      status: 'info',
      message: 'Code block 2 copied to the clipboard',
    });
  });

  it.each([
    ['```', '```not-a-close'],
    ['~~~', '~~~~ still-code'],
    ['```', '```\u00a0'],
  ])(
    'keeps %s fence-looking content in the copied block',
    async (fence, contentLine) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const content = [
        `${fence}text`,
        'alpha',
        contentLine,
        'beta',
        fence,
      ].join('\n');

      await copyFromLastAssistantMessage(
        [assistant(content)],
        'code',
        writeText,
      );

      expect(writeText).toHaveBeenCalledExactlyOnceWith(
        `alpha\n${contentLine}\nbeta`,
      );
    },
  );

  it.each(['```', '~~~'])(
    'accepts a longer %s closing fence followed by spaces and tabs',
    async (fence) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const content = [`${fence}text`, 'alpha', `${fence}${fence[0]} \t`].join(
        '\r\n',
      );

      await copyFromLastAssistantMessage(
        [assistant(content)],
        'code',
        writeText,
      );

      expect(writeText).toHaveBeenCalledExactlyOnceWith('alpha');
    },
  );

  it.each(['```', '~~~'])(
    'keeps LaTeX inside %s code until a valid closing fence',
    async (fence) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const content = [
        `${fence}text`,
        `${fence}not-a-close`,
        '$$',
        'hidden',
        '$$',
        '$hidden_inline$',
        fence,
        '$$',
        'visible',
        '$$',
        '$visible_inline$',
      ].join('\n');

      await copyFromLastAssistantMessage(
        [assistant(content)],
        'latex 1',
        writeText,
      );
      expect(writeText).toHaveBeenLastCalledWith('visible');
      await copyFromLastAssistantMessage(
        [assistant(content)],
        'inline-latex 1',
        writeText,
      );
      expect(writeText).toHaveBeenLastCalledWith('visible_inline');
    },
  );

  it('does not copy an unfinished block closed only by a fence with text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = '```text\nalpha\n```still-code';

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'code',
      writeText,
    );

    expect(writeText).not.toHaveBeenCalled();
    expect(result.message).toBe(
      'No matching code block found in the last AI output.',
    );
  });

  it('copies a numbered fenced code block with /copy code 2', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '```ts',
      'const first = 1;',
      '```',
      '```json',
      '{"second": true}',
      '```',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'code 2',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('{"second": true}');
    expect(result.message).toBe('Code block 2 copied to the clipboard');
  });

  // The argument hint is `[code|<lang>|latex|inline-latex] [index]`, both
  // groups optional, so a bare index is a documented form.
  it('copies a numbered fenced code block with a bare index', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '```ts',
      'const first = 1;',
      '```',
      '```json',
      '{"second": true}',
      '```',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      '2',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('{"second": true}');
    expect(result.message).toBe('Code block 2 copied to the clipboard');
  });

  it('reports a missing block for a bare index that is out of range', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = ['```ts', 'const only = 1;', '```'].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      '9',
      writeText,
    );

    expect(writeText).not.toHaveBeenCalled();
    expect(result.message).toBe(
      'No matching code block found in the last AI output.',
    );
  });

  it('copies the last matching language code block', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '```mermaid title="First"',
      'flowchart LR',
      '  A --> B',
      '```',
      '```mermaid',
      'sequenceDiagram',
      '  A->>B: hello',
      '```',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'code mermaid',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('sequenceDiagram\n  A->>B: hello');
    expect(result.message).toBe('mermaid code block 2 copied to the clipboard');
  });

  it('copies a numbered matching language block without the code token', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '```ts',
      'const before = true;',
      '```',
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'mermaid 1',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('flowchart LR\n  A --> B');
    expect(result.message).toBe('mermaid code block 1 copied to the clipboard');
  });

  it('copies display LaTeX blocks', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '$$',
      '\\alpha + \\beta',
      '$$',
      '$$',
      '\\gamma',
      '$$',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'latex 1',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('\\alpha + \\beta');
    expect(result.message).toBe('LaTeX block 1 copied to the clipboard');
  });

  it('copies inline LaTeX expressions', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      'Formula $x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$',
      'Identity $e^{i\\pi} + 1 = 0$',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'inline-latex 1',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith(
      'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
    );
    expect(result.message).toBe(
      'Inline LaTeX expression 1 copied to the clipboard',
    );
  });

  it('does not select LaTeX from fenced code blocks', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '```md',
      '$$',
      'ignored_code_math',
      '$$',
      '```',
      '$$',
      '\\alpha + \\beta',
      '$$',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'latex 1',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('\\alpha + \\beta');
    expect(result.message).toBe('LaTeX block 1 copied to the clipboard');
  });

  it('reports missing code blocks', async () => {
    const writeText = vi.fn();

    const result = await copyFromLastAssistantMessage(
      [assistant('No code here.')],
      'code',
      writeText,
    );

    expect(result).toEqual({
      status: 'info',
      message: 'No matching code block found in the last AI output.',
    });
    expect(writeText).not.toHaveBeenCalled();
  });

  it('reports clipboard copy failures', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));

    const result = await copyFromLastAssistantMessage(
      [assistant('copy me')],
      '',
      writeText,
    );

    expect(result).toEqual({
      status: 'error',
      message: 'Failed to copy to the clipboard. denied',
    });
  });

  it('strips leaked trailing autofix-pr Answer JSON only in autofix-pr sessions', async () => {
    const leaked = [
      'Round summary only.',
      '',
      '```json',
      JSON.stringify({
        verified: true,
        verification: 'ok',
        commits: [],
        items: [],
      }),
      '```',
    ].join('\n');

    const writeAutofix = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(
      [
        {
          id: 't1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'run_shell_command',
              status: 'completed',
              args: { command: 'qwen autofix-pr round-begin 21372' },
            },
          ],
        },
        assistant(leaked),
      ],
      '',
      writeAutofix,
    );
    expect(writeAutofix).toHaveBeenCalledWith('Round summary only.');

    const writeOrdinary = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage([assistant(leaked)], '', writeOrdinary);
    expect(writeOrdinary).toHaveBeenCalledWith(leaked);
  });

  it('shares transcript settlement between idle replay and live streaming', async () => {
    const leaked = [
      'Round summary only.',
      '',
      '```json',
      JSON.stringify({
        verified: true,
        verification: 'ok',
        commits: [],
        items: [],
      }),
      '```',
    ].join('\n');
    const messages = [
      {
        id: 't1',
        role: 'tool_group' as const,
        timestamp: 0,
        tools: [
          {
            callId: 'c1',
            toolName: 'run_shell_command',
            status: 'completed' as const,
            args: { command: 'qwen autofix-pr round-begin 21372' },
          },
        ],
      },
      { ...assistant(leaked), isStreaming: true },
    ];

    // Idle replay: stale isStreaming flags are settled like the transcript.
    const writeIdle = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(messages, '', writeIdle, {
      isResponding: false,
    });
    expect(writeIdle).toHaveBeenCalledWith('Round summary only.');

    // Real streaming output keeps the in-flight text untouched.
    const writeStreaming = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(messages, '', writeStreaming, {
      isResponding: true,
    });
    expect(writeStreaming).toHaveBeenCalledWith(leaked);

    // A latched replay row settled by the rendered transcript overrides the
    // responding heuristic.
    const writeLatched = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(messages, '', writeLatched, {
      isResponding: true,
      isMessageSettled: () => true,
    });
    expect(writeLatched).toHaveBeenCalledWith('Round summary only.');
  });

  it('treats autofix-pr commands in heredoc bodies as documentation examples', async () => {
    const example = [
      'Make sure the command prints the status:',
      '',
      '```json',
      '{"verified": true, "verification": "ok", "commits": [], "items": []}',
      '```',
    ].join('\n');
    const messages = [
      {
        id: 't1',
        role: 'tool_group' as const,
        timestamp: 0,
        tools: [
          {
            callId: 'c1',
            toolName: 'run_shell_command',
            status: 'completed' as const,
            args: {
              command: "cat <<'DOC'\nqwen autofix-pr status 42\nDOC",
            },
          },
        ],
      },
      { ...assistant(example), isStreaming: true },
    ];

    const writeDefault = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(messages, '', writeDefault, {
      isResponding: false,
    });
    expect(writeDefault).toHaveBeenCalledWith(example);

    const writeCode = vi.fn().mockResolvedValue(undefined);
    const result = await copyFromLastAssistantMessage(
      messages,
      'code',
      writeCode,
      {
        isResponding: false,
      },
    );
    expect(writeCode).toHaveBeenCalledWith(
      '{"verified": true, "verification": "ok", "commits": [], "items": []}',
    );
    expect(result).toEqual({
      status: 'info',
      message: 'Code block 1 copied to the clipboard',
    });
  });

  it('preserves Answer JSON for subagent replies', async () => {
    const leaked = [
      'Summary only.',
      '',
      '```json',
      JSON.stringify({
        verified: true,
        verification: 'ok',
        commits: [],
        items: [],
      }),
      '```',
    ].join('\n');
    const gate: Message = {
      id: 'u1',
      role: 'user',
      content: '/autofix-pr 42',
    };
    const writeText = vi.fn().mockResolvedValue(undefined);
    await copyFromLastAssistantMessage(
      [
        gate,
        { ...assistant(leaked), parentToolCallId: 'call-agent-1' } as Message,
      ],
      '',
      writeText,
    );
    expect(writeText).toHaveBeenCalledWith(leaked);
  });

  it('selects numbered code blocks from the stripped reply', async () => {
    const firstCode = 'const first = 1;';
    const secondCode = 'const second = 2;';
    const leaked = [
      'Prose intro.',
      '',
      '```js',
      firstCode,
      '```',
      '',
      '```js',
      secondCode,
      '```',
      '',
      '```json',
      JSON.stringify({
        verified: true,
        verification: 'ok',
        commits: [],
        items: [],
      }),
      '```',
    ].join('\n');
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: '/autofix-pr 42' },
      assistant(leaked),
    ];

    const writeCode = vi.fn().mockResolvedValue(undefined);
    const codeResult = await copyFromLastAssistantMessage(
      messages,
      'code',
      writeCode,
    );
    expect(writeCode).toHaveBeenCalledWith(secondCode);
    expect(codeResult).toEqual({
      status: 'info',
      message: 'Code block 2 copied to the clipboard',
    });

    const writeSecond = vi.fn().mockResolvedValue(undefined);
    const secondResult = await copyFromLastAssistantMessage(
      messages,
      'code 2',
      writeSecond,
    );
    expect(writeSecond).toHaveBeenCalledWith(secondCode);
    expect(secondResult).toEqual({
      status: 'info',
      message: 'Code block 2 copied to the clipboard',
    });
  });
});
