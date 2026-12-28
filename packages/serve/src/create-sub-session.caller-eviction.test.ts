/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentSideConnection,
  type Agent,
  type InitializeResponse,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
} from '@agentclientprotocol/sdk';
import { createAcpSessionBridge } from '@qwen-code/acp-bridge/bridge';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { AcpChannel } from '@qwen-code/acp-bridge/channel';
import { createInMemoryChannel } from '@qwen-code/acp-bridge/inMemoryChannel';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionArchiveCoordinator } from './server/session-archive.js';

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeModes(currentModeId: ApprovalMode) {
  return {
    currentModeId,
    availableModes: [
      { id: ApprovalMode.DEFAULT, name: 'Default' },
      { id: ApprovalMode.YOLO, name: 'YOLO' },
      { id: ApprovalMode.PLAN, name: 'Plan' },
    ],
  };
}

interface PromptRecord {
  sessionId: string;
  text: string;
}

interface NotificationRecord {
  sessionId: string;
  modelText?: string;
  displayText?: string;
  taskId?: string;
  status?: string;
}

class RealBridgeSubSessionAgent {
  private nextId = 1;
  private readonly idPrefix: string;
  private readonly modes = new Map<string, ApprovalMode>();
  private readonly defaultMode: ApprovalMode;
  private readonly blockedPromptGates = new Map<
    string,
    Array<ReturnType<typeof deferred<void>>>
  >();
  readonly prompts: PromptRecord[] = [];
  readonly notifications: NotificationRecord[] = [];
  readonly promptStarted = new Map<string, Array<() => void>>();

  constructor(
    defaultMode: ApprovalMode = ApprovalMode.YOLO,
    idPrefix = '10000000',
  ) {
    this.defaultMode = defaultMode;
    this.idPrefix = idPrefix;
  }

  blockNextPrompt(sessionId: string): {
    started: Promise<void>;
    release: () => void;
  } {
    const gate = deferred<void>();
    const started = deferred<void>();
    const gates = this.blockedPromptGates.get(sessionId) ?? [];
    gates.push(gate);
    this.blockedPromptGates.set(sessionId, gates);
    const waiters = this.promptStarted.get(sessionId) ?? [];
    waiters.push(() => started.resolve());
    this.promptStarted.set(sessionId, waiters);
    return {
      started: started.promise,
      release: () => gate.resolve(),
    };
  }

  async initialize(): Promise<InitializeResponse> {
    return {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
    };
  }

  async newSession(): Promise<NewSessionResponse> {
    const sessionId = `${this.idPrefix}-0000-4000-8000-${String(this.nextId++).padStart(12, '0')}`;
    this.modes.set(sessionId, this.defaultMode);
    return {
      sessionId,
      modes: makeModes(this.defaultMode),
    };
  }

  async resumeSession(
    params: ResumeSessionRequest,
  ): Promise<ResumeSessionResponse> {
    const mode = this.modes.get(params.sessionId) ?? this.defaultMode;
    return { modes: makeModes(mode) };
  }

  async loadSession(
    params: ResumeSessionRequest,
  ): Promise<ResumeSessionResponse> {
    const mode = this.modes.get(params.sessionId) ?? this.defaultMode;
    return { modes: makeModes(mode) };
  }

  async authenticate(): Promise<void> {}

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const text = params.prompt
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('');
    this.prompts.push({ sessionId: params.sessionId, text });
    const waiter = this.promptStarted.get(params.sessionId)?.shift();
    waiter?.();
    const gate = this.blockedPromptGates.get(params.sessionId)?.shift();
    if (gate) await gate.promise;
    return { stopReason: 'end_turn' };
  }

  async cancel(): Promise<void> {}

  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
      return { closed: true };
    }
    if (method === SERVE_CONTROL_EXT_METHODS.workspaceReload) {
      for (const id of this.modes.keys()) this.modes.set(id, ApprovalMode.YOLO);
      return {};
    }
    if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
      const sessionId = String(params['sessionId'] ?? '');
      const mode = this.modes.get(sessionId) ?? this.defaultMode;
      return {
        canAcceptBackgroundNotifications: true,
        state: {
          modes: makeModes(mode),
        },
      };
    }
    if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
      const sessionId = String(params['sessionId'] ?? '');
      const previous = this.modes.get(sessionId) ?? this.defaultMode;
      const next = params['mode'] as ApprovalMode;
      this.modes.set(sessionId, next);
      return { previous, current: next };
    }
    if (method === SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification) {
      this.notifications.push({
        sessionId: String(params['sessionId'] ?? ''),
        modelText:
          typeof params['modelText'] === 'string'
            ? params['modelText']
            : undefined,
        displayText:
          typeof params['displayText'] === 'string'
            ? params['displayText']
            : undefined,
        taskId:
          typeof params['taskId'] === 'string' ? params['taskId'] : undefined,
        status:
          typeof params['status'] === 'string' ? params['status'] : undefined,
      });
      return { accepted: true };
    }
    return {};
  }
}

function makeInMemoryAcpChannel(agent: RealBridgeSubSessionAgent): AcpChannel {
  const { clientStream, agentStream, abort } = createInMemoryChannel();
  new AgentSideConnection(() => agent as unknown as Agent, agentStream);
  let killed = false;
  let exit!: () => void;
  const exited = new Promise<undefined>((resolve) => {
    exit = () => resolve(undefined);
  });
  const stop = () => {
    if (killed) return;
    killed = true;
    abort();
    exit();
  };
  return {
    stream: clientStream,
    exited,
    kill: async () => stop(),
    killSync: stop,
  };
}

describe('createSubSessionLauncher with real AcpSessionBridge caller idle eviction', () => {
  const bridges: AcpSessionBridge[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) {
      await bridge.shutdown();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeWorkspaceDir(prefix: string): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  function makeHarness(defaultMode: ApprovalMode = ApprovalMode.YOLO) {
    const ws = makeWorkspaceDir('qwen-sub-caller-evict-');
    const agent = new RealBridgeSubSessionAgent(defaultMode);
    const bridge = createAcpSessionBridge({
      boundWorkspace: ws,
      sessionScope: 'thread',
      maxDetachedRetainedSessions: 0,
      sessionPromptSettledCloseGraceMs: 0,
      channelFactory: async () => makeInMemoryAcpChannel(agent),
    });
    bridges.push(bridge);
    const coordinator = new SessionArchiveCoordinator();
    const launcher = createSubSessionLauncher({
      boundWorkspace: ws,
      getBridge: () => bridge,
      getArchiveCoordinator: () => coordinator,
      isTrusted: () => true,
    });
    return { ws, agent, bridge, launcher };
  }

  it('dispatches a queued sent follow-up even after the caller is idle-evicted while waiting', async () => {
    const { ws, agent, bridge, launcher } = makeHarness(ApprovalMode.YOLO);
    const caller = await bridge.spawnOrAttach({ workspaceCwd: ws });
    const kid = await bridge.spawnOrAttach({ workspaceCwd: ws });

    const turn1 = agent.blockNextPrompt(kid.sessionId);
    const turn1Promise = bridge.sendPrompt(kid.sessionId, {
      sessionId: kid.sessionId,
      prompt: [{ type: 'text', text: 'first turn' }],
    });
    await turn1.started;

    const followUp = await launcher.launch({
      callerSessionId: caller.sessionId,
      sessionId: kid.sessionId,
      prompt: 'queued follow-up while caller evicts',
      completion: 'sent',
    });
    expect(followUp.sessionId).toBe(kid.sessionId);

    // Caller finishes and detaches -> bridge evicts caller out of byId.
    await bridge.detachClient(caller.sessionId, caller.clientId);
    await vi.waitFor(() => {
      expect(bridge.sessionCount).toBe(1);
    });

    expect(agent.prompts).toHaveLength(1);
    turn1.release();
    await turn1Promise;

    await vi.waitFor(() => {
      expect(
        agent.prompts.some(
          (p) =>
            p.sessionId === kid.sessionId &&
            p.text === 'queued follow-up while caller evicts',
        ),
      ).toBe(true);
    });
    await vi.waitFor(() => {
      expect(agent.notifications).toHaveLength(1);
    });
    expect(agent.notifications[0]?.status).toBe('completed');
    expect(agent.prompts).toHaveLength(2);
  });

  it('dispatches a queued sent follow-up when the caller was idle-evicted and then restored into a new SessionEntry with the same approval mode', async () => {
    const { ws, agent, bridge, launcher } = makeHarness(ApprovalMode.YOLO);
    const caller = await bridge.spawnOrAttach({ workspaceCwd: ws });
    const kid = await bridge.spawnOrAttach({ workspaceCwd: ws });

    const turn1 = agent.blockNextPrompt(kid.sessionId);
    const turn1Promise = bridge.sendPrompt(kid.sessionId, {
      sessionId: kid.sessionId,
      prompt: [{ type: 'text', text: 'first turn' }],
    });
    await turn1.started;

    await launcher.launch({
      callerSessionId: caller.sessionId,
      sessionId: kid.sessionId,
      prompt: 'queued follow-up across caller reload',
      completion: 'sent',
    });

    // Exact 5dd59ee6 / 8296379d sequence: caller is evicted, then restored
    // into a fresh live SessionEntry with the same approval mode before kid's
    // first turn completes.
    await bridge.detachClient(caller.sessionId, caller.clientId);
    await vi.waitFor(() => {
      expect(bridge.sessionCount).toBe(1);
    });
    await bridge.resumeSession({
      sessionId: caller.sessionId,
      workspaceCwd: ws,
    });
    expect(bridge.sessionCount).toBe(2);

    expect(agent.prompts).toHaveLength(1);
    turn1.release();
    await turn1Promise;

    await vi.waitFor(() => {
      expect(
        agent.prompts.some(
          (p) =>
            p.sessionId === kid.sessionId &&
            p.text === 'queued follow-up across caller reload',
        ),
      ).toBe(true);
    });
    await vi.waitFor(() => {
      expect(agent.notifications).toHaveLength(1);
    });
    expect(agent.notifications[0]?.status).toBe('completed');
    expect(agent.prompts).toHaveLength(2);
    expect(agent.notifications[0]?.modelText ?? '').not.toContain(
      'No session with id',
    );
  });

  it('still refuses a queued sent follow-up when a reloaded caller changes approval mode before dispatch', async () => {
    const { ws, agent, bridge, launcher } = makeHarness(ApprovalMode.DEFAULT);
    const caller = await bridge.spawnOrAttach({ workspaceCwd: ws });
    const kid = await bridge.spawnOrAttach({ workspaceCwd: ws });

    const turn1 = agent.blockNextPrompt(kid.sessionId);
    const turn1Promise = bridge.sendPrompt(kid.sessionId, {
      sessionId: kid.sessionId,
      prompt: [{ type: 'text', text: 'first turn' }],
    });
    await turn1.started;

    await launcher.launch({
      callerSessionId: caller.sessionId,
      sessionId: kid.sessionId,
      prompt: 'should be blocked after mode change',
      completion: 'sent',
    });

    await bridge.detachClient(caller.sessionId, caller.clientId);
    await vi.waitFor(() => {
      expect(bridge.sessionCount).toBe(1);
    });
    await bridge.resumeSession({
      sessionId: caller.sessionId,
      workspaceCwd: ws,
    });
    expect(bridge.sessionCount).toBe(2);
    await bridge.setSessionApprovalMode(caller.sessionId, ApprovalMode.YOLO, {
      persist: false,
    });

    turn1.release();
    await turn1Promise;

    await vi.waitFor(() => {
      expect(agent.notifications).toHaveLength(1);
    });
    expect(agent.notifications[0]?.status).toBe('failed');
    expect(agent.notifications[0]?.modelText).toContain(
      'approval mode changed',
    );
    expect(
      agent.prompts.some(
        (p) => p.text === 'should be blocked after mode change',
      ),
    ).toBe(false);
  });

  it.each([ApprovalMode.DEFAULT, ApprovalMode.YOLO])(
    'uses the post-reload caller mode when a queued follow-up sees a switch to %s',
    async (next) => {
      const { ws, agent, bridge, launcher } = makeHarness(ApprovalMode.DEFAULT);
      const { sessionId: callerSessionId } = await bridge.spawnOrAttach({
        workspaceCwd: ws,
      });
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: ws });
      await bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: ws },
      );
      const first = agent.blockNextPrompt(sessionId);
      const turn = bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'first' }],
      });
      await first.started;
      try {
        await launcher.launch({
          callerSessionId,
          sessionId,
          prompt: 'follow-up',
          completion: 'sent',
        });
        const change = await bridge.setSessionApprovalMode(
          callerSessionId,
          next,
          { persist: false },
        );
        expect(change.previous).toBe(ApprovalMode.YOLO);
        expect(agent.prompts).toHaveLength(1);
      } finally {
        first.release();
        await turn;
      }
      await vi.waitFor(() => expect(agent.notifications).toHaveLength(1));
      const unchanged = next === ApprovalMode.YOLO;
      expect(agent.notifications[0]).toMatchObject({
        sessionId: callerSessionId,
        status: unchanged ? 'completed' : 'failed',
      });
      expect(agent.prompts.slice(1)).toEqual(
        unchanged ? [{ sessionId, text: 'follow-up' }] : [],
      );
    },
  );

  it('refuses a queued sent follow-up when the caller is explicitly deleted before dispatch', async () => {
    const { ws, agent, bridge, launcher } = makeHarness(ApprovalMode.YOLO);
    const caller = await bridge.spawnOrAttach({ workspaceCwd: ws });
    const kid = await bridge.spawnOrAttach({ workspaceCwd: ws });

    const turn1 = agent.blockNextPrompt(kid.sessionId);
    const turn1Promise = bridge.sendPrompt(kid.sessionId, {
      sessionId: kid.sessionId,
      prompt: [{ type: 'text', text: 'first turn' }],
    });
    await turn1.started;

    await launcher.launch({
      callerSessionId: caller.sessionId,
      sessionId: kid.sessionId,
      prompt: 'should not dispatch after caller deletion',
      completion: 'sent',
    });

    const kidTurnErrors: Array<{ code?: string; message?: string }> = [];
    const subAc = new AbortController();
    const drainEvents = (async () => {
      try {
        for await (const event of bridge.subscribeEvents(kid.sessionId, {
          signal: subAc.signal,
        })) {
          if (event.type === 'turn_error') {
            kidTurnErrors.push(
              event.data as { code?: string; message?: string },
            );
          }
        }
      } catch {
        // Subscription aborted on test teardown.
      }
    })();

    await bridge.closeSession(caller.sessionId, undefined, {
      forDeletion: true,
    });

    turn1.release();
    await turn1Promise;

    await vi.waitFor(() => {
      expect(kidTurnErrors).toHaveLength(1);
    });
    subAc.abort();
    await drainEvents;
    expect(kidTurnErrors[0]).toMatchObject({
      code: 'session_not_found',
      message: expect.stringContaining(caller.sessionId),
    });
    expect(
      agent.prompts.some(
        (p) => p.text === 'should not dispatch after caller deletion',
      ),
    ).toBe(false);
  });

  it.each([false, true])(
    'rechecks a queued cross-workspace follow-up after caller reload (change mode: %s)',
    async (changeMode) => {
      const wsA = makeWorkspaceDir('qwen-sub-cross-a-');
      const wsB = makeWorkspaceDir('qwen-sub-cross-b-');
      const agentA = new RealBridgeSubSessionAgent(
        ApprovalMode.YOLO,
        'aaaaaaaa',
      );
      const agentB = new RealBridgeSubSessionAgent(
        ApprovalMode.YOLO,
        'bbbbbbbb',
      );
      const bridgeA = createAcpSessionBridge({
        boundWorkspace: wsA,
        sessionScope: 'thread',
        maxDetachedRetainedSessions: 0,
        sessionPromptSettledCloseGraceMs: 0,
        channelFactory: async () => makeInMemoryAcpChannel(agentA),
      });
      const bridgeB = createAcpSessionBridge({
        boundWorkspace: wsB,
        sessionScope: 'thread',
        maxDetachedRetainedSessions: 0,
        sessionPromptSettledCloseGraceMs: 0,
        channelFactory: async () => makeInMemoryAcpChannel(agentB),
      });
      bridges.push(bridgeA, bridgeB);
      const coordinatorB = new SessionArchiveCoordinator();
      const launcherB = createSubSessionLauncher({
        boundWorkspace: wsB,
        getBridge: () => bridgeB,
        getArchiveCoordinator: () => coordinatorB,
        isTrusted: () => true,
      });
      const launcherA = createSubSessionLauncher({
        boundWorkspace: wsA,
        getBridge: () => bridgeA,
        isTrusted: () => true,
        resolveWorkspace: (selector) => {
          if (selector === wsB) {
            return {
              kind: 'found',
              launcher: launcherB,
              workspaceId: 'ws-b',
              workspaceCwd: wsB,
              workspaceGeneration: 'gen-b',
              assertCurrent: () => {},
            };
          }
          return {
            kind: 'refused',
            reason: 'not found',
            code: 'workspace_not_found',
          };
        },
      });

      const caller = await bridgeA.spawnOrAttach({ workspaceCwd: wsA });
      const kid = await bridgeB.spawnOrAttach({ workspaceCwd: wsB });

      const turn1 = agentB.blockNextPrompt(kid.sessionId);
      const turn1Promise = bridgeB.sendPrompt(kid.sessionId, {
        sessionId: kid.sessionId,
        prompt: [{ type: 'text', text: 'remote first turn' }],
      });
      await turn1.started;

      const followUp = await launcherA.launch({
        callerSessionId: caller.sessionId,
        workspace: wsB,
        workspaceGeneration: 'gen-b',
        sessionId: kid.sessionId,
        prompt: 'cross-workspace queued follow-up',
        completion: 'sent',
      });
      expect(followUp.sessionId).toBe(kid.sessionId);

      await bridgeA.detachClient(caller.sessionId, caller.clientId);
      await vi.waitFor(() => {
        expect(bridgeA.sessionCount).toBe(0);
      });
      await bridgeA.resumeSession({
        sessionId: caller.sessionId,
        workspaceCwd: wsA,
      });
      expect(bridgeA.sessionCount).toBe(1);
      if (changeMode)
        await bridgeA.setSessionApprovalMode(
          caller.sessionId,
          ApprovalMode.DEFAULT,
          { persist: false },
        );
      expect(agentB.prompts).toHaveLength(1);
      turn1.release();
      await turn1Promise;
      await vi.waitFor(() => {
        expect(agentA.notifications).toHaveLength(1);
      });
      expect(agentA.notifications[0]?.status).toBe(
        changeMode ? 'failed' : 'completed',
      );
      if (changeMode)
        expect(agentA.notifications[0]?.modelText).toContain(
          'approval mode changed',
        );
      expect(agentB.prompts.slice(1)).toEqual(
        changeMode
          ? []
          : [
              {
                sessionId: kid.sessionId,
                text: 'cross-workspace queued follow-up',
              },
            ],
      );
    },
  );
});
