// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { JavaManagedAgentClient } from './java-managed-agent-client';
import { ManagedWorkspaceGitDialog } from './ManagedWorkspaceGitDialog';
import type { Locator, Result } from './managed-workspace-git';

const status = {
  v: 2,
  branch: 'main',
  detached: false,
  hasHead: true,
  staged: 1,
  unstaged: 2,
  untracked: 3,
  conflicted: 4,
} as const;
const path = '<img>\u202e.txt';
const file = {
  path,
  oldPath: 'old',
  added: 2,
  removed: 1,
  isBinary: false,
  isDeleted: false,
  isUntracked: false,
  truncated: false,
};
const diff = {
  v: 1 as const,
  available: true,
  filesCount: 3,
  linesAdded: 5,
  linesRemoved: 2,
  files: [file, { ...file, path: 'binary', isBinary: true }],
  hiddenCount: 1,
};
const entry = {
  sha: 'abcd',
  shortSha: 'abc',
  authorDate: 1,
  authorName: '<img>',
  authorEmail: '',
  parents: [],
  subject: 'first',
};
const session = { sessionId: 's1' };
const workspace = { workspaceId: 'ws', cwdRelative: '.' };
function response(result: unknown) {
  return Response.json(result);
}

describe('Managed workspace Git', () => {
  let root: Root;
  let portal: HTMLDivElement;
  let container: HTMLDivElement;
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = new JavaManagedAgentClient({
    baseUrl: 'https://managed.test',
    fetch,
  });
  const onClose = vi.fn();
  beforeEach(() => {
    fetch.mockReset();
    onClose.mockReset();
    vi.stubGlobal('fetch', vi.fn());
    portal = document.createElement('div');
    document.body.append(portal);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  async function render(
    locator: Locator = session,
    gitOperations?: string[],
    methods: Partial<
      Pick<JavaManagedAgentClient, 'mutateWorkspaceGit' | 'previewWorkspaceGit'>
    > = client,
  ) {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedWorkspaceGitDialog
              client={
                methods === client
                  ? client
                  : {
                      readWorkspaceGit: client.readWorkspaceGit.bind(client),
                      ...methods,
                    }
              }
              locator={locator}
              gitOperations={gitOperations}
              onClose={onClose}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
  }
  function button(text: string) {
    return [...portal.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(text),
    )!;
  }
  async function click(text: string) {
    await act(async () => button(text).click());
  }
  it('requires scoped grants, sends only granted operations and refreshes both snapshots', async () => {
    const head = 'b'.repeat(40);
    const preview = {
      operation: 'preview',
      data: {
        v: 1,
        head,
        target: 't',
        previewId: 'p',
        files: [{ path: 'a', version: 'v', staged: true, unstaged: true }],
        stagedPatch: '+a',
      },
    };
    let currentStatus: Extract<Result, { operation: 'status' }>['data'] =
      status;
    fetch.mockImplementation(async (_, init) => {
      const { operation } = JSON.parse(String(init?.body));
      if (operation === 'status')
        return response({ operation, data: currentStatus });
      if (operation === 'diff') return response({ operation, data: diff });
      if (operation === 'preview') return Response.json(preview);
      if (operation === 'refs')
        return Response.json({
          operation,
          data: {
            v: 1,
            head,
            target: 't',
            refsVersion: 'r',
            branches: [
              { name: 'main', oid: head, current: true, occupied: false },
              { name: 'topic', oid: head, current: false, occupied: false },
            ],
            remotes: [],
          },
        });
      return Response.json({ operation, data: { v: 1, head } });
    });
    await render(workspace);
    expect(button('Stage and commit')).toBeUndefined();
    expect(button('Branches and remotes')).toBeUndefined();
    const grants = ['stage', 'preview', 'refs', 'switchBranch'];
    await render(workspace, grants, { mutateWorkspaceGit: vi.fn() });
    expect(button('Stage and commit')).toBeUndefined();
    expect(button('Branches and remotes')).toBeUndefined();
    await render(workspace, grants, { previewWorkspaceGit: vi.fn() });
    expect(button('Stage and commit')).toBeUndefined();
    expect(button('Branches and remotes')).toBeDefined();
    await render(workspace, grants);
    await click('Stage and commit');
    expect(button('Unstage')).toBeUndefined();
    expect(portal.querySelector('textarea')).toBeNull();
    await act(async () =>
      portal
        .querySelector<HTMLButtonElement>('[aria-label="Stage a"]')!
        .click(),
    );
    await click('Branches and remotes');
    expect(button('Switch').disabled).toBe(true);
    expect(button('Create branch')).toBeUndefined();
    expect(portal.querySelector('input')).toBeNull();
    const calls = fetch.mock.calls.map(([url, init]) => {
      expect(init?.method).toBe('POST');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject(workspace);
      return `${String(url).split('/').pop()}:${body.operation}`;
    });
    expect(calls).toEqual([
      'read:status',
      'read:diff',
      'inspect:preview',
      'read:status',
      'mutate:stage',
      'inspect:preview',
      'read:status',
      'inspect:refs',
      'read:status',
    ]);
    currentStatus = {
      ...status,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
    };
    const clickRefsRefresh = async () => {
      const b = Array.from(
        portal.querySelectorAll<HTMLButtonElement>(
          'section[aria-label="Branches and remotes"] button',
        ),
      ).find((x) => x.textContent === 'Refresh');
      expect(b).toBeDefined();
      await act(async () => b!.click());
    };
    const beforeFirstRefresh = fetch.mock.calls.length;
    await clickRefsRefresh();
    await vi.waitFor(() =>
      expect(fetch.mock.calls.length).toBeGreaterThan(beforeFirstRefresh),
    );
    expect(
      fetch.mock.calls
        .slice(beforeFirstRefresh)
        .map(([, init]) => JSON.parse(String(init?.body)).operation),
    ).toContain('refs');
    await vi.waitFor(() => expect(button('Switch').disabled).toBe(false));
    currentStatus = status;
    await clickRefsRefresh();
    await vi.waitFor(() => expect(button('Switch').disabled).toBe(true));
    await render(workspace, []);
    expect(
      portal.querySelector('[aria-label="Branches and remotes"]'),
    ).toBeNull();
    expect(button('Branches and remotes')).toBeUndefined();
  });
  it('withholds commit controls when status reports a detached HEAD', async () => {
    fetch.mockImplementation(async (_, init) => {
      const operation = JSON.parse(String(init?.body)).operation;
      if (operation === 'status')
        return response({
          operation,
          data: { ...status, detached: true },
        });
      if (operation === 'diff') return response({ operation, data: diff });
      return response({
        operation,
        data: {
          v: 1,
          head: 'a'.repeat(40),
          target: 't',
          previewId: 'p',
          files: [],
          stagedPatch: '',
        },
      });
    });
    await render(workspace, ['preview', 'stage']);
    expect(button('Stage and commit')).toBeUndefined();
  });
  it('retries failed status from panel Refresh without unmounting the active write panel', async () => {
    let statusCalls = 0;
    let previewCalls = 0;
    let allowStatus = true;
    fetch.mockImplementation(async (_, init) => {
      const operation = JSON.parse(String(init?.body)).operation;
      if (operation === 'status') {
        statusCalls++;
        if (!allowStatus) throw new Error('status down');
        return response({ operation, data: status });
      }
      if (operation === 'diff') return response({ operation, data: diff });
      if (operation === 'preview') {
        previewCalls++;
        if (previewCalls > 1) throw new Error('preview down');
        return Response.json({
          operation,
          data: {
            v: 1,
            head: 'a'.repeat(40),
            target: 't',
            previewId: 'p',
            files: [{ path: 'a', version: 'v', staged: false, unstaged: true }],
            stagedPatch: '',
          },
        });
      }
      return Response.json({ operation, data: { v: 1, head: 'a'.repeat(40) } });
    });
    await render(workspace, ['preview', 'stage']);
    await click('Stage and commit');
    allowStatus = false;
    await act(async () => {
      Array.from(
        portal.querySelectorAll<HTMLButtonElement>(
          'section[aria-label="Commit changes"] button',
        ),
      )
        .find((b) => b.textContent === 'Refresh')
        ?.click();
    });
    await vi.waitFor(() => expect(statusCalls).toBeGreaterThanOrEqual(2));
    expect(previewCalls).toBe(2);
    expect(button('Stage and commit')).toBeDefined();
    const before = statusCalls;
    allowStatus = true;
    await act(async () => {
      const buttons = Array.from(
        portal.querySelectorAll<HTMLButtonElement>(
          'section[aria-label="Commit changes"] button',
        ),
      );
      buttons.find((b) => b.textContent === 'Refresh')!.click();
    });
    await vi.waitFor(() => expect(statusCalls).toBeGreaterThan(before));
    expect(previewCalls).toBe(3);
  });

  it('keeps an open confirmation modal with focus trapped until safe close on grant removal', async () => {
    fetch.mockImplementation(async (_, init) => {
      const operation = JSON.parse(String(init?.body)).operation;
      if (operation === 'status') return response({ operation, data: status });
      if (operation === 'diff') return response({ operation, data: diff });
      return Response.json({
        operation,
        data: {
          v: 1,
          head: 'a'.repeat(40),
          target: 't',
          refsVersion: 'r',
          branches: [
            {
              name: 'main',
              oid: 'a'.repeat(40),
              current: true,
              occupied: false,
            },
          ],
          remotes: [{ name: 'origin' }],
        },
      });
    });
    await render(workspace, ['refs', 'removeRemote']);
    await click('Branches and remotes');
    await click('Remove remote');
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedWorkspaceGitDialog
              client={client}
              locator={workspace}
              gitOperations={['refs']}
              onClose={onClose}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
      await Promise.resolve();
    });
    expect(portal.querySelector('[role=alertdialog]')).not.toBeNull();
    expect(
      portal.querySelector<HTMLButtonElement>(
        '[role=alertdialog] button:last-child',
      )?.disabled,
    ).toBe(true);
    expect(portal.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    await click('Cancel');
    await vi.waitFor(() =>
      expect(portal.querySelector('[role=alertdialog]')).toBeNull(),
    );
    await vi.waitFor(() =>
      expect(document.activeElement?.textContent).toBe('Refresh'),
    );
  });
  it('retains uncertain index retry across tab switches, unborn status and detached status', async () => {
    let currentStatus = { ...status };
    let failPreview = false;
    fetch.mockImplementation(async (_, init) => {
      const operation = JSON.parse(String(init?.body)).operation;
      if (operation === 'status')
        return response({ operation, data: currentStatus });
      if (operation === 'diff') return response({ operation, data: diff });
      if (operation === 'preview') {
        if (failPreview) throw new Error('preview down');
        return Response.json({
          operation,
          data: {
            v: 1,
            head: 'a'.repeat(40),
            target: 't',
            previewId: 'p',
            files: [{ path: 'a', version: 'v', staged: false, unstaged: true }],
            stagedPatch: '',
          },
        });
      }
      if (operation === 'refs')
        return Response.json({
          operation,
          data: {
            v: 1,
            head: 'a'.repeat(40),
            target: 't',
            refsVersion: 'r',
            branches: [],
            remotes: [],
          },
        });
      throw new Error('write uncertain');
    });
    await render(workspace, ['preview', 'stage', 'refs']);
    await click('Stage and commit');
    await vi.waitFor(() => expect(button('Stage')).toBeDefined());
    await act(async () =>
      portal
        .querySelector<HTMLButtonElement>('button[aria-label="Stage a"]')!
        .click(),
    );
    await vi.waitFor(() => expect(button('Retry request')).toBeDefined());
    await click('History');
    expect(button('Retry request').closest('[hidden]')).not.toBeNull();
    await click('Stage and commit');
    expect(button('Retry request').closest('[hidden]')).toBeNull();
    failPreview = true;
    currentStatus = { ...status, hasHead: false };
    await act(async () => {
      Array.from(
        portal.querySelectorAll<HTMLButtonElement>(
          'section[aria-label="Commit changes"] button',
        ),
      )
        .find((b) => b.textContent === 'Refresh')!
        .click();
    });
    await click('History');
    expect(button('Stage and commit')).toBeDefined();
    expect(button('Retry request').closest('[hidden]')).not.toBeNull();
    await click('Stage and commit');
    currentStatus = { ...status, detached: true };
    await act(async () => {
      Array.from(
        portal.querySelectorAll<HTMLButtonElement>(
          'section[aria-label="Commit changes"] button',
        ),
      )
        .find((b) => b.textContent === 'Refresh')!
        .click();
    });
    await vi.waitFor(() => expect(button('Stage and commit')).toBeUndefined());
    expect(button('Retry request').closest('[hidden]')).not.toBeNull();
    currentStatus = { ...status };
    await click('Branches and remotes');
    await vi.waitFor(() => expect(button('Stage and commit')).toBeDefined());
    await click('Stage and commit');
    expect(button('Retry request').closest('[hidden]')).toBeNull();
  });

  it('restores focus to the diff tab when a hidden write panel drops focus to body', async () => {
    fetch.mockImplementation(async (_, init) => {
      const operation = JSON.parse(String(init?.body)).operation;
      if (operation === 'status') return response({ operation, data: status });
      if (operation === 'diff') return response({ operation, data: diff });
      return Response.json({
        operation,
        data: {
          v: 1,
          head: 'a'.repeat(40),
          target: 't',
          previewId: 'p',
          files: [{ path: 'a', version: 'v', staged: false, unstaged: true }],
          stagedPatch: '',
        },
      });
    });
    await render(workspace, ['preview', 'stage']);
    await click('Stage and commit');
    await vi.waitFor(() =>
      expect(
        portal.querySelector('button[aria-label="Stage a"]'),
      ).not.toBeNull(),
    );
    await act(async () =>
      portal
        .querySelector<HTMLButtonElement>('button[aria-label="Stage a"]')!
        .focus(),
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedWorkspaceGitDialog
              client={client}
              locator={workspace}
              gitOperations={['preview']}
              onClose={onClose}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
      document.activeElement?.blur();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await vi.waitFor(() =>
      expect(document.activeElement?.textContent).toBe('Changes'),
    );
  });
  it('does not re-expose a stale Index panel when status fails after detached HEAD', async () => {
    let currentStatus = { ...status };
    let failStatus = false;
    let statusCalls = 0;
    fetch.mockImplementation(async (_, init) => {
      const operation = JSON.parse(String(init?.body)).operation;
      if (operation === 'status') {
        statusCalls++;
        if (failStatus) throw new Error('status down');
        return response({ operation, data: currentStatus });
      }
      if (operation === 'diff') return response({ operation, data: diff });
      if (operation === 'preview')
        return Response.json({
          operation,
          data: {
            v: 1,
            head: 'a'.repeat(40),
            target: 't',
            previewId: 'p',
            files: [{ path: 'a', version: 'v', staged: false, unstaged: true }],
            stagedPatch: '',
          },
        });
      return Response.json({
        operation,
        data: {
          v: 1,
          head: 'a'.repeat(40),
          target: 't',
          refsVersion: 'r',
          branches: [],
          remotes: [],
        },
      });
    });
    await render(workspace, ['preview', 'stage', 'refs']);
    await click('Stage and commit');
    await vi.waitFor(() => expect(button('Stage a')).toBeDefined());
    currentStatus = { ...status, detached: true };
    await act(async () => {
      Array.from(
        portal.querySelectorAll<HTMLButtonElement>(
          'section[aria-label="Commit changes"] button',
        ),
      )
        .find((b) => b.textContent === 'Refresh')!
        .click();
    });
    await vi.waitFor(() => expect(button('Stage and commit')).toBeUndefined());
    await click('Branches and remotes');
    const before = statusCalls;
    failStatus = true;
    await act(async () => {
      Array.from(
        portal.querySelectorAll<HTMLButtonElement>(
          'section[aria-label="Branches and remotes"] button',
        ),
      )
        .find((b) => b.textContent === 'Refresh')!
        .click();
    });
    await vi.waitFor(() => expect(statusCalls).toBeGreaterThan(before));
    await vi.waitFor(() =>
      expect(button('Branches and remotes')).toBeDefined(),
    );
    expect(button('Stage and commit')).toBeUndefined();
    failStatus = false;
    currentStatus = { ...status };
    await act(async () => {
      Array.from(
        portal.querySelectorAll<HTMLButtonElement>(
          'section[aria-label="Branches and remotes"] button',
        ),
      )
        .find((b) => b.textContent === 'Refresh')!
        .click();
    });
    await vi.waitFor(() => expect(button('Stage and commit')).toBeDefined());
  });

  it('restores Refresh focus after a fast confirm when activeElement is the dialog container', async () => {
    fetch.mockImplementation(async (_, init) => {
      const body = JSON.parse(String(init?.body));
      const operation = body.operation;
      if (operation === 'status') return response({ operation, data: status });
      if (operation === 'diff') return response({ operation, data: diff });
      if (operation === 'refs')
        return Response.json({
          operation,
          data: {
            v: 1,
            head: 'a'.repeat(40),
            target: 't',
            refsVersion: 'r',
            branches: [
              {
                name: 'main',
                oid: 'a'.repeat(40),
                current: true,
                occupied: false,
              },
            ],
            remotes: [{ name: 'origin' }],
          },
        });
      return Response.json({ operation, data: { v: 1, head: 'a'.repeat(40) } });
    });
    await render(workspace, ['refs', 'removeRemote']);
    await click('Branches and remotes');
    await click('Remove remote');
    await act(async () => {
      Array.from(portal.querySelectorAll<HTMLButtonElement>('button'))
        .find((b) => b.textContent === 'Confirm')!
        .click();
      await Promise.resolve();
      portal.querySelector<HTMLElement>('[role="dialog"]')!.focus();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await vi.waitFor(() =>
      expect(document.activeElement?.textContent).toBe('Refresh'),
    );
    await click('Remove remote');
    await act(async () => {
      Array.from(portal.querySelectorAll<HTMLButtonElement>('button'))
        .find((b) => b.textContent === 'Confirm')!
        .click();
      await Promise.resolve();
      portal.querySelector<HTMLElement>('[data-slot="dialog-close"]')!.focus();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(document.activeElement?.getAttribute('data-slot')).toBe(
      'dialog-close',
    );
  });

  it.each([401, 403, 404])(
    'revokes only the refs panel on refs %i denial and preserves index retry',
    async (statusCode) => {
      fetch.mockImplementation(async (_, init) => {
        const operation = JSON.parse(String(init?.body)).operation;
        if (operation === 'status')
          return response({ operation, data: status });
        if (operation === 'diff') return response({ operation, data: diff });
        if (operation === 'refs')
          return Response.json(
            { error: { code: 'denied' } },
            { status: statusCode },
          );
        if (operation === 'preview')
          return Response.json({
            operation,
            data: {
              v: 1,
              head: 'a'.repeat(40),
              target: 't',
              previewId: 'p',
              files: [
                { path: 'a', version: 'v', staged: false, unstaged: true },
              ],
              stagedPatch: '',
            },
          });
        throw new Error('write uncertain');
      });
      await render(workspace, ['preview', 'stage', 'refs']);
      await click('Stage and commit');
      await vi.waitFor(() =>
        expect(
          portal.querySelector('button[aria-label="Stage a"]'),
        ).not.toBeNull(),
      );
      await act(async () =>
        portal
          .querySelector<HTMLButtonElement>('button[aria-label="Stage a"]')!
          .click(),
      );
      await vi.waitFor(() => expect(button('Retry request')).toBeDefined());
      await click('Branches and remotes');
      await vi.waitFor(() =>
        expect(button('Branches and remotes')).toBeUndefined(),
      );
      expect(button('Stage and commit')).toBeDefined();
      expect(
        portal
          .querySelector('section[aria-label="Branches and remotes"]')
          ?.closest('[hidden]'),
      ).not.toBeNull();
      await click('Stage and commit');
      expect(button('Retry request').closest('[hidden]')).toBeNull();
    },
  );

  it.each([401, 403, 404])(
    'revokes only the index panel on index %i denial and preserves refs controls',
    async (statusCode) => {
      fetch.mockImplementation(async (_, init) => {
        const operation = JSON.parse(String(init?.body)).operation;
        if (operation === 'status')
          return response({ operation, data: status });
        if (operation === 'diff') return response({ operation, data: diff });
        if (operation === 'refs')
          return Response.json({
            operation,
            data: {
              v: 1,
              head: 'a'.repeat(40),
              target: 't',
              refsVersion: 'r',
              branches: [
                {
                  name: 'main',
                  oid: 'a'.repeat(40),
                  current: true,
                  occupied: false,
                },
              ],
              remotes: [],
            },
          });
        if (operation === 'preview')
          return Response.json({
            operation,
            data: {
              v: 1,
              head: 'a'.repeat(40),
              target: 't',
              previewId: 'p',
              files: [
                { path: 'a', version: 'v', staged: false, unstaged: true },
              ],
              stagedPatch: '',
            },
          });
        return Response.json(
          { error: { code: 'denied' } },
          { status: statusCode },
        );
      });
      await render(workspace, ['preview', 'stage', 'refs']);
      await click('Stage and commit');
      await vi.waitFor(() =>
        expect(
          portal.querySelector('button[aria-label="Stage a"]'),
        ).not.toBeNull(),
      );
      await act(async () =>
        portal
          .querySelector<HTMLButtonElement>('button[aria-label="Stage a"]')!
          .click(),
      );
      await vi.waitFor(() =>
        expect(button('Stage and commit')).toBeUndefined(),
      );
      expect(button('Branches and remotes')).toBeDefined();
      expect(
        portal
          .querySelector('section[aria-label="Commit changes"]')
          ?.closest('[hidden]'),
      ).not.toBeNull();
      await click('Branches and remotes');
      await vi.waitFor(() =>
        expect(
          portal.querySelector(
            'section[aria-label="Branches and remotes"]:not([hidden])',
          ),
        ).not.toBeNull(),
      );
      expect(
        portal
          .querySelector('section[aria-label="Branches and remotes"]')
          ?.closest('[hidden]'),
      ).toBeNull();
      expect(
        portal.querySelector('section[aria-label="Branches and remotes"]')
          ?.textContent,
      ).toContain('main');
    },
  );

  it('keeps draft and retry across a 403 revocation and restores them through Re-check permission', async () => {
    let denied = true;
    fetch.mockImplementation(async (_, init) => {
      const operation = JSON.parse(String(init?.body)).operation;
      if (operation === 'status') return response({ operation, data: status });
      if (operation === 'diff') return response({ operation, data: diff });
      if (operation === 'preview')
        return Response.json({
          operation,
          data: {
            v: 1,
            head: 'a'.repeat(40),
            target: 't',
            previewId: 'p',
            files: [{ path: 'a', version: 'v', staged: true, unstaged: true }],
            stagedPatch: '@@ -1 +1 @@',
          },
        });
      if (denied)
        return Response.json({ error: { code: 'forbidden' } }, { status: 403 });
      return Response.json({ operation, data: { v: 1, head: 'b'.repeat(40) } });
    });
    await render(workspace, ['preview', 'stage', 'commit']);
    await click('Stage and commit');
    await vi.waitFor(() =>
      expect(portal.querySelector('textarea')).not.toBeNull(),
    );
    const textarea = portal.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(textarea, 'draft kept');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () =>
      portal
        .querySelector<HTMLButtonElement>('button[aria-label="Stage a"]')!
        .click(),
    );
    await vi.waitFor(() => expect(button('Re-check permission')).toBeDefined());
    expect(button('Stage and commit')).toBeUndefined();
    expect(
      portal
        .querySelector('section[aria-label="Commit changes"]')
        ?.closest('[hidden]'),
    ).not.toBeNull();
    const recheckBtn = button('Re-check permission')!;
    denied = false;
    await act(async () => {
      recheckBtn.focus();
      recheckBtn.click();
      (portal.querySelector('[role="dialog"]') as HTMLElement).focus();
    });
    await vi.waitFor(() => expect(button('Stage and commit')).toBeDefined());
    await vi.waitFor(() =>
      expect(document.activeElement?.textContent).toBe('Stage and commit'),
    );
    await click('Stage and commit');
    await vi.waitFor(() => expect(button('Retry request')).toBeDefined());
    await click('Retry request');
    await vi.waitFor(() =>
      expect(portal.querySelector('textarea')?.value).toBe('draft kept'),
    );
  });

  it('keeps scope hidden during Re-check and when probe still returns 403 without touching focus or status', async () => {
    const focusListener = vi.fn();
    window.addEventListener('focus', focusListener, true);
    const held: Array<(r: Response) => void> = [];
    let hold = false;
    let initialPreview = true;
    fetch.mockImplementation(async (_, init) => {
      const operation = JSON.parse(String(init?.body)).operation;
      if (operation === 'status') return response({ operation, data: status });
      if (operation === 'diff') return response({ operation, data: diff });
      if (operation === 'preview') {
        if (initialPreview) {
          initialPreview = false;
          return Response.json({
            operation,
            data: {
              v: 1,
              head: 'a'.repeat(40),
              target: 't',
              previewId: 'p',
              files: [
                { path: 'a', version: 'v', staged: false, unstaged: true },
              ],
              stagedPatch: '',
            },
          });
        }
        if (hold) return new Promise<Response>((resolve) => held.push(resolve));
        return Response.json({
          operation,
          data: {
            v: 1,
            head: 'b'.repeat(40),
            target: 't',
            previewId: 'p2',
            stagedPatch: '',
            files: [],
          },
        });
      }
      return Response.json({ error: { code: 'forbidden' } }, { status: 403 });
    });
    try {
      await render(workspace, ['preview', 'stage']);
      await click('Stage and commit');
      await vi.waitFor(() =>
        expect(
          portal.querySelector('button[aria-label="Stage a"]'),
        ).not.toBeNull(),
      );
      await act(async () =>
        portal
          .querySelector<HTMLButtonElement>('button[aria-label="Stage a"]')!
          .click(),
      );
      await vi.waitFor(() =>
        expect(button('Re-check permission')).toBeDefined(),
      );
      const recheckButton = button('Re-check permission')!;
      const statusReadsBefore = fetch.mock.calls.filter(
        ([, init]) => JSON.parse(String(init?.body)).operation === 'status',
      ).length;
      hold = true;
      await act(async () => {
        recheckButton.focus();
        focusListener.mockClear();
        recheckButton.click();
      });
      expect(button('Stage and commit')).toBeUndefined();
      expect(recheckButton.disabled).toBe(true);
      (portal.querySelector('[role="dialog"]') as HTMLElement).focus();
      focusListener.mockClear();
      await act(async () =>
        held.shift()!(
          Response.json({ error: { code: 'forbidden' } }, { status: 403 }),
        ),
      );
      await vi.waitFor(() => expect(recheckButton.disabled).toBe(false));
      await vi.waitFor(() =>
        expect(document.activeElement).toBe(recheckButton),
      );
      expect(button('Stage and commit')).toBeUndefined();
      expect(onClose).not.toHaveBeenCalled();
      expect(
        portal
          .querySelector('section[aria-label="Commit changes"]')
          ?.closest('[hidden]'),
      ).not.toBeNull();
      expect(
        focusListener.mock.calls.map((args) => (args[0] as FocusEvent).target),
      ).toEqual([recheckButton]);
      const statusReadsAfter = fetch.mock.calls.filter(
        ([, init]) => JSON.parse(String(init?.body)).operation === 'status',
      ).length;
      expect(statusReadsAfter).toBe(statusReadsBefore);
      hold = false;
      await click('Re-check permission');
      await vi.waitFor(() => expect(button('Stage and commit')).toBeDefined());
    } finally {
      window.removeEventListener('focus', focusListener, true);
    }
  });

  it('renders unborn HEAD empty message exactly once', async () => {
    fetch.mockImplementation(async (_, init) => {
      const operation = JSON.parse(String(init?.body)).operation;
      if (operation === 'status')
        return response({
          operation,
          data: { ...status, branch: 'fresh', hasHead: false },
        });
      return response({ operation, data: diff });
    });
    await render(workspace, []);
    expect(portal.textContent?.split('No commits yet')).toHaveLength(2);
  });

  it('reloads refs on re-show so branch switch sends post-commit HEAD and refsVersion', async () => {
    const cleanStatus = {
      ...status,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
    };
    let serverHead = 'a'.repeat(40);
    let refsCalls = 0;
    let switchBody: Record<string, unknown> | undefined;
    fetch.mockImplementation(async (_, init) => {
      const body = JSON.parse(String(init?.body));
      const operation = body.operation;
      if (operation === 'status')
        return response({ operation, data: cleanStatus });
      if (operation === 'diff') return response({ operation, data: diff });
      if (operation === 'preview')
        return Response.json({
          operation,
          data: {
            v: 1,
            head: serverHead,
            target: 't',
            previewId: 'p-' + serverHead,
            files: [{ path: 'a', version: 'v', staged: false, unstaged: true }],
            stagedPatch: '',
          },
        });
      if (operation === 'refs') {
        refsCalls++;
        return Response.json({
          operation,
          data: {
            v: 1,
            head: serverHead,
            target: 't',
            refsVersion: 'r-' + serverHead,
            branches: [
              {
                name: 'main',
                oid: 'a'.repeat(40),
                current: true,
                occupied: false,
              },
              {
                name: 'topic',
                oid: 'c'.repeat(40),
                current: false,
                occupied: false,
              },
            ],
            remotes: [],
          },
        });
      }
      if (operation === 'stage') {
        serverHead = 'b'.repeat(40);
        return Response.json({
          operation,
          data: { v: 1, head: serverHead },
        });
      }
      if (operation === 'switchBranch') {
        switchBody = body;
        return Response.json({
          operation,
          data: { v: 1, head: serverHead },
        });
      }
      throw new Error(operation);
    });
    await render(workspace, ['preview', 'stage', 'refs', 'switchBranch']);
    await click('Branches and remotes');
    await vi.waitFor(() => expect(refsCalls).toBeGreaterThanOrEqual(1));
    await click('Stage and commit');
    await vi.waitFor(() =>
      expect(
        portal.querySelector('button[aria-label="Stage a"]'),
      ).not.toBeNull(),
    );
    const refsBefore = refsCalls;
    await act(async () =>
      portal
        .querySelector<HTMLButtonElement>('button[aria-label="Stage a"]')!
        .click(),
    );
    await vi.waitFor(() => expect(serverHead).toBe('b'.repeat(40)));
    await click('Branches and remotes');
    await vi.waitFor(() => expect(refsCalls).toBeGreaterThan(refsBefore));
    await vi.waitFor(() =>
      expect(
        portal.querySelector<HTMLButtonElement>(
          'button[aria-label="Switch to topic"]',
        )?.disabled,
      ).toBe(false),
    );
    await act(async () =>
      portal
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Switch to topic"]',
        )!
        .click(),
    );
    await click('Confirm');
    await vi.waitFor(() => expect(switchBody).toBeDefined());
    expect(switchBody).toMatchObject({
      operation: 'switchBranch',
      expectedHead: serverHead,
      refsVersion: 'r-' + serverHead,
    });
  });

  it.each([
    ['rejected', 'stage'],
    ['malformed', 'stage'],
    ['unborn', 'stage'],
    ['rejected', 'removeRemote'],
    ['unborn', 'removeRemote'],
  ])(
    'retains the original write across a late %s status only for its target (%s)',
    async (failure, operation) => {
      const late = Promise.withResolvers<Response>();
      const write = Promise.withResolvers<Response>();
      const index = operation === 'stage';
      const grants = [index ? 'preview' : 'refs', operation];
      fetch
        .mockResolvedValueOnce(response({ operation: 'status', data: status }))
        .mockResolvedValueOnce(response({ operation: 'diff', data: diff }))
        .mockResolvedValueOnce(
          Response.json({
            operation: grants[0],
            data: {
              v: 1,
              head: 'b'.repeat(40),
              target: 'bound',
              ...(index
                ? {
                    previewId: 'p',
                    files: [
                      {
                        path: 'a',
                        version: 'v',
                        staged: false,
                        unstaged: true,
                      },
                    ],
                    stagedPatch: '',
                  }
                : {
                    refsVersion: 'r',
                    branches: [
                      {
                        name: 'main',
                        current: true,
                        occupied: false,
                        oid: 'a'.repeat(40),
                      },
                    ],
                    remotes: [{ name: 'origin' }],
                  }),
            },
          }),
        )
        .mockReturnValueOnce(late.promise)
        .mockReturnValueOnce(write.promise)
        .mockRejectedValueOnce(new Error());
      await render(workspace, grants);
      if (index) {
        await click('Stage and commit');
        await act(async () =>
          portal
            .querySelector<HTMLButtonElement>('[aria-label="Stage a"]')!
            .click(),
        );
      } else {
        await click('Branches and remotes');
        await click('Remove remote');
        await click('Confirm');
      }
      if (failure === 'rejected')
        await act(async () => write.reject(new Error()));
      await act(async () => {
        if (failure === 'rejected') late.reject(new Error());
        else
          late.resolve(
            Response.json({
              operation: 'status',
              data:
                failure === 'unborn' ? { ...status, hasHead: false } : { v: 2 },
            }),
          );
      });
      expect(fetch.mock.calls[4][1]?.signal?.aborted).toBe(false);
      if (failure !== 'rejected')
        await act(async () => write.reject(new Error()));
      expect(button('Retry request')).toBeDefined();
      expect(button('History')).toBeDefined();
      if (failure === 'unborn') {
        fetch.mockRejectedValueOnce(new Error());
        await click('Refresh');
        expect(button('Retry request')).toBeDefined();
        fetch.mockRejectedValueOnce(new Error());
      }
      const retryIndex = fetch.mock.calls.length;
      await click('Retry request');
      const original = JSON.parse(String(fetch.mock.calls[4][1]?.body));
      expect(original).toMatchObject({
        ...workspace,
        operation,
        target: 'bound',
        requestId: expect.any(String),
      });
      expect(JSON.parse(String(fetch.mock.calls[retryIndex][1]?.body))).toEqual(
        original,
      );
      fetch
        .mockResolvedValueOnce(response({ operation: 'status', data: status }))
        .mockResolvedValueOnce(response({ operation: 'diff', data: diff }));
      await render({ ...workspace, cwdRelative: 'other' }, grants);
      expect(button('Retry request')).toBeUndefined();
      const after = fetch.mock.calls
        .slice(retryIndex)
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(after[0]).toEqual(original);
      expect(after.filter((body) => body.operation === operation)).toHaveLength(
        1,
      );
      expect(
        after.filter((body) => body.operation === 'status').at(-1),
      ).toMatchObject({ cwdRelative: 'other' });
    },
  );
  function requests() {
    return fetch.mock.calls.map(([url, init]) => {
      expect(url).toBe(
        'https://managed.test/api/agent/web-shell/v1/workspaces/git/read',
      );
      expect(init?.method).toBe('POST');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return JSON.parse(String(init?.body));
    });
  }
  it('reads detached status, totals, literal rename paths and truncated hunks without HTML or bidi injection', async () => {
    fetch
      .mockResolvedValueOnce(
        response({
          operation: 'status',
          data: { ...status, branch: '123abcd', detached: true },
        }),
      )
      .mockResolvedValueOnce(response({ operation: 'diff', data: diff }))
      .mockResolvedValueOnce(
        response({
          operation: 'diffFile',
          data: {
            v: 1,
            path,
            available: true,
            truncated: true,
            hunks: [
              {
                oldStart: 1,
                oldLines: 0,
                newStart: 1,
                newLines: 1,
                lines: ['+<img>\u202ehello'],
              },
            ],
          },
        }),
      );
    await render();
    for (const text of [
      'Detached HEAD: 123abcd',
      '1 staged',
      '2 modified',
      '3 untracked',
      '4 conflicted',
      '3 files · +5 −2',
      '1 more file(s) not shown',
      'old → <img>\\u202e.txt',
    ])
      expect(portal.textContent).toContain(text);
    expect(button('binary').disabled).toBe(true);
    await click('old');
    expect(button('old').getAttribute('aria-expanded')).toBe('true');
    expect(portal.textContent).toContain('<img>\\u202ehello');
    expect(portal.querySelector('img')).toBeNull();
    expect(portal.textContent).toContain('Diff truncated');
    expect(requests()).toEqual([
      { ...session, operation: 'status' },
      { ...session, operation: 'diff' },
      { ...session, operation: 'diffFile', path },
    ]);
  });
  it('distinguishes whitespace in both rename paths and requests the literal new name', async () => {
    const names = ['a b', 'a  b', 'a\tb', 'a\nb', '   '];
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(
        response({
          operation: 'diff',
          data: {
            ...diff,
            filesCount: names.length,
            hiddenCount: 0,
            files: names.map((path) => ({ ...file, oldPath: ' old ', path })),
          },
        }),
      )
      .mockResolvedValueOnce(
        response({
          operation: 'diffFile',
          data: { v: 1, path: 'a\nb', available: false, hunks: [] },
        }),
      );
    await render();
    expect(
      [...portal.querySelectorAll('bdi')].map((el) => el.textContent),
    ).toEqual(
      ['a b', 'a\\x20\\x20b', 'a\\tb', 'a\\nb', '\\x20\\x20\\x20'].map(
        (label) => '\\x20old\\x20 → ' + label,
      ),
    );
    await click('a\\nb');
    expect(requests().at(-1)).toEqual({
      ...session,
      operation: 'diffFile',
      path: 'a\nb',
    });
  });
  it('paginates HEAD by actual page size, preserving earlier entries', async () => {
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(
        response({
          operation: 'diff',
          data: {
            ...diff,
            files: [],
            hiddenCount: 0,
            filesCount: 0,
            linesAdded: 0,
            linesRemoved: 0,
          },
        }),
      )
      .mockResolvedValueOnce(
        response({
          operation: 'log',
          data: { v: 1, available: true, entries: [entry], hasMore: true },
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 'workspace_files_busy' } },
          { status: 503 },
        ),
      )
      .mockResolvedValueOnce(
        response({
          operation: 'log',
          data: {
            v: 1,
            available: true,
            entries: [{ ...entry, sha: 'efgh', subject: 'second' }],
            hasMore: false,
          },
        }),
      );
    await render(workspace);
    expect(portal.textContent).toContain('No changes in the working tree');
    await click('History');
    button('Load more').focus();
    await click('Load more');
    expect(document.activeElement).toBe(button('Try again'));
    expect(portal.textContent).toContain('first');
    expect(portal.querySelector('[role=alert]')?.textContent).toContain(
      'Failed to load history',
    );
    await click('Try again');
    expect(document.activeElement).toBe(portal.querySelectorAll('ol li')[1]);
    expect(portal.querySelector('[role=alert]')).toBeNull();
    expect(portal.textContent).toContain('first');
    expect(portal.textContent).toContain('second');
    expect(portal.querySelector('img')).toBeNull();
    expect(button('Load more')).toBeUndefined();
    expect(requests()).toEqual([
      { ...workspace, operation: 'status' },
      { ...workspace, operation: 'diff' },
      { ...workspace, operation: 'log', skip: 0, limit: 50 },
      { ...workspace, operation: 'log', skip: 1, limit: 50 },
      { ...workspace, operation: 'log', skip: 1, limit: 50 },
    ]);
  });
  it('guards a pending page without stealing focus back when it arrives', async () => {
    const pending = Promise.withResolvers<Response>();
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(response({ operation: 'diff', data: diff }))
      .mockResolvedValueOnce(
        response({
          operation: 'log',
          data: { v: 1, available: true, entries: [entry], hasMore: true },
        }),
      )
      .mockReturnValueOnce(pending.promise);
    await render();
    await click('History');
    const more = button('Load more');
    more.focus();
    await act(async () => more.click());
    expect(more.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(more);
    await act(async () => more.click());
    expect(fetch).toHaveBeenCalledTimes(4);
    button('History').focus();
    await act(async () =>
      pending.resolve(
        response({
          operation: 'log',
          data: {
            v: 1,
            available: true,
            entries: [{ ...entry, sha: 'def', subject: 'second' }],
            hasMore: false,
          },
        }),
      ),
    );
    expect(portal.textContent).toContain('second');
    expect(document.activeElement).toBe(button('History'));
  });
  it('aborts stale file reads and shows only the unborn branch after a target change', async () => {
    const pending = Promise.withResolvers<Response>();
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(response({ operation: 'diff', data: diff }))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(
        response({
          operation: 'status',
          data: { ...status, branch: 'fresh', hasHead: false },
        }),
      );
    await render();
    await click('old');
    const signal = fetch.mock.calls[2][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await render(workspace);
    expect(signal?.aborted).toBe(true);
    await act(async () =>
      pending.resolve(
        response({
          operation: 'diffFile',
          data: { v: 1, path, available: false, hunks: [] },
        }),
      ),
    );
    expect(portal.textContent).toContain('fresh');
    expect(portal.textContent).toContain('No commits yet');
    expect(portal.textContent).not.toContain('old');
    expect(requests().slice(3)).toEqual([
      { ...workspace, operation: 'status' },
    ]);
  });
  it('discards a late status for the same workspace at a different relative cwd', async () => {
    const pending = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(
      response({
        operation: 'status',
        data: { ...status, branch: 'nested', hasHead: false },
      }),
    );
    await render(workspace);
    await render({ ...workspace, cwdRelative: 'sub' });
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () =>
      pending.resolve(response({ operation: 'status', data: status })),
    );
    expect(portal.textContent).toContain('nested');
    expect(portal.textContent).not.toContain('main');
    expect(requests()).toEqual([
      { ...workspace, operation: 'status' },
      { ...workspace, cwdRelative: 'sub', operation: 'status' },
    ]);
  });
  it('distinguishes unavailable and mismatched file responses and preserves the raw request', async () => {
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(
        response({
          operation: 'diff',
          data: {
            ...diff,
            files: [{ ...file, isUntracked: true, truncated: true }],
            hiddenCount: 2,
          },
        }),
      )
      .mockResolvedValueOnce(
        response({
          operation: 'diffFile',
          data: { v: 1, path, available: false, hunks: [] },
        }),
      )
      .mockResolvedValueOnce(
        response({
          operation: 'diffFile',
          data: { v: 1, path: 'other', available: false, hunks: [] },
        }),
      );
    await render();
    expect(portal.textContent).toContain('Untracked');
    expect(portal.textContent).toContain('Diff truncated');
    await click('old');
    expect(portal.textContent).toContain('No changes to display');
    await click('old');
    await click('old');
    expect(portal.querySelector('[role=alert]')?.textContent).toContain(
      'Failed to load this diff',
    );
    expect(requests().slice(2)).toEqual(
      Array(2).fill({ ...session, operation: 'diffFile', path }),
    );
  });
  it.each(['restore', 'removed', 'claimed'])(
    'handles focus on Escape and host unmount: %s',
    async (mode) => {
      function Host() {
        const [state, setState] = useState('initial');
        return (
          <>
            {(mode !== 'removed' || state !== 'closed') && (
              <button onClick={() => setState('open')}>Open Git</button>
            )}
            <button id="next">Next</button>
            {state === 'open' && (
              <ManagedWorkspaceGitDialog
                client={client}
                locator={session}
                onClose={() => setState('closed')}
              />
            )}
          </>
        );
      }
      fetch.mockResolvedValueOnce(
        response({ operation: 'status', data: { ...status, hasHead: false } }),
      );
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <Host />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        ),
      );
      const opener = container.querySelector('button')!;
      opener.focus();
      await act(async () => opener.click());
      expect(portal.contains(document.activeElement)).toBe(true);
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(portal.querySelector('[role=dialog]')).toBeNull();
      const next = container.querySelector<HTMLButtonElement>('#next')!;
      if (mode === 'removed') expect(opener.isConnected).toBe(false);
      if (mode === 'claimed') next.focus();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(document.activeElement).toBe(
        mode === 'restore' ? opener : mode === 'claimed' ? next : document.body,
      );
    },
  );
  it('does not refetch or duplicate loaded log pages when the client object identity changes', async () => {
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(response({ operation: 'diff', data: diff }))
      .mockResolvedValueOnce(
        response({
          operation: 'log',
          data: { v: 1, available: true, entries: [entry], hasMore: true },
        }),
      )
      .mockResolvedValueOnce(
        response({
          operation: 'log',
          data: {
            v: 1,
            available: true,
            entries: [{ ...entry, sha: 'efgh', subject: 'second' }],
            hasMore: false,
          },
        }),
      );
    function Host() {
      const [tick, setTick] = useState(0);
      return (
        <>
          <button onClick={() => setTick(tick + 1)}>Host render {tick}</button>
          <ManagedWorkspaceGitDialog
            client={{
              readWorkspaceGit: (...args) => client.readWorkspaceGit(...args),
            }}
            locator={session}
            onClose={onClose}
          />
        </>
      );
    }
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <Host />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    await click('History');
    await click('Load more');
    expect(portal.querySelectorAll('ol li')).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(4);
    await act(async () => container.querySelector('button')!.click());
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(portal.querySelectorAll('ol li')).toHaveLength(2);
  });
  it('rejects malformed collection payloads at the client boundary instead of crashing render', async () => {
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(response({ operation: 'diff', data: diff }))
      .mockResolvedValueOnce(
        response({
          operation: 'log',
          data: { v: 1, available: true, entries: null, hasMore: false },
        }),
      );
    await render();
    await click('History');
    expect(portal.querySelector('[role=alert]')?.textContent).toContain(
      'Failed to load history',
    );
    expect(portal.querySelector('dialog, [role=dialog]')).not.toBeNull();
  });
  it('keeps the dialog open on IME-composing Escape and closes on the next normal Escape', async () => {
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(response({ operation: 'diff', data: diff }));
    await render();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: true,
          bubbles: true,
        }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(portal.querySelector('[role=dialog]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(portal.querySelector('[role=dialog]')).toBeNull();
  });
  it('moves focus to the recovered status in a shadow portal', async () => {
    const shadow = container.attachShadow({ mode: 'open' });
    shadow.append(portal);
    fetch
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        response({ operation: 'status', data: { ...status, hasHead: false } }),
      );
    await render();
    const retry = button('Try again');
    retry.focus();
    expect(shadow.activeElement).toBe(retry);
    await click('Try again');
    const result = portal.querySelector('[role=dialog] [tabindex="-1"]');
    expect(result?.textContent).toContain('main');
    expect(shadow.activeElement).toBe(result);
  });

  it('retries a failed first-page diff in place without losing keyboard focus', async () => {
    const pendingRetry = Promise.withResolvers<Response>();
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 'workspace_files_busy' } },
          { status: 503 },
        ),
      )
      .mockReturnValueOnce(pendingRetry.promise);
    await render();
    expect(portal.querySelector('[role=alert]')?.textContent).toContain(
      'Failed to load changes',
    );
    const retryEl = button('Try again');
    retryEl.focus();
    await click('Try again');
    expect(document.activeElement).toBe(retryEl);
    expect(retryEl.getAttribute('aria-disabled')).toBe('true');
    await click(retryEl.textContent!);
    expect(requests().map((r) => r.operation)).toEqual([
      'status',
      'diff',
      'diff',
    ]);
    await act(async () => {
      pendingRetry.resolve(response({ operation: 'diff', data: diff }));
      await pendingRetry.promise;
    });
    expect(portal.textContent).toContain('3 files · +5 −2');
    const firstRowButton = portal.querySelector('ul li button');
    expect(firstRowButton).not.toBeNull();
    expect(document.activeElement).toBe(firstRowButton);
  });
  it.each([
    [
      'binary-first',
      {
        ...diff,
        filesCount: 2,
        hiddenCount: 0,
        files: [
          { ...file, path: 'img.png', oldPath: undefined, isBinary: true },
          { ...file, path: 'src/app.ts', oldPath: undefined, isBinary: false },
        ],
      },
      () => portal.querySelectorAll('ul li button')[1],
    ],
    [
      'all-binary',
      {
        ...diff,
        filesCount: 2,
        hiddenCount: 0,
        files: [
          { ...file, path: 'a.png', oldPath: undefined, isBinary: true },
          { ...file, path: 'b.png', oldPath: undefined, isBinary: true },
        ],
      },
      () => portal.querySelector('ul li'),
    ],
    [
      'empty-diff',
      { ...diff, filesCount: 0, hiddenCount: 0, files: [] },
      () => portal.querySelector('p[tabindex="-1"]'),
    ],
  ])(
    'moves focus to a focusable result target after retry when %s',
    async (_label, retryData, expectedTarget) => {
      fetch
        .mockResolvedValueOnce(response({ operation: 'status', data: status }))
        .mockResolvedValueOnce(
          Response.json(
            { error: { code: 'workspace_files_busy' } },
            { status: 503 },
          ),
        )
        .mockResolvedValueOnce(
          response({ operation: 'diff', data: retryData }),
        );
      await render();
      button('Try again').focus();
      await click('Try again');
      const target = expectedTarget();
      expect(target).not.toBeNull();
      expect(document.activeElement).toBe(target);
    },
  );
  it.each([
    { available: false, entries: [], hasMore: false },
    { available: true, entries: [{}], hasMore: false },
    { available: true, entries: [], hasMore: true },
  ])(
    'keeps history and offers retry for an invalid or unavailable page %#',
    async (page) => {
      fetch
        .mockResolvedValueOnce(response({ operation: 'status', data: status }))
        .mockResolvedValueOnce(response({ operation: 'diff', data: diff }))
        .mockResolvedValueOnce(
          response({
            operation: 'log',
            data: { v: 1, available: true, entries: [entry], hasMore: true },
          }),
        )
        .mockResolvedValueOnce(
          response({
            operation: 'log',
            data: { v: 1, ...page },
          }),
        );
      await render();
      await click('History');
      await click('Load more');
      expect(portal.textContent).toContain(entry.subject);
      expect(portal.querySelector('[role=alert]')?.textContent).toContain(
        'Failed to load history',
      );
      expect(button('Try again')).toBeDefined();
    },
  );
  it.each([{}, null, { ...file, oldPath: 42 }])(
    'rejects a malformed file row %#',
    async (row) => {
      fetch.mockResolvedValueOnce(
        response({ operation: 'diff', data: { ...diff, files: [row] } }),
      );
      await expect(
        client.readWorkspaceGit({ ...session, operation: 'diff' }),
      ).rejects.toThrow('Invalid workspace Git response');
    },
  );
  it('rejects malformed hunk rows before rendering line numbers', async () => {
    fetch.mockResolvedValueOnce(
      response({
        operation: 'diffFile',
        data: {
          v: 1,
          path,
          available: true,
          hunks: [{ oldStart: 1, newStart: {}, lines: ['+added'] }],
        },
      }),
    );
    await expect(
      client.readWorkspaceGit({ ...session, operation: 'diffFile', path }),
    ).rejects.toThrow('Invalid workspace Git response');
  });
  it('renders injective labels for backslash escapes and all Unicode space separators and keeps raw paths', async () => {
    const literalEscape = 'src/a\\x20\\x20b.ts';
    const names = [
      'src/a  b.ts',
      literalEscape,
      'src/a\u00a0b.ts',
      'src/a\u1680b.ts',
      'src/a\u2003b.ts',
      'src/a\u2007b.ts',
      'src/a\u2009b.ts',
      'src/a\u2028b.ts',
      'src/a\u202fb.ts',
      'src/a\u3000b.ts',
      'src/a\ufeffb.ts',
      'src/a\\u3000b.ts',
      'src/a b.ts',
    ];
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(
        response({
          operation: 'diff',
          data: {
            ...diff,
            filesCount: names.length,
            hiddenCount: 0,
            files: names.map((p) => ({ ...file, oldPath: undefined, path: p })),
          },
        }),
      )
      .mockResolvedValueOnce(
        response({
          operation: 'diffFile',
          data: { v: 1, path: literalEscape, available: false, hunks: [] },
        }),
      );
    await render();
    const labels = [...portal.querySelectorAll('bdi')].map(
      (el) => el.textContent,
    );
    expect(labels).toEqual([
      'src/a\\x20\\x20b.ts',
      'src/a\\\\x20\\\\x20b.ts',
      'src/a\\u00a0b.ts',
      'src/a\\u1680b.ts',
      'src/a\\u2003b.ts',
      'src/a\\u2007b.ts',
      'src/a\\u2009b.ts',
      'src/a\\u2028b.ts',
      'src/a\\u202fb.ts',
      'src/a\\u3000b.ts',
      'src/a\\ufeffb.ts',
      'src/a\\\\u3000b.ts',
      'src/a b.ts',
    ]);
    expect(new Set(labels).size).toBe(names.length);
    const secondRow = portal.querySelectorAll('ul li button')[1];
    await act(async () => (secondRow as HTMLButtonElement).click());
    expect(requests().at(-1)).toEqual({
      ...session,
      operation: 'diffFile',
      path: literalEscape,
    });
  });
  it.each([
    { ...status, staged: -1 },
    { ...status, branch: '' },
    { ...status, detached: 'false' },
  ])('validates status scalars at the client seam %#', async (payload) => {
    fetch.mockResolvedValueOnce(
      response({ operation: 'status', data: payload }),
    );
    await expect(
      client.readWorkspaceGit({ ...session, operation: 'status' }),
    ).rejects.toThrow('Invalid workspace Git response');
  });
  it.each([
    { ...diff, filesCount: '3' },
    { ...diff, hiddenCount: null },
    { ...diff, files: [{ ...file, added: { toString: 0, valueOf: 0 } }] },
    { ...diff, files: [{ ...file, isBinary: 'false' }] },
  ])(
    'rejects non-numeric or malformed diff fields before render %#',
    async (payload) => {
      fetch.mockResolvedValueOnce(
        response({ operation: 'diff', data: payload }),
      );
      await expect(
        client.readWorkspaceGit({ ...session, operation: 'diff' }),
      ).rejects.toThrow('Invalid workspace Git response');
    },
  );
  it('fails closed inline rather than throwing on an object-valued diff stat', async () => {
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(
        response({
          operation: 'diff',
          data: {
            ...diff,
            files: [{ ...file, added: { toString: 0, valueOf: 0 } }],
          },
        }),
      );
    await render();
    expect(portal.querySelector('[role=alert]')?.textContent).toContain(
      'Failed to load changes',
    );
    expect(portal.querySelector('[role=dialog]')).not.toBeNull();
  });
  it('offers Load more at 10000 entries and the truncation note above it', async () => {
    const base = Array.from({ length: 10000 }, (_, i) => ({
      ...entry,
      sha: `sha-${i}`,
      subject: `subject ${i}`,
    }));
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(response({ operation: 'diff', data: diff }))
      .mockResolvedValueOnce(
        response({
          operation: 'log',
          data: { v: 1, available: true, entries: base, hasMore: true },
        }),
      )
      .mockResolvedValueOnce(
        response({
          operation: 'log',
          data: {
            v: 1,
            available: true,
            entries: [{ ...entry, sha: 'sha-extra' }],
            hasMore: true,
          },
        }),
      );
    await render();
    await click('History');
    expect(portal.querySelectorAll('ol li')).toHaveLength(10000);
    expect(button('Load more')).toBeDefined();
    await click('Load more');
    expect(portal.querySelectorAll('ol li')).toHaveLength(10001);
    expect(button('Load more')).toBeUndefined();
    expect(portal.querySelector('[role=note]')?.textContent).toBe(
      '[Details truncated]',
    );
  }, 15000);
  it('does not reformat earlier history rows when appending a page', async () => {
    const pageOne = Array.from({ length: 50 }, (_, i) => ({
      ...entry,
      sha: `a${i}`,
      subject: `row ${i}`,
    }));
    fetch
      .mockResolvedValueOnce(response({ operation: 'status', data: status }))
      .mockResolvedValueOnce(response({ operation: 'diff', data: diff }))
      .mockResolvedValueOnce(
        response({
          operation: 'log',
          data: { v: 1, available: true, entries: pageOne, hasMore: true },
        }),
      )
      .mockResolvedValueOnce(
        response({
          operation: 'log',
          data: {
            v: 1,
            available: true,
            entries: [{ ...entry, sha: 'b50', subject: 'row 50' }],
            hasMore: false,
          },
        }),
      );
    const spy = vi.spyOn(Date.prototype, 'toLocaleString');
    const rowFormats = () =>
      spy.mock.instances.filter(
        (value) => value instanceof Date && value.getTime() === 1000,
      ).length;
    try {
      await render();
      await click('History');
      const initialFormats = rowFormats();
      await click('Load more');
      expect(portal.querySelectorAll('ol li')).toHaveLength(51);
      expect(rowFormats() - initialFormats).toBeLessThan(10);
    } finally {
      spy.mockRestore();
    }
  });
  it('rejects wrong versions, wrong file paths and missing diff arrays at the client method', async () => {
    fetch
      .mockResolvedValueOnce(
        Response.json({ operation: 'status', data: { ...status, v: 1 } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operation: 'diffFile',
          data: { v: 1, path: 'other', available: true, hunks: [] },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operation: 'diff',
          data: { v: 1, available: true, filesCount: 3 },
        }),
      );
    await expect(
      client.readWorkspaceGit({ ...session, operation: 'status' }),
    ).rejects.toThrow('Invalid workspace Git response');
    await expect(
      client.readWorkspaceGit({
        ...session,
        operation: 'diffFile',
        path: 'a.ts',
      }),
    ).rejects.toThrow('Invalid workspace Git response');
    await expect(
      client.readWorkspaceGit({ ...session, operation: 'diff' }),
    ).rejects.toThrow('Invalid workspace Git response');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it('closes by Escape and ignores a late status even before host unmount', async () => {
    const pending = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(pending.promise);
    await render();
    expect(portal.querySelector('[role=status]')).not.toBeNull();
    expect(portal.contains(document.activeElement)).toBe(true);
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () =>
      pending.resolve(response({ operation: 'status', data: status })),
    );
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('shows a dedicated non-repository state on 409 without reading diff or leaking diagnostics', async () => {
    fetch.mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: 'workspace_git_not_repository',
            message: '/private/secret is not a git repository',
          },
        },
        { status: 409 },
      ),
    );
    await render();
    expect(portal.textContent).toContain(
      'This workspace is not a git repository.',
    );
    expect(portal.textContent).not.toContain('Git is not available');
    expect(portal.textContent).not.toContain('secret');
    expect(portal.querySelector('[role=alert]')).toBeNull();
    expect(requests()).toEqual([{ ...session, operation: 'status' }]);
  });
  it.each([
    Response.json({ error: { code: 'forbidden' } }, { status: 403 }),
    Response.json({ error: { code: 'session_not_found' } }, { status: 404 }),
    Response.json(
      { error: { code: 'workspace_git_unsupported' } },
      { status: 409 },
    ),
    Response.json(
      {
        error: {
          code: 'workspace_file_scope_changed',
          message: '/private/secret',
        },
      },
      { status: 409 },
    ),
    Response.json({ operation: 'status', data: { v: 2, branch: 'main' } }),
    response({ operation: 'diff', data: diff }),
  ])(
    'fails closed without disclosing diagnostics or retrying a session as workspace %#',
    async (invalid) => {
      fetch.mockResolvedValueOnce(invalid);
      await render();
      expect(portal.querySelector('[role=alert]')?.textContent).toContain(
        'Git is not available',
      );
      expect(portal.textContent).not.toContain('secret');
      expect(requests()).toEqual([{ ...session, operation: 'status' }]);
    },
  );
});
