/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  sessionSourceSessionsEnabled,
  type SessionSourceLocator,
} from '@qwen-code/qwen-code-core/services/session-sources.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { CreateSubSessionLauncherOptions } from './create-sub-session.js';
import type { LinkedLaunchEvent } from './daemon-link-client.js';

const log = createDebugLogger('SUB_SESSION');

const CONFIRMED_FIRST_TURN_STOP_REASONS = new Set([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
]);

type NativeSession = Extract<
  SessionSourceLocator,
  { type: 'session'; scope: 'local' | 'remote' }
>;

export function createSessionSourceRegistrar(
  callerSessionId: string,
  {
    getBridge,
    isTrusted,
  }: Pick<CreateSubSessionLauncherOptions, 'getBridge' | 'isTrusted'>,
  signal: AbortSignal,
  track: (work: Promise<void>) => void,
) {
  const caller = getBridge();
  const persist = async (title: string, locator: NativeSession) => {
    if (
      !caller ||
      signal.aborted ||
      getBridge() !== caller ||
      isTrusted?.(caller) === false
    )
      return;
    await caller.registerSessionSource?.(callerSessionId, {
      title: title.replace(/[\p{Cc}\p{Cf}]/gu, '').trim() || locator.sessionId,
      locator,
      ...(locator.scope === 'remote'
        ? { description: locator.daemonLink }
        : {}),
      acceptedAt: new Date().toISOString(),
    });
  };
  const register = (title: string, locator: NativeSession) => {
    if (!sessionSourceSessionsEnabled()) return;
    track(
      persist(title, locator).catch((error: unknown) => {
        log.debug('sub-session: source registration failed', error);
      }),
    );
  };
  let receipt: Extract<LinkedLaunchEvent, { type: 'accepted' }> | undefined;
  let registered = false;
  return {
    local(title: string, workspaceCwd: string, sessionId: string) {
      register(title, {
        type: 'session',
        scope: 'local',
        sessionId,
        workspaceCwd,
      });
    },
    linked(
      event: LinkedLaunchEvent,
      title: string,
      daemonLink: string,
      sent: boolean,
    ) {
      if (registered) return;
      if (event.type === 'accepted') receipt ??= event;
      const confirmed =
        sent ||
        event.type === 'dispatched' ||
        (event.type === 'first_turn' &&
          CONFIRMED_FIRST_TURN_STOP_REASONS.has(event.stopReason)) ||
        (event.type === 'settled' && event.status === 'completed');
      // Older targets only confirm a first-turn write by returning a completed
      // first turn or a completed settlement after a first-turn timeout.
      if (!receipt || !confirmed) return;
      registered = true;
      const { sessionId, workspaceId, workspaceGeneration } = receipt;
      register(title, {
        type: 'session',
        scope: 'remote',
        daemonLink,
        sessionId,
        workspaceId,
        workspaceGeneration,
      });
    },
  };
}
