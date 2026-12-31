/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen serve` real end-to-end verification for the on-demand PR Review Guide
 * routes: spawns the bundled daemon against an isolated HOME/QWEN_RUNTIME_DIR,
 * a real git workspace, a fake `gh` CLI fixture, and a loopback OpenAI server
 * so generation, normalization, disk caching, single-flight coalescing, and
 * workspace boundaries all run without external network access.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN =
  process.env['TEST_CLI_PATH'] ??
  path.resolve(__dirname, '../../packages/cli/dist/index.js');
const TOKEN = 'integration-review-guide-token';
const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
const SHA3 = '3'.repeat(40);
const SHA4 = '4'.repeat(40);
const SHA5 = '5'.repeat(40);
const SHA6 = '6'.repeat(40);
const SHA7 = '7'.repeat(40);
const SHA8 = '8'.repeat(40);
const SHA9 = '9'.repeat(40);
const BASE_SHA = '0'.repeat(40);

const GUIDE_CONTENT = JSON.stringify({
  summary: 'Adds an end-to-end\nPR review guide feature.',
  stops: [
    {
      id: 'core-logic',
      title: 'Core feature implementation',
      summary: 'Implements feature logic and route wiring.',
      files: [
        { path: 'packages/core/src/feature.ts', note: 'Core feature' },
        { path: 'packages/serve/src/route.ts', note: 'Route wiring' },
      ],
      changes: ['Add feature function', 'Register route'],
      lookClosely: {
        kind: 'contract',
        note: 'Confirm coverage fallback includes docs.',
      },
      questions: ['Are mechanical files folded out of stops?'],
    },
  ],
  mechanicalFiles: [],
});

const FILES_JSON = JSON.stringify([
  {
    filename: 'packages/core/src/feature.ts',
    status: 'modified',
    additions: 40,
    deletions: 5,
    patch: '@@ -1,5 +1,30 @@\n+export function feature() { return 1; }\n',
  },
  {
    filename: 'packages/serve/src/route.ts',
    status: 'added',
    additions: 100,
    deletions: 0,
    patch: '@@ -0,0 +1,10 @@\n+export function registerRoute() {}\n',
  },
  {
    filename: 'pnpm-lock.yaml',
    status: 'modified',
    additions: 200,
    deletions: 180,
    patch: 'lockfile patch content',
  },
  {
    filename: 'docs/README.md',
    status: 'modified',
    additions: 3,
    deletions: 1,
    patch: '@@ -1,1 +1,2 @@\n+Guide docs',
  },
]);

function prMeta(number: number, sha: string, changedFiles = 4): string {
  return JSON.stringify({
    number,
    title: 'feat: add PR review guide end to end',
    body: 'Adds on-demand review guide.',
    html_url: `https://github.com/acme/demo/pull/${number}`,
    user: { login: 'alice' },
    head: { ref: 'feat/guide', sha },
    base: { ref: 'main', sha: BASE_SHA },
    changed_files: changedFiles,
  });
}

function prView(number: number): string {
  return JSON.stringify({
    number,
    url: `https://github.com/acme/demo/pull/${number}`,
    state: 'OPEN',
  });
}

function buildDaemonEnv(
  root: string,
  binDir: string,
  modelBaseUrl: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('QWEN_SERVE_')) delete env[key];
  }
  for (const key of [
    'TEST_CLI_PATH',
    'QWEN_RUNTIME_DIR',
    'QWEN_HOME',
    'HOME',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_MODEL',
    'QWEN_MODEL',
    'GH_HOST',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
  ]) {
    delete env[key];
  }
  env.HOME = path.join(root, 'home');
  env.QWEN_HOME = path.join(env.HOME, '.qwen');
  env.QWEN_RUNTIME_DIR = env.HOME;
  env.PATH = `${binDir}:${process.env['PATH'] ?? ''}`;
  env.OPENAI_API_KEY = 'fake-key';
  env.OPENAI_BASE_URL = modelBaseUrl;
  env.OPENAI_MODEL = 'fake-review-model';
  env.QWEN_MODEL = 'fake-review-model';
  env.NO_PROXY = '127.0.0.1,localhost';
  env.QWEN_SANDBOX = 'false';
  return env;
}

function spawnDaemon(
  workspace: string,
  env: NodeJS.ProcessEnv,
): Promise<{ child: ChildProcess; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        CLI_BIN,
        'serve',
        '--port',
        '0',
        '--token',
        TOKEN,
        '--hostname',
        '127.0.0.1',
        '--workspace',
        workspace,
        '--no-open',
        '--no-load-admission',
        '--initialize-timeout-ms',
        '60000',
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`daemon boot timeout: ${stderr}`));
    }, 45_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = stdout.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve({
          child,
          baseUrl: `http://127.0.0.1:${match[1]}`,
        });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`daemon exited (${code}): ${stderr}`));
    });
  });
}

describe('qwen serve — PR review guide real end-to-end', () => {
  let root = '';
  let workspace = '';
  let fixturesDir = '';
  let ghLog = '';
  let fakeServer: FakeOpenAIServer;
  let daemon: ChildProcess | null = null;
  let baseUrl = '';
  let modelDelayMs = 0;

  const api = async (
    method: string,
    route: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { raw: text };
    }
    return { status: res.status, body: parsed };
  };

  let wsSelector = '';

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-review-guide-e2e-'));
    workspace = path.join(root, 'repo');
    fixturesDir = path.join(root, 'fixtures');
    const homeDir = path.join(root, 'home');
    const qwenHome = path.join(homeDir, '.qwen');
    const binDir = path.join(root, 'bin');
    for (const dir of [workspace, fixturesDir, qwenHome, binDir]) {
      mkdirSync(dir, { recursive: true });
    }
    wsSelector = encodeURIComponent(workspace);

    execFileSync('git', ['init', '-b', 'main'], { cwd: workspace });
    execFileSync('git', ['config', 'user.email', 'e2e@example.com'], {
      cwd: workspace,
    });
    execFileSync('git', ['config', 'user.name', 'E2E'], { cwd: workspace });
    writeFileSync(path.join(workspace, 'README.md'), '# demo\n');
    execFileSync('git', ['add', '.'], { cwd: workspace });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace });
    execFileSync(
      'git',
      ['remote', 'add', 'origin', 'https://github.com/acme/demo.git'],
      { cwd: workspace },
    );

    const filesPath = path.join(fixturesDir, 'files.json');
    writeFileSync(filesPath, FILES_JSON);
    writeFileSync(path.join(fixturesDir, 'meta-42.json'), prMeta(42, SHA1));
    writeFileSync(path.join(fixturesDir, 'meta-43.json'), prMeta(43, SHA3));
    writeFileSync(path.join(fixturesDir, 'meta-44-a.json'), prMeta(44, SHA4));
    writeFileSync(path.join(fixturesDir, 'meta-44-b.json'), prMeta(44, SHA5));
    writeFileSync(path.join(fixturesDir, 'meta-45-a.json'), prMeta(45, SHA6));
    writeFileSync(path.join(fixturesDir, 'meta-45-b.json'), prMeta(45, SHA7));
    writeFileSync(
      path.join(fixturesDir, 'meta-46-a.json'),
      prMeta(46, SHA8, 101),
    );
    writeFileSync(
      path.join(fixturesDir, 'meta-46-b.json'),
      prMeta(46, SHA9, 89),
    );
    writeFileSync(
      path.join(fixturesDir, 'files-46-p1.json'),
      JSON.stringify(
        Array.from({ length: 100 }, (_, index) => ({
          filename: `p1-46-${index}.ts`,
          status: 'modified',
          additions: 1,
          deletions: 0,
          blob_url: `https://github.com/acme/demo/blob/${SHA8}/p1-46-${index}.ts`,
        })),
      ),
    );
    writeFileSync(path.join(fixturesDir, 'files-46-p2.json'), '[]');
    writeFileSync(
      path.join(fixturesDir, 'files-45-p1.json'),
      JSON.stringify(
        Array.from({ length: 100 }, (_, index) => ({
          filename: `p1-${index}.ts`,
          status: 'modified',
          additions: 1,
          deletions: 0,
          blob_url: `https://github.com/acme/demo/blob/${SHA6}/p1-${index}.ts`,
        })),
      ),
    );
    writeFileSync(
      path.join(fixturesDir, 'files-45-p2.json'),
      JSON.stringify([
        {
          filename: 'deleted-45.ts',
          status: 'removed',
          additions: 0,
          deletions: 5,
        },
      ]),
    );
    writeFileSync(path.join(fixturesDir, 'view-42.json'), prView(42));
    writeFileSync(path.join(fixturesDir, 'view-43.json'), prView(43));
    writeFileSync(path.join(fixturesDir, 'view-44.json'), prView(44));
    writeFileSync(path.join(fixturesDir, 'view-45.json'), prView(45));
    writeFileSync(path.join(fixturesDir, 'view-46.json'), prView(46));
    const meta44CounterPath = path.join(fixturesDir, 'meta-44-count.txt');
    const meta45CounterPath = path.join(fixturesDir, 'meta-45-count.txt');
    const meta46CounterPath = path.join(fixturesDir, 'meta-46-count.txt');

    ghLog = path.join(fixturesDir, 'gh-calls.log');
    const ghScript = `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(ghLog)}, process.argv.slice(2).join(' ') + '\\n');
const fixtures = ${JSON.stringify(fixturesDir)};
const read = (name) => process.stdout.write(fs.readFileSync(require('node:path').join(fixtures, name), 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'pr' && args[1] === 'view') {
  if (args[2] === '42' || args[2] === '43' || args[2] === '44' || args[2] === '45' || args[2] === '46') { read('view-' + args[2] + '.json'); process.exit(0); }
}
if (args[0] === 'api') {
  for (const arg of args) {
    if (arg === 'repos/acme/demo/pulls/44') {
      const counterPath = ${JSON.stringify(meta44CounterPath)};
      const count = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, 'utf8')) || 0 : 0;
      fs.writeFileSync(counterPath, String(count + 1));
      read(count === 0 ? 'meta-44-a.json' : 'meta-44-b.json');
      process.exit(0);
    }
    if (arg === 'repos/acme/demo/pulls/45') {
      const counterPath = ${JSON.stringify(meta45CounterPath)};
      const count = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, 'utf8')) || 0 : 0;
      fs.writeFileSync(counterPath, String(count + 1));
      read(count === 0 ? 'meta-45-a.json' : 'meta-45-b.json');
      process.exit(0);
    }
    if (arg === 'repos/acme/demo/pulls/46') {
      const counterPath = ${JSON.stringify(meta46CounterPath)};
      const count = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, 'utf8')) || 0 : 0;
      fs.writeFileSync(counterPath, String(count + 1));
      read(count === 0 ? 'meta-46-a.json' : 'meta-46-b.json');
      process.exit(0);
    }
    if (arg === 'repos/acme/demo/pulls/42' || arg === 'repos/acme/demo/pulls/43') {
      read('meta-' + arg.slice(-2) + '.json');
      process.exit(0);
    }
    if (arg.startsWith('repos/acme/demo/pulls/45/files')) {
      const pageMatch = arg.match(/[?&]page=(\\d+)/);
      read(pageMatch && pageMatch[1] !== '1' ? 'files-45-p2.json' : 'files-45-p1.json');
      process.exit(0);
    }
    if (arg.startsWith('repos/acme/demo/pulls/46/files')) {
      const pageMatch = arg.match(/[?&]page=(\\d+)/);
      read(pageMatch && pageMatch[1] !== '1' ? 'files-46-p2.json' : 'files-46-p1.json');
      process.exit(0);
    }
    if (arg.startsWith('repos/acme/demo/pulls/42/files') || arg.startsWith('repos/acme/demo/pulls/43/files') || arg.startsWith('repos/acme/demo/pulls/44/files')) {
      read('files.json');
      process.exit(0);
    }
  }
}
process.stderr.write('fake gh unsupported: ' + args.join(' ') + '\\n');
process.exit(1);
`;
    const ghPath = path.join(binDir, 'gh');
    writeFileSync(ghPath, ghScript);
    chmodSync(ghPath, 0o755);

    fakeServer = await startFakeOpenAIServer(async () => {
      if (modelDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, modelDelayMs));
      }
      return { content: GUIDE_CONTENT };
    });

    writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'fake-review-model' },
        modelProviders: {
          openai: [
            {
              id: 'fake-review-model',
              name: 'Fake Review Model',
              baseUrl: fakeServer.baseUrl,
              envKey: 'OPENAI_API_KEY',
              generationConfig: { contextWindowSize: 200000 },
            },
          ],
        },
      }),
    );

    const started = await spawnDaemon(
      workspace,
      buildDaemonEnv(root, binDir, fakeServer.baseUrl),
    );
    daemon = started.child;
    baseUrl = started.baseUrl;
  }, 60_000);

  afterAll(async () => {
    if (daemon && daemon.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            daemon?.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 5000);
        daemon?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        daemon?.kill('SIGTERM');
      });
    }
    try {
      await fakeServer?.close();
    } catch {
      // ignore
    }
    if (root) rmSync(root, { recursive: true, force: true });
  }, 20_000);

  it('advertises conditional capability and serves empty, generated, cached, and stale guides', async () => {
    const caps = await api('GET', '/capabilities');
    expect(caps.body['features']).toContain('workspace_github_pr_review_guide');

    const empty = await api(
      'GET',
      `/workspaces/${wsSelector}/github/prs/42/review-guide?repo=acme/demo&headSha=${SHA1}`,
    );
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({
      status: 'empty',
      cached: false,
      guide: null,
      currentHeadSha: SHA1,
    });
    expect(fakeServer.requests).toHaveLength(0);
    expect(existsSync(ghLog)).toBe(false);

    const generated = await api(
      'POST',
      `/workspaces/${wsSelector}/github/prs/42/review-guide`,
      {},
    );
    expect(generated.status).toBe(200);
    expect(generated.body).toMatchObject({
      status: 'ready',
      cached: false,
      currentHeadSha: SHA1,
    });
    const guide = generated.body['guide'] as {
      headSha: string;
      summary: string;
      totalFiles: number;
      stops: Array<{
        id: string;
        files: Array<{ path: string }>;
        lookClosely?: { kind: string };
      }>;
      mechanicalFiles: Array<{ path: string; reason: string }>;
    };
    expect(guide.headSha).toBe(SHA1);
    expect(guide.summary).toBe('Adds an end-to-end PR review guide feature.');
    expect(guide.totalFiles).toBe(4);
    expect(guide.stops).toHaveLength(2);
    expect(guide.stops[0]?.id).toBe('core-logic');
    expect(guide.stops[0]?.lookClosely?.kind).toBe('contract');
    expect(guide.stops[1]?.id).toBe('other-changes');
    expect(guide.stops[1]?.files[0]?.path).toBe('docs/README.md');
    expect(guide.mechanicalFiles).toEqual([
      {
        path: 'pnpm-lock.yaml',
        status: 'modified',
        additions: 200,
        deletions: 180,
        reason: 'lockfile',
      },
    ]);
    expect(fakeServer.requests).toHaveLength(1);
  }, 60_000);

  it('reuses the disk cache and regenerates when headSha advances', async () => {
    const cacheDir = path.join(root, 'home', 'serve', 'pr-review-guides');
    const cacheFiles = existsSync(cacheDir)
      ? readdirSync(cacheDir).filter((f) => f.endsWith('.json'))
      : [];
    expect(cacheFiles).toHaveLength(1);
    const record = JSON.parse(
      readFileSync(path.join(cacheDir, cacheFiles[0]!), 'utf8'),
    ) as { latestHeadSha: string; guides: Record<string, unknown> };
    expect(record.latestHeadSha).toBe(SHA1);
    expect(record.guides[SHA1]).toBeDefined();

    const hit = await api(
      'GET',
      `/workspaces/${wsSelector}/github/prs/42/review-guide?repo=acme/demo&headSha=${SHA1}`,
    );
    expect(hit.body).toMatchObject({
      status: 'ready',
      stale: false,
      cached: true,
    });
    const cachedPost = await api(
      'POST',
      `/workspaces/${wsSelector}/github/prs/42/review-guide`,
      {},
    );
    expect(cachedPost.body).toMatchObject({ status: 'ready', cached: true });
    expect(fakeServer.requests).toHaveLength(1);

    writeFileSync(path.join(fixturesDir, 'meta-42.json'), prMeta(42, SHA2));
    const stale = await api(
      'GET',
      `/workspaces/${wsSelector}/github/prs/42/review-guide?repo=acme/demo&headSha=${SHA2}`,
    );
    expect(stale.body).toMatchObject({
      status: 'stale',
      stale: true,
      currentHeadSha: SHA2,
    });
    expect((stale.body['guide'] as { headSha: string }).headSha).toBe(SHA1);

    const regenerated = await api(
      'POST',
      `/workspaces/${wsSelector}/github/prs/42/review-guide`,
      {},
    );
    expect(regenerated.body).toMatchObject({
      status: 'ready',
      currentHeadSha: SHA2,
    });
    expect((regenerated.body['guide'] as { headSha: string }).headSha).toBe(
      SHA2,
    );
    expect(fakeServer.requests).toHaveLength(2);

    const forced = await api(
      'POST',
      `/workspaces/${wsSelector}/github/prs/42/review-guide`,
      { force: true },
    );
    expect(forced.body).toMatchObject({
      status: 'ready',
      currentHeadSha: SHA2,
    });
    expect(fakeServer.requests).toHaveLength(3);
  }, 60_000);

  it('coalesces concurrent generations for the same head and enforces workspace boundaries', async () => {
    modelDelayMs = 1200;
    const before = fakeServer.requests.length;
    const results = await Promise.all([
      api('POST', `/workspaces/${wsSelector}/github/prs/43/review-guide`, {}),
      api('POST', `/workspaces/${wsSelector}/github/prs/43/review-guide`, {}),
      api('POST', `/workspaces/${wsSelector}/github/prs/43/review-guide`, {}),
    ]);
    modelDelayMs = 0;
    for (const result of results) {
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        status: 'ready',
        currentHeadSha: SHA3,
      });
    }
    expect(fakeServer.requests.length - before).toBe(1);

    const unknownWs = await api(
      'GET',
      `/workspaces/${encodeURIComponent(path.join(root, 'missing-ws'))}/github/prs/42/review-guide`,
    );
    expect(unknownWs.status).toBe(400);
    expect(unknownWs.body['code']).toBe('workspace_mismatch');

    const outsideCwd = await api(
      'GET',
      `/workspaces/${wsSelector}/github/prs/42/review-guide?cwd=${encodeURIComponent(tmpdir())}`,
    );
    expect(outsideCwd.status).toBe(400);
    expect(outsideCwd.body['error']).toBe('invalid_cwd');
  }, 60_000);

  it('stops before the model when the PR head advances between metadata and file fetch, then succeeds on retry', async () => {
    const before = fakeServer.requests.length;
    const first = await api(
      'POST',
      `/workspaces/${wsSelector}/github/prs/44/review-guide`,
      {},
    );
    expect(first.status).toBe(409);
    expect(first.body['code']).toBe('review_guide_head_mismatch');
    expect(fakeServer.requests.length).toBe(before);

    const emptyAfterMismatch = await api(
      'GET',
      `/workspaces/${wsSelector}/github/prs/44/review-guide?repo=acme/demo&headSha=${SHA4}`,
    );
    expect(emptyAfterMismatch.body).toMatchObject({
      status: 'empty',
      guide: null,
    });

    const retry = await api(
      'POST',
      `/workspaces/${wsSelector}/github/prs/44/review-guide`,
      {},
    );
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({
      status: 'ready',
      currentHeadSha: SHA5,
    });
    expect((retry.body['guide'] as { headSha: string }).headSha).toBe(SHA5);
    expect(fakeServer.requests.length).toBe(before + 1);
  }, 60_000);

  it('stops before the model when a later file page cannot confirm its commit and the head advanced', async () => {
    const before = fakeServer.requests.length;
    const res = await api(
      'POST',
      `/workspaces/${wsSelector}/github/prs/45/review-guide`,
      {},
    );
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('review_guide_head_mismatch');
    expect(fakeServer.requests.length).toBe(before);

    const cached = await api(
      'GET',
      `/workspaces/${wsSelector}/github/prs/45/review-guide?repo=acme/demo&headSha=${SHA6}`,
    );
    expect(cached.body).toMatchObject({ status: 'empty', guide: null });
  }, 60_000);

  it('stops before the model when an empty trailing page conflicts with changedFilesHint and the head advanced', async () => {
    const before = fakeServer.requests.length;
    const res = await api(
      'POST',
      `/workspaces/${wsSelector}/github/prs/46/review-guide`,
      {},
    );
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('review_guide_head_mismatch');
    expect(fakeServer.requests.length).toBe(before);

    const cached = await api(
      'GET',
      `/workspaces/${wsSelector}/github/prs/46/review-guide?repo=acme/demo&headSha=${SHA8}`,
    );
    expect(cached.body).toMatchObject({ status: 'empty', guide: null });
  }, 60_000);
});
