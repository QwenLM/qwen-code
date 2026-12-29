/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { appendPromptLedgerRecord } from '@qwen-code/acp-bridge/promptLedger';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  createAcpSessionBridge,
  TotalSessionLimitExceededError,
} from '../acp-session-bridge.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  clearLiveFingerprintCache,
  computeLiveFingerprint,
  hashLiveSessions,
} from '../server/session-list-live-fingerprint.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceGenerationGuard,
  createWorkspaceSessionOwnerIndex,
} from '../workspace-registry.js';
import { createInboxCaseStore } from './case-store.js';
import { gh, mkRt } from './inbox-fixtures.test-helper.js';
import { RestrictedNotDeliveredError } from './restricted-delivery.js';
import { openRestrictedThread } from './restricted-thread.js';

const bundle = resolve(import.meta.dirname, '../../../../dist/cli.js');
const skipWorkerTests =
  process.platform !== 'linux' ||
  (!existsSync(bundle) && process.env['CI'] !== 'true');

async function fixture(
  bridgeOverrides: Partial<Parameters<typeof createAcpSessionBridge>[0]> = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'v2c-unit-')));
  const cwd = join(root, 'project');
  const stateDir = join(root, 'state');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(stateDir, { mode: 0o700 });
  const env = { HOME: root, QWEN_HOME: root, PATH: '/usr/bin:/bin' };
  execFileSync('git', ['init'], { cwd, env, stdio: 'pipe' });
  execFileSync(
    'git',
    ['remote', 'add', 'origin', 'https://github.com/org/repo.git'],
    { cwd, env, stdio: 'pipe' },
  );
  let failModel = false;
  let modelCalls = 0;
  const server = createServer((_req, res) => {
    modelCalls += 1;
    if (failModel) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          id: 't',
          model: 'local',
          object: 'chat.completion',
          created: 1,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'c1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({
        id: 'l',
        model: 'local',
        object: 'chat.completion',
        created: 1,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
      }),
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const workspaceId = 'ws-a';
  const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
  const bridge = createAcpSessionBridge({
    ...bridgeOverrides,
    boundWorkspace: cwd,
    sessionScope: 'thread',
    sessionLifecycle: (e) => sessionOwnerIndex.handleBridgeSessionLifecycle(e),
  });
  const runtime = {
    ...mkRt({ workspaceCwd: cwd, sessionRuntimeBaseDir: root }),
    primary: true,
    bridge,
    generationGuard: createWorkspaceGenerationGuard(),
    env: {
      mode: 'parent-process' as const,
      overlayKeys: [],
      effectiveEnv: env,
    },
  };
  const registry = createSingleWorkspaceRegistry(runtime, {
    sessionOwnerIndex,
    scanUnindexedOwners: false,
  });
  const ids = createRequestedSessionIdAdmission({
    archiveCoordinator: new SessionArchiveCoordinator(),
    getBridges: () => [bridge],
    getPersistenceTargets: () => [{ workspaceCwd: cwd, runtimeBaseDir: root }],
  });
  const store = createInboxCaseStore({
    file: join(stateDir, 'cases.json'),
    visible: (id) => id === workspaceId,
    settingsRevision: () => 1,
    canRedirect: () => false,
  });
  const c = store.ingest({
    workspaceId,
    source: { repository: 'github.com/org/repo', pr: 7 },
    event: { id: 'ci', version: '1' },
    title: 'PR',
    summary: 'pending',
  }).case;
  const proposed = store.propose(
    c.id,
    store.analyze(c.id, c.revision).revision,
    {
      action: 'create_session',
      settingsRevision: 1,
      reason: 'r',
      expectedOutcome: 'o',
    },
    ['p'],
    'automatic',
  );
  const request = {
    workspaceId,
    workspaceIds: [workspaceId],
    caseId: c.id,
    decisionId: proposed.decision!.id,
    pr: { url: gh(7), number: 7 },
    session: {
      strategy: 'new_per_case' as const,
      allowCreate: true,
      useWorktree: false,
      archive: 'never' as const,
      archiveDelayMinutes: 0,
    },
  };
  const options = {
    registry,
    ids,
    stateDir,
    bundle,
    inheritedModel: () => ({
      model: 'local',
      baseUrl,
      apiKey: 'secret',
      contextWindowSize: 200000,
    }),
    assertCurrent: vi.fn(),
  };
  const close = async () => {
    await bridge.shutdown();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  };
  return {
    root,
    cwd,
    stateDir,
    runtime,
    registry,
    bridge,
    store,
    request,
    options,
    service: new SessionService(cwd, { runtimeBaseDir: root }),
    setToolCall: (v: boolean) => {
      failModel = v;
    },
    modelCalls: () => modelCalls,
    close,
  };
}

describe('openRestrictedThread fail-closed boundaries', () => {
  it.skipIf(!existsSync(bundle))(
    'treats bridge capacity rejection before spawn as not delivered and removes its claim',
    async () => {
      const f = await fixture({
        freshSessionAdmission: () => {
          throw new TotalSessionLimitExceededError(1);
        },
      });
      try {
        const create = { create: 'a'.repeat(40) };
        await expect(
          openRestrictedThread(f.options, f.request, f.store, create),
        ).rejects.toBeInstanceOf(RestrictedNotDeliveredError);
        expect(f.store.get(f.request.caseId).case.state).toBe('awaiting_user');
        expect(f.store.journal(f.request.caseId).intents).toEqual([]);
        expect(f.store.journal(f.request.caseId).feedback.at(-1)).toMatchObject(
          {
            outcome: 'not_delivered',
          },
        );
        const claims = join(f.stateDir, 'restricted-admission');
        expect(existsSync(claims) ? readdirSync(claims) : []).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.skipIf(!existsSync(bundle))(
    'treats asynchronous fork spawn failure before spawn as not delivered and cleans claim and intent',
    async () => {
      const f = await fixture();
      const execPath = Object.getOwnPropertyDescriptor(process, 'execPath');
      if (!execPath) throw new Error('Missing process.execPath');
      try {
        Object.defineProperty(process, 'execPath', {
          ...execPath,
          value: join(f.root, 'missing-node'),
        });
        try {
          await expect(
            openRestrictedThread(f.options, f.request, f.store, {
              create: 'a'.repeat(40),
            }),
          ).rejects.toBeInstanceOf(RestrictedNotDeliveredError);
        } finally {
          Object.defineProperty(process, 'execPath', execPath);
        }
        expect(f.store.get(f.request.caseId).case.state).toBe('awaiting_user');
        expect(f.store.journal(f.request.caseId).intents).toEqual([]);
        expect(f.store.journal(f.request.caseId).feedback.at(-1)).toMatchObject(
          {
            outcome: 'not_delivered',
          },
        );
        const claims = join(f.stateDir, 'restricted-admission');
        expect(existsSync(claims) ? readdirSync(claims) : []).toEqual([]);
        expect(
          readdirSync(f.stateDir).filter((name) => name.startsWith('worker-')),
        ).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.skipIf(!existsSync(bundle))(
    'releases an undelivered creation intent after workspace visibility is revoked',
    async () => {
      let visible = true;
      let hide = () => {};
      const f = await fixture({
        freshSessionAdmission: () => {
          hide();
          throw new TotalSessionLimitExceededError(1);
        },
      });
      try {
        const store = createInboxCaseStore({
          file: join(f.stateDir, 'cases.json'),
          visible: () => visible,
          settingsRevision: () => 1,
          canRedirect: () => false,
        });
        hide = () => {
          visible = false;
        };
        await expect(
          openRestrictedThread(f.options, f.request, store, {
            create: 'a'.repeat(40),
          }),
        ).rejects.toBeInstanceOf(RestrictedNotDeliveredError);
        expect(() => store.get(f.request.caseId)).toThrow();
        visible = true;
        expect(store.get(f.request.caseId).case.state).toBe('awaiting_user');
        expect(store.journal(f.request.caseId).intents).toEqual([]);
        expect(store.journal(f.request.caseId).feedback.at(-1)).toMatchObject({
          outcome: 'not_delivered',
        });
        const claims = join(f.stateDir, 'restricted-admission');
        expect(existsSync(claims) ? readdirSync(claims) : []).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it('refuses unsupported isolation, model overrides, ssh, untrusted, internal and project-local state paths before spawning', async () => {
    const f = await fixture();
    try {
      const create = { create: 'a'.repeat(40) };
      for (const bad of [
        { ...f.request, session: { ...f.request.session, useWorktree: true } },
        { ...f.request, executionModelServiceId: 'custom' },
      ]) {
        await expect(
          openRestrictedThread(f.options, bad, f.store, create),
        ).rejects.toThrow();
      }
      const inProject = join(f.cwd, 'state');
      mkdirSync(inProject, { mode: 0o700 });
      await expect(
        openRestrictedThread(
          { ...f.options, stateDir: inProject },
          f.request,
          f.store,
          create,
        ),
      ).rejects.toThrow();
      f.runtime.trusted = false;
      await expect(
        openRestrictedThread(f.options, f.request, f.store, create),
      ).rejects.toThrow();
      f.runtime.trusted = true;
      f.runtime.routeFileSystemFactory = { sshWorkspace: {} } as never;
      await expect(
        openRestrictedThread(f.options, f.request, f.store, create),
      ).rejects.toThrow();
      expect(f.store.get(f.request.caseId).case.state).toBe('ready');
    } finally {
      await f.close();
    }
  });

  it.skipIf(skipWorkerTests)(
    'denies model tool calls with an error terminal',
    async () => {
      const f = await fixture();
      try {
        const first = await openRestrictedThread(
          f.options,
          f.request,
          f.store,
          { create: 'a'.repeat(40) },
        );
        f.setToolCall(true);
        const turned = await first.run(
          {
            key: randomUUID(),
            decisionId: randomUUID(),
            action: 'dispatch_playbook',
          },
          'try tool',
          () => {},
        );
        expect(turned.terminal).toBe('error');
        await first.close();
        expect(f.registry.resolveLiveSessionOwner(first.sessionId).kind).toBe(
          'not_found',
        );
      } finally {
        await f.close();
      }
    },
    60000,
  );

  it.skipIf(skipWorkerTests)(
    'rejects tampered history and a dangling ledger against a clean restorable baseline',
    async () => {
      const f = await fixture();
      try {
        const first = await openRestrictedThread(
          f.options,
          f.request,
          f.store,
          { create: 'a'.repeat(40) },
        );
        const { sessionId } = first;
        const key = f.store.journal(f.request.caseId).intents[0]!.key;
        const turned = await first.run(
          {
            key: randomUUID(),
            decisionId: randomUUID(),
            action: 'dispatch_playbook',
          },
          'first',
          () => {},
        );
        expect(turned.terminal).toBe('completed');
        await first.close();
        const bound = {
          ...f.request,
          binding: { sessionId, createdByAgent: true },
        };
        const transcript = f.service.getSessionTranscriptPath(sessionId);
        const original = readFileSync(transcript, 'utf8');
        const ledgerPath = f.service.getPromptLedgerPath(sessionId);
        const originalLedger = readFileSync(ledgerPath, 'utf8');
        const clean = await openRestrictedThread(f.options, bound, f.store, {
          restore: key,
        });
        await clean.close();
        appendPromptLedgerRecord(ledgerPath, {
          v: 1,
          promptId: randomUUID(),
          terminal: 'interrupted',
          code: 'daemon_lost',
          at: Date.now(),
        });
        const afterInterrupted = await openRestrictedThread(
          f.options,
          bound,
          f.store,
          { restore: key },
        );
        await afterInterrupted.close();
        writeFileSync(ledgerPath, originalLedger);
        appendPromptLedgerRecord(ledgerPath, {
          v: 1,
          promptId: randomUUID(),
          turnId: 'turn-unmarked-err',
          terminal: 'error',
          at: Date.now(),
        });
        await expect(
          openRestrictedThread(f.options, bound, f.store, { restore: key }),
        ).rejects.toThrow();
        writeFileSync(ledgerPath, originalLedger);
        const rows = original
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const chainTail = [...rows]
          .reverse()
          .find((row) =>
            ['user', 'assistant', 'turn_result'].includes(
              String(row['type'] === 'system' ? row['subtype'] : row['type']),
            ),
          )!['uuid'] as string;
        appendFileSync(
          transcript,
          `${JSON.stringify({ ...rows.at(-1), uuid: randomUUID(), parentUuid: chainTail, type: 'tool_result', subtype: undefined, message: { role: 'user', parts: [{ text: 'x' }] } })}\n`,
        );
        await expect(
          openRestrictedThread(f.options, bound, f.store, { restore: key }),
        ).rejects.toThrow();
        expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
          'not_found',
        );
        writeFileSync(transcript, original);
        appendPromptLedgerRecord(f.service.getPromptLedgerPath(sessionId), {
          v: 1,
          promptId: randomUUID(),
          state: 'in_flight',
          at: Date.now(),
        });
        await expect(
          openRestrictedThread(f.options, bound, f.store, { restore: key }),
        ).rejects.toThrow();
        expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
          'not_found',
        );
        expect(f.bridge.hasSessionOrPendingRegistration(sessionId)).toBe(false);
        writeFileSync(ledgerPath, originalLedger);
        appendFileSync(
          ledgerPath,
          `{"v":1,"promptId":"${randomUUID()}","state":"in_flight","at":${Date.now()}`,
        );
        await expect(
          openRestrictedThread(f.options, bound, f.store, { restore: key }),
        ).rejects.toThrow();
        expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
          'not_found',
        );
        expect(f.bridge.hasSessionOrPendingRegistration(sessionId)).toBe(false);
        writeFileSync(ledgerPath, originalLedger);
        appendFileSync(
          ledgerPath,
          `${originalLedger.trim().split('\n').at(-1)}\n`,
        );
        await expect(
          openRestrictedThread(f.options, bound, f.store, { restore: key }),
        ).rejects.toThrow();
        expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
          'not_found',
        );
        expect(f.bridge.hasSessionOrPendingRegistration(sessionId)).toBe(false);
      } finally {
        await f.close();
      }
    },
    60000,
  );

  it.skipIf(skipWorkerTests)(
    'rejects restore when the transcript no longer contains a completed ledger turn',
    async () => {
      const f = await fixture();
      try {
        const first = await openRestrictedThread(
          f.options,
          f.request,
          f.store,
          { create: 'a'.repeat(40) },
        );
        const { sessionId } = first;
        const key = f.store.journal(f.request.caseId).intents[0]!.key;
        const transcript = f.service.getSessionTranscriptPath(sessionId);
        const initial = readFileSync(transcript, 'utf8');
        const turned = await first.run(
          {
            key: randomUUID(),
            decisionId: randomUUID(),
            action: 'dispatch_playbook',
          },
          'first',
          () => {},
        );
        expect(turned.terminal).toBe('completed');
        await first.close();
        writeFileSync(transcript, initial);
        await expect(
          openRestrictedThread(
            f.options,
            {
              ...f.request,
              binding: { sessionId, createdByAgent: true },
            },
            f.store,
            { restore: key },
          ),
        ).rejects.toThrow();
        expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
          'not_found',
        );
        expect(f.bridge.hasSessionOrPendingRegistration(sessionId)).toBe(false);
      } finally {
        await f.close();
      }
    },
    60000,
  );

  it.skipIf(skipWorkerTests)(
    'rejects restore when transcript and ledger are rolled back together behind a durable turn receipt',
    async () => {
      const f = await fixture();
      try {
        const first = await openRestrictedThread(
          f.options,
          f.request,
          f.store,
          { create: 'a'.repeat(40) },
        );
        const { sessionId } = first;
        const key = f.store.journal(f.request.caseId).intents[0]!.key;
        const transcript = f.service.getSessionTranscriptPath(sessionId);
        const ledgerPath = f.service.getPromptLedgerPath(sessionId);
        const initial = readFileSync(transcript, 'utf8');
        const turned = await first.run(
          {
            key: randomUUID(),
            decisionId: randomUUID(),
            action: 'dispatch_playbook',
          },
          'first',
          () => {},
        );
        expect(turned.terminal).toBe('completed');
        await first.close();
        const receiptsDir = join(f.stateDir, 'restricted-turns');
        const receiptNames = readdirSync(receiptsDir);
        const receipts = receiptNames.map(
          (name) =>
            JSON.parse(readFileSync(join(receiptsDir, name), 'utf8')) as Record<
              string,
              unknown
            >,
        );
        expect(receipts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              sessionId,
              terminal: 'completed',
              turnId: expect.any(String),
            }),
          ]),
        );
        const receiptPath = join(receiptsDir, receiptNames[0]!);
        writeFileSync(transcript, initial);
        writeFileSync(ledgerPath, '');
        const restore = () =>
          openRestrictedThread(
            f.options,
            {
              ...f.request,
              binding: { sessionId, createdByAgent: true },
            },
            f.store,
            { restore: key },
          );
        const assertRejected = async () => {
          await expect(restore()).rejects.toThrow();
          expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
            'not_found',
          );
          expect(f.bridge.hasSessionOrPendingRegistration(sessionId)).toBe(
            false,
          );
        };
        await assertRejected();
        writeFileSync(receiptPath, '{');
        await assertRejected();
      } finally {
        await f.close();
      }
    },
    60000,
  );

  it.skipIf(skipWorkerTests)(
    'rejects restore when a durable receipt promptId disagrees with the ledger turnId',
    async () => {
      const f = await fixture();
      try {
        const first = await openRestrictedThread(
          f.options,
          f.request,
          f.store,
          { create: 'a'.repeat(40) },
        );
        const { sessionId } = first;
        const key = f.store.journal(f.request.caseId).intents[0]!.key;
        const turned = await first.run(
          {
            key: randomUUID(),
            decisionId: randomUUID(),
            action: 'dispatch_playbook',
          },
          'first',
          () => {},
        );
        expect(turned.terminal).toBe('completed');
        await first.close();
        const receiptsDir = join(f.stateDir, 'restricted-turns');
        const receiptPath = join(receiptsDir, readdirSync(receiptsDir)[0]!);
        const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<
          string,
          unknown
        >;
        writeFileSync(
          receiptPath,
          JSON.stringify({ ...receipt, promptId: randomUUID() }),
        );
        await expect(
          openRestrictedThread(
            f.options,
            {
              ...f.request,
              binding: { sessionId, createdByAgent: true },
            },
            f.store,
            { restore: key },
          ),
        ).rejects.toThrow();
        expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
          'not_found',
        );
        expect(f.bridge.hasSessionOrPendingRegistration(sessionId)).toBe(false);
      } finally {
        await f.close();
      }
    },
    60000,
  );

  for (const archiveState of ['active', 'archived'] as const) {
    it.skipIf(skipWorkerTests)(
      `rejects restore before reserving a private session when a persisted ${archiveState} worktree sidecar exists`,
      async () => {
        const f = await fixture();
        try {
          const first = await openRestrictedThread(
            f.options,
            f.request,
            f.store,
            { create: 'a'.repeat(40) },
          );
          const { sessionId } = first;
          const key = f.store.journal(f.request.caseId).intents[0]!.key;
          await first.close();
          const reserve = vi.spyOn(f.bridge, 'reservePrivateSession');
          await writeWorktreeSession(
            f.service.getWorktreeSessionPathForArchiveState(
              sessionId,
              archiveState,
            ),
            {
              slug: 'restricted-wt',
              worktreePath: join(f.root, 'restricted-wt'),
              worktreeBranch: 'restricted-wt',
              workspaceCwd: f.cwd,
              originalCwd: f.cwd,
              originalBranch: 'main',
              originalHeadCommit: '',
            },
          );
          await expect(
            openRestrictedThread(
              f.options,
              {
                ...f.request,
                binding: { sessionId, createdByAgent: true },
              },
              f.store,
              { restore: key },
            ),
          ).rejects.toThrow();
          expect(reserve).not.toHaveBeenCalled();
          expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
            'not_found',
          );
          expect(f.bridge.hasSessionOrPendingRegistration(sessionId)).toBe(
            false,
          );
        } finally {
          vi.restoreAllMocks();
          await f.close();
        }
      },
      60000,
    );
  }

  it.skipIf(skipWorkerTests)(
    'rejects restore when a case-journal turn receipt is missing from the ledger even without durable turn receipts',
    async () => {
      const f = await fixture();
      try {
        const first = await openRestrictedThread(
          f.options,
          f.request,
          f.store,
          { create: 'a'.repeat(40) },
        );
        const { sessionId } = first;
        const key = f.store.journal(f.request.caseId).intents[0]!.key;
        const transcript = f.service.getSessionTranscriptPath(sessionId);
        const ledgerPath = f.service.getPromptLedgerPath(sessionId);
        const initial = readFileSync(transcript, 'utf8');
        const turned = await first.run(
          {
            key: randomUUID(),
            decisionId: randomUUID(),
            action: 'dispatch_playbook',
          },
          'first',
          () => {},
        );
        expect(turned.terminal).toBe('completed');
        await first.close();
        writeFileSync(transcript, initial);
        writeFileSync(ledgerPath, '');
        rmSync(join(f.stateDir, 'restricted-turns'), {
          recursive: true,
          force: true,
        });
        const lostTurnId = randomUUID();
        const store = Object.create(f.store) as typeof f.store;
        store.journal = (caseId: string) => {
          const journal = f.store.journal(caseId);
          if (caseId !== f.request.caseId) return journal;
          return {
            ...journal,
            intents: [
              ...journal.intents,
              {
                ...journal.intents[0]!,
                key: randomUUID(),
                decisionId: randomUUID(),
                action: 'dispatch_playbook' as const,
                receipt: { id: randomUUID(), sessionId, turnId: lostTurnId },
              },
            ],
          };
        };
        await expect(
          openRestrictedThread(
            f.options,
            {
              ...f.request,
              binding: { sessionId, createdByAgent: true },
            },
            store,
            { restore: key },
          ),
        ).rejects.toThrow();
        expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
          'not_found',
        );
        expect(f.bridge.hasSessionOrPendingRegistration(sessionId)).toBe(false);
      } finally {
        await f.close();
      }
    },
    60000,
  );

  it.skipIf(skipWorkerTests)(
    'rejects restore when a case-journal turn receipt has lost or mismatched its durable receipt',
    async () => {
      const f = await fixture();
      try {
        const first = await openRestrictedThread(
          f.options,
          f.request,
          f.store,
          { create: 'a'.repeat(40) },
        );
        const { sessionId } = first;
        const key = f.store.journal(f.request.caseId).intents[0]!.key;
        const turnKey = randomUUID();
        const decisionId = randomUUID();
        const turned = await first.run(
          { key: turnKey, decisionId, action: 'dispatch_playbook' },
          'first',
          () => {},
        );
        expect(turned.terminal).toBe('completed');
        await first.close();
        expect(f.modelCalls()).toBe(1);
        const receiptsDir = join(f.stateDir, 'restricted-turns');
        const receiptPath = join(receiptsDir, readdirSync(receiptsDir)[0]!);
        const originalReceipt = readFileSync(receiptPath, 'utf8');
        const row = JSON.parse(originalReceipt) as Record<string, unknown>;
        expect(row['key']).toBe(turnKey);
        expect(row['sessionId']).toBe(sessionId);
        expect(typeof row['receiptId']).toBe('string');
        expect(typeof row['turnId']).toBe('string');
        const store = Object.create(f.store) as typeof f.store;
        store.journal = (caseId: string) => {
          const journal = f.store.journal(caseId);
          if (caseId !== f.request.caseId) return journal;
          return {
            ...journal,
            intents: [
              ...journal.intents,
              {
                key: turnKey,
                decisionId,
                action: 'dispatch_playbook' as const,
                target: sessionId,
                receipt: {
                  id: row['receiptId'] as string,
                  sessionId,
                  turnId: row['turnId'] as string,
                },
              },
            ],
          };
        };
        const bound = {
          ...f.request,
          binding: { sessionId, createdByAgent: true },
        };
        const restore = () =>
          openRestrictedThread(f.options, bound, store, { restore: key });
        const intact = await restore();
        await expect(
          intact.run(
            { key: turnKey, decisionId, action: 'dispatch_playbook' },
            'duplicate',
            () => {},
          ),
        ).rejects.toThrow();
        expect(f.modelCalls()).toBe(1);
        await intact.close();
        const reserve = vi.spyOn(f.bridge, 'reservePrivateSession');
        rmSync(receiptPath);
        await expect(restore()).rejects.toThrow();
        expect(f.modelCalls()).toBe(1);
        expect(reserve).not.toHaveBeenCalled();
        writeFileSync(
          receiptPath,
          JSON.stringify({ ...row, receiptId: randomUUID() }),
          { mode: 0o600 },
        );
        await expect(restore()).rejects.toThrow();
        expect(f.modelCalls()).toBe(1);
        expect(reserve).not.toHaveBeenCalled();
        writeFileSync(receiptPath, originalReceipt, { mode: 0o600 });
        const restored = await restore();
        const second = await restored.run(
          {
            key: randomUUID(),
            decisionId: randomUUID(),
            action: 'resume_session',
          },
          'second',
          () => {},
        );
        expect(second.terminal).toBe('completed');
        expect(f.modelCalls()).toBe(2);
        await restored.close();
        expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
          'not_found',
        );
      } finally {
        vi.restoreAllMocks();
        await f.close();
      }
    },
    60000,
  );

  it.skipIf(skipWorkerTests)(
    'cold restores a long prompt whose trailing source anchor ends the transcript, continues, and restores again',
    async () => {
      const f = await fixture();
      try {
        const first = await openRestrictedThread(
          f.options,
          f.request,
          f.store,
          { create: 'a'.repeat(40) },
        );
        const { sessionId } = first;
        const key = f.store.journal(f.request.caseId).intents[0]!.key;
        const turned = await first.run(
          {
            key: randomUUID(),
            decisionId: randomUUID(),
            action: 'dispatch_playbook',
          },
          'a'.repeat(33000),
          () => {},
        );
        expect(turned.terminal).toBe('completed');
        await first.close();
        const transcript = f.service.getSessionTranscriptPath(sessionId);
        const rows = readFileSync(transcript, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(rows.at(-1)?.['subtype']).toBe('session_source');
        const bound = {
          ...f.request,
          binding: { sessionId, createdByAgent: true },
        };
        const restored = await openRestrictedThread(f.options, bound, f.store, {
          restore: key,
        });
        const second = await restored.run(
          {
            key: randomUUID(),
            decisionId: randomUUID(),
            action: 'resume_session',
          },
          'second',
          () => {},
        );
        expect(second.terminal).toBe('completed');
        await restored.close();
        const again = await openRestrictedThread(f.options, bound, f.store, {
          restore: key,
        });
        await again.close();
        expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
          'not_found',
        );
      } finally {
        await f.close();
      }
    },
    60000,
  );

  it.skipIf(skipWorkerTests)(
    'keeps an idle thread idle while closing and advances the live summary version afterwards',
    async () => {
      const f = await fixture();
      try {
        const first = await openRestrictedThread(
          f.options,
          f.request,
          f.store,
          { create: 'a'.repeat(40) },
        );
        const { sessionId } = first;
        clearLiveFingerprintCache();
        const readCached = () =>
          computeLiveFingerprint(f.bridge, f.cwd, true, false, 'active');
        const directHash = () =>
          hashLiveSessions(
            f.bridge,
            f.bridge.listWorkspaceSessions(f.cwd),
            true,
            false,
            'active',
          );
        const idleFp = readCached();
        expect(idleFp).toBe(directHash());
        const before = f.bridge.getLiveSessionSummaryVersion!(f.cwd);
        const done = first.close();
        expect(f.bridge.activePromptCount).toBe(0);
        expect(f.bridge.getSessionSummary(sessionId)).toMatchObject({
          hasActivePrompt: false,
          activeWorkState: 'idle',
        });
        expect(f.bridge.getLiveSessionSummaryVersion!(f.cwd).revision).toBe(
          before.revision,
        );
        expect(readCached()).toBe(idleFp);
        expect(directHash()).toBe(idleFp);
        await done;
        const after = f.bridge.getLiveSessionSummaryVersion!(f.cwd);
        expect(after.revision).toBeGreaterThan(before.revision);
        expect(f.bridge.hasSessionOrPendingRegistration(sessionId)).toBe(false);
        const releasedFp = readCached();
        expect(releasedFp).toBe(directHash());
        expect(releasedFp).not.toBe(idleFp);
      } finally {
        clearLiveFingerprintCache();
        await f.close();
      }
    },
    60000,
  );
});
