/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DaemonSessionClient,
  type DaemonClient,
  type PromptContentBlock,
} from '@qwen-code/sdk/daemon';
import type { AutofixPrInSessionRequest } from './AutofixPrContext';

/**
 * Dispatches a `/autofix-pr …` slash prompt to an existing session without
 * loading it into the foreground connection or switching the current view.
 * The detached client is released after admission; the daemon keeps running
 * the turn.
 */
export async function startDetachedAutofixPrompt(
  client: DaemonClient,
  request: AutofixPrInSessionRequest,
): Promise<void> {
  const session = await DaemonSessionClient.resume(client, request.sessionId, {
    ...(request.workspaceCwd ? { workspaceCwd: request.workspaceCwd } : {}),
  });
  try {
    const prompt: PromptContentBlock[] = [
      { type: 'text', text: request.prompt },
    ];
    await session.submitPrompt({ prompt });
  } finally {
    await session.detach().catch(() => undefined);
  }
}
