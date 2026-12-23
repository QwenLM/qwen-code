import { expect, it, vi } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

for (const method of ['sendPrompt', 'submitPrompt'] as const) {
  it.each([
    {
      kind: 'image',
      text: '',
      attachments: { images: [{ data: 'AQID', mimeType: 'image/png' }] },
    },
    {
      kind: 'file',
      text: '  \t ',
      attachments: {
        files: [{ name: 'notes.txt', text: 'hello', media_type: 'text/plain' }],
      },
    },
  ])(
    `uses the persisted label for a $kind-only turn through ${method}`,
    async ({ attachments, text }) => {
      const session = createMockSession('session-a');
      const onPromptAdmitted = vi.fn();
      const { actions } = createActionsHarness({
        session,
        onPromptAdmitted,
        connection: {
          status: 'connected',
          workspaceCwd: '/workspace',
          capabilities: {
            v: 1,
            mode: 'http-bridge',
            features: ['session_attachments'],
            modelServices: [],
          },
        },
      });
      const pending = actions[method](text, attachments);
      await vi.waitFor(() => expect(onPromptAdmitted).toHaveBeenCalledOnce());
      if (method === 'sendPrompt') await actions.cancel();
      await pending;
      expect(onPromptAdmitted).toHaveBeenCalledWith(
        session,
        expect.objectContaining({ label: 'Prompt' }),
      );
    },
  );
}
