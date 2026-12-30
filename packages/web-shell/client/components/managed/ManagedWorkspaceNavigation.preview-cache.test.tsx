// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  PersonalWorkerCatalogContext,
  type PersonalWorkerCatalogValue,
} from './compute-nodes/PersonalWorkerCatalogProvider';
import { ManagedGitHubPrsDialogs } from './ManagedGitHubPrsDialogs';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { components } from './generated/managed-agent-api';
import { useManagedGitHubPrs } from './use-managed-github-prs';

async function openWorkspaceMenu(label: string) {
  const trigger = await screen.findByRole('button', {
    name: `Workspace actions: ${label}`,
  });
  fireEvent(
    trigger,
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
  );
  await screen.findByRole('menu');
}

function clickWorkspaceMenuItem(name: string) {
  fireEvent(
    screen.getByRole('menuitem', { name }),
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
  );
}

type Preview = components['schemas']['WebShellPrPreview'];
type PreviewApi = NonNullable<
  NonNullable<ManagedAgentProvider['githubPrs']>['preview']
>;

const wsAlpha = {
  workspaceId: 'ws-a',
  displayName: 'Alpha',
  defaultCwdRelative: 'src',
  state: 'ACTIVE',
  canCreateSession: true,
};

const wsBeta = {
  workspaceId: 'ws-b',
  displayName: 'Beta',
  defaultCwdRelative: '.',
  state: 'ACTIVE',
  canCreateSession: true,
};

const row: components['schemas']['WebShellPrPreviewRow'] = {
  number: 42,
  headSha: 'a'.repeat(40),
  title: 'Preview row',
  author: 'alice',
  url: 'https://github.com/o/r/pull/42',
  isDraft: false,
  updatedAt: 1_710_000_000_000,
  ci: { state: 'unconfirmed' },
};

const cachedPreview: Preview = {
  kind: 'preview',
  version: 1,
  previewId: 'preview-hit',
  remainingMs: 50_000,
  observedAt: 1_709_999_995_000,
  fromCache: true,
  cachedAt: 1_709_999_999_000,
  hasMore: false,
  rows: [row],
};

const legacyPreview: Preview = {
  kind: 'preview',
  version: 1,
  previewId: 'preview-legacy',
  remainingMs: 50_000,
  observedAt: 1_710_000_000_000,
  hasMore: false,
  rows: [row],
};

function workspacePage(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    supported: true,
    data: [wsAlpha],
    hasMore: false,
    ...overrides,
  };
}

function catalogValue(
  getWorkspaceMeta: PersonalWorkerCatalogValue['getWorkspaceMeta'],
): PersonalWorkerCatalogValue {
  return {
    active: false,
    supported: false,
    loading: false,
    error: null,
    nodes: [],
    workspaces: [],
    hasPersonalWorkerContext: false,
    getWorkspaceMeta,
    client: null,
    refresh: () => {},
    notifyWorkspaceBound: () => {},
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

beforeEach(() => {
  localStorage.clear();
});

describe('ManagedWorkspaceNavigation preview cache negotiation', () => {
  it('negotiates preview-cache and list-cache together and closes preview on capability loss without auto-replay, omitting summaryCacheMode on reopen', async () => {
    const listWorkspaces = vi
      .fn()
      .mockResolvedValueOnce(
        workspacePage({
          githubPrCiPreview: true,
          githubPrPreviewCache: true,
          githubPrListCache: true,
        }),
      )
      .mockResolvedValueOnce(
        workspacePage({
          githubPrCiPreview: true,
          githubPrPreviewCache: undefined,
          githubPrListCache: true,
        }),
      );
    const previewList = vi
      .fn<PreviewApi['list']>()
      .mockResolvedValueOnce(cachedPreview)
      .mockResolvedValueOnce(legacyPreview);
    const provider = {
      storageKey: 'managed:nav-capability-loss',
      workspaceBinding: { list: listWorkspaces },
      githubPrs: {
        preview: { list: previewList, checks: vi.fn() },
        listWorkspacePrs: vi.fn(() => new Promise(() => {})),
        listWorkspacePrFiles: vi.fn(() => new Promise(() => {})),
        getCredentialStatus: vi.fn(() => new Promise(() => {})),
      },
    } as unknown as ManagedAgentProvider;

    function Host({ revision }: { revision: number }) {
      const controller = useManagedGitHubPrs({
        provider,
        interactive: true,
        clientId: 'client-1',
        t: (key) => key,
        setSessions: vi.fn(),
        setListRevision: vi.fn(),
      });
      return (
        <I18nProvider language="en">
          <ManagedWorkspaceNavigation
            provider={provider}
            clientId="client-1"
            sessions={[]}
            active={true}
            search=""
            revision={revision}
            onSelectSession={vi.fn()}
            onOpenGitHubPrs={controller.openWorkspace}
            onInvalidatePrPreview={controller.invalidatePreview}
          />
          <ManagedGitHubPrsDialogs controller={controller} sessions={[]} />
        </I18nProvider>
      );
    }

    const view = render(<Host revision={0} />);
    await openWorkspaceMenu('Alpha');
    clickWorkspaceMenuItem('PR quick preview');
    await screen.findByText('#42 Preview row');
    expect(previewList).toHaveBeenCalledTimes(1);
    expect(previewList.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws-a',
      cwdRelative: 'src',
      summaryCacheMode: 'prefer',
    });
    expect(document.querySelector('[data-preview-cache="hit"]')).not.toBeNull();

    view.rerender(<Host revision={1} />);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(listWorkspaces).toHaveBeenCalledTimes(2);
    expect(previewList).toHaveBeenCalledTimes(1);

    await openWorkspaceMenu('Alpha');
    clickWorkspaceMenuItem('PR quick preview');
    await screen.findByText('#42 Preview row');
    expect(previewList).toHaveBeenCalledTimes(2);
    expect('summaryCacheMode' in previewList.mock.calls[1][0]).toBe(false);
  });

  it('assigns previewCache from loadMore pages in both directions', async () => {
    const listWorkspaces = vi
      .fn()
      .mockResolvedValueOnce(
        workspacePage({
          nextCursor: 'c2',
          githubPrCiPreview: true,
          githubPrPreviewCache: false,
          githubPrListCache: false,
        }),
      )
      .mockResolvedValueOnce(
        workspacePage({
          nextCursor: 'c3',
          githubPrCiPreview: true,
          githubPrPreviewCache: true,
          githubPrListCache: false,
        }),
      )
      .mockResolvedValueOnce(
        workspacePage({
          nextCursor: undefined,
          githubPrCiPreview: true,
          githubPrPreviewCache: false,
          githubPrListCache: false,
        }),
      );
    const open = vi.fn();
    const provider = {
      storageKey: 'managed:nav-load-more',
      workspaceBinding: { list: listWorkspaces },
      githubPrs: {
        preview: { list: vi.fn(), checks: vi.fn() },
      },
    } as unknown as ManagedAgentProvider;

    render(
      <I18nProvider language="en">
        <ManagedWorkspaceNavigation
          provider={provider}
          clientId="client-1"
          sessions={[]}
          active={true}
          search=""
          revision={0}
          onSelectSession={vi.fn()}
          onOpenGitHubPrs={open}
        />
      </I18nProvider>,
    );

    await openWorkspaceMenu('Alpha');
    clickWorkspaceMenuItem('PR quick preview');
    expect(open.mock.lastCall).toEqual([
      'ws-a',
      'Alpha',
      'src',
      expect.any(HTMLButtonElement),
    ]);

    fireEvent.click(
      screen.getByRole('button', { name: 'Load more Workspace' }),
    );
    await waitFor(() => expect(listWorkspaces).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        screen
          .getByRole('button', { name: 'Load more Workspace' })
          .hasAttribute('disabled'),
      ).toBe(false),
    );
    await openWorkspaceMenu('Alpha');
    clickWorkspaceMenuItem('PR quick preview');
    expect(open.mock.lastCall).toEqual([
      'ws-a',
      'Alpha',
      'src',
      expect.any(HTMLButtonElement),
      undefined,
      true,
    ]);

    fireEvent.click(
      screen.getByRole('button', { name: 'Load more Workspace' }),
    );
    await waitFor(() => expect(listWorkspaces).toHaveBeenCalledTimes(3));
    await openWorkspaceMenu('Alpha');
    clickWorkspaceMenuItem('PR quick preview');
    expect(open.mock.lastCall).toEqual([
      'ws-a',
      'Alpha',
      'src',
      expect.any(HTMLButtonElement),
    ]);
  });

  it('uses the plain Pull requests else branch without trigger and still opens the full PR dialog', async () => {
    const listWorkspaces = vi.fn().mockResolvedValue(
      workspacePage({
        githubPrCiPreview: true,
        githubPrPreviewCache: true,
        githubPrListCache: false,
      }),
    );
    const previewList = vi.fn();
    const listWorkspacePrs = vi.fn(() => new Promise(() => {}));
    const provider = {
      storageKey: 'managed:nav-plain-prs',
      workspaceBinding: { list: listWorkspaces },
      githubPrs: {
        preview: { list: previewList, checks: vi.fn() },
        listWorkspacePrs,
        listWorkspacePrFiles: vi.fn(() => new Promise(() => {})),
        getCredentialStatus: vi.fn(() => new Promise(() => {})),
      },
    } as unknown as ManagedAgentProvider;

    function Host() {
      const controller = useManagedGitHubPrs({
        provider,
        interactive: true,
        clientId: 'client-1',
        t: (key) => key,
        setSessions: vi.fn(),
        setListRevision: vi.fn(),
      });
      return (
        <I18nProvider language="en">
          <ManagedWorkspaceNavigation
            provider={provider}
            clientId="client-1"
            sessions={[]}
            active={true}
            search=""
            revision={0}
            onSelectSession={vi.fn()}
            onOpenGitHubPrs={controller.openWorkspace}
            onInvalidatePrPreview={controller.invalidatePreview}
          />
          <ManagedGitHubPrsDialogs controller={controller} sessions={[]} />
        </I18nProvider>
      );
    }

    render(<Host />);
    await openWorkspaceMenu('Alpha');
    clickWorkspaceMenuItem('Pull requests');

    await screen.findByRole('dialog', { name: 'Pull requests · Alpha' });
    await waitFor(() => expect(listWorkspacePrs).toHaveBeenCalled());
    expect(previewList).not.toHaveBeenCalled();
  });

  it('passes only workspace and label to onOpenGitHubPrs for plain Pull requests in final else branch', async () => {
    const open = vi.fn();
    const provider = {
      storageKey: 'managed:nav-else-args',
      workspaceBinding: {
        list: vi.fn().mockResolvedValue(
          workspacePage({
            githubPrCiPreview: true,
            githubPrPreviewCache: true,
            githubPrListCache: false,
          }),
        ),
      },
      githubPrs: {
        preview: { list: vi.fn(), checks: vi.fn() },
      },
    } as unknown as ManagedAgentProvider;

    render(
      <I18nProvider language="en">
        <ManagedWorkspaceNavigation
          provider={provider}
          clientId="client-1"
          sessions={[]}
          active={true}
          search=""
          revision={0}
          onSelectSession={vi.fn()}
          onOpenGitHubPrs={open}
        />
      </I18nProvider>,
    );
    await openWorkspaceMenu('Alpha');
    clickWorkspaceMenuItem('Pull requests');
    expect(open.mock.lastCall).toEqual(['ws-a', 'Alpha', 'src']);
  });

  it('excludes cache preview negotiation and quick preview button when workerMeta is present', async () => {
    const open = vi.fn();
    const provider = {
      storageKey: 'managed:nav-worker-meta',
      workspaceBinding: {
        list: vi.fn().mockResolvedValue(
          workspacePage({
            data: [wsAlpha, wsBeta],
            githubPrCiPreview: true,
            githubPrPreviewCache: true,
            githubPrListCache: false,
          }),
        ),
      },
      githubPrs: {
        preview: { list: vi.fn(), checks: vi.fn() },
      },
    } as unknown as ManagedAgentProvider;

    render(
      <PersonalWorkerCatalogContext.Provider
        value={catalogValue((id) =>
          id === 'ws-a' ? { workspaceId: 'ws-a', nodeId: 'node-1' } : undefined,
        )}
      >
        <I18nProvider language="en">
          <ManagedWorkspaceNavigation
            provider={provider}
            clientId="client-1"
            sessions={[]}
            active={true}
            search=""
            revision={0}
            onSelectSession={vi.fn()}
            onOpenGitHubPrs={open}
          />
        </I18nProvider>
      </PersonalWorkerCatalogContext.Provider>,
    );

    await openWorkspaceMenu('Alpha');
    expect(
      screen.queryByRole('menuitem', { name: 'PR quick preview' }),
    ).toBeNull();
    clickWorkspaceMenuItem('Pull requests');
    expect(open.mock.lastCall).toEqual(['ws-a', 'Alpha', 'src']);

    await openWorkspaceMenu('Beta');
    clickWorkspaceMenuItem('PR quick preview');
    expect(open.mock.lastCall).toEqual([
      'ws-b',
      'Beta',
      '.',
      expect.any(HTMLButtonElement),
      undefined,
      true,
    ]);
  });
});
