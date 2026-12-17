// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  testState,
  renderApp,
  flush,
  makePendingPermissionBlock,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from './hooks/useIsTouchComposer';

describe('App mobile new-session header', () => {
  function enableTouchComposer() {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches: query === TOUCH_COMPOSER_QUERY || matchMedia(query).matches,
    }));
  }

  function seedPopulatedMessages() {
    testState.messages = [{ role: 'user' as const, content: 'seeded message' }];
  }

  it('hosts workspace and git mode in the empty-state header on narrow touch viewports and sets contextChipPlacement to external', async () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches:
        query === TOUCH_COMPOSER_QUERY ||
        query === '(max-width: 459px)' ||
        query.includes('max-width: 639px') ||
        matchMedia(query).matches,
    }));
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    const headerContext = container.querySelector(
      '[data-web-shell-mobile-empty-header-context]',
    );
    expect(headerContext).not.toBeNull();
    expect(
      headerContext!.querySelector('button[aria-label="Workspace"]'),
    ).not.toBeNull();
    expect(testState.latestChatEditorProps?.contextChipPlacement).toBe(
      'external',
    );
    expect(
      container.querySelector('[data-testid="chat-header-new-session"]'),
    ).toBeNull();
    // Header takes over navigation on narrow empty state, suppressing the
    // floating sidebar hamburger button.
    expect(
      container.querySelector('button[data-web-shell-floating-menu]'),
    ).toBeNull();
  });

  it('does not activate an empty header bar when a managed host removes the workspace toolbar action', async () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches:
        query === TOUCH_COMPOSER_QUERY ||
        query === '(max-width: 459px)' ||
        query === MODEL_SHEET_QUERY ||
        matchMedia(query).matches,
    }));
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    // Prevent git branch from activating the header bar so only the managed
    // workspace menu leg is under test.
    const defaultByCwd = mockWorkspace.client.workspaceByCwd('/tmp/project');
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      ...defaultByCwd,
      workspaceGit: vi.fn().mockResolvedValue({ branch: undefined }),
    }));
    const managedProvider = {
      storageKey: 'managed-test',
      canCancel: true,
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn(),
      getTranscript: vi.fn(),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      async *subscribeEvents() {
        yield* [];
      },
      workspaceBinding: {
        list: vi.fn().mockResolvedValue({
          supported: true,
          data: [
            {
              workspaceId: 'mw-1',
              displayName: 'Managed Repo',
              canCreateSession: true,
            },
          ],
        }),
      },
    };
    const { container, rerender } = renderApp(
      {
        managedAgentProvider: managedProvider as unknown as NonNullable<
          Parameters<typeof renderApp>[0]
        >['managedAgentProvider'],
      },
      undefined,
      true,
    );
    await flush();
    const discoverBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Discover Managed workspaces')!;
    expect(discoverBtn).not.toBeUndefined();
    await act(async () => discoverBtn.click());
    await flush();

    // Positive control: with workspace action enabled, the discovered managed
    // menu items genuinely activate the mobile empty-state header context bar.
    expect(
      container.querySelector('[data-web-shell-mobile-empty-header-context]'),
    ).not.toBeNull();
    expect(testState.latestChatEditorProps?.contextChipPlacement).toBe(
      'external',
    );
    expect(
      Array.isArray(testState.latestChatEditorProps?.workspaceMenuItems) &&
        testState.latestChatEditorProps.workspaceMenuItems.length > 0,
    ).toBe(true);

    // Dropping 'workspace' from composerToolbarActions must stand the empty
    // header bar down even though managed menu items remain loaded.
    rerender({
      composerToolbarActions: [],
      managedAgentProvider: managedProvider as unknown as NonNullable<
        Parameters<typeof renderApp>[0]
      >['managedAgentProvider'],
    });
    await flush();

    expect(
      container.querySelector('[data-web-shell-mobile-empty-header-context]'),
    ).toBeNull();
    expect(testState.latestChatEditorProps?.contextChipPlacement).toBe('below');
  });

  it('keeps workspaces populated for BranchPickerPopover when composerToolbarActions keeps gitBranch and drops workspace', async () => {
    mockConnection.sessionId = 'session-git-only';
    mockConnection.workspaceCwd = '/tmp/project';
    seedPopulatedMessages();
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp({ composerToolbarActions: ['gitBranch'] });
    await flush();

    // BranchPickerPopover derives workspaceCwd from workspaces; hiding the
    // workspace switcher must gate onSelectWorkspace, not strip workspaces.
    expect(testState.latestChatEditorProps?.workspaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ cwd: '/tmp/project', primary: true }),
      ]),
    );
    expect(testState.latestChatEditorProps?.onSelectWorkspace).toBeUndefined();
  });

  it('hands off open Git sheet state and unconfirmed branch draft from header to composer across viewport rotation', async () => {
    let narrow = true;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => {
      const base = matchMedia(query);
      const matches =
        query === TOUCH_COMPOSER_QUERY ||
        query === MODEL_SHEET_QUERY ||
        (query === '(max-width: 459px)' ? narrow : base.matches);
      return {
        ...base,
        matches,
        media: query,
        addEventListener: (
          _type: string,
          cb: EventListenerOrEventListenerObject,
        ) => {
          if (query === '(max-width: 459px)' && typeof cb === 'function') {
            listeners.add(cb as (event: MediaQueryListEvent) => void);
          }
        },
        removeEventListener: (
          _type: string,
          cb: EventListenerOrEventListenerObject,
        ) => {
          if (typeof cb === 'function') {
            listeners.delete(cb as (event: MediaQueryListEvent) => void);
          }
        },
      } as MediaQueryList;
    });
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      features: ['session_worktree_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    const gitBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mobile-empty-header-context] [data-testid="git-mode-chip"]',
    )!;
    expect(gitBtn).not.toBeNull();
    await act(async () => gitBtn.click());
    const sheet = document.querySelector('[data-web-shell-git-mode-sheet]')!;
    expect(sheet).not.toBeNull();
    await act(async () => {
      Array.from(sheet.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
        .find((button) => button.textContent?.includes('New branch'))!
        .click();
    });
    const input = sheet.querySelector<HTMLInputElement>(
      '[data-testid="git-mode-branch-input"]',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'feat/rotated-draft');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Rotate wider than 459px: header unmounts and composer takes over with
    // the same open owner and unconfirmed branch draft.
    narrow = false;
    await act(async () => {
      for (const listener of listeners) {
        listener({
          matches: false,
          media: '(max-width: 459px)',
        } as MediaQueryListEvent);
      }
    });
    await flush();

    expect(
      container.querySelector('[data-web-shell-mobile-empty-header-context]'),
    ).toBeNull();
    expect(testState.latestChatEditorProps?.contextChipPlacement).toBe('below');
    expect(testState.latestChatEditorProps?.activeContextMenu).toBe('git');
    expect(testState.latestChatEditorProps?.gitModeDraft).toEqual({
      selectedMode: 'branch',
      branchName: 'feat/rotated-draft',
      worktreeBaseRef: '',
      worktreeBranch: '',
    });
  });

  it('stands down the empty-state header context when a git branch exists but git mode is ineligible', async () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches:
        query === TOUCH_COMPOSER_QUERY ||
        query === '(max-width: 459px)' ||
        query === MODEL_SHEET_QUERY ||
        matchMedia(query).matches,
    }));
    mockConnection.sessionId = undefined;
    testState.messages = [];
    // An unborn HEAD reports a branch name ('main') with hasHead: false, so
    // headerGitBranchEligible is true while gitModeEligible is false.
    const defaultByCwd = mockWorkspace.client.workspaceByCwd('/tmp/project');
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      ...defaultByCwd,
      workspaceGit: vi.fn().mockResolvedValue({
        v: 2,
        workspaceCwd: '/tmp/project',
        branch: 'main',
        hasHead: false,
        computedAt: 1,
      }),
    }));
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-web-shell-mobile-empty-header-context]'),
    ).toBeNull();
    expect(testState.latestChatEditorProps?.contextChipPlacement).toBe('below');
  });

  it('shows a direct New chat button in the mobile session header and starts a new session on click', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    const { container } = renderApp();
    await flush();

    const newSessionBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-header-new-session"]',
    );
    expect(newSessionBtn).not.toBeNull();
    await act(async () => {
      newSessionBtn!.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalled();
  });

  it('hides the New chat header action while a tool approval is pending', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    // Starting a new session would clear the session the approval belongs to,
    // leaving the request unanswerable.
    testState.blocks = [makePendingPermissionBlock()];
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="chat-header-new-session"]'),
    ).toBeNull();
  });

  it('keeps the New chat header action off wide non-touch session headers', async () => {
    seedPopulatedMessages();
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="chat-header-new-session"]'),
    ).toBeNull();
  });

  it('shows the New chat header action in a narrow non-touch window', async () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches: query === '(max-width: 459px)' || matchMedia(query).matches,
    }));
    seedPopulatedMessages();
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="chat-header-new-session"]'),
    ).not.toBeNull();
  });

  it('stands down the New chat header action on extra-narrow viewports (<= 359px) so the session title and existing controls do not clip', async () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches:
        query === TOUCH_COMPOSER_QUERY ||
        query === '(max-width: 459px)' ||
        query === '(max-width: 359px)' ||
        matchMedia(query).matches,
    }));
    mockConnection.sessionId = 'session-extra-narrow';
    seedPopulatedMessages();
    const { container } = renderApp();
    await flush();

    expect(
      container.querySelector('[data-testid="chat-header-new-session"]'),
    ).toBeNull();
  });
});
