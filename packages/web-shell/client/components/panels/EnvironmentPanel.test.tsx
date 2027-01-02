// @vitest-environment jsdom

import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import { act, Profiler, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { EnvironmentPanel } from './EnvironmentPanel';
import type { SourcesState } from './SourcesSection';
import type {
  SessionDurableScheduledTask,
  SessionScheduledTask,
} from '../../hooks/useSessionScheduledTasks';

vi.mock('../BranchPickerPopover', async () => {
  const { createElement } = await import('react');
  return {
    BranchPickerPopover: ({
      children,
      open,
      onOpenChange,
      side,
      status,
      onOpenPrs,
    }: {
      children: ReactNode;
      open: boolean;
      onOpenChange: (open: boolean) => void;
      side?: string;
      status?: { branch: string | null; operation?: string };
      onOpenPrs?: () => void;
    }) =>
      createElement(
        'div',
        {
          'data-testid': 'branch-picker',
          'data-open': open,
          'data-side': side,
          'data-status-branch': status?.branch ?? undefined,
          'data-status-operation': status?.operation ?? undefined,
          'data-has-open-prs': String(Boolean(onOpenPrs)),
          onClick: () => onOpenChange(true),
        },
        children,
        onOpenPrs
          ? createElement('button', {
              type: 'button',
              'data-testid': 'branch-picker-open-prs',
              onClick: () => onOpenPrs(),
            })
          : null,
      ),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  // The add-source button is hidden by default; enable it for these tests.
  window.history.replaceState({}, '', '/?addSource=1');
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  window.history.replaceState({}, '', '/');
});

function mount(
  props: Partial<Parameters<typeof EnvironmentPanel>[0]> = {},
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <EnvironmentPanel
          workspaceCwd="/work/qwen-code"
          branch="feat/context-panels"
          gitStatus={{
            v: 2,
            workspaceCwd: '/work/qwen-code',
            branch: 'feat/context-panels',
            staged: 1,
            unstaged: 2,
            ahead: 1,
          }}
          tasks={[]}
          onOpenGitDiff={vi.fn()}
          onOpenAgent={vi.fn()}
          onOpenTask={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return container;
}

function toggleSection(view: HTMLElement, label: string): void {
  const button = Array.from(
    view.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
  ).find((candidate) => candidate.textContent?.includes(label));
  act(() => button?.click());
}

const uploadedFiles = [
  {
    type: 'resource' as const,
    attachmentId: 'notes.txt',
    mimeType: 'text/plain',
    size: 5,
  },
  {
    type: 'resource' as const,
    attachmentId: 'historical.html',
    mimeType: 'text/html',
    size: 12,
  },
];

function sourceState(): SourcesState {
  return {
    supported: true,
    sources: [
      {
        id: 'registered',
        title: 'Reference notes',
        kind: 'file',
        locator: { type: 'attachment', attachmentId: 'notes.txt' },
        createdAt: '2026-09-07T00:00:00Z',
        updatedAt: '2026-09-07T00:00:00Z',
      },
      {
        id: 'link',
        title: 'Website',
        kind: 'link',
        locator: { type: 'url', url: 'https://example.com' },
        createdAt: '2026-09-07T00:00:00Z',
        updatedAt: '2026-09-07T00:00:00Z',
      },
    ],
    owner: { isCurrent: () => true },
    revision: 2,
    hydrated: true,
    loading: false,
    error: null,
    refresh: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
  };
}

describe('EnvironmentPanel', () => {
  it('shows supported workspace and Git context', () => {
    const view = mount();

    expect(view.textContent).toContain('qwen-code');
    expect(view.textContent).toContain('feat/context-panels');
    expect(view.textContent).toContain('1 staged');
    expect(view.textContent).toContain('2 modified');
    expect(view.textContent).toContain('1 ahead');

    toggleSection(view, 'Environment');
    expect(view.textContent).not.toContain('qwen-code');
  });

  it('keeps environment context visible when the working tree has no changes', () => {
    const view = mount({
      gitStatus: {
        v: 2,
        workspaceCwd: '/work/qwen-code',
        branch: 'feat/context-panels',
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
      },
    });

    expect(view.textContent).toContain('Environment');
    expect(view.textContent).toContain('Clean');
    expect(view.textContent).toContain('qwen-code');
    expect(view.textContent).toContain('feat/context-panels');
  });

  it('reports unavailable rather than clean when no Git snapshot exists', () => {
    const view = mount({ gitStatus: undefined });

    expect(view.textContent).toContain('Environment');
    expect(view.textContent).toContain('Unavailable');
    expect(view.textContent).not.toContain('Clean');
  });

  it('hands its git status to the branch picker for the action hints', () => {
    const view = mount({
      gitWorkspaceCwd: '/work/qwen-code',
      gitCwd: '/work/qwen-code',
      gitStatus: {
        v: 2,
        workspaceCwd: '/work/qwen-code',
        branch: 'feat/context-panels',
        operation: 'rebase',
        computedAt: 1,
      },
    });

    const picker = view.querySelector('[data-testid="branch-picker"]');
    expect(picker?.getAttribute('data-status-branch')).toBe(
      'feat/context-panels',
    );
    expect(picker?.getAttribute('data-status-operation')).toBe('rebase');
  });

  it('opens the branch actions without dismissing a floating panel', () => {
    const onDismiss = vi.fn();
    const view = mount({
      floating: true,
      gitWorkspaceCwd: '/work/qwen-code',
      gitCwd: '/work/qwen-code',
      onOpenGitCommit: vi.fn(),
      onDismiss,
    });
    const picker = view.querySelector('[data-testid="branch-picker"]');
    const branchButton = Array.from(view.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('feat/context-panels'),
    );

    expect(picker?.getAttribute('data-open')).toBe('false');
    expect(picker?.getAttribute('data-side')).toBe('left');
    act(() => branchButton?.click());
    expect(picker?.getAttribute('data-open')).toBe('true');

    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(onDismiss).not.toHaveBeenCalled();

    toggleSection(view, 'Environment');
    toggleSection(view, 'Environment');
    expect(
      view
        .querySelector('[data-testid="branch-picker"]')
        ?.getAttribute('data-open'),
    ).toBe('false');
  });

  it('forwards onOpenGitPrs to the branch picker action', () => {
    const onOpenGitPrs = vi.fn();
    const view = mount({
      gitWorkspaceCwd: '/work/qwen-code',
      gitCwd: '/work/qwen-code',
      onOpenGitPrs,
    });

    const picker = view.querySelector('[data-testid="branch-picker"]');
    expect(picker?.getAttribute('data-has-open-prs')).toBe('true');
    const prsButton = view.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-open-prs"]',
    );
    expect(prsButton).not.toBeNull();
    act(() => prsButton?.click());
    expect(onOpenGitPrs).toHaveBeenCalledTimes(1);
  });

  it('filters sections through environment-panel items', () => {
    const view = mount({
      items: ['subagents'],
      tasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'Explore code',
          description: 'Inspect the repository',
          status: 'running',
          startTime: 1,
          runtimeMs: 10,
          isBackgrounded: true,
        },
        {
          kind: 'shell',
          id: 'shell-1',
          label: 'Build',
          description: 'Run build',
          status: 'running',
          startTime: 1,
          runtimeMs: 10,
          command: 'npm run build',
          cwd: '/work/qwen-code',
        },
      ],
    });

    expect(view.textContent).toContain('Subagents');
    expect(view.textContent).not.toContain('Environment');
    expect(view.textContent).not.toContain('Background tasks');
  });

  it('dismisses a floating panel when clicking outside', () => {
    const onDismiss = vi.fn();
    const view = mount({ floating: true, onDismiss });

    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(onDismiss).toHaveBeenCalledOnce();

    act(() => {
      view
        .querySelector<HTMLButtonElement>('button[aria-expanded]')
        ?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('lets the header toggle close a floating panel without dismissing first', () => {
    const onDismiss = vi.fn();
    mount({ floating: true, onDismiss });
    const toggle = document.createElement('button');
    toggle.dataset.webShellEnvironmentToggle = '';
    document.body.appendChild(toggle);

    act(() => {
      toggle.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });

    expect(onDismiss).not.toHaveBeenCalled();
    toggle.remove();
  });

  it('shows agent, shell, and monitor task activity', () => {
    const tasks: DaemonSessionTaskStatus[] = [
      {
        kind: 'agent',
        id: 'agent-1',
        label: 'Explore code',
        description: 'Inspect the repository',
        status: 'completed',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
        toolUseId: 'tool-agent-1',
      },
      {
        kind: 'shell',
        id: 'shell-1',
        label: 'Build',
        description: 'Run build',
        status: 'failed',
        startTime: 1,
        runtimeMs: 10,
        command: 'npm run build',
        cwd: '/work/qwen-code',
      },
      {
        kind: 'monitor',
        id: 'monitor-1',
        label: 'Watch server',
        description: 'Development server',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        command: 'npm run dev',
        eventCount: 0,
        lastEventTime: 1,
        droppedLines: 0,
      },
      {
        kind: 'shell',
        id: 'shell-2',
        label: 'Sleep',
        description: 'Wait',
        status: 'cancelled',
        startTime: 1,
        runtimeMs: 10,
        command: 'sleep 300',
        cwd: '/work/qwen-code',
      },
    ];
    const view = mount({ tasks });

    expect(
      view.querySelectorAll('button[aria-expanded="true"] svg'),
    ).toHaveLength(0);
    expect(view.textContent).toContain('Explore code');
    expect(view.textContent).toContain('Run build');
    expect(view.textContent).toContain('Development server');
    const agentItem = Array.from(view.querySelectorAll('ul button')).find(
      (button) => button.textContent?.includes('Explore code'),
    );
    expect(agentItem).toBeDefined();
    expect(agentItem?.firstElementChild?.querySelector('svg')).toBeNull();
    expect(
      agentItem?.querySelector(
        '[data-status="completed"] svg.lucide-circle-check',
      ),
    ).not.toBeNull();
    const completedItem = Array.from(view.querySelectorAll('ul button')).find(
      (button) => button.textContent?.includes('Run build'),
    );
    expect(completedItem).toBeDefined();
    expect(
      completedItem?.querySelector('svg.lucide-square-terminal'),
    ).not.toBeNull();
    expect(completedItem?.querySelector('[title]')?.getAttribute('title')).toBe(
      'Run build\nnpm run build',
    );
    expect(
      completedItem?.querySelector(
        '[data-status="failed"] svg.lucide-circle-x',
      ),
    ).not.toBeNull();
    const monitorItem = Array.from(view.querySelectorAll('ul button')).find(
      (button) => button.textContent?.includes('Development server'),
    );
    expect(monitorItem).toBeDefined();
    expect(
      monitorItem?.querySelector('svg.lucide-square-activity'),
    ).not.toBeNull();
    expect(
      monitorItem?.querySelector(
        '[data-status="running"] [data-running-ring][aria-hidden="true"]',
      ),
    ).not.toBeNull();
    const settledToggle = view.querySelector<HTMLButtonElement>(
      '[data-testid="environment-tasks-settled-toggle"]',
    );
    expect(settledToggle).not.toBeNull();
    act(() => settledToggle?.click());
    const cancelledItem = Array.from(view.querySelectorAll('ul button')).find(
      (button) => button.textContent?.includes('Wait'),
    );
    expect(cancelledItem).toBeDefined();
    expect(
      cancelledItem?.querySelector(
        '[data-status="cancelled"] svg.lucide-circle-stop',
      ),
    ).not.toBeNull();
  });

  it('opens an out-of-band fork without a tool call id', () => {
    const onOpenAgent = vi.fn();
    const task = {
      kind: 'agent' as const,
      id: 'fork-agent-1',
      label: 'fork: Review current changes',
      description: 'Review current changes',
      subagentType: 'fork',
      color: 'purple',
      status: 'running' as const,
      startTime: 1,
      runtimeMs: 10,
      isBackgrounded: true,
    };
    const view = mount({ tasks: [task], onOpenAgent });

    const item = Array.from(
      view.querySelectorAll<HTMLButtonElement>('ul button'),
    ).find((button) => button.textContent?.includes('Review current changes'));

    expect(item?.disabled).toBe(false);
    expect(item?.textContent).not.toContain('fork:');
    expect(item?.querySelector('span')?.textContent).toContain('fork');
    expect(item?.querySelector('[data-agent-color]')).toBeNull();
    act(() => item?.click());
    expect(onOpenAgent).toHaveBeenCalledWith(task);
  });

  it('opens the agent workflow from the subagent section', () => {
    const onOpenAgentWorkflow = vi.fn();
    const view = mount({
      tasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'Reviewer',
          description: 'Review code',
          status: 'completed',
          startTime: 1,
          runtimeMs: 1,
          isBackgrounded: true,
        },
      ],
      onOpenAgentWorkflow,
    });

    const button = view.querySelector<HTMLButtonElement>(
      'button[aria-label="Open agent workflow"]',
    );
    act(() => button?.click());
    expect(onOpenAgentWorkflow).toHaveBeenCalledOnce();
  });

  it('shows the configured subagent color as a leading dot', () => {
    const view = mount({
      agentTasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'Review code',
          description: 'Review code',
          color: 'purple',
          status: 'completed',
          startTime: 1,
          runtimeMs: 10,
          isBackgrounded: false,
        },
      ],
    });

    const color = view.querySelector<HTMLElement>(
      '[data-agent-color="purple"]',
    );
    expect(color).not.toBeNull();
    expect(color?.style.backgroundColor).not.toBe('');
    expect(view.textContent).toContain('Review code');
  });

  it('shows a gray dot when the subagent has no configured color', () => {
    const view = mount({
      agentTasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'Review code',
          description: 'Review code',
          status: 'completed',
          startTime: 1,
          runtimeMs: 10,
          isBackgrounded: false,
        },
      ],
    });

    const color = view.querySelector<HTMLElement>(
      '[data-agent-color="default"]',
    );
    expect(color).not.toBeNull();
    expect(color?.style.backgroundColor).toBe('var(--muted-foreground)');
  });

  it('shows transcript agents when the live tasks snapshot is empty', () => {
    const agentTasks: DaemonSessionTaskStatus[] = [
      {
        kind: 'agent',
        id: 'tool-agent-1',
        label: 'Explore code',
        description: 'Inspect the repository',
        status: 'completed',
        startTime: 1,
        endTime: 2,
        runtimeMs: 1,
        isBackgrounded: false,
        toolUseId: 'tool-agent-1',
      },
    ];
    const view = mount({
      tasks: [],
      agentTasks: agentTasks.filter((task) => task.kind === 'agent'),
    });

    expect(view.textContent).toContain('Explore code');
    expect(view.textContent).toContain('Completed');
  });

  it('numbers agents that have no usable name', () => {
    const agentTasks: DaemonSessionTaskStatus[] = [
      {
        kind: 'agent',
        id: 'agent-1',
        label: 'Agent',
        description: '',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
        toolUseId: 'tool-agent-1',
      },
      {
        kind: 'agent',
        id: 'agent-2',
        label: '',
        description: '',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
        toolUseId: 'tool-agent-2',
      },
    ];
    const view = mount({
      tasks: [],
      agentTasks: agentTasks.filter((task) => task.kind === 'agent'),
    });

    expect(view.textContent).toContain('Agent (1)');
    expect(view.textContent).toContain('Agent (2)');
  });

  it('opens the existing environment actions', () => {
    const onOpenGitDiff = vi.fn();
    const onOpenAgent = vi.fn();
    const onOpenTask = vi.fn();
    const tasks: DaemonSessionTaskStatus[] = [
      {
        kind: 'agent',
        id: 'agent-1',
        label: 'Explore code',
        description: 'Inspect the repository',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
        toolUseId: 'tool-agent-1',
      },
      {
        kind: 'shell',
        id: 'shell-1',
        label: 'Build',
        description: 'Run build',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        command: 'npm run build',
        cwd: '/work/qwen-code',
      },
    ];
    const view = mount({
      tasks,
      onOpenGitDiff,
      onOpenAgent,
      onOpenTask,
    });

    act(() => {
      for (const button of view.querySelectorAll<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      )) {
        button.click();
      }
    });
    act(() => {
      for (const button of view.querySelectorAll<HTMLButtonElement>(
        'ul button',
      )) {
        button.click();
      }
    });

    expect(onOpenAgent).toHaveBeenCalledOnce();
    expect(onOpenTask).toHaveBeenCalledOnce();
  });

  it('lists uploaded images and files under Sources without source support', async () => {
    const onImagePreview = vi.fn();
    const onAttachmentPreview = vi.fn();
    const onReadImage = vi.fn(async () => 'data:image/png;base64,AQID');
    const view = mount({
      attachments: [
        {
          type: 'image',
          attachmentId: 'photo.png',
          mimeType: 'image/png',
          size: 3,
        },
        {
          type: 'resource',
          attachmentId: 'notes.txt',
          mimeType: 'text/plain',
          size: 5,
        },
      ],
      onReadImage,
      onImagePreview,
      onAttachmentPreview,
    });

    const section = view.querySelector('[data-testid="sources-section"]');
    expect(section?.textContent).toContain('Sources');
    expect(section?.textContent).not.toContain('Attachments');
    expect(section?.querySelector('[aria-label="Add source"]')).toBeNull();
    expect(view.textContent).toContain('notes.txt');
    expect(view.querySelector('img')).toBeNull();
    expect(onReadImage).not.toHaveBeenCalled();

    const imageRow = Array.from(view.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('photo.png'),
    );
    await act(async () => imageRow?.click());
    expect(onReadImage).toHaveBeenCalledWith('photo.png');
    expect(onImagePreview).toHaveBeenCalledWith(
      'data:image/png;base64,AQID',
      'photo.png',
      { kind: 'attachment', attachmentId: 'photo.png' },
    );

    const fileRow = Array.from(view.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('notes.txt'),
    );
    act(() => fileRow?.click());
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.txt',
      mimeType: 'text/plain',
      attachmentId: 'notes.txt',
    });
  });

  it('hides the attachments section when the session has none', () => {
    const view = mount();

    expect(view.textContent).not.toContain('Attachments');
    expect(view.textContent).toContain('Artifacts');
  });

  it('does not read an image until its name is clicked', async () => {
    const error = new Error('attachment gone');
    const onReadImage = vi.fn(async () => {
      throw error;
    });
    const onAttachmentPreviewError = vi.fn();
    const view = mount({
      attachments: [
        {
          type: 'image',
          attachmentId: 'photo.png',
          mimeType: 'image/png',
          size: 3,
        },
      ],
      onReadImage,
      onAttachmentPreviewError,
    });

    expect(onReadImage).not.toHaveBeenCalled();
    expect(view.querySelector('img')).toBeNull();

    const imageRow = Array.from(view.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('photo.png'),
    );
    await act(async () => imageRow?.click());
    expect(onAttachmentPreviewError).toHaveBeenCalledWith(error);
  });

  it.each([
    { items: ['sources'] as const },
    { items: ['sources', 'attachments'] as const },
  ])('merges registered and historical files once with $items', ({ items }) => {
    const sources = sourceState();
    const onOpenSource = vi.fn();
    const view = mount({
      sources,
      items,
      attachments: uploadedFiles,
      onOpenSource,
    });
    const section = view.querySelector('[data-testid="sources-section"]');
    expect(
      view.querySelectorAll('[data-testid="sources-section"]'),
    ).toHaveLength(1);
    expect(section?.querySelector('h3')?.textContent).toBe('Sources 3');
    expect(section?.querySelectorAll('li')).toHaveLength(3);
    expect(section?.textContent).toContain('Reference notes');
    expect(section?.textContent).toContain('historical.html');
    const row = section?.querySelector<HTMLButtonElement>(
      '[aria-label="Open source Reference notes"]',
    );
    act(() => row?.click());
    expect(onOpenSource).toHaveBeenCalledWith(sources.sources[0]);
    expect(sources.upsert).not.toHaveBeenCalled();
    expect(section?.querySelector('[aria-label^="Remove"]')).toBeNull();
  });

  it('does not repeat the filename when the registered title matches its location', () => {
    const state = sourceState();
    const view = mount({
      sources: {
        ...state,
        sources: [{ ...state.sources[0]!, title: 'notes.txt' }],
      },
      attachments: uploadedFiles,
    });
    expect(
      view.querySelector('[aria-label="Open source notes.txt"]')?.textContent,
    ).toBe('notes.txt');
  });

  it.each([1, 2, 3])(
    'shows all %i unique sources without an expand or collapse button',
    (count) => {
      const state = sourceState();
      const view = mount({
        sources: { ...state, sources: state.sources.slice(0, count) },
        attachments: count === 3 ? [...uploadedFiles, uploadedFiles[1]!] : [],
      });
      const section = view.querySelector('[data-testid="sources-section"]');

      expect(section?.querySelector('h3')?.textContent).toBe(
        `Sources ${count}`,
      );
      expect(section?.querySelectorAll('li')).toHaveLength(count);
      expect(section?.textContent).not.toContain('View all');
      expect(section?.textContent).not.toContain('Collapse');
    },
  );

  it('expands four unique sources and collapses them back to the first three', () => {
    const view = mount({
      sources: sourceState(),
      attachments: [
        ...uploadedFiles,
        uploadedFiles[1]!,
        {
          type: 'resource',
          attachmentId: 'fourth.txt',
          mimeType: 'text/plain',
          size: 4,
        },
      ],
    });
    const section = view.querySelector('[data-testid="sources-section"]')!;
    const rows = () =>
      Array.from(section.querySelectorAll('li'), (row) => row.textContent);
    const toggle = Array.from(section.querySelectorAll('button')).find(
      (button) => button.textContent === 'View all',
    )!;

    expect(section.querySelector('h3')?.textContent).toBe('Sources 4');
    expect(rows()).toEqual(['Reference notes', 'Website', 'historical.html']);
    expect(toggle).toBeDefined();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    act(() => toggle.click());

    expect(rows()).toEqual([
      'Reference notes',
      'Website',
      'historical.html',
      'fourth.txt',
    ]);
    expect(toggle.textContent).toBe('Collapse');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    act(() => toggle.click());

    expect(rows()).toEqual(['Reference notes', 'Website', 'historical.html']);
    expect(toggle.textContent).toBe('View all');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('bounds the default source title without shortening its location', async () => {
    const state = sourceState();
    const view = mount({ sources: state });
    await act(async () =>
      view
        .querySelector<HTMLButtonElement>('[aria-label="Add source"]')
        ?.click(),
    );
    const location = document.querySelector<HTMLInputElement>(
      'input[placeholder="docs/requirements.md"]',
    )!;
    const path = 'a'.repeat(250);
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(location, path);
      location.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      document
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(state.upsert).toHaveBeenCalledWith({
      title: 'a'.repeat(200),
      locator: { type: 'workspace_file', workspacePath: path },
    });
  });

  it('releases a floating panel after source capability disappears while adding', async () => {
    const state = sourceState();
    const onDismiss = vi.fn();
    const view = mount({ sources: state, floating: true, onDismiss });
    await act(async () =>
      view
        .querySelector<HTMLButtonElement>('[aria-label="Add source"]')
        ?.click(),
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      Array.from(document.querySelectorAll('option')).map(
        (option) => option.value,
      ),
    ).toEqual(['workspace_file', 'url']);
    act(() =>
      root?.render(
        <I18nProvider language="en">
          <EnvironmentPanel
            tasks={[]}
            onOpenTask={vi.fn()}
            sources={{ ...state, supported: false }}
            attachments={uploadedFiles}
            floating
            onDismiss={onDismiss}
          />
        </I18nProvider>,
      ),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() =>
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })),
    );
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'closes the source dialog when hidden (floating=%s)',
    async (floating) => {
      const state = sourceState();
      const onDismiss = vi.fn();
      const view = mount({ sources: state, floating, onDismiss });
      await act(async () =>
        view
          .querySelector<HTMLButtonElement>('[aria-label="Add source"]')!
          .click(),
      );
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      const renderHidden = (hidden: boolean) =>
        act(() =>
          root!.render(
            <I18nProvider language="en">
              <EnvironmentPanel
                tasks={[]}
                onOpenTask={vi.fn()}
                sources={state}
                floating={floating}
                hidden={hidden}
                onDismiss={onDismiss}
              />
            </I18nProvider>,
          ),
        );
      renderHidden(true);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.body.style.pointerEvents).not.toBe('none');
      renderHidden(false);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      act(() =>
        document.body.dispatchEvent(
          new Event('pointerdown', { bubbles: true }),
        ),
      );
      expect(onDismiss).toHaveBeenCalledTimes(floating ? 1 : 0);
    },
  );

  it('keeps the legacy attachments option limited to uploaded files', () => {
    const view = mount({
      sources: sourceState(),
      items: ['attachments'],
      attachments: uploadedFiles,
    });
    const section = view.querySelector('[data-testid="sources-section"]');
    expect(section?.querySelector('h3')?.textContent).toBe('Sources 2');
    expect(section?.textContent).toContain('notes.txt');
    expect(section?.textContent).not.toContain('Reference notes');
    expect(section?.textContent).not.toContain('Website');
    expect(section?.querySelector('[aria-label="Add source"]')).toBeNull();
  });

  it('retains uploaded files after registration is removed without registering them again', () => {
    const sources = sourceState();
    const onAttachmentPreview = vi.fn();
    const view = mount({ sources, attachments: uploadedFiles });
    act(() =>
      root?.render(
        <I18nProvider language="en">
          <EnvironmentPanel
            tasks={[]}
            onOpenTask={vi.fn()}
            sources={{ ...sources, sources: [] }}
            attachments={uploadedFiles}
            onAttachmentPreview={onAttachmentPreview}
          />
        </I18nProvider>,
      ),
    );
    expect(view.textContent).not.toContain('Reference notes');
    expect(view.textContent).toContain('notes.txt');
    const row = view.querySelector<HTMLButtonElement>('[title="notes.txt"]');
    act(() => row?.click());
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.txt',
      mimeType: 'text/plain',
      attachmentId: 'notes.txt',
    });
    expect(sources.upsert).not.toHaveBeenCalled();
  });

  it('keeps either material list visible during partial loading and errors', () => {
    const sources = sourceState();
    const onRetryAttachments = vi.fn();
    const view = mount({
      sources: {
        ...sources,
        loading: true,
        error: 'Source listing unavailable',
      },
      attachments: uploadedFiles,
      attachmentsLoading: true,
      attachmentsError: 'Upload listing unavailable',
      onRetryAttachments,
    });
    expect(view.textContent).toContain('Reference notes');
    expect(view.textContent).toContain('historical.html');
    expect(view.textContent).toContain('Source listing unavailable');
    expect(view.textContent).toContain('Upload listing unavailable');
    expect(view.querySelector('[role="status"]')).toBeNull();
    const alerts = view.querySelectorAll('[role="alert"]');
    act(() => alerts[1]?.querySelector<HTMLButtonElement>('button')?.click());
    expect(onRetryAttachments).toHaveBeenCalledOnce();
  });

  it('lists artifacts in a separate expanded section', () => {
    const onOpenArtifact = vi.fn();
    const view = mount({
      artifacts: [
        {
          id: 'artifact-1',
          kind: 'document',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'Quarterly report',
          workspacePath: 'reports/report.md',
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-08-26T00:00:00.000Z',
          updatedAt: '2026-08-26T00:00:00.000Z',
        },
        {
          id: 'artifact-2',
          kind: 'link',
          storage: 'external_url',
          source: 'tool',
          status: 'available',
          title: 'Table details',
          url: 'https://example.com/orders',
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-08-26T00:00:00.000Z',
          updatedAt: '2026-08-26T00:00:00.000Z',
        },
      ],
      onOpenArtifact,
    });

    expect(view.textContent).toContain('Artifacts');
    expect(view.textContent).toContain('report.md');
    expect(view.textContent).not.toContain('Quarterly report');
    expect(view.textContent).toContain('Table details');
    const row = Array.from(view.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('report.md'),
    );
    expect(row?.getAttribute('title')).toBe('report.md');
    const linkRow = Array.from(view.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Table details'),
    );
    expect(linkRow?.getAttribute('title')).toBe('Table details');
    act(() => row?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('artifact-1');
  });

  it('describes the empty artifacts section', () => {
    const view = mount({ artifacts: [] });

    expect(view.textContent).toContain(
      'Artifacts generated in this session will appear here.',
    );
  });

  it('shows placeholders while attachments and artifacts load', () => {
    const view = mount({
      attachmentsLoading: true,
      artifactsLoading: true,
    });

    expect(view.textContent).toContain('Sources');
    expect(view.textContent).toContain('Artifacts');
    expect(
      view.querySelectorAll('[data-testid="environment-file-list-skeleton"]'),
    ).toHaveLength(2);
  });

  it('renders session scheduled tasks with scope badges and inline controls', () => {
    const onOpenScheduledTask = vi.fn();
    const onToggleScheduledTask = vi.fn();
    const onRunScheduledTask = vi.fn();
    const onDeleteScheduledTask = vi.fn();
    const onCancelSessionScheduledTask = vi.fn();
    const onManageAllScheduledTasks = vi.fn();

    const durableEntry = {
      scope: 'durable' as const,
      id: 'd-1',
      title: 'Nightly report',
      schedulerTimeZone: 'UTC',
      prompt: 'Generate nightly summary',
      cronExpr: '0 9 * * *',
      recurring: true,
      enabled: true,
      createdAt: 1_000,
      lastFiredAt: null,
      nextRunAt: Date.now() + 10 * 60_000,
      gate: null,
      task: {
        id: 'd-1',
        name: 'Nightly report',
        cron: '0 9 * * *',
        prompt: 'Generate nightly summary',
        recurring: true,
        enabled: true,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: Date.now() + 10 * 60_000,
        sessionId: 'session-1',
        sessionMode: 'persistent',
      },
    };
    const sessionEntry = {
      scope: 'session' as const,
      source: 'wakeup' as const,
      id: 'wk-1',
      title: 'Re-check CI run',
      prompt: 'Re-check CI run',
      cronExpr: '@wakeup',
      recurring: false,
      enabled: true as const,
      createdAt: 2_000,
      lastFiredAt: null,
      nextRunAt: Date.now() + 3 * 60_000,
      expiresAt: null,
      task: {
        id: 'wk-1',
        source: 'wakeup' as const,
        cronExpr: '@wakeup',
        prompt: 'Re-check CI run',
        recurring: false,
        createdAt: 2_000,
        expiresAt: null,
        lastFiredAt: null,
        nextRunAt: Date.now() + 3 * 60_000,
      },
    };

    const view = mount({
      scheduledTasks: [durableEntry, sessionEntry],
      onOpenScheduledTask,
      onToggleScheduledTask,
      onRunScheduledTask,
      onDeleteScheduledTask,
      onCancelSessionScheduledTask,
      onManageAllScheduledTasks,
    });

    const section = view.querySelector(
      '[data-testid="environment-scheduled-tasks-section"]',
    );
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain('Nightly report');
    expect(section?.textContent).toContain(
      'Daily at 09:00 (Schedule timezone UTC)',
    );
    expect(section?.textContent).toContain('Persistent');
    expect(section?.textContent).toContain('Re-check CI run');
    expect(section?.textContent).toContain('Loop');

    const disableBtn = section?.querySelector<HTMLButtonElement>(
      'button[aria-label="Disable"]',
    );
    const runBtn = section?.querySelector<HTMLButtonElement>(
      'button[aria-label="Run now"]',
    );
    const deleteBtn = section?.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete"]',
    );
    const stopBtn = section?.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop"]',
    );
    const manageAllBtn = Array.from(
      section?.querySelectorAll('button') ?? [],
    ).find((btn) => btn.textContent === 'Manage all');
    const confirmDelete = vi.spyOn(window, 'confirm').mockReturnValue(true);

    act(() => {
      disableBtn?.click();
      runBtn?.click();
      deleteBtn?.click();
      stopBtn?.click();
      manageAllBtn?.click();
    });

    expect(onToggleScheduledTask).toHaveBeenCalledWith(durableEntry);
    expect(onRunScheduledTask).toHaveBeenCalledWith(durableEntry);
    expect(confirmDelete).toHaveBeenCalledOnce();
    expect(onDeleteScheduledTask).toHaveBeenCalledWith(durableEntry);
    expect(onCancelSessionScheduledTask).toHaveBeenCalledWith(sessionEntry);
    expect(onManageAllScheduledTasks).toHaveBeenCalledOnce();
  });

  it('routes same-id cron and wakeup Stop buttons to their own source', async () => {
    const makeEntry = (source: 'cron' | 'wakeup') => {
      const title = source === 'cron' ? 'Cron row' : 'Wakeup row';
      const cronExpr = source === 'cron' ? '0 9 * * *' : '@wakeup';
      const recurring = source === 'cron';
      return {
        scope: 'session' as const,
        source,
        id: 'shared-environment-task',
        title,
        prompt: title,
        cronExpr,
        recurring,
        enabled: true as const,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: null,
        expiresAt: null,
        task: {
          id: 'shared-environment-task',
          source,
          cronExpr,
          prompt: title,
          recurring,
          createdAt: 1_000,
          expiresAt: null,
          lastFiredAt: null,
          nextRunAt: null,
        },
      };
    };
    const entries = [makeEntry('cron'), makeEntry('wakeup')];
    const onCancelSessionScheduledTask = vi.fn();
    const view = mount({
      scheduledTasks: entries,
      scheduledTasksOwnerSessionId: 'session-1',
      onCancelSessionScheduledTask,
    });
    const rows = Array.from(
      view.querySelectorAll<HTMLElement>(
        '[data-testid="environment-scheduled-task"]',
      ),
    );
    expect(rows).toHaveLength(2);

    for (const [index, entry] of entries.entries()) {
      const row = rows.find((candidate) =>
        candidate.textContent?.includes(entry.title),
      );
      const stop = row?.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop"]',
      );
      expect(row).toBeDefined();
      expect(stop).not.toBeNull();
      await act(async () => {
        stop?.click();
        await Promise.resolve();
      });
      expect(onCancelSessionScheduledTask).toHaveBeenNthCalledWith(
        index + 1,
        entry,
      );
    }
  });

  it('does not restore focus into a replacement session', () => {
    const entry = {
      scope: 'session' as const,
      source: 'wakeup' as const,
      id: 'wakeup-old-owner',
      title: 'Old session wakeup',
      prompt: 'Old session wakeup',
      cronExpr: '@wakeup',
      recurring: false,
      enabled: true as const,
      createdAt: 1_000,
      lastFiredAt: null,
      nextRunAt: 60_000,
      expiresAt: null,
      task: {
        id: 'wakeup-old-owner',
        source: 'wakeup' as const,
        cronExpr: '@wakeup',
        prompt: 'Old session wakeup',
        recurring: false,
        createdAt: 1_000,
        expiresAt: null,
        lastFiredAt: null,
        nextRunAt: 60_000,
      },
    };
    const receiver = document.createElement('button');
    receiver.textContent = 'New session';
    document.body.appendChild(receiver);
    const onCancelSessionScheduledTask = vi.fn(() => {
      receiver.focus();
      root!.render(
        <I18nProvider language="en">
          <EnvironmentPanel
            tasks={[]}
            scheduledTasks={[]}
            scheduledTasksOwnerSessionId="session-b"
            onOpenTask={vi.fn()}
            onCancelSessionScheduledTask={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const view = mount({
      scheduledTasks: [entry],
      scheduledTasksOwnerSessionId: 'session-a',
      onCancelSessionScheduledTask,
    });
    const stop = view.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop"]',
    );
    expect(stop).not.toBeNull();
    act(() => {
      stop!.focus();
      stop!.click();
    });
    expect(document.activeElement).toBe(receiver);
    receiver.remove();
  });

  it.each(['durable', 'session'] as const)(
    'does not restore focus later after a failed %s removal',
    async (scope) => {
      const entry: SessionScheduledTask =
        scope === 'durable'
          ? {
              scope,
              id: 'durable-failed-removal',
              title: 'Failed durable removal',
              prompt: 'Do not steal focus',
              cronExpr: '0 9 * * *',
              recurring: true,
              enabled: true,
              createdAt: 1_000,
              lastFiredAt: null,
              nextRunAt: null,
              gate: null,
              workspaceId: 'ws-1',
              task: {
                id: 'durable-failed-removal',
                name: 'Failed durable removal',
                cron: '0 9 * * *',
                prompt: 'Do not steal focus',
                recurring: true,
                enabled: true,
                createdAt: 1_000,
                lastFiredAt: null,
                nextRunAt: null,
                sessionId: 'session-1',
                sessionMode: 'persistent',
              },
            }
          : {
              scope,
              source: 'cron',
              id: 'session-failed-removal',
              title: 'Failed session stop',
              prompt: 'Do not steal focus',
              cronExpr: '0 9 * * *',
              recurring: true,
              enabled: true,
              createdAt: 1_000,
              lastFiredAt: null,
              nextRunAt: null,
              expiresAt: null,
              task: {
                id: 'session-failed-removal',
                source: 'cron',
                cronExpr: '0 9 * * *',
                prompt: 'Do not steal focus',
                recurring: true,
                enabled: true,
                createdAt: 1_000,
                lastFiredAt: null,
                nextRunAt: null,
                expiresAt: null,
              },
            };
      const onDeleteScheduledTask = vi
        .fn()
        .mockRejectedValue(new Error('delete failed'));
      const onCancelSessionScheduledTask = vi.fn().mockResolvedValue(false);
      const view = mount({
        workspaceCwd: '/work/qwen-code',
        scheduledTasks: [entry],
        scheduledTasksOwnerSessionId: 'session-1',
        onDeleteScheduledTask,
        onCancelSessionScheduledTask,
      });
      const receiver = document.createElement('button');
      receiver.textContent = 'External receiver';
      document.body.appendChild(receiver);
      if (scope === 'durable') {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
      }
      const label = scope === 'durable' ? 'Delete' : 'Stop';
      const action = view.querySelector<HTMLButtonElement>(
        `[data-testid="environment-scheduled-task"] button[aria-label="${label}"]`,
      );
      expect(action).not.toBeNull();
      await act(async () => {
        action!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      receiver.focus();
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <EnvironmentPanel
              tasks={[]}
              workspaceCwd="/work/qwen-code"
              scheduledTasks={[]}
              scheduledTasksOwnerSessionId="session-1"
              onOpenTask={vi.fn()}
              onDeleteScheduledTask={onDeleteScheduledTask}
              onCancelSessionScheduledTask={onCancelSessionScheduledTask}
            />
          </I18nProvider>,
        );
      });
      expect(document.activeElement).toBe(receiver);
      receiver.remove();
    },
  );

  it('waits for cancellation confirmation before restoring focus on natural removal', async () => {
    const entry: SessionScheduledTask = {
      scope: 'session',
      source: 'cron',
      id: 'pending-session-removal',
      title: 'Pending cancellation',
      prompt: 'Wait for confirmation',
      cronExpr: '0 9 * * *',
      recurring: true,
      enabled: true,
      createdAt: 1_000,
      lastFiredAt: null,
      nextRunAt: null,
      expiresAt: null,
      task: {
        id: 'pending-session-removal',
        source: 'cron',
        cronExpr: '0 9 * * *',
        prompt: 'Wait for confirmation',
        recurring: true,
        enabled: true,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: null,
        expiresAt: null,
      },
    };
    const pending = Promise.withResolvers<boolean>();
    const onCancelSessionScheduledTask = vi.fn(() => pending.promise);
    const view = mount({
      workspaceCwd: '/work/qwen-code',
      scheduledTasks: [entry],
      scheduledTasksOwnerSessionId: 'session-1',
      onCancelSessionScheduledTask,
    });
    const receiver = document.createElement('button');
    receiver.textContent = 'External receiver';
    document.body.appendChild(receiver);
    const stop = view.querySelector<HTMLButtonElement>(
      '[data-testid="environment-scheduled-task"] button[aria-label="Stop"]',
    );
    expect(stop).not.toBeNull();
    act(() => stop!.click());
    receiver.focus();
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <EnvironmentPanel
            tasks={[]}
            workspaceCwd="/work/qwen-code"
            scheduledTasks={[]}
            scheduledTasksOwnerSessionId="session-1"
            onOpenTask={vi.fn()}
            onCancelSessionScheduledTask={onCancelSessionScheduledTask}
          />
        </I18nProvider>,
      );
    });
    expect(document.activeElement).toBe(receiver);
    await act(async () => {
      pending.resolve(false);
      await pending.promise;
    });
    expect(document.activeElement).toBe(receiver);
    receiver.remove();
  });

  it.each([true, undefined])(
    'keeps a predictable focus target after deletion resolves with %s',
    async (succeeded) => {
      const firstTask: SessionDurableScheduledTask = {
        scope: 'durable',
        id: 'd-1',
        title: 'First report',
        prompt: 'Generate the first report',
        cronExpr: '0 9 * * *',
        recurring: true,
        enabled: true,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: null,
        gate: null,
        workspaceId: 'ws-1',
        task: {
          id: 'd-1',
          name: 'First report',
          cron: '0 9 * * *',
          prompt: 'Generate the first report',
          recurring: true,
          enabled: true,
          createdAt: 1_000,
          lastFiredAt: null,
          nextRunAt: null,
          sessionId: 'session-1',
          sessionMode: 'persistent',
        },
      };
      let scheduledTasks: SessionScheduledTask[] = [
        firstTask,
        { ...firstTask, id: 'd-2', title: 'Second report' },
      ];
      const onDeleteScheduledTask = vi.fn(
        (entry: SessionDurableScheduledTask) => {
          scheduledTasks = scheduledTasks.filter(
            (task) => task.id !== entry.id,
          );
          root!.render(
            <I18nProvider language="en">
              <EnvironmentPanel
                tasks={[]}
                workspaceCwd="/work/qwen-code"
                scheduledTasks={scheduledTasks}
                scheduledTasksOwnerSessionId="session-1"
                onOpenTask={vi.fn()}
                onDeleteScheduledTask={onDeleteScheduledTask}
                onOpenScheduledTask={vi.fn()}
              />
            </I18nProvider>,
          );
          return succeeded;
        },
      );
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      const view = mount({
        workspaceCwd: '/work/qwen-code',
        scheduledTasks,
        scheduledTasksOwnerSessionId: 'session-1',
        onDeleteScheduledTask,
        onOpenScheduledTask: vi.fn(),
      });
      const firstDelete = view.querySelector<HTMLButtonElement>(
        '[data-testid="environment-scheduled-task"] button[aria-label="Delete"]',
      );
      expect(firstDelete).not.toBeNull();
      act(() => firstDelete!.focus());
      expect(document.activeElement).toBe(firstDelete);
      await act(async () => firstDelete!.click());

      const remainingTask = view.querySelector(
        '[data-testid="environment-scheduled-task"]',
      );
      expect(remainingTask?.textContent).toContain('Second report');
      expect(document.activeElement).toBe(
        remainingTask?.querySelector('button'),
      );

      const lastDelete = remainingTask?.querySelector<HTMLButtonElement>(
        'button[aria-label="Delete"]',
      );
      expect(lastDelete).not.toBeNull();
      await act(async () => lastDelete!.click());
      expect(
        view.querySelectorAll('[data-testid="environment-scheduled-task"]'),
      ).toHaveLength(0);
      expect(document.activeElement).toBe(
        view.querySelector('[data-testid="environment-panel"]'),
      );
    },
  );

  it('scrolls on a new focus nonce only, and does not leak wakeup internals', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T08:00:00Z'));
    const scrollIntoView = vi.fn();
    const previousDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollIntoView',
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const scheduledTasks = [
      {
        scope: 'session' as const,
        source: 'wakeup' as const,
        id: 'wakeup-1',
        title: 'Check deployment again',
        prompt: 'Check deployment again',
        cronExpr: '@wakeup',
        recurring: false,
        enabled: true as const,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: Date.now(),
        expiresAt: null,
        task: {
          id: 'wakeup-1',
          source: 'wakeup' as const,
          cronExpr: '@wakeup',
          prompt: 'Check deployment again',
          recurring: false,
          createdAt: 1_000,
          expiresAt: null,
          lastFiredAt: null,
          nextRunAt: Date.now(),
          enabled: true,
        },
      },
    ];
    const view = (focusScheduledTasksNonce: number) => (
      <I18nProvider language="en">
        <EnvironmentPanel
          tasks={[]}
          scheduledTasks={scheduledTasks}
          focusScheduledTasksNonce={focusScheduledTasksNonce}
          onOpenTask={() => {}}
        />
      </I18nProvider>
    );
    try {
      act(() => {
        root.render(view(1));
      });
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Runs once');
      expect(container.textContent).not.toContain('Next in Due now');
      const entry = container.querySelector(
        '[data-testid="environment-scheduled-task"]',
      );
      const titles = Array.from(entry?.querySelectorAll('[title]') ?? []).map(
        (element) => element.getAttribute('title'),
      );
      expect(titles.every((title) => !title?.includes('@wakeup'))).toBe(true);

      act(() => {
        root.render(view(2));
      });
      expect(scrollIntoView).toHaveBeenCalledOnce();

      act(() => root.unmount());
      const remounted = createRoot(container);
      act(() => {
        remounted.render(view(2));
      });
      expect(scrollIntoView).toHaveBeenCalledOnce();
      act(() => remounted.unmount());
    } finally {
      act(() => {
        if (root) root.unmount();
      });
      if (previousDescriptor) {
        Object.defineProperty(
          HTMLElement.prototype,
          'scrollIntoView',
          previousDescriptor,
        );
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
      vi.useRealTimers();
    }
  });

  it.each([
    { items: ['environment'] as const, expectTicks: false },
    { items: ['environment', 'scheduledTasks'] as const, expectTicks: true },
  ])(
    'only subscribes to the 1 Hz countdown clock when scheduledTasks is in items (expectTicks=$expectTicks)',
    ({ items, expectTicks }) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-27T00:00:00Z'));
      let renders = 0;
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      const futureEntry: SessionScheduledTask = {
        scope: 'session',
        id: 'hidden-countdown',
        source: 'cron',
        title: 'Hidden countdown',
        prompt: 'tick',
        cronExpr: '*/5 * * * *',
        recurring: true,
        enabled: true,
        createdAt: Date.now() - 10_000,
        expiresAt: null,
        lastFiredAt: null,
        nextRunAt: Date.now() + 60_000,
      };
      try {
        act(() => {
          root.render(
            <I18nProvider language="en">
              <Profiler
                id="env-countdown"
                onRender={() => {
                  renders += 1;
                }}
              >
                <EnvironmentPanel
                  tasks={[]}
                  items={[...items]}
                  workspaceCwd="/work/qwen-code"
                  scheduledTasks={[futureEntry]}
                  onOpenTask={() => {}}
                />
              </Profiler>
            </I18nProvider>,
          );
        });
        const initialRenders = renders;
        act(() => {
          vi.advanceTimersByTime(2_500);
        });
        if (expectTicks) {
          expect(renders).toBeGreaterThan(initialRenders);
        } else {
          expect(renders).toBe(initialRenders);
        }
      } finally {
        act(() => root.unmount());
        container.remove();
        vi.useRealTimers();
      }
    },
  );

  it('does not yank focus back from an outside node focused while deletion awaits resolution', async () => {
    const firstTask: SessionDurableScheduledTask = {
      scope: 'durable',
      id: 'd-focus-outside',
      title: 'Slow delete task',
      prompt: 'Slow delete task',
      cronExpr: '0 9 * * *',
      recurring: true,
      enabled: true,
      createdAt: 1_000,
      lastFiredAt: null,
      nextRunAt: null,
      gate: null,
      workspaceId: 'ws-1',
      task: {
        id: 'd-focus-outside',
        name: 'Slow delete task',
        cron: '0 9 * * *',
        prompt: 'Slow delete task',
        recurring: true,
        enabled: true,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: null,
        sessionId: 'session-1',
        sessionMode: 'persistent',
      },
    };
    let resolveDelete!: (value: boolean) => void;
    const pendingDelete = new Promise<boolean>((resolve) => {
      resolveDelete = resolve;
    });
    const onDeleteScheduledTask = vi.fn(() => pendingDelete);
    const outsideInput = document.createElement('textarea');
    document.body.appendChild(outsideInput);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderTasks = (tasks: SessionScheduledTask[]) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <EnvironmentPanel
              tasks={[]}
              workspaceCwd="/work/qwen-code"
              scheduledTasks={tasks}
              scheduledTasksOwnerSessionId="session-1"
              onOpenTask={() => {}}
              onDeleteScheduledTask={onDeleteScheduledTask}
            />
          </I18nProvider>,
        );
      });
    try {
      renderTasks([firstTask]);
      const deleteBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Delete"]',
      );
      expect(deleteBtn).not.toBeNull();
      act(() => {
        deleteBtn!.focus();
        deleteBtn!.click();
      });
      // User moves focus to the composer while the daemon round trip is in flight.
      outsideInput.focus();
      expect(document.activeElement).toBe(outsideInput);

      await act(async () => {
        resolveDelete(true);
        await pendingDelete;
      });
      renderTasks([]);
      expect(document.activeElement).toBe(outsideInput);
    } finally {
      act(() => root.unmount());
      container.remove();
      outsideInput.remove();
    }
  });
});

describe('EnvironmentPanel sub-sessions', () => {
  function launch(
    overrides: Partial<DaemonSessionSubSessionTaskStatus> = {},
  ): DaemonSessionSubSessionTaskStatus {
    return {
      kind: 'session',
      id: 'sub-1',
      sessionId: 'child-1',
      workspaceCwd: '/work/qwen-code',
      label: 'Investigate the flake',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      byPerson: false,
      ...overrides,
    };
  }

  function subSessionRows(view: HTMLElement): HTMLButtonElement[] {
    return Array.from(
      view.querySelectorAll<HTMLButtonElement>(
        'button[data-testid="environment-sub-session"]',
      ),
    );
  }

  // The composer chip drops a launch as soon as it settles, so the panel is
  // the only place a finished sub-session stays reachable.
  it('keeps a settled sub-session listed and opens it on click', () => {
    const onOpenSubSession = vi.fn();
    const settled = launch({ status: 'completed', endTime: 5 });
    const view = mount({
      subSessions: [settled],
      onOpenSubSession,
    });

    expect(view.textContent).toContain('Sub-sessions');
    expect(view.textContent).toContain('Investigate the flake');
    expect(view.textContent).toContain('Completed');
    const rows = subSessionRows(view);
    expect(rows).toHaveLength(1);
    act(() => rows[0]!.click());
    expect(onOpenSubSession).toHaveBeenCalledWith(settled);
  });

  it('renders no section without launches', () => {
    expect(mount({ subSessions: [] }).textContent).not.toContain(
      'Sub-sessions',
    );
  });

  it('renders no section when the host omits the item', () => {
    const view = mount({ subSessions: [launch()], items: ['subagents'] });

    expect(view.textContent).not.toContain('Sub-sessions');
    expect(subSessionRows(view)).toHaveLength(0);
  });

  it('names a remote or foreign-workspace launch, not a local one', () => {
    const view = mount({
      workspaceCwd: '/work/qwen-code/.qwen/worktrees/wt-1',
      subSessionWorkspaceCwd: '/work/qwen-code',
      subSessions: [
        launch(),
        launch({
          id: 'sub-2',
          workspaceCwd: '/work/other-repo',
          label: 'Cross workspace',
        }),
        launch({
          id: 'sub-3',
          daemonLink: 'devbox',
          workspaceCwd: '/remote/repo',
          label: 'Remote launch',
        }),
      ],
    });

    const tags = Array.from(
      view.querySelectorAll<HTMLElement>(
        '[data-testid="environment-sub-session-location"]',
      ),
    ).map((tag) => tag.textContent);
    expect(tags).toEqual(['other-repo', 'devbox']);
  });

  // With no workspace of its own the panel cannot tell "beside this session"
  // from "elsewhere", so it names nothing rather than badging every launch.
  it('names no local location when the panel has no workspace of its own', () => {
    const view = mount({
      workspaceCwd: undefined,
      subSessions: [
        launch(),
        launch({
          id: 'sub-2',
          workspaceCwd: '/work/other-repo',
          label: 'Cross workspace',
        }),
        launch({
          id: 'sub-3',
          daemonLink: 'devbox',
          workspaceCwd: '/remote/repo',
          label: 'Remote launch',
        }),
      ],
    });

    expect(
      Array.from(
        view.querySelectorAll<HTMLElement>(
          '[data-testid="environment-sub-session-location"]',
        ),
      ).map((tag) => tag.textContent),
    ).toEqual(['devbox']);
  });

  it('reports an unspecified input wait without assuming a question', () => {
    const view = mount({
      subSessions: [launch({ waitingForInput: true })],
    });

    expect(view.textContent).toContain('User input needed');
    expect(subSessionRows(view)[0]?.textContent).not.toContain('Running');
  });

  it('ignores a stale waiting flag once the sub-session has settled', () => {
    const view = mount({
      subSessions: [
        launch({ status: 'completed', endTime: 5, waitingForInput: true }),
      ],
    });

    expect(view.textContent).toContain('Completed');
    expect(view.textContent).not.toContain('User input needed');
  });

  it('falls back to the short session id when the launch label is blank', () => {
    const view = mount({
      subSessions: [launch({ sessionId: 'abcdef123456', label: '   ' })],
    });

    expect(subSessionRows(view)[0]?.textContent).toContain('abcdef12');
  });

  it('disables rows when the host offers no way to open them', () => {
    const view = mount({ subSessions: [launch()] });

    expect(subSessionRows(view)[0]?.disabled).toBe(true);
  });

  it('exposes the Session Overview shortcut in the sub-sessions header when available', () => {
    const onOpenSubSessionsOverview = vi.fn();
    const view = mount({
      subSessions: [launch()],
      onOpenSubSessionsOverview,
    });

    const button = view.querySelector<HTMLButtonElement>(
      '[data-testid="environment-sub-sessions-open-overview"]',
    );
    expect(button).not.toBeNull();
    act(() => button!.click());
    expect(onOpenSubSessionsOverview).toHaveBeenCalledWith(button);
  });
});
