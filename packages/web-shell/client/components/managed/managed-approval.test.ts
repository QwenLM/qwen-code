import { describe, expect, it } from 'vitest';
import type { Message } from '../../adapters/types';
import { isExitPlanApprovalRequest } from '../../utils/todos';
import type { ManagedAgentPendingAction } from './managed-agent-provider';
import { managedEventsToMessages } from './managed-session-messages';
import {
  findManagedApprovalTool,
  toManagedPermissionRequest,
} from './managed-approval';

const action: ManagedAgentPendingAction = {
  actionId: 'tool_approval_1',
  sessionId: 's1',
  turnId: 'turn-2',
  functionCallId: 'call-1',
  toolName: 'write_file',
  inputRevision: 1,
  policyRevision: 'hosted-tool-approval/1',
  expiresAt: 600_000,
  options: [
    { id: 'allow', label: 'Allow' },
    { id: 'deny', label: 'Deny' },
    { id: 'later', label: 'Later' },
  ],
};

function toolGroup(turnId: string, callId: string): Message {
  return {
    id: `managed:s1:${turnId}:1`,
    role: 'tool_group',
    tools: [
      {
        callId: `${turnId}:${callId}`,
        toolName: 'write_file',
        status: 'pending',
        args: { file_path: 'notes.md', content: turnId },
      },
    ],
  } as Message;
}

describe('Managed approval presentation', () => {
  it.each(['preview', 'transcript'] as const)(
    'identifies a public plan approval from its %s for the shared plan card',
    (source) => {
      const plan = '# Plan\n1. Read files\n2. Make changes after approval';
      const text = JSON.stringify({
        toolName: 'exit_plan_mode',
        input: { plan },
      });
      const messages: Message[] =
        source === 'transcript'
          ? [
              {
                id: 'managed:s1:turn-2:1',
                role: 'tool_group',
                tools: [
                  {
                    callId: 'turn-2:call-1',
                    toolName: 'exit_plan_mode',
                    status: 'pending',
                    args: { plan },
                  },
                ],
              } as Message,
            ]
          : [];
      const request = toManagedPermissionRequest(
        {
          ...action,
          toolName: 'exit_plan_mode',
          inputPreview: { text, truncated: false, byteLength: text.length },
        },
        messages,
      );

      expect(request.rawInput).toEqual({ plan });
      expect(request.content).toEqual([{ type: 'text', text: plan }]);
      expect(isExitPlanApprovalRequest(request)).toBe(true);
      expect(request.toolKind).toBe('switch_mode');
    },
  );

  it('recovers a complete public plan from its durable preview after transcript refresh', () => {
    const plan = '# Plan\n1. Read files\n2. Make changes after approval';
    const text = JSON.stringify({
      toolName: 'exit_plan_mode',
      input: { plan },
    });
    const request = toManagedPermissionRequest(
      {
        ...action,
        toolName: 'exit_plan_mode',
        inputPreview: { text, truncated: false, byteLength: text.length },
      },
      [],
    );
    expect(request.rawInput).toEqual({ plan });
    expect(request.options[0]?.id).toBe('allow');
    expect(request.options[1]?.kind).toBe('reject_once');
  });
  it('uses the exact Action preview without parsing a truncated JSON prefix', () => {
    const text = ' {"toolName":"write_file","input":{"content":"<b>😀';
    const request = toManagedPermissionRequest(
      { ...action, inputPreview: { text, truncated: true, byteLength: 9000 } },
      [],
    );
    expect(request.content).toEqual([{ type: 'text', text }]);
    expect(request.contentIsInput).toBe(true);
    expect(request).not.toHaveProperty('rawInput');
  });

  it('renders the preview without invisible format characters', () => {
    // U+202E RIGHT-TO-LEFT OVERRIDE would otherwise reach the card verbatim
    // and reorder the command the approver reads.
    const request = toManagedPermissionRequest(
      {
        ...action,
        inputPreview: {
          text: '{"command":"ls\u202egpj"}',
          truncated: false,
          byteLength: 21,
        },
      },
      [],
    );
    expect(request.content).toEqual([
      { type: 'text', text: '{"command":"ls\\u202egpj"}' },
    ]);
  });

  it('renders matched transcript arguments without invisible format characters', () => {
    // The tool.args branch wins whenever the Harness supplied input, so it is
    // the text an approver normally reads. JSON.stringify escapes only C0, the
    // quote and the backslash, so U+202E RIGHT-TO-LEFT OVERRIDE and U+2066
    // LEFT-TO-RIGHT ISOLATE would otherwise reach the card verbatim and
    // visually reorder the command being approved.
    const args = { command: 'ls\u202egpj\u2066' };
    const messages = [
      {
        id: 'managed:s1:turn-2:1',
        role: 'tool_group',
        tools: [
          {
            callId: 'turn-2:call-1',
            toolName: 'run_shell_command',
            status: 'pending',
            args,
          },
        ],
      } as Message,
    ];
    const request = toManagedPermissionRequest(
      { ...action, toolName: 'run_shell_command' },
      messages,
    );
    const block = request.content[0];
    expect(block?.type).toBe('text');
    const text = block?.text ?? '';
    expect(text).toBe('{\n  "command": "ls\\u202egpj\\u2066"\n}');
    expect(text).not.toMatch(/[\u007f-\u009f\u2028\u2029\p{Cf}]/u);
    // rawInput is data for the tool call rather than display text, so it keeps
    // the identical unescaped object the approver authorized.
    expect(request.rawInput).toBe(args);
  });

  it('prefers matched transcript arguments over the Action preview', () => {
    const request = toManagedPermissionRequest(
      {
        ...action,
        inputPreview: { text: 'fallback', truncated: false, byteLength: 8 },
      },
      [toolGroup('turn-2', 'call-1')],
    );
    expect(request.rawInput).toEqual({
      file_path: 'notes.md',
      content: 'turn-2',
    });
    expect(request.content).not.toEqual([{ type: 'text', text: 'fallback' }]);
  });

  it('keeps previews separate for different calls to the same tool', () => {
    // Two rows for one tool with no Harness input, so the matching rule has to
    // pick the row and the Action preview still supplies the rendered text.
    const messages = managedEventsToMessages(
      ['call-0', 'call-1'].map((toolCallId, index) => ({
        id: 20 + index,
        at: 20 + index,
        type: 'tool_started' as const,
        sessionId: 's1',
        turnId: 'turn-2',
        data: { itemId: `item_${index}`, toolCallId, toolName: 'write_file' },
      })),
      '[truncated]',
    );
    const requests = ['first', 'second'].map((text, index) =>
      toManagedPermissionRequest(
        {
          ...action,
          actionId: `approval-${index}`,
          functionCallId: `call-${index}`,
          inputPreview: { text, truncated: false, byteLength: text.length },
        },
        messages,
      ),
    );
    expect(
      requests.map(({ toolCallId, content }) => ({ toolCallId, content })),
    ).toEqual([
      {
        toolCallId: 'turn-2:item_0',
        content: [{ type: 'text', text: 'first' }],
      },
      {
        toolCallId: 'turn-2:item_1',
        content: [{ type: 'text', text: 'second' }],
      },
    ]);
  });

  it('attaches the approval to its tool call in the Action Turn', () => {
    const messages = [
      toolGroup('turn-1', 'call-1'),
      toolGroup('turn-2', 'call-1'),
    ];
    expect(toManagedPermissionRequest(action, messages)).toEqual({
      id: 'tool_approval_1',
      sessionId: 's1',
      toolCallId: 'turn-2:call-1',
      toolName: 'write_file',
      title: 'write_file',
      content: [
        {
          type: 'text',
          text: '{\n  "file_path": "notes.md",\n  "content": "turn-2"\n}',
        },
      ],
      contentIsInput: true,
      rawInput: { file_path: 'notes.md', content: 'turn-2' },
      options: [
        { id: 'allow', label: 'Allow', kind: 'allow_once' },
        { id: 'deny', label: 'Deny', kind: 'reject_once' },
        { id: 'later', label: 'Later' },
      ],
    });
  });

  it('falls back to the latest matching call when the Turn is unresolved', () => {
    const { turnId: _turnId, ...unresolved } = action;
    const messages = [
      toolGroup('turn-1', 'call-1'),
      toolGroup('turn-2', 'call-1'),
    ];
    expect(findManagedApprovalTool(messages, unresolved)?.callId).toBe(
      'turn-2:call-1',
    );
    expect(findManagedApprovalTool([], unresolved)).toBeUndefined();
  });

  it('still presents an approval whose tool has not reached the transcript', () => {
    expect(toManagedPermissionRequest(action, [])).toMatchObject({
      toolCallId: 'turn-2:call-1',
      title: 'write_file',
    });
    const { turnId: _turnId, ...unresolved } = action;
    const request = toManagedPermissionRequest(unresolved, []);
    expect(request).not.toHaveProperty('toolCallId');
    expect(request).not.toHaveProperty('rawInput');
  });

  it('pretty-prints an untruncated write preview when the transcript has no tool', () => {
    const preview = JSON.stringify({
      toolName: 'write_file',
      input: { file_path: 'notes.md', content: 'line 1\nline 2' },
    });
    const request = toManagedPermissionRequest(
      {
        ...action,
        inputPreview: {
          text: preview,
          truncated: false,
          byteLength: preview.length,
        },
      },
      [],
    );
    expect(request.rawInput).toEqual({
      file_path: 'notes.md',
      content: 'line 1\nline 2',
    });
    expect(request.content).toEqual([
      {
        type: 'text',
        text: '{\n  "file_path": "notes.md",\n  "content": "line 1\\nline 2"\n}',
      },
    ]);
    expect(request.contentIsInput).toBe(true);
  });

  it('keeps the full command preview for other tools without a transcript', () => {
    const preview = JSON.stringify({
      toolName: 'run_shell_command',
      input: {
        command: 'npm test',
        directory: 'packages/web-shell',
        timeout: 5000,
      },
    });
    const request = toManagedPermissionRequest(
      {
        ...action,
        toolName: 'run_shell_command',
        inputPreview: {
          text: preview,
          truncated: false,
          byteLength: preview.length,
        },
      },
      [],
    );
    expect(request.rawInput).toBeUndefined();
    expect(request.content).toEqual([{ type: 'text', text: preview }]);
  });

  it('matches a row keyed by a Java itemId through its tool call ID', () => {
    const messages = managedEventsToMessages(
      [
        {
          id: 7,
          at: 7,
          type: 'tool_started',
          sessionId: 's1',
          turnId: 'turn-2',
          data: {
            itemId: 'item_tool_1',
            toolCallId: 'call-1',
            toolName: 'write_file',
            input: { file_path: 'notes.md', content: 'turn-2' },
          },
        },
      ],
      '[truncated]',
    );
    const request = toManagedPermissionRequest(action, messages);
    expect(request.toolCallId).toBe('turn-2:item_tool_1');
    expect(request.rawInput).toEqual({
      file_path: 'notes.md',
      content: 'turn-2',
    });
  });

  it('carries the Harness call title into the approval description', () => {
    const messages = managedEventsToMessages(
      [
        {
          id: 8,
          at: 8,
          type: 'tool_requested',
          sessionId: 's1',
          turnId: 'turn-2',
          data: {
            itemId: 'item_tool_1',
            toolCallId: 'call-1',
            toolName: 'write_file',
            title: 'Write notes.md',
            input: { file_path: 'notes.md', content: 'turn-2' },
          },
        },
      ],
      '[truncated]',
    );
    expect(toManagedPermissionRequest(action, messages).title).toBe(
      'Write notes.md',
    );
  });

  it.each([true, false, undefined])(
    'carries the tool row title provenance (%s) into the approval',
    (titleIsMachine) => {
      const messages = managedEventsToMessages(
        [
          {
            id: 9,
            at: 9,
            type: 'tool_requested',
            sessionId: 's1',
            turnId: 'turn-2',
            data: {
              itemId: 'item_tool_1',
              toolCallId: 'call-1',
              toolName: 'write_file',
              title: 'WriteFile: Writing to مجلد/ملف.ts',
              ...(titleIsMachine !== undefined ? { titleIsMachine } : {}),
              input: { file_path: 'مجلد/ملف.ts', content: 'x' },
            },
          },
        ],
        '[truncated]',
      );
      const request = toManagedPermissionRequest(action, messages);
      expect(request.title).toBe('WriteFile: Writing to مجلد/ملف.ts');
      if (titleIsMachine === undefined) {
        expect(request).not.toHaveProperty('titleIsMachine');
      } else {
        expect(request.titleIsMachine).toBe(titleIsMachine);
      }
    },
  );

  it('ignores a call with the same ID in a later Turn', () => {
    // Call IDs restart per Turn, so the later Turn's call must not win.
    const messages = [
      toolGroup('turn-2', 'call-1'),
      toolGroup('turn-3', 'call-1'),
    ];
    expect(findManagedApprovalTool(messages, action)?.callId).toBe(
      'turn-2:call-1',
    );
    const itemRows = managedEventsToMessages(
      ['turn-2', 'turn-3'].map((turnId, index) => ({
        id: 10 + index,
        at: 10 + index,
        type: 'tool_started' as const,
        sessionId: 's1',
        turnId,
        data: {
          itemId: `item_tool_${turnId}`,
          toolCallId: 'call-1',
          toolName: 'write_file',
          input: { file_path: 'notes.md', content: turnId },
        },
      })),
      '[truncated]',
    );
    expect(toManagedPermissionRequest(action, itemRows).rawInput).toEqual({
      file_path: 'notes.md',
      content: 'turn-2',
    });
  });

  it('matches a trimmed item-keyed tool id against a padded action call id', () => {
    const messages = [
      {
        id: 'managed:s1:turn-2:1',
        role: 'tool_group',
        tools: [
          {
            callId: 'turn-2:item_tool_1',
            toolCallId: 'call-1',
            toolName: 'write_file',
            status: 'pending',
          },
        ],
      },
    ] as Message[];
    expect(
      findManagedApprovalTool(messages, {
        ...action,
        functionCallId: '  call-1  ',
      })?.callId,
    ).toBe('turn-2:item_tool_1');
  });
});
