// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import {
  editorClear,
  editorCommit,
  editorFocus,
  editorSaveDraftHistory,
  flush,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';

type ShellActions = {
  clientId?: string;
  onRerunCommand?: (command: string) => void;
  onEditCommand?: (command: string) => void;
};

function latestShellActions(): ShellActions | undefined {
  return (
    testState.latestMessageListProps as
      | ({ userShellActions?: ShellActions } & Record<string, unknown>)
      | null
  )?.userShellActions;
}

describe('App user shell card actions', () => {
  it('runs again directly without consuming the draft or attached image', async () => {
    renderApp();
    const actions = latestShellActions();
    expect(actions?.clientId).toBe('client-1');

    testState.prompt = 'unsent prompt';
    testState.promptImages = [
      { data: 'data:image/png;base64,AA==', media_type: 'image/png' },
    ];
    await act(async () => {
      actions?.onRerunCommand?.('make test');
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
      'make test',
    );
    expect(testState.prompt).toBe('unsent prompt');
    expect(testState.promptImages).toHaveLength(1);
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
  });

  it('saves the current draft to history before filling a command for editing', async () => {
    renderApp();
    const actions = latestShellActions();
    testState.prompt = 'unsent prompt';
    testState.promptImages = [
      { data: 'data:image/png;base64,AA==', media_type: 'image/png' },
    ];

    await act(async () => {
      actions?.onEditCommand?.('make test');
      await flush();
    });

    expect(editorSaveDraftHistory).toHaveBeenCalledOnce();
    expect(testState.prompt).toBe('!make test');
    expect(testState.promptImages).toHaveLength(1);
    expect(editorFocus).toHaveBeenCalledOnce();
    expect(editorCommit).not.toHaveBeenCalled();
  });
});
