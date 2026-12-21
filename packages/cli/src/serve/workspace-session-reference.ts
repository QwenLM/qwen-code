/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeOptions } from '@qwen-code/acp-bridge/bridgeOptions';
import {
  MAX_SESSION_REFERENCE_CURSOR_LENGTH,
  SessionReferenceService,
} from '@qwen-code/qwen-code-core/services/session-reference-service.js';
import { parseCallerSuppliedSessionId } from '@qwen-code/serve/support/config/session-id.js';
import { isWorkspaceSession } from '@qwen-code/serve/support/runtime/live-session-source.js';
import { isBridgeSessionRetirementFenced } from './server/session-list.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from './workspace-runtime-storage.js';

type Handler = NonNullable<BridgeOptions['onSessionReference']>;

export async function readWorkspaceSessionReference(
  registry: WorkspaceRegistry,
  receiver: WorkspaceRuntime,
  { sessionId, workspaceGeneration, cursor }: Parameters<Handler>[0],
): ReturnType<Handler> {
  const parsed = parseCallerSuppliedSessionId(sessionId);
  if (
    parsed.kind !== 'valid' ||
    (cursor !== undefined &&
      (workspaceGeneration === undefined ||
        typeof cursor !== 'string' ||
        cursor.length > MAX_SESSION_REFERENCE_CURSOR_LENGTH))
  ) {
    return;
  }
  const id = parsed.sessionId;
  const generation = (runtime: WorkspaceRuntime) => {
    const entry = registry.getEntryByWorkspaceId(runtime.workspaceId);
    if (
      entry?.state === 'active' &&
      entry.current?.runtime === runtime &&
      !entry.current.guard.closed &&
      runtime.trusted &&
      !runtime.routeFileSystemFactory.sshWorkspace &&
      runtime.provenance !== 'managed-scratch'
    ) {
      return entry.current.guard.id;
    }
    return undefined;
  };
  const caller = generation(receiver);
  if (!caller) return;
  // A local session can be absent from the active catalog while archived,
  // retiring or not yet flushed. Its ID must not resolve to a different owner.
  if (
    workspaceGeneration === undefined &&
    (receiver.bridge.hasSessionOrPendingRegistration(id) ||
      isBridgeSessionRetirementFenced(receiver.bridge, id) ||
      (await createWorkspaceRuntimeSessionService(
        receiver,
      ).getMaintainableSessionLocation(id)) !== undefined)
  ) {
    return;
  }

  const signal = new AbortController().signal;
  let match:
    | { workspaceGeneration: string; current: () => boolean }
    | undefined;
  for (const source of registry.list()) {
    if (source === receiver) continue;
    const owner = generation(source);
    if (
      !owner ||
      (workspaceGeneration !== undefined && owner !== workspaceGeneration)
    ) {
      continue;
    }
    const current = () =>
      generation(receiver) === caller &&
      generation(source) === owner &&
      !isBridgeSessionRetirementFenced(source.bridge, id);
    if (!current()) continue;
    const service = createWorkspaceRuntimeSessionService(source);
    const eligible = async () => {
      const metadata = await service.readSessionReferenceSource(id, signal);
      return metadata !== undefined && isWorkspaceSession(metadata);
    };
    if (!(await eligible()) || !current()) continue;
    if (workspaceGeneration !== undefined) {
      const page = await new SessionReferenceService(service).readPage(
        id,
        cursor,
        signal,
      );
      return current() && (await eligible()) && current() ? page : undefined;
    }
    if (match) return;
    match = { workspaceGeneration: owner, current };
  }
  return match?.current()
    ? { workspaceGeneration: match.workspaceGeneration }
    : undefined;
}
