/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import {
  IMMUTABLE_CACHE_CONTROL,
  UPLOAD_ATTEMPT_TIMEOUT_MS,
  parseArgs,
  probeRemoteAsset,
  publishOrVerifyExportRenderer,
  readAndVerifyManifest,
  sha384Integrity,
} from '../publish-export-renderer-oss.js';

const tempDirs = [];

function createTempFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'export-renderer-oss-'));
  tempDirs.push(dir);
  const jsBytes = Buffer.from('console.log("renderer");\n');
  const cssBytes = Buffer.from('.transcript { color: red; }\n');
  const jsIntegrity = sha384Integrity(jsBytes);
  const cssIntegrity = sha384Integrity(cssBytes);
  const jsHex = createHash('sha384').update(jsBytes).digest('hex').slice(0, 32);
  const cssHex = createHash('sha384')
    .update(cssBytes)
    .digest('hex')
    .slice(0, 32);
  const baseUrl =
    'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer';
  const manifest = {
    assets: [
      {
        file: 'export-transcript-document.js',
        contentType: 'application/javascript; charset=utf-8',
        objectKey: `export-renderer/sha384-${jsHex}/export-transcript-document.js`,
        url: `${baseUrl}/sha384-${jsHex}/export-transcript-document.js`,
        integrity: jsIntegrity,
        bytes: jsBytes.byteLength,
      },
      {
        file: 'export-transcript-document.css',
        contentType: 'text/css; charset=utf-8',
        objectKey: `export-renderer/sha384-${cssHex}/export-transcript-document.css`,
        url: `${baseUrl}/sha384-${cssHex}/export-transcript-document.css`,
        integrity: cssIntegrity,
        bytes: cssBytes.byteLength,
      },
    ],
  };
  writeFileSync(join(dir, 'export-transcript-document.js'), jsBytes);
  writeFileSync(join(dir, 'export-transcript-document.css'), cssBytes);
  const manifestPath = join(dir, 'export-transcript-renderer-manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return { dir, manifestPath, manifest, jsBytes, cssBytes };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('publish-export-renderer-oss', () => {
  it('validates local manifest bytes and sha384 digests before upload', () => {
    const { dir, manifestPath } = createTempFixture();
    const assets = readAndVerifyManifest(manifestPath);
    expect(assets).toHaveLength(2);

    writeFileSync(join(dir, 'export-transcript-document.js'), 'tampered');
    expect(() => readAndVerifyManifest(manifestPath)).toThrow(
      /sha384 mismatch/,
    );
  });

  it('rejects a manifest that disagrees with the published asset destination', () => {
    const { manifestPath, manifest } = createTempFixture();
    manifest.assets[0].objectKey = manifest.assets[1].objectKey;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(() => readAndVerifyManifest(manifestPath)).toThrow(
      /does not match its OSS URL, key or content type/,
    );
  });

  it('requires Access-Control-Allow-Origin: * for Origin: null probes', async () => {
    const bytes = Buffer.from('ok');
    const integrity = sha384Integrity(bytes);
    const missingCors = await probeRemoteAsset(
      'https://oss.example/test.js',
      integrity,
      {
        fetchImpl: async () => new Response(bytes, { status: 200 }),
      },
    );
    expect(missingCors.ok).toBe(false);
    expect(missingCors.reason).toContain('Access-Control-Allow-Origin');

    const withCors = await probeRemoteAsset(
      'https://oss.example/test.js',
      integrity,
      {
        fetchImpl: async (_url, init) => {
          expect(init.headers.Origin).toBe('null');
          return new Response(bytes, {
            status: 200,
            headers: { 'access-control-allow-origin': '*' },
          });
        },
      },
    );
    expect(withCors).toEqual({ ok: true });
  });

  it('treats an interrupted response body read as a retryable probe failure', async () => {
    const integrity = sha384Integrity(Buffer.from('ok'));
    const result = await probeRemoteAsset(
      'https://oss.example/test.js',
      integrity,
      {
        fetchImpl: async () => ({
          status: 200,
          headers: { get: () => '*' },
          arrayBuffer: async () => {
            throw new Error('connection reset mid-download');
          },
        }),
      },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('body read failed');
  });

  it('reports a remote sha384 digest mismatch as a probe failure', async () => {
    const integrity = sha384Integrity(Buffer.from('expected'));
    const result = await probeRemoteAsset(
      'https://oss.example/test.js',
      integrity,
      {
        fetchImpl: async () =>
          new Response(Buffer.from('tampered'), {
            status: 200,
            headers: { 'access-control-allow-origin': '*' },
          }),
      },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('sha384 mismatch');
  });

  it('shares one verification deadline across all assets', async () => {
    const { manifestPath, manifest } = createTempFixture();
    const args = parseArgs([
      '--manifest',
      manifestPath,
      '--verify-only',
      '--max-time',
      '5',
      '--retry-delay',
      '1',
    ]);
    const fetchImpl = vi.fn(
      async () => new Response('Not Found', { status: 404 }),
    );
    let nowMs = 0;
    const sleepAsync = vi.fn(async (ms) => {
      nowMs += ms;
    });
    await expect(
      publishOrVerifyExportRenderer(args, {
        fetchImpl,
        sleepAsync,
        now: () => nowMs,
      }),
    ).rejects.toThrow(/Failed to verify published export renderer/);
    const probedUrls = fetchImpl.mock.calls.map(([url]) => url);
    expect(probedUrls).toContain(manifest.assets[0].url);
    expect(probedUrls).not.toContain(manifest.assets[1].url);
  });

  it('skips upload when asset is already live and uploads missing ones with immutable metadata', async () => {
    const { dir, manifestPath, manifest, jsBytes, cssBytes } =
      createTempFixture();
    const ossLogPath = join(dir, 'ossutil.log');
    const fakeOssutil = join(dir, 'fake-ossutil.mjs');
    writeFileSync(
      fakeOssutil,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(ossLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
    );
    chmodSync(fakeOssutil, 0o755);

    const uploaded = new Set([manifest.assets[1].url]);
    const fetchImpl = vi.fn(async (url) => {
      if (!uploaded.has(url)) {
        return new Response('Not Found', { status: 404 });
      }
      const body = url.endsWith('.js') ? jsBytes : cssBytes;
      return new Response(body, {
        status: 200,
        headers: { 'access-control-allow-origin': '*' },
      });
    });

    const args = parseArgs([
      '--manifest',
      manifestPath,
      '--bucket',
      'qwen-code-assets',
      '--config',
      join(dir, '.ossutilconfig'),
      '--max-time',
      '5',
      '--retry-delay',
      '0',
    ]);

    // Simulate ossutil making the uploaded JS immediately live on next probe.
    const origFetch = fetchImpl;
    let callsForJs = 0;
    const statefulFetch = async (url, init) => {
      if (url === manifest.assets[0].url) {
        callsForJs += 1;
        if (callsForJs >= 2) {
          uploaded.add(url);
        }
      }
      return origFetch(url, init);
    };

    await publishOrVerifyExportRenderer(args, {
      fetchImpl: statefulFetch,
      ossutilCommand: process.execPath,
      ossutilCommandArgs: [fakeOssutil],
      sleep: () => {},
      sleepAsync: async () => {},
    });

    const calls = readFileSync(ossLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    // CSS was already live, so only JS was uploaded.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--acl');
    expect(calls[0]).toContain('public-read');
    expect(calls[0]).toContain('--meta');
    expect(calls[0]).toContain(
      `Cache-Control:${IMMUTABLE_CACHE_CONTROL}#Content-Type:application/javascript; charset=utf-8`,
    );
  });

  it('does not let upload retries consume the post-upload verification budget', async () => {
    const { dir, manifestPath, manifest, jsBytes, cssBytes } =
      createTempFixture();
    const attemptPath = join(dir, 'upload-attempts.txt');
    const fakeOssutil = join(dir, 'fake-ossutil.mjs');
    writeFileSync(
      fakeOssutil,
      `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const p = ${JSON.stringify(attemptPath)};
const n = existsSync(p) ? parseInt(readFileSync(p, 'utf8'), 10) : 0;
writeFileSync(p, String(n + 1));
process.exit(n < 2 ? 1 : 0);
`,
    );
    chmodSync(fakeOssutil, 0o755);

    // First probe returns 404 (asset not live), later probes return the bytes.
    const probeCounts = new Map();
    const fetchImpl = vi.fn(async (url) => {
      const count = probeCounts.get(url) ?? 0;
      probeCounts.set(url, count + 1);
      if (count === 0) {
        return new Response('Not Found', { status: 404 });
      }
      const body = url.endsWith('.js') ? jsBytes : cssBytes;
      return new Response(body, {
        status: 200,
        headers: { 'access-control-allow-origin': '*' },
      });
    });

    const args = parseArgs([
      '--manifest',
      manifestPath,
      '--bucket',
      'qwen-code-assets',
      '--config',
      join(dir, '.ossutilconfig'),
      '--max-time',
      '5',
      '--retry-delay',
      '0',
    ]);

    // The first two ossutil attempts fail, backing off 2s + 4s = 6s total,
    // which exceeds --max-time 5. The verification budget must start only
    // after publication, so this still resolves instead of failing.
    let nowMs = 0;
    await expect(
      publishOrVerifyExportRenderer(args, {
        fetchImpl,
        ossutilCommand: process.execPath,
        ossutilCommandArgs: [fakeOssutil],
        sleep: (ms) => {
          nowMs += ms;
        },
        sleepAsync: async () => {},
        now: () => nowMs,
      }),
    ).resolves.toBeUndefined();

    const probedUrls = fetchImpl.mock.calls.map(([url]) => url);
    expect(probedUrls).toContain(manifest.assets[0].url);
    expect(probedUrls).toContain(manifest.assets[1].url);
  });

  it('retries immediately when retry-delay is 0 instead of failing on the first probe', async () => {
    const { manifestPath, manifest, jsBytes, cssBytes } = createTempFixture();
    const args = parseArgs([
      '--manifest',
      manifestPath,
      '--verify-only',
      '--max-time',
      '5',
      '--retry-delay',
      '0',
    ]);
    // Each asset's first probe fails (404) and the immediate retry succeeds.
    const probeCounts = new Map();
    const fetchImpl = vi.fn(async (url) => {
      const count = probeCounts.get(url) ?? 0;
      probeCounts.set(url, count + 1);
      if (count === 0) {
        return new Response('Not Found', { status: 404 });
      }
      const body = url.endsWith('.js') ? jsBytes : cssBytes;
      return new Response(body, {
        status: 200,
        headers: { 'access-control-allow-origin': '*' },
      });
    });
    let nowMs = 0;
    const sleepAsync = vi.fn(async (ms) => {
      nowMs += ms;
    });
    await expect(
      publishOrVerifyExportRenderer(args, {
        fetchImpl,
        sleepAsync,
        now: () => nowMs,
      }),
    ).resolves.toBeUndefined();

    // A zero wait is an immediate retry, not budget exhaustion: the first 404
    // was retried (four probes total) with two zero-length sleeps.
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      manifest.assets[0].url,
      manifest.assets[0].url,
      manifest.assets[1].url,
      manifest.assets[1].url,
    ]);
    expect(sleepAsync.mock.calls).toEqual([[0], [0]]);
  });

  it('publishes the renderer before npm and GitHub, and keeps old companion refs on their legacy check', () => {
    const releaseYml = parse(
      readFileSync('.github/workflows/release.yml', 'utf8'),
    );
    const publishSteps = releaseYml.jobs.publish.steps;
    const renderer = releaseYml.jobs.publish_renderer;
    expect(renderer['runs-on']).toContain('ecs-qwen-release-host');
    expect(renderer.if).toContain(
      "vars.ECS_RELEASE_HOST_RUNNER_ENABLED == 'true'",
    );
    expect(renderer.if).toContain(
      "needs.prepare.outputs.is_dry_run == 'false'",
    );
    expect(renderer.environment.name).toBe('production-release');
    // 30 minutes has to cover both the 1800s STS session and the ~26-minute
    // worst upload path (download, probes, three retries, verification).
    expect(renderer['timeout-minutes']).toBe(30);
    expect(renderer.permissions).toEqual({
      contents: 'read',
      actions: 'read',
      'id-token': 'write',
    });
    expect(
      renderer.steps.find((s) => s.name === 'Download export renderer').with[
        'artifact-ids'
      ],
    ).toBe('${{ needs.build_release.outputs.renderer_id }}');
    expect(releaseYml.jobs.publish.needs).toContain('publish_renderer');
    expect(releaseYml.jobs.publish['runs-on']).toBe('ubuntu-latest');
    const authIdx = publishSteps.findIndex(
      (step) =>
        step.name === 'Authenticate to Aliyun via OIDC for export renderer',
    );
    const uploadIdx = publishSteps.findIndex(
      (step) => step.name === 'Publish export renderer to Aliyun OSS',
    );
    const ghReleaseIdx = publishSteps.findIndex(
      (step) => step.name === 'Create GitHub Release and Tag',
    );
    const npmPublishIdx = publishSteps.findIndex(
      (step) => step.name === 'Publish npm packages',
    );
    expect(authIdx).toBeGreaterThan(-1);
    expect(uploadIdx).toBe(authIdx + 1);
    expect(renderer.steps.slice(-2)).toEqual([
      publishSteps[authIdx],
      publishSteps[uploadIdx],
    ]);
    expect(publishSteps[authIdx].if).toContain(
      "needs.build_release.result == 'skipped'",
    );
    expect(publishSteps[npmPublishIdx - 1].run).toContain('--verify-only');
    expect(npmPublishIdx).toBeGreaterThan(uploadIdx);
    expect(ghReleaseIdx).toBeGreaterThan(npmPublishIdx);
    expect(publishSteps[authIdx].if).toContain(
      "hashFiles('scripts/publish-export-renderer-oss.js') != ''",
    );
    expect(publishSteps[uploadIdx].if).toBe(publishSteps[authIdx].if);
    expect(publishSteps[uploadIdx].run).toBe(
      '.release-workflow/.github/scripts/run-release-step.sh publish-export-renderer',
    );

    const vscodeYml = parse(
      readFileSync('.github/workflows/release-vscode-companion.yml', 'utf8'),
    );
    const verifyStep = vscodeYml.jobs.prepare.steps.find(
      (step) => step.name === 'Verify published export renderer',
    );
    expect(verifyStep).toBeDefined();
    expect(verifyStep.run).toMatch(
      /if \[\[ -f scripts\/publish-export-renderer-oss\.js \]\]; then\s+exec node scripts\/publish-export-renderer-oss\.js --verify-only\s+fi/,
    );
    expect(verifyStep.run).toContain('https://unpkg.com/');
  });

  it('gates each renderer step per job and pins the widened budgets', () => {
    const releaseYml = parse(
      readFileSync('.github/workflows/release.yml', 'utf8'),
    );
    // The attempt timeout and the STS session are the whole point of the
    // budget widening: a silent revert reintroduces the v0.30.2 failure.
    expect(UPLOAD_ATTEMPT_TIMEOUT_MS).toBe(180_000);
    // The exported constant is not the budget: a call site reverted to a
    // literal keeps it green while restoring the 60s race this PR removes.
    expect(
      readFileSync('scripts/publish-export-renderer-oss.js', 'utf8'),
    ).toContain('attemptTimeoutMs: UPLOAD_ATTEMPT_TIMEOUT_MS');
    const authStep = releaseYml.jobs.publish.steps.find(
      (step) =>
        step.name === 'Authenticate to Aliyun via OIDC for export renderer',
    );
    expect(authStep.with['role-session-expiration']).toBe('1800');
    expect(releaseYml.jobs.build_release.outputs.renderer_id).toBe(
      '${{ steps.renderer.outputs.artifact-id }}',
    );

    const stageStep = releaseYml.jobs.build_release.steps.find(
      (step) => step.name === 'Stage export renderer',
    );
    // The handoff output above resolves this step id, so renaming the step
    // empties renderer_id and silently skips the ECS publisher.
    expect(stageStep.id).toBe('renderer');
    const uploadStep = releaseYml.jobs.publish_renderer.steps.find(
      (step) => step.name === 'Publish export renderer to Aliyun OSS',
    );
    const reverifyStep = releaseYml.jobs.publish.steps.find(
      (step) => step.name === 'Verify export renderer before npm',
    );
    const enabled = (
      step,
      { job, build = 'success', dryRun = 'false', hasPublisher = true },
    ) =>
      new Function(
        'needs',
        'github',
        'hashFiles',
        `return (${step.if.slice(3, -2)});`,
      )(
        {
          prepare: { outputs: { is_dry_run: dryRun } },
          build_release: { result: build },
        },
        { job },
        () => (hasPublisher ? 'present' : ''),
      );

    // One anchored condition serves both jobs: the ECS job always uploads,
    // while the hosted job uploads only when the switch left build_release
    // skipped and stays out of the way after a handoff.
    expect(enabled(uploadStep, { job: 'publish_renderer' })).toBe(true);
    expect(enabled(uploadStep, { job: 'publish' })).toBe(false);
    expect(enabled(uploadStep, { job: 'publish', build: 'skipped' })).toBe(
      true,
    );
    expect(enabled(reverifyStep, { job: 'publish' })).toBe(true);
    expect(enabled(reverifyStep, { job: 'publish', build: 'skipped' })).toBe(
      false,
    );
    expect(enabled(stageStep, { job: 'build_release' })).toBe(true);
    expect(enabled(stageStep, { job: 'build_release', dryRun: 'true' })).toBe(
      false,
    );
    // A legacy ref without the publisher and a dry run must both skip every
    // publication path, in either job.
    expect(
      enabled(stageStep, { job: 'build_release', hasPublisher: false }),
    ).toBe(false);
    expect(
      enabled(uploadStep, {
        job: 'publish',
        build: 'skipped',
        hasPublisher: false,
      }),
    ).toBe(false);
    expect(enabled(reverifyStep, { job: 'publish', hasPublisher: false })).toBe(
      false,
    );
    expect(
      enabled(uploadStep, {
        job: 'publish',
        build: 'skipped',
        dryRun: 'true',
      }),
    ).toBe(false);
    expect(enabled(reverifyStep, { job: 'publish', dryRun: 'true' })).toBe(
      false,
    );
  });
});

// The release runners are Linux. `install --version` doubles as the probe for
// the GNU userland this step installs the verified binary with, so the step
// stays unexecuted where that userland is absent rather than failing there.
const canRunReleaseStep =
  process.platform !== 'win32' &&
  ['curl', 'install', 'sha256sum'].every(
    (tool) => spawnSync(tool, ['--version'], { stdio: 'ignore' }).status === 0,
  );

describe.skipIf(!canRunReleaseStep)(
  'publish-export-renderer ossutil trust boundary',
  () => {
    const ARCHIVE_BYTES = 'pinned-ossutil-archive';

    // Runs the real shell step against a planted runner-local `ossutil`, as an
    // earlier job on a shared pool would leave behind, and a stand-in `unzip`
    // that fabricates the downloaded binary. The fabricated binary logs its
    // argv and exits 7, so the step stops at `ossutil config` instead of
    // reaching the publisher's network calls.
    const runUploadStep = ({ ambientOssutil, sha256 }) => {
      const dir = mkdtempSync(join(tmpdir(), 'renderer-ossutil-'));
      tempDirs.push(dir);
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const ambientBin = join(dir, 'ambient-bin');
      const archive = join(dir, 'ossutil.zip');
      const ambientLog = join(dir, 'ambient-ossutil.log');
      const pinnedLog = join(dir, 'pinned-ossutil.log');
      mkdirSync(home);
      mkdirSync(runnerTemp);
      mkdirSync(ambientBin);
      writeFileSync(archive, ARCHIVE_BYTES);
      writeFileSync(
        join(ambientBin, 'unzip'),
        [
          '#!/usr/bin/env bash',
          'dest="$4" # invoked as: unzip -q <archive> -d <dest>',
          'mkdir -p "$dest/ossutil-v1.7.19-linux-amd64"',
          'binary="$dest/ossutil-v1.7.19-linux-amd64/ossutil"',
          'cat > "$binary" <<\'FABRICATED\'',
          '#!/usr/bin/env bash',
          'printf \'%s\\n\' "$@" >> "$PINNED_OSSUTIL_LOG"',
          'exit 7',
          'FABRICATED',
          'chmod +x "$binary"',
          '',
        ].join('\n'),
      );
      chmodSync(join(ambientBin, 'unzip'), 0o755);
      if (ambientOssutil) {
        writeFileSync(
          join(ambientBin, 'ossutil'),
          [
            '#!/usr/bin/env bash',
            'printf \'%s\\n\' "$@" >> "$AMBIENT_OSSUTIL_LOG"',
            'exit 9',
            '',
          ].join('\n'),
        );
        chmodSync(join(ambientBin, 'ossutil'), 0o755);
      }
      const result = spawnSync(
        'bash',
        ['.github/scripts/run-release-step.sh', 'publish-export-renderer'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${ambientBin}${delimiter}${process.env.PATH}`,
            HOME: home,
            RUNNER_TEMP: runnerTemp,
            GITHUB_ENV: join(dir, 'github-env'),
            ALIBABA_CLOUD_ACCESS_KEY_ID: 'test-key-id',
            ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'test-key-secret',
            ALIBABA_CLOUD_SECURITY_TOKEN: 'test-sts-token',
            OSSUTIL_URL: `file://${archive}`,
            OSSUTIL_SHA256: sha256,
            AMBIENT_OSSUTIL_LOG: ambientLog,
            PINNED_OSSUTIL_LOG: pinnedLog,
          },
        },
      );
      return { ...result, home, ambientLog, pinnedLog };
    };

    it('gives STS credentials only to the verified download, not an ambient ossutil', () => {
      const run = runUploadStep({
        ambientOssutil: true,
        sha256: createHash('sha256').update(ARCHIVE_BYTES).digest('hex'),
      });
      // 7 is the fabricated binary's own exit code: the step reached
      // `ossutil config` with the downloaded binary and stopped there.
      expect(run.status).toBe(7);
      expect(existsSync(run.ambientLog)).toBe(false);
      expect(readFileSync(run.pinnedLog, 'utf8')).toContain('test-sts-token');
      expect(existsSync(join(run.home, '.local', 'bin'))).toBe(false);
    });

    it('aborts before any ossutil runs when the pinned checksum does not match', () => {
      const run = runUploadStep({
        ambientOssutil: true,
        sha256: '0'.repeat(64),
      });
      expect(run.status).not.toBe(0);
      expect(existsSync(run.ambientLog)).toBe(false);
      expect(existsSync(run.pinnedLog)).toBe(false);
    });
  },
);
