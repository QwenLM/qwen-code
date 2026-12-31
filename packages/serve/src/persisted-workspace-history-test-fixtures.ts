/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, vi } from 'vitest';
import { SessionNotFoundError } from './acp-session-bridge.js';
import { createApp } from './routes/workspace-management-test-fixtures.js';
import { createHistoryResolver } from './persisted-workspace-history.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import * as trust from './support/config/daemon-trust-policy.js';
import { registerSessionRoutes } from './routes/session.js';
import { sendBridgeError } from './server/error-response.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  WorkspaceRegistrationStore,
  workspaceRegistrationId,
} from './workspace-registration-store.js';

export let root: string;
export let cwd: string;
export let chats: string;
export let prefix: string;
export let store: WorkspaceRegistrationStore;
export let app: express.Application;
export const access = { busy: false, trusted: true };
export const first = randomUUID();
export const second = randomUUID();
export const third = randomUUID();

export function write(id: string, archived = false, owner = cwd) {
  const dir = archived ? path.join(chats, 'archive') : chats;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  let parentUuid: string | null = null;
  for (const text of ['hello ' + id, 'second prompt']) {
    const uuid = randomUUID();
    fs.appendFileSync(
      file,
      JSON.stringify({
        uuid,
        parentUuid,
        sessionId: id,
        cwd: owner,
        timestamp: '2026-12-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
      }) + '\n',
    );
    parentUuid = uuid;
  }
  fs.appendFileSync(
    file,
    JSON.stringify({
      uuid: randomUUID(),
      parentUuid,
      cwd: owner,
      sessionId: id,
      type: 'assistant',
      timestamp: '2026-12-01T00:00:01.000Z',
      message: { role: 'model', parts: [{ text: 'done' }] },
    }) + '\n',
  );
  return file;
}

export function install(
  runtimeBaseDir = root,
  discoveryDir?: string,
  workspaceCwd = cwd,
) {
  const primary = {
    workspaceId: 'primary',
    workspaceCwd: store.primaryWorkspace,
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: root,
    bridge: {
      getSessionSummary(id: string) {
        throw new SessionNotFoundError(id);
      },
    },
  } as unknown as WorkspaceRuntime;
  const registry = createWorkspaceRegistry([primary]);
  const management = createApp({ workspaceRegistry: registry }).handle;
  const coordinator = new SessionArchiveCoordinator();
  const id = workspaceRegistrationId(workspaceCwd);
  prefix = '/workspaces/' + id;
  app = express();
  app.use(express.json());
  registerSessionRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    bridge: primary.bridge,
    workspaceRegistry: registry,
    resolveHistory: createHistoryResolver(
      {
        runtimeBaseDir,
        ...(discoveryDir ? { discoveryDir } : {}),
        skippedRegistrations: new Map([[id, workspaceCwd]]),
      },
      store,
      registry,
      (workspace) => access.busy || management.historyUnavailable(workspace),
    ),
    archiveCoordinator: coordinator,
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return { management, coordinator, registry };
}

export function setupHistoryTests() {
  beforeEach(async () => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'serve-history-')),
    );
    vi.stubEnv('QWEN_RUNTIME_DIR', root);
    cwd = path.join(root, 'repo-one');
    chats = path.join(new Storage(cwd, root).getProjectDir(), 'chats');
    store = new WorkspaceRegistrationStore(path.join(root, 'primary'), root);
    fs.mkdirSync(store.primaryWorkspace);
    fs.mkdirSync(cwd);
    await store.add(cwd, undefined, 256, undefined, root);
    fs.rmdirSync(cwd);
    access.busy = false;
    access.trusted = true;
    vi.spyOn(trust, 'readDaemonTrustPolicySnapshot').mockImplementation(
      async () => ({
        revision: 'test',
        folderTrustEnabled: !access.trusted,
        ideTrust: undefined,
        trustedFolders: {},
      }),
    );
    install();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });
}
