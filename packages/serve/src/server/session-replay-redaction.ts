/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { omitSkillDetailsForSdkSurface } from '../skill-details-redaction.js';
import {
  redactWorkflowModeFromConfigOptions,
  redactWorkflowsFromAvailableCommandsEvent,
} from '../workflow-session-gate.js';

export interface SdkSurfaceReplayPayload {
  state?: unknown;
  compactedReplay?: BridgeEvent[];
  liveJournal?: BridgeEvent[];
  lifecycleReplay?: BridgeEvent[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function redactReplayEvent(
  event: BridgeEvent,
  workspaceTrusted: boolean,
): BridgeEvent {
  if (event.type !== 'session_update' || !isRecord(event.data)) return event;
  const rawUpdate = event.data['update'];
  const update = isRecord(rawUpdate) ? rawUpdate : event.data;
  const sessionUpdate = update['sessionUpdate'];

  if (sessionUpdate === 'available_commands_update') {
    const withoutSkills = omitSkillDetailsForSdkSurface(event);
    return workspaceTrusted
      ? withoutSkills
      : redactWorkflowsFromAvailableCommandsEvent(withoutSkills);
  }
  if (!workspaceTrusted && sessionUpdate === 'config_option_update') {
    return redactWorkflowsFromAvailableCommandsEvent(event);
  }
  return event;
}

function redactReplayArray(
  events: BridgeEvent[] | undefined,
  workspaceTrusted: boolean,
): BridgeEvent[] | undefined {
  if (!events || events.length === 0) return events;
  let copy: BridgeEvent[] | undefined;
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!;
    const redacted = redactReplayEvent(event, workspaceTrusted);
    if (redacted !== event) {
      if (copy === undefined) {
        copy = events.slice(0, index);
      }
      copy.push(redacted);
    } else if (copy !== undefined) {
      copy.push(event);
    }
  }
  return copy ?? events;
}

/**
 * Copy-on-write replay redactor for SDK/HTTP session responses.
 *
 * Strips internal skill details from `available_commands_update` frames and,
 * when `workspaceTrusted` is false, hides workflow commands and the
 * `workflow_mode` config option. When no frame or state field matches any
 * redaction rule, returns the input `session` and all replay arrays verbatim
 * without allocating copies.
 */
export function redactSdkSurfaceReplay<T extends SdkSurfaceReplayPayload>(
  session: T,
  workspaceTrusted: boolean,
): T {
  const nextState =
    !workspaceTrusted && isRecord(session.state)
      ? redactWorkflowModeFromConfigOptions(session.state)
      : session.state;
  const nextCompacted = redactReplayArray(
    session.compactedReplay,
    workspaceTrusted,
  );
  const nextLifecycle = redactReplayArray(
    session.lifecycleReplay,
    workspaceTrusted,
  );
  const nextJournal = redactReplayArray(session.liveJournal, workspaceTrusted);

  if (
    nextState === session.state &&
    nextCompacted === session.compactedReplay &&
    nextLifecycle === session.lifecycleReplay &&
    nextJournal === session.liveJournal
  ) {
    return session;
  }

  return {
    ...session,
    ...(nextState !== session.state ? { state: nextState } : {}),
    ...(nextCompacted !== session.compactedReplay
      ? { compactedReplay: nextCompacted }
      : {}),
    ...(nextLifecycle !== session.lifecycleReplay
      ? { lifecycleReplay: nextLifecycle }
      : {}),
    ...(nextJournal !== session.liveJournal
      ? { liveJournal: nextJournal }
      : {}),
  };
}
