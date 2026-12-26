/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Message } from '../../adapters/types';
import { recordMessageProjectionDelta } from '../../utils/modelSwitchMessages';
import {
  isAutofixPrAnswerPayload,
  sessionUsesAutofixPr,
  stripLeakedAutofixPrAnswerJson,
} from './autofix-pr-answer-json';

const VALID_ANSWER = {
  verified: true,
  verification: 'npm run typecheck && vitest 12/12 PASS',
  audit: '2 consecutive clean passes',
  realEnv: 'built CLI harness 29/29 PASS',
  commits: ['95adfe12'],
  items: [
    {
      ref: '123456',
      outcome: 'fixed',
      note: 'Fixed null handling and added regression test',
    },
  ],
};

describe('isAutofixPrAnswerPayload', () => {
  it('accepts full and legacy Answer JSON payloads', () => {
    expect(isAutofixPrAnswerPayload(VALID_ANSWER)).toBe(true);
    expect(
      isAutofixPrAnswerPayload({
        verified: false,
        verification: 'unit tests failed',
        commits: [],
        items: [],
      }),
    ).toBe(true);
  });

  it('rejects extra keys, invalid item outcomes, or wrong field types', () => {
    expect(isAutofixPrAnswerPayload({ ...VALID_ANSWER, extraField: 1 })).toBe(
      false,
    );
    expect(
      isAutofixPrAnswerPayload({
        ...VALID_ANSWER,
        items: [{ ref: '1', outcome: 'unknown', note: 'x' }],
      }),
    ).toBe(false);
    expect(
      isAutofixPrAnswerPayload({
        ...VALID_ANSWER,
        items: [{ ref: '1', outcome: 'fixed', note: 'x', extra: true }],
      }),
    ).toBe(false);
    expect(isAutofixPrAnswerPayload({ ...VALID_ANSWER, commits: [123] })).toBe(
      false,
    );
    expect(
      isAutofixPrAnswerPayload({ ...VALID_ANSWER, verified: 'true' }),
    ).toBe(false);
    expect(isAutofixPrAnswerPayload(null)).toBe(false);
    expect(isAutofixPrAnswerPayload([])).toBe(false);
  });
});

describe('stripLeakedAutofixPrAnswerJson', () => {
  it('strips a trailing fenced json Answer block while keeping prose intact', () => {
    const prose = '本轮已完成审计和真实环境验证，工作树干净。';
    const content = `${prose}\n\n\`\`\`json\n${JSON.stringify(VALID_ANSWER, null, 2)}\n\`\`\`\n`;
    expect(stripLeakedAutofixPrAnswerJson(content)).toBe(prose);
  });

  it('handles bare fences, tilde fences, and CRLF line endings', () => {
    const prose = 'Summary line.\r\n- Detail bullet.';
    const tilde = `${prose}\r\n\r\n~~~json\r\n${JSON.stringify(VALID_ANSWER)}\r\n~~~`;
    expect(stripLeakedAutofixPrAnswerJson(tilde)).toBe(prose);

    const bare = `${prose}\n\n\`\`\`\n${JSON.stringify(VALID_ANSWER)}\n\`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(bare)).toBe(prose);
  });

  it('strips a trailing standalone bare JSON object paragraph after prose', () => {
    const prose = 'PR #21372 复核完成，无阻塞问题。';
    const singleLine = `${prose}\n\n${JSON.stringify(VALID_ANSWER)}`;
    expect(stripLeakedAutofixPrAnswerJson(singleLine)).toBe(prose);

    const pretty = `${prose}\n\n${JSON.stringify(VALID_ANSWER, null, 2)}\n`;
    expect(stripLeakedAutofixPrAnswerJson(pretty)).toBe(prose);
  });

  it('preserves pure-JSON messages with no preceding prose', () => {
    const pureFenced = `\`\`\`json\n${JSON.stringify(VALID_ANSWER, null, 2)}\n\`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(pureFenced)).toBe(pureFenced);

    const pureBare = JSON.stringify(VALID_ANSWER, null, 2);
    expect(stripLeakedAutofixPrAnswerJson(pureBare)).toBe(pureBare);
  });

  it('preserves mid-message JSON examples, non-json fences, outer fences, and arbitrary JSON', () => {
    const midMessage = `Schema example:\n\n\`\`\`json\n${JSON.stringify(VALID_ANSWER)}\n\`\`\`\n\nNext section explains why.`;
    expect(stripLeakedAutofixPrAnswerJson(midMessage)).toBe(midMessage);

    const outerFence = `Doc snippet:\n\n\`\`\`\`markdown\n\`\`\`json\n${JSON.stringify(VALID_ANSWER)}\n\`\`\`\n\`\`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(outerFence)).toBe(outerFence);

    const unclosedFence = `In progress:\n\n\`\`\`json\n${JSON.stringify(VALID_ANSWER)}`;
    expect(stripLeakedAutofixPrAnswerJson(unclosedFence)).toBe(unclosedFence);

    const unrelatedJson = `Config:\n\n\`\`\`json\n{"status": "ok", "count": 3}\n\`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(unrelatedJson)).toBe(unrelatedJson);

    const tsFence = `Example:\n\n\`\`\`ts\n${JSON.stringify(VALID_ANSWER)}\n\`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(tsFence)).toBe(tsFence);
  });
});

describe('sessionUsesAutofixPr', () => {
  it('reuses a negative gate for streaming deltas and rechecks changed prompts', () => {
    let reads = 0;
    const prompt: Message = {
      id: 'u',
      role: 'user',
      get content() {
        reads++;
        return 'Run\n/autofix-pr 42';
      },
    };
    const reply = { id: 'a', role: 'assistant' as const, content: 'Partial' };
    const previous = [prompt, reply];
    expect(sessionUsesAutofixPr(previous)).toBe(false);
    const next = [prompt, { ...reply, content: 'Partial answer' }];
    recordMessageProjectionDelta(next, {
      kind: 'replace-one',
      previous,
      index: 1,
    });
    expect(sessionUsesAutofixPr(next)).toBe(false);
    expect(reads).toBe(1);

    const changed: Message[] = [
      { id: 'u', role: 'user', content: '\r\n  Run /autofix-pr 42\nDetails' },
      reply,
    ];
    recordMessageProjectionDelta(changed, {
      kind: 'replace-one',
      previous,
      index: 0,
    });
    expect(sessionUsesAutofixPr(changed)).toBe(true);
  });

  it('detects /autofix-pr prompts, autofix_pr tool, skill call, and CLI invocations', () => {
    const cases: Message[][] = [
      [{ id: '1', role: 'user', content: '/autofix-pr 21372', timestamp: 0 }],
      [
        {
          id: '1',
          role: 'user',
          content: 'Run /autofix-pr tick QwenLM/qwen-code#21372 --task abc',
          timestamp: 0,
        },
      ],
      [
        {
          id: '1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'autofix_pr',
              status: 'completed',
              args: { command: 'round-begin', pr: 21372 },
            },
          ],
        },
      ],
      [
        {
          id: '1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'tool_call',
              status: 'completed',
              args: { name: 'autofix_pr', arguments: { command: 'status' } },
            },
          ],
        },
      ],
      [
        {
          id: '1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'skill',
              status: 'completed',
              args: { skill: 'autofix-pr', args: '21372' },
            },
          ],
        },
      ],
      [
        {
          id: '1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'run_shell_command',
              status: 'completed',
              args: {
                command:
                  'cd /tmp && qwen autofix-pr round-begin 21372 --task 47a2f24b2746',
              },
            },
          ],
        },
      ],
      [
        {
          id: '1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'run_shell_command',
              status: 'completed',
              args: {
                command:
                  '"${QWEN_CODE_CLI:-qwen}" autofix-pr round-finish 21372 plan.json',
              },
            },
          ],
        },
      ],
      [
        {
          id: '1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'run_shell_command',
              status: 'completed',
              args: {
                command: 'node dist/cli.js autofix-pr snapshot 21372',
              },
            },
          ],
        },
      ],
      [
        {
          id: '1',
          role: 'user_shell',
          command: 'qwen autofix-pr status 21372',
          output: '',
          status: 'completed',
          timestamp: 0,
        },
      ],
      [
        {
          id: '1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'tool_call',
              status: 'completed',
              args: {
                name: 'skill',
                arguments: { skill: 'autofix-pr', args: '21372' },
              },
            },
          ],
        },
      ],
      [
        {
          id: '1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'execute_command',
              kind: 'execute',
              status: 'completed',
              title: 'qwen autofix-pr round-begin 21372 --task 47a2f24b2746',
            },
          ],
        },
      ],
    ];
    for (const messages of cases) {
      expect(sessionUsesAutofixPr(messages)).toBe(true);
    }
  });

  it('returns false for ordinary debugging or code-search sessions mentioning autofix-pr', () => {
    const messages: Message[] = [
      {
        id: 'u1',
        role: 'user',
        content: 'Why does session 6241c48a show JSON at the end?',
        timestamp: 0,
      },
      {
        id: 't1',
        role: 'tool_group',
        timestamp: 1,
        tools: [
          {
            callId: 'c1',
            toolName: 'read_file',
            status: 'completed',
            args: { file_path: '/tmp/.qwen/tmp/autofix-pr-21372-brief.md' },
          },
          {
            callId: 'c2',
            toolName: 'run_shell_command',
            status: 'completed',
            args: {
              command: 'git grep "qwen autofix-pr round-begin" packages/',
            },
          },
          {
            callId: 'c3',
            toolName: 'run_shell_command',
            status: 'completed',
            args: { command: 'echo "qwen autofix-pr status"' },
          },
          {
            callId: 'c4',
            toolName: 'run_shell_command',
            status: 'completed',
            args: { command: 'echo "foo; qwen autofix-pr status 12"' },
          },
        ],
      },
    ];
    expect(sessionUsesAutofixPr(messages)).toBe(false);
  });

  it('ignores aborted shell commands and cancelled tools marked completed on replay', () => {
    const messages: Message[] = [
      {
        id: 's1',
        role: 'user_shell',
        command: 'qwen autofix-pr status 42',
        output: '',
        status: 'aborted',
      },
      {
        id: 't1',
        role: 'tool_group',
        tools: [
          {
            callId: 'c1',
            toolName: 'autofix_pr',
            status: 'completed',
            wasCancelled: true,
          },
        ],
      },
    ];
    expect(sessionUsesAutofixPr(messages)).toBe(false);
  });

  it('ignores heredoc bodies that only print an example autofix-pr command', () => {
    const heredocCommands = [
      "cat <<'DOC'\nqwen autofix-pr status 42\nDOC",
      "cat <<'DOC'\r\nqwen autofix-pr status 42\r\nDOC",
      'cat <<DOC\nqwen autofix-pr status 42\nDOC',
      'cat <<-"DOC"\n\tqwen autofix-pr status 42\n\tDOC',
      'cat <<\\DOC\nqwen autofix-pr status 42\nDOC',
      'cat <<A <<B\nqwen autofix-pr status 42\nA\nB',
      'cat <<< "qwen autofix-pr status 42"',
    ];
    for (const command of heredocCommands) {
      const messages: Message[] = [
        {
          id: '1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'run_shell_command',
              status: 'completed',
              args: { command },
            },
          ],
        },
      ];
      expect(sessionUsesAutofixPr(messages)).toBe(false);
    }
  });

  it('keeps detecting real autofix-pr commands after heredocs and with here-strings', () => {
    const commands = [
      "cat <<'DOC'\nexample\nDOC\nqwen autofix-pr round-begin 42",
      "cat <<'DOC'\r\nexample\r\nDOC\r\nqwen autofix-pr status 42",
      "cat <<'DOC'\nqwen autofix-pr status 42\nDOC\nqwen autofix-pr status 42",
      'qwen autofix-pr status 42 <<< input',
    ];
    for (const command of commands) {
      const messages: Message[] = [
        {
          id: '1',
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'run_shell_command',
              status: 'completed',
              args: { command },
            },
          ],
        },
      ];
      expect(sessionUsesAutofixPr(messages)).toBe(true);
    }
  });

  it('stays conservative on malformed heredoc syntax', () => {
    const messages: Message[] = [
      {
        id: '1',
        role: 'tool_group',
        timestamp: 0,
        tools: [
          {
            callId: 'c1',
            toolName: 'run_shell_command',
            status: 'completed',
            args: { command: 'echo <<\nqwen autofix-pr status 42' },
          },
        ],
      },
    ];
    expect(sessionUsesAutofixPr(messages)).toBe(false);
  });
});
