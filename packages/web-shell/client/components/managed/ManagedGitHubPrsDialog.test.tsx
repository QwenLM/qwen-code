// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { BindSessionPrDialog } from '../dialogs/BindSessionPrDialogContent';
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';
import { ManagedGitHubPrsDialog } from './ManagedGitHubPrsDialog';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

function makeSession(
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 'session-gh-1',
    title: 'Shared GitHub PR task',
    workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
    phase: 'completed',
    createdAt: Date.parse('2026-12-19T08:00:00Z'),
    admittedAt: Date.parse('2026-12-19T08:00:00Z'),
    updatedAt: Date.parse('2026-12-19T08:30:00Z'),
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
    ...overrides,
  };
}

describe('Managed shared GitHub PR UI', () => {
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
  });

  it('renders SessionPrBadge inside ManagedSessionNavigationRow when prs are present', async () => {
    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionNavigationRow
              session={makeSession({
                prs: [
                  {
                    number: 42,
                    url: 'https://github.com/org/repo/pull/42',
                    createdAt: '2026-12-19T08:00:00Z',
                    state: 'open',
                  },
                ],
              })}
              active
              workspaceLabel="Repo"
              onSelect={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('#42');
  });

  it('reuses BindSessionPrDialog standalone via adapter without WorkspaceProvider', async () => {
    const onSubmit = vi.fn();
    const resolvePullRequest = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: 'ws-1',
      status: 'pr',
      number: 123,
      url: 'https://github.com/org/repo/pull/123',
      state: 'open',
    });

    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <BindSessionPrDialog
              workspaceCwd="ws-1"
              busy={false}
              adapter={{ resolvePullRequest }}
              onSubmit={onSubmit}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const input = portal.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, '#123');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const form = portal.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });

    expect(resolvePullRequest).toHaveBeenCalledWith('123');
    expect(onSubmit).toHaveBeenCalledWith({
      number: 123,
      url: 'https://github.com/org/repo/pull/123',
      state: 'open',
    });
  });

  it('reuses GitHubPrsContent and GitHubPrDetailView in ManagedGitHubPrsDialog with credential status', async () => {
    const githubPrs: NonNullable<ManagedAgentProvider['githubPrs']> = {
      bindSessionPr: vi.fn(),
      unbindSessionPr: vi.fn(),
      refreshSessionPrs: vi.fn(),
      listWorkspacePrs: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        truncated: false,
        fetchedAt: Date.parse('2026-12-19T08:00:00Z'),
        limit: 30,
        pullRequests: [
          {
            number: 88,
            title: 'Unify Managed and Daemon GitHub PRs',
            url: 'https://github.com/org/repo/pull/88',
            state: 'open',
            headRefName: 'feat/shared-gh',
            baseRefName: 'main',
            author: 'alice',
            updatedAt: Math.floor(Date.parse('2026-12-19T08:00:00Z') / 1000),
            reviewDecision: null,
            checks: 'passing',
          },
        ],
      }),
      listWorkspacePrFiles: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        files: [{ path: 'src/shared.ts', additions: 10, deletions: 2 }],
        additions: 10,
        deletions: 2,
        hiddenCount: 0,
        headSha: 'abc123',
      }),
      getCredentialStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws-1',
        configured: true,
        source: 'local_gh',
        host: null,
        localGhFallbackEnabled: true,
      }),
      setCredential: vi.fn(),
    };

    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={githubPrs}
              workspaceId="ws-1"
              workspaceLabel="Repo"
              clientId="client-1"
              sessions={[makeSession()]}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    expect(portal.textContent).toContain('Host gh CLI login');
    expect(portal.textContent).toContain('Unify Managed and Daemon GitHub PRs');

    const prButton = portal.querySelector<HTMLButtonElement>(
      '[data-testid="pr-row-88"]',
    );
    expect(prButton).not.toBeNull();
    await act(async () => {
      prButton!.click();
    });

    expect(githubPrs.listWorkspacePrFiles).toHaveBeenCalledWith(
      'ws-1',
      88,
      { clientId: 'client-1' },
      '.',
    );
    expect(githubPrs.listWorkspacePrs).toHaveBeenCalledWith(
      'ws-1',
      expect.anything(),
      '.',
    );
    expect(portal.textContent).toContain('src/shared.ts');
  });

  it('seeds the saved host when rotating a workspace token', async () => {
    const setCredential = vi.fn().mockResolvedValue({
      workspaceId: 'ws-1',
      configured: true,
      source: 'workspace',
      host: 'ghe.example.com',
      localGhFallbackEnabled: false,
    });
    const githubPrs: NonNullable<ManagedAgentProvider['githubPrs']> = {
      bindSessionPr: vi.fn(),
      unbindSessionPr: vi.fn(),
      refreshSessionPrs: vi.fn(),
      listWorkspacePrs: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        truncated: false,
        fetchedAt: Date.parse('2026-12-19T08:00:00Z'),
        limit: 30,
        pullRequests: [],
      }),
      listWorkspacePrFiles: vi.fn(),
      getCredentialStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws-1',
        configured: true,
        source: 'workspace',
        host: 'ghe.example.com',
        localGhFallbackEnabled: false,
      }),
      setCredential,
    };
    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={githubPrs}
              workspaceId="ws-1"
              workspaceLabel="Repo"
              clientId="client-1"
              sessions={[]}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const buttonByText = (label: string) =>
      Array.from(portal.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === label,
      );
    const update = buttonByText('Update token');
    expect(update).not.toBeUndefined();
    await act(async () => {
      update!.click();
    });

    const hostInput = portal.querySelector<HTMLInputElement>(
      'input[aria-label="GitHub host"]',
    );
    const tokenInput = portal.querySelector<HTMLInputElement>(
      'input[aria-label="GitHub token"]',
    );
    expect(hostInput?.value).toBe('ghe.example.com');
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      setter?.call(tokenInput, 'ghp_new');
      tokenInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      buttonByText('Save')!.click();
    });
    expect(setCredential).toHaveBeenCalledWith(
      { workspaceId: 'ws-1', token: 'ghp_new', host: 'ghe.example.com' },
      { clientId: 'client-1', signal: expect.any(AbortSignal) },
    );
    expect(githubPrs.getCredentialStatus).toHaveBeenCalledWith('ws-1', {
      clientId: 'client-1',
      signal: expect.any(AbortSignal),
    });
  });

  it('aborts credential status requests on close through the shared controls adapter', async () => {
    let statusSignal: AbortSignal | undefined;
    const githubPrs: NonNullable<ManagedAgentProvider['githubPrs']> = {
      bindSessionPr: vi.fn(),
      unbindSessionPr: vi.fn(),
      refreshSessionPrs: vi.fn(),
      listWorkspacePrs: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        truncated: false,
        fetchedAt: Date.parse('2026-12-19T08:00:00Z'),
        limit: 30,
        pullRequests: [],
      }),
      listWorkspacePrFiles: vi.fn(),
      getCredentialStatus: vi.fn((_id, options) => {
        statusSignal = options?.signal;
        return new Promise(() => {});
      }),
      setCredential: vi.fn(),
    };
    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={githubPrs}
              workspaceId="ws-1"
              workspaceLabel="Repo"
              clientId="client-1"
              sessions={[]}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    expect(statusSignal?.aborted).toBe(false);
    await act(async () => root.render(null));
    expect(statusSignal?.aborted).toBe(true);
  });

  it('surfaces a failed Clear token even when the token form is collapsed', async () => {
    const githubPrs: NonNullable<ManagedAgentProvider['githubPrs']> = {
      bindSessionPr: vi.fn(),
      unbindSessionPr: vi.fn(),
      refreshSessionPrs: vi.fn(),
      listWorkspacePrs: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        truncated: false,
        fetchedAt: Date.parse('2026-12-19T08:00:00Z'),
        limit: 30,
        pullRequests: [],
      }),
      listWorkspacePrFiles: vi.fn(),
      getCredentialStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws-1',
        configured: true,
        source: 'workspace',
        host: 'github.com',
        localGhFallbackEnabled: false,
      }),
      setCredential: vi
        .fn()
        .mockRejectedValue(
          new Error(
            'Configuring Workspace GitHub credentials requires Operator access.',
          ),
        ),
    };
    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={githubPrs}
              workspaceId="ws-1"
              workspaceLabel="Repo"
              clientId="client-1"
              sessions={[]}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const clear = Array.from(
      portal.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Clear token');
    expect(clear).not.toBeUndefined();
    await act(async () => {
      clear!.click();
      await Promise.resolve();
    });
    expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
      'Configuring Workspace GitHub credentials requires Operator access.',
    );
  });

  it('surfaces credential status load failure, blocks save, and retries', async () => {
    const getCredentialStatus = vi
      .fn()
      .mockRejectedValueOnce(new Error('status unavailable'))
      .mockResolvedValue({
        workspaceId: 'ws-1',
        configured: false,
        source: 'none',
        host: null,
        localGhFallbackEnabled: false,
      });
    const githubPrs: NonNullable<ManagedAgentProvider['githubPrs']> = {
      bindSessionPr: vi.fn(),
      unbindSessionPr: vi.fn(),
      refreshSessionPrs: vi.fn(),
      listWorkspacePrs: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        truncated: false,
        fetchedAt: Date.parse('2026-12-19T08:00:00Z'),
        limit: 30,
        pullRequests: [],
      }),
      listWorkspacePrFiles: vi.fn(),
      getCredentialStatus,
      setCredential: vi.fn(),
    };
    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={githubPrs}
              workspaceId="ws-1"
              workspaceLabel="Repo"
              clientId="client-1"
              sessions={[]}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
      'status unavailable',
    );
    const buttonByText = (label: string) =>
      Array.from(portal.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === label,
      );
    expect(buttonByText('Configure token')?.disabled).toBe(true);
    expect(portal.querySelector('input[aria-label="GitHub token"]')).toBeNull();
    expect(buttonByText('Save')).toBeUndefined();
    expect(buttonByText('Retry')?.disabled).toBe(false);

    await act(async () => {
      buttonByText('Retry')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getCredentialStatus).toHaveBeenCalledTimes(2);
    expect(portal.querySelector('[role="alert"]')).toBeNull();
    expect(portal.textContent).toContain('No GitHub token configured');
  });

  it('enriches Managed PRs with activity from sessions in the current workspace', async () => {
    const githubPrs: NonNullable<ManagedAgentProvider['githubPrs']> = {
      bindSessionPr: vi.fn(),
      unbindSessionPr: vi.fn(),
      refreshSessionPrs: vi.fn(),
      listWorkspacePrs: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        truncated: false,
        fetchedAt: Date.parse('2026-12-19T08:00:00Z'),
        limit: 30,
        pullRequests: [
          {
            number: 88,
            title: 'Failing verification',
            url: 'https://github.com/org/repo/pull/88',
            state: 'open',
            headRefName: 'feat/failing',
            baseRefName: 'main',
            author: 'alice',
            headSha: 'abc1234',
            updatedAt: Math.floor(Date.parse('2026-12-19T08:00:00Z') / 1000),
            reviewDecision: null,
            checks: 'passing',
          },
          {
            number: 89,
            title: 'Other workspace',
            url: 'https://github.com/org/repo/pull/89',
            state: 'open',
            headRefName: 'feat/other',
            baseRefName: 'main',
            author: 'bob',
            headSha: 'def4567',
            updatedAt: Math.floor(Date.parse('2026-12-19T08:00:00Z') / 1000),
            reviewDecision: null,
            checks: 'passing',
          },
        ],
      }),
      listWorkspacePrFiles: vi.fn(),
      getCredentialStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws-1',
        configured: true,
        source: 'workspace',
        host: 'github.com',
        localGhFallbackEnabled: false,
      }),
      setCredential: vi.fn(),
    };
    const failedActivity = (headSha: string) => ({
      observedAt: '2026-12-19T08:00:00Z',
      headSha,
      checks: 'passing' as const,
      mergeable: 'conflicting' as const,
      verification: {
        status: 'failed' as const,
        headSha,
        updatedAt: '2026-12-19T08:00:00Z',
      },
    });

    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={githubPrs}
              workspaceId="ws-1"
              workspaceLabel="Repo"
              clientId="client-1"
              sessions={[
                makeSession({
                  sessionId: 'session-ws1',
                  prs: [
                    {
                      number: 88,
                      url: 'https://github.com/org/repo/pull/88',
                      state: 'open',
                      activity: failedActivity('abc1234'),
                    },
                  ],
                }),
                makeSession({
                  sessionId: 'session-ws2',
                  workspace: { workspaceId: 'ws-2', cwdRelative: '.' },
                  prs: [
                    {
                      number: 89,
                      url: 'https://github.com/org/repo/pull/89',
                      state: 'open',
                      activity: failedActivity('def4567'),
                    },
                  ],
                }),
              ]}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      portal.querySelector(
        '[data-testid="github-pr-verification-failed-badge-88"]',
      ),
    ).not.toBeNull();
    expect(
      portal.querySelector('[data-testid="github-pr-conflict-badge-88"]'),
    ).not.toBeNull();
    expect(
      portal.querySelector(
        '[data-testid="github-pr-verification-failed-badge-89"]',
      ),
    ).toBeNull();
    expect(
      portal.querySelector('[data-testid="github-pr-conflict-badge-89"]'),
    ).toBeNull();
  });

  it('passes the workspace cwdRelative through the workspace PR list and files', async () => {
    const githubPrs: NonNullable<ManagedAgentProvider['githubPrs']> = {
      bindSessionPr: vi.fn(),
      unbindSessionPr: vi.fn(),
      refreshSessionPrs: vi.fn(),
      listWorkspacePrs: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        truncated: false,
        fetchedAt: Date.parse('2026-12-19T08:00:00Z'),
        limit: 30,
        pullRequests: [
          {
            number: 88,
            title: 'Subdirectory workspace PR',
            url: 'https://github.com/org/repo/pull/88',
            state: 'open',
            headRefName: 'feat/subdir',
            baseRefName: 'main',
            author: 'alice',
            updatedAt: Math.floor(Date.parse('2026-12-19T08:00:00Z') / 1000),
            reviewDecision: null,
            checks: 'passing',
          },
        ],
      }),
      listWorkspacePrFiles: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        files: [{ path: 'sub/file.ts', additions: 1, deletions: 0 }],
        additions: 1,
        deletions: 0,
        hiddenCount: 0,
        headSha: 'abc123',
      }),
      getCredentialStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws-1',
        configured: true,
        source: 'local_gh',
        host: null,
        localGhFallbackEnabled: true,
      }),
      setCredential: vi.fn(),
    };

    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={githubPrs}
              workspaceId="ws-1"
              workspaceLabel="Repo"
              cwdRelative="project"
              clientId="client-1"
              sessions={[makeSession()]}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    expect(githubPrs.listWorkspacePrs).toHaveBeenCalledWith(
      'ws-1',
      expect.anything(),
      'project',
    );
    const prButton = portal.querySelector<HTMLButtonElement>(
      '[data-testid="pr-row-88"]',
    );
    expect(prButton).not.toBeNull();
    await act(async () => {
      prButton!.click();
    });
    expect(githubPrs.listWorkspacePrFiles).toHaveBeenCalledWith(
      'ws-1',
      88,
      { clientId: 'client-1' },
      'project',
    );
  });

  it('keeps linked session jump entry visible in read-only Managed PR list while hiding write actions', async () => {
    const onOpenSession = vi.fn();
    const onClose = vi.fn();
    const githubPrs: NonNullable<ManagedAgentProvider['githubPrs']> = {
      bindSessionPr: vi.fn(),
      unbindSessionPr: vi.fn(),
      refreshSessionPrs: vi.fn(),
      listWorkspacePrs: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        truncated: false,
        fetchedAt: Date.parse('2026-12-19T08:00:00Z'),
        limit: 30,
        pullRequests: [
          {
            number: 88,
            title: 'Linked session PR',
            url: 'https://github.com/org/repo/pull/88',
            state: 'open',
            headRefName: 'feat/linked',
            baseRefName: 'main',
            author: 'alice',
            updatedAt: Math.floor(Date.parse('2026-12-19T08:00:00Z') / 1000),
            reviewDecision: null,
            checks: 'passing',
          },
        ],
      }),
      listWorkspacePrFiles: vi.fn(),
      getCredentialStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws-1',
        configured: true,
        source: 'workspace',
        host: 'github.com',
        localGhFallbackEnabled: false,
      }),
      setCredential: vi.fn(),
    };

    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={githubPrs}
              workspaceId="ws-1"
              workspaceLabel="Repo"
              clientId="client-1"
              sessions={[
                makeSession({
                  sessionId: 'session-linked-88',
                  title: 'Working on PR 88',
                  prs: [
                    {
                      number: 88,
                      url: 'https://github.com/org/repo/pull/88',
                      state: 'open',
                    },
                  ],
                }),
              ]}
              onOpenSession={onOpenSession}
              onClose={onClose}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const jumpBtn = portal.querySelector<HTMLButtonElement>(
      '[data-testid="github-pr-linked-session-88"]',
    );
    expect(jumpBtn).not.toBeNull();
    expect(
      portal.querySelector('[data-testid="github-pr-more-actions-88"]'),
    ).toBeNull();

    await act(async () => {
      jumpBtn!.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('session-linked-88', 'ws-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('lists all linked sessions in a read-only dropdown and jumps to the selected session', async () => {
    const onOpenSession = vi.fn();
    const onClose = vi.fn();
    const githubPrs: NonNullable<ManagedAgentProvider['githubPrs']> = {
      bindSessionPr: vi.fn(),
      unbindSessionPr: vi.fn(),
      refreshSessionPrs: vi.fn(),
      listWorkspacePrs: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: 'ws-1',
        available: true,
        truncated: false,
        fetchedAt: Date.parse('2026-12-19T08:00:00Z'),
        limit: 30,
        pullRequests: [
          {
            number: 88,
            title: 'Multi-session PR',
            url: 'https://github.com/org/repo/pull/88',
            state: 'open',
            headRefName: 'feat/shared',
            baseRefName: 'main',
            author: 'alice',
            updatedAt: Math.floor(Date.parse('2026-12-19T08:00:00Z') / 1000),
            reviewDecision: null,
            checks: 'passing',
          },
        ],
      }),
      listWorkspacePrFiles: vi.fn(),
      getCredentialStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws-1',
        configured: true,
        source: 'workspace',
        host: 'github.com',
        localGhFallbackEnabled: false,
      }),
      setCredential: vi.fn(),
    };

    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={githubPrs}
              workspaceId="ws-1"
              workspaceLabel="Repo"
              clientId="client-1"
              sessions={[
                makeSession({
                  sessionId: 'session-alpha',
                  title: 'Alpha review',
                  prs: [
                    {
                      number: 88,
                      url: 'https://github.com/org/repo/pull/88',
                      state: 'open',
                    },
                  ],
                }),
                makeSession({
                  sessionId: 'session-beta',
                  title: 'Beta follow-up',
                  prs: [
                    {
                      number: 88,
                      url: 'https://github.com/org/repo/pull/88/',
                      state: 'open',
                    },
                  ],
                }),
              ]}
              onOpenSession={onOpenSession}
              onClose={onClose}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const trigger = portal.querySelector<HTMLButtonElement>(
      '[data-testid="github-pr-linked-session-88"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger!.textContent).toContain('+1');
    expect(
      portal.querySelector('[data-testid="github-pr-more-actions-88"]'),
    ).toBeNull();

    await act(async () => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      trigger!.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      trigger!.click();
      await Promise.resolve();
    });

    const items = Array.from(
      portal.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    );
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('Alpha review');
    expect(items[1]!.textContent).toContain('Beta follow-up');

    await act(async () => {
      items[1]!.click();
      await Promise.resolve();
    });
    expect(onOpenSession).toHaveBeenCalledWith('session-beta', 'ws-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('canonicalizes and deduplicates linked sessions and keeps list loading stable across session updates', async () => {
    const onOpenSession = vi.fn();
    const listWorkspacePrs = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: 'ws-1',
      available: true,
      truncated: false,
      fetchedAt: Date.parse('2026-12-19T08:00:00Z'),
      limit: 30,
      pullRequests: [
        {
          number: 88,
          title: 'Linked session PR',
          url: 'https://github.com/org/repo/pull/88',
          state: 'open',
          headRefName: 'feat/linked',
          baseRefName: 'main',
          author: 'alice',
          updatedAt: Math.floor(Date.parse('2026-12-19T08:00:00Z') / 1000),
          reviewDecision: null,
          checks: 'passing',
        },
      ],
    });
    const githubPrs: NonNullable<ManagedAgentProvider['githubPrs']> = {
      bindSessionPr: vi.fn(),
      unbindSessionPr: vi.fn(),
      refreshSessionPrs: vi.fn(),
      listWorkspacePrs,
      listWorkspacePrFiles: vi.fn(),
      getCredentialStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws-1',
        configured: true,
        source: 'workspace',
        host: 'github.com',
        localGhFallbackEnabled: false,
      }),
      setCredential: vi.fn(),
    };
    const linkedSessions = [
      makeSession({
        sessionId: 'session-linked-88',
        title: 'Working on PR 88',
        prs: [
          {
            number: 88,
            url: 'https://github.com/org/repo/pull/88/files',
            state: 'open',
          },
          {
            number: 88,
            url: 'https://GitHub.com/org/repo/pull/88/files/#issuecomment-1',
            state: 'open',
          },
        ],
      }),
    ];
    const renderDialog = (sessions: ManagedAgentSessionSummary[]) =>
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitHubPrsDialog
              githubPrs={githubPrs}
              workspaceId="ws-1"
              workspaceLabel="Repo"
              clientId="client-1"
              sessions={sessions}
              onOpenSession={onOpenSession}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );

    await act(async () => {
      renderDialog(linkedSessions);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const jumpBtn = portal.querySelector<HTMLButtonElement>(
      '[data-testid="github-pr-linked-session-88"]',
    );
    expect(jumpBtn).not.toBeNull();
    expect(jumpBtn!.textContent).not.toContain('+1');
    await act(async () => {
      jumpBtn!.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('session-linked-88', 'ws-1');

    const callsBefore = listWorkspacePrs.mock.calls.length;
    expect(callsBefore).toBeGreaterThan(0);
    await act(async () => {
      renderDialog(
        linkedSessions.map((session) => ({
          ...session,
          phase: 'running' as const,
        })),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(listWorkspacePrs).toHaveBeenCalledTimes(callsBefore);
  });

  it('uses session-scoped bindReference for #number while preserving offline URL bind', async () => {
    const bindReference = vi.fn().mockResolvedValue(undefined);
    const resolvePullRequest = vi.fn();
    const onSubmit = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <BindSessionPrDialog
              workspaceCwd="ws-1"
              busy={false}
              adapter={{ bindReference, resolvePullRequest }}
              onSubmit={onSubmit}
              onClose={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const input = portal.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    const form = portal.querySelector('form');
    expect(form).not.toBeNull();

    const setInputValue = (el: HTMLInputElement, next: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    // #123 uses bindReference (never workspace-scoped resolvePullRequest)
    await act(async () => {
      setInputValue(input!, '#123');
    });
    await act(async () => {
      form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(bindReference).toHaveBeenCalledWith('123');
    expect(resolvePullRequest).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();

    // Full URL still binds offline via onSubmit without calling bindReference
    await act(async () => {
      setInputValue(input!, 'https://github.com/org/repo/pull/456');
    });
    await act(async () => {
      form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(onSubmit).toHaveBeenCalledWith({
      number: 456,
      url: 'https://github.com/org/repo/pull/456',
    });
    expect(bindReference).toHaveBeenCalledTimes(1);
  });
});
