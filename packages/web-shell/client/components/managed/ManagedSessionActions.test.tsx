// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ManagedSessionActions } from './ManagedSessionActions';
import { ManagedSheetContext } from './ManagedStandaloneSidebar';
import styles from '../sidebar/WebShellSidebar.module.css';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}

describe('Managed session actions sidebar trigger', () => {
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;
  const session: ManagedAgentSessionSummary = {
    sessionId: 'session-one',
    title: 'Task one',
    workspace: { workspaceId: 'workspace-one', cwdRelative: '.' },
    phase: 'completed',
    lifecycleStatus: 'active',
    createdAt: Date.parse('2026-10-16T08:00:00Z'),
    admittedAt: Date.parse('2026-10-16T08:00:00Z'),
    updatedAt: Date.parse('2026-10-16T08:30:00Z'),
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: {
      canSend: true,
      canCancel: false,
      sessionClose: true,
      sessionDelete: true,
    },
  };
  const onAction = vi.fn();
  const onConfirm = vi.fn();

  beforeEach(() => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
    onAction.mockClear();
    onConfirm.mockClear();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
  });

  async function render(lifecycle: boolean, onGit?: () => void) {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionActions
              session={session}
              sidebar
              lifecycle={lifecycle}
              onGit={onGit}
              onAction={onAction}
              onConfirm={onConfirm}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
  }

  function click(element: HTMLElement) {
    element.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }

  it('allows Git without lifecycle or PR actions', async () => {
    const onGit = vi.fn();
    await render(false, onGit);
    await act(async () => click(container.querySelector('button')!));
    const item = portal.querySelector<HTMLElement>('[role="menuitem"]')!;
    expect(item.textContent).toBe('Git');
    await act(async () => click(item));
    expect(onGit).toHaveBeenCalledOnce();
  });

  it('opens the lifecycle menu from the shared trigger and routes the chosen action', async () => {
    await render(true);
    const trigger = container.querySelector<HTMLButtonElement>(
      `button.${styles.sessionActionButton}`,
    )!;
    expect(trigger.getAttribute('aria-label')).toBe(
      'Session actions: Task one',
    );
    expect(trigger.getAttribute('title')).toBe('More actions');
    expect(
      trigger.querySelector('svg.lucide-ellipsis-vertical'),
    ).not.toBeNull();
    await act(async () => click(trigger));
    const menu = portal.querySelector('[role="menu"]')!;
    const labels = Array.from(menu.querySelectorAll('[role="menuitem"]')).map(
      (item) => item.textContent,
    );
    expect(labels).toEqual([
      'Close session',
      'Close and archive',
      'Delete session',
    ]);
    const deleteItem = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Delete session')!;
    expect(deleteItem.getAttribute('data-variant')).toBe('destructive');
    expect(deleteItem.querySelector('svg')).not.toBeNull();
    await act(async () => click(deleteItem));
    expect(onAction).toHaveBeenCalledWith(session, 'delete');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('renders nothing when the lifecycle grants no actions', async () => {
    await render(false);
    expect(container.querySelector('button')).toBeNull();
  });

  it('exposes header low-frequency actions and Managed capabilities inside the dropdown menu', async () => {
    const onRename = vi.fn();
    const onDiagnostics = vi.fn();
    const onBtw = vi.fn();
    const onRecap = vi.fn();
    const onSurfaceDecisions = vi.fn();
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionActions
              session={session}
              triggerClassName="header-action-btn"
              lifecycle
              onAction={onAction}
              onConfirm={onConfirm}
              onRename={onRename}
              onDiagnostics={onDiagnostics}
              diagnosticsLabel="Session diagnostics"
              onBtw={onBtw}
              onRecap={onRecap}
              recapLabel="Recap"
              onSurfaceDecisions={onSurfaceDecisions}
              surfaceDecisionsLabel="Managed capabilities"
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[data-managed-header-actions-trigger]',
    )!;
    expect(trigger).not.toBeNull();
    expect(trigger.className).toBe('header-action-btn');

    await act(async () => click(trigger));
    const menu = portal.querySelector('[role="menu"]')!;
    const labels = [...menu.querySelectorAll('[role="menuitem"]')].map(
      (item) => item.textContent,
    );
    expect(labels).toEqual([
      'Rename',
      'Session diagnostics',
      'BTW',
      'Recap',
      'Close session',
      'Close and archive',
      'Delete session',
      'Managed capabilities',
    ]);
    expect(menu.querySelector('[role="separator"]')).not.toBeNull();

    const capabilitiesItem = menu.querySelector<HTMLElement>(
      '[data-managed-surface-decisions-trigger]',
    )!;
    await act(async () => click(capabilitiesItem));
    expect(onSurfaceDecisions).toHaveBeenCalledWith(trigger);

    await act(async () => click(trigger));
    const diagItem = [
      ...portal.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent === 'Session diagnostics')!;
    await act(async () => click(diagItem));
    expect(onDiagnostics).toHaveBeenCalledWith(trigger);

    await act(async () => click(trigger));
    const btwItem = [
      ...portal.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent === 'BTW')!;
    await act(async () => click(btwItem));
    expect(onBtw).toHaveBeenCalledOnce();

    await act(async () => click(trigger));
    const recapItem = [
      ...portal.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent === 'Recap')!;
    await act(async () => click(recapItem));
    expect(onRecap).toHaveBeenCalledOnce();
  });

  it('includes diagnostics, side queries, and Managed capabilities in touch SidebarActionSheet mode', async () => {
    const onDiagnostics = vi.fn();
    const onBtw = vi.fn();
    const onRecap = vi.fn();
    const onSurfaceDecisions = vi.fn();
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSheetContext.Provider value={true}>
              <ManagedSessionActions
                session={session}
                triggerClassName="header-action-btn"
                lifecycle={false}
                onAction={onAction}
                onConfirm={onConfirm}
                onDiagnostics={onDiagnostics}
                diagnosticsLabel="Session diagnostics"
                onBtw={onBtw}
                onRecap={onRecap}
                recapLabel="Recap"
                onSurfaceDecisions={onSurfaceDecisions}
                surfaceDecisionsLabel="Managed capabilities"
              />
            </ManagedSheetContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[data-managed-header-actions-trigger]',
    )!;
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    await act(async () => trigger.click());
    const buttons = [...portal.querySelectorAll('button')].map((b) =>
      b.textContent?.trim(),
    );
    expect(buttons).toContain('Session diagnostics');
    expect(buttons).toContain('BTW');
    expect(buttons).toContain('Recap');
    expect(buttons).toContain('Managed capabilities');
    const capabilitiesBtn = [...portal.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Managed capabilities',
    )!;
    await act(async () => capabilitiesBtn.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(onSurfaceDecisions).toHaveBeenCalledWith(trigger);
  });

  it('groups desktop items with icons, compact Export submenu, and failed lifecycle status notice', async () => {
    const onExport = vi.fn();
    const triggerRef = { current: null as HTMLButtonElement | null };
    const closingSession: ManagedAgentSessionSummary = {
      ...session,
      lifecycleStatus: 'closing',
    };
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionActions
              session={closingSession}
              sidebar
              triggerRef={triggerRef}
              lifecycle
              state={{
                action: 'close',
                kind: 'close',
                status: 'failed',
                busy: false,
                canConfirm: true,
                code: 'workspace_busy',
              }}
              onHooks={vi.fn()}
              onBindPr={vi.fn()}
              onExport={onExport}
              onAction={onAction}
              onConfirm={onConfirm}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    expect(triggerRef.current).toBe(container.querySelector('button'));

    await act(async () => click(triggerRef.current!));
    const menu = portal.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu.className).toContain('min-w-32');
    const wrapper = menu.closest<HTMLElement>(
      '[data-radix-popper-content-wrapper]',
    );
    expect((wrapper ?? menu).style.zIndex).toContain(
      'var(--web-shell-dialog-backdrop-z-index',
    );
    expect(menu.className).toContain('max-w-80');
    expect(menu.className).not.toContain('w-72');
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(2);

    const topItems = [
      ...menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    expect(topItems.map((item) => item.textContent)).toEqual([
      'Hooks',
      'Bind PR',
      'Export conversation record',
      'Retry operation',
    ]);
    for (const item of topItems) {
      expect(item.querySelector('svg')).not.toBeNull();
    }

    const alert = menu.querySelector<HTMLElement>(
      '[data-managed-lifecycle-menu-status="failed"]',
    )!;
    expect(alert.getAttribute('role')).toBe('alert');
    // Foreground text keeps the light-theme alert above AA contrast; the icon
    // alone carries the destructive hue.
    expect(alert.className).toContain('text-foreground');
    expect(alert.className).not.toContain('text-destructive');
    expect(alert.querySelector('svg')?.getAttribute('class')).toContain(
      'text-destructive',
    );
    expect(alert.textContent).toContain('Closing this session failed.');
    expect(alert.textContent).toContain('workspace_busy');

    const exportTrigger = topItems.find(
      (item) => item.textContent === 'Export conversation record',
    )!;
    await act(async () => {
      exportTrigger.focus();
      exportTrigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    const subMenus = portal.querySelectorAll<HTMLElement>('[role="menu"]');
    const exportSubMenu = subMenus[subMenus.length - 1]!;
    const subWrapper = exportSubMenu.closest<HTMLElement>(
      '[data-radix-popper-content-wrapper]',
    );
    expect((subWrapper ?? exportSubMenu).style.zIndex).toContain(
      'var(--web-shell-dialog-backdrop-z-index',
    );
    const subItems = [
      ...exportSubMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    expect(subItems).toHaveLength(2);
    expect(subItems[0]!.textContent).toContain('Export HTML');
    expect(subItems[0]!.textContent).toContain('scripts and remote images');
    expect(subItems[1]!.textContent).toContain('Export Markdown');

    await act(async () => click(subItems[1]!));
    expect(onExport).toHaveBeenCalledWith(closingSession.sessionId, 'md');
  });

  it('disables Export with inline progress reason while exporting and opens Export subpage on touch', async () => {
    const onExport = vi.fn();
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionActions
              session={session}
              sidebar
              lifecycle={false}
              exporting
              onExport={onExport}
              onAction={onAction}
              onConfirm={onConfirm}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    await act(async () => click(container.querySelector('button')!));
    const exportItem = portal.querySelector<HTMLElement>('[role="menuitem"]')!;
    expect(exportItem.getAttribute('data-disabled')).not.toBeNull();
    expect(
      exportItem.querySelector('[data-web-shell-action-disabled-reason]')
        ?.textContent,
    ).toBe('Preparing export…');

    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSheetContext.Provider value={true}>
              <ManagedSessionActions
                session={session}
                sidebar
                lifecycle
                onHooks={vi.fn()}
                onExport={onExport}
                onAction={onAction}
                onConfirm={onConfirm}
              />
            </ManagedSheetContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    await act(async () => container.querySelector('button')!.click());
    expect(
      portal.querySelectorAll('[role="separator"]').length,
    ).toBeGreaterThan(0);
    const exportBtn = [...portal.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Export conversation record',
    )!;
    expect(exportBtn.querySelector('svg')).not.toBeNull();
    await act(async () => exportBtn.click());
    const htmlBtn = [...portal.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent?.includes('Export HTML'),
    ) as HTMLButtonElement;
    expect(htmlBtn).toBeDefined();

    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSheetContext.Provider value={true}>
              <ManagedSessionActions
                session={session}
                sidebar
                lifecycle
                exporting
                onHooks={vi.fn()}
                onExport={onExport}
                onAction={onAction}
                onConfirm={onConfirm}
              />
            </ManagedSheetContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    const exportingNotice = portal.querySelector<HTMLElement>(
      '[data-managed-exporting-status]',
    );
    expect(exportingNotice?.textContent).toBe('Preparing export…');
    const disabledHtmlBtn = [
      ...portal.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((b) => b.textContent?.includes('Export HTML'))!;
    expect(disabledHtmlBtn.disabled).toBe(true);
    expect(
      disabledHtmlBtn.querySelector('[data-web-shell-action-disabled-reason]')
        ?.textContent,
    ).toBe('Preparing export…');

    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSheetContext.Provider value={true}>
              <ManagedSessionActions
                session={session}
                sidebar
                lifecycle
                onHooks={vi.fn()}
                onExport={onExport}
                onAction={onAction}
                onConfirm={onConfirm}
              />
            </ManagedSheetContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    const enabledHtmlBtn = [
      ...portal.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ].find((b) => b.textContent?.includes('Export HTML'))!;
    await act(async () => enabledHtmlBtn.click());
    expect(onExport).toHaveBeenCalledWith(session.sessionId, 'html');
  });

  it('does not duplicate the session details entry inside the touch sheet', async () => {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSheetContext.Provider value={true}>
              <ManagedSessionActions
                session={session}
                sidebar
                lifecycle={false}
                onDetails={vi.fn()}
                onHooks={vi.fn()}
                onAction={onAction}
                onConfirm={onConfirm}
              />
            </ManagedSheetContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    await act(async () => container.querySelector('button')!.click());
    const sheet = portal.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    // Top-level sheet actions are plain buttons, not menu items.
    const labels = [
      ...sheet.querySelectorAll<HTMLElement>('[data-web-shell-action-id]'),
    ].map((el) => el.textContent);
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.some((label) => label?.includes('Hooks'))).toBe(true);
    expect(labels.some((label) => label?.includes('Session details'))).toBe(
      false,
    );
  });

  it('shows the failed lifecycle status header inside the touch action sheet', async () => {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSheetContext.Provider value={true}>
              <ManagedSessionActions
                session={session}
                sidebar
                lifecycle
                state={{
                  action: 'close',
                  kind: 'close',
                  status: 'failed',
                  busy: false,
                  canConfirm: true,
                  code: 'workspace_busy',
                }}
                onHooks={vi.fn()}
                onAction={onAction}
                onConfirm={onConfirm}
              />
            </ManagedSheetContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
    await act(async () => container.querySelector('button')!.click());
    const sheet = portal.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet).not.toBeNull();
    const status = sheet.querySelector(
      '[data-managed-lifecycle-menu-status="failed"]',
    );
    expect(status).not.toBeNull();
    expect(status!.getAttribute('role')).toBe('alert');
    expect(status!.textContent).toContain('Closing this session failed.');
    expect(status!.textContent).toContain('workspace_busy');
  });
});
