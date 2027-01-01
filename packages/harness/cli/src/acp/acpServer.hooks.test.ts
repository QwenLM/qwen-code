/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type * as acp from '@agentclientprotocol/sdk';
import { makeFakeConfig, type InterTurnDrainScope } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../config/config.js';
import type {
  ThreadCallContext,
  ThreadEvent,
} from '../thread-manager/thread-session/contract/hostContext.js';
import type { ThreadUserMessage } from '../thread-manager/thread-session/contract/threadSessionTypes.js';
import type { ThreadManager } from '../thread-manager/threadManager.js';
import { AcpServer, type AcpServerParams } from './acpServer.js';
import type { AcpSessionState } from './acpSessionHost.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ServerInternals = {
  sessions: Map<string, AcpSessionState>;
  createSessionState(params: {
    sessionId: string;
    cwd: string;
    mcpServers: readonly acp.McpServer[];
    additionalDirectories: readonly string[];
  }): AcpSessionState;
  resolveAcpTranscriptSession(): Promise<unknown>;
};

function params(manager: Partial<ThreadManager> = {}): AcpServerParams {
  return {
    argv: {} as CliArgs,
    connection: {
      sessionUpdate: vi.fn(async () => ({})),
    } as unknown as acp.AgentSideConnection,
    manager: {
      provideHost: vi.fn(),
      subscribe: vi.fn(),
      ...manager,
    } as unknown as ThreadManager,
    managerReady: Promise.resolve(),
  };
}

function internals(server: AcpServer): ServerInternals {
  return server as unknown as ServerInternals;
}

/** Stops session creation right after the id is chosen and reports it. */
async function captureSessionId(
  server: AcpServer,
  open: () => Promise<unknown>,
): Promise<string> {
  let captured: string | undefined;
  vi.spyOn(internals(server), 'createSessionState').mockImplementation(
    (input) => {
      captured = input.sessionId;
      throw new Error('stop');
    },
  );
  await expect(open()).rejects.toThrow();
  return captured!;
}

describe('AcpServer extension hooks', () => {
  it('generates random ids for new and forked sessions by default', async () => {
    const server = new AcpServer(params());
    vi.spyOn(
      internals(server),
      'resolveAcpTranscriptSession',
    ).mockResolvedValue({ sessionPath: '/s.jsonl', sessionInfo: {} });

    const created = await captureSessionId(server, () =>
      server.newSession({ cwd: '/workspace', mcpServers: [] }),
    );
    const forked = await captureSessionId(server, () =>
      server.unstable_forkSession({
        sessionId: 'source',
        cwd: '/workspace',
        mcpServers: [],
      }),
    );

    expect(created).toMatch(UUID);
    expect(forked).toMatch(UUID);
    expect(forked).not.toBe(created);
  });

  it('lets subclasses choose new and forked session ids', async () => {
    class Server extends AcpServer {
      protected override resolveNewSessionId(
        request: acp.NewSessionRequest,
      ): string {
        return `new:${request.cwd}`;
      }
      protected override resolveForkSessionId(
        request: acp.ForkSessionRequest,
      ): string {
        return `fork:${request.sessionId}`;
      }
    }
    const server = new Server(params());
    vi.spyOn(
      internals(server),
      'resolveAcpTranscriptSession',
    ).mockResolvedValue({ sessionPath: '/s.jsonl', sessionInfo: {} });

    await expect(
      captureSessionId(server, () =>
        server.newSession({ cwd: '/workspace', mcpServers: [] }),
      ),
    ).resolves.toBe('new:/workspace');
    await expect(
      captureSessionId(server, () =>
        server.unstable_forkSession({
          sessionId: 'source',
          cwd: '/workspace',
          mcpServers: [],
        }),
      ),
    ).resolves.toBe('fork:source');
  });

  describe('user message decoration', () => {
    const prompt: acp.PromptRequest = {
      sessionId: 'session-1',
      messageId: 'message-1',
      prompt: [{ type: 'text', text: 'hello' }],
    };

    function promptFixture(
      decorate: (message: ThreadUserMessage) => ThreadUserMessage,
    ) {
      const submit = vi.fn(async () => {});
      const fail = vi.fn();
      class Server extends AcpServer {
        protected override decorateUserMessage(
          _params: acp.PromptRequest,
          message: ThreadUserMessage,
        ): ThreadUserMessage {
          return decorate(message);
        }
      }
      const session = { requireConfig: () => makeFakeConfig() };
      const server = new Server(
        params({
          get: vi.fn(() => session),
          requireSession: () => session,
          submitMessage: submit,
        } as unknown as Partial<ThreadManager>),
      );
      internals(server).sessions.set(prompt.sessionId, {
        sessionId: prompt.sessionId,
        abortController: new AbortController(),
        callContext: {} as ThreadCallContext,
        host: {
          beginPrompt: () => ({
            promise: Promise.resolve({ stopReason: 'end_turn' }),
            fail,
          }),
        },
      } as unknown as AcpSessionState);
      return { server, submit, fail };
    }

    it('submits the decorated message', async () => {
      const { server, submit } = promptFixture((message) => ({
        ...message,
        priority: 'now',
      }));

      await expect(server.prompt(prompt)).resolves.toMatchObject({
        stopReason: 'end_turn',
      });
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        prompt.sessionId,
        expect.objectContaining({ uuid: 'message-1', priority: 'now' }),
      );
    });

    it('rejects a decoration that changes the message uuid', async () => {
      const { server, submit, fail } = promptFixture((message) => ({
        ...message,
        uuid: 'other',
      }));

      await expect(server.prompt(prompt)).rejects.toThrow(
        'decorateUserMessage must not change the message uuid',
      );
      expect(submit).not.toHaveBeenCalled();
      expect(fail).toHaveBeenCalledOnce();
    });
  });

  it('exposes the call context of a live session', () => {
    class Server extends AcpServer {
      contextOf(sessionId: string) {
        return this.getCallContext(sessionId);
      }
    }
    const server = new Server(params());
    const callContext = {} as ThreadCallContext;
    internals(server).sessions.set('session-1', {
      callContext,
    } as AcpSessionState);

    expect(server.contextOf('session-1')).toBe(callContext);
    expect(() => server.contextOf('missing')).toThrow(
      'Session not found: missing',
    );
  });

  it('forwards every session event to onThreadEvent', () => {
    const seen: Array<[string, ThreadEvent]> = [];
    class Server extends AcpServer {
      protected override onThreadEvent(
        sessionId: string,
        event: ThreadEvent,
      ): void {
        seen.push([sessionId, event]);
      }
    }
    const server = new Server(params());
    const state = internals(server).createSessionState({
      sessionId: 'session-1',
      cwd: '/workspace',
      mcpServers: [],
      additionalDirectories: [],
    });
    const event: ThreadEvent = {
      kind: 'notice',
      notice: { kind: 'goalChanged', goal: null },
    };

    state.host.events.emit(event);

    expect(seen).toEqual([['session-1', event]]);
  });

  it('exposes beforeInterTurnDrain to the session only when a subclass provides it', async () => {
    const seen: InterTurnDrainScope[] = [];
    class Server extends AcpServer {
      protected override async beforeInterTurnDrain(
        scope: InterTurnDrainScope,
      ): Promise<void> {
        // Reads instance state, so a lost `this` would fail here.
        expect(this.manager).toBeDefined();
        seen.push(scope);
      }
    }
    const requestsOf = (server: AcpServer) =>
      internals(server).createSessionState({
        sessionId: 'session-1',
        cwd: '/workspace',
        mcpServers: [],
        additionalDirectories: [],
      }).host.requests;
    const scope: InterTurnDrainScope = {
      sessionId: 'session-1',
      isSubagent: false,
      signal: new AbortController().signal,
    };

    const { beforeInterTurnDrain } = requestsOf(new Server(params()));
    await beforeInterTurnDrain!(scope);

    expect(seen).toEqual([scope]);
    expect(
      requestsOf(new AcpServer(params())).beforeInterTurnDrain,
    ).toBeUndefined();
  });
});
