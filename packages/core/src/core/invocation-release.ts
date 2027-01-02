/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AnyToolInvocation } from '../tools/tools.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('TOOL_SCHEDULER');

/**
 * Releases an invocation the scheduler lets go of. The release joins any
 * release still pending for the call, so the batch waits for every invocation
 * the call held, including one a replacement superseded.
 */
export function releaseInvocation(
  releases: Map<string, Promise<void>>,
  callId: string,
  invocation: AnyToolInvocation | undefined,
): void {
  if (!invocation?.release) return;
  const release = Promise.resolve()
    .then(() => invocation.release!())
    .catch((error: unknown) => {
      debugLogger.warn('Tool invocation resource cleanup failed:', error);
    });
  releases.set(
    callId,
    Promise.all([releases.get(callId), release]).then(() => undefined),
  );
}
