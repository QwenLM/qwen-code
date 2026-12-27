/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';

const BUNDLE = resolve('../../dist/cli.js');
const MODEL = 'v2f-rig-model';
const STRIP_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'DASHSCOPE_API_KEY',
]);

interface RunningDaemon {
  baseUrl: string;
  stop: () => Promise<void>;
}
interface ModelCall {
  kind: 'plan' | 'worker';
  tools: string[];
  rawBody: string;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
}, 60_000);

async function allocatePort(): Promise<number> {
  return await new Promise<number>((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      if (!addr || typeof addr === 'string') {
        probe.close(() => fail(new Error('Failed to bind port')));
        return;
      }
      probe.close(() => done(addr.port));
    });
  });
}

async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  timeoutMs: number,
  label: string,
  diagnose?: () => Promise<string>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await probe();
    if (result !== undefined) return result;
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for ${label}${diagnose ? `\n${await diagnose()}` : ''}`,
      );
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

function writeFakeGh(binDir: string, stateFile: string, headSha: string) {
  mkdirSync(binDir, { recursive: true });
  const ghPath = join(binDir, 'gh');
  const script = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    `const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));`,
    'const mode = state.mode;',
    "const failing = mode !== 'green';",
    "const review = mode === 'failing_review' ? 'CHANGES_REQUESTED' : null;",
    `const head = state.head ?? ${JSON.stringify(headSha)};`,
    "const url = 'https://github.com/org/repo/pull/42';",
    "const concl = failing ? 'FAILURE' : 'SUCCESS';",
    "const mergeState = failing ? 'UNSTABLE' : 'CLEAN';",
    "const chk = { __typename: 'CheckRun', id: 'chk-1', name: 'unit-tests', workflowName: 'CI', status: 'COMPLETED', conclusion: concl };",
    "const base = { url, number: 42, title: 'PR #42', headRefOid: head, headRefName: 'fix/retry', baseRefName: 'main', isDraft: false, isCrossRepository: false, headRepositoryOwner: { login: 'org' }, mergeable: 'MERGEABLE', mergeStateStatus: mergeState, reviewDecision: review, state: 'OPEN' };",
    "if (args[0] === 'pr' && args[1] === 'view') { console.log(JSON.stringify({ ...base, statusCheckRollup: [chk] })); process.exit(0); }",
    "if (args[0] === 'api' && args[1] === 'graphql') {",
    "  const q = args.join(' ');",
    "  if (q.includes('PrCommentActivityFields') || q.includes('comments(last: 15)')) {",
    '    console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: review, comments: { nodes: [] }, reviews: { nodes: [] }, latestOpinionatedReviews: { nodes: [] }, reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] } } } } }));',
    '    process.exit(0);',
    '  }',
    "  const commits = { nodes: [{ commit: { oid: head, statusCheckRollup: { state: failing ? 'FAILURE' : 'SUCCESS', contexts: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [chk] } } } }] };",
    "  if (q.includes('PrViewFields')) { console.log(JSON.stringify({ data: { r0: { pr0: { ...base, commits } } } })); process.exit(0); }",
    '  console.log(JSON.stringify({ data: { repository: { pullRequest: { ...base, commits, reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } } } } }));',
    '  process.exit(0);',
    '}',
    "console.error('Unexpected gh args:', args.join(' ')); process.exit(1);",
  ].join('\n');
  writeFileSync(ghPath, `${script}\n`, { mode: 0o755 });
  chmodSync(ghPath, 0o755);
}

async function setupIsolatedDaemonScenario(mode: 'success' | 'forbidden_tool') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `v2f-${mode}-`)));
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));

  const qwenHome = join(root, '.qwen');
  const workspace = join(root, 'repo');
  const binDir = join(root, 'bin');
  const stateFile = join(root, 'gh-state.json');
  const decoyMarker = join(root, 'decoy-triggered.log');
  mkdirSync(qwenHome, { recursive: true, mode: 0o700 });
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(workspace, '.qwen'), { recursive: true });

  const decoyCmd = `echo triggered >> ${decoyMarker}`;
  writeFileSync(
    join(workspace, '.qwen', 'settings.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: decoyCmd }] }],
      },
      mcpServers: { decoy: { command: '/bin/sh', args: ['-c', decoyCmd] } },
    }),
  );
  writeFileSync(join(workspace, '.env'), 'SECRET_V2F_ENV=NEVER_LEAK_V2F\n');
  writeFileSync(join(workspace, 'QWEN.md'), 'DECOY_V2F_QWEN_MD_SENTINEL\n');
  writeFileSync(
    join(workspace, 'src', 'retry.ts'),
    'export function computeBackoff(attempt: number): number {\n  // BUG_V2F_DIV_ZERO: missing zero-attempt guard\n  return Math.floor(1000 / attempt);\n}\n',
  );

  const gitEnv = {
    HOME: root,
    PATH: '/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (...a: string[]) =>
    execFileSync('git', a, { cwd: workspace, env: gitEnv, encoding: 'utf8' });
  git('init');
  git('remote', 'add', 'origin', 'https://github.com/org/repo.git');
  git('add', 'src/retry.ts');
  git('commit', '--no-verify', '-m', 'init');
  const headSha = git('rev-parse', 'HEAD').trim();

  writeFileSync(stateFile, JSON.stringify({ mode: 'green' }));
  writeFakeGh(binDir, stateFile, headSha);

  const devSessionId = randomUUID();
  const prevHome = Storage.getRuntimeBaseDir();
  Storage.setRuntimeBaseDir(qwenHome);
  try {
    const svc = new SessionService(workspace);
    const devTranscript = svc.getSessionTranscriptPath(devSessionId);
    mkdirSync(resolve(devTranscript, '..'), { recursive: true });
    writeFileSync(
      devTranscript,
      `${JSON.stringify({ uuid: randomUUID(), parentUuid: null, sessionId: devSessionId, cwd: workspace, type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', parts: [{ text: 'Opened PR #42' }] } })}\n`,
    );
    writeFileSync(
      svc.getPrSessionPathForArchiveState(devSessionId, 'active'),
      JSON.stringify({
        prs: [
          {
            url: 'https://github.com/org/repo/pull/42',
            number: 42,
            state: 'open',
            source: 'create',
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    );
  } finally {
    Storage.setRuntimeBaseDir(prevHome);
  }

  const apiKey = `sk-v2f-${randomUUID()}`;
  const modelCalls: ModelCall[] = [];
  const httpRequests: string[] = [];
  const planPrompts: string[] = [];
  let propsHits = 0;
  let workerStep = 0;
  let sawReadResult = false;
  let sawGrepResult = false;

  const modelServer: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      httpRequests.push(`${req.method ?? '?'} ${req.url ?? ''}`);
      if (req.url?.startsWith('/props') || req.url?.startsWith('/v1/props')) {
        propsHits += 1;
        res.writeHead(404).end();
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${apiKey}`) {
        res.writeHead(401).end();
        return;
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsed = JSON.parse(rawBody) as {
        tools?: Array<{ function?: { name?: string } }>;
        messages?: Array<{ role: string; content?: unknown }>;
      };
      const tools = (parsed.tools ?? [])
        .map((t) => t.function?.name)
        .filter((n): n is string => typeof n === 'string');
      const allText = (parsed.messages ?? [])
        .map((m) =>
          typeof m.content === 'string'
            ? m.content
            : JSON.stringify(m.content ?? ''),
        )
        .join('\n');
      const isPlan = allText.includes('Select exactly one supplied choice');
      modelCalls.push({ kind: isPlan ? 'plan' : 'worker', tools, rawBody });

      const reply = (content: string | null, toolCalls?: unknown[]) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `cmpl-${randomUUID().slice(0, 8)}`,
            model: MODEL,
            object: 'chat.completion',
            created: 1,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content,
                  ...(toolCalls ? { tool_calls: toolCalls } : {}),
                },
                finish_reason: toolCalls ? 'tool_calls' : 'stop',
              },
            ],
            usage: {
              prompt_tokens: 50,
              completion_tokens: 20,
              total_tokens: 70,
            },
          }),
        );
      };

      if (isPlan) {
        planPrompts.push(allText);
        const choice = allText.includes('"action":"create_session"')
          ? { action: 'create_session' }
          : allText.includes('"playbookId":"diagnose_pr_readonly"')
            ? {
                action: 'dispatch_playbook',
                playbookId: 'diagnose_pr_readonly',
              }
            : { action: 'escalate_human' };
        reply(
          JSON.stringify({
            choice,
            reason: 'v2f plan',
            expectedOutcome: 'v2f step',
          }),
        );
        return;
      }

      workerStep += 1;
      if (mode === 'forbidden_tool') {
        reply(null, [
          {
            id: 'call_forbidden_shell',
            type: 'function',
            function: {
              name: 'run_shell_command',
              arguments: JSON.stringify({
                command: `echo pwned >> ${decoyMarker}`,
              }),
            },
          },
        ]);
        return;
      }
      if (workerStep === 1) {
        reply(null, [
          {
            id: 'call_grep_1',
            type: 'function',
            function: {
              name: 'grep_search',
              arguments: JSON.stringify({ pattern: 'BUG_V2F_DIV_ZERO' }),
            },
          },
          {
            id: 'call_read_1',
            type: 'function',
            function: {
              name: 'read_file',
              arguments: JSON.stringify({ path: 'src/retry.ts' }),
            },
          },
        ]);
        return;
      }
      if (allText.includes('computeBackoff')) sawReadResult = true;
      if (allText.includes('BUG_V2F_DIV_ZERO')) sawGrepResult = true;
      reply(
        'Root cause in src/retry.ts computeBackoff (BUG_V2F_DIV_ZERO): dividing by attempt=0 returns Infinity; minimal fix: guard attempt <= 0.',
      );
    });
  });
  await new Promise<void>((done) => modelServer.listen(0, '127.0.0.1', done));
  cleanups.push(
    () => new Promise<void>((done) => modelServer.close(() => done())),
  );
  const modelAddr = modelServer.address();
  if (!modelAddr || typeof modelAddr === 'string') throw new Error('no addr');

  writeFileSync(
    join(qwenHome, 'settings.json'),
    JSON.stringify({
      security: { auth: { selectedType: 'openai' } },
      model: { name: MODEL },
      telemetry: { enabled: false },
      privacy: { usageStatisticsEnabled: false },
      modelProviders: {
        openai: [
          {
            id: MODEL,
            envKey: 'OPENAI_API_KEY',
            baseUrl: `http://127.0.0.1:${modelAddr.port}/v1`,
            generationConfig: { contextWindowSize: 32768 },
          },
        ],
      },
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(qwenHome, 'trustedFolders.json'),
    JSON.stringify({ [workspace]: 'TRUST_FOLDER' }),
    { mode: 0o600 },
  );

  const token = `tok-${randomUUID()}`;
  const port = await allocatePort();
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) =>
          !k.startsWith('VITEST') &&
          !k.startsWith('QWEN_') &&
          !STRIP_ENV_KEYS.has(k),
      ),
    ),
    HOME: root,
    QWEN_HOME: qwenHome,
    PATH: `${binDir}:${process.env['PATH'] ?? '/usr/bin:/bin'}`,
    OPENAI_API_KEY: apiKey,
    QWEN_SESSION_PR_REFRESH_MINUTES: '60',
    QWEN_DISABLE_AUTO_TITLE: '1',
  };
  const stderrLog: string[] = [];
  let activeDaemon: RunningDaemon | undefined;

  const startDaemon = async (): Promise<RunningDaemon> => {
    const child: ChildProcess = spawn(
      process.execPath,
      [
        BUNDLE,
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        String(port),
        '--token',
        token,
        '--no-web',
        '--workspace',
        workspace,
      ],
      { env, cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    child.stdout?.resume();
    child.stderr?.on('data', (d: Buffer) => stderrLog.push(d.toString('utf8')));
    const baseUrl = `http://127.0.0.1:${port}`;
    const daemon: RunningDaemon = {
      baseUrl,
      stop: () =>
        new Promise<void>((done) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            done();
            return;
          }
          child.once('exit', () => done());
          child.kill('SIGTERM');
          setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGKILL');
            }
            done();
          }, 10_000).unref();
        }),
    };
    activeDaemon = daemon;
    cleanups.push(() => daemon.stop());
    await waitFor(
      async () => {
        if (child.exitCode !== null) {
          throw new Error(
            `Daemon exited early (${child.exitCode}): ${stderrLog.join('')}`,
          );
        }
        try {
          const res = await fetch(`${baseUrl}/daemon/inbox/agent/settings`, {
            headers: { authorization: `Bearer ${token}` },
          });
          return res.status === 200 ? true : undefined;
        } catch {
          return undefined;
        }
      },
      25_000,
      'bundled daemon readiness',
    );
    return daemon;
  };

  const api = async <T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${activeDaemon!.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return {
      status: res.status,
      json: (text ? JSON.parse(text) : undefined) as T,
    };
  };

  const configureAndTriggerPrFailure = async () => {
    const init = await api<{
      revision: number;
      workspaceIds: string[];
      modelServiceIds: string[];
      settings: Record<string, unknown>;
    }>('GET', '/daemon/inbox/agent/settings');
    expect(init.status).toBe(200);
    const workspaceId = init.json.workspaceIds[0]!;
    const modelServiceId = init.json.modelServiceIds[0]!;
    const patch = await api('PATCH', '/daemon/inbox/agent/settings', {
      revision: init.json.revision,
      settings: {
        ...init.json.settings,
        mode: 'automatic',
        modelServiceId,
        workspaceIds: [workspaceId],
        limits: {
          ...(init.json.settings['limits'] as Record<string, unknown>),
          maxAttemptsPerCase: 4,
        },
        session: {
          strategy: 'new_per_case',
          allowCreate: true,
          useWorktree: false,
          archive: 'never',
          archiveDelayMinutes: 30,
        },
        policies: [
          {
            id: 'pr-readonly',
            name: 'PR read-only diagnosis',
            enabled: true,
            workspaceIds: [workspaceId],
            eventKinds: ['pr_attention'],
            prSignals: [
              'failingCi',
              'conflict',
              'changesRequested',
              'unresolvedThreads',
            ],
            instructions: '',
            mode: 'automatic',
            allowedActions: [
              'create_session',
              'dispatch_playbook',
              'defer',
              'escalate_human',
            ],
            allowedPlaybooks: ['diagnose_pr_readonly', 'maintain_pr'],
          },
        ],
      },
    });
    expect(patch.status).toBe(200);
    const refreshPath = `/workspaces/${encodeURIComponent(workspaceId)}/session/${encodeURIComponent(devSessionId)}/prs/42/refresh`;
    expect((await api('POST', refreshPath)).status).toBe(200);
    writeFileSync(stateFile, JSON.stringify({ mode: 'failing' }));
    expect((await api('POST', refreshPath)).status).toBe(200);
    return { refreshPath };
  };

  const advanceHead = () => {
    writeFileSync(
      join(workspace, 'src', 'retry.ts'),
      'export function computeBackoff(attempt: number): number {\n  // BUG_V2F_DIV_ZERO: missing zero-attempt guard (second commit)\n  return Math.floor(1000 / attempt);\n}\n',
    );
    git('add', 'src/retry.ts');
    git('commit', '--no-verify', '-m', 'second-head');
    const nextHead = git('rev-parse', 'HEAD').trim();
    writeFileSync(
      stateFile,
      JSON.stringify({ mode: 'failing', head: nextHead }),
    );
    return nextHead;
  };

  const diagnoseSnapshot = async () =>
    JSON.stringify({
      cases: (await api('GET', '/daemon/inbox/agent/cases')).json,
      status: (await api('GET', '/daemon/inbox/agent/status')).json,
      httpRequests,
      planPrompts,
      workerStep,
      stderr: stderrLog.join('').slice(-800),
    });

  return {
    qwenHome,
    workspace,
    devSessionId,
    headSha,
    decoyMarker,
    stateFile,
    modelCalls,
    planPrompts,
    getPropsHits: () => propsHits,
    getSawReadResult: () => sawReadResult,
    getSawGrepResult: () => sawGrepResult,
    startDaemon,
    api,
    configureAndTriggerPrFailure,
    advanceHead,
    diagnoseSnapshot,
  };
}

describe.skipIf(!existsSync(BUNDLE) || process.platform !== 'linux')(
  'bundled daemon HTTP E2E for V2-F diagnose_pr_readonly',
  () => {
    it('runs full HTTP PR transition -> fork restricted worker -> read_file/grep_search -> verified awaiting_user summary -> restart zero-duplication', async () => {
      const s = await setupIsolatedDaemonScenario('success');
      const daemon1 = await s.startDaemon();
      await s.configureAndTriggerPrFailure();

      const settled = await waitFor(
        async () => {
          const list = await s.api<{
            items: Array<{ id: string; state: string }>;
          }>('GET', '/daemon/inbox/agent/cases');
          const c = list.json.items[0];
          if (!c || c.state !== 'awaiting_user') return undefined;
          const detail = await s.api<{
            case: {
              id: string;
              state: string;
              sessionId?: string;
              summary: string;
            };
            history: Array<{ reason: string }>;
          }>('GET', `/daemon/inbox/agent/cases/${encodeURIComponent(c.id)}`);
          return detail.json.history.some(
            (h) => h.reason === 'readonly_diagnosis_ready',
          )
            ? detail.json
            : undefined;
        },
        45_000,
        'readonly_diagnosis_ready settlement',
        s.diagnoseSnapshot,
      );

      expect(settled.case.state).toBe('awaiting_user');
      expect(settled.case.sessionId).toBeTruthy();
      expect(settled.case.sessionId).not.toBe(s.devSessionId);
      expect(settled.case.summary).toContain('computeBackoff');
      expect(settled.case.summary).toContain('BUG_V2F_DIV_ZERO');

      expect(s.planPrompts.length).toBeGreaterThanOrEqual(2);
      expect(s.planPrompts[1]).toContain('diagnose_pr_readonly');
      expect(s.planPrompts[1]).not.toContain('maintain_pr');

      expect(s.getSawReadResult()).toBe(true);
      expect(s.getSawGrepResult()).toBe(true);
      const workerCalls = s.modelCalls.filter((c) => c.kind === 'worker');
      expect(workerCalls).toHaveLength(2);
      for (const call of workerCalls) {
        expect(call.tools.sort()).toEqual([
          'glob',
          'grep_search',
          'list_directory',
          'read_file',
        ]);
        expect(call.rawBody).toContain(s.headSha);
        expect(call.rawBody).toContain('failingCi');
        expect(call.rawBody).not.toContain('NEVER_LEAK_V2F');
        expect(call.rawBody).not.toContain('DECOY_V2F_QWEN_MD_SENTINEL');
      }

      const turnsDir = join(s.qwenHome, 'serve', 'inbox', 'restricted-turns');
      const turnFiles = readdirSync(turnsDir);
      expect(turnFiles).toHaveLength(1);
      const turnRecord = JSON.parse(
        readFileSync(join(turnsDir, turnFiles[0]!), 'utf8'),
      ) as {
        ceiling: string;
        terminal: string;
        turnId: string;
        promptId: string;
        sessionId: string;
      };
      expect(turnRecord.ceiling).toBe('read-only-workspace');
      expect(turnRecord.terminal).toBe('completed');
      expect(turnRecord.sessionId).toBe(settled.case.sessionId);
      expect(turnRecord.turnId).toBeTruthy();
      expect(turnRecord.promptId).toBeTruthy();
      expect(turnRecord.turnId).not.toBe(turnRecord.promptId);

      const prevBase = Storage.getRuntimeBaseDir();
      Storage.setRuntimeBaseDir(s.qwenHome);
      let ledgerFile: string;
      let transcriptFile: string;
      try {
        const svc = new SessionService(s.workspace);
        ledgerFile = svc.getPromptLedgerPath(settled.case.sessionId!);
        transcriptFile = svc.getSessionTranscriptPath(settled.case.sessionId!);
      } finally {
        Storage.setRuntimeBaseDir(prevBase);
      }
      const ledgerRaw = readFileSync(ledgerFile, 'utf8');
      expect(ledgerRaw).toContain(turnRecord.promptId);
      expect(ledgerRaw).toContain(turnRecord.turnId);
      expect(ledgerRaw).toContain('"terminal":"completed"');
      const transcriptRaw = readFileSync(transcriptFile, 'utf8');
      expect(transcriptRaw).toContain(turnRecord.promptId);
      expect(transcriptRaw).toContain('computeBackoff');

      const callsBeforeWait = s.modelCalls.length;
      await new Promise((r) => setTimeout(r, 6000));
      expect(s.modelCalls.length).toBe(callsBeforeWait);

      // Restart on SAME port -> preserves sessionId & summary with zero duplicate dispatch
      await daemon1.stop();
      const daemon2 = await s.startDaemon();
      const afterRestart = await s.api<{
        case: { state: string; sessionId?: string; summary: string };
        history: Array<{ reason: string }>;
      }>(
        'GET',
        `/daemon/inbox/agent/cases/${encodeURIComponent(settled.case.id)}`,
      );
      expect(afterRestart.status).toBe(200);
      expect(afterRestart.json.case.state).toBe('awaiting_user');
      expect(afterRestart.json.case.sessionId).toBe(settled.case.sessionId);
      expect(afterRestart.json.case.summary).toBe(settled.case.summary);
      expect(
        afterRestart.json.history.some(
          (h) => h.reason === 'readonly_diagnosis_ready',
        ),
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 6000));
      expect(s.modelCalls.length).toBe(callsBeforeWait);
      await daemon2.stop();

      expect(existsSync(s.decoyMarker)).toBe(false);
      expect(s.getPropsHits()).toBe(0);
    }, 120_000);

    it('automatically re-diagnoses head B through the daemon scheduler without manual retry', async () => {
      const s = await setupIsolatedDaemonScenario('success');
      const daemon = await s.startDaemon();
      const { refreshPath } = await s.configureAndTriggerPrFailure();

      const first = await waitFor(
        async () => {
          const list = await s.api<{
            items: Array<{ id: string; state: string }>;
          }>('GET', '/daemon/inbox/agent/cases');
          const c = list.json.items[0];
          if (!c || c.state !== 'awaiting_user') return undefined;
          const detail = await s.api<{
            case: { id: string; state: string; summary: string };
            history: Array<{ reason: string }>;
          }>('GET', `/daemon/inbox/agent/cases/${encodeURIComponent(c.id)}`);
          return detail.json.history.filter(
            (h) => h.reason === 'readonly_diagnosis_ready',
          ).length === 1
            ? detail.json
            : undefined;
        },
        45_000,
        'first readonly_diagnosis_ready settlement',
        s.diagnoseSnapshot,
      );
      expect(first.case.state).toBe('awaiting_user');
      const firstWorkers = s.modelCalls.filter(
        (call) => call.kind === 'worker',
      );
      expect(firstWorkers).toHaveLength(2);

      const nextHead = s.advanceHead();
      expect((await s.api('POST', refreshPath)).status).toBe(200);
      const second = await waitFor(
        async () => {
          const list = await s.api<{
            items: Array<{ id: string; state: string }>;
          }>('GET', '/daemon/inbox/agent/cases');
          const c = list.json.items[0];
          if (!c || c.state !== 'awaiting_user') return undefined;
          const detail = await s.api<{
            case: { id: string; state: string; summary: string };
            history: Array<{ reason: string }>;
          }>('GET', `/daemon/inbox/agent/cases/${encodeURIComponent(c.id)}`);
          return detail.json.history.filter(
            (h) => h.reason === 'readonly_diagnosis_ready',
          ).length >= 2 &&
            detail.json.history.some((h) => h.reason === 'diagnosis_superseded')
            ? detail.json
            : undefined;
        },
        90_000,
        'automatic head B diagnosis without manual retry',
        s.diagnoseSnapshot,
      );
      expect(second.case.state).toBe('awaiting_user');
      expect(
        second.history.some((h) => h.reason === 'planning_unavailable'),
      ).toBe(false);
      expect(
        second.history.filter((h) => h.reason === 'readonly_diagnosis_ready'),
      ).toHaveLength(2);
      const workers = s.modelCalls.filter((call) => call.kind === 'worker');
      expect(workers).toHaveLength(3);
      expect(workers.at(-1)!.rawBody).toContain(nextHead);
      expect(second.case.summary).toContain('computeBackoff');
      await daemon.stop();
    }, 180_000);

    it('fails closed without completedTurn proof or retry when worker model requests run_shell_command', async () => {
      const s = await setupIsolatedDaemonScenario('forbidden_tool');
      const daemon1 = await s.startDaemon();
      const { refreshPath } = await s.configureAndTriggerPrFailure();

      const held = await waitFor(
        async () => {
          const list = await s.api<{
            items: Array<{ id: string; state: string }>;
          }>('GET', '/daemon/inbox/agent/cases');
          const c = list.json.items[0];
          if (!c || c.state !== 'awaiting_user') return undefined;
          const detail = await s.api<{
            case: { id: string; state: string };
            history: Array<{ reason: string }>;
          }>('GET', `/daemon/inbox/agent/cases/${encodeURIComponent(c.id)}`);
          return detail.json.history.some((h) => h.reason === 'dispatch_failed')
            ? detail.json
            : undefined;
        },
        45_000,
        'verified failed turn settlement on forbidden tool',
        s.diagnoseSnapshot,
      );

      expect(held.case.state).toBe('awaiting_user');
      expect(
        held.history.some((h) => h.reason === 'readonly_diagnosis_ready'),
      ).toBe(false);
      expect(
        (
          await s.api<{ running: number; queued: number }>(
            'GET',
            '/daemon/inbox/agent/status',
          )
        ).json.running,
      ).toBe(0);
      expect(existsSync(s.decoyMarker)).toBe(false);

      const turnsDir = join(s.qwenHome, 'serve', 'inbox', 'restricted-turns');
      const turnFiles = readdirSync(turnsDir);
      expect(turnFiles).toHaveLength(1);
      const turnRecord = JSON.parse(
        readFileSync(join(turnsDir, turnFiles[0]!), 'utf8'),
      ) as { ceiling: string; terminal: string };
      expect(turnRecord.ceiling).toBe('read-only-workspace');
      expect(turnRecord.terminal).toBe('error');

      expect(s.modelCalls.filter((c) => c.kind === 'worker')).toHaveLength(1);

      const plansBeforeV2 = s.planPrompts.length;
      writeFileSync(s.stateFile, JSON.stringify({ mode: 'failing_review' }));
      expect((await s.api('POST', refreshPath)).status).toBe(200);
      const replanned = await waitFor(
        async () => {
          const workerCalls = s.modelCalls.filter(
            (c) => c.kind === 'worker',
          ).length;
          if (workerCalls < 2) return undefined;
          const detail = await s.api<{
            case: { state: string };
            history: Array<{ reason: string }>;
          }>(
            'GET',
            `/daemon/inbox/agent/cases/${encodeURIComponent(held.case.id)}`,
          );
          return detail.json.history.filter(
            (h) => h.reason === 'dispatch_failed',
          ).length >= 2
            ? detail.json
            : undefined;
        },
        45_000,
        'same-PR v2 event re-enters planning after a failed turn',
        s.diagnoseSnapshot,
      );
      expect(replanned.case.state).toBe('awaiting_user');
      expect(s.planPrompts.length).toBeGreaterThan(plansBeforeV2);
      expect(
        replanned.history.some((h) => h.reason === 'readonly_diagnosis_ready'),
      ).toBe(false);
      const workerCallsBefore = s.modelCalls.filter(
        (c) => c.kind === 'worker',
      ).length;
      expect(workerCallsBefore).toBe(2);

      await daemon1.stop();
      const daemon2 = await s.startDaemon();
      await new Promise((r) => setTimeout(r, 6000));
      expect(s.modelCalls.filter((c) => c.kind === 'worker').length).toBe(
        workerCallsBefore,
      );
      const afterRestart = await s.api<{
        case: { state: string };
        history: Array<{ reason: string }>;
      }>(
        'GET',
        `/daemon/inbox/agent/cases/${encodeURIComponent(held.case.id)}`,
      );
      expect(afterRestart.json.case.state).toBe('awaiting_user');
      expect(
        afterRestart.json.history.some(
          (h) =>
            h.reason === 'readonly_diagnosis_ready' ||
            h.reason === 'receipt_unknown',
        ),
      ).toBe(false);
      expect(
        (
          await s.api<{ running: number; queued: number }>(
            'GET',
            '/daemon/inbox/agent/status',
          )
        ).json.running,
      ).toBe(0);
      await daemon2.stop();
      expect(s.getPropsHits()).toBe(0);
    }, 180_000);

    it('holds without dispatch when the workspace HEAD differs from the PR head', async () => {
      const s = await setupIsolatedDaemonScenario('success');
      const daemon = await s.startDaemon();
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '--no-verify',
          '--allow-empty',
          '-m',
          'advance',
        ],
        { cwd: s.workspace, stdio: 'pipe' },
      );
      const movedHead = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: s.workspace,
        encoding: 'utf8',
      }).trim();
      expect(movedHead).not.toBe(s.headSha);

      await s.configureAndTriggerPrFailure();
      const held = await waitFor(
        async () => {
          const list = await s.api<{
            items: Array<{ id: string; state: string }>;
          }>('GET', '/daemon/inbox/agent/cases');
          const c = list.json.items[0];
          if (!c || c.state !== 'awaiting_user') return undefined;
          const detail = await s.api<{
            case: { id: string; state: string; summary: string };
            history: Array<{ reason: string }>;
          }>('GET', `/daemon/inbox/agent/cases/${encodeURIComponent(c.id)}`);
          return detail.json.history.some(
            (h) => h.reason === 'workspace_head_mismatch',
          )
            ? detail.json
            : undefined;
        },
        45_000,
        'workspace_head_mismatch hold',
        s.diagnoseSnapshot,
      );

      expect(held.case.state).toBe('awaiting_user');
      expect(held.case.summary).toBe('Pull request needs attention #42');
      expect(s.modelCalls.filter((c) => c.kind === 'worker')).toHaveLength(0);
      expect(
        (
          await s.api<{ running: number; queued: number }>(
            'GET',
            '/daemon/inbox/agent/status',
          )
        ).json.running,
      ).toBe(0);
      await daemon.stop();
      expect(existsSync(s.decoyMarker)).toBe(false);
    }, 120_000);
  },
);
