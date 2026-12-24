/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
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
import { registerTransferRoutes } from './transfer-routes.js';
import { sha } from './bundle.js';
import { operationsDir } from './import-session.js';
import { readBundle } from './input.js';
import { moveRecoveryBundlePath } from './move-cleanup.js';
import { registerTransferReceiver } from './receive-transfer.js';
import { getTransferStatus, sendTransfer } from './send-transfer.js';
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
    | 'failed-receipt'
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

async function setupMove(
  includeArtifacts: boolean,
  disconnect?: 'after-commit' | 'before-upload' | 'replace-storage',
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
      .mockImplementation(async (item) => {
        const receipt = await confirm(item);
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

  it('preserves a paused Goal and lets the session move after it is cleared', async () => {
    const { move, source, transcript, targetHistory, traffic } =
      await setupMove(false);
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
    const { deps, move, targetHistory, checkSource } = await setupMove(false);
    const run = deps.archiveCoordinator.runExclusiveMany.bind(
      deps.archiveCoordinator,
    );
    const beforeRemoval = vi
      .spyOn(deps.archiveCoordinator, 'runExclusiveMany')
      .mockImplementationOnce(async (ids, cleanup) => {
        await rm(targetHistory);
        return run(ids, cleanup);
      });
    try {
      expect((await move().expect(200)).body.status).toBe('target_changed');
      expect(beforeRemoval).toHaveBeenCalledOnce();
      await checkSource();
    } finally {
      beforeRemoval.mockRestore();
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

  it('keeps a bookmark added at the source after the receipt was lost', async () => {
    const { move, transcript, checkSource } = await setupMove(
      false,
      'after-commit',
    );
    await move().expect(200);
    const bookmarkFile = sessionBookmarksSidecarPathForTranscript(transcript);
    const turnId = sessionId + '########1';
    addSessionBookmark(bookmarkFile, turnId);
    expect((await move().expect(200)).body.status).toBe('source_changed');
    expect(readSessionBookmarksSidecar(bookmarkFile)).toMatchObject([
      { turnId },
    ]);
    await checkSource();
  });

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
