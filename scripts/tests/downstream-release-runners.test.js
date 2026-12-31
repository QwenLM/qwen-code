/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = (name) =>
  parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8'));
// Release jobs that run on GitHub-hosted runners.
const hostedRoutes = [
  ['release-vscode-companion', 'prepare', 'ubuntu-latest'],
  ['release-vscode-companion', 'build', '${{ matrix.os }}'],
  ['release-vscode-companion', 'publish', 'ubuntu-latest'],
  ['finalize-release', 'prepare', 'ubuntu-latest'],
  ['finalize-release', 'draft', 'ubuntu-latest'],
  ['finalize-release', 'publish', 'ubuntu-latest'],
  ['desktop-release', 'publish', 'ubuntu-latest'],
  ['release-chrome-extension', 'build', 'ubuntu-latest'],
  ['release-chrome-extension', 'publish', 'ubuntu-latest'],
  ['build-and-publish-image', 'build-and-push-to-ghcr', 'ubuntu-latest'],
];
// OSS sync/publish jobs stay on GitHub-hosted ubuntu-latest with job-local ossutil.
const ossHostedRoutes = [
  ['sync-release-to-oss', 'sync'],
  ['sync-desktop-to-oss', 'sync'],
  ['sync-live-host-to-oss', 'sync'],
  ['release-managed-runtime', 'publish'],
];
const canonicalPreflightBootstrap = `set -euo pipefail
bootstrap=$(mktemp -d "\${RUNNER_TEMP:?}/release-bootstrap.XXXXXX")
trap 'rm -rf -- "$bootstrap"' EXIT
export GH_CONFIG_DIR="$bootstrap/gh"
mkdir -p "$GH_CONFIG_DIR"
for script in prepare-release-runner.sh check-disk-floor.sh; do
  for attempt in 1 2 3; do
    if gh api "repos/\${GITHUB_REPOSITORY}/contents/.github/scripts/\${script}?ref=\${WORKFLOW_SHA}" --jq .content | base64 --decode > "$bootstrap/$script" && [ -s "$bootstrap/$script" ]; then
      break
    fi
    [ "$attempt" -lt 3 ] || exit 1
    sleep 2
  done
done
bash "$bootstrap/prepare-release-runner.sh"
node -e 'if (Number(process.versions.node.split(".")[0]) !== 22) throw new Error("Release hosts require Node 22")'
bash "$bootstrap/check-disk-floor.sh" "$GITHUB_WORKSPACE" "$RUNNER_TEMP"`;

const inlinePreflight =
  (condition = "${{ runner.environment == 'self-hosted' }}") =>
  (step) =>
    step?.uses === undefined &&
    step?.if === condition &&
    step?.['working-directory'] === '${{ runner.temp }}' &&
    step?.shell === 'bash' &&
    step?.env?.GH_TOKEN === '${{ github.token }}' &&
    step?.env?.WORKFLOW_SHA === '${{ github.workflow_sha }}' &&
    step?.run === canonicalPreflightBootstrap;
const isInlinePreflight = inlinePreflight();

describe('downstream release pool', () => {
  it.each(hostedRoutes)(
    '%s / %s runs on GitHub-hosted runners without release-host routing',
    (file, id, expectedRunsOn) => {
      const job = workflow(file).jobs[id];
      expect(job['runs-on']).toBe(expectedRunsOn);
      expect(job.steps.findIndex(isInlinePreflight)).toBe(-1);
    },
  );

  it.each(ossHostedRoutes)(
    '%s / %s runs on hosted ubuntu-latest with job-local ossutil',
    (file, id) => {
      const text = readFileSync(`.github/workflows/${file}.yml`, 'utf8');
      expect(text).toContain('linux-amd64.zip');
      const job = workflow(file).jobs[id];
      expect(job['runs-on']).toBe('ubuntu-latest');
      expect(job.steps.findIndex(isInlinePreflight)).toBe(-1);
      const install = job.steps.find(
        (s) =>
          typeof s.run === 'string' &&
          s.run.includes('ossutil') &&
          s.run.includes('install -m 0755'),
      );
      expect(install, `${file}/${id} ossutil install`).toBeDefined();
      expect(install.run).toMatch(/\$\{?RUNNER_TEMP\}?\/ossutil-bin\/ossutil/);
      expect(install.run).toMatch(
        /\$\{?RUNNER_TEMP\}?\/ossutil-bin['"]?\s*>>\s*['"]?\$\{?GITHUB_PATH\}?/,
      );
      expect(install.run).not.toMatch(/\$\{?HOME\}?\/\.local\/bin/);
    },
  );

  // The preflight wipes the workspace before actions/checkout, so it cannot
  // use a './' local action (which resolves against GITHUB_WORKSPACE and would
  // need a checkout first) and must not use a '$/' self-repository action
  // (which downloads the entire ~100 MB repository archive during Set up job).
  // Instead, ECS-routed prepare runs the inline bootstrap in runner.temp to
  // fetch the pinned scripts at github.workflow_sha via gh api.
  it('runs the shared inline preflight from the running commit, before checkout', () => {
    for (const [file, id] of [
      ['desktop-release', 'prepare'],
      ['release-managed-runtime', 'prepare'],
      ['sync-release-to-oss', 'prepare'],
    ]) {
      const steps = workflow(file).jobs[id].steps;
      const managedPrepare =
        file === 'release-managed-runtime' && id === 'prepare';
      const preflight = steps.findIndex(
        inlinePreflight(
          managedPrepare
            ? "${{ runner.environment == 'self-hosted' && steps.gate.outputs.eligible == 'true' }}"
            : undefined,
        ),
      );
      const checkout = steps.findIndex((s) =>
        s.uses?.startsWith('actions/checkout@'),
      );
      expect(preflight, `${file}/${id}`).toBeGreaterThanOrEqual(0);
      if (checkout !== -1)
        expect(preflight, `${file}/${id}`).toBeLessThan(checkout);
      if (managedPrepare) {
        const gate = steps.findIndex((s) => s.id === 'gate');
        expect(gate).toBeGreaterThanOrEqual(0);
        expect(gate).toBeLessThan(preflight);
        expect(steps[checkout]?.if).toBe(
          "${{ steps.gate.outputs.eligible == 'true' }}",
        );
      }
      for (const step of steps) {
        expect(String(step.uses ?? ''), `${file}/${id}`).not.toMatch(/^\$\//);
      }
    }
    const prepareSetupNodes = workflow(
      'sync-release-to-oss',
    ).jobs.prepare.steps.filter((s) =>
      s.uses?.startsWith('actions/setup-node@'),
    );
    expect(prepareSetupNodes.length).toBeGreaterThan(0);
    for (const setup of prepareSetupNodes) {
      expect(setup.if).toContain("runner.environment != 'self-hosted'");
    }
  });

  it('keeps incompatible native builds, Maven/Python/GPG release lanes, and npm provenance publishers hosted', () => {
    expect(workflow('desktop-release').jobs.build_runtime['runs-on']).toBe(
      '${{ matrix.os }}',
    );
    expect(workflow('desktop-release').jobs.build_dry_run['runs-on']).toBe(
      '${{ matrix.os }}',
    );
    expect(workflow('desktop-release').jobs.build['runs-on']).toBe(
      '${{ matrix.os }}',
    );
    expect(workflow('release-sdk').jobs.build['runs-on']).toBe('ubuntu-latest');
    expect(workflow('release-sdk').jobs.publish['runs-on']).toBe(
      'ubuntu-latest',
    );
    expect(workflow('live-host-release').jobs.publish['runs-on']).toBe(
      'ubuntu-latest',
    );
    expect(workflow('release-managed-runtime').jobs.release['runs-on']).toBe(
      'ubuntu-latest',
    );
    expect(workflow('release-sdk-java').jobs.verify_release['runs-on']).toBe(
      'ubuntu-latest',
    );
    expect(workflow('release-sdk-java').jobs.publish['runs-on']).toBe(
      'ubuntu-latest',
    );
    expect(workflow('release-sdk-python').jobs.build['runs-on']).toBe(
      'ubuntu-latest',
    );
    expect(workflow('release-sdk-python').jobs.publish['runs-on']).toBe(
      'ubuntu-latest',
    );
  });

  it('isolates persistent tool and credential state', () => {
    const script = readFileSync(
      '.github/scripts/prepare-release-runner.sh',
      'utf8',
    );
    for (const setting of [
      'GIT_CONFIG_GLOBAL',
      'NPM_CONFIG_USERCONFIG',
      'NPM_CONFIG_PREFIX',
      'DOCKER_CONFIG',
      'GH_CONFIG_DIR',
    ])
      expect(script).toContain(setting);
  });
});

describe('SDK release packaging', () => {
  const jobs = workflow('release-sdk').jobs;
  const builder = jobs.build;
  const publisher = jobs.publish;

  it('keeps both SDK build and publish jobs on hosted runners without a self-hosted build split', () => {
    expect(jobs['build-sdk']).toBeUndefined();
    expect(builder['runs-on']).toBe('ubuntu-latest');
    expect(publisher['runs-on']).toBe('ubuntu-latest');
    expect(publisher.needs).toEqual(['build']);
  });

  it('restores the chosen CLI after tests, packs without lifecycle scripts, and publishes with provenance', () => {
    const buildNames = builder.steps.map((s) => s.name);
    for (const mode of ['npm', 'source'])
      expect(
        buildNames.indexOf(`Restore CLI into SDK (from ${mode})`),
      ).toBeGreaterThan(buildNames.indexOf('Run SDK Integration Tests'));
    expect(
      buildNames.indexOf('Pack the tested SDK without lifecycle scripts'),
    ).toBeGreaterThan(buildNames.indexOf('Record bundled CLI version'));
    const publish = publisher.steps.find(
      (s) => s.name === 'Publish @qwen-code/sdk',
    );
    expect(publish.run).toContain(
      'npm publish "$tarball" --ignore-scripts --provenance',
    );
    expect(publish.run).toContain('dist.integrity');
    expect(jobs['report-failure'].needs).toEqual(['build', 'publish']);
    expect(jobs['report-failure'].if).toContain(
      "needs.build.result == 'failure'",
    );
    expect(jobs['report-failure'].if).toContain(
      "needs.publish.result == 'failure'",
    );
    expect(jobs['report-failure'].if).toContain('inputs.dry_run != true');
  });
});

describe('audio release slots', () => {
  const audio = workflow('audio-capture-prebuilds');
  const release = workflow('release');

  it('keeps all matrix builds and the collector on hosted runners', () => {
    expect(audio.jobs.build['runs-on']).toBe('${{ matrix.runner }}');
    expect(audio.jobs.collect['runs-on']).toBe('ubuntu-latest');
  });

  it('builds the selected release commit', () => {
    expect(release.jobs.audio_capture_prebuilds.uses).toBe(
      './.github/workflows/audio-capture-prebuilds.yml',
    );
    expect(release.jobs.audio_capture_prebuilds.with).toMatchObject({
      ref: '${{ needs.prepare.outputs.release_sha }}',
    });
    expect(
      audio.jobs.build.steps.find((s) =>
        s.uses?.startsWith('actions/checkout@'),
      ).with.ref,
    ).toBe('${{ inputs.ref || github.sha }}');
    for (const job of [audio.jobs.build, audio.jobs.collect]) {
      expect(job.steps.findIndex(isInlinePreflight)).toBe(-1);
    }
  });

  it('keeps newer host glibc out of Linux native binaries', () => {
    const steps = audio.jobs.build.steps;
    const container = steps.find((s) => s.name === 'Build Linux prebuild');
    expect(container.if).toBe("${{ startsWith(matrix.os, 'ubuntu') }}");
    expect(container.env).toEqual({
      RUNNER_ENVIRONMENT: '${{ runner.environment }}',
    });
    expect(container.run).toContain('node:22.22.3-bookworm');
    expect(container['working-directory']).toBe('.');
    expect(container.run).toContain('--frozen-lockfile --ignore-scripts');
    expect(container.run).toContain('npm run prebuildify -- --target 22.22.3');
    expect(container.run).toContain('--user "$(id -u):$(id -g)"');
    for (const name of ['Install build deps', 'Build prebuild']) {
      expect(steps.find((s) => s.name === name).if).toBe(
        "${{ !startsWith(matrix.os, 'ubuntu') }}",
      );
    }
  });

  it.skipIf(process.platform === 'win32')(
    'pulls the digest-pinned Linux build image via GHCR and mirrors with retry and runner-aware order',
    () => {
      const digest =
        'sha256:2d178f2785b96dfbf62a416ca2e40f50e30150b4ff3320d706f0d96e90600eb3';
      const ghcr = `ghcr.io/qwenlm/qwen-code-mirror/node@${digest}`;
      const gcr = `mirror.gcr.io/library/node@${digest}`;
      const ecr = `public.ecr.aws/docker/library/node@${digest}`;
      const hub = `node@${digest}`;
      const container = audio.jobs.build.steps.find(
        (s) => s.name === 'Build Linux prebuild',
      );

      const runStep = ({
        runnerEnv = 'github-hosted',
        cached = [],
        failPulls = [],
        failPassOne = false,
        hangInspect = false,
        hangPulls = [],
      }) => {
        const dir = mkdtempSync(join(tmpdir(), 'audio-prebuild-step-'));
        try {
          const binDir = join(dir, 'bin');
          const logFile = join(dir, 'calls.log');
          const stateFile = join(dir, 'pulls.count');
          const cachedFile = join(dir, 'cached.txt');
          const failPullsFile = join(dir, 'fail-pulls.txt');
          const hangPullsFile = join(dir, 'hang-pulls.txt');
          mkdirSync(binDir, { recursive: true });
          writeFileSync(logFile, '');
          writeFileSync(stateFile, '0');
          writeFileSync(
            cachedFile,
            cached.join('\n') + (cached.length ? '\n' : ''),
          );
          writeFileSync(
            failPullsFile,
            failPulls.join('\n') + (failPulls.length ? '\n' : ''),
          );
          writeFileSync(
            hangPullsFile,
            hangPulls.join('\n') + (hangPulls.length ? '\n' : ''),
          );
          // Minimal bash stubs for timeout, docker, and sleep to exercise the exact step script.
          const timeoutStub = `#!/usr/bin/env bash
set -euo pipefail
bound="$1"
shift
STUB_TIMEOUT_SECS="$bound" exec "$@"
`;
          const dockerStub = `#!/usr/bin/env bash
set -euo pipefail
log=${JSON.stringify(logFile)}
state=${JSON.stringify(stateFile)}
cached_file=${JSON.stringify(cachedFile)}
fail_file=${JSON.stringify(failPullsFile)}
hang_file=${JSON.stringify(hangPullsFile)}
fail_pass_one=${failPassOne ? '1' : '0'}
hang_inspect=${hangInspect ? '1' : '0'}
case "\${1:-}" in
  image)
    printf 'inspect %s\\n' "$3" >> "$log"
    if [ "$hang_inspect" = '1' ]; then
      if [ "\${STUB_TIMEOUT_SECS:-}" = '60' ]; then
        exit 124
      fi
      /bin/sleep 30
    fi
    grep -Fxq -- "$3" "$cached_file"
    ;;
  pull)
    printf 'pull %s\\n' "$2" >> "$log"
    count=$(( $(cat "$state") + 1 ))
    printf '%s' "$count" > "$state"
    if grep -Fxq -- "$2" "$hang_file"; then
      if [ "\${STUB_TIMEOUT_SECS:-}" = '300' ]; then
        exit 124
      fi
      /bin/sleep 30
    fi
    if [ "$fail_pass_one" = '1' ] && [ "$count" -le 4 ]; then
      echo "429 Too Many Requests" >&2
      exit 125
    fi
    if grep -Fxq -- "$2" "$fail_file"; then
      echo "registry error for $2" >&2
      exit 125
    fi
    exit 0
    ;;
  run)
    printf 'run %s\\n' "$*" >> "$log"
    exit 0
    ;;
  *)
    printf 'unexpected %s\\n' "$*" >> "$log"
    exit 2
    ;;
esac
`;
          const sleepStub = `#!/usr/bin/env bash
printf 'sleep %s\\n' "$*" >> ${JSON.stringify(logFile)}
`;
          writeFileSync(join(binDir, 'timeout'), timeoutStub);
          writeFileSync(join(binDir, 'docker'), dockerStub);
          writeFileSync(join(binDir, 'sleep'), sleepStub);
          chmodSync(join(binDir, 'timeout'), 0o755);
          chmodSync(join(binDir, 'docker'), 0o755);
          chmodSync(join(binDir, 'sleep'), 0o755);

          const result = spawnSync('bash', ['-c', container.run], {
            cwd: dir,
            env: {
              ...process.env,
              PATH: [binDir, process.env.PATH].filter(Boolean).join(delimiter),
              RUNNER_ENVIRONMENT: runnerEnv,
            },
            encoding: 'utf8',
            timeout: 5000,
          });
          const calls = readFileSync(logFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean);
          return { ...result, calls };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };

      // Hosted runners try our GHCR mirror first, then mirror.gcr.io -> public.ecr.aws -> Docker Hub.
      const hostedGhcr = runStep({ runnerEnv: 'github-hosted' });
      expect(hostedGhcr.status).toBe(0);
      expect(hostedGhcr.calls.filter((c) => c.startsWith('pull '))).toEqual([
        `pull ${ghcr}`,
      ]);
      expect(hostedGhcr.calls.find((c) => c.startsWith('run '))).toContain(
        ghcr,
      );

      // Before the GHCR mirror is seeded (or if unavailable), hosted runners fall back transparently.
      const hostedGcrFallback = runStep({
        runnerEnv: 'github-hosted',
        failPulls: [ghcr],
      });
      expect(hostedGcrFallback.status).toBe(0);
      expect(
        hostedGcrFallback.calls.filter((c) => c.startsWith('pull ')),
      ).toEqual([`pull ${ghcr}`, `pull ${gcr}`]);
      expect(
        hostedGcrFallback.calls.find((c) => c.startsWith('run ')),
      ).toContain(gcr);

      const hostedHubFallback = runStep({
        runnerEnv: 'github-hosted',
        failPulls: [ghcr, gcr, ecr],
      });
      expect(hostedHubFallback.status).toBe(0);
      expect(
        hostedHubFallback.calls.filter((c) => c.startsWith('pull ')),
      ).toEqual([`pull ${ghcr}`, `pull ${gcr}`, `pull ${ecr}`, `pull ${hub}`]);
      expect(
        hostedHubFallback.calls.find((c) => c.startsWith('run ')),
      ).toContain(hub);

      // Self-hosted runners prefer Docker Hub first (for daemon mirrors/proxies) and reuse local cache.
      const selfHostedCold = runStep({ runnerEnv: 'self-hosted' });
      expect(selfHostedCold.status).toBe(0);
      expect(selfHostedCold.calls.filter((c) => c.startsWith('pull '))).toEqual(
        [`pull ${hub}`],
      );
      expect(selfHostedCold.calls.find((c) => c.startsWith('run '))).toContain(
        hub,
      );

      const selfHostedFallback = runStep({
        runnerEnv: 'self-hosted',
        failPulls: [hub, ghcr, ecr],
      });
      expect(selfHostedFallback.status).toBe(0);
      expect(
        selfHostedFallback.calls.filter((c) => c.startsWith('pull ')),
      ).toEqual([`pull ${hub}`, `pull ${ghcr}`, `pull ${ecr}`, `pull ${gcr}`]);
      expect(
        selfHostedFallback.calls.find((c) => c.startsWith('run ')),
      ).toContain(gcr);

      const selfHostedWarm = runStep({
        runnerEnv: 'self-hosted',
        cached: [hub],
      });
      expect(selfHostedWarm.status).toBe(0);
      expect(selfHostedWarm.calls.filter((c) => c.startsWith('pull '))).toEqual(
        [],
      );
      expect(selfHostedWarm.calls.find((c) => c.startsWith('run '))).toContain(
        hub,
      );

      // Transient failure across all candidates on pass 1 retries after backoff and succeeds.
      const transientRetry = runStep({
        runnerEnv: 'github-hosted',
        failPassOne: true,
      });
      expect(transientRetry.status).toBe(0);
      expect(
        transientRetry.calls.filter((c) => c.startsWith('sleep ')),
      ).toEqual(['sleep 5']);
      expect(transientRetry.calls.filter((c) => c.startsWith('pull '))).toEqual(
        [
          `pull ${ghcr}`,
          `pull ${gcr}`,
          `pull ${ecr}`,
          `pull ${hub}`,
          `pull ${ghcr}`,
        ],
      );

      // Exhausting all registries across both attempts fails loudly without invoking docker run.
      const allFail = runStep({
        runnerEnv: 'github-hosted',
        failPulls: [ghcr, gcr, ecr, hub],
      });
      expect(allFail.status).not.toBe(0);
      expect(allFail.stdout).toContain('::error::');
      expect(allFail.calls.filter((c) => c.startsWith('run '))).toEqual([]);

      // A hung mirror pull times out after 300s and fails over to the next mirror.
      const hungMirrorPull = runStep({
        runnerEnv: 'github-hosted',
        hangPulls: [ghcr],
      });
      expect(hungMirrorPull.status).toBe(0);
      expect(hungMirrorPull.calls.filter((c) => c.startsWith('pull '))).toEqual(
        [`pull ${ghcr}`, `pull ${gcr}`],
      );
      expect(hungMirrorPull.calls.find((c) => c.startsWith('run '))).toContain(
        gcr,
      );

      // A wedged Docker daemon during inspect fails fast on exit 124 without pulling or running.
      const wedgedDaemon = runStep({
        runnerEnv: 'self-hosted',
        hangInspect: true,
      });
      expect(wedgedDaemon.status).toBe(1);
      expect(wedgedDaemon.stdout).toContain(
        '::error::docker image inspect timed out after 60s',
      );
      expect(wedgedDaemon.calls.filter((c) => c.startsWith('pull '))).toEqual(
        [],
      );
      expect(wedgedDaemon.calls.filter((c) => c.startsWith('run '))).toEqual(
        [],
      );
    },
  );
});
