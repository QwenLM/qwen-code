// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonSessionArtifact,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { daemonToolBlockToToolCall } from '../adapters/transcriptToMessages';
import type { ArtifactActionsRenderInfo } from '../customization';
import { WebShellTranscript } from './WebShellTranscript';
import { formatTimestamp } from './MessageTimestamp';

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function block(
  value: Omit<
    DaemonTranscriptBlock,
    'clientReceivedAt' | 'createdAt' | 'updatedAt'
  >,
  timestamp = 1,
): DaemonTranscriptBlock {
  return {
    ...value,
    clientReceivedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  } as DaemonTranscriptBlock;
}

function render(node: ReactNode): {
  container: HTMLElement;
  unmount: () => void;
} {
  const container = document.createElement('div');
  container.style.height = '640px';
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  const entry = { root, container };
  mounted.push(entry);
  return {
    container,
    unmount() {
      const index = mounted.indexOf(entry);
      if (index >= 0) mounted.splice(index, 1);
      act(() => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

describe('WebShellTranscript DOM integration', () => {
  it('renders host actions in read-only mode and ignores artifacts in document mode', () => {
    const workspaceArtifact: DaemonSessionArtifact = {
      id: 'workspace-artifact',
      title: 'report.html',
      kind: 'html',
      storage: 'workspace',
      status: 'available',
      workspacePath: 'report.html',
    } as DaemonSessionArtifact;
    const linkArtifact: DaemonSessionArtifact = {
      id: 'link-artifact',
      title: 'External docs',
      kind: 'link',
      storage: 'external_url',
      status: 'available',
      url: 'https://example.com/docs',
    } as DaemonSessionArtifact;
    const renderActions = vi.fn((info: ArtifactActionsRenderInfo) => (
      <>
        <button type="button">Share {info.artifact.title}</button>
        {info.defaultOpenAction}
      </>
    ));
    const props = {
      language: 'en' as const,
      blocks: [
        block({ id: 'prompt', kind: 'user', text: 'Make a report' }),
        block({ id: 'answer', kind: 'assistant', text: 'Done' }, 2),
      ],
      sourceSessionId: 'saved-session',
      turnArtifacts: new Map([['prompt', [workspaceArtifact, linkArtifact]]]),
      artifact: { renderActions },
    };
    const { container } = render(<WebShellTranscript {...props} />);

    expect(container.textContent).toContain('Share report.html');
    expect(container.querySelector('button:disabled')).toBeNull();
    expect(
      container.querySelector('a[href="https://example.com/docs"]')
        ?.textContent,
    ).toBe('Open');
    expect(renderActions).toHaveBeenCalledWith(
      expect.objectContaining({
        artifact: workspaceArtifact,
        turnId: 'prompt',
        sourceSessionId: 'saved-session',
        canOpen: false,
        open: undefined,
        openBlockedReason: undefined,
        isPreview: true,
        defaultOpenAction: null,
        canDownload: false,
      }),
    );
    expect(renderActions).toHaveBeenCalledWith(
      expect.objectContaining({
        artifact: linkArtifact,
        canOpen: true,
        open: expect.any(Function),
      }),
    );

    renderActions.mockClear();
    const { container: documentContainer } = render(
      <WebShellTranscript {...props} renderMode="document" />,
    );
    expect(documentContainer.textContent).toContain('Make a report');
    expect(documentContainer.textContent).not.toContain('report.html');
    expect(renderActions).not.toHaveBeenCalled();
  });

  function statusBlocks(servers: unknown[], tasks: unknown[]) {
    return [
      block({
        id: 'mcp',
        kind: 'status',
        text:
          'web-shell:mcp-status:v1:' + JSON.stringify({ status: { servers } }),
      }),
      block(
        {
          id: 'tasks',
          kind: 'status',
          text:
            'web-shell:tasks-status:v1:' +
            JSON.stringify({ snapshot: { tasks } }),
        },
        2,
      ),
    ];
  }

  it.each(['readonly', 'document'] as const)(
    'shows saved status without daemon providers in %s mode',
    (renderMode) => {
      const { container } = render(
        <WebShellTranscript
          blocks={statusBlocks(
            [
              { name: 'example-server', mcpStatus: 'connected' },
              { name: 'booting-server', mcpStatus: 'connecting' },
            ],
            // Payload order differs from panel order on purpose: the saved
            // list must render active-first, like the live panel.
            [
              {
                id: 'done',
                kind: 'agent',
                label: 'Finished job',
                status: 'completed',
              },
              {
                id: 'job',
                kind: 'agent',
                label: 'Review docs',
                status: 'running',
              },
            ],
          )}
          renderMode={renderMode}
          language="en"
        />,
      );
      expect(
        Array.from(container.querySelectorAll('li'), (row) => row.textContent),
      ).toEqual([
        'example-server — connected',
        'booting-server — Starting... (first startup may take longer)',
        'Review docs — Running',
        'Finished job — Completed',
      ]);
    },
  );

  it.each(['readonly', 'document'] as const)(
    'shows empty saved status lists without daemon providers in %s mode',
    (renderMode) => {
      const { container } = render(
        <WebShellTranscript
          blocks={statusBlocks([], [])}
          renderMode={renderMode}
          language="en"
        />,
      );
      expect(container.querySelector('ul')).toBeNull();
      expect(container.textContent).toContain('No MCP servers configured.');
      expect(container.textContent).toContain('No tasks currently running');
    },
  );

  it('renders representative transcript blocks without daemon providers', () => {
    const blocks: DaemonTranscriptBlock[] = [
      block({ id: 'u1', kind: 'user', text: 'Inspect the project' }, 1),
      block({ id: 't1', kind: 'thought', text: 'Thinking through it' }, 2),
      block(
        {
          id: 'tool1',
          kind: 'tool',
          toolCallId: 'call1',
          title: 'Read package file',
          toolName: 'read_file',
          status: 'completed',
          preview: { kind: 'file_read', path: 'package.json' },
          rawOutput: 'package contents',
        },
        3,
      ),
      block(
        {
          id: 'agent1',
          kind: 'tool',
          toolCallId: 'agent-call-1',
          title: 'Explore the codebase',
          toolName: 'Task',
          status: 'completed',
          preview: { kind: 'generic' },
          rawInput: { subagent_type: 'Explore', prompt: 'Find the entrypoint' },
          rawOutput: 'Found the entrypoint',
        },
        4,
      ),
      block({ id: 'a1', kind: 'assistant', text: '**Finished** reading.' }, 5),
      block(
        {
          id: 'p1',
          kind: 'status',
          text: `plan: ${JSON.stringify({
            sessionUpdate: 'plan',
            entries: [{ content: 'Verify the design', status: 'in_progress' }],
          })}`,
        },
        6,
      ),
      block({ id: 's1', kind: 'status', text: 'Historical status' }, 7),
      block({ id: 'e1', kind: 'error', text: 'Historical error' }, 8),
      block({ id: 'c1', kind: 'prompt_cancelled' }, 9),
    ];
    const { container } = render(
      <WebShellTranscript
        blocks={blocks}
        collapseCompletedTurns={false}
        language="en"
      />,
    );

    expect(container.textContent).toContain('Inspect the project');
    expect(container.textContent).not.toContain('Thinking through it');
    const thinkingToggle = container.querySelector<HTMLButtonElement>(
      'button[title="Expand thinking"]',
    );
    expect(thinkingToggle).not.toBeNull();
    act(() => thinkingToggle?.click());
    expect(container.textContent).toContain('Thinking through it');
    expect(container.textContent).toContain('Read package file');
    expect(container.textContent).toContain('Explore the codebase');
    expect(container.textContent).toContain('Finished');
    expect(container.textContent).toContain('Verify the design');
    expect(container.textContent).toContain('Historical status');
    expect(container.textContent).toContain('Historical error');
    expect(container.textContent).toContain('Request stopped');
  });

  it('derives task detail from todo_write transcript snapshots', () => {
    const todoSnapshot = (
      id: string,
      status: 'in_progress' | 'completed',
      timestamp: number,
      stats: {
        promptTokens: number;
        cachedTokens: number;
        candidateTokens: number;
        apiTimeMs: number;
      },
    ) =>
      block(
        {
          id,
          kind: 'tool',
          toolCallId: `${id}-call`,
          title: 'Updated Plan',
          toolName: 'todo_write',
          toolKind: 'updated_plan',
          status: 'completed',
          preview: { kind: 'generic' },
          rawOutput: {
            entries: [
              {
                id: 'task-1',
                content: 'Prepare release',
                status,
              },
            ],
            stats,
          },
        },
        timestamp,
      );
    const { container } = render(
      <WebShellTranscript
        blocks={[
          todoSnapshot('todo-start', 'in_progress', 1000, {
            promptTokens: 100,
            cachedTokens: 10,
            candidateTokens: 20,
            apiTimeMs: 500,
          }),
          todoSnapshot('todo-done', 'completed', 5000, {
            promptTokens: 300,
            cachedTokens: 40,
            candidateTokens: 80,
            apiTimeMs: 1500,
          }),
        ]}
        collapseCompletedTurns={false}
        language="en"
      />,
    );

    const summaries = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((button) => button.textContent?.includes('Updated task list'));
    expect(summaries).toHaveLength(1);
    expect(summaries[0].textContent).toContain('2 times');
    act(() => {
      summaries[0].click();
    });
    const completedSnapshot = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((row) => row.textContent?.includes('1/1'))?.parentElement;
    expect(completedSnapshot).not.toBeNull();
    act(() => {
      completedSnapshot?.querySelector<HTMLElement>('[role="button"]')?.click();
    });
    const detailButton = completedSnapshot?.querySelector<HTMLButtonElement>(
      'button[title="Show task detail"]',
    );
    expect(detailButton).not.toBeNull();

    act(() => {
      detailButton?.click();
    });
    const detailText = completedSnapshot?.textContent ?? '';
    expect(detailText).toContain('Tokens');
    expect(detailText).toContain('200');
    expect(detailText).toContain('60');
    expect(detailText).toContain('30');
    expect(detailText).toContain('Time spent');
    expect(detailText).toContain('1.0s');
    expect(detailText).toContain('4.0s');
  });

  it('derives the transition introduced by each plan snapshot', () => {
    const planSnapshot = (
      id: string,
      firstStatus: 'in_progress' | 'completed',
      secondStatus: 'pending' | 'in_progress',
      timestamp: number,
    ) =>
      block(
        {
          id,
          kind: 'status',
          text: `plan: ${JSON.stringify({
            sessionUpdate: 'plan',
            entries: [
              {
                id: 'task-1',
                content: 'Prepare release',
                status: firstStatus,
              },
              {
                id: 'task-2',
                content: 'Run verification',
                status: secondStatus,
              },
            ],
          })}`,
        },
        timestamp,
      );
    const { container } = render(
      <WebShellTranscript
        blocks={[
          planSnapshot('plan-start', 'in_progress', 'pending', 1000),
          planSnapshot('plan-next', 'completed', 'in_progress', 5000),
        ]}
        collapseCompletedTurns={false}
        language="en"
      />,
    );

    const planHeaders = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((button) => button.textContent?.includes('Plan'));
    expect(planHeaders).toHaveLength(2);
    const secondSnapshotText = planHeaders[1].parentElement?.textContent ?? '';
    expect(secondSnapshotText).toContain('Prepare release');
    expect(secondSnapshotText).toContain('Run verification');
  });

  it('omits pending permissions and AskUserQuestion controls', () => {
    const blocks: DaemonTranscriptBlock[] = [
      block({ id: 'u1', kind: 'user', text: 'Before permission' }),
      block({
        id: 'permission',
        kind: 'permission',
        requestId: 'request-1',
        title: 'Choose a deployment target',
        options: [
          { optionId: 'staging', label: 'Staging', raw: {} },
          { optionId: 'production', label: 'Production', raw: {} },
        ],
        toolCall: { toolCallId: 'ask-1', kind: 'think' },
        preview: {
          kind: 'ask_user_question',
          questions: [
            {
              header: 'Target',
              question: 'Where should this deploy?',
              options: [
                { label: 'Staging', raw: {} },
                { label: 'Production', raw: {} },
              ],
              raw: {},
            },
          ],
        },
      }),
    ];
    const { container } = render(<WebShellTranscript blocks={blocks} />);

    expect(container.textContent).toContain('Before permission');
    expect(container.textContent).not.toContain('Where should this deploy?');
    expect(container.textContent).not.toContain('Production');
    expect(container.querySelector('button[type="submit"]')).toBeNull();
  });

  it.each([
    [{ query: 'private' }, true],
    [{ query: 'private', args: '' }, true],
    [{ query: 'private', args: '/private/path' }, false],
    [{ query: 'private', skill: 'private' }, false],
    [{ query: 'private', description: 'note' }, false],
    [{ pattern: 'private' }, false],
    [{ skillQuery: true }, false],
    [undefined, false],
  ] as const)(
    'projects only proven Skill query mode from %j',
    (rawInput, query) => {
      const { blocks } = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        [
          {
            type: 'tool.update',
            toolCallId: 'call',
            toolName: 'skill',
            status: 'completed',
            rawInput,
            title: 'Skill',
            rawOutput: 'private instructions',
          },
        ],
      );
      const [tool] = blocks;
      if (tool?.kind !== 'tool') throw new Error('Expected a tool block');
      const { container } = render(
        <WebShellTranscript
          blocks={[tool]}
          language="en"
          renderMode="document"
          documentExpanded
        />,
      );
      expect(container.innerHTML).not.toMatch(/private|skillQuery/);
      expect(container.textContent?.includes('Skill query')).toBe(query);
      if (!query) return;
      expect(daemonToolBlockToToolCall(tool, true).args).toEqual({
        skillQuery: true,
      });
      for (const reduced of [
        { ...tool, rawInput: undefined },
        { ...tool, rawInput: { query: 'other' } },
        { ...tool, preview: { kind: 'generic' as const } },
      ]) {
        const view = render(
          <WebShellTranscript
            blocks={[reduced]}
            language="en"
            renderMode="document"
          />,
        );
        expect(view.container.textContent).toContain('Skill');
        expect(view.container.innerHTML).not.toMatch(/Skill query|private/);
      }
    },
  );

  it('projects an exported Skill query marker without rawInput or query text', () => {
    const exportedBlock = {
      ...block({
        id: 'exported-skill-query',
        kind: 'tool',
        toolCallId: 'call',
        toolName: 'skill',
        title: 'Skill',
        status: 'completed',
        preview: {
          kind: 'key_value',
          rows: [{ label: 'Query', value: '[redacted]' }],
        },
      }),
      skillQuery: true,
    } as DaemonTranscriptBlock;
    const { container } = render(
      <WebShellTranscript
        blocks={[exportedBlock]}
        language="en"
        renderMode="document"
        documentExpanded
      />,
    );
    expect(container.textContent).toContain('Skill query');
    expect(container.innerHTML).not.toContain('[redacted]');
    expect(container.innerHTML).not.toMatch(/private/);
  });

  it('keeps Skill instructions out of document summaries and details', () => {
    const { blocks } = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        {
          type: 'tool.update',
          toolCallId: 'command',
          toolName: 'Skill',
          status: 'completed',
          title: 'private title',
          rawInput: { skill: 'report', args: 'private argument' },
          rawOutput: 'Executed command: report',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'Respond in French only' },
            },
          ],
        },
      ],
    );
    expect(blocks[0]).toMatchObject({
      resultPreview: { kind: 'text', text: 'Respond in French only' },
    });
    for (const expanded of [false, true]) {
      const { container } = render(
        <WebShellTranscript
          blocks={blocks}
          renderMode="document"
          documentExpanded={expanded}
        />,
      );
      expect(container.innerHTML).not.toMatch(/French|private|Executed/);
      expect(container.textContent).toContain('report');
      expect(container.querySelector('pre')?.textContent).toBe(
        expanded ? 'report' : undefined,
      );
    }
    const { container } = render(<WebShellTranscript blocks={blocks} />);
    expect(container.textContent).toContain('Executed command: report');
    expect(container.innerHTML).not.toMatch(/French|private/);
  });

  it.each(['review', '../private', 'sk-test', undefined])(
    'restores only a valid Skill name from a preview-only document (%s)',
    (skill) => {
      const rows = [{ label: 'args', value: 'private arguments' }];
      if (skill) rows.push({ label: 'skill', value: skill });
      const { container } = render(
        <WebShellTranscript
          renderMode="document"
          blocks={[
            block({
              id: 'skill',
              kind: 'tool',
              toolCallId: 'call',
              toolName: 'skill',
              title: 'private title',
              status: 'completed',
              preview: { kind: 'key_value', rows },
              resultPreview: { kind: 'text', text: 'private instructions' },
            }),
          ]}
        />,
      );
      expect(container.innerHTML).not.toMatch(/private|sk-test/);
      expect(container.querySelector('pre')?.textContent).toBe(
        skill === 'review' ? 'review' : '—',
      );
    },
  );

  it('drops deferred tool_call Skill instructions in document mode without rawInput', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-export',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'tool_call',
            title: 'Tool',
            status: 'completed',
            preview: {
              kind: 'key_value',
              rows: [{ label: 'name', value: 'skill' }],
            },
            resultPreview: {
              kind: 'text',
              text: 'PRIVATE_SKILL_INSTRUCTIONS',
            },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(/PRIVATE_SKILL_INSTRUCTIONS/);
    expect(container.textContent).toContain('Skill');
  });

  it('drops deferred generic-preview Skill instructions', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-generic',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'tool_call',
            title: 'Tool',
            status: 'completed',
            preview: { kind: 'generic', summary: 'Skill' },
            resultPreview: {
              kind: 'text',
              text: 'PRIVATE_SKILL_INSTRUCTIONS',
            },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(/PRIVATE_SKILL_INSTRUCTIONS/);
    expect(container.textContent).toContain('Skill');
  });

  it.each([
    { preview: { kind: 'generic' as const, summary: 'Skills review' } },
    { preview: { kind: 'generic' as const, summary: 'Deferred skill call' } },
    { preview: { kind: 'generic' as const, summary: 'Tool call: skill' } },
    {
      preview: {
        kind: 'key_value' as const,
        rows: [{ label: 'skill', value: 'review' }],
      },
    },
    { preview: { kind: 'generic' as const } },
    { preview: undefined },
  ])('drops deferred Skill instructions for %j', ({ preview }) => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-shape',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'tool_call',
            title: 'Tool',
            status: 'completed',
            ...(preview ? { preview } : {}),
            resultPreview: {
              kind: 'text',
              text: 'PRIVATE_SKILL_INSTRUCTIONS',
            },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(/PRIVATE_SKILL_INSTRUCTIONS/);
  });

  it('restores a generic deferred Skill identifier from rawInput', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-generic-id',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'tool_call',
            title: 'Tool',
            status: 'completed',
            rawInput: {
              name: 'skill',
              arguments: { skill: 'review' },
            },
            preview: { kind: 'generic', summary: 'skill' },
            resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(/PRIVATE_SKILL_BODY/);
    expect(container.textContent).toContain('review');
    expect(container.querySelector('pre')?.textContent).toBe('review');
  });

  it('restores a deferred inner Skill identifier when rawInput is present', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-deferred',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'tool_call',
            title: 'Tool',
            status: 'completed',
            rawInput: {
              name: 'skill',
              arguments: { skill: 'review', args: 'PRIVATE_ARGUMENT' },
            },
            preview: {
              kind: 'key_value',
              rows: [{ label: 'name', value: 'skill' }],
            },
            resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(
      /PRIVATE_ARGUMENT|PRIVATE_SKILL_BODY/,
    );
    expect(container.textContent).toContain('review');
    expect(container.querySelector('pre')?.textContent).toBe('review');
  });

  it('keeps a recognized Skill identifier when an unrelated Query preview row is present', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-query-row',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'tool_call',
            title: 'Tool',
            status: 'completed',
            rawInput: {
              name: 'skill',
              arguments: { skill: 'review', args: 'PRIVATE_ARGUMENT' },
            },
            preview: {
              kind: 'key_value',
              rows: [
                { label: 'Query', value: 'PRIVATE_QUERY' },
                { label: 'name', value: 'skill' },
              ],
            },
            resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(
      /PRIVATE_ARGUMENT|PRIVATE_QUERY|PRIVATE_SKILL_BODY/,
    );
    expect(container.querySelector('pre')?.textContent).toBe('review');
  });

  it('keeps a native Skill identifier with an unrelated Query preview row', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-native-query-row',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'skill',
            title: 'Skill',
            status: 'completed',
            rawInput: { skill: 'review', args: 'PRIVATE_ARGUMENT' },
            preview: {
              kind: 'key_value',
              rows: [
                { label: 'Query', value: 'PRIVATE_QUERY' },
                { label: 'name', value: 'run_shell_command' },
              ],
            },
            resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(
      /PRIVATE_ARGUMENT|PRIVATE_QUERY|PRIVATE_SKILL_BODY/,
    );
    expect(container.querySelector('pre')?.textContent).toBe('review');
  });

  it.each(['skill manifest loader', 'Skills', 'review skill usage'])(
    'does not reclassify ordinary tool %s as Skill',
    (toolName) => {
      const tool = daemonToolBlockToToolCall(
        block({
          id: 'ordinary-tool',
          kind: 'tool',
          toolCallId: 'call',
          toolName,
          title: toolName,
          status: 'completed',
          preview: { kind: 'generic', summary: 'tool' },
          resultPreview: { kind: 'text', text: 'ordinary result' },
        }) as DaemonToolTranscriptBlock,
        true,
      );
      expect(tool.toolName).toBe(toolName);
      expect(tool.rawOutput).toBe('ordinary result');
    },
  );

  it('hides an unproven native Skill identifier when query input and a Query preview row are present', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-native-query-input',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'skill',
            title: 'Skill',
            status: 'completed',
            rawInput: { query: 'PRIVATE_QUERY', skill: 'private' },
            preview: {
              kind: 'key_value',
              rows: [{ label: 'Query', value: 'PRIVATE_QUERY' }],
            },
            resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(
      /PRIVATE_QUERY|PRIVATE_SKILL_BODY|private/,
    );
    expect(container.textContent).toContain('Skill');
  });

  it('restores a native Skill identifier with an unrelated generic preview', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-native-generic',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'skill',
            title: 'Skill',
            status: 'completed',
            rawInput: { skill: 'review', args: 'PRIVATE_ARGUMENT' },
            preview: { kind: 'generic', summary: 'Deferred tool call' },
            resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(
      /PRIVATE_ARGUMENT|PRIVATE_SKILL_BODY/,
    );
    expect(container.querySelector('pre')?.textContent).toBe('review');
  });

  it.each([
    { label: 'no preview', preview: undefined },
    {
      label: 'unrelated generic preview',
      preview: { kind: 'generic' as const, summary: 'Deferred tool call' },
    },
    {
      label: 'unrelated key_value preview',
      preview: {
        kind: 'key_value' as const,
        rows: [{ label: 'name', value: 'run_shell_command' }],
      },
    },
  ])(
    'restores a deferred Skill identifier from rawInput with $label',
    ({ preview }) => {
      const { container } = render(
        <WebShellTranscript
          renderMode="document"
          documentExpanded
          blocks={[
            block({
              id: 'skill-raw-fallback',
              kind: 'tool',
              toolCallId: 'call',
              toolName: 'tool_call',
              title: 'Tool',
              status: 'completed',
              rawInput: {
                name: 'skill',
                arguments: { skill: 'review', args: 'PRIVATE_ARGUMENT' },
              },
              ...(preview ? { preview } : {}),
              resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
            }),
          ]}
        />,
      );
      expect(container.innerHTML).not.toMatch(
        /PRIVATE_ARGUMENT|PRIVATE_SKILL_BODY/,
      );
      expect(container.querySelector('pre')?.textContent).toBe('review');
    },
  );

  it('does not read top-level rawInput skill from a deferred envelope', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-top-level',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'tool_call',
            title: 'Tool',
            status: 'completed',
            rawInput: { skill: 'review' },
            preview: {
              kind: 'key_value',
              rows: [{ label: 'name', value: 'skill' }],
            },
            resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(/PRIVATE_SKILL_BODY/);
    expect(container.textContent).not.toContain('review');
    expect(container.querySelector('pre')?.textContent).toBe('—');
  });

  it('clears a nameless Skill resultPreview and restores its identifier from the skill row', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'nameless-skill',
            kind: 'tool',
            toolCallId: 'call',
            title: 'Tool',
            status: 'completed',
            preview: {
              kind: 'key_value',
              rows: [{ label: 'skill', value: 'review' }],
            },
            resultPreview: {
              kind: 'text',
              text: 'PRIVATE_SKILL_INSTRUCTIONS',
            },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(/PRIVATE_SKILL_INSTRUCTIONS/);
    expect(container.querySelector('pre')?.textContent).toBe('review');
  });

  it('recognizes a deferred Skill envelope from structured arguments.skill without a name', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-inner-only',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'tool_call',
            title: 'Tool',
            status: 'completed',
            rawInput: {
              arguments: { skill: 'review', args: 'PRIVATE_ARGUMENT' },
            },
            preview: { kind: 'generic', summary: 'Deferred tool call' },
            resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(
      /PRIVATE_ARGUMENT|PRIVATE_SKILL_BODY/,
    );
    expect(container.querySelector('pre')?.textContent).toBe('review');
  });

  it('restores a deferred Skill identifier from a labelled rawInput name', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-labelled-name',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'tool_call',
            title: 'Tool',
            status: 'completed',
            rawInput: {
              name: 'Skills review',
              arguments: { skill: 'review' },
            },
            resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(/PRIVATE_SKILL_BODY/);
    expect(container.querySelector('pre')?.textContent).toBe('review');
  });

  it('keeps deferred Skill instructions cleared when a later nameless block merges', () => {
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        documentExpanded
        blocks={[
          block({
            id: 'skill-first',
            kind: 'tool',
            toolCallId: 'call',
            toolName: 'skill',
            title: 'Skill',
            status: 'completed',
            preview: {
              kind: 'key_value',
              rows: [{ label: 'skill', value: 'review' }],
            },
            resultPreview: { kind: 'text', text: 'PRIVATE_SKILL_BODY' },
          }),
          block({
            id: 'nameless-last',
            kind: 'tool',
            toolCallId: 'call',
            status: 'completed',
          }),
        ]}
      />,
    );
    expect(container.innerHTML).not.toMatch(/PRIVATE_SKILL_BODY/);
    expect(container.textContent).toContain('review');
  });

  it('drops output merged into a document call before or after it is named Skill', () => {
    const call = {
      kind: 'tool',
      toolCallId: 'call',
      title: 'Tool',
      status: 'completed',
      preview: {
        kind: 'key_value',
        rows: [{ label: 'skill', value: 'review' }],
      },
    } as const;
    const { container } = render(
      <WebShellTranscript
        renderMode="document"
        blocks={[
          block({
            ...call,
            id: 'first',
            resultPreview: { kind: 'text', text: 'Earlier instructions' },
          }),
          block({ ...call, id: 'last', toolName: 'skill' }),
          block({ id: 'chunk', kind: 'shell', text: 'Shell line' }),
        ]}
      />,
    );
    expect(container.textContent).toContain('review');
    expect(container.textContent).not.toMatch(
      /Earlier instructions|Shell line/,
    );
  });

  it('timestamps each answer at completion even when commands share its tool group', () => {
    const command = {
      type: 'tool.update',
      toolName: 'run_shell_command',
      status: 'completed',
    } as const;
    const question = {
      type: 'tool.update',
      toolName: 'ask_user_question',
      status: 'in_progress',
    } as const;
    const answer = {
      ...question,
      status: 'completed',
      rawOutput: {
        type: 'ask_user_question_answers',
        text: 'Continue',
        answers: [{ question: 'Run this step?', answer: 'Continue' }],
      },
    };
    const { blocks } = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        { ...command, toolCallId: 'cmd-1', serverTimestamp: 1000 },
        { ...question, toolCallId: 'ask-1', serverTimestamp: 2000 },
        { ...answer, toolCallId: 'ask-1', serverTimestamp: 3000 },
        { ...command, toolCallId: 'cmd-2', serverTimestamp: 4000 },
        { ...question, toolCallId: 'ask-2', startedAt: 5000 },
        { ...answer, toolCallId: 'ask-2', durationMs: 2000 },
      ],
      { now: 9000 },
    );
    const { container } = render(<WebShellTranscript blocks={blocks} />);
    const times = container.querySelectorAll(
      '[data-message-chat-actions] > span[aria-hidden="true"]',
    );
    expect(Array.from(times, (el) => el.textContent)).toEqual([
      formatTimestamp(3000),
      formatTimestamp(7000),
    ]);
  });

  it('renders the historical result when AskUserQuestion has a tool block', () => {
    const blocks: DaemonTranscriptBlock[] = [
      block({
        id: 'permission',
        kind: 'permission',
        requestId: 'request-1',
        title: 'Ask user 1 question',
        options: [{ optionId: 'submit', label: 'Submit', raw: {} }],
        toolCall: {
          toolCallId: 'ask-1',
          kind: 'think',
          rawInput: {
            questions: [
              {
                header: 'Target',
                question: 'Where should this deploy?',
                options: [{ label: 'Staging' }, { label: 'Production' }],
              },
            ],
          },
        },
        preview: { kind: 'generic' },
        resolved: 'selected:submit',
      }),
      block(
        {
          id: 'ask-result',
          kind: 'tool',
          toolCallId: 'ask-1',
          title: 'ask_user_question',
          toolName: 'ask_user_question',
          status: 'completed',
          preview: { kind: 'generic' },
          rawOutput: 'User answer: Staging',
        },
        2,
      ),
    ];
    const { container } = render(
      <WebShellTranscript blocks={blocks} collapseCompletedTurns={false} />,
    );

    expect(container.querySelector('[class*="chatBubble"]')).toBeNull();
    const summary = container.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    expect(summary.textContent).toContain('Asked 1 question');
    act(() => summary.click());
    expect(container.textContent).toContain('User answer: Staging');
    expect(container.querySelector('button[type="submit"]')).toBeNull();
  });

  it.each(['readonly', 'document'] as const)(
    'keeps question and multiline answers visible in %s mode',
    (renderMode) => {
      const questions = [
        { header: 'Choice', question: 'Which target?', options: [], raw: {} },
        { header: 'Choice', question: 'Which code?', options: [], raw: {} },
      ];
      const answer = '```ts\nconst value = 1;\nconsole.log(value);\n```';
      const text = `User has provided the following answers:\n\n**Choice**: Staging\n**Choice**: ${answer}`;
      const answers = [
        { question: 'Which target?', answer: 'Staging' },
        { question: 'Which code?', answer },
      ];
      const { container } = render(
        <WebShellTranscript
          renderMode={renderMode}
          blocks={[
            block({ id: 'u1', kind: 'user', text: 'Configure the project' }),
            block(
              {
                id: 'read',
                kind: 'tool',
                toolCallId: 'read-1',
                title: 'read_file',
                toolName: 'read_file',
                status: 'completed',
                preview: { kind: 'file_read', path: 'package.json' },
              },
              2,
            ),
            block(
              {
                id: 'ask',
                kind: 'tool',
                toolCallId: 'ask-1',
                title: 'ask_user_question',
                toolName: 'ask_user_question',
                status: 'completed',
                preview: { kind: 'ask_user_question', questions },
                rawInput: { questions },
                rawOutput: { type: 'ask_user_question_answers', text, answers },
                resultPreview: { kind: 'question_answers', text, answers },
              },
              3,
            ),
            block({ id: 'a1', kind: 'assistant', text: 'Configured.' }, 4),
          ]}
        />,
      );
      const bubble = container.querySelector(
        '[data-transcript-tool-call-id="ask-1"]',
      )!;
      expect(bubble).not.toBeNull();
      expect(
        [...bubble.querySelectorAll('dt')].map((el) => el.textContent),
      ).toEqual(['Which target?', 'Which code?']);
      expect(
        [...bubble.querySelectorAll('dd')].map((el) => el.textContent),
      ).toEqual(['Staging', answer]);
      expect(bubble.querySelector('button')).toBeNull();
      if (renderMode === 'readonly') {
        expect(
          container.querySelector('[data-transcript-tool-call-id="read-1"]'),
        ).toBeNull();
      }
    },
  );

  it.each([undefined, '', '   \n'])(
    'omits empty question bubbles: %s',
    (text) => {
      const { container } = render(
        <WebShellTranscript
          blocks={[
            block({
              id: 'ask',
              kind: 'tool',
              toolCallId: 'ask-1',
              toolName: 'ask_user_question',
              title: 'ask_user_question',
              status: 'completed',
              preview: { kind: 'generic' },
              rawOutput: text,
            }),
          ]}
        />,
      );
      expect(
        container.querySelector('[data-transcript-tool-call-id="ask-1"]'),
      ).toBeNull();
    },
  );

  it.each(['readonly', 'document'] as const)(
    'uses structured partial answers without parsing text in %s mode',
    (renderMode) => {
      const text = 'Display wording can change independently.';
      const answer = 'first\n**B**: embedded';
      const answers = [{ question: 'Question A?', answer }];
      const { container } = render(
        <WebShellTranscript
          renderMode={renderMode}
          blocks={[
            block({
              id: 'ask',
              kind: 'tool',
              toolCallId: 'ask-1',
              title: 'ask_user_question',
              toolName: 'ask_user_question',
              status: 'completed',
              preview: { kind: 'generic' },
              rawInput: { questions: [] },
              rawOutput: { type: 'ask_user_question_answers', text, answers },
              resultPreview: { kind: 'question_answers', text, answers },
            }),
          ]}
        />,
      );
      expect(
        [...container.querySelectorAll('dt')].map((el) => el.textContent),
      ).toEqual(['Question A?']);
      expect(
        [...container.querySelectorAll('dd')].map((el) => el.textContent),
      ).toEqual([answer]);
      expect(container.textContent).not.toContain(text);
    },
  );

  it.each([
    'User declined to answer the questions.',
    'User has provided the following answers:\n\nNo valid answers were provided.',
    'User has provided the following answers:\n\n**Target**: answer\n**Example**: literal answer text',
    'User has provided answers to all questions:\n\n**Target**: answer',
  ])('keeps unstructured results in the left tool display: %s', (text) => {
    const { container } = render(
      <WebShellTranscript
        blocks={[
          block({
            id: 'ask',
            kind: 'tool',
            toolCallId: 'ask-1',
            title: 'ask_user_question',
            toolName: 'ask_user_question',
            status: 'completed',
            preview: { kind: 'generic' },
            rawInput: {
              questions: [{ header: 'Target', question: 'Which target?' }],
            },
            rawOutput: text,
          }),
        ]}
      />,
    );
    expect(container.querySelector('[class*="chatBubble"]')).toBeNull();
    expect(container.querySelector('dl')).toBeNull();
    const summary = container.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    act(() => summary.click());
    expect(container.textContent).toContain(text.split('\n')[0]);
  });

  it.each([
    {
      type: 'ask_user_question_answers',
      text: 'Invalid answer data',
      answers: [{ question: 'A?', answer: 1 }],
    },
    { type: 'ask_user_question_answers', text: 'No answers', answers: [] },
  ])('handles empty or invalid structured answers: $text', (result) => {
    const { container } = render(
      <WebShellTranscript
        blocks={[
          block({
            id: 'ask',
            kind: 'tool',
            toolCallId: 'ask-1',
            title: 'ask_user_question',
            toolName: 'ask_user_question',
            status: 'completed',
            preview: { kind: 'generic' },
            rawOutput: result,
          }),
        ]}
      />,
    );
    expect(container.querySelector('dl')).toBeNull();
    if (result.answers.length) {
      expect(container.querySelector('[class*="chatBubble"]')).toBeNull();
    } else {
      expect(
        container.querySelector('[class*="chatBubble"]')?.textContent,
      ).toBe(result.text);
    }
  });

  it('keeps MessageList turn expansion as a local viewing interaction', () => {
    const { container } = render(
      <WebShellTranscript
        blocks={[
          block({ id: 'u1', kind: 'user', text: 'Collapsed turn' }, 1),
          block({ id: 't1', kind: 'thought', text: 'Hidden reasoning' }, 2),
          block({ id: 'a1', kind: 'assistant', text: 'Final answer' }, 3),
        ]}
      />,
    );
    const toggle = container.querySelector('[data-testid="toggle-u1"]');
    const row = toggle?.closest('[role="button"]');
    expect(row?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Hidden reasoning');

    act(() => {
      row?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(row?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).not.toContain('Hidden reasoning');
    const thinkingToggle = container.querySelector<HTMLButtonElement>(
      'button[title="Expand thinking"]',
    );
    expect(thinkingToggle).not.toBeNull();
    act(() => thinkingToggle?.click());
    expect(container.textContent).toContain('Hidden reasoning');
  });

  it('suppresses session events while preserving their text', () => {
    const sessionEvents: unknown[] = [];
    const onSession = (event: Event) =>
      sessionEvents.push((event as CustomEvent).detail);
    window.addEventListener('qwen:open-session', onSession);
    const { container } = render(
      <WebShellTranscript
        blocks={[
          block({
            id: 'assistant',
            kind: 'assistant',
            text: '[Open child](qwen-session://child-session)',
          }),
          block(
            {
              id: 'goal',
              kind: 'status',
              text: '',
              source: 'goal',
              data: {
                kind: 'set',
                condition: 'All checks pass',
                setAt: 1,
              },
            },
            2,
          ),
        ]}
        collapseCompletedTurns={false}
      />,
    );

    const sessionText = Array.from(container.querySelectorAll('span')).find(
      (element) => element.textContent === 'Open child',
    );
    expect(sessionText).not.toBeUndefined();
    expect(container.querySelector('a[role="button"]')).toBeNull();
    expect(container.textContent).toContain('All checks pass');
    expect(sessionEvents).toEqual([]);
    window.removeEventListener('qwen:open-session', onSession);
  });

  it('mounts a themed scoped portal root and removes it on unmount', () => {
    const { container, unmount } = render(
      <WebShellTranscript blocks={[]} theme="light" language="zh-CN" />,
    );
    const root = container.querySelector<HTMLElement>('[data-web-shell-root]');
    const portal = document.body.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    expect(root?.lang).toBe('zh-CN');
    expect(root?.classList.contains('dark')).toBe(false);
    expect(portal?.dataset.webShellShadcn).toBe('');
    expect(portal?.lang).toBe('zh-CN');
    expect(portal?.classList.contains('dark')).toBe(false);

    unmount();
    expect(
      document.body.querySelector('[data-web-shell-portal-root]'),
    ).toBeNull();
  });

  it('applies dir="rtl" and lang="ar" to both root and portal root for Arabic', () => {
    const { container, unmount } = render(
      <WebShellTranscript blocks={[]} theme="light" language="ar" />,
    );
    const root = container.querySelector<HTMLElement>('[data-web-shell-root]');
    const portal = document.body.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    expect(root?.lang).toBe('ar');
    expect(root?.dir).toBe('rtl');
    expect(portal?.lang).toBe('ar');
    expect(portal?.dir).toBe('rtl');

    unmount();
  });

  it('falls back to the built-in Markdown renderer when customization throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(
      <WebShellTranscript
        blocks={[
          block({
            id: 'assistant',
            kind: 'assistant',
            text: 'Before\n\n```ts\nconst value = 1;\n```\n\nAfter',
          }),
        ]}
        markdown={{
          renderCodeBlock() {
            throw new Error('custom renderer failed');
          },
        }}
      />,
    );
    expect(container.textContent).toContain('Before');
    expect(container.textContent).toContain('const value = 1;');
    expect(container.textContent).toContain('After');
  });
});
