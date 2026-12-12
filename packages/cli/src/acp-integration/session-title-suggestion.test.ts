/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  appendFile,
  mkdir,
  mkdtemp,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config, ResumedSessionData } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionTranscriptTooLargeError } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SESSION_TITLE_SUGGESTION_TIMEOUT_MS } from '@qwen-code/acp-bridge';
import {
  COLD_TITLE_SUGGESTION_MAX_BYTES,
  SESSION_TITLE_SUGGESTION_CHILD_TIMEOUT_MS,
  abortControllerMaps,
  cancelSessionTitleSuggestion,
  handleSessionTitleSuggest,
  type SessionTitleSuggestionHost,
} from './session-title-suggestion.js';

const VALID_ID = '11111111-1111-4111-8111-111111111111';
const STORAGE_ID = '22222222-2222-4222-8222-222222222222';

function makeConfig(opts?: {
  fastModel?: string;
  mainModel?: string;
  history?: Content[];
  displayTexts?: Array<string | null | undefined>;
  modPromptKeys?: Set<string>;
  generateJson?: ReturnType<typeof vi.fn>;
}): { config: Config; generateJson: ReturnType<typeof vi.fn> } {
  const generateJson =
    opts?.generateJson ??
    vi.fn(async () => ({ title: 'Add AI title button to rename' }));
  const config = {
    getTargetDir: () => '/tmp/workspace',
    getFastModel: () => opts?.fastModel,
    getModel: () => opts?.mainModel ?? 'qwen-plus',
    getLlmClient: () => ({
      getHistoryShallow: () => opts?.history ?? [],
    }),
    getChatRecordingService: () => ({
      getUserDisplayTextsForTitle: () => opts?.displayTexts ?? [],
      getModPromptKeysForTitle: () => opts?.modPromptKeys ?? new Set<string>(),
    }),
    getBaseLlmClient: () => ({ generateJson }),
    getOutputLanguageFilePath: () => undefined,
  } as unknown as Config;
  return { config, generateJson };
}

function makeResumedData(sessionId: string): ResumedSessionData {
  return {
    conversation: {
      sessionId,
      projectHash: 'hash',
      startTime: '2026-12-10T00:00:00.000Z',
      lastUpdated: '2026-12-10T00:01:00.000Z',
      messages: [
        {
          uuid: 'u-1',
          parentUuid: null,
          sessionId,
          timestamp: '2026-12-10T00:00:00.000Z',
          type: 'user',
          cwd: '/tmp/workspace',
          version: '0.29.8',
          message: {
            role: 'user',
            parts: [{ text: 'Investigate flaky webkit focus behavior' }],
          },
        },
        {
          uuid: 'a-1',
          parentUuid: 'u-1',
          sessionId,
          timestamp: '2026-12-10T00:00:05.000Z',
          type: 'assistant',
          cwd: '/tmp/workspace',
          version: '0.29.8',
          message: {
            role: 'model',
            parts: [{ text: 'Checking pointer event focus transitions.' }],
          },
        },
      ],
    },
    filePath: `/tmp/workspace/${sessionId}.jsonl`,
    lastCompletedUuid: 'a-1',
  };
}

describe('handleSessionTitleSuggest', () => {
  it('uses live session config and falls back to main model when fast model is unset', async () => {
    const { config: workspaceConfig } = makeConfig({ mainModel: 'ws-model' });
    const { config: liveConfig, generateJson } = makeConfig({
      fastModel: undefined,
      mainModel: 'session-main-model',
      history: [
        { role: 'user', parts: [{ text: 'Optimize session list caching' }] },
        { role: 'model', parts: [{ text: 'Adding ETag support now.' }] },
      ],
      generateJson: vi.fn(async () => ({
        title: 'Optimize session list caching',
      })),
    });

    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: (id) =>
        id === VALID_ID
          ? {
              assertHistoryContextAvailable: () => {},
              getConfig: () => liveConfig,
            }
          : undefined,
      runWithPinnedRuntimeBaseDir: vi.fn(),
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
    });

    expect(result).toEqual({
      sessionId: VALID_ID,
      title: 'Optimize session list caching',
    });
    expect(generateJson).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'session-main-model' }),
    );
    expect(host.runWithPinnedRuntimeBaseDir).not.toHaveBeenCalled();
  });

  it('rejects a live session with pending history deletion before reading history or calling the model', async () => {
    const getHistoryShallow = vi.fn(() => [
      { role: 'user', parts: [{ text: 'Deleted secret turn' }] },
      { role: 'model', parts: [{ text: 'Deleted reply' }] },
    ]);
    const generateJson = vi.fn();
    const liveConfig = {
      getTargetDir: () => '/tmp/workspace',
      getFastModel: () => 'qwen-turbo',
      getModel: () => 'qwen-plus',
      getLlmClient: () => ({ getHistoryShallow }),
      getBaseLlmClient: () => ({ generateJson }),
    } as unknown as Config;
    const host: SessionTitleSuggestionHost = {
      workspaceConfig: liveConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: (id) =>
        id === VALID_ID
          ? {
              assertHistoryContextAvailable: () => {
                throw Object.assign(
                  new Error('Reload the session before using its history'),
                  {
                    code: -32000,
                    data: { errorKind: 'session_history_context_unavailable' },
                  },
                );
              },
              getConfig: () => liveConfig,
            }
          : undefined,
      runWithPinnedRuntimeBaseDir: vi.fn(),
    };

    await expect(
      handleSessionTitleSuggest(host, { sessionId: VALID_ID }),
    ).rejects.toMatchObject({
      code: -32000,
      data: { errorKind: 'session_history_context_unavailable' },
    });
    expect(getHistoryShallow).not.toHaveBeenCalled();
    expect(generateJson).not.toHaveBeenCalled();
    expect(host.runWithPinnedRuntimeBaseDir).not.toHaveBeenCalled();
  });

  it('abortControllerMaps aborts every controller and clears all maps', () => {
    const first = new Map([['k1', new AbortController()]]);
    const second = new Map([['k2', new AbortController()]]);
    const c1 = first.get('k1')!;
    const c2 = second.get('k2')!;

    abortControllerMaps(first, second);

    expect(c1.signal.aborted).toBe(true);
    expect(c2.signal.aborted).toBe(true);
    expect(first.size).toBe(0);
    expect(second.size).toBe(0);
  });

  it('reports a server-side generation timeout as model_error rather than aborted', async () => {
    vi.useFakeTimers();
    try {
      const { config } = makeConfig({
        history: [
          { role: 'user', parts: [{ text: 'Investigate a hanging provider' }] },
          { role: 'model', parts: [{ text: 'Waiting on the model.' }] },
        ],
        generateJson: vi.fn(
          ({ abortSignal }: { abortSignal: AbortSignal }) =>
            new Promise((resolve) => {
              abortSignal.addEventListener('abort', () => resolve(undefined), {
                once: true,
              });
            }),
        ),
      });
      const host: SessionTitleSuggestionHost = {
        workspaceConfig: config,
        hostExecutionEngine: 'legacy',
        controllers: new Map(),
        getLiveSession: (id) =>
          id === VALID_ID
            ? {
                assertHistoryContextAvailable: () => {},
                getConfig: () => config,
              }
            : undefined,
        runWithPinnedRuntimeBaseDir: vi.fn(),
      };

      const pending = handleSessionTitleSuggest(host, { sessionId: VALID_ID });
      await vi.advanceTimersByTimeAsync(
        SESSION_TITLE_SUGGESTION_CHILD_TIMEOUT_MS + 1,
      );
      const result = await pending;

      expect(result).toEqual({
        sessionId: VALID_ID,
        title: null,
        reason: 'model_error',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to the persisted transcript with the live session config when live history is thin', async () => {
    const { config: workspaceConfig } = makeConfig({ mainModel: 'ws-model' });
    const { config: liveConfig, generateJson } = makeConfig({
      fastModel: 'live-fast-model',
      history: [{ role: 'user', parts: [{ text: 'only one live record' }] }],
      generateJson: vi.fn(async () => ({ title: 'Persisted fallback title' })),
    });
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: (id) =>
        id === VALID_ID
          ? {
              assertHistoryContextAvailable: () => {},
              getConfig: () => liveConfig,
            }
          : undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        loadSession: vi.fn(async () => makeResumedData(VALID_ID)),
        loadArchivedSession: vi.fn(),
      }),
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
    });

    expect(result.title).toBe('Persisted fallback title');
    expect(generateJson).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'live-fast-model' }),
    );
  });

  it('returns empty_history for a thin-history live session on a managed host without reading local storage', async () => {
    const { config: liveConfig } = makeConfig({
      history: [{ role: 'user', parts: [{ text: 'only one' }] }],
    });
    const createSessionService = vi.fn();
    const host: SessionTitleSuggestionHost = {
      workspaceConfig: liveConfig,
      hostExecutionEngine: 'managed',
      controllers: new Map(),
      getLiveSession: (id) =>
        id === VALID_ID
          ? {
              assertHistoryContextAvailable: () => {},
              getConfig: () => liveConfig,
            }
          : undefined,
      runWithPinnedRuntimeBaseDir: vi.fn(),
      createSessionService,
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
    });

    expect(result).toEqual({
      sessionId: VALID_ID,
      title: null,
      reason: 'empty_history',
    });
    expect(createSessionService).not.toHaveBeenCalled();
  });

  it('does not collide with a same-id workspace controller when cancelling a title', () => {
    const titleControllers = new Map([
      ['title-suggest:shared', new AbortController()],
    ]);
    const workspaceControllers = new Map([['shared', new AbortController()]]);

    expect(
      cancelSessionTitleSuggestion(titleControllers, { requestId: 'shared' }),
    ).toEqual({ requestId: 'shared', cancelled: true });
    expect(titleControllers.size).toBe(0);
    expect(workspaceControllers.get('shared')?.signal.aborted).toBe(false);

    abortControllerMaps(workspaceControllers, titleControllers);
    expect(workspaceControllers.size).toBe(0);
  });

  it('rejects a cold session on a managed host without reading local storage', async () => {
    const { config: workspaceConfig } = makeConfig();
    const createSessionService = vi.fn(() => ({
      getSessionLocation: vi.fn(async () => undefined),
      loadSession: vi.fn(),
      loadArchivedSession: vi.fn(),
    }));
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'managed',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService,
    };

    await expect(
      handleSessionTitleSuggest(host, { sessionId: VALID_ID }),
    ).rejects.toMatchObject({ code: -32002 });
    expect(createSessionService).not.toHaveBeenCalled();
  });

  it('returns empty_history when a thin-history live session has no persisted transcript', async () => {
    const { config: liveConfig } = makeConfig({
      history: [{ role: 'user', parts: [{ text: 'only one' }] }],
    });
    const host: SessionTitleSuggestionHost = {
      workspaceConfig: liveConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: (id) =>
        id === VALID_ID
          ? {
              assertHistoryContextAvailable: () => {},
              getConfig: () => liveConfig,
            }
          : undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => undefined),
        loadSession: vi.fn(),
        loadArchivedSession: vi.fn(),
      }),
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
    });

    expect(result).toEqual({
      sessionId: VALID_ID,
      title: null,
      reason: 'empty_history',
    });
  });

  it('returns transcript_too_large when a thin-history live session persisted transcript is oversized', async () => {
    const { config: liveConfig } = makeConfig({
      history: [{ role: 'user', parts: [{ text: 'only one' }] }],
    });
    const loadSession = vi.fn();
    const host: SessionTitleSuggestionHost = {
      workspaceConfig: liveConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: (id) =>
        id === VALID_ID
          ? {
              assertHistoryContextAvailable: () => {},
              getConfig: () => liveConfig,
            }
          : undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        getChatsDirForArchiveState: () => '/tmp/workspace/chats',
        loadSession,
        loadArchivedSession: vi.fn(),
      }),
      statFile: vi.fn(async () => ({
        size: COLD_TITLE_SUGGESTION_MAX_BYTES + 1,
      })),
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
    });

    expect(result).toEqual({
      sessionId: VALID_ID,
      title: null,
      reason: 'transcript_too_large',
    });
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('rejects a duplicate in-flight requestId', async () => {
    const { config: workspaceConfig } = makeConfig();
    const controllers = new Map<string, AbortController>();
    controllers.set('title-suggest:dup-req', new AbortController());
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers,
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: vi.fn(),
    };

    await expect(
      handleSessionTitleSuggest(host, {
        sessionId: VALID_ID,
        requestId: 'dup-req',
      }),
    ).rejects.toThrow('Duplicate title suggestion requestId');
  });

  it('loads cold active sessions read-only via SessionService using workspaceConfig', async () => {
    const { config: workspaceConfig, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      generateJson: vi.fn(async () => ({ title: 'Fix webkit focus flake' })),
    });
    const loadSession = vi.fn(async () => makeResumedData(VALID_ID));
    const loadArchivedSession = vi.fn();
    const createSessionService = vi.fn(() => ({
      getSessionLocation: vi.fn(async () => 'active' as const),
      loadSession,
      loadArchivedSession,
    }));

    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) =>
        fn({ merged: { worktree: { root: '/tmp/wt' } } }),
      createSessionService,
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
    });

    expect(result).toEqual({
      sessionId: VALID_ID,
      title: 'Fix webkit focus flake',
    });
    expect(createSessionService).toHaveBeenCalledWith('/tmp/workspace', {
      worktreeRoot: '/tmp/wt',
    });
    expect(loadSession).toHaveBeenCalledWith(VALID_ID, {
      maxBytes: COLD_TITLE_SUGGESTION_MAX_BYTES,
      throwOnNonEnoentError: true,
    });
    expect(loadArchivedSession).not.toHaveBeenCalled();
    expect(generateJson).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'qwen-turbo' }),
    );
  });

  it('loads archived standalone sessions using archiveState and storageSessionId', async () => {
    const { config: workspaceConfig } = makeConfig({
      generateJson: vi.fn(async () => ({ title: 'Archived standalone task' })),
    });
    const loadArchivedSession = vi.fn(async () => makeResumedData(STORAGE_ID));
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(),
        loadSession: vi.fn(),
        loadArchivedSession,
      }),
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
      storageSessionId: STORAGE_ID,
      archiveState: 'archived',
    });

    expect(result).toEqual({
      sessionId: VALID_ID,
      title: 'Archived standalone task',
    });
    expect(loadArchivedSession).toHaveBeenCalledWith(STORAGE_ID, {
      maxBytes: COLD_TITLE_SUGGESTION_MAX_BYTES,
      throwOnNonEnoentError: true,
    });
  });

  it('enforces the same cold byte cap on active transcripts before calling loadSession', async () => {
    const { config: workspaceConfig } = makeConfig();
    const loadSession = vi.fn();
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        getChatsDirForArchiveState: () => '/tmp/workspace/chats',
        loadSession,
        loadArchivedSession: vi.fn(),
      }),
      statFile: vi.fn(async () => ({
        size: COLD_TITLE_SUGGESTION_MAX_BYTES + 1,
      })),
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
    });

    expect(result).toEqual({
      sessionId: VALID_ID,
      title: null,
      reason: 'transcript_too_large',
    });
    expect(loadSession).not.toHaveBeenCalled();
    // The cap must stat the real active transcript path, not a detached one.
    expect(host.statFile).toHaveBeenCalledWith(
      path.join('/tmp/workspace/chats', `${VALID_ID}.jsonl`),
    );
  });

  it('accepts an active transcript exactly at the cold byte cap', async () => {
    const { config: workspaceConfig } = makeConfig();
    const loadSession = vi.fn(async () => makeResumedData(VALID_ID));
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        getChatsDirForArchiveState: () => '/tmp/workspace/chats',
        loadSession,
        loadArchivedSession: vi.fn(),
      }),
      statFile: vi.fn(async () => ({ size: COLD_TITLE_SUGGESTION_MAX_BYTES })),
    };

    await expect(
      handleSessionTitleSuggest(host, { sessionId: VALID_ID }),
    ).resolves.toEqual({
      sessionId: VALID_ID,
      title: 'Add AI title button to rename',
    });
    expect(loadSession).toHaveBeenCalledWith(VALID_ID, {
      maxBytes: COLD_TITLE_SUGGESTION_MAX_BYTES,
      throwOnNonEnoentError: true,
    });
  });

  it('falls through to loading when the active transcript stat reports ENOENT', async () => {
    const { config: workspaceConfig } = makeConfig();
    const loadSession = vi.fn(async () => makeResumedData(VALID_ID));
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        getChatsDirForArchiveState: () => '/tmp/workspace/chats',
        loadSession,
        loadArchivedSession: vi.fn(),
      }),
      statFile: vi.fn(async () => {
        throw Object.assign(new Error('file vanished'), { code: 'ENOENT' });
      }),
    };

    await expect(
      handleSessionTitleSuggest(host, { sessionId: VALID_ID }),
    ).resolves.toMatchObject({ title: 'Add AI title button to rename' });
    expect(loadSession).toHaveBeenCalledOnce();
  });

  it('propagates non-ENOENT active stat errors', async () => {
    const { config: workspaceConfig } = makeConfig();
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        getChatsDirForArchiveState: () => '/tmp/workspace/chats',
        loadSession: vi.fn(),
        loadArchivedSession: vi.fn(),
      }),
      statFile: vi.fn(async () => {
        throw Object.assign(new Error('permission denied'), {
          code: 'EACCES',
        });
      }),
    };

    await expect(
      handleSessionTitleSuggest(host, { sessionId: VALID_ID }),
    ).rejects.toThrow('permission denied');
  });

  it('rejects a transcript appended after the outer stat before loading', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'title-cap-race-'));
    const workspace = path.join(root, 'workspace');
    const qwenHome = path.join(root, '.qwen');
    const { config: workspaceConfig, generateJson } = makeConfig();
    vi.spyOn(workspaceConfig, 'getTargetDir').mockReturnValue(workspace);
    try {
      await mkdir(workspace, { recursive: true });
      const filePath = await Storage.runWithRuntimeBaseDir(
        qwenHome,
        workspace,
        () => {
          const service = new SessionService(workspace);
          return path.join(
            service.getChatsDirForArchiveState('active'),
            `${VALID_ID}.jsonl`,
          );
        },
      );
      const records: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 602; i++) {
        records.push({
          uuid: `record-${i}`,
          parentUuid: i === 0 ? null : `record-${i - 1}`,
          sessionId: VALID_ID,
          timestamp: new Date(1_700_000_000_000 + i).toISOString(),
          type: i === 0 ? 'user' : 'assistant',
          cwd: workspace,
          version: '1.0.0',
          message: {
            role: i === 0 ? 'user' : 'model',
            parts: [{ text: i === 0 ? 'Cold cap race' : `Answer ${i}` }],
          },
        });
      }
      const [first, ...rest] = records;
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, `${JSON.stringify(first)}\n`);
      const append = rest
        .map((record, i) =>
          JSON.stringify({
            ...record,
            padding: `padding-${i}-` + 'x'.repeat(30_000),
          }),
        )
        .join('\n');
      const host: SessionTitleSuggestionHost = {
        workspaceConfig,
        hostExecutionEngine: 'legacy',
        controllers: new Map(),
        getLiveSession: () => undefined,
        runWithPinnedRuntimeBaseDir: async (cwd, fn) =>
          Storage.runWithRuntimeBaseDir(qwenHome, cwd, () => fn(null)),
        createSessionService: (cwd) => new SessionService(cwd),
        statFile: async (filePath) => {
          const before = await stat(filePath);
          expect(before.size).toBeLessThan(COLD_TITLE_SUGGESTION_MAX_BYTES);
          await appendFile(filePath, append);
          return before;
        },
      };

      await expect(
        handleSessionTitleSuggest(host, { sessionId: VALID_ID }),
      ).resolves.toEqual({
        sessionId: VALID_ID,
        title: null,
        reason: 'transcript_too_large',
      });
      expect((await stat(filePath)).size).toBeGreaterThan(
        COLD_TITLE_SUGGESTION_MAX_BYTES,
      );
      expect(generateJson).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('stats the storage id active transcript when storageSessionId differs', async () => {
    const { config: workspaceConfig } = makeConfig();
    const loadSession = vi.fn();
    const getChatsDirForArchiveState = vi.fn(
      (state: 'active' | 'archived') => `/tmp/workspace/${state}`,
    );
    const statFile = vi.fn(async () => ({
      size: COLD_TITLE_SUGGESTION_MAX_BYTES + 1,
    }));
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        getChatsDirForArchiveState,
        loadSession,
        loadArchivedSession: vi.fn(),
      }),
      statFile,
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
      storageSessionId: STORAGE_ID,
      archiveState: 'active',
    });

    expect(result.reason).toBe('transcript_too_large');
    expect(getChatsDirForArchiveState).toHaveBeenCalledWith('active');
    expect(statFile).toHaveBeenCalledWith(
      path.join('/tmp/workspace/active', `${STORAGE_ID}.jsonl`),
    );
    expect(loadSession).not.toHaveBeenCalled();
  });

  it('returns transcript_too_large when SessionTranscriptTooLargeError is thrown', async () => {
    const { config: workspaceConfig } = makeConfig();
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        loadSession: vi.fn(async () => {
          throw new SessionTranscriptTooLargeError('too large', 2048, 1024);
        }),
        loadArchivedSession: vi.fn(),
      }),
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
    });

    expect(result).toEqual({
      sessionId: VALID_ID,
      title: null,
      reason: 'transcript_too_large',
    });
  });

  it('throws resourceNotFound when missing and session_conflict when conflicted', async () => {
    const { config: workspaceConfig } = makeConfig();
    const missingHost: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => undefined),
        loadSession: vi.fn(),
        loadArchivedSession: vi.fn(),
      }),
    };
    await expect(
      handleSessionTitleSuggest(missingHost, { sessionId: VALID_ID }),
    ).rejects.toMatchObject({ code: -32002 });

    const conflictHost: SessionTitleSuggestionHost = {
      ...missingHost,
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'conflict' as const),
        loadSession: vi.fn(),
        loadArchivedSession: vi.fn(),
      }),
    };
    await expect(
      handleSessionTitleSuggest(conflictHost, { sessionId: VALID_ID }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_conflict' },
    });
  });

  it('aborts an in-flight suggestion when cancelSessionTitleSuggestion is called', async () => {
    let observedSignal: AbortSignal | undefined;
    const { config: workspaceConfig } = makeConfig({
      generateJson: vi.fn(
        async (args: { abortSignal: AbortSignal }) =>
          await new Promise<Record<string, unknown>>((_resolve, reject) => {
            observedSignal = args.abortSignal;
            args.abortSignal.addEventListener(
              'abort',
              () => reject(new Error('aborted')),
              { once: true },
            );
          }),
      ),
    });
    const controllers = new Map<string, AbortController>();
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers,
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        loadSession: vi.fn(async () => makeResumedData(VALID_ID)),
        loadArchivedSession: vi.fn(),
      }),
    };

    const pending = handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
      requestId: 'req-42',
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(
      cancelSessionTitleSuggestion(controllers, { requestId: 'req-42' }),
    ).toEqual({ requestId: 'req-42', cancelled: true });

    const result = await pending;
    expect(observedSignal?.aborted).toBe(true);
    expect(result).toEqual({
      sessionId: VALID_ID,
      title: null,
      reason: 'aborted',
    });
    expect(controllers.size).toBe(0);
  });

  it('does not delete a replacement controller when an earlier cancelled request settles later with the same requestId', async () => {
    let releaseFirst: (() => void) | undefined;
    let callCount = 0;
    let secondSignal: AbortSignal | undefined;
    const { config: workspaceConfig } = makeConfig({
      generateJson: vi.fn(
        async ({ abortSignal }: { abortSignal: AbortSignal }) => {
          callCount += 1;
          if (callCount === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
            throw new Error('aborted');
          }
          secondSignal = abortSignal;
          return await new Promise<Record<string, unknown>>(
            (_resolve, reject) => {
              abortSignal.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true },
              );
            },
          );
        },
      ),
    });
    const controllers = new Map<string, AbortController>();
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers,
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        loadSession: vi.fn(async () => makeResumedData(VALID_ID)),
        loadArchivedSession: vi.fn(),
      }),
    };

    const first = handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
      requestId: 'reused-req',
    });
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());

    // Cancel removes the first controller from the map before its finally runs.
    expect(
      cancelSessionTitleSuggestion(controllers, { requestId: 'reused-req' }),
    ).toEqual({ requestId: 'reused-req', cancelled: true });

    // A second request reuses the same requestId before the first settles.
    const second = handleSessionTitleSuggest(host, {
      sessionId: VALID_ID,
      requestId: 'reused-req',
    });
    await vi.waitFor(() => expect(secondSignal).toBeDefined());

    // Settling the first request must NOT evict the second controller.
    releaseFirst?.();
    await first;
    expect(
      cancelSessionTitleSuggestion(controllers, { requestId: 'reused-req' }),
    ).toEqual({ requestId: 'reused-req', cancelled: true });
    expect(secondSignal?.aborted).toBe(true);
    await second;
  });

  it('accepts Arena-suffixed session ids at the handler validation boundary (matching daemon isValidSessionId)', async () => {
    const arenaId = `${VALID_ID}-agent-coder`;
    const { config: workspaceConfig } = makeConfig({
      generateJson: vi.fn(async () => ({ title: 'Arena coder sub-session' })),
    });
    const loadSession = vi.fn(async () => makeResumedData(arenaId));
    const host: SessionTitleSuggestionHost = {
      workspaceConfig,
      hostExecutionEngine: 'legacy',
      controllers: new Map(),
      getLiveSession: () => undefined,
      runWithPinnedRuntimeBaseDir: async (_cwd, fn) => fn(null),
      createSessionService: () => ({
        getSessionLocation: vi.fn(async () => 'active' as const),
        loadSession,
        loadArchivedSession: vi.fn(),
      }),
    };

    const result = await handleSessionTitleSuggest(host, {
      sessionId: arenaId,
    });

    expect(result).toEqual({
      sessionId: arenaId,
      title: 'Arena coder sub-session',
    });
    expect(loadSession).toHaveBeenCalledWith(arenaId, {
      maxBytes: COLD_TITLE_SUGGESTION_MAX_BYTES,
      throwOnNonEnoentError: true,
    });
  });

  it('keeps child timeout strictly below the bridge backstop timeout', () => {
    expect(SESSION_TITLE_SUGGESTION_CHILD_TIMEOUT_MS).toBeGreaterThan(0);
    expect(SESSION_TITLE_SUGGESTION_CHILD_TIMEOUT_MS).toBeLessThan(
      SESSION_TITLE_SUGGESTION_TIMEOUT_MS,
    );
  });
});
