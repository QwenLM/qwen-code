/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { WORKSPACE_CONTENT_SHA256_METADATA_KEY } from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import type { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  dependencies,
  history,
  workspace,
} from '../__tests__/portable-session-fixture.js';
import {
  createDaemonLinkGrant,
  createDaemonLinkGrantAuthenticator,
} from '../daemon-link-grants.js';
import {
  addDaemonLink,
  removeDaemonLink,
  sessionTransferLinksPath,
} from '../daemon-links.js';
import { createWorkspaceGenerationGuard } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { sha } from './bundle.js';
import { registerTransferReceiver } from './receive-transfer.js';
import { getTransferStatus, sendTransfer } from './send-transfer.js';
import { discoverTransferTarget } from './transfer-client.js';

const sessionId = randomUUID();
const report = 'report.md';
const content = 'report content';
let root: string;
let server: Server;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'sender-')));
  vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'sender'));
  server = createServer();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function registeredHistory(cwd: string) {
  const lines = history(sessionId, cwd, 'answer', report).trimEnd().split('\n');
  const event = JSON.parse(lines.pop()!);
  const [artifact] = event.systemPayload.artifacts;
  artifact.metadata = { [WORKSPACE_CONTENT_SHA256_METADATA_KEY]: sha(content) };
  event.subtype = 'session_artifact_event';
  delete event.systemPayload.artifacts;
  event.systemPayload.changes = [
    {
      action: 'created',
      artifactId: artifact.id,
      workspaceContentRegisteredBy: 'tool',
      artifact,
    },
  ];
  return [...lines, JSON.stringify(event), ''].join('\n');
}

async function setup(
  includeArtifacts = true,
  disconnect?:
    | 'before-upload'
    | 'after-commit'
    | 'replace-link'
    | 'partial-receipt',
) {
  const source = await workspace(
    root,
    'source',
    true,
    path.join(root, 'sender'),
  );
  const primary = await workspace(root, 'primary');
  const target = await workspace(root, 'target', false);
  const grants = path.join(root, 'grants.json');
  const { secret } = await createDaemonLinkGrant(grants, 'sender', [
    target.workspaceId,
  ]);
  const app = express();
  const traffic = { uploads: 0, checks: 0 };
  const url = '/daemon-link/session-transfers/:workspace';
  app.get(url + '/:operation', (_req, res, next) => {
    if (disconnect === 'partial-receipt') {
      const send = res.json.bind(res);
      res.json = (body) => send({ ...body, artifacts: [] });
    }
    next();
  });
  app.post(url + '/check', async (_req, _res, next) => {
    traffic.checks++;
    if (disconnect === 'replace-link') {
      await removeDaemonLink(sessionTransferLinksPath(), linkName);
      await addDaemonLink(sessionTransferLinksPath(), {
        name: linkName,
        url: 'http://127.0.0.1:' + port,
        secret: randomUUID(),
      });
    }
    next();
  });
  app.post(url, (_req, res, next) => {
    traffic.uploads++;
    if (traffic.uploads === 1) {
      if (disconnect === 'before-upload') {
        res.destroy();
        return;
      }
      if (disconnect === 'after-commit') res.json = () => res.destroy();
    }
    next();
  });
  registerTransferReceiver(app, {
    ...dependencies(primary, target),
    authenticator: createDaemonLinkGrantAuthenticator(() => grants),
  });
  server.on('request', app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const linkName = 'peer';
  await addDaemonLink(sessionTransferLinksPath(), {
    name: linkName,
    url: 'http://127.0.0.1:' + port,
    secret,
  });
  const { receiverId, workspaces } = await discoverTransferTarget(linkName);
  expect(workspaces).toMatchObject([{ workspaceId: target.workspaceId }]);
  const { workspaceId, workspaceGeneration } = workspaces[0]!;
  const operationId = randomUUID();
  const input = {
    operationId,
    sessionId,
    includeArtifacts,
    linkName,
    receiverId,
    workspaceId,
    workspaceGeneration,
    sourceWorkspaceId: source.workspaceId,
    sourceGeneration: source.generationGuard.id!,
  };
  const transcript =
    createWorkspaceRuntimeSessionService(source).getSessionTranscriptPath(
      sessionId,
    );
  const sourceFile = path.join(source.workspaceCwd, report);
  const original = registeredHistory(source.workspaceCwd);
  await mkdir(path.dirname(transcript), { recursive: true });
  await writeFile(transcript, original);
  await writeFile(sourceFile, content);
  const deps = dependencies(source);
  return {
    deps,
    source,
    traffic,
    transcript,
    sourceFile,
    destination: path.join(target.workspaceCwd, report),
    targetHistory:
      createWorkspaceRuntimeSessionService(target).getSessionTranscriptPath(
        sessionId,
      ),
    send: (changes: Partial<typeof input> = {}) =>
      sendTransfer(deps, { ...input, ...changes }),
    queryAfterRestart: () =>
      getTransferStatus(
        dependencies({
          ...source,
          generationGuard: createWorkspaceGenerationGuard(),
        }),
        source.workspaceId,
        operationId,
      ),
    checkSource: async () => {
      expect(await readFile(transcript, 'utf8')).toBe(original);
      expect(await readFile(sourceFile, 'utf8')).toBe(content);
    },
  };
}

describe('session transfer sender', () => {
  it.each([false, true])(
    'recovers a lost acknowledgement without a second upload (includeArtifacts=%s)',
    async (includeArtifacts) => {
      const {
        send,
        queryAfterRestart,
        traffic,
        destination,
        targetHistory,
        checkSource,
      } = await setup(includeArtifacts, 'after-commit');
      expect((await send()).status).toBe('awaiting_confirmation');
      expect(await readFile(targetHistory, 'utf8')).toContain('answer');
      if (includeArtifacts) {
        expect(await readFile(destination, 'utf8')).toBe(content);
      } else {
        await expect(readFile(destination)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
      await checkSource();
      expect((await queryAfterRestart()).status).toBe('confirmed');
      expect((await send()).status).toBe('confirmed');
      expect(traffic.uploads).toBe(1);
      await checkSource();
    },
  );

  it.each([false, true])(
    'rebuilds an interrupted upload only for the same source (changed=%s)',
    async (changed) => {
      const { send, traffic, transcript, targetHistory, checkSource } =
        await setup(true, 'before-upload');
      expect((await send()).status).toBe('awaiting_confirmation');
      await expect(readFile(targetHistory)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      if (changed) {
        const revised = (await readFile(transcript, 'utf8')).replace(
          'answer',
          'new answer',
        );
        await writeFile(transcript, revised);
        await expect(send()).rejects.toMatchObject({ code: 'source_changed' });
        expect(traffic.uploads).toBe(1);
        expect(await readFile(transcript, 'utf8')).toBe(revised);
      } else {
        expect((await send()).status).toBe('confirmed');
        expect(traffic.uploads).toBe(2);
        await checkSource();
      }
    },
  );

  it('does not send the package over a replacement link after preflight', async () => {
    const { send, traffic, checkSource } = await setup(true, 'replace-link');
    await expect(send()).rejects.toMatchObject({ code: 'target_changed' });
    expect(traffic.uploads).toBe(0);
    await checkSource();
  });

  it('requires a readback accounting for every selected file', async () => {
    const { send, checkSource } = await setup(true, 'partial-receipt');
    expect((await send()).status).toBe('target_changed');
    await checkSource();
  });

  it('binds a retry to the original destination and file choice', async () => {
    const { send, traffic } = await setup();
    expect((await send()).status).toBe('confirmed');
    for (const change of [
      { workspaceId: '0123456789abcdef' },
      { includeArtifacts: false },
    ]) {
      await expect(send(change)).rejects.toMatchObject({
        code: 'operation_conflict',
      });
    }
    expect(traffic.uploads).toBe(1);
  });

  it('stops at preflight if the session ID is taken', async () => {
    const { send, traffic, targetHistory, checkSource, destination } =
      await setup();
    await mkdir(path.dirname(targetHistory), { recursive: true });
    const existing = history(sessionId, path.dirname(destination), 'occupied');
    await writeFile(targetHistory, existing);
    await expect(send()).rejects.toMatchObject({ code: 'transfer_rejected' });
    expect(traffic).toEqual({ checks: 1, uploads: 0 });
    expect(await readFile(targetHistory, 'utf8')).toBe(existing);
    await checkSource();
  });

  it.each([false, true])(
    'blocks an unloaded session with a writer until release (includeArtifacts=%s)',
    async (includeArtifacts) => {
      const { source, send, traffic, checkSource } =
        await setup(includeArtifacts);
      const service = createWorkspaceRuntimeSessionService(source);
      const writer = await service.acquireSessionWriterLease(sessionId, {
        processKind: 'acp',
        reclaimPolicy: 'never',
      });
      try {
        await expect(send()).rejects.toMatchObject({
          errorKind: 'session_writer_conflict',
        });
        expect(traffic).toEqual({ checks: 0, uploads: 0 });
        await writer.assertOwnedAndUnchanged();
      } finally {
        await writer.release();
      }
      expect((await send()).status).toBe('confirmed');
      expect(traffic).toEqual({ checks: 1, uploads: 1 });
      await checkSource();
    },
  );

  it('stops when a writer opens the session during packaging', async () => {
    const { deps, source, send, traffic } = await setup(false);
    const service = createWorkspaceRuntimeSessionService(source);
    let writer: SessionWriterLease | undefined;
    deps.policy = {
      async redactHistory({ jsonl }) {
        writer = await service.acquireSessionWriterLease(sessionId, {
          processKind: 'acp',
          reclaimPolicy: 'never',
        });
        return jsonl;
      },
    };
    try {
      await expect(send()).rejects.toMatchObject({
        errorKind: 'session_writer_conflict',
      });
      expect(traffic).toEqual({ checks: 0, uploads: 0 });
    } finally {
      await writer?.release();
    }
  });

  it('backs off without interrupting a legacy recorder during packaging', async () => {
    const { deps, source, transcript, send, traffic } = await setup(false);
    const recorder = new ChatRecordingService(
      {
        getSessionId: () => sessionId,
        getProjectRoot: () => source.workspaceCwd,
        getCliVersion: () => 'test',
        getResumedSessionData: () => undefined,
        getModel: () => 'test',
        getAuthType: () => 'openai',
        getApprovalMode: () => 'default',
        storage: {
          getProjectDir: () => path.dirname(path.dirname(transcript)),
          getRuntimeBaseDir: () => source.sessionRuntimeBaseDir,
        },
      } as unknown as Config,
      undefined,
      false,
      { lastCompletedUuid: 'assistant', turnParentUuids: [null] },
    );
    recorder.recordUserMessage('second prompt');
    await recorder.flush();
    deps.policy = {
      async redactHistory({ jsonl }) {
        recorder.recordAssistantTurn({ model: 'test', message: 'late reply' });
        await recorder.flush();
        return jsonl;
      },
    };
    await expect(send()).rejects.toMatchObject({ code: 'session_changed' });
    expect(traffic).toEqual({ checks: 0, uploads: 0 });
    recorder.recordUserMessage('third prompt');
    await recorder.flush();
    const saved = await readFile(transcript, 'utf8');
    expect(saved).toContain('second prompt');
    expect(saved).toContain('late reply');
    expect(saved).toContain('third prompt');
  });

  it.each(['unknown', 'unsupported'] as const)(
    'does not transfer a live session with %s activity',
    async (activeWorkState) => {
      const { source, send, traffic, checkSource } = await setup(false);
      vi.spyOn(source.bridge, 'getSessionSummary').mockReturnValue({
        sessionId,
        workspaceCwd: source.workspaceCwd,
        createdAt: new Date().toISOString(),
        clientCount: 1,
        activeWorkState,
        hasActivePrompt: false,
        pendingPromptCount: 0,
        hasRunningBackgroundTasks: false,
      });
      await expect(send()).rejects.toMatchObject({ code: 'session_busy' });
      expect(traffic).toEqual({ checks: 0, uploads: 0 });
      await checkSource();
    },
  );

  it('reports a rejected upload immediately without replacing a destination file', async () => {
    const { send, queryAfterRestart, destination, checkSource, traffic } =
      await setup();
    await writeFile(destination, 'existing');
    expect((await send()).status).toBe('failed');
    expect(traffic.uploads).toBe(1);
    expect((await queryAfterRestart()).status).toBe('failed');
    expect(await readFile(destination, 'utf8')).toBe('existing');
    await checkSource();
  });

  it('refuses to upload a partial file selection', async () => {
    const { send, traffic, sourceFile } = await setup();
    await rm(sourceFile);
    await expect(send()).rejects.toMatchObject({ code: 'incomplete_transfer' });
    expect(traffic.uploads).toBe(0);
  });

  it('stops confirming after the destination file is edited', async () => {
    const { send, queryAfterRestart, destination, checkSource } = await setup();
    expect((await send()).status).toBe('confirmed');
    await writeFile(destination, 'edited');
    expect((await queryAfterRestart()).status).toBe('target_changed');
    expect(await readFile(destination, 'utf8')).toBe('edited');
    await checkSource();
  });
});
