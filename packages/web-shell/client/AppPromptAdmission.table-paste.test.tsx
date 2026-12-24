// @vitest-environment jsdom
import { act } from 'react';
import { expect, it } from 'vitest';
import {
  clickSubmit,
  flush,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';

it('does not retry a failed prompt behind the table paste dialog', async () => {
  const { container, rerender } = renderApp({});
  await flush();
  testState.prompt = 'previous prompt';
  await clickSubmit(container);
  act(() => {
    testState.streamingState = 'responding';
    rerender({});
  });
  act(() => {
    testState.blocks = [
      { kind: 'error', source: 'turn_error', id: 'failed', text: 'error' },
    ];
    testState.streamingState = 'idle';
    rerender({});
  });
  expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
  const dialog = document.createElement('div');
  dialog.dataset.slot = 'dialog-content';
  dialog.dataset.state = 'open';
  document.body.append(dialog);
  const retry = () =>
    act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }),
      );
    });
  try {
    await retry();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    dialog.dataset.state = 'closed';
    await retry();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
  } finally {
    dialog.remove();
  }
});
