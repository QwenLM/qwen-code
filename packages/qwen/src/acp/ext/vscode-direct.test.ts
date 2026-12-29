/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_TITLE_MAX_LENGTH } from './session-title.js';
import {
  createVscodeDirectHandlers,
  VSCODE_DIRECT_EXT_METHODS,
  type AccountInfoConfig,
  type VscodeDirectHost,
} from './vscode-direct.js';

function createHandlers(overrides: Partial<VscodeDirectHost> = {}) {
  const live = new Set<string>();
  const configs = new Map<string, AccountInfoConfig>();
  const deleteSession = vi.fn(async () => true);
  const setSessionTitle = vi.fn(async () => {});
  const renameSession = vi.fn(async () => ({}));
  const rewindSession = vi.fn(async () => ({
    success: true,
    targetTurnIndex: 0,
    filesChanged: ['src/a.ts'],
    filesFailed: [],
  }));
  const markManualTitle = vi.fn(
    async (_sessionId: string, fn: () => Promise<void>) => {
      await fn();
    },
  );

  const host: VscodeDirectHost = {
    isLive: (id) => live.has(id),
    getPrimaryDirectory: () => '/primary',
    getActiveSessionIds: () => [...live],
    getSessionConfig: (id) => configs.get(id),
    getSessionProjectRoot: (id) =>
      configs.get(id)?.getSessionArtifactProjectRoot?.(),
    deleteSession,
    setSessionTitle,
    renameSession,
    markManualTitle,
    rewindSession,
    readRawSettings: () => undefined,
    ...overrides,
  };

  const map = new Map(createVscodeDirectHandlers(host));
  const call = (method: string, params: Record<string, unknown>) =>
    map.get(method)!(params);

  return {
    live,
    configs,
    deleteSession,
    setSessionTitle,
    renameSession,
    rewindSession,
    markManualTitle,
    call,
  };
}

describe('vscode-direct ext handlers', () => {
  const tempDirs: string[] = [];
  const originalQwenHome = process.env['QWEN_HOME'];

  afterEach(() => {
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('deleteSession', () => {
    it('deletes an offline session using requested cwd and normalizes UUIDs', async () => {
      const h = createHandlers();
      const upperUuid = '550E8400-E29B-41D4-A716-446655440000';
      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.deleteSession, {
        sessionId: upperUuid,
        cwd: '/workspace/a',
      });

      expect(result).toEqual({ success: true });
      expect(h.deleteSession).toHaveBeenCalledWith(
        '/workspace/a',
        upperUuid.toLowerCase(),
      );
    });

    it('uses live session project root and closes live session before deleting', async () => {
      const closeLiveSession = vi.fn(async () => {});
      const h = createHandlers({ closeLiveSession });
      h.live.add('sess-live');
      h.configs.set('sess-live', {
        getSessionArtifactProjectRoot: () => '/live-root',
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.deleteSession, {
        sessionId: 'sess-live',
        cwd: '/different-cwd',
      });

      expect(result).toEqual({ success: true });
      expect(closeLiveSession).toHaveBeenCalledWith('sess-live');
      expect(h.deleteSession).toHaveBeenCalledWith('/live-root', 'sess-live');
    });

    it('falls back to primary directory when cwd is omitted and returns false when missing', async () => {
      const deleteSession = vi.fn(async () => false);
      const h = createHandlers({ deleteSession });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.deleteSession, {
        sessionId: 'sess-missing',
      });

      expect(result).toEqual({ success: false });
      expect(deleteSession).toHaveBeenCalledWith('/primary', 'sess-missing');
    });

    it('rejects invalid sessionId or non-string cwd', async () => {
      const h = createHandlers();
      for (const badId of ['', '   ', 123, '../escape', 'a/b', 'a\\b']) {
        await expect(
          h.call(VSCODE_DIRECT_EXT_METHODS.deleteSession, {
            sessionId: badId,
          }),
        ).rejects.toMatchObject({ code: -32602 });
      }
      await expect(
        h.call(VSCODE_DIRECT_EXT_METHODS.deleteSession, {
          sessionId: 'sess-1',
          cwd: 42,
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  describe('renameSession', () => {
    it('uses setSessionTitle and persists via renameSession when session is live', async () => {
      const h = createHandlers();
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getSessionArtifactProjectRoot: () => '/project-root',
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.renameSession, {
        sessionId: 'sess-1',
        title: 'New Title',
      });

      expect(result).toEqual({ success: true });
      expect(h.markManualTitle).toHaveBeenCalledWith(
        'sess-1',
        expect.any(Function),
      );
      expect(h.setSessionTitle).toHaveBeenCalledWith('sess-1', 'New Title');
      expect(h.renameSession).toHaveBeenCalledWith(
        '/project-root',
        'sess-1',
        'New Title',
      );
    });

    it('succeeds for a live session whose transcript file does not exist yet', async () => {
      const notFound = Object.assign(new Error('not found'), {
        code: 'SESSION_NOT_FOUND',
      });
      const h = createHandlers({
        renameSession: vi.fn(async () => {
          throw notFound;
        }),
      });
      h.live.add('sess-new');

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.renameSession, {
        sessionId: 'sess-new',
        title: 'First Title',
      });

      expect(result).toEqual({ success: true });
      expect(h.setSessionTitle).toHaveBeenCalledWith('sess-new', 'First Title');
    });

    it('uses renameSession when session is offline without calling setSessionTitle', async () => {
      const h = createHandlers();

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.renameSession, {
        sessionId: 'sess-offline',
        title: 'Offline Title',
        cwd: '/offline-dir',
      });

      expect(result).toEqual({ success: true });
      expect(h.setSessionTitle).not.toHaveBeenCalled();
      expect(h.renameSession).toHaveBeenCalledWith(
        '/offline-dir',
        'sess-offline',
        'Offline Title',
      );
    });

    it('returns { success: false } when offline session is not found', async () => {
      const notFound = Object.assign(new Error('not found'), {
        code: 'SESSION_NOT_FOUND',
      });
      const h = createHandlers({
        renameSession: vi.fn(async () => {
          throw notFound;
        }),
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.renameSession, {
        sessionId: 'sess-ghost',
        title: 'Ghost',
      });

      expect(result).toEqual({ success: false });
    });

    it('rethrows unexpected errors from offline renameSession', async () => {
      const h = createHandlers({
        renameSession: vi.fn(async () => {
          throw new Error('disk full');
        }),
      });

      await expect(
        h.call(VSCODE_DIRECT_EXT_METHODS.renameSession, {
          sessionId: 'sess-offline',
          title: 'Title',
        }),
      ).rejects.toThrow('disk full');
    });

    it('validates sessionId and title length', async () => {
      const h = createHandlers();
      await expect(
        h.call(VSCODE_DIRECT_EXT_METHODS.renameSession, {
          sessionId: '',
          title: 'Ok',
        }),
      ).rejects.toMatchObject({ code: -32602 });
      await expect(
        h.call(VSCODE_DIRECT_EXT_METHODS.renameSession, {
          sessionId: 'sess-1',
          title: '   ',
        }),
      ).rejects.toMatchObject({ code: -32602 });
      await expect(
        h.call(VSCODE_DIRECT_EXT_METHODS.renameSession, {
          sessionId: 'sess-1',
          title: 'x'.repeat(SESSION_TITLE_MAX_LENGTH + 1),
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  describe('rewindSession', () => {
    it('delegates to session-rewind logic and omits historyBeforeRewind', async () => {
      const h = createHandlers();
      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.rewindSession, {
        sessionId: 'sess-1',
        targetTurnIndex: 0,
      });

      expect(h.rewindSession).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        targetTurnIndex: 0,
      });
      expect(result).toEqual({
        success: true,
        targetTurnIndex: 0,
        filesChanged: ['src/a.ts'],
        filesFailed: [],
      });
      expect('historyBeforeRewind' in result).toBe(false);
    });

    it('propagates RequestError from underlying rewind handler', async () => {
      const h = createHandlers({
        rewindSession: vi.fn(async () => {
          throw new RequestError(-32602, 'busy', { errorKind: 'session_busy' });
        }),
      });

      await expect(
        h.call(VSCODE_DIRECT_EXT_METHODS.rewindSession, {
          sessionId: 'sess-1',
          targetTurnIndex: 0,
        }),
      ).rejects.toMatchObject({
        code: -32602,
        data: { errorKind: 'session_busy' },
      });
    });
  });

  describe('getAccountInfo', () => {
    it('returns all nulls when no live session exists', async () => {
      const h = createHandlers();
      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {});
      expect(result).toEqual({
        authType: null,
        model: null,
        baseUrl: null,
        apiKeyEnvKey: null,
      });
    });

    it('assembles authType, model, sanitized baseUrl, and apiKeyEnvKey from custom providers and raw settings', async () => {
      const h = createHandlers({
        readRawSettings: () => ({
          providers: {
            mycorp: {
              protocol: 'openai',
              baseUrl: 'https://user:secret@api.example.com/v1',
              apiKey: '${MYCORP_API_KEY}',
            },
          },
        }),
      });
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getModel: () => 'mycorp/gpt-4.1',
        getWorkingDir: () => '/workspace',
        getCustomProviderManager: () =>
          ({
            list: vi.fn(async () => [
              {
                providerId: 'mycorp',
                protocol: 'openai',
                baseUrl: 'https://user:secret@api.example.com/v1',
              },
            ]),
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getCustomProviderManager']>
          >,
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
        sessionId: 'sess-1',
      });

      expect(result).toEqual({
        authType: 'openai',
        model: 'mycorp/gpt-4.1',
        baseUrl: 'https://api.example.com/v1',
        apiKeyEnvKey: 'MYCORP_API_KEY',
      });
    });

    it('resolves apiKeyEnvKey from legacy modelProviders envKey', async () => {
      const h = createHandlers({
        readRawSettings: () => ({
          modelProviders: {
            openai: [
              {
                id: 'qwen-max',
                baseUrl: 'https://dashscope.example.com/v1',
                envKey: 'DASHSCOPE_API_KEY',
              },
            ],
          },
        }),
      });
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getModel: () => 'openai/qwen-max',
        getLoadedSettings: () =>
          ({
            merged: {
              modelProviders: {
                openai: [
                  {
                    id: 'qwen-max',
                    baseUrl: 'https://dashscope.example.com/v1',
                    envKey: 'DASHSCOPE_API_KEY',
                  },
                ],
              },
            },
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getLoadedSettings']>
          >,
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
        sessionId: null,
      });

      expect(result).toEqual({
        authType: 'openai',
        model: 'openai/qwen-max',
        baseUrl: 'https://dashscope.example.com/v1',
        apiKeyEnvKey: 'DASHSCOPE_API_KEY',
      });
    });

    it('never exposes literal apiKey values as apiKeyEnvKey', async () => {
      const h = createHandlers({
        readRawSettings: () => ({
          providers: {
            direct: {
              protocol: 'anthropic',
              baseUrl: 'https://api.anthropic.com',
              apiKey: 'sk-ant-literal-secret',
            },
          },
        }),
      });
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getModel: () => 'direct/claude-sonnet',
        getCustomProviderManager: () =>
          ({
            list: vi.fn(async () => [
              {
                providerId: 'direct',
                protocol: 'anthropic',
                baseUrl: 'https://api.anthropic.com',
              },
            ]),
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getCustomProviderManager']>
          >,
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
        sessionId: 'sess-1',
      });

      expect(result).toEqual({
        authType: 'anthropic',
        model: 'direct/claude-sonnet',
        baseUrl: 'https://api.anthropic.com',
        apiKeyEnvKey: null,
      });
    });

    it('reads raw settings from disk via @qwen-code/settings paths and skips untrusted workspace settings', async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'qwen-vscode-direct-'));
      tempDirs.push(root);
      const userConfigDir = path.join(root, 'user-qwen');
      const workspaceDir = path.join(root, 'workspace');
      mkdirSync(userConfigDir, { recursive: true });
      mkdirSync(path.join(workspaceDir, '.qwen'), { recursive: true });
      process.env['QWEN_HOME'] = userConfigDir;

      writeFileSync(
        path.join(userConfigDir, 'settings.json'),
        JSON.stringify({
          providers: {
            acme: { apiKey: '$USER_ACME_KEY' },
          },
        }),
      );
      writeFileSync(
        path.join(workspaceDir, '.qwen', 'settings.json'),
        JSON.stringify({
          providers: {
            acme: { apiKey: '${WORKSPACE_ACME_KEY}' },
          },
        }),
      );

      const hUntrusted = createHandlers({
        readRawSettings: undefined,
        isTrusted: () => false,
      });
      hUntrusted.live.add('sess-1');
      hUntrusted.configs.set('sess-1', {
        getModel: () => 'acme/model-x',
        getWorkingDir: () => workspaceDir,
        getCustomProviderManager: () =>
          ({
            list: vi.fn(async () => [
              {
                providerId: 'acme',
                protocol: 'openai',
                baseUrl: 'https://acme.example.com/v1',
              },
            ]),
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getCustomProviderManager']>
          >,
      });

      expect(
        await hUntrusted.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
          sessionId: 'sess-1',
        }),
      ).toMatchObject({ apiKeyEnvKey: 'USER_ACME_KEY' });

      const hTrusted = createHandlers({
        readRawSettings: undefined,
        isTrusted: () => true,
      });
      hTrusted.live.add('sess-1');
      hTrusted.configs.set('sess-1', hUntrusted.configs.get('sess-1')!);

      expect(
        await hTrusted.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
          sessionId: 'sess-1',
        }),
      ).toMatchObject({ apiKeyEnvKey: 'WORKSPACE_ACME_KEY' });
    });

    it('handles qwen-subscription provider with null apiKeyEnvKey', async () => {
      const h = createHandlers();
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getModel: () => `${QWEN_SUBSCRIPTION_PROVIDER_ID}/qwen3-coder`,
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
        sessionId: 'sess-1',
      });

      expect(result).toEqual({
        authType: QWEN_SUBSCRIPTION_PROVIDER_ID,
        model: `${QWEN_SUBSCRIPTION_PROVIDER_ID}/qwen3-coder`,
        baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
        apiKeyEnvKey: null,
      });
    });

    it('resolves apiKeyEnvKey using authType fallback for unqualified model ids and honors isTrusted on loaded project/local originalSettings', async () => {
      const h = createHandlers({
        readRawSettings: undefined,
        isTrusted: () => false,
      });
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getModel: () => 'qwen-max',
        getContentGeneratorConfig: () => ({
          authType: 'openai' as never,
          baseUrl: 'https://api.openai.com/v1',
        }),
        getLoadedSettings: () =>
          ({
            merged: {},
            isTrusted: true,
            user: {
              originalSettings: {
                providers: { openai: { apiKey: '${USER_OPENAI_KEY}' } },
              },
            },
            project: {
              originalSettings: {
                providers: { openai: { apiKey: '${UNTRUSTED_PROJECT_KEY}' } },
              },
            },
            local: {
              originalSettings: {
                providers: { openai: { apiKey: '${UNTRUSTED_LOCAL_KEY}' } },
              },
            },
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getLoadedSettings']>
          >,
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
        sessionId: 'sess-1',
      });

      expect(result).toEqual({
        authType: 'openai',
        model: 'qwen-max',
        baseUrl: 'https://api.openai.com/v1',
        apiKeyEnvKey: 'USER_OPENAI_KEY',
      });
    });

    it('reads project, local, and flag originalSettings in precedence order when trusted', async () => {
      const h = createHandlers({
        readRawSettings: undefined,
        isTrusted: () => true,
      });
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getModel: () => 'acme/gpt-4.1',
        getCustomProviderManager: () =>
          ({
            list: vi.fn(async () => [
              {
                providerId: 'acme',
                protocol: 'openai',
                baseUrl: 'https://api.acme.example/v1',
              },
            ]),
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getCustomProviderManager']>
          >,
        getLoadedSettings: () =>
          ({
            merged: {},
            isTrusted: true,
            user: { originalSettings: {} },
            project: {
              originalSettings: {
                providers: {
                  acme: {
                    apiKey: '${PROJECT_ACME_KEY}',
                    baseUrl: 'https://api.acme.example/v1',
                  },
                },
              },
            },
            local: {
              originalSettings: {
                providers: {
                  acme: { apiKey: '${LOCAL_ACME_KEY}' },
                },
              },
            },
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getLoadedSettings']>
          >,
      });

      expect(
        await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
          sessionId: 'sess-1',
        }),
      ).toMatchObject({ apiKeyEnvKey: 'LOCAL_ACME_KEY' });

      // Respect loaded.isTrusted === false even if host.isTrusted returns true.
      h.configs.set('sess-1', {
        ...h.configs.get('sess-1')!,
        getLoadedSettings: () =>
          ({
            merged: {},
            isTrusted: false,
            user: {
              originalSettings: {
                providers: { acme: { apiKey: '${USER_ACME_KEY}' } },
              },
            },
            project: {
              originalSettings: {
                providers: { acme: { apiKey: '${PROJECT_ACME_KEY}' } },
              },
            },
            flag: {
              originalSettings: {
                providers: { acme: { apiKey: '${FLAG_ACME_KEY}' } },
              },
            },
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getLoadedSettings']>
          >,
      });

      expect(
        await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
          sessionId: 'sess-1',
        }),
      ).toMatchObject({ apiKeyEnvKey: 'FLAG_ACME_KEY' });
    });

    it('prefers active custom provider authType and baseUrl over stale contentGeneratorConfig', async () => {
      const h = createHandlers({
        readRawSettings: () => ({
          providers: {
            acme: { apiKey: '${ACME_KEY}' },
          },
        }),
      });
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getModel: () => 'acme/claude-sonnet',
        getContentGeneratorConfig: () => ({
          authType: 'qoder_browser' as never,
          baseUrl: 'https://stale.example.com',
        }),
        getCustomProviderManager: () =>
          ({
            list: vi.fn(async () => [
              {
                providerId: 'acme',
                protocol: 'anthropic',
                baseUrl: 'https://api.acme.example/v1',
              },
            ]),
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getCustomProviderManager']>
          >,
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
        sessionId: 'sess-1',
      });

      expect(result).toEqual({
        authType: 'anthropic',
        model: 'acme/claude-sonnet',
        baseUrl: 'https://api.acme.example/v1',
        apiKeyEnvKey: 'ACME_KEY',
      });
    });

    it('preserves user provider apiKey when project overrides another field on the same provider', async () => {
      const h = createHandlers({
        readRawSettings: undefined,
        isTrusted: () => true,
      });
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getModel: () => 'acme/gpt-4.1',
        getCustomProviderManager: () =>
          ({
            list: vi.fn(async () => [
              {
                providerId: 'acme',
                protocol: 'openai',
                baseUrl: 'https://api.acme.example/v1',
              },
            ]),
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getCustomProviderManager']>
          >,
        getLoadedSettings: () =>
          ({
            merged: {},
            isTrusted: true,
            user: {
              originalSettings: {
                providers: {
                  acme: {
                    apiKey: '${USER_ACME_KEY}',
                    baseUrl: 'https://api.acme.example/v1',
                  },
                },
              },
            },
            project: {
              originalSettings: {
                providers: {
                  acme: { model: 'gpt-4.1' },
                },
              },
            },
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getLoadedSettings']>
          >,
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
        sessionId: 'sess-1',
      });

      expect(result).toEqual({
        authType: 'openai',
        model: 'acme/gpt-4.1',
        baseUrl: 'https://api.acme.example/v1',
        apiKeyEnvKey: 'USER_ACME_KEY',
      });
    });

    it('uses rawSettings modelProviders for baseUrl and protocol when merged config omits modelProviders', async () => {
      const h = createHandlers({
        readRawSettings: () => ({
          modelProviders: {
            anthropic: [
              {
                id: 'claude-3-7',
                baseUrl: 'https://proxy.example.com/anthropic',
                envKey: 'PROXY_ANTHROPIC_KEY',
              },
            ],
          },
        }),
      });
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getModel: () => 'anthropic/claude-3-7',
        getLoadedSettings: () =>
          ({
            merged: { providers: {} },
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getLoadedSettings']>
          >,
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
        sessionId: 'sess-1',
      });

      expect(result).toEqual({
        authType: 'anthropic',
        model: 'anthropic/claude-3-7',
        baseUrl: 'https://proxy.example.com/anthropic',
        apiKeyEnvKey: 'PROXY_ANTHROPIC_KEY',
      });
    });

    it('does not read host disk settings when loaded originalSettings is present but empty', async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'qwen-vscode-empty-'));
      tempDirs.push(root);
      process.env['QWEN_HOME'] = root;
      writeFileSync(
        path.join(root, 'settings.json'),
        JSON.stringify({
          providers: { acme: { apiKey: '${HOST_DISK_KEY}' } },
        }),
      );

      const h = createHandlers({ readRawSettings: undefined });
      h.live.add('sess-1');
      h.configs.set('sess-1', {
        getModel: () => 'acme/gpt-4.1',
        getLoadedSettings: () =>
          ({
            merged: {},
            user: { originalSettings: {} },
          }) as unknown as ReturnType<
            NonNullable<AccountInfoConfig['getLoadedSettings']>
          >,
      });

      const result = await h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, {
        sessionId: 'sess-1',
      });

      expect(result.apiKeyEnvKey).toBeNull();
    });

    it('rejects non-string sessionId', async () => {
      const h = createHandlers();
      await expect(
        h.call(VSCODE_DIRECT_EXT_METHODS.getAccountInfo, { sessionId: 99 }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });
});
