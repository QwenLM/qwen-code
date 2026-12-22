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
  computeManagedRuntimeInputKey,
  extractBuildManagedRuntimeRecipe,
  isCandidateVersionAllowedForChannel,
  parseChecksumFile,
  pinManagedRuntimeManifest,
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

function makeFakeJarBytes(tag = 'v1') {
  return Buffer.concat([
    Buffer.from('504b0304', 'hex'),
    Buffer.from(`managed-agent-server-${tag}-payload`),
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

function initReleaseRepo() {
  const dir = makeTempDir('p3-manifest-repo-');
  git(dir, 'init', '-q');
  git(dir, 'config', 'core.hooksPath', join(dir, '.no-hooks'));
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'user.email', 'test@example.com');

  writeFileDeep(dir, 'packages/managed-agent-server/pom.xml', '<project/>');
  writeFileDeep(
    dir,
    'packages/managed-agent-server/src/Main.java',
    'class Main {}',
  );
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
  notify-failure)
    echo notify-v1
    ;;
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
  const baseSha = git(dir, 'rev-parse', 'HEAD');
  return { dir, baseSha };
}

function makeMockFetch(routes) {
  return async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const key = `${method} ${url}`;
    const entry = routes[key] ?? routes[url];
    if (!entry) {
      return new Response('not found', { status: 404 });
    }
    if (typeof entry === 'function') {
      return entry(url, init);
    }
    const status = entry.status ?? 200;
    const headers = new Headers(entry.headers ?? {});
    if (entry.json !== undefined) {
      headers.set('content-type', 'application/json');
      return new Response(JSON.stringify(entry.json), { status, headers });
    }
    const bodyBuf = Buffer.isBuffer(entry.body)
      ? entry.body
      : Buffer.from(entry.body ?? '');
    if (!headers.has('content-length')) {
      headers.set('content-length', String(bodyBuf.length));
    }
    return new Response(method === 'HEAD' ? null : bodyBuf, {
      status,
      headers,
    });
  };
}

describe('managed-runtime-manifest P3 unit & behavioral tests', () => {
  it('enforces channel stability tiers in isCandidateVersionAllowedForChannel', () => {
    expect(
      isCandidateVersionAllowedForChannel('0.30.10', false, 'latest'),
    ).toBe(true);
    expect(
      isCandidateVersionAllowedForChannel('0.30.10-preview.0', true, 'latest'),
    ).toBe(false);
    expect(
      isCandidateVersionAllowedForChannel(
        '0.30.10-nightly.20261222.abcdef01',
        true,
        'latest',
      ),
    ).toBe(false);
    expect(isCandidateVersionAllowedForChannel('0.30.10', true, 'latest')).toBe(
      false,
    );

    expect(
      isCandidateVersionAllowedForChannel('0.30.10', false, 'preview'),
    ).toBe(true);
    expect(
      isCandidateVersionAllowedForChannel('0.30.10-preview.1', true, 'preview'),
    ).toBe(true);
    expect(
      isCandidateVersionAllowedForChannel(
        '0.30.10-nightly.20261222.abcdef01',
        true,
        'preview',
      ),
    ).toBe(false);

    expect(
      isCandidateVersionAllowedForChannel('0.30.10', false, 'nightly'),
    ).toBe(true);
    expect(
      isCandidateVersionAllowedForChannel('0.30.10-preview.1', true, 'nightly'),
    ).toBe(true);
    expect(
      isCandidateVersionAllowedForChannel(
        '0.30.10-nightly.20261222.abcdef01',
        true,
        'nightly',
      ),
    ).toBe(true);

    expect(
      isCandidateVersionAllowedForChannel('0.30.10', false, 'unknown'),
    ).toBe(false);
    expect(
      isCandidateVersionAllowedForChannel('v0.30.10', false, 'latest'),
    ).toBe(false);
  });

  it('parses checksum files strictly and extracts only the build-managed-runtime case', () => {
    const validHex = 'a'.repeat(64);
    expect(
      parseChecksumFile(
        `${validHex}  qwen-managed-agent-server-0.30.10.jar\n`,
        'qwen-managed-agent-server-0.30.10.jar',
      ),
    ).toBe(validHex);
    expect(() =>
      parseChecksumFile(
        `${validHex}  wrong-name.jar\n`,
        'qwen-managed-agent-server-0.30.10.jar',
      ),
    ).toThrow(/targets 'wrong-name\.jar'/);
    expect(() =>
      parseChecksumFile(`${validHex}  a.jar\n${validHex}  b.jar\n`, 'a.jar'),
    ).toThrow(/single line/);

    const realStepScript = readFileSync(releaseStepScriptPath, 'utf8');
    const recipe = extractBuildManagedRuntimeRecipe(realStepScript);
    expect(recipe).toContain('build-managed-runtime)');
    expect(recipe).toContain("-pl '!verification'");
    expect(recipe).not.toContain('verify-managed-runtime-artifact)');
  });

  it('keeps runtime input fingerprint stable across pure-TS and unrelated shell changes, and invalidates on Java/protocol/recipe changes', () => {
    const { dir, baseSha } = initReleaseRepo();
    const baseKey = computeManagedRuntimeInputKey({
      root: dir,
      ref: baseSha,
      workflowRoot: dir,
      requireUnpinned: true,
    });
    expect(baseKey.eligible).toBe(true);

    // Pure TS edit + unrelated notify-failure shell edit must NOT change input key.
    writeFileDeep(dir, 'packages/cli/src/index.ts', 'export const v = 2;\n');
    writeFileDeep(
      dir,
      '.github/scripts/run-release-step.sh',
      `#!/usr/bin/env bash
case "$1" in
  notify-failure)
    echo notify-v2-unrelated
    ;;
  build-managed-runtime)
    echo build-v1
    ;;
esac
`,
    );
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '--no-verify', '-m', 'pure ts + unrelated shell');
    const pureTsSha = git(dir, 'rev-parse', 'HEAD');
    const pureTsKey = computeManagedRuntimeInputKey({
      root: dir,
      ref: pureTsSha,
      workflowRoot: dir,
      requireUnpinned: true,
    });
    expect(pureTsKey).toEqual(baseKey);

    // Changing protocolVersion MUST invalidate the key.
    writeFileDeep(
      dir,
      MANIFEST_RELATIVE_PATH,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          protocolVersion: 2,
          runtimeVersion: null,
          serverSha256: null,
        },
        null,
        2,
      )}\n`,
    );
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '--no-verify', '-m', 'bump protocolVersion');
    const protoSha = git(dir, 'rev-parse', 'HEAD');
    expect(
      computeManagedRuntimeInputKey({
        root: dir,
        ref: protoSha,
        workflowRoot: dir,
        requireUnpinned: true,
      }).key,
    ).not.toBe(baseKey.key);

    // Revert protocolVersion, change Java source -> MUST invalidate.
    git(dir, 'checkout', '-q', pureTsSha, '--', MANIFEST_RELATIVE_PATH);
    writeFileDeep(
      dir,
      'packages/managed-agent-server/src/Main.java',
      'class Main { int x = 1; }',
    );
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '--no-verify', '-m', 'java change');
    const javaSha = git(dir, 'rev-parse', 'HEAD');
    expect(
      computeManagedRuntimeInputKey({
        root: dir,
        ref: javaSha,
        workflowRoot: dir,
        requireUnpinned: true,
      }).key,
    ).not.toBe(baseKey.key);

    // Revert Java source, change build-managed-runtime recipe -> MUST invalidate.
    git(
      dir,
      'checkout',
      '-q',
      pureTsSha,
      '--',
      'packages/managed-agent-server/src/Main.java',
    );
    writeFileDeep(
      dir,
      '.github/scripts/run-release-step.sh',
      `#!/usr/bin/env bash
case "$1" in
  notify-failure)
    echo notify-v2-unrelated
    ;;
  build-managed-runtime)
    echo build-v2-changed
    ;;
esac
`,
    );
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '--no-verify', '-m', 'recipe change');
    const recipeSha = git(dir, 'rev-parse', 'HEAD');
    expect(
      computeManagedRuntimeInputKey({
        root: dir,
        ref: recipeSha,
        workflowRoot: dir,
        requireUnpinned: true,
      }).key,
    ).not.toBe(baseKey.key);

    // Already-pinned manifest in git must block auto-reuse.
    git(
      dir,
      'checkout',
      '-q',
      pureTsSha,
      '--',
      '.github/scripts/run-release-step.sh',
    );
    writeFileDeep(
      dir,
      MANIFEST_RELATIVE_PATH,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: '0.30.9',
          serverSha256: 'c'.repeat(64),
        },
        null,
        2,
      )}\n`,
    );
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '--no-verify', '-m', 'manual pin');
    const pinnedSha = git(dir, 'rev-parse', 'HEAD');
    expect(
      computeManagedRuntimeInputKey({
        root: dir,
        ref: pinnedSha,
        workflowRoot: dir,
        requireUnpinned: true,
      }),
    ).toEqual({ eligible: false, reason: 'manifest-already-pinned' });
  });

  it('resolves reusable published runtime on pure-TS release, skips JAR-less/prerelease/tampered releases, and refuses reuse when draft already carries a JAR', async () => {
    const { dir, baseSha } = initReleaseRepo();
    git(dir, 'tag', 'v0.30.10', baseSha);

    // Pure-TS commit on top of v0.30.10.
    writeFileDeep(dir, 'packages/cli/src/index.ts', 'export const v = 2;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '--no-verify', '-m', 'pure ts release 0.30.11');
    const sha03011 = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'tag', 'v0.30.11', sha03011);

    // Another pure-TS commit for 0.30.12.
    writeFileDeep(dir, 'packages/cli/src/index.ts', 'export const v = 3;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '--no-verify', '-m', 'pure ts release 0.30.12');
    const sha03012 = git(dir, 'rev-parse', 'HEAD');

    const jar10 = makeFakeJarBytes('0.30.10');
    const sha10 = sha256(jar10);
    const jarName10 = 'qwen-managed-agent-server-0.30.10.jar';
    const shaLine10 = `${sha10}  ${jarName10}\n`;

    const releases = [
      // Pure-TS release v0.30.11 has NO JAR assets — skipped automatically.
      {
        tag_name: 'v0.30.11',
        draft: false,
        prerelease: false,
        assets: [{ name: 'qwen-code-darwin-arm64.tar.gz', size: 1000 }],
      },
      // Nightly release with JAR — disallowed for latest stable channel.
      {
        tag_name: 'v0.30.11-nightly.20261222.12345678',
        draft: false,
        prerelease: true,
        assets: [
          {
            name: 'qwen-managed-agent-server-0.30.11-nightly.20261222.12345678.jar',
            size: jar10.length,
          },
          {
            name: 'qwen-managed-agent-server-0.30.11-nightly.20261222.12345678.jar.sha256',
            size: shaLine10.length,
          },
        ],
      },
      // Stable v0.30.10 with matching JAR + .sha256 + GitHub digest.
      {
        tag_name: 'v0.30.10',
        draft: false,
        prerelease: false,
        assets: [
          {
            name: jarName10,
            size: jar10.length,
            digest: `sha256:${sha10}`,
          },
          { name: `${jarName10}.sha256`, size: shaLine10.length },
        ],
      },
    ];

    const ghBase =
      'https://github.com/QwenLM/qwen-code/releases/download/v0.30.10';
    const ossBase =
      'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v0.30.10';
    const routes = {
      'GET https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100':
        { json: releases },
      [`GET ${ghBase}/${jarName10}.sha256`]: { body: shaLine10 },
      [`HEAD ${ghBase}/${jarName10}`]: { body: jar10 },
      [`GET ${ossBase}/${jarName10}.sha256`]: { body: shaLine10 },
      [`HEAD ${ossBase}/${jarName10}`]: { body: jar10 },
    };

    const resolved = await resolveReusableManagedRuntime({
      root: dir,
      ref: sha03012,
      workflowRoot: dir,
      npmTag: 'latest',
      releaseTag: 'v0.30.12',
      releaseVersion: '0.30.12',
      repo: 'QwenLM/qwen-code',
      fetchImpl: makeMockFetch(routes),
      fetchTagRefImpl: async (tag) => tag,
      logger: () => {},
    });
    expect(resolved).toMatchObject({
      runtimeVersion: '0.30.10',
      serverSha256: sha10,
      assetSize: jar10.length,
      sourceTag: 'v0.30.10',
    });

    // forceRebuild disables reuse.
    expect(
      await resolveReusableManagedRuntime({
        root: dir,
        ref: sha03012,
        workflowRoot: dir,
        npmTag: 'latest',
        releaseTag: 'v0.30.12',
        releaseVersion: '0.30.12',
        repo: 'QwenLM/qwen-code',
        forceRebuild: true,
        fetchImpl: makeMockFetch(routes),
        fetchTagRefImpl: async (tag) => tag,
        logger: () => {},
      }),
    ).toBeNull();

    // Resume safety: existing draft for v0.30.12 carrying a JAR blocks reuse.
    const releasesWithDraftJar = [
      {
        tag_name: 'v0.30.12',
        draft: true,
        prerelease: false,
        assets: [
          { name: 'qwen-managed-agent-server-0.30.12.jar', size: 12345 },
        ],
      },
      ...releases,
    ];
    expect(
      await resolveReusableManagedRuntime({
        root: dir,
        ref: sha03012,
        workflowRoot: dir,
        npmTag: 'latest',
        releaseTag: 'v0.30.12',
        releaseVersion: '0.30.12',
        repo: 'QwenLM/qwen-code',
        fetchImpl: makeMockFetch({
          ...routes,
          'GET https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100':
            { json: releasesWithDraftJar },
        }),
        fetchTagRefImpl: async (tag) => tag,
        logger: () => {},
      }),
    ).toBeNull();

    // Tampered OSS .sha256 causes candidate rejection -> returns null (fresh build).
    expect(
      await resolveReusableManagedRuntime({
        root: dir,
        ref: sha03012,
        workflowRoot: dir,
        npmTag: 'latest',
        releaseTag: 'v0.30.12',
        releaseVersion: '0.30.12',
        repo: 'QwenLM/qwen-code',
        fetchImpl: makeMockFetch({
          ...routes,
          [`GET ${ossBase}/${jarName10}.sha256`]: {
            body: `${'0'.repeat(64)}  ${jarName10}\n`,
          },
        }),
        fetchTagRefImpl: async (tag) => tag,
        logger: () => {},
      }),
    ).toBeNull();

    // Mismatched GitHub asset digest rejects candidate.
    const badDigestReleases = [
      {
        ...releases[2],
        assets: [
          {
            name: jarName10,
            size: jar10.length,
            digest: `sha256:${'f'.repeat(64)}`,
          },
          { name: `${jarName10}.sha256`, size: shaLine10.length },
        ],
      },
    ];
    expect(
      await resolveReusableManagedRuntime({
        root: dir,
        ref: sha03012,
        workflowRoot: dir,
        npmTag: 'latest',
        releaseTag: 'v0.30.12',
        releaseVersion: '0.30.12',
        repo: 'QwenLM/qwen-code',
        fetchImpl: makeMockFetch({
          ...routes,
          'GET https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100':
            { json: badDigestReleases },
        }),
        fetchTagRefImpl: async (tag) => tag,
        logger: () => {},
      }),
    ).toBeNull();

    // Network failure on GitHub Releases API fails open cleanly to fresh build.
    expect(
      await resolveReusableManagedRuntime({
        root: dir,
        ref: sha03012,
        workflowRoot: dir,
        npmTag: 'latest',
        releaseTag: 'v0.30.12',
        releaseVersion: '0.30.12',
        repo: 'QwenLM/qwen-code',
        fetchImpl: async () => {
          throw new TypeError('fetch failed');
        },
        fetchTagRefImpl: async (tag) => tag,
        logger: () => {},
      }),
    ).toBeNull();
  });

  it('fetches multiple non-fast-forward and annotated tags from a real shallow clone remote and cleans up scratch refs', async () => {
    const { dir: srcDir } = initReleaseRepo();
    git(srcDir, 'tag', '-a', 'v0.30.10', '-m', 'annotated stable 0.30.10');

    // v0.30.11 changes Java (newer candidate that will NOT match HEAD after revert).
    writeFileDeep(
      srcDir,
      'packages/managed-agent-server/src/Main.java',
      'class Main { int diverged = 1; }',
    );
    git(srcDir, 'add', '.');
    git(srcDir, 'commit', '-q', '--no-verify', '-m', 'java diverged');
    git(srcDir, 'tag', 'v0.30.11');

    // HEAD reverts Java back to v0.30.10 and edits TS only.
    writeFileDeep(
      srcDir,
      'packages/managed-agent-server/src/Main.java',
      'class Main {}',
    );
    writeFileDeep(
      srcDir,
      'packages/cli/src/index.ts',
      'export const v = 99;\n',
    );
    git(srcDir, 'add', '.');
    git(srcDir, 'commit', '-q', '--no-verify', '-m', 'revert java + ts');
    const headSha = git(srcDir, 'rev-parse', 'HEAD');

    // Create a bare remote and a depth-1 shallow clone (matching release.yml prepare).
    const bareDir = makeTempDir('p3-bare-remote-');
    git(bareDir, 'init', '--bare', '-q');
    git(bareDir, 'config', 'core.hooksPath', join(bareDir, '.no-hooks'));
    git(srcDir, 'remote', 'add', 'origin', bareDir);
    git(srcDir, 'push', '-q', 'origin', 'HEAD:refs/heads/main', '--tags');

    const shallowDir = makeTempDir('p3-shallow-clone-');
    git(
      shallowDir,
      'clone',
      '-q',
      '-c',
      `core.hooksPath=${join(shallowDir, '.no-hooks')}`,
      '--depth=1',
      '--no-tags',
      '--branch',
      'main',
      `file://${bareDir}`,
      '.',
    );

    const jar10 = makeFakeJarBytes('0.30.10-annotated');
    const sha10 = sha256(jar10);
    const jarName10 = 'qwen-managed-agent-server-0.30.10.jar';
    const shaLine10 = `${sha10}  ${jarName10}\n`;
    const jar11 = makeFakeJarBytes('0.30.11-diverged');
    const sha11 = sha256(jar11);
    const jarName11 = 'qwen-managed-agent-server-0.30.11.jar';
    const shaLine11 = `${sha11}  ${jarName11}\n`;

    const ghBase10 =
      'https://github.com/QwenLM/qwen-code/releases/download/v0.30.10';
    const ossBase10 =
      'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v0.30.10';
    const releases = [
      {
        tag_name: 'v0.30.11',
        draft: false,
        prerelease: false,
        assets: [
          { name: jarName11, size: jar11.length },
          { name: `${jarName11}.sha256`, size: shaLine11.length },
        ],
      },
      {
        tag_name: 'v0.30.10',
        draft: false,
        prerelease: false,
        assets: [
          { name: jarName10, size: jar10.length, digest: `sha256:${sha10}` },
          { name: `${jarName10}.sha256`, size: shaLine10.length },
        ],
      },
    ];

    const resolved = await resolveReusableManagedRuntime({
      root: shallowDir,
      ref: headSha,
      workflowRoot: shallowDir,
      npmTag: 'latest',
      releaseTag: 'v0.30.12',
      releaseVersion: '0.30.12',
      repo: 'QwenLM/qwen-code',
      fetchImpl: makeMockFetch({
        'GET https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100':
          { json: releases },
        [`GET ${ghBase10}/${jarName10}.sha256`]: { body: shaLine10 },
        [`HEAD ${ghBase10}/${jarName10}`]: { body: jar10 },
        [`GET ${ossBase10}/${jarName10}.sha256`]: { body: shaLine10 },
        [`HEAD ${ossBase10}/${jarName10}`]: { body: jar10 },
      }),
      logger: () => {},
    });
    expect(resolved).toMatchObject({
      runtimeVersion: '0.30.10',
      serverSha256: sha10,
      assetSize: jar10.length,
      sourceTag: 'v0.30.10',
    });

    // Scratch ref must be cleaned up after resolution.
    const leftoverRef = spawnSync(
      'git',
      ['show-ref', '--verify', 'refs/tmp/managed-runtime-reuse-candidate'],
      { cwd: shallowDir, encoding: 'utf8' },
    );
    expect(leftoverRef.status).not.toBe(0);
  });

  it('streams and cryptographically verifies reused JAR bytes on both channels, rejecting same-length tampering, bad ZIP magic, and retrying transient 404s', async () => {
    const jarBytes = makeFakeJarBytes('stream-ok');
    const jarSha = sha256(jarBytes);
    const jarName = 'qwen-managed-agent-server-0.30.10.jar';
    const shaLine = `${jarSha}  ${jarName}\n`;
    const ghBase =
      'https://github.com/QwenLM/qwen-code/releases/download/v0.30.10';
    const ossBase =
      'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v0.30.10';

    let ossAttempts = 0;
    const routes = {
      [`GET ${ghBase}/${jarName}.sha256`]: { body: shaLine },
      [`GET ${ghBase}/${jarName}`]: { body: jarBytes },
      [`GET ${ossBase}/${jarName}.sha256`]: { body: shaLine },
      [`GET ${ossBase}/${jarName}`]: () => {
        ossAttempts += 1;
        if (ossAttempts === 1) {
          return new Response('missing', { status: 404 });
        }
        return new Response(jarBytes, {
          status: 200,
          headers: { 'content-length': String(jarBytes.length) },
        });
      },
    };

    let now = 0;
    const ok = await verifyReusedRuntimeChannels({
      runtimeVersion: '0.30.10',
      expectedSha256: jarSha,
      expectedSize: jarBytes.length,
      repo: 'QwenLM/qwen-code',
      streamJar: true,
      waitSeconds: 10,
      fetchImpl: makeMockFetch(routes),
      sleepImpl: async (ms) => {
        now += ms;
      },
      nowImpl: () => now,
      logger: () => {},
    });
    expect(ok).toEqual({
      runtimeVersion: '0.30.10',
      serverSha256: jarSha,
      assetSize: jarBytes.length,
    });
    expect(ossAttempts).toBe(2);

    // Same-length tampered bytes on OSS must fail closed even when .sha256 matches!
    const tamperedJar = Buffer.from(jarBytes);
    tamperedJar[tamperedJar.length - 1] ^= 0xff;
    await expect(
      verifyReusedRuntimeChannels({
        runtimeVersion: '0.30.10',
        expectedSha256: jarSha,
        expectedSize: jarBytes.length,
        repo: 'QwenLM/qwen-code',
        streamJar: true,
        waitSeconds: 0,
        fetchImpl: makeMockFetch({
          [`GET ${ghBase}/${jarName}.sha256`]: { body: shaLine },
          [`GET ${ghBase}/${jarName}`]: { body: jarBytes },
          [`GET ${ossBase}/${jarName}.sha256`]: { body: shaLine },
          [`GET ${ossBase}/${jarName}`]: { body: tamperedJar },
        }),
        logger: () => {},
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);

    // Non-ZIP payload must fail closed even if its SHA-256 matches!
    const nonZip = Buffer.from('NOT-A-ZIP-FILE-PAYLOAD');
    const nonZipSha = sha256(nonZip);
    const nonZipShaLine = `${nonZipSha}  ${jarName}\n`;
    await expect(
      verifyReusedRuntimeChannels({
        runtimeVersion: '0.30.10',
        expectedSha256: nonZipSha,
        expectedSize: nonZip.length,
        repo: 'QwenLM/qwen-code',
        verifyOss: false,
        streamJar: true,
        waitSeconds: 0,
        fetchImpl: makeMockFetch({
          [`GET ${ghBase}/${jarName}.sha256`]: { body: nonZipShaLine },
          [`GET ${ghBase}/${jarName}`]: { body: nonZip },
        }),
        logger: () => {},
      }),
    ).rejects.toThrow(/ZIP magic 504b0304/);
  });

  it('pins managed-runtime-manifest.json and verifies compiled dist manifest and bundled chunks end-to-end via run-release-step.sh', () => {
    const dir = makeTempDir('p3-pin-verify-');
    const sourceManifest = join(dir, MANIFEST_RELATIVE_PATH);
    const distManifest = join(
      dir,
      'packages/cli/dist/src/serve/managed-runtime-manifest.json',
    );
    const distDir = join(dir, 'dist');
    const chunkPath = join(distDir, 'chunks/managed-local-serve-ABC123.js');
    const digest = 'd'.repeat(64);

    // Missing manifest on legacy ref skips cleanly.
    expect(
      pinManagedRuntimeManifest({
        manifestPath: sourceManifest,
        runtimeVersion: '0.30.10',
        serverSha256: digest,
      }),
    ).toEqual({ pinned: false, reason: 'manifest-absent' });

    writeFileDeep(
      dir,
      MANIFEST_RELATIVE_PATH,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          protocolVersion: 2,
          runtimeVersion: null,
          serverSha256: null,
        },
        null,
        2,
      )}\n`,
    );

    const pinRes = spawnSync(
      'bash',
      [releaseStepScriptPath, 'pin-managed-runtime-manifest'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          MANAGED_RUNTIME_MANIFEST_PATH: sourceManifest,
          RUNTIME_VERSION: '0.30.10',
          RUNTIME_SHA256: digest,
        },
      },
    );
    expect(pinRes.status, pinRes.stderr + pinRes.stdout).toBe(0);
    expect(JSON.parse(readFileSync(sourceManifest, 'utf8'))).toEqual({
      schemaVersion: 1,
      protocolVersion: 2,
      runtimeVersion: '0.30.10',
      serverSha256: digest,
    });

    // Idempotent for identical pin, fail-closed on conflicting manual pin.
    expect(
      pinManagedRuntimeManifest({
        manifestPath: sourceManifest,
        runtimeVersion: '0.30.10',
        serverSha256: digest,
      }).pinned,
    ).toBe(true);
    expect(() =>
      pinManagedRuntimeManifest({
        manifestPath: sourceManifest,
        runtimeVersion: '0.30.11',
        serverSha256: digest,
      }),
    ).toThrow(/already pinned/);

    // Bundle verification rejects missing dist manifest, unpinned bundle, and mismatched chunk.
    writeFileDeep(
      dir,
      'packages/cli/dist/src/serve/managed-runtime-manifest.json',
      readFileSync(sourceManifest, 'utf8'),
    );
    writeFileDeep(
      dir,
      'dist/chunks/managed-local-serve-ABC123.js',
      'var m={schemaVersion:1,protocolVersion:2,runtimeVersion:null,serverSha256:null};',
    );
    expect(() =>
      verifyPinnedManagedRuntimeBundle({
        sourceManifestPath: sourceManifest,
        distManifestPath: distManifest,
        distDir,
        expectedRuntimeVersion: '0.30.10',
        expectedServerSha256: digest,
      }),
    ).toThrow(/Unpinned Managed runtime manifest/);

    // Write matching bundled chunk and verify via run-release-step.sh.
    writeFileSync(
      chunkPath,
      `var m={schemaVersion:1,protocolVersion:2,runtimeVersion:"0.30.10",serverSha256:"${digest}"};`,
    );
    const verifyRes = spawnSync(
      'bash',
      [releaseStepScriptPath, 'verify-pinned-managed-runtime-manifest'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          MANAGED_RUNTIME_MANIFEST_PATH: sourceManifest,
          MANAGED_RUNTIME_DIST_MANIFEST_PATH: distManifest,
          MANAGED_RUNTIME_DIST_DIR: distDir,
          RUNTIME_VERSION: '0.30.10',
          RUNTIME_SHA256: digest,
        },
      },
    );
    expect(verifyRes.status, verifyRes.stderr + verifyRes.stdout).toBe(0);
    expect(verifyRes.stdout).toContain(
      'Verified pinned Managed runtime manifest',
    );
  });

  it('exercises verify-managed-runtime-channels reuse mode through run-release-step.sh', () => {
    const dir = makeTempDir('p3-reuse-step-');
    const jarBytes = makeFakeJarBytes('shell-reuse');
    const jarSha = sha256(jarBytes);
    const jarName = 'qwen-managed-agent-server-0.30.10.jar';
    const shaLine = `${jarSha}  ${jarName}\n`;
    const preloadPath = join(dir, 'fetch-mock.mjs');
    const routesFile = join(dir, 'routes.json');
    const ghBase =
      'https://github.com/QwenLM/qwen-code/releases/download/v0.30.10';
    const ossBase =
      'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v0.30.10';
    writeFileSync(
      routesFile,
      JSON.stringify({
        [`${ghBase}/${jarName}`]: jarBytes.toString('base64'),
        [`${ghBase}/${jarName}.sha256`]:
          Buffer.from(shaLine).toString('base64'),
        [`${ossBase}/${jarName}`]: jarBytes.toString('base64'),
        [`${ossBase}/${jarName}.sha256`]:
          Buffer.from(shaLine).toString('base64'),
      }),
    );
    writeFileSync(
      preloadPath,
      `import { readFileSync } from 'node:fs';
const routes = JSON.parse(readFileSync(${JSON.stringify(routesFile)}, 'utf8'));
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const b64 = routes[url];
  if (b64 === undefined) return new Response('not found', { status: 404 });
  const buf = Buffer.from(b64, 'base64');
  return new Response((init?.method ?? 'GET').toUpperCase() === 'HEAD' ? null : buf, {
    status: 200,
    headers: { 'content-length': String(buf.length) },
  });
};
`,
    );

    const res = spawnSync(
      'bash',
      [releaseStepScriptPath, 'verify-managed-runtime-channels'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          GITHUB_SERVER_URL: 'https://github.com',
          ALIYUN_OSS_BUCKET: 'qwen-code-assets',
          REUSE_RUNTIME_VERSION: '0.30.10',
          REUSE_RUNTIME_SHA256: jarSha,
          REUSE_RUNTIME_SIZE: String(jarBytes.length),
          VERIFY_OSS_CHANNEL: 'true',
          STREAM_JAR: 'true',
          VERIFY_WAIT_SECONDS: '0',
        },
      },
    );
    expect(res.status, res.stderr + res.stdout).toBe(0);
    expect(res.stdout).toContain('Verified reused Managed runtime v0.30.10');
  });
});
