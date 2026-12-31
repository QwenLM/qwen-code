// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { beforeEach, expect, it } from 'vitest';
import {
  flush,
  mockConnection,
  overloadPauseStub,
  renderApp,
  testState,
} from './test/app-fixture';

beforeEach(() => {
  mockConnection.sessionId = 'parent';
  mockConnection.workspaceCwd = '/workspace';
  mockConnection.capabilities.features = ['session_side_task'];
});

function press(
  init: KeyboardEventInit = {},
  target: EventTarget = window,
  getModifierState?: (key: string) => boolean,
) {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    code: 'KeyN',
    ctrlKey: true,
    altKey: true,
    ...init,
  });
  if (getModifierState) {
    Object.defineProperty(event, 'getModifierState', {
      value: getModifierState,
    });
  }
  act(() => {
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

it.each(['paused', 'unsupported', 'hidden', 'no session'])(
  'leaves the chord alone when %s',
  async (reason) => {
    if (reason === 'paused') overloadPauseStub.paused = true;
    if (reason === 'unsupported') mockConnection.capabilities.features = [];
    if (reason === 'no session') mockConnection.sessionId = undefined;
    renderApp(reason === 'hidden' ? { rightPanel: { items: ['files'] } } : {});
    await flush();
    expect(press()).toBe(false);
    expect(
      testState.latestArtifactPanelProps?.tabs.some(
        (tab) => tab.kind === 'side_task',
      ),
    ).not.toBe(true);
  },
);

it('leaves the chord alone when the header hides the right panel entry', async () => {
  renderApp({ header: { items: ['title'] } });
  await flush();
  expect(press()).toBe(false);
});

it.each([
  ['offline', () => (mockConnection.status = 'disconnected')],
  ['loading the transcript', () => (mockConnection.loadingTranscript = true)],
  ['catching up', () => (mockConnection.catchingUp = true)],
])('opens a draft like the pointer entry when %s', async (_state, arrange) => {
  arrange();
  renderApp();
  await flush();
  expect(press()).toBe(true);
  await flush();
  expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
    expect.objectContaining({ kind: 'side_task', parentSessionId: 'parent' }),
  );
});

it('respects editing, modal and composition ownership before opening with Meta+Alt+N', async () => {
  const { container } = renderApp();
  await flush();
  for (const init of [
    { repeat: true },
    { isComposing: true },
    { keyCode: 229 },
    { shiftKey: true },
    { altKey: false },
    { metaKey: true },
  ]) {
    expect(press(init)).toBe(false);
  }
  expect(press({}, window, (key) => key === 'AltGraph')).toBe(false);
  const input = document.createElement('textarea');
  container.append(input);
  expect(press({}, input)).toBe(false);
  input.setAttribute('data-web-shell-composer-editor', '');
  expect(press({}, input)).toBe(false);
  input.remove();
  const dialog = document.createElement('div');
  dialog.dataset.slot = 'dialog-content';
  dialog.dataset.state = 'open';
  container.append(dialog);
  expect(press()).toBe(false);
  dialog.remove();
  expect(press({ ctrlKey: false, metaKey: true })).toBe(true);
  await flush();
  expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
    expect.objectContaining({ kind: 'side_task', parentSessionId: 'parent' }),
  );
});

it('opens from the main chat editor', async () => {
  const { container } = renderApp();
  await flush();
  const chatPane = container.querySelector('[data-web-shell-chat-pane]');
  expect(chatPane).not.toBeNull();
  const editor = document.createElement('textarea');
  editor.setAttribute('data-web-shell-composer-editor', '');
  chatPane!.append(editor);
  expect(press({}, editor)).toBe(true);
  await flush();
  expect(testState.latestArtifactPanelProps?.tabs).toContainEqual(
    expect.objectContaining({ kind: 'side_task', parentSessionId: 'parent' }),
  );
});
