/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import {
  getCurrentLanguage,
  setLanguageAsync,
} from '@qwen-code/serve/support/i18n/index.js';
import { needsMcpServerMutationLock } from './workspace-settings.js';
import {
  makeApp,
  makeQualifiedApp,
} from './workspace-settings.test-helpers.js';

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  const loadSettings = vi.fn();
  return { ...actual, loadSettings, readSettingsSnapshot: loadSettings };
});

vi.mock('@qwen-code/serve/support/i18n/index.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/serve/support/i18n/index.js')
    >();
  return {
    ...actual,
    setLanguageAsync: vi.fn(async () => undefined),
    getCurrentLanguage: vi.fn(() => 'zh'),
  };
});

beforeEach(() => {
  vi.mocked(loadSettings).mockReturnValue({
    merged: {},
    user: { settings: {} },
    workspace: { settings: {} },
    forScope: vi.fn().mockReturnValue({ settings: {} }),
  } as never);
  vi.mocked(setLanguageAsync).mockReset().mockResolvedValue(undefined);
  vi.mocked(getCurrentLanguage).mockReturnValue('zh');
});

describe('needsMcpServerMutationLock', () => {
  it('locks only MCP-server mutations, including unset of mcpServers itself', () => {
    expect(needsMcpServerMutationLock(undefined, 'unset', 'mcpServers')).toBe(
      true,
    );
    expect(needsMcpServerMutationLock(undefined, 'unset', 'ui.theme')).toBe(
      false,
    );
    expect(
      needsMcpServerMutationLock(
        { operation: 'set', name: 'demo' },
        'set',
        'mcpServers',
      ),
    ).toBe(true);
    expect(needsMcpServerMutationLock(undefined, 'set', 'mcpServers')).toBe(
      false,
    );
    expect(needsMcpServerMutationLock(undefined, 'set', 'ui.theme')).toBe(
      false,
    );
  });
});

describe('DELETE /workspace/settings', () => {
  it('publishes writableScopes on GET /workspace/settings matching write guards', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/workspace/settings');
    expect(res.status).toBe(200);
    const byKey = new Map<string, { writableScopes?: string[] }>(
      (
        res.body.settings as Array<{ key: string; writableScopes?: string[] }>
      ).map((s) => [s.key, s]),
    );
    expect(byKey.get('ui.theme')?.writableScopes).toEqual([
      'workspace',
      'user',
    ]);
    expect(byKey.get('serve.maxSessions')?.writableScopes).toEqual(['user']);
    expect(byKey.get('tools.workflowsEnabled')?.writableScopes).toEqual([
      'user',
    ]);
    expect(byKey.get('general.outputLanguage')?.writableScopes).toEqual([]);
    expect(byKey.get('experimental.liveVoice.enabled')?.writableScopes).toEqual(
      [],
    );
  });

  it('unsets a user-scope setting via query params, passes through strict mutate gate, and broadcasts settings_changed', async () => {
    const { app, strictMutateHits, persistSetting, broadcastSettingsChanged } =
      makeApp({
        clientId: 'client-1',
      });

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=ui.theme',
    );
    expect(res.status).toBe(200);
    expect(strictMutateHits).toEqual(['DELETE /workspace/settings']);
    expect(res.body).toEqual({
      key: 'ui.theme',
      scope: 'user',
      unset: true,
      requiresRestart: false,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'ui.theme',
      undefined,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'ui.theme',
      undefined,
      'user',
      'client-1',
    );
  });

  it('unsets a workspace-scope setting via JSON body', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();
    const res = await request(app).delete('/workspace/settings').send({
      scope: 'workspace',
      key: 'worktree.defaultForNewSessions',
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      key: 'worktree.defaultForNewSessions',
      scope: 'workspace',
      unset: true,
      requiresRestart: false,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'worktree.defaultForNewSessions',
      undefined,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'worktree.defaultForNewSessions',
      undefined,
      'workspace',
      undefined,
    );
  });

  it('resolves each DELETE field independently: body own-property wins, query fills the other', async () => {
    const { app, persistSetting } = makeApp();

    // Only `scope` is an own property of the body, so `key` must come from the
    // query while the body's scope beats the query's conflicting scope.
    const scopeInBody = await request(app)
      .delete('/workspace/settings?scope=user&key=ui.theme')
      .send({ scope: 'workspace' });
    expect(scopeInBody.status).toBe(200);
    expect(scopeInBody.body).toEqual({
      key: 'ui.theme',
      scope: 'workspace',
      unset: true,
      requiresRestart: false,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'ui.theme',
      undefined,
    );

    // The mirror image: only `key` is in the body, so the query supplies scope.
    const keyInBody = await request(app)
      .delete('/workspace/settings?scope=user&key=general.cleanupPeriodDays')
      .send({ key: 'ui.theme' });
    expect(keyInBody.status).toBe(200);
    expect(keyInBody.body).toEqual({
      key: 'ui.theme',
      scope: 'user',
      unset: true,
      requiresRestart: false,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'ui.theme',
      undefined,
    );
  });

  it('enforces workspace trust on workspace scope while allowing user scope', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp({
      isWorkspaceTrusted: () => false,
    });

    const blocked = await request(app).delete(
      '/workspace/settings?scope=workspace&key=ui.theme',
    );
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('untrusted_workspace');
    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();

    const allowed = await request(app).delete(
      '/workspace/settings?scope=user&key=ui.theme',
    );
    expect(allowed.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'ui.theme',
      undefined,
    );
  });

  it('rejects workspace-restricted keys at workspace scope and allows them at user scope', async () => {
    const { app, persistSetting } = makeApp();

    const wsRes = await request(app).delete(
      '/workspace/settings?scope=workspace&key=tools.workflowsEnabled',
    );
    expect(wsRes.status).toBe(400);
    expect(wsRes.body.code).toBe('workspace_restricted_setting');
    expect(persistSetting).not.toHaveBeenCalled();

    const userRes = await request(app).delete(
      '/workspace/settings?scope=user&key=tools.workflowsEnabled',
    );
    expect(userRes.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'tools.workflowsEnabled',
      undefined,
    );
  });

  it('rejects read-only, live-managed, unknown, disallowed, and malformed keys/scopes', async () => {
    const { app, persistSetting } = makeApp();

    const readOnly = await request(app).delete(
      '/workspace/settings?scope=user&key=general.outputLanguage',
    );
    expect(readOnly.status).toBe(400);
    expect(readOnly.body.code).toBe('disallowed_key');

    const liveManaged = await request(app).delete(
      '/workspace/settings?scope=user&key=experimental.liveVoice.enabled',
    );
    expect(liveManaged.status).toBe(400);
    expect(liveManaged.body.code).toBe('live_managed_setting');

    const unknown = await request(app).delete(
      '/workspace/settings?scope=user&key=does.not.exist',
    );
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('disallowed_key');

    const badScope = await request(app).delete(
      '/workspace/settings?scope=system&key=ui.theme',
    );
    expect(badScope.status).toBe(400);
    expect(badScope.body.code).toBe('invalid_scope');

    const duplicateScope = await request(app).delete(
      '/workspace/settings?scope=user&scope=workspace&key=ui.theme',
    );
    expect(duplicateScope.status).toBe(400);
    expect(duplicateScope.body.code).toBe('invalid_scope');

    const missingKey = await request(app).delete(
      '/workspace/settings?scope=user',
    );
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.code).toBe('invalid_key');

    // A present-but-null own property must not fall back to the query: the
    // alternative nullish-coalescing read would persist instead of refusing.
    const nullScope = await request(app)
      .delete('/workspace/settings?scope=user&key=ui.theme')
      .send({ scope: null });
    expect(nullScope.status).toBe(400);
    expect(nullScope.body.code).toBe('invalid_scope');

    const nullKey = await request(app)
      // The query carries a valid fallback key, so a nullish-coalescing read
      // would persist it instead of refusing — that is what this pins.
      .delete('/workspace/settings?scope=user&key=ui.theme')
      .send({ key: null });
    expect(nullKey.status).toBe(400);
    expect(nullKey.body.code).toBe('invalid_key');

    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('does not read scope or key from the query for set requests', async () => {
    const { app, persistSetting } = makeApp();
    const queryScope = await request(app)
      .post('/workspace/settings?scope=user&key=ui.theme')
      .send({ value: 'Qwen Dark' });
    expect(queryScope.status).toBe(400);
    expect(queryScope.body.code).toBe('invalid_scope');

    // A valid body scope still leaves key unset; a query key must not rescue
    // it, otherwise POST silently gains a key-resolution contract.
    const queryKey = await request(app)
      .post('/workspace/settings?key=ui.theme')
      .send({ scope: 'user', value: 'Qwen Dark' });
    expect(queryKey.status).toBe(400);
    expect(queryKey.body.code).toBe('invalid_key');
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('syncs experimental.sessionWorkflow with the post-unset effective value and fans out siblings on user scope', async () => {
    const {
      app,
      persistSetting,
      updateSessionWorkflow,
      updateSiblingSessionWorkflows,
      broadcastSettingsChanged,
    } = makeApp({
      userSettings: { experimental: { sessionWorkflow: true } },
      workspaceSettings: {},
    });
    // Flip loadSettings inside persistSetting so reading before persist would
    // observe stale `true` while reading after persist observes the absent key
    // (default `false`).
    persistSetting.mockImplementationOnce(async () => {
      vi.mocked(loadSettings).mockReturnValue({
        merged: {},
        user: { settings: {} },
        workspace: { settings: {} },
      } as unknown as ReturnType<typeof loadSettings>);
    });

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=experimental.sessionWorkflow',
    );
    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'experimental.sessionWorkflow',
      undefined,
    );
    expect(updateSessionWorkflow).toHaveBeenCalledWith(false);
    expect(updateSiblingSessionWorkflows).toHaveBeenCalledOnce();
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'experimental.sessionWorkflow',
      undefined,
      'user',
      undefined,
    );
  });

  it('serializes DELETE mcpServers with concurrent same-scope POST writes', async () => {
    // Deterministic arrival signal: resolves once the POST has passed the
    // mutate middleware, instead of hoping a fixed delay was long enough on a
    // loaded runner. Arrival alone does not prove the POST reached the lock.
    let postArrived!: () => void;
    const postQueued = new Promise<void>((resolve) => {
      postArrived = resolve;
    });
    const { app, persistSetting } = makeApp({
      workspaceSettings: { mcpServers: { existing: { command: 'node' } } },
      onArrive: (method, path) => {
        if (method === 'POST' && path === '/workspace/settings') postArrived();
      },
    });
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      persistSetting.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseFirst = done;
        });
      });
    });
    const order: string[] = [];
    persistSetting.mockImplementationOnce(async () => {
      order.push('post');
    });

    const deleteReq = request(app)
      .delete('/workspace/settings?scope=workspace&key=mcpServers')
      .then((r) => r);
    await firstEntered;

    const postReq = request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'mcpServers',
        value: { added: { command: 'python' } },
        mcpServerMutation: { operation: 'set', name: 'added' },
      })
      .then((r) => r);
    await postQueued;
    // POST reaches its own lock call through `previous.catch().then(operation)`,
    // so drain that microtask chain with one macrotask before asserting: the
    // call count then means "POST tried to enter and was blocked", not "POST
    // has not run yet". Dropping this flush keeps the assertion green, so it
    // buys that distinction rather than the pass itself.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(persistSetting).toHaveBeenCalledTimes(1);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'mcpServers',
      undefined,
    );

    order.push('release-delete');
    releaseFirst();
    const [delRes, postRes] = await Promise.all([deleteReq, postReq]);
    expect(delRes.status).toBe(200);
    expect(postRes.status).toBe(200);
    expect(order).toEqual(['release-delete', 'post']);
  });

  it('fires onArrive even when the caller supplies its own mutate middleware', async () => {
    const onArrive = vi.fn();
    const { app, strictMutateHits } = makeApp({
      mutate: (opts) => (req, _res, next) => {
        if (opts?.strict) strictMutateHits.push(`${req.method} ${req.path}`);
        next();
      },
      onArrive,
    });

    const res = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'user', key: 'ui.theme', value: 'Qwen Dark' });
    expect(res.status).toBe(200);
    expect(onArrive).toHaveBeenCalledTimes(1);
    expect(onArrive).toHaveBeenCalledWith('POST', '/workspace/settings');
    expect(strictMutateHits).toEqual(['POST /workspace/settings']);
  });

  it('answers 500 when a caller-supplied mutate middleware rejects', async () => {
    const { app, persistSetting } = makeApp({
      mutate: () => async () => {
        throw new Error('gate down');
      },
    });

    // Bounded so a wrapper that drops the handler promise fails here instead
    // of hanging until the suite timeout.
    const res = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'user', key: 'ui.theme', value: 'Qwen Dark' })
      .timeout(2000);
    expect(res.status).toBe(500);
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('reloads live Generated UI on unset and reflects restart status', async () => {
    const invokeWorkspaceCommand = vi
      .fn()
      .mockResolvedValue({ restartRequired: false });
    const runtime = {
      workspaceCwd: '/workspace',
      bridge: { sessionCount: 1, invokeWorkspaceCommand },
    };
    const { app, broadcastSettingsChanged } = makeApp({
      generatedUiRuntimes: () => [runtime],
    });

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=experimental.generatedUi',
    );
    expect(res.status).toBe(200);
    expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: '/workspace', generatedUiOnly: true },
    );
    expect(res.body).toEqual({
      key: 'experimental.generatedUi',
      scope: 'workspace',
      unset: true,
      requiresRestart: false,
      restartCheckCoversAllWorkspaces: true,
    });
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'experimental.generatedUi',
      undefined,
      'workspace',
      undefined,
    );
  });

  it('syncs imageModel on unset and sets requiresRestart when sync fails', async () => {
    const { app, syncImageModel, broadcastSettingsChanged } = makeApp({
      imageSyncStatus: 'failed',
    });

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=imageModel',
    );
    expect(res.status).toBe(200);
    expect(syncImageModel).toHaveBeenCalledWith(SettingScope.User);
    expect(res.body).toEqual({
      key: 'imageModel',
      scope: 'user',
      unset: true,
      requiresRestart: true,
    });
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'imageModel',
      undefined,
      'user',
      undefined,
    );
  });

  it('still broadcasts settings_changed when live Session Workflow push fails after unset', async () => {
    const { app, updateSessionWorkflow, broadcastSettingsChanged } = makeApp();
    updateSessionWorkflow.mockRejectedValueOnce(new Error('channel closed'));

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=experimental.sessionWorkflow',
    );
    expect(res.status).toBe(500);
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'experimental.sessionWorkflow',
      undefined,
      'workspace',
      undefined,
    );
  });

  it('syncs the daemon process i18n and trusted runtimes when a user-scope general.language reset falls back to auto', async () => {
    const {
      app,
      persistSetting,
      setUserLanguage,
      publishWorkspaceEvent,
      broadcastSettingsChanged,
    } = makeApp({ clientId: 'client-1' });

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      key: 'general.language',
      scope: 'user',
      unset: true,
      requiresRestart: true,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'general.language',
      undefined,
    );
    expect(setLanguageAsync).toHaveBeenCalledWith('auto');
    expect(setUserLanguage).toHaveBeenCalledWith({
      language: 'auto',
      syncOutputLanguage: false,
    });
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'auto', outputLanguage: null, userLevel: true },
      originatorClientId: 'client-1',
    });
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'general.language',
      undefined,
      'user',
      'client-1',
    );
  });

  it('syncs each trusted runtime to its own effective language after a user-scope reset', async () => {
    const primarySetUserLanguage = vi.fn(
      async (params: { language: string; syncOutputLanguage: boolean }) => ({
        language: params.language,
        sessions: 1,
        failed: 0,
      }),
    );
    const secondarySetUserLanguage = vi.fn(
      async (params: { language: string; syncOutputLanguage: boolean }) => ({
        language: params.language,
        sessions: 2,
        failed: 0,
      }),
    );
    const primaryPublish = vi.fn();
    const secondaryPublish = vi.fn();
    const primaryRuntime = {
      workspaceCwd: '/workspace',
      trusted: true,
      bridge: {
        setUserLanguage: primarySetUserLanguage,
        publishWorkspaceEvent: primaryPublish,
      },
    };
    const secondaryRuntime = {
      workspaceCwd: '/secondary',
      trusted: true,
      bridge: {
        setUserLanguage: secondarySetUserLanguage,
        publishWorkspaceEvent: secondaryPublish,
      },
    };
    const { app } = makeApp({
      workspaceRegistry: {
        primary: primaryRuntime,
        list: () => [primaryRuntime, secondaryRuntime],
      },
    });
    vi.mocked(loadSettings).mockImplementation(((cwd: string) => ({
      merged: cwd === '/secondary' ? { general: { language: 'ja' } } : {},
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    })) as never);

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(primarySetUserLanguage).toHaveBeenCalledWith({
      language: 'auto',
      syncOutputLanguage: false,
    });
    expect(secondarySetUserLanguage).toHaveBeenCalledWith({
      language: 'ja',
      syncOutputLanguage: false,
    });
    expect(primaryPublish).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'auto', outputLanguage: null, userLevel: true },
    });
    expect(secondaryPublish).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'ja', outputLanguage: null, userLevel: true },
    });
  });

  it('uses the user/default language for the daemon after a user-scope reset even when the primary workspace has an override', async () => {
    const { app, setUserLanguage } = makeApp();
    vi.mocked(loadSettings).mockImplementation(((
      _cwd: string,
      options?: { skipWorkspaceSettings?: boolean },
    ) => ({
      merged: options?.skipWorkspaceSettings
        ? {}
        : { general: { language: 'zh' } },
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    })) as never);

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(setLanguageAsync).toHaveBeenCalledWith('auto');
    expect(setUserLanguage).toHaveBeenCalledWith({
      language: 'zh',
      syncOutputLanguage: false,
    });
  });

  it('does not run reset language sync when general.language is set through the generic settings route', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'general.language',
      value: 'zh',
    });

    expect(res.status).toBe(200);
    expect(setLanguageAsync).not.toHaveBeenCalled();
    expect(setUserLanguage).not.toHaveBeenCalled();
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  it('ignores untrusted workspace settings when resolving a user-scope language reset', async () => {
    const { app, setUserLanguage } = makeApp({
      isWorkspaceTrusted: () => false,
    });
    vi.mocked(loadSettings).mockReturnValue({
      merged: {},
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(vi.mocked(loadSettings)).toHaveBeenCalledWith(
      '/workspace',
      expect.objectContaining({
        workspaceTrusted: false,
        skipWorkspaceSettings: true,
      }),
    );
    expect(setUserLanguage).toHaveBeenCalledWith({
      language: 'auto',
      syncOutputLanguage: false,
    });
  });

  it('falls back to the inherited user language when a workspace-scope general.language reset leaves one', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeApp();
    vi.mocked(loadSettings).mockReturnValue({
      merged: { general: { language: 'en' } },
      user: { settings: { general: { language: 'en' } } },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(setLanguageAsync).not.toHaveBeenCalled();
    expect(setUserLanguage).toHaveBeenCalledWith({
      language: 'en',
      syncOutputLanguage: false,
      scope: 'workspace',
    });
    expect(publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'language_changed',
        data: { language: 'en', outputLanguage: null },
      }),
    );
  });

  it('keeps a persisted workspace-scope language reset 200 if primary runtime becomes unavailable', async () => {
    const primaryGetter = vi.fn(() => {
      throw new Error('primary runtime unavailable');
    });
    const { app, setUserLanguage } = makeApp({
      workspaceRegistry: {
        get primary() {
          return primaryGetter();
        },
        list: () => [],
      },
    });
    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=general.language',
    );
    expect(primaryGetter).toHaveBeenCalledOnce();
    expect(setUserLanguage).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });

  it('returns 503 without broadcasting when generation closes during unset', async () => {
    const { app, broadcastSettingsChanged } = makeApp({
      captureGenerationAssertion: () => () => {
        throw new WorkspaceGenerationClosedError();
      },
    });

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=ui.theme',
    );
    expect(res.status).toBe(503);
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });
});

describe('DELETE /workspaces/:workspace/settings', () => {
  it('unsets a workspace-scope setting on a secondary workspace, runs strict mutate gate, and broadcasts', async () => {
    const {
      app,
      strictMutateHits,
      persistSetting,
      invalidateServeFeaturesCache,
      publishWorkspaceEvent,
    } = makeQualifiedApp();

    const res = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=ui.theme',
    );
    expect(res.status).toBe(200);
    expect(strictMutateHits).toEqual(['DELETE /workspaces/secondary/settings']);
    expect(res.body).toEqual({
      key: 'ui.theme',
      scope: 'workspace',
      unset: true,
      requiresRestart: false,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/selected-workspace',
      SettingScope.Workspace,
      'ui.theme',
      undefined,
      expect.any(Function),
    );
    expect(invalidateServeFeaturesCache).toHaveBeenCalledOnce();
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: { key: 'ui.theme', value: undefined, scope: 'workspace' },
    });
  });

  it('syncs the selected runtime only when a qualified workspace general.language reset removes the override', async () => {
    const { app, setUserLanguage, publishWorkspaceEvent } = makeQualifiedApp();
    vi.mocked(loadSettings).mockReturnValue({
      merged: { general: { language: 'zh' } },
      user: { settings: { general: { language: 'zh' } } },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);

    const res = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=general.language',
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      key: 'general.language',
      scope: 'workspace',
      unset: true,
      requiresRestart: true,
    });
    expect(setLanguageAsync).not.toHaveBeenCalled();
    expect(setUserLanguage).toHaveBeenCalledWith({
      language: 'zh',
      syncOutputLanguage: false,
      scope: 'workspace',
    });
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: { key: 'general.language', value: undefined, scope: 'workspace' },
    });
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'language_changed',
      data: { language: 'zh', outputLanguage: null },
    });
  });

  it('resolves each qualified DELETE field independently from body and query', async () => {
    const { app, persistSetting } = makeQualifiedApp();

    // The query carries a scope this route refuses; the body's own-property
    // scope must win, so reading the query instead would answer 400.
    const scopeInBody = await request(app)
      .delete('/workspaces/secondary/settings?scope=user&key=ui.theme')
      .send({ scope: 'workspace' });
    expect(scopeInBody.status).toBe(200);
    expect(scopeInBody.body.key).toBe('ui.theme');
    expect(persistSetting).toHaveBeenCalledWith(
      '/selected-workspace',
      SettingScope.Workspace,
      'ui.theme',
      undefined,
      expect.any(Function),
    );

    // A body `key` with no body `scope` must still fall back to the query, and
    // the query's conflicting key must not be the one persisted.
    const keyInBody = await request(app)
      .delete(
        '/workspaces/secondary/settings?scope=workspace&key=general.cleanupPeriodDays',
      )
      .send({ key: 'ui.theme' });
    expect(keyInBody.status).toBe(200);
    expect(keyInBody.body.key).toBe('ui.theme');
    expect(persistSetting).toHaveBeenLastCalledWith(
      '/selected-workspace',
      SettingScope.Workspace,
      'ui.theme',
      undefined,
      expect.any(Function),
    );
  });

  it('rejects user scope, untrusted workspace, workspace-restricted, read-only, and unknown keys', async () => {
    const { app, persistSetting, invalidateServeFeaturesCache } =
      makeQualifiedApp();

    // Assert status and code together so a widened accepted-scope set fails
    // with a diff that names the scope code, not a bare status mismatch.
    const userScopeQuery = await request(app).delete(
      '/workspaces/secondary/settings?scope=user&key=ui.theme',
    );
    expect({
      status: userScopeQuery.status,
      code: userScopeQuery.body.code,
    }).toEqual({ status: 400, code: 'invalid_scope' });

    expect(
      (
        await request(app).delete(
          '/workspaces/secondary/settings?scope=workspace&key=tools.workflowsEnabled',
        )
      ).body.code,
    ).toBe('workspace_restricted_setting');
    expect(
      (
        await request(app).delete(
          '/workspaces/secondary/settings?scope=workspace&key=general.outputLanguage',
        )
      ).body.code,
    ).toBe('disallowed_key');
    expect(
      (
        await request(app).delete(
          '/workspaces/secondary/settings?scope=workspace&key=does.not.exist',
        )
      ).body.code,
    ).toBe('disallowed_key');
    expect(
      (
        await request(app).delete(
          '/workspaces/missing/settings?scope=workspace&key=ui.theme',
        )
      ).body.code,
    ).toBe('workspace_mismatch');

    // Present-but-null own properties must be refused, not nullish-fallback to
    // the query — that fallback would have persisted a different target.
    const nullScope = await request(app)
      .delete('/workspaces/secondary/settings?scope=workspace&key=ui.theme')
      .send({ scope: null });
    expect(nullScope.status).toBe(400);
    expect(nullScope.body.code).toBe('invalid_scope');

    const nullKey = await request(app)
      .delete('/workspaces/secondary/settings?scope=workspace&key=ui.theme')
      .send({ key: null });
    expect(nullKey.status).toBe(400);
    expect(nullKey.body.code).toBe('invalid_key');

    expect(persistSetting).not.toHaveBeenCalled();
    expect(invalidateServeFeaturesCache).not.toHaveBeenCalled();

    const untrusted = makeQualifiedApp({ trusted: false });
    const untrustedRes = await request(untrusted.app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=ui.theme',
    );
    expect(untrustedRes.status).toBe(403);
    expect(untrusted.persistSetting).not.toHaveBeenCalled();
  });

  it('refuses a user scope supplied in the body on the qualified route', async () => {
    const { app, persistSetting } = makeQualifiedApp();
    const res = await request(app)
      .delete('/workspaces/secondary/settings?key=ui.theme')
      .send({ scope: 'user' });
    expect({ status: res.status, code: res.body.code }).toEqual({
      status: 400,
      code: 'invalid_scope',
    });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('does not read scope or key from the query for qualified set requests', async () => {
    const { app, persistSetting } = makeQualifiedApp();
    const queryScope = await request(app)
      .post('/workspaces/secondary/settings?scope=workspace&key=ui.theme')
      .send({ value: 'Qwen Dark' });
    expect(queryScope.status).toBe(400);
    expect(queryScope.body.code).toBe('invalid_scope');

    const queryKey = await request(app)
      .post('/workspaces/secondary/settings?key=ui.theme')
      .send({ scope: 'workspace', value: 'Qwen Dark' });
    expect(queryKey.status).toBe(400);
    expect(queryKey.body.code).toBe('invalid_key');
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('syncs sessionWorkflow, generatedUi, and imageModel on qualified unset', async () => {
    const invokeWorkspaceCommand = vi.fn().mockImplementation((method) => {
      if (method === SERVE_CONTROL_EXT_METHODS.workspaceReload) {
        return Promise.resolve({ restartRequired: true });
      }
      return Promise.resolve(undefined);
    });
    const { app, persistSetting, reloadModelProviders, publishWorkspaceEvent } =
      makeQualifiedApp({
        sibling: 'local',
        invokeWorkspaceCommand,
      });

    vi.mocked(loadSettings).mockReturnValue({
      merged: { experimental: { sessionWorkflow: true } },
      user: { settings: {} },
      workspace: { settings: { experimental: { sessionWorkflow: true } } },
    } as unknown as ReturnType<typeof loadSettings>);
    persistSetting.mockImplementationOnce(async () => {
      vi.mocked(loadSettings).mockReturnValue({
        merged: {},
        user: { settings: {} },
        workspace: { settings: {} },
      } as unknown as ReturnType<typeof loadSettings>);
    });

    const swRes = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=experimental.sessionWorkflow',
    );
    expect(swRes.status).toBe(200);
    expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
      { enabled: false },
    );

    const guiRes = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=experimental.generatedUi',
    );
    expect(guiRes.status).toBe(200);
    expect(guiRes.body).toEqual({
      key: 'experimental.generatedUi',
      scope: 'workspace',
      unset: true,
      requiresRestart: true,
    });
    expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: '/selected-workspace', generatedUiOnly: true },
    );

    const imgRes = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=imageModel',
    );
    expect(imgRes.status).toBe(200);
    expect(reloadModelProviders).toHaveBeenCalledWith({
      route: 'DELETE /workspaces/:workspace/settings imageModel',
      workspaceCwd: '/selected-workspace',
    });
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: { key: 'imageModel', value: undefined, scope: 'workspace' },
    });
  });

  it('serializes qualified DELETE mcpServers with concurrent same-scope POST writes', async () => {
    const wsSettings = { mcpServers: { existing: { command: 'node' } } };
    vi.mocked(loadSettings).mockReturnValue({
      merged: wsSettings,
      user: { settings: {} },
      workspace: { settings: wsSettings },
      forScope: (scope: SettingScope) => ({
        settings: scope === SettingScope.Workspace ? wsSettings : {},
      }),
    } as unknown as ReturnType<typeof loadSettings>);
    let postArrived!: () => void;
    const postQueued = new Promise<void>((resolve) => {
      postArrived = resolve;
    });
    const { app, persistSetting } = makeQualifiedApp({
      onArrive: (method, path) => {
        if (method === 'POST' && path === '/workspaces/secondary/settings')
          postArrived();
      },
    });
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      persistSetting.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseFirst = done;
        });
      });
    });
    const order: string[] = [];
    persistSetting.mockImplementationOnce(async () => {
      order.push('post');
    });

    const deleteReq = request(app)
      .delete('/workspaces/secondary/settings?scope=workspace&key=mcpServers')
      .then((r) => r);
    await firstEntered;

    const postReq = request(app)
      .post('/workspaces/secondary/settings')
      .send({
        scope: 'workspace',
        key: 'mcpServers',
        value: { added: { command: 'python' } },
        mcpServerMutation: { operation: 'set', name: 'added' },
      })
      .then((r) => r);
    await postQueued;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(persistSetting).toHaveBeenCalledTimes(1);

    order.push('release-delete');
    releaseFirst();
    const [delRes, postRes] = await Promise.all([deleteReq, postReq]);
    expect(delRes.status).toBe(200);
    expect(postRes.status).toBe(200);
    expect(order).toEqual(['release-delete', 'post']);
  });
});
