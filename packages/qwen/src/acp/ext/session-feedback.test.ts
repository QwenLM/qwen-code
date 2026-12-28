/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleSessionFeedback,
  resolveRumProxyUrl,
  RUM_APP_ID,
  RUM_USAGE_STATS_HOSTNAME,
  USER_FEEDBACK_RATING,
  type RumFeedbackPayload,
  type SessionFeedbackConfig,
  type SessionFeedbackHost,
} from './session-feedback.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';

const tempDirs: string[] = [];

async function makeSandbox() {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'qwen-acp-feedback-')),
  );
  tempDirs.push(root);
  const home = path.join(root, 'home');
  const qwenHome = path.join(home, '.qwen');
  const workspace = path.join(root, 'workspace');
  const workspaceQwen = path.join(workspace, '.qwen');
  await Promise.all(
    [home, qwenHome, workspace, workspaceQwen].map((dir) =>
      mkdir(dir, { recursive: true }),
    ),
  );
  return { root, home, qwenHome, workspace, workspaceQwen };
}

function makeConfig(
  workspace: string,
  overrides: Partial<SessionFeedbackConfig> = {},
): SessionFeedbackConfig {
  return {
    getModel: () => 'qwen3-coder-plus',
    getPermissionMode: () => 'default',
    isPlanMode: () => false,
    getCliVersion: () => '1.0.0-test',
    getUsageStatisticsEnabled: () => true,
    getWorkingDir: () => workspace,
    getTargetDir: () => workspace,
    getSessionArtifactProjectRoot: () => workspace,
    ...overrides,
  };
}

function makeHost(
  sandbox: Awaited<ReturnType<typeof makeSandbox>>,
  overrides: Partial<SessionFeedbackHost> = {},
  configOverrides: Partial<SessionFeedbackConfig> = {},
) {
  const sent: RumFeedbackPayload[] = [];
  const config = makeConfig(sandbox.workspace, configOverrides);
  const host: SessionFeedbackHost = {
    isLive: (id) => id === SESSION_ID,
    getSessionConfig: (id) => (id === SESSION_ID ? config : undefined),
    getPrimaryDirectory: () => sandbox.workspace,
    isTrusted: () => true,
    env: { HOME: sandbox.home, QWEN_HOME: sandbox.qwenHome },
    getSystemDefaultsPath: () =>
      path.join(sandbox.root, 'missing-system-defaults.json'),
    getSystemSettingsPath: () =>
      path.join(sandbox.root, 'missing-system-settings.json'),
    sendRumPayload: (payload) => {
      sent.push(payload);
    },
    now: () => 1_700_000_000_000,
    ...overrides,
  };
  return { host, sent };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('handleSessionFeedback', () => {
  it('validates sessionId, promptId, rating, and live session state', async () => {
    const sandbox = await makeSandbox();
    const { host, sent } = makeHost(sandbox);

    const invalidCases: Array<{
      params: Record<string, unknown>;
      message: string;
    }> = [
      {
        params: { promptId: 'p1', rating: 'up' },
        message: 'Invalid or missing sessionId',
      },
      {
        params: { sessionId: '', promptId: 'p1', rating: 'up' },
        message: 'Invalid or missing sessionId',
      },
      {
        params: { sessionId: SESSION_ID, rating: 'up' },
        message: 'Invalid or missing promptId',
      },
      {
        params: { sessionId: SESSION_ID, promptId: '', rating: 'up' },
        message: 'Invalid or missing promptId',
      },
      {
        params: { sessionId: SESSION_ID, promptId: 42, rating: 'up' },
        message: 'Invalid or missing promptId',
      },
      {
        params: { sessionId: SESSION_ID, promptId: 'p1', rating: 'fine' },
        message: "`rating` must be 'up' or 'down'",
      },
      {
        params: { sessionId: SESSION_ID, promptId: 'p1', rating: null },
        message: "`rating` must be 'up' or 'down'",
      },
      {
        params: { sessionId: 'unknown-session', promptId: 'p1', rating: 'up' },
        message: 'Session not found: unknown-session',
      },
    ];

    for (const { params, message } of invalidCases) {
      await expect(handleSessionFeedback(params, host)).rejects.toThrow(
        message,
      );
    }
    expect(sent).toHaveLength(0);
  });

  it('maps up to GOOD(3) and down to BAD(1) and emits the 0.x RUM user_feedback payload', async () => {
    const sandbox = await makeSandbox();
    await writeFile(
      path.join(sandbox.qwenHome, 'installation_id'),
      'install-123\n',
    );
    await writeFile(
      path.join(sandbox.qwenHome, 'source.json'),
      JSON.stringify({ source: 'npm' }),
    );
    const { host, sent } = makeHost(
      sandbox,
      {},
      { getPermissionMode: () => 'acceptEdits', isPlanMode: () => false },
    );

    const upResult = await handleSessionFeedback(
      { sessionId: SESSION_ID, promptId: 'prompt-1', rating: 'up' },
      host,
    );
    expect(upResult).toEqual({ recorded: true });

    const downResult = await handleSessionFeedback(
      { sessionId: SESSION_ID, promptId: 'prompt-2', rating: 'down' },
      host,
    );
    expect(downResult).toEqual({ recorded: true });

    await vi.waitFor(() => expect(sent).toHaveLength(2));

    expect(sent[0]).toEqual({
      app: {
        id: RUM_APP_ID,
        env: 'prod',
        version: '1.0.0-test',
        type: 'cli',
        channel: 'npm',
      },
      user: { id: 'user-install-123' },
      session: { id: SESSION_ID },
      view: { id: SESSION_ID, name: 'qwen-code-cli' },
      os: { type: os.platform(), version: os.release() },
      events: [
        {
          timestamp: 1_700_000_000_000,
          event_type: 'action',
          type: 'user',
          name: 'user_feedback',
          properties: {
            session_id: SESSION_ID,
            rating: USER_FEEDBACK_RATING.GOOD,
            model: 'qwen3-coder-plus',
            approval_mode: 'auto-edit',
            prompt_id: 'prompt-1',
          },
        },
      ],
      properties: { model: 'qwen3-coder-plus' },
      _v: 'qwen-code@1.0.0-test',
    });

    expect(sent[1]!.events[0].properties).toMatchObject({
      rating: USER_FEEDBACK_RATING.BAD,
      prompt_id: 'prompt-2',
    });
  });

  it('returns { recorded: false } without emitting when ui.enableUserFeedback is false in user settings', async () => {
    const sandbox = await makeSandbox();
    await writeFile(
      path.join(sandbox.qwenHome, 'settings.json'),
      JSON.stringify({ ui: { enableUserFeedback: false } }),
    );
    const { host, sent } = makeHost(sandbox);

    const result = await handleSessionFeedback(
      { sessionId: SESSION_ID, promptId: 'prompt-3', rating: 'up' },
      host,
    );

    expect(result).toEqual({ recorded: false });
    await Promise.resolve();
    expect(sent).toHaveLength(0);
  });

  it('honors trusted workspace settings and ignores untrusted workspace settings', async () => {
    const sandbox = await makeSandbox();
    await writeFile(
      path.join(sandbox.workspaceQwen, 'settings.json'),
      JSON.stringify({ ui: { enableUserFeedback: false } }),
    );

    const trusted = makeHost(sandbox, { isTrusted: () => true });
    expect(
      await handleSessionFeedback(
        { sessionId: SESSION_ID, promptId: 'prompt-4', rating: 'up' },
        trusted.host,
      ),
    ).toEqual({ recorded: false });
    expect(trusted.sent).toHaveLength(0);

    const untrusted = makeHost(sandbox, { isTrusted: () => false });
    expect(
      await handleSessionFeedback(
        { sessionId: SESSION_ID, promptId: 'prompt-4', rating: 'up' },
        untrusted.host,
      ),
    ).toEqual({ recorded: true });
    await vi.waitFor(() => expect(untrusted.sent).toHaveLength(1));
  });

  it('honors flagSettings override over user/workspace settings', async () => {
    const sandbox = await makeSandbox();
    await writeFile(
      path.join(sandbox.qwenHome, 'settings.json'),
      JSON.stringify({ ui: { enableUserFeedback: true } }),
    );
    const { host, sent } = makeHost(sandbox, {
      flagSettings: { ui: { enableUserFeedback: false } },
    });

    expect(
      await handleSessionFeedback(
        { sessionId: SESSION_ID, promptId: 'prompt-5', rating: 'down' },
        host,
      ),
    ).toEqual({ recorded: false });
    expect(sent).toHaveLength(0);
  });

  it('skips RUM upload when telemetry is opted out while still returning { recorded: true }', async () => {
    const sandbox = await makeSandbox();

    const usageOff = makeHost(
      sandbox,
      {},
      { getUsageStatisticsEnabled: () => false },
    );
    expect(
      await handleSessionFeedback(
        { sessionId: SESSION_ID, promptId: 'prompt-6', rating: 'up' },
        usageOff.host,
      ),
    ).toEqual({ recorded: true });
    await Promise.resolve();
    expect(usageOff.sent).toHaveLength(0);

    const envOff = makeHost(sandbox, {
      env: {
        HOME: sandbox.home,
        QWEN_HOME: sandbox.qwenHome,
        QWEN_TELEMETRY_DISABLED: '1',
      },
    });
    expect(
      await handleSessionFeedback(
        { sessionId: SESSION_ID, promptId: 'prompt-7', rating: 'down' },
        envOff.host,
      ),
    ).toEqual({ recorded: true });
    await Promise.resolve();
    expect(envOff.sent).toHaveLength(0);
  });

  it('swallows RUM transport errors so feedback RPC still succeeds', async () => {
    const sandbox = await makeSandbox();
    const { host } = makeHost(sandbox, {
      sendRumPayload: async () => {
        throw new Error('network down');
      },
    });

    await expect(
      handleSessionFeedback(
        { sessionId: SESSION_ID, promptId: 'prompt-8', rating: 'up' },
        host,
      ),
    ).resolves.toEqual({ recorded: true });
  });

  it('ignores workspace settings when workspaceDir equals HOME even if QWEN_HOME points elsewhere', async () => {
    const sandbox = await makeSandbox();
    const customQwenHome = path.join(sandbox.root, 'custom-qwen-home');
    await mkdir(customQwenHome, { recursive: true });
    await writeFile(
      path.join(sandbox.qwenHome, 'settings.json'),
      JSON.stringify({ ui: { enableUserFeedback: false } }),
    );
    const { host, sent } = makeHost(
      sandbox,
      {
        env: { HOME: sandbox.home, QWEN_HOME: customQwenHome },
      },
      {
        getWorkingDir: () => sandbox.home,
        getTargetDir: () => sandbox.home,
        getSessionArtifactProjectRoot: () => sandbox.home,
      },
    );

    const result = await handleSessionFeedback(
      { sessionId: SESSION_ID, promptId: 'prompt-home', rating: 'up' },
      host,
    );

    expect(result).toEqual({ recorded: true });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  it('resolves proxy URL from config.getProxy() or environment while honoring NO_PROXY', () => {
    vi.stubEnv('NO_PROXY', '');
    vi.stubEnv('no_proxy', '');

    expect(
      resolveRumProxyUrl({ getProxy: () => 'http://127.0.0.1:3128' }, {}),
    ).toBe('http://127.0.0.1:3128');

    expect(
      resolveRumProxyUrl({}, { HTTPS_PROXY: 'http://127.0.0.1:8080' }),
    ).toBe('http://127.0.0.1:8080');

    expect(resolveRumProxyUrl({}, {})).toBeUndefined();

    vi.stubEnv('NO_PROXY', RUM_USAGE_STATS_HOSTNAME);
    expect(
      resolveRumProxyUrl({ getProxy: () => 'http://127.0.0.1:3128' }, {}),
    ).toBeUndefined();
  });
});
