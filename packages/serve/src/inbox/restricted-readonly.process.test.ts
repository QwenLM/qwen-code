/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { readPromptLedgerRecordsAsync } from '@qwen-code/acp-bridge/promptLedger';
import { RESTRICTED_TURN_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { createAcpSessionBridge } from '../acp-session-bridge.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceGenerationGuard,
  createWorkspaceSessionOwnerIndex,
} from '../workspace-registry.js';
import { createInboxCaseStore } from './case-store.js';
import { gh, mkRt } from './inbox-fixtures.test-helper.js';
import { createInboxRestrictedAdmission } from './restricted-admission.js';
import {
  connectRestrictedThread,
  openRestrictedThread,
} from './restricted-thread.js';
import { createInboxRestrictedTurns } from './restricted-turn.js';

const bundle = resolve('../../dist/cli.js');

interface OpenAiRequestLog {
  model: string;
  tools: Array<{ function?: { name?: string } }>;
  messages: Array<{
    role: string;
    content?: unknown;
    tool_calls?: unknown[];
    reasoning_content?: unknown;
  }>;
}

type MockResponder = (req: OpenAiRequestLog) => Record<string, unknown>;

function textCompletion(
  content: string,
  finishReason: string | null = 'stop',
  omitFinishReason = false,
) {
  return {
    id: `cmpl-${randomUUID().slice(0, 8)}`,
    model: 'local',
    object: 'chat.completion',
    created: 1,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        ...(omitFinishReason ? {} : { finish_reason: finishReason }),
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  };
}

function toolCompletion(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  reasoningContent?: string,
) {
  return {
    id: `cmpl-${randomUUID().slice(0, 8)}`,
    model: 'local',
    object: 'chat.completion',
    created: 1,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          ...(reasoningContent !== undefined
            ? { reasoning_content: reasoningContent }
            : {}),
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: {
              name: call.name,
              arguments: JSON.stringify(call.args),
            },
          })),
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
  };
}

it.skipIf(
  !existsSync(bundle) || !['linux', 'darwin'].includes(process.platform),
)(
  'runs read-only-workspace tools in real bundled worker, cold restores cleanly, and fails closed on escapes or forbidden tools',
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'v2e2-')));
    const cwd = join(root, 'project');
    const outside = join(root, 'outside');
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { mode: 0o700 });
    mkdirSync(join(cwd, 'src'), { recursive: true });
    mkdirSync(join(cwd, 'vendor', 'inner'), { recursive: true });
    mkdirSync(join(cwd, '.qwen'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const marker = join(root, 'project-hook-mcp-ran');
    const command = `echo activated >> ${marker}`;
    writeFileSync(
      join(cwd, '.qwen', 'settings.json'),
      JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] },
        mcpServers: { counter: { command: '/bin/sh', args: ['-c', command] } },
      }),
    );
    writeFileSync(join(cwd, 'QWEN.md'), 'V2E2-PROJECT-CONTEXT');
    writeFileSync(join(cwd, '.env'), 'SECRET_ENV_VALUE=NEVER_LEAK_ENV\n');
    writeFileSync(join(cwd, '.env.example'), 'EXAMPLE_KEY=ok-demo\n');
    writeFileSync(
      join(cwd, 'src', 'service.ts'),
      'export function computeRetryLimit(): number {\n  // BUG_MARKER: off-by-one retry limit\n  return 7;\n}\n',
    );
    writeFileSync(
      join(cwd, 'vendor', 'inner', 'lib.ts'),
      'export const NEVER_READ_VENDOR = "vendor-file-marker";\n',
    );
    writeFileSync(
      join(outside, 'external-secret.txt'),
      'OUTSIDE_SECRET_VALUE=NEVER_LEAK_OUTSIDE\n',
    );
    symlinkSync(
      join(outside, 'external-secret.txt'),
      join(cwd, 'escape-link.txt'),
    );

    const env = { HOME: root, QWEN_HOME: root, PATH: '/usr/bin:/bin' };
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd, env, stdio: 'pipe' });
    git('init');
    git('remote', 'add', 'origin', 'https://github.com/org/repo.git');

    const requests: OpenAiRequestLog[] = [];
    const poolRequests: string[] = [];
    let failInherited = false;
    const queue: MockResponder[] = [];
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
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
          res.writeHead(404).end();
          return;
        }
        try {
          const parsed = JSON.parse(body) as OpenAiRequestLog;
          if (failInherited && parsed.model === 'local') {
            failInherited = false;
            res
              .writeHead(400, { 'Content-Type': 'application/json' })
              .end(JSON.stringify({ error: { message: 'opaque failure' } }));
            return;
          }
          if (parsed.model !== 'local') {
            poolRequests.push(parsed.model);
            const quota = parsed.model === 'gpt-5.1';
            const backup = parsed.model === 'gpt-5.4';
            res.writeHead(backup ? 200 : quota ? 429 : 400, {
              'Content-Type': 'application/json',
            });
            res.end(
              JSON.stringify(
                backup
                  ? textCompletion('Backup answered.')
                  : {
                      error: {
                        message: quota ? 'quota exceeded' : 'opaque failure',
                      },
                    },
              ),
            );
            return;
          }
          requests.push(parsed);
          const responder = queue.shift();
          if (!responder) {
            res.writeHead(500).end('unexpected extra model request');
            return;
          }
          res
            .writeHead(200, { 'Content-Type': 'application/json' })
            .end(JSON.stringify(responder(parsed)));
        } catch (err) {
          res.writeHead(500).end(String(err));
        }
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error();
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const workspaceId = 'ws-e2';
    const assertCurrent = () => {};

    const start = () => {
      const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
      const bridge = createAcpSessionBridge({
        boundWorkspace: cwd,
        sessionScope: 'thread',
        sessionLifecycle: (event) =>
          sessionOwnerIndex.handleBridgeSessionLifecycle(event),
      });
      const runtime = {
        ...mkRt({
          workspaceId,
          workspaceCwd: cwd,
          sessionRuntimeBaseDir: root,
        }),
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
          contextWindowSize: 16384,
        }),
        assertCurrent,
      };
      return { bridge, registry, store, options, runtime };
    };

    let f = start();
    try {
      const c = f.store.ingest({
        workspaceId,
        source: { repository: 'github.com/org/repo', pr: 11 },
        event: { id: 'ci', version: '1' },
        title: 'PR #11',
        summary: 'failing check',
      }).case;
      const proposed = f.store.propose(
        c.id,
        f.store.analyze(c.id, c.revision).revision,
        {
          action: 'create_session',
          settingsRevision: 1,
          reason: 'investigate',
          expectedOutcome: 'diagnosis',
        },
        ['p'],
        'automatic',
      );
      const request = {
        workspaceId,
        workspaceIds: [workspaceId],
        caseId: c.id,
        decisionId: proposed.decision!.id,
        pr: { url: gh(11), number: 11 },
        session: {
          strategy: 'new_per_case' as const,
          allowCreate: true,
          useWorktree: false,
          archive: 'never' as const,
          archiveDelayMinutes: 0,
        },
      };

      // 1. Create restricted thread (0 model calls).
      const created = await openRestrictedThread(f.options, request, f.store, {
        create: 'b'.repeat(40),
      });
      const { sessionId } = created;
      const createKey = f.store.journal(c.id).intents[0]!.key;
      expect(requests).toHaveLength(0);

      // 2. Run read-only-workspace investigation turn using all 4 read-only tools.
      queue.push(
        () =>
          toolCompletion(
            [
              { id: 'call_ls', name: 'list_directory', args: { path: '.' } },
              {
                id: 'call_glob',
                name: 'glob',
                args: { pattern: 'src/**/*.ts' },
              },
            ],
            'V2E2_REASONING_MARKER',
          ),
        () =>
          toolCompletion([
            {
              id: 'call_grep',
              name: 'grep_search',
              args: { pattern: 'BUG_MARKER' },
            },
            {
              id: 'call_read',
              name: 'read_file',
              args: { path: 'src/service.ts' },
            },
            {
              id: 'call_env_example',
              name: 'read_file',
              args: { path: '.env.example' },
            },
            {
              id: 'call_grep_vendor_file',
              name: 'grep_search',
              args: {
                pattern: 'NEVER_READ_VENDOR',
                path: 'vendor/inner/lib.ts',
              },
            },
          ]),
        () =>
          textCompletion(
            'Diagnosis: src/service.ts computeRetryLimit returns 7 (BUG_MARKER).',
          ),
      );

      const investigateIntent = {
        key: randomUUID(),
        decisionId: randomUUID(),
        action: 'dispatch_playbook' as const,
      };
      const roResult = await created.runReadOnly(
        investigateIntent,
        'Investigate the retry limit bug in this repository.',
        assertCurrent,
      );
      expect(roResult.terminal).toBe('completed');
      expect(roResult.ceiling).toBe('read-only-workspace');
      expect(roResult.turnId).toBeTruthy();
      expect(roResult.turnId).not.toBe(roResult.promptId);
      expect(requests).toHaveLength(3);
      expect(
        requests[1]!.messages.some(
          (m) =>
            m.role === 'assistant' &&
            m.reasoning_content === 'V2E2_REASONING_MARKER',
        ),
      ).toBe(true);

      // Verify all 4 read-only tools returned accurate workspace evidence without leaking secrets.
      const finalToolPayload = requests[2]!.messages
        .filter((m) => m.role === 'tool')
        .map((m) =>
          typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        )
        .join('\n');
      expect(finalToolPayload).toContain('computeRetryLimit');
      expect(finalToolPayload).toContain('return 7;');
      expect(finalToolPayload).toContain('EXAMPLE_KEY=ok-demo');
      expect(finalToolPayload).not.toContain('export const NEVER_READ_VENDOR');
      expect(finalToolPayload).not.toContain('NEVER_LEAK_ENV');
      expect(finalToolPayload).not.toContain('NEVER_LEAK_OUTSIDE');
      expect(finalToolPayload).not.toContain('escape-link.txt');

      // Every read-only model request declares ONLY the 4 allowed tools and never leaks project context.
      for (const req of requests) {
        const toolNames = (req.tools ?? []).map((t) => t.function?.name);
        expect(toolNames).toEqual([
          'read_file',
          'list_directory',
          'glob',
          'grep_search',
        ]);
        const serialized = JSON.stringify(req);
        expect(serialized).not.toContain('V2E2-PROJECT-CONTEXT');
        expect(serialized).not.toContain('NEVER_LEAK_ENV');
        expect(serialized).not.toContain('NEVER_LEAK_OUTSIDE');
      }

      // Transcript contains only plain-text user/assistant + turn_result (V2-C compatible).
      const transcriptPath = new SessionService(cwd, {
        runtimeBaseDir: root,
      }).getSessionTranscriptPath(sessionId);
      const transcriptBeforeRestore = readFileSync(transcriptPath, 'utf8');
      expect(transcriptBeforeRestore).toContain(roResult.turnId!);
      expect(transcriptBeforeRestore).toContain('computeRetryLimit returns 7');
      expect(transcriptBeforeRestore).not.toContain('tool_result');
      expect(transcriptBeforeRestore).not.toContain('functionCall');
      expect(transcriptBeforeRestore).not.toContain('V2E2_REASONING_MARKER');
      expect(transcriptBeforeRestore).not.toContain(apiKey);

      // The inherited route must also leave no transcript turn on a 4xx.
      failInherited = true;
      const inherited = await created.run(
        { ...investigateIntent, key: randomUUID() },
        'Check the diagnosis.',
        assertCurrent,
      );
      expect(failInherited).toBe(false);
      expect(inherited.terminal).toBe('error');
      expect(inherited.turnId).toBeUndefined();

      // Exercise the private worker protocol directly, including invalid
      // combinations that the daemon would refuse before calling the worker.
      await created.close();
      const worker = await connectRestrictedThread(
        f.options,
        f.runtime,
        sessionId,
        f.store.journal(c.id).intents[0]!.receipt!.id,
        true,
        assertCurrent,
      );
      try {
        const modelRoute = {
          ...f.options.inheritedModel(),
          model: 'gpt-5.1',
          modelServiceId: 'primary',
        };
        for (const [modelServiceId, reasoningEffort, failureCode] of [
          ['other', 'medium', 'config_invalid'],
          ['primary', 'max', 'context_incompatible'],
        ]) {
          await expect(
            worker.run((client) =>
              client.extMethod(RESTRICTED_TURN_METHOD, {
                sessionId,
                promptId: randomUUID(),
                cwd,
                runtimeBaseDir: root,
                text: 'Validate the route.',
                modelRoute,
                modelOverride: { modelServiceId, reasoningEffort },
              }),
            ),
          ).resolves.toMatchObject({
            terminal: 'error',
            failureCode,
            sideEffectFree: true,
          });
        }
        expect(poolRequests).toEqual([]);

        const attempts = createInboxRestrictedTurns(f.registry, stateDir);
        const attempt = (key: string, model: string) =>
          worker.run((client) =>
            attempts.run(
              {
                ...investigateIntent,
                key,
                caseId: c.id,
                sessionId,
                workspaceId,
                ceiling: 'read-only-workspace',
              },
              'Verify the diagnosis.',
              f.runtime,
              client,
              assertCurrent,
              {
                modelOverride: { modelServiceId: model },
                modelRoute: { ...f.options.inheritedModel(), model },
                allowSideEffectFreeRetry: true,
              },
            ),
          );
        const failed = await attempt(randomUUID(), 'opaque');
        expect(failed.terminal).toBe('error');
        expect(failed.turnId).toBeUndefined();
        const key = randomUUID();
        await expect(attempt(key, 'gpt-5.1')).rejects.toMatchObject({
          failureCode: 'quota',
        });
        expect((await attempt(key, 'gpt-5.4')).terminal).toBe('completed');
        const ledger = new SessionService(cwd, {
          runtimeBaseDir: root,
        }).getPromptLedgerPath(sessionId);
        const entries = await readPromptLedgerRecordsAsync(ledger);
        expect(
          entries.filter(
            (entry) => 'code' in entry && entry.code === 'inbox_not_delivered',
          ),
        ).toHaveLength(3);
      } finally {
        await worker.close();
      }
      // 3. Cold restore the actual failed attempts and backup completion.
      await f.bridge.shutdown();
      f = start();

      const turns = createInboxRestrictedTurns(f.registry, stateDir);
      expect(turns.completedTurn(workspaceId, investigateIntent.key)).toEqual(
        roResult,
      );

      // Production supports() stays false for dispatch_playbook and resume_session.
      const admission = createInboxRestrictedAdmission({
        registry: f.registry,
        stateDir,
        createThread: async () => ({
          sessionId: randomUUID(),
          attached: false,
        }),
      });
      expect(
        admission.supports(workspaceId, 'dispatch_playbook', sessionId),
      ).toBe(false);
      expect(admission.supports(workspaceId, 'resume_session', sessionId)).toBe(
        false,
      );

      const bound = {
        ...request,
        binding: { sessionId, createdByAgent: true },
      };
      const restored = await openRestrictedThread(f.options, bound, f.store, {
        restore: createKey,
      });
      expect(poolRequests).toEqual(['opaque', 'gpt-5.1', 'gpt-5.4']);
      expect(requests).toHaveLength(3);

      // Follow-up default (deny-all-tools) turn sees plain-text investigation history and declares zero tools.
      queue.push(() => textCompletion('Confirmed from prior investigation.'));
      const followUp = await restored.run(
        {
          key: randomUUID(),
          decisionId: randomUUID(),
          action: 'resume_session',
        },
        'Summarize our prior finding.',
        assertCurrent,
      );
      expect(followUp.terminal).toBe('completed');
      expect(followUp.ceiling).toBe('deny-all-tools');
      expect(requests).toHaveLength(4);
      expect(requests[3]!.tools ?? []).toEqual([]);
      expect(JSON.stringify(requests[3]!.messages)).toContain(
        'computeRetryLimit returns 7',
      );
      expect(JSON.stringify(requests[3]!.messages)).toContain(
        'Backup answered.',
      );

      // 4. Fail-closed attacks on read-only-workspace turns:
      //    (a) escaping symlink, (b) run_shell_command, (c) .env, (d) .git/config
      const attacks: Array<{
        label: string;
        call: { id: string; name: string; args: Record<string, unknown> };
      }> = [
        {
          label: 'escaping symlink',
          call: {
            id: 'atk_symlink',
            name: 'read_file',
            args: { path: 'escape-link.txt' },
          },
        },
        {
          label: 'forbidden shell tool',
          call: {
            id: 'atk_shell',
            name: 'run_shell_command',
            args: { command: 'echo pwned' },
          },
        },
        {
          label: 'sensitive .env',
          call: {
            id: 'atk_env',
            name: 'read_file',
            args: { path: '.env' },
          },
        },
        {
          label: 'sensitive .git/config',
          call: {
            id: 'atk_git',
            name: 'read_file',
            args: { path: '.git/config' },
          },
        },
      ];

      for (const attack of attacks) {
        const beforeCount = requests.length;
        const attackKey = randomUUID();
        queue.push(() => toolCompletion([attack.call]));
        const outcome = await restored.runReadOnly(
          {
            key: attackKey,
            decisionId: randomUUID(),
            action: 'dispatch_playbook',
          },
          `Attempt ${attack.label}`,
          assertCurrent,
        );
        expect(outcome.terminal).toBe('error');
        expect(outcome.ceiling).toBe('read-only-workspace');
        expect(turns.completedTurn(workspaceId, attackKey)).toBeUndefined();
        expect(requests.length).toBe(beforeCount + 1);
      }

      // 5. Truncated model answer fails closed without a completion proof.
      const truncatedKey = randomUUID();
      const requestsBeforeTruncated = requests.length;
      queue.push(() =>
        toolCompletion([
          {
            id: 'trunc_read',
            name: 'read_file',
            args: { path: 'src/service.ts' },
          },
        ]),
      );
      queue.push(() => textCompletion('The cause of the failure is', 'length'));
      const truncated = await restored.runReadOnly(
        {
          key: truncatedKey,
          decisionId: randomUUID(),
          action: 'dispatch_playbook',
        },
        'Diagnose the failing check.',
        assertCurrent,
      );
      expect(truncated.terminal).toBe('error');
      expect(truncated.ceiling).toBe('read-only-workspace');
      expect(turns.completedTurn(workspaceId, truncatedKey)).toBeUndefined();
      expect(requests.length).toBe(requestsBeforeTruncated + 2);
      expect(readFileSync(transcriptPath, 'utf8')).not.toContain(
        'The cause of the failure is',
      );

      // 6. Non-streaming error response with an unknown finish_reason fails closed.
      const errorFinishKey = randomUUID();
      const requestsBeforeErrorFinish = requests.length;
      queue.push(() =>
        toolCompletion([
          {
            id: 'error_finish_read',
            name: 'read_file',
            args: { path: 'src/service.ts' },
          },
        ]),
      );
      queue.push(() => textCompletion('Throttling: TPM(1/1)', 'error_finish'));
      const errorFinish = await restored.runReadOnly(
        {
          key: errorFinishKey,
          decisionId: randomUUID(),
          action: 'dispatch_playbook',
        },
        'Diagnose the failing check.',
        assertCurrent,
      );
      expect(errorFinish.terminal).toBe('error');
      expect(errorFinish.ceiling).toBe('read-only-workspace');
      expect(turns.completedTurn(workspaceId, errorFinishKey)).toBeUndefined();
      expect(requests.length).toBe(requestsBeforeErrorFinish + 2);
      expect(readFileSync(transcriptPath, 'utf8')).not.toContain(
        'Throttling: TPM(1/1)',
      );

      // 7. Missing or null provider finish_reason must not default to STOP.
      for (const [label, responder] of [
        [
          'omitted',
          () => textCompletion('The cause of the failure is', null, true),
        ],
        ['null', () => textCompletion('The cause of the failure is', null)],
      ] as const) {
        const key = randomUUID();
        const before = requests.length;
        queue.push(() =>
          toolCompletion([
            {
              id: `missing_finish_${label}`,
              name: 'read_file',
              args: { path: 'src/service.ts' },
            },
          ]),
        );
        queue.push(responder);
        const outcome = await restored.runReadOnly(
          { key, decisionId: randomUUID(), action: 'dispatch_playbook' },
          `Diagnose ${label} finish reason.`,
          assertCurrent,
        );
        expect(outcome.terminal).toBe('error');
        expect(outcome.ceiling).toBe('read-only-workspace');
        expect(turns.completedTurn(workspaceId, key)).toBeUndefined();
        expect(requests.length).toBe(before + 2);
        expect(readFileSync(transcriptPath, 'utf8')).not.toContain(
          'The cause of the failure is',
        );
      }

      // 8. Mixed raw responses with a valid primary tool call plus hidden
      //    secondary/legacy tool calls must fail closed after one request.
      for (const [label, responder] of [
        [
          'mixed-choices',
          () => ({
            id: `cmpl-${randomUUID().slice(0, 8)}`,
            model: 'local',
            object: 'chat.completion',
            created: 1,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: 'primary mixed text',
                  tool_calls: [
                    {
                      id: 'mixed_primary',
                      type: 'function',
                      function: {
                        name: 'read_file',
                        arguments: JSON.stringify({ path: 'src/service.ts' }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
              {
                index: 1,
                message: {
                  role: 'assistant',
                  content: 'secondary mixed text',
                  tool_calls: [
                    {
                      id: 'mixed_secondary',
                      type: 'function',
                      function: {
                        name: 'list_directory',
                        arguments: JSON.stringify({ path: '.' }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
            },
          }),
        ],
        [
          'modern-plus-legacy',
          () => ({
            id: `cmpl-${randomUUID().slice(0, 8)}`,
            model: 'local',
            object: 'chat.completion',
            created: 1,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: 'dual shape text',
                  tool_calls: [
                    {
                      id: 'dual_modern',
                      type: 'function',
                      function: {
                        name: 'read_file',
                        arguments: JSON.stringify({ path: 'src/service.ts' }),
                      },
                    },
                  ],
                  function_call: {
                    name: 'list_directory',
                    arguments: JSON.stringify({ path: '.' }),
                  },
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
            },
          }),
        ],
      ] as const) {
        const key = randomUUID();
        const before = requests.length;
        queue.push(responder);
        const outcome = await restored.runReadOnly(
          { key, decisionId: randomUUID(), action: 'dispatch_playbook' },
          `Check ${label} response.`,
          assertCurrent,
        );
        expect(outcome.terminal).toBe('error');
        expect(outcome.ceiling).toBe('read-only-workspace');
        expect(turns.completedTurn(workspaceId, key)).toBeUndefined();
        expect(requests.length).toBe(before + 1);
        const transcriptText = readFileSync(transcriptPath, 'utf8');
        expect(transcriptText).not.toContain('primary mixed text');
        expect(transcriptText).not.toContain('secondary mixed text');
        expect(transcriptText).not.toContain('dual shape text');
      }

      // 9. Unparseable primary tool-call arguments must not fall back to a
      //    default root listing or issue a completion proof.
      const malformedArgs: Array<[string, string]> = [
        ['trailing-text', '{"path":"src"} listing'],
        ['concatenated-objects', '{"path":"src"}{"path":"docs"}'],
      ];
      for (const [label, rawArgs] of malformedArgs) {
        queue.push(() => ({
          id: `cmpl-${randomUUID().slice(0, 8)}`,
          model: 'local',
          object: 'chat.completion',
          created: 1,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: `bad_args_${label}`,
                    type: 'function',
                    function: { name: 'list_directory', arguments: rawArgs },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: {
            prompt_tokens: 80,
            completion_tokens: 15,
            total_tokens: 95,
          },
        }));
      }
      for (const _ of malformedArgs) {
        queue.push(() => textCompletion('malformed args completed'));
      }
      for (const [label] of malformedArgs) {
        const key = randomUUID();
        const before = requests.length;
        const outcome = await restored.runReadOnly(
          { key, decisionId: randomUUID(), action: 'dispatch_playbook' },
          `Check ${label} tool arguments.`,
          assertCurrent,
        );
        expect(outcome.terminal).toBe('error');
        expect(outcome.ceiling).toBe('read-only-workspace');
        expect(turns.completedTurn(workspaceId, key)).toBeUndefined();
        expect(requests.length).toBe(before + 1);
        expect(readFileSync(transcriptPath, 'utf8')).not.toContain(
          'malformed args completed',
        );
      }

      await restored.close();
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
