// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  summarizeHookExecutions,
  type HookExecutionEntry,
  type HookTurnPage,
  type DaemonEvent,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { createDaemonTurnNavigationStore } from '../../daemon/session/turn-navigation-store';
import {
  HookStatisticsContext,
  type HookStatisticsSource,
  type HookStatisticsTurn,
} from './hook-statistics-context';
import { HookStatistics } from './HookStatistics';
import { WorkspaceHooksDialog } from '../dialogs/WorkspaceHooksDialog';
import { registerHooksManageDialog } from './hook-manage-dialog';
import { TrajectoryLiveContext } from '../../trajectory/trajectory-live-context';
import {
  createTrajectoryLiveStore,
  type TrajectoryLiveStore,
} from '../../trajectory/trajectory-live-store';

const manageMocks = vi.hoisted(() => ({
  workspaceHooks: vi.fn(),
  updateWorkspaceHooksState: vi.fn(),
  deleteWorkspaceHook: vi.fn(),
}));
vi.mock('../../daemon-react-sdk', () => {
  // Stable client identity: WorkspaceHooksDialog's load effect keys on it,
  // and a fresh object per render would loop the effect forever.
  const client = {
    workspaceByCwd: () => ({ workspaceHooks: manageMocks.workspaceHooks }),
    updateWorkspaceHooksState: manageMocks.updateWorkspaceHooksState,
    deleteWorkspaceHook: manageMocks.deleteWorkspaceHook,
  };
  return {
    useConnection: () => ({ status: 'idle' }),
    useWorkspace: () => ({ client }),
    useWorkspaceEventSignals: () => undefined,
  };
});

// The daemon app entry registers the dialog; the renderer only reads it.
registerHooksManageDialog(WorkspaceHooksDialog);

let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  portal?.remove();
  container = undefined!;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const entries: HookExecutionEntry[] = Array.from(
  { length: 51 },
  (_, index) => ({
    event: {
      v: 1,
      kind: 'hook',
      executionId: String(index),
      runtimeId: 'runtime',
      sessionId: 'session',
      promptId: 'history',
      agentId: null,
      name: index === 0 ? '<script>safe text</script>' : `Hook ${index}`,
      source: 'user',
      hookType: 'command',
      eventName: 'UserPromptSubmit',
      startedAt: 1000,
      phase: 'ended',
      endedAt: 1100,
      durationMs: 100,
      outcome: 'success',
    },
    status: 'success',
    conflicted: false,
  }),
);
function page(start = 0, limit = 1): HookTurnPage {
  return {
    sessionId: 'session',
    promptId: 'history',
    snapshot: 'frozen',
    start,
    totalExecutions: 51,
    executions: entries.slice(start, start + limit),
    summary: summarizeHookExecutions(entries),
    nextStart: start + limit < 51 ? start + limit : undefined,
    coverage: 'recorded',
  };
}
function source(
  readPage: HookStatisticsSource['readPage'],
): HookStatisticsSource {
  const navigation = createDaemonTurnNavigationStore();
  const state = {
    ...navigation.getSnapshot(),
    sessionId: 'session',
    indexPages: new Map([
      [
        0,
        {
          start: 0,
          end: 1,
          snapshot: 'index',
          retainedBytes: 100,
          turns: [
            {
              ordinal: 0,
              turnId: 'record',
              promptId: 'admission',
              historyPromptId: 'history',
              kind: 'prompt' as const,
              label: 'Question',
            },
          ],
        },
      ],
    ]),
  };
  vi.spyOn(navigation, 'getSnapshot').mockReturnValue(state);
  return {
    sessionId: 'session',
    workspaceCwd: '/work/w',
    navigation,
    readPage,
  };
}
const turn: HookStatisticsTurn = {
  sessionId: 'session',
  recordId: 'record',
  promptId: 'admission',
};
async function render(
  value: HookStatisticsSource,
  selected: HookStatisticsTurn | HookStatisticsTurn[] = turn,
  liveStore: TrajectoryLiveStore | null = null,
) {
  if (!container) {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  }
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <HookStatisticsContext.Provider value={value}>
            <TrajectoryLiveContext.Provider value={liveStore}>
              {(Array.isArray(selected) ? selected : [selected]).map((item) => (
                <HookStatistics
                  key={`${item.sessionId}:${item.recordId}`}
                  turn={item}
                />
              ))}
            </TrajectoryLiveContext.Provider>
          </HookStatisticsContext.Provider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}
function button(label: string, parent: ParentNode = document) {
  const found = [...parent.querySelectorAll('button')].find(
    (node) =>
      node.getAttribute('aria-label') === label || node.textContent === label,
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}
async function click(label: string, parent?: ParentNode) {
  await act(async () => button(label, parent).click());
}

it('uses canonical identity, complete totals and frozen detail pages, escaping names', async () => {
  const read = vi.fn<HookStatisticsSource['readPage']>(async (_id, options) =>
    page(options.start, options.limit),
  );
  await render(source(read));
  expect(read).toHaveBeenCalledWith('history', { limit: 1 });
  await act(async () => button('Hook statistics').focus());
  const tooltip = portal.querySelector('[role="tooltip"]');
  expect(tooltip?.textContent).toContain('Hook statistics');
  expect(tooltip?.textContent).toContain(
    '51 runs · 0 blocked · 0 failed · 5.10 s',
  );
  expect(tooltip?.querySelector('dl')).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
  await click('Hook statistics');
  const dialog = portal.querySelector('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  expect(dialog.querySelector('dd')?.textContent).toBe('51');
  expect(dialog.textContent).toContain('5.10 s');
  expect(dialog.textContent).not.toContain('Succeeded:');
  expect(dialog.textContent).not.toContain('Parallel durations overlap');
  expect(dialog.textContent).not.toContain(
    'Some execution durations are unavailable.',
  );
  expect(dialog.textContent).not.toContain('Refresh');
  expect(dialog.querySelectorAll('[data-slot="collapsible"]')).toHaveLength(50);
  expect(dialog.textContent).toContain('<script>safe text</script>');
  expect(dialog.querySelector('script')).toBeNull();
  await click('Load 50 more', dialog);
  expect(read).toHaveBeenLastCalledWith('history', {
    snapshot: 'frozen',
    start: 50,
    limit: 50,
  });
  expect(dialog.querySelectorAll('[data-slot="collapsible"]')).toHaveLength(51);
});

it.each(['unrecorded', 'unsupported'] as const)(
  'hides an empty %s turn',
  async (coverage) => {
    container = undefined!;
    await render(
      source(async () => ({
        ...page(),
        coverage,
        totalExecutions: 0,
        executions: [],
        summary: null,
      })),
    );
    expect(
      container.querySelector('[aria-label="Hook statistics"]'),
    ).toBeNull();
  },
);

it('keeps pagination failures retryable without losing the first page', async () => {
  container = undefined!;
  let fail = true;
  const read = vi.fn<HookStatisticsSource['readPage']>(async (_id, options) => {
    if (options.start && fail) {
      fail = false;
      throw new Error('unavailable');
    }
    return page(options.start, options.limit);
  });
  await render(source(read));
  await click('Hook statistics');
  await click('Load 50 more');
  expect(portal.querySelector('[role="alert"]')).not.toBeNull();
  expect(portal.querySelectorAll('[data-slot="collapsible"]')).toHaveLength(50);
  await click('Retry');
  expect(portal.querySelectorAll('[data-slot="collapsible"]')).toHaveLength(51);
  expect(portal.querySelector('[role="alert"]')).toBeNull();
});

it('does not display a late response after switching session', async () => {
  container = undefined!;
  let resolve!: (value: HookTurnPage) => void;
  const pending = new Promise<HookTurnPage>((done) => {
    resolve = done;
  });
  const original = source(() => pending);
  await render(original);
  await render(original, { sessionId: 'other', recordId: 'record' });
  await act(async () => resolve(page()));
  expect(container.querySelector('button')).toBeNull();
  expect(portal.querySelector('[role="dialog"]')).toBeNull();
});

it('keeps an initial summary failure reachable and retries through the dialog', async () => {
  const read = vi
    .fn<HookStatisticsSource['readPage']>()
    .mockRejectedValueOnce(new Error('temporary failure'))
    .mockImplementation(async (_id, options) =>
      page(options.start, options.limit),
    );
  await render(source(read));
  expect(read).toHaveBeenCalledTimes(1);
  expect(
    container.querySelector('[aria-label="Hook statistics"]'),
  ).not.toBeNull();
  await act(async () => button('Hook statistics').focus());
  const tooltip = portal.querySelector('[role="tooltip"]');
  expect(tooltip?.textContent).toContain('Hook statistics');
  expect(tooltip?.textContent).toContain('Could not load hook records.');
  expect(portal.querySelector('dl')).toBeNull();
  await click('Hook statistics');
  expect(portal.querySelector('[role="dialog"] dd')?.textContent).toBe('51');
  expect(read).toHaveBeenLastCalledWith('history', { limit: 50 });
});

it('refreshes only the affected turn when another turn receives live hook events', async () => {
  vi.useFakeTimers();
  const read = vi.fn<HookStatisticsSource['readPage']>(async (promptId) => ({
    ...page(),
    promptId,
  }));
  const value = source(read);
  const initial = value.navigation.getSnapshot();
  const index = initial.indexPages.get(0)!;
  vi.spyOn(value.navigation, 'getSnapshot').mockReturnValue({
    ...initial,
    indexPages: new Map([
      [
        0,
        {
          ...index,
          end: 2,
          turns: [
            ...index.turns,
            {
              ordinal: 1,
              turnId: 'record-2',
              promptId: 'admission-2',
              historyPromptId: 'history-2',
              kind: 'prompt',
              label: 'Second question',
            },
          ],
        },
      ],
    ]),
  });
  const store = createTrajectoryLiveStore();
  const owner = {};
  store.begin(owner, {
    sessionId: 'session',
    scope: 'test',
    events: [],
    incomplete: false,
  });
  store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
  await render(
    value,
    [
      turn,
      { sessionId: 'session', recordId: 'record-2', promptId: 'admission-2' },
    ],
    store,
  );
  expect(read.mock.calls.map(([promptId]) => promptId)).toEqual([
    'history',
    'history-2',
  ]);
  const event: DaemonEvent = {
    v: 1,
    id: 1,
    type: 'session_update',
    promptId: 'admission-2',
    data: {
      sessionId: 'session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          hookLifecycle: {
            ...entries[0].event,
            promptId: 'history-2',
            executionId: 'second-hook',
          },
        },
      },
    },
  };
  await act(async () => store.ingest(owner, event));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(
    read.mock.calls.filter(([promptId]) => promptId === 'history'),
  ).toHaveLength(1);
  expect(
    read.mock.calls.filter(([promptId]) => promptId === 'history-2'),
  ).toHaveLength(2);
});

const managedStatus = {
  v: 1,
  workspaceCwd: '/work/w',
  initialized: true,
  disabled: false,
  hooks: [
    {
      kind: 'hook',
      eventName: 'UserPromptSubmit',
      source: 'user',
      enabled: true,
      hookKey: 'v1:UserPromptSubmit:*:managed',
      config: {
        type: 'command',
        command: 'echo managed',
        name: 'Failing hook',
      },
    },
  ],
  events: {},
};

function failedPage(): HookTurnPage {
  const failed: HookExecutionEntry = {
    ...entries[0],
    status: 'error',
    event: {
      ...entries[0].event,
      executionId: 'failed-1',
      name: 'Failing hook',
      outcome: 'error',
    },
  };
  return {
    ...page(0, 1),
    executions: [failed],
    totalExecutions: 1,
    summary: summarizeHookExecutions([failed]),
    nextStart: undefined,
  };
}

it('opens the hooks management dialog from the statistics footer', async () => {
  manageMocks.workspaceHooks.mockResolvedValue(managedStatus);
  const read = vi.fn<HookStatisticsSource['readPage']>(async () =>
    failedPage(),
  );
  await render(source(read));
  await click('Hook statistics');
  const outer = portal.querySelector('[role="dialog"]')!;
  await click('Manage hooks', outer);
  await vi.waitFor(() => {
    expect(manageMocks.workspaceHooks).toHaveBeenCalled();
    const dialogs = portal.querySelectorAll('[role="dialog"]');
    expect(dialogs.length).toBe(2);
    expect(dialogs[1].textContent).toContain('echo managed');
  });
});

it('omits guided disable for session hooks even with management available', async () => {
  const failed = failedPage();
  failed.executions[0].event.source = 'session';
  await render(source(vi.fn(async () => failed)));
  await click('Hook statistics');
  const outer = portal.querySelector('[role="dialog"]')!;
  expect(outer.textContent).toContain('Manage hooks');
  await act(async () =>
    outer
      .querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!
      .click(),
  );
  expect(outer.textContent).toContain('command');
  expect(outer.textContent).not.toContain('Disable this hook');
});

it('offers a guided disable entry on a failed execution row', async () => {
  const hook = managedStatus.hooks[0];
  manageMocks.workspaceHooks.mockResolvedValue({
    ...managedStatus,
    hooks: [
      {
        ...hook,
        source: 'project',
        config: { ...hook.config, command: 'wrong' },
      },
      { ...hook, config: { ...hook.config, type: 'http', command: 'wrong' } },
      hook,
    ],
  });
  const read = vi.fn<HookStatisticsSource['readPage']>(async () =>
    failedPage(),
  );
  await render(source(read));
  await click('Hook statistics');
  const outer = portal.querySelector('[role="dialog"]')!;
  const trigger = outer.querySelector('[data-slot="collapsible-trigger"]')!;
  await act(async () => {
    (trigger as HTMLElement).click();
  });
  await click('Disable this hook', outer);
  await vi.waitFor(() => {
    const dialogs = portal.querySelectorAll('[role="dialog"]');
    expect(dialogs.length).toBe(2);
    const focused = dialogs[1].querySelector('[data-hook-focus="true"]');
    expect(focused).not.toBeNull();
    expect(focused?.textContent).toContain('echo managed');
  });
});

it('renders no manage entry when no dialog is registered', async () => {
  registerHooksManageDialog(undefined);
  try {
    const read = vi.fn<HookStatisticsSource['readPage']>(async () =>
      failedPage(),
    );
    await render(source(read));
    await click('Hook statistics');
    const outer = portal.querySelector('[role="dialog"]')!;
    expect(outer.textContent).not.toContain('Manage hooks');
    const trigger = outer.querySelector('[data-slot="collapsible-trigger"]')!;
    await act(async () => {
      (trigger as HTMLElement).click();
    });
    expect(outer.textContent).not.toContain('Disable this hook');
    expect(portal.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(manageMocks.workspaceHooks).not.toHaveBeenCalled();
  } finally {
    registerHooksManageDialog(WorkspaceHooksDialog);
  }
});
