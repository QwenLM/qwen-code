/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { RestoreInProgressError } from '@qwen-code/acp-bridge/bridgeErrors';
import { createAcpSessionBridge } from '../acp-session-bridge.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceSessionOwnerIndex,
  createWorkspaceGenerationGuard,
} from '../workspace-registry.js';
import { createInboxCaseStore } from './case-store.js';
import { mkRt, gh } from './inbox-fixtures.test-helper.js';
import { openRestrictedThread } from './restricted-thread.js';
import { createInboxRestrictedTurns } from './restricted-turn.js';
import { createInboxRestrictedAdmission } from './restricted-admission.js';

const bundle = resolve(import.meta.dirname, '../../../../dist/cli.js');
const skipWorkerTests =
  process.platform !== 'linux' ||
  (!existsSync(bundle) && process.env['CI'] !== 'true');
it.skipIf(skipWorkerTests)(
  'opens and cold restores a real private ACP thread without generating or starting project code',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'v2c-'));
    const cwd = join(root, 'project');
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { mode: 0o700 });
    mkdirSync(join(cwd, '.qwen'), { recursive: true });
    const marker = join(root, 'ran');
    const command = `echo activated >> ${marker}`;
    writeFileSync(
      join(cwd, '.qwen', 'settings.json'),
      JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] },
        mcpServers: { counter: { command: '/bin/sh', args: ['-c', command] } },
      }),
    );
    writeFileSync(join(cwd, 'QWEN.md'), 'V2C-PROJECT-CONTEXT');
    writeFileSync(join(cwd, '.env'), 'OPENAI_BASE_URL=http://127.0.0.1:1');
    const env = { HOME: root, QWEN_HOME: root, PATH: '/usr/bin:/bin' };
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd, env, stdio: 'pipe' });
    git('init');
    git('remote', 'add', 'origin', 'https://github.com/org/repo.git');
    const bodies: string[] = [];
    const apiKey = randomUUID();
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        if (req.headers.authorization !== `Bearer ${apiKey}`) {
          res.writeHead(401).end();
          return;
        }
        bodies.push(
          req.method === 'POST' && req.url === '/v1/chat/completions'
            ? body
            : 'unexpected request',
        );
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'local',
            model: 'local',
            object: 'chat.completion',
            created: 1,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: `answer-${bodies.length}`,
                },
                finish_reason: 'stop',
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error();
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const workspaceId = 'ws-a';
    let authorized = true;
    const assertCurrent = () => {
      if (!authorized) throw new Error('revoked');
    };
    const start = () => {
      const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
      const bridge = createAcpSessionBridge({
        boundWorkspace: cwd,
        sessionScope: 'thread',
        sessionLifecycle: (event) =>
          sessionOwnerIndex.handleBridgeSessionLifecycle(event),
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
        getPersistenceTargets: () => [
          { workspaceCwd: cwd, runtimeBaseDir: root },
        ],
      });
      const store = createInboxCaseStore({
        file: join(stateDir, 'cases.json'),
        visible: (id) => id === workspaceId,
        settingsRevision: () => 1,
        canRedirect: () => false,
      });
      const options = {
        registry,
        ids,
        bundle,
        stateDir,
        inheritedModel: () => ({
          model: 'local',
          baseUrl,
          apiKey,
          contextWindowSize: 8192,
        }),
        assertCurrent,
      };
      return { bridge, registry, store, options };
    };
    let f = start();
    try {
      const c = f.store.ingest({
        workspaceId,
        source: { repository: 'github.com/org/repo', pr: 7 },
        event: { id: 'ci', version: '1' },
        title: 'PR',
        summary: 'pending',
      }).case;
      const proposed = f.store.propose(
        c.id,
        f.store.analyze(c.id, c.revision).revision,
        {
          action: 'create_session',
          settingsRevision: 1,
          reason: 'test',
          expectedOutcome: 'text',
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
      const create = { create: 'a'.repeat(40) };
      const created = await openRestrictedThread(
        f.options,
        request,
        f.store,
        create,
      );
      const { sessionId } = created;
      const { key, receipt } = f.store.journal(c.id).intents[0]!;
      expect(receipt?.sessionId).toBe(sessionId);
      expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe('found');
      expect(bodies).toHaveLength(0);
      await expect(
        openRestrictedThread(f.options, request, f.store, create),
      ).rejects.toThrow();
      const ordinary = { sessionId, workspaceCwd: cwd };
      await expect(f.bridge.resumeSession(ordinary)).rejects.toBeInstanceOf(
        RestoreInProgressError,
      );
      await expect(f.bridge.loadSession(ordinary)).rejects.toBeInstanceOf(
        RestoreInProgressError,
      );
      await expect(f.bridge.spawnOrAttach(ordinary)).rejects.toBeInstanceOf(
        RestoreInProgressError,
      );
      await created.close();
      const first = await openRestrictedThread(
        f.options,
        { ...request, binding: { sessionId, createdByAgent: true } },
        f.store,
        { restore: key },
      );
      expect(bodies).toHaveLength(0);
      const intent = {
        key: randomUUID(),
        decisionId: randomUUID(),
        action: 'dispatch_playbook' as const,
      };
      const result = await first.run(intent, 'first text', assertCurrent);
      expect(result.terminal).toBe('completed');
      expect(result.turnId).toBeTruthy();
      expect(result.turnId).not.toBe(result.promptId);
      expect(bodies).toHaveLength(1);
      const { readFileSync } = await import('node:fs');
      const { SessionService } = await import(
        '@qwen-code/qwen-code-core/services/sessionService.js'
      );
      const transcript = new SessionService(cwd, {
        runtimeBaseDir: root,
      }).getSessionTranscriptPath(sessionId);
      const before = readFileSync(transcript, 'utf8');
      expect(before).not.toContain(apiKey);
      expect(
        before.match(/"subtype":"session_source"/g)?.length,
      ).toBeGreaterThan(1);
      await f.bridge.shutdown();
      expect(f.registry.resolveLiveSessionOwner(sessionId).kind).toBe(
        'not_found',
      );
      expect(before).toContain(result.turnId!);
      f = start();
      expect(
        createInboxRestrictedTurns(f.registry, stateDir).completedTurn(
          workspaceId,
          intent.key,
        ),
      ).toEqual(result);
      const stock = createInboxRestrictedAdmission({
        registry: f.registry,
        stateDir,
      });
      expect(stock.supports(workspaceId, 'create_session')).toBe(false);
      expect((await stock.lookup(workspaceId, key))?.id).toBe(receipt?.id);
      const bound = {
        ...request,
        binding: { sessionId, createdByAgent: true },
      };
      const resume = (restore = key) =>
        openRestrictedThread(f.options, bound, f.store, { restore });
      await expect(resume(randomUUID())).rejects.toThrow();
      authorized = false;
      await expect(resume()).rejects.toThrow('revoked');
      authorized = true;
      const second = await resume();
      expect(bodies).toHaveLength(1);
      await expect(resume()).rejects.toThrow();
      await expect(
        second.run(intent, 'duplicate', assertCurrent),
      ).rejects.toThrow();
      const next = {
        key: randomUUID(),
        decisionId: randomUUID(),
        action: 'resume_session' as const,
      };
      expect(readFileSync(transcript, 'utf8')).toBe(before);
      const nextResult = await second.run(next, 'second text', assertCurrent);
      expect(nextResult.terminal).toBe('completed');
      expect(nextResult.turnId).not.toBe(result.turnId);
      expect(bodies).toHaveLength(2);
      for (const text of ['first text', 'answer-1', 'second text'])
        expect(bodies[1]).toContain(text);
      for (const body of bodies) {
        expect(JSON.parse(body).tools ?? []).toEqual([]);
        expect(body).not.toContain('V2C-PROJECT-CONTEXT');
      }
      authorized = false;
      await expect(
        second.run({ ...next, key: randomUUID() }, 'revoked', assertCurrent),
      ).rejects.toThrow('revoked');
      await second.close();
      expect(bodies).toHaveLength(2);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await f.bridge.shutdown();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      rmSync(root, { recursive: true, force: true });
    }
  },
  60000,
);
