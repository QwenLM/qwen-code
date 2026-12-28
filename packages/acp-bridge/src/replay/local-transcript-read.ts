/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BridgeSessionTranscriptPage,
  BridgeSessionTranscriptPageRequest,
} from '../bridgeTypes.js';
import { RequestError } from '@agentclientprotocol/sdk';
import { BridgeTimeoutError, SERVE_STATUS_EXT_METHODS } from '../status.js';
import { withTimeout } from '../utils/with-timeout.js';

/**
 * The daemon-local transcript read initializes a replay `Config` and touches
 * the workspace filesystem, so it needs the same bound as the channel path it
 * replaces; a stalled mount must not pin the request forever. Expiry surfaces
 * as an unavailable snapshot so the client re-anchors instead of seeing a
 * missing session.
 */
export type LocalTranscriptReader = (
  req: BridgeSessionTranscriptPageRequest,
  options: { shouldFinalizeDangling: () => boolean },
) => Promise<BridgeSessionTranscriptPage>;

/**
 * Binds the local-read decision to a session lookup so the control plane
 * only wires the lookup, the reader and the budget.
 */
export function createTranscriptPageReader(params: {
  lookup: (sessionId: string) =>
    | {
        promptActive?: boolean;
        goalTurnActive?: boolean;
        backgroundTurn?: unknown;
      }
    | undefined;
  readLocal: LocalTranscriptReader | undefined;
  viaChannel: (
    req: BridgeSessionTranscriptPageRequest,
  ) => Promise<BridgeSessionTranscriptPage>;
  timeoutMs: number;
}): (
  req: BridgeSessionTranscriptPageRequest,
) => Promise<BridgeSessionTranscriptPage> {
  return (req) =>
    requestSessionTranscriptPageWithLocalRead({
      req,
      readLocal: params.readLocal,
      isLive: (id) => params.lookup(id) !== undefined,
      isTurnActive: (id) => {
        const c = params.lookup(id);
        return !!(c?.promptActive || c?.goalTurnActive || c?.backgroundTurn);
      },
      viaChannel: params.viaChannel,
      timeoutMs: params.timeoutMs,
    });
}

/**
 * Serves a transcript page from the daemon-local reader when one is wired,
 * flushing the live child recorder first with the ~70-byte `flushOnly`
 * barrier so the page cannot miss records still buffered in the child.
 */
export async function requestSessionTranscriptPageWithLocalRead(params: {
  req: BridgeSessionTranscriptPageRequest;
  readLocal: LocalTranscriptReader | undefined;
  isLive: (sessionId: string) => boolean;
  isTurnActive: (sessionId: string) => boolean;
  viaChannel: (
    req: BridgeSessionTranscriptPageRequest,
  ) => Promise<BridgeSessionTranscriptPage>;
  timeoutMs: number;
}): Promise<BridgeSessionTranscriptPage> {
  const { req, readLocal } = params;
  if (!readLocal || req.flushOnly) return params.viaChannel(req);
  if (req.cursor === undefined && params.isLive(req.sessionId)) {
    try {
      await params.viaChannel({
        sessionId: req.sessionId,
        direction: 'backward',
        limit: 1,
        flushOnly: true,
      });
    } catch (err) {
      // A wedged child must not surface as an opaque internal error: the
      // barrier is a freshness step, so its expiry means the same
      // "re-anchor later" as an expired local read.
      if (err instanceof BridgeTimeoutError) {
        throw snapshotUnavailable(req.sessionId);
      }
      throw err;
    }
  }
  return readLocalTranscriptPageBounded(
    readLocal,
    req,
    () => !params.isTurnActive(req.sessionId),
    params.timeoutMs,
  );
}

export async function readLocalTranscriptPageBounded(
  read: LocalTranscriptReader,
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
      throw snapshotUnavailable(req.sessionId);
    }
    throw err;
  }
}

function snapshotUnavailable(sessionId: string): RequestError {
  return new RequestError(
    -32010,
    `Transcript snapshot is unavailable for session ${sessionId}`,
    {
      errorKind: 'transcript_snapshot_unavailable',
      sessionId,
    },
  );
}
