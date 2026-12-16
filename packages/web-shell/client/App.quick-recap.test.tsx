// @vitest-environment jsdom
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockStore,
  renderApp,
  testState,
} from './test/app-fixture';
import { act } from 'react';
import { expect, it } from 'vitest';

const entry = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="Quick recap"]');
const panel = () =>
  document.querySelector('[role="dialog"][aria-label="Quick recap"]');

async function openRecap() {
  testState.messages = [{ role: 'user', id: 'a', content: 'private goal' }];
  const { rerender } = renderApp();
  await flush();
  await act(async () => entry()!.click());
  expect(panel()?.textContent).toContain('private goal');
  return rerender;
}

it('recaps loaded messages without a recap capability or a running runtime', async () => {
  mockConnection.capabilities.features = [];
  mockConnection.status = 'disconnected';
  mockConnection.runtimeStopped = true;
  await openRecap();
  expect(panel()?.textContent).toContain('Stopped');
  expect(mockSessionActions.recapSession).not.toHaveBeenCalled();
  expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
});

it('hides recap for a disconnected connection that is not runtime-stopped', async () => {
  mockConnection.status = 'disconnected';
  mockConnection.runtimeStopped = false;
  testState.messages = [{ role: 'user', id: 'a', content: 'private goal' }];
  renderApp();
  await flush();
  expect(entry()).toBeNull();
});

it('hides recap when no visible transcript messages exist', async () => {
  testState.messages = [];
  renderApp();
  await flush();
  expect(entry()).toBeNull();
});

it('closes across workspaces even with the same session ID', async () => {
  const rerender = await openRecap();
  mockConnection.workspaceCwd = '/other';
  testState.messages = [{ role: 'user', id: 'b', content: 'another goal' }];
  rerender();
  expect(panel()).toBeNull();
  await act(async () => entry()!.click());
  expect(panel()?.textContent).toContain('another goal');
  expect(panel()?.textContent).not.toContain('private goal');
});

it('hides recap while the transcript is loading', async () => {
  const rerender = await openRecap();
  mockConnection.loadingTranscript = true;
  rerender();
  expect(panel()).toBeNull();
  expect(entry()).toBeNull();
});
