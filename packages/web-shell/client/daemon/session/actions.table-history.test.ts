import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import { expect, it, vi } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

it.each(['sendPrompt', 'submitPrompt', 'sendDetachedPrompt'] as const)(
  'keeps table snapshots in the %s payload but out of workspace history',
  async (method) => {
    const session = createMockSession('session-a');
    const { actions } = createActionsHarness({ session });
    const text = 'sample';
    const inputAnnotations = [
      {
        type: 'reference' as const,
        text,
        start: 0,
        end: text.length,
        reference: { id: 'selection', kind: 'table-selection' },
      },
    ];
    const options = { submittedPrompt: text, inputAnnotations };
    const pending =
      method === 'sendDetachedPrompt'
        ? actions.sendDetachedPrompt(
            session as unknown as DaemonSessionClient,
            text,
            options,
          )
        : actions[method](text, options);
    await vi.waitFor(() => expect(session.submitPrompt).toHaveBeenCalled());
    expect(session.submitPrompt.mock.calls[0][0]).toMatchObject({
      prompt: [{ type: 'text', text }],
      _meta: { 'qwen.submittedPrompt': text, inputAnnotations },
      suppressInputHistory: true,
    });
    if (method === 'sendPrompt') await actions.cancel();
    await pending;
  },
);

it('keeps ordinary file references eligible for workspace history', async () => {
  const session = createMockSession('session-a');
  const { actions } = createActionsHarness({ session });
  const text = '@report.csv';
  await actions.submitPrompt(text, {
    submittedPrompt: text,
    inputAnnotations: [
      {
        type: 'reference',
        text,
        start: 0,
        end: text.length,
        reference: { id: 'report.csv', kind: 'file' },
      },
    ],
  });
  expect(session.submitPrompt.mock.calls[0][0]).not.toHaveProperty(
    'suppressInputHistory',
  );
});
