import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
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
    'packages/cli/src/serve/server.test.ts',
    'packages/acp-bridge/src/bridge.test.ts',
    'packages/channels/base/src/ChannelBase.test.ts',
    'packages/web-shell/client/App.test.tsx',
    'packages/sdk-typescript/test/unit/DaemonClient.spec.ts',
    'integration-tests/cli/smoke.test.ts',
    'scripts/tests/ts-file-size-ratchet.test.js',
    '.github/scripts/check-test-file-size.test.mjs',
  ]) {
    assert.equal(isTrackedTestFile(path), true, path);
  }

  for (const path of [
    'packages/core/src/ide/ide-client.ts',
    'packages/cli/src/serve/server.test-helpers.ts',
    'packages/cli/src/serve/__snapshots__/server.test.ts.snap',
    'packages/cli/dist/serve/server.test.js',
    'packages/cli/node_modules/pkg/foo.test.js',
    'packages/cli/src/foo.generated.ts',
    'packages/cli/src/foo.test.d.ts',
    'README.md',
  ]) {
    assert.equal(isTrackedTestFile(path), false, path);
  }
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
    suggestedSplitName('packages/cli/src/serve/server.test.ts'),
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
    // Green: existing oversized file with small assertion tweak (<= +50 net)
    {
      path: 'packages/cli/src/serve/server.test.ts',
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
    // Red: existing oversized file grown past the +50 net buffer
    {
      path: 'packages/channels/base/src/ChannelBase.test.ts',
      status: 'M',
      headLines: 27862,
      added: HARD_MAX_NET_GROWTH + 1,
      deleted: 0,
    },
    // Red: existing file pushed across the 2,500-line ceiling by > +50 net lines
    {
      path: 'packages/cli/src/crossed-ceiling.test.ts',
      status: 'M',
      headLines: HARD_LIMIT_LINES + 15,
      added: HARD_MAX_NET_GROWTH + 5,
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
      path: 'packages/cli/src/serve/server.ts',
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
      'packages/cli/src/serve/server.test.ts',
      'packages/acp-bridge/src/bridge.test.ts',
    ],
  );
});

test('renderAnnotations and renderSummary reflect blocking, advisory, and bypassed states', () => {
  const result = evaluateTestFileSizes([
    {
      path: 'packages/cli/src/serve/server.test.ts',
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
    /^::error file=packages\/cli\/src\/serve\/server\.test\.ts,line=1,title=Test file size limit::.*server\.<topic>\.test\.ts/,
  );
  assert.match(
    blocking[1],
    /^::warning file=packages\/core\/src\/medium\.test\.ts,line=1,title=Large test file::.*medium\.<topic>\.test\.ts/,
  );

  const bypassed = renderAnnotations(result, { bypassed: true });
  assert.match(
    bypassed[0],
    /^::warning file=packages\/cli\/src\/serve\/server\.test\.ts,line=1,title=Test file size limit \(bypassed\)::.*large-test-approved/,
  );

  const summary = renderSummary(result);
  assert.match(
    summary,
    /\| Blocked \| `packages\/cli\/src\/serve\/server\.test\.ts` \|/,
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
          'packages/cli/src/serve/server.test.ts',
          'M',
          'packages/cli/src/serve/server.ts',
          'D',
          'packages/cli/src/old.test.ts',
          '',
        ].join('\0');
      }
      if (args.includes('--numstat')) {
        return [
          '90\t10\tpackages/cli/src/serve/server.test.ts',
          '500\t0\tpackages/cli/src/serve/server.ts',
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
  assert.deepEqual(readCalls, ['packages/cli/src/serve/server.test.ts']);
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
      'line\n'.repeat(2660),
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
    assert.equal(parsed.red[0].headLines, 2660);
    assert.equal(parsed.red[0].netDelta, 60);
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
  // The step no longer fails the job itself: it records its outcome and
  // `Enforce file size guards` turns that into the verdict after every static
  // lane has reported. Both halves of that contract are pinned here and in
  // the enforcement test below — neither alone keeps the gate fatal.
  assert.match(stepBlock, /^ {8}id: 'test_file_size'$/m);
  assert.match(stepBlock, /^ {8}continue-on-error: true$/m);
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

test('ci.yml turns both deferred size guards into one fatal verdict after the static lanes', () => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const jobStart = ci.indexOf('\n  lint_and_static:');
  const jobEnd = ci.indexOf('\n  test_macos:', jobStart);
  const job = ci.slice(jobStart, jobEnd);
  const blockOf = (name) => {
    const at = job.indexOf(`- name: '${name}'`);
    assert.ok(at > 0, `${name} missing from lint_and_static`);
    return job.slice(at, job.indexOf('\n      - name:', at + 1));
  };

  const tsBlock = blockOf('Check TypeScript file sizes');
  assert.match(tsBlock, /^ {8}id: 'ts_file_size'$/m);
  assert.match(tsBlock, /^ {8}continue-on-error: true$/m);
  assert.ok(tsBlock.includes('node scripts/ts-file-size-ratchet.mjs'));
  assert.equal(
    tsBlock.match(/^ {8}if: "(.*)"$/m)?.[1],
    "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' && steps.ci_profile.outputs.ci_profile == 'full' && steps.ci_profile.outputs.scripts_unit != 'true' }}",
  );
  for (const key of ['GITHUB_TOKEN', 'BASE_SHA', 'HEAD_SHA', 'PR_NUMBER']) {
    assert.match(
      tsBlock,
      new RegExp(`^ {10}${key}: `, 'm'),
      `TS guard: ${key}`,
    );
  }
  // Both guards fetch the merge base at depth 1, so both stay above the
  // lint-history fetch whose shallow graft they would otherwise break.
  const fetchAt = job.indexOf("- name: 'Fetch incremental lint history'");
  assert.ok(fetchAt > 0, 'lint-history fetch step missing');
  for (const name of ['Check test file size', 'Check TypeScript file sizes']) {
    const at = job.indexOf(`- name: '${name}'`);
    assert.ok(at > 0, `${name} missing`);
    assert.ok(at < fetchAt, `${name} must precede the lint-history fetch`);
  }

  const enforceAt = job.indexOf("- name: 'Enforce file size guards'");
  assert.ok(enforceAt > 0, 'enforcement step missing');
  const enforce = blockOf('Enforce file size guards');
  assert.doesNotMatch(
    enforce,
    /continue-on-error/,
    'the verdict must be fatal',
  );
  assert.doesNotMatch(enforce, /\|\|\s*(true|:)/, 'must not swallow exit 1');
  assert.match(
    enforce,
    /^ {10}TEST_FILE_SIZE_OUTCOME: '\$\{\{ steps\.test_file_size\.outcome \}\}'$/m,
  );
  assert.match(
    enforce,
    /^ {10}TS_FILE_SIZE_OUTCOME: '\$\{\{ steps\.ts_file_size\.outcome \}\}'$/m,
  );
  for (const lane of [
    'Run ESLint',
    'Run actionlint',
    'Run shellcheck and yamllint',
    'Run Prettier',
    'Run sensitive keyword linter',
    'Run i18n check',
    'Run .github/scripts helper tests',
  ]) {
    const laneAt = job.indexOf(`- name: '${lane}'`);
    assert.ok(laneAt > 0, `${lane} missing`);
    assert.ok(enforceAt > laneAt, `the verdict must follow ${lane}`);
  }

  // Containment proves the wiring, not the verdict: run the shipped body
  // against every outcome pair. `outcome` is what continue-on-error leaves
  // behind ('failure'), while a skipped guard reads 'skipped' and must pass.
  const body = enforce.slice(enforce.indexOf('run: |-') + 'run: |-'.length);
  for (const [test, ts, expected] of [
    ['success', 'success', 0],
    ['skipped', 'skipped', 0],
    ['failure', 'success', 1],
    ['success', 'failure', 1],
    ['failure', 'failure', 1],
  ]) {
    const run = spawnSync('bash', ['-c', body], {
      env: {
        ...process.env,
        TEST_FILE_SIZE_OUTCOME: test,
        TS_FILE_SIZE_OUTCOME: ts,
      },
      encoding: 'utf8',
    });
    assert.equal(run.status, expected, `${test}/${ts}: ${run.stderr}`);
    if (expected === 1) {
      assert.match(run.stdout, /::error::file size guard\(s\) failed/);
      assert.match(run.stdout, /npm run check:file-sizes/);
    }
  }
});

test('the hard buffer is exactly +50 net lines', () => {
  assert.equal(HARD_MAX_NET_GROWTH, 50);
  const record = (added) => ({
    path: 'packages/cli/src/big.test.ts',
    status: 'M',
    headLines: 2600 + added,
    added,
    deleted: 0,
  });
  const at = evaluateTestFileSizes([record(HARD_MAX_NET_GROWTH)]);
  assert.deepEqual(at.red, []);
  assert.equal(at.green.length, 1);
  const over = evaluateTestFileSizes([record(HARD_MAX_NET_GROWTH + 1)]);
  assert.equal(over.red.length, 1);
  assert.equal(over.red[0].netDelta, 51);
});

// A hermetic fixture: the host's global core.hooksPath (an AK-scanning
// pre-push hook) otherwise rejects pushes to these throwaway remotes.
function initFixture(dir) {
  mkdirSync(dir, { recursive: true });
  const gitSync = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  gitSync('init', '--initial-branch=main');
  gitSync('config', 'user.email', 'test@example.com');
  gitSync('config', 'user.name', 'Test');
  gitSync('config', 'core.hooksPath', '/dev/null');
  gitSync('config', 'commit.gpgsign', 'false');
  return gitSync;
}

function runGuardCli(cwd, args) {
  const run = spawnSync(
    process.execPath,
    [join(repoRoot, '.github/scripts/check-test-file-size.mjs'), ...args],
    { cwd, encoding: 'utf8' },
  );
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

test('--local judges committed and uncommitted growth against the local merge base, without a token', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-local-'));
  try {
    const work = join(dir, 'work');
    const gitSync = initFixture(work);
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    const file = join(work, 'packages/core/src/big.test.ts');
    writeFileSync(file, 'line\n'.repeat(2600));
    gitSync('add', '.');
    gitSync('commit', '-m', 'base');
    gitSync('checkout', '-b', 'feature');
    writeFileSync(file, 'line\n'.repeat(2650));
    gitSync('commit', '-am', 'committed +50');
    // Uncommitted growth on top: the working tree, not just the branch tip.
    writeFileSync(file, 'line\n'.repeat(2651));

    const env = { ...process.env };
    delete env.GITHUB_TOKEN;
    delete env.BASE_SHA;
    delete env.HEAD_SHA;
    const run = spawnSync(
      process.execPath,
      [
        join(repoRoot, '.github/scripts/check-test-file-size.mjs'),
        '--local',
        '--json',
      ],
      { cwd: work, encoding: 'utf8', env },
    );
    assert.equal(run.status, 1, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.red.length, 1);
    assert.equal(result.red[0].baseLines, 2600);
    assert.equal(result.red[0].headLines, 2651);
    assert.equal(result.red[0].netDelta, 51);

    // An explicit base ref overrides the origin/main -> main -> HEAD~1 walk.
    const explicit = runGuardCli(work, ['--local', 'main', '--json']);
    assert.equal(explicit.status, 1, explicit.stderr);
    assert.equal(JSON.parse(explicit.stdout).red[0].netDelta, 51);

    // Shrinking back to the buffer is green on the same fixture.
    writeFileSync(file, 'line\n'.repeat(2650));
    const green = runGuardCli(work, ['--local', '--json']);
    assert.equal(green.status, 0, green.stderr);
    assert.deepEqual(JSON.parse(green.stdout).red, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--staged reads the index, so unstaged edits cannot mask what the commit contains', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-staged-'));
  try {
    const work = join(dir, 'work');
    const gitSync = initFixture(work);
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    const file = join(work, 'packages/core/src/big.test.ts');
    writeFileSync(file, 'line\n'.repeat(2600));
    writeFileSync(join(work, 'README.md'), 'doc\n');
    gitSync('add', '.');
    gitSync('commit', '-m', 'base');

    writeFileSync(file, 'line\n'.repeat(2651));
    gitSync('add', 'packages/core/src/big.test.ts');
    // The working tree now looks innocent; the index still carries +51.
    writeFileSync(file, 'line\n'.repeat(2600));

    const run = runGuardCli(work, ['--staged', '--json']);
    assert.equal(run.status, 1, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.red.length, 1);
    assert.equal(result.red[0].headLines, 2651);
    assert.equal(result.red[0].netDelta, 51);

    // An unrelated path selects nothing.
    const unrelated = runGuardCli(work, ['--staged', 'README.md', '--json']);
    assert.equal(unrelated.status, 0, unrelated.stderr);
    assert.deepEqual(JSON.parse(unrelated.stdout).red, []);

    // Re-staging at exactly +50 is green.
    writeFileSync(file, 'line\n'.repeat(2650));
    gitSync('add', 'packages/core/src/big.test.ts');
    const green = runGuardCli(work, ['--staged', '--json']);
    assert.equal(green.status, 0, green.stderr);
    assert.deepEqual(JSON.parse(green.stdout).red, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--staged with a file list judges the working tree, catching a formatter rewrite lint-staged has not re-staged yet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-staged-list-'));
  try {
    const work = join(dir, 'work');
    const gitSync = initFixture(work);
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    const file = join(work, 'packages/core/src/big.test.ts');
    writeFileSync(file, 'line\n'.repeat(2600));
    gitSync('add', '.');
    gitSync('commit', '-m', 'base');

    // What lint-staged looks like mid-chain: a small staged edit, then a task
    // (prettier --write) expands the working tree. The index is only updated
    // after the whole chain, so reading it here would miss the growth.
    writeFileSync(file, 'line\n'.repeat(2601));
    gitSync('add', 'packages/core/src/big.test.ts');
    writeFileSync(file, 'line\n'.repeat(2651));

    const listed = runGuardCli(work, [
      '--staged',
      'packages/core/src/big.test.ts',
      '--json',
    ]);
    assert.equal(listed.status, 1, listed.stderr);
    const result = JSON.parse(listed.stdout);
    assert.equal(result.red.length, 1);
    assert.equal(result.red[0].headLines, 2651);
    assert.equal(result.red[0].netDelta, 51);

    // Without the list the index is still authoritative, and it is within limits.
    const bare = runGuardCli(work, ['--staged', '--json']);
    assert.equal(bare.status, 0, bare.stderr);
    assert.deepEqual(JSON.parse(bare.stdout).red, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--local measures the same change from a subdirectory as from the root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-subdir-'));
  try {
    const work = join(dir, 'work');
    const gitSync = initFixture(work);
    mkdirSync(join(work, 'packages/core/src/sub'), { recursive: true });
    const file = join(work, 'packages/core/src/big.test.ts');
    writeFileSync(file, 'line\n'.repeat(2600));
    gitSync('add', '.');
    gitSync('commit', '-m', 'base');
    gitSync('checkout', '-b', 'feature');
    writeFileSync(file, 'line\n'.repeat(2800));

    const fromSub = spawnSync(
      process.execPath,
      [
        join(repoRoot, '.github/scripts/check-test-file-size.mjs'),
        '--local',
        '--json',
      ],
      { cwd: join(work, 'packages/core/src/sub'), encoding: 'utf8' },
    );
    assert.equal(fromSub.status, 1, fromSub.stderr);
    const result = JSON.parse(fromSub.stdout);
    assert.equal(result.red.length, 1);
    assert.equal(result.red[0].netDelta, 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--local judges an untracked oversized new test file before it is staged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-untracked-'));
  try {
    const work = join(dir, 'work');
    const gitSync = initFixture(work);
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    writeFileSync(join(work, 'README.md'), 'doc\n');
    gitSync('add', '.');
    gitSync('commit', '-m', 'base');
    gitSync('checkout', '-b', 'feature');
    writeFileSync(
      join(work, 'packages/core/src/BrandNew.test.ts'),
      'line\n'.repeat(2600),
    );
    const run = runGuardCli(work, ['--local', '--json']);
    assert.equal(run.status, 1, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.red.length, 1);
    assert.equal(result.red[0].path, 'packages/core/src/BrandNew.test.ts');
    assert.equal(result.red[0].isNew, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--local judges a -diff-attributed test file instead of dropping its numstat row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-binary-'));
  try {
    const work = join(dir, 'work');
    const gitSync = initFixture(work);
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    const file = join(work, 'packages/core/src/big.test.ts');
    writeFileSync(file, 'line\n'.repeat(2600));
    gitSync('add', '.');
    gitSync('commit', '-m', 'base');
    gitSync('checkout', '-b', 'feature');
    writeFileSync(join(work, '.gitattributes'), 'packages/core/src/** -diff\n');
    writeFileSync(file, 'line\n'.repeat(2800));
    gitSync('add', '.gitattributes');
    const run = runGuardCli(work, ['--local', '--json']);
    assert.equal(run.status, 1, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.red.length, 1);
    assert.equal(result.red[0].netDelta, 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a filename containing glob characters is judged, not dropped by pathspec matching', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-glob-'));
  try {
    const work = join(dir, 'work');
    const gitSync = initFixture(work);
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    const rel = 'packages/core/src/br[1]cket.test.ts';
    const file = join(work, rel);
    writeFileSync(file, 'line\n'.repeat(2600));
    gitSync('add', '.');
    gitSync('commit', '-m', 'base');
    gitSync('checkout', '-b', 'feature');
    writeFileSync(file, 'line\n'.repeat(2800));

    const local = runGuardCli(work, ['--local', '--json']);
    assert.equal(local.status, 1, local.stderr);
    const result = JSON.parse(local.stdout);
    assert.equal(result.red.length, 1);
    assert.equal(result.red[0].path, rel);
    assert.equal(result.red[0].netDelta, 200);

    gitSync('add', rel);
    const staged = runGuardCli(work, ['--staged', file, '--json']);
    assert.equal(staged.status, 1, staged.stderr);
    assert.equal(JSON.parse(staged.stdout).red[0].path, rel);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--staged skips a merge commit: incoming history is not authored growth', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-merge-'));
  try {
    const work = join(dir, 'work');
    const gitSync = initFixture(work);
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    const file = join(work, 'packages/core/src/big.test.ts');
    writeFileSync(file, 'line\n'.repeat(2600));
    gitSync('add', '.');
    gitSync('commit', '-m', 'base');
    gitSync('checkout', '-b', 'other');
    writeFileSync(file, 'line\n'.repeat(2800));
    gitSync('commit', '-am', 'upstream growth');
    gitSync('checkout', 'main');
    gitSync('merge', '--no-commit', '--no-ff', 'other');

    // MERGE_HEAD present: the index carries upstream's +200, which must not
    // block the merge commit locally.
    const merged = runGuardCli(work, ['--staged', '--json']);
    assert.equal(merged.status, 0, merged.stderr);
    assert.deepEqual(JSON.parse(merged.stdout).red, []);

    gitSync('merge', '--abort');
    // Control: without MERGE_HEAD the same staged growth is judged.
    writeFileSync(file, 'line\n'.repeat(2651));
    gitSync('add', 'packages/core/src/big.test.ts');
    const authored = runGuardCli(work, ['--staged', '--json']);
    assert.equal(authored.status, 1, authored.stderr);
    assert.equal(JSON.parse(authored.stdout).red[0].netDelta, 51);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--local names the resolved base on a pass and warns when it fell through to HEAD~1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-file-size-ladder-'));
  try {
    const work = join(dir, 'work');
    const gitSync = initFixture(work);
    mkdirSync(join(work, 'packages/core/src'), { recursive: true });
    const file = join(work, 'packages/core/src/big.test.ts');
    writeFileSync(file, 'line\n'.repeat(2600));
    gitSync('add', '.');
    gitSync('commit', '-m', 'base');
    // No origin and no main branch: the ladder must fall to HEAD~1 and say so.
    gitSync('branch', '-m', 'main', 'trunk');
    gitSync('checkout', '-b', 'feature');
    writeFileSync(file, 'line\n'.repeat(2800));
    gitSync('commit', '-am', 'grow');
    writeFileSync(join(work, 'README.md'), 'doc\n');
    gitSync('add', '.');
    gitSync('commit', '-m', 'unrelated');

    const run = runGuardCli(work, ['--local']);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /comparing only the last commit \(HEAD~1\)/);
    assert.match(
      run.stdout,
      /Test file size check passed \(base [0-9a-f]{12},/,
    );

    // An explicit base widens the scope without the fallback warning.
    const explicit = runGuardCli(work, ['--local', 'HEAD~2']);
    assert.equal(explicit.status, 1, explicit.stderr);
    assert.doesNotMatch(explicit.stderr, /HEAD~1\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
