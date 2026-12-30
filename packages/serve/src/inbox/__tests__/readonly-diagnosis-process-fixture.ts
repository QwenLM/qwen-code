/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';

export const BUNDLE = resolve('../../dist/cli.js');
const MODEL = 'v2f-rig-model';
const STRIP_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'DASHSCOPE_API_KEY',
]);

export interface RunningDaemon {
  baseUrl: string;
  stop: () => Promise<void>;
}

export interface ModelCall {
  kind: 'plan' | 'worker';
  tools: string[];
  rawBody: string;
}

const cleanups: Array<() => Promise<void>> = [];

export function setupReadonlyDiagnosisProcessCleanups(): void {
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined);
    }
  }, 60_000);
}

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

export async function waitFor<T>(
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

export async function setupIsolatedDaemonScenario(
  mode: 'success' | 'forbidden_tool' | 'model-pool',
  baseEnv: NodeJS.ProcessEnv,
) {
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
        model: string;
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
            model: parsed.model,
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

      if (mode === 'model-pool' && parsed.model === 'gpt-5.1') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: 'insufficient_quota', message: 'quota exceeded' },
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
          ...[
            MODEL,
            ...(mode === 'model-pool' ? ['gpt-5.1', 'gpt-5.4'] : []),
          ].map((id) => ({
            id,
            envKey: 'OPENAI_API_KEY',
            baseUrl: `http://127.0.0.1:${modelAddr.port}/v1`,
            generationConfig: { contextWindowSize: 32768 },
          })),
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
      Object.entries(baseEnv).filter(
        ([k]) =>
          !k.startsWith('VITEST') &&
          !k.startsWith('QWEN_') &&
          !STRIP_ENV_KEYS.has(k),
      ),
    ),
    HOME: root,
    QWEN_HOME: qwenHome,
    PATH: `${binDir}:${baseEnv['PATH'] ?? '/usr/bin:/bin'}`,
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
    const modelServiceId = init.json.modelServiceIds.find((id) =>
      id.startsWith(MODEL),
    )!;
    const pool =
      mode === 'model-pool'
        ? {
            modelPools: [
              {
                id: 'maintenance',
                name: 'Maintenance',
                purpose: 'maintenance',
                costTier: 'flash',
                members: [
                  {
                    modelServiceId: 'gpt-5.1(openai)',
                    reasoningEffort: 'medium',
                    enabled: true,
                  },
                  {
                    modelServiceId: 'gpt-5.4(openai)',
                    reasoningEffort: 'low',
                    enabled: true,
                  },
                ],
              },
            ],
          }
        : {};
    const patch = await api('PATCH', '/daemon/inbox/agent/settings', {
      revision: init.json.revision,
      settings: {
        ...init.json.settings,
        ...pool,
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
