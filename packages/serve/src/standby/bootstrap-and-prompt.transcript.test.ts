/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  readSessionCwdSidecar,
  sessionCwdSidecarPath,
} from '@qwen-code/qwen-code-core/services/session-cwd-sidecar.js';
import type { BridgeSpawnRequest } from '../acp-session-bridge.js';
import {
  authed,
  createTempDirTracker,
  makeStandbyRuntime,
  makeStandbyServeApp,
} from '../routes/__tests__/standby-control-fixture.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

const SESSION_BOOTSTRAP = '11111111-1111-4111-8111-111111111111';
const SESSION_POST = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const dirs = createTempDirTracker();

afterEach(() => {
  dirs.cleanup();
});

async function persistSubdirTurn(
  workspaceCwd: string,
  workingDir: string,
  runtimeBaseDir: string,
  sessionId: string,
  userText: string,
  assistantText: string,
): Promise<void> {
  const config = Storage.runWithResolvedRuntimeBaseDir(
    runtimeBaseDir,
    () =>
      new Config({
        sessionId,
        targetDir: workingDir,
        storageTargetDir: workspaceCwd,
        cwd: workingDir,
        debugMode: false,
        model: 'qwen3-coder-plus',
        trustedFolder: true,
      }),
  );
  const recorder = new ChatRecordingService(config, undefined, false);
  recorder.recordUserMessage(userText);
  recorder.recordAssistantTurn({
    model: 'qwen3-coder-plus',
    message: [{ text: assistantText }],
  });
  await recorder.flush();
}

function attachRecordingBridge(runtime: WorkspaceRuntime) {
  const sessions = new Map<string, { workingDir: string }>();
  const bridge = runtime.bridge as unknown as Record<string, unknown>;
  bridge['spawnOrAttach'] = vi.fn(async (req: BridgeSpawnRequest) => {
    const sessionId = req.sessionId ?? SESSION_POST;
    const workingDir = req.initialCwd?.path ?? req.workspaceCwd;
    sessions.set(sessionId, { workingDir });
    return {
      sessionId,
      workspaceCwd: req.workspaceCwd,
      currentCwd: workingDir,
      attached: false,
      clientId: req.clientId ?? 'client-test-1',
      createdAt: new Date().toISOString(),
      sourceType: req.sourceType ?? 'default',
      sourcePersisted: true,
      modelApplied: true,
    };
  });
  bridge['getSessionSummary'] = vi.fn((sessionId: string) => {
    if (!sessions.has(sessionId)) throw new SessionNotFoundError(sessionId);
    return {
      sessionId,
      workspaceCwd: runtime.workspaceCwd,
      createdAt: new Date().toISOString(),
      clientCount: 1,
      hasActivePrompt: false,
    };
  });
  bridge['getSessionLastEventId'] = vi.fn(() => 0);
  bridge['getSessionEventEpoch'] = vi.fn(() => 'epoch-1');
  bridge['isFreshZeroTurnSession'] = vi.fn(() => true);
  bridge['flushSessionTranscript'] = vi.fn(async () => {});
  bridge['waitForPromptLlmDispatch'] = vi.fn(async () => Date.now());
  bridge['markSessionCatalogChanged'] = vi.fn();
  bridge['listSessions'] = vi.fn(() => []);
  bridge['changeSessionCwd'] = vi.fn(
    async (_id: string, req: { path: string }) => ({ newCwd: req.path }),
  );
  bridge['sendPrompt'] = vi.fn(
    async (
      sessionId: string,
      _req: { prompt: unknown[] },
      _signal?: AbortSignal,
      context?: { onPromptAdmitted?: () => void },
    ) => {
      context?.onPromptAdmitted?.();
      const entry = sessions.get(sessionId);
      if (entry) {
        await persistSubdirTurn(
          runtime.workspaceCwd,
          entry.workingDir,
          runtime.sessionRuntimeBaseDir,
          sessionId,
          'hello from subdirectory',
          'hi back',
        );
      }
    },
  );
}

describe('GET /session/:id/transcript for subdirectory workingDir sessions', () => {
  it('returns 200 with persisted Turn 1 records after POST /workspaces/:workspace/bootstrap-and-prompt', async () => {
    const primaryDir = dirs.makeDir('bp-tx-primary-');
    const wsDir = dirs.makeDir('bp-tx-ws-');
    const otherDir = dirs.makeDir('bp-tx-other-');
    const workingDir = path.join(wsDir, 'sessions', SESSION_BOOTSTRAP);
    fs.mkdirSync(workingDir, { recursive: true });

    const { app, registry, primary } = makeStandbyServeApp(primaryDir);
    attachRecordingBridge(primary);
    const wsRuntime = makeStandbyRuntime(wsDir, {
      primary: false,
      trusted: true,
    });
    const otherRuntime = makeStandbyRuntime(otherDir, {
      primary: false,
      trusted: true,
    });
    attachRecordingBridge(wsRuntime);
    attachRecordingBridge(otherRuntime);
    registry.add(wsRuntime);
    registry.add(otherRuntime);

    const bootRes = await authed(
      app,
      'post',
      `/workspaces/${encodeURIComponent(wsDir)}/bootstrap-and-prompt`,
      {
        sessionId: SESSION_BOOTSTRAP,
        promptAttemptId: ATTEMPT_1,
        workingDir,
        model: 'qwen3-coder-plus',
        mode: 'yolo',
        deferMcpDiscovery: true,
        prompt: { text: 'hello from subdirectory', attachments: [] },
      },
    );
    expect(bootRes.status).toBe(202);
    expect(wsRuntime.bridge.spawnOrAttach).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_BOOTSTRAP,
        workspaceCwd: wsDir,
        initialCwd: expect.objectContaining({
          path: fs.realpathSync.native(workingDir),
        }),
      }),
    );

    await vi.waitFor(async () => {
      const res = await authed(
        app,
        'get',
        `/session/${SESSION_BOOTSTRAP}/transcript?limit=100`,
      );
      expect(res.status).toBe(200);
      expect(res.body.events.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(res.body.events)).toContain(
        'hello from subdirectory',
      );
      expect(JSON.stringify(res.body.events)).toContain('hi back');
    });

    const sidecarPath = sessionCwdSidecarPath(
      path.join(
        new Storage(wsDir, wsRuntime.sessionRuntimeBaseDir).getProjectDir(),
        'chats',
      ),
      SESSION_BOOTSTRAP,
    );
    expect(readSessionCwdSidecar(sidecarPath)).toEqual({
      version: 1,
      cwd: fs.realpathSync.native(workingDir),
      projectRoot: path.resolve(wsDir),
    });

    const workspaceScopedRes = await authed(
      app,
      'get',
      `/workspaces/${encodeURIComponent(wsDir)}/session/${SESSION_BOOTSTRAP}/transcript?limit=100`,
    );
    expect(workspaceScopedRes.status).toBe(200);
    expect(workspaceScopedRes.body.events.length).toBeGreaterThanOrEqual(2);

    // Cross-workspace isolation remains enforced.
    const otherWorkspaceRes = await authed(
      app,
      'get',
      `/workspaces/${encodeURIComponent(otherDir)}/session/${SESSION_BOOTSTRAP}/transcript?limit=100`,
    );
    expect(otherWorkspaceRes.status).toBe(404);
    expect(otherWorkspaceRes.body.code).toBe('session_not_found');
  });

  it('returns 200 with persisted Turn 1 records after POST /session with subdirectory workingDir', async () => {
    const primaryDir = dirs.makeDir('post-tx-primary-');
    const workingDir = path.join(primaryDir, 'sessions', SESSION_POST);
    fs.mkdirSync(workingDir, { recursive: true });

    const { app, primary } = makeStandbyServeApp(primaryDir);
    attachRecordingBridge(primary);

    const createRes = await authed(app, 'post', '/session', {
      sessionId: SESSION_POST,
      workingDir,
    });
    expect(createRes.status).toBe(200);
    expect(primary.bridge.spawnOrAttach).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_POST,
        initialCwd: expect.objectContaining({
          path: fs.realpathSync.native(workingDir),
        }),
      }),
    );

    await persistSubdirTurn(
      primaryDir,
      workingDir,
      primary.sessionRuntimeBaseDir,
      SESSION_POST,
      'hello via post session',
      'reply via post session',
    );

    const transcriptRes = await authed(
      app,
      'get',
      `/session/${SESSION_POST}/transcript?limit=100`,
    );
    expect(transcriptRes.status).toBe(200);
    expect(transcriptRes.body.events.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(transcriptRes.body.events)).toContain(
      'hello via post session',
    );
    expect(JSON.stringify(transcriptRes.body.events)).toContain(
      'reply via post session',
    );
  });
});
