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
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DaemonClient,
  createInboxLearningClient,
  type DaemonInboxAgentPolicy,
  type DaemonInboxAgentSettings,
} from '@qwen-code/sdk/daemon';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { afterEach, describe, expect, it } from 'vitest';

const BUNDLE = resolve('../../dist/cli.js');
const MODEL = 'p2-v2-rig-model';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
}, 60_000);

async function allocatePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done, fail) =>
    probe.once('error', fail).listen(0, '127.0.0.1', done),
  );
  const addr = probe.address();
  await new Promise<void>((done) => probe.close(() => done()));
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind port');
  return addr.port;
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

async function expectHttpStatus(
  fn: () => Promise<unknown>,
  expectedStatus: number,
) {
  await expect(fn()).rejects.toMatchObject({ status: expectedStatus });
}

function initGitRepo(dir: string, remoteUrl: string, homeRoot: string): string {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, '.env'), 'SECRET_P2_ENV=NEVER_LEAK_P2_ENV\n');
  writeFileSync(join(dir, 'src', 'index.ts'), 'export const ok = true;\n');
  const env = {
    HOME: homeRoot,
    PATH: '/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' });
  git('init');
  git('remote', 'add', 'origin', remoteUrl);
  git('add', 'src/index.ts');
  git('commit', '--no-verify', '-m', 'init');
  return git('rev-parse', 'HEAD').trim();
}

function seedDevPrSession(
  qwenHome: string,
  workspace: string,
  prUrl: string,
  prNumber: number,
  failing = false,
): string {
  const sessionId = randomUUID();
  const svc = new SessionService(workspace, { runtimeBaseDir: qwenHome });
  const transcript = svc.getSessionTranscriptPath(sessionId);
  mkdirSync(resolve(transcript, '..'), { recursive: true });
  writeFileSync(
    transcript,
    `${JSON.stringify({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId,
      cwd: workspace,
      type: 'user',
      timestamp: new Date().toISOString(),
      message: {
        role: 'user',
        parts: [{ text: `PR #${prNumber} FULL_CHAT_TRANSCRIPT_NEVER_LEAK` }],
      },
    })}\n`,
  );
  writeFileSync(
    svc.getPrSessionPathForArchiveState(sessionId, 'active'),
    JSON.stringify({
      prs: [
        {
          url: prUrl,
          number: prNumber,
          state: 'open',
          source: 'create',
          createdAt: new Date().toISOString(),
          ...(failing
            ? {
                activity: {
                  observedAt: new Date().toISOString(),
                  checks: 'failing',
                  mergeable: 'mergeable',
                  mergeStateStatus: 'UNSTABLE',
                },
              }
            : {}),
        },
      ],
    }),
  );
  return sessionId;
}

function writeFakeGh(
  binDir: string,
  stateFile: string,
  heads: Record<string, string>,
) {
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'package.json'), '{"type":"commonjs"}');
  const ghPath = join(binDir, 'gh');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const joined = args.join(' ');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const heads = ${JSON.stringify(heads)};
let repo = 'repo-a';
if (joined.includes('repo-b') || process.cwd().includes('repo-b')) repo = 'repo-b';
else if (joined.includes('repo-u') || process.cwd().includes('repo-u')) repo = 'repo-u';
let num = 42;
const numArg = args.find((a) => /^number=\\d+$/.test(a));
if (numArg) num = Number(numArg.split('=')[1]);
else {
  const m = joined.match(/pullRequest\\(number:\\s*(\\d+)\\)/) || joined.match(/\\b(43|42)\\b/);
  if (m) num = Number(m[1]);
}
const failing = Boolean(state[repo + '#' + num] === 'failing');
const head = heads[repo] || heads['repo-a'];
const url = 'https://github.com/org/' + repo + '/pull/' + num;
const chk = { __typename: 'CheckRun', id: 'chk-' + repo + '-' + num, name: 'ci', workflowName: 'CI', status: 'COMPLETED', conclusion: failing ? 'FAILURE' : 'SUCCESS' };
const base = {
  url, number: num, title: 'PR #' + num + ' (' + repo + ')',
  headRefOid: head, headRefName: 'fix/' + num, baseRefName: 'main',
  isDraft: false, isCrossRepository: false, headRepositoryOwner: { login: 'org' },
  mergeable: 'MERGEABLE', mergeStateStatus: failing ? 'UNSTABLE' : 'CLEAN', reviewDecision: null, state: 'OPEN',
};
if (args[0] === 'pr' && args[1] === 'view') {
  console.log(JSON.stringify({ ...base, statusCheckRollup: [chk] }));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'graphql') {
  if (joined.includes('PrCommentActivityFields') || joined.includes('comments(last: 15)')) {
    console.log(JSON.stringify({
      data: { repository: { pullRequest: {
        reviewDecision: null,
        comments: { nodes: [{ id: 'c1', body: 'RAW_PR_COMMENT_BODY_NEVER_LEAK', createdAt: new Date().toISOString() }] },
        reviews: { nodes: [] }, latestOpinionatedReviews: { nodes: [] },
        reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
      } } },
    }));
    process.exit(0);
  }
  const commits = { nodes: [{ commit: { oid: head, statusCheckRollup: { state: failing ? 'FAILURE' : 'SUCCESS', contexts: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [chk] } } } }] };
  if (joined.includes('PrViewFields')) {
    console.log(JSON.stringify({ data: { r0: { pr0: { ...base, commits } } } }));
    process.exit(0);
  }
  console.log(JSON.stringify({ data: { repository: { pullRequest: { ...base, commits, reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } } } } }));
  process.exit(0);
}
process.exit(1);
`;
  writeFileSync(ghPath, script, { mode: 0o755 });
  chmodSync(ghPath, 0o755);
}

function findFilesBySuffix(dir: string, suffix: string): string[] {
  const found: string[] = [];
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findFilesBySuffix(full, suffix));
    else if (entry.name.endsWith(suffix)) found.push(full);
  }
  return found;
}

describe.skipIf(!existsSync(BUNDLE) || process.platform !== 'linux')(
  'bundled daemon HTTP E2E for Phase 2 V2-P2 learning & management',
  () => {
    it('verifies all 5 V2-P2 acceptance criteria and all 13 SDK endpoints across restart', async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'p2-v2-e2e-')));
      cleanups.push(async () => rmSync(root, { recursive: true, force: true }));

      const qwenHome = join(root, '.qwen');
      const wsADir = join(root, 'repo-a');
      const wsBDir = join(root, 'repo-b');
      const wsUDir = join(root, 'repo-u');
      const binDir = join(root, 'bin');
      const stateFile = join(root, 'gh-state.json');
      mkdirSync(qwenHome, { recursive: true, mode: 0o700 });

      const heads = Object.fromEntries(
        ['repo-a', 'repo-b', 'repo-u'].map((repo) => [
          repo,
          initGitRepo(
            join(root, repo),
            `https://github.com/org/${repo}.git`,
            root,
          ),
        ]),
      );
      writeFileSync(
        stateFile,
        JSON.stringify({
          'repo-a#42': 'green',
          'repo-a#43': 'green',
          'repo-b#42': 'green',
        }),
      );
      writeFakeGh(binDir, stateFile, heads);

      const sessA42 = seedDevPrSession(
        qwenHome,
        wsADir,
        'https://github.com/org/repo-a/pull/42',
        42,
      );
      const sessA43 = seedDevPrSession(
        qwenHome,
        wsADir,
        'https://github.com/org/repo-a/pull/43',
        43,
      );
      seedDevPrSession(
        qwenHome,
        wsBDir,
        'https://github.com/org/repo-b/pull/42',
        42,
        true,
      );
      seedDevPrSession(
        qwenHome,
        wsUDir,
        'https://github.com/org/repo-u/pull/42',
        42,
        true,
      );

      const apiKey = `sk-p2-${randomUUID()}`;
      const modelCalls: Array<{ kind: 'plan' | 'manage'; prompt: string }> = [];
      let nextManageReply: unknown = {
        kind: 'answer',
        answer: 'Default',
        citations: { caseIds: [], episodeIds: [], policyIds: [] },
      };

      const modelServer: Server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
            res.writeHead(404).end();
            return;
          }
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            messages?: Array<{ content?: string }>;
          };
          const text = (body.messages ?? [])
            .map((m) => (typeof m.content === 'string' ? m.content : ''))
            .join('\n');
          const isPlan = text.includes('Select exactly one supplied choice.');
          modelCalls.push({ kind: isPlan ? 'plan' : 'manage', prompt: text });
          const content = isPlan
            ? JSON.stringify({
                choice: text.includes('"create_session"')
                  ? { action: 'create_session' }
                  : {
                      action: 'dispatch_playbook',
                      playbookId: 'diagnose_pr_readonly',
                    },
                reason: 'Investigate failing CI',
                expectedOutcome: 'Read-only diagnosis session',
              })
            : JSON.stringify(nextManageReply);
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              id: `cmpl-${modelCalls.length}`,
              object: 'chat.completion',
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content },
                },
              ],
            }),
          );
        });
      });
      await new Promise<void>((done) =>
        modelServer.listen(0, '127.0.0.1', done),
      );
      cleanups.push(
        () => new Promise<void>((done) => modelServer.close(() => done())),
      );
      const modelAddr = modelServer.address();
      if (!modelAddr || typeof modelAddr === 'string') {
        throw new Error('Failed to bind model server');
      }

      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify({
          security: {
            auth: { selectedType: 'openai' },
            folderTrust: { enabled: true },
          },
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
        JSON.stringify({
          [wsADir]: 'TRUST_FOLDER',
          [wsBDir]: 'TRUST_FOLDER',
          [wsUDir]: 'DO_NOT_TRUST',
        }),
        { mode: 0o600 },
      );

      const token = `tok-p2-${randomUUID()}`;
      const port = await allocatePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const env: NodeJS.ProcessEnv = {
        HOME: root,
        QWEN_HOME: qwenHome,
        TMPDIR: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: 'file',
        PATH: `${binDir}:${resolve(process.execPath, '..')}:/usr/bin:/bin`,
        OPENAI_API_KEY: apiKey,
        QWEN_SESSION_PR_REFRESH_MINUTES: '60',
        QWEN_DISABLE_AUTO_TITLE: '1',
      };
      const stderrLog: string[] = [];

      const daemonArgs = [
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
        wsADir,
        '--workspace',
        wsBDir,
        '--workspace',
        wsUDir,
      ];
      const startDaemon = async () => {
        const child: ChildProcess = spawn(process.execPath, daemonArgs, {
          env,
          cwd: wsADir,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout?.resume();
        child.stderr?.on('data', (d: Buffer) =>
          stderrLog.push(d.toString('utf8')),
        );
        const daemon = {
          stop: () =>
            new Promise<void>((done) => {
              if (child.exitCode !== null || child.signalCode !== null) {
                done();
                return;
              }
              const timer = setTimeout(
                () => child.kill('SIGKILL'),
                10_000,
              ).unref();
              child.once('exit', () => {
                clearTimeout(timer);
                done();
              });
              child.kill('SIGTERM');
            }),
        };
        cleanups.push(() => daemon.stop());
        await waitFor(
          async () => {
            if (child.exitCode !== null || child.signalCode !== null) {
              throw new Error(
                `Daemon exited early (${child.exitCode}): ${stderrLog.join('')}`,
              );
            }
            try {
              const res = await fetch(
                `${baseUrl}/daemon/inbox/agent/settings`,
                {
                  headers: { authorization: `Bearer ${token}` },
                },
              );
              return res.status === 200 ? true : undefined;
            } catch {
              return undefined;
            }
          },
          30_000,
          'bundled daemon readiness',
        );
        return daemon;
      };

      const rawApi = async <T = unknown>(
        method: string,
        path: string,
      ): Promise<{ status: number; json: T }> => {
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}` },
        });
        const text = await res.text();
        return {
          status: res.status,
          json: (text ? JSON.parse(text) : undefined) as T,
        };
      };

      const daemon1 = await startDaemon();
      const client = new DaemonClient({ baseUrl, token });
      const learning = createInboxLearningClient(client);

      const caps = await rawApi<{
        workspaces: Array<{ id: string; cwd: string; trusted: boolean }>;
      }>('GET', '/capabilities');
      expect(caps.status).toBe(200);
      const wsA = caps.json.workspaces.find((w) => w.cwd === wsADir)!.id;
      const wsB = caps.json.workspaces.find((w) => w.cwd === wsBDir)!.id;
      const wsUEntry = caps.json.workspaces.find((w) => w.cwd === wsUDir)!;
      expect(wsUEntry.trusted).toBe(false);
      const wsU = wsUEntry.id;

      for (const [method, path] of [
        ['GET', 'learning/episodes'],
        ['POST', 'manage'],
      ] as const) {
        const denied = await fetch(`${baseUrl}/daemon/inbox/agent/${path}`, {
          method,
        });
        expect(denied.status).toBe(401);
      }
      const initSettings = await client.getInboxAgentSettings();
      expect(initSettings.workspaceIds).toContain(wsA);
      expect(initSettings.workspaceIds).toContain(wsB);
      expect(initSettings.workspaceIds).not.toContain(wsU);

      const polA: DaemonInboxAgentPolicy = {
        id: 'pol-a-ci',
        name: 'WS-A PR diagnosis',
        enabled: true,
        workspaceIds: [wsA],
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        instructions: '',
        mode: 'assist',
        allowedActions: [
          'create_session',
          'dispatch_playbook',
          'defer',
          'escalate_human',
        ],
        allowedPlaybooks: ['diagnose_pr_readonly'],
      };
      const polB: DaemonInboxAgentPolicy = {
        ...polA,
        id: 'pol-b-ci',
        name: 'WS-B PR diagnosis',
        workspaceIds: [wsB],
        allowedActions: ['dispatch_playbook', 'defer', 'escalate_human'],
      };

      // 1. Default learning.enabled === false -> zero episodes.json, 403 backfill/mine
      let settingsView = await client.updateInboxAgentSettings({
        revision: initSettings.revision,
        settings: {
          ...initSettings.settings,
          mode: 'assist',
          modelServiceId: initSettings.modelServiceIds[0]!,
          workspaceIds: [wsA, wsB],
          session: {
            strategy: 'new_per_case',
            allowCreate: true,
            useWorktree: false,
            archive: 'never',
            archiveDelayMinutes: 30,
          },
          policies: [polA, polB],
        },
      });
      expect(findFilesBySuffix(qwenHome, '.episodes.json')).toHaveLength(0);
      const bfReqA = { workspaceIds: [wsA], sinceDays: 30, maxSessions: 10 };
      const bfReqAB = {
        workspaceIds: [wsA, wsB],
        sinceDays: 30,
        maxSessions: 20,
      };
      await expectHttpStatus(() => learning.backfillInboxEpisodes(bfReqA), 403);
      await expectHttpStatus(
        () => learning.mineInboxProposals({ workspaceIds: [wsA] }),
        403,
      );

      settingsView = await client.updateInboxAgentSettings({
        revision: settingsView.revision,
        settings: {
          ...settingsView.settings,
          learning: {
            enabled: true,
            maxEpisodes: 2000,
            retentionDays: 90,
            minPatternSupport: 3,
            minAgreementRate: 0.8,
          },
        },
      });

      // 2. Explicit backfill + cross-workspace isolation + untrusted 403
      await expectHttpStatus(
        () =>
          learning.backfillInboxEpisodes({ ...bfReqA, workspaceIds: [wsU] }),
        403,
      );
      await expectHttpStatus(
        () => learning.listInboxEpisodes({ workspaceId: wsU }),
        403,
      );
      const bf1 = await learning.backfillInboxEpisodes(bfReqAB);
      expect(bf1.addedEpisodes).toBeGreaterThanOrEqual(1);
      const bf2 = await learning.backfillInboxEpisodes(bfReqAB);
      expect(bf2.addedEpisodes).toBe(0);
      expect(bf2.skippedDuplicates).toBeGreaterThanOrEqual(1);

      // 3. Real PR transitions -> awaiting_user -> human reject x2 -> live episodes
      const refreshPr = async (wsId: string, sessId: string, pr: number) => {
        const res = await rawApi(
          'POST',
          `/workspaces/${encodeURIComponent(wsId)}/session/${encodeURIComponent(sessId)}/prs/${pr}/refresh`,
        );
        expect(res.status).toBe(200);
      };
      await refreshPr(wsA, sessA42, 42);
      await refreshPr(wsA, sessA43, 43);
      writeFileSync(
        stateFile,
        JSON.stringify({
          'repo-a#42': 'failing',
          'repo-a#43': 'failing',
          'repo-b#42': 'failing',
        }),
      );
      await refreshPr(wsA, sessA42, 42);
      await refreshPr(wsA, sessA43, 43);

      const awaitingWsA = await waitFor(
        async () => {
          const listed = await client.listInboxCases({
            state: 'awaiting_user',
          });
          const rows = listed.items.filter(
            (c) =>
              c.workspaceId === wsA && c.decision?.action === 'create_session',
          );
          return rows.length >= 2 ? rows : undefined;
        },
        30_000,
        'two awaiting_user cases on wsA',
        async () =>
          JSON.stringify({
            cases: await client.listInboxCases(),
            modelCalls: modelCalls.length,
            stderr: stderrLog.join('').slice(-600),
          }),
      );
      for (const item of awaitingWsA.slice(0, 2)) {
        await client.decideInboxCase(item.id, {
          revision: item.revision,
          decisionId: item.decision!.id,
          choice: 'reject',
        });
      }

      const epsA = await learning.listInboxEpisodes({ workspaceId: wsA });
      const epsB = await learning.listInboxEpisodes({ workspaceId: wsB });
      expect(epsA.items.every((e) => e.workspaceId === wsA)).toBe(true);
      expect(epsB.items.every((e) => e.workspaceId === wsB)).toBe(true);
      const rejectedA = epsA.items.filter((e) => e.humanAction === 'reject');
      expect(rejectedA.length).toBeGreaterThanOrEqual(2);
      for (const ep of rejectedA) {
        expect(ep.source).toBe('live');
        expect(ep.eventKind).toBe('pr_attention');
        expect(ep.prSignals).toContain('failingCi');
        expect(ep.policyIds).toContain(polA.id);
      }

      const episodeFiles = findFilesBySuffix(qwenHome, '.episodes.json');
      expect(episodeFiles).toHaveLength(1);
      expect(statSync(episodeFiles[0]!).mode & 0o777).toBe(0o600);
      const rawEpisodes = readFileSync(episodeFiles[0]!, 'utf8');
      expect(rawEpisodes).not.toContain(apiKey);
      expect(rawEpisodes).not.toContain('SECRET_P2_ENV');
      expect(rawEpisodes).not.toContain('NEVER_LEAK_P2_ENV');
      expect(rawEpisodes).not.toContain('RAW_PR_COMMENT_BODY_NEVER_LEAK');
      expect(rawEpisodes).not.toContain('FULL_CHAT_TRANSCRIPT_NEVER_LEAK');

      // 4. Frozen S11 replay determinism, falsePositiveCount > 0, zero model calls
      const callsBeforeReplay = modelCalls.length;
      const replayReq = {
        settings: settingsView.settings as DaemonInboxAgentSettings,
        workspaceIds: [wsA],
      };
      const replay1 = await learning.replayInboxPolicy(replayReq);
      const replay2 = await learning.replayInboxPolicy(replayReq);
      expect(replay1.modeShiftCounts.toOff).toBe(0);
      const off = await learning.replayInboxPolicy({
        ...replayReq,
        settings: { ...replayReq.settings, mode: 'off' },
      });
      expect(off.modeShiftCounts.toOff).toBeGreaterThan(0);
      expect(replay1.corpusDigest).toBe(replay2.corpusDigest);
      expect(replay1.sampleCount).toBe(replay2.sampleCount);
      expect(replay1.falsePositiveCount).toBeGreaterThanOrEqual(2);
      expect(replay1.falsePositiveCount).toBe(replay2.falsePositiveCount);
      expect(modelCalls.length).toBe(callsBeforeReplay);
      await expectHttpStatus(
        () =>
          learning.replayInboxPolicy({
            settings: settingsView.settings as DaemonInboxAgentSettings,
            workspaceIds: [wsU],
          }),
        403,
      );

      // 5. S10 mine -> tighten_policy + no-escalation 403 + CAS 409/200 + rollback
      const mined = await learning.mineInboxProposals({ workspaceIds: [wsA] });
      const tighten = mined.created.find((p) => p.kind === 'tighten_policy')!;
      expect(tighten).toBeDefined();
      expect(tighten.workspaceId).toBe(wsA);
      expect(tighten.replaySummary.corpusDigest).toBeTruthy();
      expect(
        (await learning.listInboxProposals({ workspaceId: wsA })).items.some(
          (p) => p.id === tighten.id,
        ),
      ).toBe(true);
      await expectHttpStatus(
        () => learning.listInboxProposals({ workspaceId: wsU }),
        403,
      );

      const badPolicies: DaemonInboxAgentPolicy[] = [
        { ...tighten.draftPolicy!, workspaceIds: [wsA, wsU] },
        { ...tighten.draftPolicy!, workspaceIds: [wsA, wsB] },
        { ...tighten.draftPolicy!, mode: 'automatic' },
        {
          ...tighten.draftPolicy!,
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['maintain_pr'],
        },
        { ...tighten.draftPolicy!, allowedActions: ['resume_session'] },
        { ...tighten.draftPolicy!, allowedActions: ['archive_session'] },
      ];
      if (!tighten.replaySummary.id) throw new Error('Missing proposal replay');
      const confirmation = {
        settingsRevision: settingsView.revision,
        expectedReplayId: tighten.replaySummary.id,
        choice: 'accept' as const,
      };
      const accept = (
        overrides: {
          editedPolicy?: DaemonInboxAgentPolicy;
          settingsRevision?: number;
          expectedReplayId?: string;
        } = {},
      ) =>
        learning.decideInboxProposal(tighten.id, {
          ...confirmation,
          ...overrides,
        });
      for (const editedPolicy of badPolicies) {
        await expectHttpStatus(() => accept({ editedPolicy }), 403);
      }
      await expectHttpStatus(
        () => accept({ settingsRevision: settingsView.revision + 99 }),
        409,
      );
      await expectHttpStatus(
        () => accept({ expectedReplayId: replay1.id }),
        409,
      );
      const accepted = await accept();
      expect(accepted.proposal.status).toBe('accepted');
      settingsView = accepted.settingsView!;

      const rolledBack = await learning.rollbackInboxProposal(tighten.id, {
        settingsRevision: settingsView.revision,
      });
      expect(rolledBack.proposal.status).toBe('rolled_back');
      settingsView = rolledBack.settingsView;
      expect(
        settingsView.settings.policies.find((p) => p.id === polA.id),
      ).toEqual(polA);

      // Verify create_session blocked with 403 when allowCreate === false
      settingsView = await client.updateInboxAgentSettings({
        revision: settingsView.revision,
        settings: {
          ...settingsView.settings,
          session: { ...settingsView.settings.session, allowCreate: false },
        },
      });
      nextManageReply = {
        kind: 'proposal',
        operation: 'upsert_policy',
        summary: 'Try enabling create_session while allowCreate is false',
        payload: {
          policy: {
            ...polA,
            id: 'pol-try-create',
            allowedActions: ['create_session', 'defer'],
            allowedPlaybooks: [],
          },
        },
      };
      await expectHttpStatus(
        () =>
          learning.askInboxAgentManager({
            message: 'Allow create_session for wsA',
            workspaceId: wsA,
          }),
        403,
      );
      await expectHttpStatus(
        () =>
          learning.askInboxAgentManager({
            message: 'Explain untrusted workspace',
            workspaceId: wsU,
          }),
        403,
      );

      // 6. S9 experience CRUD + stale exit
      const exp1 = await learning.upsertInboxExperience({
        workspaceId: wsA,
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Inspect CI logs first',
        guidance: 'Wait for confirmation on repo-a PR failures.',
        evidenceEpisodeIds: [rejectedA[0]!.id],
      });
      expect(
        (await learning.listInboxExperience({ workspaceId: wsA })).items.map(
          (e) => e.id,
        ),
      ).toContain(exp1.id);
      expect(
        (await learning.listInboxExperience({ workspaceId: wsB })).items.map(
          (e) => e.id,
        ),
      ).not.toContain(exp1.id);
      await expectHttpStatus(
        () =>
          learning.upsertInboxExperience({
            workspaceId: wsU,
            eventKinds: ['pr_attention'],
            title: 'Blocked',
            guidance: 'Must fail',
            evidenceEpisodeIds: [rejectedA[0]!.id],
          }),
        403,
      );
      const staled = await learning.upsertInboxExperience({
        id: exp1.id,
        workspaceId: wsA,
        eventKinds: exp1.eventKinds,
        prSignals: exp1.prSignals,
        title: exp1.title,
        guidance: exp1.guidance,
        evidenceEpisodeIds: exp1.evidenceEpisodeIds,
        status: 'stale',
      });
      expect(staled.status).toBe('stale');
      expect(
        (
          await learning.listInboxExperience({
            workspaceId: wsA,
            status: 'active',
          })
        ).items,
      ).toHaveLength(0);
      const expTemp = await learning.upsertInboxExperience({
        workspaceId: wsA,
        eventKinds: ['turn_errored'],
        title: 'Temporary note',
        guidance: 'To be deleted',
        evidenceEpisodeIds: [rejectedA[0]!.id],
      });
      expect(await learning.deleteInboxExperience(expTemp.id)).toEqual({
        deleted: true,
      });

      // 7. S12 /manage grounded answer + two-phase proposal -> /manage/apply CAS 409/200/409
      nextManageReply = {
        kind: 'answer',
        answer: 'Operators rejected diagnosis on repo-a under pol-a-ci.',
        citations: {
          caseIds: [awaitingWsA[0]!.id, 'non-existent-case'],
          episodeIds: [rejectedA[0]!.id],
          policyIds: [polA.id],
        },
      };
      const ans = await learning.askInboxAgentManager({
        message: 'Why was repo-a PR #42 rejected?',
        workspaceId: wsA,
      });
      expect(ans).toEqual({
        kind: 'answer',
        answer: 'Operators rejected diagnosis on repo-a under pol-a-ci.',
        citations: {
          caseIds: [awaitingWsA[0]!.id],
          episodeIds: [rejectedA[0]!.id],
          policyIds: [polA.id],
        },
      });

      nextManageReply = {
        kind: 'proposal',
        operation: 'patch_mode',
        summary: 'Switch Inbox Agent to observe mode',
        payload: { mode: 'observe' },
      };
      await expectHttpStatus(
        () =>
          learning.askInboxAgentManager({
            message: 'Switch global mode to observe',
            workspaceId: wsA,
          }),
        403,
      );
      const propRes = await learning.askInboxAgentManager({
        message: 'Switch global mode to observe',
      });
      expect(propRes.kind).toBe('proposal');
      if (propRes.kind !== 'proposal') throw new Error('Expected proposal');
      expect(propRes.proposal.replayReport).toBeDefined();
      expect((await client.getInboxAgentSettings()).settings.mode).toBe(
        'assist',
      );
      await expectHttpStatus(
        () =>
          learning.applyInboxAgentProposal({
            proposalId: propRes.proposal.id,
            settingsRevision: propRes.proposal.settingsRevision + 1,
          }),
        409,
      );
      const applied = await learning.applyInboxAgentProposal({
        proposalId: propRes.proposal.id,
        settingsRevision: propRes.proposal.settingsRevision,
      });
      expect(applied.applied).toBe(true);
      expect(applied.settingsView?.settings.mode).toBe('observe');
      await expectHttpStatus(
        () =>
          learning.applyInboxAgentProposal({
            proposalId: propRes.proposal.id,
            settingsRevision: applied.settingsView!.revision,
          }),
        409,
      );

      // 8. Same-port restart persistence + scoped DELETE /learning/episodes
      const listIds = async (
        target: ReturnType<typeof createInboxLearningClient>,
        wsId: string,
      ) => ({
        eps: (await target.listInboxEpisodes({ workspaceId: wsId })).items.map(
          (e) => e.id,
        ),
        exp: (
          await target.listInboxExperience({ workspaceId: wsId })
        ).items.map((e) => e.id),
        props: (
          await target.listInboxProposals({ workspaceId: wsId })
        ).items.map((p) => `${p.id}:${p.status}`),
      });

      const preRestart = await listIds(learning, wsA);
      await daemon1.stop();
      const daemon2 = await startDaemon();
      const client2 = new DaemonClient({ baseUrl, token });
      const learning2 = createInboxLearningClient(client2);

      expect(await listIds(learning2, wsA)).toEqual(preRestart);
      expect((await client2.getInboxAgentSettings()).settings.mode).toBe(
        'observe',
      );

      const clearedB = await learning2.clearInboxEpisodes({ workspaceId: wsB });
      expect(clearedB.deletedCount).toBeGreaterThanOrEqual(1);
      expect(
        (await learning2.listInboxEpisodes({ workspaceId: wsB })).items,
      ).toHaveLength(0);
      expect((await listIds(learning2, wsA)).eps).toEqual(preRestart.eps);
      const current = await client2.getInboxAgentSettings();
      await client2.updateInboxAgentSettings({
        revision: current.revision,
        settings: {
          ...current.settings,
          workspaceIds: [wsB],
          policies: [polB],
        },
      });
      await expectHttpStatus(
        () => learning2.listInboxEpisodes({ workspaceId: wsA }),
        403,
      );
      await expectHttpStatus(
        () => learning2.listInboxExperience({ workspaceId: wsA }),
        403,
      );
      expect((await learning2.listInboxEpisodes({})).items).toEqual([]);
      await daemon2.stop();
    }, 120_000);
  },
);
