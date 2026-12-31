/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type {
  DaemonCapabilities,
  DaemonSessionClient,
} from '@qwen-code/sdk/daemon';
import { markNoticeDispatched } from './actions.js';
import { isRetainedWorktreeLoadError } from './httpErrors.js';
import type {
  DaemonConnectionState,
  DaemonProductSessionContext,
} from './types.js';

export type RetainedWorktreeTarget = NonNullable<
  DaemonConnectionState['retainedWorktree']
>;

export type RetainedWorktreeResolution = 'none' | 'stale' | 'park';

export function createRetainedWorktreeTracker(
  pendingSessionLoadIdRef: MutableRefObject<number>,
  sessionRef: MutableRefObject<DaemonSessionClient | undefined>,
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
) {
  const loadGeneration = pendingSessionLoadIdRef.current;
  let workspaceLoad: RetainedWorktreeTarget | undefined;
  let parkedTarget: RetainedWorktreeTarget | undefined;

  return {
    track(
      context: DaemonProductSessionContext | undefined,
      sessionId: string,
    ): void {
      workspaceLoad =
        context?.kind === 'workspace'
          ? { sessionId, workspaceCwd: context.cwd }
          : undefined;
    },
    clear(): void {
      workspaceLoad = undefined;
    },
    resolve(
      error: unknown,
      pendingLoadContextMatches: boolean,
      pendingLoadSessionId: string | undefined,
    ): RetainedWorktreeResolution {
      parkedTarget = undefined;
      if (
        !workspaceLoad ||
        !isRetainedWorktreeLoadError(error, workspaceLoad.sessionId)
      ) {
        return 'none';
      }
      if (
        pendingSessionLoadIdRef.current !== loadGeneration ||
        !pendingLoadContextMatches ||
        (pendingLoadSessionId !== undefined &&
          pendingLoadSessionId !== workspaceLoad.sessionId)
      ) {
        return 'stale';
      }
      parkedTarget = workspaceLoad;
      return 'park';
    },
    formatRejection(error: unknown): unknown {
      return parkedTarget && error instanceof Error
        ? markNoticeDispatched(error)
        : error;
    },
    park(
      runnerSession: DaemonSessionClient | undefined,
      preservingTranscriptDuringLoad: boolean,
      capabilities: DaemonCapabilities | undefined,
      error: string,
      errorStatus: number | undefined,
    ): void {
      const target = parkedTarget;
      if (!target) return;
      if (
        preservingTranscriptDuringLoad &&
        sessionRef.current === runnerSession
      ) {
        void runnerSession?.detach().catch(() => {});
      }
      sessionRef.current = undefined;
      setConnection((current) => ({
        ...current,
        ...target,
        sessionContext: {
          kind: 'workspace',
          cwd: target.workspaceCwd,
        },
        status: 'error',
        retainedWorktree: target,
        capabilities,
        error,
        errorStatus,
        loadingTranscript: undefined,
        catchingUp: undefined,
        transcriptTooLarge: undefined,
      }));
    },
  };
}
