// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ArtifactPanel } from './ArtifactPanel';

const workspace = vi.hoisted(() => ({
  capabilities: {
    features: [] as string[],
    workspaceCwd: '/primary',
    workspaces: [],
  },
  client: {
    workspaceByCwd: vi.fn(),
    readSessionArtifactContent: vi.fn(),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useWorkspace: () => workspace,
  useActions: () => ({}),
  useWorkspaceActions: () => ({}),
  useConnection: () => ({ sessionId: 'parent', clientId: 'viewer' }),
}));

type PanelProps = ComponentProps<typeof ArtifactPanel>;
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(async () => {
  for (const { root, container } of mounted.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
});

function renderPanel(overrides: Partial<PanelProps> = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[]}
          activeTabId={null}
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
          sideTaskAvailable
          sideTaskShortcutKey="n"
          onCreateSideTask={vi.fn()}
          sideTasks={[]}
          {...overrides}
        />
      </I18nProvider>,
    );
  });
  return container;
}

function findSideTaskButton(container: HTMLElement) {
  return [
    ...container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="right-panel-empty-actions"] button',
    ),
  ].find((button) => button.textContent?.includes('Side task'));
}

function openSideTaskMenu(container: HTMLElement) {
  act(() => {
    findSideTaskButton(container)?.dispatchEvent(
      new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
    );
  });
  return document.body.querySelector<HTMLElement>('[role="menuitem"]');
}

function openAddMenu(container: HTMLElement) {
  act(() => {
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Add panel"]')
      ?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
  });
  return [
    ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((item) => item.textContent?.includes('New side task'));
}

describe('ArtifactPanel side task shortcut hints', () => {
  it('shows the Dvorak shortcut on the direct empty action', () => {
    const container = renderPanel({ sideTaskShortcutKey: 'b' });
    const button = findSideTaskButton(container);
    expect(button?.textContent).toContain('Ctrl+Alt+B');
    expect(button?.getAttribute('aria-keyshortcuts')).toBe('Control+Alt+B');
    expect(button?.querySelector('kbd')?.getAttribute('aria-hidden')).toBe(
      'true',
    );
  });

  it('shows the shortcut on the sticky New item', () => {
    const container = renderPanel({
      sideTasks: [
        {
          sessionId: 'side-1',
          title: 'Existing side task',
          workspaceCwd: '/work/project',
        },
      ],
    });
    const create = openSideTaskMenu(container);
    expect(create?.textContent).toBe('NewCtrl+Alt+N');
    expect(create?.getAttribute('aria-keyshortcuts')).toBe('Control+Alt+N');
    expect(
      create
        ?.querySelector('[data-slot="dropdown-menu-shortcut"]')
        ?.getAttribute('aria-hidden'),
    ).toBe('true');
  });

  it('keeps New open after a tap but still closes it on mouse leave', () => {
    const container = renderPanel({
      sideTasks: [{ sessionId: 'side-1', title: 'Existing side task' }],
    });
    const trigger = findSideTaskButton(container)!;
    const pointer = (type: string, pointerType: string) =>
      Object.assign(new MouseEvent(type, { bubbles: true }), { pointerType });
    vi.useFakeTimers();
    try {
      act(() => {
        trigger.dispatchEvent(pointer('pointerover', 'touch'));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      act(() => {
        trigger.dispatchEvent(pointer('pointerdown', 'touch'));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      act(() => {
        trigger.dispatchEvent(pointer('pointerout', 'touch'));
        trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        trigger.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
        vi.advanceTimersByTime(200);
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      act(() => {
        trigger.dispatchEvent(pointer('pointerover', 'mouse'));
        trigger.dispatchEvent(pointer('pointerout', 'mouse'));
        vi.advanceTimersByTime(200);
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the shortcut in the add panel menu', () => {
    const container = renderPanel({
      tabs: [
        {
          id: 'artifact',
          kind: 'artifact',
          title: 'Report',
          artifactId: 'report',
          workspaceCwd: '/primary',
          workspaceId: 'primary-id',
        },
      ],
      activeTabId: 'artifact',
      sideTasks: [
        {
          sessionId: 'side-1',
          title: 'Existing side task',
          workspaceCwd: '/work/project',
        },
      ],
    });
    const create = openAddMenu(container);
    expect(create?.textContent).toContain('Ctrl+Alt+N');
    expect(create?.getAttribute('aria-keyshortcuts')).toBe('Control+Alt+N');
    expect(
      create
        ?.querySelector('[data-slot="dropdown-menu-shortcut"]')
        ?.getAttribute('aria-hidden'),
    ).toBe('true');
  });

  it('omits the hint from the direct empty action when unavailable', () => {
    const container = renderPanel({ sideTaskShortcutKey: undefined });
    const button = findSideTaskButton(container);
    expect(button?.textContent).toContain('Side task');
    expect(button?.textContent).not.toContain('Ctrl+Alt+N');
    expect(button?.getAttribute('aria-keyshortcuts')).toBeNull();
    expect(button?.querySelector('kbd')).toBeNull();
  });

  it('omits the hint when the mapped key is empty', () => {
    const container = renderPanel({ sideTaskShortcutKey: '' });
    const button = findSideTaskButton(container);
    expect(button?.textContent).toContain('Side task');
    expect(button?.textContent).not.toContain('Ctrl+Alt+N');
    expect(button?.getAttribute('aria-keyshortcuts')).toBeNull();
  });

  it('omits the hint from the sticky New item when unavailable', () => {
    const container = renderPanel({
      sideTaskShortcutKey: undefined,
      sideTasks: [
        {
          sessionId: 'side-1',
          title: 'Existing side task',
          workspaceCwd: '/work/project',
        },
      ],
    });
    const create = openSideTaskMenu(container);
    expect(create?.textContent).toBe('New');
    expect(create?.getAttribute('aria-keyshortcuts')).toBeNull();
    expect(
      create?.querySelector('[data-slot="dropdown-menu-shortcut"]'),
    ).toBeNull();
  });

  it('omits the hint from the add panel menu when unavailable', () => {
    const container = renderPanel({
      sideTaskShortcutKey: undefined,
      tabs: [
        {
          id: 'artifact',
          kind: 'artifact',
          title: 'Report',
          artifactId: 'report',
          workspaceCwd: '/primary',
          workspaceId: 'primary-id',
        },
      ],
      activeTabId: 'artifact',
      sideTasks: [
        {
          sessionId: 'side-1',
          title: 'Existing side task',
          workspaceCwd: '/work/project',
        },
      ],
    });
    const create = openAddMenu(container);
    expect(create?.textContent).toBe('New side task');
    expect(create?.getAttribute('aria-keyshortcuts')).toBeNull();
    expect(
      create?.querySelector('[data-slot="dropdown-menu-shortcut"]'),
    ).toBeNull();
  });

  it('maps the shortcut and ARIA chord on Apple platforms', () => {
    const platform = vi
      .spyOn(window.navigator, 'platform', 'get')
      .mockReturnValue('MacIntel');
    try {
      const container = renderPanel({ sideTaskShortcutKey: 'b' });
      const button = findSideTaskButton(container);
      expect(button?.textContent).toContain('⌥⌘B');
      expect(button?.getAttribute('aria-keyshortcuts')).toBe('Alt+Meta+B');
    } finally {
      platform.mockRestore();
    }
  });
});
