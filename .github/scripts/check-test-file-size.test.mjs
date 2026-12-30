import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  BYPASS_LABEL,
  EXEMPT_PACKAGE_PREFIXES,
  HARD_LIMIT_LINES,
  HARD_MAX_NET_GROWTH,
  SOFT_LIMIT_LINES,
  SOFT_MIN_NET_GROWTH,
  countLogicalLines,
  evaluateTestFileSizes,
  hasBypassLabel,
  isTrackedTestFile,
  main,
  measure,
  parseNameStatus,
  renderAnnotations,
  renderSummary,
  suggestedSplitName,
} from './check-test-file-size.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('isTrackedTestFile matches test and spec files across packages and scripts', () => {
  for (const path of [
    'packages/core/src/ide/ide-client.test.ts',
    'packages/serve/src/server.test.ts',
    'packages/acp-bridge/src/bridge.test.ts',
    'packages/channels/base/src/ChannelBase.test.ts',
    'packages/web-shell/client/App.test.tsx',
    'packages/sdk-typescript/test/unit/DaemonClient.spec.ts',
    'packages/qwen-extra/src/index.test.ts',
    'packages/harness-extra/src/index.test.ts',
    'integration-tests/cli/smoke.test.ts',
    'scripts/tests/ts-file-size-ratchet.test.js',
    '.github/scripts/check-test-file-size.test.mjs',
    'scripts/ci/ephemeral-runner/manager.quota-cases.test.mjs',
  ]) {
    assert.equal(isTrackedTestFile(path), true, path);
  }

  for (const path of [
    'packages/core/src/ide/ide-client.ts',
    'packages/serve/src/server.test-helpers.ts',
    'packages/serve/src/__snapshots__/server.test.ts.snap',
    'packages/cli/dist/serve/server.test.js',
    'packages/cli/node_modules/pkg/foo.test.js',
    'packages/cli/src/foo.generated.ts',
    'packages/cli/src/foo.test.d.ts',
    'packages/harness/cli/src/acp/acpServer.hooks.test.ts',
    'packages\\harness\\cli\\src\\acp\\acpServer.spec.ts',
    'packages/qwen/e2e/serve.e2e.test.ts',
    'packages\\qwen\\src\\acp\\daemon.test.ts',
    'README.md',
  ]) {
    assert.equal(isTrackedTestFile(path), false, path);
  }
  assert.deepEqual(EXEMPT_PACKAGE_PREFIXES, [
    'packages/harness/',
    'packages/qwen/',
  ]);
});

test('countLogicalLines handles empty, trailing-newline, and non-terminated content', () => {
  assert.equal(countLogicalLines(''), 0);
  assert.equal(countLogicalLines('a\n'), 1);
  assert.equal(countLogicalLines('a\nb\n'), 2);
  assert.equal(countLogicalLines('a\nb'), 2);
});

test('parseNameStatus extracts status letters and unquoted non-ASCII paths from NUL-delimited output', () => {
  const statuses = parseNameStatus(
    'A\0packages/cli/src/a.test.ts\0M\0packages/cli/src/计数器.test.ts\0D\0packages/cli/src/c.test.ts\0',
  );
  assert.equal(statuses.get('packages/cli/src/a.test.ts'), 'A');
  assert.equal(statuses.get('packages/cli/src/计数器.test.ts'), 'M');
  assert.equal(statuses.get('packages/cli/src/c.test.ts'), 'D');
});

test('suggestedSplitName inserts a <topic> segment before test/spec suffix', () => {
  assert.equal(
    suggestedSplitName('packages/serve/src/server.test.ts'),
    'server.<topic>.test.ts',
  );
  assert.equal(
    suggestedSplitName('packages/web-shell/client/App.spec.tsx'),
    'App.<topic>.spec.tsx',
  );
  assert.equal(
    suggestedSplitName('.github/scripts/check-test-file-size.test.mjs'),
    'check-test-file-size.<topic>.test.mjs',
  );
});

test('evaluateTestFileSizes enforces green, yellow, and red zones accurately', () => {
  const result = evaluateTestFileSizes([
    // Green: new file within soft limit
    {
      path: 'packages/core/src/small-new.test.ts',
      status: 'A',
      headLines: SOFT_LIMIT_LINES,
      added: SOFT_LIMIT_LINES,
      deleted: 0,
    },
    // Yellow: new file between soft and hard limit
    {
      path: 'packages/core/src/medium-new.test.ts',
      status: 'A',
      headLines: SOFT_LIMIT_LINES + 1,
      added: SOFT_LIMIT_LINES + 1,
      deleted: 0,
    },
    // Red: new file above hard limit
    {
      path: 'packages/core/src/huge-new.test.ts',
      status: 'A',
      headLines: HARD_LIMIT_LINES + 1,
      added: HARD_LIMIT_LINES + 1,
      deleted: 0,
    },
    // Green: existing yellow-zone file with small edit below soft growth threshold
    {
      path: 'packages/cli/src/mid-small-edit.test.ts',
      status: 'M',
      headLines: 1400,
      added: SOFT_MIN_NET_GROWTH - 1,
      deleted: 0,
    },
    // Yellow: existing yellow-zone file with substantial growth
    {
      path: 'packages/cli/src/mid-big-edit.test.ts',
      status: 'M',
      headLines: 1480,
      added: SOFT_MIN_NET_GROWTH + 10,
      deleted: 10,
    },
    // Green: existing oversized file with small assertion tweak (<= +30 net)
    {
      path: 'packages/serve/src/server.test.ts',
      status: 'M',
      headLines: 57472,
      added: HARD_MAX_NET_GROWTH + 5,
      deleted: 5,
    },
    // Green: existing oversized file that shrank
    {
      path: 'packages/acp-bridge/src/bridge.test.ts',
      status: 'M',
      headLines: 49200,
      added: 20,
      deleted: 159,
    },
    // Red: existing oversized file grown past the +30 net buffer
    {
      path: 'packages/channels/base/src/ChannelBase.test.ts',
      status: 'M',
      headLines: 27862,
      added: HARD_MAX_NET_GROWTH + 1,
      deleted: 0,
    },
    // Red: existing file pushed across the 2,500-line ceiling by > +30 net lines
    {
      path: 'packages/cli/src/crossed-ceiling.test.ts',
      status: 'M',
      headLines: HARD_LIMIT_LINES + 15,
      added: HARD_MAX_NET_GROWTH + 5,
      deleted: 0,
    },
    // Ignored: exempt packages/harness and packages/qwen test files
    {
      path: 'packages/harness/cli/src/acp/acpServer.test.ts',
      status: 'A',
      headLines: 5000,
      added: 5000,
      deleted: 0,
    },
    {
      path: 'packages/qwen/e2e/serve.e2e.test.ts',
      status: 'A',
      headLines: 3000,
      added: 3000,
      deleted: 0,
    },
    // Ignored: deleted test file and non-test production file
    {
      path: 'packages/cli/src/deleted.test.ts',
      status: 'D',
      headLines: 0,
      added: 0,
      deleted: 3000,
    },
    {
      path: 'packages/serve/src/server.ts',
      status: 'M',
      headLines: 4000,
      added: 500,
      deleted: 0,
    },
  ]);

  assert.deepEqual(
    result.red.map((item) => item.path),
    [
      'packages/core/src/huge-new.test.ts',
      'packages/channels/base/src/ChannelBase.test.ts',
      'packages/cli/src/crossed-ceiling.test.ts',
    ],
  );
  assert.deepEqual(
    result.yellow.map((item) => item.path),
    [
      'packages/core/src/medium-new.test.ts',
      'packages/cli/src/mid-big-edit.test.ts',
    ],
  );
  assert.deepEqual(
    result.green.map((item) => item.path),
    [
      'packages/core/src/small-new.test.ts',
      'packages/cli/src/mid-small-edit.test.ts',
      'packages/serve/src/server.test.ts',
      'packages/acp-bridge/src/bridge.test.ts',
    ],
  );
});

test('renderAnnotations and renderSummary reflect blocking, advisory, and bypassed states', () => {
  const result = evaluateTestFileSizes([
    {
      path: 'packages/serve/src/server.test.ts',
      status: 'M',
      headLines: 57500,
      added: 60,
      deleted: 0,
    },
    {
      path: 'packages/core/src/medium.test.ts',
      status: 'A',
      headLines: 1300,
      added: 1300,
      deleted: 0,
    },
  ]);

  const blocking = renderAnnotations(result);
  assert.equal(blocking.length, 2);
  assert.match(
    blocking[0],
    /^::error file=packages\/serve\/src\/server\.test\.ts,line=1,title=Test file size limit::.*server\.<topic>\.test\.ts/,
  );
  assert.match(
    blocking[1],
    /^::warning file=packages\/core\/src\/medium\.test\.ts,line=1,title=Large test file::.*medium\.<topic>\.test\.ts/,
  );

  const bypassed = renderAnnotations(result, { bypassed: true });
  assert.match(
    bypassed[0],
    /^::warning file=packages\/serve\/src\/server\.test\.ts,line=1,title=Test file size limit \(bypassed\)::.*large-test-approved/,
  );

  const summary = renderSummary(result);
  assert.match(
    summary,
    /\| Blocked \| `packages\/serve\/src\/server\.test\.ts` \|/,
  );
  assert.match(
    summary,
    /\| Advisory \| `packages\/core\/src\/medium\.test\.ts` \|/,
  );

  const bypassedSummary = renderSummary(result, { bypassed: true });
  assert.match(bypassedSummary, /\| Bypassed \|/);
  assert.match(bypassedSummary, new RegExp(BYPASS_LABEL));

  assert.equal(renderSummary({ red: [], yellow: [], green: [] }), '');
});

test('measure fetches merge base with partial clone, cleans up filter, and evaluates only changed test files', async () => {
  const mergeBase = 'deadbeef'.repeat(5);
  const gitCalls = [];
  const readCalls = [];

  const { mergeBase: resolved, result } = await measure({
    fetchJson: async () => ({ merge_base_commit: { sha: mergeBase } }),
    runGit: async (...args) => {
      gitCalls.push(args.join(' '));
      if (args[0] === 'cat-file') throw new Error('missing');
      if (args.includes('--name-status')) {
        return [
          'M',
          'packages/serve/src/server.test.ts',
          'M',
          'packages/serve/src/server.ts',
          'D',
          'packages/cli/src/old.test.ts',
          '',
        ].join('\0');
      }
      if (args.includes('--numstat')) {
        return [
          '90\t10\tpackages/serve/src/server.test.ts',
          '500\t0\tpackages/serve/src/server.ts',
          '0\t1200\tpackages/cli/src/old.test.ts',
          '',
        ].join('\0');
      }
      return '';
    },
    readLines: (path) => {
      readCalls.push(path);
      return 3000;
    },
    repo: 'QwenLM/qwen-code',
    baseSha: 'base',
    headSha: 'head',
  });

  assert.equal(resolved, mergeBase);
  assert.deepEqual(readCalls, ['packages/serve/src/server.test.ts']);
  assert.equal(result.red.length, 1);
  assert.equal(result.red[0].netDelta, 80);
  assert.equal(result.red[0].baseLines, 2920);
  assert.equal(
    gitCalls.at(-1),
    'config --unset remote.origin.partialclonefilter',
  );
});

test('measure retries diff with promisor flags when mergeBase commit exists without base blobs', async () => {
  const mergeBase = 'cafebabe'.repeat(5);
  const gitCalls = [];

  const { result } = await measure({
    fetchJson: async () => ({ merge_base_commit: { sha: mergeBase } }),
    runGit: async (...args) => {
      gitCalls.push(args.join(' '));
      if (args[0] === 'cat-file') return '';
      if (args.includes('--name-status')) {
        return 'M\0scripts/tests/ci-platform-lanes.test.js\0M\0AGENTS.md\0';
      }
      if (args.includes('--numstat')) {
        if (!args.includes('extensions.partialClone=origin')) {
          throw new Error('fatal: unable to read missing-blob');
        }
        assert.ok(args.includes('--'));
        assert.ok(args.includes('scripts/tests/ci-platform-lanes.test.js'));
        assert.ok(!args.includes('AGENTS.md'));
        return '5\t1\tscripts/tests/ci-platform-lanes.test.js\0';
      }
      return '';
    },
    readLines: () => 2600,
    repo: 'QwenLM/qwen-code',
    baseSha: 'base',
    headSha: 'head',
  });

  assert.equal(result.red.length, 0);
  assert.equal(result.green.length, 1);
  assert.equal(gitCalls.filter((call) => call.includes('--numstat')).length, 2);
  assert.equal(
    gitCalls.at(-1),
    'config --unset remote.origin.partialclonefilter',
  );
});

test('measure skips numstat when no tracked test files changed', async () => {
  const mergeBase = '12345678'.repeat(5);
  const gitCalls = [];

  const { result } = await measure({
    fetchJson: async () => ({ merge_base_commit: { sha: mergeBase } }),
    runGit: async (...args) => {
      gitCalls.push(args.join(' '));
      if (args[0] === 'cat-file') return '';
      if (args.includes('--name-status')) {
        return 'M\0AGENTS.md\0D\0packages/cli/src/removed.test.ts\0';
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    },
    readLines: () => {
      throw new Error('should not read lines');
    },
    repo: 'QwenLM/qwen-code',
    baseSha: 'base',
    headSha: 'head',
  });

  assert.deepEqual(result, { red: [], yellow: [], green: [] });
  assert.equal(
    gitCalls.some((call) => call.includes('--numstat')),
    false,
  );
});

test('measure succeeds on real git repo left in blobless state by prior step', async () => {
  const execFileAsync = promisify(execFile);
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-partial-'));
  const gitSync = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const gitIn =
    (cwd) =>
    async (...args) => {
      const { stdout } = await execFileAsync('git', args, { cwd });
      return stdout;
    };

  try {
    const remote = join(dir, 'remote.git');
    const work = join(dir, 'work');
    const shallow = join(dir, 'shallow');
    mkdirSync(remote);
    mkdirSync(work);

    gitSync(remote, 'init', '--bare', '--initial-branch=main');
    gitSync(remote, 'config', 'uploadpack.allowFilter', 'true');
    gitSync(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');

    gitSync(work, 'init', '--initial-branch=main');
    gitSync(work, 'config', 'user.email', 'test@example.com');
    gitSync(work, 'config', 'user.name', 'Test');
    mkdirSync(join(work, 'scripts/tests'), { recursive: true });
    writeFileSync(
      join(work, 'scripts/tests/example.test.js'),
      'line\n'.repeat(10),
    );
    writeFileSync(join(work, 'AGENTS.md'), 'doc\n');
    gitSync(work, 'add', '.');
    gitSync(work, 'commit', '-m', 'base');
    const baseSha = gitSync(work, 'rev-parse', 'HEAD');

    writeFileSync(
      join(work, 'scripts/tests/example.test.js'),
      'line\n'.repeat(14),
    );
    writeFileSync(join(work, 'AGENTS.md'), 'doc\nupdated\n');
    gitSync(work, 'commit', '-am', 'head');
    const headSha = gitSync(work, 'rev-parse', 'HEAD');

    gitSync(work, 'remote', 'add', 'origin', remote);
    gitSync(work, 'push', 'origin', 'HEAD:refs/heads/main');

    // Mirror lint_and_static after Report test growth: depth-1 checkout,
    // blobless depth-1 fetch of mergeBase, then partialclonefilter unset.
    gitSync(
      dir,
      'clone',
      '--depth=1',
      '-b',
      'main',
      pathToFileURL(remote).href,
      shallow,
    );
    gitSync(
      shallow,
      '-c',
      'extensions.partialClone=origin',
      '-c',
      'remote.origin.promisor=true',
      'fetch',
      '--no-tags',
      '--depth=1',
      '--filter=blob:none',
      'origin',
      baseSha,
    );
    gitSync(shallow, 'config', '--unset', 'remote.origin.partialclonefilter');

    const { result } = await measure({
      fetchJson: async () => ({ merge_base_commit: { sha: baseSha } }),
      runGit: gitIn(shallow),
      readLines: (filePath) =>
        countLogicalLines(readFileSync(join(shallow, filePath), 'utf8')),
      repo: 'QwenLM/qwen-code',
      baseSha,
      headSha,
    });

    assert.equal(result.red.length, 0);
    assert.equal(result.yellow.length, 0);
    assert.equal(result.green.length, 1);
    assert.equal(result.green[0].path, 'scripts/tests/example.test.js');
    assert.equal(result.green[0].baseLines, 10);
    assert.equal(result.green[0].headLines, 14);
    assert.equal(result.green[0].netDelta, 4);

    assert.throws(() =>
      gitSync(shallow, 'config', '--get', 'remote.origin.partialclonefilter'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('measure reads headLines from headSha rather than a trial-merged working tree', async () => {
  const mergeBase = '12345678'.repeat(5);
  const headSha = 'abcdef01'.repeat(5);
  const { result } = await measure({
    fetchJson: async () => ({ merge_base_commit: { sha: mergeBase } }),
    runGit: async (...args) => {
      if (args[0] === 'cat-file') return '';
      if (args.includes('--name-status')) {
        return 'M\0scripts/tests/example.test.js\0';
      }
      if (args.includes('--numstat')) {
        return '10\t2\tscripts/tests/example.test.js\0';
      }
      if (
        args[0] === 'show' &&
        args[1] === `${headSha}:scripts/tests/example.test.js`
      ) {
        return 'line\n'.repeat(42);
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    },
    repo: 'QwenLM/qwen-code',
    baseSha: 'base',
    headSha,
  });

  assert.equal(result.red.length, 0);
  assert.equal(result.green.length, 1);
  assert.equal(result.green[0].headLines, 42);
  assert.equal(result.green[0].netDelta, 8);
});

test('measure detects non-ASCII test filenames via NUL-delimited diffs', async () => {
  const execFileAsync = promisify(execFile);
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-unicode-'));
  const gitSync = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const gitIn =
    (cwd) =>
    async (...args) => {
      const { stdout } = await execFileAsync('git', args, { cwd });
      return stdout;
    };

  try {
    const work = join(dir, 'work');
    mkdirSync(work);
    gitSync(work, 'init', '--initial-branch=main');
    gitSync(work, 'config', 'user.email', 'test@example.com');
    gitSync(work, 'config', 'user.name', 'Test');
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    writeFileSync(
      join(work, 'packages/core/src/计数器.test.ts'),
      'line\n'.repeat(1200),
    );
    gitSync(work, 'add', '.');
    gitSync(work, 'commit', '-m', 'base');
    const baseSha = gitSync(work, 'rev-parse', 'HEAD');

    writeFileSync(
      join(work, 'packages/core/src/计数器.test.ts'),
      'line\n'.repeat(1210),
    );
    gitSync(work, 'commit', '-am', 'head');
    const headSha = gitSync(work, 'rev-parse', 'HEAD');

    const { result } = await measure({
      fetchJson: async () => ({ merge_base_commit: { sha: baseSha } }),
      runGit: gitIn(work),
      readLines: (filePath) =>
        countLogicalLines(readFileSync(join(work, filePath), 'utf8')),
      repo: 'QwenLM/qwen-code',
      baseSha,
      headSha,
    });

    assert.equal(result.green.length, 1);
    assert.equal(result.green[0].path, 'packages/core/src/计数器.test.ts');
    assert.equal(result.green[0].netDelta, 10);
    assert.equal(result.green[0].headLines, 1210);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hasBypassLabel checks live PR labels for large-test-approved', async () => {
  assert.equal(
    await hasBypassLabel({
      fetchJson: async (path) => {
        assert.equal(path, '/repos/o/r/pulls/42');
        return { labels: [{ name: 'ci' }, { name: BYPASS_LABEL }] };
      },
      repo: 'o/r',
      prNumber: '42',
    }),
    true,
  );
  assert.equal(
    await hasBypassLabel({
      fetchJson: async () => ({ labels: [{ name: 'ci' }] }),
      repo: 'o/r',
      prNumber: '42',
    }),
    false,
  );
  assert.equal(
    await hasBypassLabel({
      fetchJson: async () => {
        throw new Error('should not fetch');
      },
      repo: 'o/r',
      prNumber: '',
    }),
    false,
  );
});

test('main fails closed when required environment variables are missing', async () => {
  const prevExitCode = process.exitCode;
  const keys = ['GITHUB_TOKEN', 'BASE_SHA', 'HEAD_SHA', 'GITHUB_REPOSITORY'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.exitCode = 0;
    for (const k of keys) delete process.env[k];
    await main();
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prevExitCode;
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('main fails closed when measurement throws', async () => {
  const prevExitCode = process.exitCode;
  const keys = [
    'GITHUB_TOKEN',
    'BASE_SHA',
    'HEAD_SHA',
    'GITHUB_REPOSITORY',
    'PR_NUMBER',
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.exitCode = 0;
    process.env.GITHUB_TOKEN = 'x';
    process.env.BASE_SHA = 'base';
    process.env.HEAD_SHA = 'head';
    process.env.GITHUB_REPOSITORY = 'o/r';
    delete process.env.PR_NUMBER;
    await main({
      measureFn: async () => {
        throw new Error('merge-base fetch failed');
      },
    });
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prevExitCode;
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('main supports offline --base/--head mode using git merge-base without GITHUB_TOKEN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-offline-'));
  const gitSync = (cwd, ...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  try {
    const work = join(dir, 'work');
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    gitSync(work, 'init', '--initial-branch=main');
    writeFileSync(
      join(work, 'packages/core/src/big.test.ts'),
      'line\n'.repeat(2600),
    );
    gitSync(work, 'add', '.');
    gitSync(work, 'commit', '-m', 'base');
    const baseSha = gitSync(work, 'rev-parse', 'HEAD');

    gitSync(work, 'checkout', '-b', 'feat/offline');
    writeFileSync(
      join(work, 'packages/core/src/big.test.ts'),
      'line\n'.repeat(2640),
    );
    gitSync(work, 'commit', '-am', 'grow oversized test');
    const badHead = gitSync(work, 'rev-parse', 'HEAD');

    // Shrink in working tree to verify --head measures the committed blob, not disk.
    writeFileSync(
      join(work, 'packages/core/src/big.test.ts'),
      'line\n'.repeat(10),
    );

    const scriptPath = join(
      repoRoot,
      '.github/scripts/check-test-file-size.mjs',
    );
    const cleanEnv = { ...process.env };
    delete cleanEnv.GITHUB_TOKEN;
    delete cleanEnv.GITHUB_REPOSITORY;
    delete cleanEnv.BASE_SHA;
    delete cleanEnv.HEAD_SHA;

    let failed = null;
    try {
      execFileSync(
        process.execPath,
        [scriptPath, '--base', baseSha, '--head', badHead, '--json'],
        { cwd: work, encoding: 'utf8', env: cleanEnv },
      );
    } catch (error) {
      failed = error;
    }
    assert.ok(failed, 'expected oversized test growth to exit non-zero');
    assert.equal(failed.status, 1);
    const parsed = JSON.parse(failed.stdout);
    assert.equal(parsed.red.length, 1);
    assert.equal(parsed.red[0].path, 'packages/core/src/big.test.ts');
    assert.equal(parsed.red[0].headLines, 2640);
    assert.equal(parsed.red[0].netDelta, 40);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('offline --base/--head mode fails closed instead of fetching a missing object', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-offline-nonet-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const gitSync = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();
  // Probe with the transport blocked, or the probe itself fetches the object.
  const blobMissing = (cwd, blob) => {
    try {
      execFileSync('git', ['cat-file', '-e', blob], {
        cwd,
        stdio: 'ignore',
        env: {
          ...process.env,
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOW_PROTOCOL: 'none',
        },
      });
      return false;
    } catch {
      return true;
    }
  };

  try {
    const origin = join(dir, 'origin.git');
    const work = join(dir, 'work');
    mkdirSync(origin);
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    gitSync(origin, 'init', '--bare', '--initial-branch=main');
    gitSync(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');

    gitSync(work, 'init', '--initial-branch=main');
    // Keeps the base blob loose so it can be removed below.
    gitSync(work, 'config', 'gc.auto', '0');
    gitSync(work, 'remote', 'add', 'origin', origin);
    writeFileSync(
      join(work, 'packages/core/src/big.test.ts'),
      'line\n'.repeat(2600),
    );
    gitSync(work, 'add', '.');
    gitSync(work, 'commit', '-m', 'base');
    const baseSha = gitSync(work, 'rev-parse', 'HEAD');
    const baseBlob = gitSync(
      work,
      'rev-parse',
      'HEAD:packages/core/src/big.test.ts',
    );

    writeFileSync(
      join(work, 'packages/core/src/big.test.ts'),
      'line\n'.repeat(2640),
    );
    gitSync(work, 'commit', '-am', 'grow oversized test');
    const headSha = gitSync(work, 'rev-parse', 'HEAD');
    gitSync(work, 'push', 'origin', 'HEAD:refs/heads/main');

    // Blobless-clone shape without `--filter`: the base blob is gone locally
    // and `origin` is the promisor remote able to serve it.
    rmSync(
      join(work, '.git', 'objects', baseBlob.slice(0, 2), baseBlob.slice(2)),
    );
    gitSync(work, 'config', 'core.repositoryformatversion', '1');
    gitSync(work, 'config', 'extensions.partialClone', 'origin');
    gitSync(work, 'config', 'remote.origin.promisor', 'true');
    assert.ok(blobMissing(work, baseBlob), 'fixture must start blobless');

    const scriptPath = join(
      repoRoot,
      '.github/scripts/check-test-file-size.mjs',
    );
    const cleanEnv = { ...process.env };
    delete cleanEnv.GITHUB_TOKEN;
    delete cleanEnv.GITHUB_REPOSITORY;
    delete cleanEnv.BASE_SHA;
    delete cleanEnv.HEAD_SHA;

    let failed = null;
    try {
      execFileSync(
        process.execPath,
        [scriptPath, '--base', baseSha, '--head', headSha, '--json'],
        { cwd: work, encoding: 'utf8', env: cleanEnv },
      );
    } catch (error) {
      failed = error;
    }
    assert.ok(failed, 'expected offline mode to fail closed on a missing blob');
    assert.equal(failed.status, 1);
    assert.ok(
      blobMissing(work, baseBlob),
      'offline mode must not fetch the missing blob',
    );
    assert.match(failed.stdout, /could not run/);

    // Positive control: unclamped, the same blob is one lazy fetch away, so the
    // assertions above cannot pass on a fixture with nothing to fetch.
    gitSync(
      work,
      'diff',
      '--numstat',
      '--no-renames',
      baseSha,
      headSha,
      '--',
      'packages/core/src/big.test.ts',
    );
    assert.equal(blobMissing(work, baseBlob), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ci.yml wires check-test-file-size in lint_and_static before incremental lint fetch', () => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const jobStart = ci.indexOf('\n  lint_and_static:');
  const jobEnd = ci.indexOf('\n  test_macos:', jobStart);
  assert.ok(jobStart > 0 && jobEnd > jobStart, 'lint_and_static job not found');
  const job = ci.slice(jobStart, jobEnd);

  const growthStep = job.indexOf("- name: 'Report test growth'");
  const sizeStep = job.indexOf("- name: 'Check test file size'");
  const lintFetchStep = job.indexOf("- name: 'Fetch incremental lint history'");
  assert.ok(sizeStep > growthStep && sizeStep < lintFetchStep);

  const stepBlock = job.slice(
    sizeStep,
    job.indexOf('\n      - name:', sizeStep + 1),
  );
  assert.equal(
    stepBlock.match(/^ {8}if: "(.*)"$/m)?.[1],
    "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' }}",
  );
  assert.doesNotMatch(
    stepBlock,
    /continue-on-error:\s*true/,
    'hard-limit violations must fail the step',
  );
  assert.ok(
    stepBlock.includes('node .github/scripts/check-test-file-size.mjs'),
  );
  for (const pattern of [
    /^ {10}GITHUB_TOKEN: '\$\{\{ secrets\.GITHUB_TOKEN \}\}'$/m,
    /^ {10}BASE_SHA: '\$\{\{ github\.event\.pull_request\.base\.sha \}\}'$/m,
    /^ {10}HEAD_SHA: '\$\{\{ github\.event\.pull_request\.head\.sha \}\}'$/m,
    /^ {10}PR_NUMBER: '\$\{\{ github\.event\.pull_request\.number \}\}'$/m,
  ]) {
    assert.match(stepBlock, pattern);
  }

  for (const list of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
    const line = ci.split('\n').find((l) => l.trim().startsWith(`${list}:`));
    assert.ok(
      line?.includes('.github/scripts/check-test-file-size.test.mjs'),
      `${list} must run this test`,
    );
  }
});
