/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const cacheScriptPath = resolve('.github/scripts/release-build-cache.sh');
const releaseStepScriptPath = resolve('.github/scripts/run-release-step.sh');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const hasRealFlock =
  process.platform !== 'win32' &&
  spawnSync('sh', ['-c', 'command -v flock'], { stdio: 'ignore' }).status === 0;

const runAsync = (command, args, options) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, options);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolvePromise({ status, stdout, stderr });
    });
  });

const parseOutputs = (filePath) =>
  Object.fromEntries(
    readFileSync(filePath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const idx = line.indexOf('=');
        return [line.slice(0, idx), line.slice(idx + 1)];
      }),
  );

describe.skipIf(process.platform === 'win32')(
  'release build archive slimming and host-local cache',
  () => {
    let root;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'release-build-cache-'));
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it('packs a slimmed tar.xz excluding tsbuildinfo and compiled tests, emits sha256, and seeds self-hosted cache', () => {
      const workDir = join(root, 'repo');
      const runnerTemp = join(root, 'runner-temp');
      const cacheDir = join(root, 'cache');
      const githubOutput = join(root, 'github-output');
      mkdirSync(runnerTemp, { recursive: true });
      writeFileSync(githubOutput, '');

      const files = [
        'dist/cli.js',
        'packages/web-templates/src/generated/index.js',
        'packages/cli/dist/src/index.js',
        'packages/cli/dist/src/ui/app.test.js',
        'packages/cli/dist/src/ui/app.test.js.map',
        'packages/cli/dist/src/ui/app.test.d.ts',
        'packages/cli/dist/src/ui/app.test.d.ts.map',
        'packages/cli/dist/tsconfig.tsbuildinfo',
        'packages/core/dist/src/core.js',
        'packages/core/dist/src/core.test.js',
        'packages/serve/dist/server.js',
        'packages/serve/dist/server.test.d.ts',
        'packages/cli/node_modules/nested/dist/ignored.js',
      ];
      for (const rel of files) {
        const full = join(workDir, rel);
        mkdirSync(resolve(full, '..'), { recursive: true });
        writeFileSync(full, `content:${rel}\n`);
      }

      const result = spawnSync('bash', [releaseStepScriptPath, 'pack-build'], {
        cwd: workDir,
        env: {
          ...process.env,
          RUNNER_TEMP: runnerTemp,
          RUNNER_ENVIRONMENT: 'self-hosted',
          RELEASE_BUILD_CACHE_DIR: cacheDir,
          GITHUB_OUTPUT: githubOutput,
        },
        encoding: 'utf8',
      });

      expect(result.status, result.stderr).toBe(0);
      const archivePath = join(runnerTemp, 'release-build.tar.xz');
      expect(existsSync(archivePath)).toBe(true);

      const outputs = parseOutputs(githubOutput);
      const expectedDigest = sha256(readFileSync(archivePath));
      expect(outputs.build_artifact_sha256).toBe(expectedDigest);

      const cachedPath = join(cacheDir, `${expectedDigest}.tar.xz`);
      expect(existsSync(cachedPath)).toBe(true);
      expect(sha256(readFileSync(cachedPath))).toBe(expectedDigest);

      const listResult = spawnSync('tar', ['-tJf', archivePath], {
        encoding: 'utf8',
      });
      expect(listResult.status, listResult.stderr).toBe(0);
      const entries = listResult.stdout.trim().split('\n');

      expect(entries).toContain('dist/cli.js');
      expect(entries).toContain(
        'packages/web-templates/src/generated/index.js',
      );
      expect(entries).toContain('packages/cli/dist/src/index.js');
      expect(entries).toContain('packages/core/dist/src/core.js');
      expect(entries).toContain('packages/serve/dist/server.js');
      expect(entries).not.toContain('packages/cli/dist/tsconfig.tsbuildinfo');
      expect(entries).not.toContain('packages/cli/dist/src/ui/app.test.js');
      expect(entries).not.toContain('packages/cli/dist/src/ui/app.test.js.map');
      expect(entries).not.toContain('packages/cli/dist/src/ui/app.test.d.ts');
      expect(entries).not.toContain(
        'packages/cli/dist/src/ui/app.test.d.ts.map',
      );
      expect(entries).not.toContain('packages/core/dist/src/core.test.js');
      expect(entries).not.toContain('packages/serve/dist/server.test.d.ts');
      expect(entries).not.toContain(
        'packages/cli/node_modules/nested/dist/ignored.js',
      );
    });

    it('restores a verified seeded archive on fast path without invoking gh', () => {
      const cacheDir = join(root, 'cache');
      const binDir = join(root, 'bin');
      const srcArchive = join(root, 'source.tar.xz');
      const dstArchive = join(root, 'dl/release-build.tar.xz');
      const githubOutput = join(root, 'output');
      const ghCalls = join(root, 'gh-calls');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(githubOutput, '');

      const bytes = Buffer.from('verified-release-archive-bytes');
      const digest = sha256(bytes);
      writeFileSync(srcArchive, bytes);

      // Stub gh to fail if ever called on a fast-path cache hit.
      const ghStub = join(binDir, 'gh');
      writeFileSync(
        ghStub,
        `#!/bin/sh\necho called >> "${ghCalls}"\nexit 99\n`,
      );
      chmodSync(ghStub, 0o755);

      const seedResult = spawnSync(
        'bash',
        [cacheScriptPath, 'seed', srcArchive, digest],
        {
          env: {
            ...process.env,
            RELEASE_BUILD_CACHE_DIR: cacheDir,
          },
          encoding: 'utf8',
        },
      );
      expect(seedResult.status, seedResult.stderr).toBe(0);

      const restoreResult = spawnSync(
        'bash',
        [cacheScriptPath, 'restore', dstArchive, digest],
        {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env['PATH']}`,
            RELEASE_BUILD_CACHE_DIR: cacheDir,
            GITHUB_OUTPUT: githubOutput,
            GH_TOKEN: 'test-token',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_RUN_ID: '12345',
          },
          encoding: 'utf8',
        },
      );
      expect(restoreResult.status, restoreResult.stderr).toBe(0);
      expect(parseOutputs(githubOutput)).toEqual({ cache_hit: 'true' });
      expect(existsSync(ghCalls)).toBe(false);
      expect(readFileSync(dstArchive).equals(bytes)).toBe(true);
    });

    it('downloads under host lock on miss, replaces corrupt cache entries, and serves subsequent hits locally', () => {
      const cacheDir = join(root, 'cache');
      const binDir = join(root, 'bin');
      const runnerTemp = join(root, 'runner-temp');
      const payloadFile = join(root, 'remote-archive.tar.xz');
      const ghCalls = join(root, 'gh-calls');
      const flockCalls = join(root, 'flock-calls');
      mkdirSync(cacheDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });

      const validBytes = Buffer.from('valid-remote-tar-xz-payload');
      const digest = sha256(validBytes);
      writeFileSync(payloadFile, validBytes);

      // Plant a corrupted entry at the target digest to verify recovery.
      writeFileSync(join(cacheDir, `${digest}.tar.xz`), 'corrupted-bytes');

      const flockStub = join(binDir, 'flock');
      writeFileSync(
        flockStub,
        `#!/bin/sh\necho "$*" >> "${flockCalls}"\nexit 0\n`,
      );
      chmodSync(flockStub, 0o755);

      const ghStub = join(binDir, 'gh');
      writeFileSync(
        ghStub,
        `#!/bin/sh
echo "$*" >> "${ghCalls}"
dir=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--dir" ]; then
    dir="$2"
    shift 2
    continue
  fi
  shift
done
cp "${payloadFile}" "$dir/release-build.tar.xz"
`,
      );
      chmodSync(ghStub, 0o755);

      const output1 = join(root, 'output1');
      const dst1 = join(root, 'dst1/release-build.tar.xz');
      writeFileSync(output1, '');

      const env = {
        ...process.env,
        PATH: `${binDir}:${process.env['PATH']}`,
        RUNNER_TEMP: runnerTemp,
        RELEASE_BUILD_CACHE_DIR: cacheDir,
        GH_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'QwenLM/qwen-code',
        GITHUB_RUN_ID: '55555',
      };

      const first = spawnSync(
        'bash',
        [cacheScriptPath, 'restore', dst1, digest],
        {
          env: { ...env, GITHUB_OUTPUT: output1 },
          encoding: 'utf8',
        },
      );
      expect(first.status, first.stderr).toBe(0);
      expect(parseOutputs(output1)).toEqual({ cache_hit: 'true' });
      expect(readFileSync(dst1).equals(validBytes)).toBe(true);
      expect(readFileSync(flockCalls, 'utf8').trim().split('\n')).toHaveLength(
        1,
      );
      expect(readFileSync(ghCalls, 'utf8').trim().split('\n')).toHaveLength(1);

      const output2 = join(root, 'output2');
      const dst2 = join(root, 'dst2/release-build.tar.xz');
      writeFileSync(output2, '');

      const second = spawnSync(
        'bash',
        [cacheScriptPath, 'restore', dst2, digest],
        {
          env: { ...env, GITHUB_OUTPUT: output2 },
          encoding: 'utf8',
        },
      );
      expect(second.status, second.stderr).toBe(0);
      expect(parseOutputs(output2)).toEqual({ cache_hit: 'true' });
      expect(readFileSync(dst2).equals(validBytes)).toBe(true);
      // Second caller hit the verified cache directly without re-downloading.
      expect(readFileSync(ghCalls, 'utf8').trim().split('\n')).toHaveLength(1);
    });

    it('falls back cleanly to actions/download-artifact when gh fails or returns mismatched digest', () => {
      const cacheDir = join(root, 'cache');
      const binDir = join(root, 'bin');
      const runnerTemp = join(root, 'runner-temp');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });

      const flockStub = join(binDir, 'flock');
      writeFileSync(flockStub, '#!/bin/sh\nexit 0\n');
      chmodSync(flockStub, 0o755);

      const expectedDigest = sha256(Buffer.from('expected-bytes'));

      // Case 1: gh returns wrong bytes
      const ghStub = join(binDir, 'gh');
      writeFileSync(
        ghStub,
        `#!/bin/sh
dir=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--dir" ]; then
    dir="$2"
    shift 2
    continue
  fi
  shift
done
printf 'tampered' > "$dir/release-build.tar.xz"
`,
      );
      chmodSync(ghStub, 0o755);

      const output1 = join(root, 'output-mismatch');
      const dst1 = join(root, 'dst-mismatch/release-build.tar.xz');
      writeFileSync(output1, '');
      const env = {
        ...process.env,
        PATH: `${binDir}:${process.env['PATH']}`,
        RUNNER_TEMP: runnerTemp,
        RELEASE_BUILD_CACHE_DIR: cacheDir,
        GH_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'QwenLM/qwen-code',
        GITHUB_RUN_ID: '66666',
      };

      const mismatch = spawnSync(
        'bash',
        [cacheScriptPath, 'restore', dst1, expectedDigest],
        {
          env: { ...env, GITHUB_OUTPUT: output1 },
          encoding: 'utf8',
        },
      );
      expect(mismatch.status, mismatch.stderr).toBe(0);
      expect(parseOutputs(output1)).toEqual({ cache_hit: 'false' });
      expect(existsSync(dst1)).toBe(false);
      expect(existsSync(join(cacheDir, `${expectedDigest}.tar.xz`))).toBe(
        false,
      );

      // Case 2: gh exits non-zero
      writeFileSync(ghStub, '#!/bin/sh\nexit 1\n');
      chmodSync(ghStub, 0o755);
      const output2 = join(root, 'output-error');
      writeFileSync(output2, '');
      const failed = spawnSync(
        'bash',
        [cacheScriptPath, 'restore', dst1, expectedDigest],
        {
          env: { ...env, GITHUB_OUTPUT: output2 },
          encoding: 'utf8',
        },
      );
      expect(failed.status, failed.stderr).toBe(0);
      expect(parseOutputs(output2)).toEqual({ cache_hit: 'false' });
    });

    it('rejects symlinks and bounds retained cache entries on both seed and fast-path hits', () => {
      const cacheDir = join(root, 'cache');
      const symlinkDir = join(root, 'symlink-cache');
      const binDir = join(root, 'bin');
      const runnerTemp = join(root, 'runner-temp');
      const ghCalls = join(root, 'gh-calls');
      mkdirSync(cacheDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });
      symlinkSync(cacheDir, symlinkDir);

      const bytes = Buffer.from('active-entry');
      const digest = sha256(bytes);
      const src = join(root, 'active.tar.xz');
      writeFileSync(src, bytes);
      // Pre-populate the real directory behind the symlink and provide full
      // download tooling so a missing symlink guard would either hit or call gh.
      writeFileSync(join(cacheDir, `${digest}.tar.xz`), bytes);

      const flockStub = join(binDir, 'flock');
      writeFileSync(flockStub, '#!/bin/sh\nexit 0\n');
      chmodSync(flockStub, 0o755);

      const ghStub = join(binDir, 'gh');
      writeFileSync(ghStub, `#!/bin/sh\necho called >> "${ghCalls}"\nexit 0\n`);
      chmodSync(ghStub, 0o755);

      // Symlinked cache dir must be refused cleanly for the right reason.
      const outputSym = join(root, 'output-sym');
      writeFileSync(outputSym, '');
      const symRes = spawnSync(
        'bash',
        [cacheScriptPath, 'restore', join(root, 'out.tar.xz'), digest],
        {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env['PATH']}`,
            RUNNER_TEMP: runnerTemp,
            RELEASE_BUILD_CACHE_DIR: symlinkDir,
            GITHUB_OUTPUT: outputSym,
            GH_TOKEN: 'test-token',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_RUN_ID: '88888',
          },
          encoding: 'utf8',
        },
      );
      expect(symRes.status, symRes.stderr).toBe(0);
      expect(parseOutputs(outputSym)).toEqual({ cache_hit: 'false' });
      expect(symRes.stdout).toContain(
        'Refusing to use symlinked release build cache directory',
      );
      expect(existsSync(ghCalls)).toBe(false);

      // Populate 3 older archives and seed a 4th with max_entries=2.
      rmSync(join(cacheDir, `${digest}.tar.xz`), { force: true });
      const now = Date.now();
      const olderDigests = ['a', 'b', 'c'].map((ch, idx) => {
        const d = ch.repeat(64);
        const p = join(cacheDir, `${d}.tar.xz`);
        writeFileSync(p, `old-${ch}`);
        const t = new Date(now - (idx + 2) * 60_000);
        utimesSync(p, t, t);
        return d;
      });

      const seedRes = spawnSync(
        'bash',
        [cacheScriptPath, 'seed', src, digest],
        {
          env: {
            ...process.env,
            RELEASE_BUILD_CACHE_DIR: cacheDir,
            RELEASE_BUILD_CACHE_MAX_ENTRIES: '2',
          },
          encoding: 'utf8',
        },
      );
      expect(seedRes.status, seedRes.stderr).toBe(0);
      expect(existsSync(join(cacheDir, `${digest}.tar.xz`))).toBe(true);
      // Newest older archive ('a') kept; older two ('b', 'c') evicted.
      expect(existsSync(join(cacheDir, `${olderDigests[0]}.tar.xz`))).toBe(
        true,
      );
      expect(existsSync(join(cacheDir, `${olderDigests[1]}.tar.xz`))).toBe(
        false,
      );
      expect(existsSync(join(cacheDir, `${olderDigests[2]}.tar.xz`))).toBe(
        false,
      );

      // Fast-path hit also sweeps stale/excess entries while keeping active digest.
      const extraOld = 'd'.repeat(64);
      const extraOldPath = join(cacheDir, `${extraOld}.tar.xz`);
      writeFileSync(extraOldPath, 'old-d');
      const expiredTime = new Date(now - 5 * 24 * 60 * 60 * 1000);
      utimesSync(extraOldPath, expiredTime, expiredTime);

      const outputHit = join(root, 'output-hit-sweep');
      const dstHit = join(root, 'dst-hit-sweep/release-build.tar.xz');
      writeFileSync(outputHit, '');
      const hitRes = spawnSync(
        'bash',
        [cacheScriptPath, 'restore', dstHit, digest],
        {
          env: {
            ...process.env,
            RELEASE_BUILD_CACHE_DIR: cacheDir,
            RELEASE_BUILD_CACHE_MAX_ENTRIES: '2',
            GITHUB_OUTPUT: outputHit,
          },
          encoding: 'utf8',
        },
      );
      expect(hitRes.status, hitRes.stderr).toBe(0);
      expect(parseOutputs(outputHit)).toEqual({ cache_hit: 'true' });
      expect(existsSync(join(cacheDir, `${digest}.tar.xz`))).toBe(true);
      expect(existsSync(extraOldPath)).toBe(false);
    });

    it('re-checks the cache after acquiring flock so a sibling-populated archive skips gh', () => {
      const cacheDir = join(root, 'cache');
      const binDir = join(root, 'bin');
      const runnerTemp = join(root, 'runner-temp');
      const payloadFile = join(root, 'sibling-payload.tar.xz');
      const ghCalls = join(root, 'gh-calls');
      const output = join(root, 'output-sibling');
      const dst = join(root, 'dst-sibling/release-build.tar.xz');
      mkdirSync(cacheDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });
      writeFileSync(output, '');

      const validBytes = Buffer.from('populated-by-sibling-while-waiting');
      const digest = sha256(validBytes);
      writeFileSync(payloadFile, validBytes);

      // Simulate a sibling runner finishing its download while flock waits.
      const flockStub = join(binDir, 'flock');
      writeFileSync(
        flockStub,
        `#!/bin/sh\ncp "${payloadFile}" "${cacheDir}/${digest}.tar.xz"\nexit 0\n`,
      );
      chmodSync(flockStub, 0o755);

      const ghStub = join(binDir, 'gh');
      writeFileSync(
        ghStub,
        `#!/bin/sh\necho called >> "${ghCalls}"\nexit 99\n`,
      );
      chmodSync(ghStub, 0o755);

      const result = spawnSync(
        'bash',
        [cacheScriptPath, 'restore', dst, digest],
        {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env['PATH']}`,
            RUNNER_TEMP: runnerTemp,
            RELEASE_BUILD_CACHE_DIR: cacheDir,
            GITHUB_OUTPUT: output,
            GH_TOKEN: 'test-token',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_RUN_ID: '77777',
          },
          encoding: 'utf8',
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(parseOutputs(output)).toEqual({ cache_hit: 'true' });
      expect(existsSync(ghCalls)).toBe(false);
      expect(readFileSync(dst).equals(validBytes)).toBe(true);
    });

    it.skipIf(!hasRealFlock)(
      'serializes concurrent restores with real flock so gh downloads once and handles lock timeouts cleanly',
      async () => {
        const cacheDir = join(root, 'cache');
        const binDir = join(root, 'bin');
        const runnerTemp = join(root, 'runner-temp');
        const payloadFile = join(root, 'concurrent-payload.tar.xz');
        const ghCalls = join(root, 'gh-calls');
        mkdirSync(cacheDir, { recursive: true });
        mkdirSync(binDir, { recursive: true });
        mkdirSync(runnerTemp, { recursive: true });

        const validBytes = Buffer.from('real-flock-concurrent-payload');
        const digest = sha256(validBytes);
        writeFileSync(payloadFile, validBytes);

        const ghStub = join(binDir, 'gh');
        writeFileSync(
          ghStub,
          `#!/bin/sh
echo "$$" >> "${ghCalls}"
sleep 0.8
dir=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--dir" ]; then
    dir="$2"
    shift 2
    continue
  fi
  shift
done
cp "${payloadFile}" "$dir/release-build.tar.xz"
`,
        );
        chmodSync(ghStub, 0o755);

        const out1 = join(root, 'conc-out1');
        const out2 = join(root, 'conc-out2');
        const dst1 = join(root, 'conc-dst1/release-build.tar.xz');
        const dst2 = join(root, 'conc-dst2/release-build.tar.xz');
        writeFileSync(out1, '');
        writeFileSync(out2, '');

        const baseEnv = {
          ...process.env,
          PATH: `${binDir}:${process.env['PATH']}`,
          RUNNER_TEMP: runnerTemp,
          RELEASE_BUILD_CACHE_DIR: cacheDir,
          GH_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          GITHUB_RUN_ID: '99999',
        };

        const [r1, r2] = await Promise.all([
          runAsync('bash', [cacheScriptPath, 'restore', dst1, digest], {
            env: { ...baseEnv, GITHUB_OUTPUT: out1 },
          }),
          runAsync('bash', [cacheScriptPath, 'restore', dst2, digest], {
            env: { ...baseEnv, GITHUB_OUTPUT: out2 },
          }),
        ]);

        expect(r1.status, r1.stderr).toBe(0);
        expect(r2.status, r2.stderr).toBe(0);
        expect(parseOutputs(out1)).toEqual({ cache_hit: 'true' });
        expect(parseOutputs(out2)).toEqual({ cache_hit: 'true' });
        expect(readFileSync(dst1).equals(validBytes)).toBe(true);
        expect(readFileSync(dst2).equals(validBytes)).toBe(true);
        expect(readFileSync(ghCalls, 'utf8').trim().split('\n')).toHaveLength(
          1,
        );
        const combined = r1.stdout + r2.stdout;
        expect(combined).toContain('Host-local release build cache POPULATED');
        expect(combined).toContain('Host-local release build cache HIT');

        // Verify lock wait timeout falls back cleanly without failing the job.
        const timeoutDigest = sha256(Buffer.from('timeout-payload'));
        const lockFile = join(cacheDir, `${timeoutDigest}.lock`);
        const readyFile = join(root, 'lock-ready');
        const holder = spawn(
          'flock',
          [lockFile, 'sh', '-c', 'touch "$1" && sleep 10', '_', readyFile],
          { detached: true, stdio: 'ignore' },
        );
        try {
          const deadline = Date.now() + 5000;
          while (!existsSync(readyFile) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
          expect(existsSync(readyFile)).toBe(true);

          const outTimeout = join(root, 'timeout-out');
          writeFileSync(outTimeout, '');
          const timeoutRes = spawnSync(
            'bash',
            [
              cacheScriptPath,
              'restore',
              join(root, 'timeout-dst/release-build.tar.xz'),
              timeoutDigest,
            ],
            {
              env: {
                ...baseEnv,
                RELEASE_BUILD_CACHE_LOCK_WAIT_SECONDS: '1',
                GITHUB_OUTPUT: outTimeout,
              },
              encoding: 'utf8',
            },
          );
          expect(timeoutRes.status, timeoutRes.stderr).toBe(0);
          expect(parseOutputs(outTimeout)).toEqual({ cache_hit: 'false' });
          expect(timeoutRes.stdout).toContain('Timed out waiting');
        } finally {
          if (holder.pid) {
            try {
              process.kill(-holder.pid, 'SIGKILL');
            } catch {
              holder.kill('SIGKILL');
            }
          }
        }
      },
    );
  },
);
