// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonModRowAnswer,
  DaemonToolTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, PermissionRequest } from '../../adapters/types';
import type { DaemonSessionWorkflowTaskStatus } from '@qwen-code/sdk/daemon';
import type { SessionContentGenerator } from './AssistantMessage';
import {
  hasActiveAgents,
  isSubAgentToolCall,
} from '../../adapters/toolClassification';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import { getTranslator, I18nProvider } from '../../i18n';
import { sanitizeControlChars } from './toolFormatting';
import { VideoTasksContext } from './VideoTaskRow';
import {
  WebShellCustomizationProvider,
  type MarkdownRenderContext,
} from '../../customization';
import {
  TranscriptDocumentExpandedProvider,
  TranscriptRenderModeProvider,
} from '../../transcriptRenderMode';
import { SubagentDetailsProvider } from '../../subagentDetailsContext';
import { MonitorDetailsProvider } from '../../monitorDetailsContext';
import { WorkflowDetailsProvider } from '../../workflowDetailsContext';
import {
  createToolRevealStore,
  ToolRevealProvider,
} from '../../toolRevealContext';
import { McpAppHostContext } from '../../mcpAppHostContext';
import {
  GeneratedUiRevisionsContext,
  type GeneratedUiRevisions,
} from '../../generated-ui/revisions';
import { buildUnifiedDiff } from '../../utils/unifiedDiff';
import { SessionLinkOpenerContext } from './session-link';
import {
  result as managedResult,
  notStartedResult,
  blockedResult,
  previewOnlyResult,
} from '../managed/managed-tool-result.test-fixtures';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const {
  extractDiff,
  fencedCodeBlock,
  formatSingleToolSummary,
  formatToolGroupSummary,
  getActiveTool,
  getRawFileDiff,
  getToolHeaderKind,
  isWebFetchToolName,
  languageForPath,
  shouldAutoExpand,
  ToolGroup,
  ToolLine,
} = await import('./ToolGroup');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function makeTool(overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'call-1',
    toolName: 'Shell',
    status: 'completed',
    ...overrides,
  };
}

it('matches video receipts when two turns share a provider call ID', () => {
  const tasks = ['a', 'b'].map((key) => ({
    sessionId: 'session',
    taskId: 'vid_' + key.repeat(32),
    toolCallId: 'call-1',
    operation: 'text',
    phase: 'failed' as const,
    createdAt: 1,
    outputs: [],
    active: false,
    canRetry: false,
    error: key + '-only',
  }));
  const rawOutput = `Video task ${tasks[1]!.taskId} is queued.`;
  const tool = makeTool({ toolName: 'video_gen', rawOutput });
  const html = renderToStaticMarkup(
    <I18nProvider language="en">
      <VideoTasksContext.Provider value={{ tasks, refresh: vi.fn() }}>
        <ToolLine tool={tool} />
      </VideoTasksContext.Provider>
    </I18nProvider>,
  );
  expect(html).toContain('b-only');
  expect(html).not.toContain('a-only');
});

describe('ReadFile output availability', () => {
  it.each(['failed', 'completed'] as const)(
    'labels missing %s read details',
    (status) => {
      const container = renderToolLine(
        makeTool({
          toolName: 'ReadFile',
          status,
        }),
        { forceExpanded: true },
      );
      expect(container.textContent).toContain(
        'Output is unavailable for this tool call.',
      );
    },
  );

  it('distinguishes an explicitly empty read from missing output', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'ReadFile',
        rawOutput: '',
      }),
      { forceExpanded: true },
    );
    expect(container.textContent).toContain('No output');
    expect(container.textContent).not.toContain('unavailable');
  });

  it('keeps waiting for an active read without output', () => {
    const container = renderToolLine(
      makeTool({ toolName: 'ReadFile', status: 'in_progress' }),
      { forceExpanded: true },
    );
    expect(container.textContent).toContain('Waiting for output…');
    expect(container.textContent).not.toContain('unavailable');
  });

  it('recognizes a recorded empty text block', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'ReadFile',
        content: [{ type: 'content', content: { type: 'text', text: '' } }],
      }),
      { forceExpanded: true },
    );
    expect(container.textContent).toContain('No output');
    expect(container.textContent).not.toContain('unavailable');
  });

  it('keeps an opaque recorded result distinct from missing output', () => {
    const container = renderToolLine(
      makeTool({ toolName: 'ReadFile', rawOutput: { type: 'structured' } }),
      { forceExpanded: true },
    );
    expect(container.textContent).toContain('No output');
    expect(container.textContent).not.toContain('unavailable');
  });

  it('leaves the Arabic placeholder unpinned, read content auto and edit content LTR', () => {
    const outputDir = (container: HTMLElement) =>
      container.querySelector('[class*="expandedOutput"]')?.getAttribute('dir');
    const waiting = renderToolLine(
      makeTool({ toolName: 'ReadFile', status: 'in_progress' }),
      { forceExpanded: true },
      {},
      'ar',
    );
    expect(outputDir(waiting)).toBeNull();
    const read = renderToolLine(
      makeTool({
        toolName: 'ReadFile',
        args: { file_path: '/workspace/README' },
        content: [
          { type: 'content', content: { type: 'text', text: 'alpha\nbeta' } },
        ],
      }),
      { forceExpanded: true },
      {},
      'ar',
    );
    expect(outputDir(read)).toBe('auto');
    const edit = renderToolLine(
      makeTool({
        toolName: 'Edit',
        content: [
          { type: 'content', content: { type: 'text', text: 'replaced line' } },
        ],
      }),
      { forceExpanded: true },
      {},
      'ar',
    );
    expect(outputDir(edit)).toBe('ltr');
  });
});

describe('tool header description direction', () => {
  it.each([
    [
      'write_file',
      'WriteFile: Writing to مجلد/ملف.ts',
      { file_path: '/workspace/مجلد/ملف.ts' },
    ],
    [
      'edit',
      'Edit: Create مجلد/ملف.ts',
      { file_path: '/workspace/مجلد/ملف.ts' },
    ],
    [
      'list_directory',
      `ListFiles: مجلد/...${'/intermediate'.repeat(5)}/src`,
      { path: `/workspace/مجلد${'/intermediate'.repeat(10)}/src` },
    ],
  ] as const)(
    'uses explicit provenance for the %s compact and expanded header',
    (toolName, title, args) => {
      for (const forceExpanded of [false, true]) {
        const props = { workspaceCwd: '/workspace', forceExpanded };
        const inDetail = forceExpanded && toolName === 'list_directory';
        const machine = renderToolLine(
          makeTool({ toolName, title, args, titleIsMachine: true }),
          props,
          {},
          'ar',
        );
        expect(
          machine.querySelector(
            inDetail
              ? '[class*="expandedCardDetail"] bdi[dir="ltr"]'
              : 'bdi[class*="lineArg"][dir="ltr"]',
          ),
        ).not.toBeNull();
        const prose = renderToolLine(
          makeTool({ toolName, title, args, titleIsMachine: false }),
          props,
          {},
          'ar',
        );
        const proseLabel = prose.querySelector(
          inDetail
            ? 'span[class*="expandedCardDetail"][dir="auto"]'
            : 'span[class*="lineArg"][dir="auto"]',
        );
        expect(proseLabel).not.toBeNull();
        expect(proseLabel?.querySelector('bdi')).toBeNull();
      }
    },
  );

  // Legacy rows and exported transcripts carry no producer flag, and the
  // daemon frames the path ("Writing to …", "Create …") or elides it.
  it.each([
    {
      toolName: 'write_file',
      title: 'WriteFile: Writing to مجلد/ملف.ts',
      args: { file_path: '/workspace/مجلد/ملف.ts' },
      shown: 'Writing to مجلد/ملف.ts',
      tag: 'BDI',
      dir: 'ltr',
    },
    {
      toolName: 'edit',
      title: 'Edit: Create مجلد/ملف.ts',
      args: { file_path: '/workspace/مجلد/ملف.ts' },
      shown: 'Create مجلد/ملف.ts',
      tag: 'BDI',
      dir: 'ltr',
    },
    {
      toolName: 'list_directory',
      title: 'ListFiles: استعراض المجلد',
      args: {},
      shown: 'استعراض المجلد',
      tag: 'SPAN',
      dir: 'auto',
    },
    {
      toolName: 'write_file',
      title: 'WriteFile: Writing to مجلد/آخر.ts',
      args: { file_path: '/workspace/مجلد/ملف.ts' },
      shown: 'Writing to مجلد/آخر.ts',
      tag: 'SPAN',
      dir: 'auto',
    },
    {
      toolName: 'edit',
      title: 'Edit: No file changes to مجلد/ملف.ts',
      args: { file_path: '/workspace/مجلد/ملف.ts' },
      shown: 'No file changes to مجلد/ملف.ts',
      tag: 'BDI',
      dir: 'ltr',
    },
    {
      toolName: 'custom_tool',
      title: 'Explain مجلد/ملف.ts',
      args: { file_path: '/workspace/مجلد/ملف.ts' },
      shown: 'Explain مجلد/ملف.ts',
      tag: 'SPAN',
      dir: 'auto',
    },
    {
      toolName: 'write_file',
      title: 'Please review مجلد/ملف.ts',
      args: { file_path: '/workspace/مجلد/ملف.ts' },
      shown: 'Please review مجلد/ملف.ts',
      tag: 'SPAN',
      dir: 'auto',
    },
  ])(
    'classifies a legacy $toolName title by its payload: $title',
    ({ toolName, title, args, shown, tag, dir }) => {
      const container = renderToolLine(
        makeTool({ toolName, title, args }),
        { workspaceCwd: '/workspace' },
        {},
        'ar',
      );
      const arg = container.querySelector('[class*="lineArg"]');
      expect(arg?.tagName).toBe(tag);
      expect(arg?.getAttribute('dir')).toBe(dir);
      expect(arg?.textContent).toBe(shown);
    },
  );

  it('isolates a legacy middle-elided ListFiles title', () => {
    const file = 'مجلد/' + 'directory/'.repeat(8) + 'ملف.ts';
    const shown = 'مجلد/.../' + 'directory/'.repeat(6) + 'ملف.ts';
    const container = renderToolLine(
      makeTool({
        toolName: 'list_directory',
        title: `ListFiles: ${shown}`,
        args: { path: `/workspace/${file}` },
      }),
      { workspaceCwd: '/workspace' },
      {},
      'ar',
    );
    expect(
      container.querySelector('bdi[class*="lineArg"][dir="ltr"]')?.textContent,
    ).toBe(shown);
  });

  it.each([{ filePath: './مجلد/ملف.ts' }, { filePath: 'مجلد/فرعي/../ملف.ts' }])(
    'isolates a daemon ReadFile title whose file_path has dot segments: $filePath',
    ({ filePath }) => {
      const container = renderToolLine(
        makeTool({
          toolName: 'read_file',
          title: 'ReadFile: مجلد/ملف.ts',
          args: { file_path: filePath },
        }),
        {},
        {},
        'ar',
      );
      expect(
        container.querySelector('bdi[class*="lineArg"][dir="ltr"]')
          ?.textContent,
      ).toBe('مجلد/ملف.ts');
    },
  );

  it.each(['CustomTool', 'mcp__server__lookup', 'Shell'])(
    'keeps Arabic semantic %s descriptions auto-direction',
    (toolName) => {
      const container = renderToolLine(
        makeTool({
          toolName,
          args: {
            description: 'شرح عربي للعملية',
            ...(toolName === 'Shell' ? { command: 'echo ok' } : {}),
          },
        }),
        {},
        {},
        'ar',
      );
      const arg = container.querySelector('[class*="lineArg"]');
      expect(arg?.textContent).toBe('شرح عربي للعملية');
      expect(arg?.getAttribute('dir')).toBe('auto');
      expect(arg?.querySelector('bdi')).toBeNull();
    },
  );

  it.each(['مجلد/run.sh --name "ملف"', '  مجلد/run.sh\necho ok  '])(
    'isolates a known shell command fallback: %s',
    (command) => {
      const container = renderToolLine(
        makeTool({ toolName: 'Shell', args: { command } }),
        {},
        {},
        'ar',
      );
      expect(
        container.querySelector('bdi[class*="lineArg"][dir="ltr"]')
          ?.textContent,
      ).toBe(command);
      expect(
        container.querySelector('[class*="lineName"]')?.hasAttribute('dir'),
      ).toBe(false);
    },
  );

  it.each([
    {
      name: 'background shell command',
      toolName: 'Shell',
      args: { command: 'tail -f /tmp/سجل/server.log', is_background: true },
      expected: 'tail -f /tmp/سجل/server.log [background]',
    },
    {
      name: 'shell command with a timeout',
      toolName: 'Shell',
      args: { command: 'tail -f /tmp/سجل/server.log', timeout: 5000 },
      expected: 'tail -f /tmp/سجل/server.log',
    },
    {
      name: 'shell command in another directory',
      toolName: 'run_shell_command',
      args: { command: 'tail -f server.log', directory: '/tmp/سجل' },
      expected: 'tail -f server.log [in سجل]',
    },
    {
      name: 'Arabic grep pattern',
      toolName: 'Grep',
      args: { pattern: 'سجل' },
      expected: "'سجل' in path './'",
    },
    {
      name: 'Arabic glob pattern',
      toolName: 'Glob',
      args: { pattern: '**/سجل/*.ts' },
      expected: "'**/سجل/*.ts'",
    },
    {
      name: 'Arabic fetch URL',
      toolName: 'WebFetch',
      args: { url: 'https://example.com/سجل' },
      expected: 'https://example.com/سجل',
    },
  ])(
    'isolates machine descriptions carrying producer metadata: $name',
    ({ toolName, args, expected }) => {
      const container = renderToolLine(
        makeTool({ toolName, args }),
        {},
        {},
        'ar',
      );
      expect(
        container.querySelector('bdi[class*="lineArg"][dir="ltr"]')
          ?.textContent,
      ).toBe(expected);
    },
  );

  it.each([
    {
      title: "Grep: 'نمط|pattern' in مجلد (filter: '*.ts')",
      args: { path: 'مجلد', glob: '*.ts' },
      dir: 'ltr',
      tag: 'BDI',
    },
    { title: "Grep: 'نمط|pattern'", args: {}, dir: 'ltr', tag: 'BDI' },
    { title: "Grep: 'نمط|pattern' in .", args: {}, dir: 'ltr', tag: 'BDI' },
    // GrepInvocation.getDescription's formatDisplayPath emits "src" for both.
    {
      title: "Grep: 'نمط|pattern' in src",
      args: { path: './src' },
      dir: 'ltr',
      tag: 'BDI',
    },
    {
      title: "Grep: 'نمط|pattern' in src (filter: '*.ts')",
      args: { path: 'src/', glob: '*.ts' },
      dir: 'ltr',
      tag: 'BDI',
    },
    {
      title: 'Grep: اعثر على الملاحظات',
      args: { path: './src' },
      dir: 'auto',
      tag: 'SPAN',
    },
    // A failed ACP invocation can put prose in a machine-shaped title.
    {
      title: "Grep: 'نمط|pattern' in the text you provided",
      args: {
        path: './src',
        limit: 0,
        description: "'نمط|pattern' in the text you provided",
      },
      dir: 'auto',
      tag: 'SPAN',
    },
    {
      title: "Grep: 'نمط|pattern' in path './src'",
      args: {
        path: './src',
        limit: 0,
        description: "'نمط|pattern' in path './src'",
      },
      dir: 'auto',
      tag: 'SPAN',
    },
    {
      title: "Grep: 'نمط|pattern' in ~/other/src",
      args: { path: '/home/worker/other/src' },
      dir: 'ltr',
      tag: 'BDI',
    },
    {
      title:
        "Grep: 'نمط|pattern' in first/.../intermediate/intermediate/intermediate/intermediate/intermediate/src",
      args: { path: './first/' + 'intermediate/'.repeat(10) + 'src' },
      dir: 'ltr',
      tag: 'BDI',
    },
    {
      title:
        "Grep: 'نمط|pattern' in ~/.../intermediate/intermediate/intermediate/intermediate/intermediate/src",
      args: {
        path: '/home/worker/other/' + 'intermediate/'.repeat(10) + 'src',
      },
      dir: 'ltr',
      tag: 'BDI',
    },
    {
      title: 'Grep: اعثر على الملاحظات',
      args: { path: 'مجلد', glob: '*.ts' },
      dir: 'auto',
      tag: 'SPAN',
    },
  ])(
    'keeps direction appropriate for daemon grep title $title',
    ({ title, args, dir, tag }) => {
      const container = renderToolLine(
        makeTool({
          toolName: 'grep_search',
          title,
          args: { pattern: 'نمط|pattern', ...args },
        }),
        {},
        {},
        'ar',
      );
      const arg = container.querySelector('[class*="lineArg"]');
      expect(arg?.tagName).toBe(tag);
      expect(arg?.getAttribute('dir')).toBe(dir);
      expect(arg?.textContent).toBe(title.slice('Grep: '.length));
    },
  );

  // core resolves a relative path outside the root to an absolute one, which
  // the browser then basenames; the daemon title is still machine text.
  it.each([
    { path: '../other', daemonPath: '/home/worker/other', shown: 'other' },
    {
      path: '../other/deep/dir',
      daemonPath: '/home/worker/other/deep/dir',
      shown: 'dir',
    },
  ])(
    'isolates a grep path outside the workspace root: $path',
    ({ path, daemonPath, shown }) => {
      const container = renderToolLine(
        makeTool({
          toolName: 'grep_search',
          title: `Grep: 'نمط|pattern' in ${daemonPath}`,
          args: { pattern: 'نمط|pattern', path },
        }),
        {},
        {},
        'ar',
      );
      const arg = container.querySelector('[class*="lineArg"]');
      expect(arg?.tagName).toBe('BDI');
      expect(arg?.getAttribute('dir')).toBe('ltr');
      expect(arg?.textContent).toBe(`'نمط|pattern' in ${shown}`);
    },
  );

  it.each([
    { file: 'a.ts', args: { offset: 0, limit: 50 }, suffix: '(lines 1-50)' },
    { file: 'a.ts', args: { limit: 100 }, suffix: '(first 100 lines)' },
    { file: 'a.ts', args: { offset: 19 }, suffix: '(from line 20)' },
    { file: 'a.pdf', args: { pages: '2' }, suffix: '(pages 2)' },
    { file: 'a.pdf', args: { pages: '2-4' }, suffix: '(pages 2-4)' },
  ])(
    'isolates a daemon ReadFile title with $suffix',
    ({ file, args, suffix }) => {
      const path = `مجلد/${file}`;
      const title = `${path} ${suffix}`;
      const container = renderToolLine(
        makeTool({
          toolName: 'read_file',
          title: `ReadFile: ${title}`,
          args: { file_path: `/workspace/${path}`, ...args },
        }),
        { workspaceCwd: '/workspace' },
        {},
        'ar',
      );
      expect(
        container.querySelector('bdi[class*="lineArg"][dir="ltr"]')
          ?.textContent,
      ).toBe(title);
    },
  );

  it.each([
    {
      file: 'مجلد/' + 'directory/'.repeat(8) + 'ملف.ts',
      title: 'مجلد/.../' + 'directory/'.repeat(6) + 'ملف.ts',
      dir: 'ltr',
      tag: 'BDI',
    },
    {
      file: 'مجلد/' + 'ا'.repeat(90) + '.ts',
      title: 'مجلد/' + 'ا'.repeat(33) + '...' + 'ا'.repeat(35) + '.ts',
      dir: 'ltr',
      tag: 'BDI',
    },
    {
      file: 'مجلد/' + 'directory/'.repeat(8) + 'ملف.ts',
      title: 'مجلد/.../unrelated/ملف.ts',
      dir: 'auto',
      tag: 'SPAN',
    },
  ])(
    'preserves direction for middle-elided ReadFile title $title',
    ({ file, title, dir, tag }) => {
      const description = `${title} (lines 1-50)`;
      const container = renderToolLine(
        makeTool({
          toolName: 'read_file',
          title: `ReadFile: ${description}`,
          args: { file_path: `/workspace/${file}`, offset: 0, limit: 50 },
        }),
        { workspaceCwd: '/workspace' },
        {},
        'ar',
      );
      const arg = container.querySelector('[class*="lineArg"]');
      expect(arg?.textContent).toBe(description);
      expect(arg?.tagName).toBe(tag);
      expect(arg?.getAttribute('dir')).toBe(dir);
    },
  );

  it.each([
    { description: "'نمط/*.ts' in مجلد", dir: 'ltr', tag: 'BDI' },
    { description: 'اعثر على الملفات', dir: 'auto', tag: 'SPAN' },
    { description: "'other/*.ts' in مجلد", dir: 'auto', tag: 'SPAN' },
    {
      description: "'نمط/*.ts' in the text you provided",
      explicit: "'نمط/*.ts' in the text you provided",
      dir: 'auto',
      tag: 'SPAN',
    },
  ])(
    'preserves direction for daemon Glob title $description',
    ({ description, explicit, dir, tag }) => {
      const container = renderToolLine(
        makeTool({
          toolName: 'glob',
          title: `Glob: ${description}`,
          args: {
            pattern: 'نمط/*.ts',
            path: './مجلد',
            ...(explicit ? { description: explicit } : {}),
          },
        }),
        { workspaceCwd: '/workspace' },
        {},
        'ar',
      );
      const arg = container.querySelector('[class*="lineArg"]');
      expect(arg?.textContent).toBe(description);
      expect(arg?.tagName).toBe(tag);
      expect(arg?.getAttribute('dir')).toBe(dir);
    },
  );

  it('isolates a middle-elided Windows ReadFile title without changing it', () => {
    const file = 'مجلد\\' + 'directory\\'.repeat(8) + 'ملف.ts';
    const title =
      'مجلد\\...\\' + 'directory\\'.repeat(6) + 'ملف.ts (lines 1-50)';
    const container = renderToolLine(
      makeTool({
        toolName: 'read_file',
        title: `ReadFile: ${title}`,
        args: { file_path: `C:\\workspace\\${file}`, offset: 0, limit: 50 },
      }),
      { workspaceCwd: 'C:\\workspace' },
      {},
      'ar',
    );
    expect(
      container.querySelector('bdi[class*="lineArg"][dir="ltr"]')?.textContent,
    ).toBe(title);
  });

  it('isolates a replayed ReadFile title using only the exported preview', () => {
    const title = 'مجلد/a.ts (lines 1-50)';
    const container = renderToolLine(
      makeTool({
        toolName: 'ReadFile',
        title,
        args: { path: 'مجلد/a.ts', range: [1, 50] },
      }),
      {},
      {},
      'ar',
    );
    expect(
      container.querySelector('bdi[class*="lineArg"][dir="ltr"]')?.textContent,
    ).toBe(title);
  });

  it.each([
    {
      name: 'explicit prose matching the title framing',
      args: {
        path: 'مجلد/a.ts',
        range: [1, 50],
        description: 'مجلد/a.ts (lines 1-50)',
      },
      title: 'مجلد/a.ts (lines 1-50)',
    },
    {
      name: 'a title inconsistent with the requested range',
      args: { file_path: 'مجلد/a.ts', offset: 0, limit: 50 },
      title: 'مجلد/a.ts (lines 1-51)',
    },
  ])('keeps ReadFile $name auto-direction', ({ args, title }) => {
    const container = renderToolLine(
      makeTool({ toolName: 'ReadFile', title: `ReadFile: ${title}`, args }),
      {},
      {},
      'ar',
    );
    expect(
      container.querySelector('span[class*="lineArg"][dir="auto"]')
        ?.textContent,
    ).toBe(title);
  });

  it('keeps a fetch URL with a prose prompt auto-direction', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'WebFetch',
        args: { url: 'https://example.com/سجل', prompt: 'لخص الصفحة' },
      }),
      {},
      {},
      'ar',
    );
    const arg = container.querySelector('[class*="lineArg"]');
    expect(arg?.getAttribute('dir')).toBe('auto');
    expect(arg?.querySelector('bdi')).toBeNull();
  });

  it('isolates a path longer than the description cap', () => {
    const path = 'مجلد/' + 'nested/'.repeat(400) + 'file.ts';
    const container = renderToolLine(
      makeTool({ toolName: 'ReadFile', args: { file_path: path } }),
      {},
      {},
      'ar',
    );
    expect(
      container.querySelector('bdi[class*="lineArg"][dir="ltr"]')?.textContent,
    ).toBe(`${path.slice(0, 2000)}...`);
  });

  it('isolates an Arabic-first path fallback without treating prose as a path', () => {
    const container = renderToolLine(
      makeTool({ toolName: 'ReadFile', args: { file_path: 'مجلد/file.ts' } }),
      {},
      {},
      'ar',
    );
    const arg = container.querySelector('[class*="lineArg"]');
    expect(arg?.getAttribute('dir')).toBe('ltr');
    expect(arg?.tagName).toBe('BDI');
    expect(arg?.textContent).toBe('مجلد/file.ts');
    const prose = renderToolLine(
      makeTool({
        toolName: 'ReadFile',
        args: { file_path: 'مجلد/file.ts', description: 'قراءة الملف العربي' },
      }),
      {},
      {},
      'ar',
    );
    expect(prose.querySelector('[class*="lineArg"]')?.textContent).toBe(
      'قراءة الملف العربي',
    );
    expect(prose.querySelector('[class*="lineArg"] bdi')).toBeNull();
  });

  it('keeps long paths isolated in expanded document details', () => {
    const path = 'مجلد/' + 'nested/'.repeat(25) + 'file.ts';
    const container = renderToolGroup(
      [makeTool({ toolName: 'WriteFile', args: { file_path: path } })],
      {},
      undefined,
      'document',
      undefined,
      undefined,
      'ar',
    );
    expect(
      container.querySelector('[class*="expandedCardDetail"] bdi[dir="ltr"]')
        ?.textContent,
    ).toBe(path);
    expect(container.textContent).not.toContain('[object Object]');
  });
});

describe('tool result row direction', () => {
  it('renders quota notices and arbitrary summaries with auto direction', () => {
    const quota = renderToolLine(
      makeTool({
        toolName: 'CustomTool',
        status: 'failed',
        rawOutput: { type: 'subscription_quota', memberType: 'pro' },
      }),
      {},
      {},
      'ar',
    );
    const quotaRow = quota.querySelector('[class*="lineOutput"]');
    expect(quotaRow?.getAttribute('dir')).toBe('auto');
    expect(quotaRow?.textContent).toContain('لقد استنفدت رصيدك');

    const machine = renderToolLine(
      makeTool({
        toolName: 'CustomTool',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'health OK' } },
        ],
      }),
      {},
      {},
      'ar',
    );
    const machineRow = machine.querySelector('[class*="lineOutput"]');
    expect(machineRow?.textContent).toBe('health OK');
    expect(machineRow?.getAttribute('dir')).toBe('auto');
  });

  it.each(['CustomTool', 'mcp__server__lookup', 'TodoWrite'])(
    'resolves Arabic %s summaries in interactive and document mode',
    (toolName) => {
      for (const mode of ['interactive', 'document'] as const) {
        const tool = makeTool({
          toolName,
          status: 'completed',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'نتيجة عربية من الأداة' },
            },
          ],
        });
        const container =
          mode === 'interactive'
            ? renderToolLine(tool, {}, {}, 'ar')
            : renderToolGroup(
                [tool],
                {},
                undefined,
                'document',
                undefined,
                undefined,
                'ar',
              );
        const row = container.querySelector(
          '[class*="lineOutput"], pre[dir="auto"]',
        );
        expect(row?.textContent).toContain('نتيجة عربية');
        expect(row?.getAttribute('dir')).toBe('auto');
      }
    },
  );

  it('keeps the quota notice auto-direction in the todo fallback row', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'TodoWrite',
        status: 'failed',
        rawOutput: { type: 'subscription_quota', memberType: 'pro' },
      }),
      {},
      {},
      'ar',
    );
    const row = container.querySelector('[class*="lineOutput"]');
    expect(row?.getAttribute('dir')).toBe('auto');
    expect(row?.textContent).toContain('لقد استنفدت رصيدك');
  });
});

describe('expanded tool text direction', () => {
  it.each([
    { toolName: 'ask_user_question', text: 'Answers: {"mode":"safe"}' },
    { toolName: 'skill', text: 'نطاق المراجعة: src/components' },
  ])(
    'renders expanded $toolName output auto-direction',
    ({ toolName, text }) => {
      const container = renderToolLine(
        makeTool({
          toolName,
          content: [{ type: 'content', content: { type: 'text', text } }],
        }),
        { forceExpanded: true },
        {},
        'ar',
      );
      const output = container.querySelector('pre[class*="expandedOutput"]');
      expect(output?.textContent).toBe(text);
      expect(output?.getAttribute('dir')).toBe('auto');
    },
  );

  it('renders an over-limit Arabic document auto-direction, like its shorter self', () => {
    const line = 'هذا سطر من مستند عربي.';
    const read = (lines: number) =>
      renderToolLine(
        makeTool({
          toolName: 'ReadFile',
          args: { file_path: '/workspace/notes.md' },
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: Array.from({ length: lines }, () => line).join('\n'),
              },
            },
          ],
        }),
        { forceExpanded: true },
        {},
        'ar',
      );

    // Past the line budget the same bytes fall back to a plain <pre>, so the
    // two renders must not disagree on direction.
    const long = read(1001);
    const pre = long.querySelector('[class*="expandedOutput"]');
    expect(pre?.textContent).toContain(line);
    expect(pre?.getAttribute('dir')).toBe('auto');

    const short = read(999);
    expect(short.querySelector('[class*="expandedOutput"]')).toBeNull();
    expect(
      short.querySelector('[class*="expandedRead"] > [dir="auto"]'),
    ).not.toBeNull();
  });

  it('renders a plain-text tool payload auto-direction', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__echo',
        rawOutput: 'تم إنشاء الملف بنجاح.',
      }),
      { forceExpanded: true },
      {},
      'ar',
    );
    const payload = container.querySelector('[class*="payloadText"]');
    expect(payload?.textContent).toBe('تم إنشاء الملف بنجاح.');
    expect(payload?.getAttribute('dir')).toBe('auto');
  });
});

function renderToolLine(
  tool: ACPToolCall,
  props: Partial<Parameters<typeof ToolLine>[0]> = {},
  customization = {},
  language: 'en' | 'zh-CN' | 'ar' = 'en',
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <WebShellCustomizationProvider value={customization}>
          <ToolLine tool={tool} {...props} />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

describe('single-tool result header', () => {
  const grep: ACPToolCall = {
    callId: 'grep',
    toolName: 'grep',
    status: 'completed',
    rawOutput: 'Found 1 match',
  };
  it('shows matches only while collapsed', () => {
    const button = renderToolGroup([grep]).querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    expect(button.textContent).toContain('· 1 match');
    act(() => button.click());
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.textContent).not.toContain('· 1 match');
  });
  it('keeps the elided machine path isolated and the range unique', () => {
    const file_path = `src/${'module/'.repeat(13)}file.ts`;
    const button = renderToolGroup([
      {
        callId: 'read',
        toolName: 'read_file',
        status: 'completed',
        title: `ReadFile: src/.../${'module/'.repeat(9)}file.ts (lines 11-14)`,
        args: { file_path, offset: 10, limit: 4 },
        rawOutput: 'sample',
      },
    ]).querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    for (const expanded of ['false', 'true']) {
      if (expanded === 'true') act(() => button.click());
      expect(button.getAttribute('aria-expanded')).toBe(expanded);
      const path = button.querySelector('bdi[dir="ltr"]')?.textContent;
      expect(path).toContain('file.ts');
      expect(path).not.toBe(file_path);
      expect(button.textContent?.match(/L11–14/g)).toHaveLength(1);
      expect(button.textContent).not.toContain('(lines');
    }
  });
  it('omits result chips in documents and transcript builds', () => {
    expect(
      renderToolGroup([grep], {}, undefined, 'document').textContent,
    ).not.toContain('· 1 match');
    vi.stubEnv('MODE', 'transcript');
    try {
      expect(renderToolGroup([grep]).textContent).not.toContain('· 1 match');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

function renderToolGroup(
  tools: ACPToolCall[],
  customization = {},
  thoughts?: Array<{
    content: string;
    isStreaming?: boolean;
    beforeToolCallId?: string;
  }>,
  renderModeOrCompactSummary:
    | 'interactive'
    | 'readonly'
    | 'document'
    | boolean = 'interactive',
  onOpenSubagent?: (tool: ACPToolCall) => void,
  onOpenMonitor?: (tool: ACPToolCall) => Promise<boolean>,
  language: 'en' | 'zh-CN' | 'zh-TW' | 'ar' = 'en',
  generateContent?: SessionContentGenerator,
  mcpAppHostUrl?: string,
  documentExpanded = true,
): HTMLElement {
  const renderMode =
    typeof renderModeOrCompactSummary === 'string'
      ? renderModeOrCompactSummary
      : 'interactive';
  const compactSummary =
    typeof renderModeOrCompactSummary === 'boolean'
      ? renderModeOrCompactSummary
      : false;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    const toolGroup = (
      <ToolGroup
        tools={tools}
        thoughts={thoughts}
        compactSummary={compactSummary}
        generateContent={generateContent}
      />
    );
    const group = mcpAppHostUrl ? (
      <McpAppHostContext.Provider value={mcpAppHostUrl}>
        {toolGroup}
      </McpAppHostContext.Provider>
    ) : (
      toolGroup
    );
    root.render(
      <I18nProvider language={language}>
        <TranscriptRenderModeProvider value={renderMode}>
          <TranscriptDocumentExpandedProvider value={documentExpanded}>
            <WebShellCustomizationProvider value={customization}>
              {onOpenMonitor ? (
                <MonitorDetailsProvider onOpen={onOpenMonitor}>
                  {group}
                </MonitorDetailsProvider>
              ) : onOpenSubagent ? (
                <SubagentDetailsProvider onOpen={onOpenSubagent}>
                  {group}
                </SubagentDetailsProvider>
              ) : (
                group
              )}
            </WebShellCustomizationProvider>
          </TranscriptDocumentExpandedProvider>
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

const t = (key: string, values?: Record<string, string | number>): string => {
  if (key === 'toolGroup.running') {
    return Number(values?.count ?? 0) > 1
      ? `Running ${values?.count ?? 0} tools: ${values?.name ?? 'tool'}`
      : `Running ${values?.name ?? 'tool'}`;
  }
  if (key === 'toolGroup.summary') {
    return `Ran ${values?.count ?? 0} tool${values?.count === 1 ? '' : 's'}`;
  }
  if (key === 'toolGroup.summary.ranAgents') {
    return `Ran ${values?.count ?? 0} agent${values?.count === 1 ? '' : 's'}`;
  }
  if (key === 'toolGroup.summary.editedFiles') {
    return `Edited ${values?.count ?? 0} files`;
  }
  if (key === 'toolGroup.summary.ranCommands') {
    return `Ran ${values?.count ?? 0} commands`;
  }
  if (key === 'toolGroup.summary.readFiles') {
    return `Read ${values?.count ?? 0} files`;
  }
  if (key === 'toolGroup.summary.searched') {
    return `Searched ${values?.count ?? 0} times`;
  }
  if (key === 'toolGroup.summary.updatedTodos') {
    return `Updated todos ${values?.count ?? 0} times`;
  }
  if (key === 'toolGroup.summary.provideInformation') {
    return 'Provide information';
  }
  if (key === 'toolGroup.summary.askedQuestions') {
    return `Asked ${values?.count ?? 0} question${values?.count === 1 ? '' : 's'}`;
  }
  if (key === 'toolGroup.summary.otherTools') {
    return `Called ${values?.count ?? 0} other tools`;
  }
  return key;
};

const zhT = (key: string, values?: Record<string, string | number>): string => {
  if (key === 'toolName.readfile') return '读取文件';
  return t(key, values);
};

describe('tool group summary logic', () => {
  it.each([
    [notStartedResult, 'Command not executed'],
    [blockedResult, 'Output delivery blocked'],
    [previewOnlyResult, 'Command succeeded'],
  ])(
    'renders the shared result facts in tool summaries: %s',
    (result, expected) => {
      const container = renderToolLine(
        makeTool({ toolResult: result }),
        { onToolResultOpen: vi.fn() },
        {},
      );
      if (result === previewOnlyResult) {
        expect(container.textContent).not.toContain(expected);
        const header = container.querySelector(
          '[role="button"]',
        ) as HTMLElement;
        act(() => header.click());
      }
      expect(container.textContent).toContain(expected);
    },
  );
  it('rerenders a result-only revision change and opens its canonical Item', () => {
    const onOpen = vi.fn();
    const customization = {};
    const tool = makeTool({
      rawOutput: 'unchanged preview',
      toolResult: managedResult,
    });
    const container = renderToolLine(
      tool,
      { onToolResultOpen: onOpen },
      customization,
    );
    expect(container.textContent).not.toContain('Capture complete');
    const header = container.querySelector('[role="button"]') as HTMLElement;
    act(() => header.click());
    expect(container.textContent).toContain('Capture complete');
    const { root } = mounted.at(-1)!;
    act(() =>
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={customization}>
            <ToolLine
              tool={{
                ...tool,
                toolResult: {
                  ...managedResult,
                  projection_revision: 2,
                  capture_status: 'partial',
                  delivery_status: 'blocked',
                },
              }}
              onToolResultOpen={onOpen}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('Capture incomplete');
    expect(container.textContent).toContain('Output delivery blocked');
    const button = [...container.querySelectorAll('button')].find(
      (node) => node.textContent === 'View output',
    );
    act(() => button!.click());
    expect(onOpen).toHaveBeenCalledWith('item-1');
  });
  it('counts agents separately only for compact summaries', () => {
    const tools = [
      makeTool({ callId: 'agent-1', toolName: 'Agent' }),
      makeTool({ callId: 'agent-2', toolName: 'Agent' }),
      makeTool({ callId: 'read', toolName: 'Read' }),
    ];

    expect(formatToolGroupSummary(tools, t, undefined, true)).toBe(
      'Ran 2 agents · Ran 1 tool',
    );
    expect(formatToolGroupSummary(tools, t)).toBe(
      'Read 1 files Called 2 other tools',
    );
  });

  it('uses the active tool in running summaries', () => {
    const tools = [
      makeTool({ callId: 'done', status: 'completed' }),
      makeTool({
        callId: 'active',
        toolName: 'ReadFile',
        status: 'in_progress',
      }),
    ];

    expect(hasActiveAgents(tools)).toBe(true);
    expect(getActiveTool(tools).callId).toBe('active');
    expect(formatToolGroupSummary(tools, t)).toBe('Running ReadFile');
  });

  it('uses a static summary when only background agents remain active', () => {
    const tools = [
      makeTool({ callId: 'done', status: 'completed' }),
      makeTool({
        callId: 'background',
        toolName: 'agent',
        status: 'pending',
        args: { run_in_background: true },
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
    ];

    expect(formatToolGroupSummary(tools, t)).toBe('subagent.background');
  });

  it('keeps a foreground active tool ahead of a background agent', () => {
    const tools = [
      makeTool({
        callId: 'background',
        toolName: 'agent',
        status: 'pending',
        args: { run_in_background: true },
      }),
      makeTool({
        callId: 'foreground',
        toolName: 'ReadFile',
        status: 'in_progress',
      }),
    ];

    expect(formatToolGroupSummary(tools, t)).toBe('Running ReadFile');
  });

  it('describes every active foreground tool until all tools finish', () => {
    const tools = [
      makeTool({
        callId: 'read',
        toolName: 'ReadFile',
        status: 'in_progress',
        args: { file_path: 'package.json' },
      }),
      makeTool({
        callId: 'search',
        toolName: 'grep',
        status: 'pending',
        args: { pattern: 'ToolGroup' },
      }),
      makeTool({ callId: 'done', status: 'completed' }),
    ];

    const summary = formatToolGroupSummary(tools, t);
    expect(summary).toContain('ReadFile package.json');
    expect(summary).toContain('ToolGroup');
    expect(summary).toContain('Running 2 tools:');
  });

  it('keeps workspace-relative paths in multi-tool summaries', () => {
    const tools = [
      makeTool({
        callId: 'first',
        toolName: 'ReadFile',
        status: 'in_progress',
        args: { file_path: '/workspace/src/index.ts' },
      }),
      makeTool({
        callId: 'second',
        toolName: 'ReadFile',
        status: 'pending',
        args: { file_path: '/workspace/test/index.ts' },
      }),
    ];

    expect(formatToolGroupSummary(tools, t, '/workspace')).toBe(
      'Running 2 tools: ReadFile src/index.ts · ReadFile test/index.ts',
    );
  });

  it('excludes a running background agent from a multi-tool summary', () => {
    const tools = [
      makeTool({
        callId: 'agent',
        toolName: 'agent',
        status: 'in_progress',
        args: { run_in_background: true },
      }),
      makeTool({
        callId: 'read',
        toolName: 'ReadFile',
        status: 'in_progress',
        args: { file_path: 'package.json' },
      }),
      makeTool({
        callId: 'search',
        toolName: 'grep',
        status: 'pending',
        args: { pattern: 'ToolGroup' },
      }),
    ];

    const summary = formatToolGroupSummary(tools, t);
    expect(summary).toBe(
      "Running 2 tools: ReadFile package.json · Grep 'ToolGroup' in path './'",
    );
  });

  it('localizes active tool names in running summaries', () => {
    const tools = [
      makeTool({
        callId: 'active',
        toolName: 'ReadFile',
        status: 'in_progress',
      }),
    ];

    expect(formatToolGroupSummary(tools, zhT)).toBe('Running 读取文件');
  });

  it('asks for information while AskUserQuestion is running', () => {
    const tools = [
      makeTool({
        toolName: 'ask_user_question',
        status: 'in_progress',
        args: { questions: [{}, {}] },
      }),
    ];

    expect(formatToolGroupSummary(tools, t)).toBe('Provide information');
  });

  it('summarizes completed tool groups by common action type', () => {
    const tools = [
      makeTool({ callId: 'shell', status: 'completed' }),
      makeTool({ callId: 'read', toolName: 'ReadFile', status: 'completed' }),
      makeTool({ callId: 'edit', toolName: 'edit', status: 'completed' }),
      makeTool({ callId: 'grep', toolName: 'grep', status: 'completed' }),
      makeTool({
        callId: 'todo',
        toolName: 'todo_write',
        status: 'completed',
      }),
      makeTool({
        callId: 'ask',
        toolName: 'ask_user_question',
        status: 'completed',
        args: { questions: [{}, {}] },
      }),
    ];

    expect(hasActiveAgents(tools)).toBe(false);
    expect(getActiveTool(tools).callId).toBe('ask');
    expect(formatToolGroupSummary(tools, t)).toBe(
      'Edited 1 files Ran 1 commands Read 1 files Searched 1 times Updated todos 1 times Asked 2 questions',
    );
  });

  it('describes file tool counts as operation counts', () => {
    const tools = [
      makeTool({ toolName: 'edit' }),
      makeTool({ callId: 'edit-2', toolName: 'edit' }),
      makeTool({ callId: 'read', toolName: 'read_file' }),
      makeTool({ callId: 'search', toolName: 'grep' }),
      makeTool({ callId: 'web-search', toolName: 'web_search' }),
    ];

    expect(formatToolGroupSummary(tools, getTranslator('zh-CN'))).toBe(
      '已编辑文件 2 次 已读取文件 1 次 已搜索 2 次',
    );
  });

  it('formats a single shell summary as only the semantic description', () => {
    expect(
      formatSingleToolSummary(
        makeTool({
          toolName: 'run_shell_command',
          args: {
            command: 'dataworks-infra workspace list',
            description: '查询用户工作空间列表',
            timeout: 30000,
          },
        }),
        t,
      ),
    ).toBe('查询用户工作空间列表');
  });

  it('falls back to command text for shell summaries without descriptions', () => {
    expect(
      formatSingleToolSummary(
        makeTool({
          toolName: 'Shell',
          args: { command: 'npm run build', timeout: 30000 },
        }),
        t,
      ),
    ).toBe('Shell npm run build');
  });

  it('uses only skill names in single tool summaries', () => {
    expect(
      formatSingleToolSummary(
        makeTool({
          toolName: 'skill',
          title:
            'Skill: Use skill: "qc-helper" with args: "weather in Hangzhou next 5 days"',
          args: {
            skill: 'qc-helper',
            args: 'weather in Hangzhou next 5 days',
          },
        }),
        t,
      ),
    ).toBe('Skill qc-helper');
  });

  it('uses action summaries for single todo and ask-user tools', () => {
    expect(
      formatSingleToolSummary(makeTool({ toolName: 'todo_write' }), t),
    ).toBe('Updated todos 1 times');
    expect(
      formatSingleToolSummary(
        makeTool({
          toolName: 'ask_user_question',
          args: { questions: [{}, {}, {}] },
        }),
        t,
      ),
    ).toBe('Asked 3 questions');
    expect(
      formatSingleToolSummary(
        makeTool({
          toolName: 'ask_user_question',
          status: 'in_progress',
          args: { questions: [{}, {}, {}] },
        }),
        t,
      ),
    ).toBe('Provide information');
  });

  it('counts legacy or empty AskUserQuestion inputs as one question', () => {
    expect(
      formatSingleToolSummary(makeTool({ toolName: 'ask_user_question' }), t),
    ).toBe('Asked 1 question');
    expect(
      formatSingleToolSummary(
        makeTool({
          toolName: 'ask_user_question',
          args: { questions: [] },
        }),
        t,
      ),
    ).toBe('Asked 1 question');
  });

  it('truncates long single tool descriptions in the chat summary', () => {
    const summary = formatSingleToolSummary(
      makeTool({
        toolName: 'Shell',
        args: { command: 'x'.repeat(200) },
      }),
      t,
    );

    expect(summary.length).toBeLessThan(140);
    expect(summary).toContain('...');
  });

  it('lets custom tool header extras render single-tool chat summaries', () => {
    const container = renderToolGroup(
      [
        makeTool({
          toolName: 'run_shell_command',
          args: {
            command: 'dataworks-infra workspace list',
            description: '查询用户工作空间列表',
            timeout: 30000,
          },
        }),
      ],
      {
        renderToolHeaderExtra: (info) => (
          <span data-testid="custom-summary">
            {info.kind}:{info.description}
          </span>
        ),
      },
    );

    const summary = container.querySelector('button');
    expect(summary?.textContent).not.toContain('Shell');
    expect(summary?.textContent).toContain('shell:查询用户工作空间列表');
    expect(summary?.textContent).not.toContain('timeout: 30000ms');
  });

  it('opens a completed MCP App result in the session transcript', () => {
    const container = renderToolGroup(
      [
        makeTool({
          toolName: 'mcp__demo__show_dashboard',
          rawOutput: {
            type: 'mcp_app',
            serverName: 'demo',
            resourceUri: 'ui://demo/dashboard',
            html: '<main>Dashboard</main>',
            toolResult: { content: [] },
            toolArguments: {},
            fallbackText: 'Dashboard ready',
          },
        }),
      ],
      {},
      undefined,
      false,
      undefined,
      undefined,
      'en',
      undefined,
      'http://localhost:5173',
    );

    expect(
      container.querySelector('button')?.getAttribute('aria-expanded'),
    ).toBe('true');

    const content = container.querySelector(
      '[class*="chatSummaryContentClip"]',
    );
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    iframe!.dataset['testState'] = 'preserved';
    act(() => container.querySelector('button')?.click());
    expect(content).toBe(
      container.querySelector('[class*="chatSummaryContentClip"]'),
    );
    expect((content as HTMLElement | null)?.style.display).toBe('none');
    act(() => container.querySelector('button')?.click());
    expect(container.querySelector('iframe')).toBe(iframe);
    expect(iframe?.dataset['testState']).toBe('preserved');
    expect((content as HTMLElement | null)?.style.display).toBe('');
  });

  it('shows a Generated UI card a later version replaced as a static entry', () => {
    const cardId = `gc_${'a'.repeat(22)}`;
    const display = (id: string) => ({
      type: 'mcp_app',
      requiredFeature: 'generated-ui',
      serverName: 'generated-ui',
      resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
      html: '<main>App</main>',
      toolResult: {
        structuredContent: { title: 'Plans', summary: 'Three plans.' },
        _meta: { 'qwen/generated-ui': { cardId: id } },
      },
      toolArguments: {},
      fallbackText: 'Plans',
    });
    const locate = vi.fn();
    const revisions: GeneratedUiRevisions = {
      replacedBy: new Map([[cardId, { messageId: 'm-2', callId: 'call-2' }]]),
      locate,
    };
    const t = getTranslator('en');
    const render = (tool: ACPToolCall) => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <I18nProvider language="en">
            <McpAppHostContext.Provider value="http://localhost:5173">
              <GeneratedUiRevisionsContext.Provider value={revisions}>
                <ToolLine tool={tool} />
              </GeneratedUiRevisionsContext.Provider>
            </McpAppHostContext.Provider>
          </I18nProvider>,
        );
      });
      mounted.push({ root, container });
      return container;
    };

    const replaced = render(
      makeTool({
        toolName: 'mcp__generated-ui__generated_ui_show',
        rawOutput: display(cardId),
      }),
    );
    const entry = replaced.querySelector('[data-generated-ui-replaced-by]');
    expect(entry?.getAttribute('data-generated-ui-replaced-by')).toBe('call-2');
    expect(entry?.textContent).toContain('Plans');
    expect(entry?.textContent).toContain(t('mcpApp.generatedUi.replaced'));
    expect(replaced.querySelector('iframe')).toBeNull();
    expect(replaced.querySelector('[data-testid="mcp-app"]')).toBeNull();
    const button = [...entry!.querySelectorAll('button')].find(
      (candidate) =>
        candidate.textContent === t('mcpApp.generatedUi.goToNewer'),
    );
    act(() => button?.click());
    expect(locate).toHaveBeenCalledWith({ messageId: 'm-2', callId: 'call-2' });

    // Neither another card nor an App outside the bundled server is replaced.
    const other = render(
      makeTool({
        callId: 'call-3',
        toolName: 'mcp__generated-ui__generated_ui_show',
        rawOutput: display(`gc_${'b'.repeat(22)}`),
      }),
    );
    expect(other.querySelector('[data-generated-ui-replaced-by]')).toBeNull();
    const { requiredFeature: _bundled, ...manual } = display(cardId);
    const unbundled = render(
      makeTool({
        callId: 'call-4',
        toolName: 'mcp__generated-ui__generated_ui_show',
        rawOutput: manual,
      }),
    );
    expect(
      unbundled.querySelector('[data-generated-ui-replaced-by]'),
    ).toBeNull();
  });

  it.each([
    { scenario: 'compacted', fallbackText: 'Dashboard ready' },
    {
      scenario: 'failed to load',
      fallbackText:
        "Warning: MCP App 'ui://demo/dashboard' from 'demo' could not be displayed: resource read timed out (limit: 10000 ms)\n\nDashboard ready",
    },
  ])(
    'renders a $scenario MCP App fallback without an iframe',
    ({ fallbackText }) => {
      const container = renderToolGroup(
        [
          makeTool({
            toolName: 'mcp__demo__show_dashboard',
            content: [
              {
                type: 'content',
                content: { type: 'text', text: 'Dashboard ready' },
              },
            ],
            rawOutput: {
              type: 'mcp_app',
              serverName: 'demo',
              resourceUri: 'ui://demo/dashboard',
              html: '',
              toolResult: {},
              toolArguments: {},
              fallbackText,
            },
          }),
        ],
        {},
        undefined,
        false,
        undefined,
        undefined,
        'en',
        undefined,
        'http://localhost:5173',
      );

      expect(container.textContent).toContain(fallbackText);
      expect(container.querySelector('iframe')).toBeNull();
      expect(container.querySelector('[data-testid="mcp-app"]')).toBeNull();
    },
  );

  it('uses action descriptions for shell rows inside grouped summaries', () => {
    const container = renderToolGroup([
      makeTool({
        callId: 'shell',
        toolName: 'run_shell_command',
        title:
          'Shell: dataworks-infra workspace list [timeout: 30000ms] (查询用户工作空间列表)',
        args: {
          command: 'dataworks-infra workspace list',
          description: '查询用户工作空间列表',
          timeout: 30000,
        },
      }),
      makeTool({
        callId: 'read',
        toolName: 'read_file',
        args: { file_path: 'README.md' },
      }),
    ]);
    act(() => container.querySelector('button')?.click());

    expect(container.textContent).toContain('Shell');
    expect(container.textContent).toContain('查询用户工作空间列表');
    expect(container.textContent).not.toContain(
      'dataworks-infra workspace list',
    );
    expect(container.textContent).not.toContain('timeout: 30000ms');
  });
});

describe('tool output session links', () => {
  it('localizes plan execution and opens the full child session', () => {
    const id = 'f0f41d4d-1c18-452b-9240-1e4f45a4e888';
    const text = `Implementation started in [sub-session f0f41d4d](qwen-session://${id}). This session remains in plan mode.`;
    const tool = makeTool({
      toolName: 'exit_plan_mode',
      content: [{ type: 'content', content: { type: 'text', text } }],
    });
    const card = renderToolLine(tool, { forceExpanded: true }, {}, 'zh-CN');
    expect(card.textContent).toContain(
      '已在子会话 f0f41d4d 中开始执行。当前会话仍处于计划模式。',
    );
    const open = vi.fn();
    window.addEventListener('qwen:open-session', open, { once: true });
    card.querySelector<HTMLAnchorElement>('a[role="button"]')!.click();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ detail: id }));
  });

  it('keeps the launch diagnostic and leaves unrelated output alone', () => {
    const rawOutput =
      'Could not confirm the sub-session launch: timeout Remaining in plan mode. Check for a running sub-session before requesting approval again.';
    const render = (toolName: string) => {
      const tool = makeTool({ toolName, rawOutput });
      return renderToolLine(tool, { forceExpanded: true }, {}, 'zh-CN')
        .textContent;
    };
    expect(render('exit_plan_mode')).toContain('是否启动（timeout）。当前会话');
    expect(render('custom_tool')).toContain(rawOutput);
  });

  function renderSessionLinkTool(
    readonly: boolean,
    target = 'child-session',
  ): HTMLElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const toolLine = (
      <ToolLine
        tool={makeTool({
          toolName: 'custom_tool',
          rawOutput: `[child](qwen-session://${target})`,
        })}
        forceExpanded
      />
    );
    act(() => {
      root.render(
        <I18nProvider language="en">
          {readonly ? (
            <TranscriptRenderModeProvider value="readonly">
              {toolLine}
            </TranscriptRenderModeProvider>
          ) : (
            toolLine
          )}
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });
    return container;
  }

  it.each([
    { target: 'child-session', detail: 'child-session' },
    {
      target: 'child-session?workspace=C%3A%5Crepos%5Cproject+%28copy%29',
      detail: {
        sessionId: 'child-session',
        workspaceCwd: 'C:\\repos\\project (copy)',
        source: 'session-link',
      },
    },
  ])('opens the tool result link to $target', ({ target, detail }) => {
    const seen: unknown[] = [];
    const handler = (event: Event) => seen.push((event as CustomEvent).detail);
    window.addEventListener('qwen:open-session', handler);
    const container = renderSessionLinkTool(false, target);
    const link = container.querySelector('a[role="button"]');
    expect(link?.textContent).toBe('child');
    act(() => {
      link?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    window.removeEventListener('qwen:open-session', handler);
    expect(seen).toEqual([detail]);
  });

  it('renders tool session links as inert text in readonly mode', () => {
    const handler = vi.fn();
    window.addEventListener('qwen:open-session', handler);
    const container = renderSessionLinkTool(true);
    expect(container.querySelector('a[role="button"]')).toBeNull();
    expect(container.textContent).toContain('child');
    expect(handler).not.toHaveBeenCalled();
    window.removeEventListener('qwen:open-session', handler);
  });

  it("hands a linked daemon's session link to the surrounding opener", () => {
    const href =
      'qwen-remote-session://devbox/child-1?workspace=ws-b&generation=gen-b';
    const openLink = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionLinkOpenerContext.Provider value={openLink}>
            <ToolLine
              tool={makeTool({
                toolName: 'custom_tool',
                rawOutput: `Sub-session [child-1](${href}) on daemon "devbox" created and the prompt was dispatched.`,
              })}
              forceExpanded
            />
          </SessionLinkOpenerContext.Provider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });
    act(() => {
      container
        .querySelector('a[role="button"]')
        ?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
    });
    expect(openLink).toHaveBeenCalledWith(href);
  });
});

describe('workflow tool classification', () => {
  it('does not mistake workflow live output for a subagent panel', () => {
    expect(
      isSubAgentToolCall(
        makeTool({
          toolName: 'workflow',
          status: 'in_progress',
          subContent: '{"runId":"wf_expected"}',
        }),
      ),
    ).toBe(false);
  });
});

describe('tool kind logic', () => {
  it('classifies common tool names for summary icons', () => {
    expect(getToolHeaderKind(makeTool({ toolName: 'Shell' }))).toBe('shell');
    expect(getToolHeaderKind(makeTool({ toolName: 'web_fetch' }))).toBe(
      'fetch',
    );
    expect(getToolHeaderKind(makeTool({ toolName: 'ReadFile' }))).toBe('read');
    expect(getToolHeaderKind(makeTool({ toolName: 'edit' }))).toBe('edit');
    expect(getToolHeaderKind(makeTool({ toolName: 'write_file' }))).toBe(
      'write',
    );
    expect(getToolHeaderKind(makeTool({ toolName: 'todo_write' }))).toBe(
      'todo',
    );
    expect(getToolHeaderKind(makeTool({ toolName: 'ask_user_question' }))).toBe(
      'ask',
    );
  });

  it('recognizes web fetch aliases', () => {
    expect(isWebFetchToolName('web_fetch')).toBe(true);
    expect(isWebFetchToolName('WebFetch')).toBe(true);
    expect(isWebFetchToolName('fetch')).toBe(true);
    expect(isWebFetchToolName('ReadFile')).toBe(false);
  });

  it('auto-expands verbose tools only while active or failed', () => {
    expect(
      shouldAutoExpand(makeTool({ toolName: 'Shell', status: 'in_progress' })),
    ).toBe(true);
    expect(
      shouldAutoExpand(makeTool({ toolName: 'edit', status: 'failed' })),
    ).toBe(true);
    expect(
      shouldAutoExpand(makeTool({ toolName: 'Shell', status: 'completed' })),
    ).toBe(false);
    expect(
      shouldAutoExpand(makeTool({ toolName: 'glob', status: 'in_progress' })),
    ).toBe(false);
  });
});

describe('tool row rendering', () => {
  it.each(['Shell', 'ReadFile'])(
    'preserves literal successful %s output under Chinese',
    (toolName) => {
      const literal =
        "You've used up your weekly credits. Please try again after the reset.";
      const container = renderToolLine(
        makeTool({
          toolName,
          status: 'completed',
          args:
            toolName === 'Shell'
              ? { command: 'cat literal.txt' }
              : { path: '/tmp/literal.txt' },
          rawOutput: literal,
        }),
        { forceExpanded: toolName === 'ReadFile' },
        {},
        'zh-CN',
      );
      expect(container.textContent).toContain(literal);
      expect(container.textContent).not.toContain('周额度已用完');
    },
  );

  it('shows the Advisor verdict and expands the full review', () => {
    const container = renderToolGroup([
      makeTool({
        toolName: 'advisor',
        status: 'completed',
        rawOutput: {
          type: 'advisor_review',
          verdict: 'Sound approach.',
          risks: 'Retry handling is unclear.',
          missingEvidence: 'No integration result.',
          recommendation: 'Run the integration test.',
        },
      }),
    ]);

    act(() => {
      (container.querySelector('button') as HTMLElement).click();
    });

    expect(container.textContent).toContain('Sound approach.');
    expect(container.textContent).toContain('Retry handling is unclear.');
    expect(container.textContent).toContain('Run the integration test.');
  });

  it('expands a workflow tool into its live execution graph', () => {
    const tool = makeTool({
      toolName: 'workflow',
      status: 'in_progress',
      subContent: '```json\n{"runId":"wf_channel","status":"running"}\n```',
    });
    const task: DaemonSessionWorkflowTaskStatus = {
      kind: 'workflow',
      id: 'wf_channel',
      label: 'Channel analysis',
      description: 'Analyze channel packages',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 200,
      isBackgrounded: false,
      currentPhase: 'Inspect',
      phaseVisits: [
        {
          id: 'phase-inspect',
          index: 0,
          title: 'Inspect',
          startedAt: 1_010,
        },
      ],
      dispatches: [
        {
          id: 'dispatch-architecture',
          phaseVisitId: 'phase-inspect',
          label: 'Architecture Agent',
          prompt: 'Inspect the channel architecture',
          status: 'running',
          dependsOn: [],
          queuedAt: 1_020,
          startedAt: 1_030,
        },
      ],
      agentsDispatched: 1,
      agentsCompleted: 0,
      tokensSpent: 120,
      tokenBudgetTotal: null,
      recentLogs: [],
      pendingApprovalCount: 0,
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WorkflowDetailsProvider tasks={[task]}>
            <ToolGroup tools={[tool]} />
          </WorkflowDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const summary = container.querySelector('button') as HTMLButtonElement;
    const content = container.querySelector(
      '[class*="chatSummaryContentClip"]',
    ) as HTMLElement;
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(content.className).toContain('chatSummaryContentCollapsed');
    expect(content.getAttribute('aria-hidden')).toBe('true');
    expect(content.hasAttribute('inert')).toBe(true);
    expect(container.querySelector('[data-workflow-summary]')).toBeNull();

    act(() => summary.click());

    expect(summary.getAttribute('aria-expanded')).toBe('true');
    expect(content.className).not.toContain('chatSummaryContentCollapsed');
    expect(content.getAttribute('aria-hidden')).toBe('false');
    expect(content.hasAttribute('inert')).toBe(false);
    expect(container.querySelector('[data-workflow-summary]')).not.toBeNull();
    expect(container.textContent).toContain('Architecture Agent');
  });

  describe('reveal requests from the composer task chips', () => {
    const workflowTask = (
      toolUseId: string,
    ): DaemonSessionWorkflowTaskStatus => ({
      kind: 'workflow',
      id: 'wf_reveal',
      label: 'Reveal run',
      description: 'Reveal run',
      status: 'running',
      startTime: 1_000,
      runtimeMs: 200,
      isBackgrounded: true,
      toolUseId,
      currentPhase: 'Inspect',
      phaseVisits: [],
      dispatches: [
        {
          id: 'dispatch-reveal',
          phaseVisitId: 'phase-inspect',
          label: 'Reveal Agent',
          prompt: 'Inspect',
          status: 'running',
          dependsOn: [],
          queuedAt: 1_020,
          startedAt: 1_030,
        },
      ],
      agentsDispatched: 1,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      recentLogs: [],
      pendingApprovalCount: 0,
    });

    function renderGroup(tools: ACPToolCall[], toolUseId: string) {
      const store = createToolRevealStore();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      const render = (nextTools = tools, pendingApproval?: PermissionRequest) =>
        act(() => {
          root.render(
            <I18nProvider language="en">
              <ToolRevealProvider store={store}>
                <WorkflowDetailsProvider tasks={[workflowTask(toolUseId)]}>
                  <ToolGroup
                    tools={nextTools}
                    pendingApproval={pendingApproval}
                  />
                </WorkflowDetailsProvider>
              </ToolRevealProvider>
            </I18nProvider>,
          );
        });
      render();
      mounted.push({ root, container });
      return { container, store, render };
    }

    it('unfolds a collapsed workflow group when its call is requested', () => {
      // Background launch: the tool call itself finished, the run goes on.
      const tool = makeTool({
        callId: 'wf-call',
        toolName: 'workflow',
        status: 'completed',
      });
      const { container, store } = renderGroup([tool], 'wf-call');
      const summary = container.querySelector('button') as HTMLButtonElement;
      expect(summary.getAttribute('aria-expanded')).toBe('false');

      act(() => store.request('other-call'));
      expect(summary.getAttribute('aria-expanded')).toBe('false');

      act(() => store.request('wf-call'));
      expect(summary.getAttribute('aria-expanded')).toBe('true');
      expect(container.textContent).toContain('Reveal Agent');
    });

    it('opens a request that arrived before the group mounted', () => {
      const store = createToolRevealStore();
      store.request('wf-call');
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ToolRevealProvider store={store}>
              <WorkflowDetailsProvider tasks={[workflowTask('wf-call')]}>
                <ToolGroup
                  tools={[
                    makeTool({
                      callId: 'wf-call',
                      toolName: 'workflow',
                      status: 'completed',
                    }),
                  ]}
                />
              </WorkflowDetailsProvider>
            </ToolRevealProvider>
          </I18nProvider>,
        );
      });
      mounted.push({ root, container });

      expect(
        container.querySelector('button')?.getAttribute('aria-expanded'),
      ).toBe('true');
      expect(container.textContent).toContain('Reveal Agent');
    });

    it('opens the requested row inside a multi-tool group', () => {
      const { container, store } = renderGroup(
        [
          makeTool({ callId: 'shell-call', toolName: 'Shell' }),
          makeTool({
            callId: 'wf-call',
            toolName: 'workflow',
            status: 'completed',
          }),
        ],
        'wf-call',
      );
      expect(container.textContent).not.toContain('Reveal Agent');

      act(() => store.request('wf-call'));

      expect(
        container.querySelector('button')?.getAttribute('aria-expanded'),
      ).toBe('true');
      expect(container.textContent).toContain('Reveal Agent');
    });

    it('keeps the revealed workflow open when its group gains tools', () => {
      vi.useFakeTimers();
      const workflow = makeTool({
        callId: 'wf-call',
        toolName: 'workflow',
        status: 'completed',
      });
      const { container, store, render } = renderGroup([workflow], 'wf-call');
      try {
        act(() => store.request('wf-call'));
        expect(container.textContent).toContain('Reveal Agent');
        act(() => vi.advanceTimersByTime(1_500));

        render([
          workflow,
          makeTool({ callId: 'shell-call', toolName: 'Shell' }),
        ]);

        expect(
          container.querySelector('[data-workflow-summary]'),
        ).not.toBeNull();
        expect(container.textContent).toContain('Reveal Agent');
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      [500, true],
      [1_500, false],
    ])(
      'only replays an approval remount within the reveal grace (%i ms)',
      (delay, reopened) => {
        vi.useFakeTimers();
        try {
          const tools = [
            makeTool({ callId: 'shell-call', toolName: 'Shell' }),
            makeTool({ callId: 'wf-call', toolName: 'workflow' }),
          ];
          const { container, store, render } = renderGroup(tools, 'wf-call');
          act(() => store.request('wf-call'));
          const row = container.querySelector<HTMLElement>(
            '[data-transcript-tool-call-id="wf-call"] [role="button"]',
          )!;
          act(() => row.click());
          expect(container.querySelector('[data-workflow-summary]')).toBeNull();

          act(() => vi.advanceTimersByTime(delay));
          render(tools, {
            id: 'shell-approval',
            toolCallId: 'shell-call',
            content: [],
            options: [],
          });

          expect(
            container.querySelector('[data-workflow-summary]') !== null,
          ).toBe(reopened);
          if (!reopened) {
            act(() => store.request('wf-call'));
            expect(
              container.querySelector('[data-workflow-summary]'),
            ).not.toBeNull();
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it('keeps a manually collapsed workflow closed until it is requested again', () => {
      const tools = [
        makeTool({ callId: 'shell-call', toolName: 'Shell' }),
        makeTool({ callId: 'wf-call', toolName: 'workflow' }),
      ];
      const { container, store, render } = renderGroup(tools, 'wf-call');
      act(() => store.request('wf-call'));
      const row = container.querySelector<HTMLElement>(
        '[data-transcript-tool-call-id="wf-call"] [role="button"]',
      )!;
      act(() => row.click());
      expect(container.querySelector('[data-workflow-summary]')).toBeNull();

      render([
        ...tools,
        makeTool({ callId: 'next-shell-call', toolName: 'Shell' }),
      ]);
      expect(container.querySelector('[data-workflow-summary]')).toBeNull();

      act(() => store.request('wf-call'));
      expect(container.querySelector('[data-workflow-summary]')).not.toBeNull();
    });
  });

  it.each([
    ['custom_tool', 'First line.\n' + 'Bounded exported answer. '.repeat(8)],
    [
      'tool_call',
      JSON.stringify({
        schemaVersion: 1,
        documentId: `g1_${'a'.repeat(64)}`,
        title: 'Capacity estimate',
        summary:
          'Four workers at 25 requests/s give 100 requests/s. Adjust inputs locally.',
      }),
    ],
  ])(
    'keeps the full safe %s text preview visible in document mode',
    (toolName, text) => {
      const container = renderToolGroup(
        [makeTool({ toolName, status: 'completed', rawOutput: text })],
        {},
        undefined,
        'document',
      );
      // Valid JSON is pretty-printed for display; other text is shown exactly
      // as recorded, including its trailing whitespace.
      const expected =
        toolName === 'tool_call'
          ? JSON.stringify(JSON.parse(text) as unknown, null, 2)
          : text;
      expect(container.textContent).toContain(expected);
      expect(container.querySelector('iframe')).toBeNull();
    },
  );

  it('keeps grouped tools and thoughts fully expanded in document mode', () => {
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'shell-1',
          rawOutput: 'first document output',
        }),
        makeTool({
          callId: 'shell-2',
          rawOutput: 'second document output',
        }),
      ],
      {},
      [{ content: 'document thought' }],
      'document',
    );

    expect(container.textContent).toContain('first document output');
    expect(container.textContent).toContain('second document output');
    expect(container.textContent).toContain('document thought');
    expect(container.querySelector('[aria-expanded="false"]')).toBeNull();
    expect(
      (
        container.querySelector(
          '[class*="chatSummaryContentClip"]',
        ) as HTMLElement | null
      )?.style.display,
    ).not.toBe('none');
    expect(container.querySelector('button:not([disabled])')).toBeNull();
  });

  it('honors the document-wide collapsed state for tools and thoughts', () => {
    const container = renderToolGroup(
      [makeTool({ rawOutput: 'document tool output' })],
      {},
      [{ content: 'document thought' }],
      'document',
      undefined,
      undefined,
      'en',
      undefined,
      undefined,
      false,
    );

    expect(container.textContent).not.toContain('document tool output');
    expect(container.textContent).not.toContain('document thought');
    expect(container.querySelector('button:not([disabled])')).toBeNull();
  });

  it('renders the aggregate summary for a multi-tool group', () => {
    const container = renderToolGroup([
      makeTool({
        callId: 'read',
        toolName: 'ReadFile',
        status: 'in_progress',
        args: { file_path: 'package.json' },
      }),
      makeTool({
        callId: 'search',
        toolName: 'grep',
        status: 'pending',
        args: { pattern: 'ToolGroup' },
      }),
    ]);

    expect(container.querySelector('button')?.textContent).toContain(
      'package.json',
    );
    expect(container.querySelector('button')?.textContent).toContain(
      'ToolGroup',
    );
  });

  it('does not show elapsed time in a non-shell running summary', () => {
    const container = renderToolGroup([
      makeTool({
        toolName: 'ReadFile',
        args: { file_path: 'package.json' },
        status: 'in_progress',
        startTime: 1_000,
      }),
      makeTool({ callId: 'done', status: 'completed' }),
    ]);

    expect(container.querySelector('button')?.textContent).not.toMatch(
      /\d+[sm]/,
    );
  });

  it('keeps elapsed time updating in a running tool row', () => {
    vi.useFakeTimers();
    vi.setSystemTime(6_000);

    try {
      const container = renderToolLine(
        makeTool({
          toolName: 'ReadFile',
          status: 'in_progress',
          startTime: 1_000,
        }),
      );
      expect(container.textContent).toContain('5s');

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(container.textContent).toContain('6s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows live elapsed time after expanding a single-tool group', () => {
    vi.useFakeTimers();
    vi.setSystemTime(6_000);

    try {
      const container = renderToolGroup(
        [
          makeTool({
            toolName: 'ReadFile',
            status: 'in_progress',
            startTime: 1_000,
          }),
        ],
        {
          renderToolHeaderExtra: (info) =>
            info.elapsed ? <span>custom {info.elapsed}</span> : null,
        },
      );
      const summary = container.querySelector('button');
      expect(summary?.textContent).not.toContain('5s');

      act(() => summary?.click());
      const content = container.querySelector(
        '[class*="chatSummaryContentClip"]',
      );
      expect(content?.textContent).toContain('custom 5s');

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(content?.textContent).toContain('custom 6s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not show elapsed time after a tool completes', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'ReadFile',
        status: 'completed',
        startTime: 1_000,
        endTime: 6_000,
      }),
    );

    expect(container.textContent).not.toContain('5s');
  });

  it('keeps completed elapsed data available to custom header renderers', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'ReadFile',
        status: 'completed',
        startTime: 1_000,
        endTime: 6_000,
      }),
      {},
      { renderToolHeaderExtra: (info) => <span>{info.elapsed}</span> },
    );

    expect(container.textContent).toContain('5s');
  });

  it.each([
    ['completed', undefined],
    ['failed', 'Agent process failed'],
  ] as const)('shows meta for a %s agent', (status, reason) => {
    const container = renderToolLine(
      makeTool({
        toolName: 'Task',
        status,
        startTime: 1_000,
        endTime: 6_000,
        rawOutput: {
          type: 'task_execution',
          executionSummary: { outputTokens: 1_200 },
          reason,
        },
      }),
    );

    expect(container.textContent).toContain('5s');
    expect(container.textContent).toContain('1.2k tokens');
    if (reason) expect(container.textContent).toContain(reason);
  });

  it('shows a tool-kind icon on every expanded group row', () => {
    const container = renderToolGroup([
      makeTool({ callId: 'read', toolName: 'ReadFile' }),
      makeTool({ callId: 'edit', toolName: 'edit' }),
    ]);
    const summary = container.querySelector('button');
    act(() => summary?.click());

    const rows = container.querySelectorAll(
      '[class*="chatSummaryGroup"] [class*="lineMain"]',
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(
        row.querySelector('svg[class*="chatSummaryToolIcon"]'),
      ).not.toBeNull();
    }
  });

  it('keeps a running shell collapsed and lets the user toggle it', () => {
    const container = renderToolGroup([
      makeTool({
        toolName: 'Shell',
        status: 'in_progress',
        rawOutput: '{}',
      }),
      makeTool({ callId: 'read', toolName: 'ReadFile' }),
    ]);
    act(() => container.querySelector('button')?.click());

    const shell = container.querySelector(
      '[class*="lineExpandable"]',
    ) as HTMLElement;
    expect(shell.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[class*="expandedCard"]')).toBeNull();

    act(() => shell.click());
    expect(shell.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[class*="expandedCard"]')).not.toBeNull();

    act(() => shell.click());
    expect(shell.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[class*="expandedCard"]')).toBeNull();
  });

  it('keeps an empty shell expandable after it completes', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (tool: ACPToolCall) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ToolLine tool={tool} summaryOnly />
          </I18nProvider>,
        );
      });
    };
    mounted.push({ root, container });

    render(makeTool({ status: 'in_progress' }));
    const shell = container.querySelector(
      '[class*="lineExpandable"]',
    ) as HTMLElement;
    act(() => shell.click());

    render(makeTool({ status: 'completed' }));
    expect(shell.getAttribute('aria-expanded')).toBe('true');
    act(() => shell.click());
    expect(shell.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[class*="expandedCard"]')).toBeNull();
    act(() => shell.click());
    expect(shell.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[class*="expandedCard"]')).not.toBeNull();
  });

  it('resets a manually expanded row when its tool identity changes', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (callId: string) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ToolLine tool={makeTool({ callId })} summaryOnly />
          </I18nProvider>,
        );
      });
    };
    mounted.push({ root, container });

    render('first-call');
    act(() => container.querySelector<HTMLElement>('[role="button"]')!.click());
    expect(container.querySelector('[class*="expandedCard"]')).not.toBeNull();

    render('next-call');
    expect(container.querySelector('[class*="expandedCard"]')).toBeNull();
    expect(
      container.querySelector('[role="button"]')?.getAttribute('aria-expanded'),
    ).toBe('false');
  });

  it.each(['glob', 'todo_write'])(
    'lets a contentless %s tool expand and collapse',
    (toolName) => {
      const container = renderToolLine(makeTool({ toolName }), {
        summaryOnly: true,
      });
      const row = container.querySelector(
        '[class*="lineExpandable"]',
      ) as HTMLElement;

      expect(row.getAttribute('aria-expanded')).toBe('false');
      act(() => row.click());
      expect(row.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('[class*="expandedCard"]')).not.toBeNull();
      act(() => row.click());
      expect(row.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('[class*="expandedCard"]')).toBeNull();
    },
  );

  it('keeps the failed label out of the collapsed chat summary', () => {
    const container = renderToolGroup([
      makeTool({ toolName: 'Shell', status: 'failed' }),
    ]);

    const summary = container.querySelector('button');
    expect(summary?.textContent).toContain('Shell');
    expect(summary?.textContent).not.toContain('Failed');
    expect(summary?.querySelector('[class*="iconError"]')).toBeNull();
  });

  it('shows the error icon in a failed tool line header', () => {
    const container = renderToolLine(
      makeTool({ toolName: 'Shell', status: 'failed' }),
    );

    const errorIcon = container.querySelector('[class*="iconError"]');
    expect(errorIcon).not.toBeNull();
    expect(errorIcon?.getAttribute('role')).toBe('img');
    expect(errorIcon?.getAttribute('aria-label')).toBe('Failed');
    expect(errorIcon?.querySelector('svg')).not.toBeNull();
    expect(
      container.querySelector('[class*="lineMain"]')?.textContent,
    ).not.toContain('Failed');
  });

  it('shows an error icon instead of the failed label on expanded tool rows', () => {
    const container = renderToolGroup([
      makeTool({
        toolName: 'Shell',
        status: 'failed',
        content: [{ type: 'content', content: { text: 'boom' } }],
      }),
      makeTool({ callId: 'call-2', toolName: 'Grep', status: 'completed' }),
    ]);

    const summary = container.querySelector('button') as HTMLButtonElement;
    act(() => summary.click());

    const errorIcon = container.querySelector('[class*="iconError"]');
    expect(errorIcon).not.toBeNull();
    expect(errorIcon?.querySelector('svg')).not.toBeNull();
    expect(errorIcon?.textContent).not.toContain('Failed');
  });

  it('shows a failure label in the expanded shell card', () => {
    const container = renderToolGroup([
      makeTool({
        toolName: 'Shell',
        status: 'failed',
        content: [{ type: 'content', content: { text: 'boom' } }],
      }),
    ]);

    const summary = container.querySelector('button') as HTMLButtonElement;
    act(() => summary.click());

    const titleRow = container.querySelector('[class*="shellHeading"]');
    expect(titleRow).not.toBeNull();
    expect(titleRow?.textContent).toContain('Failed');
    expect(titleRow?.querySelector('.lucide-circle-x')).not.toBeNull();
  });

  it('shows completion without claiming success for unstructured shell output', () => {
    const container = renderToolGroup([
      makeTool({
        toolName: 'Shell',
        status: 'completed',
        content: [{ type: 'content', content: { text: 'ok' } }],
      }),
    ]);

    const summary = container.querySelector('button') as HTMLButtonElement;
    act(() => summary.click());

    const titleRow = container.querySelector('[class*="shellHeading"]');
    expect(titleRow).not.toBeNull();
    expect(titleRow?.textContent).toContain('Completed');
    expect(titleRow?.textContent).not.toContain('Succeeded');
  });

  it('shows an error icon in the expanded failed todo card title', () => {
    const container = renderToolGroup([
      makeTool({
        toolName: 'todo_write',
        status: 'failed',
        args: {
          todos: [{ id: '1', content: 'Check UI', status: 'in_progress' }],
        },
      }),
    ]);
    act(() => container.querySelector('button')?.click());

    const titleRow = container.querySelector('[class*="expandedCardTitleRow"]');
    expect(titleRow).not.toBeNull();
    expect(titleRow?.querySelector('[class*="iconError"] svg')).not.toBeNull();
  });

  it('shows an error icon for a single failed read tool', () => {
    const container = renderToolGroup([
      makeTool({
        toolName: 'read_file',
        status: 'failed',
        content: [{ type: 'content', content: { text: 'Permission denied' } }],
      }),
    ]);
    act(() => container.querySelector('button')?.click());

    const titleRow = container.querySelector('[class*="expandedCardTitleRow"]');
    expect(titleRow).not.toBeNull();
    expect(titleRow?.querySelector('[class*="iconError"] svg')).not.toBeNull();
  });

  it('shows an error icon for a single failed tool without result text', () => {
    const container = renderToolGroup([
      makeTool({ toolName: 'glob', status: 'failed' }),
    ]);
    act(() => container.querySelector('button')?.click());

    const titleRow = container.querySelector('[class*="expandedCardTitleRow"]');
    expect(titleRow).not.toBeNull();
    expect(titleRow?.querySelector('[class*="iconError"] svg')).not.toBeNull();
  });

  it('renders ANSI shell output as styled spans instead of escape text', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'Shell',
        status: 'failed',
        content: [
          {
            type: 'content',
            content: { text: '\u001b[31mfailed\u001b[0m\nplain' },
          },
        ],
      }),
    );

    expect(container.textContent).toContain('failed');
    expect(container.textContent).not.toContain('\u001b[31m');
    expect(container.querySelector('pre span[style*="color"]')).not.toBeNull();
  });

  it('wraps a single expanded agent body in a headerless card', () => {
    const container = renderToolGroup([
      makeTool({
        toolName: 'Task',
        status: 'in_progress',
        args: { description: 'Investigate build failure' },
        subContent: 'working through the issue',
      }),
    ]);
    const summary = container.querySelector('button') as HTMLButtonElement;

    act(() => summary.click());

    const card = container.querySelector('[class*="expandedAgentCard"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('working through the issue');
    expect(container.querySelector('[class*="expandedCardHeader"]')).toBeNull();
  });

  it('opens a single foreground agent from the tool summary', () => {
    const onOpen = vi.fn();
    const tool = makeTool({
      toolName: 'agent',
      status: 'completed',
      args: {
        subagent_type: 'Explore',
        run_in_background: false,
      },
      subContent: 'investigation complete',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubagentDetailsProvider onOpen={onOpen}>
            <ToolGroup tools={[tool]} />
          </SubagentDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const summary = container.querySelector('button') as HTMLButtonElement;
    expect(summary.hasAttribute('aria-expanded')).toBe(false);
    act(() => summary.click());

    expect(onOpen).toHaveBeenCalledWith(tool);
  });

  it('opens a running background agent from the tool summary', () => {
    const onOpen = vi.fn();
    const tool = makeTool({
      toolName: 'agent',
      status: 'pending',
      args: {
        subagent_type: 'Explore',
        run_in_background: true,
      },
      rawOutput: { type: 'task_execution', status: 'background' },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubagentDetailsProvider onOpen={onOpen}>
            <ToolGroup tools={[tool]} />
          </SubagentDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    expect(container.textContent).toContain('background task');
    expect(container.textContent).not.toContain('running');
    expect(container.textContent).not.toMatch(/\b\d+s\b/);
    expect(
      container.querySelector('[class*="chatSummaryTextActive"]'),
    ).toBeNull();
    act(() => (container.querySelector('button') as HTMLButtonElement).click());

    expect(onOpen).toHaveBeenCalledWith(tool);
  });

  it('opens a single monitor from the tool summary', async () => {
    const onOpen = vi.fn().mockResolvedValue(true);
    const tool = makeTool({
      toolName: 'monitor',
      status: 'completed',
      args: { description: 'watch logs' },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <MonitorDetailsProvider onOpen={onOpen}>
            <ToolGroup tools={[tool]} />
          </MonitorDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const summary = container.querySelector('button') as HTMLButtonElement;
    expect(summary.hasAttribute('aria-expanded')).toBe(false);
    await act(async () => {
      summary.click();
      await Promise.resolve();
    });

    expect(onOpen).toHaveBeenCalledWith(tool);
    expect(summary.hasAttribute('aria-expanded')).toBe(false);
    expect(container.querySelector('[class*="chatChevronDown"]')).toBeNull();
    expect(
      container.querySelector('[class*="chatChevronRight"]'),
    ).not.toBeNull();
  });

  it('opens a monitor tool line from a mixed tool group', async () => {
    const onOpen = vi.fn().mockResolvedValue(true);
    const tool = makeTool({
      toolName: 'monitor',
      status: 'completed',
      args: { description: 'watch logs' },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <MonitorDetailsProvider onOpen={onOpen}>
            <ToolLine tool={tool} />
          </MonitorDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const line = container.querySelector(
      '[class*="lineExpandable"]',
    ) as HTMLElement;
    await act(async () => {
      line.click();
      await Promise.resolve();
    });

    expect(onOpen).toHaveBeenCalledWith(tool);
    expect(line.getAttribute('aria-expanded')).toBeNull();
    expect(container.querySelector('[class*="lineChevronDown"]')).toBeNull();
    expect(
      container.querySelector('[class*="lineChevronRight"]'),
    ).not.toBeNull();
  });

  it('falls back to the original summary expansion when monitor details are unavailable', async () => {
    const onOpen = vi.fn().mockResolvedValue(false);
    const tool = makeTool({
      toolName: 'monitor',
      status: 'completed',
      args: { description: 'watch logs' },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <MonitorDetailsProvider onOpen={onOpen}>
            <ToolGroup tools={[tool]} />
          </MonitorDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const summary = container.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      summary.click();
      await Promise.resolve();
    });

    expect(onOpen).toHaveBeenCalledWith(tool);
    expect(summary.getAttribute('aria-expanded')).toBe('true');

    act(() => summary.click());

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(summary.getAttribute('aria-expanded')).toBe('false');
  });

  it('resets summary expansion when the monitor identity changes', async () => {
    const onOpen = vi.fn().mockResolvedValue(false);
    const tool = makeTool({
      toolName: 'monitor',
      status: 'completed',
      args: { description: 'watch logs' },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <MonitorDetailsProvider onOpen={onOpen}>
            <ToolGroup tools={[tool]} />
          </MonitorDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const summary = container.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      summary.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[class*="chatChevronDown"]'),
    ).not.toBeNull();

    const nextTool = makeTool({
      callId: 'call-2',
      toolName: 'monitor',
      status: 'completed',
      args: { description: 'watch logs' },
    });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <MonitorDetailsProvider onOpen={onOpen}>
            <ToolGroup tools={[nextTool]} />
          </MonitorDetailsProvider>
        </I18nProvider>,
      );
    });

    expect(container.querySelector('[class*="chatChevronDown"]')).toBeNull();
    expect(
      container.querySelector('[class*="chatChevronRight"]'),
    ).not.toBeNull();
  });

  it('deduplicates monitor summary clicks while details are loading', async () => {
    let resolveOpen: ((opened: boolean) => void) | undefined;
    const onOpen = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const tool = makeTool({
      toolName: 'monitor',
      status: 'completed',
      args: { description: 'watch logs' },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <MonitorDetailsProvider onOpen={onOpen}>
            <ToolGroup tools={[tool]} />
          </MonitorDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const summary = container.querySelector('button') as HTMLButtonElement;
    act(() => {
      summary.click();
      summary.click();
    });
    expect(onOpen).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveOpen?.(false);
      await Promise.resolve();
    });

    expect(summary.getAttribute('aria-expanded')).toBe('true');
  });

  it('falls back to the original tool-line expansion when monitor details are unavailable', async () => {
    const onOpen = vi.fn().mockResolvedValue(false);
    const tool = makeTool({
      toolName: 'monitor',
      status: 'completed',
      rawOutput: 'Monitor started',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <MonitorDetailsProvider onOpen={onOpen}>
            <ToolLine tool={tool} />
          </MonitorDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const line = container.querySelector(
      '[class*="lineExpandable"]',
    ) as HTMLElement;
    await act(async () => {
      line.click();
      await Promise.resolve();
    });

    expect(onOpen).toHaveBeenCalledWith(tool);
    expect(line.getAttribute('aria-expanded')).toBe('true');
  });

  it('deduplicates monitor tool-line clicks while details are loading', async () => {
    let resolveOpen: ((opened: boolean) => void) | undefined;
    const onOpen = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const tool = makeTool({
      toolName: 'monitor',
      status: 'completed',
      rawOutput: 'Monitor started',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <MonitorDetailsProvider onOpen={onOpen}>
            <ToolLine tool={tool} />
          </MonitorDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const line = container.querySelector(
      '[class*="lineExpandable"]',
    ) as HTMLElement;
    act(() => {
      line.click();
      line.click();
    });
    expect(onOpen).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveOpen?.(false);
      await Promise.resolve();
    });

    expect(line.getAttribute('aria-expanded')).toBe('true');
  });

  it('expands an empty monitor inline when details are unavailable', async () => {
    const onOpen = vi.fn().mockResolvedValue(false);
    const tool = makeTool({
      toolName: 'monitor',
      status: 'completed',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <MonitorDetailsProvider onOpen={onOpen}>
            <ToolLine tool={tool} />
          </MonitorDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const line = container.querySelector(
      '[class*="lineExpandable"]',
    ) as HTMLElement;
    await act(async () => {
      line.click();
      await Promise.resolve();
    });

    expect(onOpen).toHaveBeenCalledWith(tool);
    expect(line.getAttribute('role')).toBe('button');
    expect(line.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[class*="expandedCard"]')).not.toBeNull();
    act(() => line.click());
    expect(line.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps a mixed group static when only its background agent is active', () => {
    const container = renderToolGroup([
      makeTool({ callId: 'done', toolName: 'ReadFile', status: 'completed' }),
      makeTool({
        callId: 'background',
        toolName: 'agent',
        status: 'pending',
        args: { run_in_background: true },
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
    ]);

    expect(container.textContent).toContain('background task');
    expect(container.textContent).not.toContain('Running');
    expect(container.textContent).not.toMatch(/\b\d+s\b/);
    expect(
      container.querySelector('[class*="chatSummaryTextActive"]'),
    ).toBeNull();
    // The marker is scoped to "a background agent is the row's only active
    // work", not to single-tool rows, so a mixed row must keep it too.
    expect(
      container.querySelector('[class*="chatSummaryIconDetached"]'),
    ).not.toBeNull();
  });

  it('keeps a mixed group animated while a foreground tool is active', () => {
    const container = renderToolGroup([
      makeTool({
        callId: 'background',
        toolName: 'agent',
        status: 'pending',
        args: { run_in_background: true },
      }),
      makeTool({
        callId: 'foreground',
        toolName: 'ReadFile',
        status: 'in_progress',
      }),
    ]);

    expect(container.textContent).toContain('Running ReadFile');
    expect(
      container.querySelector('[class*="chatSummaryTextActive"]'),
    ).not.toBeNull();
  });

  it('marks the summary icon while only a background agent is active', () => {
    const container = renderToolGroup([
      makeTool({
        callId: 'background',
        toolName: 'agent',
        status: 'pending',
        executionMode: 'background',
      }),
    ]);

    // The icon marker is the only liveness cue a detached card gets, so it
    // must not come with the shimmer or a timer the design keeps off it.
    expect(
      container.querySelector('[class*="chatSummaryIconDetached"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[class*="chatSummaryTextActive"]'),
    ).toBeNull();
    expect(container.textContent).not.toMatch(/\b\d+s\b/);
  });

  it('leaves the summary icon unmarked while a foreground tool animates it', () => {
    const container = renderToolGroup([
      makeTool({
        callId: 'background',
        toolName: 'agent',
        status: 'pending',
        executionMode: 'background',
      }),
      makeTool({
        callId: 'foreground',
        toolName: 'ReadFile',
        status: 'in_progress',
      }),
    ]);

    expect(
      container.querySelector('[class*="chatSummaryIconDetached"]'),
    ).toBeNull();
  });

  it('leaves the summary icon unmarked once the background agent settles', () => {
    const container = renderToolGroup([
      makeTool({
        callId: 'background',
        toolName: 'agent',
        status: 'completed',
        executionMode: 'background',
      }),
    ]);

    expect(
      container.querySelector('[class*="chatSummaryIconDetached"]'),
    ).toBeNull();
  });

  it('shows a live elapsed and current activity for a running foreground agent', () => {
    // Fake timers: the elapsed string is rounded from a wall-clock gap, so a
    // live-clock fixture flips 45s to 46s on a loaded worker with no code
    // regression.
    vi.useFakeTimers();
    vi.setSystemTime(46_000);

    try {
      const container = renderToolGroup([
        makeTool({
          callId: 'foreground-agent',
          toolName: 'agent',
          status: 'in_progress',
          executionMode: 'foreground',
          startTime: 1_000,
          subTools: [
            makeTool({
              callId: 'sub-read',
              toolName: 'read',
              status: 'in_progress',
              args: { file_path: 'src/app.ts' },
            }),
          ],
        }),
      ]);

      expect(container.textContent).toContain('Running');
      expect(container.textContent).toContain('(ReadFile src/app.ts)');
      expect(container.textContent).toContain('45s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the task description on a running foreground agent row', () => {
    const container = renderToolGroup([
      makeTool({
        callId: 'foreground-agent',
        toolName: 'agent',
        status: 'in_progress',
        executionMode: 'foreground',
        startTime: Date.now() - 45_000,
        args: { description: 'Trace the retry loop to its root cause' },
        subTools: [
          makeTool({
            callId: 'sub-read',
            toolName: 'read',
            status: 'in_progress',
            args: { file_path: 'src/app.ts' },
          }),
        ],
      }),
    ]);

    expect(container.textContent).toContain(
      'Trace the retry loop to its root cause',
    );
    expect(container.textContent).toContain('(ReadFile src/app.ts)');
  });

  it('renders no empty parentheses without a live sub-tool', () => {
    vi.useFakeTimers();
    vi.setSystemTime(46_000);

    try {
      const container = renderToolGroup([
        makeTool({
          callId: 'foreground-agent',
          toolName: 'agent',
          status: 'in_progress',
          executionMode: 'foreground',
          startTime: 1_000,
          subTools: [
            makeTool({
              callId: 'sub-done',
              toolName: 'read',
              status: 'completed',
            }),
          ],
        }),
      ]);

      expect(container.textContent).toContain('45s');
      expect(container.textContent).not.toContain('()');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the running foreground agent summary elapsed ticking', () => {
    vi.useFakeTimers();
    vi.setSystemTime(46_000);

    try {
      const container = renderToolGroup([
        makeTool({
          callId: 'foreground-agent',
          toolName: 'agent',
          status: 'in_progress',
          executionMode: 'foreground',
          startTime: 1_000,
        }),
      ]);

      expect(container.textContent).toContain('45s');
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(container.textContent).toContain('46s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not tick an elapsed on the background agent summary', () => {
    vi.useFakeTimers();
    vi.setSystemTime(46_000);

    try {
      const container = renderToolGroup([
        makeTool({
          callId: 'background',
          toolName: 'agent',
          status: 'pending',
          executionMode: 'background',
          startTime: 1_000,
        }),
      ]);

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(container.textContent).not.toMatch(/\b\d+s\b/);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['line', 'summary'] as const)(
    'keeps the %s unavailable until the subagent session is ready',
    (mode) => {
      const onOpen = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const render = (subagentSessionReady: boolean) => {
        const tool = makeTool({
          toolName: 'agent',
          status: 'in_progress',
          title: undefined,
          subagentSessionReady,
        });
        act(() =>
          root.render(
            <I18nProvider language="zh-CN">
              <SubagentDetailsProvider onOpen={onOpen}>
                {mode === 'line' ? (
                  <ToolLine tool={tool} />
                ) : (
                  <ToolGroup tools={[tool]} />
                )}
              </SubagentDetailsProvider>
            </I18nProvider>,
          ),
        );
        return tool;
      };
      render(false);
      const button = container.querySelector('button')!;
      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(button.title).toBe('创建中');
      button.focus();
      expect(document.activeElement).toBe(button);
      act(() => button.click());
      expect(onOpen).not.toHaveBeenCalled();
      const ready = render(true);
      expect(button.hasAttribute('aria-disabled')).toBe(false);
      act(() => button.click());
      expect(onOpen).toHaveBeenCalledExactlyOnceWith(ready);
    },
  );

  it('opens on-demand agent details without mounting inline content', () => {
    const onOpen = vi.fn();
    const tool = makeTool({
      toolName: 'agent',
      status: 'completed',
      subContent: 'large hidden result',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubagentDetailsProvider onOpen={onOpen}>
            <ToolLine tool={tool} />
          </SubagentDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    expect(container.textContent).not.toContain('large hidden result');
    expect(container.querySelector('[class*="lineExpandable"]')?.tagName).toBe(
      'BUTTON',
    );
    act(() => {
      (
        container.querySelector('[class*="lineExpandable"]') as HTMLElement
      ).click();
    });
    expect(onOpen).toHaveBeenCalledWith(tool);
  });

  it('keeps the agent row static while its launch approval is pending', () => {
    const onOpen = vi.fn();
    const tool = makeTool({
      toolName: 'agent',
      status: 'pending',
      args: { subagent_type: 'Explore' },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubagentDetailsProvider onOpen={onOpen}>
            <ToolLine
              tool={tool}
              approval={{
                id: 'perm-1',
                toolCallId: tool.callId,
                content: [],
                options: [],
              }}
            />
          </SubagentDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    // No expand affordance while the launch approval is unanswered: the row
    // must not open details for an agent that has not started yet.
    expect(container.querySelector('[class*="lineExpandable"]')).toBeNull();
    expect(container.querySelector('button[class*="lineButton"]')).toBeNull();
    act(() => {
      (container.querySelector('[class*="lineButton"]') as HTMLElement).click();
    });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('keeps the agent row openable while a sub-tool approval is pending', () => {
    const onOpen = vi.fn();
    const tool = makeTool({
      toolName: 'agent',
      status: 'in_progress',
      args: { subagent_type: 'Explore' },
      subTools: [{ callId: 'sub-1', toolName: 'web_fetch', status: 'pending' }],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubagentDetailsProvider onOpen={onOpen}>
            <ToolLine
              tool={tool}
              approval={{
                id: 'perm-sub',
                toolCallId: 'sub-1',
                content: [],
                options: [],
              }}
            />
          </SubagentDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    // A sub-tool approval is not the agent's own launch approval: the row
    // stays openable so the pending sub-tool stays reachable in the details
    // panel.
    expect(
      container.querySelector('button[class*="lineButton"]'),
    ).not.toBeNull();
    act(() => {
      (
        container.querySelector('button[class*="lineButton"]') as HTMLElement
      ).click();
    });
    expect(onOpen).toHaveBeenCalledWith(tool);
  });

  it('respects hideHeader for agent tools inside SubagentDetailsProvider', () => {
    const onOpen = vi.fn();
    const tool = makeTool({
      toolName: 'agent',
      status: 'completed',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubagentDetailsProvider onOpen={onOpen}>
            <ToolLine tool={tool} hideHeader forceExpanded />
          </SubagentDetailsProvider>
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    expect(container.querySelector('button[class*="lineButton"]')).toBeNull();
  });

  it('keeps glob details visible in the header after expanding', () => {
    const pattern =
      '**/very-long-component-pattern-that-crosses-the-expand-threshold-*.tsx';
    const container = renderToolLine(
      makeTool({
        toolName: 'glob',
        args: {
          pattern,
          path: 'packages/web-shell/client',
        },
        content: [
          {
            type: 'content',
            content: {
              text: 'packages/web-shell/client/App.tsx',
            },
          },
        ],
      }),
    );
    const header = container.querySelector('[role="button"]') as HTMLElement;

    expect(header.textContent).toContain(pattern);
    act(() => header.click());
    expect(header.textContent).toContain(pattern);
    expect(header.textContent).toContain('packages/web-shell/client');
  });

  it('keeps the shell title with a separate output section in expanded cards', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'run_shell_command',
        args: {
          command: 'dataworks-infra workspace list',
          description: '查询用户工作空间列表',
          timeout: 30000,
        },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'failed\nwith details' },
          },
        ],
      }),
      { summaryOnly: true },
    );
    const header = container.querySelector('[role="button"]') as HTMLElement;

    expect(header.textContent).toContain('Shell');
    expect(header.textContent).toContain('查询用户工作空间列表');

    act(() => header.click());

    const cardTitle = container.querySelector(
      '[data-shell-command-card] [class*="expandedCardTitle"]',
    );
    expect(cardTitle?.textContent).toBe('Shell');
    expect(
      container.querySelector('[data-shell-command-card] summary')?.textContent,
    ).toBe('Command');
    expect(container.querySelectorAll('pre')[0]?.textContent).toBe(
      'dataworks-infra workspace list',
    );
  });

  it('shows complete skill content in the expanded card body', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'skill',
        title: 'Skill: Use skill: "review" with args: "check the current diff"',
        args: {
          skill: 'review',
        },
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Base directory for this skill: /repo\n# Code Review',
            },
          },
        ],
      }),
    );
    const header = container.querySelector('[role="button"]') as HTMLElement;

    expect(header.textContent).toContain('Skill');
    expect(header.textContent).toContain('review');
    expect(header.textContent).not.toContain('check the current diff');

    act(() => header.click());

    const output = container.querySelector('pre');
    expect(output?.textContent).toBe(
      'Base directory for this skill: /repo\n# Code Review',
    );
  });

  it('keeps running state for single todo summaries', () => {
    const container = renderToolGroup([
      makeTool({
        toolName: 'todo_write',
        status: 'in_progress',
        args: {
          todos: [{ id: '1', content: 'Check UI', status: 'in_progress' }],
        },
      }),
    ]);
    const summary = container.querySelector('button');

    expect(summary?.textContent).toContain('Running');
    expect(summary?.textContent).toContain('Updated task list');
  });
});

describe('thinking rows in the compact summary', () => {
  it('passes each expanded thought streaming state to the Markdown customization', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const transformMarkdown = vi.fn(
      (content: string, context: MarkdownRenderContext) =>
        `${content} ${context.isStreaming ? 'pending' : 'settled'}`,
    );
    const customization = { markdown: { transformMarkdown } };
    const tools = [makeTool({ toolName: 'ReadFile' })];
    const render = (isStreaming: boolean) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={customization}>
              <ToolGroup
                tools={tools}
                thoughts={[{ content: 'thought citation', isStreaming }]}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };

    render(true);
    act(() => container.querySelector('button')?.click());
    const thoughtHeader = container.querySelector<HTMLElement>(
      '[data-testid="compact-thinking-summary"]',
    );
    expect(thoughtHeader).not.toBeNull();
    act(() => thoughtHeader?.click());
    expect(container.textContent).toContain('thought citation pending');
    expect(transformMarkdown).toHaveBeenLastCalledWith('thought citation', {
      source: 'thinking',
      isStreaming: true,
    });

    render(false);
    expect(container.textContent).toContain('thought citation settled');
    expect(transformMarkdown).toHaveBeenLastCalledWith('thought citation', {
      source: 'thinking',
      isStreaming: false,
    });
  });

  it('expands a single-agent compact summary before opening agent details', () => {
    const onOpenSubagent = vi.fn();
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'agent-1',
          toolName: 'Agent',
          args: { subagent_type: 'explore', description: 'inspect' },
        }),
      ],
      {},
      [{ content: 'main-agent thought' }],
      true,
      onOpenSubagent,
    );
    const outerSummary = container.querySelector('button')!;

    act(() => outerSummary.click());

    expect(onOpenSubagent).not.toHaveBeenCalled();
    expect(outerSummary.getAttribute('aria-expanded')).toBe('true');
    const thoughtSummary = container.querySelector<HTMLElement>(
      '[data-testid="compact-thinking-summary"]',
    )!;
    act(() => thoughtSummary.click());
    expect(container.textContent).toContain('main-agent thought');
  });

  it('expands a single-monitor compact summary before opening monitor details', () => {
    const onOpenMonitor = vi.fn().mockResolvedValue(true);
    const container = renderToolGroup(
      [makeTool({ callId: 'monitor-1', toolName: 'Monitor' })],
      {},
      [{ content: 'main-agent thought' }],
      true,
      undefined,
      onOpenMonitor,
    );
    const outerSummary = container.querySelector('button')!;

    act(() => outerSummary.click());

    expect(onOpenMonitor).not.toHaveBeenCalled();
    expect(outerSummary.getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelector('[data-testid="compact-thinking-summary"]'),
    ).not.toBeNull();
  });

  it('nests parallel-agent details behind the compact summary', () => {
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'agent-1',
          toolName: 'Agent',
          args: { subagent_type: 'explore', description: 'first' },
        }),
        makeTool({
          callId: 'agent-2',
          toolName: 'Agent',
          args: { subagent_type: 'explore', description: 'second' },
        }),
      ],
      {},
      [{ content: 'thinking' }],
      true,
    );
    const outerSummary = container.querySelector('button')!;

    expect(outerSummary.textContent).toContain('Ran 2 agents');
    expect(
      container.querySelector('[data-testid="compact-parallel-agents"]'),
    ).toBeNull();
    expect(outerSummary.getAttribute('aria-expanded')).toBe('false');

    act(() => outerSummary.click());
    const parallelSummary = Array.from(
      container.querySelectorAll('button'),
    ).find((button) => button.textContent?.includes('Parallel agents'))!;
    expect(outerSummary.getAttribute('aria-expanded')).toBe('true');
    expect(parallelSummary.getAttribute('aria-expanded')).toBe('false');
    expect(parallelSummary.textContent).toContain('2/2 done');

    act(() => parallelSummary.click());
    expect(parallelSummary.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelectorAll('[data-agent-status]')).toHaveLength(2);
  });

  it('shows a running summary while a thought is streaming', () => {
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'tool-1',
          toolName: 'ReadFile',
          status: 'completed',
        }),
      ],
      {},
      [{ content: 'thinking about it', isStreaming: true }],
    );

    expect(container.querySelector('button')?.textContent).toContain(
      'Thinking',
    );
    expect(
      container.querySelector('[class*="chatSummaryThoughtHeader"]'),
    ).toBeNull();

    act(() => container.querySelector('button')?.click());

    expect(
      container.querySelector('[class*="chatSummaryThoughtHeader"]'),
    ).not.toBeNull();
  });

  it('renders a completed thought line that expands its content on click', () => {
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'tool-1',
          toolName: 'ReadFile',
          status: 'completed',
        }),
      ],
      {},
      [{ content: 'private chain of thought' }],
    );

    act(() => {
      container.querySelector('button')?.click();
    });
    const thoughtHeader = Array.from(
      container.querySelectorAll('[data-testid="compact-thinking-summary"]'),
    ).find((el) =>
      (el as HTMLElement).textContent?.includes('Done thinking'),
    ) as HTMLElement;
    expect(thoughtHeader).toBeTruthy();
    // Collapsed by default; content appears on click.
    expect(container.textContent).not.toContain('private chain of thought');
    act(() => thoughtHeader.click());
    expect(container.textContent).toContain('private chain of thought');
  });

  it('expands the thought when the header row is clicked outside the button', () => {
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'tool-1',
          toolName: 'ReadFile',
          status: 'completed',
        }),
      ],
      {},
      [{ content: 'private chain of thought' }],
    );

    act(() => {
      container.querySelector('button')?.click();
    });
    const header = container.querySelector(
      '[class*="chatSummaryThoughtHeader"]',
    ) as HTMLElement;
    expect(header).toBeTruthy();
    expect(container.textContent).not.toContain('private chain of thought');
    // The pointer-styled row is the hit target, not just the nested controls.
    act(() => header.click());
    expect(container.textContent).toContain('private chain of thought');
    act(() => header.click());
    expect(container.textContent).not.toContain('private chain of thought');
    const chevron = header.querySelector(
      '[class*="chatSummaryThoughtChevron"]',
    ) as HTMLElement;
    expect(chevron).toBeTruthy();
    act(() => chevron.click());
    expect(container.textContent).toContain('private chain of thought');
  });

  it('does not toggle the folded thought on clicks inside the translation popover', async () => {
    const generateContent = vi.fn(async function* () {
      yield {
        v: 1 as const,
        type: 'started' as const,
        requestId: 'request-1',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
      yield {
        v: 1 as const,
        type: 'delta' as const,
        requestId: 'request-1',
        seq: 0,
        text: '翻译结果',
      };
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'request-1',
        model: 'fast-model',
        modelSource: 'fast' as const,
        inputTokens: 12,
        outputTokens: 4,
      };
    });
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'tool-1',
          toolName: 'ReadFile',
          status: 'completed',
        }),
      ],
      {},
      [{ content: 'private thought for translation' }],
      false,
      undefined,
      undefined,
      'zh-CN',
      generateContent,
    );

    act(() => {
      container.querySelector('button')?.click();
    });
    const header = container.querySelector(
      '[class*="chatSummaryThoughtHeader"]',
    ) as HTMLElement;
    expect(header).toBeTruthy();
    expect(container.textContent).not.toContain(
      'private thought for translation',
    );

    // The popover renders through a portal, but React events from it still
    // bubble through the React tree into the header row.
    const translateButton =
      header.querySelector<HTMLButtonElement>('button[title="翻译"]');
    expect(translateButton).not.toBeNull();
    await act(async () => translateButton?.click());
    expect(document.body.textContent).toContain('翻译结果');
    expect(container.textContent).not.toContain(
      'private thought for translation',
    );

    const translationContent = document.body.querySelector(
      '[class*="translationContent"]',
    ) as HTMLElement;
    expect(translationContent).toBeTruthy();
    act(() => translationContent.click());
    expect(container.textContent).not.toContain(
      'private thought for translation',
    );

    const retranslateButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === '重新翻译');
    expect(retranslateButton).toBeTruthy();
    await act(async () => retranslateButton?.click());
    expect(container.textContent).not.toContain(
      'private thought for translation',
    );
  });

  it('offers the zh-TW thought translation and asks for Traditional Chinese', async () => {
    const prompts: string[] = [];
    const generateContent: SessionContentGenerator = async function* (prompt) {
      prompts.push(prompt);
      yield {
        v: 1 as const,
        type: 'delta' as const,
        requestId: 'r1',
        seq: 0,
        text: '譯文',
      };
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'r1',
        model: 'fast-model',
        modelSource: 'fast' as const,
        inputTokens: 1,
        outputTokens: 1,
      };
    };
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'tool-1',
          toolName: 'ReadFile',
          status: 'completed',
        }),
      ],
      {},
      [{ content: 'zh-TW group thought to translate' }],
      false,
      undefined,
      undefined,
      'zh-TW',
      generateContent,
    );
    act(() => {
      container.querySelector('button')?.click();
    });
    const button =
      container.querySelector<HTMLButtonElement>('button[title="翻譯"]');
    expect(button).not.toBeNull();
    await act(async () => button?.click());
    expect(prompts[0]).toContain('into Traditional Chinese');
  });

  it('keeps the single tool compact when thinking is folded in', () => {
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'tool-1',
          toolName: 'ReadFile',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'DUMPED CONTENT' },
            },
          ],
        }),
      ],
      {},
      [{ content: 'thinking' }],
    );

    act(() => {
      container.querySelector('button')?.click();
    });
    // The single tool renders as a compact line, not a force-expanded dump.
    expect(container.textContent).not.toContain('DUMPED CONTENT');
  });

  it("asks for a folded thought once it is expanded, and never for a subagent's", async () => {
    const { ModRowAsker, ModRowAskerContext } = await import('./mod-rows');
    const { ModRowsProvider } = await import('./ModAssistantMessage');
    const ask = vi.fn(async () => ({
      status: 'answered' as const,
      props: { text: '先读文件。' },
    }));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
            <ModRowsProvider messages={[]}>
              <ToolGroup
                generateContent={vi.fn()}
                tools={[
                  makeTool({
                    callId: 'tool-1',
                    toolName: 'ReadFile',
                    status: 'completed',
                  }),
                  makeTool({
                    callId: 'tool-2',
                    toolName: 'Glob',
                    status: 'completed',
                  }),
                ]}
                thoughts={[
                  { content: 'Read the file.\n', beforeToolCallId: 'tool-1' },
                  {
                    content: 'Subagent plan',
                    beforeToolCallId: 'tool-2',
                    parentToolCallId: 'agent-1',
                  },
                ]}
              />
            </ModRowsProvider>
          </ModRowAskerContext.Provider>
        </I18nProvider>,
      ),
    );

    const translateButtons = () =>
      container.querySelectorAll('button[title="翻译"]').length;
    act(() => container.querySelector('button')?.click());
    expect(ask).not.toHaveBeenCalled();
    expect(translateButtons()).toBe(2);
    // jsdom has no IntersectionObserver, so a mounted body counts as shown.
    await act(async () => {
      for (const header of container.querySelectorAll(
        '[data-testid="compact-thinking-summary"]',
      )) {
        (header as HTMLElement).click();
      }
    });
    expect(ask).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledWith({
      component: 'Thinking',
      props: { text: 'Read the file.' },
    });
    const text = container.textContent ?? '';
    expect(text).toContain('先读文件。');
    expect(text).not.toContain('Read the file.');
    expect(text).toContain('Subagent plan');
    // Only the rewritten thought drops its translate button.
    expect(translateButtons()).toBe(1);
  });

  it.each([
    { layout: 'standalone', dismiss: 'Close' },
    { layout: 'folded', dismiss: 'Close' },
    { layout: 'standalone', dismiss: 'Escape' },
    { layout: 'folded', dismiss: 'Escape' },
    { layout: 'standalone', dismiss: 'Escape before rewrite' },
  ])(
    'keeps translation open until $dismiss for a $layout thought',
    async ({ layout, dismiss }) => {
      const { ThinkingMessage } = await import('./AssistantMessage');
      const { ModRowAsker, ModRowAskerContext } = await import('./mod-rows');
      const { ModRowsProvider } = await import('./ModAssistantMessage');
      const rewrite = Promise.withResolvers<DaemonModRowAnswer>();
      const translation = Promise.withResolvers<void>();
      const ask = vi.fn(() => rewrite.promise);
      const generateContent = vi.fn<SessionContentGenerator>(
        async function* () {
          yield {
            v: 1,
            type: 'delta',
            requestId: 'thought-translation',
            seq: 0,
            text: '正在读取',
          };
          await translation.promise;
          yield {
            v: 1,
            type: 'done',
            requestId: 'thought-translation',
            model: 'fast-model',
            modelSource: 'fast',
          };
        },
      );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const content = `Inspect the ${layout} thought with ${dismiss}.`;
      const translateButton = () =>
        container.querySelector<HTMLButtonElement>('button[title="翻译"]');
      const closeWithEscape = () =>
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );

      try {
        act(() =>
          root.render(
            <I18nProvider language="zh-CN">
              <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
                <ModRowsProvider messages={[]}>
                  {layout === 'folded' ? (
                    <ToolGroup
                      tools={[
                        makeTool({ callId: 'read', toolName: 'ReadFile' }),
                      ]}
                      thoughts={[{ id: 'thought', content }]}
                      generateContent={generateContent}
                    />
                  ) : (
                    <ThinkingMessage
                      content={content}
                      generateContent={generateContent}
                    />
                  )}
                </ModRowsProvider>
              </ModRowAskerContext.Provider>
            </I18nProvider>,
          ),
        );
        if (layout === 'folded') {
          act(() => container.querySelector('button')!.click());
        }
        const thoughtSummary = container.querySelector<HTMLButtonElement>(
          layout === 'folded'
            ? '[data-testid="compact-thinking-summary"]'
            : 'button[aria-expanded]',
        );
        act(() => thoughtSummary!.click());
        expect(ask).toHaveBeenCalledOnce();
        await act(async () => translateButton()!.click());
        expect(document.body.textContent).toContain('正在读取');
        const signal = generateContent.mock.calls[0]?.[1]?.signal;
        expect(signal?.aborted).toBe(false);

        if (dismiss === 'Escape before rewrite') {
          act(() => closeWithEscape());
          expect(translateButton()).not.toBeNull();
          expect(signal?.aborted).toBe(false);
          await vi.waitFor(() =>
            expect(document.activeElement).toBe(translateButton()),
          );
        }
        await act(async () =>
          rewrite.resolve({
            status: 'answered',
            props: { text: 'Mod 改写后的思考' },
          }),
        );
        expect(container.textContent).toContain('Mod 改写后的思考');
        if (dismiss !== 'Escape before rewrite') {
          expect(document.body.textContent).toContain('正在读取');
          expect(signal?.aborted).toBe(false);
          if (dismiss === 'Close') {
            await act(async () => translation.resolve());
            const closeButton = Array.from(
              document.body.querySelectorAll('button'),
            ).find((button) => button.textContent === '关闭');
            act(() => closeButton!.click());
            expect(signal?.aborted).toBe(false);
          } else {
            act(() => closeWithEscape());
          }
        }
        await vi.waitFor(() =>
          expect(document.activeElement).toBe(thoughtSummary),
        );
        if (dismiss !== 'Close') expect(signal?.aborted).toBe(true);
        expect(document.body.textContent).not.toContain('正在读取');
        expect(translateButton()).toBeNull();
      } finally {
        await act(async () => {
          rewrite.resolve({ status: 'unanswered' });
          translation.resolve();
        });
      }
    },
  );

  it.each([
    { afterReplay: 'Replayed thought', collapsed: false },
    { afterReplay: 'Original thought', collapsed: true },
  ])(
    'restores Translate for a reused folded thought ($afterReplay)',
    async ({ afterReplay, collapsed }) => {
      const { ModRowAsker, ModRowAskerContext } = await import('./mod-rows');
      const { ModRowsProvider } = await import('./ModAssistantMessage');
      const ask = vi
        .fn(async (): Promise<DaemonModRowAnswer> => ({ status: 'answered' }))
        .mockResolvedValueOnce({
          status: 'answered',
          props: { text: 'Rewritten thought' },
        });
      const asker = new ModRowAsker(ask);
      const askAfterReplay = vi.fn(async () => ({
        status: 'unhooked' as const,
      }));
      const replayAsker = new ModRowAsker(askAfterReplay);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const generateContent = vi.fn();
      const tools = [makeTool({ callId: 'read', toolName: 'ReadFile' })];
      const draw = (content: string, activeAsker: typeof asker) =>
        root.render(
          <I18nProvider language="zh-CN">
            <ModRowAskerContext.Provider value={activeAsker}>
              <ModRowsProvider messages={[]}>
                <ToolGroup
                  generateContent={generateContent}
                  tools={tools}
                  thoughts={[{ id: 'thought', content }]}
                />
              </ModRowsProvider>
            </ModRowAskerContext.Provider>
          </I18nProvider>,
        );
      const translateButton = () =>
        container.querySelector('button[title="翻译"]');
      const thoughtHeader = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-testid="compact-thinking-summary"]',
        )!;

      act(() => draw('Original thought', asker));
      act(() => container.querySelector('button')!.click());
      const openThought = thoughtHeader();
      await act(async () => openThought.click());
      expect(container.textContent).toContain('Rewritten thought');
      expect(translateButton()).toBeNull();
      if (collapsed) act(() => openThought.click());

      await act(async () => draw(afterReplay, collapsed ? replayAsker : asker));
      expect(thoughtHeader()).toBe(openThought);
      expect(translateButton()).not.toBeNull();
      if (collapsed) {
        expect(askAfterReplay).not.toHaveBeenCalled();
        await act(async () => openThought.click());
        expect(askAfterReplay).toHaveBeenCalledOnce();
      }
      expect(collapsed ? askAfterReplay : ask).toHaveBeenLastCalledWith({
        component: 'Thinking',
        props: { text: afterReplay },
      });
      expect(container.textContent).toContain(afterReplay);
      expect(container.textContent).not.toContain('Rewritten thought');
    },
  );

  it('withdraws a queued thought when its workflow summary closes', async () => {
    const { ModRowAsker, ModRowAskerContext } = await import('./mod-rows');
    const { ModRowsProvider } = await import('./ModAssistantMessage');
    const observers: Array<
      (entries: Array<{ isIntersecting: boolean }>) => void
    > = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(
          callback: (entries: Array<{ isIntersecting: boolean }>) => void,
        ) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      const first = Promise.withResolvers<void>();
      const ask = vi.fn(async () => ({ status: 'answered' as const }));
      ask.mockImplementationOnce(async () => {
        await first.promise;
        return { status: 'answered' };
      });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      act(() =>
        root.render(
          <I18nProvider language="en">
            <ModRowAskerContext.Provider value={new ModRowAsker(ask)}>
              <ModRowsProvider messages={[]}>
                <ToolGroup
                  compactSummary
                  tools={[
                    makeTool({ callId: 'workflow', toolName: 'workflow' }),
                  ]}
                  thoughts={[
                    { content: 'First thought', beforeToolCallId: 'workflow' },
                    { content: 'Second thought' },
                  ]}
                />
              </ModRowsProvider>
            </ModRowAskerContext.Provider>
          </I18nProvider>,
        ),
      );

      const summary = container.querySelector('button')!;
      act(() => summary.click());
      act(() => {
        for (const header of container.querySelectorAll<HTMLElement>(
          '[data-testid="compact-thinking-summary"]',
        )) {
          header.click();
        }
      });
      expect(observers).toHaveLength(2);
      act(() => {
        for (const observer of observers) observer([{ isIntersecting: true }]);
      });
      expect(ask).toHaveBeenCalledOnce();
      act(() => summary.click());
      expect(container.querySelector('[inert]')).not.toBeNull();
      // The first request can settle before the visibility observer reports the collapse.
      await act(async () => first.resolve());
      expect(ask).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders thoughts interleaved with their tools in original order', () => {
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'tool-1',
          toolName: 'ReadFile',
          status: 'completed',
        }),
        makeTool({ callId: 'tool-2', toolName: 'Glob', status: 'completed' }),
      ],
      {},
      [
        { content: 'first thought', beforeToolCallId: 'tool-1' },
        { content: 'second thought', beforeToolCallId: 'tool-2' },
      ],
    );

    act(() => container.querySelector('button')?.click());
    act(() => {
      for (const header of container.querySelectorAll(
        '[data-testid="compact-thinking-summary"]',
      )) {
        (header as HTMLElement).click();
      }
    });
    const text = container.textContent ?? '';
    const positions = [
      'first thought',
      'ReadFile',
      'second thought',
      'Glob',
    ].map((marker) => text.indexOf(marker));
    expect(
      positions.every((v, i) => v >= 0 && (i === 0 || v > positions[i - 1]!)),
    ).toBe(true);
  });

  it('renders a thought bound to a later parallel agent after the agent group', () => {
    const container = renderToolGroup(
      [
        makeTool({
          callId: 'agent-1',
          toolName: 'Agent',
          args: { subagent_type: 'explore', description: 'first' },
        }),
        makeTool({
          callId: 'agent-2',
          toolName: 'Agent',
          args: { subagent_type: 'explore', description: 'second' },
        }),
      ],
      {},
      [{ content: 'second agent reasoning', beforeToolCallId: 'agent-2' }],
      true,
    );

    act(() => {
      container.querySelector('button')?.click();
    });
    const parallelBlock = container.querySelector(
      '[data-testid="compact-parallel-agents"]',
    );
    const thoughtHeader = container.querySelector(
      '[class*="chatSummaryThoughtHeader"]',
    ) as HTMLElement;
    expect(parallelBlock).toBeTruthy();
    expect(thoughtHeader).toBeTruthy();
    expect(
      parallelBlock!.compareDocumentPosition(thoughtHeader) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(container.textContent).not.toContain('second agent reasoning');
    act(() => thoughtHeader.click());
    expect(container.textContent).toContain('second agent reasoning');
  });
});

describe('tool output logic', () => {
  it('sanitizes read-file languages before building markdown fences', () => {
    expect(languageForPath('src/App.tsx')).toBe('tsx');
    expect(languageForPath('diagram.mermaid')).toBe('text');
    expect(languageForPath('bad.weird\nlang')).toBe('text');
    expect(fencedCodeBlock('tsx', 'const fence = "~~~";')).toBe(
      '~~~~tsx\nconst fence = "~~~";\n~~~~',
    );
  });

  it('suppresses truncated session diffs from raw output', () => {
    const fullDiff = '--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new';

    expect(
      getRawFileDiff(
        makeTool({
          toolName: 'edit',
          rawOutput: { fileDiff: fullDiff },
        }),
      ),
    ).toBe(fullDiff);
    expect(
      getRawFileDiff(
        makeTool({
          toolName: 'edit',
          rawOutput: {
            fileName: '/test/file.ts',
            newContent: 'preview only',
            fileDiff: fullDiff,
            truncatedForSession: true,
          },
        }),
      ),
    ).toBe('');
  });

  it('prefers raw fileDiff over content old/new text', () => {
    const fileDiff =
      'Index: file.ts\n@@ -10,1 +10,2 @@\n old context\n+precise line';

    expect(
      extractDiff(
        makeTool({
          toolName: 'edit',
          content: [
            {
              type: 'diff',
              oldText: 'full old text',
              newText: 'full new text',
            },
          ],
          rawOutput: {
            fileDiff,
            fileName: 'file.ts',
            originalContent: 'full old text',
            newContent: 'full new text',
          },
        }),
      ),
    ).toBe(fileDiff);
  });

  it('keeps confirmed diff content on a subsequently cancelled tool', () => {
    expect(
      extractDiff(
        makeTool({
          toolName: 'edit',
          wasCancelled: true,
          content: [
            {
              type: 'diff',
              oldText: 'old content',
              newText: 'confirmed content',
            },
          ],
        }),
      ),
    ).toContain('confirmed content');
  });

  it('builds a unified diff for changed content blocks', () => {
    expect(buildUnifiedDiff('same\nold', 'same\nnew')).toBe(
      ' same\n-old\n+new',
    );
  });

  it('uses a typed file-diff preview without raw output', () => {
    expect(
      extractDiff(
        makeTool({
          toolName: 'edit',
          args: {
            path: 'document.ts',
            oldText: 'old content',
            newText: 'DOCUMENT_DIFF_DETAIL',
          },
        }),
      ),
    ).toContain('DOCUMENT_DIFF_DETAIL');
  });

  it('uses an old-text-only preview for a delete-only diff', () => {
    expect(
      extractDiff(
        makeTool({
          toolName: 'edit',
          args: {
            path: 'document.ts',
            oldText: 'deleted content',
          },
        }),
      ),
    ).toContain('-deleted content');
  });

  it('builds a diff from the edit tool’s real parameter names on the full projection', () => {
    expect(
      extractDiff(
        makeTool({
          toolName: 'edit',
          args: {
            file_path: 'document.ts',
            old_string: 'old content',
            new_string: 'REAL_PARAMETER_DIFF',
          },
        }),
      ),
    ).toContain('REAL_PARAMETER_DIFF');
  });

  it('does not render an attempted real-parameter diff for a failed edit', () => {
    expect(
      extractDiff(
        makeTool({
          toolName: 'edit',
          status: 'failed',
          args: {
            file_path: 'document.ts',
            old_string: 'old content',
            new_string: 'ATTEMPTED NEW CONTENT',
          },
          rawOutput: 'Error: old_string not found',
        }),
      ),
    ).toBe('');
  });

  it('does not render an attempted typed diff for a failed edit', () => {
    expect(
      extractDiff(
        makeTool({
          toolName: 'edit',
          status: 'failed',
          args: {
            path: 'document.ts',
            oldText: 'old content',
            newText: 'ATTEMPTED NEW CONTENT',
          },
          rawOutput: 'Error: old_string not found',
        }),
      ),
    ).toBe('');
  });

  it.each(['cancelled', 'canceled'])(
    'does not render an attempted typed diff for a %s safe projection',
    (status) => {
      const block: DaemonToolTranscriptBlock = {
        id: 'cancelled-edit',
        kind: 'tool',
        toolCallId: 'edit-call',
        title: 'Edit',
        status,
        toolName: 'edit',
        preview: {
          kind: 'file_diff',
          path: 'document.ts',
          oldText: 'old content',
          newText: 'ATTEMPTED NEW CONTENT',
        },
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      };
      const messages = transcriptBlocksToDaemonMessages([block], {
        safeToolProjection: true,
      });
      const tool =
        messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;

      expect(tool).toBeDefined();
      expect(extractDiff(tool!)).toBe('');
    },
  );

  it.each(['cancelled', 'canceled'])(
    'does not render an attempted raw-input diff for a %s default projection',
    (status) => {
      const block: DaemonToolTranscriptBlock = {
        id: 'cancelled-default-edit',
        kind: 'tool',
        toolCallId: 'edit-default-call',
        title: 'Edit',
        status,
        toolName: 'edit',
        preview: { kind: 'generic' },
        rawInput: {
          oldText: 'old content',
          newText: 'ATTEMPTED NEW CONTENT',
        },
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      };
      const messages = transcriptBlocksToDaemonMessages([block]);
      const tool =
        messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;

      expect(tool).toMatchObject({
        status: 'completed',
        wasCancelled: true,
      });
      expect(extractDiff(tool!)).toBe('');
    },
  );
});

describe('pending edit approval rows', () => {
  it('locks the row while an approval is pending, even for mixed-case tool names', () => {
    // Daemon adapters pass tool names through unnormalized; the pending-edit
    // treatment must not silently stop applying when the wire value carries
    // case variations (every sibling is*ToolName helper lowercases
    // internally).
    const tool = makeTool({
      toolName: 'WriteFile',
      status: 'in_progress',
      args: { file_path: 'package.json' },
    });
    const container = renderToolLine(
      tool,
      {
        approval: {
          id: 'perm-edit',
          toolCallId: tool.callId,
          toolName: 'WriteFile',
          hasDiffPreview: true,
          content: [],
          options: [],
        },
      },
      { hostOwnsEditDiffPreview: true },
    );

    // The native diff editor owns the approval interaction: no auto-expand
    // and no expand affordance while the approval is outstanding.
    expect(container.querySelector('[class*="lineExpandable"]')).toBeNull();
  });

  // R3-11: the approval reaches sub-agent rows through a different path than a
  // top-level edit — hasSubToolApproval keeps the agent row shown and the panel
  // only receives the approval while the host owns the diff preview. Neither
  // half had a witness.
  it('keeps a sub-agent row open for a nested edit approval the host owns', () => {
    const tool = makeTool({
      callId: 'agent-1',
      toolName: 'agent',
      status: 'in_progress',
      args: { subagent_type: 'Explore' },
      subTools: [
        { callId: 'sub-edit', toolName: 'WriteFile', status: 'pending' },
      ],
    });
    const container = renderToolLine(
      tool,
      {
        approval: {
          id: 'perm-edit',
          toolCallId: 'sub-edit',
          toolName: 'WriteFile',
          hasDiffPreview: true,
          content: [],
          options: [],
        },
      },
      { hostOwnsEditDiffPreview: true },
    );

    // The approval belongs to a tool call inside the agent, not to the agent's
    // own launch, so the row must stay open — collapsing it would hide the
    // edit the user is being asked to approve.
    expect(container.textContent).toContain('WriteFile');

    // Control: the same agent with nothing pending stays collapsed, so the
    // assertion above is about the approval and not about agent rows always
    // rendering their sub-tools.
    const withoutApproval = renderToolLine(
      tool,
      {},
      { hostOwnsEditDiffPreview: true },
    );
    expect(withoutApproval.textContent).not.toContain('WriteFile');
  });

  it('keeps pending edit rows expandable when the host does not own the diff', () => {
    const tool = makeTool({
      toolName: 'WriteFile',
      status: 'in_progress',
      args: { file_path: 'package.json' },
    });
    const container = renderToolLine(tool, {
      approval: {
        id: 'perm-edit',
        toolCallId: tool.callId,
        toolName: 'WriteFile',
        hasDiffPreview: true,
        content: [],
        options: [],
      },
    });

    expect(container.querySelector('[class*="lineExpandable"]')).not.toBeNull();
  });

  it('hands a pending bare-write row back to the shell already expanded', () => {
    const tool = makeTool({
      toolName: 'write',
      status: 'in_progress',
      args: { file_path: 'package.json' },
      // The hand-back only matters if the edit is on screen again, so the
      // fixture has to carry the diff the lock presupposes — without content
      // `extractDiff` returns '' and the expanded card renders empty.
      content: [
        {
          type: 'diff',
          oldText: 'old content',
          newText: 'handed back content',
        },
      ],
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (hostOwnsEditDiffPreview: boolean) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{ hostOwnsEditDiffPreview }}>
              <ToolLine
                tool={tool}
                approval={{
                  id: 'perm-write',
                  toolCallId: tool.callId,
                  toolName: 'write',
                  hasDiffPreview: true,
                  content: [],
                  options: [],
                }}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };
    mounted.push({ root, container });

    render(false);
    act(() => container.querySelector<HTMLElement>('[role="button"]')!.click());
    expect(container.querySelector('[aria-expanded="false"]')).not.toBeNull();

    // While the host shows the diff natively the row is deliberately locked:
    // `write` is an edit alias, so the native editor owns the interaction.
    render(true);
    expect(container.querySelector('[class*="lineExpandable"]')).toBeNull();

    // Handing the preview back has to unlock *and* auto-expand it, or the user
    // is left with an approval whose content is nowhere on screen. The expanded
    // renderer already handles the bare name, so only shouldAutoExpand has to
    // agree with isEditToolName about it.
    render(false);
    expect(container.querySelector('[class*="lineExpandable"]')).not.toBeNull();
    expect(container.querySelector('[aria-expanded="true"]')).not.toBeNull();
    // ...and the edit itself is lookable again — the whole point of the
    // hand-back (#10557). Without content in the fixture the expanded card is
    // empty and the two assertions above pass with nothing on screen.
    expect(container.textContent).toContain('handed back content');
  });
});

describe('generic tool card details', () => {
  it('pretty-prints arguments and a compact JSON result on expansion', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__github__pull_request_read',
        args: { method: 'get_check_runs', owner: 'QwenLM' },
        rawOutput: '{"total_count":38,"check_runs":[{"name":"smoke"}]}',
      }),
      { forceExpanded: true },
    );

    const text = container.textContent ?? '';
    expect(text).toContain('Arguments');
    expect(text).toContain('Result');
    expect(text).toContain('"method": "get_check_runs"');
    expect(text).toContain('"total_count": 38');
    expect(text).not.toContain('"total_count":38');
  });

  it('keeps a non-JSON result as plain text', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__echo',
        rawOutput: 'line one\nline two',
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).toContain('line one');
    expect(container.textContent).toContain('line two');
    expect(container.querySelector('[class*="payloadText"]')).not.toBeNull();
    expect(container.querySelector('[class*="payloadJson"]')).toBeNull();
  });

  it('renders exec source as JavaScript code instead of JSON arguments', () => {
    const source = 'const x = 1;\ntext(x);';
    const container = renderToolLine(
      makeTool({
        toolName: 'exec',
        args: { source },
        rawOutput: 'done',
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).toContain('Arguments');
    expect(
      [...container.querySelectorAll('[class*="codeBlockLang"]')].map(
        (label) => label.textContent,
      ),
    ).toEqual(['javascript']);
    expect(container.querySelector('pre code')?.textContent).toBe(source);
    expect(container.textContent).not.toContain('"source"');
    expect(container.textContent).toContain('done');
  });

  it('keeps JSON arguments when an exec call recorded no source', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'exec',
        args: { other: true },
        rawOutput: 'done',
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).toContain('"other": true');
    expect(container.querySelector('pre code')?.textContent).not.toContain(
      'const',
    );
  });

  it('shows the failure text in the Result block', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__fail',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'boom' } }],
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).toContain('Result');
    expect(container.textContent).toContain('boom');
  });

  it('offers Show more for a payload over the inline cap', () => {
    const tail = 'TAIL-MARKER';
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__dump',
        rawOutput: `${'x'.repeat(4200)}${tail}`,
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).not.toContain(tail);
    const more = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Show more',
    );
    expect(more).toBeDefined();
    act(() => more?.click());
    expect(container.textContent).toContain(tail);
  });

  it('renders a payload under the inline cap whole without Show more', () => {
    const tail = 'SHORT-TAIL';
    const rawOutput = `${'a'.repeat(3900 - tail.length)}${tail}`;
    expect(rawOutput).toHaveLength(3900);

    const container = renderToolLine(
      makeTool({ toolName: 'mcp__demo__short', rawOutput }),
      { forceExpanded: true },
    );

    expect(container.textContent).toContain(tail);
    expect(container.textContent).not.toContain('Content truncated');
    expect(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Show more',
      ),
    ).toBeUndefined();
  });

  it('offers Show more when pretty-printing grows a payload past the cap', () => {
    const tail = 'TAIL-MARKER';
    const items = [
      ...Array.from({ length: 160 }, (_, i) => ({ id: i, name: 'x' })),
      { id: 160, name: tail },
    ];
    const compact = JSON.stringify(items);
    // Guard the fixture: the raw payload fits inline, the formatted one does
    // not, so the button must follow the formatted length.
    expect(compact.length).toBeLessThanOrEqual(4000);
    expect(JSON.stringify(items, null, 2).length).toBeGreaterThan(4000);

    const container = renderToolLine(
      makeTool({ toolName: 'mcp__demo__grow', rawOutput: compact }),
      { forceExpanded: true },
    );

    expect(container.textContent).not.toContain(tail);
    const more = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Show more',
    );
    expect(more).toBeDefined();
    act(() => more?.click());
    expect(container.textContent).toContain(tail);
  });

  it('stops at the expanded cap and keeps the truncation notice', () => {
    const midMarker = 'MID-MARKER';
    const pastCap = 'PAST-40K-MARKER';
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__huge',
        rawOutput: `${'x'.repeat(39_900)}${midMarker}${'x'.repeat(100)}${pastCap}`,
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).not.toContain(midMarker);
    const more = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Show more',
    );
    expect(more).toBeDefined();
    act(() => more?.click());
    expect(container.textContent).toContain(midMarker);
    expect(container.textContent).not.toContain(pastCap);
    expect(container.textContent).toContain('Content truncated');
  });

  it('keeps the header description out of the expanded body', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__inspect',
        title: 'Inspect check runs',
        args: { method: 'get_check_runs' },
        rawOutput: '{"total_count":38}',
      }),
      { forceExpanded: true },
    );

    const occurrences = (container.textContent ?? '').split(
      'Inspect check runs',
    ).length;
    expect(occurrences - 1).toBe(1);
  });

  it('keeps a long description in the expanded card detail', () => {
    const title =
      `Inspect check runs ${'and report failures '.repeat(4)}`.trim();
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__inspect',
        title,
        args: { method: 'get_check_runs' },
        rawOutput: '{"total_count":38}',
      }),
      { forceExpanded: true },
    );

    const occurrences = (container.textContent ?? '').split(title).length;
    expect(occurrences - 1).toBe(1);
  });

  it('keeps a long search description in the expanded card detail', () => {
    const title =
      `Search the repository ${'for matching files '.repeat(4)}`.trim();
    const container = renderToolLine(
      makeTool({
        toolName: 'grep_search',
        title,
        args: { pattern: 'needle' },
        rawOutput: 'No matches found',
      }),
      { forceExpanded: true },
    );

    expect(
      container.querySelector('[class*="expandedCardDetail"]')?.textContent,
    ).toContain(title);
  });

  it('keeps a malformed todo description in the expanded card detail', () => {
    const description = 'Malformed todo payload';
    const container = renderToolLine(
      makeTool({
        toolName: 'todo_write',
        title: description,
        args: { todos: 'not-a-list' },
      }),
      { forceExpanded: true },
    );

    const occurrences = (container.textContent ?? '').split(description).length;
    expect(occurrences - 1).toBe(1);
  });

  it('keeps a short description when a custom header omits it', () => {
    const description = 'Inspect check runs';
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__inspect',
        title: description,
        args: { method: 'get_check_runs' },
        rawOutput: '{"total_count":38}',
      }),
      { forceExpanded: true },
      { renderToolHeaderExtra: () => <span>custom header</span> },
    );

    expect(
      container.querySelector('[class*="expandedCardDetail"]')?.textContent,
    ).toContain(description);
  });

  it('keeps a short description in a single-tool document detail', () => {
    const description = 'Inspect check runs';
    const container = renderToolGroup(
      [
        makeTool({
          toolName: 'mcp__demo__inspect',
          title: description,
          args: { method: 'get_check_runs' },
          rawOutput: '{"total_count":38}',
        }),
      ],
      {},
      undefined,
      'document',
    );

    expect(
      container.querySelector('[class*="expandedCardDetail"]')?.textContent,
    ).toContain(description);
  });

  it('keeps a long description when a single-tool card hides its header', () => {
    const description = `Inspect check runs ${'and report failures '.repeat(8)}`;
    const container = renderToolGroup(
      [
        makeTool({
          toolName: 'mcp__demo__inspect',
          title: description,
          args: { method: 'get_check_runs' },
          rawOutput: '{"total_count":38}',
        }),
      ],
      {},
      undefined,
      'document',
    );

    expect(container.textContent).toContain(description.trim());
  });

  it('does not render an empty Arguments section', () => {
    const container = renderToolLine(
      makeTool({ toolName: 'mcp__demo__empty', args: {}, rawOutput: 'ok' }),
      { forceExpanded: true },
    );

    expect(container.textContent).not.toContain('Arguments');
    expect(container.textContent).toContain('Result');
  });

  it('joins every text content block in the Result', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__multi',
        content: [
          { type: 'content', content: { type: 'text', text: 'first block' } },
          { type: 'content', content: { type: 'text', text: 'second block' } },
        ],
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).toContain('first block');
    expect(container.textContent).toContain('second block');
  });

  it('shows a waiting Result for a pending call with arguments', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__ping',
        status: 'in_progress',
        args: { method: 'ping' },
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).toContain('Result');
    expect(container.textContent).toContain('Waiting for output…');
  });

  it('shows a waiting Result for a pending call with no payload', () => {
    const container = renderToolLine(
      makeTool({ toolName: 'mcp__demo__slow', status: 'in_progress' }),
      { forceExpanded: true },
    );

    const occurrences = (container.textContent ?? '').split(
      'Waiting for output…',
    ).length;
    expect(occurrences - 1).toBe(1);
    expect(container.textContent).toContain('Result');
  });

  it('sanitizes control characters in generic payloads', () => {
    const raw = 'a\u202eb\x1bc';
    const container = renderToolLine(
      makeTool({ toolName: 'mcp__demo__unsafe', rawOutput: raw }),
      { forceExpanded: true },
    );

    const text = container.textContent ?? '';
    expect(text).toContain('\\u202e');
    expect(text).toContain('\\u001b');
    expect(text).not.toContain('\u202e');
    expect(text).not.toContain('\x1b');
  });

  it('sanitizes control characters in generic JSON payloads', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__unsafe-json',
        rawOutput: '{"n":"a\u202eb"}',
      }),
      { forceExpanded: true },
    );

    const text = container.textContent ?? '';
    expect(text).toContain('\\u202e');
    expect(text).not.toContain('\u202e');
  });

  it('offers Show more when escaping grows the payload past the cap', () => {
    const tail = 'NUL-TAIL';
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__nul',
        rawOutput: `${'\u0000'.repeat(2000)}${tail}`,
      }),
      { forceExpanded: true },
    );

    const payload = container.querySelector('[class*="payloadText"]');
    expect(payload).not.toBeNull();
    expect(payload?.textContent?.length ?? 0).toBeLessThanOrEqual(4003);
    expect(container.textContent).toContain('Content truncated');
    expect(container.textContent).not.toContain(tail);

    const more = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Show more',
    );
    expect(more).toBeDefined();
    act(() => more?.click());
    expect(container.textContent).toContain(tail);
  });

  it('does not repeat a cancelled call input as the result', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__ping',
        status: 'completed',
        wasCancelled: true,
        args: { method: 'ping' },
        rawOutput: {
          status: 'cancelled',
          reason: '{"method":"ping"}',
          text: 'partial',
        },
      }),
      { forceExpanded: true },
    );

    const text = container.textContent ?? '';
    expect(text).toContain('partial');
    expect(text).not.toContain('"reason"');
    expect(text.split('"method": "ping"').length - 1).toBe(1);
  });

  it('does not render the cancelled input dump as the result', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__ping',
        status: 'completed',
        wasCancelled: true,
        args: { method: 'ping' },
        rawOutput: {
          status: 'cancelled',
          reason: '{"method":"ping"}',
          text: '{"method":"ping"}',
        },
      }),
      { forceExpanded: true },
    );

    const text = container.textContent ?? '';
    expect(text).toContain('Cancelled');
    expect(text.split('"method": "ping"').length - 1).toBe(1);
  });

  it.each(['output', 'stdout'] as const)(
    'keeps cancelled %s output visible',
    (key) => {
      const output = `partial-${key}`;
      const container = renderToolLine(
        makeTool({
          toolName: 'mcp__demo__cancel-output',
          status: 'completed',
          wasCancelled: true,
          rawOutput: {
            status: 'cancelled',
            reason: '{"method":"ping"}',
            [key]: output,
          },
        }),
        { forceExpanded: true },
      );

      const text = container.textContent ?? '';
      expect(text).toContain(output);
      expect(text).not.toContain('"reason"');
    },
  );

  it('keeps a cancelled string output visible', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__cancel-string',
        status: 'completed',
        wasCancelled: true,
        rawOutput: 'partial-string',
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).toContain('partial-string');
  });

  it('shows Cancelled when a cancelled call has no output', () => {
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__cancel-empty',
        status: 'completed',
        wasCancelled: true,
        rawOutput: {},
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).toContain('Cancelled');
    expect(container.textContent).not.toContain('Waiting for output…');
  });

  it('offers Show more for a large arguments payload', () => {
    const tail = 'ARG-TAIL';
    const container = renderToolLine(
      makeTool({
        toolName: 'mcp__demo__bigargs',
        args: { body: `${'y'.repeat(4200)}${tail}` },
      }),
      { forceExpanded: true },
    );

    expect(container.textContent).not.toContain(tail);
    const more = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Show more',
    );
    expect(more).toBeDefined();
    act(() => more?.click());
    expect(container.textContent).toContain(tail);
    expect(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Show more',
      ),
    ).toBeUndefined();
  });

  it('offers Show more when escaping grows the arguments past the cap', () => {
    const tail = 'ARG-ESCAPED-TAIL';
    // JSON.stringify escapes C0 bytes but leaves the bidi controls that
    // sanitizeControlChars renders as `\u202e`, so this payload only crosses
    // the inline cap once escaping is counted.
    const args = { note: `${'\u202e'.repeat(500)}${'a'.repeat(3000)}${tail}` };
    const raw = JSON.stringify(args, null, 2);
    expect(raw.length).toBeLessThanOrEqual(4000);
    expect(sanitizeControlChars(raw).length).toBeGreaterThan(4000);

    const container = renderToolLine(
      makeTool({ toolName: 'mcp__demo__bidiargs', args }),
      { forceExpanded: true },
    );

    expect(container.textContent).not.toContain(tail);
    const more = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Show more',
    );
    expect(more).toBeDefined();
    act(() => more?.click());
    expect(container.textContent).toContain(tail);
  });

  it('bounds generic arguments in document mode', () => {
    const tail = 'ARG-DOCUMENT-TAIL';
    const container = renderToolGroup(
      [
        makeTool({
          toolName: 'mcp__demo__bigargs',
          args: { content: `${'x'.repeat(50_000)}${tail}` },
          rawOutput: 'ok',
        }),
      ],
      {},
      undefined,
      'document',
    );

    expect(container.textContent).not.toContain(tail);
    expect(container.textContent).toContain('Content truncated');
  });

  it('keeps document-mode JSON formatting above the interactive budget', () => {
    const items = Array.from({ length: 1200 }, (_, i) => ({
      id: i,
      name: 'x'.repeat(30),
    }));
    const raw = JSON.stringify(items);
    const formatted = JSON.stringify(items, null, 2);
    expect(raw.length).toBeGreaterThan(40_000);
    expect(formatted.length).toBeLessThan(100_000);

    const container = renderToolGroup(
      [
        makeTool({
          toolName: 'mcp__demo__docjson',
          rawOutput: raw,
        }),
      ],
      {},
      undefined,
      'document',
    );

    expect(container.querySelector('[class*="payloadJson"]')).not.toBeNull();
    expect(container.querySelector('[class*="payloadText"]')).toBeNull();
  });

  it('shows the full payload without Show more in document mode', () => {
    const tail = 'DOCUMENT-TAIL';
    const container = renderToolGroup(
      [
        makeTool({
          toolName: 'mcp__demo__dump',
          rawOutput: `${'x'.repeat(4200)}${tail}`,
        }),
      ],
      {},
      undefined,
      'document',
    );

    expect(container.textContent).toContain(tail);
    expect(container.textContent).not.toContain('Show more');
  });

  it('keeps highlighting for a many-line JSON result within the char budget', () => {
    const items = Array.from({ length: 400 }, (_, i) => ({ id: i }));
    const container = renderToolGroup(
      [
        makeTool({
          toolName: 'mcp__demo__many',
          rawOutput: JSON.stringify(items),
        }),
      ],
      {},
      undefined,
      'document',
    );

    // Pretty-printed, the payload spans well over 1000 lines but stays within
    // the render cap; it must render as a highlighted JSON block, not fall back
    // to the plain-text container.
    expect(container.querySelector('[class*="payloadJson"]')).not.toBeNull();
    expect(container.querySelector('[class*="payloadText"]')).toBeNull();
  });
});

describe('manual toggle vs a pending edit approval', () => {
  function renderToggleable(
    tool: ACPToolCall,
    approval: PermissionRequest | null,
  ) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (next: PermissionRequest | null) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider
              value={{ hostOwnsEditDiffPreview: true }}
            >
              <ToolLine tool={tool} approval={next} />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };
    mounted.push({ root, container });
    render(approval);
    return { container, render };
  }

  it('keeps a row the user opened when the approval lock flips', () => {
    const tool = makeTool({
      toolName: 'Edit',
      status: 'completed',
      rawOutput: 'edited',
    });
    const approval: PermissionRequest = {
      id: 'perm-1',
      toolCallId: tool.callId,
      toolName: 'Edit',
      hasDiffPreview: true,
      content: [],
      options: [],
    };
    const { container, render } = renderToggleable(tool, null);

    const header = container.querySelector<HTMLElement>(
      '[role="button"][aria-expanded]',
    );
    expect(header?.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      header!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(header?.getAttribute('aria-expanded')).toBe('true');

    // An approval arrives and then resolves on the same row. Neither edge may
    // discard the user's manual expansion (#10585 R3-10).
    render(approval);
    render(null);

    expect(
      container
        .querySelector('[role="button"][aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
  });

  it('keeps a row the user collapsed when an approval resolves', () => {
    const tool = makeTool({
      toolName: 'Edit',
      status: 'in_progress',
      content: [
        { type: 'diff', oldText: 'old content', newText: 'new content' },
      ],
    });
    const approval: PermissionRequest = {
      id: 'perm-2',
      toolCallId: tool.callId,
      toolName: 'Edit',
      hasDiffPreview: true,
      content: [],
      options: [],
    };
    const { container, render } = renderToggleable(tool, null);

    // An in-progress edit auto-expands; the user collapses it.
    const header = container.querySelector<HTMLElement>(
      '[role="button"][aria-expanded]',
    );
    expect(header?.getAttribute('aria-expanded')).toBe('true');
    act(() => {
      header!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(header?.getAttribute('aria-expanded')).toBe('false');

    // The approval arrives and resolves without a hand-back: the user's
    // collapse must survive (`!hasApproval` arm of the unlock effect).
    render(approval);
    render(null);

    expect(
      container
        .querySelector('[role="button"][aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
  });
});
