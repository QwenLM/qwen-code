// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createScheduledTaskCancellation,
  createScheduledTaskDrop,
} from '../../utils/scheduledTaskManualRun';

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

import type { AutofixPrContextValue } from '../autofixPr/AutofixPrContext';

const { AutofixPrWatchesDialog } = await import('./AutofixPrWatchesDialog');
const { I18nProvider } = await import('../../i18n');
const { useAutofixPrWatches } = await import('../../hooks/useAutofixPrWatches');
const { indexAutofixPrWatches } = await import('../../utils/autofixPrWatches');
const { AutofixPrContext } = await import('../autofixPr/AutofixPrContext');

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
    onOpenSession?: (sessionId: string) => void;
    onError?: (error: unknown, fallback: string) => void;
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
    lockedWorkspace?: {
      id: string;
      cwd: string;
      primary: boolean;
      trusted: boolean;
      kind: 'ordinary';
    };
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
          onOpenSession={props.onOpenSession ?? vi.fn()}
          onStartWatch={props.onStartWatch}
          defaultWorkspaceCwd={props.defaultWorkspaceCwd}
          workspaces={props.workspaces as never}
          lockedWorkspace={props.lockedWorkspace as never}
          onError={props.onError ?? vi.fn()}
        />
      </I18nProvider>,
    );
  });
  await flush();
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

describe('AutofixPrWatchesDialog', () => {
  const workspace = (id: string, primary = false) => ({
    id,
    cwd: `/${id}`,
    primary,
    trusted: true,
    kind: 'ordinary' as const,
  });

  it('shows binding-only and Verify-only PRs in the locked workspace without crossing hosts', async () => {
    const empty = { available: true, watches: [] };
    actions.listAutofixPrWatches.mockResolvedValue(empty);
    actions.listScheduledTasks.mockResolvedValue([]);
    actions.listPrLinks.mockResolvedValueOnce({
      partial: true,
      links: [
        {
          url: 'https://www.github.com.:443/O/R/pull/4',
          kind: 'binding',
          role: 'review',
          sessionId: SESSION,
          activity: {
            observedAt: '2026-01-01',
            checks: 'failing',
            unresolvedReviewThreads: 2,
            unresolvedReviewThreadsTruncated: true,
            mergeable: 'conflicting',
          },
        },
        {
          url: 'https://ghe.example/o/r/pull/4',
          kind: 'verify',
          sessionId: 'other',
        },
      ],
      journal: {
        events: [{ channel: 'bot', repository: 'o/r', thread: 'pr:4' }],
        channelLinkMeta: {
          bot: { type: 'github', webOrigin: 'https://github.com' },
        },
      },
    });
    const onOpenSession = vi.fn();
    await mount({
      onOpenSession,
      lockedWorkspace: workspace('locked'),
      workspaces: [workspace('main', true)],
    });
    expect(actions.listPrLinks).toHaveBeenCalledWith('/locked');
    expect(actions.listPrLinks).not.toHaveBeenCalledWith('/main');
    const cards = container!.querySelectorAll('[data-pr-link]');
    expect(cards).toHaveLength(2);
    expect(cards[0]!.textContent).toContain('Bound · Review');
    expect(cards[0]!.textContent).not.toContain('Bound · review');
    expect(cards[0]!.textContent).toContain('bot · /locked');
    expect(cards[0]!.textContent).toContain(
      'CI failing · Unresolved threads: 2+ · Merge status: Conflicting',
    );
    expect(cards[1]!.textContent).not.toContain('bot');
    expect(cards[1]!.textContent).toContain('Verify watch');
    expect(cards[1]!.textContent).toContain('CI: Unknown');
    expect(container!.textContent).toContain('history are unavailable');
    cards[1]!.querySelector('button')!.click();
    expect(onOpenSession).toHaveBeenCalledWith('other', '/locked');
  });

  it('retains both clone controls but opens only the clone that owns the task', async () => {
    actions.listAutofixPrWatches.mockImplementation(async (id?: string) => ({
      available: true,
      root: id ?? '/main',
      watches: [watch()],
    }));
    actions.listScheduledTasks.mockImplementation(async (id?: string) =>
      id ? [task()] : [],
    );
    const onOpenSession = vi.fn();
    await mount({
      onOpenSession,
      workspaces: [workspace('main', true), workspace('second')],
    });
    expect(container!.querySelectorAll('[data-pr-link]')).toHaveLength(1);
    const selector = '[data-testid="autofix-pr-watch"]';
    const rows = container!.querySelectorAll(selector);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).not.toContain('Open session');
    button('Open session')!.click();
    expect(onOpenSession).toHaveBeenCalledWith(SESSION, '/second');
  });

  it('controls a verify-only task without sending a prompt', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    const verify = {
      id: 'verify',
      sessionId: SESSION,
      lifecycle: {
        role: 'verify',
        repo: 'o/r',
        pr: 7,
        state: 'active',
        revision: 'r',
      },
    };
    const paused = {
      ...verify,
      enabled: false,
      lifecycle: { ...verify.lifecycle, state: 'paused', revision: 'r2' },
    };
    let currentTask = verify;
    actions.listScheduledTasks.mockImplementation(async () => [currentTask]);
    actions.changePrLifecycle.mockImplementation(async () => {
      currentTask = paused;
    });
    const onRunPrompt = vi.fn();
    await mount({
      onRunPrompt,
      lockedWorkspace: {
        id: 'other',
        cwd: '/other',
        primary: false,
        trusted: true,
        kind: 'ordinary',
      },
    });
    const callsBefore = actions.listScheduledTasks.mock.calls.length;
    await act(async () => button('Pause task')!.click());
    expect(actions.changePrLifecycle).toHaveBeenCalledWith(
      verify,
      'pause',
      'other',
    );
    expect(actions.listScheduledTasks.mock.calls.length).toBeGreaterThan(
      callsBefore,
    );
    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(button('Resume task')).toBeDefined();
    expect(button('Pause task')).toBeUndefined();
  });
  it('lists the watches with their state, opening and stopping each in the session its task is bound to', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch({
          fix: {
            attempt: '0123456789ab',
            startedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
            fresh: true,
          },
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([task()]);
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onOpenSession = vi.fn();
    await mount({ onRunPrompt, onOpenSession });
    const text = container!.textContent ?? '';
    expect(text).toContain('o/r#12');
    expect(text).toContain('Fixing in the background (6 min)');
    expect(container!.querySelector('a')?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/12',
    );
    act(() => button('Open session')!.click());
    expect(onOpenSession).toHaveBeenCalledWith(SESSION);
    await act(async () => button('Stop watch')!.click());
    expect(onRunPrompt).toHaveBeenCalledWith('/autofix-pr stop 12', SESSION);
  });

  it.each([
    {
      label: 'a dropped stop reports, since it never reached the daemon',
      error: createScheduledTaskDrop('superseded by another run'),
      expectError: true,
    },
    {
      label: 'a refused stop reports, since it never reached the daemon either',
      error: createScheduledTaskCancellation(
        'Another scheduled run is already dispatching',
      ),
      expectError: true,
    },
    {
      label: 'an untagged abort stays silent (a cleared session)',
      error: new DOMException('Session cleared', 'AbortError'),
      expectError: false,
    },
  ])('$label', async ({ error, expectError }) => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch({
          fix: {
            attempt: '0123456789ab',
            startedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
            fresh: true,
          },
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([task()]);
    const onRunPrompt = vi.fn().mockRejectedValue(error);
    const onError = vi.fn();
    await mount({ onRunPrompt, onError });

    await act(async () => button('Stop watch')!.click());

    // This drives runRowAction itself, not just the onError prop: restoring the
    // old swallow-every-abort catch must turn the first two cases red.
    if (expectError) {
      expect(onError).toHaveBeenCalledWith(error, 'Could not stop the watch');
    } else {
      expect(onError).not.toHaveBeenCalled();
    }
  });

  it('says where to stop a watch no session of this Web Shell runs', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch(),
        watch({
          pr: 13,
          url: 'https://github.com/o/r/pull/13',
          watch: null,
          ended: { at: '2026-10-26T10:00:00.000Z', reason: 'stopped' },
        }),
      ],
    });
    // The live watch's task is another session's: a take-over moved it.
    actions.listScheduledTasks.mockResolvedValue([
      task({ sessionId: 'another' }),
    ]);
    await mount();
    expect(button('Stop watch')).toBeUndefined();
    const text = container!.textContent ?? '';
    expect(text).toContain('Owned by a session outside this Web Shell');
    expect(text).toContain('Stopped: stopped');
    expect(text).toContain('/autofix-pr stop 13 cleans it up');
  });

  it("lists each workspace's watches under it, reading the primary by its own route", async () => {
    actions.listAutofixPrWatches.mockImplementation(async (id?: string) => ({
      available: true,
      watches: id === 'second' ? [watch({ pr: 40, url: 'u40' })] : [watch()],
    }));
    actions.listScheduledTasks.mockResolvedValue([]);
    await mount({
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'second',
          cwd: '/w/second',
          primary: false,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'third',
          cwd: '/w/third',
          primary: false,
          trusted: false,
          kind: 'ordinary',
        },
      ],
    });
    expect(actions.listAutofixPrWatches.mock.calls).toEqual([
      [undefined],
      ['second'],
    ]);
    const text = container!.textContent ?? '';
    expect(text).toContain('o/r#12');
    expect(text).toContain('o/r#40');
  });

  it('names the one workspace of a single-project daemon when it opens or stops a watch', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [watch()],
    });
    actions.listScheduledTasks.mockResolvedValue([task()]);
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onOpenSession = vi.fn();
    await mount({
      onRunPrompt,
      onOpenSession,
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });
    // By the primary's own route.
    expect(actions.listAutofixPrWatches.mock.calls).toEqual([[undefined]]);
    act(() => button('Open session')!.click());
    expect(onOpenSession).toHaveBeenCalledWith(SESSION, '/w/main');
    await act(async () => button('Stop watch')!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr stop 12',
      SESSION,
      '/w/main',
    );
  });

  it('reads a locked workspace by its own route only', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    const second = {
      id: 'second',
      cwd: '/w/second',
      primary: false,
      trusted: true,
      kind: 'ordinary' as const,
    };
    await mount({ workspaces: [second], lockedWorkspace: second });
    expect(actions.listAutofixPrWatches.mock.calls).toEqual([['second']]);
    // Read again with every reload of the watches: the same workspace.
    expect(
      new Set(actions.listScheduledTasks.mock.calls.map((call) => call[0])),
    ).toEqual(new Set(['second']));
  });

  it("lists a clone's watch once, its owner found in whichever workspace holds its task", async () => {
    // Two checkouts of one clone, both registered: the same watches.
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      root: '/w/main',
      watches: [watch({ health: 'stalled' })],
    });
    actions.listScheduledTasks.mockImplementation(async (id?: string) =>
      id === 'linked' ? [task()] : [],
    );
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onOpenSession = vi.fn();
    await mount({
      onRunPrompt,
      onOpenSession,
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'linked',
          cwd: '/w/linked',
          primary: false,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });
    expect(
      container!.querySelectorAll('[data-testid="autofix-pr-watch"]'),
    ).toHaveLength(1);
    // Restored in the workspace of its task, not the one it is listed under.
    act(() => button('Open session')!.click());
    expect(onOpenSession).toHaveBeenCalledWith(SESSION, '/w/linked');
    await act(async () => button('Resume watch')!.click());
    expect(onRunPrompt.mock.calls).toEqual([
      ['/autofix-pr resume 12', SESSION, '/w/linked'],
    ]);
    await act(async () => button('Stop watch')!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr stop 12',
      SESSION,
      '/w/linked',
    );
  });

  it('does not borrow a matching task and session ID from another clone', async () => {
    actions.listAutofixPrWatches.mockImplementation(async (id?: string) => ({
      available: true,
      root: id ? '/other' : '/repo',
      watches: [watch()],
    }));
    actions.listScheduledTasks.mockImplementation(async (id?: string) =>
      id ? [task()] : [],
    );
    const onRunPrompt = vi.fn();
    await mount({
      onRunPrompt,
      workspaces: [
        {
          id: 'main',
          cwd: '/repo',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'other',
          cwd: '/other',
          primary: false,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });
    const cards = container!.querySelectorAll(
      '[data-testid="autofix-pr-watch"]',
    );
    expect(cards).toHaveLength(2);
    expect(cards[0]!.textContent).not.toContain('Stop watch');
    await act(async () => button('Stop watch')!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr stop 12',
      SESSION,
      '/other',
    );
    expect(actions.listScheduledTasks).toHaveBeenCalledTimes(4);
  });

  it('sends a watch no gate checks to a session here, not to a terminal', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [watch({ checkedRecently: false })],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    await mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Not checked recently');
    expect(text).not.toContain('outside this Web Shell');
    expect(text).toContain('original session');
    expect(button('Resume watch')).toBeUndefined();
  });

  it('shows an empty list, and the watches it could not read', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    await mount();
    expect(container!.textContent).toContain('No /autofix-pr watch yet');
    act(() => root?.unmount());
    container?.remove();
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
      unreadable: [{ pr: 9, error: 'state.json: bad' }],
    });
    await mount();
    const text = container!.textContent ?? '';
    expect(text).not.toContain('No /autofix-pr watch yet');
    expect(text).toContain(
      'Could not read the watch of PR #9: state.json: bad',
    );
  });

  it('deduplicates unreadable state-file notices across workspaces sharing a clone', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      root: '/w/main',
      watches: [],
      unreadable: [{ pr: 9, error: '<worktree>: bad state' }],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    await mount({
      workspaces: [
        {
          id: 'primary',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'linked',
          cwd: '/w/linked',
          primary: false,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });
    const text = container!.textContent ?? '';
    const occurrences =
      text.split('Could not read the watch of PR #9: <worktree>: bad state')
        .length - 1;
    expect(occurrences).toBe(1);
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
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });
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
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });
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
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });
    expect(button('Restart watch')).toBeDefined();
  });

  it('allows explicit restart and cleanup but never resumes in a new session', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch({ pr: 12, checkedRecently: false }),
        watch({
          pr: 13,
          url: 'https://github.com/o/r/pull/13',
          watch: null,
          ended: { at: '2026-10-26T10:00:00.000Z', reason: 'stopped' },
        }),
        watch({
          pr: 14,
          url: 'https://github.com/o/r/pull/14',
          stopped: 'merged',
          checkedRecently: false,
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    const onStartWatch = vi.fn().mockResolvedValue(undefined);
    await mount({
      onStartWatch,
      defaultWorkspaceCwd: '/w/main',
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });

    expect(button('Resume watch')).toBeUndefined();
    expect(container!.textContent).toContain('original session');
    expect(onStartWatch).not.toHaveBeenCalled();

    await act(async () => button('Restart watch')!.click());
    expect(onStartWatch).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/13',
      workspaceCwd: '/w/main',
      sessionTitle: 'Watch PR #13',
    });

    const cleanUpButtons = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((b) => b.textContent === 'Clean up');
    expect(cleanUpButtons).toHaveLength(2);
    await act(async () => cleanUpButtons[0]!.click());
    expect(onStartWatch).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr stop 13',
      workspaceCwd: '/w/main',
      sessionTitle: 'Watch PR #13',
    });
    await act(async () => cleanUpButtons[1]!.click());
    expect(onStartWatch).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr stop 14',
      workspaceCwd: '/w/main',
      sessionTitle: 'Watch PR #14',
    });

    // Clicking "Watch a PR" opens StartAutofixPrDialog.
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="autofix-pr-add-watch"]',
        )!
        .click();
    });
    await flush();
    expect(document.body.textContent).toContain('Watch a pull request');
  });

  it('resumes an owned idle watch in its owning session', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [watch({ checkedRecently: false })],
    });
    actions.listScheduledTasks.mockResolvedValue([task()]);
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    await mount({
      onRunPrompt,
      onStartWatch: vi.fn().mockResolvedValue(undefined),
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });

    await act(async () => button('Resume watch')!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr resume 12',
      SESSION,
      '/w/main',
    );
  });

  it('uses --in-place --watch when restarting an in-place watch and disables all cards while one action is in flight', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch({
          pr: 12,
          watch: null,
          inPlace: true,
          checkedRecently: false,
        }),
        watch({
          pr: 13,
          url: 'https://github.com/o/r/pull/13',
          checkedRecently: false,
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([
      task({ prompt: 'Run /autofix-pr tick o/r#13 --task feedc0ffee12' }),
    ]);
    let resolveStart!: () => void;
    const onStartWatch = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    );
    await mount({
      onStartWatch,
      defaultWorkspaceCwd: '/w/main',
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });

    const restartBtn = button('Restart watch')!;
    const resumeBtn = button('Resume watch')!;
    expect(restartBtn.disabled).toBe(false);
    expect(resumeBtn.disabled).toBe(false);

    act(() => restartBtn.click());
    expect(onStartWatch).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/12 --in-place --watch',
      workspaceCwd: '/w/main',
      sessionTitle: 'Watch PR #12',
    });
    // Second card's buttons are also disabled while first card's action is in flight.
    expect(restartBtn.disabled).toBe(true);
    expect(resumeBtn.disabled).toBe(true);

    await act(async () => {
      resolveStart();
      await Promise.resolve();
    });
    expect(restartBtn.disabled).toBe(false);
    expect(resumeBtn.disabled).toBe(false);
  });

  it('consumes shared AutofixPrContext without duplicate polling and triggers reload once on mount', async () => {
    const sharedLists = new Map([
      ['', { available: true, watches: [watch({ checkedRecently: false })] }],
    ]);
    const reload = vi.fn().mockResolvedValue(undefined);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        sharedLists,
        new Map([['', '/w/main']]),
      ),
      lists: sharedLists,
      error: null,
      loaded: true,
      reload,
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    actions.listScheduledTasks.mockResolvedValue([]);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <AutofixPrWatchesDialog
              onRunPrompt={vi.fn()}
              onOpenSession={vi.fn()}
              onStartWatch={vi.fn()}
              defaultWorkspaceCwd="/w/main"
              onError={vi.fn()}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();

    expect(reload).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledWith({ skipIfHidden: true });
    expect(actions.listAutofixPrWatches).not.toHaveBeenCalled();
    expect(container.textContent).toContain('o/r#12');
  });

  it('renders only one Watch a PR button in empty state and handles merged checkedRecently, owned phases, unowned cleanup, and new-session hints', async () => {
    // R2-10: empty state renders exactly one Watch a PR button.
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    await mount({
      onStartWatch: vi.fn().mockResolvedValue(undefined),
      defaultWorkspaceCwd: '/w/main',
    });
    expect(
      container!.querySelectorAll('[data-testid="autofix-pr-add-watch"]'),
    ).toHaveLength(1);
    act(() => root?.unmount());

    // R2-11, R2-12, R2-13, R2-14:
    const ownedMergedTask = task({
      prompt: 'Run /autofix-pr tick o/r#22 --task feedc0ffee22',
      sessionId: 'sess-22',
    });
    const ownedAbandonedTask = task({
      prompt: 'Run /autofix-pr tick o/r#23 --task feedc0ffee23',
      sessionId: 'sess-23',
    });
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch({
          pr: 21,
          url: 'https://github.com/o/r/pull/21',
          stopped: 'merged',
          checkedRecently: true,
        }),
        watch({
          pr: 22,
          url: 'https://github.com/o/r/pull/22',
          session: 'sess-22',
          stopped: 'merged',
          checkedRecently: true,
          watch: {
            every: 2,
            reply: true,
            instructions: '',
            task: 'feedc0ffee22',
          },
        }),
        watch({
          pr: 23,
          url: 'https://github.com/o/r/pull/23',
          session: 'sess-23',
          fix: { attempt: '0123456789ab', startedAt: null, fresh: false },
          watch: {
            every: 2,
            reply: true,
            instructions: '',
            task: 'feedc0ffee23',
          },
        }),
        watch({
          pr: 24,
          url: 'https://github.com/o/r/pull/24',
          checkedRecently: false,
        }),
        watch({
          pr: 25,
          url: 'https://github.com/o/r/pull/25',
          watch: null,
          checkedRecently: false,
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([
      ownedMergedTask,
      ownedAbandonedTask,
    ]);
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onStartWatch = vi.fn().mockResolvedValue(undefined);
    await mount({
      onRunPrompt,
      onStartWatch,
      defaultWorkspaceCwd: '/w/main',
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });

    const cards = Array.from(
      container!.querySelectorAll('[data-testid="autofix-pr-watch"]'),
    );
    expect(cards.map((card) => card.querySelector('a')?.textContent)).toEqual([
      'o/r#23',
      'o/r#24',
      'o/r#25',
      'o/r#21',
      'o/r#22',
    ]);
    expect(cards[3]!.closest('details')?.open).toBe(false);
    cards.sort((a, b) =>
      a
        .querySelector('a')!
        .textContent!.localeCompare(b.querySelector('a')!.textContent!),
    );
    const cardButtons = (idx: number) =>
      Array.from(cards[idx]!.querySelectorAll<HTMLButtonElement>('button'));

    // R2-11: unowned merged + checkedRecently: true -> Clean up, not outsideDaemon
    expect(cards[0]!.textContent).not.toContain('outside this Web Shell');
    expect(cardButtons(0).map((b) => b.textContent)).toEqual(['Clean up']);
    expect(cardButtons(0)[0]!.title).toContain('new session');

    // R2-12: owned merged -> Open session + Clean up (runs in owning session)
    expect(cardButtons(1).map((b) => b.textContent)).toEqual([
      'Open session',
      'Clean up',
    ]);
    await act(async () => cardButtons(1)[1]!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr stop 22',
      'sess-22',
      '/w/main',
    );

    // R2-12: owned abandonedFix -> Open session + Resume watch + Stop watch
    expect(cardButtons(2).map((b) => b.textContent)).toEqual([
      'Open session',
      'Resume watch',
      'Stop watch',
    ]);
    await act(async () => cardButtons(2)[1]!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr resume 23',
      'sess-23',
      '/w/main',
    );

    // R2-13: unowned idle -> Stop watch tooltip names "new session"
    const stop24 = cardButtons(3).find((b) => b.textContent === 'Stop watch')!;
    expect(stop24.title).toContain('new session');

    // R2-14: unowned unscheduled -> Restart watch + Clean up
    expect(cardButtons(4).map((b) => b.textContent)).toEqual([
      'Restart watch',
      'Clean up',
    ]);
    await act(async () => cardButtons(4)[1]!.click());
    expect(onStartWatch).toHaveBeenCalledWith({
      prompt: '/autofix-pr stop 25',
      workspaceCwd: '/w/main',
      sessionTitle: 'Watch PR #25',
    });
  });

  it('does not fire a shared batch reload when mounted while document.hidden is true, and catches up on visibility resume', async () => {
    actions.listAutofixPrWatchesBatch.mockReset().mockResolvedValue(
      new Map([
        ['ws-primary', { ok: true, list: { available: true, watches: [] } }],
        ['ws-linked', { ok: true, list: { available: true, watches: [] } }],
      ]),
    );
    actions.listScheduledTasks.mockResolvedValue([]);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });

    function WrappedDialog() {
      const watches = useAutofixPrWatches(true, [undefined, 'ws-linked'], {
        activeView: true,
        batchAvailable: true,
        primaryWorkspaceId: 'ws-primary',
      });
      const ctx: AutofixPrContextValue = {
        watchIndex: indexAutofixPrWatches(watches.lists, new Map()),
        lists: watches.lists,
        error: watches.error,
        loaded: watches.loaded,
        reload: watches.reload,
        canStartInWorkspace: () => true,
        startInNewSession: vi.fn().mockResolvedValue(undefined),
        startInSession: vi.fn().mockResolvedValue(undefined),
        openWatch: vi.fn().mockResolvedValue(undefined),
      };
      return (
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <AutofixPrWatchesDialog
              onRunPrompt={vi.fn()}
              onOpenSession={vi.fn()}
              onStartWatch={vi.fn()}
              defaultWorkspaceCwd="/w/main"
              onError={vi.fn()}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      await act(async () => {
        root!.render(<WrappedDialog />);
      });
      await flush();
      expect(actions.listAutofixPrWatchesBatch).not.toHaveBeenCalled();

      Object.defineProperty(document, 'hidden', {
        configurable: true,
        value: false,
      });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await flush();
      expect(actions.listAutofixPrWatchesBatch).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        value: false,
      });
    }
  });

  it('shows the partial PR-link banner when a multi-workspace daemon has an untrusted secondary workspace', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    actions.listPrLinks.mockResolvedValue({ links: [], partial: false });
    await mount({
      workspaces: [
        {
          id: 'w-main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'w-untrusted',
          cwd: '/w/untrusted',
          primary: false,
          trusted: false,
          kind: 'ordinary',
        },
      ],
      defaultWorkspaceCwd: '/w/main',
    });
    expect(actions.listPrLinks).toHaveBeenCalledTimes(1);
    expect(actions.listPrLinks).toHaveBeenCalledWith('/w/main');
    expect(container!.textContent).toContain(
      'Some PR links or Channel history are unavailable.',
    );
    expect(container!.textContent).not.toContain('No /autofix-pr watch yet');
  });
});
