/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { backgroundTurnContext } from '@qwen-code/qwen-code-core/utils/background-turn-context.js';
import { promptIdContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import { emitHookArtifactsNotification } from './session-hook-artifacts.js';

it('sends the admitted ID for a background tool hook, apart from its history key', async () => {
  const client = { extNotification: vi.fn().mockResolvedValue(undefined) };
  await backgroundTurnContext.run(
    {
      sessionId: 'session',
      turn: {
        turnId: 'daemon-bg',
        taskId: 'watch',
        kind: 'monitor',
        startedAt: 0,
      },
      active: true,
    },
    () =>
      promptIdContext.run('session########1', () =>
        emitHookArtifactsNotification(client, 'session', {
          hookEventName: 'PostToolUse',
          artifacts: [{ title: 'Report', workspacePath: 'report.md' }],
        }),
      ),
  );
  expect(client.extNotification).toHaveBeenCalledWith(
    'qwen/notify/session/artifact-event',
    expect.objectContaining({
      sessionId: 'session',
      daemonPromptId: 'daemon-bg',
      promptId: 'session########1',
    }),
  );
});
