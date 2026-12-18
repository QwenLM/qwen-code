/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import { vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { InboxPrEvidence, InboxSessionEvidence } from './cluster.js';
import type { TriageEvent } from './triage.js';

export const gh = (n: number) => `https://github.com/org/repo/pull/${n}`;
export const sig = () => new AbortController().signal;
export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const BASE_EVENT: TriageEvent = {
  id: 'e1',
  version: 'v1',
  kind: 'turn_completed',
  workspaceId: 'w1',
  sessionId: 's1',
  summary: 'Turn completed',
  occurredAt: 100,
};
export const mkEvent = (o: Partial<TriageEvent> = {}): TriageEvent => ({
  ...BASE_EVENT,
  ...o,
});

export const mkEv = (
  o: Partial<InboxSessionEvidence> = {},
): InboxSessionEvidence => ({
  workspaceId: 'w1',
  sessionId: 's1',
  state: 'idle',
  watching: false,
  ...o,
});

export const mkPr = (
  eventId: string,
  o: Partial<InboxPrEvidence> = {},
): InboxPrEvidence => ({ eventId, version: 'v1', status: 'human', ...o });

export const prEv = (
  sessionId: string,
  eventId: string,
  pr: Partial<InboxPrEvidence>,
  ev: Partial<InboxSessionEvidence> = {},
): InboxSessionEvidence => mkEv({ sessionId, ...ev, prs: [mkPr(eventId, pr)] });

const BASE_SUM: BridgeSessionSummary = {
  sessionId: 'sess-1',
  workspaceCwd: '/ws/a',
  createdAt: '2026-12-17T00:00:00.000Z',
  clientCount: 0,
  hasActivePrompt: false,
  pendingPromptCount: 0,
  activeWorkState: 'idle',
  hasRunningBackgroundTasks: false,
  isWaitingForPermission: false,
  isWaitingForUserQuestion: false,
  pendingInteractionCount: 0,
  hasTurnError: false,
};
export const mkSum = (o: Partial<BridgeSessionSummary> = {}) => ({
  ...BASE_SUM,
  ...o,
});

export function mkRt(
  o: {
    workspaceId?: string;
    workspaceCwd?: string;
    trusted?: boolean;
    primary?: boolean;
    provenance?: WorkspaceRuntime['provenance'];
    sessions?: BridgeSessionSummary[];
    bridge?: Partial<AcpSessionBridge>;
    generationGuard?: WorkspaceRuntime['generationGuard'];
  } = {},
): WorkspaceRuntime {
  const workspaceCwd = o.workspaceCwd ?? '/ws/a';
  const sessions = o.sessions ?? [mkSum({ workspaceCwd })];
  const bridge = {
    listWorkspaceSessions: vi.fn(() => sessions),
    getSessionLastEventId: vi.fn(() => 7),
    getSessionEventEpoch: vi.fn(() => 'epoch-1'),
    sendPrompt: vi.fn(
      (_id, _r, _s, opt?: { onPromptAdmitted?: () => void }) => {
        opt?.onPromptAdmitted?.();
        return Promise.resolve({ stopReason: 'end_turn' as const });
      },
    ),
    markSessionCatalogChanged: vi.fn(),
    ...o.bridge,
  } as unknown as AcpSessionBridge;
  return {
    workspaceId: o.workspaceId ?? 'ws-a',
    workspaceCwd,
    sessionRuntimeBaseDir: '',
    primary: o.primary ?? false,
    trusted: o.trusted ?? true,
    ...(o.provenance ? { provenance: o.provenance } : {}),
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge,
    workspaceService: {} as WorkspaceRuntime['workspaceService'],
    routeFileSystemFactory: {} as WorkspaceRuntime['routeFileSystemFactory'],
    clientMcpSenderRegistry: {} as WorkspaceRuntime['clientMcpSenderRegistry'],
    ...(o.generationGuard ? { generationGuard: o.generationGuard } : {}),
  };
}
