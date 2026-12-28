/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeOptions } from '../bridgeOptions.js';
import { PromptDeadlineExceededError } from '../bridgeErrors.js';
import { writeStderrLine } from '../internal/stderrLine.js';
import { beginOutputDiscovery } from './output-discovery.js';
import type {
  SessionArtifactChange,
  SessionArtifactStore,
} from './sessionArtifacts.js';

interface OutputSession {
  sessionId: string;
  workspaceCwd: string;
  effectiveCwd: string;
  artifactWorkspaceCwd: string;
  artifacts: SessionArtifactStore;
  prepareArtifactWorkspace?: unknown;
  backgroundTurn?: unknown;
}

export async function prepareOutputTurn(
  config: NonNullable<BridgeOptions['artifactDiscovery']>,
  entry: OutputSession,
  sessions: ReadonlyMap<string, OutputSession>,
  signal: AbortSignal,
  deadline?: Promise<never>,
) {
  const { sessionId, workspaceCwd, artifacts } = entry;
  const { directory = 'artifacts', scope = 'session' } = config;
  if (scope !== 'session' && scope !== 'workspace') return;
  const eligible = () => {
    if (
      signal.aborted ||
      sessions.get(sessionId) !== entry ||
      entry.prepareArtifactWorkspace ||
      entry.backgroundTurn ||
      entry.artifacts !== artifacts ||
      entry.artifactWorkspaceCwd !== workspaceCwd ||
      entry.effectiveCwd !== workspaceCwd
    )
      return false;
    // Workspace mode is an explicit host guarantee of exclusive ownership.
    // Refuse a known conflict even when the other session is idle.
    if (scope === 'workspace') {
      for (const other of sessions.values()) {
        if (
          other !== entry &&
          (other.workspaceCwd === workspaceCwd ||
            other.effectiveCwd === workspaceCwd ||
            other.artifactWorkspaceCwd === workspaceCwd)
        )
          return false;
      }
    }
    return true;
  };
  if (!eligible()) return;
  const withinDeadline = <T>(task: Promise<T>) =>
    deadline ? Promise.race([task, deadline]) : task;
  const compare = await withinDeadline(
    beginOutputDiscovery(
      workspaceCwd,
      directory,
      scope === 'session' ? sessionId : null,
    ).catch(() => undefined),
  );
  if (!compare || !eligible()) return;

  return async <T extends { stopReason?: string }>(
    rpc: Promise<T>,
    promptId: string,
    terminal: () => boolean,
    publish: (changes: SessionArtifactChange[]) => void,
  ) => {
    const current = () => !terminal() && eligible();
    const untrack = artifacts.discovery.track();
    try {
      const response = await rpc;
      if (response.stopReason !== 'end_turn' || !current()) return response;
      try {
        const files = await withinDeadline(compare(promptId));
        if (files.length && current()) {
          const result = await withinDeadline(
            artifacts.upsertMany(files, { discovery: current }),
          );
          if (current()) publish(result.changes);
        }
      } catch {
        if (signal.reason instanceof PromptDeadlineExceededError)
          throw signal.reason;
        writeStderrLine('[artifacts] skipped session output discovery');
      }
      return response;
    } finally {
      untrack();
    }
  };
}
