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
    });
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

  it('enforces Draft-then-Publish and dual-channel verification order in publish', () => {
    const steps = releaseYaml.jobs.publish.steps;
    const idx = (name) => steps.findIndex((s) => s.name === name);

    const verifyArchives = idx('Verify Standalone Archives');
    const downloadRuntime = idx('Download Managed runtime artifact');
    const verifyRuntime = idx('Verify Managed runtime artifact');
    const ossAuth = idx('Authenticate to Aliyun via OIDC for Managed runtime');
    const ossUpload = idx('Publish Managed runtime to Aliyun OSS');
    const stageDraft = idx('Stage Draft GitHub Release');
    const verifyRenderer = idx('Verify export renderer before npm');
    const npmPublish = idx('Publish npm packages');
    const ghPublish = idx('Create GitHub Release and Tag');
    const verifyChannels = idx(
      'Verify Managed runtime public download channels',
    );
    const dispatchUpdate = idx('Trigger ECS runner qwen update');

    expect(verifyArchives).toBeGreaterThan(-1);
    expect(downloadRuntime).toBeGreaterThan(verifyArchives);
    expect(verifyRuntime).toBe(downloadRuntime + 1);
    expect(ossAuth).toBeGreaterThan(verifyRuntime);
    expect(ossUpload).toBe(ossAuth + 1);
    expect(stageDraft).toBeGreaterThan(ossUpload);
    expect(verifyRenderer).toBeGreaterThan(stageDraft);
    expect(npmPublish).toBe(verifyRenderer + 1);
    expect(ghPublish).toBeGreaterThan(npmPublish);
    expect(verifyChannels).toBe(ghPublish + 1);
    expect(dispatchUpdate).toBe(verifyChannels + 1);

    // Download uses immutable artifact-id from build_managed_runtime.
    expect(steps[downloadRuntime].with['artifact-ids']).toBe(
      '${{ needs.build_managed_runtime.outputs.artifact_id }}',
    );
    // OIDC step uses exact sts.aliyuncs.com audience and is scoped to official non-dry-run.
    expect(steps[ossAuth].with.audience).toBe('sts.aliyuncs.com');
    expect(steps[ossAuth].if).toContain(
      "github.repository == 'QwenLM/qwen-code'",
    );
    expect(steps[ossAuth].if).toContain(
      "needs.prepare.outputs.is_dry_run == 'false'",
    );
    // Draft staging uses run-scoped github.token; only final publish uses CI_BOT_PAT.
    expect(steps[stageDraft].env.GITHUB_TOKEN).toBe('${{ github.token }}');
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
  'check-managed-agent-gate behavior',
  () => {
    function runGateCheck({
      shaRuns = [],
      mainRuns = [],
      commitMessage = 'feat: normal commit',
      releaseRef = 'main',
      isDryRun = 'false',
      forceSkipTests = 'false',
      apiExitCode = 0,
    } = {}) {
      const dir = makeTempDir('gate-check-');
      const bin = join(dir, 'bin');
      const ghLog = join(dir, 'gh.log');
      mkdirSync(bin);
      writeFileSync(
        join(dir, 'sha-runs.json'),
        JSON.stringify({ workflow_runs: shaRuns }),
      );
      writeFileSync(
        join(dir, 'main-runs.json'),
        JSON.stringify({ workflow_runs: mainRuns }),
      );
      writeFileSync(join(dir, 'commit-msg.txt'), `${commitMessage}\n`);

      writeExecutable(
        join(bin, 'gh'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${ghLog}"
if [[ "${apiExitCode}" != "0" ]]; then
  echo "simulated API failure" >&2
  exit ${apiExitCode}
fi
if [[ "$*" == *"head_sha="* ]]; then
  cat "${join(dir, 'sha-runs.json')}"
else
  cat "${join(dir, 'main-runs.json')}"
fi
`,
      );
      writeExecutable(
        join(bin, 'git'),
        `#!/usr/bin/env bash
cat "${join(dir, 'commit-msg.txt')}"
`,
      );

      const res = spawnSync(
        'bash',
        [releaseStepScriptPath, 'check-managed-agent-gate'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            RELEASE_SHA: '1111111111111111111111111111111111111111',
            RELEASE_REF: releaseRef,
            IS_DRY_RUN: isDryRun,
            FORCE_SKIP_TESTS: forceSkipTests,
            GATE_API_RETRY_SECONDS: '0',
          },
        },
      );
      const calls = (() => {
        try {
          return readFileSync(ghLog, 'utf8').trim();
        } catch {
          return '';
        }
      })();
      return { ...res, calls };
    }

    it('passes when the main push run for RELEASE_SHA completed with success', () => {
      const res = runGateCheck({
        shaRuns: [
          {
            id: 10,
            event: 'push',
            head_branch: 'main',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-21T00:00:00Z',
            html_url: 'https://github.example/runs/10',
          },
        ],
      });
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(res.stdout).toContain('Managed Agent gate passed');
    });

    it('fails closed when RELEASE_SHA has a failing or in-progress run', () => {
      const failed = runGateCheck({
        shaRuns: [
          {
            id: 11,
            event: 'push',
            head_branch: 'main',
            status: 'completed',
            conclusion: 'failure',
            created_at: '2026-12-21T00:00:00Z',
            html_url: 'https://github.example/runs/11',
          },
        ],
      });
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain('conclusion=failure');

      const running = runGateCheck({
        shaRuns: [
          {
            id: 12,
            event: 'push',
            head_branch: 'main',
            status: 'in_progress',
            conclusion: null,
            created_at: '2026-12-21T00:00:00Z',
            html_url: 'https://github.example/runs/12',
          },
        ],
      });
      expect(running.status).toBe(1);
      expect(running.stdout).toContain('status=in_progress');
    });

    it('handles [skip ci] commits on main by verifying the latest main push run', () => {
      const green = runGateCheck({
        shaRuns: [],
        commitMessage: 'chore(release): v0.30.9 [skip ci]',
        mainRuns: [
          {
            id: 20,
            head_sha: '2222222222222222222222222222222222222222',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-21T00:00:00Z',
            html_url: 'https://github.example/runs/20',
          },
        ],
      });
      expect(green.status, green.stderr + green.stdout).toBe(0);
      expect(green.stdout).toContain('skip-CI directive');

      const red = runGateCheck({
        shaRuns: [],
        commitMessage: 'chore(release): v0.30.9 [skip ci]',
        mainRuns: [
          {
            id: 21,
            head_sha: '3333333333333333333333333333333333333333',
            status: 'completed',
            conclusion: 'failure',
            created_at: '2026-12-21T00:00:00Z',
            html_url: 'https://github.example/runs/21',
          },
        ],
      });
      expect(red.status).toBe(1);
      expect(red.stdout).toContain('conclusion=failure');
    });

    it('fails closed on main with zero runs when commit is not [skip ci], and passes for non-main refs', () => {
      const missingOnMain = runGateCheck({ shaRuns: [], releaseRef: 'main' });
      expect(missingOnMain.status).toBe(1);
      expect(missingOnMain.stdout).toContain('No managed-agent-gate.yml run');

      const hotfix = runGateCheck({
        shaRuns: [],
        releaseRef: 'release/v0.30.9-hotfix',
      });
      expect(hotfix.status, hotfix.stderr + hotfix.stdout).toBe(0);
      expect(hotfix.stdout).toContain('non-main ref');
    });

    it('bypasses on dry_run or force_skip_tests without calling gh, and fails closed on API errors', () => {
      const dry = runGateCheck({ isDryRun: 'true' });
      expect(dry.status).toBe(0);
      expect(dry.calls).toBe('');

      const forced = runGateCheck({ forceSkipTests: 'true' });
      expect(forced.status).toBe(0);
      expect(forced.calls).toBe('');
      expect(forced.stdout).toContain('force_skip_tests=true');

      const apiErr = runGateCheck({ apiExitCode: 1 });
      expect(apiErr.status).toBe(1);
      expect(apiErr.calls.split('\n')).toHaveLength(3);
    });
  },
);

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

    it('verifies valid Managed runtime artifact and rejects tampered SHA-256 or non-JarLauncher manifests', () => {
      const dir = makeTempDir('verify-artifact-');
      const { runtimeDir, jarSha } = createRuntimeFixture(dir);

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

    it('scrubs Aliyun STS credentials from GITHUB_ENV, uploads missing Managed runtime assets to OSS, and verifies public HTTPS', async () => {
      const dir = makeTempDir('publish-oss-');
      const bin = join(dir, 'bin');
      const githubEnv = join(dir, 'github-env');
      const ossutilArchive = join(dir, 'ossutil.zip');
      const ossStore = join(dir, 'oss-store');
      const ossLog = join(dir, 'ossutil.log');
      mkdirSync(bin);
      mkdirSync(ossStore);
      writeFileSync(githubEnv, '');
      writeFileSync(ossutilArchive, 'fake-ossutil-archive');
      const archiveSha = sha256(readFileSync(ossutilArchive));

      const { runtimeDir, jarName, jarBytes, shaText } = createRuntimeFixture(
        dir,
        '1.2.3',
      );

      // Stand-in unzip produces a functional fake ossutil supporting config/cat/cp/stat.
      writeExecutable(
        join(bin, 'unzip'),
        `#!/usr/bin/env bash
dest="$4"
mkdir -p "$dest/ossutil-v1.7.19-linux-amd64"
cat > "$dest/ossutil-v1.7.19-linux-amd64/ossutil" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${ossLog}"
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

    it('runs Draft-then-Publish lifecycle (stale draft cleanup, draft asset SHA-256 verify, atomic PATCH draft=false)', () => {
      const { dir, bin, ghOutput } = createDraftWorkspace('draft-publish-');
      const ghLog = join(dir, 'gh.log');
      const stateFile = join(dir, 'draft-created.flag');
      const { runtimeDir, jarName, jarBytes, shaText } = createRuntimeFixture(
        dir,
        '1.2.3',
      );
      const draftJson = JSON.stringify({
        id: 502,
        draft: true,
        tag_name: 'v1.2.3',
        target_commitish: 'release/v1.2.3',
        assets: [
          {
            id: 901,
            name: jarName,
            state: 'uploaded',
            size: jarBytes.length,
          },
          {
            id: 902,
            name: `${jarName}.sha256`,
            state: 'uploaded',
            size: Buffer.byteLength(shaText),
          },
        ],
      });
      writeFileSync(join(dir, 'draft.json'), draftJson);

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
if [[ "$1" == "api" && "$*" == *"releases/assets/901"* ]]; then cat "${join(runtimeDir, jarName)}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases/assets/902"* ]]; then cat "${join(runtimeDir, `${jarName}.sha256`)}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases/502"* ]]; then cat "${join(dir, 'draft.json')}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases?per_page=100"* ]]; then
  if [[ -f "${stateFile}" ]]; then
    printf '[%s]\\n' "$(cat "${join(dir, 'draft.json')}")"
  else
    printf '[{"id":501,"draft":true,"tag_name":"v1.2.3","assets":[]},{"id":400,"draft":false,"tag_name":"v1.2.2","assets":[]}]\\n'
  fi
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
      expect(readFileSync(ghOutput, 'utf8')).toContain('draft_release_id=502');
      const stageCalls = readFileSync(ghLog, 'utf8');
      expect(stageCalls).toContain(
        '--method DELETE repos/QwenLM/qwen-code/releases/501',
      );
      expect(stageCalls).not.toContain('releases/400');
      expect(stageCalls).toContain('--draft');
      expect(stageCalls).toContain(jarName);
      expect(stageCalls).toContain(`${jarName}.sha256`);

      const missingId = spawnSync(
        'bash',
        [releaseStepScriptPath, 'create-github-release'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: { ...baseEnv, DRAFT_RELEASE_ID: '' },
        },
      );
      expect(missingId.status).toBe(1);

      const wrongBranch = spawnSync(
        'bash',
        [releaseStepScriptPath, 'create-github-release'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...baseEnv,
            RELEASE_BRANCH: 'release/v9.9.9',
            DRAFT_RELEASE_ID: '502',
          },
        },
      );
      expect(wrongBranch.status).toBe(1);

      const publishRes = spawnSync(
        'bash',
        [releaseStepScriptPath, 'create-github-release'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: { ...baseEnv, DRAFT_RELEASE_ID: '502' },
        },
      );
      expect(publishRes.status, publishRes.stderr + publishRes.stdout).toBe(0);
      expect(readFileSync(ghLog, 'utf8')).toContain(
        '--method PATCH repos/QwenLM/qwen-code/releases/502 -F draft=false',
      );
    });

    it('fails closed when a staged draft asset SHA-256 does not match the local JAR', () => {
      const { dir, bin, ghOutput } = createDraftWorkspace('draft-corrupt-');
      const { runtimeDir, jarName, jarBytes, shaText } = createRuntimeFixture(
        dir,
        '1.2.3',
      );
      writeFileSync(
        join(dir, 'corrupt.jar'),
        Buffer.alloc(jarBytes.length, 65),
      );
      writeExecutable(
        join(bin, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "release" && "$2" == "view" ]]; then exit 1; fi
if [[ "$1" == "release" && "$2" == "create" ]]; then exit 0; fi
if [[ "$1" == "api" && "$*" == *"generate-notes"* ]]; then echo "notes"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"--method DELETE"* ]]; then exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases/assets/901"* ]]; then cat "${join(dir, 'corrupt.jar')}"; exit 0; fi
if [[ "$1" == "api" && "$*" == *"releases?per_page=100"* ]]; then
  printf '[{"id":602,"draft":true,"tag_name":"v1.2.3","target_commitish":"release/v1.2.3","assets":[{"id":901,"name":"%s","state":"uploaded","size":%d},{"id":902,"name":"%s.sha256","state":"uploaded","size":%d}]}]\\n' "${jarName}" "${jarBytes.length}" "${jarName}" "${Buffer.byteLength(shaText)}"
  exit 0
fi
exit 1
`,
      );
      const corruptRes = spawnSync(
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
            GITHUB_SERVER_URL: 'https://github.com',
            RELEASE_BRANCH: 'release/v1.2.3',
            RELEASE_TAG: 'v1.2.3',
            RELEASE_VERSION: '1.2.3',
            PREVIOUS_RELEASE_TAG: 'v1.2.2',
            IS_NIGHTLY: 'false',
            IS_PREVIEW: 'false',
            HAS_MANAGED_RUNTIME: 'true',
            MANAGED_RUNTIME_DIR: runtimeDir,
          },
        },
      );
      expect(corruptRes.status).toBe(1);
      expect(corruptRes.stdout).toContain('SHA-256 mismatch');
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
