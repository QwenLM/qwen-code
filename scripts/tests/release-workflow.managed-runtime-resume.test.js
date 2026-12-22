/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_INSTALLABLE_JAR_BYTES,
  buildRuntimePinMarker,
  parseRuntimePinMarker,
} from '../../.github/scripts/managed-runtime-manifest.mjs';

const repoRoot = resolve('.');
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

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createStoredZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, rawContent] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(rawContent)
      ? rawContent
      : Buffer.from(rawContent, 'utf8');
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function makeJarBytes(extra = '') {
  return createStoredZip({
    'META-INF/MANIFEST.MF':
      'Manifest-Version: 1.0\r\nMain-Class: org.springframework.boot.loader.launch.JarLauncher\r\n',
    'BOOT-INF/classes/build.txt': `p3${extra}\n`,
  });
}

function setupDraftWorkspace(prefix) {
  const dir = makeTempDir(prefix);
  const bin = join(dir, 'bin');
  const ghOutput = join(dir, 'github-output');
  mkdirSync(bin);
  mkdirSync(join(dir, 'dist/standalone'), { recursive: true });
  mkdirSync(join(dir, '.release-workflow/.github/scripts'), {
    recursive: true,
  });
  writeFileSync(join(dir, 'dist/cli.js'), 'cli');
  writeFileSync(join(dir, 'dist/standalone/qwen-code-linux-x64.tar.gz'), 'tar');
  writeFileSync(join(dir, 'dist/standalone/SHA256SUMS'), 'sums');
  writeFileSync(
    join(dir, '.release-workflow/.github/scripts/cap-release-notes.mjs'),
    'process.exit(0);\n',
  );
  writeFileSync(ghOutput, '');
  return { dir, bin, ghOutput };
}

function createRuntimeFixture(dir, version = '1.2.5') {
  const runtimeDir = join(dir, 'managed-runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const jarName = `qwen-managed-agent-server-${version}.jar`;
  const jarBytes = makeJarBytes(`-${version}`);
  const jarSha = sha256(jarBytes);
  const shaText = `${jarSha}  ${jarName}\n`;
  writeFileSync(join(runtimeDir, jarName), jarBytes);
  writeFileSync(join(runtimeDir, `${jarName}.sha256`), shaText);
  return { runtimeDir, jarName, jarBytes, jarSha, shaText };
}

function copyFileDeep(srcRoot, dstRoot, rel) {
  const target = join(dstRoot, rel);
  mkdirSync(resolve(target, '..'), { recursive: true });
  copyFileSync(join(srcRoot, rel), target);
}

describe.skipIf(process.platform === 'win32')(
  'release workflow Managed runtime P3 resume pin guards and shell limits',
  () => {
    it('records and enforces reuse pin markers across resume attempts without deleting conflicting drafts (P2-1)', () => {
      const { dir, bin, ghOutput } = setupDraftWorkspace('p3-reuse-pin-');
      const ghLog = join(dir, 'gh.log');
      const stateFile = join(dir, 'draft-created.flag');
      const notesCapture = join(dir, 'captured-notes.md');
      const releaseSha = '3333333333333333333333333333333333333333';
      const ownershipMarker = `<!-- qwen-release-draft: workflow=release.yml target=release/v1.2.4 source=${releaseSha} -->`;
      const inputKey = 'c'.repeat(64);
      const shaA = 'a'.repeat(64);
      const shaB = 'b'.repeat(64);
      const markerA = buildRuntimePinMarker({
        version: '1.2.2',
        inputKey,
        jarSha256: shaA,
      });
      mkdirSync(join(dir, 'packages/cli/src/serve'), { recursive: true });
      writeFileSync(
        join(dir, 'packages/cli/src/serve/managed-runtime-manifest.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: '1.2.2',
            serverSha256: shaA,
          },
          null,
          2,
        )}\n`,
      );
      const reuseDraftAssets = [
        {
          id: 911,
          name: 'cli.js',
          state: 'uploaded',
          size: 3,
          digest: `sha256:${sha256(Buffer.from('cli'))}`,
        },
        {
          id: 912,
          name: 'qwen-code-linux-x64.tar.gz',
          state: 'uploaded',
          size: 3,
          digest: `sha256:${sha256(Buffer.from('tar'))}`,
        },
        {
          id: 913,
          name: 'SHA256SUMS',
          state: 'uploaded',
          size: 4,
          digest: `sha256:${sha256(Buffer.from('sums'))}`,
        },
      ];
      const existingDraftA = {
        id: 601,
        draft: true,
        tag_name: 'v1.2.4',
        target_commitish: 'release/v1.2.4',
        body: `Generated notes\n\n${ownershipMarker}\n${markerA}\n`,
        assets: reuseDraftAssets,
      };
      writeFileSync(
        join(dir, 'existing.json'),
        JSON.stringify([existingDraftA]),
      );
      writeFileSync(
        join(dir, 'draft.json'),
        JSON.stringify({ ...existingDraftA, id: 602 }),
      );

      writeExecutable(
        join(bin, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ghLog}"
if [[ "$1" == "release" && "$2" == "view" ]]; then exit 1; fi
if [[ "$1" == "release" && "$2" == "create" ]]; then
  prev=""
  for arg in "$@"; do
    if [[ "$prev" == "--notes-file" ]]; then cp "$arg" "${notesCapture}"; fi
    prev="$arg"
  done
  touch "${stateFile}"
  exit 0
fi
if [[ "$1" == "api" && "$*" == *"--method DELETE"* ]]; then exit 0; fi
if [[ "$1" == "api" && "$*" == *"--method PATCH"* ]]; then echo "https://github.example/QwenLM/qwen-code/releases/tag/v1.2.4"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"generate-notes"* ]]; then echo "Generated notes"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases/602"* ]]; then cat "${join(dir, 'draft.json')}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases?per_page=100"* ]]; then
  if [[ -f "${stateFile}" ]]; then printf '[%s]\\n' "$(cat "${join(dir, 'draft.json')}")"; else cat "${join(dir, 'existing.json')}"; fi
  exit 0
fi
exit 1
`,
      );

      const baseEnv = {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: ghOutput,
        GITHUB_REPOSITORY: 'QwenLM/qwen-code',
        GITHUB_SERVER_URL: 'https://github.example',
        RELEASE_SHA: releaseSha,
        RELEASE_BRANCH: 'release/v1.2.4',
        RELEASE_TAG: 'v1.2.4',
        RELEASE_VERSION: '1.2.4',
        PREVIOUS_RELEASE_TAG: 'v1.2.3',
        IS_NIGHTLY: 'false',
        IS_PREVIEW: 'false',
        HAS_MANAGED_RUNTIME: 'false',
        REUSE_RUNTIME_VERSION: '1.2.2',
        MANAGED_RUNTIME_INPUT_KEY: inputKey,
        MANAGED_RUNTIME_SHA256: shaA,
      };

      const diverge = spawnSync(
        'bash',
        [releaseStepScriptPath, 'stage-github-release-draft'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            REUSE_RUNTIME_VERSION: '1.2.3',
            MANAGED_RUNTIME_SHA256: shaB,
          },
        },
      );
      expect(diverge.status).toBe(1);
      expect(diverge.stdout + diverge.stderr).toContain(
        'preserving the draft instead of deleting',
      );
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method DELETE');

      writeFileSync(ghLog, '');
      const stageOk = spawnSync(
        'bash',
        [releaseStepScriptPath, 'stage-github-release-draft'],
        { cwd: dir, encoding: 'utf8', env: baseEnv },
      );
      expect(stageOk.status, stageOk.stderr + stageOk.stdout).toBe(0);
      expect(readFileSync(ghLog, 'utf8')).toContain(
        '--method DELETE repos/QwenLM/qwen-code/releases/601',
      );
      const reuseNotes = readFileSync(notesCapture, 'utf8');
      expect(parseRuntimePinMarker(reuseNotes, '1.2.2')).toEqual({
        version: '1.2.2',
        inputKey,
        jarSha256: shaA,
      });

      const manifestSha = readFileSync(ghOutput, 'utf8').match(
        /^draft_manifest_sha256=([a-f0-9]{64})$/m,
      )?.[1];
      expect(manifestSha).toMatch(/^[a-f0-9]{64}$/);
      writeFileSync(ghLog, '');
      const wrongPublish = spawnSync(
        'bash',
        [releaseStepScriptPath, 'create-github-release'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            MANAGED_RUNTIME_SHA256: shaB,
            DRAFT_RELEASE_ID: '602',
            DRAFT_MANIFEST_SHA256: manifestSha,
          },
        },
      );
      expect(wrongPublish.status).toBe(1);
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method PATCH');

      const publishOk = spawnSync(
        'bash',
        [releaseStepScriptPath, 'create-github-release'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            DRAFT_RELEASE_ID: '602',
            DRAFT_MANIFEST_SHA256: manifestSha,
          },
        },
      );
      expect(publishOk.status, publishOk.stderr + publishOk.stdout).toBe(0);
      expect(readFileSync(ghLog, 'utf8')).toContain(
        '--method PATCH repos/QwenLM/qwen-code/releases/602 -F draft=false',
      );
    });

    it('preserves a staged fresh draft when a forced rebuild produces a different JAR SHA-256 (P2-2)', () => {
      const { dir, bin, ghOutput } = setupDraftWorkspace('p3-fresh-drift-');
      const ghLog = join(dir, 'gh.log');
      const releaseSha = '4444444444444444444444444444444444444444';
      const ownershipMarker = `<!-- qwen-release-draft: workflow=release.yml target=release/v1.2.5 source=${releaseSha} -->`;
      const inputKey = 'd'.repeat(64);
      const { runtimeDir, jarName, jarBytes, jarSha } = createRuntimeFixture(
        dir,
        '1.2.5',
      );
      const priorSha = jarSha.startsWith('0')
        ? `1${jarSha.slice(1)}`
        : `0${jarSha.slice(1)}`;
      const priorMarker = buildRuntimePinMarker({
        version: '1.2.5',
        inputKey,
        jarSha256: priorSha,
      });
      const existingDraft = {
        id: 701,
        draft: true,
        tag_name: 'v1.2.5',
        target_commitish: 'release/v1.2.5',
        body: `Prior attempt\n\n${ownershipMarker}\n${priorMarker}\n`,
        assets: [
          {
            id: 1,
            name: jarName,
            size: jarBytes.length,
            digest: `sha256:${priorSha}`,
          },
          { id: 2, name: `${jarName}.sha256`, size: 100 },
        ],
      };
      writeFileSync(
        join(dir, 'existing.json'),
        JSON.stringify([existingDraft]),
      );
      writeExecutable(
        join(bin, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ghLog}"
if [[ "$1" == "release" && "$2" == "view" ]]; then exit 1; fi
if [[ "$1" == "api" && "$*" == *"releases?per_page=100"* ]]; then cat "${join(dir, 'existing.json')}"; exit 0; fi
exit 1
`,
      );

      const stageDrift = spawnSync(
        'bash',
        [releaseStepScriptPath, 'stage-github-release-draft'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            RUNNER_TEMP: dir,
            GITHUB_OUTPUT: ghOutput,
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_SERVER_URL: 'https://github.example',
            RELEASE_SHA: releaseSha,
            RELEASE_BRANCH: 'release/v1.2.5',
            RELEASE_TAG: 'v1.2.5',
            RELEASE_VERSION: '1.2.5',
            PREVIOUS_RELEASE_TAG: 'v1.2.4',
            IS_NIGHTLY: 'false',
            IS_PREVIEW: 'false',
            HAS_MANAGED_RUNTIME: 'true',
            MANAGED_RUNTIME_DIR: runtimeDir,
            MANAGED_RUNTIME_INPUT_KEY: inputKey,
            MANAGED_RUNTIME_SHA256: jarSha,
          },
        },
      );
      expect(stageDrift.status).toBe(1);
      expect(stageDrift.stdout + stageDrift.stderr).toContain(
        'preserving the draft instead of deleting',
      );
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method DELETE');

      const manifestPath = join(
        dir,
        'packages/cli/src/serve/managed-runtime-manifest.json',
      );
      mkdirSync(join(dir, 'packages/cli/src/serve'), { recursive: true });
      writeFileSync(
        manifestPath,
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
      writeFileSync(
        preloadPath,
        `import { readFileSync } from 'node:fs';
globalThis.fetch = async () => new Response(readFileSync(${JSON.stringify(join(dir, 'existing.json'))}, 'utf8'), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});
`,
      );
      const pinDrift = spawnSync(
        'bash',
        [releaseStepScriptPath, 'pin-managed-runtime-manifest'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
            MANAGED_RUNTIME_MANIFEST_PATH: manifestPath,
            RUNTIME_VERSION: '1.2.5',
            RUNTIME_SHA256: jarSha,
            RUNTIME_SIZE: String(jarBytes.length),
            RELEASE_TAG: 'v1.2.5',
            RELEASE_VERSION: '1.2.5',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_API_URL: 'https://api.github.com',
            GITHUB_TOKEN: 'write-token',
          },
        },
      );
      expect(pinDrift.status).toBe(1);
      expect(pinDrift.stdout + pinDrift.stderr).toContain(
        'preserving the draft instead of deleting',
      );
      expect(
        JSON.parse(readFileSync(manifestPath, 'utf8')).runtimeVersion,
      ).toBeNull();

      // Conflicting --reuse-runtime-version vs --runtime-version is rejected before network or disk writes.
      const conflictingFlags = spawnSync(
        'bash',
        [releaseStepScriptPath, 'pin-managed-runtime-manifest'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            MANAGED_RUNTIME_MANIFEST_PATH: manifestPath,
            REUSE_RUNTIME_VERSION: '1.2.4',
            RUNTIME_VERSION: '1.2.5',
            RUNTIME_SHA256: jarSha,
            RUNTIME_SIZE: String(jarBytes.length),
            RELEASE_TAG: 'v1.2.5',
            RELEASE_VERSION: '1.2.5',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_TOKEN: 'write-token',
          },
        },
      );
      expect(conflictingFlags.status).toBe(1);
      expect(conflictingFlags.stdout + conflictingFlags.stderr).toContain(
        'Conflicting --reuse-runtime-version',
      );
    });

    it('honors FORCE_REBUILD_MANAGED_RUNTIME and enforces the dynamic max-jar-bytes limit in both build and verify shell guards (P3-5 & P3-7)', () => {
      const dir = makeTempDir('p3-force-and-size-');
      const ghOutput = join(dir, 'github-output');
      writeFileSync(ghOutput, '');
      const preloadPath = join(dir, 'forbid-fetch.mjs');
      writeFileSync(
        preloadPath,
        `globalThis.fetch = async (url) => { throw new Error('unexpected fetch: ' + url); };\n`,
      );

      const forceRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'resolve-managed-runtime-reuse'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
            RELEASE_SHA: '5555555555555555555555555555555555555555',
            NPM_TAG: 'latest',
            RELEASE_TAG: 'v1.2.6',
            RELEASE_VERSION: '1.2.6',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            FORCE_REBUILD_MANAGED_RUNTIME: 'true',
            GITHUB_OUTPUT: ghOutput,
          },
        },
      );
      expect(forceRes.status, forceRes.stderr + forceRes.stdout).toBe(0);
      const out = readFileSync(ghOutput, 'utf8');
      expect(out).toContain('managed_runtime_reuse_version=\n');
      expect(out).toContain('managed_runtime_reuse_sha256=\n');
      expect(out).toContain('managed_runtime_reuse_size=\n');
      expect(out).toContain('managed_runtime_reuse_input_key=\n');
      expect(out).not.toContain('managed_runtime_reuse_tag=');

      const shellSource = readFileSync(releaseStepScriptPath, 'utf8');
      expect(shellSource).not.toContain('268435456');
      expect(
        shellSource.match(/managed-runtime-manifest\.mjs" max-jar-bytes/g)
          ?.length,
      ).toBe(2);

      // verify-managed-runtime-artifact accepts exactly 256 MiB and rejects 256 MiB + 1 byte.
      const runtimeDir = join(dir, 'runtime');
      mkdirSync(runtimeDir, { recursive: true });
      const jarName = 'qwen-managed-agent-server-1.2.6.jar';
      const jarPath = join(runtimeDir, jarName);
      const shaPath = join(runtimeDir, `${jarName}.sha256`);
      const dummySha = 'f'.repeat(64);
      writeFileSync(jarPath, '');
      truncateSync(jarPath, MAX_INSTALLABLE_JAR_BYTES + 1);
      writeFileSync(shaPath, `${dummySha}  ${jarName}\n`);

      const overRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'verify-managed-runtime-artifact'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            RELEASE_VERSION: '1.2.6',
            EXPECTED_SHA256: dummySha,
            MANAGED_RUNTIME_DIR: runtimeDir,
          },
        },
      );
      expect(overRes.status).toBe(1);
      expect(overRes.stdout + overRes.stderr).toContain(
        `exceeds the CLI download limit of ${MAX_INSTALLABLE_JAR_BYTES} bytes`,
      );

      truncateSync(jarPath, MAX_INSTALLABLE_JAR_BYTES);
      const exactRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'verify-managed-runtime-artifact'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            RELEASE_VERSION: '1.2.6',
            EXPECTED_SHA256: dummySha,
            MANAGED_RUNTIME_DIR: runtimeDir,
          },
        },
      );
      expect(exactRes.status).toBe(1);
      expect(exactRes.stdout + exactRes.stderr).toContain('SHA-256 mismatch');
      expect(exactRes.stdout + exactRes.stderr).not.toContain(
        'exceeds the CLI download limit',
      );

      // build-managed-runtime sources the same dynamic max-jar-bytes limit and enforces strict > (exact passes, +1 fails).
      const buildDir = makeTempDir('p3-build-size-guard-');
      const bin = join(buildDir, 'bin');
      const buildOut = join(buildDir, 'gh-out');
      const fixtureJar = join(buildDir, 'fixture.jar');
      const jarBytes = makeJarBytes('-size-guard');
      mkdirSync(bin);
      mkdirSync(join(buildDir, 'packages/managed-agent-server'), {
        recursive: true,
      });
      mkdirSync(join(buildDir, 'packages/sdk-java/qwencode'), {
        recursive: true,
      });
      mkdirSync(join(buildDir, '.release-workflow'), { recursive: true });
      writeFileSync(
        join(buildDir, 'packages/managed-agent-server/pom.xml'),
        '<project/>',
      );
      writeFileSync(
        join(buildDir, 'packages/sdk-java/qwencode/pom.xml'),
        '<project/>',
      );
      writeFileSync(
        join(buildDir, '.release-workflow/package.json'),
        '{"type":"module"}\n',
      );
      for (const rel of [
        '.github/scripts/run-release-step.sh',
        '.github/scripts/managed-runtime-manifest.mjs',
        'scripts/managed-runtime-release.js',
        'scripts/release-script-utils.js',
      ]) {
        copyFileDeep(repoRoot, join(buildDir, '.release-workflow'), rel);
      }
      const copiedStep = join(
        buildDir,
        '.release-workflow/.github/scripts/run-release-step.sh',
      );
      const copiedManifestScript = join(
        buildDir,
        '.release-workflow/.github/scripts/managed-runtime-manifest.mjs',
      );
      chmodSync(copiedStep, 0o755);
      writeFileSync(fixtureJar, jarBytes);
      writeFileSync(buildOut, '');
      expect(spawnSync('git', ['init', '-q'], { cwd: buildDir }).status).toBe(
        0,
      );
      spawnSync('git', ['config', 'user.name', 'test'], { cwd: buildDir });
      spawnSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: buildDir,
      });
      spawnSync('git', ['add', 'packages'], { cwd: buildDir });
      expect(
        spawnSync('git', ['commit', '-q', '--no-verify', '-m', 'init'], {
          cwd: buildDir,
        }).status,
      ).toBe(0);
      writeExecutable(
        join(bin, 'mvn'),
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"clean install"* && "$(basename "$PWD")" == "managed-agent-server" ]]; then
  mkdir -p server-local/target
  cp "${fixtureJar}" "server-local/target/qwen-managed-agent-server-local-1.2.6-exec.jar"
fi
`,
      );
      const originalMjs = readFileSync(copiedManifestScript, 'utf8');
      const runBuildWithLimit = (limitBytes) => {
        writeFileSync(
          copiedManifestScript,
          originalMjs.replace(
            'export const MAX_INSTALLABLE_JAR_BYTES = 256 * 1024 * 1024;',
            `export const MAX_INSTALLABLE_JAR_BYTES = ${limitBytes};`,
          ),
        );
        writeFileSync(buildOut, '');
        return spawnSync('bash', [copiedStep, 'build-managed-runtime'], {
          cwd: buildDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            RELEASE_VERSION: '1.2.6',
            GITHUB_OUTPUT: buildOut,
          },
        });
      };

      const buildOver = runBuildWithLimit(jarBytes.length - 1);
      expect(buildOver.status).toBe(1);
      expect(buildOver.stdout + buildOver.stderr).toContain(
        `exceeds the CLI download limit of ${jarBytes.length - 1} bytes`,
      );

      const buildExact = runBuildWithLimit(jarBytes.length);
      expect(buildExact.status, buildExact.stderr + buildExact.stdout).toBe(0);
      expect(readFileSync(buildOut, 'utf8')).toContain(
        `asset_size=${jarBytes.length}`,
      );
    });
  },
);
