/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ArtifactPanelTab } from '../components/artifacts/ArtifactPanel';
import { useViewShortcuts } from './use-view-shortcuts';

type Options = Parameters<typeof useViewShortcuts>[0];

function makeOptions(overrides: Partial<Options> = {}): Options {
  return {
    webTerminalAvailable: true,
    managedModeRef: { current: false },
    modalDialogOpen: false,
    activePanelRef: { current: null },
    mainViewRef: { current: 'chat' },
    pendingApproval: null,
    isTerminalPanelReady: () => true,
    artifactPanelOpenRef: { current: false },
    artifactPanelTabsRef: { current: [] },
    activeArtifactPanelTabIdRef: { current: null },
    activeSplitPaneRef: { current: undefined },
    splitPendingSessionIdsRef: { current: [] },
    artifactPanelFullscreen: false,
    closeArtifactPanel: vi.fn(),
    openTerminalTab: vi.fn(),
    handleSplitExit: vi.fn(),
    openSessionsOverviewFromSidebar: vi.fn(),
    openSplitViewFromSidebar: vi.fn(),
    portalRoot: document.body,
    sessionsOverviewHotkeyAvailable: true,
    splitViewHotkeyAvailable: true,
    ...overrides,
  };
}

function Shortcuts(options: Options) {
  useViewShortcuts(options);
  return null;
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function render(options: Options) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<Shortcuts {...options} />));
  return options;
}

function press(
  target: EventTarget,
  init: KeyboardEventInit = { code: 'Backquote', ctrlKey: true },
) {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => target.dispatchEvent(event));
  return event.defaultPrevented;
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
});

it.each([
  ['web terminal unavailable', { webTerminalAvailable: false }],
  ['managed mode', { managedModeRef: { current: true } }],
  ['a sidebar panel is open', { activePanelRef: { current: 'settings' } }],
  ['a non-chat view is active', { mainViewRef: { current: 'workflows' } }],
] as Array<[string, Partial<Options>]>)(
  'leaves Ctrl+Backquote alone when %s',
  (_, overrides) => {
    const options = render(makeOptions(overrides));
    expect(press(document.body)).toBe(false);
    expect(options.openTerminalTab).not.toHaveBeenCalled();
  },
);

it('leaves Ctrl+Backquote alone while the active split pane awaits approval', () => {
  const options = render(
    makeOptions({
      mainViewRef: { current: 'split' },
      activeSplitPaneRef: {
        current: { sessionId: 'session-2', workspaceCwd: '/beta' },
      },
      splitPendingSessionIdsRef: { current: ['session-2'] },
    }),
  );
  expect(press(document.body)).toBe(false);
  expect(options.openTerminalTab).not.toHaveBeenCalled();

  (options.splitPendingSessionIdsRef as { current: string[] }).current = [];
  expect(press(document.body)).toBe(true);
  expect(options.openTerminalTab).toHaveBeenCalledExactlyOnceWith({
    sessionId: 'session-2',
    workspaceCwd: '/beta',
  });
});

it('only takes Ctrl+Backquote from the focused web terminal', () => {
  const tabs: ArtifactPanelTab[] = [
    { id: 'terminal:one', kind: 'terminal', title: 'Terminal' },
  ];
  const options = render(
    makeOptions({
      artifactPanelOpenRef: { current: true },
      artifactPanelTabsRef: { current: tabs },
      activeArtifactPanelTabIdRef: { current: 'terminal:one' },
    }),
  );
  const terminal = document.createElement('div');
  terminal.setAttribute('data-web-terminal', '');
  const textarea = document.createElement('textarea');
  terminal.appendChild(textarea);
  document.body.appendChild(terminal);
  textarea.focus();

  expect(press(textarea)).toBe(true);
  expect(options.closeArtifactPanel).toHaveBeenCalledOnce();
  expect(options.openTerminalTab).not.toHaveBeenCalled();

  (options.mainViewRef as { current: string }).current = 'split';
  expect(press(textarea, { code: 'Backslash', ctrlKey: true })).toBe(false);
  expect(options.handleSplitExit).not.toHaveBeenCalled();
  expect(press(textarea, { code: 'KeyO', ctrlKey: true, shiftKey: true })).toBe(
    false,
  );
  expect(options.openSessionsOverviewFromSidebar).not.toHaveBeenCalled();
  terminal.remove();
});
