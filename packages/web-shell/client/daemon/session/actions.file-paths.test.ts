/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

it('only requests paths for picked files when mixed with folded text', async () => {
  const session = createMockSession('session-a');
  const { actions } = createActionsHarness({
    session,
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
  await actions.submitPrompt('check', {
    files: [
      {
        name: 'notes.txt',
        data: new Blob(['hello']),
        media_type: 'text/plain',
      },
      { name: 'paste.txt', text: 'hello', media_type: 'text/plain' },
    ],
  });
  expect(session.submitPrompt.mock.calls[0]?.[0].prompt).toEqual([
    expect.objectContaining({ type: 'text' }),
    {
      type: 'resource',
      attachmentId: 'notes.txt',
      mimeType: 'text/plain',
      size: 5,
      pathOnly: true,
    },
    {
      type: 'resource',
      attachmentId: 'paste.txt',
      mimeType: 'text/plain',
      size: 5,
    },
  ]);
});
