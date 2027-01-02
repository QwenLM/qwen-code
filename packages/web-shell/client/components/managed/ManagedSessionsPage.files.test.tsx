// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import {
  openRightPanelAddMenu,
  stubMatchMedia,
} from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';
import { managedPanelFiles } from './use-managed-right-panel-layout';
import type { createManagedWorkspaceFiles } from './managed-workspace-files';
vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return { ChatEditor: forwardRef(() => null) };
});
let actions: ReturnType<typeof createManagedWorkspaceFiles>['actions'];
vi.mock('../artifacts/WorkspaceFileBrowser', () => ({
  WorkspaceFileBrowser: (input: { actions: typeof actions }) => {
    actions = input.actions;
    return <div data-testid="managed-browser" />;
  },
}));
const workspace = {
  workspaceId: 'workspace',
  cwdRelative: 'project',
  contextRevision: 1,
};
const capabilities = { canSend: true, canCancel: false, workspaceTurns: true };
const session = makeManagedSessionSummary('s1', { workspace, capabilities });
function makeProvider(
  summary: ManagedAgentSessionSummary,
): ManagedAgentProvider {
  return {
    storageKey: 'managed-files',
    canCancel: false,
    workspaceFiles: {
      query: vi.fn().mockResolvedValue({
        scopeRevision: 'rev',
        directory: '.',
        entries: [],
        truncated: false,
      }),
      read: vi.fn(),
    },
    listSessions: vi.fn().mockResolvedValue({ sessions: [summary] }),
    getSession: vi.fn().mockResolvedValue(summary),
    getTranscript: vi.fn().mockResolvedValue(makeManagedSessionTranscript()),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };
}
describe('Managed session Files contribution', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    window.localStorage?.clear();
    vi.unstubAllGlobals();
  });
  async function render(
    provider: ManagedAgentProvider,
    hostSessionOnly: boolean,
    sessionId = 's1',
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId={sessionId}
            managedAgentProvider={provider}
            hostSessionOnly={hostSessionOnly}
            workspaceId="not-the-session-workspace"
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });
  }
  const folder = () =>
    container.querySelector<HTMLButtonElement>(
      'button[data-testid="chat-header-workspace"]',
    );
  const browser = () =>
    container.querySelector('[data-testid="managed-browser"]');
  it.each([false, true])(
    'opens the shared browser through the session header (hostSessionOnly=%s)',
    async (hostSessionOnly) => {
      const provider = makeProvider(session);
      await render(provider, hostSessionOnly);
      const opener = folder();
      expect(opener).toBeTruthy();
      expect(browser()).toBeNull();
      expect(provider.workspaceFiles?.query).not.toHaveBeenCalled();
      await act(async () => opener!.click());
      expect(browser()).toBeTruthy();
      expect(
        container.querySelector('[role="tab"][aria-selected="true"]')
          ?.textContent,
      ).toBe('Files');
      await act(async () => {
        await actions.listDirectory('.');
      });
      expect(provider.workspaceFiles?.query).toHaveBeenCalledWith(
        { sessionId: 's1', directory: '.', query: '' },
        { clientId: expect.any(String), signal: expect.any(AbortSignal) },
      );
      expect(
        (await openRightPanelAddMenu(container)).some((label) =>
          label.includes('Files'),
        ),
      ).toBe(true);
    },
  );
  it('denies missing or stale capabilities, mismatched bindings, and unusable worktrees', () => {
    const provider = makeProvider(session);
    expect(
      managedPanelFiles(
        { ...provider, workspaceFiles: undefined },
        's1',
        session,
      ),
    ).toBeUndefined();
    expect(managedPanelFiles(provider, 's2', session)).toBeUndefined();
    expect(
      managedPanelFiles(provider, 'new', { ...session, sessionId: 'new' }),
    ).toBeUndefined();
    expect(managedPanelFiles(provider, 's1', undefined)).toBeUndefined();
    const worktree = {
      id: 'tree',
      sessionId: 's1',
      ...workspace,
      state: 'ready' as const,
      revision: 1,
      operationId: 'op',
      branch: 'topic',
      baseCommit: 'base',
    };
    expect(
      managedPanelFiles(provider, 's1', { ...session, worktree }),
    ).toBeDefined();
    const blocked: Array<Partial<ManagedAgentSessionSummary>> = [
      { workspace: undefined },
      { lifecycleStatus: 'archived' },
      {
        capabilities: {
          canSend: true,
          canCancel: false,
          clientFiles: true,
          inputAttachments: true,
        },
      },
      { capabilities: { ...capabilities, workspaceTurns: false } },
      { workspace: { ...workspace, state: 'changing' } },
      { workspace: { ...workspace, state: 'recovery_blocked' } },
      { worktree: { ...worktree, state: 'preparing' } },
      { worktree: { ...worktree, sessionId: 's2' } },
      { worktree: { ...worktree, workspaceId: 'other' } },
      { worktree: { ...worktree, cwdRelative: 'other' } },
    ];
    for (const override of blocked)
      expect(
        managedPanelFiles(provider, 's1', { ...session, ...override }),
      ).toBeUndefined();
  });
  it('never offers Files for an unbound session even with a selected host workspace', async () => {
    const provider = makeProvider({ ...session, workspace: undefined });
    await render(provider, true);
    expect(folder()).toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )!
        .click(),
    );
    const empty = container.querySelector(
      '[data-testid="right-panel-empty-actions"]',
    );
    expect(empty?.textContent).toContain('Trajectory');
    expect(empty?.textContent).not.toContain('Files');
    expect(provider.workspaceFiles?.query).not.toHaveBeenCalled();
  });
  it.each(['revoked', 'deleted', 'forbidden'])(
    'rebinds on a workspace revision and drops Files when the session is %s',
    async (change) => {
      const provider = makeProvider(session);
      let advance!: () => void;
      vi.mocked(provider.subscribeEvents).mockImplementation(async function* (
        sessionId,
        { signal },
      ) {
        for (const id of [1, 2]) {
          await new Promise<void>((resolve) => {
            advance = resolve;
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          if (signal?.aborted) return;
          yield {
            id,
            at: id,
            type: 'context_changed',
            sessionId,
            turnId: 'p1',
          };
        }
      });
      await render(provider, true);
      await act(async () => folder()!.click());
      const initial = actions;
      await act(async () => {
        await initial.listDirectory('.');
      });
      const rebound = {
        ...session,
        workspace: { ...workspace, contextRevision: 2 },
      };
      vi.mocked(provider.getSession).mockResolvedValue(rebound);
      await act(async () => advance());
      expect(browser()).toBeTruthy();
      expect(actions).not.toBe(initial);
      await expect(initial.listDirectory('.')).rejects.toMatchObject({
        name: 'AbortError',
      });
      await act(async () => {
        await actions.listDirectory('.');
      });
      expect(provider.workspaceFiles?.query).toHaveBeenLastCalledWith(
        { directory: '.', query: '', sessionId: 's1' },
        expect.anything(),
      );
      if (change !== 'revoked')
        vi.mocked(provider.getSession).mockRejectedValue({
          status: change === 'forbidden' ? 403 : 404,
        });
      else
        vi.mocked(provider.getSession).mockResolvedValue({
          ...rebound,
          capabilities: { ...capabilities, workspaceTurns: false },
        });
      await act(async () => advance());
      expect(folder()).toBeNull();
      expect(browser()).toBeNull();
      expect(container.querySelector('[role="tab"]')).toBeNull();
    },
  );
  it('invalidates the old browser on a session switch to a workspace without permission', async () => {
    const provider = makeProvider(session);
    await render(provider, true);
    await act(async () => folder()!.click());
    expect(browser()).toBeTruthy();
    const stale = actions;
    vi.mocked(provider.getSession).mockResolvedValue({
      ...session,
      sessionId: 's2',
      capabilities: { ...capabilities, workspaceTurns: false },
    });
    await render(provider, true, 's2');
    expect(folder()).toBeNull();
    expect(browser()).toBeNull();
    await expect(stale.listDirectory('.')).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(provider.workspaceFiles?.query).not.toHaveBeenCalled();
  });
  it('keeps Files mounted across a transient getSession polling failure but stays dropped after 403 even if a later retry gets 503', async () => {
    const provider = makeProvider(session);
    let advance!: () => void;
    vi.mocked(provider.subscribeEvents).mockImplementation(async function* (
      sessionId,
      { signal },
    ) {
      for (const id of [1, 2, 3, 4]) {
        await new Promise<void>((resolve) => {
          advance = resolve;
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        if (signal?.aborted) return;
        yield {
          id,
          at: id,
          type: 'context_changed',
          sessionId,
          turnId: 'p1',
        };
      }
    });
    await render(provider, true);
    await act(async () => folder()!.click());
    expect(browser()).toBeTruthy();
    const before = actions;
    vi.mocked(provider.getSession).mockRejectedValueOnce({ status: 503 });
    await act(async () => advance());
    expect(browser()).toBeTruthy();
    expect(actions).toBe(before);
    vi.mocked(provider.getSession)
      .mockRejectedValueOnce({ status: 403 })
      .mockRejectedValueOnce({ status: 503 });
    await act(async () => advance());
    expect(folder()).toBeNull();
    expect(browser()).toBeNull();
    await act(async () => advance());
    expect(folder()).toBeNull();
    expect(browser()).toBeNull();
  });
  it('keeps Files mounted while a revision reload briefly drops the summary', async () => {
    const provider = makeProvider(session);
    await render(provider, false);
    const opener = folder();
    expect(opener).toBeTruthy();
    await act(async () => opener!.click());
    expect(browser()).toBeTruthy();
    const deferred = Promise.withResolvers<ManagedAgentSessionSummary>();
    vi.mocked(provider.getSession).mockReturnValueOnce(deferred.promise);
    const refresh = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Refresh',
    );
    expect(refresh).toBeTruthy();
    await act(async () => refresh!.click());
    expect(browser()).toBeTruthy();
    await act(async () =>
      deferred.resolve({
        ...session,
        workspace: { ...workspace, contextRevision: 2 },
      }),
    );
    expect(browser()).toBeTruthy();
  });
  it('opens only a read-only Files tab for preview-capable EXTERNAL sessions without probing attachments', async () => {
    const external = makeManagedSessionSummary('s1', {
      workspace: {
        ...workspace,
        filesSupported: false,
        filePreviewSupported: true,
      },
      capabilities: { ...capabilities, inputAttachments: true },
    });
    const provider = makeProvider(external);
    await render(provider, true);
    expect(provider.workspaceFiles?.query).not.toHaveBeenCalled();
    expect(browser()).toBeNull();
    await act(async () => folder()!.click());
    expect(
      container.querySelector('[role="tab"][aria-selected="true"]')
        ?.textContent,
    ).toBe('Files');
    const badge = container.querySelector<HTMLElement>(
      '[data-managed-session-execution-mode="external-files"]',
    );
    expect(badge?.textContent).toBe('External · Agent files only');
    expect(badge?.title).toContain('read-only file preview');
    await act(async () => {
      await actions.listDirectory('.');
    });
    expect(provider.workspaceFiles?.query).toHaveBeenCalledWith(
      { sessionId: 's1', directory: '.', query: '' },
      expect.anything(),
    );
    expect(provider.workspaceFiles?.query).toHaveBeenCalledTimes(1);
  });
  it('keeps read-only preview available when Shell approval blocks new turns', async () => {
    const provider = makeProvider(
      makeManagedSessionSummary('s1', {
        workspace: {
          ...workspace,
          filesSupported: false,
          filePreviewSupported: true,
        },
        capabilities: {
          canSend: false,
          canCancel: false,
          foregroundShell: false,
        },
      }),
    );
    await render(provider, true);
    expect(
      container.querySelector<HTMLElement>(
        '[data-managed-session-execution-mode="external-shell-disabled"]',
      )?.title,
    ).toContain('read-only file preview');
    expect(provider.workspaceFiles?.query).not.toHaveBeenCalled();
    await act(async () => folder()!.click());
    expect(browser()).toBeTruthy();
    await act(async () => {
      await actions.listDirectory('.');
    });
    expect(provider.workspaceFiles?.query).toHaveBeenCalledTimes(1);
  });
  it('does not advertise preview when the host has no file API', async () => {
    const external = makeManagedSessionSummary('s1', {
      workspace: {
        ...workspace,
        filesSupported: false,
        filePreviewSupported: true,
      },
      capabilities,
    });
    await render(
      { ...makeProvider(external), workspaceFiles: undefined },
      true,
    );
    expect(folder()).toBeNull();
    expect(
      container.querySelector<HTMLElement>(
        '[data-managed-session-execution-mode]',
      )?.title,
    ).toContain(
      'file browser, interactive terminal, and direct shell commands are unavailable',
    );
  });
  it('hides Files for workspaces whose storage does not support files', async () => {
    const external = makeManagedSessionSummary('s1', {
      workspace: { ...workspace, filesSupported: false },
      capabilities,
    });
    const provider = makeProvider(external);
    await render(provider, true);
    expect(folder()).toBeNull();
    expect(provider.workspaceFiles?.query).not.toHaveBeenCalled();
  });
  it('skips file-reference probing for unsupported storage even when input attachments are enabled', async () => {
    const enabled = { ...capabilities, inputAttachments: true };
    const external = makeManagedSessionSummary('s1', {
      workspace: { ...workspace, filesSupported: false },
      capabilities: enabled,
    });
    const provider = makeProvider(external);
    await render(provider, true);
    expect(provider.workspaceFiles?.query).not.toHaveBeenCalled();
  });
  it('probes file references when input attachments and files are supported', async () => {
    const enabled = { ...capabilities, inputAttachments: true };
    const local = makeManagedSessionSummary('s1', {
      workspace,
      capabilities: enabled,
    });
    const provider = makeProvider(local);
    await render(provider, true);
    expect(provider.workspaceFiles?.query).toHaveBeenCalled();
  });
});
