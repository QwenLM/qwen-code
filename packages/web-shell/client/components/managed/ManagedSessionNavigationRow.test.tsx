// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import styles from '../sidebar/WebShellSidebar.module.css';
import { PrConsoleOpenerContext } from '../SessionPrBadge';
import { PrLinkOpenerContext } from '../pr-panel/pr-link';
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';
import { ManagedSheetContext } from './ManagedStandaloneSidebar';

const externalLinkState = vi.hoisted(() => ({
  calls: [] as Array<string | undefined>,
}));
vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener:
    () =>
    (
      event: { preventDefault: () => void } | undefined,
      url: string | undefined,
      options?: { onOpened?: () => void },
    ) => {
      externalLinkState.calls.push(url);
      event?.preventDefault();
      options?.onOpened?.();
      return true;
    },
}));

describe('Managed session navigation row', () => {
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;
  let props: ComponentProps<typeof ManagedSessionNavigationRow>;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
    props = {
      session: {
        sessionId: 'session-one',
        title: 'Task one',
        workspace: { workspaceId: 'workspace-one', cwdRelative: 'src' },
        phase: 'completed',
        createdAt: Date.parse('2026-10-16T08:00:00Z'),
        admittedAt: Date.parse('2026-10-16T08:00:00Z'),
        updatedAt: Date.parse('2026-10-16T08:30:00Z'),
        runtimeReady: true,
        runtimeState: 'ready',
        capabilities: { canSend: true, canCancel: false },
      },
      active: true,
      workspaceLabel: 'Project',
      onSelect: vi.fn(),
    };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
    Reflect.deleteProperty(navigator, 'clipboard');
    vi.useRealTimers();
  });

  async function render() {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionNavigationRow {...props} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
  }

  function row() {
    return container.querySelector<HTMLElement>('[role="button"]')!;
  }

  it('shows both reasons only on inactive rows and drops stale reasons on reuse', async () => {
    const session = props.session;
    props.session = {
      ...session,
      pendingApproval: true,
      pendingQuestion: true,
    };
    await render();
    expect(row().textContent).toBe('Task one');
    expect(row().classList.contains(styles.sessionRowTwoLine)).toBe(false);
    props.active = false;
    await render();
    expect(row().textContent).toContain(
      'Waiting for approval · User input needed',
    );
    expect(row().classList.contains(styles.sessionRowTwoLine)).toBe(true);
    props.session = { ...props.session, pendingApproval: false };
    await render();
    expect(row().textContent).not.toContain('Waiting for approval');
    expect(row().textContent).toContain('User input needed');
    expect(row().classList.contains(styles.sessionRowTwoLine)).toBe(true);
    props.session = session;
    await render();
    expect(row().textContent).toBe('Task one');
    expect(row().classList.contains(styles.sessionRowTwoLine)).toBe(false);
  });

  it('shares the read-only PR preview with the Managed badge', async () => {
    const url = 'https://github.com/o/r/pull/23';
    const openPrLink = vi.fn(() => true);
    props.session.prs = [{ number: 23, url, state: 'open' }];
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <PrLinkOpenerContext.Provider value={openPrLink}>
              <ManagedSessionNavigationRow {...props} />
            </PrLinkOpenerContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    await act(async () => {
      row()
        .querySelector('[data-web-shell-pr-badge]')!
        .dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(350);
    });
    expect(
      portal
        .querySelector('[data-web-shell-session-pr-group="23"] a')
        ?.getAttribute('href'),
    ).toBe(url);
    expect(
      portal.querySelector('[data-web-shell-pr-badge-tooltip]'),
    ).toBeNull();
    expect(
      portal.querySelector('[data-web-shell-session-pr-refresh]'),
    ).toBeNull();
    expect(
      portal.querySelector('[data-web-shell-session-pr-open-panel]'),
    ).toBeNull();
  });

  it('opens the read-only PR preview from a touch tap on the badge', async () => {
    const url = 'https://github.com/o/r/pull/23';
    props.session.prs = [{ number: 23, url, state: 'open' }];
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSheetContext.Provider value={true}>
              <ManagedSessionNavigationRow {...props} />
            </ManagedSheetContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    const badge = row().querySelector<HTMLElement>(
      '[data-web-shell-pr-badge]',
    )!;
    expect(badge.tagName).toBe('BUTTON');
    await act(async () => {
      badge.click();
    });
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(
      portal.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();
    expect(
      portal
        .querySelector('[data-web-shell-session-pr-group="23"] a')
        ?.getAttribute('href'),
    ).toBe(url);
    await act(async () => {
      badge.click();
    });
    expect(
      portal.querySelector('[data-web-shell-session-details-content]'),
    ).toBeNull();
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it('keeps Managed PR preview links off the local console opener', async () => {
    const url = 'https://github.com/o/r/pull/23';
    const localConsoleOpener = vi.fn(() => true);
    externalLinkState.calls.length = 0;
    props.session.prs = [{ number: 23, url, state: 'open' }];
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <PrConsoleOpenerContext.Provider value={localConsoleOpener}>
              <ManagedSessionNavigationRow {...props} />
            </PrConsoleOpenerContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    await act(async () => {
      row()
        .querySelector('[data-web-shell-pr-badge]')!
        .dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(350);
    });
    const link = portal.querySelector<HTMLAnchorElement>(
      '[data-web-shell-session-pr-group="23"] a',
    )!;
    expect(link.getAttribute('href')).toBe(url);
    await act(async () => {
      link.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(localConsoleOpener).not.toHaveBeenCalled();
    expect(externalLinkState.calls).toEqual([url]);
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  async function hover() {
    await act(async () => {
      row().dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
  }

  it('reserves the PR slot only when a PR badge can render', async () => {
    props.actions = <button type="button">Action</button>;
    props.session.prs = [
      { number: 23, url: 'local://not-external', state: 'open' },
    ];
    await render();
    const slot = row().querySelector<HTMLElement>(
      `.${styles.sessionMetaSlot}`,
    )!;
    expect(slot.classList.contains(styles.sessionMetaSlotReserved)).toBe(false);
    expect(row().querySelector('[data-web-shell-pr-badge]')).toBeNull();

    props.session.prs = [
      { number: 23, url: 'https://github.com/o/r/pull/23', state: 'open' },
    ];
    await render();
    const reserved = row().querySelector<HTMLElement>(
      `.${styles.sessionMetaSlot}`,
    )!;
    expect(reserved.classList.contains(styles.sessionMetaSlotReserved)).toBe(
      true,
    );
    expect(row().querySelector('[data-web-shell-pr-badge]')).not.toBeNull();
  });

  it('keeps mouse and keyboard actions independent from opening the session', async () => {
    const action = vi.fn();
    const rowDoubleClick = vi.fn();
    document.body.addEventListener('dblclick', rowDoubleClick);
    props.actions = <button onClick={action}>Action</button>;
    await render();
    await act(async () => {
      container.querySelector('button')!.click();
      container
        .querySelector('button')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      container
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    document.body.removeEventListener('dblclick', rowDoubleClick);
    expect(action).toHaveBeenCalledOnce();
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(rowDoubleClick).not.toHaveBeenCalled();
    expect(row().getAttribute('aria-current')).toBe('page');
    await act(async () => {
      row().click();
      for (const key of ['Enter', ' ']) {
        row().dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true }),
        );
      }
    });
    expect(props.onSelect).toHaveBeenCalledTimes(3);
  });

  it('shows available Managed metadata in the host portal and copies its ID', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    props.session.worktree = {
      id: 'worktree-a',
      sessionId: 'session-one',
      workspaceId: 'workspace-one',
      state: 'ready',
      branch: 'worktree-managed-a',
      baseCommit: 'a'.repeat(40),
      cwdRelative: '.qwen-managed-worktrees/a',
      operationId: 'operation-a',
      revision: 1,
    };
    await render();
    expect(container.textContent).not.toContain('worktree-managed-a');
    expect(container.querySelector('[class*="sessionGitIcon"]')).toBeNull();
    await hover();
    const details = portal.querySelector('[role="dialog"]')!;
    expect(details.textContent).toContain('Task one');
    expect(details.textContent).toContain('2026-10-16');
    expect(details.textContent).toContain('Project / src');
    expect(details.textContent).toContain('Completed');
    expect(details.textContent).not.toContain('clients');
    expect(details.textContent).toContain('Worktree ready');
    expect(details.textContent).toContain('worktree-managed-a');
    expect(details.textContent).toContain('Base commit: aaaaaaaaaaaa');
    await act(async () =>
      details
        .querySelector<HTMLButtonElement>('[data-web-shell-session-id-copy]')!
        .click(),
    );
    expect(writeText).toHaveBeenCalledWith('session-one');
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it('shows the lifecycle state and no-workspace label for an unbound session', async () => {
    props.session = {
      ...props.session,
      workspace: undefined,
      lifecycleStatus: 'closed',
    };
    await render();
    await hover();
    const details = portal.querySelector('[role="dialog"]')!;
    expect(details.textContent).toContain('Closed');
    expect(details.textContent).toContain('No workspace');
    expect(details.textContent).not.toContain('Completed');
    expect(details.textContent).not.toContain('clients');
  });

  it.each([
    ['agent_running', 'Thinking / responding', true],
    ['admitted', 'Accepted', true],
    ['cancelling', 'Cancelling', true],
    ['completed', 'Completed', false],
    ['created', 'Created', false],
  ] as const)(
    'hover popover dot mirrors the row dot for phase %s',
    async (phase, label, live) => {
      props.session = { ...props.session, phase };
      await render();
      expect(!!row().querySelector('[class*="sessionStatusDotRunning"]')).toBe(
        live,
      );
      await hover();
      const details = portal.querySelector('[role="dialog"]')!;
      expect(details.textContent).toContain(label);
      const dot = details.querySelector('[class*="sessionDetailsStatusDot"]');
      expect(!!dot).toBe(live);
      if (live) {
        expect(
          dot!.querySelector('[class*="sessionStatusDotRunning"]'),
        ).not.toBeNull();
        expect(
          dot!.querySelector('[class*="sessionBackgroundRunning"]'),
        ).toBeNull();
        expect(details.querySelector('svg.lucide-radio-tower')).toBeNull();
      } else {
        expect(details.querySelector('svg.lucide-radio-tower')).not.toBeNull();
      }
    },
  );
});
