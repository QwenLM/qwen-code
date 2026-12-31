import { describe, expect, it } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import {
  capEscapedText,
  EXPANDED_TOOL_PAYLOAD_LENGTH,
  extractRawOutputText,
  formatJsonPayload,
  formatToolDisplayName,
  getAgentCurrentToolHint,
  getExecSource,
  getSubagentDetailsUnavailableReason,
  getToolDescription,
  getToolResultSummary,
  isMachineToolDescription,
  getToolSummaryDescription,
  getWaitReason,
  localizeToolDisplayName,
  sanitizeControlChars,
  truncateText,
  TOOL_DISPLAY_NAMES,
} from './toolFormatting';
import { getTranslator } from '../../i18n';

function tool(overrides: Partial<ACPToolCall>): ACPToolCall {
  return {
    callId: 'call-1',
    toolName: 'read_file',
    status: 'completed',
    ...overrides,
  };
}

describe('getWaitReason', () => {
  const wait = tool({
    toolName: 'run_shell_command',
    status: 'in_progress',
    title: 'Check CI',
    parentToolCallId: 'agent-1',
    rawOutput: 'background task running',
  });
  const command = 'sleep\t6 # private';

  it.each([
    undefined,
    42,
    '  ',
    '\u200b \u200d',
    command,
    ' sleep  6 ',
    'Shell: sleep 6 # private',
    'Shell command: sleep 6 # private',
    'Shell：sleep 6 # private',
    '运行命令：sleep 6 # private',
    '執行命令：sleep 6 # private',
    'Shell 命令：sleep 6 # private',
    'Bash：`sleep 6` [in ~/src] [timeout: 9000ms]',
    'Bash sleep 6',
    '`sleep 6`',
    '运行命令：\u200bsleep 6 # private',
    'sleep 6\u200b',
    'sleep 6 [background]',
    'Bash: `sleep 6` [in /tmp] [background]',
    'Bash: sleep 6 [in c:\\repo] [timeout: 9000ms]',
    'Shell: sleep 6 [in ./src] [timeout: 9000ms]',
    'sleep 6 [in ../build]',
    'sleep 6 [timeout: 9000ms]',
    'Bash: `sleep 6` [in /tmp] [timeout: 9000ms]',
    'Shell: `Sleep 6 # private`',
    'Shell: ` sleep 6 # private `',
    'Shell : ` sleep 6 ` [in /tmp] [timeout: 9000ms]',
  ])('rejects missing descriptions and command echoes: %j', (description) => {
    expect(
      getWaitReason({ ...wait, args: { command, description } }),
    ).toBeUndefined();
  });

  it.each(['/workspace', '/outside/fixtures', '/workspace/src/[slug]'])(
    'rejects the actual formatted directory echo for %s',
    (directory) => {
      const args = { command: 'sleep 6', directory };
      const description = getToolSummaryDescription(
        { ...wait, args },
        '/workspace',
      );
      expect(description).toContain('sleep 6 [in ');
      expect(
        getWaitReason(
          { ...wait, args: { ...args, description } },
          '/workspace',
        ),
      ).toBeUndefined();
    },
  );

  it.each(['./src/[slug]', 'src/`docs`'])(
    'matches the supplied directory %s',
    (directory) => {
      const description = `sleep 6 [in ${directory}] [timeout: 9000ms]`;
      expect(
        getWaitReason({ ...wait, args: { command, directory, description } }),
      ).toBeUndefined();
    },
  );

  it.each([
    'Briefly sleep 30s for DNS propagation',
    'sleep 30 [in case CI is slow]',
    '等待\u200b部署完成',
    'sleep 30 [in .NET build]',
    'sleep 30 [in ~6 seconds]',
    'sleep 30 seconds before retrying',
    'sleep 30 [let CI finish]',
    'sleep 30 [in /tmp] [let CI finish]',
    'sleep 30 [in /tmp] while waiting for [CI]',
    'Use `sleep 30` to let the deployment settle',
  ])('keeps prose that mentions the command: %s', (description) => {
    const args = {
      command: 'sleep 30 # intentional-sleep: allow DNS propagation',
      description,
    };
    expect(getWaitReason({ ...wait, args })).toBe(description);
  });

  it('uses only the shell call’s explicit description', () => {
    const args = { command, description: '  Allow\nsync  ' };
    expect(getWaitReason({ ...wait, toolName: 'Bash', args })).toBe(
      'Allow sync',
    );
    expect(getWaitReason(tool({ args }))).toBeUndefined();
  });
});

describe('toolFormatting', () => {
  it('treats a producer-prefixed shell title as machine text', () => {
    const shell = tool({
      toolName: 'run_shell_command',
      title: 'Shell: ls [in /workspace/مجلد]',
      args: { command: 'ls', directory: '/workspace/مجلد' },
    });
    expect(
      isMachineToolDescription(shell, 'Shell: ls [in /workspace/مجلد]'),
    ).toBe(true);
    expect(isMachineToolDescription(shell, 'ls [in /workspace/مجلد]')).toBe(
      true,
    );
  });

  it('treats a producer-prefixed grep title as machine text', () => {
    const grep = tool({
      toolName: 'grep_search',
      title: "Grep: 'نمط' in مجلد",
      args: { pattern: 'نمط', path: 'مجلد' },
    });
    expect(isMachineToolDescription(grep, "Grep: 'نمط' in مجلد")).toBe(true);
    expect(
      isMachineToolDescription(
        tool({
          toolName: 'grep_search',
          title: "Grep: 'نمط' in the notes",
          args: {
            pattern: 'نمط',
            description: "'نمط' in the notes",
          },
        }),
        "Grep: 'نمط' in the notes",
      ),
    ).toBe(false);
  });

  it('matches a cwd-relative path title when the workspace is known', () => {
    expect(
      isMachineToolDescription(
        tool({
          toolName: 'write_file',
          title: 'WriteFile: مجلد/ملف.ts',
          args: { file_path: '/workspace/مجلد/ملف.ts' },
        }),
        'WriteFile: مجلد/ملف.ts',
        '/workspace',
      ),
    ).toBe(true);
  });

  it('isolates an out-of-workspace path the producer rendered in full', () => {
    const cwd = '/workspace';
    expect(
      isMachineToolDescription(
        tool({
          toolName: 'write_file',
          title: 'Writing to /home/u/ملف.ts',
          args: { file_path: '/home/u/ملف.ts' },
        }),
        'Writing to /home/u/ملف.ts',
        cwd,
      ),
    ).toBe(true);
    expect(
      isMachineToolDescription(
        tool({
          toolName: 'read_file',
          title: 'ReadFile: /home/u/ملف.ts',
          args: { file_path: '/home/u/ملف.ts' },
        }),
        'ReadFile: /home/u/ملف.ts',
        cwd,
      ),
    ).toBe(true);
    expect(
      isMachineToolDescription(
        tool({
          toolName: 'edit',
          title: 'Edit: Create /tmp/ملف.ts',
          args: { file_path: '/tmp/ملف.ts' },
        }),
        'Edit: Create /tmp/ملف.ts',
        cwd,
      ),
    ).toBe(true);
    expect(
      isMachineToolDescription(
        tool({
          toolName: 'write_file',
          title: 'Explain /home/u/ملف.ts',
          args: { file_path: '/home/u/ملف.ts' },
        }),
        'Explain /home/u/ملف.ts',
        cwd,
      ),
    ).toBe(false);
  });

  it('matches CLI-style user shell command display names', () => {
    expect(formatToolDisplayName('shell')).toBe('Shell Command');
    expect(formatToolDisplayName('run_shell_command')).toBe('Shell');
  });

  describe('sanitizeControlChars', () => {
    it('escapes bare C0 controls (CR, BS, BEL, ESC, DEL) to visible text', () => {
      expect(sanitizeControlChars('a\rb')).toBe('a\\rb');
      expect(sanitizeControlChars('a\bb')).toBe('a\\bb');
      expect(sanitizeControlChars('a\x07b')).toBe('a\\u0007b'); // BEL
      expect(sanitizeControlChars('a\x1bb')).toBe('a\\u001bb'); // ESC
      expect(sanitizeControlChars('a\x7fb')).toBe('a\\u007fb'); // DEL
    });

    it('neutralizes an ANSI color sequence via its ESC byte', () => {
      expect(sanitizeControlChars('\x1b[31mred\x1b[0m')).toBe(
        '\\u001b[31mred\\u001b[0m',
      );
    });

    it('escapes bidi marks while preserving joiners and zero-width formatting text', () => {
      expect(sanitizeControlChars('a\u061cb\u200ec\u200fd')).toBe(
        'a\\u061cb\\u200ec\\u200fd',
      );
      expect(sanitizeControlChars('👩\u200d💻')).toBe('👩\u200d💻');
      expect(sanitizeControlChars('می\u200cخواهم')).toBe('می\u200cخواهم');
      expect(sanitizeControlChars('a\u200bb\ufeffc')).toBe('a\u200bb\ufeffc');
    });

    it('leaves ordinary text, tabs, and newlines untouched', () => {
      expect(sanitizeControlChars('git log --oneline')).toBe(
        'git log --oneline',
      );
      expect(sanitizeControlChars('a\tb\nc')).toBe('a\tb\nc');
    });

    it('escapes Unicode bidi embedding/isolate controls', () => {
      // RLO/LRE (U+202A–202E) and LRI/PDI (U+2066–2069) can visually reorder
      // a filename to spoof its extension (mirrors the CLI-side coverage).
      expect(sanitizeControlChars('a\u202eb')).toBe('a\\u202eb');
      expect(sanitizeControlChars('a\u202ab')).toBe('a\\u202ab');
      expect(sanitizeControlChars('a\u2066b')).toBe('a\\u2066b');
      expect(sanitizeControlChars('a\u2069b')).toBe('a\\u2069b');
    });
  });

  describe('getExecSource', () => {
    it('returns the source verbatim, newlines and indentation included', () => {
      const source = 'const a = 1;\n\n  console.log(a);';
      expect(getExecSource(tool({ toolName: 'exec', args: { source } }))).toBe(
        source,
      );
    });

    it('matches the exec tool name case-insensitively', () => {
      expect(
        getExecSource(tool({ toolName: 'EXEC', args: { source: 'go()' } })),
      ).toBe('go()');
    });

    it('falls back to undefined for an empty or non-string source', () => {
      expect(
        getExecSource(tool({ toolName: 'exec', args: { source: '' } })),
      ).toBeUndefined();
      expect(
        getExecSource(tool({ toolName: 'exec', args: { source: 42 } })),
      ).toBeUndefined();
      expect(getExecSource(tool({ toolName: 'exec' }))).toBeUndefined();
    });

    it('ignores tool names that merely extend exec', () => {
      expect(
        getExecSource(
          tool({ toolName: 'exec_command', args: { source: 'echo hi' } }),
        ),
      ).toBeUndefined();
    });
  });

  describe('capEscapedText', () => {
    it('leaves text that fits untouched, escapes included', () => {
      expect(capEscapedText('const a = 1;\n\tx();', 40)).toBe(
        'const a = 1;\n\tx();',
      );
    });

    it('caps an escape-dense payload without leaving half an escape', () => {
      const shown = capEscapedText('\x01'.repeat(10), 20);
      expect(shown).toBe('\\u0001\\u0001\\u0001...');
    });

    it('backs off a cut that lands inside a \\uXXXX escape', () => {
      // The escape starts one and three characters before the cap.
      expect(capEscapedText('a'.repeat(19) + '\x01', 20)).toBe(
        'a'.repeat(19) + '...',
      );
      expect(capEscapedText('a'.repeat(17) + '\x01', 20)).toBe(
        'a'.repeat(17) + '...',
      );
    });
  });

  it('normalizes web fetch display names', () => {
    expect(formatToolDisplayName('web_fetch')).toBe('WebFetch');
    expect(formatToolDisplayName('webFetch')).toBe('WebFetch');
    expect(formatToolDisplayName('fetch')).toBe('WebFetch');
  });

  it('does not show the cwd for user shell commands', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'shell',
          args: { command: 'pwd', directory: '/workspace/project' },
        }),
        '/workspace/project',
      ),
    ).toBe('pwd');
  });

  it('omits the plan placeholder but keeps descriptive tool titles', () => {
    const plan = tool({ toolName: 'exit_plan_mode', title: 'Plan:' });
    expect(getToolSummaryDescription(plan)).toBe('');
    expect(getToolDescription({ ...plan, title: 'Plan: Add tests' })).toBe(
      'Plan: Add tests',
    );
    expect(getToolDescription(tool({ title: 'Plan:' }))).toBe('Plan:');
  });

  it('names Generated UI calls by their card title', () => {
    const call = tool({
      toolName: 'mcp__generated-ui__generated_ui_show',
      title:
        'mcp__generated-ui__generated_ui_show ToolCall: mcp__generated-ui__generated_ui_show',
      args: { title: 'Bill splitter', summary: 'Each pays 154.' },
    });
    expect(getToolDescription(call)).toBe('Bill splitter');
    expect(localizeToolDisplayName(call.toolName, getTranslator('en'))).toBe(
      'Interactive view',
    );
    expect(localizeToolDisplayName(call.toolName, getTranslator('zh-CN'))).toBe(
      '交互视图',
    );
  });

  it('uses the daemon title description when present', () => {
    expect(
      getToolDescription(
        tool({
          title: 'ReadFile: README.md',
          args: { file_path: '/workspace/project/README.md' },
        }),
        '/workspace/project',
      ),
    ).toBe('README.md');
  });

  it.each([
    { name: 'bare empty-object title', title: '{}', args: {}, expected: '' },
    {
      name: 'trimmed empty-object title',
      title: '  {}  ',
      args: {},
      expected: '',
    },
    {
      name: 'MCP display-name prefix',
      title: 'ping (sample MCP Server): {}',
      args: {},
      expected: 'ping (sample MCP Server)',
    },
    {
      name: 'provider-normalized MCP server key',
      title: 'ask_question (mcp.deepwiki.com MCP Server): {}',
      toolName: 'mcp__mcp_deepwiki_com__ask_question_0gk4gom',
      args: {},
      expected: 'ask_question (mcp.deepwiki.com MCP Server)',
    },
    {
      name: 'mismatched MCP tool name',
      title: 'ping (sample MCP Server): {}',
      toolName: 'mcp__sample__ping_other',
      args: {},
      expected: 'ping (sample MCP Server): {}',
    },
    {
      name: 'provider-normalized overlength MCP server key',
      title:
        'list_pull_request_review_comments (github-enterprise.internal.example.com MCP Server): {}',
      toolName:
        'mcp__github-enterprise_internal_example_com__list_pull__031yve4',
      args: {},
      expected:
        'list_pull_request_review_comments (github-enterprise.internal.example.com MCP Server)',
    },
    {
      name: 'meaningful title',
      title: 'Check server health',
      args: {},
      expected: 'Check server health',
    },
    {
      name: 'prose ending in an empty object',
      title: 'Expected response: {}',
      args: {},
      expected: 'Expected response: {}',
    },
    {
      name: 'nonempty input with a {} title',
      title: '{}',
      args: { target: 'health' },
      expected: '{}',
    },
    {
      name: 'prose containing an MCP display name',
      title: 'Expected response from ping (sample MCP Server): {}',
      args: {},
      expected: 'Expected response from ping (sample MCP Server): {}',
    },
    {
      name: 'missing input with a {} title',
      title: '{}',
      args: undefined,
      expected: '{}',
    },
    {
      name: 'non-MCP tool',
      toolName: 'custom_tool',
      title: '{}',
      args: {},
      expected: '{}',
    },
  ])(
    'renders the expected transcript description: $name',
    ({ toolName = 'mcp__sample__ping', title, args, expected }) => {
      const call = tool({ toolName, title, args });
      expect(getToolDescription(call)).toBe(expected);
      expect(getToolSummaryDescription(call)).toBe(expected);
    },
  );

  it('normalizes absolute paths from daemon title descriptions', () => {
    expect(
      getToolDescription(
        tool({
          title: 'ReadFile  /workspace/project/README.md',
          args: { file_path: '/workspace/project/README.md' },
        }),
        '/workspace/project',
      ),
    ).toBe('README.md');
  });

  it.each([
    'packages/web-shell/client/messageTypes.ts (lines 161-200)',
    'packages/.../MessageList.dom.test.tsx (lines 277-298)',
    './src/index.ts',
    '../src/index.ts',
    '~/project/src/index.ts',
    'Writing to src/index.ts',
    "'TODO' in path 'src/components' (filter: '**/*.ts')",
    'https://example.com/docs/index.html',
  ])('preserves separators in title description %s', (description) => {
    const call = tool({ title: `ReadFile: ${description}` });
    expect(getToolDescription(call, '/workspace/project')).toBe(description);
    expect(getToolSummaryDescription(call, '/workspace/project')).toBe(
      description,
    );
  });

  it.each([
    ["'/workspace/project/src/index.ts'", "'src/index.ts'"],
    ['"/workspace/project/src/index.ts"', '"src/index.ts"'],
    ['(/workspace/project/src/index.ts)', '(src/index.ts)'],
    ['C:/workspace/project/src/index.ts', 'index.ts'],
  ])('normalizes an embedded absolute path %s', (path, expected) => {
    expect(
      getToolDescription(
        tool({ title: `Writing to ${path}` }),
        '/workspace/project',
      ),
    ).toBe(`Writing to ${expected}`);
  });

  it('falls back to a workspace-relative file path', () => {
    expect(
      getToolDescription(
        tool({ args: { file_path: '/workspace/project/src/index.ts' } }),
        '/workspace/project',
      ),
    ).toBe('src/index.ts');
  });

  it('falls back to the basename when workspace cwd does not match', () => {
    expect(
      getToolDescription(
        tool({
          args: {
            file_path:
              '/Users/ytahdn/Documents/Codes/alishu/qwen-code/README.md',
          },
        }),
        '/Users/ytahdn/Documents/Codes/qwen/qwen-code',
      ),
    ).toBe('README.md');
  });

  it('normalizes absolute paths embedded in title descriptions', () => {
    expect(
      getToolDescription(
        tool({
          title: 'WriteFile: Writing to /workspace/project/src/index.ts',
          toolName: 'write_file',
        }),
        '/workspace/project',
      ),
    ).toBe('Writing to src/index.ts');
  });

  it('matches CLI-style grep fallback descriptions', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'grep_search',
          args: {
            pattern: 'TODO',
            path: '/workspace/project/src',
            glob: '*.ts',
          },
        }),
        '/workspace/project',
      ),
    ).toBe("'TODO' in path '/workspace/project/src' (filter: '*.ts')");
  });

  it('matches CLI-style glob fallback descriptions', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'glob',
          args: { pattern: '**/*.ts', path: '/Users/ytahdn/.qwen' },
        }),
        '/workspace/project',
      ),
    ).toBe("'**/*.ts' in path '/Users/ytahdn/.qwen'");
  });

  it('matches CLI-style glob result summaries', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'glob',
          rawOutput: '/Users/ytahdn/.qwen/settings.json\n',
        }),
      ),
    ).toBe('Found 1 matching file(s)');
  });

  it('matches CLI-style grep_search result summaries', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'src/a.ts:1:TODO\nsrc/b.ts:2:TODO\n',
        }),
      ),
    ).toBe('2 result(s)');
  });

  it('keeps grep_search returnDisplay summaries unchanged', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'Found 2 matches',
        }),
      ),
    ).toBe('Found 2 matches');

    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'Found 1 match',
        }),
      ),
    ).toBe('Found 1 match');
  });

  it('keeps truncated grep_search returnDisplay summaries unchanged', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'Found 12 matches (truncated)',
        }),
      ),
    ).toBe('Found 12 matches (truncated)');
  });

  it.each([
    'Search incomplete',
    'Error: Search incomplete',
    'Found 1 match (incomplete)',
    'Found 2 matches (truncated, incomplete)',
  ])('keeps the incomplete grep summary %s above the content', (summary) => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: summary,
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'Search coverage was partial.' },
            },
          ],
        }),
      ),
    ).toBe(summary);
  });

  it('keeps empty grep_search returnDisplay summaries unchanged', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'No matches found',
        }),
      ),
    ).toBe('No matches found');
  });

  it('prefers grep_search returnDisplay when content is also present', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'Found 2 matches',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'Found 2 matches for pattern "TODO" in path "./":\n---\nsrc/a.ts:1:TODO\nsrc/b.ts:2:TODO',
              },
            },
          ],
        }),
      ),
    ).toBe('Found 2 matches');
  });

  it('prefers empty grep_search returnDisplay when content is also present', () => {
    expect(
      getToolResultSummary(
        tool({
          toolName: 'grep_search',
          rawOutput: 'No matches found',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'No matches found for pattern "TODO" in path "./".',
              },
            },
          ],
        }),
      ),
    ).toBe('No matches found');
  });

  it('matches CLI-style shell fallback descriptions', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'run_shell_command',
          args: {
            command: 'npm test',
            directory: '/workspace/project/packages/web-shell',
            timeout: 1000,
          },
        }),
        '/workspace/project',
      ),
    ).toBe('npm test [in packages/web-shell] [timeout: 1000ms]');
  });

  it('includes shell descriptions in fallback descriptions', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'run_shell_command',
          args: {
            command: 'cat ~/.qwen/settings.json',
            description: '查看 ~/.qwen/settings.json 文件内容',
          },
        }),
      ),
    ).toBe('cat ~/.qwen/settings.json (查看 ~/.qwen/settings.json 文件内容)');
  });

  it('ignores blank or non-string file descriptions', () => {
    for (const description of ['   ', 42, {}]) {
      expect(
        getToolDescription(
          tool({
            toolName: 'read_file',
            args: { file_path: 'src/orders.ts', description },
          }),
        ),
      ).toBe('src/orders.ts');
    }
  });

  it('uses semantic shell descriptions for summaries', () => {
    const shellTool = tool({
      toolName: 'run_shell_command',
      title:
        'Shell: dataworks-infra workspace list [timeout: 30000ms] (查询用户工作空间列表)',
      args: {
        command: 'dataworks-infra workspace list',
        description: '查询用户工作空间列表',
        timeout: 30000,
      },
    });

    expect(getToolSummaryDescription(shellTool)).toBe('查询用户工作空间列表');
    expect(getToolDescription(shellTool)).toBe(
      'dataworks-infra workspace list [timeout: 30000ms] (查询用户工作空间列表)',
    );
  });

  it('falls back to shell commands in summaries without timeout metadata', () => {
    expect(
      getToolSummaryDescription(
        tool({
          toolName: 'run_shell_command',
          args: {
            command: 'npm test',
            timeout: 1000,
          },
        }),
      ),
    ).toBe('npm test');
  });

  it('describes skill calls from raw input', () => {
    expect(
      getToolDescription(
        tool({
          toolName: 'skill',
          args: {
            skill: 'qc-helper',
            args: 'weather in Hangzhou next 5 days',
          },
        }),
      ),
    ).toBe('qc-helper');
  });

  it('summarizes read_file rawOutput by line count', () => {
    expect(
      getToolResultSummary(
        tool({
          rawOutput: '# Title\n\nBody',
        }),
      ),
    ).toBe('3 line(s)');
  });

  it('extracts free-form Advisor advice without JSON wrappers', () => {
    expect(
      extractRawOutputText({
        type: 'advisor_advice',
        model: 'advisor-model',
        text: 'Check the retry boundary.',
      }),
    ).toBe('Check the retry boundary.');
  });

  it('formats structured Advisor output as readable markdown', () => {
    const advisor = tool({
      toolName: 'advisor',
      rawOutput: {
        type: 'advisor_review',
        verdict: 'Sound approach.',
        risks: 'Retry handling is unclear.',
        missingEvidence: 'No integration result.',
        recommendation: 'Run the integration test.',
      },
    });

    expect(extractRawOutputText(advisor.rawOutput)).toContain(
      '## Verdict\nSound approach.',
    );
    expect(getToolResultSummary(advisor)).toBe('Sound approach.');
  });

  it('keeps long shell commands in full instead of capping at one line', () => {
    const command = `echo ${'a'.repeat(200)}`;
    expect(
      getToolDescription(
        tool({ toolName: 'run_shell_command', args: { command } }),
      ),
    ).toBe(command);
  });

  it('still bounds a pathologically long description', () => {
    const result = getToolDescription(
      tool({
        toolName: 'run_shell_command',
        args: { command: 'x'.repeat(5000) },
      }),
    );
    expect(result.length).toBeLessThan(5000);
    expect(result.endsWith('...')).toBe(true);
  });

  describe('localizeToolDisplayName', () => {
    it('translates known tool names in Chinese', () => {
      const t = getTranslator('zh-CN');
      expect(localizeToolDisplayName('todo_write', t)).toBe('任务清单');
      expect(localizeToolDisplayName('exit_plan_mode', t)).toBe('确认执行计划');
      expect(localizeToolDisplayName('run_shell_command', t)).toBe('运行命令');
      expect(localizeToolDisplayName('read_file', t)).toBe('读取文件');
      expect(localizeToolDisplayName('agent', t)).toBe('智能体');
    });

    it('keeps acronyms in English', () => {
      const t = getTranslator('zh-CN');
      expect(localizeToolDisplayName('lsp', t)).toBe('LSP');
    });

    it('localizes grep tool aliases in Chinese', () => {
      const t = getTranslator('zh-CN');
      expect(localizeToolDisplayName('grep', t)).toBe('搜索内容');
      expect(localizeToolDisplayName('grep_search', t)).toBe('搜索内容');
      expect(localizeToolDisplayName('search', t)).toBe('搜索内容');
      expect(localizeToolDisplayName('glob', t)).toBe('查找文件');
    });

    it('falls back to the English display name when the locale has no entry', () => {
      const t = getTranslator('en');
      expect(localizeToolDisplayName('todo_write', t)).toBe('TodoList');
      expect(localizeToolDisplayName('grep_search', t)).toBe('Grep');
    });

    it('falls back to the raw wire name for unknown tools', () => {
      expect(
        localizeToolDisplayName('mystery_tool', getTranslator('zh-CN')),
      ).toBe('mystery_tool');
    });

    it('has a zh translation for every tool in the display-name map', () => {
      const tZh = getTranslator('zh-CN');
      const untranslated = Object.keys(TOOL_DISPLAY_NAMES).filter(
        (wire) =>
          localizeToolDisplayName(wire, tZh) === formatToolDisplayName(wire),
      );
      expect(untranslated).toEqual([]);
    });

    it('localizes the tool name in the agent activity hint', () => {
      const agent = tool({
        toolName: 'agent',
        status: 'in_progress',
        subTools: [
          tool({ toolName: 'run_shell_command', status: 'in_progress' }),
        ],
      });
      expect(getAgentCurrentToolHint(agent, getTranslator('zh-CN'))).toContain(
        '运行命令',
      );
      expect(getAgentCurrentToolHint(agent, getTranslator('en'))).toContain(
        'Shell',
      );
    });
  });
});

describe('formatJsonPayload', () => {
  it('pretty-prints a compact object', () => {
    expect(formatJsonPayload('{"a":1,"b":[2]}')).toEqual({
      text: '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}',
      json: true,
    });
  });

  it('pretty-prints an array of objects', () => {
    const formatted = formatJsonPayload('[{"id":1}]');
    expect(formatted.json).toBe(true);
    expect(formatted.text).toBe('[\n  {\n    "id": 1\n  }\n]');
  });

  it('keeps an already indented document as JSON', () => {
    expect(formatJsonPayload('{\n  "a": 1\n}')).toEqual({
      text: '{\n  "a": 1\n}',
      json: true,
    });
  });

  it('leaves JSON Lines exactly as recorded', () => {
    const text = '{"a":1}\n{"b":2}';
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });

  it('leaves a mixed JSON-lines payload untouched', () => {
    const text = '{"a":1}\nnot json';
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });

  it.each(['hello', '42', '"text"', 'null', '{"a":'])(
    'leaves %s untouched',
    (text) => {
      expect(formatJsonPayload(text)).toEqual({ text, json: false });
    },
  );

  it('leaves non-canonical number literals as recorded', () => {
    const text =
      '{"n":1.2345678901234567890,"id":12345678901234567890,"neg":-0,"exp":1e3,"amount":1.10,"tiny":1e-400,"huge":1e400}';
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });

  it('leaves duplicate keys and their order as recorded', () => {
    const text = '{"a":1,"a":2,"500":"server error","200":"ok"}';
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });

  it('preserves escaped string contents', () => {
    const text = '{"s":"a\\"b}{","n":1}';
    expect(formatJsonPayload(text)).toEqual({
      text: '{\n  "s": "a\\"b}{",\n  "n": 1\n}',
      json: true,
    });
  });

  it('leaves deeply nested small JSON unformatted', () => {
    const text = '{"a":'.repeat(40) + '1' + '}'.repeat(40);
    expect(JSON.stringify(JSON.parse(text), null, 2).length).toBeLessThan(
      EXPANDED_TOOL_PAYLOAD_LENGTH,
    );
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });

  it('falls back when formatted output exceeds the render cap', () => {
    const text = '{"a":1}';
    expect(formatJsonPayload(text, 5)).toEqual({ text, json: false });
  });

  it('leaves an oversized payload alone instead of parsing it', () => {
    const text = JSON.stringify({
      value: 'x'.repeat(EXPANDED_TOOL_PAYLOAD_LENGTH),
    });
    expect(text.length).toBeGreaterThan(EXPANDED_TOOL_PAYLOAD_LENGTH);
    expect(formatJsonPayload(text)).toEqual({ text, json: false });
  });
});

describe('subagent detail availability', () => {
  it.each([
    [false, 'pending', false, 'subagent.creating'],
    [false, 'in_progress', false, 'subagent.creating'],
    [false, 'failed', false, 'subagent.failed'],
    [false, 'failed', true, 'subagent.cancelled'],
    [false, 'completed', true, 'subagent.cancelled'],
    [false, 'completed', false, undefined],
    [true, 'failed', false, undefined],
    [true, 'in_progress', false, undefined],
    [undefined, 'in_progress', false, undefined],
  ] as const)(
    'readiness=%s status=%s cancelled=%s gives %s',
    (subagentSessionReady, status, wasCancelled, expected) => {
      expect(
        getSubagentDetailsUnavailableReason(
          tool({
            toolName: 'agent',
            status,
            subagentSessionReady,
            wasCancelled,
          }),
        ),
      ).toBe(expected);
    },
  );

  it.each([
    [
      'failed',
      { reason: 'Cancel handler registration failed' },
      'subagent.failed',
    ],
    [
      'pending',
      {
        type: 'task_execution',
        status: 'failed',
        terminateReason: 'Cancelled during registration',
      },
      'subagent.failed',
    ],
    ['failed', { status: 'cancelled' }, 'subagent.cancelled'],
    ['failed', { status: 'CANCELED' }, 'subagent.cancelled'],
    ['completed', { reason: 'Cancelled by user' }, 'subagent.cancelled'],
  ] as const)(
    'resolves %s with output %j as %s',
    (status, rawOutput, expected) => {
      expect(
        getSubagentDetailsUnavailableReason(
          tool({
            toolName: 'agent',
            status,
            subagentSessionReady: false,
            rawOutput,
          }),
        ),
      ).toBe(expected);
    },
  );
});

it('reports launch failure before the tool status catches up', () => {
  expect(
    getSubagentDetailsUnavailableReason(
      tool({
        toolName: 'agent',
        status: 'pending',
        subagentSessionReady: false,
        rawOutput: { type: 'task_execution', status: 'failed' },
      }),
    ),
  ).toBe('subagent.failed');
});

it('truncates text without splitting surrogate pairs', () => {
  expect(truncateText(`${'a'.repeat(118)}😀tail`, 120)).toBe(
    `${'a'.repeat(118)}😀t...`,
  );
});
