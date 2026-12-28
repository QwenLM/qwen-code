/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

afterEach(async () => {
  vi.clearAllMocks();
  await disposeCreatedQwenAcpServers();
});

function setupDirectVscodeServer() {
  const h = setupQwenAcpServer({
    // VS Code connects directly without a daemon privateParentCapability token.
    parentCapability: undefined,
    primaryDirectory: '/primary-workspace',
  });
  vi.spyOn(
    h.server as unknown as { getCallContext(id: string): unknown },
    'getCallContext',
  ).mockReturnValue({ signal: new AbortController().signal });

  const sid = '550e8400-e29b-41d4-a716-446655440000';
  h.live.add(sid);

  let currentTopic: string | undefined;
  const messages = [
    {
      type: 'user',
      uuid: 'msg-1',
      message: { role: 'user', content: 'First prompt' },
    },
    {
      type: 'assistant',
      uuid: 'asst-1',
      message: { role: 'assistant', content: 'First reply' },
    },
    {
      type: 'user',
      uuid: 'msg-2',
      message: { role: 'user', content: 'Second prompt' },
    },
  ];

  const customProvidersList = vi.fn(async () => [
    {
      providerId: 'acme',
      protocol: 'openai',
      baseUrl: 'https://user:pass@api.acme.example/v1',
    },
  ]);

  const config = {
    getSessionId: () => sid,
    getModel: () => 'acme/qwen3-coder',
    getWorkingDir: () => '/project-a',
    getTargetDir: () => '/project-a',
    getSessionArtifactProjectRoot: () => '/project-a',
    getCustomProviderManager: () => ({ list: customProvidersList }),
    getLoadedSettings: () => ({
      merged: {
        providers: {
          acme: { protocol: 'openai', apiKey: 'expanded-secret' },
        },
      },
      user: {
        originalSettings: {
          providers: {
            acme: { protocol: 'openai', apiKey: '${ACME_API_KEY}' },
          },
        },
      },
    }),
    getFileHistoryManager: () => ({
      getSnapshots: () => [{ messageId: 'msg-1' }, { messageId: 'msg-2' }],
    }),
    topicState: {
      getTopic: () => currentTopic,
      setTopic: (title: string) => {
        currentTopic = title;
      },
    },
  };

  let turnRunning = false;
  const session = {
    persistSessionCheckpoint: h.persistSessionCheckpoint,
    requireConfig: () => config,
    isTurnRunning: () => turnRunning,
    peekQueryRunner: () => ({ getMessages: () => messages }),
  };

  const deleteSession = vi.fn(async (_projectDir: string, id: string) => {
    h.live.delete(id);
    return true;
  });
  const setSessionTitle = vi.fn(
    async (_ctx: unknown, _id: string, title: string) => {
      currentTopic = title;
    },
  );
  const renameSession = vi.fn(
    async (_projectDir: string, id: string, title: string) => {
      h.emitManagerEvent({ type: 'sessionRenamed', sessionId: id, title });
      return { id, title };
    },
  );
  const rewind = vi.fn(
    async (
      _ctx: unknown,
      _id: string,
      _request: { userMessageId: string; scope?: string },
    ) => ({
      status: 'completed',
      filesChanged: ['src/index.ts'],
      failedFiles: [],
    }),
  );

  Object.assign(h.manager, {
    getActiveSessionIds: () => [...h.live],
    get: (id: string) => (h.live.has(id) ? session : undefined),
    requireSession: (id: string) => {
      if (!h.live.has(id)) throw new Error(`missing session ${id}`);
      return session;
    },
    deleteSession,
    setSessionTitle,
    renameSession,
    rewind,
  });

  return {
    ...h,
    sid,
    deleteSession,
    setSessionTitle,
    renameSession,
    rewind,
    customProvidersList,
    setTurnRunning: (value: boolean) => {
      turnRunning = value;
    },
  };
}

describe('QwenAcpServer VS Code direct ext methods', () => {
  it('allows direct non-daemon clients to initialize and invoke all 4 methods without parent capability', async () => {
    const h = setupDirectVscodeServer();

    await expect(
      h.server.initialize({
        protocolVersion: 1,
        clientCapabilities: {},
      }),
    ).resolves.toBeDefined();

    const accountInfo = await h.server.extMethod('getAccountInfo', {
      sessionId: h.sid,
    });
    expect(accountInfo).toEqual({
      authType: 'openai',
      model: 'acme/qwen3-coder',
      baseUrl: 'https://api.acme.example/v1',
      apiKeyEnvKey: 'ACME_API_KEY',
    });
    expect(h.customProvidersList).toHaveBeenCalledTimes(1);

    const renameLive = await h.server.extMethod('renameSession', {
      sessionId: h.sid,
      title: 'Live Renamed',
    });
    expect(renameLive).toEqual({ success: true });
    expect(h.setSessionTitle).toHaveBeenCalledWith(
      expect.anything(),
      h.sid,
      'Live Renamed',
    );
    expect(h.renameSession).toHaveBeenCalledWith(
      '/project-a',
      h.sid,
      'Live Renamed',
    );
    expect(h.sessionUpdate).toHaveBeenCalledWith({
      sessionId: h.sid,
      update: {
        sessionUpdate: 'session_info_update',
        title: 'Live Renamed',
      },
    });

    const rewindResult = await h.server.extMethod('rewindSession', {
      sessionId: h.sid,
      targetTurnIndex: 1,
      cwd: '/project-a',
    });
    expect(rewindResult).toEqual({
      success: true,
      targetTurnIndex: 1,
      filesChanged: ['src/index.ts'],
      filesFailed: [],
    });
    expect('historyBeforeRewind' in rewindResult).toBe(false);
    expect(h.rewind).toHaveBeenCalledWith(expect.anything(), h.sid, {
      userMessageId: 'msg-2',
      scope: 'both',
    });

    const deleteResult = await h.server.extMethod('deleteSession', {
      sessionId: h.sid,
      cwd: '/ignored-for-live',
    });
    expect(deleteResult).toEqual({ success: true });
    expect(h.manager.close).toHaveBeenCalledWith(h.sid);
    expect(h.deleteSession).toHaveBeenCalledWith('/project-a', h.sid);
  });

  it('handles offline renameSession and SESSION_NOT_FOUND cleanly', async () => {
    const h = setupDirectVscodeServer();
    const offlineId = '11111111-1111-4111-8111-111111111111';

    const ok = await h.server.extMethod('renameSession', {
      sessionId: offlineId,
      title: 'Offline Title',
      cwd: '/offline-workspace',
    });
    expect(ok).toEqual({ success: true });
    expect(h.setSessionTitle).not.toHaveBeenCalled();
    expect(h.renameSession).toHaveBeenCalledWith(
      '/offline-workspace',
      offlineId,
      'Offline Title',
    );

    h.renameSession.mockRejectedValueOnce(
      Object.assign(new Error('not found'), { code: 'SESSION_NOT_FOUND' }),
    );
    const missing = await h.server.extMethod('renameSession', {
      sessionId: offlineId,
      title: 'Missing',
    });
    expect(missing).toEqual({ success: false });
  });

  it('supports rewindFiles: false and rejects rewindSession while session is busy', async () => {
    const h = setupDirectVscodeServer();

    const conversationOnly = await h.server.extMethod('rewindSession', {
      sessionId: h.sid,
      targetTurnIndex: 0,
      rewindFiles: false,
    });
    expect(conversationOnly).toMatchObject({
      success: true,
      targetTurnIndex: 0,
    });
    expect('historyBeforeRewind' in conversationOnly).toBe(false);
    expect(h.rewind).toHaveBeenCalledWith(expect.anything(), h.sid, {
      userMessageId: 'msg-1',
      scope: 'conversation',
    });

    h.setTurnRunning(true);
    await expect(
      h.server.extMethod('rewindSession', {
        sessionId: h.sid,
        targetTurnIndex: 0,
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_busy' },
    });
  });

  it('leaves restoreSessionHistory returning JSON-RPC -32601 (Method not found)', async () => {
    const h = setupDirectVscodeServer();

    await expect(
      h.server.extMethod('restoreSessionHistory', {
        sessionId: h.sid,
        history: [],
      }),
    ).rejects.toThrow(RequestError);

    await expect(
      h.server.extMethod('restoreSessionHistory', {
        sessionId: h.sid,
        history: [],
      }),
    ).rejects.toMatchObject({ code: -32601 });
  });
});
