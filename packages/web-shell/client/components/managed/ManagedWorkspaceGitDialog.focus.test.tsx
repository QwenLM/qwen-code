// @vitest-environment jsdom

import {
  act,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import { WebShellPortalRootContext } from '../../portalRoot';
import { getShadowAwareActiveElement } from '../../utils/dom';
import { ManagedWorkspaceGitDialog } from './ManagedWorkspaceGitDialog';
import type { ManagedSessionWorktree } from './managed-agent-provider';
import type { WorkspaceGitReadClient } from './managed-workspace-git';

const status = {
  operation: 'status' as const,
  data: {
    v: 2 as const,
    branch: 'main',
    detached: false,
    hasHead: true,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
  },
};

const inspectTree: ManagedSessionWorktree = {
  sessionId: 's1',
  workspaceId: 'ws',
  cwdRelative: '.',
  id: 'tree',
  revision: 1,
  branch: 'main',
  baseCommit: 'a'.repeat(40),
  state: 'ready',
  operationId: 'op',
  gitInspect: true,
};

describe('ManagedWorkspaceGitDialog focus and cross-realm errors', () => {
  let root: Root;
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  beforeEach(() => {
    portal = document.body.appendChild(document.createElement('div'));
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
  });

  const render = async (node: ReactElement) =>
    act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            {node}
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

  it('restores the workspace trigger without reopening its hover details', async () => {
    const trigger = portal.appendChild(document.createElement('button'));
    const focus = vi.fn(() => trigger.dataset.webShellSuppressTooltipFocus);
    trigger.addEventListener('focus', focus);
    await render(
      <ManagedWorkspaceGitDialog
        client={{ readWorkspaceGit: vi.fn().mockResolvedValue(status) }}
        locator={{ workspaceId: 'ws', cwdRelative: '.' }}
        modalRestoreFocusRef={{ current: trigger }}
        onClose={() => {}}
      />,
    );
    await render(<></>);
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(focus).toHaveReturnedWith('1');
    expect(trigger.dataset.webShellSuppressTooltipFocus).toBeUndefined();
  });

  it('shows the non-repository notice for a plain status-409 error without a class instance', async () => {
    const client: Pick<
      WorkspaceGitReadClient,
      'readWorkspaceGit' | 'inspectWorkspaceGit'
    > = {
      readWorkspaceGit: vi.fn().mockRejectedValue(
        Object.assign(new Error('not a repo'), {
          status: 409,
          code: 'workspace_git_not_repository',
        }),
      ),
    };
    await render(
      <ManagedWorkspaceGitDialog
        client={client}
        locator={{ sessionId: 's1' }}
        onClose={() => {}}
      />,
    );
    await vi.waitFor(() =>
      expect(portal.textContent).toContain(
        'This workspace is not a git repository.',
      ),
    );
  });

  it('does not override focus that a sibling layout effect already placed on a surviving button', async () => {
    let setDowngrade: ((next: boolean) => void) | undefined;
    const pending = createDeferred<never>();
    const fullClient: Pick<
      WorkspaceGitReadClient,
      'readWorkspaceGit' | 'inspectWorkspaceGit'
    > = {
      readWorkspaceGit: vi.fn().mockResolvedValue(status),
      inspectWorkspaceGit: vi.fn().mockReturnValue(pending.promise),
    };
    function Sibling({ active }: { active: boolean }) {
      useLayoutEffect(() => {
        if (!active) return;
        [...portal.querySelectorAll<HTMLButtonElement>('button')]
          .find((b) => b.textContent === 'History')
          ?.focus();
      }, [active]);
      return null;
    }
    function View() {
      const [active, setActive] = useState(false);
      setDowngrade = setActive;
      return (
        <>
          <ManagedWorkspaceGitDialog
            client={
              active
                ? { readWorkspaceGit: fullClient.readWorkspaceGit }
                : fullClient
            }
            inspectTree={inspectTree}
            locator={{ sessionId: 's1' }}
            onClose={() => {}}
          />
          <Sibling active={active} />
        </>
      );
    }
    await render(<View />);
    await vi.waitFor(() =>
      expect(portal.textContent).toContain('Session changes'),
    );
    await act(async () => {
      [...portal.querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.textContent === 'Session changes')!
        .click();
    });
    const refresh = [
      ...portal.querySelectorAll<HTMLButtonElement>('button'),
    ].find((b) => b.textContent === 'Refresh')!;
    await act(async () => refresh.focus());
    expect(getShadowAwareActiveElement(refresh)).toBe(refresh);
    await act(async () => {
      setDowngrade?.(true);
      await new Promise((done) => setTimeout(done, 20));
    });
    const dialog = portal.querySelector('[role=dialog]');
    const history = [
      ...portal.querySelectorAll<HTMLButtonElement>('button'),
    ].find((b) => b.textContent === 'History');
    expect(getShadowAwareActiveElement(dialog)).toBe(history);
  });

  it('does not steal focus from another dialog when inspect downgrade microtask runs', async () => {
    let setOtherOpen: ((open: boolean) => void) | undefined;
    const pending = Promise.withResolvers<never>();
    const fullClient: Pick<
      WorkspaceGitReadClient,
      'readWorkspaceGit' | 'inspectWorkspaceGit'
    > = {
      readWorkspaceGit: vi.fn().mockResolvedValue(status),
      inspectWorkspaceGit: vi.fn().mockReturnValue(pending.promise),
    };
    function View() {
      const [otherOpen, setOpen] = useState(false);
      setOtherOpen = setOpen;
      return (
        <>
          <ManagedWorkspaceGitDialog
            client={
              otherOpen
                ? { readWorkspaceGit: fullClient.readWorkspaceGit }
                : fullClient
            }
            inspectTree={inspectTree}
            locator={{ sessionId: 's1' }}
            onClose={() => {}}
          />
          {otherOpen && <OtherModal />}
        </>
      );
    }
    function OtherModal() {
      const ref = useRef<HTMLButtonElement>(null);
      useEffect(() => {
        ref.current?.focus();
      }, []);
      return (
        <div role="dialog" aria-label="Other dialog">
          <button ref={ref} data-slot="dialog-close" type="button">
            Other close
          </button>
        </div>
      );
    }
    await render(<View />);
    await vi.waitFor(() =>
      expect(portal.textContent).toContain('Session changes'),
    );
    await act(async () => {
      [...portal.querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.textContent === 'Session changes')!
        .click();
    });
    const refresh = [
      ...portal.querySelectorAll<HTMLButtonElement>('button'),
    ].find((b) => b.textContent === 'Refresh')!;
    await act(async () => refresh.focus());
    await act(async () => {
      setOtherOpen?.(true);
      await new Promise((done) => setTimeout(done, 20));
    });
    expect(document.activeElement?.textContent).toBe('Other close');
  });

  it('moves focus to Changes when inspect downgrade leaves focus unclaimed on body', async () => {
    const nativeFocus = HTMLElement.prototype.focus;
    let onlyChangesFocus = false;
    const focusSpy = vi
      .spyOn(HTMLElement.prototype, 'focus')
      .mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
        if (onlyChangesFocus && this.textContent !== 'Changes') return;
        nativeFocus.call(this, options);
      });
    let setDowngrade: ((next: boolean) => void) | undefined;
    const pending = Promise.withResolvers<never>();
    const fullClient: Pick<
      WorkspaceGitReadClient,
      'readWorkspaceGit' | 'inspectWorkspaceGit'
    > = {
      readWorkspaceGit: vi.fn().mockResolvedValue(status),
      inspectWorkspaceGit: vi.fn().mockReturnValue(pending.promise),
    };
    function Sibling({ active }: { active: boolean }) {
      useLayoutEffect(() => {
        if (!active) return;
        const current = document.activeElement;
        if (current instanceof HTMLElement) current.blur();
      }, [active]);
      return null;
    }
    function View() {
      const [active, setActive] = useState(false);
      setDowngrade = setActive;
      return (
        <>
          <ManagedWorkspaceGitDialog
            client={
              active
                ? { readWorkspaceGit: fullClient.readWorkspaceGit }
                : fullClient
            }
            inspectTree={inspectTree}
            locator={{ sessionId: 's1' }}
            onClose={() => {}}
          />
          <Sibling active={active} />
        </>
      );
    }
    await render(<View />);
    await vi.waitFor(() =>
      expect(portal.textContent).toContain('Session changes'),
    );
    await act(async () => {
      [...portal.querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.textContent === 'Session changes')!
        .click();
    });
    const refresh = [
      ...portal.querySelectorAll<HTMLButtonElement>('button'),
    ].find((b) => b.textContent === 'Refresh')!;
    await act(async () => refresh.focus());
    expect(getShadowAwareActiveElement(portal)).toBe(refresh);
    try {
      onlyChangesFocus = true;
      await act(async () => {
        setDowngrade?.(true);
        await new Promise((done) => setTimeout(done, 20));
      });
      const changes = [
        ...portal.querySelectorAll<HTMLButtonElement>('button'),
      ].find((b) => b.textContent === 'Changes');
      expect(getShadowAwareActiveElement(portal)).toBe(changes);
    } finally {
      focusSpy.mockRestore();
    }
  });
});
