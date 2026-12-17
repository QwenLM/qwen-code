import { expect, it, vi } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

it.each(['sendPrompt', 'submitPrompt'] as const)(
  'uses the persisted label for an image-only turn through %s',
  async (method) => {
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
    const pending = actions[method]('', {
      images: [{ data: 'AQID', mimeType: 'image/png' }],
    });
    await vi.waitFor(() => expect(onPromptAdmitted).toHaveBeenCalledOnce());
    if (method === 'sendPrompt') await actions.cancel();
    await pending;
    expect(onPromptAdmitted).toHaveBeenCalledWith(
      session,
      expect.objectContaining({ label: 'Prompt' }),
    );
  },
);
