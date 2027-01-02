// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';

const messageSpy = vi.hoisted(() => ({
  messages: [] as Array<{ content?: unknown }>,
}));

vi.mock('../MessageList', () => ({
  MessageList: (props: { messages?: Array<{ content?: unknown }> }) => {
    messageSpy.messages = props.messages ?? [];
    return null;
  },
}));
vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));

it('requires explicit server support before exposing Managed Git', () => {
  const options = {
    baseUrl: 'https://managed.example',
    enableWorkspaceBinding: true,
    productScope: 'tenant:actor',
  };
  expect(createJavaManagedAgentProvider(options).workspaceGit).toBeUndefined();
  expect(
    createJavaManagedAgentProvider({ ...options, enableWorkspaceGit: true })
      .workspaceGit?.readWorkspaceGit,
  ).toBeTypeOf('function');
});

const cases = [
  'workspace',
  'session',
  'credentials',
  'credentials-switch',
  'claimed',
  'unsupported',
  'selected',
  'selected-session',
];
it.each(cases)(
  'respects Git capability, routing and focus: %s',
  async (kind) => {
    stubMatchMedia(true);
    const container = document.body.appendChild(document.createElement('div'));
    const slot = document.body.appendChild(document.createElement('aside'));
    const root = createRoot(container);
    const workspace = { workspaceId: 'ws', cwdRelative: '.' };
    const session = makeManagedSessionSummary('s1', {
      title: 'Task',
      workspace,
    });
    const discovery = kind.startsWith('selected');
    const credentials = kind.startsWith('credentials');
    const selectedWorkspace = {
      workspaceId: 'ws',
      displayName: 'Project',
      state: 'active',
      defaultCwdRelative: 'src',
      canCreateSession: true,
    };
    const capabilities = vi.fn().mockResolvedValue({ gitInspect: false });
    const read = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'forbidden', 'Denied'),
      );
    const provider: ManagedAgentProvider = {
      storageKey: 'git-menu',
      canCancel: false,
      workspaceGit: {
        readWorkspaceGit: vi.fn().mockRejectedValue(new Error('Unavailable')),
        getWorkspaceGitHubCredentialStatus: vi
          .fn()
          .mockResolvedValue({ source: 'none', configured: false }),
        setWorkspaceGitHubCredential: vi.fn(),
      },
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [{ ...workspace, displayName: 'Project', state: 'active' }],
          defaultWorkspace: discovery ? selectedWorkspace : undefined,
          supported: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      listSessions: vi.fn().mockResolvedValue({ sessions: [session] }),
      getSession: vi.fn().mockResolvedValue(session),
      getTranscript: vi.fn().mockResolvedValue(makeManagedSessionTranscript()),
      subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
    };
    async function press(el: HTMLElement, key: string) {
      await act(async () => {
        el.focus();
        el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    }
    const render = (current: ManagedAgentProvider) =>
      act(async () =>
        root.render(
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId={kind === 'selected' ? undefined : 's1'}
              onSelectSession={vi.fn()}
              managedAgentProvider={current}
              navigationTarget={slot}
            />
          </I18nProvider>,
        ),
      );
    try {
      await render(
        discovery
          ? {
              ...provider,
              workspaceGit: undefined,
              gitDiscovery: { capabilities, readWorkspaceGit: read },
            }
          : kind === 'unsupported'
            ? { ...provider, workspaceGit: undefined }
            : provider,
      );
      if (kind === 'unsupported') {
        expect(slot.textContent).toContain('Project');
        expect(slot.textContent).toContain('Task');
        expect(slot.querySelector('[aria-label="Git: Project"]')).toBeNull();
        const rowMenu = slot.querySelector<HTMLButtonElement>(
          '[aria-label="Session actions: Task"]',
        );
        expect(rowMenu).not.toBeNull();
        await press(rowMenu!, 'Enter');
        const menuItems = Array.from(
          document.querySelectorAll<HTMLElement>('[role=menuitem]'),
        ).map((el) => el.textContent);
        expect(menuItems).toContain('Session details');
        expect(menuItems).not.toContain('Copy session link');
        expect(menuItems).not.toContain('Git');
        await act(async () => {
          document.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Escape',
              bubbles: true,
              cancelable: true,
            }),
          );
        });
        return;
      }
      const label = kind.endsWith('session')
        ? 'Session actions: Task'
        : 'Git: Project';
      const trigger = slot.querySelector<HTMLButtonElement>(
        `[aria-label="${label}"]`,
      )!;
      await press(trigger, 'Enter');
      const item = Array.from(
        document.querySelectorAll<HTMLElement>('[role=menuitem]'),
      ).find(
        (el) =>
          el.textContent === (credentials ? 'Git HTTPS credentials' : 'Git'),
      )!;
      if (discovery) {
        expect(capabilities).toHaveBeenCalledOnce();
        expect(document.body.textContent).not.toContain(
          'Git HTTPS credentials',
        );
        // A failed discovery revokes the Git entry without removing the
        // surfaces that do not depend on it.
        const rowTrigger =
          kind === 'selected'
            ? null
            : slot.querySelector<HTMLButtonElement>(
                '[aria-label="Session actions: Task"]',
              );
        if (kind !== 'selected') expect(rowTrigger).not.toBeNull();
        await press(item, 'Enter');
        expect(read).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledWith(
          {
            operation: 'status',
            ...(kind === 'selected'
              ? { workspaceId: 'ws', cwdRelative: 'src' }
              : { sessionId: 's1' }),
          },
          expect.any(AbortSignal),
        );
        if (kind === 'selected') {
          expect(slot.querySelector('[aria-label="Git: Project"]')).toBeNull();
        } else {
          expect(
            slot.querySelector('[aria-label="Session actions: Task"]'),
          ).not.toBeNull();
        }
        if (rowTrigger) {
          await press(rowTrigger, 'Enter');
          const remaining = Array.from(
            document.querySelectorAll<HTMLElement>('[role=menuitem]'),
          ).map((el) => el.textContent);
          expect(remaining).not.toContain('Git');
          expect(remaining).toContain('Session details');
          await act(async () => {
            document.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'Escape',
                bubbles: true,
                cancelable: true,
              }),
            );
          });
        }
        return;
      }
      await press(item, 'Enter');
      expect(item.isConnected).toBe(false);
      const git = provider.workspaceGit!;
      if (credentials) {
        expect(git.readWorkspaceGit).not.toHaveBeenCalled();
        expect(git.getWorkspaceGitHubCredentialStatus).toHaveBeenCalledWith(
          'ws',
          expect.any(AbortSignal),
        );
      } else {
        expect(git.getWorkspaceGitHubCredentialStatus).not.toHaveBeenCalled();
        expect(git.readWorkspaceGit).toHaveBeenCalledOnce();
        expect(git.readWorkspaceGit).toHaveBeenCalledWith(
          {
            ...(kind === 'session' ? { sessionId: 's1' } : workspace),
            operation: 'status',
          },
          expect.any(AbortSignal),
        );
      }
      expect(document.querySelector('[role=dialog]')).toBeTruthy();
      if (kind === 'credentials-switch') {
        const getWorkspaceGitHubCredentialStatus = vi
          .fn()
          .mockResolvedValue({ source: 'none', configured: false });
        await render({
          ...provider,
          workspaceGit: { ...git, getWorkspaceGitHubCredentialStatus },
        });
        expect(document.querySelector('[role=dialog]')).toBeNull();
        expect(getWorkspaceGitHubCredentialStatus).not.toHaveBeenCalled();
        return;
      }
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(document.querySelector('[role=dialog]')).toBeNull();
      const other = slot.appendChild(document.createElement('button'));
      if (kind === 'claimed') other.focus();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(
        document.activeElement === (kind === 'claimed' ? other : trigger),
      ).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      slot.remove();
      vi.unstubAllGlobals();
    }
  },
);

it('keeps an open dialog and its in-flight read across unchanged focus revalidation, then revokes on denial', async () => {
  stubMatchMedia(true);
  const slot = document.body.appendChild(document.createElement('div'));
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const workspace = {
    workspaceId: 'ws',
    displayName: 'Project',
    state: 'active',
    defaultCwdRelative: 'src',
    canCreateSession: true,
  };
  let signal: AbortSignal | undefined;
  const read = vi.fn().mockImplementation(
    (_request: unknown, nextSignal: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal = nextSignal;
        nextSignal.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      }),
  );
  const first = Promise.resolve({ gitInspect: false });
  const pendingRecheck = createDeferred<{ gitInspect: boolean }>();
  const capabilities = vi
    .fn()
    .mockReturnValueOnce(first)
    .mockReturnValueOnce(pendingRecheck.promise)
    .mockRejectedValueOnce(
      new JavaManagedAgentHttpError(503, 'workspace_files_busy', 'Busy'),
    )
    .mockRejectedValueOnce(
      new JavaManagedAgentHttpError(429, 'rate_limited', 'Slow down'),
    )
    .mockRejectedValueOnce(
      new JavaManagedAgentHttpError(403, 'forbidden', 'Denied'),
    );
  const providerBase = (): ManagedAgentProvider => ({
    storageKey: 'git-focus',
    canCancel: false,
    workspaceBinding: {
      agentId: 'agent',
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
      }),
      get: vi.fn(),
      createEmpty: vi.fn(),
    },
    listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  });
  async function press(el: HTMLElement) {
    await act(async () => {
      el.focus();
      el.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  }
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId={undefined}
            onSelectSession={vi.fn()}
            navigationTarget={slot}
            managedAgentProvider={
              {
                ...providerBase(),
                workspaceGit: undefined,
                gitDiscovery: { capabilities, readWorkspaceGit: read },
              } as ManagedAgentProvider
            }
          />
        </I18nProvider>,
      ),
    );
    let slotButton = slot.querySelector<HTMLButtonElement>(
      '[aria-label="Git: Project"]',
    );
    for (let attempt = 0; !slotButton && attempt < 20; attempt++) {
      await act(async () => new Promise((done) => setTimeout(done, 25)));
      slotButton = slot.querySelector<HTMLButtonElement>(
        '[aria-label="Git: Project"]',
      );
    }
    expect(slotButton).not.toBeNull();
    await press(slotButton!);
    const item = Array.from(
      document.querySelectorAll<HTMLElement>('[role=menuitem]'),
    ).find((el) => el.textContent === 'Git')!;
    await press(item);
    const openedDialog = document.querySelector('[role=dialog]');
    expect(openedDialog).not.toBeNull();
    expect(signal?.aborted).toBe(false);

    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(slotButton!.isConnected).toBe(true);
    expect(document.querySelector('[role=dialog]')).toBe(openedDialog);
    expect(signal?.aborted).toBe(false);

    await act(async () => pendingRecheck.resolve({ gitInspect: false }));
    expect(document.querySelector('[role=dialog]')).toBe(openedDialog);
    expect(signal?.aborted).toBe(false);

    await act(async () => window.dispatchEvent(new Event('focus')));
    for (let attempt = 0; capabilities.mock.calls.length < 3; attempt++) {
      if (attempt > 20) break;
      await act(async () => new Promise((done) => setTimeout(done, 10)));
    }
    expect(capabilities).toHaveBeenCalledTimes(3);
    expect(document.querySelector('[role=dialog]')).toBe(openedDialog);
    expect(signal?.aborted).toBe(false);

    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(capabilities).toHaveBeenCalledTimes(4);
    expect(document.querySelector('[role=dialog]')).toBe(openedDialog);
    expect(signal?.aborted).toBe(false);

    await act(async () => window.dispatchEvent(new Event('focus')));
    for (
      let attempt = 0;
      capabilities.mock.calls.length < 5 ||
      document.querySelector('[role=dialog]') !== null;
      attempt++
    ) {
      if (attempt > 20) break;
      await act(async () => new Promise((done) => setTimeout(done, 10)));
    }
    expect(capabilities).toHaveBeenCalledTimes(5);
    expect(document.querySelector('[role=dialog]')).toBeNull();
    expect(slotButton!.isConnected).toBe(false);
    expect(signal?.aborted).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    slot.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps the Git dialog open on transient 503 status errors', async () => {
  stubMatchMedia(true);
  const slot = document.body.appendChild(document.createElement('div'));
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const workspace = {
    workspaceId: 'ws',
    displayName: 'Project',
    state: 'active',
    defaultCwdRelative: 'src',
    canCreateSession: true,
  };
  const pendingStatus = createDeferred<{
    operation: 'status';
    data: {
      v: number;
      branch: string;
      staged: number;
      unstaged: number;
      untracked: number;
      conflicted: number;
      hasHead: boolean;
    };
  }>();
  const read = vi
    .fn()
    .mockRejectedValueOnce(
      new JavaManagedAgentHttpError(503, 'workspace_files_busy', 'Busy'),
    )
    .mockReturnValueOnce(pendingStatus.promise);
  const provider: ManagedAgentProvider = {
    storageKey: 'git-transient',
    canCancel: false,
    workspaceBinding: {
      agentId: 'agent',
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
      }),
      get: vi.fn(),
      createEmpty: vi.fn(),
    },
    gitDiscovery: {
      capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
      readWorkspaceGit: read,
    },
    listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId={undefined}
            onSelectSession={vi.fn()}
            navigationTarget={slot}
            managedAgentProvider={provider}
          />
        </I18nProvider>,
      ),
    );
    let trigger = slot.querySelector<HTMLButtonElement>(
      '[aria-label="Git: Project"]',
    );
    for (let attempt = 0; !trigger && attempt < 20; attempt++) {
      await act(async () => new Promise((done) => setTimeout(done, 25)));
      trigger = slot.querySelector<HTMLButtonElement>(
        '[aria-label="Git: Project"]',
      );
    }
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const item = Array.from(
      document.querySelectorAll<HTMLElement>('[role=menuitem]'),
    ).find((el) => el.textContent === 'Git')!;
    await act(async () => {
      item.click();
      await new Promise((done) => setTimeout(done, 30));
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
    const retry = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
    ).find((el) => el.textContent === 'Try again');
    expect(retry).toBeTruthy();
    await act(async () => {
      retry!.focus();
      retry!.click();
      await new Promise((done) => setTimeout(done, 30));
    });
    expect(
      read.mock.calls.filter(([req]) => req.operation === 'status'),
    ).toHaveLength(2);
    const retryingButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
    ).find((el) => el.textContent === 'Loading changes…');
    expect(retryingButton).toBeTruthy();
    expect(retryingButton?.getAttribute('aria-disabled')).toBe('true');
    await act(async () => retryingButton!.click());
    expect(
      read.mock.calls.filter(([req]) => req.operation === 'status'),
    ).toHaveLength(2);

    await act(async () => {
      pendingStatus.resolve({
        operation: 'status',
        data: {
          v: 2,
          branch: 'recovered-branch',
          staged: 0,
          unstaged: 1,
          untracked: 0,
          conflicted: 0,
          hasHead: true,
        },
      });
      await new Promise((done) => setTimeout(done, 40));
    });
    const dialogText = document.querySelector('[role=dialog]')?.textContent;
    expect(dialogText).toContain('recovered-branch');
    const result = document.querySelector('[role=dialog] [tabindex="-1"]');
    expect(result?.textContent).toContain('recovered-branch');
    expect(document.activeElement).toBe(result);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    slot.remove();
    vi.unstubAllGlobals();
  }
});

it('does not steal focus on status retry recovery when focus moved away meanwhile', async () => {
  stubMatchMedia(true);
  const slot = document.body.appendChild(document.createElement('div'));
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const workspace = {
    workspaceId: 'ws',
    displayName: 'Project',
    state: 'active',
    defaultCwdRelative: 'src',
    canCreateSession: true,
  };
  const pendingStatus = createDeferred<{
    operation: 'status';
    data: {
      v: number;
      branch: string;
      staged: number;
      unstaged: number;
      untracked: number;
      conflicted: number;
      hasHead: boolean;
    };
  }>();
  const read = vi
    .fn()
    .mockRejectedValueOnce(
      new JavaManagedAgentHttpError(503, 'workspace_files_busy', 'Busy'),
    )
    .mockReturnValueOnce(pendingStatus.promise);
  const provider: ManagedAgentProvider = {
    storageKey: 'git-focus-steal',
    canCancel: false,
    workspaceBinding: {
      agentId: 'agent',
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
      }),
      get: vi.fn(),
      createEmpty: vi.fn(),
    },
    gitDiscovery: {
      capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
      readWorkspaceGit: read,
    },
    listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId={undefined}
            onSelectSession={vi.fn()}
            navigationTarget={slot}
            managedAgentProvider={provider}
          />
        </I18nProvider>,
      ),
    );
    let trigger = slot.querySelector<HTMLButtonElement>(
      '[aria-label="Git: Project"]',
    );
    for (let attempt = 0; !trigger && attempt < 20; attempt++) {
      await act(async () => new Promise((done) => setTimeout(done, 25)));
      trigger = slot.querySelector<HTMLButtonElement>(
        '[aria-label="Git: Project"]',
      );
    }
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger!.focus();
      trigger!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const item = Array.from(
      document.querySelectorAll<HTMLElement>('[role=menuitem]'),
    ).find((el) => el.textContent === 'Git')!;
    await act(async () => {
      item.click();
      await new Promise((done) => setTimeout(done, 30));
    });
    const retry = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
    ).find((el) => el.textContent === 'Try again')!;
    await act(async () => {
      retry.focus();
      retry.click();
    });
    const closeBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
    ).find((el) => el.textContent === 'Close')!;
    await act(async () => {
      closeBtn.focus();
    });
    expect(document.activeElement).toBe(closeBtn);
    await act(async () => {
      pendingStatus.resolve({
        operation: 'status',
        data: {
          v: 2,
          branch: 'moved-away-branch',
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 0,
          hasHead: true,
        },
      });
      await new Promise((done) => setTimeout(done, 40));
    });
    expect(document.querySelector('[role=dialog]')?.textContent).toContain(
      'moved-away-branch',
    );
    expect(document.activeElement).toBe(closeBtn);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    slot.remove();
    vi.unstubAllGlobals();
  }
});

it.each([503, 401])(
  'handles session summary poll status %i per summary gate rules',
  async (status) => {
    stubMatchMedia(true);
    vi.useFakeTimers();
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const summary = makeManagedSessionSummary('s1', {
      workspace: { workspaceId: 'ws', cwdRelative: '.' },
    });
    let rejectSummary = false;
    const getSession = vi
      .fn()
      .mockImplementation(() =>
        rejectSummary
          ? Promise.reject(
              new JavaManagedAgentHttpError(
                status,
                'poll_error',
                'poll failure',
              ),
            )
          : Promise.resolve(summary),
      );
    let readSignal: AbortSignal | undefined;
    const provider: ManagedAgentProvider = {
      storageKey: 'git-poll',
      canCancel: false,
      gitDiscovery: {
        capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
        readWorkspaceGit: vi.fn().mockImplementation(
          (_req: unknown, signal: AbortSignal) =>
            new Promise(() => {
              readSignal = signal;
            }),
        ),
      },
      listSessions: vi.fn().mockResolvedValue({ sessions: [summary] }),
      getSession,
      getTranscript: vi
        .fn()
        .mockResolvedValue(makeManagedSessionTranscript('s1')),
      subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
    };
    try {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId="s1"
              onSelectSession={vi.fn()}
              managedAgentProvider={provider}
            />
          </I18nProvider>,
        );
        for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () =>
        container
          .querySelector<HTMLElement>(
            '[aria-label="Session actions: Task s1"]',
          )!
          .dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
          ),
      );
      await act(async () =>
        [...document.querySelectorAll<HTMLElement>('[role=menuitem]')]
          .find((i) => i.textContent === 'Git')!
          .click(),
      );
      expect(document.querySelector('[role=dialog]')).not.toBeNull();
      const before = getSession.mock.calls.length;
      rejectSummary = true;
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      expect(getSession.mock.calls.length).toBeGreaterThan(before);
      if (status === 503) {
        expect(document.querySelector('[role=dialog]')).not.toBeNull();
        expect(readSignal?.aborted).toBe(false);
      } else {
        expect(document.querySelector('[role=dialog]')).toBeNull();
        // The revoked Git entry leaves the session row menu in place for the
        // details and copy-link actions that do not depend on Git.
        expect(
          container.querySelector(
            'nav [aria-label="Session actions: Task s1"]',
          ),
        ).not.toBeNull();
        await act(async () =>
          container
            .querySelector<HTMLElement>(
              'button[data-managed-header-actions-trigger]',
            )!
            .dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
            ),
        );
        expect(
          [...document.querySelectorAll('[role=menuitem]')].some(
            (i) => i.textContent === 'Git',
          ),
        ).toBe(false);
      }
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);

it.each([404, 403])(
  'keeps an open Git dialog when only the transcript leg fails with %i',
  async (status) => {
    stubMatchMedia(true);
    messageSpy.messages = [];
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const summary = makeManagedSessionSummary('s1', {
      workspace: { workspaceId: 'ws', cwdRelative: '.' },
    });
    let openGap!: () => void;
    const gap = new Promise<void>((resolve) => {
      openGap = resolve;
    });
    const getTranscript = vi
      .fn()
      .mockResolvedValueOnce(makeManagedSessionTranscript('s1'))
      .mockRejectedValue(
        new JavaManagedAgentHttpError(
          status,
          'transcript_unavailable',
          'history pruned',
        ),
      );
    let readSignal: AbortSignal | undefined;
    const provider: ManagedAgentProvider = {
      storageKey: 'git-transcript-leg',
      canCancel: false,
      gitDiscovery: {
        capabilities: vi.fn().mockResolvedValue({ gitInspect: false }),
        readWorkspaceGit: vi.fn().mockImplementation(
          (_req: unknown, signal: AbortSignal) =>
            new Promise(() => {
              readSignal = signal;
            }),
        ),
      },
      listSessions: vi.fn().mockResolvedValue({ sessions: [summary] }),
      getSession: vi.fn().mockResolvedValue(summary),
      getTranscript,
      subscribeEvents: vi.fn().mockImplementation(async function* () {
        await gap;
        yield {
          id: 2,
          at: 2,
          type: 'stream_gap' as const,
          sessionId: 's1',
          turnId: 'turn-1',
          data: { text: '2' },
        };
        await new Promise(() => {});
      }),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
    };
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId="s1"
              onSelectSession={vi.fn()}
              managedAgentProvider={provider}
            />
          </I18nProvider>,
        ),
      );
      const trigger = await vi.waitFor(() =>
        container.querySelector<HTMLElement>(
          '[aria-label="Session actions: Task s1"]',
        ),
      );
      await act(async () =>
        trigger!.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        ),
      );
      const gitItem = [
        ...document.querySelectorAll<HTMLElement>('[role=menuitem]'),
      ].find((item) => item.textContent === 'Git')!;
      await act(async () => gitItem.click());
      expect(document.querySelector('[role=dialog]')).not.toBeNull();
      await act(async () => openGap());
      await act(async () =>
        vi.waitFor(() =>
          expect(
            messageSpy.messages.some((m) => m.content === 'history pruned'),
          ).toBe(true),
        ),
      );
      expect(document.querySelector('[role=dialog]')).not.toBeNull();
      expect(readSignal?.aborted).toBe(false);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);
