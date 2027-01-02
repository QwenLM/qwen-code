// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionWorkflowTasksStatus,
  DaemonSessionWorkflowTaskStatus,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

type DaemonSessionTasksStatus = DaemonSessionWorkflowTasksStatus;

const {
  actionsMock,
  connectionMock,
  getTasksMock,
  getWorkflowTasksMock,
  refreshCommandsMock,
  runSavedWorkflowMock,
  readSavedWorkflowMock,
} = vi.hoisted(() => {
  // Two distinct mocks on purpose: aliasing them hid which route the page
  // binds, and the legacy getTasks route returns no workflow tasks at all
  // (buildSessionTasksStatus without includeWorkflows), so a flip to it
  // empties every tab in production while the suite stays green.
  const getTasks = vi.fn();
  const getWorkflowTasks = vi.fn();
  const refreshCommands = vi.fn();
  const runSavedWorkflow = vi.fn();
  const readSavedWorkflow = vi.fn();
  return {
    getTasksMock: getTasks,
    getWorkflowTasksMock: getWorkflowTasks,
    refreshCommandsMock: refreshCommands,
    runSavedWorkflowMock: runSavedWorkflow,
    readSavedWorkflowMock: readSavedWorkflow,
    actionsMock: {
      saveWorkflowCopy: vi.fn(),
      getTasks,
      getWorkflowTasks,
      refreshCommands,
      runSavedWorkflow,
      readSavedWorkflow,
      cancelTask: vi.fn(),
      controlWorkflowTask: vi.fn(),
    },
    connectionMock: {
      status: 'connected',
      sessionId: 'session-1' as string | undefined,
      supportedCommands: {
        v: 1 as const,
        sessionId: 'session-1',
        availableCommands: [],
        availableSkills: [],
        workflowToolFeatures: { saveCopy: true },
        savedWorkflows: [] as Array<{
          name: string;
          source: 'project' | 'user' | 'extension';
        }>,
      },
    },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => actionsMock,
  useConnection: () => connectionMock,
}));

const { WorkflowRunsPage } = await import('./WorkflowRunsPage');
const { clearWorkflowDrafts } = await import('./WorkflowScriptEditor');
const createViaChatMock = vi.fn();
const workflowRunStartedMock = vi.fn();

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  connectionMock.sessionId = 'session-1';
  connectionMock.supportedCommands.sessionId = 'session-1';
  connectionMock.supportedCommands.workflowToolFeatures.saveCopy = true;
  connectionMock.supportedCommands.savedWorkflows = [];
  getTasksMock.mockReset();
  getWorkflowTasksMock.mockReset();
  actionsMock.controlWorkflowTask.mockReset();
  actionsMock.cancelTask.mockReset();
  actionsMock.saveWorkflowCopy.mockReset();
  clearWorkflowDrafts();
  refreshCommandsMock.mockReset();
  runSavedWorkflowMock.mockReset();
  readSavedWorkflowMock.mockReset();
  createViaChatMock.mockReset();
  workflowRunStartedMock.mockReset();
  refreshCommandsMock.mockResolvedValue(undefined);
  runSavedWorkflowMock.mockResolvedValue({ started: true });
});

function workflowTask(
  id: string,
  label: string,
  overrides: Partial<DaemonSessionWorkflowTaskStatus> = {},
): DaemonSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id,
    workflowName: label,
    label,
    description: label,
    status: 'running',
    startTime: 1_000,
    runtimeMs: 5_000,
    isBackgrounded: true,
    currentPhase: 'Inspect',
    phaseVisits: [
      {
        id: `${id}-phase`,
        index: 0,
        title: 'Inspect',
        startedAt: 1_000,
      },
    ],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    pendingApprovals: [],
    ...overrides,
  };
}

function agentTask(): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id: 'agent-1',
    label: 'ordinary-agent',
    description: 'Not a workflow',
    status: 'running',
    startTime: 2_000,
    runtimeMs: 2_000,
    isBackgrounded: true,
    subagentType: 'general-purpose',
  };
}

async function mountPage() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });

  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WorkflowRunsPage
          onCreateViaChat={createViaChatMock}
          onWorkflowRunStarted={workflowRunStartedMock}
        />
      </I18nProvider>,
    );
  });

  return container;
}

async function renderPage(snapshot: DaemonSessionWorkflowTasksStatus) {
  getWorkflowTasksMock.mockResolvedValue(snapshot);
  refreshCommandsMock.mockResolvedValue(undefined);
  runSavedWorkflowMock.mockResolvedValue({ started: true });
  return mountPage();
}

async function fill(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(element),
      'value',
    )!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function selectTab(container: HTMLElement, label: string) {
  const tab = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button'),
  ).find((button) => button.textContent?.includes(label));
  expect(tab).toBeDefined();
  await act(async () => {
    tab!.focus();
    tab!.click();
    await Promise.resolve();
  });
}

describe('WorkflowRunsPage', () => {
  it('starts workflow creation from the toolbar', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });

    const createButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('New'));
    expect(createButton).toBeDefined();

    await act(async () => createButton!.click());

    expect(createViaChatMock).toHaveBeenCalledTimes(1);
  });

  it('opens directly on compact workflow navigation', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });

    // The tab body itself has to be on screen — the toolbar alone renders
    // whether or not the page opened directly onto the tabs, and the two
    // strings this used to guard exist nowhere in the repo, so they could
    // never fail.
    expect(container.textContent).toContain('No reusable workflows saved yet');
    expect(
      container.querySelector('button[aria-label="Refresh"]'),
    ).not.toBeNull();
    // The page must read the workflow-aware route: the legacy one returns
    // no workflow tasks at all, which empties every tab.
    expect(getWorkflowTasksMock).toHaveBeenCalled();
    expect(getTasksMock).not.toHaveBeenCalled();
  });

  it('loads the page when only the auxiliary commands refresh fails', async () => {
    // refreshCommands is not load-bearing: coupling it into the same
    // Promise.all as the task fetch discarded an already-fetched snapshot
    // and hid all three tabs behind the failure banner, so a persistently
    // failing refresh made the page unusable while task status worked. It
    // reports itself through its own notice before throwing.
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [workflowTask('workflow-live', 'live-review')],
    });
    refreshCommandsMock.mockRejectedValue(new Error('boom'));
    runSavedWorkflowMock.mockResolvedValue({ started: true });

    const container = await mountPage();

    expect(container.textContent).not.toContain('Failed to load workflow runs');
    expect(container.textContent).toContain('Running1');
    expect(getWorkflowTasksMock).toHaveBeenCalledTimes(1);
  });

  it("drops the previous session's load failure when the session changes", async () => {
    // reload clears loadError only on success, so without a reset the old
    // session's banner renders over the new one — indefinitely if the new
    // session's load hangs.
    getWorkflowTasksMock.mockRejectedValueOnce(new Error('boom'));
    refreshCommandsMock.mockResolvedValue(undefined);
    const container = await mountPage();
    expect(container.textContent).toContain('Failed to load workflow runs');

    // Session B's load never settles.
    getWorkflowTasksMock.mockReturnValue(new Promise(() => {}));
    connectionMock.sessionId = 'session-2';
    connectionMock.supportedCommands.sessionId = 'session-2';
    const root = mounted.at(-1)!.root;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={createViaChatMock}
            onWorkflowRunStarted={workflowRunStartedMock}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).not.toContain('Failed to load workflow runs');
  });

  it('marks a reload superseded by a refresh as no longer current', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });
    const options = getWorkflowTasksMock.mock.calls[0]?.[0] as {
      isCurrent?: () => boolean;
    };
    expect(options.isCurrent?.()).toBe(true);
    getWorkflowTasksMock.mockReturnValue(new Promise(() => {}));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click();
    });
    expect(options.isCurrent?.()).toBe(false);
  });

  it('separates active runs from saved and terminal history', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [
        workflowTask('workflow-live', 'live-review'),
        workflowTask('workflow-history', 'saved-review', {
          status: 'failed',
          endTime: 8_000,
          isHistorical: true,
          parentSessionId: 'session-1',
        }),
        workflowTask('second', 'second-review', { status: 'completed' }),
        agentTask(),
      ],
    });

    // The two run panes are forceMount'd so their pollers keep the badge
    // counts live while the user browses the Saved tab — Radix keeps the
    // inactive one in the DOM but hidden, so separation is asserted on the
    // visible pane, not on the whole container.
    // data-state is Radix's own signal and is independent of HOW the pane
    // is hidden (the forced ones are hidden by this page's CSS, which jsdom
    // does not apply).
    const visibleText = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-slot="tabs-content"][data-state="active"]',
        ),
      )
        .map((pane) => pane.textContent ?? '')
        .join('');

    await selectTab(container, 'Running');

    expect(visibleText()).toContain('live-review');
    expect(visibleText()).not.toContain('saved-review');
    expect(visibleText()).not.toContain('ordinary-agent');

    expect(visibleText()).not.toContain('Compare runs');
    await selectTab(container, 'History');

    expect(visibleText()).toContain('Compare runs');
    expect(visibleText()).toContain('saved-review');
    expect(visibleText()).not.toContain('live-review');
    expect(visibleText()).not.toContain('ordinary-agent');
  });

  it('clears comparison across sessions even when run IDs repeat', async () => {
    const snapshot = {
      v: 1 as const,
      sessionId: 'session-1',
      now: 10_000,
      tasks: ['first', 'second'].map((id) =>
        workflowTask(id, id, { status: 'completed' }),
      ),
    };
    const container = await renderPage(snapshot);
    await selectTab(container, 'History');
    const pickers = () =>
      Array.from(
        container.querySelectorAll<HTMLSelectElement>(
          'select[aria-label^="Run "]',
        ),
      );
    for (const [i, picker] of pickers().entries()) {
      act(() => {
        picker.value = snapshot.tasks[i].id;
        picker.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    const table = () =>
      container.querySelector('table[aria-label="Compare runs"]');
    expect(table()).not.toBeNull();
    connectionMock.sessionId = 'session-2';
    getWorkflowTasksMock.mockResolvedValue({
      ...snapshot,
      sessionId: 'session-2',
    });
    await act(async () => {
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage onCreateViaChat={createViaChatMock} />
        </I18nProvider>,
      );
    });
    expect(pickers().map((picker) => picker.value)).toEqual(['', '']);
    expect(table()).toBeNull();
  });

  it('lists reusable project and user workflows and starts a new run', async () => {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deep-review', source: 'project' },
      { name: 'release-check', source: 'user' },
      { name: 'gcp:audit', source: 'extension' },
    ];
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [workflowTask('workflow-started', 'deep-review')],
    });
    // After renderPage, which resets this mock to a bare { started: true }
    // — programming it earlier meant the taskId/status payload never
    // reached the component.
    runSavedWorkflowMock.mockResolvedValue({
      started: true,
      taskId: 'workflow-started',
      status: 'running',
    });

    expect(container.textContent).toContain('/deep-review');
    expect(container.textContent).toContain('Available in this project');
    expect(container.textContent).toContain('/release-check');
    expect(container.textContent).toContain('Available across projects');
    expect(container.textContent).toContain('/gcp:audit');
    expect(container.textContent).toContain(
      'Provided by an installed extension',
    );
    const extensionEntry = container.querySelector('[data-scope="extension"]');
    expect(
      extensionEntry?.querySelector('[data-slot="badge"]')?.textContent,
    ).toBe('Extension');

    const runButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Run deep-review"]',
    );
    expect(runButton).not.toBeNull();
    await act(async () => runButton!.click());

    expect(runSavedWorkflowMock).toHaveBeenCalledWith(
      'deep-review',
      undefined,
      undefined,
      'session-1',
    );
    expect(workflowRunStartedMock).toHaveBeenCalledOnce();
    const runningTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Running'));
    expect(runningTab?.getAttribute('aria-selected')).toBe('true');
    expect(container.textContent).toContain('deep-review');
  });

  it('expands a saved workflow into its definition, recent runs, and source', async () => {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deep-review', source: 'project' },
    ];
    const script = [
      'export const meta = {',
      "  name: 'deep-review',",
      "  description: 'Review a branch in depth',",
      "  whenToUse: 'Before merging risky changes',",
      "  phases: [{ title: 'Scan', detail: 'collect files' }, { title: 'Verify' }],",
      '}',
      "return await agent('go')",
    ].join('\n');
    readSavedWorkflowMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      name: 'deep-review',
      source: 'project',
      scriptPath: '/repo/.qwen/workflows/deep-review.js',
      script,
      meta: {
        name: 'deep-review',
        description: 'Review a branch in depth',
        whenToUse: 'Before merging risky changes',
        phases: [
          { title: 'Scan', detail: 'collect files' },
          { title: 'Verify' },
        ],
      },
    });
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [
        workflowTask('workflow-done', 'Release readiness', {
          workflowName: 'deep-review',
          status: 'completed',
          endTime: 8_000,
          isHistorical: true,
        }),
        workflowTask('workflow-other', 'Release readiness', {
          workflowName: 'release-check',
        }),
      ],
    });

    expect(container.querySelector('[data-workflow-detail]')).toBeNull();
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details for deep-review"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute('aria-expanded')).toBe('false');

    await act(async () => toggle!.click());

    expect(readSavedWorkflowMock).toHaveBeenCalledWith('deep-review');
    expect(toggle!.getAttribute('aria-expanded')).toBe('true');
    const detail = container.querySelector(
      '[data-workflow-detail="deep-review"]',
    );
    expect(detail).not.toBeNull();
    expect(detail!.textContent).toContain('Review a branch in depth');
    expect(detail!.textContent).toContain('Before merging risky changes');
    expect(detail!.textContent).toContain('Phases (2)');
    expect(detail!.textContent).toContain('collect files');
    expect(detail!.textContent).toContain(
      '/repo/.qwen/workflows/deep-review.js',
    );
    // Only runs of this definition count, and the source stays folded.
    expect(detail!.textContent).toContain('View 1 run in History');
    expect(detail!.textContent).not.toContain('release-check');
    expect(container.querySelector('[data-workflow-source]')).toBeNull();

    const showSource = Array.from(
      detail!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Show source'));
    expect(showSource).toBeDefined();
    await act(async () => showSource!.click());
    expect(
      container.querySelector('[data-workflow-source]')?.textContent,
    ).toContain("return await agent('go')");
    const edit = Array.from(detail!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Edit a copy',
    );
    await act(async () => edit!.click());
    const draft = detail!.querySelector('textarea')!;
    expect(draft.value).toBe(script);
    await fill(draft, 'return 42');
    await fill(detail!.querySelector('input')!, 'copy');
    const save = Array.from(detail!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Save a copy',
    );
    expect(save?.disabled).toBe(false);
    await selectTab(container, 'History');
    await selectTab(container, 'Saved');
    expect(container.querySelector('[data-workflow-detail] textarea')).toBe(
      draft,
    );

    await act(async () => toggle!.click());
    expect(container.querySelector('[data-workflow-detail]')).toBeNull();
    expect(toggle!.getAttribute('aria-expanded')).toBe('false');
    await act(async () => toggle!.click());
    expect(
      container.querySelector<HTMLTextAreaElement>(
        '[data-workflow-detail] textarea',
      )?.value,
    ).toBe('return 42');
  });

  async function editSavedWorkflow() {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deep-review', source: 'project' },
    ];
    const detail = {
      v: 1 as const,
      sessionId: 'session-1',
      name: 'deep-review',
      source: 'project' as const,
      scriptPath: '/repo/.qwen/workflows/deep-review.js',
      script: 'return 1',
      meta: null,
    };
    readSavedWorkflowMock.mockResolvedValue(detail);
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });
    const toggle = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Show details for deep-review"]',
      )!;
    const button = (label: string) =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === label,
      );
    await act(async () => toggle().click());
    await act(async () => button('Edit a copy')!.click());
    await fill(
      container.querySelector<HTMLTextAreaElement>(
        '[data-workflow-detail] textarea',
      )!,
      'return 42',
    );
    return { container, detail, toggle, button };
  }

  it('checks the original path after collapse and retires a saved draft', async () => {
    const { container, detail, toggle, button } = await editSavedWorkflow();
    await fill(
      container.querySelector<HTMLInputElement>(
        '[data-workflow-detail] input',
      )!,
      'copy',
    );
    await act(async () => toggle().click());
    readSavedWorkflowMock.mockResolvedValue({
      ...detail,
      scriptPath: '/other/.qwen/workflows/deep-review.js',
    });
    await act(async () => toggle().click());
    await act(async () => button('Save a copy')!.click());
    expect(actionsMock.saveWorkflowCopy).not.toHaveBeenCalled();
    actionsMock.saveWorkflowCopy.mockResolvedValueOnce({ changed: true });
    await act(async () => button('Create copy anyway')!.click());
    expect(actionsMock.saveWorkflowCopy).toHaveBeenCalledExactlyOnceWith(
      'copy',
      'return 42',
      'session-1',
    );
    await act(async () => toggle().click());
    await act(async () => toggle().click());
    expect(button('Edit a copy')).toBeDefined();
    expect(
      container.querySelector('[data-workflow-detail] textarea'),
    ).toBeNull();
  });

  it('keeps drafts isolated per session and restores them on return', async () => {
    const { container, detail, toggle, button } = await editSavedWorkflow();
    const rerender = () =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={createViaChatMock}
            onWorkflowRunStarted={workflowRunStartedMock}
          />
        </I18nProvider>,
      );
    connectionMock.sessionId = 'session-2';
    connectionMock.supportedCommands.sessionId = 'session-2';
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-2',
      now: 20_000,
      tasks: [],
    });
    readSavedWorkflowMock.mockResolvedValue({
      ...detail,
      sessionId: 'session-2',
    });
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    await act(async () => toggle().click());
    expect(
      container.querySelector('[data-workflow-detail] textarea'),
    ).toBeNull();
    expect(button('Edit a copy')).toBeDefined();

    connectionMock.sessionId = 'session-1';
    connectionMock.supportedCommands.sessionId = 'session-1';
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 30_000,
      tasks: [],
    });
    readSavedWorkflowMock.mockResolvedValue(detail);
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    await act(async () => toggle().click());
    await vi.waitFor(() =>
      expect(
        container.querySelector<HTMLTextAreaElement>(
          '[data-workflow-detail] textarea',
        )?.value,
      ).toBe('return 42'),
    );
  });

  it('keeps a draft after leaving and remounting the page', async () => {
    const { container } = await editSavedWorkflow();
    await fill(
      container.querySelector<HTMLInputElement>(
        '[data-workflow-detail] input',
      )!,
      'kept',
    );
    const index = mounted.findIndex((entry) => entry.container === container);
    const [entry] = mounted.splice(index, 1);
    act(() => entry.root.unmount());
    entry.container.remove();

    const remounted = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 20_000,
      tasks: [],
    });
    const toggle = () =>
      remounted.querySelector<HTMLButtonElement>(
        'button[aria-label="Show details for deep-review"]',
      )!;
    await act(async () => toggle().click());
    await vi.waitFor(() =>
      expect(
        remounted.querySelector<HTMLTextAreaElement>(
          '[data-workflow-detail] textarea',
        )?.value,
      ).toBe('return 42'),
    );
    expect(
      remounted.querySelector<HTMLInputElement>('[data-workflow-detail] input')
        ?.value,
    ).toBe('kept');
    expect(
      Array.from(remounted.querySelectorAll('button')).some(
        (item) => item.textContent === 'Close and discard draft',
      ),
    ).toBe(true);
  });

  it('keeps a newer draft when an older save resolves after collapse', async () => {
    const { container, toggle, button } = await editSavedWorkflow();
    await fill(
      container.querySelector<HTMLInputElement>(
        '[data-workflow-detail] input',
      )!,
      'copy',
    );
    const save = Promise.withResolvers<{ changed: boolean }>();
    actionsMock.saveWorkflowCopy.mockReturnValueOnce(save.promise);
    await act(async () => button('Save a copy')!.click());
    await act(async () => toggle().click());
    await act(async () => toggle().click());
    await vi.waitFor(() =>
      expect(
        container.querySelector<HTMLTextAreaElement>(
          '[data-workflow-detail] textarea',
        )?.value,
      ).toBe('return 42'),
    );
    await fill(
      container.querySelector<HTMLTextAreaElement>(
        '[data-workflow-detail] textarea',
      )!,
      'return 66',
    );
    await act(async () => {
      save.resolve({ changed: true });
      await Promise.resolve();
    });
    await act(async () => toggle().click());
    await act(async () => toggle().click());
    await vi.waitFor(() =>
      expect(
        container.querySelector<HTMLTextAreaElement>(
          '[data-workflow-detail] textarea',
        )?.value,
      ).toBe('return 66'),
    );
  });

  it('closes a remounted draft when an older save completes', async () => {
    const { container, toggle, button } = await editSavedWorkflow();
    await fill(
      container.querySelector<HTMLInputElement>(
        '[data-workflow-detail] input',
      )!,
      'copy',
    );
    const save = Promise.withResolvers<{ changed: boolean }>();
    actionsMock.saveWorkflowCopy.mockReturnValueOnce(save.promise);
    await act(async () => button('Save a copy')!.click());
    await act(async () => toggle().click());
    await act(async () => toggle().click());
    await vi.waitFor(() =>
      expect(
        container.querySelector<HTMLTextAreaElement>(
          '[data-workflow-detail] textarea',
        )?.value,
      ).toBe('return 42'),
    );
    await act(async () => {
      save.resolve({ changed: true });
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(
        container.querySelector('[data-workflow-detail] textarea'),
      ).toBeNull(),
    );
    expect(button('Edit a copy')).toBeDefined();
  });

  it('retires a discarded persisted draft across remount', async () => {
    const { container } = await editSavedWorkflow();
    await fill(
      container.querySelector<HTMLInputElement>(
        '[data-workflow-detail] input',
      )!,
      'kept',
    );
    const detach = (target: HTMLElement) => {
      const index = mounted.findIndex((entry) => entry.container === target);
      const [entry] = mounted.splice(index, 1);
      act(() => entry.root.unmount());
      entry.container.remove();
    };
    detach(container);
    const remounted = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 20_000,
      tasks: [],
    });
    const openDetail = async (target: HTMLElement) => {
      await act(async () =>
        target
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Show details for deep-review"]',
          )!
          .click(),
      );
    };
    await openDetail(remounted);
    await vi.waitFor(() =>
      expect(
        remounted.querySelector('[data-workflow-detail] textarea'),
      ).not.toBeNull(),
    );
    await act(async () =>
      Array.from(remounted.querySelectorAll('button'))
        .find((item) => item.textContent === 'Close and discard draft')!
        .click(),
    );
    detach(remounted);
    const third = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 30_000,
      tasks: [],
    });
    await openDetail(third);
    await vi.waitFor(() =>
      expect(
        Array.from(third.querySelectorAll('button')).some(
          (item) => item.textContent === 'Edit a copy',
        ),
      ).toBe(true),
    );
    expect(third.querySelector('[data-workflow-detail] textarea')).toBeNull();
  });

  it('focuses the copy confirmation and retires the draft across remount', async () => {
    const { container, button } = await editSavedWorkflow();
    await fill(
      container.querySelector<HTMLInputElement>(
        '[data-workflow-detail] input',
      )!,
      'copy',
    );
    actionsMock.saveWorkflowCopy.mockResolvedValueOnce({ changed: true });
    await act(async () => button('Save a copy')!.click());
    const confirmation = container.querySelector(
      '[data-workflow-detail] [role="status"]',
    );
    expect(confirmation?.textContent).toBe('Created .qwen/workflows/copy.js');
    expect(document.activeElement).toBe(confirmation);

    const index = mounted.findIndex((entry) => entry.container === container);
    const [entry] = mounted.splice(index, 1);
    act(() => entry.root.unmount());
    entry.container.remove();
    const remounted = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 20_000,
      tasks: [],
    });
    await act(async () =>
      remounted
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Show details for deep-review"]',
        )!
        .click(),
    );
    await vi.waitFor(() =>
      expect(
        Array.from(remounted.querySelectorAll('button')).some(
          (item) => item.textContent === 'Edit a copy',
        ),
      ).toBe(true),
    );
    expect(
      remounted.querySelector('[data-workflow-detail] textarea'),
    ).toBeNull();
  });

  it('hides the copy editor when the session cannot save copies', async () => {
    connectionMock.supportedCommands.workflowToolFeatures.saveCopy = false;
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deep-review', source: 'project' },
    ];
    readSavedWorkflowMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      name: 'deep-review',
      source: 'project',
      scriptPath: '/repo/.qwen/workflows/deep-review.js',
      script: 'return 1',
      meta: null,
    });
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Show details for deep-review"]',
        )!
        .click(),
    );
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent === 'Edit a copy',
      ),
    ).toBe(false);
  });

  it('reports a definition that the daemon can no longer read', async () => {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deep-review', source: 'project' },
    ];
    readSavedWorkflowMock.mockResolvedValueOnce(null);
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details for deep-review"]',
    );
    await act(async () => toggle!.click());

    const detail = container.querySelector(
      '[data-workflow-detail="deep-review"]',
    );
    expect(detail?.textContent).toContain(
      'This workflow definition is no longer available.',
    );
    expect(detail?.querySelector('[data-workflow-source]')).toBeNull();
  });

  it('closes detail when the same name switches saved-workflow scope', async () => {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deploy', source: 'project' },
    ];
    readSavedWorkflowMock.mockResolvedValue(null);
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details for deploy"]',
    );
    await act(async () => toggle!.click());
    expect(
      container.querySelector('[data-workflow-detail="deploy"]'),
    ).not.toBeNull();

    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deploy', source: 'user' },
    ];
    const root = mounted.at(-1)!.root;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={createViaChatMock}
            onWorkflowRunStarted={workflowRunStartedMock}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-workflow-detail="deploy"]'),
    ).toBeNull();
  });

  it('ignores a saved-workflow completion from the previous session', async () => {
    connectionMock.supportedCommands.savedWorkflows = [
      { name: 'deep-review', source: 'project' },
    ];
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [],
    });
    let resolveStart!: (value: { started: boolean }) => void;
    runSavedWorkflowMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
    );
    const runButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Run deep-review"]',
    );
    // Without these the optional-chained click no-ops when the button is
    // missing and every assertion below passes vacuously — the test would
    // certify a guard it never exercised.
    expect(runButton).not.toBeNull();
    act(() => runButton?.click());
    expect(runSavedWorkflowMock).toHaveBeenCalledTimes(1);

    connectionMock.sessionId = 'session-2';
    connectionMock.supportedCommands.sessionId = 'session-2';
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-2',
      now: 11_000,
      tasks: [],
    });
    const root = mounted.at(-1)!.root;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={createViaChatMock}
            onWorkflowRunStarted={workflowRunStartedMock}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });

    // Resolve the stale start as a FAILURE: the banner is only reachable
    // through `!started` or the catch, so resolving it green left the whole
    // error path unexercised. The guard's job is to keep that failure off
    // the session the user switched to.
    await act(async () => {
      resolveStart({ started: false });
      await Promise.resolve();
    });

    const savedTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Saved'));
    expect(savedTab?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('asks for a session instead of reporting a load failure on the welcome page', async () => {
    connectionMock.sessionId = undefined;
    const container = await renderPage({
      v: 1,
      sessionId: 'unused',
      now: 10_000,
      tasks: [],
    });

    expect(container.textContent).toContain(
      'Open a session in this project to view its workflow runs.',
    );
    expect(container.textContent).not.toContain('Failed to load');
    expect(getWorkflowTasksMock).not.toHaveBeenCalled();
    expect(getTasksMock).not.toHaveBeenCalled();
  });

  it('refreshes after a timeout without reusing or applying a pre-start poll', async () => {
    vi.useFakeTimers();
    try {
      const session = createMockSession('session-1');
      const { actions } = createActionsHarness({ session });
      const old = Promise.withResolvers<DaemonSessionWorkflowTasksStatus>();
      const fresh = Promise.withResolvers<DaemonSessionWorkflowTasksStatus>();
      const empty: DaemonSessionWorkflowTasksStatus = {
        v: 1,
        sessionId: 'session-1',
        now: 1000,
        tasks: [],
      };
      const get = vi
        .fn<() => Promise<DaemonSessionWorkflowTasksStatus>>()
        .mockResolvedValueOnce(empty)
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(fresh.promise);
      Object.assign(session, { workflowTasks: get });
      getWorkflowTasksMock.mockImplementation(actions.getWorkflowTasks);
      refreshCommandsMock.mockResolvedValue(undefined);
      connectionMock.supportedCommands.savedWorkflows = [
        { name: 'audit', source: 'project' },
      ];
      const container = await mountPage();
      await act(async () => {
        vi.advanceTimersByTime(3000);
      });
      expect(getWorkflowTasksMock).toHaveBeenCalledTimes(3);
      expect(get).toHaveBeenCalledTimes(2);
      runSavedWorkflowMock.mockRejectedValueOnce(
        new DOMException('timeout', 'TimeoutError'),
      );
      const click = (name: string) =>
        act(async () =>
          container
            .querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!
            .click(),
        );
      await click('Run audit');
      expect(container.textContent).toContain('timed out');
      await click('Refresh');
      expect(get).toHaveBeenCalledTimes(3);
      await act(async () =>
        fresh.resolve({ ...empty, tasks: [workflowTask('new', 'new-review')] }),
      );
      await selectTab(container, 'Running');
      expect(container.textContent).toContain('new-review');
      await act(async () => old.resolve(empty));
      expect(container.textContent).toContain('Running1');
      expect(
        container.querySelector(
          '[data-slot="tabs-content"][data-state="active"]',
        )?.textContent,
      ).toContain('new-review');
      expect(runSavedWorkflowMock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['retry', 'failed', 'Retry failed path'],
    ['rerun', 'completed', 'Rerun all'],
    ['pause', 'running', 'Pause'],
    ['resume', 'paused', 'Resume'],
    ['cancel', 'running', 'Stop'],
    ['delete-history', 'completed', 'Delete saved run'],
  ] as const)(
    'ignores the pre-refresh poll shared by %s',
    async (action, status, label) => {
      vi.useFakeTimers();
      try {
        const session = createMockSession('session-1');
        const addNotice = vi.fn((notice) => notice);
        const { actions } = createActionsHarness({ session, addNotice });
        const old = Promise.withResolvers<DaemonSessionWorkflowTasksStatus>();
        const fresh = Promise.withResolvers<DaemonSessionWorkflowTasksStatus>();
        const empty: DaemonSessionWorkflowTasksStatus = {
          v: 1,
          sessionId: 'session-1',
          now: 1000,
          tasks: [],
        };
        const task = workflowTask('original', 'old-review', {
          status,
          isHistorical: action === 'delete-history',
        });
        const get = vi
          .fn<() => Promise<DaemonSessionWorkflowTasksStatus>>()
          .mockResolvedValueOnce({ ...empty, tasks: [task] })
          .mockReturnValueOnce(old.promise)
          .mockReturnValueOnce(fresh.promise);
        const cancel = vi.fn().mockResolvedValue({ cancelled: true });
        Object.assign(session, { workflowTasks: get, cancelTask: cancel });
        session.controlWorkflowTask.mockResolvedValue({
          changed: true,
          taskId: 'new',
        });
        actionsMock.controlWorkflowTask.mockImplementation(
          actions.controlWorkflowTask,
        );
        actionsMock.cancelTask.mockImplementation(actions.cancelTask);
        getWorkflowTasksMock.mockImplementation(actions.getWorkflowTasks);
        refreshCommandsMock.mockResolvedValue(undefined);
        const container = await mountPage();
        const active = () =>
          container.querySelector<HTMLElement>(
            '[data-slot="tabs-content"][data-state="active"]',
          )!;
        const button = (text: string) =>
          Array.from(active().querySelectorAll('button')).find(
            (b) => b.textContent === text,
          )!;
        const running = status === 'running' || status === 'paused';
        await selectTab(container, running ? 'Running' : 'History');
        await act(async () =>
          active()
            .querySelector<HTMLElement>('[role="button"][aria-expanded]')!
            .click(),
        );
        await act(async () => {
          vi.advanceTimersByTime(3000);
        });
        expect(get).toHaveBeenCalledTimes(2);
        await act(async () => button(label).click());
        if (action === 'retry' || action === 'rerun' || action === 'resume') {
          expect(session.controlWorkflowTask).not.toHaveBeenCalled();
          await act(async () =>
            document
              .querySelector<HTMLButtonElement>(
                '[data-slot="alert-dialog-action"]',
              )!
              .click(),
          );
          expect(session.controlWorkflowTask).toHaveBeenCalledExactlyOnceWith(
            'original',
            action,
          );
        }
        if (action === 'delete-history')
          await act(async () => button('Confirm delete').click());
        expect(getWorkflowTasksMock).toHaveBeenCalledTimes(4);
        expect(get).toHaveBeenCalledTimes(2);
        const started = action === 'retry' || action === 'rerun';
        expect(workflowRunStartedMock).toHaveBeenCalledTimes(started ? 1 : 0);
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
            .click(),
        );
        expect(get).toHaveBeenCalledTimes(3);
        await act(async () =>
          fresh.resolve({
            ...empty,
            tasks: [workflowTask('new', 'new-review')],
          }),
        );
        if (action === 'delete-history') await selectTab(container, 'Running');
        expect(active().textContent).toContain('new-review');
        await act(async () => {
          if (action === 'pause') old.reject(new Error('stale read'));
          else old.resolve(empty);
        });
        expect(container.textContent).toContain('Running1');
        expect(active().textContent).toContain('new-review');
        expect(container.textContent).not.toContain(
          'Could not update the workflow',
        );
        expect(addNotice).not.toHaveBeenCalled();
        if (action === 'cancel') {
          expect(cancel).toHaveBeenCalledExactlyOnceWith(
            'original',
            'workflow',
            undefined,
          );
        } else {
          expect(session.controlWorkflowTask).toHaveBeenCalledExactlyOnceWith(
            'original',
            action,
          );
        }
        if (running) {
          await act(async () =>
            active()
              .querySelector<HTMLElement>(
                '[aria-expanded="false"][role="button"]',
              )!
              .click(),
          );
          expect(button('Pause').disabled).toBe(false);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('drops an open recovery preview when the same run appears in another session', async () => {
    const snapshot: DaemonSessionWorkflowTasksStatus = {
      v: 1,
      sessionId: 'session-1',
      now: 1000,
      tasks: [workflowTask('same', 'original', { status: 'failed' })],
    };
    const container = await renderPage(snapshot);
    await selectTab(container, 'History');
    await act(async () =>
      container
        .querySelector<HTMLElement>('[role="button"][aria-expanded]')!
        .click(),
    );
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent === 'Retry failed path')!
        .click(),
    );
    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-action"]',
    )!;
    expect(confirm).not.toBeNull();
    connectionMock.sessionId = 'session-b';
    getWorkflowTasksMock.mockResolvedValue({
      ...snapshot,
      sessionId: 'session-b',
    });
    await act(async () =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={createViaChatMock}
            onWorkflowRunStarted={workflowRunStartedMock}
          />
        </I18nProvider>,
      ),
    );
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(actionsMock.controlWorkflowTask).not.toHaveBeenCalled();

    // Confirming after the session switch requires reopening on the new
    // session and dispatches only for session-b.
    actionsMock.controlWorkflowTask.mockResolvedValueOnce({ changed: true });
    await act(async () =>
      container
        .querySelector<HTMLElement>('[role="button"][aria-expanded]')!
        .click(),
    );
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent === 'Retry failed path')!
        .click(),
    );
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]')!
        .click(),
    );
    expect(actionsMock.controlWorkflowTask).toHaveBeenCalledExactlyOnceWith(
      'same',
      'retry',
      'session-b',
    );
  });

  it('uses the generation at read time when Retry itself finishes after refresh', async () => {
    const retry = Promise.withResolvers<{ changed: boolean }>();
    actionsMock.controlWorkflowTask.mockReturnValueOnce(retry.promise);
    const snapshot: DaemonSessionWorkflowTasksStatus = {
      v: 1,
      sessionId: 'session-1',
      now: 1000,
      tasks: [workflowTask('original', 'original', { status: 'failed' })],
    };
    const container = await renderPage(snapshot);
    await selectTab(container, 'History');
    await act(async () =>
      container
        .querySelector<HTMLElement>('[role="button"][aria-expanded]')!
        .click(),
    );
    const button = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Retry failed path',
    )!;
    await act(async () => button.click());
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]')!
        .click(),
    );
    expect(button.getAttribute('aria-disabled')).toBe('true');
    await act(async () => button.click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(actionsMock.controlWorkflowTask).toHaveBeenCalledOnce();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(workflowRunStartedMock).not.toHaveBeenCalled();
    getWorkflowTasksMock.mockResolvedValueOnce({
      ...snapshot,
      tasks: [workflowTask('new', 'after-retry')],
    });
    await act(async () => retry.resolve({ changed: true }));
    expect(workflowRunStartedMock).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Running1');
    expect(
      container.querySelector('[data-slot="tabs-content"][data-state="active"]')
        ?.textContent,
    ).toContain('after-retry');
  });

  it('replaces the visible run list after a manual refresh', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [workflowTask('workflow-old', 'old-review')],
    });
    await selectTab(container, 'Running');

    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 11_000,
      tasks: [workflowTask('workflow-new', 'new-review')],
    });

    const refresh = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh"]',
    );
    expect(refresh).not.toBeNull();
    await act(async () => refresh!.click());

    expect(container.textContent).toContain('new-review');
    expect(container.textContent).not.toContain('old-review');
  });

  it('ignores a stale workflow load after switching sessions', async () => {
    const sessionA: DaemonSessionTasksStatus = {
      v: 1,
      sessionId: 'session-a',
      now: 10_000,
      tasks: [workflowTask('workflow-a', 'session-a-review')],
    };
    const sessionB: DaemonSessionTasksStatus = {
      v: 1,
      sessionId: 'session-b',
      now: 11_000,
      tasks: [workflowTask('workflow-b', 'session-b-review')],
    };
    let resolveSessionA!: (snapshot: DaemonSessionTasksStatus) => void;
    const pendingSessionA = new Promise<DaemonSessionTasksStatus>((resolve) => {
      resolveSessionA = resolve;
    });
    connectionMock.sessionId = 'session-a';
    getWorkflowTasksMock
      .mockReturnValueOnce(pendingSessionA)
      .mockResolvedValueOnce(sessionB);
    refreshCommandsMock.mockResolvedValue(undefined);
    const container = await mountPage();

    connectionMock.sessionId = 'session-b';
    const root = mounted.at(-1)!.root;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkflowRunsPage
            onCreateViaChat={createViaChatMock}
            onWorkflowRunStarted={workflowRunStartedMock}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });
    await selectTab(container, 'Running');
    expect(container.textContent).toContain('session-b-review');

    await act(async () => {
      resolveSessionA(sessionA);
      await pendingSessionA;
    });

    expect(container.textContent).toContain('session-b-review');
    expect(container.textContent).not.toContain('session-a-review');
  });

  it('keeps the page list visible when Escape is pressed', async () => {
    const container = await renderPage({
      v: 1,
      sessionId: 'session-1',
      now: 10_000,
      tasks: [workflowTask('workflow-live', 'live-review')],
    });
    await selectTab(container, 'Running');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(container.textContent).toContain('live-review');
  });
});
