/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendPromptLedgerRecord,
  appendPromptLedgerRecoveryDismissed,
} from '@qwen-code/acp-bridge/promptLedger';
import type { Config } from '@qwen-code/qwen-code-core';
import type { GoalStateRecordPayloadV2 } from '@qwen-code/qwen-code-core/goals/goal-protocol.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { reportDraftPath } from '@qwen-code/qwen-code-core/services/session-report-storage.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  addSessionBookmark,
  readSessionBookmarksSidecar,
  sessionBookmarksSidecarPathForTranscript,
} from '@qwen-code/qwen-code-core/services/session-bookmarks-sidecar.js';
import {
  removeSessionPr,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import * as snapshots from '@qwen-code/qwen-code-core/tools/artifact/artifact-snapshots.js';
import {
  stableSessionArtifactId,
  WORKSPACE_CONTENT_SHA256_METADATA_KEY,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import type { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  dependencies,
  history,
  workspace,
} from '../__tests__/portable-session-fixture.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import {
  createDaemonLinkGrant,
  createDaemonLinkGrantAuthenticator,
} from '../daemon-link-grants.js';
import {
  addDaemonLink,
  removeDaemonLink,
  sessionTransferLinksPath,
} from '../daemon-links.js';
import { sessionReport } from '../server/report-draft.js';
import { createWorkspaceGenerationGuard } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { registerTransferRoutes } from './transfer-routes.js';
import { sha } from './bundle.js';
import { operationsDir, withOperation } from './import-session.js';
import { readBundle } from './input.js';
import { moveRecoveryBundlePath } from './move-cleanup.js';
import { registerTransferReceiver } from './receive-transfer.js';
import { registerPortableSessionRoutes } from './routes.js';
import {
  getTransferStatus,
  sendTransfer,
  type TransferRecord,
} from './send-transfer.js';
import * as transferClient from './transfer-client.js';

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
    | 'replace-storage'
    | 'replace-link'
    | 'remove-link'
    | 'failed-receipt'
    | 'partial-receipt'
    | 'report-after-check',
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
  const moveVerification = { supported: true };
  app.use((_req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body) =>
      json(
        moveVerification.supported
          ? body
          : {
              ...body,
              moveVerificationVersion: undefined,
              workspaceIdentity: undefined,
            },
      );
    next();
  });
  const url = '/daemon-link/session-transfers/:workspace';
  app.get(url + '/:operation', (_req, res, next) => {
    if (disconnect === 'failed-receipt') {
      const send = res.json.bind(res);
      res.json = (body) =>
        send({ ...body, status: 'failed', code: 'target_changed' });
    }
    if (disconnect === 'partial-receipt') {
      const send = res.json.bind(res);
      res.json = (body) => send({ ...body, artifacts: [] });
    }
    next();
  });
  app.post(url + '/check', async (_req, _res, next) => {
    traffic.checks++;
    if (disconnect === 'remove-link' || disconnect === 'replace-link')
      await removeDaemonLink(sessionTransferLinksPath(), linkName);
    if (disconnect === 'replace-link') {
      await addDaemonLink(sessionTransferLinksPath(), {
        name: linkName,
        url: 'http://127.0.0.1:' + port,
        secret: randomUUID(),
      });
    }
    next();
  });
  app.post(url, async (_req, res, next) => {
    traffic.uploads++;
    if (traffic.uploads === 1) {
      if (disconnect === 'before-upload') {
        res.destroy();
        return;
      }
      if (disconnect === 'after-commit') res.json = () => res.destroy();
      if (disconnect === 'replace-storage') {
        const storage = target.sessionRuntimeBaseDir;
        await rename(storage, storage + '-original');
        await mkdir(storage);
      }
      if (disconnect === 'report-after-check') {
        const service = createWorkspaceRuntimeSessionService(target);
        const draft = reportDraftPath(
          path.dirname(service.getChatsDirForArchiveState('active')),
          sessionId,
        );
        await mkdir(path.dirname(draft), { recursive: true });
        await writeFile(draft, JSON.stringify({ revision: 2, document: null }));
      }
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
  const { receiverId, workspaces } =
    await transferClient.discoverTransferTarget(linkName);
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
    input,
    deps,
    source,
    target,
    traffic,
    moveVerification,
    transcript,
    sourceFile,
    recoveryFile: moveRecoveryBundlePath(
      path.join(operationsDir(source), sha('send\0' + operationId) + '.json'),
    ),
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

  it('does not re-upload after a terminal failure receipt', async () => {
    const { send, traffic, checkSource } = await setup(true, 'failed-receipt');
    expect((await send()).status).toBe('target_changed');
    expect((await send()).status).toBe('target_changed');
    expect(traffic.uploads).toBe(1);
    await checkSource();
  });

  it('keeps the same ZIP after a time zone change', async () => {
    const { send, traffic } = await setup(false, 'before-upload');
    vi.stubEnv('TZ', 'Asia/Shanghai');
    expect((await send()).status).toBe('awaiting_confirmation');
    vi.stubEnv('TZ', 'UTC');
    expect((await send()).status).toBe('confirmed');
    expect(traffic.uploads).toBe(2);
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

  it('reports report-state conflicts before uploading and preserves the state', async () => {
    const { send, targetHistory, traffic, checkSource } = await setup(false);
    const draft = reportDraftPath(
      path.dirname(path.dirname(targetHistory)),
      sessionId,
    );
    const saved = JSON.stringify({ revision: 2, document: null });
    await mkdir(path.dirname(draft), { recursive: true });
    await writeFile(draft, saved);
    await expect(send()).rejects.toMatchObject({
      code: 'session_artifact_snapshot',
    });
    expect(traffic).toEqual({ checks: 1, uploads: 0 });
    expect(await readFile(draft, 'utf8')).toBe(saved);
    await checkSource();
  });

  it('reports the destination conflict if report state appears after preflight', async () => {
    const { send, traffic, checkSource } = await setup(
      false,
      'report-after-check',
    );
    await expect(send()).rejects.toMatchObject({
      code: 'session_artifact_snapshot',
    });
    expect(traffic).toEqual({ checks: 1, uploads: 1 });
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

  it('still waits when a previously confirmed copy loses its configured link', async () => {
    const { input, send, queryAfterRestart, checkSource, traffic } =
      await setup();
    expect((await send()).status).toBe('confirmed');
    await removeDaemonLink(sessionTransferLinksPath(), input.linkName);
    expect((await queryAfterRestart()).status).toBe('awaiting_confirmation');
    expect((await send()).status).toBe('awaiting_confirmation');
    await checkSource();
    expect(traffic.uploads).toBe(1);
  });

  it.each(['title', 'bookmark'])(
    'still confirms a copy after the receiver edits its %s',
    async (kind) => {
      const { send, queryAfterRestart, targetHistory, traffic, checkSource } =
        await setup(false, 'after-commit');
      expect((await send()).status).toBe('awaiting_confirmation');
      if (kind === 'bookmark') {
        addSessionBookmark(
          sessionBookmarksSidecarPathForTranscript(targetHistory),
          sessionId + '########1',
        );
      } else {
        expect(
          writeSessionTitleSidecar(
            sessionTitleSidecarPath(path.dirname(targetHistory), sessionId),
            'Receiver title',
            'manual',
          ),
        ).toBe(true);
      }
      expect((await queryAfterRestart()).status).toBe('confirmed');
      expect((await send()).status).toBe('confirmed');
      expect(traffic.uploads).toBe(1);
      await checkSource();
    },
  );

  it('stops confirming after the destination file is edited', async () => {
    const { send, queryAfterRestart, destination, checkSource } = await setup();
    expect((await send()).status).toBe('confirmed');
    await writeFile(destination, 'edited');
    expect((await queryAfterRestart()).status).toBe('target_changed');
    expect(await readFile(destination, 'utf8')).toBe('edited');
    await checkSource();
  });
});

async function setupMove(
  includeArtifacts: boolean,
  disconnect?:
    | 'after-commit'
    | 'before-upload'
    | 'replace-storage'
    | 'remove-link',
) {
  const fixture = await setup(includeArtifacts, disconnect);
  const { deps, input } = fixture;
  const app = express();
  app.use(express.json());
  const strict = vi.fn(
    (
      _req: express.Request,
      _res: express.Response,
      next: express.NextFunction,
    ) => next(),
  );
  registerTransferRoutes(app, deps, strict);
  const base = '/workspaces/' + input.sourceWorkspaceId;
  const moves = base + '/session-transfers';
  const body = {
    sessionId,
    includeArtifacts,
    linkName: input.linkName,
    receiverId: input.receiverId,
    targetWorkspaceId: input.workspaceId,
    targetWorkspaceGeneration: input.workspaceGeneration,
    workspaceGeneration: input.sourceGeneration,
  };
  return {
    ...fixture,
    app,
    strict,
    base,
    move: (change: Partial<typeof body> = {}) =>
      request(app)
        .post(moves)
        .set('Idempotency-Key', input.operationId)
        .send({ ...body, ...change }),
    status: () => request(app).get(moves + '/' + input.operationId),
  };
}

describe('cross-daemon moves', () => {
  it('refuses to move a session with a saved report draft', async () => {
    const { move, source, transcript, traffic } = await setupMove(false);
    const service = createWorkspaceRuntimeSessionService(source);
    const draft = reportDraftPath(
      path.dirname(service.getChatsDirForArchiveState('active')),
      sessionId,
    );
    await mkdir(path.dirname(draft), { recursive: true });
    const saved = JSON.stringify({
      revision: 1,
      document: {
        schemaVersion: 1,
        id: 'doc',
        revision: 1,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        title: 'Saved report',
        description: '',
        blocks: [
          {
            id: 'a',
            type: 'text',
            title: 'Text',
            text: 'saved draft',
          },
        ],
      },
    });
    const historyBefore = await readFile(transcript, 'utf8');
    for (const draftBody of [
      saved,
      JSON.stringify({ revision: 2, document: null }),
    ]) {
      await writeFile(draft, draftBody);
      const response = await move().expect(409);
      expect(response.body.code).toBe('session_artifact_snapshot');
      expect(traffic.uploads).toBe(0);
      expect(await readFile(transcript, 'utf8')).toBe(historyBefore);
      expect(await readFile(draft, 'utf8')).toBe(draftBody);
    }
  });

  it('retains a draft written after the final portable move preflight', async () => {
    const { move, source, transcript } = await setupMove(false);
    const writer = createWorkspaceRuntimeSessionService(source);
    const remove = SessionService.prototype.removeTransferredSession;
    const removal = vi
      .spyOn(SessionService.prototype, 'removeTransferredSession')
      .mockImplementationOnce(async function (this: SessionService, ...args) {
        const time = '2026-12-01T00:00:00Z';
        const saved = await sessionReport(
          writer,
          sessionId,
          'PUT',
          {
            expectedRevision: 0,
            document: {
              schemaVersion: 1,
              id: 'doc',
              revision: 0,
              title: 'First draft',
              description: '',
              createdAt: time,
              updatedAt: time,
              blocks: [],
            },
          },
          () => {},
        );
        expect(saved.status).toBe(200);
        return remove.call(this, ...args);
      });
    const original = await readFile(transcript, 'utf8');
    try {
      const response = await move().expect(409);
      expect(response.body.code).toBe('session_artifact_snapshot');
      expect(removal).toHaveBeenCalledOnce();
      expect(await readFile(transcript, 'utf8')).toBe(original);
      expect(
        await sessionReport(writer, sessionId, 'GET', {}, () => {}),
      ).toMatchObject({
        status: 200,
        body: { revision: 1, document: { title: 'First draft' } },
      });
    } finally {
      removal.mockRestore();
    }
  });

  it('reports a draft saved during upload instead of waiting for cleanup', async () => {
    const { deps, move, source, target, transcript } = await setupMove(false);
    const service = createWorkspaceRuntimeSessionService(source);
    const draft = reportDraftPath(
      path.dirname(service.getChatsDirForArchiveState('active')),
      sessionId,
    );
    deps.policy = {
      async redactHistory({ jsonl }) {
        await mkdir(path.dirname(draft), { recursive: true });
        await writeFile(
          draft,
          JSON.stringify({
            revision: 1,
            document: {
              schemaVersion: 1,
              id: 'doc',
              revision: 1,
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
              title: 'Saved during transfer',
              description: '',
              blocks: [
                {
                  id: 'a',
                  type: 'text',
                  title: 'Text',
                  text: 'saved',
                },
              ],
            },
          }),
        );
        return jsonl;
      },
    };
    const response = await move().expect(409);
    expect(response.body.code).toBe('session_artifact_snapshot');
    expect(existsSync(transcript)).toBe(true);
    expect(
      existsSync(
        createWorkspaceRuntimeSessionService(target).getSessionTranscriptPath(
          sessionId,
        ),
      ),
    ).toBe(true);
  });

  it.each([
    [false, false, false, false],
    [true, false, false, false],
    [false, true, true, false],
    [true, true, true, false],
    [true, false, false, true],
  ])(
    'moves a live idle session after flushing (files=%s, replyQueued=%s, lostReply=%s, changedDuringClose=%s)',
    async (includeArtifacts, replyQueued, lostReply, changedDuringClose) => {
      const {
        deps,
        move,
        status,
        source,
        transcript,
        targetHistory,
        destination,
        traffic,
      } = await setupMove(
        includeArtifacts,
        lostReply ? 'after-commit' : undefined,
      );
      const summary = {
        sessionId,
        workspaceCwd: source.workspaceCwd,
        createdAt: '2026-12-21T01:00:00.000Z',
        clientCount: 1,
        activeWorkState: 'idle' as const,
        hasActivePrompt: false,
        pendingPromptCount: 0,
        hasRunningBackgroundTasks: false,
      };
      let live = true;
      vi.spyOn(source.bridge, 'getSessionSummary').mockImplementation((id) => {
        if (!live || id !== sessionId) throw new SessionNotFoundError(id);
        return summary;
      });
      const title = {
        type: 'system',
        subtype: 'custom_title',
        sessionId,
        uuid: 'title',
        parentUuid: 'assistant',
        cwd: source.workspaceCwd,
        timestamp: summary.createdAt,
        version: 'test',
        systemPayload: { customTitle: 'Monthly report' },
      };
      const close = vi
        .spyOn(source.bridge, 'closeSession')
        .mockImplementation(async (_id, _context, options) => {
          if (changedDuringClose || !options?.skipTitleReanchor) {
            await appendFile(
              transcript,
              JSON.stringify({
                ...title,
                uuid: 'close-title',
                systemPayload: changedDuringClose
                  ? { customTitle: 'Renamed at source' }
                  : title.systemPayload,
              }) + '\n',
            );
          }
          live = false;
        });
      const event = JSON.parse(
        registeredHistory(source.workspaceCwd).trimEnd().split('\n').at(-1)!,
      );
      source.bridge.getCommittedSessionArtifacts = async () => [
        event.systemPayload.changes[0].artifact,
      ];
      let queuedHistory = '';
      if (replyQueued) {
        const [user, ...pending] = registeredHistory(source.workspaceCwd).split(
          '\n',
        );
        await writeFile(transcript, user + '\n');
        queuedHistory = pending.join('\n');
      }
      const resultText = 'Result queued by the completed turn';
      const flush = vi.fn(async () => {
        await appendFile(
          transcript,
          queuedHistory +
            JSON.stringify(title) +
            '\n' +
            JSON.stringify({
              type: 'system',
              subtype: 'turn_result',
              sessionId,
              uuid: 'turn-result',
              parentUuid: 'assistant',
              cwd: source.workspaceCwd,
              timestamp: summary.createdAt,
              version: 'test',
              systemPayload: {
                promptId: sessionId + '########1',
                state: 'completed',
                stopReason: 'end_turn',
                endedAt: Date.parse(summary.createdAt),
                resultText,
              },
            }) +
            '\n',
        );
      });
      source.bridge.flushSessionTranscript = flush;

      if (lostReply) {
        expect((await move().expect(200)).body.status).toBe(
          'awaiting_confirmation',
        );
        expect((await status().expect(200)).body.status).toBe(
          'cleanup_pending',
        );
        expect(close).not.toHaveBeenCalled();
        expect(existsSync(transcript)).toBe(true);
      }
      if (changedDuringClose) {
        expect((await move().expect(200)).body.status).toBe('source_changed');
        expect(await readFile(transcript, 'utf8')).toContain(
          'Renamed at source',
        );
        expect(await readFile(targetHistory, 'utf8')).toContain(resultText);
        expect(traffic.uploads).toBe(1);
        return;
      }
      const read = new AbortController();
      const confirm = transferClient.confirm;
      const confirmWithRead = vi.spyOn(transferClient, 'confirm');
      confirmWithRead.mockImplementation(async (...args) => {
        if (!live) {
          void deps.archiveCoordinator
            .runSharedMany([sessionId], () => once(read.signal, 'abort'))
            .catch(() => {});
        }
        return confirm(...args);
      });
      try {
        expect((await move().expect(200)).body.status).toBe('completed');
      } finally {
        read.abort();
        confirmWithRead.mockRestore();
      }
      expect(flush).toHaveBeenCalledExactlyOnceWith(sessionId);
      expect(close).toHaveBeenCalledExactlyOnceWith(sessionId, undefined, {
        requireAgentClose: true,
        requireIdle: true,
        skipTitleReanchor: true,
      });
      expect(traffic.uploads).toBe(1);
      expect(await readFile(targetHistory, 'utf8')).toContain(resultText);
      expect(existsSync(transcript)).toBe(false);
      expect(existsSync(destination)).toBe(includeArtifacts);
    },
  );

  it('refuses to move to a legacy receiver before uploading but can still copy', async () => {
    const {
      move,
      send,
      moveVerification,
      traffic,
      checkSource,
      targetHistory,
    } = await setupMove(false);
    moveVerification.supported = false;

    expect((await move().expect(409)).body.code).toBe(
      'target_move_unsupported',
    );
    expect(traffic.uploads).toBe(0);
    await checkSource();

    expect((await send()).status).toBe('confirmed');
    expect(traffic.uploads).toBe(1);
    expect(await readFile(targetHistory, 'utf8')).toContain('answer');
    await checkSource();
  });

  it('waits for a supported receipt before retrying source cleanup', async () => {
    const { move, status, moveVerification, traffic, checkSource, transcript } =
      await setupMove(false, 'after-commit');
    expect((await move().expect(200)).body.status).toBe(
      'awaiting_confirmation',
    );

    moveVerification.supported = false;
    expect((await status().expect(200)).body.status).toBe(
      'awaiting_confirmation',
    );
    expect((await move().expect(200)).body.status).toBe(
      'awaiting_confirmation',
    );
    await checkSource();

    moveVerification.supported = true;
    expect((await move().expect(200)).body.status).toBe('completed');
    await expect(readFile(transcript)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(traffic.uploads).toBe(1);
  });

  it('restores the parked source when the final receipt lacks move verification', async () => {
    const { move, moveVerification, transcript, traffic, checkSource } =
      await setupMove(false);
    const confirm = transferClient.confirm;
    const finalReceipt = vi
      .spyOn(transferClient, 'confirm')
      .mockImplementation(async (...args) => {
        if (!existsSync(transcript)) moveVerification.supported = false;
        return confirm(...args);
      });
    try {
      expect((await move().expect(200)).body.status).toBe(
        'awaiting_confirmation',
      );
    } finally {
      finalReceipt.mockRestore();
    }
    expect(moveVerification.supported).toBe(false);
    await checkSource();
    expect(traffic.uploads).toBe(1);
  });

  it('keeps a title between two long messages', async () => {
    const { move, transcript, source, target } = await setupMove(false);
    const [user, reply] = history(sessionId, source.workspaceCwd, 'prompt')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const text = 'x'.repeat(70 * 1024);
    user.message.parts = [{ text }];
    reply.message.parts = [{ text }];
    const rename = {
      ...user,
      type: 'system',
      subtype: 'custom_title',
      message: undefined,
      uuid: 'name',
      parentUuid: user.uuid,
      systemPayload: { customTitle: 'Long session', titleSource: 'manual' },
    };
    reply.parentUuid = rename.uuid;
    await writeFile(
      transcript,
      [user, rename, reply].map((record) => JSON.stringify(record)).join('\n') +
        '\n',
    );
    writeSessionTitleSidecar(
      sessionTitleSidecarPath(path.dirname(transcript), sessionId),
      'Long session',
      'manual',
    );
    expect((await move().expect(200)).body.status).toBe('completed');
    expect(
      createWorkspaceRuntimeSessionService(target).getSessionTitle(sessionId),
    ).toBe('Long session');
  });

  it.each(['manual', 'auto'] as const)(
    'preserves a %s title in the destination and recovery package across a retry',
    async (kind) => {
      const { transcript, move, target, recoveryFile, traffic } =
        await setupMove(true, 'before-upload');
      const name = '调查报告 · 第二版';
      const file = sessionTitleSidecarPath(path.dirname(transcript), sessionId);
      expect(writeSessionTitleSidecar(file, name, kind)).toBe(true);
      expect((await move().expect(200)).body.status).toBe(
        'awaiting_confirmation',
      );
      expect((await move().expect(200)).body.status).toBe('completed');
      const service = createWorkspaceRuntimeSessionService(target);
      expect(service.getSessionTitle(sessionId)).toBe(name);
      const bundle = await readBundle(recoveryFile, 'recovery.zip');
      expect(bundle.manifest?.title).toBe(name);
      expect(bundle.history).toContain('"titleSource":"' + kind + '"');
      expect(traffic.uploads).toBe(2);
      expect(existsSync(file)).toBe(false);
    },
  );

  it.each(['manual', 'auto'] as const)(
    'accepts a receiver rebuilding the same %s display title after a lost reply',
    async (kind) => {
      const { move, transcript, targetHistory, traffic } = await setupMove(
        false,
        'after-commit',
      );
      const name = 'Original title';
      const label = (file: string) =>
        sessionTitleSidecarPath(path.dirname(file), sessionId);
      expect(writeSessionTitleSidecar(label(transcript), name, kind)).toBe(
        true,
      );
      expect((await move().expect(200)).body.status).toBe(
        'awaiting_confirmation',
      );
      expect(writeSessionTitleSidecar(label(targetHistory), name, kind)).toBe(
        true,
      );
      expect((await move().expect(200)).body.status).toBe('completed');
      expect(traffic.uploads).toBe(1);
    },
  );

  it.each(['sender', 'receiver'] as const)(
    'stops cleanup after the %s title changes while awaiting confirmation',
    async (side) => {
      const { move, transcript, targetHistory, traffic, checkSource } =
        await setupMove(false, 'after-commit');
      await move().expect(200);
      const file = sessionTitleSidecarPath(
        path.dirname(side === 'sender' ? transcript : targetHistory),
        sessionId,
      );
      expect(writeSessionTitleSidecar(file, 'Later edit', 'manual')).toBe(true);
      expect((await move().expect(200)).body.status).toBe(
        side === 'sender' ? 'source_changed' : 'target_changed',
      );
      expect(traffic.uploads).toBe(1);
      expect(await readFile(file, 'utf8')).toContain('Later edit');
      await checkSource();
    },
  );

  it.each(['title', 'ledger', 'organization'] as const)(
    'does not erase unreadable %s data',
    async (kind) => {
      const { move, source, transcript, traffic, checkSource } =
        await setupMove(false);
      const file = {
        title: sessionTitleSidecarPath(path.dirname(transcript), sessionId),
        ledger:
          createWorkspaceRuntimeSessionService(source).getPromptLedgerPath(
            sessionId,
          ),
        organization: new SessionOrganizationService(
          source.workspaceCwd,
        ).getStorePath(),
      }[kind];
      await writeFile(file, '{"torn":');
      await move().expect(409);
      expect(traffic.uploads).toBe(0);
      await checkSource();
      expect(await readFile(file, 'utf8')).toBe('{"torn":');
    },
  );

  it('keeps an unreadable recovery timestamp from hiding unfinished work', async () => {
    const { move, source, traffic, checkSource } = await setupMove(false);
    const file =
      createWorkspaceRuntimeSessionService(source).getPromptLedgerPath(
        sessionId,
      );
    const ledger =
      [
        { v: 1, promptId: 'pending', state: 'in_flight', at: Date.now() },
        {
          v: 1,
          promptId: 'pending',
          terminal: 'completed',
          at: 8640000000000001,
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n';
    await writeFile(file, ledger);
    expect((await move().expect(409)).body.code).toBe('source_changed');
    expect(traffic.uploads).toBe(0);
    expect(await readFile(file, 'utf8')).toBe(ledger);
    await checkSource();
  });

  it('checks for interrupted work before the usual recovery scan window', async () => {
    const { move, source, traffic, checkSource } = await setupMove(false);
    const file =
      createWorkspaceRuntimeSessionService(source).getPromptLedgerPath(
        sessionId,
      );
    const at = Date.now();
    const lines = [
      { v: 1, promptId: 'unfinished', state: 'in_flight', at },
      ...Array.from({ length: 1000 }, (_, i) => ({
        v: 1,
        promptId: 'cancelled-' + i,
        terminal: 'cancelled',
        at,
      })),
    ];
    await writeFile(
      file,
      lines.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
    );
    expect((await move().expect(409)).body.code).toBe(
      'session_recovery_pending',
    );
    expect(traffic.uploads).toBe(0);
    await checkSource();
  });

  it.each(['pinned', 'color', 'group'] as const)(
    'keeps a %s session in the original workspace until cleared',
    async (kind) => {
      const { move, source, traffic, checkSource } = await setupMove(
        false,
        'after-commit',
      );
      const organization = new SessionOrganizationService(source.workspaceCwd);
      const group = await organization.createGroup({
        name: 'Analysis',
        color: 'green',
      });
      const entry =
        kind === 'pinned'
          ? { isPinned: true }
          : kind === 'group'
            ? { groupId: group.id }
            : { color: 'red' as const };
      await organization.updateSessionOrganization(sessionId, entry);
      expect((await move().expect(409)).body.code).toBe(
        'session_organization_unsupported',
      );
      expect(traffic.uploads).toBe(0);
      const clear = () =>
        organization.updateSessionOrganization(sessionId, {
          groupId: null,
          color: null,
          isPinned: false,
        });
      await clear();
      expect((await move().expect(200)).body.status).toBe(
        'awaiting_confirmation',
      );
      await organization.updateSessionOrganization(sessionId, entry);
      expect((await move().expect(409)).body.code).toBe(
        'session_organization_unsupported',
      );
      expect(
        (await organization.readSnapshot()).sessions.get(sessionId),
      ).toMatchObject(entry);
      await checkSource();
      await clear();
      expect((await move().expect(200)).body.status).toBe('completed');
      expect(traffic.uploads).toBe(1);
    },
  );

  it.each(['before upload', 'after confirmation'] as const)(
    'preserves a restart-recovery record written %s',
    async (when) => {
      const confirmed = when === 'after confirmation';
      const { move, status, source, transcript, targetHistory, traffic } =
        await setupMove(false, confirmed ? 'after-commit' : undefined);
      if (confirmed) {
        expect((await move().expect(200)).body.status).toBe(
          'awaiting_confirmation',
        );
        expect((await status().expect(200)).body.status).toBe(
          'cleanup_pending',
        );
      }
      const service = createWorkspaceRuntimeSessionService(source);
      const ledger = service.getPromptLedgerPath(sessionId);
      appendPromptLedgerRecord(ledger, {
        v: 1,
        promptId: 'admitted-prompt',
        state: 'in_flight',
        tailUuid: 'assistant',
        at: Date.now(),
      });
      const original = await readFile(transcript);
      const originalLedger = await readFile(ledger);

      expect((await move().expect(409)).body.code).toBe(
        'session_recovery_pending',
      );
      expect(traffic.uploads).toBe(confirmed ? 1 : 0);
      expect(await readFile(transcript)).toEqual(original);
      expect(await readFile(ledger)).toEqual(originalLedger);
      if (!confirmed)
        await expect(readFile(targetHistory)).rejects.toMatchObject({
          code: 'ENOENT',
        });

      appendPromptLedgerRecoveryDismissed(ledger);
      expect((await move().expect(200)).body.status).toBe('completed');
      expect(traffic.uploads).toBe(1);
    },
  );

  it.each(['title', 'bookmark', 'ledger', 'none'] as const)(
    'resumes after a committed move without deleting later edits (%s)',
    async (kind) => {
      const { move, transcript, source, traffic, targetHistory } =
        await setupMove(false);
      const remove = SessionService.prototype.removeTransferredSession;
      const interruption = vi
        .spyOn(SessionService.prototype, 'removeTransferredSession')
        .mockImplementationOnce(function (
          this: SessionService,
          id,
          check,
          transfer,
        ) {
          return remove.call(this, id, check, {
            ...transfer,
            commit: async (...args) => {
              await transfer!.commit!(...args);
              throw new Error('Interrupted before cleaning up sidecars');
            },
          });
        });
      try {
        expect((await move().expect(200)).body.status).toBe('cleanup_pending');
      } finally {
        interruption.mockRestore();
      }
      expect(existsSync(transcript)).toBe(false);
      expect(existsSync(targetHistory)).toBe(true);
      const service = createWorkspaceRuntimeSessionService(source);
      const title = sessionTitleSidecarPath(
        path.dirname(transcript),
        sessionId,
      );
      const bookmarks = sessionBookmarksSidecarPathForTranscript(transcript);
      const ledger = service.getPromptLedgerPath(sessionId);
      if (kind === 'title')
        writeSessionTitleSidecar(title, 'New name', 'manual');
      if (kind === 'bookmark')
        addSessionBookmark(bookmarks, sessionId + '########1');
      if (kind === 'ledger')
        appendPromptLedgerRecord(ledger, {
          v: 1,
          promptId: 'resumed',
          state: 'in_flight',
          tailUuid: 'assistant',
          at: Date.now(),
        });
      if (kind === 'none') {
        expect((await move().expect(200)).body.status).toBe('completed');
      } else {
        const file = { title, bookmark: bookmarks, ledger }[kind];
        const contents = await readFile(file);
        if (kind === 'ledger') {
          expect((await move().expect(409)).body.code).toBe(
            'session_recovery_pending',
          );
        } else {
          expect((await move().expect(200)).body.status).toBe('source_changed');
        }
        expect(await readFile(file)).toEqual(contents);
      }
      expect(traffic.uploads).toBe(1);
    },
  );

  async function savedMove(
    phase: 'staged' | 'committed',
    parkTranscript = true,
  ) {
    const fixture = await setupMove(false, 'after-commit');
    const { move, status, transcript, recoveryFile } = fixture;
    const original = await readFile(transcript);
    expect((await move().expect(200)).body.status).toBe(
      'awaiting_confirmation',
    );
    expect((await status().expect(200)).body.status).toBe('cleanup_pending');

    const base = path.basename(recoveryFile, '.recovery.zip');
    const journal = path.join(path.dirname(recoveryFile), base + '.json');
    const parked = path.join(
      path.dirname(transcript),
      '.transfer-' + base + '.jsonl',
    );
    const saved: TransferRecord = JSON.parse(await readFile(journal, 'utf8'));
    const info = await lstat(transcript, { bigint: true });
    saved.move!.phase = phase;
    saved.move!.recoveryIdentity = [info.dev, info.ino, info.birthtimeNs].join(
      ':',
    );
    if (parkTranscript) await rename(transcript, parked);
    else if (phase === 'committed') await rm(transcript);
    await writeFile(journal, JSON.stringify(saved));
    return { ...fixture, original, journal, parked };
  }

  it.each(['before the retry', 'during the retry'] as const)(
    'restores the parked source if the receiver changes %s after a committed move',
    async (when) => {
      const {
        move,
        status,
        transcript,
        original,
        journal,
        parked,
        targetHistory,
        traffic,
      } = await savedMove('committed');
      await writeFile(targetHistory, 'changed destination');

      const firstConfirmation = vi.spyOn(transferClient, 'confirm');
      try {
        if (when === 'during the retry') {
          firstConfirmation.mockResolvedValueOnce('confirmed');
        } else {
          expect((await status().expect(200)).body.status).toBe(
            'target_changed',
          );
          expect(existsSync(transcript)).toBe(false);
          expect(await readFile(parked)).toEqual(original);
        }
        expect((await move().expect(200)).body.status).toBe('target_changed');
      } finally {
        firstConfirmation.mockRestore();
      }

      expect(await readFile(transcript)).toEqual(original);
      expect(existsSync(parked)).toBe(false);
      const restored: TransferRecord = JSON.parse(
        await readFile(journal, 'utf8'),
      );
      expect(restored.move?.phase).toBeUndefined();
      expect(restored.move?.recoveryIdentity).toBeUndefined();
      expect((await move().expect(200)).body.status).toBe('target_changed');
      expect(await readFile(transcript)).toEqual(original);
      expect(traffic.uploads).toBe(1);
    },
  );

  it.each([
    ['removed', 'before', 'committed', true],
    ['rotated', 'before', 'committed', true],
    ['removed', 'during', 'committed', true],
    ['rotated', 'during', 'committed', true],
    ['removed', 'before', 'staged', true],
    ['removed', 'before', 'staged', false],
    ['removed', 'before', 'committed', false],
  ] as const)(
    'handles a link %s %s confirmation of a %s move (parked=%s)',
    async (change, when, phase, hasParked) => {
      const { input, move, status, transcript, original, parked, traffic } =
        await savedMove(phase, hasParked);
      const changeLink = async () => {
        const { name, url } = transferClient.configuredLink(input.linkName);
        expect(await removeDaemonLink(sessionTransferLinksPath(), name)).toBe(
          true,
        );
        if (change === 'rotated')
          await addDaemonLink(sessionTransferLinksPath(), {
            name,
            url,
            secret: randomUUID(),
          });
      };
      const confirm = transferClient.confirm;
      const confirmations = vi.spyOn(transferClient, 'confirm');
      try {
        if (when === 'before') {
          await changeLink();
          expect((await status().expect(200)).body.status).toBe(
            'target_changed',
          );
          if (hasParked) {
            expect(existsSync(transcript)).toBe(false);
            expect(await readFile(parked)).toEqual(original);
          }
          expect(confirmations).not.toHaveBeenCalled();
        } else {
          confirmations
            .mockImplementationOnce(confirm)
            .mockImplementationOnce(async (...args) => {
              const receipt = await confirm(...args);
              expect(receipt).toBe('confirmed');
              await changeLink();
              return receipt;
            });
        }
        expect((await move().expect(200)).body.status).toBe('target_changed');
        expect((await move().expect(200)).body.status).toBe('target_changed');
        expect((await status().expect(200)).body.status).toBe('target_changed');
      } finally {
        confirmations.mockRestore();
      }
      if (hasParked || phase === 'staged')
        expect(await readFile(transcript)).toEqual(original);
      else expect(existsSync(transcript)).toBe(false);
      expect(existsSync(parked)).toBe(false);
      expect(traffic.uploads).toBe(1);
    },
  );

  it('returns 404 for a new move to an unknown link', async () => {
    const { move, checkSource, traffic } = await setupMove(false);
    expect((await move({ linkName: 'missing' }).expect(404)).body.code).toBe(
      'unknown_target',
    );
    await checkSource();
    expect(traffic).toEqual({ uploads: 0, checks: 0 });
  });

  it('stops before uploading when a move link is removed during preflight', async () => {
    const { move, checkSource, traffic } = await setupMove(
      false,
      'remove-link',
    );
    expect((await move().expect(409)).body.code).toBe('target_changed');
    await checkSource();
    expect(traffic).toEqual({ uploads: 0, checks: 1 });
  });

  it.each(['title', 'bookmark'] as const)(
    'restores a committed transcript while preserving a changed %s',
    async (kind) => {
      const { move, transcript, original, parked, traffic } =
        await savedMove('committed');
      const sidecar =
        kind === 'title'
          ? sessionTitleSidecarPath(path.dirname(transcript), sessionId)
          : sessionBookmarksSidecarPathForTranscript(transcript);
      if (kind === 'title')
        writeSessionTitleSidecar(sidecar, 'New name', 'manual');
      else addSessionBookmark(sidecar, sessionId + '########1');
      const changed = await readFile(sidecar);

      for (let retry = 0; retry < 2; retry++) {
        expect((await move().expect(200)).body.status).toBe('source_changed');
        expect(await readFile(transcript)).toEqual(original);
        expect(await readFile(sidecar)).toEqual(changed);
        expect(existsSync(parked)).toBe(false);
      }
      expect(traffic.uploads).toBe(1);
    },
  );

  it('restores a committed transcript previously marked source_changed', async () => {
    const { move, status, transcript, original, journal, parked, traffic } =
      await savedMove('committed');
    const saved: TransferRecord = JSON.parse(await readFile(journal, 'utf8'));
    await writeFile(
      journal,
      JSON.stringify({ ...saved, status: 'source_changed' }),
    );

    expect((await status().expect(200)).body.status).toBe('source_changed');
    expect(existsSync(transcript)).toBe(false);
    expect(await readFile(parked)).toEqual(original);

    expect((await move().expect(200)).body.status).toBe('source_changed');
    expect(await readFile(transcript)).toEqual(original);
    expect(existsSync(parked)).toBe(false);
    expect(traffic.uploads).toBe(1);
  });

  it('retries recovery after a same-ID replacement is removed', async () => {
    const {
      app,
      base,
      strict,
      deps,
      input,
      source,
      move,
      transcript,
      original,
      parked,
      traffic,
    } = await savedMove('committed');
    registerPortableSessionRoutes(app, deps, strict);
    const replacement = 'Newly imported session';
    const response = await request(app)
      .post(base + '/session-imports')
      .set('Idempotency-Key', randomUUID())
      .field(
        'options',
        JSON.stringify({
          workspaceGeneration: input.sourceGeneration,
          idPolicy: 'preserve',
          includeArtifacts: false,
        }),
      )
      .attach(
        'file',
        Buffer.from(history(sessionId, source.workspaceCwd, replacement)),
        sessionId + '.jsonl',
      )
      .expect(200);
    expect(response.body).toMatchObject({ status: 'succeeded', sessionId });
    const imported = await readFile(transcript, 'utf8');
    expect(imported).toContain(replacement);
    expect((await move().expect(200)).body.status).toBe('source_changed');
    expect(await readFile(transcript, 'utf8')).toBe(imported);
    expect(await readFile(parked)).toEqual(original);

    const service = createWorkspaceRuntimeSessionService(source);
    expect(await service.removeSession(sessionId)).toBe(true);
    expect((await move().expect(200)).body.status).toBe('source_changed');
    expect(await readFile(transcript)).toEqual(original);
    expect(existsSync(parked)).toBe(false);
    expect((await move().expect(200)).body.status).toBe('source_changed');
    expect(traffic.uploads).toBe(1);
  });

  it('restores a parked transcript when restart recovery appears during confirmation', async () => {
    const { move, source, transcript, traffic } = await setupMove(false);
    const service = createWorkspaceRuntimeSessionService(source);
    const ledger = service.getPromptLedgerPath(sessionId);
    const original = await readFile(transcript);
    const pending = {
      v: 1,
      promptId: 'late-admitted-prompt',
      state: 'in_flight',
      tailUuid: 'assistant',
      at: Date.now(),
    } as const;
    const confirm = transferClient.confirm;
    const lateAdmission = vi
      .spyOn(transferClient, 'confirm')
      .mockImplementation(async (...args) => {
        const receipt = await confirm(...args);
        if (receipt === 'confirmed' && !existsSync(transcript))
          appendPromptLedgerRecord(ledger, pending);
        return receipt;
      });
    try {
      expect((await move().expect(409)).body.code).toBe(
        'session_recovery_pending',
      );
    } finally {
      lateAdmission.mockRestore();
    }
    expect(traffic.uploads).toBe(1);
    expect(await readFile(transcript)).toEqual(original);
    expect(await readFile(ledger, 'utf8')).toBe(JSON.stringify(pending) + '\n');
  });

  it.each(['before upload', 'after confirmation'] as const)(
    'keeps PR bindings added %s until they are removed',
    async (when) => {
      const confirmed = when === 'after confirmation';
      const { move, status, source, transcript, targetHistory, traffic } =
        await setupMove(false, confirmed ? 'after-commit' : undefined);
      if (confirmed) {
        expect((await move().expect(200)).body.status).toBe(
          'awaiting_confirmation',
        );
        expect((await status().expect(200)).body.status).toBe(
          'cleanup_pending',
        );
      }
      const binding = {
        number: 42,
        url: 'https://github.com/example/project/pull/42',
        role: 'review',
      } as const;
      const service = createWorkspaceRuntimeSessionService(source);
      const prFile = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      expect(await upsertSessionPr(prFile, binding)).toMatchObject([binding]);
      const original = await readFile(transcript);
      const originalBinding = await readFile(prFile);

      expect((await move().expect(409)).body.code).toBe(
        'session_pr_bindings_unsupported',
      );
      expect(traffic.uploads).toBe(confirmed ? 1 : 0);
      expect(await readFile(transcript)).toEqual(original);
      expect(await readFile(prFile)).toEqual(originalBinding);
      if (!confirmed)
        await expect(readFile(targetHistory)).rejects.toMatchObject({
          code: 'ENOENT',
        });

      expect((await removeSessionPr(prFile, binding)).removed).toBe(true);
      expect((await move().expect(200)).body.status).toBe('completed');
      expect(traffic.uploads).toBe(1);
    },
  );

  async function pausedSession(disconnect?: 'after-commit') {
    const fixture = await setupMove(false, disconnect);
    const { source, transcript } = fixture;
    const service = createWorkspaceRuntimeSessionService(source);
    const original = await readFile(transcript, 'utf8');
    const paused: GoalStateRecordPayloadV2 = {
      v: 2,
      cause: 'pause',
      snapshot: {
        v: 2,
        activity: 'idle',
        goal: {
          goalId: 'goal-1',
          revision: 2,
          objective: 'Finish the report',
          status: 'paused',
          evidenceCursor: { recordId: 'assistant' },
          turnCount: 1,
          activeTimeMs: 1_000,
          tokensUsed: 100,
          createdAt: 100,
          updatedAt: 200,
        },
      },
    };
    const record = {
      type: 'system',
      subtype: 'goal_state',
      sessionId,
      cwd: source.workspaceCwd,
      timestamp: '2026-12-21T01:00:01.000Z',
      uuid: 'paused-goal',
      parentUuid: 'assistant',
      systemPayload: paused,
    };
    const withPausedGoal = original + JSON.stringify(record) + '\n';
    await writeFile(transcript, withPausedGoal);
    expect(await service.readPersistedSessionGoal(sessionId)).toMatchObject({
      goal: { status: 'paused' },
    });

    return { ...fixture, service, record, withPausedGoal };
  }

  it('restores a parked session with a paused Goal on retry without uploading again', async () => {
    const { move, status, traffic, transcript, recoveryFile, withPausedGoal } =
      await pausedSession('after-commit');
    // Reproduce a move accepted by an older sender that did not check the Goal.
    const oldSender = vi
      .spyOn(SessionService.prototype, 'readPersistedSessionGoal')
      .mockResolvedValueOnce({ v: 2, goal: null, activity: 'idle' });
    try {
      expect((await move().expect(200)).body.status).toBe(
        'awaiting_confirmation',
      );
    } finally {
      oldSender.mockRestore();
    }
    expect((await status().expect(200)).body.status).toBe('cleanup_pending');
    const base = path.basename(recoveryFile, '.recovery.zip');
    const journal = path.join(path.dirname(recoveryFile), base + '.json');
    const saved: TransferRecord = JSON.parse(await readFile(journal, 'utf8'));
    const info = await lstat(transcript, { bigint: true });
    saved.move!.phase = 'staged';
    saved.move!.recoveryIdentity = [info.dev, info.ino, info.birthtimeNs].join(
      ':',
    );
    await writeFile(journal, JSON.stringify(saved));
    const parked = path.join(
      path.dirname(transcript),
      '.transfer-' + base + '.jsonl',
    );
    await rename(transcript, parked);
    expect((await move().expect(409)).body.code).toBe(
      'session_goal_unsupported',
    );
    expect(await readFile(transcript, 'utf8')).toBe(withPausedGoal);
    expect(existsSync(parked)).toBe(false);
    expect(traffic.uploads).toBe(1);
  });

  it('preserves a paused Goal and lets the session move after it is cleared', async () => {
    const {
      move,
      transcript,
      traffic,
      targetHistory,
      service,
      withPausedGoal,
      record,
    } = await pausedSession();
    expect((await move().expect(409)).body.code).toBe(
      'session_goal_unsupported',
    );
    expect(traffic.uploads).toBe(0);
    expect(await readFile(transcript, 'utf8')).toBe(withPausedGoal);
    await expect(readFile(targetHistory)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const cleared: GoalStateRecordPayloadV2 = {
      v: 2,
      cause: 'clear',
      snapshot: {
        v: 2,
        goal: null,
        activity: 'idle',
        clearedGoal: { goalId: 'goal-1', revision: 3, updatedAt: 300 },
      },
    };
    await writeFile(
      transcript,
      withPausedGoal +
        JSON.stringify({
          ...record,
          timestamp: '2026-12-21T01:00:02.000Z',
          uuid: 'cleared-goal',
          parentUuid: 'paused-goal',
          systemPayload: cleared,
        }) +
        '\n',
    );
    expect(await service.readPersistedSessionGoal(sessionId)).toMatchObject({
      goal: null,
    });
    expect((await move().expect(200)).body.status).toBe('completed');
  });

  it('restores the source when the target is deleted after the last confirmation before cleanup', async () => {
    const { move, targetHistory, checkSource } = await setupMove(false);
    const confirm = transferClient.confirm;
    const receipt = vi.spyOn(transferClient, 'confirm');
    receipt
      .mockImplementationOnce(confirm)
      .mockImplementationOnce(async (...args) => {
        const status = await confirm(...args);
        await rm(targetHistory);
        return status;
      });
    try {
      expect((await move().expect(200)).body.status).toBe('target_changed');
      expect(receipt).toHaveBeenCalledTimes(3);
      await checkSource();
    } finally {
      receipt.mockRestore();
    }
  });

  it('retries an unreceived upload after the unchanged receiver restarts', async () => {
    const { input, target, move, status, checkSource, traffic } =
      await setupMove(false, 'before-upload');
    expect((await move().expect(200)).body.status).toBe(
      'awaiting_confirmation',
    );
    target.generationGuard = createWorkspaceGenerationGuard();
    const { workspaces } = await transferClient.discoverTransferTarget(
      input.linkName,
    );
    const targetWorkspaceGeneration = workspaces[0]!.workspaceGeneration;
    expect(targetWorkspaceGeneration).not.toBe(input.workspaceGeneration);
    expect((await status().expect(200)).body.status).toBe(
      'awaiting_confirmation',
    );
    await checkSource();
    expect(
      (await move({ targetWorkspaceGeneration }).expect(200)).body.status,
    ).toBe('completed');
    expect(traffic.uploads).toBe(2);
  });

  it('rejects the original operation after the receiver replaces its workspace directory', async () => {
    const { input, target, move, checkSource, traffic } = await setupMove(
      false,
      'before-upload',
    );
    await move().expect(200);
    await rename(target.workspaceCwd, target.workspaceCwd + '-original');
    await mkdir(target.workspaceCwd);
    const { workspaces } = await transferClient.discoverTransferTarget(
      input.linkName,
    );
    const targetWorkspaceGeneration = workspaces[0]!.workspaceGeneration;
    expect(
      (await move({ targetWorkspaceGeneration }).expect(409)).body.code,
    ).toBe('target_changed');
    expect(traffic.uploads).toBe(1);
    await checkSource();
  });

  it('refuses to publish if the receiver replaces its session storage after preflight', async () => {
    const { move, targetHistory, checkSource } = await setupMove(
      false,
      'replace-storage',
    );
    expect((await move().expect(409)).body.code).toBe('target_changed');
    await expect(readFile(targetHistory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await checkSource();
  });

  it('retains an importable recovery bundle after source cleanup', async () => {
    const { recoveryFile, transcript, move } = await setupMove(true);
    expect((await move().expect(200)).body.status).toBe('completed');
    await expect(readFile(transcript)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const bundle = await readBundle(recoveryFile, sessionId + '.zip');
    expect(bundle.sourceSessionId).toBe(sessionId);
    expect(bundle.history).toContain('answer');
    expect(bundle.manifest?.artifacts).toMatchObject([{ status: 'included' }]);
  });

  it('keeps the source if its recovery bundle disappears before a retry', async () => {
    const { move, recoveryFile, checkSource } = await setupMove(
      false,
      'after-commit',
    );
    await move().expect(200);
    await rm(recoveryFile);
    expect((await move().expect(200)).body.status).toBe('source_changed');
    await checkSource();
  });

  it.each(['sender', 'receiver'] as const)(
    'keeps a bookmark added at the %s after the receipt was lost',
    async (side) => {
      const { move, transcript, targetHistory, checkSource, traffic } =
        await setupMove(false, 'after-commit');
      await move().expect(200);
      const bookmarkFile = sessionBookmarksSidecarPathForTranscript(
        side === 'sender' ? transcript : targetHistory,
      );
      const turnId = sessionId + '########1';
      addSessionBookmark(bookmarkFile, turnId);
      expect((await move().expect(200)).body.status).toBe(
        side === 'sender' ? 'source_changed' : 'target_changed',
      );
      expect(readSessionBookmarksSidecar(bookmarkFile)).toMatchObject([
        { turnId },
      ]);
      expect(traffic.uploads).toBe(1);
      await checkSource();
    },
  );

  it('rechecks the receiver after waiting for source maintenance', async () => {
    const { move, source, traffic, targetHistory, checkSource } =
      await setupMove(false);
    vi.spyOn(source.bridge, 'hasSessionAttachments')
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => {
        await writeFile(targetHistory, 'edited during source checks');
        return false;
      });
    expect((await move().expect(200)).body.status).toBe('target_changed');
    expect(traffic.uploads).toBe(1);
    await checkSource();
  });

  it('reports an unreachable destination separately from invalid input', async () => {
    const { app, base, move, traffic, checkSource } = await setupMove(false);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    for (const response of [
      await request(app).get(base + '/session-transfer-targets/peer'),
      await move(),
    ]) {
      expect(response.status).toBe(502);
      expect(response.body).toMatchObject({
        code: 'target_unavailable',
        retryable: true,
      });
    }
    expect(traffic.uploads).toBe(0);
    await checkSource();
  });

  it('never reports a refused file as restored', async () => {
    const { move, status, destination, checkSource } = await setupMove(true);
    await writeFile(destination, 'existing');
    for (const response of [await move(), await status()]) {
      expect(response.body).toMatchObject({
        status: 'failed',
        artifacts: [{ status: 'failed', source: 'retained' }],
      });
    }
    expect(await readFile(destination, 'utf8')).toBe('existing');
    await checkSource();
    await rm(destination);
    expect((await move().expect(200)).body.status).toBe('completed');
    expect(await readFile(destination, 'utf8')).toBe(content);
  });

  it.each([false, true])(
    'resumes only pending snapshot cleanup without touching new sessions (reused=%s)',
    async (reused) => {
      const { move, status, source, transcript, traffic } =
        await setupMove(true);
      const snapshot = await snapshots.saveArtifactSnapshot(
        '<p>report</p>',
        'Web report',
        'https://example.org/',
        sessionId,
        source.sessionRuntimeBaseDir,
      );
      const lines = history(sessionId, source.workspaceCwd, 'answer', report)
        .trimEnd()
        .split('\n');
      const event = JSON.parse(lines.pop()!);
      event.systemPayload.artifacts = [
        {
          ...event.systemPayload.artifacts[0],
          ...snapshot,
          id: stableSessionArtifactId(
            sessionId,
            'managed:' + snapshot.managedId,
          ),
          toolName: 'artifact',
          workspacePath: undefined,
        },
      ];
      const original = [...lines, JSON.stringify(event), ''].join('\n');
      await writeFile(transcript, original);
      const failure = vi
        .spyOn(snapshots, 'releaseArtifactSnapshot')
        .mockRejectedValueOnce(new Error('busy'));
      try {
        const result = await move().expect(200);
        expect(result.body).toMatchObject({
          status: 'cleanup_pending',
          artifacts: [{ source: 'pending' }],
        });
        expect(failure).toHaveBeenCalledOnce();
      } finally {
        failure.mockRestore();
      }
      await expect(readFile(transcript)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect((await status().expect(200)).body.status).toBe('cleanup_pending');
      const file = new URL(snapshot.url!);
      expect(await readFile(file, 'utf8')).toBe('<p>report</p>');
      if (reused) await writeFile(transcript, original, { flag: 'wx' });
      const retry = await move().expect(200);
      expect(traffic.uploads).toBe(1);
      if (reused) {
        expect(retry.body.status).toBe('source_changed');
        expect(await readFile(transcript, 'utf8')).toBe(original);
        expect(await readFile(file, 'utf8')).toBe('<p>report</p>');
      } else {
        expect(retry.body).toMatchObject({
          status: 'completed',
          artifacts: [{ source: 'released' }],
        });
        await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    },
  );

  it('exposes permitted targets without link credentials and requires a current selection', async () => {
    const { app, base, strict, move, traffic, checkSource, input } =
      await setupMove(true);
    const links = base + '/session-transfer-targets';
    expect((await request(app).get(links).expect(200)).body).toEqual({
      links: ['peer'],
    });
    const target = (
      await request(app)
        .get(links + '/peer')
        .expect(200)
    ).body;
    expect(target).toMatchObject({
      receiverId: input.receiverId,
      workspaces: [{ workspaceId: input.workspaceId }],
    });
    expect(target).not.toHaveProperty('secret');
    await move({ workspaceGeneration: 'stale' }).expect(409);
    await move({ targetWorkspaceGeneration: 'stale' }).expect(409);
    await move({ includeArtifacts: undefined }).expect(422);
    expect(strict).toHaveBeenCalledTimes(5);
    expect(traffic.uploads).toBe(0);
    await checkSource();
  });

  it.each([false, true])(
    'only a repeated move may clean up after a lost reply (files=%s)',
    async (files) => {
      const {
        move,
        status,
        checkSource,
        traffic,
        input,
        sourceFile,
        transcript,
        destination,
        targetHistory,
      } = await setupMove(files, 'after-commit');
      expect((await move().expect(200)).body).toMatchObject({
        status: 'awaiting_confirmation',
        artifacts: [
          { status: files ? 'pending' : 'excluded', source: 'retained' },
        ],
      });
      expect((await status().expect(200)).body.status).toBe('cleanup_pending');
      await checkSource();
      await move({ includeArtifacts: !files }).expect(409);
      const { body } = await move().expect(200);
      expect(body).toMatchObject({
        status: 'completed',
        sessionId,
        workspaceId: input.workspaceId,
        artifacts: [
          { status: files ? 'restored' : 'excluded', source: 'retained' },
        ],
      });
      expect(body).not.toHaveProperty('move');
      expect(body).not.toHaveProperty('item');
      await expect(readFile(transcript)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await readFile(sourceFile, 'utf8')).toBe(content);
      expect(await readFile(targetHistory, 'utf8')).toContain('answer');
      if (files) expect(await readFile(destination, 'utf8')).toBe(content);
      else
        await expect(readFile(destination)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      await writeFile(transcript, 'new session', { flag: 'wx' });
      expect((await status().expect(200)).body).toEqual(body);
      expect((await move().expect(200)).body).toEqual(body);
      expect(await readFile(transcript, 'utf8')).toBe('new session');
      expect(traffic.uploads).toBe(1);
    },
  );

  it.each(['same bytes', 'new reply', 'source file', 'destination file'])(
    'keeps the source after a change to %s',
    async (change) => {
      const { move, status, traffic, transcript, sourceFile, destination } =
        await setupMove(true, 'after-commit');
      await move().expect(200);
      let expected = await readFile(transcript, 'utf8');
      if (change === 'same bytes') {
        await rename(transcript, transcript + '.old');
        await writeFile(transcript, expected);
      } else if (change === 'new reply') {
        expected = expected.replace('answer', 'another answer');
        await writeFile(transcript, expected);
      } else
        await writeFile(
          change === 'destination file' ? destination : sourceFile,
          'edited',
        );
      const state =
        change === 'destination file' ? 'target_changed' : 'source_changed';
      expect((await move().expect(200)).body.status).toBe(state);
      expect((await status().expect(200)).body.status).toBe(state);
      expect(await readFile(transcript, 'utf8')).toBe(expected);
      expect(traffic.uploads).toBe(1);
    },
  );

  it('reports a busy move as retryable and resumes with the same key', async () => {
    const { move, input, source, traffic, checkSource } = await setupMove(
      false,
      'after-commit',
    );
    expect((await move().expect(200)).body.status).toBe(
      'awaiting_confirmation',
    );
    const journal = path.join(
      operationsDir(source),
      sha('send\0' + input.operationId) + '.json',
    );
    await withOperation(journal, async () => {
      expect((await move().expect(409)).body).toMatchObject({
        code: 'operation_in_progress',
        retryable: true,
      });
      await checkSource();
    });
    expect((await move().expect(200)).body.status).toBe('completed');
    expect(traffic.uploads).toBe(1);
  });

  it('leaves the archived source intact after losing the receipt', async () => {
    const { move, source, traffic, transcript } = await setupMove(
      false,
      'after-commit',
    );
    const original = await readFile(transcript);
    expect((await move().expect(200)).body.status).toBe(
      'awaiting_confirmation',
    );
    const service = createWorkspaceRuntimeSessionService(source);
    expect((await service.archiveSessions([sessionId])).archived).toEqual([
      sessionId,
    ]);
    expect((await move().expect(200)).body.status).toBe('source_changed');
    expect(existsSync(transcript)).toBe(false);
    const archived = path.join(
      service.getChatsDirForArchiveState('archived'),
      sessionId + '.jsonl',
    );
    expect(await readFile(archived)).toEqual(original);
    expect(traffic.uploads).toBe(1);
  });

  it('does not upgrade a send receipt to permission to remove the session', async () => {
    const { send, move, status, checkSource } = await setupMove(false);
    expect((await send()).status).toBe('confirmed');
    await status().expect(404);
    await move().expect(409);
    await checkSource();
  });

  it('waits for an external writer after delivery, then finishes without resending', async () => {
    const { move, status, traffic, checkSource, source } = await setupMove(
      false,
      'after-commit',
    );
    await move().expect(200);
    const lease = await createWorkspaceRuntimeSessionService(
      source,
    ).acquireSessionWriterLease(sessionId, {
      processKind: 'acp',
      reclaimPolicy: 'never',
    });
    try {
      expect((await move().expect(200)).body.status).toBe('cleanup_pending');
      await lease.assertOwnedAndUnchanged();
      await checkSource();
    } finally {
      await lease.release();
    }
    expect((await status().expect(200)).body.status).toBe('cleanup_pending');
    expect((await move().expect(200)).body.status).toBe('completed');
    expect(traffic.uploads).toBe(1);
  });

  it('refuses a legacy conversation whose last user message is still awaiting a reply', async () => {
    const { move, traffic, transcript } = await setupMove(false);
    const pending = (await readFile(transcript, 'utf8')).split('\n')[0] + '\n';
    await writeFile(transcript, pending);
    expect((await move().expect(409)).body.code).toBe('session_busy');
    expect(await readFile(transcript, 'utf8')).toBe(pending);
    expect(traffic).toEqual({ checks: 0, uploads: 0 });
  });
});
