/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { expect } from 'vitest';
import type { ArtifactPanelTab } from '../components/artifacts/ArtifactPanel';
import { flush, mockConnection, mockWorkspace, testState } from './app-fixture';

export const splitSidebar = {
  enabled: true,
  footer: { items: ['splitView' as const] },
};

export function terminalTabs() {
  const tabs: readonly ArtifactPanelTab[] =
    testState.latestArtifactPanelProps?.tabs ?? [];
  return tabs.filter((tab) => tab.kind === 'terminal');
}

export function setupTerminalApp() {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
}

export const panelState = (key = '/tmp/project\0session-1') => {
  const raw = window.localStorage.getItem(
    'qwen-code-web-shell-right-panel-state',
  );
  const states = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  return (states[key] ?? {
    open: false,
    activeTabId: null,
    tabs: [],
  }) as {
    open: boolean;
    activeTabId: string | null;
    tabs: Array<{
      id: string;
      kind: string;
      title: string;
      workspaceCwd?: string;
      sessionId?: string;
      selectedAt?: number;
    }>;
  };
};

export async function pressBackquote(): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', {
    code: 'Backquote',
    key: '`',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => document.body.dispatchEvent(event));
  await flush();
  return event;
}

export async function chooseMenu(container: HTMLElement, label: string) {
  act(() => {
    container
      .querySelector('button[aria-label="Add panel"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
  });
  await flush();
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((node) => node.textContent === label);
  expect(item).toBeDefined();
  act(() => item!.click());
  await flush();
}

export async function addSplitPane(sessionId: string) {
  const props = testState.latestSplitViewProps!;
  const current = props.sessionIds ?? [];
  const ids =
    current.length > 0 ? current : [mockConnection.sessionId ?? 'session-1'];
  if (!ids.includes(sessionId)) {
    act(() => props.onPanesChange?.([...ids, sessionId]));
    await flush();
  }
}

export async function activateSplitPane(
  container: HTMLElement,
  sessionId: string,
  workspaceCwd: string | undefined,
) {
  testState.splitPaneWorkspaces[sessionId] = workspaceCwd;
  const pane = container.querySelector<HTMLButtonElement>(
    `[data-testid="split-pane-${sessionId}"]`,
  );
  expect(pane).not.toBeNull();
  act(() => pane!.click());
  await flush();
}
