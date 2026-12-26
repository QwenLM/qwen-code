/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import { buildSwarmTabId } from './swarm-helpers';
import type { SwarmSnapshotResponse } from './swarm-types';

export type ParsedWebShellSwarmCommand =
  | { kind: 'start'; goal: string }
  | { kind: 'board' }
  | { kind: 'stop' };

export function parseWebShellSwarmCommand(
  rawText: string,
): ParsedWebShellSwarmCommand | null {
  const trimmed = rawText.trim();
  if (!/^\/swarm(?:\s|$)/i.test(trimmed)) return null;
  const rest = trimmed.slice('/swarm'.length).trim();
  if (!rest) return { kind: 'board' };
  const [head = '', ...tail] = rest.split(/\s+/);
  const keyword = head.toLowerCase();
  if (tail.length === 0) {
    if (keyword === 'board' || keyword === 'status') return { kind: 'board' };
    if (keyword === 'stop') return { kind: 'stop' };
  }
  return { kind: 'start', goal: rest };
}

export interface HandleWebShellSwarmCommandOptions {
  text: string;
  sessionId?: string;
  workspaceCwd?: string;
  getSwarm: () => Promise<SwarmSnapshotResponse>;
  activateSwarm?: (request: {
    title?: string;
    goal?: string;
  }) => Promise<SwarmSnapshotResponse>;
  stopSwarm?: () => Promise<{ stopped: boolean }>;
  onOpenSwarm: (request: TurnOutputOpenRequest) => void;
  pushToast: (
    kind: 'info' | 'warning' | 'error' | 'success',
    msg: string,
  ) => void;
}

/**
 * Handles `/swarm <goal>`, `/swarm board`, and `/swarm stop` directly from the
 * Web Shell composer against the daemon Swarm HTTP routes without touching
 * `packages/core`, `packages/cli`, `packages/qwen`, or `packages/harness`.
 */
export function handleWebShellSwarmCommand(
  opts: HandleWebShellSwarmCommandOptions,
): boolean {
  const parsed = parseWebShellSwarmCommand(opts.text);
  if (!parsed) return false;

  if (!opts.sessionId) {
    opts.pushToast('warning', 'Connect to a session before using /swarm.');
    return true;
  }

  const openFromSnapshot = (snap: SwarmSnapshotResponse) => {
    if (snap.state === 'not_found' || snap.unchanged || !snap.swarm) {
      opts.pushToast(
        'info',
        'No active Swarm in this session. Start one with /swarm <goal>.',
      );
      return;
    }
    opts.onOpenSwarm({
      id: buildSwarmTabId(opts.sessionId ?? '', snap.swarm.swarmId),
      kind: 'swarm',
      title: snap.swarm.title || snap.swarm.swarmId,
      turnId: `swarm-cmd-${Date.now()}`,
      swarmId: snap.swarm.swarmId,
      createdAt: snap.swarm.createdAt,
      ...(opts.workspaceCwd ? { workspaceCwd: opts.workspaceCwd } : {}),
    });
  };

  if (parsed.kind === 'board') {
    void opts
      .getSwarm()
      .then(openFromSnapshot)
      .catch((err) => {
        opts.pushToast(
          'error',
          err instanceof Error ? err.message : String(err),
        );
      });
    return true;
  }

  if (parsed.kind === 'stop') {
    if (!opts.stopSwarm) {
      opts.pushToast('warning', 'Swarm stop is unavailable on this daemon.');
      return true;
    }
    void opts
      .stopSwarm()
      .then((res) => {
        opts.pushToast(
          'info',
          res.stopped
            ? 'Swarm stopped and active workers cleaned up.'
            : 'No active Swarm to stop.',
        );
      })
      .catch((err) => {
        opts.pushToast(
          'error',
          err instanceof Error ? err.message : String(err),
        );
      });
    return true;
  }

  if (!opts.activateSwarm) {
    opts.pushToast(
      'warning',
      'Swarm activation is unavailable on this daemon.',
    );
    return true;
  }

  const title = parsed.goal.replace(/\s+/g, ' ').trim().slice(0, 60);
  void opts
    .activateSwarm({ title, goal: parsed.goal })
    .then((snap) => {
      openFromSnapshot(snap);
    })
    .catch((err) => {
      opts.pushToast('error', err instanceof Error ? err.message : String(err));
    });
  return true;
}
