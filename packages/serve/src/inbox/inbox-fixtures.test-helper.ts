/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import type { Express } from 'express';
import { onTestFinished, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import type { InboxPrEvidence, InboxSessionEvidence } from './cluster.js';
import type { TriageEvent } from './triage.js';

export async function listenForInboxTest(app: Express) {
  // Bind the same loopback address that Supertest and DaemonClient use.
  const server = app.listen(0, '127.0.0.1');
  onTestFinished(() => {
    server.close();
  });
  await once(server, 'listening');
  return server;
}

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
export const mkEvent = (o: Partial<TriageEvent> = {}): TriageEvent => ({
  id: 'e1',
  version: 'v1',
  kind: 'turn_completed',
  workspaceId: 'w1',
  sessionId: 's1',
  summary: 'Turn completed',
  occurredAt: 100,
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
export const mkSum = (
  o: Partial<BridgeSessionSummary> = {},
): BridgeSessionSummary => ({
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
  ...o,
});

type RtOpts = Partial<
  Pick<
    WorkspaceRuntime,
    | 'workspaceId'
    | 'workspaceCwd'
    | 'sessionRuntimeBaseDir'
    | 'trusted'
    | 'primary'
    | 'provenance'
    | 'generationGuard'
  >
> & { sessions?: BridgeSessionSummary[]; bridge?: Partial<AcpSessionBridge> };

export function mkRt(o: RtOpts = {}): WorkspaceRuntime {
  const workspaceCwd = o.workspaceCwd ?? '/ws/a';
  const sessions = o.sessions ?? [mkSum({ workspaceCwd })];
  const send = vi.fn((_i, _r, _s, opt?: { onPromptAdmitted?: () => void }) => {
    opt?.onPromptAdmitted?.();
    return Promise.resolve({ stopReason: 'end_turn' as const });
  });
  const bridge = {
    listWorkspaceSessions: vi.fn(() => sessions),
    getSessionLastEventId: vi.fn(() => 7),
    getSessionEventEpoch: vi.fn(() => 'epoch-1'),
    sendPrompt: send,
    markSessionCatalogChanged: vi.fn(),
    ...o.bridge,
  } as unknown as AcpSessionBridge;
  return {
    workspaceId: 'ws-a',
    sessionRuntimeBaseDir: '',
    primary: false,
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [] },
    workspaceService: {} as WorkspaceRuntime['workspaceService'],
    routeFileSystemFactory: {} as WorkspaceRuntime['routeFileSystemFactory'],
    clientMcpSenderRegistry: {} as WorkspaceRuntime['clientMcpSenderRegistry'],
    ...o,
    workspaceCwd,
    bridge,
  };
}
export async function mkColdChats(
  prefix: string,
  o: Parameters<typeof mkRt>[0] = {},
) {
  const base = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const ws = join(base, 'repo');
  await mkdir(ws, { recursive: true });
  const rt = mkRt({
    workspaceCwd: ws,
    sessionRuntimeBaseDir: base,
    sessions: [],
    ...o,
  });
  const chatsDir = runWithWorkspaceRuntimeStorage(rt, () =>
    dirname(
      createWorkspaceRuntimeSessionService(rt).getSessionTranscriptPath('x'),
    ),
  );
  await mkdir(chatsDir, { recursive: true });
  const rec = (sessionId: string) =>
    `${JSON.stringify({ sessionId, cwd: ws, type: 'system' })}\n`;
  const write = (f: string, body: string) => writeFile(join(chatsDir, f), body);
  return {
    base,
    ws,
    rt,
    chatsDir,
    write,
    writeRec: (sid: string) => write(`${sid}.jsonl`, rec(sid)),
    linkRec: async (sid: string) => {
      const ext = join(base, `${sid}.ext.jsonl`);
      await writeFile(ext, rec(sid));
      await symlink(ext, join(chatsDir, `${sid}.jsonl`));
    },
  };
}
