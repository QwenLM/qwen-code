/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import { expect } from 'vitest';
import {
  CHILD_NOTIFICATIONS,
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
  PERMISSIONS_SET_RULES_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import { refuse, reply } from '../fake-model.js';

type Params = Record<string, unknown>;

const INVALID_PARAMS = { code: -32602 };
const TEXT = expect.stringMatching(/./);
const NUMBER = expect.any(Number);

const of = (sessionId: string) => (params: Params) =>
  params['sessionId'] === sessionId;

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionApprovalMode,
  async ({ daemon }) => {
    const sessionId = await daemon.newSession();
    const setMode = (params: Params) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionApprovalMode, params);

    expect(await setMode({ sessionId, mode: 'default' })).toMatchObject({
      current: 'default',
    });
    expect(await setMode({ sessionId, mode: 'auto-edit' })).toEqual({
      previous: 'default',
      current: 'auto-edit',
    });
    expect(await setMode({ sessionId, mode: 'yolo', planMode: true })).toEqual({
      previous: 'auto-edit',
      current: 'plan',
      planExecutionMode: 'yolo',
    });
    expect(
      await setMode({ sessionId, mode: 'default', planMode: false }),
    ).toEqual({ previous: 'plan', current: 'default' });
    expect(await setMode({ sessionId, mode: 'plan' })).toEqual({
      previous: 'default',
      current: 'plan',
      planExecutionMode: 'default',
    });

    for (const invalid of [
      { mode: 'default' },
      { sessionId, mode: 'no-such-mode' },
      { sessionId, mode: 'plan', planMode: true },
    ]) {
      await expect(setMode(invalid)).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionLanguage,
  async ({ daemon }) => {
    const sessionId = await daemon.newSession();
    const setLanguage = (params: Params) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionLanguage, params);

    expect(
      await setLanguage({
        sessionId,
        language: 'zh',
        syncOutputLanguage: false,
      }),
    ).toEqual({ language: 'zh', outputLanguage: null, refreshed: false });
    expect(
      await setLanguage({
        sessionId,
        language: 'en',
        syncOutputLanguage: true,
      }),
    ).toEqual({ language: 'en', outputLanguage: 'English', refreshed: true });

    for (const invalid of [
      { language: 'en', syncOutputLanguage: false },
      { sessionId, language: 'no-such-language', syncOutputLanguage: false },
    ]) {
      await expect(setLanguage(invalid)).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.userLanguage,
  async ({ daemon }) => {
    await daemon.newSession();
    const setLanguage = (params: Params) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.userLanguage, params);

    expect(
      await setLanguage({ language: 'zh', syncOutputLanguage: false }),
    ).toEqual({ language: 'zh', sessions: 0, failed: 0 });
    const synced = await setLanguage({
      language: 'en',
      syncOutputLanguage: true,
    });
    expect(synced).toEqual({ language: 'en', sessions: NUMBER, failed: 0 });
    expect(synced['sessions']).toBeGreaterThan(0);
    // The interface keeps its language.
    expect(
      await setLanguage({
        language: 'zh',
        syncOutputLanguage: true,
        scope: 'workspace',
        outputOnly: true,
      }),
    ).toEqual({ ...synced, language: 'en' });

    await expect(
      setLanguage({ language: 'no-such-language', syncOutputLanguage: false }),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionModelUsage,
  async ({ daemon }) => {
    const sessionId = await daemon.newSession();
    const usage = {
      model: 'voice-model',
      source: 'voice',
      inputTokens: 5,
      outputTokens: 3,
      cachedTokens: 2,
      totalTokens: 8,
      durationMs: 40,
    };

    expect(
      await daemon.request(SERVE_CONTROL_EXT_METHODS.sessionModelUsage, {
        sessionId,
        ...usage,
      }),
    ).toEqual({ sessionId });

    expect(
      await daemon.request(SERVE_STATUS_EXT_METHODS.sessionStats, {
        sessionId,
      }),
    ).toMatchObject({
      models: {
        [usage.model]: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 40 },
          tokens: { prompt: 5, candidates: 3, cached: 2, total: 8 },
        },
      },
    });
    await expect(
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionModelUsage, {
        sessionId,
        ...usage,
        source: 'no-such-source',
      }),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  PERMISSIONS_SET_RULES_METHOD,
  async ({ daemon, project }) => {
    const setRules = (params: Params) =>
      daemon.request(PERMISSIONS_SET_RULES_METHOD, { cwd: project, ...params });
    const rules = ['WebFetch'];

    const settings = await setRules({
      scope: 'workspace',
      ruleType: 'deny',
      rules,
    });
    expect(settings).toEqual({
      v: 1,
      user: { path: TEXT, rules: { allow: [], ask: [], deny: [] } },
      workspace: { path: TEXT, rules: { allow: [], ask: [], deny: rules } },
      merged: { allow: [], ask: [], deny: rules },
      isTrusted: true,
    });
    const { path: file } = settings['workspace'] as { path: string };
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      permissions: { deny: rules },
    });
    expect(
      await setRules({ scope: 'workspace', ruleType: 'deny', rules: [] }),
    ).toMatchObject({ merged: { deny: [] } });

    for (const invalid of [
      { scope: 'no-such-scope', ruleType: 'deny', rules },
      { scope: 'workspace', ruleType: 'no-such-type', rules },
      { scope: 'workspace', ruleType: 'deny' },
    ]) {
      await expect(setRules(invalid)).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.workspaceProviders,
  async ({ daemon, project }) => {
    // A child may need a session to know its models.
    const { models } = await daemon.openSession();
    const currentModelId = models?.currentModelId;

    const status = await daemon.request(
      SERVE_STATUS_EXT_METHODS.workspaceProviders,
      { cwd: project },
    );
    expect(status).toMatchObject({
      v: 1,
      workspaceCwd: project,
      initialized: true,
      current: { modelId: currentModelId },
    });
    expect(status['providers']).toContainEqual(
      expect.objectContaining({
        kind: 'model_provider',
        status: 'ok',
        authType: TEXT,
        current: true,
        models: expect.arrayContaining([
          expect.objectContaining({
            modelId: currentModelId,
            baseModelId: TEXT,
            name: TEXT,
            isCurrent: true,
            isRuntime: expect.any(Boolean),
          }),
        ]),
      }),
    );
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
  async ({ daemon, model, project }) => {
    const sessionId = await daemon.newSession();

    const result = await daemon.request(
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      { cwd: project },
    );
    expect(result).toEqual({ configsRefreshed: NUMBER, configsFailed: 0 });
    expect(result['configsRefreshed']).toBeGreaterThan(0);

    const marker = model.script(reply('PONG'));
    await daemon.prompt(sessionId, `PING ${marker}`);
    expect(daemon.answerText(sessionId)).toBe('PONG');
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.modeUpdate,
  async ({ daemon }) => {
    const sessionId = await daemon.newSession();

    await daemon.setMode(sessionId, 'auto').catch(() => {});

    expect(
      await daemon.nextNotification(
        CHILD_NOTIFICATIONS.modeUpdate,
        of(sessionId),
      ),
    ).toMatchObject({ v: 1, currentModeId: 'auto' });
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.modelUpdate,
  async ({ daemon }) => {
    const { sessionId, models } = await daemon.openSession();
    const other = models?.availableModels.find(
      ({ modelId }) => modelId !== models.currentModelId,
    )?.modelId;

    await daemon.setModel(sessionId, other ?? 'none').catch(() => {});

    expect(
      await daemon.nextNotification(
        CHILD_NOTIFICATIONS.modelUpdate,
        of(sessionId),
      ),
    ).toMatchObject({ v: 1, currentModelId: other });
  },
);

conformance.childToDaemonNotification(
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const event = (kind: string) =>
      daemon.nextNotification(
        MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
        (params) => of(sessionId)(params) && params['kind'] === kind,
      );
    const route = {
      routeKey: TEXT,
      authType: TEXT,
      modelId: TEXT,
      timestamp: NUMBER,
      durationMs: NUMBER,
    };

    await daemon.prompt(sessionId, `PING ${model.script(reply('PONG'))}`);
    expect(await event('success')).toMatchObject(route);

    await daemon
      .prompt(sessionId, `PING ${model.script(refuse())}`)
      .catch(() => {});
    expect(await event('error')).toMatchObject({
      ...route,
      statusCode: 400,
      failureReason: TEXT,
    });
  },
);
