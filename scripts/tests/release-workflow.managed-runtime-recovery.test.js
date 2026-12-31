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
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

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
    'BOOT-INF/classes/build.txt': `reproducible${extra}\n`,
  });
}

function writeFetchMockPreload(dir, routes) {
  const routesFile = join(dir, 'fetch-routes.json');
  const preloadPath = join(dir, 'fetch-mock.mjs');
  const encoded = {};
  for (const [url, buf] of Object.entries(routes)) {
    encoded[url] = Buffer.from(buf).toString('base64');
  }
  writeFileSync(routesFile, JSON.stringify(encoded));
  writeFileSync(
    preloadPath,
    `import { readFileSync } from 'node:fs';
const routes = JSON.parse(readFileSync(${JSON.stringify(routesFile)}, 'utf8'));
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const b64 = routes[url];
  if (b64 === undefined) return new Response('not found', { status: 404 });
  return new Response(Buffer.from(b64, 'base64'), {
    status: 200,
    headers: { 'content-type': 'application/octet-stream' },
  });
};
`,
  );
  return `--import=${pathToFileURL(preloadPath).href}`;
}

function setupCleanBuildWorkspace(prefix, jarBytes) {
  const dir = makeTempDir(prefix);
  const bin = join(dir, 'bin');
  const ghOutput = join(dir, 'github-output');
  const fixtureJar = join(dir, 'fixture-server.jar');
  mkdirSync(bin);
  mkdirSync(join(dir, '.release-workflow/.github/scripts'), {
    recursive: true,
  });
  mkdirSync(join(dir, '.release-workflow/scripts'), { recursive: true });
  mkdirSync(join(dir, 'packages/sdk-java/qwencode'), { recursive: true });
  mkdirSync(join(dir, 'packages/managed-agent-server'), { recursive: true });
  writeFileSync(
    join(dir, 'packages/managed-agent-server/pom.xml'),
    '<project/>',
  );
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
    copyFileSync(join(repoRoot, rel), join(dir, '.release-workflow', rel));
  }
  chmodSync(
    join(dir, '.release-workflow/.github/scripts/run-release-step.sh'),
    0o755,
  );
  writeFileSync(fixtureJar, jarBytes);
  writeFileSync(ghOutput, '');
  expect(spawnSync('git', ['init', '-q'], { cwd: dir }).status).toBe(0);
  spawnSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  spawnSync('git', ['add', 'packages/managed-agent-server/pom.xml'], {
    cwd: dir,
  });
  expect(
    spawnSync('git', ['commit', '-q', '--no-verify', '-m', 'init'], {
      cwd: dir,
    }).status,
  ).toBe(0);
  return { dir, bin, ghOutput, fixtureJar };
}

describe.skipIf(process.platform === 'win32')(
  'Managed runtime P1 clean-runner staging, draft integrity, ownership, and single-channel recovery',
  () => {
    it('runs build-managed-runtime through staging on a clean runner with zero node_modules', () => {
      // Isolated under os.tmpdir() with no node_modules anywhere in its ancestor chain.
      const jarBytes = makeJarBytes();
      const expectedSha = sha256(jarBytes);
      const { dir, bin, ghOutput, fixtureJar } = setupCleanBuildWorkspace(
        'clean-runner-build-',
        jarBytes,
      );
      const mvnLog = join(dir, 'mvn.log');
      const expectedBuildTs = spawnSync(
        'git',
        ['show', '-s', '--format=%cI', 'HEAD'],
        { cwd: dir, encoding: 'utf8' },
      ).stdout.trim();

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

      const env = {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        GITHUB_OUTPUT: ghOutput,
        RELEASE_VERSION: '0.30.10',
      };
      delete env.NODE_PATH;

      const res = spawnSync(
        'bash',
        [
          join(dir, '.release-workflow/.github/scripts/run-release-step.sh'),
          'build-managed-runtime',
        ],
        { cwd: dir, encoding: 'utf8', env },
      );
      expect(res.status, res.stderr + res.stdout).toBe(0);
      const mvnCalls = readFileSync(mvnLog, 'utf8').trim().split('\n');
      const sdkCall = mvnCalls.find((line) =>
        line.includes('packages/sdk-java/qwencode | '),
      );
      const serverBuildCall = mvnCalls.find(
        (line) =>
          line.includes('packages/managed-agent-server | ') &&
          line.includes('clean install'),
      );
      expect(sdkCall).toContain(
        `-Dproject.build.outputTimestamp=${expectedBuildTs}`,
      );
      expect(serverBuildCall).toContain(
        `-Dproject.build.outputTimestamp=${expectedBuildTs}`,
      );
      expect(
        existsSync(
          join(
            dir,
            'dist/managed-runtime/qwen-managed-agent-server-0.30.10.jar',
          ),
        ),
      ).toBe(true);
      expect(
        readFileSync(
          join(
            dir,
            'dist/managed-runtime/qwen-managed-agent-server-0.30.10.jar.sha256',
          ),
          'utf8',
        ),
      ).toBe(`${expectedSha}  qwen-managed-agent-server-0.30.10.jar\n`);
      const out = readFileSync(ghOutput, 'utf8');
      expect(out).toContain('has_runtime=true');
      expect(out).toContain(`asset_sha256=${expectedSha}`);

      // Verify invalid versions are still rejected without semver installed,
      // while matching semver's acceptance of large numeric prerelease identifiers.
      for (const badVersion of [
        'v0.30.10',
        '01.2.3',
        '1.2.3+build.1',
        '1.2.3-01',
        '9007199254740992.0.0',
        '../escape',
      ]) {
        const bad = spawnSync(
          process.execPath,
          [
            join(dir, '.release-workflow/scripts/managed-runtime-release.js'),
            '--jar',
            fixtureJar,
            '--version',
            badVersion,
            '--out-dir',
            join(dir, 'bad-out'),
          ],
          { cwd: dir, encoding: 'utf8', env },
        );
        expect(bad.status, badVersion).not.toBe(0);
        expect(bad.stderr, badVersion).toContain('exact CLI release version');
      }

      const largePre = spawnSync(
        process.execPath,
        [
          join(dir, '.release-workflow/scripts/managed-runtime-release.js'),
          '--jar',
          fixtureJar,
          '--version',
          '1.2.3-9007199254740992',
          '--out-dir',
          join(dir, 'large-pre-out'),
        ],
        { cwd: dir, encoding: 'utf8', env },
      );
      expect(largePre.status, largePre.stderr).toBe(0);

      // Build-side JarLauncher manifest enforcement must reject non-launcher JARs behaviorally.
      writeFileSync(
        fixtureJar,
        createStoredZip({
          'META-INF/MANIFEST.MF':
            'Manifest-Version: 1.0\r\nMain-Class: com.example.NotLauncher\r\n',
        }),
      );
      const nonLauncherRes = spawnSync(
        'bash',
        [
          join(dir, '.release-workflow/.github/scripts/run-release-step.sh'),
          'build-managed-runtime',
        ],
        { cwd: dir, encoding: 'utf8', env },
      );
      expect(nonLauncherRes.status).toBe(1);
      expect(nonLauncherRes.stdout).toContain('JarLauncher');
    });

    it('rejects incomplete drafts, digest mismatches, swapped asset IDs, and tampered manifests before PATCH draft=false', () => {
      const dir = makeTempDir('draft-integrity-');
      const bin = join(dir, 'bin');
      const ghLog = join(dir, 'gh.log');
      const ghOutput = join(dir, 'github-output');
      const releaseSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const marker = `<!-- qwen-release-draft: workflow=release.yml target=release/v1.2.3 source=${releaseSha} -->`;

      mkdirSync(bin);
      mkdirSync(join(dir, 'dist/standalone'), { recursive: true });
      mkdirSync(join(dir, 'managed-runtime'), { recursive: true });
      mkdirSync(join(dir, '.release-workflow/.github/scripts'), {
        recursive: true,
      });
      const cliBytes = Buffer.from('console.log("cli");\n');
      const tarBytes = Buffer.from('standalone-archive-bytes');
      const sumsBytes = Buffer.from('deadbeef  qwen-code-linux-x64.tar.gz\n');
      const jarName = 'qwen-managed-agent-server-1.2.3.jar';
      const jarBytes = makeJarBytes();
      const shaText = `${sha256(jarBytes)}  ${jarName}\n`;
      writeFileSync(join(dir, 'dist/cli.js'), cliBytes);
      writeFileSync(
        join(dir, 'dist/standalone/qwen-code-linux-x64.tar.gz'),
        tarBytes,
      );
      writeFileSync(join(dir, 'dist/standalone/SHA256SUMS'), sumsBytes);
      writeFileSync(join(dir, 'managed-runtime', jarName), jarBytes);
      writeFileSync(join(dir, 'managed-runtime', `${jarName}.sha256`), shaText);
      writeFileSync(
        join(dir, '.release-workflow/.github/scripts/cap-release-notes.mjs'),
        'process.exit(0);\n',
      );
      writeFileSync(ghOutput, '');

      const fullAssets = [
        {
          id: 101,
          name: 'cli.js',
          state: 'uploaded',
          size: cliBytes.length,
          digest: `sha256:${sha256(cliBytes)}`,
        },
        {
          id: 102,
          name: 'qwen-code-linux-x64.tar.gz',
          state: 'uploaded',
          size: tarBytes.length,
          digest: `sha256:${sha256(tarBytes)}`,
        },
        {
          id: 103,
          name: 'SHA256SUMS',
          state: 'uploaded',
          size: sumsBytes.length,
          digest: `sha256:${sha256(sumsBytes)}`,
        },
        {
          id: 104,
          name: jarName,
          state: 'uploaded',
          size: jarBytes.length,
          digest: `sha256:${sha256(jarBytes)}`,
        },
        {
          id: 105,
          name: `${jarName}.sha256`,
          state: 'uploaded',
          size: Buffer.byteLength(shaText),
          digest: `sha256:${sha256(Buffer.from(shaText))}`,
        },
      ];
      const draftPath = join(dir, 'draft.json');
      writeFileSync(
        draftPath,
        JSON.stringify({
          id: 700,
          draft: true,
          tag_name: 'v1.2.3',
          target_commitish: 'release/v1.2.3',
          body: `Release notes\n\n${marker}\n`,
          assets: fullAssets,
        }),
      );

      writeExecutable(
        join(bin, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ghLog}"
if [[ "$1" == "release" && "$2" == "view" ]]; then exit 1; fi
if [[ "$1" == "release" && "$2" == "create" ]]; then touch "${join(dir, 'created')}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"generate-notes"* ]]; then echo "Release notes"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"--method PATCH"* ]]; then echo "https://github.example/releases/v1.2.3"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases/700"* ]]; then cat "${draftPath}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases?per_page=100"* ]]; then
  if [[ -f "${join(dir, 'created')}" ]]; then printf '[%s]\\n' "$(cat "${draftPath}")"; else echo '[]'; fi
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
        MANAGED_RUNTIME_DIR: join(dir, 'managed-runtime'),
      };

      const staged = spawnSync(
        'bash',
        [releaseStepScriptPath, 'stage-github-release-draft'],
        { cwd: dir, encoding: 'utf8', env: baseEnv },
      );
      expect(staged.status, staged.stderr + staged.stdout).toBe(0);
      // GitHub digest fields were honored without unnecessary octet-stream downloads.
      expect(readFileSync(ghLog, 'utf8')).not.toContain('releases/assets/');
      const manifestSha = readFileSync(ghOutput, 'utf8').match(
        /^draft_manifest_sha256=([a-f0-9]{64})$/m,
      )?.[1];
      expect(manifestSha).toMatch(/^[a-f0-9]{64}$/);

      const writeDraft = (assets) =>
        writeFileSync(
          draftPath,
          JSON.stringify({
            id: 700,
            draft: true,
            tag_name: 'v1.2.3',
            target_commitish: 'release/v1.2.3',
            body: `Release notes\n\n${marker}\n`,
            assets,
          }),
        );
      const tryPublish = (expectedManifestSha = manifestSha) =>
        spawnSync('bash', [releaseStepScriptPath, 'create-github-release'], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            DRAFT_RELEASE_ID: '700',
            DRAFT_MANIFEST_SHA256: expectedManifestSha,
          },
        });

      // 1. Draft containing only the two Managed runtime files (missing cli.js/standalone/SHA256SUMS) must fail.
      writeDraft(fullAssets.slice(3));
      writeFileSync(ghLog, '');
      const partialRes = tryPublish();
      expect(partialRes.status).toBe(1);
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method PATCH');

      // 2. Same size, wrong digest on cli.js must fail before PATCH.
      writeDraft([
        { ...fullAssets[0], digest: `sha256:${'f'.repeat(64)}` },
        ...fullAssets.slice(1),
      ]);
      const badDigest = tryPublish();
      expect(badDigest.status).toBe(1);
      expect(badDigest.stdout).toContain('digest mismatch');
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method PATCH');

      // 3. Same digest & size, but swapped asset ID between staging and publish must fail before PATCH.
      writeDraft([{ ...fullAssets[0], id: 999 }, ...fullAssets.slice(1)]);
      const swappedId = tryPublish();
      expect(swappedId.status).toBe(1);
      expect(swappedId.stdout).toContain(
        'changed between staging and final publish',
      );
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method PATCH');

      // 4. Tampered draft-release-manifest.json on disk must fail before PATCH.
      writeDraft(fullAssets);
      writeFileSync(join(dir, 'draft-release-manifest.json'), '[]\n');
      const tamperedManifest = tryPublish();
      expect(tamperedManifest.status).toBe(1);
      expect(tamperedManifest.stdout).toContain('manifest SHA-256 mismatch');
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method PATCH');

      // 4b. Unexpected extra asset attached to the draft must fail closed before PATCH.
      writeDraft([
        ...fullAssets,
        {
          id: 199,
          name: 'rogue.bin',
          state: 'uploaded',
          size: 4,
          digest: `sha256:${'e'.repeat(64)}`,
        },
      ]);
      writeFileSync(
        join(dir, 'draft-release-manifest.json'),
        JSON.stringify(
          [...fullAssets]
            .map(({ name, id, size, digest }) => ({ name, id, size, digest }))
            .sort((a, b) => a.name.localeCompare(b.name)),
          null,
          2,
        ) + '\n',
      );
      const extraAsset = tryPublish(
        sha256(readFileSync(join(dir, 'draft-release-manifest.json'))),
      );
      expect(extraAsset.status).toBe(1);
      expect(extraAsset.stdout).toContain(
        'do not match the expected asset set',
      );
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method PATCH');

      // 5. Missing digest field falls back to octet-stream download and catches byte corruption during staging.
      const corruptBytes = Buffer.alloc(jarBytes.length, 65);
      writeFileSync(join(dir, 'corrupt.jar'), corruptBytes);
      const noDigestAssets = fullAssets.map((a) =>
        a.id === 104
          ? { id: 104, name: a.name, state: a.state, size: a.size }
          : a,
      );
      writeFileSync(
        draftPath,
        JSON.stringify({
          id: 700,
          draft: true,
          tag_name: 'v1.2.3',
          target_commitish: 'release/v1.2.3',
          body: `Release notes\n\n${marker}\n`,
          assets: noDigestAssets,
        }),
      );
      writeExecutable(
        join(bin, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "release" && "$2" == "view" ]]; then exit 1; fi
if [[ "$1" == "release" && "$2" == "create" ]]; then touch "${join(dir, 'created-2')}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"generate-notes"* ]]; then echo "Release notes"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases/assets/104"* ]]; then cat "${join(dir, 'corrupt.jar')}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases?per_page=100"* ]]; then
  if [[ -f "${join(dir, 'created-2')}" ]]; then printf '[%s]\\n' "$(cat "${draftPath}")"; else echo '[]'; fi
  exit 0
fi
exit 1
`,
      );
      const corruptStage = spawnSync(
        'bash',
        [releaseStepScriptPath, 'stage-github-release-draft'],
        { cwd: dir, encoding: 'utf8', env: baseEnv },
      );
      expect(corruptStage.status).toBe(1);
      expect(corruptStage.stdout).toContain('digest mismatch');
    });

    it('preserves foreign or human-authored drafts sharing the same tag without issuing DELETE', () => {
      const dir = makeTempDir('foreign-draft-');
      const bin = join(dir, 'bin');
      const ghLog = join(dir, 'gh.log');
      const ghOutput = join(dir, 'github-output');
      mkdirSync(bin);
      writeFileSync(ghOutput, '');
      writeFileSync(
        join(dir, 'existing.json'),
        JSON.stringify([
          {
            id: 888,
            draft: true,
            tag_name: 'v1.2.3',
            target_commitish: 'hotfix/v1.2.3',
            html_url: 'https://github.example/releases/888',
            body: 'Maintainer hand-written release notes with custom attachments.',
            assets: [{ id: 1, name: 'custom-note.pdf', size: 42 }],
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
            RELEASE_SHA: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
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
      expect(res.stdout).toContain('preserving them instead of deleting');
      expect(res.stdout).toContain('id=888');
      expect(readFileSync(ghLog, 'utf8')).not.toContain('--method DELETE');
    });

    it('pins chore(release) committer timestamp to release_sha so single-channel backfills succeed in both directions', () => {
      const dir = makeTempDir('repro-backfill-');
      const bin = join(dir, 'bin');
      const ossStore = join(dir, 'oss-store');
      mkdirSync(bin);
      mkdirSync(ossStore);

      // 1. Prove push-release-branch's version commit preserves HEAD's exact %cI committer timestamp.
      expect(spawnSync('git', ['init', '-q'], { cwd: dir }).status).toBe(0);
      spawnSync('git', ['config', 'user.name', 'test'], { cwd: dir });
      spawnSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: dir,
      });
      writeFileSync(join(dir, 'package.json'), '{"version":"1.2.2"}\n');
      writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
      mkdirSync(join(dir, 'packages/cli'), { recursive: true });
      mkdirSync(join(dir, 'packages/channels/demo'), { recursive: true });
      mkdirSync(join(dir, 'integrations/demo'), { recursive: true });
      writeFileSync(
        join(dir, 'packages/cli/package.json'),
        '{"version":"1.2.2"}\n',
      );
      writeFileSync(
        join(dir, 'packages/channels/demo/package.json'),
        '{"version":"1.2.2"}\n',
      );
      writeFileSync(
        join(dir, 'integrations/demo/package.json'),
        '{"version":"1.2.2"}\n',
      );
      writeFileSync(
        join(dir, 'integrations/demo/qwen-extension.json'),
        '{"version":"1.2.2"}\n',
      );
      spawnSync('git', ['add', '.'], { cwd: dir });
      const baseTs = '2026-12-20T15:30:00+00:00';
      expect(
        spawnSync('git', ['commit', '-q', '--no-verify', '-m', 'base'], {
          cwd: dir,
          env: { ...process.env, GIT_COMMITTER_DATE: baseTs },
        }).status,
      ).toBe(0);
      const releaseShaTs = spawnSync(
        'git',
        ['show', '-s', '--format=%cI', 'HEAD'],
        { cwd: dir, encoding: 'utf8' },
      ).stdout.trim();

      writeFileSync(join(dir, 'package.json'), '{"version":"1.2.3"}\n');
      const commitRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'push-release-branch'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            RELEASE_TAG: 'v1.2.3',
            BRANCH_NAME: 'release/v1.2.3',
            IS_DRY_RUN: 'true',
          },
        },
      );
      expect(commitRes.status, commitRes.stderr + commitRes.stdout).toBe(0);
      const tagCommitTs = spawnSync(
        'git',
        ['show', '-s', '--format=%cI', 'HEAD'],
        { cwd: dir, encoding: 'utf8' },
      ).stdout.trim();
      expect(tagCommitTs).toBe(releaseShaTs);

      // 2. With identical BUILD_TIMESTAMP -> identical JAR bytes, test BOTH single-channel recovery directions.
      const jarName = 'qwen-managed-agent-server-1.2.3.jar';
      const jarBytes = makeJarBytes(`:${tagCommitTs}`);
      const shaText = `${sha256(jarBytes)}  ${jarName}\n`;
      const jarPath = join(dir, jarName);
      const shaPath = join(dir, `${jarName}.sha256`);
      const ossConfig = join(dir, '.ossutilconfig');
      writeFileSync(jarPath, jarBytes);
      writeFileSync(shaPath, shaText);
      writeFileSync(ossConfig, '');

      writeExecutable(
        join(bin, 'ossutil'),
        `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"; shift
if [[ "$cmd" == "cat" ]]; then
  key="\${1#oss://qwen-code-assets/}"
  if [[ -f "${ossStore}/$key" ]]; then
    cat "${ossStore}/$key"
    printf '\\n\\n0.001000(s) elapsed\\n'
  else
    printf 'Error: oss: service returned error: StatusCode=404, ErrorCode=NoSuchKey, ErrorMessage="The specified key does not exist.", RequestId=req-1\\n'
    exit 1
  fi
fi
`,
      );
      const checkScript = join(repoRoot, 'scripts/managed-runtime-release.js');

      // Direction A: OSS intact, GitHub Releases missing -> OSS returns 'present' (no overwrite refusal), GitHub returns 'missing'.
      mkdirSync(join(ossStore, 'releases/qwen-code/v1.2.3'), {
        recursive: true,
      });
      writeFileSync(
        join(ossStore, `releases/qwen-code/v1.2.3/${jarName}`),
        jarBytes,
      );
      const ghMissingPreload = writeFetchMockPreload(makeTempDir('dir-a-'), {});
      const ossIntact = spawnSync(
        process.execPath,
        [
          checkScript,
          '--check-oss',
          `oss://qwen-code-assets/releases/qwen-code/v1.2.3/${jarName}`,
          '--config',
          ossConfig,
          '--file',
          jarPath,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
          },
        },
      );
      expect(ossIntact.status, ossIntact.stderr).toBe(0);
      expect(ossIntact.stdout.trim()).toBe('present');

      const ghMissing = spawnSync(
        process.execPath,
        [
          checkScript,
          '--check-url',
          `https://github.com/QwenLM/qwen-code/releases/download/v1.2.3/${jarName}`,
          '--file',
          jarPath,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, NODE_OPTIONS: ghMissingPreload },
        },
      );
      expect(ghMissing.status, ghMissing.stderr).toBe(0);
      expect(ghMissing.stdout.trim()).toBe('missing');

      // Direction B: GitHub Releases intact, OSS missing -> GitHub returns 'present', OSS returns 'missing'.
      rmSync(join(ossStore, `releases/qwen-code/v1.2.3/${jarName}`));
      const ghIntactPreload = writeFetchMockPreload(makeTempDir('dir-b-'), {
        [`https://github.com/QwenLM/qwen-code/releases/download/v1.2.3/${jarName}`]:
          jarBytes,
      });
      const ghIntact = spawnSync(
        process.execPath,
        [
          checkScript,
          '--check-url',
          `https://github.com/QwenLM/qwen-code/releases/download/v1.2.3/${jarName}`,
          '--file',
          jarPath,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, NODE_OPTIONS: ghIntactPreload },
        },
      );
      expect(ghIntact.status, ghIntact.stderr).toBe(0);
      expect(ghIntact.stdout.trim()).toBe('present');

      const ossMissing = spawnSync(
        process.execPath,
        [
          checkScript,
          '--check-oss',
          `oss://qwen-code-assets/releases/qwen-code/v1.2.3/${jarName}`,
          '--config',
          ossConfig,
          '--file',
          jarPath,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
          },
        },
      );
      expect(ossMissing.status, ossMissing.stderr).toBe(0);
      expect(ossMissing.stdout.trim()).toBe('missing');
    });

    it('builds legacy single-module managed-agent-server refs without -pl !verification and resolves root -exec.jar', () => {
      const jarBytes = makeJarBytes(':v0.26.4');
      const expectedSha = sha256(jarBytes);
      const { dir, bin, ghOutput, fixtureJar } = setupCleanBuildWorkspace(
        'legacy-single-module-',
        jarBytes,
      );
      const mvnLog = join(dir, 'mvn.log');

      writeExecutable(
        join(bin, 'mvn'),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${mvnLog}"
if [[ "$*" == *"--version"* ]]; then echo "Apache Maven 3.9.11"; exit 0; fi
if [[ "$*" == *"!verification"* ]]; then
  echo "Could not find the selected project in the reactor: verification" >&2
  exit 1
fi
if [[ "$*" == *"clean install"* && "$PWD" == *"managed-agent-server" ]]; then
  mkdir -p target
  cp "${fixtureJar}" "target/qwen-managed-agent-server-0.26.5-exec.jar"
fi
`,
      );

      const res = spawnSync(
        'bash',
        [
          join(dir, '.release-workflow/.github/scripts/run-release-step.sh'),
          'build-managed-runtime',
        ],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            GITHUB_OUTPUT: ghOutput,
            RELEASE_VERSION: '0.26.5',
          },
        },
      );
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(readFileSync(mvnLog, 'utf8')).not.toContain('!verification');
      expect(readFileSync(ghOutput, 'utf8')).toContain(
        `asset_sha256=${expectedSha}`,
      );
    });

    it('emits has_runtime=false without invoking mvn when packages/managed-agent-server/pom.xml is absent', () => {
      const { dir, bin, ghOutput } = setupCleanBuildWorkspace(
        'legacy-no-runtime-',
        makeJarBytes(),
      );
      rmSync(join(dir, 'packages/managed-agent-server/pom.xml'));
      const mvnLog = join(dir, 'mvn-absent.log');
      writeExecutable(
        join(bin, 'mvn'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${mvnLog}"
exit 99
`,
      );

      const res = spawnSync(
        'bash',
        [
          join(dir, '.release-workflow/.github/scripts/run-release-step.sh'),
          'build-managed-runtime',
        ],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            GITHUB_OUTPUT: ghOutput,
            RELEASE_VERSION: '0.24.0',
          },
        },
      );
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(readFileSync(ghOutput, 'utf8').trim()).toBe('has_runtime=false');
      expect(existsSync(mvnLog)).toBe(false);
      expect(existsSync(join(dir, 'dist/managed-runtime'))).toBe(false);
    });
  },
);
