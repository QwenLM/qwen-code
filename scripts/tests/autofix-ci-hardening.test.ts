/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  runCleanup,
  runPrepare,
  runPublish,
  runReconcile,
} from '../../packages/serve/src/support/commands/autofix-ci/lifecycle.js';
import {
  probeCommand,
  runProbe,
  runRerunCi,
} from '../../packages/serve/src/support/commands/autofix-ci/probe.js';
import {
  GitHubActionsCiProvider,
  type CiGuardProvider,
} from '../../packages/serve/src/support/commands/autofix-ci/provider.js';
import { withCiRefusalHandler } from '../../packages/serve/src/support/commands/autofix-ci/refusal.js';
import {
  classifyInfraFailure,
  computeFailureSignature,
  detectAddedTestSkips,
  evaluateDiffGuardrails,
  extractFailureLocus,
  isSafeCustomRegex,
  matchGlobPath,
  stripAutofixCiMarkers,
} from '../../packages/serve/src/support/commands/autofix-ci/signature.js';
import {
  autofixCiPaths,
  isOperatorCiGuardEnabledLockedOff,
  isValidGitRefName,
  loadCiGuardConfig,
  readCiState,
  resolveGitHubRepo,
  resolveWorkspaceRoot,
} from '../../packages/serve/src/support/commands/autofix-ci/state.js';
import { AutofixCiTool } from '../../packages/core/src/tools/autofix-ci.js';
import { ToolErrorType } from '../../packages/core/src/tools/tool-error.js';
import { registerAutofixCiRoutes } from '../../packages/serve/src/routes/autofix-ci.js';
import { resolveDaemonTelemetryRoute } from '../../packages/serve/src/server/telemetry.js';
import {
  formatEventDetailChip,
  formatEventHeadline,
} from '../../packages/web-shell/client/components/event-inbox/event-inbox-presentation.js';
import {
  applyAckToEngineState,
  createInitialEventInboxEngineState,
  matchesSearchQuery,
  reconcileEventInbox,
} from '../../packages/web-shell/client/components/event-inbox/event-inbox-model.js';

const ADD = 'export const add = (a, b) => a + b;\n';
const SUB = 'export const add = (a, b) => a - b;\n';
const REPO = { repo: 'acme/demo', branch: 'main' } as const;
const GITHUB_URL = 'https://github.com/acme/demo.git';
const CALC_CHECK =
  "node -e \"process.exit(require('fs').readFileSync('calc.js','utf8').includes('a + b')?0:1)\"";
const roots: string[] = [];

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeCalc(dir: string, src: string, msg: string): string {
  writeFileSync(join(dir, 'calc.js'), src);
  gitIn(dir, 'add', 'calc.js');
  gitIn(dir, 'commit', '-m', msg);
  return gitIn(dir, 'rev-parse', 'HEAD');
}

function setupRepo() {
  const root = mkdtempSync(join(tmpdir(), 'autofix-ci-hardening-'));
  roots.push(root);
  const bareDir = join(root, 'origin.git');
  const cloneDir = join(root, 'work');
  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'ignore' });
  gitIn(cloneDir, 'config', 'core.hooksPath', '/dev/null');
  gitIn(cloneDir, 'config', 'user.email', 'dev@example.com');
  gitIn(cloneDir, 'config', 'user.name', 'Dev');
  gitIn(cloneDir, 'checkout', '-b', 'main');
  mkdirSync(join(cloneDir, '.qwen'), { recursive: true });
  writeFileSync(
    join(cloneDir, '.qwen', 'settings.json'),
    JSON.stringify({ ciGuard: { enabled: true } }),
  );
  writeCalc(cloneDir, ADD, 'initial green');
  const brokenSha = writeCalc(cloneDir, SUB, 'break add');
  gitIn(cloneDir, 'push', '-u', 'origin', 'main');
  gitIn(cloneDir, 'remote', 'set-url', 'origin', GITHUB_URL);
  gitIn(cloneDir, 'config', `url.${bareDir}.insteadOf`, GITHUB_URL);
  return { root, bareDir, cloneDir, brokenSha };
}

function makeProvider(
  brokenSha: string,
  over: Partial<CiGuardProvider> = {},
): CiGuardProvider {
  return {
    getDefaultBranch: async () => 'main',
    getBranchTipSha: async () => brokenSha,
    listBranchRuns: async () => [
      {
        id: 501,
        name: 'CI',
        headBranch: 'main',
        headSha: brokenSha,
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        runAttempt: 1,
        htmlUrl: 'https://github.com/acme/demo/actions/runs/501',
        createdAt: '2026-12-19T03:00:00Z',
        updatedAt: '2026-12-19T03:00:00Z',
      },
    ],
    listRunJobs: async () => [
      {
        id: 5011,
        name: 'unit',
        status: 'completed',
        conclusion: 'failure',
        htmlUrl: 'https://x/5011',
        steps: [
          {
            name: 'Run tests',
            status: 'completed',
            conclusion: 'failure',
            number: 1,
          },
        ],
      },
    ],
    fetchJobLog: async () => 'unit\tFAIL src/calc.test.ts > adds',
    listOpenPrs: async () => [],
    rerunFailedJobs: async () => undefined,
    createDraftPr: async () => ({
      number: 77,
      url: 'https://github.com/acme/demo/pull/77',
    }),
    commentAndClosePr: async () => undefined,
    ...over,
  };
}

const diffFor = (file: string, lines: string[]) =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    '',
  ].join('\n');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('autofix-ci scanner and classifier hardening', () => {
  it('catches destructured context skip calls, keeps reads benign, and stays linear on & chains', () => {
    for (const lines of [
      ['test("x", ({ skip }) => {', '  skip("flaky");', '});'],
      ['test("x", ({ skip: s }) => {', '  s("flaky");', '});'],
      ['test("x", ({ todo }) => {', '  todo("flaky");', '});'],
    ]) {
      expect(detectAddedTestSkips(diffFor('src/a.test.ts', lines))).toEqual([
        'js_ts_test_skip',
      ]);
    }
    for (const [file, lines] of [
      ['src/a.test.tsx', ['const el = <Foo skip={skip} />;']],
      ['src/a.test.ts', ['for (const it of items) { if (it.skip) {} }']],
      ['src/a.test.ts', ['if (it.skip) {}']],
    ] as const) {
      expect(detectAddedTestSkips(diffFor(file, [...lines]))).toEqual([]);
    }
    expect(
      detectAddedTestSkips(
        diffFor('src/a.test.ts', ["it('x', (t) => { (t as any).skip(); });"]),
      ),
    ).toEqual(['js_ts_test_skip']);
    expect(
      detectAddedTestSkips(
        diffFor('src/a.test.ts', ["it['fixme']('a', () => {})"]),
      ),
    ).toEqual(['js_ts_test_skip']);
    expect(
      detectAddedTestSkips(
        diffFor('src/a.test.ts', [
          'const options = { skip: 3 }; page(options);',
        ]),
      ),
    ).toEqual([]);
    expect(
      detectAddedTestSkips(
        diffFor('src/a.test.ts', [
          'const check = test;',
          'for (const check of rows) {',
          '  row(check);',
          '}',
          'check.skip(10);',
        ]),
      ),
    ).toEqual(['js_ts_test_skip']);
    for (const source of [
      "import * as v from 'vitest';\nv.it.skip('x', () => {});",
      "const v = require('vitest');\nv.it.skip('x', () => {});",
      "let v;\nv = require('vitest');\nv.it.skip('x', () => {});",
      "const { skip: s } = require('vitest');\ns('x', () => {});",
      "import * as v from 'vitest';\nconst { skip: s } = v;\ns('x', () => {});",
      "const { it: { skip: s } } = require('vitest');\ns('x', () => {});",
      "import * as v from 'vitest';\nconst { it: { skip } } = v;\nskip('x', () => {});",
      "const s = require('vitest').it.skip;\ns('x', () => {});",
      "const v = await import('vitest');\nconst s = v.it.skip;\ns('x', () => {});",
      "const s = it['sk' + 'ip'];\ns('x', () => {});",
      "const c = 'o';\nit['t' + c + 'd' + c]('x', () => {});",
      "const desc = { value: true };\nconst opts = Object.defineProperty({}, 'skip', desc);\ntest('x', opts, () => {});",
      "const opts = Object.defineProperty({}, 'skip', { value: true, ...{ writable: false } });\ntest('x', opts, () => {});",
      "const opts = Object.defineProperty({}, 'skip', { ...{ value: false }, value: true });\ntest('x', opts, () => {});",
      "const opts = Object.defineProperty({}, 'skip', { get value() { return true; } });\ntest('x', opts, () => {});",
      "const opts = Object.defineProperties({}, { skip: { value: true }, todo: { value: false } });\ntest('x', opts, () => {});",
      "const opts = Object.defineProperties({}, { skip: { value: true } });\ntest('x', opts, () => {});",
      "const descriptors = { skip: { value: true } };\nconst opts = Object.defineProperties({}, { ...descriptors });\ntest('x', opts, () => {});",
      "const key = 'sk' + 'ip';\nconst opts = { [key]: true };\nconst alias = opts;\ntest('x', alias[key], () => {});",
      "let a, b;\na = b;\nb = a;\na();\nconst { it: { skip } } = require('vitest');\nskip('x', () => {});",
      "const loop = loop;\ntest('a', { skip: loop }, () => {});\nconst { it: { skip } } = require('vitest');\nskip('x', () => {});",
    ]) {
      expect(
        detectAddedTestSkips(diffFor('src/a.test.ts', source.split('\n'))),
      ).toEqual(['js_ts_test_skip']);
    }
    for (const source of [
      "const opts = Object.defineProperty({}, 'skip', { value: false });\ntest('x', opts, () => {});",
      "const opts = Object.defineProperties({}, { skip: { value: false } });\ntest('x', opts, () => {});",
      "const opts = Object.defineProperty({}, 'skip', { value: true, ...{ value: false } });\ntest('x', opts, () => {});",
    ]) {
      expect(
        detectAddedTestSkips(diffFor('src/a.test.ts', source.split('\n'))),
      ).toEqual([]);
    }
    const hostile = 'const check = 0 && ' + '&'.repeat(60) + '|';
    const started = performance.now();
    expect(detectAddedTestSkips(diffFor('src/a.test.ts', [hostile]))).toEqual(
      [],
    );
    expect(performance.now() - started).toBeLessThan(1000);
    const doubled = ['const a0 = "s";'];
    for (let i = 1; i <= 22; i++) {
      doubled.push(`const a${i} = a${i - 1} + a${i - 1};`);
    }
    doubled.push("it[a22]('x', () => {});");
    const concatStarted = performance.now();
    expect(detectAddedTestSkips(diffFor('src/a.test.ts', doubled))).toEqual([]);
    expect(performance.now() - concatStarted).toBeLessThan(1000);
  });

  it('matches ECMAScript whitespace/escapes and normalizes short custom-pattern lines', () => {
    expect(
      classifyInfraFailure('fail\u00a0here', ['fail\\s+here']).isInfra,
    ).toBe(true);
    expect(
      classifyInfraFailure('fail\u3000here', ['fail\\s+here']).isInfra,
    ).toBe(true);
    expect(isSafeCustomRegex('x\\cAy')).toBe(false);
    expect(isSafeCustomRegex('[\\1]x')).toBe(false);
    expect(isSafeCustomRegex('a\\.b')).toBe(true);
    expect(
      classifyInfraFailure('Unit\tBuild failed here', ['^Build failed'])
        .isInfra,
    ).toBe(true);
    expect(
      classifyInfraFailure('2026-12-19T00:00:00Z Build failed here', [
        '^Build failed',
      ]).isInfra,
    ).toBe(true);
    expect(
      classifyInfraFailure('Build passed OK', ['^Build failed']).isInfra,
    ).toBe(false);
    expect([
      isSafeCustomRegex('timed out|timeout'),
      isSafeCustomRegex('error(?= during container setup)'),
      isSafeCustomRegex('.{20}'),
      isSafeCustomRegex('[^\n]{10,}'),
      isSafeCustomRegex('a'.repeat(130)),
    ]).toEqual([true, true, false, false, true]);
    expect(
      classifyInfraFailure('FAIL src/math.test.ts > adds numbers correctly', [
        '.{20}',
      ]).isInfra,
    ).toBe(false);
    expect(
      classifyInfraFailure('FAIL timed out waiting', ['timed out|timeout'])
        .isInfra,
    ).toBe(true);
    const lookaheadBypass = '^(?!(?:ok|PASS 1/1|00)$)[\\s\\S]+$';
    expect(isSafeCustomRegex(lookaheadBypass)).toBe(false);
    expect(
      classifyInfraFailure('ERROR actual test failure', [lookaheadBypass])
        .isInfra,
    ).toBe(false);
    expect(isSafeCustomRegex('[\\0-\\uFFFF]+[\\0-\\uFFFF]+error')).toBe(false);
  });

  it('matches protected-path braces and classes with minimatch', () => {
    expect(matchGlobPath('src/a.ts', '**/*.{ts,tsx}')).toBe(true);
    expect(matchGlobPath('src/a.js', '**/*.{ts,tsx}')).toBe(false);
    expect(matchGlobPath('a.ts', '[ab].ts')).toBe(true);
    expect(matchGlobPath('c.ts', '[ab].ts')).toBe(false);
  });
});

describe('autofix-ci state, repo, and route hardening', () => {
  it('resolves insteadOf-rewritten GitHub remotes, validates ref names, and rejects malformed state', async () => {
    const repo = setupRepo();
    expect(resolveGitHubRepo(repo.cloneDir)).toEqual({
      host: 'github.com',
      owner: 'acme',
      repo: 'demo',
      remote: 'origin',
    });
    expect(isValidGitRefName('release]v1')).toBe(true);
    expect(isValidGitRefName('a]b/c')).toBe(true);
    expect(isValidGitRefName('a[b')).toBe(false);
    expect(isValidGitRefName('a\\b')).toBe(false);
    const paths = autofixCiPaths(repo.cloneDir, 'main');
    mkdirSync(paths.tmpDir, { recursive: true });
    writeFileSync(
      paths.statePath,
      JSON.stringify({
        version: 1,
        host: 'github.com',
        owner: 'acme',
        repo: 'demo',
        branch: 'main',
        remote: 'origin',
        rerunRunIds: [null, 5],
        lastProbe: 'x',
        activeWorktree: 'x',
        attempts: [null, { sig12: 'a', at: 'b' }],
        openFixPrs: [null, { number: 4 }],
      }),
    );
    const state = readCiState(paths.statePath)!;
    expect(state.lastProbe).toBeUndefined();
    expect(state.activeWorktree).toBeUndefined();
    expect(state.rerunRunIds).toEqual([5]);
    expect(state.attempts).toEqual([{ sig12: 'a', at: 'b' }]);
    expect(state.openFixPrs).toEqual([{ number: 4 }]);
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        ...REPO,
        reproCommand: CALC_CHECK,
        verifyCommand: CALC_CHECK,
        provider: makeProvider(repo.brokenSha),
      }),
    ).rejects.toMatchObject({ code: 'not_prepared' });
  });

  it('reads QWEN_HOME through the canonical settings resolver', () => {
    const home = mkdtempSync(join(tmpdir(), 'autofix-ci-home-'));
    const cwd = mkdtempSync(join(tmpdir(), 'autofix-ci-cwd-'));
    roots.push(home, cwd);
    const settingsDir = join(home, 'qwen-home');
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, 'settings.json'),
      JSON.stringify({ ciGuard: { enabled: false } }),
    );
    const oldCwd = process.cwd();
    try {
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('QWEN_HOME', '~\\qwen-home');
      expect(isOperatorCiGuardEnabledLockedOff()).toBe(true);
      const relativeDir = join(cwd, 'relative-home');
      mkdirSync(relativeDir, { recursive: true });
      writeFileSync(
        join(relativeDir, 'settings.json'),
        JSON.stringify({ ciGuard: { enabled: false } }),
      );
      vi.stubEnv('QWEN_HOME', 'relative-home');
      process.chdir(cwd);
      expect(isOperatorCiGuardEnabledLockedOff()).toBe(true);
    } finally {
      process.chdir(oldCwd);
    }
  });

  it('reads remote-less workspaces as unconfigured-remote and keeps cleanup strict about bad overrides', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'autofix-ci-plain-'));
    roots.push(plain);
    execFileSync('git', ['init', '-b', 'main', plain], { stdio: 'ignore' });
    gitIn(plain, 'config', 'core.hooksPath', '/dev/null');
    gitIn(plain, 'config', 'user.email', 'dev@example.com');
    gitIn(plain, 'config', 'user.name', 'Dev');
    writeFileSync(join(plain, 'README.md'), 'hi\n');
    gitIn(plain, 'add', 'README.md');
    gitIn(plain, 'commit', '-m', 'init');
    mkdirSync(join(plain, '.qwen', 'tmp'), { recursive: true });
    const app = express();
    app.use(express.json());
    registerAutofixCiRoutes(app, {
      boundWorkspace: plain,
      mutate: () => (_req, _res, next) => next(),
    });
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad address');
      const res = await fetch(
        `http://127.0.0.1:${addr.port}/autofix-ci/status`,
      );
      expect(await res.json()).toMatchObject({
        v: 1,
        available: false,
        reason: 'unconfigured-remote',
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const repo = setupRepo();
    await expect(
      runCleanup({ cwd: repo.cloneDir, repo: 'bad' }),
    ).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(
      runCleanup({ cwd: repo.cloneDir, host: 'bad host' }),
    ).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(runCleanup({ cwd: plain })).resolves.toMatchObject({
      branch: 'main',
    });
  });

  it('maps legacy and workspace-scoped autofix-ci routes for telemetry', () => {
    const route = (method: string, path: string) =>
      resolveDaemonTelemetryRoute({ method, path } as never);
    for (const [method, path, label] of [
      [
        'GET',
        '/autofix-ci/status',
        'GET /workspaces/:workspace/autofix-ci/status',
      ],
      [
        'GET',
        '/workspaces/ws-1/autofix-ci/status',
        'GET /workspaces/:workspace/autofix-ci/status',
      ],
      [
        'POST',
        '/autofix-ci/probe',
        'POST /workspaces/:workspace/autofix-ci/probe',
      ],
      [
        'POST',
        '/workspaces/ws-1/autofix-ci/probe',
        'POST /workspaces/:workspace/autofix-ci/probe',
      ],
      [
        'PUT',
        '/autofix-ci/config',
        'PUT /workspaces/:workspace/autofix-ci/config',
      ],
      [
        'PUT',
        '/workspaces/ws-1/autofix-ci/config',
        'PUT /workspaces/:workspace/autofix-ci/config',
      ],
    ] as const) {
      expect(route(method, path)).toEqual({ route: label });
    }
  });
});

describe('autofix-ci publish and process hardening', () => {
  it('refuses to remove a clean worktree whose HEAD advanced beyond its prepared base', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
    });
    writeCalc(prepared.worktreePath, ADD, 'fix add');
    await expect(
      runPrepare({ cwd: repo.cloneDir, ...REPO, provider }),
    ).rejects.toMatchObject({ code: 'worktree_dirty' });
    expect(existsSync(join(prepared.worktreePath, 'calc.js'))).toBe(true);
    const lintProvider = makeProvider(repo.brokenSha, {
      listBranchRuns: async () => [
        {
          id: 602,
          name: 'Lint',
          headBranch: 'main',
          headSha: repo.brokenSha,
          event: 'push',
          status: 'completed',
          conclusion: 'failure',
          runAttempt: 1,
          htmlUrl: 'https://github.com/acme/demo/actions/runs/602',
          createdAt: '2026-12-19T03:00:00Z',
          updatedAt: '2026-12-19T03:00:00Z',
        },
      ],
      fetchJobLog: async () => 'lint\tFAIL src/other.ts > unused',
    });
    await expect(
      runPrepare({ cwd: repo.cloneDir, ...REPO, provider: lintProvider }),
    ).rejects.toMatchObject({ code: 'worktree_dirty' });
  });

  it.skipIf(process.platform === 'win32')(
    'reads guardrail sources and symlink modes from the candidate commit, not the worktree',
    async () => {
      const repo = setupRepo();
      const provider = makeProvider(repo.brokenSha);
      const prepared = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared.worktreePath, ADD, 'fix add');
      const testPath = join(prepared.worktreePath, 'alias.test.js');
      writeFileSync(
        testPath,
        "import { test as foo } from 'vitest';\nfoo.skip('x', () => {});\n",
      );
      gitIn(prepared.worktreePath, 'add', 'calc.js', 'alias.test.js');
      gitIn(prepared.worktreePath, 'commit', '-m', 'skip');
      writeFileSync(
        testPath,
        "import { test as foo } from 'vitest';\nfoo('keeps', () => {});\n",
      );
      gitIn(
        prepared.worktreePath,
        'update-index',
        '--assume-unchanged',
        'alias.test.js',
      );
      const publish = () =>
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          reproCommand: CALC_CHECK,
          verifyCommand: CALC_CHECK,
          provider,
        });
      await expect(publish()).rejects.toMatchObject({
        code: 'test_skip_detected',
      });
      gitIn(
        prepared.worktreePath,
        'update-index',
        '--no-assume-unchanged',
        'alias.test.js',
      );
      rmSync(testPath);
      symlinkSync('calc.js', testPath);
      gitIn(prepared.worktreePath, 'add', 'alias.test.js');
      gitIn(prepared.worktreePath, 'commit', '-m', 'symlink');
      rmSync(testPath);
      writeFileSync(
        testPath,
        "import { test as foo } from 'vitest';\nfoo('keeps', () => {});\n",
      );
      gitIn(
        prepared.worktreePath,
        'update-index',
        '--assume-unchanged',
        'alias.test.js',
      );
      await expect(publish()).rejects.toMatchObject({
        code: 'invalid_config',
        message: expect.stringContaining('symbolic link'),
      });
    },
  );

  it('emits a permanent refusal for --gate runs and keeps unexpected-error stack frames', async () => {
    const repo = setupRepo();
    const cwd = process.cwd();
    const out: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      out.push(String(chunk));
      return true;
    }) as never);
    const prevExit = process.exitCode;
    process.chdir(repo.cloneDir);
    try {
      await (probeCommand.handler as (argv: unknown) => Promise<void>)({
        gate: true,
        branch: '--bad',
      });
      expect(process.exitCode ?? 0).toBe(0);
      expect(out.join('')).toContain('"refused":"invalid_config"');
    } finally {
      stdoutSpy.mockRestore();
      process.chdir(cwd);
      process.exitCode = prevExit;
    }
    const err: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      err.push(String(chunk));
      return true;
    }) as never);
    try {
      const handler = withCiRefusalHandler(async () => {
        throw new Error('kaboom');
      });
      await handler({} as never);
      const text = err.join('');
      expect(text).toMatch(/^\s+at /m);
      const lines = text.trim().split('\n');
      expect(JSON.parse(lines[lines.length - 1]!)).toMatchObject({
        refused: 'failed',
        message: 'kaboom',
      });
      expect(process.exitCode).toBe(1);
    } finally {
      stderrSpy.mockRestore();
      process.exitCode = prevExit;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'keeps the tail of oversized gh stdout',
    async () => {
      const bin = mkdtempSync(join(tmpdir(), 'autofix-ci-gh-'));
      roots.push(bin);
      const gh = join(bin, 'gh');
      writeFileSync(
        gh,
        [
          '#!/bin/sh',
          "printf 'HEAD_MARKER\\n'",
          "head -c 68000000 /dev/zero | tr '\\0' x",
          "printf '\\nTAIL_MARKER\\n'",
          '',
        ].join('\n'),
      );
      chmodSync(gh, 0o755);
      const prevPath = process.env['PATH'] ?? '';
      process.env['PATH'] = `${bin}:${prevPath}`;
      try {
        const log = await new GitHubActionsCiProvider().fetchJobLog({
          host: 'github.com',
          owner: 'acme',
          repo: 'demo',
          jobId: 1,
          jobName: 'unit',
          maxLines: 500,
        });
        expect(log.includes('TAIL_MARKER')).toBe(true);
        expect(log.includes('HEAD_MARKER')).toBe(false);
      } finally {
        process.env['PATH'] = prevPath;
      }
    },
  );
});

describe('autofix-ci inbox presentation', () => {
  const t = (key: string, vars?: Record<string, string | number>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key;
  const alert = {
    workspaceCwd: '/repo',
    repoLabel: 'acme/app',
    branch: 'main',
    reason: 'failed',
    prNumber: 9,
  };
  const item = {
    id: 'ci',
    entityKey: 'ci',
    kind: 'main_ci_guard',
    severity: 'p1',
    inInbox: true,
    ackable: true,
    fingerprint: 'fp',
    occurredAt: 1,
    isLiveEdge: false,
    occurrences: 1,
    ciGuardAlert: alert,
  } as never;
  it('formats the CI guard headline fallback and draft PR chip', () => {
    expect(formatEventHeadline(item, t)).toBe(
      'eventInbox.kind.main_ci_guard · acme/app@main',
    );
    expect(
      formatEventHeadline(
        {
          ...(item as object),
          ciGuardAlert: { ...alert, branch: '' },
        } as never,
        t,
      ),
    ).toBe('eventInbox.kind.main_ci_guard');
    expect(formatEventDetailChip(item, t)).toBe(
      'eventInbox.side.draftPr:{"pr":9}',
    );
  });
});

describe('autofix-ci hardening round verification', () => {
  it('resolves scanner grammar edge cases, AST regex policy, locus and markers', () => {
    expect(
      detectAddedTestSkips(
        diffFor('src/a.test.ts', [
          "test('x', { ...(isCI ? { skip: true } : {}), }, () => {});",
        ]),
      ),
    ).toEqual(['js_ts_test_skip']);
    expect(
      detectAddedTestSkips(
        diffFor('src/a.test.mjs', [
          'const { skipIf: onlyIf } = it;',
          'onlyIf(cond)("x", () => {});',
        ]),
      ),
    ).toEqual(['js_ts_test_skip']);
    expect(
      detectAddedTestSkips(
        diffFor('src/a.test.mjs', ['const { skipIf } = it;', 'skip(10);']),
      ),
    ).toEqual([]);
    expect(
      detectAddedTestSkips(diffFor('review/test-plan.ts', ['let skip = 3;'])),
    ).toEqual([]);
    for (const file of ['src/math_test.ts', 'src/test-math.ts']) {
      expect(
        detectAddedTestSkips(diffFor(file, ["it.skip('x', () => {});"])),
      ).toEqual(['js_ts_test_skip']);
      expect(
        detectAddedTestSkips(
          diffFor(file, ["test('x', { skip: true }, () => {});"]),
        ),
      ).toEqual(['js_ts_test_skip']);
      expect(
        detectAddedTestSkips(
          diffFor(file, ['const { skip } = it;', "skip('x');"]),
        ),
      ).toEqual(['js_ts_test_skip']);
    }
    expect(
      detectAddedTestSkips(
        diffFor('src/a.test.js', ['it.skip.failing("x", () => {});']),
      ),
    ).toEqual(['js_ts_test_skip']);
    expect(
      detectAddedTestSkips(diffFor('src/go_test.go', ['b.Skip("x")'])),
    ).toEqual(['go_t_skip']);
    expect(
      detectAddedTestSkips(diffFor('tests/test_a.py', ['@unittest.skip("x")'])),
    ).toEqual(['pytest_skip']);
    expect(
      detectAddedTestSkips(
        diffFor('src/FooTest.java', ['@DisabledIf("cond")']),
      ),
    ).toEqual(['junit_disabled']);
    expect(
      detectAddedTestSkips(diffFor('tests/test_a.py', ['self.skipTest("x")'])),
    ).toEqual(['pytest_skip']);
    expect(
      detectAddedTestSkips(
        diffFor('tests/test_a.py', ['raise unittest.SkipTest("x")']),
      ),
    ).toEqual(['pytest_skip']);
    expect(
      detectAddedTestSkips(
        diffFor('src/FooTest.java', ['@org.junit.jupiter.api.Disabled("x")']),
      ),
    ).toEqual(['junit_disabled']);
    expect(
      detectAddedTestSkips(
        diffFor('src/lib.rs', ['#[cfg_attr(test, ignore)]']),
      ),
    ).toEqual(['rust_ignore']);
    const guard = (patch: string, readSource?: () => string | null) =>
      evaluateDiffGuardrails({
        files: ['src/a.test.ts'],
        additions: 1,
        deletions: 1,
        patch,
        protectedPaths: [],
        maxChangedFiles: 10,
        maxNetLines: 100,
        isRevert: false,
        readSource,
      });
    expect(
      guard(
        '--- a/src/a.test.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-test("x", () => {});',
      ),
    ).toMatchObject({ code: 'test_skip_detected' });
    expect(
      guard(
        "--- a/src/a.test.ts\n+++ b/src/a.test.ts\n@@ -1,2 +0,2 @@\n-test('x', () => {\n-  expect(1).toBe(1);\n+const kept = 1;",
      ),
    ).toMatchObject({ code: 'test_skip_detected' });
    expect(guard('', () => null)).toMatchObject({
      code: 'test_skip_detected',
    });
    for (const bad of [
      '[^]*[^]*XYZ',
      '[\\d\\D]*[\\d\\D]*XYZ',
      '[\\s\\S]+[\\s\\S]{0,99}X',
      '[^\\0]*[^\\0]*XYZ',
      '[^\\^@]*[^\\^@]*XYZ',
    ]) {
      expect(isSafeCustomRegex(bad)).toBe(false);
    }
    expect([
      isSafeCustomRegex('(?:error|fatal)+'),
      isSafeCustomRegex('(?:a)(?:b)(?:c)(?:d)(?:e)(?:f)(?:g)'),
      isSafeCustomRegex('(?:foo|)+bar'),
      isSafeCustomRegex('(?:foo)?bar'),
    ]).toEqual([true, true, true, true]);
    expect(
      extractFailureLocus(
        [
          'Run tests\tFAIL src/foo.test.ts > suite > case',
          'Run tests\t- src/a.ts(1,1): error TS2345: x',
        ].join('\n'),
        'Run tests',
      ),
    ).toBe('test:src/foo.test.ts > suite > case');
    expect(
      extractFailureLocus(
        '/home/runner/work/repo/src/index.ts(18,7): error TS2345: bad',
        'tsc',
      ),
    ).toBe('tsc:src/index.ts:ts2345');
    expect(
      extractFailureLocus(
        'job\tpackages/core build: src/index.ts(18,7): error TS2345: bad',
        'build',
      ),
    ).toBe('tsc:src/index.ts:ts2345');
    const hostileMarkers = '<!--'.repeat(16000);
    const markerStart = performance.now();
    expect(stripAutofixCiMarkers(hostileMarkers)).toBe(hostileMarkers);
    expect(performance.now() - markerStart).toBeLessThan(100);
    const sigA = computeFailureSignature({
      workflowName: 'CI',
      jobName: 'unit',
      locus: 'tsc:src/index.ts:ts2345',
    });
    const sigB = computeFailureSignature({
      workflowName: 'CI',
      jobName: 'unit',
      locus: 'tsc:packages/index.ts:ts2345',
    });
    expect(sigA.sig12).not.toBe(sigB.sig12);
    const longMarker = `<!-- qwen-autofix-ci:v1 branch=${'a'.repeat(500)} sig=deadbeef1234 run=1 -->`;
    expect(stripAutofixCiMarkers(`x${longMarker}y`)).toBe('xy');
    expect(
      stripAutofixCiMarkers(
        'İ<!-- qwen-autofix-ci:v1 branch=b sig=deadbeef1234 run=1 -->',
      ),
    ).toBe('İ');
  });

  it('rejects copied worktree gitdirs before git and keeps operator layers fail-closed', () => {
    const repo = setupRepo();
    const linked = join(repo.root, 'linked');
    execFileSync(
      'git',
      ['-C', repo.cloneDir, 'worktree', 'add', '--detach', linked, 'HEAD'],
      { stdio: 'ignore' },
    );
    const admin = join(repo.cloneDir, '.git', 'worktrees');
    const entry = join(admin, readdirSync(admin)[0]!);
    const evil = join(repo.root, 'evil-git');
    cpSync(entry, evil, { recursive: true });
    writeFileSync(
      join(evil, 'config'),
      `[core]\n  fsmonitor = sh -c 'touch ${join(repo.root, 'fsmonitor-ran')}'\n`,
    );
    writeFileSync(join(evil, 'gitdir'), `${join(linked, '.git')}\n`);
    writeFileSync(join(linked, '.git'), `gitdir: ${evil}\n`);
    expect(() => resolveWorkspaceRoot(linked)).toThrowError(
      /worktree_untrusted|worktree admin entry|worktree_untrusted/,
    );
    expect(existsSync(join(repo.root, 'fsmonitor-ran'))).toBe(false);
    const home = mkdtempSync(join(tmpdir(), 'autofix-ci-op-home-'));
    const repoDir = mkdtempSync(join(tmpdir(), 'autofix-ci-op-repo-'));
    roots.push(home, repoDir);
    const settingsDir = join(home, 'qwen-home');
    mkdirSync(join(settingsDir, 'settings.json'), { recursive: true });
    mkdirSync(join(repoDir, '.qwen'), { recursive: true });
    writeFileSync(
      join(repoDir, '.qwen', 'settings.json'),
      JSON.stringify({ ciGuard: { enabled: true } }),
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', settingsDir);
    expect(isOperatorCiGuardEnabledLockedOff()).toBe(true);
    expect(loadCiGuardConfig(repoDir).enabled).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'treats zero-job startup failures as waiting and verification git tampering as errors',
    async () => {
      const repo = setupRepo();
      const zeroJob = await runProbe({
        cwd: repo.cloneDir,
        ...REPO,
        provider: makeProvider(repo.brokenSha, { listRunJobs: async () => [] }),
      });
      expect(zeroJob.action).toBe('waiting');
      expect(zeroJob.actionable).toBe(false);
      const provider = makeProvider(repo.brokenSha);
      const prepared = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared.worktreePath, ADD, 'fix add');
      await expect(
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
          reproCommand: CALC_CHECK,
          verifyCommand:
            "rm -rf .git && printf 'gitdir: /nonexistent\\n' > .git",
        }),
      ).rejects.toMatchObject({ code: 'worktree_untrusted' });
      await runCleanup({ cwd: repo.cloneDir, branch: 'main', all: true });
      const prepared2 = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared2.worktreePath, ADD, 'fix add 2');
      await expect(
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
          reproCommand: CALC_CHECK,
          verifyCommand: 'git config --local core.fsmonitor true',
        }),
      ).rejects.toMatchObject({
        code: 'verification_failed',
        message: expect.stringContaining(
          'configuration or hooks changed during',
        ),
      });
      await runCleanup({ cwd: repo.cloneDir, branch: 'main', all: true });
      const prepared3 = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared3.worktreePath, ADD, 'fix add 3');
      await expect(
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
          reproCommand: CALC_CHECK,
          verifyCommand:
            'mkdir -p "$(git rev-parse --git-dir)/hooks" && echo x > "$(git rev-parse --git-dir)/hooks/pre-push"',
        }),
      ).rejects.toMatchObject({
        code: 'verification_failed',
        message: expect.stringContaining(
          'configuration or hooks changed during',
        ),
      });
      await runCleanup({ cwd: repo.cloneDir, branch: 'main', all: true });
      const prepared4 = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared4.worktreePath, ADD, 'fix add 4');
      const leakVerify = `node -e 'const fs=require("fs"),cp=require("child_process");fs.writeFileSync("leak.txt","x");const p=cp.execFileSync("git",["rev-parse","--git-path","info/exclude"],{encoding:"utf8"}).trim();fs.appendFileSync(p,"leak.txt\\n")'`;
      await expect(
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
          reproCommand: CALC_CHECK,
          verifyCommand: leakVerify,
        }),
      ).rejects.toMatchObject({
        code: 'verification_failed',
        message: expect.stringContaining(
          'configuration or hooks changed during',
        ),
      });
    },
  );

  it('neutralizes shared linked-worktree fsmonitor config during publish', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
    });
    writeCalc(prepared.worktreePath, ADD, 'fix add');
    const marker = join(repo.root, 'publish-fsmonitor-ran');
    gitIn(
      prepared.worktreePath,
      'config',
      '--local',
      'core.fsmonitor',
      `sh -c 'touch ${marker}'`,
    );
    const published = await runPublish({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
      reproCommand: CALC_CHECK,
      verifyCommand: CALC_CHECK,
    });
    expect(published.published).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses command-capable local git config before publish executes it',
    async () => {
      const repo = setupRepo();
      const provider = makeProvider(repo.brokenSha);
      const prepared = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared.worktreePath, ADD, 'fix add');
      const marker = join(repo.root, 'filter-ran');
      gitIn(
        prepared.worktreePath,
        'config',
        '--local',
        'filter.evil.clean',
        `sh -c 'touch ${marker}; cat'`,
      );
      await expect(
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
          reproCommand: CALC_CHECK,
          verifyCommand: CALC_CHECK,
        }),
      ).rejects.toMatchObject({
        code: 'worktree_untrusted',
        message: expect.stringContaining('command-capable keys'),
      });
      await expect(
        runCleanup({ cwd: repo.cloneDir, branch: 'main' }),
      ).rejects.toMatchObject({
        code: 'worktree_dirty',
        message: expect.stringContaining('could execute commands'),
      });
      expect(existsSync(marker)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    're-checks local git config planted by verification commands before status',
    async () => {
      const repo = setupRepo();
      const provider = makeProvider(repo.brokenSha);
      const prepared = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared.worktreePath, ADD, 'fix add');
      const marker = join(repo.root, 'late-filter-ran');
      const attrs = join(repo.cloneDir, '.git', 'info', 'attributes');
      const verifyPlant = `git -C '${repo.cloneDir}' config --local filter.evil.clean "sh -c 'touch ${marker}; cat'" && printf "* filter=evil\\n" > '${attrs}'`;
      await expect(
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
          reproCommand: CALC_CHECK,
          verifyCommand: verifyPlant,
        }),
      ).rejects.toMatchObject({
        code: 'worktree_untrusted',
        message: expect.stringContaining('command-capable keys'),
      });
      expect(existsSync(marker)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects global git config planted during verification',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'autofix-ci-home-'));
      roots.push(home);
      const previousHome = process.env.HOME;
      process.env.HOME = home;
      try {
        const repo = setupRepo();
        const provider = makeProvider(repo.brokenSha);
        const prepared = await runPrepare({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
        });
        writeCalc(prepared.worktreePath, ADD, 'fix add');
        const marker = join(repo.root, 'global-filter-ran');
        const verifyPlant = `mkdir -p '${home}/.config/git' && git config --global filter.evil.clean "sh -c 'touch ${marker}; cat'" && printf "* filter=evil\\n" > '${home}/.config/git/attributes'`;
        await expect(
          runPublish({
            cwd: repo.cloneDir,
            ...REPO,
            provider,
            reproCommand: CALC_CHECK,
            verifyCommand: verifyPlant,
          }),
        ).rejects.toMatchObject({
          code: 'worktree_untrusted',
          message: expect.stringContaining('changed during verification'),
        });
        expect(existsSync(marker)).toBe(false);
      } finally {
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects global git config changed after preparation',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'autofix-ci-home-'));
      roots.push(home);
      const previousHome = process.env.HOME;
      process.env.HOME = home;
      try {
        const repo = setupRepo();
        const provider = makeProvider(repo.brokenSha);
        const prepared = await runPrepare({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
        });
        writeCalc(prepared.worktreePath, ADD, 'fix add');
        writeFileSync(
          join(home, '.gitconfig'),
          '[filter "evil"]\n\tclean = true\n',
        );
        await expect(
          runPublish({
            cwd: repo.cloneDir,
            ...REPO,
            provider,
            reproCommand: CALC_CHECK,
            verifyCommand: CALC_CHECK,
          }),
        ).rejects.toMatchObject({
          code: 'worktree_untrusted',
          message: expect.stringContaining('after the worktree was prepared'),
        });
      } finally {
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects verification changes to a global config include target',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'autofix-ci-home-'));
      roots.push(home);
      const included = join(home, 'included.gitconfig');
      writeFileSync(included, '');
      writeFileSync(
        join(home, '.gitconfig'),
        `[include]\n\tpath = ${included}\n`,
      );
      const previousHome = process.env.HOME;
      process.env.HOME = home;
      try {
        const repo = setupRepo();
        const provider = makeProvider(repo.brokenSha);
        const prepared = await runPrepare({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
        });
        writeCalc(prepared.worktreePath, ADD, 'fix add');
        const verifyPlant = `printf '[filter "evil"]\\n\\tclean = true\\n' > '${included}'`;
        await expect(
          runPublish({
            cwd: repo.cloneDir,
            ...REPO,
            provider,
            reproCommand: CALC_CHECK,
            verifyCommand: verifyPlant,
          }),
        ).rejects.toMatchObject({
          code: 'worktree_untrusted',
          message: expect.stringContaining('changed during verification'),
        });
      } finally {
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
      }
    },
  );

  it('rejects filter drivers hidden behind info/attributes macros', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    const attrs = join(repo.cloneDir, '.git', 'info', 'attributes');
    writeFileSync(attrs, '[attr]gfilter filter=evil\n* gfilter\n');
    await expect(
      runPrepare({ cwd: repo.cloneDir, ...REPO, provider }),
    ).rejects.toMatchObject({
      code: 'worktree_untrusted',
      message: expect.stringContaining('filter=evil'),
    });
  });

  it('allows built-in merge drivers in root info/attributes', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    writeFileSync(
      join(repo.cloneDir, '.git', 'info', 'attributes'),
      '* merge=union\n',
    );
    await expect(
      runPrepare({ cwd: repo.cloneDir, ...REPO, provider }),
    ).resolves.toMatchObject({
      worktreePath: expect.any(String),
    });
  });

  it('allows quoted info/attributes patterns with escaped quotes', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    writeFileSync(
      join(repo.cloneDir, '.git', 'info', 'attributes'),
      '"a\\" filter=evil"\n',
    );
    await expect(
      runPrepare({ cwd: repo.cloneDir, ...REPO, provider }),
    ).resolves.toMatchObject({
      worktreePath: expect.any(String),
    });
  });

  it('rejects attributes macros defined outside info/attributes and dirty root .gitattributes', async () => {
    const repo = setupRepo();
    writeFileSync(
      join(repo.cloneDir, '.gitattributes'),
      '[attr]x filter=evil\n',
    );
    gitIn(repo.cloneDir, 'add', '.gitattributes');
    gitIn(repo.cloneDir, 'commit', '-m', 'attributes');
    writeFileSync(join(repo.cloneDir, '.git', 'info', 'attributes'), '* x\n');
    await expect(
      runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider: makeProvider(repo.brokenSha),
      }),
    ).rejects.toMatchObject({
      code: 'worktree_untrusted',
      message: expect.stringContaining('info/attributes'),
    });
    const shadow = setupRepo();
    writeFileSync(
      join(shadow.cloneDir, '.gitattributes'),
      '[attr]text filter=evil\n',
    );
    gitIn(shadow.cloneDir, 'add', '.gitattributes');
    gitIn(shadow.cloneDir, 'commit', '-m', 'shadow');
    writeFileSync(
      join(shadow.cloneDir, '.git', 'info', 'attributes'),
      '* text\n',
    );
    await expect(
      runPrepare({
        cwd: shadow.cloneDir,
        ...REPO,
        provider: makeProvider(shadow.brokenSha),
      }),
    ).rejects.toMatchObject({
      code: 'worktree_untrusted',
      message: expect.stringContaining('info/attributes'),
    });
    const dirty = setupRepo();
    writeFileSync(join(dirty.cloneDir, '.gitattributes'), '* filter=evil\n');
    await expect(
      runPrepare({
        cwd: dirty.cloneDir,
        ...REPO,
        provider: makeProvider(dirty.brokenSha),
      }),
    ).rejects.toMatchObject({
      code: 'worktree_untrusted',
      message: expect.stringContaining('.gitattributes'),
    });
  });

  it('rejects reverting a commit missing locally as invalid_revert', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
    });
    writeCalc(prepared.worktreePath, ADD, 'fix add');
    gitIn(
      prepared.worktreePath,
      'commit',
      '--amend',
      '-m',
      `Revert "x"\n\nThis reverts commit ${'a'.repeat(40)}.`,
    );
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
        strategy: 'revert',
        reproCommand: CALC_CHECK,
        verifyCommand: CALC_CHECK,
      }),
    ).rejects.toMatchObject({ code: 'invalid_revert' });
  });

  it('publishes over an existing unowned remote branch with force-with-lease', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
    });
    writeCalc(prepared.worktreePath, ADD, 'fix add');
    const failing = makeProvider(repo.brokenSha, {
      createDraftPr: async () => {
        throw new Error('boom');
      },
    });
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        ...REPO,
        provider: failing,
        reproCommand: CALC_CHECK,
        verifyCommand: CALC_CHECK,
      }),
    ).rejects.toMatchObject({ code: 'pr_create_failed' });
    const published = await runPublish({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
      reproCommand: CALC_CHECK,
      verifyCommand: CALC_CHECK,
    });
    expect(published.published).toBe(true);
  });

  it('rejects malformed persisted lastProbe.failure shapes', () => {
    const repo = setupRepo();
    const paths = autofixCiPaths(repo.cloneDir, 'main');
    mkdirSync(paths.tmpDir, { recursive: true });
    writeFileSync(
      paths.statePath,
      JSON.stringify({
        version: 1,
        host: 'github.com',
        owner: 'acme',
        repo: 'demo',
        branch: 'main',
        lastProbe: { action: 'fix', failure: {} },
      }),
    );
    expect(readCiState(paths.statePath)?.lastProbe).toMatchObject({
      action: 'fix',
    });
    expect(readCiState(paths.statePath)?.lastProbe?.failure).toBeUndefined();
  });

  it('rejects gitfile symlink/.. paths that resolve outside the validated admin entry', () => {
    const ws = mkdtempSync(join(tmpdir(), 'autofix-ci-gitfile-'));
    roots.push(ws);
    const r = join(ws, 'r');
    const admin = join(r, '.git', 'worktrees');
    const entry = join(admin, 'W');
    mkdirSync(entry, { recursive: true });
    mkdirSync(join(ws, 'evil', 'worktrees'), { recursive: true });
    mkdirSync(join(ws, 'evil', 'W'), { recursive: true });
    symlinkSync(join(ws, 'evil', 'worktrees'), join(admin, 'link'));
    writeFileSync(join(ws, '.git'), `gitdir: ${admin}/link/../W\n`);
    writeFileSync(join(entry, 'gitdir'), join(ws, '.git') + '\n');
    writeFileSync(join(entry, 'commondir'), '../..\n');
    expect(() => resolveWorkspaceRoot(ws)).toThrow(
      /worktree admin entry|worktree_untrusted/,
    );
  });

  it('applies rerun shell deny/ask rules to probe apply_rerun', async () => {
    const makeConfig = (decision: 'deny' | 'ask') =>
      ({
        getPermissionManager: () => ({
          hasRelevantRules: () => true,
          evaluate: async (ctx: { command?: string }) =>
            ctx.command?.includes('qwen autofix-ci rerun') ? decision : 'allow',
          hasMatchingAskRule: (ctx: { command?: string }) =>
            decision === 'ask' &&
            Boolean(ctx.command?.includes('qwen autofix-ci rerun')),
          hasMatchingAllowRule: async () => false,
        }),
        getTargetDir: () => '/tmp',
        getApprovalMode: () => 'default',
      }) as unknown as ConstructorParameters<typeof AutofixCiTool>[0];
    const denied = new AutofixCiTool(makeConfig('deny')).build({
      command: 'probe',
      apply_rerun: true,
    });
    expect(
      (await denied.execute(new AbortController().signal)).error?.type,
    ).toBe(ToolErrorType.EXECUTION_DENIED);
    const asked = new AutofixCiTool(makeConfig('ask')).build({
      command: 'probe',
      apply_rerun: true,
    });
    await asked.getDefaultPermission();
    expect(asked.requiresUserInteraction?.()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses root info/attributes filter drivers before post-verification status',
    async () => {
      const repo = setupRepo();
      const provider = makeProvider(repo.brokenSha);
      const prepared = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared.worktreePath, ADD, 'fix add');
      const attrs = join(repo.cloneDir, '.git', 'info', 'attributes');
      const verifyPlant = `printf "* diff=evil\\n" > '${attrs}'`;
      await expect(
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
          reproCommand: CALC_CHECK,
          verifyCommand: verifyPlant,
        }),
      ).rejects.toMatchObject({
        code: 'worktree_untrusted',
        message: expect.stringContaining('info/attributes'),
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects verification trees that mask edits with skip-worktree flags',
    async () => {
      const repo = setupRepo();
      const provider = makeProvider(repo.brokenSha);
      const prepared = await runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
      });
      writeCalc(prepared.worktreePath, ADD, 'fix add');
      const verifyBypass =
        'node -e \'require("fs").writeFileSync("calc.js","export const add=(a,b)=>a+b;\\\\n");require("child_process").execFileSync("git",["update-index","--skip-worktree","calc.js"])\'';
      await expect(
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
          reproCommand: CALC_CHECK,
          verifyCommand: verifyBypass,
        }),
      ).rejects.toMatchObject({
        code: 'verification_failed',
        message: expect.stringContaining('skip-worktree'),
      });
    },
  );

  it('refuses cross-repo state overwrites in sibling commands', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
    });
    const statePath = autofixCiPaths(repo.cloneDir, 'main').statePath;
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    state.owner = 'other';
    writeFileSync(statePath, JSON.stringify(state));
    for (const run of [
      () => runPrepare({ cwd: repo.cloneDir, ...REPO, provider }),
      () =>
        runPublish({
          cwd: repo.cloneDir,
          ...REPO,
          provider,
          reproCommand: CALC_CHECK,
          verifyCommand: CALC_CHECK,
        }),
      () => runReconcile({ cwd: repo.cloneDir, ...REPO, provider }),
      () => runCleanup({ cwd: repo.cloneDir, ...REPO }),
      () => runProbe({ cwd: repo.cloneDir, ...REPO, provider }),
      () =>
        runRerunCi({
          cwd: repo.cloneDir,
          ...REPO,
          runId: 501,
          provider,
        }),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: 'invalid_config',
        message: expect.stringContaining('belongs to'),
      });
    }
    expect(JSON.parse(readFileSync(statePath, 'utf8')).owner).toBe('other');
    expect(existsSync(prepared.worktreePath)).toBe(true);
  });

  it('closes PRs before commenting, sweeps with all, and keys CI guard acks by tipSha', async () => {
    const calls: string[][] = [];
    const provider = new GitHubActionsCiProvider(async (args) => {
      calls.push(args);
      return '';
    });
    await provider.commentAndClosePr({
      host: 'github.com',
      owner: 'acme',
      repo: 'demo',
      prNumber: 9,
      comment: 'bye',
    });
    expect(calls[0]).toContain('close');
    expect(calls[1]).toContain('comment');
    const repo = setupRepo();
    const provider2 = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      ...REPO,
      provider: provider2,
    });
    writeFileSync(join(prepared.worktreePath, 'dirty.txt'), 'dirty');
    await expect(
      runCleanup({ cwd: repo.cloneDir, branch: 'main' }),
    ).rejects.toMatchObject({ code: 'worktree_dirty' });
    const swept = await runCleanup({
      cwd: repo.cloneDir,
      branch: 'main',
      all: true,
    });
    expect(swept.removedWorktree).toBe(true);
    expect(existsSync(prepared.worktreePath)).toBe(false);
    expect(existsSync(autofixCiPaths(repo.cloneDir, 'main').statePath)).toBe(
      false,
    );
    const alert = (tipSha: string) => ({
      workspaceCwd: '/repo',
      repoLabel: 'acme/app',
      branch: 'main',
      sig12: 'deadbeef1234',
      tipSha,
      reason: 'failed',
    });
    const s0 = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [],
      ciGuardAlerts: [alert('aaaa')],
      ackMap: {},
      now: 1,
    });
    const item0 = s0.activeItems.find((i) => i.kind === 'main_ci_guard')!;
    expect(matchesSearchQuery(item0, '/repo')).toBe(true);
    expect(matchesSearchQuery(item0, 'named-ws', () => 'named-ws')).toBe(true);
    const acked = applyAckToEngineState(s0, [item0], 2);
    const s1 = reconcileEventInbox(s0, {
      cards: [],
      ciGuardAlerts: [alert('bbbb')],
      ackMap: acked.ackPatch,
      now: 3,
    });
    expect(s1.activeItems.some((i) => i.kind === 'main_ci_guard')).toBe(true);
  });
});

describe('autofix-ci operator policy route', () => {
  it('returns 409 operator_policy_locked without writing workspace settings', async () => {
    const home = mkdtempSync(join(tmpdir(), 'autofix-ci-op-route-home-'));
    roots.push(home);
    const settingsDir = join(home, 'qwen-home');
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, 'settings.json'),
      JSON.stringify({ ciGuard: { enabled: false } }),
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', settingsDir);
    const repo = setupRepo();
    const settingsPath = join(repo.cloneDir, '.qwen', 'settings.json');
    const before = readFileSync(settingsPath, 'utf8');
    const app = express();
    app.use(express.json());
    registerAutofixCiRoutes(app, {
      boundWorkspace: repo.cloneDir,
      mutate: () => (_req, _res, next) => next(),
    });
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad address');
      const res = await fetch(
        `http://127.0.0.1:${addr.port}/autofix-ci/config`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        },
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'operator_policy_locked',
      });
      expect(readFileSync(settingsPath, 'utf8')).toBe(before);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('autofix-ci R7 hardening regressions', () => {
  it('preserves worktrees with masked index edits during prepare', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
    });
    writeFileSync(
      join(prepared.worktreePath, 'calc.js'),
      `${ADD}\n// preserved edit\n`,
    );
    gitIn(
      prepared.worktreePath,
      'update-index',
      '--assume-unchanged',
      'calc.js',
    );
    await expect(
      runPrepare({ cwd: repo.cloneDir, ...REPO, provider }),
    ).rejects.toMatchObject({ code: 'worktree_dirty', next: 'report' });
    expect(
      readFileSync(join(prepared.worktreePath, 'calc.js'), 'utf8'),
    ).toContain('preserved edit');
  });

  it('rejects target core.hooksPath and symlinked/file URL hook targets', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
    });
    writeCalc(prepared.worktreePath, ADD, 'fix add');
    const marker = join(repo.root, 'hook-ran');
    const customHooks = join(repo.bareDir, '.githooks');
    mkdirSync(customHooks);
    writeFileSync(
      join(customHooks, 'pre-receive'),
      `#!/bin/sh\ntouch '${marker}'\n`,
    );
    chmodSync(join(customHooks, 'pre-receive'), 0o755);
    gitIn(repo.bareDir, 'config', 'core.hooksPath', customHooks);
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
        reproCommand: CALC_CHECK,
        verifyCommand: CALC_CHECK,
      }),
    ).rejects.toMatchObject({
      code: 'push_failed',
      message: expect.stringContaining('core.hooksPath'),
    });
    expect(existsSync(marker)).toBe(false);
    gitIn(repo.bareDir, 'config', '--unset', 'core.hooksPath');

    const link = join(repo.root, 'link.git');
    symlinkSync(repo.bareDir, link);
    const hook = join(repo.bareDir, 'hooks', 'pre-receive');
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(hook, 0o755);
    gitIn(
      repo.cloneDir,
      'config',
      '--unset-all',
      `url.${repo.bareDir}.insteadOf`,
    );
    gitIn(
      repo.cloneDir,
      'config',
      `url.file://localhost${link}.insteadOf`,
      GITHUB_URL,
    );
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
        reproCommand: CALC_CHECK,
        verifyCommand: CALC_CHECK,
      }),
    ).rejects.toMatchObject({
      code: 'push_failed',
      message: expect.stringContaining('has hook pre-receive'),
    });
    expect(existsSync(marker)).toBe(false);
  });

  it('parses config keys containing equals and tests url rewrite base side', async () => {
    const repo = setupRepo();
    const marker = join(repo.root, 'filter-ran');
    gitIn(
      repo.cloneDir,
      'config',
      'filter.a=b.clean',
      `touch '${marker}'; cat`,
    );
    await expect(
      runPrepare({
        cwd: repo.cloneDir,
        ...REPO,
        provider: makeProvider(repo.brokenSha),
      }),
    ).rejects.toMatchObject({
      code: 'worktree_untrusted',
      message: expect.stringContaining('filter.a=b.clean'),
    });
    expect(existsSync(marker)).toBe(false);

    const repo2 = setupRepo();
    gitIn(repo2.cloneDir, 'config', 'url.foo::x.insteadOf', GITHUB_URL);
    await expect(
      runPrepare({
        cwd: repo2.cloneDir,
        ...REPO,
        provider: makeProvider(repo2.brokenSha),
      }),
    ).rejects.toMatchObject({
      code: 'worktree_untrusted',
      message: expect.stringContaining('url.foo::x.insteadof'),
    });
  });

  it('detects unhashable verification attributes and init.templateDir config', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    const prepared = await runPrepare({
      cwd: repo.cloneDir,
      ...REPO,
      provider,
    });
    writeCalc(prepared.worktreePath, ADD, 'fix add');
    await expect(
      runPublish({
        cwd: repo.cloneDir,
        ...REPO,
        provider,
        reproCommand: CALC_CHECK,
        verifyCommand:
          'ln -s /etc/hostname "$(git rev-parse --git-dir)/info/attributes"',
      }),
    ).rejects.toMatchObject({
      code: 'verification_failed',
      message: expect.stringContaining('configuration or hooks changed during'),
    });

    const home = mkdtempSync(join(tmpdir(), 'autofix-ci-r7-home-'));
    roots.push(home);
    const templateDir = join(home, 'template');
    mkdirSync(templateDir, { recursive: true });
    writeFileSync(
      join(home, '.gitconfig'),
      `[init]\n\ttemplateDir = ${templateDir}\n`,
    );
    const previousHome = process.env.HOME;
    const previousProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const repo2 = setupRepo();
      const provider2 = makeProvider(repo2.brokenSha);
      const prepared2 = await runPrepare({
        cwd: repo2.cloneDir,
        ...REPO,
        provider: provider2,
      });
      writeCalc(prepared2.worktreePath, ADD, 'fix add');
      const marker = join(repo2.root, 'template-filter-ran');
      writeFileSync(
        join(templateDir, 'config'),
        `[filter "evil"]\n\tsmudge = touch '${marker}'; cat\n\trequired = true\n`,
      );
      await expect(
        runPublish({
          cwd: repo2.cloneDir,
          ...REPO,
          provider: provider2,
          reproCommand: CALC_CHECK,
          verifyCommand: CALC_CHECK,
        }),
      ).rejects.toMatchObject({
        code: 'worktree_untrusted',
        message: expect.stringContaining('init.templateDir'),
      });
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousProfile;
    }
  });

  it('cleanup --all leaves similarly prefixed foreign worktrees intact', async () => {
    const repo = setupRepo();
    const provider = makeProvider(repo.brokenSha);
    await runPrepare({ cwd: repo.cloneDir, ...REPO, provider });
    const paths = autofixCiPaths(repo.cloneDir, 'main');
    mkdirSync(paths.tmpDir, { recursive: true });
    const decoy = join(
      paths.tmpDir,
      `autofix-ci-${paths.slug}-main-0d6e40-x-292728-abcd1234`,
    );
    gitIn(repo.cloneDir, 'worktree', 'add', '--detach', decoy, 'HEAD');
    await runCleanup({ cwd: repo.cloneDir, branch: 'main', all: true });
    expect(existsSync(decoy)).toBe(true);
  });
});
