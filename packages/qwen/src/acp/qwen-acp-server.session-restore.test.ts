/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type ForkSessionRequest,
  type LoadSessionRequest,
  type ResumeSessionRequest,
} from '@agentclientprotocol/sdk';
import { AcpServer } from '@qwen-code/cli/acp';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveProjectTranscriptDirs } from '../legacy-transcript/legacy-paths.js';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const SESSION_ID = '4c8b15a9-f86e-45b2-8e4f-429f674349ea';

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
  vi.restoreAllMocks();
});

describe('session/load and session/resume error normalization', () => {
  const worktreeListing = Array.from(
    { length: 60 },
    (_, i) => `    - /Users/test/repo.worktrees/wt-${i}-${'x'.repeat(100)}`,
  ).join('\n');
  const hugeMissingMessage =
    `Invalid session identifier "${SESSION_ID}".\n` +
    `  Searched current project and same-repo worktrees:\n${worktreeListing}\n` +
    '  Use --list-sessions to see available sessions.';

  it.each(['loadSession', 'resumeSession', 'unstable_forkSession'] as const)(
    'maps missing-session INVALID_SESSION_IDENTIFIER in %s to bounded -32002 resourceNotFound',
    async (method) => {
      vi.spyOn(AcpServer.prototype, method).mockRejectedValue(
        new RequestError(-32602, hugeMissingMessage, {
          code: 'INVALID_SESSION_IDENTIFIER',
          sessionId: SESSION_ID,
          projectRoot: '/work',
        }),
      );
      const { server } = setupQwenAcpServer();
      const params: LoadSessionRequest &
        ResumeSessionRequest &
        ForkSessionRequest = {
        sessionId: SESSION_ID,
        cwd: '/work',
        mcpServers: [],
      };

      const err = await server[method](params).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RequestError);
      const rpcErr = err as RequestError;
      expect(rpcErr.code).toBe(-32002);
      expect(rpcErr.message).toBe(`Resource not found: session:${SESSION_ID}`);
      expect(rpcErr.data).toEqual({ uri: `session:${SESSION_ID}` });
      expect(Buffer.byteLength(rpcErr.message, 'utf8')).toBeLessThanOrEqual(
        1024,
      );
    },
  );

  it('maps NO_SESSIONS_FOUND to -32002 resourceNotFound with canonical session URI', async () => {
    vi.spyOn(AcpServer.prototype, 'loadSession').mockRejectedValue(
      new RequestError(-32002, 'No previous sessions found for /work.', {
        code: 'NO_SESSIONS_FOUND',
        sessionId: SESSION_ID,
        projectRoot: '/work',
      }),
    );
    const { server } = setupQwenAcpServer();

    await expect(
      server.loadSession({
        sessionId: SESSION_ID,
        cwd: '/work',
        mcpServers: [],
      }),
    ).rejects.toMatchObject({
      code: -32002,
      message: `Resource not found: session:${SESSION_ID}`,
      data: { uri: `session:${SESSION_ID}` },
    });
  });

  it('keeps -32602 for unsafe session identifiers while bounding message bytes <= 1024', async () => {
    const unsafeId = '../escape';
    vi.spyOn(AcpServer.prototype, 'loadSession').mockRejectedValue(
      new RequestError(
        -32602,
        `Invalid session identifier "${unsafeId}".\n${worktreeListing}`,
        {
          code: 'INVALID_SESSION_IDENTIFIER',
          sessionId: unsafeId,
          projectRoot: '/work',
        },
      ),
    );
    const { server } = setupQwenAcpServer();

    const err = await server
      .loadSession({ sessionId: unsafeId, cwd: '/work', mcpServers: [] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    const rpcErr = err as RequestError;
    expect(rpcErr.code).toBe(-32602);
    expect(Buffer.byteLength(rpcErr.message, 'utf8')).toBeLessThanOrEqual(1024);
    expect(rpcErr.message.endsWith('...')).toBe(true);
  });

  it('truncates oversized non-missing RequestError messages below 1024 UTF-8 bytes without splitting multi-byte chars', async () => {
    const oversizedUtf8 = '中'.repeat(500);
    vi.spyOn(AcpServer.prototype, 'resumeSession').mockRejectedValue(
      new RequestError(500, oversizedUtf8, { detail: 'overflow' }),
    );
    const { server } = setupQwenAcpServer();

    const err = await server
      .resumeSession({ sessionId: SESSION_ID, cwd: '/work', mcpServers: [] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    const rpcErr = err as RequestError;
    expect(rpcErr.code).toBe(500);
    expect(rpcErr.data).toEqual({ detail: 'overflow' });
    expect(Buffer.byteLength(rpcErr.message, 'utf8')).toBeLessThanOrEqual(1024);
    expect(rpcErr.message.endsWith('...')).toBe(true);
    expect(rpcErr.message).not.toContain('\uFFFD');
  });

  it('bounds oversized non-RequestError Error messages into a truncated -32603 RequestError', async () => {
    vi.spyOn(AcpServer.prototype, 'loadSession').mockRejectedValue(
      new Error(`EACCES: ${'a'.repeat(2000)}`),
    );
    const { server } = setupQwenAcpServer();

    const err = await server
      .loadSession({ sessionId: SESSION_ID, cwd: '/work', mcpServers: [] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    const rpcErr = err as RequestError;
    expect(rpcErr.code).toBe(-32603);
    expect(Buffer.byteLength(rpcErr.message, 'utf8')).toBeLessThanOrEqual(1024);
    expect(rpcErr.message.endsWith('...')).toBe(true);
  });
});

describe('restoring a session that 0.x recorded', () => {
  const baseUrl = 'https://models.test/v1';
  let root: string;
  let cwd: string;
  let dirs: ReturnType<typeof resolveProjectTranscriptDirs>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-legacy-restore-'));
    cwd = path.join(root, 'project');
    const home = path.join(root, 'qwen-home');
    vi.stubEnv('QWEN_HOME', home);
    vi.stubEnv('QWEN_CONFIG_DIR', home);
    vi.stubEnv('QWEN_RUNTIME_DIR', undefined);
    dirs = resolveProjectTranscriptDirs(home, cwd);
    fs.mkdirSync(dirs.legacyChatsDir, { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function record(modelId: string, first: object = {}) {
    const base = { sessionId: SESSION_ID, cwd };
    const records = [
      {
        uuid: 's',
        parentUuid: null,
        type: 'system',
        subtype: 'session_model',
        systemPayload: { modelId, authType: 'openai', baseUrl },
        ...first,
      },
      {
        uuid: 'u',
        parentUuid: 's',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hi' }] },
      },
    ];
    fs.writeFileSync(
      path.join(dirs.legacyChatsDir, `${SESSION_ID}.jsonl`),
      records.map((r) => `${JSON.stringify({ ...base, ...r })}\n`).join(''),
    );
  }

  function setup({ daemonChild = true, cliModel = '' } = {}) {
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: daemonChild ? 'secret' : undefined,
    });
    let model = 'openai/startup';
    const config = {
      getModel: () => model,
      getCliModel: () => cliModel || undefined,
      getPermissionMode: () => 'default',
      isPlanMode: () => false,
      getCustomProviderManager: () => ({
        list: async () => [
          { providerId: 'openai', protocol: 'openai', baseUrl },
        ],
      }),
      getModelProviderManager: () => ({
        listModels: async () =>
          ['openai/startup', 'openai/recorded'].map((key) => ({
            key,
            source: 'openai',
            capabilities: {},
          })),
      }),
    };
    manager['get'] = (id: string) =>
      live.has(id) ? { requireConfig: () => config } : undefined;
    const setModel = vi.fn(
      async (_ctx: unknown, _id: string, request: { model: string }) => {
        model = request.model;
      },
    );
    manager['setModel'] = setModel;
    const internals = server as unknown as {
      getCallContext: () => object;
      sessions: Map<string, object>;
    };
    internals.getCallContext = () => ({});
    const convertedPath = path.join(
      dirs.harnessProjectDir,
      `${SESSION_ID}.jsonl`,
    );
    const converted = () => fs.existsSync(convertedPath);
    const seen: boolean[] = [];
    const kernelRestore = async () => {
      seen.push(converted());
      live.add(SESSION_ID);
      internals.sessions.set(SESSION_ID, { host: { dispose: async () => {} } });
      return {
        models: { currentModelId: 'openai/startup', availableModels: [] },
      };
    };
    for (const method of ['loadSession', 'resumeSession'] as const) {
      vi.spyOn(AcpServer.prototype, method).mockImplementation(kernelRestore);
    }
    const params = { sessionId: SESSION_ID, cwd, mcpServers: [] };
    return { server, setModel, params, converted, seen };
  }

  it.each(['loadSession', 'resumeSession'] as const)(
    'converts it before %s and continues on its model',
    async (method) => {
      record('recorded');
      const { server, setModel, params, seen } = setup();

      const { models } = await server[method](params);
      expect(seen).toEqual([true]);
      expect(models?.currentModelId).toBe('openai/recorded');
      // For this session only: the user's default model stays as it is.
      expect(setModel).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        SESSION_ID,
        { model: 'openai/recorded', persisted: false },
      );

      // From then on the kernel's transcript has the model.
      await server[method](params);
      expect(setModel).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['its model is not configured', 'gone', {}],
    ['the server was started with a model', 'recorded', { cliModel: 'x' }],
  ])('keeps the startup model when %s', async (_, modelId, options) => {
    record(modelId);
    const { server, setModel, params } = setup(options);
    const { models } = await server.loadSession(params);
    expect(models?.currentModelId).toBe('openai/startup');
    expect(setModel).not.toHaveBeenCalled();
  });

  it('still opens the session when the model is refused', async () => {
    record('recorded');
    const { server, setModel, params } = setup();
    setModel.mockRejectedValue(new Error('not allowed'));
    const { models } = await server.loadSession(params);
    expect(setModel).toHaveBeenCalledOnce();
    expect(models?.currentModelId).toBe('openai/startup');
  });

  it('converts nothing for a client other than the daemon', async () => {
    record('recorded');
    const { server, params, converted } = setup({ daemonChild: false });
    await server.loadSession(params);
    expect(converted()).toBe(false);
  });

  it('says why a managed session cannot be restored', async () => {
    record('recorded', { subtype: 'managed_session_header_v1' });
    const { server, params, seen } = setup();
    await expect(server.loadSession(params)).rejects.toMatchObject({
      message: expect.stringContaining('managed engine'),
      data: { code: 'MANAGED_SESSION_NOT_SUPPORTED', sessionId: SESSION_ID },
    });
    expect(seen).toEqual([]);
  });
});
