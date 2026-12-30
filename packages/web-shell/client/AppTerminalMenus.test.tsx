/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  type App,
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { act } from 'react';
import { expect, it, vi } from 'vitest';

it('creates a second terminal from Add panel and renames only that terminal', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  const { container } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  const choose = async (label: string) => {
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
  };
  const panel = () =>
    JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state')!,
    )['/tmp/project\0session-1'];
  const now = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'Backquote',
        ctrlKey: true,
        bubbles: true,
      }),
    );
  });
  const first = panel().activeTabId;
  expect(first).toMatch(/^terminal:/);
  now.mockReturnValue(1700000001000);
  await choose('New terminal');
  const second = panel().activeTabId;
  expect(second).toMatch(/^terminal:/);
  expect(second).not.toBe(first);
  expect(container.querySelectorAll('[data-terminal-id]')).toHaveLength(2);

  await choose('Rename terminal');
  const input = document.querySelector<HTMLInputElement>(
    'input[aria-label="Rename terminal"]',
  )!;
  expect(input.value).toBe('Terminal (2)');
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'Build');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() =>
    input
      .form!.querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click(),
  );
  expect(panel()).toMatchObject({
    activeTabId: second,
    tabs: [
      { id: first, title: 'Terminal', selectedAt: 1700000000000 },
      { id: second, title: 'Build', selectedAt: 1700000001000 },
    ],
  });
});

it('keeps Ctrl+Backquote working inside the floating artifact drawer', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  const originalMatchMedia = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes('min-width') && !query.includes('1001px'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  try {
    renderApp({ rightPanel: { items: ['files', 'terminal'] } });
    await flush();
    const panel = () =>
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state')!,
      )['/tmp/project\0session-1'];
    const press = async () => {
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            code: 'Backquote',
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await flush();
    };
    const drawer = () =>
      document.querySelector(
        '[data-slot="drawer-content"][data-artifact-panel-drawer="true"]',
      );

    await press();
    const terminalId = panel().activeTabId;
    expect(terminalId).toMatch(/^terminal:/);
    expect(drawer()).not.toBeNull();

    act(() => testState.latestArtifactPanelProps?.onOpenFiles?.());
    await flush();
    expect(panel().activeTabId).not.toBe(terminalId);

    await press();
    expect(panel().activeTabId).toBe(terminalId);
    expect(drawer()).not.toBeNull();

    const dialog = document.createElement('div');
    dialog.setAttribute('data-slot', 'dialog-content');
    dialog.setAttribute('data-state', 'open');
    document.body.append(dialog);
    await press();
    expect(panel().open).toBe(true);
    expect(drawer()).not.toBeNull();
    dialog.remove();

    await press();
    expect(panel().open).toBe(false);
    expect(drawer()).toBeNull();
  } finally {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: originalMatchMedia,
    });
  }
});

it('keeps an exited active terminal unavailable across a session round-trip', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  const { rerender } = renderApp({
    rightPanel: { items: ['terminal'] },
  });
  await flush();
  const panel = () =>
    JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state')!,
    )['/tmp/project\0session-1'];
  const press = async () => {
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          code: 'Backquote',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();
  };

  await press();
  const endedId = panel().activeTabId;
  expect(endedId).toMatch(/^terminal:/);
  act(() =>
    testState.latestArtifactPanelProps?.onTerminalUnavailable?.(endedId, true),
  );
  await flush();

  mockConnection.loadingTranscript = true;
  mockConnection.sessionId = 'session-2';
  rerender();
  await flush();
  mockConnection.loadingTranscript = false;
  rerender();
  await flush();

  mockConnection.loadingTranscript = true;
  mockConnection.sessionId = 'session-1';
  rerender();
  await flush();
  mockConnection.loadingTranscript = false;
  rerender();
  await flush();

  expect(panel().activeTabId).toBe(endedId);
  expect(
    testState.latestArtifactPanelProps?.tabs.find((tab) => tab.id === endedId),
  ).toMatchObject({ kind: 'terminal', unavailable: true });
  act(() => testState.latestArtifactPanelProps?.onOpenTerminal?.());
  await flush();
  expect(panel().activeTabId).not.toBe(endedId);
  expect(
    panel().tabs.filter((tab: { kind: string }) => tab.kind === 'terminal'),
  ).toHaveLength(2);
});

it('keeps Ctrl+Backquote working in split view', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  const sidebar: React.ComponentProps<typeof App>['sidebar'] = {
    enabled: true,
    footer: { items: ['splitView'] },
  };
  renderApp({
    rightPanel: { items: ['terminal'] },
    sidebar,
  });
  await flush();
  const panel = () =>
    JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state')!,
    )['/tmp/project\0session-1'];
  const press = async (init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    act(() => window.dispatchEvent(event));
    await flush();
  };

  await press({ key: '\\', code: 'Backslash', ctrlKey: true });
  expect(
    document.querySelector('[data-testid="split-view-page"]'),
  ).not.toBeNull();
  await press({ key: '`', code: 'Backquote', ctrlKey: true });
  expect(panel().activeTabId).toMatch(/^terminal:/);
  expect(
    document.querySelector(
      '[data-slot="drawer-content"][data-artifact-panel-drawer="true"]',
    ),
  ).not.toBeNull();
  await press({ key: '`', code: 'Backquote', ctrlKey: true });
  expect(panel().open).toBe(false);
  expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
});
