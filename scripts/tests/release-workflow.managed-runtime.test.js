/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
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
import { parse } from 'yaml';

const releaseWorkflowRaw = readFileSync(
  '.github/workflows/release.yml',
  'utf8',
);
const releaseYaml = parse(releaseWorkflowRaw);
const releaseStepScript = readFileSync(
  '.github/scripts/run-release-step.sh',
  'utf8',
);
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
  if (b64 === undefined) {
    return new Response('not found', { status: 404 });
  }
  return new Response(Buffer.from(b64, 'base64'), {
    status: 200,
    headers: { 'content-type': 'application/octet-stream' },
  });
};
`,
  );
  return `--import=${pathToFileURL(preloadPath).href}`;
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

describe('release.yml Managed runtime P1 workflow structure & security boundaries', () => {
  it('isolates build_managed_runtime with contents:read only and zero publish credentials', () => {
    const job = releaseYaml.jobs.build_managed_runtime;
    expect(job).toBeDefined();
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job['timeout-minutes']).toBe(45);
    expect(job.needs).toBe('prepare');
    expect(job.permissions).toEqual({ contents: 'read' });
    expect(job.environment).toBeUndefined();

    const serialized = JSON.stringify(job);
    expect(serialized).not.toContain('secrets.');
    expect(serialized).not.toContain('id-token');
    expect(serialized).not.toContain('ALIYUN_');
    expect(serialized).not.toContain('OPENAI_');
    expect(serialized).not.toContain('CI_BOT_PAT');

    const checkout = job.steps.find((s) => s.name === 'Checkout');
    expect(checkout.with.ref).toBe('${{ needs.prepare.outputs.release_sha }}');
    expect(checkout.with.token).toBe('${{ github.token }}');
    expect(checkout.with['fetch-depth']).toBe(1);
    expect(checkout.with['persist-credentials']).toBe(false);

    const upload = job.steps.find(
      (s) => s.name === 'Upload Managed runtime artifact',
    );
    expect(upload.with).toMatchObject({
      name: 'managed-runtime',
      path: 'dist/managed-runtime/',
      'if-no-files-found': 'error',
      overwrite: true,
      'retention-days': 3,
    });
    expect(job.outputs).toEqual({
      has_runtime: '${{ steps.build.outputs.has_runtime }}',
      artifact_id: '${{ steps.upload.outputs.artifact-id }}',
      asset_sha256: '${{ steps.build.outputs.asset_sha256 }}',
      asset_size: '${{ steps.build.outputs.asset_size }}',
      input_key: '${{ steps.build.outputs.managed_runtime_input_key }}',
    });
  });

  it('pins build_managed_runtime actions/setup-java to the verified v5.2.0 commit SHA matching release-managed-runtime.yml', () => {
    const releaseSetupJava = releaseYaml.jobs.build_managed_runtime.steps.find(
      (s) => String(s.uses ?? '').startsWith('actions/setup-java@'),
    );
    const managedRuntimeWorkflow = parse(
      readFileSync('.github/workflows/release-managed-runtime.yml', 'utf8'),
    );
    const referenceSetupJava = managedRuntimeWorkflow.jobs.release.steps.find(
      (s) => String(s.uses ?? '').startsWith('actions/setup-java@'),
    );
    expect(releaseSetupJava?.uses).toBe(
      'actions/setup-java@be666c2fcd27ec809703dec50e508c2fdc7f6654',
    );
    expect(releaseSetupJava?.uses).toBe(referenceSetupJava?.uses);
  });

  it('wires Managed Agent gate pre-check in prepare with run-scoped token only', () => {
    const prepare = releaseYaml.jobs.prepare;
    expect(prepare.permissions).toEqual({
      contents: 'read',
      actions: 'read',
    });
    const gateStep = prepare.steps.find(
      (s) => s.name === 'Check Managed Agent gate status',
    );
    expect(gateStep).toBeDefined();
    expect(gateStep.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(gateStep.if).toContain("steps.vars.outputs.is_dry_run == 'false'");
    expect(gateStep.env.GITHUB_TOKEN).toBe('${{ github.token }}');
    expect(gateStep.env.RELEASE_SHA).toBe(
      '${{ steps.source.outputs.release_sha }}',
    );
    expect(gateStep.run).toBe(
      '.release-workflow/.github/scripts/run-release-step.sh check-managed-agent-gate',
    );
    const gateBody =
      releaseStepScript
        .split('  check-managed-agent-gate)')[1]
        ?.split('\n    ;;')[0] ?? '';
    const waitMatch = gateBody.match(
      /for \(\(poll = 0; poll < (\d+); poll\+\+\)\); do\s+sleep (\d+)/,
    );
    expect(waitMatch).not.toBeNull();
    const maxWaitMinutes = (Number(waitMatch[1]) * Number(waitMatch[2])) / 60;
    expect(prepare['timeout-minutes']).toBeGreaterThanOrEqual(
      maxWaitMinutes + 15,
    );
  });

  it('keeps fast packaging verification in build-managed-runtime and never disables Javadoc or runs the 87m serial suite', () => {
    const body =
      releaseStepScript
        .split('  build-managed-runtime)')[1]
        ?.split('\n    ;;')[0] ?? '';
    expect(body).toContain("-pl '!verification'");
    expect(body).toContain('-Pcentral-release');
    expect(body).toContain('-Dtest=ManagedSurfaceCaptureTest');
    expect(body).toContain('initialize surefire:test@artifact-packaging');
    expect(body).toContain(
      'Main-Class: org.springframework.boot.loader.launch.JarLauncher',
    );
    expect(body).not.toContain('maven.javadoc.skip');
    expect(body).not.toContain('-Ddoclint');
    expect(body).not.toContain('-DforkCount=1');
    expect(body).not.toContain('-DreuseForks=false');
  });

  it('enforces Draft-then-Publish, manifest pinning, and dual-channel verification order in publish', () => {
    const steps = releaseYaml.jobs.publish.steps;
    const idx = (name) => steps.findIndex((s) => s.name === name);

    const pushBranch = idx('Conditionally push release branch');
    const downloadRuntime = idx('Download Managed runtime artifact');
    const verifyRuntime = idx('Verify Managed runtime artifact');
    const verifyReusedPreBuild = idx(
      'Verify reused Managed runtime channels (pre-build)',
    );
    const pinManifest = idx('Pin Managed runtime manifest');
    const buildPackage = idx('Build Bundle and Prepare Package');
    const verifyPinnedManifest = idx('Verify pinned Managed runtime manifest');
    const buildArchives = idx('Build Standalone Archives');
    const verifyArchives = idx('Verify Standalone Archives');
    const rendererPublish = idx('Publish export renderer to Aliyun OSS');
    const ossAuth = idx('Authenticate to Aliyun via OIDC for Managed runtime');
    const ossUpload = idx('Publish Managed runtime to Aliyun OSS');
    const stageDraft = idx('Stage Draft GitHub Release');
    const npmPublish = idx('Publish npm packages');
    const ghPublish = idx('Create GitHub Release and Tag');
    const verifyChannels = idx(
      'Verify Managed runtime public download channels',
    );
    const dispatchUpdate = idx('Trigger ECS runner qwen update');

    expect(pushBranch).toBeGreaterThan(-1);
    expect(downloadRuntime).toBeGreaterThan(pushBranch);
    expect(verifyRuntime).toBe(downloadRuntime + 1);
    expect(verifyReusedPreBuild).toBe(verifyRuntime + 1);
    expect(pinManifest).toBe(verifyReusedPreBuild + 1);
    expect(buildPackage).toBe(pinManifest + 1);
    expect(verifyPinnedManifest).toBeGreaterThan(buildPackage);
    expect(buildArchives).toBe(verifyPinnedManifest + 1);
    expect(verifyArchives).toBeGreaterThan(buildArchives);
    expect(rendererPublish).toBeGreaterThan(verifyArchives);
    expect(ossAuth).toBeGreaterThan(rendererPublish);
    expect(ossUpload).toBe(ossAuth + 1);
    expect(stageDraft).toBeGreaterThan(ossUpload);
    expect(npmPublish).toBe(stageDraft + 1);
    expect(ghPublish).toBeGreaterThan(npmPublish);
    expect(verifyChannels).toBe(ghPublish + 1);
    expect(dispatchUpdate).toBe(verifyChannels + 1);

    // build_managed_runtime skips only when prepare verified a reusable runtime.
    expect(releaseYaml.jobs.build_managed_runtime.if).toBe(
      "${{ needs.prepare.outputs.managed_runtime_reuse_version == '' }}",
    );
    expect(
      releaseYaml.on.workflow_dispatch.inputs.force_rebuild_managed_runtime,
    ).toMatchObject({ type: 'boolean', required: false, default: false });
    const reuseStep = releaseYaml.jobs.prepare.steps.find(
      (s) => s.name === 'Resolve reusable Managed runtime',
    );
    expect(reuseStep).toBeDefined();
    expect(reuseStep['continue-on-error']).toBe(true);
    expect(reuseStep.env.GITHUB_TOKEN).toBe('${{ github.token }}');
    expect(reuseStep.env.RELEASE_SHA).toBe(
      '${{ steps.source.outputs.release_sha }}',
    );
    expect(reuseStep.env.FORCE_REBUILD_MANAGED_RUNTIME).toBe(
      "${{ github.event.inputs.force_rebuild_managed_runtime == 'true' }}",
    );
    expect(reuseStep.run).toBe(
      '.release-workflow/.github/scripts/run-release-step.sh resolve-managed-runtime-reuse',
    );
    expect(releaseYaml.jobs.prepare.outputs).toMatchObject({
      managed_runtime_reuse_version:
        '${{ steps.managed_runtime_reuse.outputs.managed_runtime_reuse_version }}',
      managed_runtime_reuse_sha256:
        '${{ steps.managed_runtime_reuse.outputs.managed_runtime_reuse_sha256 }}',
      managed_runtime_reuse_size:
        '${{ steps.managed_runtime_reuse.outputs.managed_runtime_reuse_size }}',
      managed_runtime_reuse_input_key:
        '${{ steps.managed_runtime_reuse.outputs.managed_runtime_reuse_input_key }}',
    });
    expect(releaseYaml.jobs.publish.if).toContain(
      "needs.prepare.outputs.managed_runtime_reuse_input_key != ''",
    );

    // Download uses immutable artifact-id from build_managed_runtime.
    expect(steps[downloadRuntime].with['artifact-ids']).toBe(
      '${{ needs.build_managed_runtime.outputs.artifact_id }}',
    );
    // Both pre-build and post-publish reused channel checks stream full JAR bytes.
    expect(steps[verifyReusedPreBuild].env.STREAM_JAR).toBe('true');
    expect(steps[verifyChannels].env.STREAM_JAR).toBe('true');
    // Pin step passes write-scoped token and size/reuse inputs so both fresh
    // and reuse paths authoritatively check draft pin compatibility and size limits.
    expect(steps[pinManifest].env.GITHUB_TOKEN).toBe('${{ github.token }}');
    expect(steps[pinManifest].env.REUSE_RUNTIME_VERSION).toBe(
      '${{ needs.prepare.outputs.managed_runtime_reuse_version }}',
    );
    expect(steps[pinManifest].env.RUNTIME_SIZE).toContain(
      'needs.build_managed_runtime.outputs.asset_size',
    );
    // Draft staging and final publish verify the runtime pin marker on both fresh and reuse runs.
    for (const stepIdx of [stageDraft, ghPublish]) {
      expect(steps[stepIdx].env.REUSE_RUNTIME_VERSION).toBe(
        '${{ needs.prepare.outputs.managed_runtime_reuse_version }}',
      );
      expect(steps[stepIdx].env.MANAGED_RUNTIME_INPUT_KEY).toBe(
        "${{ needs.prepare.outputs.managed_runtime_reuse_input_key != '' && needs.prepare.outputs.managed_runtime_reuse_input_key || needs.build_managed_runtime.outputs.input_key }}",
      );
      expect(steps[stepIdx].env.MANAGED_RUNTIME_SHA256).toBe(
        "${{ needs.prepare.outputs.managed_runtime_reuse_sha256 != '' && needs.prepare.outputs.managed_runtime_reuse_sha256 || needs.build_managed_runtime.outputs.asset_sha256 }}",
      );
    }
    // OIDC step uses exact sts.aliyuncs.com audience and is scoped to official non-dry-run fresh builds.
    expect(steps[ossAuth].with.audience).toBe('sts.aliyuncs.com');
    expect(steps[ossAuth].if).toContain(
      "github.repository == 'QwenLM/qwen-code'",
    );
    expect(steps[ossAuth].if).toContain(
      "needs.prepare.outputs.is_dry_run == 'false'",
    );
    expect(steps[ossAuth].if).toContain(
      "needs.build_managed_runtime.outputs.has_runtime == 'true'",
    );
    // Both draft staging and final publish use CI_BOT_PAT so POST /releases
    // does not hit GitHub integration-token 403s (#18496, #22263); drafts do
    // not emit release: published.
    expect(steps[stageDraft].env.GITHUB_TOKEN).toBe(
      '${{ secrets.CI_BOT_PAT }}',
    );
    expect(steps[ghPublish].env.GITHUB_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
    expect(steps[ghPublish].env.DRAFT_RELEASE_ID).toBe(
      '${{ steps.stage_github_release_draft.outputs.draft_release_id }}',
    );
  });

  it('wires build_managed_runtime into notify_failure and reconcile_failure', () => {
    const notify = releaseYaml.jobs.notify_failure;
    const reconcile = releaseYaml.jobs.reconcile_failure;

    expect(notify.needs).toContain('build_managed_runtime');
    expect(notify.if).toContain(
      "needs.build_managed_runtime.result == 'failure'",
    );
    const notifyStep = notify.steps.find(
      (s) => s.name === 'Create Issue on Failure',
    );
    expect(notifyStep.env.BUILD_MANAGED_RUNTIME_RESULT).toBe(
      '${{ needs.build_managed_runtime.result }}',
    );
    expect(releaseStepScript).toContain(
      '"build_managed_runtime:${BUILD_MANAGED_RUNTIME_RESULT}"',
    );

    expect(reconcile.needs).toContain('build_managed_runtime');
    expect(reconcile.if).toContain(
      "needs.build_managed_runtime.result != 'failure'",
    );
  });
});

describe.skipIf(process.platform === 'win32')(
  'Managed runtime artifact verification, OSS publish, Draft-then-Publish, and dual-channel verify',
  () => {
    function createRuntimeFixture(
      dir,
      version = '1.2.3',
      manifestMainClass = 'org.springframework.boot.loader.launch.JarLauncher',
    ) {
      const runtimeDir = join(dir, 'managed-runtime');
      mkdirSync(runtimeDir, { recursive: true });
      const jarName = `qwen-managed-agent-server-${version}.jar`;
      const jarBytes = createStoredZip({
        'META-INF/MANIFEST.MF': `Manifest-Version: 1.0\r\nMain-Class: ${manifestMainClass}\r\n`,
        'BOOT-INF/classes/application.yml': 'server:\n  port: 8080\n',
      });
      const jarSha = sha256(jarBytes);
      const shaText = `${jarSha}  ${jarName}\n`;
      writeFileSync(join(runtimeDir, jarName), jarBytes);
      writeFileSync(join(runtimeDir, `${jarName}.sha256`), shaText);
      return { runtimeDir, jarName, jarBytes, jarSha, shaText };
    }

    it('verifies valid Managed runtime artifact and rejects tampered SHA-256, checksum file, or non-JarLauncher manifests', () => {
      const dir = makeTempDir('verify-artifact-');
      const { runtimeDir, jarName, jarSha, shaText } =
        createRuntimeFixture(dir);

      const ok = spawnSync(
        'bash',
        [releaseStepScriptPath, 'verify-managed-runtime-artifact'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            RELEASE_VERSION: '1.2.3',
            EXPECTED_SHA256: jarSha,
            MANAGED_RUNTIME_DIR: runtimeDir,
          },
        },
      );
      expect(ok.status, ok.stderr + ok.stdout).toBe(0);

      const badFormat = spawnSync(
        'bash',
        [releaseStepScriptPath, 'verify-managed-runtime-artifact'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            RELEASE_VERSION: '1.2.3',
            EXPECTED_SHA256: 'not-a-sha256',
            MANAGED_RUNTIME_DIR: runtimeDir,
          },
        },
      );
      expect(badFormat.status).toBe(1);
      expect(badFormat.stdout).toContain('Invalid EXPECTED_SHA256');

      const wrongSha = spawnSync(
        'bash',
        [releaseStepScriptPath, 'verify-managed-runtime-artifact'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            RELEASE_VERSION: '1.2.3',
            EXPECTED_SHA256: '0'.repeat(64),
            MANAGED_RUNTIME_DIR: runtimeDir,
          },
        },
      );
      expect(wrongSha.status).toBe(1);
      expect(wrongSha.stdout).toContain('SHA-256 mismatch');

      // Tampering with the .sha256 file while keeping the JAR intact must fail closed.
      writeFileSync(
        join(runtimeDir, `${jarName}.sha256`),
        `${'f'.repeat(64)}  ${jarName}\n`,
      );
      const badShaFile = spawnSync(
        'bash',
        [releaseStepScriptPath, 'verify-managed-runtime-artifact'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            RELEASE_VERSION: '1.2.3',
            EXPECTED_SHA256: jarSha,
            MANAGED_RUNTIME_DIR: runtimeDir,
          },
        },
      );
      expect(badShaFile.status).toBe(1);
      expect(badShaFile.stdout).toContain('checksum file mismatch');
      writeFileSync(join(runtimeDir, `${jarName}.sha256`), shaText);

      const badManifestDir = makeTempDir('verify-artifact-bad-manifest-');
      const bad = createRuntimeFixture(
        badManifestDir,
        '1.2.3',
        'com.example.WrongMain',
      );
      const badRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'verify-managed-runtime-artifact'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            RELEASE_VERSION: '1.2.3',
            EXPECTED_SHA256: bad.jarSha,
            MANAGED_RUNTIME_DIR: bad.runtimeDir,
          },
        },
      );
      expect(badRes.status).toBe(1);
      expect(badRes.stdout).toContain('JarLauncher');
    });

    it('scrubs Aliyun STS credentials from GITHUB_ENV and child process env, uploads missing assets to OSS, and verifies public HTTPS', async () => {
      const dir = makeTempDir('publish-oss-');
      const bin = join(dir, 'bin');
      const githubEnv = join(dir, 'github-env');
      const ossutilArchive = join(dir, 'ossutil.zip');
      const ossStore = join(dir, 'oss-store');
      const ossLog = join(dir, 'ossutil.log');
      const childEnvLeakLog = join(dir, 'child-sts.log');
      mkdirSync(bin);
      mkdirSync(ossStore);
      writeFileSync(githubEnv, '');
      writeFileSync(childEnvLeakLog, '');
      writeFileSync(ossutilArchive, 'fake-ossutil-archive');
      const archiveSha = sha256(readFileSync(ossutilArchive));

      const { runtimeDir, jarName, jarBytes, shaText } = createRuntimeFixture(
        dir,
        '1.2.3',
      );

      // Stand-in unzip produces a functional fake ossutil supporting config/cat/cp/stat
      // and records any leaked Aliyun STS env vars seen in the child environment.
      writeExecutable(
        join(bin, 'unzip'),
        `#!/usr/bin/env bash
dest="$4"
mkdir -p "$dest/ossutil-v1.7.19-linux-amd64"
cat > "$dest/ossutil-v1.7.19-linux-amd64/ossutil" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ossLog}"
for k in ALIBABA_CLOUD_ACCESS_KEY_ID ALIBABA_CLOUD_ACCESS_KEY_SECRET ALIBABA_CLOUD_SECURITY_TOKEN ALICLOUD_ACCESS_KEY ALICLOUD_SECRET_KEY ALICLOUD_SECURITY_TOKEN ALIBABACLOUD_ACCESS_KEY_ID ALIBABACLOUD_ACCESS_KEY_SECRET ALIBABACLOUD_SECURITY_TOKEN; do
  if [[ -n "\${!k:-}" ]]; then
    printf 'LEAK:%s\\n' "$k" >> "${childEnvLeakLog}"
  fi
done
cmd="$1"; shift
case "$cmd" in
  config)
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "-c" ]]; then : > "$2"; shift 2; else shift; fi
    done
    ;;
  cat)
    key="\${1#oss://qwen-code-assets/}"
    if [[ -f "${ossStore}/$key" ]]; then
      cat "${ossStore}/$key"
      printf '\\n\\n0.001000(s) elapsed\\n'
    else
      printf 'Error: oss: service returned error: StatusCode=404, ErrorCode=NoSuchKey, ErrorMessage="The specified key does not exist.", RequestId=req-1\\n'
      exit 1
    fi
    ;;
  cp)
    src="$1"; dst="$2"
    key="\${dst#oss://qwen-code-assets/}"
    mkdir -p "$(dirname "${ossStore}/$key")"
    cp "$src" "${ossStore}/$key"
    ;;
  stat)
    key="\${1#oss://qwen-code-assets/}"
    [[ -f "${ossStore}/$key" ]] || exit 1
    ;;
esac
EOF
chmod +x "$dest/ossutil-v1.7.19-linux-amd64/ossutil"
`,
      );

      const nodeOptions = writeFetchMockPreload(dir, {
        [`https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v1.2.3/${jarName}`]:
          jarBytes,
        [`https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v1.2.3/${jarName}.sha256`]:
          Buffer.from(shaText),
      });

      const baseEnv = {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        RUNNER_TEMP: dir,
        GITHUB_ENV: githubEnv,
        NODE_OPTIONS: nodeOptions,
        ALIBABA_CLOUD_ACCESS_KEY_ID: 'sts-id',
        ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'sts-secret',
        ALIBABA_CLOUD_SECURITY_TOKEN: 'sts-token',
        OSSUTIL_URL: `file://${ossutilArchive}`,
        OSSUTIL_SHA256: archiveSha,
        ALIYUN_OSS_BUCKET: 'qwen-code-assets',
        OSS_WAIT_SECONDS: '1',
        RELEASE_TAG: 'v1.2.3',
        RELEASE_VERSION: '1.2.3',
        MANAGED_RUNTIME_DIR: runtimeDir,
      };

      const res = spawnSync(
        'bash',
        [releaseStepScriptPath, 'publish-managed-runtime-oss'],
        { encoding: 'utf8', env: baseEnv },
      );
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(readFileSync(childEnvLeakLog, 'utf8')).toBe('');

      // Verify all 9 Aliyun STS aliases were scrubbed from GITHUB_ENV.
      const envOut = readFileSync(githubEnv, 'utf8');
      for (const key of [
        'ALIBABA_CLOUD_ACCESS_KEY_ID',
        'ALIBABA_CLOUD_ACCESS_KEY_SECRET',
        'ALIBABA_CLOUD_SECURITY_TOKEN',
        'ALICLOUD_ACCESS_KEY',
        'ALICLOUD_SECRET_KEY',
        'ALICLOUD_SECURITY_TOKEN',
        'ALIBABACLOUD_ACCESS_KEY_ID',
        'ALIBABACLOUD_ACCESS_KEY_SECRET',
        'ALIBABACLOUD_SECURITY_TOKEN',
      ]) {
        expect(envOut).toContain(`${key}=\n`);
      }

      // Second run is idempotent: matching bytes already exist in ossStore, so no cp runs.
      writeFileSync(ossLog, '');
      const second = spawnSync(
        'bash',
        [releaseStepScriptPath, 'publish-managed-runtime-oss'],
        { encoding: 'utf8', env: baseEnv },
      );
      expect(second.status, second.stderr + second.stdout).toBe(0);
      expect(readFileSync(ossLog, 'utf8')).not.toContain('\ncp ');

      // Tampering with stored OSS bytes causes preflight to fail closed (refusing overwrite).
      writeFileSync(ossLog, '');
      writeFileSync(
        join(ossStore, `releases/qwen-code/v1.2.3/${jarName}`),
        'corrupted-bytes',
      );
      const conflict = spawnSync(
        'bash',
        [releaseStepScriptPath, 'publish-managed-runtime-oss'],
        { encoding: 'utf8', env: baseEnv },
      );
      expect(conflict.status).toBe(1);
      expect(conflict.stdout + conflict.stderr).toContain('refusing overwrite');
      expect(readFileSync(ossLog, 'utf8')).not.toContain('\ncp ');
      expect(
        readFileSync(
          join(ossStore, `releases/qwen-code/v1.2.3/${jarName}`),
          'utf8',
        ),
      ).toBe('corrupted-bytes');
    });

    function createDraftWorkspace(prefix) {
      const dir = makeTempDir(prefix);
      const bin = join(dir, 'bin');
      const ghOutput = join(dir, 'github-output');
      mkdirSync(bin);
      mkdirSync(join(dir, 'dist/standalone'), { recursive: true });
      mkdirSync(join(dir, '.release-workflow/.github/scripts'), {
        recursive: true,
      });
      writeFileSync(join(dir, 'dist/cli.js'), 'cli');
      writeFileSync(
        join(dir, 'dist/standalone/qwen-code-linux-x64.tar.gz'),
        'tar',
      );
      writeFileSync(join(dir, 'dist/standalone/SHA256SUMS'), 'sums');
      writeFileSync(
        join(dir, '.release-workflow/.github/scripts/cap-release-notes.mjs'),
        'process.exit(0);\n',
      );
      writeFileSync(ghOutput, '');
      return { dir, bin, ghOutput };
    }

    function buildFullDraftAssets(dir, jarName, jarBytes, shaText) {
      const entries = [
        [901, 'cli.js', readFileSync(join(dir, 'dist/cli.js')), true],
        [
          902,
          'qwen-code-linux-x64.tar.gz',
          readFileSync(join(dir, 'dist/standalone/qwen-code-linux-x64.tar.gz')),
          true,
        ],
        [
          903,
          'SHA256SUMS',
          readFileSync(join(dir, 'dist/standalone/SHA256SUMS')),
          true,
        ],
        [904, jarName, jarBytes, false],
        [905, `${jarName}.sha256`, Buffer.from(shaText), false],
      ];
      return entries.map(([id, name, buf, withDigest]) => ({
        id,
        name,
        state: 'uploaded',
        size: buf.length,
        ...(withDigest ? { digest: `sha256:${sha256(buf)}` } : {}),
      }));
    }

    it('runs Draft-then-Publish lifecycle (owned stale draft cleanup, full draft manifest verify, atomic PATCH draft=false)', () => {
      const { dir, bin, ghOutput } = createDraftWorkspace('draft-publish-');
      const ghLog = join(dir, 'gh.log');
      const stateFile = join(dir, 'draft-created.flag');
      const releaseSha = '1111111111111111111111111111111111111111';
      const marker = `<!-- qwen-release-draft: workflow=release.yml target=release/v1.2.3 source=${releaseSha} -->`;
      const { runtimeDir, jarName, jarBytes, shaText } = createRuntimeFixture(
        dir,
        '1.2.3',
      );
      const draftJson = JSON.stringify({
        id: 502,
        draft: true,
        tag_name: 'v1.2.3',
        target_commitish: 'release/v1.2.3',
        body: `Generated notes\n\n${marker}\n`,
        assets: buildFullDraftAssets(dir, jarName, jarBytes, shaText),
      });
      writeFileSync(join(dir, 'draft.json'), draftJson);
      writeFileSync(
        join(dir, 'existing.json'),
        JSON.stringify([
          {
            id: 501,
            draft: true,
            tag_name: 'v1.2.3',
            target_commitish: 'release/v1.2.3',
            body: `Previous attempt\n\n${marker}\n`,
            assets: [],
          },
          {
            id: 400,
            draft: false,
            tag_name: 'v1.2.2',
            target_commitish: 'release/v1.2.2',
            body: 'Published',
            assets: [],
          },
        ]),
      );

      writeExecutable(
        join(bin, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ghLog}"
if [[ "$1" == "release" && "$2" == "view" ]]; then exit 1; fi
if [[ "$1" == "release" && "$2" == "create" ]]; then touch "${stateFile}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"generate-notes"* ]]; then echo "Generated notes"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"--method DELETE"* ]]; then exit 0; fi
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
      };

      const stageRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'stage-github-release-draft'],
        { cwd: dir, encoding: 'utf8', env: baseEnv },
      );
      expect(stageRes.status, stageRes.stderr + stageRes.stdout).toBe(0);
      const outText = readFileSync(ghOutput, 'utf8');
      expect(outText).toContain('draft_release_id=502');
      const manifestSha = outText.match(
        /^draft_manifest_sha256=([a-f0-9]{64})$/m,
      )?.[1];
      expect(manifestSha).toMatch(/^[a-f0-9]{64}$/);
      const stageCalls = readFileSync(ghLog, 'utf8');
      expect(stageCalls).toContain(
        '--method DELETE repos/QwenLM/qwen-code/releases/501',
      );
      expect(stageCalls).not.toContain('releases/400');
      expect(stageCalls).toContain('--draft');
      expect(stageCalls).toContain(jarName);
      expect(stageCalls).toContain(`${jarName}.sha256`);

      writeFileSync(ghLog, '');
      const missingIdRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'create-github-release'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            DRAFT_RELEASE_ID: '',
            DRAFT_MANIFEST_SHA256: manifestSha,
          },
        },
      );
      expect(missingIdRes.status).toBe(1);
      expect(missingIdRes.stdout).toContain(
        'Missing or invalid DRAFT_RELEASE_ID',
      );
      expect(readFileSync(ghLog, 'utf8')).not.toContain('releases/');

      expect(
        spawnSync('bash', [releaseStepScriptPath, 'create-github-release'], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            RELEASE_BRANCH: 'release/v9.9.9',
            DRAFT_RELEASE_ID: '502',
            DRAFT_MANIFEST_SHA256: manifestSha,
          },
        }).status,
      ).toBe(1);

      const publishRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'create-github-release'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            DRAFT_RELEASE_ID: '502',
            DRAFT_MANIFEST_SHA256: manifestSha,
          },
        },
      );
      expect(publishRes.status, publishRes.stderr + publishRes.stdout).toBe(0);
      expect(readFileSync(ghLog, 'utf8')).toContain(
        '--method PATCH repos/QwenLM/qwen-code/releases/502 -F draft=false',
      );
    });

    it('verifies both GitHub Releases and Aliyun OSS public HTTPS channels and fails closed on 404', () => {
      const dir = makeTempDir('dual-channel-');
      const { runtimeDir, jarName, jarBytes, shaText } = createRuntimeFixture(
        dir,
        '1.2.3',
      );
      const dualNodeOptions = writeFetchMockPreload(dir, {
        [`https://github.com/QwenLM/qwen-code/releases/download/v1.2.3/${jarName}`]:
          jarBytes,
        [`https://github.com/QwenLM/qwen-code/releases/download/v1.2.3/${jarName}.sha256`]:
          Buffer.from(shaText),
        [`https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v1.2.3/${jarName}`]:
          jarBytes,
        [`https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v1.2.3/${jarName}.sha256`]:
          Buffer.from(shaText),
      });

      const dualOk = spawnSync(
        'bash',
        [releaseStepScriptPath, 'verify-managed-runtime-channels'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            NODE_OPTIONS: dualNodeOptions,
            GITHUB_SERVER_URL: 'https://github.com',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            ALIYUN_OSS_BUCKET: 'qwen-code-assets',
            RELEASE_TAG: 'v1.2.3',
            RELEASE_VERSION: '1.2.3',
            MANAGED_RUNTIME_DIR: runtimeDir,
            VERIFY_OSS_CHANNEL: 'true',
            VERIFY_WAIT_SECONDS: '1',
          },
        },
      );
      expect(dualOk.status, dualOk.stderr + dualOk.stdout).toBe(0);

      const missingOssNodeOptions = writeFetchMockPreload(
        makeTempDir('dual-missing-oss-'),
        {
          [`https://github.com/QwenLM/qwen-code/releases/download/v1.2.3/${jarName}`]:
            jarBytes,
          [`https://github.com/QwenLM/qwen-code/releases/download/v1.2.3/${jarName}.sha256`]:
            Buffer.from(shaText),
        },
      );
      const dualMissingOss = spawnSync(
        'bash',
        [releaseStepScriptPath, 'verify-managed-runtime-channels'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            NODE_OPTIONS: missingOssNodeOptions,
            GITHUB_SERVER_URL: 'https://github.com',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            ALIYUN_OSS_BUCKET: 'qwen-code-assets',
            RELEASE_TAG: 'v1.2.3',
            RELEASE_VERSION: '1.2.3',
            MANAGED_RUNTIME_DIR: runtimeDir,
            VERIFY_OSS_CHANNEL: 'true',
            VERIFY_WAIT_SECONDS: '1',
          },
        },
      );
      expect(dualMissingOss.status).toBe(1);
    });
  },
);
