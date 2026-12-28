/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Message } from '../../adapters/types';
import { recordMessageProjectionDelta } from '../../utils/modelSwitchMessages';
import {
  displayAutofixTranscriptMessages,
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
    const allOutcomes = ['fixed', 'declined', 'needs_human', 'rerun'].map(
      (outcome, index) => ({
        ref: `item-${index}`,
        outcome,
        note: `outcome ${outcome}`,
      }),
    );
    expect(
      isAutofixPrAnswerPayload({ ...VALID_ANSWER, items: allOutcomes }),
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
    expect(isAutofixPrAnswerPayload({ ...VALID_ANSWER, audit: 123 })).toBe(
      false,
    );
    expect(isAutofixPrAnswerPayload({ ...VALID_ANSWER, realEnv: [] })).toBe(
      false,
    );
    expect(isAutofixPrAnswerPayload({ ...VALID_ANSWER, commits: 'abc' })).toBe(
      false,
    );
    expect(isAutofixPrAnswerPayload({ ...VALID_ANSWER, items: {} })).toBe(
      false,
    );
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

  it('strips a trailing list-indented json fence inside a list item', () => {
    const prose = 'Summary\n\n- item';
    const content = `Summary\n\n- item\n    \`\`\`json\n    ${JSON.stringify(VALID_ANSWER)}\n    \`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(content)).toBe(prose);

    const codeOnlyItem = 'Summary';
    const onlyCode = `Summary\n\n- \`\`\`json\n  ${JSON.stringify(VALID_ANSWER)}\n  \`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(onlyCode)).toBe(codeOnlyItem);
  });

  it('strips a trailing json fence inside a blockquote without marker residue', () => {
    const onlyCode = `Prose\n\n> \`\`\`json\n> ${JSON.stringify(VALID_ANSWER)}\n> \`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(onlyCode)).toBe('Prose');

    const withQuoteProse = `Prose\n\n> Note\n> \`\`\`json\n> ${JSON.stringify(VALID_ANSWER)}\n> \`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(withQuoteProse)).toBe(
      'Prose\n\n> Note',
    );
  });

  it('treats an unclosed trailing json fence like the rendered code block', () => {
    const unclosedFence = `In progress:\n\n\`\`\`json\n${JSON.stringify(VALID_ANSWER)}`;
    expect(stripLeakedAutofixPrAnswerJson(unclosedFence)).toBe('In progress:');
  });

  it('strips bare JSON whose strings contain braces, escapes, and quotes', () => {
    const answer = {
      ...VALID_ANSWER,
      items: [
        {
          ref: '1',
          outcome: 'fixed',
          note: 'Keeps {braces}, } closers, and "quotes" with \\ slashes',
        },
      ],
    };
    const content = `Summary\n\n${JSON.stringify(answer)}`;
    expect(stripLeakedAutofixPrAnswerJson(content)).toBe('Summary');
  });

  it('preserves a trailing json block when payload guards fail', () => {
    const invalidPayloads = [
      { ...VALID_ANSWER, audit: 123 },
      { ...VALID_ANSWER, realEnv: [] },
      { ...VALID_ANSWER, commits: '95adfe12' },
      {
        ...VALID_ANSWER,
        items: [{ ref: '1', outcome: 'fixed', note: 'x', extra: true }],
      },
      { ...VALID_ANSWER, verified: 'true' },
    ];
    for (const payload of invalidPayloads) {
      const content = `Summary\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
      expect(stripLeakedAutofixPrAnswerJson(content)).toBe(content);
    }
  });

  it('preserves mid-message JSON examples, non-json fences, outer fences, HTML blocks, and arbitrary JSON', () => {
    const midMessage = `Schema example:\n\n\`\`\`json\n${JSON.stringify(VALID_ANSWER)}\n\`\`\`\n\nNext section explains why.`;
    expect(stripLeakedAutofixPrAnswerJson(midMessage)).toBe(midMessage);

    const outerFence = `Doc snippet:\n\n\`\`\`\`markdown\n\`\`\`json\n${JSON.stringify(VALID_ANSWER)}\n\`\`\`\n\`\`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(outerFence)).toBe(outerFence);

    // Discriminating outer-fence fixture: opener and closer differ, so a
    // length-agnostic fence matcher closes too early and strips visible text.
    const discriminatingOuterFence = `Doc snippet:\n\n\`\`\`\`markdown\n\`\`\`json\n${JSON.stringify(VALID_ANSWER)}\n\`\`\`\n`;
    expect(stripLeakedAutofixPrAnswerJson(discriminatingOuterFence)).toBe(
      discriminatingOuterFence,
    );

    const unclosedPre = `Prose\n\n<pre>\n\`\`\`json\n${JSON.stringify(VALID_ANSWER)}\n\`\`\``;
    expect(stripLeakedAutofixPrAnswerJson(unclosedPre)).toBe(unclosedPre);

    const trailingText = `Leaked.\n\n\`\`\`json\n${JSON.stringify(VALID_ANSWER)}\n\`\`\`\n\nSee \`qwen\``;
    expect(stripLeakedAutofixPrAnswerJson(trailingText)).toBe(trailingText);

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
        return 'Run\n/autofix-prx 42';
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

  it('re-scans when an append-tail delta adds an autofix-pr prompt', () => {
    const previous: Message[] = [
      { id: 'u', role: 'user', content: 'hello' },
      { id: 'a', role: 'assistant', content: 'hi' },
    ];
    expect(sessionUsesAutofixPr(previous)).toBe(false);
    const next: Message[] = [
      ...previous,
      { id: 'u2', role: 'user', content: '/autofix-pr 42' },
    ];
    recordMessageProjectionDelta(next, {
      kind: 'append-tail',
      previous,
      appendedStartIndex: 2,
    });
    expect(sessionUsesAutofixPr(next)).toBe(true);
  });

  it('re-scans when a tool_group replace-one delta turns pending into completed', () => {
    const previous: Message[] = [
      { id: 'u', role: 'user', content: 'hello' },
      {
        id: 't',
        role: 'tool_group',
        tools: [
          {
            callId: 'c1',
            toolName: 'run_shell_command',
            status: 'in_progress',
            args: { command: 'qwen autofix-pr status 42' },
          },
        ],
      },
    ];
    expect(sessionUsesAutofixPr(previous)).toBe(false);
    const next: Message[] = [
      previous[0]!,
      {
        id: 't',
        role: 'tool_group',
        tools: [
          {
            callId: 'c1',
            toolName: 'run_shell_command',
            status: 'completed',
            args: { command: 'qwen autofix-pr status 42' },
          },
        ],
      },
    ];
    recordMessageProjectionDelta(next, {
      kind: 'replace-one',
      previous,
      index: 1,
    });
    expect(sessionUsesAutofixPr(next)).toBe(true);
  });

  it("matches core's canonical /autofix-pr prompt trigger forms", () => {
    const prompts = [
      'Please execute `/autofix-pr status` now.',
      'Written by Qwen Code, not by the agent: this agent was the background fix of `/autofix-pr` for o/r#7. Go on with its round now:\nafter-fix o/r#7 --task abc',
      'Run\n/autofix-pr 42',
    ];
    for (const content of prompts) {
      expect(sessionUsesAutofixPr([{ id: 'u', role: 'user', content }])).toBe(
        true,
      );
    }
  });

  it('detects autofix-pr invocations across shell wrappers, quoting, and redirections', () => {
    const commands = [
      'qwen autofix-pr status 42',
      'qwen \\\n autofix-pr status 42',
      'qwen autofix-pr "status" 42',
      "sh -c 'qwen autofix-pr round-begin 42'",
      "bash -c 'qwen autofix-pr status 42'",
      '/usr/bin/env qwen autofix-pr status 42',
      'env -i qwen autofix-pr status 42',
      "env -S 'qwen autofix-pr status 42'",
      "env --split-string='qwen autofix-pr status 42'",
      "env -S'qwen autofix-pr status 42'",
      "env -S 'qwen autofix-pr' status 42",
      "env -iS'qwen autofix-pr status 42'",
      "env -iS 'qwen autofix-pr status 42'",
      "env -iS='qwen autofix-pr status 42'",
      "env -S 'FOO=1' qwen autofix-pr status 42",
      'sudo qwen autofix-pr status 42',
      '$(qwen autofix-pr status 42)',
      '(qwen autofix-pr status)',
      'echo $((1<<2))\nqwen autofix-pr status 42',
      '2>&1 qwen autofix-pr status 42',
      "echo $'it\\'s done' && qwen autofix-pr status 42",
      'qwen autofix-pr status 42\necho <<',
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
          role: 'tool_group',
          timestamp: 0,
          tools: [
            {
              callId: 'c1',
              toolName: 'run_shell_command',
              status: 'completed',
              args: {
                command:
                  'node packages/cli/dist/index.js autofix-pr snapshot 21372',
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
                  'node --no-warnings dist/cli.js autofix-pr snapshot 21372',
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
              args: { command: 'FOO=1 qwen autofix-pr status 42' },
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
              args: { command: 'env BAR=2 qwen autofix-pr round-begin 42' },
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
              args: { command: '$QWEN_CODE_CLI autofix-pr status 42' },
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
              toolName: 'execute',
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
          {
            callId: 'c5',
            toolName: 'run_shell_command',
            status: 'completed',
            args: { command: "env -uS 'qwen autofix-pr status 12'" },
          },
          {
            callId: 'c6',
            toolName: 'run_shell_command',
            status: 'completed',
            args: {
              command: "env -S 'echo' '$(qwen autofix-pr status 42)'",
            },
          },
          {
            callId: 'c7',
            toolName: 'run_shell_command',
            status: 'completed',
            args: { command: "env -S 'qwen autofix-pr' 'status 42'" },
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

  it('accepts legacy status-less and failed executed shell calls, but not rejected tools', () => {
    const legacyShell: Message = {
      id: 's1',
      role: 'user_shell',
      command: 'qwen autofix-pr status 42',
      output: '',
    };
    expect(sessionUsesAutofixPr([legacyShell])).toBe(true);

    const failedShell: Message = {
      id: 's2',
      role: 'user_shell',
      command: 'qwen autofix-pr status 42',
      output: 'fatal',
      status: 'failed',
    };
    expect(sessionUsesAutofixPr([failedShell])).toBe(true);

    const failedExecutedTool: Message = {
      id: 't1',
      role: 'tool_group',
      tools: [
        {
          callId: 'c1',
          toolName: 'run_shell_command',
          status: 'failed',
          rawOutput: { stdout: 'command failed' },
          args: { command: 'qwen autofix-pr status 42' },
        },
      ],
    };
    expect(sessionUsesAutofixPr([failedExecutedTool])).toBe(true);

    const rejectedPermissionTool: Message = {
      id: 't2',
      role: 'tool_group',
      tools: [
        {
          callId: 'c2',
          toolName: 'run_shell_command',
          status: 'failed',
          args: { command: 'qwen autofix-pr status 42' },
        },
      ],
    };
    expect(sessionUsesAutofixPr([rejectedPermissionTool])).toBe(false);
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

  it('accepts long flat autofix commands beyond the recursive work budget', () => {
    const commands = [
      `qwen autofix-pr reply --body "${'x'.repeat(40_000)}"`,
      `cat <<'DOC'\n${'x'.repeat(40_000)}\nDOC\nqwen autofix-pr status 42`,
    ];
    for (const [index, command] of commands.entries()) {
      const messages: Message[] = [
        {
          id: `flat-${index}`,
          role: 'tool_group',
          tools: [
            {
              callId: `flat-call-${index}`,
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

  it('bounds recursive shell gate work with the cumulative character budget', () => {
    const commandMessage = (command: string): Message[] => [
      {
        id: 't1',
        role: 'tool_group',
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
    const longNonLetterFlag = `bash -${'c'.repeat(100_000)}! 'qwen autofix-pr status 42'`;
    expect(sessionUsesAutofixPr(commandMessage(longNonLetterFlag))).toBe(false);

    const manyEnvSplitGroups = "env -S 'a' ".repeat(2_000) + 'echo autofix-pr';
    expect(sessionUsesAutofixPr(commandMessage(manyEnvSplitGroups))).toBe(
      false,
    );

    const nestedSubstitution = (padding: number) => {
      const pad = ' '.repeat(padding);
      return `echo $(${pad}$(${pad}qwen autofix-pr status 42))`;
    };
    expect(
      sessionUsesAutofixPr(commandMessage(nestedSubstitution(12_000))),
    ).toBe(false);
    expect(sessionUsesAutofixPr(commandMessage(nestedSubstitution(10)))).toBe(
      true,
    );
  });
});

describe('displayAutofixTranscriptMessages', () => {
  it('returns the original array and rows when nothing changes', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: '/autofix-pr 42' },
      { id: 'a1', role: 'assistant', content: 'Plain reply' },
    ];
    const first = displayAutofixTranscriptMessages(messages);
    expect(first).toBe(messages);
    expect(first[1]).toBe(messages[1]);
    expect(displayAutofixTranscriptMessages(messages)).toBe(messages);
  });

  it('caches displayed message rows and transcript arrays across calls', () => {
    const answer = JSON.stringify(VALID_ANSWER);
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: '/autofix-pr 42' },
      {
        id: 'a1',
        role: 'assistant',
        content: `Summary\n\n\`\`\`json\n${answer}\n\`\`\``,
      },
    ];
    const stripped = displayAutofixTranscriptMessages(messages);
    expect(stripped).not.toBe(messages);
    expect(stripped[1]?.content).toBe('Summary');
    expect(displayAutofixTranscriptMessages(messages)).toBe(stripped);

    const freshCopy = [...messages];
    const strippedCopy = displayAutofixTranscriptMessages(freshCopy);
    expect(strippedCopy[1]).toBe(stripped[1]);
  });
});
