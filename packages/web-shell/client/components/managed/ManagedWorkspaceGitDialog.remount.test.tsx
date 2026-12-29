// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useEffect, useMemo, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ManagedWorkspaceGitDialog } from './ManagedWorkspaceGitDialog';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionWorktree,
} from './managed-agent-provider';
import {
  resolveManagedGitSession,
  useManagedGitCatalog,
  useManagedGitCatalogSync,
} from './managed-git-session';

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

  it.each([
    { id: 'replacement' },
    { revision: 2 },
    { workspaceId: 'another' },
    { cwdRelative: 'another' },
    { baseCommit: 'b'.repeat(40) },
    { branch: 'other-branch' },
  ])(
    'cancels an old write when the same session changes binding %j',
    async (patch) => {
      const { client, mutateWorkspaceGit } = baseClient();
      const write = Promise.withResolvers<never>();
      mutateWorkspaceGit.mockReturnValueOnce(write.promise);
      const ops = ['preview', 'stage'];
      await render(client, worktree, ops);
      await act(async () => tab()!.click());
      await act(async () => byText('Stage').click());
      const signal: AbortSignal = mutateWorkspaceGit.mock.calls[0][1];

      await render(client, { ...worktree, cwdRelative: './' }, ops);
      expect(signal.aborted).toBe(false);
      await render(client, { ...worktree, ...patch }, ops);
      expect(signal.aborted).toBe(true);
      await act(async () => write.reject(new Error('late failure')));
      await act(async () => tab()!.click());
      expect(byText('Retry request')).toBeUndefined();
      expect(byText('Stage')).toBeDefined();
    },
  );

  it('discards a retry when a different worktree returns after a metadata gap', async () => {
    const { client, mutateWorkspaceGit, previewWorkspaceGit } = baseClient();
    mutateWorkspaceGit.mockRejectedValueOnce(new Error('lost response'));
    const ops = ['preview', 'stage'];
    await render(client, worktree, ops);
    await act(async () => tab()!.click());
    await act(async () => byText('Stage').click());
    expect(byText('Retry request')).toBeDefined();

    await render(client);
    vi.mocked(client.readWorkspaceGit).mockClear();
    await render(client, { ...worktree, id: 'replacement' }, ops);
    expect(client.readWorkspaceGit).toHaveBeenCalledWith(
      { sessionId: 's1', operation: 'status' },
      expect.any(AbortSignal),
    );
    await act(async () => tab()!.click());
    expect(previewWorkspaceGit).toHaveBeenCalledTimes(2);
    expect(byText('Retry request')).toBeUndefined();
    expect(mutateWorkspaceGit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['retry', 'detail-first'],
    ['retry', 'list-first'],
    ['confirm', 'detail-first'],
    ['confirm', 'list-first'],
  ] as const)(
    'pauses %s and discards stale A state on branch change (%s)',
    async (mode, order) => {
      const ops =
        mode === 'retry' ? ['preview', 'stage'] : ['refs', 'createBranch'];
      const { client, mutateWorkspaceGit, previewWorkspaceGit } = baseClient();
      if (mode === 'retry') {
        mutateWorkspaceGit.mockRejectedValueOnce(new Error('lost reply'));
      }
      const mkSummary = (branch: string) =>
        ({
          sessionId: 's1',
          updatedAt: 1,
          workspace: { workspaceId: 'ws', cwdRelative: '.', state: 'ready' },
          worktree: { ...worktree, branch, gitOperations: ops },
        }) as unknown as ManagedAgentSessionSummary;

      const mountState = async (
        detail: ManagedAgentSessionSummary,
        listed: ManagedAgentSessionSummary,
      ) => {
        await act(async () => {
          root.render(
            <I18nProvider language="en">
              <WebShellPortalRootContext.Provider value={portal}>
                <Harness detail={detail} listed={listed} />
              </WebShellPortalRootContext.Provider>
            </I18nProvider>,
          );
        });
      };

      function Harness({
        detail,
        listed,
      }: {
        detail: ManagedAgentSessionSummary;
        listed: ManagedAgentSessionSummary;
      }) {
        const resolved = resolveManagedGitSession(detail, listed);
        return (
          <ManagedWorkspaceGitDialog
            client={client}
            locator={{ sessionId: 's1' }}
            worktree={resolved?.worktree}
            gitOperations={resolved?.worktree?.gitOperations}
            onClose={() => {}}
          />
        );
      }

      await mountState(mkSummary('main'), mkSummary('main'));
      if (mode === 'retry') {
        await act(async () => tab()!.click());
        await act(async () => byText('Stage').click());
        expect(
          buttons().some(
            (b) => b.textContent === 'Retry request' && !b.closest('[hidden]'),
          ),
        ).toBe(true);
      } else {
        await act(async () => byText('Branches and remotes').click());
        const field = () =>
          portal.querySelector<HTMLInputElement>('[aria-label="New branch"]')!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            'value',
          )!.set!.call(field(), 'topic');
          field().dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => byText('Create branch').click());
        expect(byText('Confirm').disabled).toBe(false);
      }

      const mutateCallsBefore = mutateWorkspaceGit.mock.calls.length;
      const previewCallsBefore = previewWorkspaceGit.mock.calls.length;
      const a = mkSummary('main');
      const b = mkSummary('other-branch');
      const [firstDetail, firstListed] =
        order === 'detail-first' ? [b, a] : [a, b];
      await mountState(firstDetail, firstListed);

      expect(
        buttons().some(
          (btn) =>
            (btn.textContent === 'Retry request' ||
              btn.textContent === 'Confirm' ||
              btn.textContent === 'Create branch') &&
            !btn.closest('[hidden]'),
        ),
      ).toBe(false);
      expect(portal.querySelector('[role="alertdialog"]')).toBeNull();
      expect(mutateWorkspaceGit.mock.calls.length).toBe(mutateCallsBefore);
      expect(previewWorkspaceGit.mock.calls.length).toBe(previewCallsBefore);

      await mountState(b, b);
      if (mode === 'retry') {
        await act(async () => tab()!.click());
        await act(async () => byText('Stage').click());
      } else {
        await act(async () => byText('Branches and remotes').click());
        expect(
          portal.querySelector<HTMLInputElement>('[aria-label="New branch"]')!
            .value,
        ).toBe('');
      }
      expect(mutateWorkspaceGit.mock.calls.length).toBe(
        mutateCallsBefore + (mode === 'retry' ? 1 : 0),
      );
      expect(previewWorkspaceGit.mock.calls.length).toBeGreaterThan(
        previewCallsBefore,
      );
    },
  );

  it('self-heals stale catalog branch via targeted fetch for an open Git session and stops when closed', async () => {
    const ops = ['preview', 'stage', 'refs'];
    const { client, mutateWorkspaceGit } = baseClient();
    const provider = {
      workspaceGit: { previewWorkspaceGit: client.previewWorkspaceGit },
    } as unknown as ManagedAgentProvider;
    let serverBranch = 'main';
    let fetches = 0;
    let releaseFetch: (() => void) | undefined;
    const mkRow = (branch: string) =>
      ({
        sessionId: 's1',
        updatedAt: 1,
        workspace: { workspaceId: 'ws', cwdRelative: '.', state: 'ready' },
        worktree: { ...worktree, branch, gitOperations: ops },
      }) as unknown as ManagedAgentSessionSummary;

    function PageHarness({
      detailBranch,
      open,
    }: {
      detailBranch: string;
      open: boolean;
    }) {
      const { gitCatalog, recordGitPage } = useManagedGitCatalog(provider);
      const rows = useMemo(() => [mkRow(detailBranch)], [detailBranch]);
      useEffect(() => {
        recordGitPage([mkRow(serverBranch)]);
      }, [recordGitPage]);
      useManagedGitCatalogSync(
        open ? 's1' : undefined,
        rows,
        rows,
        gitCatalog,
        (_id, _signal) =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            fetches += 1;
            releaseFetch = () => resolve(mkRow(serverBranch));
          }),
        (row) => recordGitPage([row]),
      );
      const resolved = resolveManagedGitSession(rows[0], gitCatalog.get('s1'));
      return (
        <ManagedWorkspaceGitDialog
          client={client}
          locator={{ sessionId: 's1' }}
          worktree={resolved?.worktree}
          gitOperations={resolved?.worktree?.gitOperations}
          onClose={() => {}}
        />
      );
    }

    const mount = async (detailBranch: string, open: boolean) =>
      act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <PageHarness detailBranch={detailBranch} open={open} />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });

    await mount('main', true);
    expect(
      buttons().some((btn) => btn.textContent === 'Stage and commit'),
    ).toBe(true);
    expect(fetches).toBe(0);

    serverBranch = 'other-branch';
    await mount('other-branch', true);
    expect(
      buttons().some(
        (btn) =>
          btn.textContent === 'Stage and commit' && !btn.closest('[hidden]'),
      ),
    ).toBe(false);
    expect(fetches).toBe(1);

    await act(async () => {
      releaseFetch!();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      buttons().some(
        (btn) =>
          btn.textContent === 'Stage and commit' && !btn.closest('[hidden]'),
      ),
    ).toBe(true);
    expect(fetches).toBe(1);

    serverBranch = 'third-branch';
    await mount('other-branch', false);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(fetches).toBe(1);
    expect(mutateWorkspaceGit).not.toHaveBeenCalled();
  });

  it('closes an old branch confirmation when the worktree is replaced', async () => {
    const { client, mutateWorkspaceGit } = baseClient();
    const ops = ['refs', 'createBranch'];
    await render(client, worktree, ops);
    await act(async () => byText('Branches and remotes').click());
    const field = () =>
      portal.querySelector<HTMLInputElement>('[aria-label="New branch"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(field(), 'topic');
      field().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => byText('Create branch').click());
    expect(byText('Confirm').disabled).toBe(false);

    await render(client, { ...worktree, revision: 2 }, ops);
    expect(portal.querySelector('[role="alertdialog"]')).toBeNull();
    await act(async () => byText('Branches and remotes').click());
    expect(field().value).toBe('');
    expect(mutateWorkspaceGit).not.toHaveBeenCalled();
  });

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
