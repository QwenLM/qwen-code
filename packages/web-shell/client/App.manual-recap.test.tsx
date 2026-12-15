// @vitest-environment jsdom
import { act } from 'react';
import { expect, it } from 'vitest';
import {
  clickSubmit,
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
  visibleRecapTexts,
} from './test/app-fixture';

it.each([
  [undefined, 'No recap available.'],
  ['insufficient_context', 'Not enough conversation context for a recap yet.'],
  ['model_unavailable', 'The recap model is unavailable.'],
  ['generation_failed', 'Failed to generate recap'],
  ['cancelled', 'Recap cancelled.'],
])(
  'shows the manual recap result for outcome %s',
  async (outcome, expected) => {
    const { container } = renderApp();
    await flush();
    mockSessionActions.recapSession.mockResolvedValueOnce({
      sessionId: 'session-1',
      recap: null,
      ...(outcome ? { outcome } : {}),
    });
    testState.prompt = '/recap';
    await clickSubmit(container);
    await flush();
    expect(visibleRecapTexts()).toEqual([expected]);
    expect(mockSessionActions.recapSession).toHaveBeenCalledOnce();
  },
);

it('does not attach another session’s recap to the current turn', async () => {
  const { container } = renderApp();
  await flush();
  mockSessionActions.recapSession.mockResolvedValueOnce({
    sessionId: 'other',
    recap: 'Unrelated summary',
  });
  testState.prompt = '/recap';
  await clickSubmit(container);
  await flush();
  expect(visibleRecapTexts()).toEqual(['No recap available.']);
});

it('ignores a late manual failure after a newer success', async () => {
  const first = deferred<{ sessionId: string; recap: null }>();
  const { container } = renderApp();
  await flush();
  mockSessionActions.recapSession
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ sessionId: 'session-1', recap: 'New summary' });
  testState.prompt = '/recap';
  await clickSubmit(container);
  testState.prompt = '/recap';
  await clickSubmit(container);
  await act(async () => {
    first.reject(new Error('old failure'));
    await first.promise.catch(() => undefined);
  });
  expect(mockSessionActions.recapSession).toHaveBeenCalledTimes(2);
  expect(visibleRecapTexts()).toEqual(['New summary']);
});

it('shows the loading card and clears it when the request fails', async () => {
  const pending = deferred<{ sessionId: string; recap: null }>();
  mockSessionActions.recapSession.mockReturnValueOnce(pending.promise);
  const { container } = renderApp();
  await flush();
  testState.prompt = '/recap';
  await clickSubmit(container);
  await flush();
  expect(visibleRecapTexts()).toEqual(['Generating recap...']);
  await act(async () => {
    pending.reject(new Error('failed'));
    await pending.promise.catch(() => undefined);
  });
  expect(visibleRecapTexts()).toEqual([]);
});

it('drops a manual result that resolves after switching sessions', async () => {
  const pending = deferred<{ sessionId: string; recap: string }>();
  mockSessionActions.recapSession.mockReturnValueOnce(pending.promise);
  const { container, rerender } = renderApp();
  await flush();
  testState.prompt = '/recap';
  await clickSubmit(container);
  await flush();
  testState.ownerVersion++;
  mockConnection.sessionId = 'session-2';
  rerender();
  await act(async () => {
    pending.resolve({ sessionId: 'session-1', recap: 'Stale summary' });
    await pending.promise;
  });
  expect(visibleRecapTexts()).toEqual([]);
});
