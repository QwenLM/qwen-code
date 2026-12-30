/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import * as coreTelemetryConfig from '@qwen-code/qwen-code-core/telemetry/config.js';
import * as trustPolicy from './support/config/daemon-trust-policy.js';
import { DAEMON_DISCOVERY_VERSION } from './daemon-discovery.js';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import {
  WorkspaceRegistrationStore,
  workspaceRegistrationId,
} from './workspace-registration-store.js';

function makeFakeBridge(): HttpAcpBridge {
  return {
    sessionCount: 0,
    listSessions: vi.fn(() => []),
    listWorkspaceSessions: vi.fn(() => []),
    isChannelLive: vi.fn(() => false),
    isWorkspaceControlLive: vi.fn(() => false),
    preheat: vi.fn(async () => {}),
    queryWorkspaceStatus: vi.fn(async () => ({})),
    invokeWorkspaceCommand: vi.fn(async () => ({})),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 0,
      failed: 0,
    })),
    publishWorkspaceEvent: vi.fn(),
    shutdown: vi.fn(async () => {}),
    killAllSync: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as HttpAcpBridge;
}

function writeCompletedSession(
  runtimeBaseDir: string,
  workspaceCwd: string,
  sessionId: string,
  archived = false,
): string {
  const chats = path.join(
    new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
    'chats',
  );
  const dir = archived ? path.join(chats, 'archive') : chats;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  const userUuid = randomUUID();
  fs.writeFileSync(
    file,
    [
      JSON.stringify({
        uuid: userUuid,
        parentUuid: null,
        sessionId,
        cwd: workspaceCwd,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: `hello ${sessionId}` }] },
      }),
      JSON.stringify({
        uuid: randomUUID(),
        parentUuid: userUuid,
        sessionId,
        cwd: workspaceCwd,
        timestamp: '2026-12-01T00:00:01.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'done' }] },
      }),
    ].join('\n') + '\n',
  );
  return file;
}

describe('runQwenServe persistedHistory runtimeOutputDir and discovery alignment', () => {
  let rootDir: string;
  let qwenHome: string;
  let primaryDir: string;
  let secondaryDir: string;
  let debugDir: string;
  let handle: RunHandle | undefined;
  let prevRuntimeDir: string | undefined;
  let hadRuntimeDir: boolean;

  const authHeaders = {
    Authorization: 'Bearer test-token',
    'Content-Type': 'application/json',
  };

  beforeEach(() => {
    rootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-persisted-history-')),
    );
    qwenHome = path.join(rootDir, 'qwen-home');
    primaryDir = path.join(rootDir, 'primary');
    secondaryDir = path.join(rootDir, 'secondary');
    debugDir = path.join(rootDir, 'debug');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });
    fs.mkdirSync(secondaryDir, { recursive: true });
    fs.mkdirSync(debugDir, { recursive: true });

    hadRuntimeDir = Object.prototype.hasOwnProperty.call(
      process.env,
      'QWEN_RUNTIME_DIR',
    );
    prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    delete process.env['QWEN_RUNTIME_DIR'];

    vi.stubEnv('HOME', rootDir);
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.spyOn(coreTelemetryConfig, 'resolveTelemetrySettings').mockResolvedValue(
      {
        enabled: false,
        sensitiveSpanAttributeMaxLength: 1024 * 1024,
      },
    );
    vi.spyOn(trustPolicy, 'readDaemonTrustPolicySnapshot').mockResolvedValue({
      revision: 'test',
      folderTrustEnabled: false,
      ideTrust: undefined,
      trustedFolders: {},
    });
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () =>
        makeFakeBridge() as unknown as ReturnType<
          typeof acpBridge.createAcpSessionBridge
        >,
    );
  });

  afterEach(async () => {
    await handle?.close().catch(() => {});
    handle = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (hadRuntimeDir) {
      process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
    } else {
      delete process.env['QWEN_RUNTIME_DIR'];
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const startServe = () =>
    runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: primaryDir,
        serveWebShell: false,
        token: 'test-token',
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: debugDir,
        workspaceRegistrationStore: new WorkspaceRegistrationStore(
          primaryDir,
          qwenHome,
        ),
      },
    );

  it('supports H1 reads and H2 archive with user-level advanced.runtimeOutputDir and checks both discovery directories', async () => {
    const customRuntimeDir = path.join(rootDir, 'custom-runtime');
    fs.mkdirSync(customRuntimeDir, { recursive: true });
    fs.writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        advanced: { runtimeOutputDir: customRuntimeDir },
      }),
    );

    handle = await startServe();
    const addRes = await fetch(`${handle.url}/workspaces`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ cwd: secondaryDir, persist: true }),
    });
    expect(addRes.status).toBe(201);
    const secondaryId = workspaceRegistrationId(secondaryDir);

    const store = new WorkspaceRegistrationStore(primaryDir, qwenHome);
    const snapshot = await store.read();
    expect(snapshot.historyBindings?.[secondaryId]).toMatch(/^[a-f0-9]{64}$/);

    const activeId = randomUUID();
    const archivedId = randomUUID();
    writeCompletedSession(customRuntimeDir, secondaryDir, activeId, false);
    writeCompletedSession(customRuntimeDir, secondaryDir, archivedId, true);

    await handle.close();
    handle = undefined;
    fs.rmSync(secondaryDir, { recursive: true, force: true });

    handle = await startServe();
    const activeList = await fetch(
      `${handle.url}/workspaces/${secondaryId}/sessions`,
      { headers: authHeaders },
    );
    expect(activeList.status).toBe(200);
    expect(
      ((await activeList.json()) as { sessions: Array<{ sessionId: string }> })
        .sessions,
    ).toMatchObject([{ sessionId: activeId }]);

    const archivedList = await fetch(
      `${handle.url}/workspaces/${secondaryId}/sessions?archiveState=archived`,
      { headers: authHeaders },
    );
    expect(archivedList.status).toBe(200);
    expect(
      (
        (await archivedList.json()) as {
          sessions: Array<{ sessionId: string }>;
        }
      ).sessions,
    ).toMatchObject([{ sessionId: archivedId }]);

    const transcriptRes = await fetch(
      `${handle.url}/workspaces/${secondaryId}/session/${activeId}/transcript`,
      { headers: authHeaders },
    );
    expect(transcriptRes.status).toBe(200);

    // Another Serve using default discovery dir (QWEN_HOME/daemon) blocks H2 maintenance.
    const homeDiscoveryDir = path.join(qwenHome, 'daemon');
    fs.mkdirSync(homeDiscoveryDir, { recursive: true });
    const homeDiscoveryFile = path.join(homeDiscoveryDir, 'daemon-41239.json');
    const nestedDiscovery = JSON.stringify({
      v: DAEMON_DISCOVERY_VERSION,
      pid: process.pid,
      port: 41239,
      hostname: os.hostname(),
      url: 'http://127.0.0.1:41239',
      startedAt: '2026-12-22T00:00:00.000Z',
      auth: 'bearer',
      primaryWorkspace: primaryDir,
      workspaces: [primaryDir, path.join(secondaryDir, 'nested')],
    });
    fs.writeFileSync(homeDiscoveryFile, nestedDiscovery);

    const blockedByHome = await fetch(
      `${handle.url}/workspaces/${secondaryId}/sessions/unarchive`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ sessionIds: [archivedId] }),
      },
    );
    expect(blockedByHome.status).toBe(200);
    expect(await blockedByHome.json()).toMatchObject({
      unarchived: [],
      errors: [{ sessionId: archivedId }],
    });
    fs.unlinkSync(homeDiscoveryFile);

    // Another Serve using QWEN_RUNTIME_DIR=customRuntimeDir (customRuntimeDir/daemon) also blocks H2.
    const runtimeDiscoveryDir = path.join(customRuntimeDir, 'daemon');
    fs.mkdirSync(runtimeDiscoveryDir, { recursive: true });
    const runtimeDiscoveryFile = path.join(
      runtimeDiscoveryDir,
      'daemon-41240.json',
    );
    fs.writeFileSync(runtimeDiscoveryFile, nestedDiscovery);

    const blockedByRuntime = await fetch(
      `${handle.url}/workspaces/${secondaryId}/sessions/unarchive`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ sessionIds: [archivedId] }),
      },
    );
    expect(blockedByRuntime.status).toBe(200);
    expect(await blockedByRuntime.json()).toMatchObject({
      unarchived: [],
      errors: [{ sessionId: archivedId }],
    });
    fs.unlinkSync(runtimeDiscoveryFile);

    // With both discovery directories clear, H2 unarchive -> read -> archive succeeds.
    const unarchiveRes = await fetch(
      `${handle.url}/workspaces/${secondaryId}/sessions/unarchive`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ sessionIds: [archivedId] }),
      },
    );
    expect(unarchiveRes.status).toBe(200);
    expect(await unarchiveRes.json()).toMatchObject({
      unarchived: [archivedId],
      errors: [],
    });

    const restoredTranscript = await fetch(
      `${handle.url}/workspaces/${secondaryId}/session/${archivedId}/transcript`,
      { headers: authHeaders },
    );
    expect(restoredTranscript.status).toBe(200);

    const rearchiveRes = await fetch(
      `${handle.url}/workspaces/${secondaryId}/sessions/archive`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ sessionIds: [archivedId] }),
      },
    );
    expect(rearchiveRes.status).toBe(200);
    expect(await rearchiveRes.json()).toMatchObject({
      archived: [archivedId],
      errors: [],
    });
    expect(fs.existsSync(secondaryDir)).toBe(false);
  });

  it('ignores primary workspace-level advanced.runtimeOutputDir when resolving persistedHistory root', async () => {
    const primaryOnlyRuntime = path.join(rootDir, 'primary-only-runtime');
    fs.mkdirSync(primaryOnlyRuntime, { recursive: true });
    fs.mkdirSync(path.join(primaryDir, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(primaryDir, '.qwen', 'settings.json'),
      JSON.stringify({
        advanced: { runtimeOutputDir: primaryOnlyRuntime },
      }),
    );

    handle = await startServe();
    const addRes = await fetch(`${handle.url}/workspaces`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ cwd: secondaryDir, persist: true }),
    });
    expect(addRes.status).toBe(201);
    const secondaryId = workspaceRegistrationId(secondaryDir);

    const sessionId = randomUUID();
    writeCompletedSession(qwenHome, secondaryDir, sessionId, false);

    await handle.close();
    handle = undefined;
    fs.rmSync(secondaryDir, { recursive: true, force: true });

    handle = await startServe();
    const listRes = await fetch(
      `${handle.url}/workspaces/${secondaryId}/sessions`,
      { headers: authHeaders },
    );
    expect(listRes.status).toBe(200);
    expect(
      ((await listRes.json()) as { sessions: Array<{ sessionId: string }> })
        .sessions,
    ).toMatchObject([{ sessionId }]);
  });

  it('disables persistedHistory when user-level advanced.runtimeOutputDir is workspace-relative', async () => {
    fs.writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        advanced: { runtimeOutputDir: '.qwen-relative-runtime' },
      }),
    );

    handle = await startServe();
    const addRes = await fetch(`${handle.url}/workspaces`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ cwd: secondaryDir, persist: true }),
    });
    expect(addRes.status).toBe(201);
    const secondaryId = workspaceRegistrationId(secondaryDir);

    const store = new WorkspaceRegistrationStore(primaryDir, qwenHome);
    const snapshot = await store.read();
    expect(snapshot.historyBindings?.[secondaryId]).toBeUndefined();

    await handle.close();
    handle = undefined;
    fs.rmSync(secondaryDir, { recursive: true, force: true });

    handle = await startServe();
    const listRes = await fetch(
      `${handle.url}/workspaces/${secondaryId}/sessions`,
      { headers: authHeaders },
    );
    expect(listRes.status).toBe(400);
  });

  it('prefers QWEN_RUNTIME_DIR env over user-level advanced.runtimeOutputDir', async () => {
    const envRuntimeDir = path.join(rootDir, 'env-runtime');
    const unusedSettingsRuntimeDir = path.join(rootDir, 'settings-runtime');
    fs.mkdirSync(envRuntimeDir, { recursive: true });
    fs.mkdirSync(unusedSettingsRuntimeDir, { recursive: true });
    fs.writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        advanced: { runtimeOutputDir: unusedSettingsRuntimeDir },
      }),
    );
    process.env['QWEN_RUNTIME_DIR'] = envRuntimeDir;

    handle = await startServe();
    const addRes = await fetch(`${handle.url}/workspaces`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ cwd: secondaryDir, persist: true }),
    });
    expect(addRes.status).toBe(201);
    const secondaryId = workspaceRegistrationId(secondaryDir);

    const sessionId = randomUUID();
    writeCompletedSession(envRuntimeDir, secondaryDir, sessionId, false);

    await handle.close();
    handle = undefined;
    fs.rmSync(secondaryDir, { recursive: true, force: true });

    handle = await startServe();
    const listRes = await fetch(
      `${handle.url}/workspaces/${secondaryId}/sessions`,
      { headers: authHeaders },
    );
    expect(listRes.status).toBe(200);
    expect(
      ((await listRes.json()) as { sessions: Array<{ sessionId: string }> })
        .sessions,
    ).toMatchObject([{ sessionId }]);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses persisted workspace restore when the saved directory is replaced by a symlink',
    async () => {
      handle = await startServe();
      const addRes = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ cwd: secondaryDir, persist: true }),
      });
      expect(addRes.status).toBe(201);
      const secondaryId = workspaceRegistrationId(secondaryDir);

      const sessionId = randomUUID();
      writeCompletedSession(qwenHome, secondaryDir, sessionId, false);

      await handle.close();
      handle = undefined;

      const redirected = path.join(rootDir, 'redirected-secondary');
      fs.renameSync(secondaryDir, redirected);
      fs.symlinkSync(redirected, secondaryDir);

      handle = await startServe();
      const listRes = await fetch(
        `${handle.url}/workspaces/${secondaryId}/sessions`,
        { headers: authHeaders },
      );
      expect(listRes.status).toBe(400);
      expect(((await listRes.json()) as { code?: string }).code).toBe(
        'workspace_mismatch',
      );

      const redirectedRes = await fetch(
        `${handle.url}/workspaces/${encodeURIComponent(redirected)}/sessions`,
        { headers: authHeaders },
      );
      expect(redirectedRes.status).toBe(400);
      expect(((await redirectedRes.json()) as { code?: string }).code).toBe(
        'workspace_mismatch',
      );
    },
  );
});
