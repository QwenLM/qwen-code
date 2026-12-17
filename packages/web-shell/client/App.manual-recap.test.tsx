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

it('binds the card to the turn present at submission', async () => {
  testState.messages = [
    { role: 'user', id: 'u', content: 'First' },
    { role: 'assistant', id: 'a', content: 'Next: check' },
  ];
  const pending = deferred<{ sessionId: string; recap: string }>();
  const { container, rerender } = renderApp();
  await flush();
  mockSessionActions.recapSession.mockReturnValueOnce(pending.promise);
  testState.prompt = '/recap';
  await clickSubmit(container);
  testState.messages = [
    ...testState.messages,
    { role: 'user', id: 'u2', content: 'Second' },
  ];
  rerender();
  await flush();
  expect(testState.latestMessageListProps?.messages).toContainEqual(
    expect.objectContaining({ content: 'Second' }),
  );
  await act(async () => {
    pending.resolve({ sessionId: 'session-1', recap: 'Summary' });
    await pending.promise;
  });
  expect(testState.latestMessageListProps?.messages).toContainEqual(
    expect.objectContaining({
      content: 'Summary',
      data: expect.objectContaining({
        evidence: expect.objectContaining({
          goal: 'First',
          answerId: 'a',
          next: 'check',
        }),
      }),
    }),
  );
});

it.each([null, '  '])(
  'does not guess why the recap is unavailable (%s)',
  async (recap) => {
    const { container } = renderApp();
    await flush();
    mockSessionActions.recapSession.mockResolvedValueOnce({
      sessionId: 'session-1',
      recap,
    });
    testState.prompt = '/recap';
    await clickSubmit(container);
    await flush();
    expect(visibleRecapTexts()).toEqual(['No recap available.']);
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
  await flush();
  testState.ownerVersion++;
  mockConnection.sessionId = 'session-1';
  rerender();
  await flush();
  await act(async () => {
    pending.resolve({ sessionId: 'session-1', recap: 'Stale summary' });
    await pending.promise;
  });
  expect(visibleRecapTexts()).toEqual([]);
});
