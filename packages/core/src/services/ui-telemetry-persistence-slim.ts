/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EVENT_API_RESPONSE, EVENT_TOOL_CALL } from '../telemetry/constants.js';
import type { HookLifecycleRecord } from '../telemetry/hook-lifecycle-contract.js';
import type { RequestLifecycleRecord } from '../telemetry/request-lifecycle.js';
import type { ToolLifecycleRecord } from '../telemetry/tool-lifecycle.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';

/**
 * The event shapes `ChatRecordingService.recordUiTelemetryEvent` persists as
 * `system:ui_telemetry` records.
 */
export type PersistableUiTelemetryEvent =
  | UiEvent
  | RequestLifecycleRecord
  | ToolLifecycleRecord
  | HookLifecycleRecord;

/**
 * Returns the copy of a UI telemetry event that is durable on disk, dropping
 * only payloads that are already persisted elsewhere and that no read-side
 * consumer reads back from the transcript.
 *
 * - `qwen-code.tool_call.function_args` duplicates the arguments already stored
 *   on the preceding `assistant` `functionCall` part. The usage replay
 *   (`UiTelemetryService`, Rust `usage.rs`), the ACP timing/trajectory replay
 *   (`transcript-replay.ts`), the turn/hook projections and the message-group
 *   deletion identity all read metrics/identity fields, never the arguments.
 * - `qwen-code.api_response.response_text` duplicates the reply already stored
 *   on the `assistant` message. The same consumers read token counts and
 *   timing, never the response body.
 *
 * Every other field — token counts, `duration_ms`, `started_at_ms`,
 * `execution_id`, `call_id`, `function_name`, `prompt_id`, `model`, `decision`,
 * `metadata` diff stats, subagent identity, and the whole of the
 * `request_lifecycle` / `tool_lifecycle` / `hook_lifecycle` contracts — is kept
 * byte-for-byte. Lifecycle events are returned unchanged.
 *
 * Pure: the input is never mutated, so the live in-memory event still feeds
 * OTel / RUM / the UI telemetry stream with its full payload. Only the
 * persisted mirror is slimmed.
 */
export function slimUiTelemetryEventForPersistence(
  uiEvent: PersistableUiTelemetryEvent,
): PersistableUiTelemetryEvent {
  const eventName = (uiEvent as { 'event.name'?: unknown })['event.name'];
  if (eventName === EVENT_TOOL_CALL) {
    const copy = { ...uiEvent } as Record<string, unknown>;
    delete copy['function_args'];
    // The omission is runtime-only: the stored payload type still names the
    // full event, and every reader treats the dropped field as absent-tolerant.
    return copy as unknown as PersistableUiTelemetryEvent;
  }
  if (eventName === EVENT_API_RESPONSE) {
    const copy = { ...uiEvent } as Record<string, unknown>;
    delete copy['response_text'];
    return copy as unknown as PersistableUiTelemetryEvent;
  }
  return uiEvent;
}
