/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BridgeSessionTranscriptPage,
  BridgeSessionTranscriptPageRequest,
} from './bridgeTypes.js';
import { RequestError } from '@agentclientprotocol/sdk';
import { BridgeTimeoutError, SERVE_STATUS_EXT_METHODS } from './status.js';
import { withTimeout } from './with-timeout.js';

/**
 * The daemon-local transcript read initializes a replay `Config` and touches
 * the workspace filesystem, so it needs the same bound as the channel path it
 * replaces; a stalled mount must not pin the request forever. Expiry surfaces
 * as an unavailable snapshot so the client re-anchors instead of seeing a
 * missing session.
 */
export async function readLocalTranscriptPageBounded(
  read: (
    req: BridgeSessionTranscriptPageRequest,
    options: { shouldFinalizeDangling: () => boolean },
  ) => Promise<BridgeSessionTranscriptPage>,
  req: BridgeSessionTranscriptPageRequest,
  shouldFinalizeDangling: () => boolean,
  timeoutMs: number,
): Promise<BridgeSessionTranscriptPage> {
  try {
    return await withTimeout(
      read(req, { shouldFinalizeDangling }),
      timeoutMs,
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    );
  } catch (err) {
    if (err instanceof BridgeTimeoutError) {
      throw new RequestError(
        -32010,
        `Transcript snapshot is unavailable for session ${req.sessionId}`,
        {
          errorKind: 'transcript_snapshot_unavailable',
          sessionId: req.sessionId,
        },
      );
    }
    throw err;
  }
}
