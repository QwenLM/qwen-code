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
import {
  LOAD_REPLAY_META_KEY,
  LOAD_REPLAY_MODE_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import { AcpServer } from '@qwen-code/cli/acp';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as folderTrust from '../legacy-folder-trust.js';
import { resolveProjectTranscriptDirs } from '../legacy-transcript/legacy-paths.js';
import * as sessionData from './ext/session-data.js';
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

  function record(mode: Record<string, unknown>, engine = 'legacy') {
    const records = [
      ['session_execution_engine', { version: 1, engine }],
      ['session_model', { modelId: 'm', authType: 'openai' }],
      ['session_approval_mode', mode],
    ].map(([subtype, systemPayload], i) => ({
      uuid: `s${i}`,
      type: 'system',
      cwd,
      subtype,
      systemPayload,
    }));
    fs.writeFileSync(
      path.join(dirs.legacyChatsDir, `${SESSION_ID}.jsonl`),
      [
        ...records,
        {
          uuid: 'u',
          type: 'user',
          cwd,
          message: { role: 'user', parts: [{ text: 'hi' }] },
        },
      ]
        .map((entry, i, all) =>
          JSON.stringify({ parentUuid: all[i - 1]?.uuid ?? null, ...entry }),
        )
        .join('\n'),
    );
  }

  function setup({ daemonChild = true } = {}) {
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: daemonChild ? 'secret' : undefined,
      readModelLookup: (modelCwd) => ({
        providers: {
          [modelCwd === root ? 'root-openai' : 'openai']: {
            protocol: 'openai',
            baseUrl: 'http://a/v1',
            model: 'm',
            models: [{ model: 'm' }],
          },
        },
        routes: [],
        selectedType: 'openai',
      }),
    });
    const state = { permission: 'default', plan: false };
    const config = {
      getPermissionMode: () => state.permission,
      setPermissionMode: vi.fn((mode: string) => {
        state.permission = mode;
      }),
      isPlanMode: () => state.plan,
      isPlanEnabled: () => true,
      getModel: () => 'openai/m',
    };
    manager['requireSession'] = () => ({
      requireConfig: () => config,
      persistSessionCheckpoint: async () => {},
    });
    manager['get'] = (id: string) =>
      live.has(id) ? { requireConfig: () => config } : undefined;
    manager['setPlanMode'] = async (_c: unknown, _i: string, on: boolean) => {
      state.plan = on;
    };
    (server as unknown as { getCallContext: () => object }).getCallContext =
      () => ({});
    const convertedPath = path.join(
      dirs.harnessProjectDir,
      `${SESSION_ID}.jsonl`,
    );
    const kernelRestore = vi.fn(async () => {
      expect(fs.existsSync(convertedPath)).toBe(true);
      live.add(SESSION_ID);
      return { modes: { currentModeId: 'default', availableModes: [] } };
    });
    const params = { sessionId: SESSION_ID, cwd, mcpServers: [] };
    return { server, state, config, kernelRestore, params, convertedPath };
  }

  it.each(['loadSession', 'resumeSession'] as const)(
    'converts it before %s and restores its model and mode',
    async (method) => {
      record({ mode: 'auto-edit' });
      const t = setup();
      vi.spyOn(AcpServer.prototype, method).mockImplementation(t.kernelRestore);

      const response = await t.server[method](t.params);
      expect(response.modes?.currentModeId).toBe('auto-edit');
      expect(t.state).toEqual({ permission: 'acceptEdits', plan: false });
      expect(fs.readFileSync(t.convertedPath, 'utf8')).toContain(
        '"model":"openai/m"',
      );
    },
  );

  it.each([SESSION_ID, 42])(
    'uses the recorded worktree root to resolve the model with sidecar session ID %s',
    async (sidecarSessionId) => {
      record({ mode: 'default' });
      const originalCwd = path.dirname(cwd);
      fs.writeFileSync(
        path.join(dirs.legacyChatsDir, `${SESSION_ID}.worktree.json`),
        JSON.stringify({
          originalCwd,
          worktreePath: path.join(originalCwd, '.worktrees', 'feature'),
          slug: 'feature',
          sessionId: sidecarSessionId,
        }),
      );
      const t = setup();
      vi.spyOn(AcpServer.prototype, 'loadSession').mockImplementation(
        t.kernelRestore,
      );

      await t.server.loadSession(t.params);
      const entries = fs
        .readFileSync(t.convertedPath, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown);
      expect(entries).toContainEqual(
        expect.objectContaining({
          type: 'runtime-config',
          model: 'root-openai/m',
        }),
      );
      expect(entries).toContainEqual(
        expect.objectContaining({
          type: 'worktree-state',
          worktreeSession: expect.objectContaining({
            originalCwd,
            sessionId: SESSION_ID,
          }),
        }),
      );
    },
  );

  it('restores plan with the mode it returns to', async () => {
    record({ mode: 'plan', prePlanMode: 'yolo' });
    const t = setup();
    vi.spyOn(AcpServer.prototype, 'loadSession').mockImplementation(
      t.kernelRestore,
    );
    const { modes } = await t.server.loadSession(t.params);
    expect(modes).toMatchObject({
      currentModeId: 'plan',
      _meta: { planExecutionMode: 'yolo' },
    });
  });

  it('keeps plan active when its recorded execution mode is refused', async () => {
    record({ mode: 'plan', planExecutionMode: 'yolo' });
    const t = setup();
    t.config.setPermissionMode.mockImplementation((mode) => {
      if (mode === 'yolo') {
        throw new Error(
          'Cannot enable privileged modes in an untrusted folder.',
        );
      }
      t.state.permission = mode;
    });
    vi.spyOn(AcpServer.prototype, 'loadSession').mockImplementation(
      t.kernelRestore,
    );

    const { modes } = await t.server.loadSession(t.params);
    expect(modes).toMatchObject({
      currentModeId: 'plan',
      _meta: { planExecutionMode: 'default' },
    });
  });

  it('does not bring the recorded mode back on a later restore', async () => {
    record({ mode: 'yolo' });
    const t = setup();
    vi.spyOn(AcpServer.prototype, 'loadSession').mockImplementation(
      t.kernelRestore,
    );
    await t.server.loadSession(t.params);
    expect(t.state.permission).toBe('yolo');

    t.state.permission = 'default';
    const { modes } = await t.server.loadSession(t.params);
    expect(modes?.currentModeId).toBe('default');
  });

  it('still restores the session when the mode is refused', async () => {
    record({ mode: 'yolo' });
    const t = setup();
    t.config.setPermissionMode.mockImplementation(() => {
      throw new Error('Cannot enable privileged modes in an untrusted folder.');
    });
    vi.spyOn(AcpServer.prototype, 'loadSession').mockImplementation(
      t.kernelRestore,
    );
    const { modes } = await t.server.loadSession(t.params);
    expect(modes?.currentModeId).toBe('default');
  });

  it('converts it for other ACP clients without changing their mode', async () => {
    record({ mode: 'yolo' });
    const t = setup({ daemonChild: false });
    vi.spyOn(AcpServer.prototype, 'loadSession').mockImplementation(
      t.kernelRestore,
    );
    await t.server.loadSession(t.params);
    expect(t.config.setPermissionMode).not.toHaveBeenCalled();
  });

  it('converts the source of a fork', async () => {
    record({ mode: 'yolo' });
    const t = setup();
    vi.spyOn(AcpServer.prototype, 'unstable_forkSession').mockImplementation(
      async () => ({ sessionId: SESSION_ID, ...(await t.kernelRestore()) }),
    );
    await t.server.unstable_forkSession(t.params);
    expect(t.kernelRestore).toHaveBeenCalledOnce();
  });

  it('says why a managed session cannot be restored', async () => {
    record({ mode: 'yolo' }, 'managed');
    const t = setup();
    vi.spyOn(AcpServer.prototype, 'loadSession').mockImplementation(
      t.kernelRestore,
    );
    await expect(t.server.loadSession(t.params)).rejects.toMatchObject({
      message: expect.stringContaining('managed engine'),
      data: { code: 'MANAGED_SESSION_NOT_SUPPORTED', sessionId: SESSION_ID },
    });
    expect(t.kernelRestore).not.toHaveBeenCalled();
  });

  it('requires workspace trust before first importing a daemon session for bulk replay', async () => {
    vi.spyOn(folderTrust, 'isLegacyFolderTrusted').mockReturnValue(false);
    record({ mode: 'default' });
    const t = setup();
    vi.spyOn(AcpServer.prototype, 'resumeSession').mockImplementation(
      t.kernelRestore,
    );

    await expect(
      t.server.loadSession({
        ...t.params,
        _meta: {
          [LOAD_REPLAY_MODE_META_KEY]: sessionData.LOAD_REPLAY_BULK_MODE,
        },
      }),
    ).rejects.toMatchObject({
      code: -32001,
      data: { errorKind: 'directory_not_trusted', path: cwd },
    });
    expect(t.kernelRestore).not.toHaveBeenCalled();
    expect(fs.existsSync(t.convertedPath)).toBe(false);
  });

  it('keeps the imported approval mode when bulk replay exceeds its size limit', async () => {
    record({ mode: 'plan' });
    const t = setup();
    vi.spyOn(AcpServer.prototype, 'resumeSession').mockImplementation(
      t.kernelRestore,
    );
    vi.spyOn(
      sessionData,
      'buildSessionLoadReplayPayload',
    ).mockRejectedValueOnce(
      new RequestError(-32012, 'Load replay exceeds maximum size', {
        errorKind: 'transcript_page_too_large',
      }),
    );

    const response = await t.server.loadSession({
      ...t.params,
      _meta: { [LOAD_REPLAY_MODE_META_KEY]: sessionData.LOAD_REPLAY_BULK_MODE },
    });

    expect(response.modes?.currentModeId).toBe('plan');
    expect(response._meta?.[LOAD_REPLAY_META_KEY]).toMatchObject({
      updates: [],
      partial: true,
      replayError: 'Load replay exceeds maximum size',
    });
  });

  it('refuses to convert a daemon session when cleanup cannot reach the copy', async () => {
    const runtimeDir = path.join(root, 'separate-runtime');
    vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
    dirs = resolveProjectTranscriptDirs(
      runtimeDir,
      cwd,
      process.platform,
      path.join(root, 'qwen-home'),
    );
    fs.mkdirSync(dirs.legacyChatsDir, { recursive: true });
    record({ mode: 'default' });
    const t = setup();
    vi.spyOn(AcpServer.prototype, 'loadSession').mockImplementation(
      t.kernelRestore,
    );

    await expect(t.server.loadSession(t.params)).rejects.toMatchObject({
      data: { code: 'LEGACY_SESSION_SEPARATE_STORAGE', sessionId: SESSION_ID },
    });
    expect(t.kernelRestore).not.toHaveBeenCalled();
    expect(fs.existsSync(t.convertedPath)).toBe(false);
    expect(
      fs.existsSync(path.join(dirs.legacyChatsDir, `${SESSION_ID}.jsonl`)),
    ).toBe(true);
  });
});
