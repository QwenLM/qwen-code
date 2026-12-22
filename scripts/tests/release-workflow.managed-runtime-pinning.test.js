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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeManagedRuntimeInputKey,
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

function copyFileDeep(srcRoot, dstRoot, rel) {
  const target = join(dstRoot, rel);
  mkdirSync(resolve(target, '..'), { recursive: true });
  copyFileSync(join(srcRoot, rel), target);
}

function setupBuildWorkspace(manifestContent, jarBytes) {
  const dir = makeTempDir('p3-build-workspace-');
  const bin = join(dir, 'bin');
  const ghOutput = join(dir, 'github-output');
  const fixtureJar = join(dir, 'fixture-server.jar');
  mkdirSync(bin);
  mkdirSync(join(dir, 'packages/managed-agent-server'), { recursive: true });
  mkdirSync(join(dir, 'packages/sdk-java/qwencode'), { recursive: true });
  mkdirSync(join(dir, 'packages/cli/src/serve'), { recursive: true });
  writeFileSync(
    join(dir, 'packages/managed-agent-server/pom.xml'),
    '<project/>',
  );
  writeFileSync(join(dir, 'packages/sdk-java/qwencode/pom.xml'), '<project/>');
  writeFileSync(
    join(dir, 'packages/cli/src/serve/managed-runtime-manifest.json'),
    manifestContent,
  );
  mkdirSync(join(dir, '.release-workflow'), { recursive: true });
  writeFileSync(
    join(dir, '.release-workflow/package.json'),
    '{"type":"module"}\n',
  );
  for (const rel of [
    '.github/scripts/run-release-step.sh',
    '.github/scripts/managed-runtime-manifest.mjs',
    'scripts/managed-runtime-release.js',
    'scripts/release-script-utils.js',
  ]) {
    copyFileDeep(repoRoot, join(dir, '.release-workflow'), rel);
  }
  chmodSync(
    join(dir, '.release-workflow/.github/scripts/run-release-step.sh'),
    0o755,
  );
  writeFileSync(fixtureJar, jarBytes);
  writeFileSync(ghOutput, '');
  expect(spawnSync('git', ['init', '-q'], { cwd: dir }).status).toBe(0);
  spawnSync('git', ['config', 'core.hooksPath', join(dir, '.no-hooks')], {
    cwd: dir,
  });
  spawnSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  });
  spawnSync(
    'git',
    [
      'add',
      'packages/managed-agent-server/pom.xml',
      'packages/sdk-java/qwencode/pom.xml',
      'packages/cli/src/serve/managed-runtime-manifest.json',
    ],
    { cwd: dir },
  );
  expect(
    spawnSync('git', ['commit', '-q', '--no-verify', '-m', 'init'], {
      cwd: dir,
    }).status,
  ).toBe(0);
  return { dir, bin, ghOutput, fixtureJar };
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

function createRuntimeFixture(dir, version = '1.2.3') {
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

describe.skipIf(process.platform === 'win32')(
  'release workflow Managed runtime P3 pinning guards',
  () => {
    it('fails fast on a manually pinned source manifest before Maven and emits input key + asset size when unpinned', () => {
      const unpinned = `${JSON.stringify(
        {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: null,
          serverSha256: null,
        },
        null,
        2,
      )}\n`;
      const pinned = `${JSON.stringify(
        {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: '0.30.9',
          serverSha256: 'a'.repeat(64),
        },
        null,
        2,
      )}\n`;
      const jarBytes = makeJarBytes('-build');
      const { dir, bin, ghOutput, fixtureJar } = setupBuildWorkspace(
        unpinned,
        jarBytes,
      );
      const mvnLog = join(dir, 'mvn.log');
      writeExecutable(
        join(bin, 'mvn'),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s | %s\\n' "$PWD" "$*" >> "${mvnLog}"
if [[ "$*" == *"--version"* ]]; then echo "Apache Maven 3.9.11"; exit 0; fi
if [[ "$*" == *"clean install"* && -f pom.xml && "$PWD" == *"managed-agent-server" ]]; then
  mkdir -p server-local/target
  cp "${fixtureJar}" "server-local/target/qwen-managed-agent-server-local-0.30.10-exec.jar"
fi
`,
      );
      const baseEnv = {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        GITHUB_OUTPUT: ghOutput,
        RELEASE_VERSION: '0.30.10',
      };
      delete baseEnv.NODE_PATH;

      const step = join(
        dir,
        '.release-workflow/.github/scripts/run-release-step.sh',
      );
      const ok = spawnSync('bash', [step, 'build-managed-runtime'], {
        cwd: dir,
        encoding: 'utf8',
        env: baseEnv,
      });
      expect(ok.status, ok.stderr + ok.stdout).toBe(0);
      const out = readFileSync(ghOutput, 'utf8');
      expect(out).toContain(`asset_size=${jarBytes.length}`);
      expect(out).toMatch(/^managed_runtime_input_key=[a-f0-9]{64}$/m);
      const expectedKey = computeManagedRuntimeInputKey({
        root: dir,
        ref: 'HEAD',
        workflowRoot: join(dir, '.release-workflow'),
      }).key;
      expect(out).toContain(`managed_runtime_input_key=${expectedKey}`);

      // Manually pinned manifest must fail fast before invoking mvn.
      writeFileSync(
        join(dir, 'packages/cli/src/serve/managed-runtime-manifest.json'),
        pinned,
      );
      writeFileSync(mvnLog, '');
      writeFileSync(ghOutput, '');
      const failFast = spawnSync('bash', [step, 'build-managed-runtime'], {
        cwd: dir,
        encoding: 'utf8',
        env: baseEnv,
      });
      expect(failFast.status).toBe(1);
      expect(failFast.stderr + failFast.stdout).toContain('manual pin');
      expect(readFileSync(mvnLog, 'utf8')).toBe('');
      expect(readFileSync(ghOutput, 'utf8')).toBe('');
    });

    it('preserves an owned draft carrying the current runtime JAR in reuse mode without issuing DELETE', () => {
      const { dir, bin, ghOutput } = setupDraftWorkspace('p3-reuse-draft-');
      const ghLog = join(dir, 'gh.log');
      const releaseSha = '1111111111111111111111111111111111111111';
      const marker = `<!-- qwen-release-draft: workflow=release.yml target=release/v1.2.3 source=${releaseSha} -->`;
      writeFileSync(
        join(dir, 'existing.json'),
        JSON.stringify([
          {
            id: 888,
            draft: true,
            tag_name: 'v1.2.3',
            target_commitish: 'release/v1.2.3',
            body: `Existing notes\n\n${marker}\n`,
            assets: [
              {
                id: 11,
                name: 'qwen-managed-agent-server-1.2.3.jar',
                size: 123,
              },
              {
                id: 12,
                name: 'qwen-managed-agent-server-1.2.3.jar.sha256',
                size: 100,
              },
            ],
          },
        ]),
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
      const res = spawnSync(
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
            RELEASE_BRANCH: 'release/v1.2.3',
            RELEASE_TAG: 'v1.2.3',
            RELEASE_VERSION: '1.2.3',
            PREVIOUS_RELEASE_TAG: 'v1.2.2',
            IS_NIGHTLY: 'false',
            IS_PREVIEW: 'false',
            HAS_MANAGED_RUNTIME: 'false',
          },
        },
      );
      expect(res.status).toBe(1);
      expect(res.stdout + res.stderr).toContain(
        'preserving the draft instead of deleting',
      );
      expect(res.stdout + res.stderr).toContain(
        'force_rebuild_managed_runtime=true',
      );
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method DELETE');
    });

    it('writes and verifies the runtime pin marker in draft notes when the source manifest exists', () => {
      const { dir, bin, ghOutput } = setupDraftWorkspace('p3-draft-marker-');
      const ghLog = join(dir, 'gh.log');
      const stateFile = join(dir, 'draft-created.flag');
      const notesCapture = join(dir, 'captured-notes.md');
      const releaseSha = '2222222222222222222222222222222222222222';
      const ownershipMarker = `<!-- qwen-release-draft: workflow=release.yml target=release/v1.2.3 source=${releaseSha} -->`;
      const inputKey = 'e'.repeat(64);
      const { runtimeDir, jarName, jarBytes, jarSha, shaText } =
        createRuntimeFixture(dir, '1.2.3');
      mkdirSync(join(dir, 'packages/cli/src/serve'), { recursive: true });
      writeFileSync(
        join(dir, 'packages/cli/src/serve/managed-runtime-manifest.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: '1.2.3',
            serverSha256: jarSha,
          },
          null,
          2,
        )}\n`,
      );
      const runtimeMarker = `<!-- qwen-managed-runtime-pin: version=1.2.3 input-key=${inputKey} jar-sha256=${jarSha} -->`;
      const draftJson = JSON.stringify({
        id: 502,
        draft: true,
        tag_name: 'v1.2.3',
        target_commitish: 'release/v1.2.3',
        body: `Generated notes\n\n${ownershipMarker}\n${runtimeMarker}\n`,
        assets: [
          {
            id: 901,
            name: 'cli.js',
            state: 'uploaded',
            size: 3,
            digest: `sha256:${sha256(Buffer.from('cli'))}`,
          },
          {
            id: 902,
            name: 'qwen-code-linux-x64.tar.gz',
            state: 'uploaded',
            size: 3,
            digest: `sha256:${sha256(Buffer.from('tar'))}`,
          },
          {
            id: 903,
            name: 'SHA256SUMS',
            state: 'uploaded',
            size: 4,
            digest: `sha256:${sha256(Buffer.from('sums'))}`,
          },
          {
            id: 904,
            name: jarName,
            state: 'uploaded',
            size: jarBytes.length,
          },
          {
            id: 905,
            name: `${jarName}.sha256`,
            state: 'uploaded',
            size: Buffer.byteLength(shaText),
          },
        ],
      });
      writeFileSync(join(dir, 'draft.json'), draftJson);
      writeFileSync(join(dir, 'existing.json'), '[]');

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
if [[ "$1" == "api" && "$*" == *"generate-notes"* ]]; then echo "Generated notes"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"--method PATCH"* ]]; then echo "https://github.example/QwenLM/qwen-code/releases/tag/v1.2.3"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases/assets/904"* ]]; then cat "${join(runtimeDir, jarName)}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases/assets/905"* ]]; then cat "${join(runtimeDir, `${jarName}.sha256`)}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases/502"* ]]; then cat "${join(dir, 'draft.json')}"; exit 0; fi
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
        RELEASE_BRANCH: 'release/v1.2.3',
        RELEASE_TAG: 'v1.2.3',
        RELEASE_VERSION: '1.2.3',
        PREVIOUS_RELEASE_TAG: 'v1.2.2',
        IS_NIGHTLY: 'false',
        IS_PREVIEW: 'false',
        HAS_MANAGED_RUNTIME: 'true',
        MANAGED_RUNTIME_DIR: runtimeDir,
        MANAGED_RUNTIME_INPUT_KEY: inputKey,
        MANAGED_RUNTIME_SHA256: jarSha,
      };

      const stageRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'stage-github-release-draft'],
        { cwd: dir, encoding: 'utf8', env: baseEnv },
      );
      expect(stageRes.status, stageRes.stderr + stageRes.stdout).toBe(0);
      const capturedNotes = readFileSync(notesCapture, 'utf8');
      expect(capturedNotes).toContain(runtimeMarker);
      expect(parseRuntimePinMarker(capturedNotes, '1.2.3')).toEqual({
        version: '1.2.3',
        inputKey,
        jarSha256: jarSha,
      });
      const manifestSha = readFileSync(ghOutput, 'utf8').match(
        /^draft_manifest_sha256=([a-f0-9]{64})$/m,
      )?.[1];
      expect(manifestSha).toMatch(/^[a-f0-9]{64}$/);

      const publishEnv = {
        ...baseEnv,
        DRAFT_RELEASE_ID: '502',
        DRAFT_MANIFEST_SHA256: manifestSha,
      };
      writeFileSync(ghLog, '');
      const wrongMarker = spawnSync(
        'bash',
        [releaseStepScriptPath, 'create-github-release'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: { ...publishEnv, MANAGED_RUNTIME_SHA256: 'f'.repeat(64) },
        },
      );
      expect(wrongMarker.status).toBe(1);
      expect(wrongMarker.stdout + wrongMarker.stderr).toContain(
        'missing the Managed runtime pin marker',
      );
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method PATCH');

      const publishRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'create-github-release'],
        { cwd: dir, encoding: 'utf8', env: publishEnv },
      );
      expect(publishRes.status, publishRes.stderr + publishRes.stdout).toBe(0);
      expect(readFileSync(ghLog, 'utf8')).toContain(
        '--method PATCH repos/QwenLM/qwen-code/releases/502 -F draft=false',
      );

      // Stage must also fail closed when the source manifest exists but the input key is missing.
      writeFileSync(ghOutput, '');
      const missingKey = spawnSync(
        'bash',
        [releaseStepScriptPath, 'stage-github-release-draft'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: { ...baseEnv, MANAGED_RUNTIME_INPUT_KEY: '' },
        },
      );
      expect(missingKey.status).toBe(1);
      expect(missingKey.stdout + missingKey.stderr).toContain(
        'MANAGED_RUNTIME_INPUT_KEY is required',
      );
      expect(existsSync(notesCapture)).toBe(true);
    });
  },
);
