/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { PromptLinkStore } from '../prompt-link-store.js';
import { registerWorkspaceInputHistoryRoutes } from './workspace-input-history.js';

const historyGate = vi.hoisted(() => ({
  onCall: undefined as (() => void) | undefined,
  gate: undefined as Promise<void> | undefined,
  rejectWith: undefined as Error | undefined,
}));

vi.mock('../workspace-input-history.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../workspace-input-history.js')>();
  return {
    ...actual,
    appendWorkspaceInputHistory: async (
      ...args: Parameters<typeof actual.appendWorkspaceInputHistory>
    ) => {
      historyGate.onCall?.();
      if (historyGate.gate) {
        await historyGate.gate;
      }
      if (historyGate.rejectWith) {
        throw historyGate.rejectWith;
      }
      return actual.appendWorkspaceInputHistory(...args);
    },
  };
});

import { registerSessionRoutes } from './session.js';

const tmpRoot = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'session-input-history-')),
);
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeHarness(sharedPromptLinkStore?: PromptLinkStore) {
  const workspaceDir = path.join(tmpRoot, randomUUID());
  const runtimeBaseDir = path.join(tmpRoot, randomUUID());
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(runtimeBaseDir, { recursive: true });
  const sessionId = randomUUID();
  const warn = vi.fn();
  const midTurnMessages: Array<{
    messageId: string;
    text: string;
    originatorClientId?: string;
  }> = [];
  const daemonLog = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
  } as unknown as DaemonLogger;
  const sendPromptMock = vi.fn(
    (
      _id: string,
      _body: unknown,
      _signal?: AbortSignal,
      opts?: { onPromptAdmitted?: () => void },
    ) => {
      opts?.onPromptAdmitted?.();
      return Promise.resolve({ stopReason: 'end_turn' });
    },
  );

  const bridge = {
    getSessionSummary: vi.fn((requestedId: string) => {
      if (requestedId === sessionId) {
        return {
          sessionId,
          attached: true,
          hasActivePrompt: false,
          currentCwd: workspaceDir,
          lastEventId: 1,
          eventEpoch: 'epoch-1',
        };
      }
      throw new SessionNotFoundError(requestedId);
    }),
    getMidTurnMessages: vi.fn(() => ({
      messages: midTurnMessages
        .filter((item) => item.originatorClientId !== undefined)
        .map(({ messageId, text }) => ({ messageId, text })),
      settledMessageIds: [],
      promotedMessageIds: [],
    })),
    enqueueMidTurnMessage: vi.fn(
      (
        _id: string,
        text: string,
        context?: { clientId?: string },
        messageId?: string,
      ) => {
        const resolvedId = messageId ?? 'mid-turn-1';
        if (midTurnMessages.some((item) => item.messageId === resolvedId)) {
          return { accepted: true, messageId: resolvedId, duplicate: true };
        }
        midTurnMessages.push({
          messageId: resolvedId,
          text,
          ...(context?.clientId
            ? { originatorClientId: context.clientId }
            : {}),
        });
        return { accepted: true, messageId: resolvedId };
      },
    ),
    getSessionLastEventId: vi.fn(() => 2),
    getSessionEventEpoch: vi.fn(() => 'epoch-1'),
    getSessionMetadata: vi.fn(() => ({})),
    sendPrompt: sendPromptMock,
    getPromptReceipt: vi.fn(() => undefined),
  } as unknown as AcpSessionBridge;

  const runtime = {
    workspaceId: randomUUID(),
    workspaceCwd: workspaceDir,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary: true,
    trusted: true,
    bridge,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;

  const app = express();
  app.use(express.json());
  const workspaceRegistry = createWorkspaceRegistry([runtime]);
  const promptLinkStore =
    sharedPromptLinkStore ??
    new PromptLinkStore({
      storagePath: path.join(tmpRoot, randomUUID(), 'prompt-links.json'),
    });
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge,
    workspaceRegistry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res: Response, err: unknown) => {
      res.status(500).json({
        error: 'test bridge error',
        detail:
          err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
    },
    promptLinkStore,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
    daemonLog,
  });
  registerWorkspaceInputHistoryRoutes(app, {
    boundWorkspace: workspaceDir,
    workspaceRegistry,
    mutate: () => (_req, _res, next) => next(),
    safeBody: (req) =>
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {},
  });

  return { app, sessionId, warn, promptLinkStore, sendPromptMock };
}

describe('session input-history write ordering', () => {
  beforeEach(() => {
    historyGate.onCall = undefined;
    historyGate.gate = undefined;
    historyGate.rejectWith = undefined;
  });

  it('awaits prompt history persistence before POST /session/:id/mid-turn-message returns 200', async () => {
    const { app, sessionId } = makeHarness();
    const called = createDeferred();
    const gate = createDeferred();
    historyGate.onCall = called.resolve;
    historyGate.gate = gate.promise;

    let responded = false;
    const pendingResponse = request(app)
      .post(`/session/${sessionId}/mid-turn-message`)
      .send({ message: '  follow up mid turn  ', messageId: 'msg-order-1' })
      .then((res) => {
        responded = true;
        return res;
      });

    try {
      await called.promise;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(responded).toBe(false);
    } finally {
      gate.resolve();
      await pendingResponse.catch(() => {});
    }
    const res = await pendingResponse;
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accepted: true, messageId: 'msg-order-1' });

    const persisted = await request(app).get(
      '/workspace/input-history?kind=prompt',
    );
    expect(persisted.status).toBe(200);
    expect(persisted.body.entries).toEqual(['follow up mid turn']);
  });

  it('still answers 200 and logs warn when mid-turn history persistence fails', async () => {
    const { app, sessionId, warn } = makeHarness();
    historyGate.rejectWith = new Error('simulated disk failure');

    const res = await request(app)
      .post(`/session/${sessionId}/mid-turn-message`)
      .send({ message: 'best effort mid turn', messageId: 'msg-err-1' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accepted: true, messageId: 'msg-err-1' });
    expect(warn).toHaveBeenCalledWith(
      'failed to record workspace input history',
      expect.objectContaining({
        sessionId,
        kind: 'prompt',
        error: 'simulated disk failure',
      }),
    );
  });

  it('records a prompt-link sent event when a mid-turn message is accepted', async () => {
    const { app, sessionId, promptLinkStore } = makeHarness();
    const link = await promptLinkStore.create(
      { text: 'Mid-turn linked prompt' },
      { kind: 'local' },
    );

    const res = await request(app)
      .post(`/session/${sessionId}/mid-turn-message`)
      .send({
        message: 'mid-turn linked prompt',
        messageId: 'msg-link-1',
        promptLinkId: link.id,
        promptLinkEdited: true,
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accepted: true, messageId: 'msg-link-1' });

    await vi.waitFor(async () => {
      const [record] = await promptLinkStore.list({ kind: 'local' });
      expect(record?.sentCount).toBe(1);
      expect(record?.events.at(-1)).toMatchObject({
        kind: 'sent',
        sessionId,
        promptId: 'msg-link-1',
        edited: true,
      });
    });
  });

  it('does not let a retried mid-turn message consume a second prompt link', async () => {
    const { app, sessionId, promptLinkStore } = makeHarness();
    const firstLink = await promptLinkStore.create(
      { text: 'First retry link', maxUses: 1 },
      { kind: 'local' },
    );
    const secondLink = await promptLinkStore.create(
      { text: 'Second retry link', maxUses: 1 },
      { kind: 'local' },
    );
    const send = (promptLinkId: string) =>
      request(app).post(`/session/${sessionId}/mid-turn-message`).send({
        message: 'same mid-turn prompt',
        messageId: 'msg-retry-link-1',
        promptLinkId,
        promptLinkEdited: false,
      });

    expect((await send(firstLink.id)).status).toBe(200);
    await vi.waitFor(async () => {
      const links = await promptLinkStore.list({ kind: 'local' });
      expect(links.find((item) => item.id === firstLink.id)?.sentCount).toBe(1);
    });
    expect((await send(secondLink.id)).status).toBe(200);
    const links = await promptLinkStore.list({ kind: 'local' });
    expect(links.find((item) => item.id === secondLink.id)?.sentCount).toBe(0);
    expect((await promptLinkStore.getForRecipient(secondLink.id)).ok).toBe(
      true,
    );
  });

  it('deduplicates mid-turn prompt links per session and message id', async () => {
    const sharedStore = new PromptLinkStore({
      storagePath: path.join(tmpRoot, randomUUID(), 'prompt-links-shared.json'),
    });
    const link = await sharedStore.create(
      { text: 'Cross-session mid-turn link', maxUses: 2 },
      { kind: 'local' },
    );
    const sessionA = makeHarness(sharedStore);
    const sessionB = makeHarness(sharedStore);
    const send = (harness: ReturnType<typeof makeHarness>) =>
      request(harness.app)
        .post(`/session/${harness.sessionId}/mid-turn-message`)
        .set('X-Qwen-Client-Id', 'client-shared-1')
        .send({
          message: 'shared message id prompt',
          messageId: 'msg-shared-1',
          promptLinkId: link.id,
          promptLinkEdited: false,
        });

    expect((await send(sessionA)).status).toBe(200);
    await vi.waitFor(async () => {
      const stored = (await sharedStore.list({ kind: 'local' })).find(
        (item) => item.id === link.id,
      );
      expect(stored?.sentCount).toBe(1);
    });
    expect((await send(sessionA)).status).toBe(200);
    expect((await send(sessionB)).status).toBe(200);
    await vi.waitFor(async () => {
      const stored = (await sharedStore.list({ kind: 'local' })).find(
        (item) => item.id === link.id,
      );
      expect(stored?.sentCount).toBe(2);
      expect(stored?.status).toBe('exhausted');
    });
    expect((await sharedStore.getForRecipient(link.id)).ok).toBe(false);
  });

  it('returns 202 from POST /session/:id/prompt without waiting for prompt history persistence', async () => {
    const { app, sessionId } = makeHarness();
    const called = createDeferred();
    const gate = createDeferred();
    historyGate.onCall = called.resolve;
    historyGate.gate = gate.promise;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let postPromise: Promise<request.Response> | undefined;
    try {
      postPromise = request(app)
        .post(`/session/${sessionId}/prompt`)
        .send({ prompt: [{ type: 'text', text: 'prompt before 202' }] })
        .then((response) => response);
      const res = await Promise.race([
        postPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(
                'POST /session/:id/prompt blocked on input history persistence before returning 202',
              ),
            );
          }, 1_500);
        }),
      ]);
      await called.promise;
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ promptId: expect.any(String) });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      gate.resolve();
      await postPromise?.catch(() => {});
    }

    await vi.waitFor(async () => {
      const persisted = await request(app).get(
        '/workspace/input-history?kind=prompt',
      );
      expect(persisted.status).toBe(200);
      expect(persisted.body.entries).toEqual(['prompt before 202']);
    });
  });

  it('still answers 202 and logs warn when prompt history persistence fails', async () => {
    const { app, sessionId, warn } = makeHarness();
    historyGate.rejectWith = new Error('simulated prompt disk failure');

    const res = await request(app)
      .post(`/session/${sessionId}/prompt`)
      .send({ prompt: [{ type: 'text', text: 'best effort prompt' }] });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ promptId: expect.any(String) });
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        'failed to record workspace input history',
        expect.objectContaining({
          sessionId,
          kind: 'prompt',
          error: 'simulated prompt disk failure',
        }),
      );
    });
  });

  it('records a prompt-link sent event with the admitted promptId on POST /session/:id/prompt', async () => {
    const { app, sessionId, promptLinkStore } = makeHarness();
    const link = await promptLinkStore.create(
      { text: 'Primary route linked prompt' },
      { kind: 'local' },
    );

    const res = await request(app)
      .post(`/session/${sessionId}/prompt`)
      .send({
        prompt: [{ type: 'text', text: 'primary linked prompt' }],
        promptLinkId: link.id,
        promptLinkEdited: true,
      });
    expect(res.status).toBe(202);
    expect(res.body.promptId).toEqual(expect.any(String));

    await vi.waitFor(async () => {
      const [record] = await promptLinkStore.list({ kind: 'local' });
      expect(record?.sentCount).toBe(1);
      expect(record?.events.at(-1)).toMatchObject({
        kind: 'sent',
        sessionId,
        promptId: res.body.promptId,
        edited: true,
      });
    });
  });

  it('rejects an invalid promptLinkId with 400 before admission on POST /session/:id/prompt', async () => {
    const { app, sessionId, sendPromptMock } = makeHarness();

    const res = await request(app)
      .post(`/session/${sessionId}/prompt`)
      .send({
        prompt: [{ type: 'text', text: 'invalid link prompt' }],
        promptLinkId: 'bad',
      });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'invalid_prompt_link_id' });
    expect(sendPromptMock).not.toHaveBeenCalled();
  });

  it('does not record a prompt-link sent event when admission is rejected', async () => {
    const { app, sessionId, promptLinkStore, sendPromptMock } = makeHarness();
    const link = await promptLinkStore.create(
      { text: 'Rejected admission link' },
      { kind: 'local' },
    );
    sendPromptMock.mockImplementationOnce(() => {
      throw new Error('bridge rejected');
    });

    const res = await request(app)
      .post(`/session/${sessionId}/prompt`)
      .send({
        prompt: [{ type: 'text', text: 'rejected admission prompt' }],
        promptLinkId: link.id,
        promptLinkEdited: false,
      });
    expect(res.status).not.toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const [record] = await promptLinkStore.list({ kind: 'local' });
    expect(record?.sentCount).toBe(0);
    expect(
      record?.events.filter((event) => event.kind === 'sent'),
    ).toHaveLength(0);
  });

  it('does not double-count a prompt link on an idempotency-key retry', async () => {
    const { app, sessionId, promptLinkStore } = makeHarness();
    const link = await promptLinkStore.create(
      { text: 'Idempotent primary prompt', maxUses: 5 },
      { kind: 'local' },
    );
    const send = () =>
      request(app)
        .post(`/session/${sessionId}/prompt`)
        .send({
          prompt: [{ type: 'text', text: 'idempotent linked prompt' }],
          promptLinkId: link.id,
          promptLinkEdited: false,
          idempotencyKey: 'retry-link-key-1',
        });

    const first = await send();
    expect(first.status).toBe(202);
    const second = await send();
    expect(second.status).toBe(202);
    expect(second.body.promptId).toBe(first.body.promptId);
    await vi.waitFor(async () => {
      const [record] = await promptLinkStore.list({ kind: 'local' });
      expect(record?.sentCount).toBe(1);
    });
  });
});
