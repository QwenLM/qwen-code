// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import {
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';

describe('composer selection receipts', () => {
  it.each(['setModel', 'setReasoningEffort'] as const)(
    'confirms %s only for successful writes by the current owner',
    async (action) => {
      mockConnection.context = {
        v: 1,
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        state: {},
      };
      renderApp();
      await flush();
      const select = () =>
        action === 'setModel'
          ? testState.latestChatEditorProps?.onSelectModel?.('next-model')
          : testState.latestChatEditorProps?.onSelectReasoningEffort?.('low');
      await act(async () => {
        expect(await select()).toBe(true);
      });
      mockSessionActions[action].mockRejectedValueOnce(new Error('failed'));
      await act(async () => {
        expect(await select()).toBe(false);
      });
      const pending = deferred<void>();
      mockSessionActions[action].mockReturnValueOnce(pending.promise);
      await act(async () => {
        const receipt = select();
        testState.ownerVersion += 1;
        pending.resolve();
        expect(await receipt).toBe(false);
      });
    },
  );

  it('confirms draft choices only when the preview supports them', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.models = [
      {
        id: 'draft-model',
        label: 'Draft',
        reasoningPreview: {
          enabled: true,
          effort: 'high',
          efforts: ['low', 'high'],
          defaultEffort: 'high',
          canDisable: false,
        },
      },
    ];
    renderApp();
    await flush();
    act(() => {
      expect(
        testState.latestChatEditorProps?.onSelectModel?.('draft-model'),
      ).toBe(true);
    });
    act(() => {
      const select = testState.latestChatEditorProps?.onSelectReasoningEffort;
      expect(select?.('low')).toBe(true);
      expect(select?.('none')).toBe(false);
      expect(select?.('max')).toBe(false);
    });
    expect(testState.latestChatEditorProps?.reasoning?.effort).toBe('low');
    expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
  });
});
