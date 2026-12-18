// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { actions, workspaceClient } = vi.hoisted(() => {
  const workspaceGitHubPullRequests = vi.fn().mockResolvedValue({
    v: 1,
    workspaceCwd: '/w/main',
    available: true,
    pullRequests: [],
  });
  return {
    actions: {
      listAutofixPrWatches: vi.fn(),
      listAutofixPrWatchesBatch: vi.fn(),
      listScheduledTasks: vi.fn(),
      listPrLinks: vi.fn().mockResolvedValue({ links: [], partial: false }),
      changePrLifecycle: vi.fn(),
    },
    workspaceClient: {
      workspaceByCwd: () => ({ workspaceGitHubPullRequests }),
    },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => actions,
  useWorkspace: () => ({ client: workspaceClient }),
}));

const { AutofixPrWatchesDialog } = await import('./AutofixPrWatchesDialog');
const { I18nProvider } = await import('../../i18n');

const SESSION = '10000000-0000-4000-8000-000000000001';

const watch = (over: Record<string, unknown> = {}) => ({
  pr: 12,
  repo: 'o/r',
  host: 'github.com',
  url: 'https://github.com/o/r/pull/12',
  headRefName: 'feat',
  headSha: 'a'.repeat(40),
  pushes: 1,
  maxPushes: 10,
  session: SESSION,
  preparedAt: null,
  lastCheck: null,
  checkedRecently: true,
  lastRound: null,
  stopped: null,
  watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
  ended: null,
  needsHuman: [],
  worktreeExists: true,
  fix: null,
  ...over,
});

const task = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  name: null,
  cron: '*/2 * * * *',
  prompt: 'Run /autofix-pr tick o/r#12 --task feedc0ffee12',
  recurring: true,
  enabled: true,
  createdAt: 1,
  lastFiredAt: null,
  nextRunAt: null,
  sessionId: SESSION,
  sessionMode: 'persistent',
  modelServiceId: null,
  groupId: null,
  runs: [],
  ...over,
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mount(
  props: {
    onRunPrompt?: (prompt: string, sessionId: string) => Promise<void>;
    onStartWatch?: (request: {
      prompt: string;
      workspaceCwd?: string;
      sessionTitle?: string;
    }) => Promise<void>;
    defaultWorkspaceCwd?: string;
    workspaces?: Array<{
      id: string;
      cwd: string;
      primary: boolean;
      trusted: boolean;
      kind: 'ordinary';
    }>;
  } = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <AutofixPrWatchesDialog
          onRunPrompt={props.onRunPrompt ?? vi.fn()}
          onOpenSession={vi.fn()}
          onStartWatch={props.onStartWatch}
          defaultWorkspaceCwd={props.defaultWorkspaceCwd}
          workspaces={props.workspaces as never}
          onError={vi.fn()}
        />
      </I18nProvider>,
    );
  });
  await flush();
}

function expandFirst() {
  const toggle = container!.querySelector<HTMLButtonElement>(
    '[data-testid="watch-compact-toggle"]',
  );
  if (toggle) act(() => toggle.click());
}

function button(label: string) {
  return Array.from(container!.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  );
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

describe('AutofixPrWatchesDialog health rows', () => {
  const workspace = () => ({
    id: 'main',
    cwd: '/w/main',
    primary: true,
    trusted: true,
    kind: 'ordinary' as const,
  });

  it('keeps legacy task-less idle watches resumable', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      root: '/w/main',
      watches: [
        watch({
          checkedRecently: false,
          watch: { every: 2, reply: true, instructions: '' },
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([
      task({ prompt: 'Run /autofix-pr tick o/r#12' }),
    ]);
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    await mount({
      onRunPrompt,
      defaultWorkspaceCwd: '/w/main',
      workspaces: [workspace()],
    });
    expandFirst();
    const resume = button('Resume watch');
    expect(resume).toBeDefined();
    await act(async () => resume!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr resume 12',
      SESSION,
      '/w/main',
    );
  });

  it('does not offer restart for a health-completed watch', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      root: '/w/main',
      watches: [
        watch({ health: 'completed', stopped: null, checkedRecently: false }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([
      task({ prompt: 'Run /autofix-pr tick o/r#12 --task feedc0ffee12' }),
    ]);
    await mount({
      defaultWorkspaceCwd: '/w/main',
      workspaces: [workspace()],
    });
    expandFirst();
    expect(button('Resume watch')).toBeUndefined();
    expect(button('Restart watch')).toBeUndefined();
    expect(button('Clean up')).toBeDefined();
  });

  it('still offers restart for an ended health-completed watch', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      root: '/w/main',
      watches: [
        watch({
          health: 'completed',
          stopped: null,
          ended: { at: '2026-10-26T10:00:00.000Z', reason: 'stopped' },
          checkedRecently: false,
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([
      task({ prompt: 'Run /autofix-pr tick o/r#12 --task feedc0ffee12' }),
    ]);
    const onStartWatch = vi.fn().mockResolvedValue(undefined);
    await mount({
      onStartWatch,
      defaultWorkspaceCwd: '/w/main',
      workspaces: [workspace()],
    });
    expandFirst();
    expect(button('Restart watch')).toBeDefined();
  });
});
