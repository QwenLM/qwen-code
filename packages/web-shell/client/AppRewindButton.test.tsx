// @vitest-environment jsdom
import {
  renderApp,
  flush,
  testState,
  mockSessionActions,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

type RewindListProps = {
  onRewindToUserMessage?: (messageId: string) => void;
  canRewindToUserMessage?: (messageId: string) => boolean;
};

function listProps(): RewindListProps {
  return (testState.latestMessageListProps ?? {}) as RewindListProps;
}

describe('App rewind-to-here button', () => {
  it('shows a toast instead of opening the dialog when the row stopped resolving', async () => {
    const onToast = vi.fn();
    testState.blocks = [
      { id: 'u1', kind: 'user', text: 'hi', promptId: 'daemon-1' },
    ];
    renderApp({ language: 'en', onToast });
    await flush();
    expect(listProps().canRewindToUserMessage?.('u1')).toBe(true);

    // A second row now shares the identity, so the click-time re-check fails.
    testState.blocks = [
      ...testState.blocks,
      { id: 'u2', kind: 'user', text: 'again', promptId: 'daemon-1' },
    ];
    await act(async () => {
      listProps().onRewindToUserMessage?.('u1');
    });
    await flush();

    expect(onToast).toHaveBeenCalledWith(
      'error',
      'This message has no rewind point.',
    );
    expect(testState.latestRewindDialogProps).toBeNull();
  });

  it('opens /rewind without the target a closed button dialog used', async () => {
    testState.blocks = [
      { id: 'u1', kind: 'user', text: 'hi', promptId: 'daemon-1' },
    ];
    renderApp({ language: 'en' });
    await flush();

    await act(async () => {
      listProps().onRewindToUserMessage?.('u1');
    });
    await flush();
    expect(testState.latestRewindDialogProps?.initialDaemonPromptId).toBe(
      'daemon-1',
    );

    await act(async () => {
      testState.latestRewindDialogProps?.onClose();
    });
    await flush();
    testState.latestRewindDialogProps = null;
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/rewind');
    });
    await flush();

    expect(testState.latestRewindDialogProps).not.toBeNull();
    expect(
      testState.latestRewindDialogProps?.initialDaemonPromptId,
    ).toBeUndefined();
  });

  it('offers no button on a row whose identity is duplicated from the start', async () => {
    testState.blocks = [
      { id: 'u1', kind: 'user', text: 'hi', promptId: 'daemon-1' },
      { id: 'u2', kind: 'user', text: 'again', promptId: 'daemon-1' },
    ];
    renderApp({ language: 'en' });
    await flush();

    expect(listProps().canRewindToUserMessage?.('u1')).toBe(false);
    expect(listProps().canRewindToUserMessage?.('u2')).toBe(false);
  });

  it('passes the file choice to the rewind and reports files it could not restore', async () => {
    const onToast = vi.fn();
    testState.blocks = [
      { id: 'u1', kind: 'user', text: 'hi', promptId: 'daemon-1' },
    ];
    renderApp({ language: 'en', onToast });
    await flush();
    await act(async () => {
      listProps().onRewindToUserMessage?.('u1');
    });
    await flush();

    mockSessionActions.rewindSession.mockResolvedValueOnce({
      rewound: true,
      targetTurnIndex: 0,
      filesChanged: ['src/a.ts', 'src/b.ts'],
      filesFailed: ['src/b.ts'],
    });
    await act(async () => {
      await testState.latestRewindDialogProps?.rewind('p1', {
        rewindFiles: true,
      });
    });

    expect(mockSessionActions.rewindSession).toHaveBeenCalledWith('p1', {
      rewindFiles: true,
    });
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'Rewound the conversation, but these files could not be restored: src/b.ts',
    );
  });
});
