// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ManagedWorkspaceGitDialog } from './ManagedWorkspaceGitDialog';
import type { ManagedSessionWorktree } from './managed-agent-provider';

const head = 'a'.repeat(40);
const worktree: ManagedSessionWorktree = {
  sessionId: 's1',
  workspaceId: 'ws',
  cwdRelative: '.',
  id: 'tree',
  revision: 1,
  branch: 'main',
  baseCommit: head,
  state: 'ready',
  operationId: 'op',
  gitInspect: true,
};

type Client = ComponentProps<typeof ManagedWorkspaceGitDialog>['client'];

function baseClient(
  previewImpl?: (req: { operation: string }) => Promise<unknown>,
) {
  const previewWorkspaceGit = vi.fn(async (req: { operation: string }) => {
    if (previewImpl) return previewImpl(req);
    if (req.operation === 'preview') {
      return {
        operation: 'preview',
        data: {
          v: 1,
          target: 'bound',
          previewId: 'p',
          head,
          stagedPatch: '',
          files: [
            { path: 'a.txt', version: 'v', staged: false, unstaged: true },
          ],
        },
      };
    }
    return {
      operation: 'refs',
      data: {
        v: 1,
        target: 'bound',
        refsVersion: 'r1',
        head,
        branches: [{ name: 'main', oid: head, current: true, occupied: false }],
        remotes: [],
      },
    };
  });
  const mutateWorkspaceGit = vi.fn();
  const client = {
    readWorkspaceGit: vi.fn(async (q: { operation: string }) =>
      q.operation === 'status'
        ? {
            operation: 'status',
            data: {
              v: 2,
              branch: 'main',
              detached: false,
              hasHead: true,
              staged: 0,
              unstaged: 1,
              untracked: 0,
              conflicted: 0,
            },
          }
        : q.operation === 'diff'
          ? {
              operation: 'diff',
              data: {
                v: 1,
                available: true,
                filesCount: 1,
                linesAdded: 1,
                linesRemoved: 1,
                hiddenCount: 0,
                files: [],
              },
            }
          : {
              operation: 'log',
              data: { v: 1, available: true, entries: [], hasMore: false },
            },
    ),
    previewWorkspaceGit,
    mutateWorkspaceGit,
  } as unknown as Client;
  return { client, previewWorkspaceGit, mutateWorkspaceGit };
}

describe('ManagedWorkspaceGitDialog session target remount boundaries', () => {
  let root: Root;
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'));
    portal = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
  });

  const render = async (
    client: Client,
    wt?: ManagedSessionWorktree,
    ops?: string[],
  ) =>
    act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedWorkspaceGitDialog
              client={client}
              locator={{ sessionId: 's1' }}
              worktree={wt}
              gitOperations={ops}
              onClose={() => {}}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

  const buttons = () => [...portal.querySelectorAll('button')];
  const tab = () =>
    buttons().find(
      (b) =>
        b.textContent === 'Stage and commit' && b.hasAttribute('aria-pressed'),
    );
  const byText = (text: string) =>
    buttons().find((b) => b.textContent === text && !b.closest('[hidden]'))!;

  it('does not abort an in-flight session write when worktree metadata transiently drops', async () => {
    const { client, mutateWorkspaceGit } = baseClient();
    let resolveWrite!: (value: unknown) => void;
    mutateWorkspaceGit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWrite = resolve;
        }),
    );
    const ops = ['preview', 'stage'];
    await render(client, worktree, ops);
    await act(async () => tab()!.click());
    await vi.waitFor(() =>
      expect(
        portal.querySelector('button[aria-label="Stage a.txt"]'),
      ).not.toBeNull(),
    );
    await act(async () =>
      (
        portal.querySelector(
          'button[aria-label="Stage a.txt"]',
        ) as HTMLButtonElement
      ).click(),
    );
    expect(mutateWorkspaceGit).toHaveBeenCalledTimes(1);
    const writeSignal = mutateWorkspaceGit.mock.calls[0]![1] as AbortSignal;

    await render(client, undefined, undefined);
    await render(client, worktree, ops);
    expect(writeSignal.aborted).toBe(false);

    await act(async () => {
      resolveWrite({ operation: 'stage', data: { v: 1, head } });
      await Promise.resolve();
    });
  });

  it('keeps original requestId retry handle across transient worktree loss', async () => {
    const { client, mutateWorkspaceGit } = baseClient();
    mutateWorkspaceGit.mockRejectedValueOnce(new TypeError('network lost'));
    const ops = ['preview', 'stage'];
    await render(client, worktree, ops);
    await act(async () => tab()!.click());
    await vi.waitFor(() =>
      expect(
        portal.querySelector('button[aria-label="Stage a.txt"]'),
      ).not.toBeNull(),
    );
    await act(async () =>
      (
        portal.querySelector(
          'button[aria-label="Stage a.txt"]',
        ) as HTMLButtonElement
      ).click(),
    );
    await vi.waitFor(() => expect(byText('Retry request')).toBeDefined());
    const firstBody = mutateWorkspaceGit.mock.calls[0]![0];

    await render(client, undefined, undefined);
    await render(client, worktree, ops);
    await act(async () => tab()!.click());
    await vi.waitFor(() => expect(byText('Retry request')).toBeDefined());
    mutateWorkspaceGit.mockResolvedValueOnce({
      operation: 'stage',
      data: { v: 1, head },
    });
    await act(async () => byText('Retry request').click());
    await vi.waitFor(() =>
      expect(mutateWorkspaceGit.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    expect(mutateWorkspaceGit.mock.calls[1]![0]).toEqual(firstBody);
  });

  it('does not reload preview through stale mount-time call while scope is still locally revoked', async () => {
    const { client, previewWorkspaceGit } = baseClient(async () => {
      throw Object.assign(new Error('forbidden'), { status: 403 });
    });
    await render(client, worktree, ['preview', 'stage']);
    await act(async () => tab()!.click());
    await vi.waitFor(() => expect(byText('Re-check permission')).toBeDefined());
    const previewCallsWhileRevoked = previewWorkspaceGit.mock.calls.filter(
      ([r]) => (r as { operation: string }).operation === 'preview',
    ).length;

    await render(client, worktree, ['stage']);
    await render(client, worktree, ['preview', 'stage']);
    await act(async () => {
      await Promise.resolve();
    });
    const previewCallsAfterRestore = previewWorkspaceGit.mock.calls.filter(
      ([r]) => (r as { operation: string }).operation === 'preview',
    ).length;
    expect(previewCallsAfterRestore).toBe(previewCallsWhileRevoked);
    expect(byText('Re-check permission')).toBeDefined();
  });

  it('skips post-write preview read while grants are narrowed instead of falsely marking scope revoked', async () => {
    let serverAllowsPreview = true;
    const { client, previewWorkspaceGit, mutateWorkspaceGit } = baseClient(
      async () => {
        if (!serverAllowsPreview)
          throw Object.assign(new Error('forbidden'), { status: 403 });
        return {
          operation: 'preview',
          data: {
            v: 1,
            target: 'bound',
            previewId: 'p',
            head,
            stagedPatch: '',
            files: [
              { path: 'a.txt', version: 'v', staged: false, unstaged: true },
            ],
          },
        };
      },
    );
    let resolveWrite!: (value: unknown) => void;
    mutateWorkspaceGit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWrite = resolve;
        }),
    );
    const ops = ['preview', 'stage'];
    await render(client, worktree, ops);
    await act(async () => tab()!.click());
    await vi.waitFor(() =>
      expect(
        portal.querySelector('button[aria-label="Stage a.txt"]'),
      ).not.toBeNull(),
    );
    await act(async () =>
      (
        portal.querySelector(
          'button[aria-label="Stage a.txt"]',
        ) as HTMLButtonElement
      ).click(),
    );
    expect(previewWorkspaceGit).toHaveBeenCalledTimes(1);

    serverAllowsPreview = false;
    await render(client, undefined, undefined);
    await act(async () => {
      resolveWrite({ operation: 'stage', data: { v: 1, head } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(previewWorkspaceGit).toHaveBeenCalledTimes(1);

    serverAllowsPreview = true;
    await render(client, worktree, ops);
    await act(async () => {
      const t = tab();
      if (t && t.getAttribute('aria-pressed') !== 'true') t.click();
    });
    await vi.waitFor(() =>
      expect(
        portal.querySelector('button[aria-label="Stage a.txt"]'),
      ).not.toBeNull(),
    );
    expect(byText('Re-check permission')).toBeUndefined();
  });

  it('disables Re-check and sends no preview probe when preview grant is not currently allowed', async () => {
    const { client, previewWorkspaceGit } = baseClient(async () => {
      throw Object.assign(new Error('forbidden'), { status: 403 });
    });
    await render(client, worktree, ['preview', 'stage']);
    await act(async () => tab()!.click());
    await vi.waitFor(() =>
      expect(
        portal.querySelector(
          'button[aria-label="Re-check permission: Stage and commit"]',
        ),
      ).not.toBeNull(),
    );
    const countPreview = () =>
      previewWorkspaceGit.mock.calls.filter(
        ([r]) => (r as { operation: string }).operation === 'preview',
      ).length;
    const before = countPreview();

    await render(client, worktree, ['stage']);
    const recheckButton = portal.querySelector<HTMLButtonElement>(
      'button[aria-label="Re-check permission: Stage and commit"]',
    )!;
    expect(recheckButton).not.toBeNull();
    expect(recheckButton.disabled).toBe(true);
    await act(async () => recheckButton.click());
    expect(countPreview()).toBe(before);
  });

  it('keeps scope hidden on Re-check when probe returns incomplete snapshot fields', async () => {
    const { client, mutateWorkspaceGit, previewWorkspaceGit } = baseClient();
    await render(client, worktree, ['preview', 'stage']);
    await act(async () => tab()!.click());
    await vi.waitFor(() =>
      expect(
        portal.querySelector('button[aria-label="Stage a.txt"]'),
      ).not.toBeNull(),
    );
    mutateWorkspaceGit.mockRejectedValueOnce(
      Object.assign(new Error('forbidden'), { status: 403 }),
    );
    await act(async () =>
      (
        portal.querySelector(
          'button[aria-label="Stage a.txt"]',
        ) as HTMLButtonElement
      ).click(),
    );
    const recheckSelector =
      'button[aria-label="Re-check permission: Stage and commit"]';
    await vi.waitFor(() =>
      expect(portal.querySelector(recheckSelector)).not.toBeNull(),
    );
    expect(buttons().some((b) => b.textContent === 'Retry request')).toBe(true);

    previewWorkspaceGit.mockImplementationOnce(
      async () =>
        ({
          operation: 'preview',
          data: { v: 1, previewId: '', files: [] },
        }) as never,
    );
    await act(async () =>
      portal.querySelector<HTMLButtonElement>(recheckSelector)!.click(),
    );
    await vi.waitFor(() =>
      expect(
        portal.querySelector<HTMLButtonElement>(recheckSelector)?.disabled,
      ).toBe(false),
    );
    expect(tab()).toBeUndefined();
    expect(portal.querySelector(recheckSelector)).not.toBeNull();
  });
});
