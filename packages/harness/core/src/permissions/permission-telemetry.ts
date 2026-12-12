/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createAskMetricsStore, type AskMetricsStore } from './ask-handler/permission-ask-metrics.js';
import {
  createPermissionCheckSeqTracker,
  type PermissionCheckSeqTracker,
} from './permission-check-seq.js';

/**
 * Per-session permission telemetry state.
 *
 * Both members used to be module-level maps, and neither was safe once a process
 * served more than one session. The check sequence keyed itself by a composite
 * `sessionId\u241f toolCallId`, so it separated sessions but still shared one
 * eviction cap — a busy session could push out another's entry and make its next
 * recheck report sequence 1 again. The ask facts were worse: keyed by the bare
 * tool call id with no session in the key at all, so two sessions using the same
 * id shared one entry and whichever consumed it first emptied it for the other.
 *
 * Holding one tracker and one store per `Config` removes both problems: the key
 * is the bare tool call id, the cap is per session, and a session can no longer
 * read or consume facts recorded for another session's ask.
 *
 * Created eagerly with the config so the whole permission chain can take it as
 * a plain field rather than threading it through optional accessors.
 */
export class PermissionTelemetry {
  /** Numbers repeat checks on the same tool call within this session. */
  readonly checkSeq: PermissionCheckSeqTracker =
    createPermissionCheckSeqTracker();

  /** Ask-settlement facts the presenter records and telemetry consumes. */
  readonly askMetrics: AskMetricsStore = createAskMetricsStore();
}
