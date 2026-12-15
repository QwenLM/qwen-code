// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  testState,
  renderApp,
  flush,
  clickSubmit,
  makePendingPermissionBlock,
} from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act } from 'react';

describe('Deferred approval mode', () => {
  it('stages approval mode per session without immediate write and applies on next prompt', async () => {
    mockConnection.sessionId = 'session-a';
    mockConnection.currentMode = 'default';
    testState.blocks = [
      makePendingPermissionBlock({
        toolName: 'write_file',
        kind: 'edit',
        options: [
          {
            optionId: 'proceed_once',
            label: 'Allow',
            raw: { kind: 'allow_once' },
          },
        ],
      }),
    ];
    const { container, rerender } = renderApp();
    await flush();

    // Consecutive switches keep the latest choice without calling
    // setApprovalMode or auto-approving the pending tool call.
    act(() => {
      testState.latestChatEditorProps?.onSelectMode?.('auto-edit');
      testState.latestChatEditorProps?.onSelectMode?.('yolo');
    });
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
    expect(testState.latestChatEditorProps?.modePendingNextPrompt).toBe(true);

    // Switching to another session keeps staged selections isolated.
    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-b';
      mockConnection.currentMode = 'auto';
      rerender();
    });
    await flush();
    expect(testState.latestChatEditorProps?.currentMode).toBe('auto');
    expect(testState.latestChatEditorProps?.modePendingNextPrompt).toBe(false);

    // Returning to the original session restores its staged selection.
    act(() => {
      testState.ownerVersion += 1;
      mockConnection.sessionId = 'session-a';
      mockConnection.currentMode = 'default';
      rerender();
    });
    await flush();
    expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
    expect(testState.latestChatEditorProps?.modePendingNextPrompt).toBe(true);

    // If applying the mode fails before confirmation, retain the staged choice.
    mockSessionActions.sendPrompt.mockRejectedValueOnce(
      new Error('Set approval mode failed: SESSION_BUSY'),
    );
    testState.prompt = 'retry me';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      'retry me',
      expect.objectContaining({
        approvalMode: 'yolo',
        planMode: false,
        onApprovalModeApplied: expect.any(Function),
      }),
    );
    expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
    expect(testState.latestChatEditorProps?.modePendingNextPrompt).toBe(true);

    // Server confirmation clears the pending indicator.
    mockSessionActions.sendPrompt.mockImplementationOnce(
      async (_prompt, options) => {
        options?.onApprovalModeApplied?.({ mode: 'yolo' });
        mockConnection.currentMode = 'yolo';
      },
    );
    testState.prompt = 'second try';
    await clickSubmit(container);
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
    expect(testState.latestChatEditorProps?.modePendingNextPrompt).toBe(false);
  });
});
