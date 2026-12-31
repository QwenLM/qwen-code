/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANIFEST_RELATIVE_PATH,
  MAX_INSTALLABLE_JAR_BYTES,
  assertNoDraftRuntimeConflict,
  assertUnpinnedRuntimeManifest,
  buildRuntimePinMarker,
  computeManagedRuntimeInputKey,
  parseRuntimePinMarker,
  resolveReusableManagedRuntime,
  verifyPinnedManagedRuntimeBundle,
  verifyReusedRuntimeChannels,
} from '../../.github/scripts/managed-runtime-manifest.mjs';

const releaseStepScriptPath = resolve('.github/scripts/run-release-step.sh');
const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeJar(tag = 'v1') {
  return Buffer.concat([
    Buffer.from('504b0304', 'hex'),
    Buffer.from(`managed-server-${tag}`),
  ]);
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeFileDeep(root, relPath, content) {
  const full = join(root, relPath);
  mkdirSync(resolve(full, '..'), { recursive: true });
  writeFileSync(full, content);
}

function initRepo() {
  const dir = makeTempDir('p3-fixes-repo-');
  git(dir, 'init', '-q');
  git(dir, 'config', 'core.hooksPath', join(dir, '.no-hooks'));
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'user.email', 'test@example.com');
  writeFileDeep(dir, 'packages/managed-agent-server/pom.xml', '<project/>');
  writeFileDeep(dir, 'packages/sdk-java/qwencode/pom.xml', '<project/>');
  writeFileDeep(
    dir,
    MANIFEST_RELATIVE_PATH,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        protocolVersion: 1,
        runtimeVersion: null,
        serverSha256: null,
      },
      null,
      2,
    )}\n`,
  );
  writeFileDeep(
    dir,
    '.github/scripts/run-release-step.sh',
    `#!/usr/bin/env bash
case "$1" in
  build-managed-runtime)
    echo build-v1
    ;;
esac
`,
  );
  writeFileDeep(dir, 'scripts/managed-runtime-release.js', '// staging v1\n');
  writeFileDeep(dir, 'packages/cli/src/index.ts', 'export const v = 1;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '--no-verify', '-m', 'base');
  writeFileDeep(dir, 'packages/cli/src/index.ts', 'export const v = 2;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '--no-verify', '-m', 'ts only');
  return { dir, sha: git(dir, 'rev-parse', 'HEAD') };
}

function makeFetch(routes) {
  return async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const entry = routes[`${method} ${url}`] ?? routes[url];
    if (!entry) return new Response('not found', { status: 404 });
    if (typeof entry === 'function') return entry(url, init);
    if (entry.response) return entry.response;
    const status = entry.status ?? 200;
    const headers = new Headers(entry.headers ?? {});
    if (entry.json !== undefined) {
      headers.set('content-type', 'application/json');
      return new Response(JSON.stringify(entry.json), { status, headers });
    }
    const body = Buffer.isBuffer(entry.body)
      ? entry.body
      : Buffer.from(entry.body ?? '');
    if (!headers.has('content-length')) {
      headers.set('content-length', String(body.length));
    }
    return new Response(method === 'HEAD' ? null : body, { status, headers });
  };
}

function erroringBodyResponse(prefixBytes, totalLength, error) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(prefixBytes));
      controller.error(error);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-length': String(totalLength) },
  });
}

describe('managed-runtime-manifest P3 review fixes', () => {
  it('builds and strictly parses runtime pin markers from release notes bodies', () => {
    const inputKey = 'a'.repeat(64);
    const jarSha256 = 'b'.repeat(64);
    const marker = buildRuntimePinMarker({
      version: '0.30.10',
      inputKey,
      jarSha256,
    });
    expect(marker).toBe(
      `<!-- qwen-managed-runtime-pin: version=0.30.10 input-key=${inputKey} jar-sha256=${jarSha256} -->`,
    );
    expect(parseRuntimePinMarker(`Notes\n\n${marker}\n`, '0.30.10')).toEqual({
      version: '0.30.10',
      inputKey,
      jarSha256,
    });
    expect(parseRuntimePinMarker(`Notes\n\n${marker}\n`, '0.30.11')).toBeNull();
    expect(parseRuntimePinMarker(`${marker}\n${marker}`, '0.30.10')).toBeNull();
    expect(
      parseRuntimePinMarker(
        '<!-- qwen-managed-runtime-pin: broken -->',
        '0.30.10',
      ),
    ).toBeNull();
    expect(parseRuntimePinMarker(undefined, '0.30.10')).toBeNull();
    expect(() =>
      buildRuntimePinMarker({ version: 'v0.30.10', inputKey, jarSha256 }),
    ).toThrow(/Invalid runtime pin marker version/);
    expect(() =>
      buildRuntimePinMarker({
        version: '0.30.10',
        inputKey: 'not-hex',
        jarSha256,
      }),
    ).toThrow(/Invalid runtime pin marker input key/);
    expect(() =>
      buildRuntimePinMarker({
        version: '0.30.10',
        inputKey,
        jarSha256: 'short',
      }),
    ).toThrow(/Invalid runtime pin marker jar SHA-256/);
  });

  it('requires a matching release-body pin marker and valid candidate size before reuse', async () => {
    const { dir, sha } = initRepo();
    const targetKey = computeManagedRuntimeInputKey({
      root: dir,
      ref: sha,
      workflowRoot: dir,
      requireUnpinned: true,
    }).key;
    const jar = makeJar('marker');
    const jarSha = sha256(jar);
    const jarName = 'qwen-managed-agent-server-0.30.10.jar';
    const shaLine = `${jarSha}  ${jarName}\n`;
    const ghBase =
      'https://github.com/QwenLM/qwen-code/releases/download/v0.30.10';
    const ossBase =
      'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v0.30.10';
    const validMarker = buildRuntimePinMarker({
      version: '0.30.10',
      inputKey: targetKey,
      jarSha256: jarSha,
    });
    const makeRelease = (overrides = {}) => ({
      tag_name: 'v0.30.10',
      draft: false,
      prerelease: false,
      body: `Notes\n\n${validMarker}\n`,
      assets: [
        { name: jarName, size: jar.length, digest: `sha256:${jarSha}` },
        { name: `${jarName}.sha256`, size: shaLine.length },
      ],
      ...overrides,
    });
    const routesFor = (releases) => ({
      'GET https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100':
        { json: releases },
      [`GET ${ghBase}/${jarName}.sha256`]: { body: shaLine },
      [`HEAD ${ghBase}/${jarName}`]: { body: jar },
      [`GET ${ossBase}/${jarName}.sha256`]: { body: shaLine },
      [`HEAD ${ossBase}/${jarName}`]: { body: jar },
    });
    const resolveWith = (releases) =>
      resolveReusableManagedRuntime({
        root: dir,
        ref: sha,
        workflowRoot: dir,
        npmTag: 'latest',
        releaseTag: 'v0.30.12',
        releaseVersion: '0.30.12',
        repo: 'QwenLM/qwen-code',
        fetchImpl: makeFetch(routesFor(releases)),
        logger: () => {},
      });

    expect(await resolveWith([makeRelease()])).toMatchObject({
      runtimeVersion: '0.30.10',
      serverSha256: jarSha,
      assetSize: jar.length,
    });
    // Missing marker.
    expect(await resolveWith([makeRelease({ body: 'Notes only' })])).toBeNull();
    // Mismatched input key.
    expect(
      await resolveWith([
        makeRelease({
          body: buildRuntimePinMarker({
            version: '0.30.10',
            inputKey: 'c'.repeat(64),
            jarSha256: jarSha,
          }),
        }),
      ]),
    ).toBeNull();
    // Marker version mismatch.
    expect(
      await resolveWith([
        makeRelease({
          body: buildRuntimePinMarker({
            version: '0.30.9',
            inputKey: targetKey,
            jarSha256: jarSha,
          }),
        }),
      ]),
    ).toBeNull();
    // Marker jar-sha256 mismatch vs published .sha256.
    expect(
      await resolveWith([
        makeRelease({
          body: buildRuntimePinMarker({
            version: '0.30.10',
            inputKey: targetKey,
            jarSha256: 'd'.repeat(64),
          }),
        }),
      ]),
    ).toBeNull();
    // Candidate JAR exceeding the CLI download limit is skipped.
    expect(
      await resolveWith([
        makeRelease({
          assets: [
            { name: jarName, size: MAX_INSTALLABLE_JAR_BYTES + 1 },
            { name: `${jarName}.sha256`, size: shaLine.length },
          ],
        }),
      ]),
    ).toBeNull();

    const resolveWithFetch = (fetchImpl) =>
      resolveReusableManagedRuntime({
        root: dir,
        ref: sha,
        workflowRoot: dir,
        npmTag: 'latest',
        releaseTag: 'v0.30.12',
        releaseVersion: '0.30.12',
        repo: 'QwenLM/qwen-code',
        fetchImpl,
        logger: () => {},
      });
    // HTTP 500, non-array JSON, and invalid JSON fail open to null.
    expect(
      await resolveWithFetch(
        makeFetch({
          'GET https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100':
            { status: 500, body: 'error' },
        }),
      ),
    ).toBeNull();
    expect(
      await resolveWithFetch(
        makeFetch({
          'GET https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100':
            { json: { message: 'not an array' } },
        }),
      ),
    ).toBeNull();
    expect(
      await resolveWithFetch(
        makeFetch({
          'GET https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100':
            { response: new Response('{not-json', { status: 200 }) },
        }),
      ),
    ).toBeNull();
  });

  it('enforces the 256 MiB CLI limit boundary, HEAD Content-Length, and public HTTPS URLs', async () => {
    const jarName = 'qwen-managed-agent-server-0.30.10.jar';
    const jarSha = 'e'.repeat(64);
    const shaLine = `${jarSha}  ${jarName}\n`;
    const ghBase =
      'https://github.com/QwenLM/qwen-code/releases/download/v0.30.10';
    let fetchCalls = 0;
    const routes = {
      [`GET ${ghBase}/${jarName}.sha256`]: { body: shaLine },
      [`HEAD ${ghBase}/${jarName}`]: () => {
        fetchCalls += 1;
        return new Response(null, {
          status: 200,
          headers: { 'content-length': String(MAX_INSTALLABLE_JAR_BYTES) },
        });
      },
    };

    const ok = await verifyReusedRuntimeChannels({
      runtimeVersion: '0.30.10',
      expectedSha256: jarSha,
      expectedSize: MAX_INSTALLABLE_JAR_BYTES,
      repo: 'QwenLM/qwen-code',
      verifyOss: false,
      streamJar: false,
      waitSeconds: 0,
      fetchImpl: makeFetch(routes),
      logger: () => {},
    });
    expect(ok.assetSize).toBe(MAX_INSTALLABLE_JAR_BYTES);
    expect(fetchCalls).toBe(1);

    // 256 MiB + 1 byte is rejected before any network request.
    let callsForOversize = 0;
    await expect(
      verifyReusedRuntimeChannels({
        runtimeVersion: '0.30.10',
        expectedSha256: jarSha,
        expectedSize: MAX_INSTALLABLE_JAR_BYTES + 1,
        repo: 'QwenLM/qwen-code',
        verifyOss: false,
        streamJar: false,
        waitSeconds: 0,
        fetchImpl: async () => {
          callsForOversize += 1;
          return new Response('should not be called', { status: 500 });
        },
        logger: () => {},
      }),
    ).rejects.toThrow(/exceeds the CLI download limit/);
    expect(callsForOversize).toBe(0);

    // HEAD Content-Length mismatch fails closed.
    await expect(
      verifyReusedRuntimeChannels({
        runtimeVersion: '0.30.10',
        expectedSha256: jarSha,
        expectedSize: 123,
        repo: 'QwenLM/qwen-code',
        verifyOss: false,
        streamJar: false,
        waitSeconds: 0,
        fetchImpl: makeFetch({
          [`GET ${ghBase}/${jarName}.sha256`]: { body: shaLine },
          [`HEAD ${ghBase}/${jarName}`]: () =>
            new Response(null, {
              status: 200,
              headers: { 'content-length': '122' },
            }),
        }),
        logger: () => {},
      }),
    ).rejects.toThrow(/Content-Length mismatch/);

    // Non-HTTPS and credentialed URLs fail closed before fetch.
    for (const badServer of [
      'http://github.com',
      'https://user:pass@github.com',
    ]) {
      await expect(
        verifyReusedRuntimeChannels({
          runtimeVersion: '0.30.10',
          expectedSha256: jarSha,
          expectedSize: 123,
          repo: 'QwenLM/qwen-code',
          verifyOss: false,
          githubServerUrl: badServer,
          waitSeconds: 0,
          fetchImpl: async () => {
            throw new Error('fetch must not run');
          },
          logger: () => {},
        }),
      ).rejects.toThrow(/Expected public HTTPS URL/);
    }
  });

  it('retries mid-body disconnects for checksum and JAR streams, but fails fast on stream size and digest mismatches', async () => {
    const jar = makeJar('stream');
    const jarSha = sha256(jar);
    const jarName = 'qwen-managed-agent-server-0.30.11.jar';
    const shaLine = `${jarSha}  ${jarName}\n`;
    const ghBase =
      'https://github.com/QwenLM/qwen-code/releases/download/v0.30.11';
    const runWithClock = async (opts) => {
      let now = 0;
      let sleeps = 0;
      return {
        result: await verifyReusedRuntimeChannels({
          runtimeVersion: '0.30.11',
          expectedSha256: jarSha,
          expectedSize: jar.length,
          repo: 'QwenLM/qwen-code',
          verifyOss: false,
          waitSeconds: 30,
          sleepImpl: async (ms) => {
            sleeps += 1;
            now += ms;
          },
          nowImpl: () => now,
          logger: () => {},
          ...opts,
        }),
        getSleeps: () => sleeps,
      };
    };

    // 1. Checksum body disconnect on first attempt, succeeds on retry.
    let shaCalls = 0;
    const checksumRetry = await runWithClock({
      streamJar: false,
      fetchImpl: makeFetch({
        [`GET ${ghBase}/${jarName}.sha256`]: () => {
          shaCalls += 1;
          if (shaCalls === 1) {
            return erroringBodyResponse(
              new TextEncoder().encode(jarSha.slice(0, 10)),
              Buffer.byteLength(shaLine),
              Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }),
            );
          }
          return new Response(shaLine, {
            status: 200,
            headers: { 'content-length': String(Buffer.byteLength(shaLine)) },
          });
        },
        [`HEAD ${ghBase}/${jarName}`]: () =>
          new Response(null, {
            status: 200,
            headers: { 'content-length': String(jar.length) },
          }),
      }),
    });
    expect(checksumRetry.result.assetSize).toBe(jar.length);
    expect(shaCalls).toBe(2);
    expect(checksumRetry.getSleeps()).toBe(1);

    // 2. JAR stream disconnect after 10 bytes on first attempt, succeeds on retry.
    let jarCalls = 0;
    const streamRetry = await runWithClock({
      streamJar: true,
      fetchImpl: makeFetch({
        [`GET ${ghBase}/${jarName}.sha256`]: { body: shaLine },
        [`GET ${ghBase}/${jarName}`]: () => {
          jarCalls += 1;
          if (jarCalls === 1) {
            return erroringBodyResponse(
              jar.subarray(0, 10),
              jar.length,
              Object.assign(new Error('socket hang up'), {
                code: 'ECONNRESET',
              }),
            );
          }
          return new Response(jar, {
            status: 200,
            headers: { 'content-length': String(jar.length) },
          });
        },
      }),
    });
    expect(streamRetry.result.serverSha256).toBe(jarSha);
    expect(jarCalls).toBe(2);
    expect(streamRetry.getSleeps()).toBe(1);

    // 3. Streamed byte-count mismatch is non-retryable.
    let sizeMismatchCalls = 0;
    await expect(
      verifyReusedRuntimeChannels({
        runtimeVersion: '0.30.11',
        expectedSha256: jarSha,
        expectedSize: jar.length + 4,
        repo: 'QwenLM/qwen-code',
        verifyOss: false,
        streamJar: true,
        waitSeconds: 30,
        sleepImpl: async () => {},
        nowImpl: () => 0,
        fetchImpl: makeFetch({
          [`GET ${ghBase}/${jarName}.sha256`]: { body: shaLine },
          [`GET ${ghBase}/${jarName}`]: () => {
            sizeMismatchCalls += 1;
            return new Response(jar, { status: 200 });
          },
        }),
        logger: () => {},
      }),
    ).rejects.toThrow(/size mismatch/);
    expect(sizeMismatchCalls).toBe(1);

    // 4. Oversized stream body beyond expectedSize fails immediately (retryable=false).
    let overflowCalls = 0;
    const biggerJar = Buffer.concat([jar, Buffer.from('overflow')]);
    await expect(
      verifyReusedRuntimeChannels({
        runtimeVersion: '0.30.11',
        expectedSha256: jarSha,
        expectedSize: jar.length,
        repo: 'QwenLM/qwen-code',
        verifyOss: false,
        streamJar: true,
        waitSeconds: 30,
        sleepImpl: async () => {},
        nowImpl: () => 0,
        fetchImpl: makeFetch({
          [`GET ${ghBase}/${jarName}.sha256`]: { body: shaLine },
          [`GET ${ghBase}/${jarName}`]: () => {
            overflowCalls += 1;
            return new Response(biggerJar, { status: 200 });
          },
        }),
        logger: () => {},
      }),
    ).rejects.toThrow(/exceeded expected size/);
    expect(overflowCalls).toBe(1);

    // 5. Tampered same-length JAR bytes fail immediately without retrying.
    const tampered = Buffer.from(jar);
    tampered[tampered.length - 1] ^= 0xff;
    let tamperCalls = 0;
    await expect(
      verifyReusedRuntimeChannels({
        runtimeVersion: '0.30.11',
        expectedSha256: jarSha,
        expectedSize: jar.length,
        repo: 'QwenLM/qwen-code',
        verifyOss: false,
        streamJar: true,
        waitSeconds: 30,
        sleepImpl: async () => {},
        nowImpl: () => 0,
        fetchImpl: makeFetch({
          [`GET ${ghBase}/${jarName}.sha256`]: { body: shaLine },
          [`GET ${ghBase}/${jarName}`]: () => {
            tamperCalls += 1;
            return new Response(tampered, {
              status: 200,
              headers: { 'content-length': String(tampered.length) },
            });
          },
        }),
        logger: () => {},
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);
    expect(tamperCalls).toBe(1);

    // 6. Non-ZIP payload with matching .sha256 fails immediately without retrying.
    const nonZip = Buffer.from('NOT-A-ZIP-FILE-PAYLOAD');
    const nonZipSha = sha256(nonZip);
    let nonZipCalls = 0;
    let nonZipSleeps = 0;
    await expect(
      verifyReusedRuntimeChannels({
        runtimeVersion: '0.30.11',
        expectedSha256: nonZipSha,
        expectedSize: nonZip.length,
        repo: 'QwenLM/qwen-code',
        verifyOss: false,
        streamJar: true,
        waitSeconds: 30,
        sleepImpl: async () => {
          nonZipSleeps += 1;
        },
        nowImpl: () => 0,
        fetchImpl: makeFetch({
          [`GET ${ghBase}/${jarName}.sha256`]: {
            body: `${nonZipSha}  ${jarName}\n`,
          },
          [`GET ${ghBase}/${jarName}`]: () => {
            nonZipCalls += 1;
            return new Response(nonZip, {
              status: 200,
              headers: { 'content-length': String(nonZip.length) },
            });
          },
        }),
        logger: () => {},
      }),
    ).rejects.toThrow(/ZIP magic 504b0304/);
    expect(nonZipCalls).toBe(1);
    expect(nonZipSleeps).toBe(0);
  });

  it('detects manual source manifest pins and draft runtime conflicts', async () => {
    const dir = makeTempDir('p3-guards-');
    const manifestPath = join(dir, MANIFEST_RELATIVE_PATH);
    expect(assertUnpinnedRuntimeManifest({ manifestPath })).toEqual({
      checked: false,
      reason: 'manifest-absent',
    });
    writeFileDeep(
      dir,
      MANIFEST_RELATIVE_PATH,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          protocolVersion: 3,
          runtimeVersion: null,
          serverSha256: null,
        },
        null,
        2,
      )}\n`,
    );
    expect(assertUnpinnedRuntimeManifest({ manifestPath })).toEqual({
      checked: true,
      protocolVersion: 3,
    });
    writeFileDeep(
      dir,
      MANIFEST_RELATIVE_PATH,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          protocolVersion: 3,
          runtimeVersion: '0.30.9',
          serverSha256: 'a'.repeat(64),
        },
        null,
        2,
      )}\n`,
    );
    expect(() => assertUnpinnedRuntimeManifest({ manifestPath })).toThrow(
      /already manually pinned/,
    );

    const jarName = 'qwen-managed-agent-server-0.30.12.jar';
    let authHeader = '';
    const releasesUrl =
      'https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100';
    const check = (releases) =>
      assertNoDraftRuntimeConflict({
        repo: 'QwenLM/qwen-code',
        releaseTag: 'v0.30.12',
        releaseVersion: '0.30.12',
        githubToken: 'write-token',
        fetchImpl: async (url, init) => {
          authHeader = new Headers(init?.headers).get('authorization') ?? '';
          return makeFetch({ [releasesUrl]: { json: releases } })(url, init);
        },
      });

    expect(await check([])).toEqual({ checked: true });
    expect(authHeader).toBe('Bearer write-token');
    expect(
      await check([
        {
          id: 501,
          draft: false,
          tag_name: 'v0.30.12',
          assets: [{ name: jarName }],
        },
        {
          id: 502,
          draft: true,
          tag_name: 'v0.30.11',
          assets: [{ name: jarName }],
        },
      ]),
    ).toEqual({ checked: true });
    await expect(
      check([
        {
          id: 600,
          draft: true,
          tag_name: 'v0.30.12',
          assets: [{ name: jarName }],
        },
      ]),
    ).rejects.toThrow(
      /draft GitHub Release 600 .* already carries .*force_rebuild_managed_runtime=true/,
    );
    await expect(
      check([
        {
          id: 601,
          draft: true,
          tag_name: 'v0.30.12',
          assets: [{ name: `${jarName}.sha256` }],
        },
      ]),
    ).rejects.toThrow(/already carries/);

    await expect(
      assertNoDraftRuntimeConflict({
        repo: 'QwenLM/qwen-code',
        releaseTag: 'v0.30.12',
        releaseVersion: '0.30.12',
        githubToken: '',
      }),
    ).rejects.toThrow(/GITHUB_TOKEN is required/);
    await expect(
      assertNoDraftRuntimeConflict({
        repo: 'QwenLM/qwen-code',
        releaseTag: 'v0.30.12',
        releaseVersion: '0.30.12',
        githubToken: 'tok',
        fetchImpl: async () => new Response('boom', { status: 500 }),
      }),
    ).rejects.toThrow(/HTTP 500/);
  });

  it('rejects dist manifest mismatch, missing pinned bundle literal, and accepts quoted bundle keys', () => {
    const dir = makeTempDir('p3-bundle-fixes-');
    const sourceManifest = join(dir, MANIFEST_RELATIVE_PATH);
    const distManifest = join(
      dir,
      'packages/serve/dist/managed-runtime-manifest.json',
    );
    const distDir = join(dir, 'dist');
    const digest = 'd'.repeat(64);
    writeFileDeep(
      dir,
      MANIFEST_RELATIVE_PATH,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          protocolVersion: 2,
          runtimeVersion: '0.30.10',
          serverSha256: digest,
        },
        null,
        2,
      )}\n`,
    );
    // Compiled dist manifest mismatch fails closed.
    writeFileDeep(
      dir,
      'packages/serve/dist/managed-runtime-manifest.json',
      `${JSON.stringify(
        {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: '0.30.10',
          serverSha256: digest,
        },
        null,
        2,
      )}\n`,
    );
    writeFileDeep(dir, 'dist/chunks/main.js', 'var m={};');
    writeFileDeep(
      dir,
      'dist/package.json',
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.30.11',
        managedRuntimeAdoption: 1,
        managedRuntimeVersion: '0.30.10',
        managedRuntimeServerSha256: digest,
      }),
    );
    expect(() =>
      verifyPinnedManagedRuntimeBundle({
        sourceManifestPath: sourceManifest,
        distManifestPath: distManifest,
        distDir,
        expectedRuntimeVersion: '0.30.10',
        expectedServerSha256: digest,
      }),
    ).toThrow(/Compiled manifest .* mismatch/);

    // Matching dist manifest but no pinned literal in bundled JS fails closed.
    writeFileDeep(
      dir,
      'packages/serve/dist/managed-runtime-manifest.json',
      readFileSync(sourceManifest, 'utf8'),
    );
    expect(() =>
      verifyPinnedManagedRuntimeBundle({
        sourceManifestPath: sourceManifest,
        distManifestPath: distManifest,
        distDir,
        expectedRuntimeVersion: '0.30.10',
        expectedServerSha256: digest,
      }),
    ).toThrow(/not found in bundled JS/);

    // Empty dist directory fails closed.
    rmSync(join(distDir, 'chunks'), { recursive: true, force: true });
    expect(() =>
      verifyPinnedManagedRuntimeBundle({
        sourceManifestPath: sourceManifest,
        distManifestPath: distManifest,
        distDir,
        expectedRuntimeVersion: '0.30.10',
        expectedServerSha256: digest,
      }),
    ).toThrow(/No bundled JavaScript files found/);

    // Quoted JSON-style keys in bundled JS are accepted.
    writeFileDeep(
      dir,
      'dist/chunks/main.js',
      `var m={"schemaVersion":1,"protocolVersion":2,"runtimeVersion":"0.30.10","serverSha256":"${digest}"};`,
    );
    writeFileDeep(
      dir,
      'dist/package.json',
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.30.11',
        managedRuntimeAdoption: 1,
        managedRuntimeVersion: '0.30.9',
        managedRuntimeServerSha256: digest,
      }),
    );
    expect(() =>
      verifyPinnedManagedRuntimeBundle({
        sourceManifestPath: sourceManifest,
        distManifestPath: distManifest,
        distDir,
        expectedRuntimeVersion: '0.30.10',
        expectedServerSha256: digest,
      }),
    ).toThrow(/Dist package metadata .* does not match/);
    writeFileDeep(
      dir,
      'dist/package.json',
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version: '0.30.11',
        managedRuntimeAdoption: 1,
        managedRuntimeVersion: '0.30.10',
        managedRuntimeServerSha256: digest,
      }),
    );
    expect(
      verifyPinnedManagedRuntimeBundle({
        sourceManifestPath: sourceManifest,
        distManifestPath: distManifest,
        distDir,
        expectedRuntimeVersion: '0.30.10',
        expectedServerSha256: digest,
      }).verified,
    ).toBe(true);
    rmSync(join(distDir, 'package.json'));
    expect(() =>
      verifyPinnedManagedRuntimeBundle({
        sourceManifestPath: sourceManifest,
        distManifestPath: distManifest,
        distDir,
        expectedRuntimeVersion: '0.30.10',
        expectedServerSha256: digest,
      }),
    ).toThrow(/Dist package metadata .* is missing/);
  });

  it('runs pin-managed-runtime-manifest reuse draft conflict check through run-release-step.sh', () => {
    const dir = makeTempDir('p3-pin-reuse-step-');
    const manifestPath = join(dir, MANIFEST_RELATIVE_PATH);
    writeFileDeep(
      dir,
      MANIFEST_RELATIVE_PATH,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: null,
          serverSha256: null,
        },
        null,
        2,
      )}\n`,
    );
    const preloadPath = join(dir, 'fetch-mock.mjs');
    const routesFile = join(dir, 'routes.json');
    const releasesUrl =
      'https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100';
    writeFileSync(
      preloadPath,
      `import { readFileSync } from 'node:fs';
const routes = JSON.parse(readFileSync(${JSON.stringify(routesFile)}, 'utf8'));
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const entry = routes[url];
  if (entry === undefined) return new Response('not found', { status: 404 });
  return new Response(JSON.stringify(entry), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};
`,
    );
    const baseEnv = {
      ...process.env,
      NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
      MANAGED_RUNTIME_MANIFEST_PATH: manifestPath,
      RUNTIME_VERSION: '0.30.10',
      RUNTIME_SHA256: 'a'.repeat(64),
      RUNTIME_SIZE: '1024',
      REUSE_RUNTIME_VERSION: '0.30.10',
      RELEASE_TAG: 'v0.30.12',
      RELEASE_VERSION: '0.30.12',
      GITHUB_REPOSITORY: 'QwenLM/qwen-code',
      GITHUB_API_URL: 'https://api.github.com',
      GITHUB_TOKEN: 'write-token',
    };

    writeFileSync(
      routesFile,
      JSON.stringify({
        [releasesUrl]: [
          {
            id: 777,
            draft: true,
            tag_name: 'v0.30.12',
            assets: [{ name: 'qwen-managed-agent-server-0.30.12.jar' }],
          },
        ],
      }),
    );
    const conflict = spawnSync(
      'bash',
      [releaseStepScriptPath, 'pin-managed-runtime-manifest'],
      { cwd: dir, encoding: 'utf8', env: baseEnv },
    );
    expect(conflict.status).toBe(1);
    expect(conflict.stderr + conflict.stdout).toContain(
      'force_rebuild_managed_runtime=true',
    );
    expect(
      JSON.parse(readFileSync(manifestPath, 'utf8')).runtimeVersion,
    ).toBeNull();

    writeFileSync(routesFile, JSON.stringify({ [releasesUrl]: [] }));
    const ok = spawnSync(
      'bash',
      [releaseStepScriptPath, 'pin-managed-runtime-manifest'],
      { cwd: dir, encoding: 'utf8', env: baseEnv },
    );
    expect(ok.status, ok.stderr + ok.stdout).toBe(0);
    expect(JSON.parse(readFileSync(manifestPath, 'utf8'))).toEqual({
      schemaVersion: 1,
      protocolVersion: 1,
      runtimeVersion: '0.30.10',
      serverSha256: 'a'.repeat(64),
    });
  });
});
