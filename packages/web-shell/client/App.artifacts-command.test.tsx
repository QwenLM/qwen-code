// @vitest-environment jsdom
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  openComposerSkills,
  renderApp,
  testState,
} from './test/app-fixture';
import { act } from 'react';
import { expect, it, vi } from 'vitest';

function enableLibrary() {
  mockWorkspace.capabilities = {
    ...mockWorkspace.capabilities,
    features: ['workspace_artifact_library'],
  };
}

const offered = () =>
  testState.latestChatEditorProps?.commands?.some(
    (command) => command.name === 'artifacts',
  );

async function submit() {
  await act(async () => {
    await testState.latestChatEditorProps!.onSubmit('/artifacts');
  });
  await flush();
}

it('opens the existing library from the composer without creating a chat or sending a prompt', async () => {
  const { container, rerender } = renderApp();
  await flush();
  expect(offered()).toBe(false);
  await submit();
  const page = () =>
    container.querySelector('[data-testid="artifacts-library-page"]');
  expect(page()).toBeNull();
  enableLibrary();
  rerender();
  await flush();
  expect(offered()).toBe(true);
  await submit();
  expect(page()).not.toBeNull();
  expect(mockSessionActions.createSession).not.toHaveBeenCalled();
  expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
});

it('keeps /artifacts out of standalone sessions', async () => {
  enableLibrary();
  mockConnection.sessionContext = { kind: 'standalone' };
  const { container } = renderApp();
  await flush();
  expect(offered()).toBe(false);
  await submit();
  expect(
    container.querySelector('[data-testid="artifacts-library-page"]'),
  ).toBeNull();
  expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
});

it('does not intercept a skill named artifacts', async () => {
  enableLibrary();
  mockConnection.commands = [
    { name: 'artifacts', source: 'skill', description: 'Custom artifacts' },
  ];
  mockConnection.skills = ['artifacts'];
  const { container } = renderApp();
  await flush();
  await submit();
  expect(
    container.querySelector('[data-testid="artifacts-library-page"]'),
  ).toBeNull();
  await vi.waitFor(() =>
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
  );
});

it('restores the local command when the workspace no longer lists a stale skill', async () => {
  enableLibrary();
  mockConnection.sessionId = undefined;
  mockConnection.commands = [
    { name: 'artifacts', displayCategory: 'skill', description: 'Old skill' },
  ];
  mockConnection.skills = ['artifacts'];
  mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({ skills: [] });
  const { container } = renderApp();
  await flush();
  await openComposerSkills();
  await flush();
  expect(offered()).toBe(true);
  await submit();
  expect(
    container.querySelector('[data-testid="artifacts-library-page"]'),
  ).not.toBeNull();
  expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
});

it('keeps attachments in the draft instead of navigating or sending them', async () => {
  enableLibrary();
  const { container } = renderApp();
  await flush();
  await act(async () => {
    expect(
      await testState.latestChatEditorProps!.onSubmit(
        '/artifacts',
        [],
        [{ name: 'draft.txt', media_type: 'text/plain', text: 'draft' }],
      ),
    ).toBe(false);
  });
  expect(
    container.querySelector('[data-testid="artifacts-library-page"]'),
  ).toBeNull();
  expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
});
