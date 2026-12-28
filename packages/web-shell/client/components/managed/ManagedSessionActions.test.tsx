// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ManagedSessionActions } from './ManagedSessionActions';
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
    await act(async () => click(deleteItem));
    expect(onAction).toHaveBeenCalledWith(session, 'delete');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('renders nothing when the lifecycle grants no actions', async () => {
    await render(false);
    expect(container.querySelector('button')).toBeNull();
  });
});
