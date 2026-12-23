// @vitest-environment jsdom
import { it, expect, vi } from 'vitest';
import { act } from 'react';
import {
  renderApp,
  flush,
  clickSubmit,
  testState,
  mockSessionActions,
} from './test/app-fixture';

it.each([undefined, 'goal_subscription_quota'])(
  'reports quota failure to the host and only retries ordinary prompts (code %s)',
  async (code) => {
    const onSessionChange = vi.fn();
    const { container, rerender } = renderApp({ onSessionChange });
    await flush();
    testState.prompt = 'previous user message';
    await clickSubmit(container);
    onSessionChange.mockClear();

    act(() => {
      testState.streamingState = 'responding';
      rerender({ onSessionChange });
    });
    act(() => {
      testState.blocks = [
        {
          kind: 'error',
          source: 'turn_error',
          id: 'quota-error',
          code,
          data: {
            subscriptionQuota: {
              type: 'subscription_quota',
              memberType: 'plus',
            },
          },
          text: 'credits exhausted',
        },
      ];
      testState.streamingState = 'idle';
      rerender({ onSessionChange });
    });

    expect(onSessionChange).toHaveBeenCalledWith({
      type: 'turn_complete',
      sessionId: 'session-1',
      error: expect.objectContaining({
        message: 'Turn error (block quota-error)',
      }),
    });
    expect(Boolean(container.querySelector('[data-testid="retry"]'))).toBe(
      !code,
    );
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }),
      );
      await Promise.resolve();
    });
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(code ? 1 : 2);
  },
);
