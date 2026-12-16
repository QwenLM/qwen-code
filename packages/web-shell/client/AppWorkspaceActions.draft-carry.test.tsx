// @vitest-environment jsdom
import {
  mockConnection,
  mockWorkspace,
  testState,
  editorCarryDraft,
  renderApp,
  flush,
} from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act } from 'react';

describe('App draft carry on composer scope change', () => {
  it('arms the draft carry before the composer scope changes', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    const scopeAtCall: (string | undefined)[] = [];
    editorCarryDraft.mockClear();
    editorCarryDraft.mockImplementation(async () => {
      scopeAtCall.push(testState.latestChatEditorProps?.selectedWorkspaceCwd);
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
      await Promise.resolve();
    });
    expect(editorCarryDraft).toHaveBeenCalledWith('/work/secondary');
    // Arm-before-switch: the composer still pointed at the old scope when the
    // carry was armed, otherwise the transfer effect would never match.
    expect(scopeAtCall).toHaveLength(1);
    expect(scopeAtCall[0]).not.toBe('/work/secondary');

    editorCarryDraft.mockClear();
    await act(async () => {
      testState.latestChatEditorProps?.onSelectStandaloneTarget?.();
      await Promise.resolve();
    });
    expect(editorCarryDraft).toHaveBeenCalledWith('standalone');
  });
});
