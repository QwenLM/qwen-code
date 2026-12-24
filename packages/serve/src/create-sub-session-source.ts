/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionSourceLocator } from '@qwen-code/qwen-code-core/services/session-sources.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { sessionSourceSessionsEnabled } from './capabilities.js';
import type { CreateSubSessionLauncherOptions } from './create-sub-session.js';
import type { LinkedLaunchEvent } from './daemon-link-client.js';

const log = createDebugLogger('SUB_SESSION');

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
  return {
    local(title: string, workspaceCwd: string, sessionId: string) {
      register(title, {
        type: 'session',
        scope: 'local',
        sessionId,
        workspaceCwd,
      });
    },
    remote(
      title: string,
      daemonLink: string,
      {
        sessionId,
        workspaceId,
        workspaceGeneration,
      }: Extract<LinkedLaunchEvent, { type: 'accepted' }>,
    ) {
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
