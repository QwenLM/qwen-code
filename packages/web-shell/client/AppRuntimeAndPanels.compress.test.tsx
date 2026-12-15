// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import {
  mockConnection,
  mockSessionActions,
  rawEnqueuePrompt,
  renderApp,
  flush,
  testState,
} from './test/app-fixture';

describe('App typed /compress fallback', () => {
  it('forwards typed /compress when context usage is disabled', async () => {
    mockSessionActions.sendPrompt.mockResolvedValue({ stopReason: 'end_turn' });
    renderApp({ backendCapabilities: { contextUsage: false } });
    await flush();
    await act(async () => {
      testState.latestChatEditorProps!.onSubmit('/compress');
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt.mock.calls.at(-1)![0]).toBe(
      '/compress',
    );
    expect(
      mockSessionActions.sendPrompt.mock.calls.at(-1)![1],
    ).not.toHaveProperty('suppressInputHistory');
  });

  it('queues typed /compress mid-turn when compression controls cannot run', async () => {
    mockConnection.commands = [
      { name: 'compress', description: '', source: 'builtin-command' },
    ];
    testState.streamingState = 'responding';
    renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps!.onSubmit('/compress');
      await Promise.resolve();
    });
    expect(rawEnqueuePrompt).toHaveBeenCalled();
    expect(rawEnqueuePrompt.mock.calls.at(-1)![0]).toBe('/compress');
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });
});
