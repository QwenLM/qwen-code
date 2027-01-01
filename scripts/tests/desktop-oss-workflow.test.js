/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { getWorkflowJob, getWorkflowStep } from './workflow-helpers.js';

const releaseWorkflow = readFileSync(
  '.github/workflows/desktop-release.yml',
  'utf8',
);
const releaseYaml = parse(releaseWorkflow);
const syncWorkflow = readFileSync(
  '.github/workflows/sync-desktop-to-oss.yml',
  'utf8',
);
const tauriMain = readFileSync(
  'packages/desktop/src-tauri/src/main.rs',
  'utf8',
);
// The updater endpoints moved out of tauri.conf.json into `UPDATE_FEED_URLS`
// (main.rs): the first entry is the default feed the sync workflow publishes to.
const updateFeedUrls = (() => {
  const declaration = tauriMain.match(
    /const UPDATE_FEED_URLS: \[&str; \d+\] = \[([\s\S]*?)\];/,
  );
  if (!declaration) {
    throw new Error('main.rs no longer declares UPDATE_FEED_URLS');
  }
  return [...declaration[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
})();
const hasJq = (() => {
  try {
    execFileSync('jq', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const replayable = process.platform !== 'win32' && hasJq;

function runAlreadyPublishedProbe(overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'desktop-release-probe-'));
  const bin = join(directory, 'bin');
  const output = join(directory, 'output');
  mkdirSync(bin);
  writeFileSync(output, '');
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash
set -euo pipefail
if [ "$1 $2" = 'release view' ]; then
  [ "$3" = 'desktop-v1.2.3' ]
  [ "$4" = '--json' ]
  [ "$5" = 'isDraft,isPrerelease' ]
  case "$RELEASE_STATE" in
    stable) printf '%s\n' '{"isDraft":false,"isPrerelease":false}' ;;
    draft) printf '%s\n' '{"isDraft":true,"isPrerelease":false}' ;;
    prerelease) printf '%s\n' '{"isDraft":false,"isPrerelease":true}' ;;
    malformed) printf '%s\n' '{' ;;
    missing) exit 1 ;;
  esac
  exit 0
fi
if [ "$1 $2" = 'release download' ]; then
  [ "$3" = 'desktop-latest' ]
  target=''
  pattern=''
  while [ "$#" -gt 0 ]; do
    if [ "$1" = '--dir' ]; then
      shift
      target="$1/desktop-latest.json"
    elif [ "$1" = '--pattern' ]; then
      shift
      pattern="$1"
    fi
    shift
  done
  [ "$pattern" = 'desktop-latest.json' ]
  case "$GH_FEED_STATE" in
    current) printf '%s\n' '{"version":"1.2.3"}' > "$target" ;;
    different) printf '%s\n' '{"version":"1.2.2"}' > "$target" ;;
    malformed) printf '%s\n' '{' > "$target" ;;
    missing) exit 1 ;;
  esac
  exit 0
fi
exit 1
`,
  );
  writeFileSync(
    join(bin, 'curl'),
    `#!/usr/bin/env bash
set -euo pipefail
target=''
url=''
attempts=1
retry_delay=''
retry_all_errors=false
connect_timeout=''
max_time=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then
    shift
    target="$1"
  elif [ "$1" = '--retry' ]; then
    shift
    attempts=$(( $1 + 1 ))
  elif [ "$1" = '--retry-delay' ]; then
    shift
    retry_delay="$1"
  elif [ "$1" = '--retry-all-errors' ]; then
    retry_all_errors=true
  elif [ "$1" = '--connect-timeout' ]; then
    shift
    connect_timeout="$1"
  elif [ "$1" = '--max-time' ]; then
    shift
    max_time="$1"
  elif [[ "$1" == https://* ]]; then
    url="$1"
  fi
  shift
done
[ "$url" = 'https://assets.example.test/desktop/latest/desktop-latest.json' ]
[ "$attempts" -eq 3 ]
[ "$retry_delay" = '2' ]
[ "$retry_all_errors" = true ]
[ "$connect_timeout" = '15' ]
[ "$max_time" = '60' ]
attempt=0
while :; do
  attempt=$(( attempt + 1 ))
  case "$OSS_FEED_STATE" in
    current) printf '%s\n' '{"version":"1.2.3"}' > "$target"; exit 0 ;;
    different) printf '%s\n' '{"version":"1.2.2"}' > "$target"; exit 0 ;;
    malformed) printf '%s\n' '{' > "$target"; exit 0 ;;
    missing) exit 1 ;;
    flaky)
      if [ "$attempt" -eq 1 ]; then
        [ "$attempts" -ge 2 ] || exit 1
        continue
      fi
      printf '%s\n' '{"version":"1.2.3"}' > "$target"
      exit 0
      ;;
  esac
done
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'curl'), 0o755);

  const step = releaseYaml.jobs.prepare.steps.find(
    ({ name }) => name === 'Check whether stable release is already published',
  );
  try {
    const stdout = execFileSync('bash', ['-c', step.run], {
      env: {
        ...process.env,
        ALIYUN_OSS_PUBLIC_BASE_URL: 'https://assets.example.test',
        FEED_TAG: 'desktop-latest',
        GH_FEED_STATE: 'current',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_OUTPUT: output,
        OSS_FEED_STATE: 'current',
        PATH: `${bin}:${process.env.PATH}`,
        RELEASE_CLOBBER: 'false',
        RELEASE_DRAFT: 'false',
        RELEASE_DRY_RUN: 'false',
        RELEASE_ELECTRON_BRIDGE: 'false',
        RELEASE_PRERELEASE: 'false',
        RELEASE_STATE: 'stable',
        RELEASE_TAG: 'desktop-v1.2.3',
        RELEASE_VERSION: '1.2.3',
        ...overrides,
      },
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return {
      output: readFileSync(output, 'utf8').trim().split('\n').at(-1),
      stdout,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const feedUpdateStep = releaseYaml.jobs.publish.steps.find(
  ({ name }) => name === 'Update stable updater feed',
);

// Replays the feed step against a gh stub that records every call, so the
// order and arguments of upload/edit/create are checked, not the script text.
function runFeedUpdate(overrides) {
  const directory = mkdtempSync(join(tmpdir(), 'desktop-feed-update-'));
  const bin = join(directory, 'bin');
  const calls = join(directory, 'calls');
  mkdirSync(bin);
  mkdirSync(calls);
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash
set -euo pipefail
count="$(find "$GH_CALLS" -type f | wc -l | tr -d ' ')"
printf '%s\\0' "$@" > "$GH_CALLS/$count"
case "$1 $2" in
  'release view') [ "$FEED_VERSION" != 'missing' ] ;;
  'release download')
    while [ "$1" != '--dir' ]; do shift; done
    printf '{"version":"%s"}\\n' "$FEED_VERSION" > "$2/desktop-latest.json"
    ;;
  'release edit') [ "$EDIT_FAILS" != 'true' ] ;;
esac
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);

  try {
    const stdout = execFileSync('bash', ['-c', feedUpdateStep.run], {
      cwd: directory,
      env: {
        ...process.env,
        EDIT_FAILS: 'false',
        ELECTRON_BRIDGE: 'false',
        FEED_TAG: 'desktop-latest',
        GH_CALLS: calls,
        GITHUB_REPOSITORY: 'QwenLM/qwen-code',
        PATH: `${bin}:${process.env.PATH}`,
        RELEASE_TAG: 'desktop-v1.2.3',
        RELEASE_VERSION: '1.2.3',
        ...overrides,
      },
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return {
      calls: readdirSync(calls)
        .sort((left, right) => Number(left) - Number(right))
        .map((file) =>
          readFileSync(join(calls, file), 'utf8').split('\0').slice(0, -1),
        ),
      stdout,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('Desktop OSS mirror workflow', () => {
  it('short-circuits only after the stable GitHub and OSS publication is complete', () => {
    const prepare = releaseYaml.jobs.prepare;
    const published = prepare.steps.find(
      ({ name }) =>
        name === 'Check whether stable release is already published',
    );
    expect(published.id).toBe('published');
    const stepNames = prepare.steps.map(({ name }) => name);
    expect(stepNames.indexOf('Resolve version')).toBeLessThan(
      stepNames.indexOf('Check whether stable release is already published'),
    );
    expect(published.env).toMatchObject({
      ALIYUN_OSS_PUBLIC_BASE_URL:
        "${{ vars.ALIYUN_OSS_PUBLIC_BASE_URL || 'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com' }}",
      FEED_TAG: '${{ env.DESKTOP_FEED_TAG }}',
      GH_TOKEN: '${{ github.token }}',
      RELEASE_CLOBBER: '${{ inputs.clobber }}',
      RELEASE_DRAFT: '${{ inputs.draft }}',
      RELEASE_DRY_RUN: '${{ inputs.dry_run }}',
      RELEASE_PRERELEASE: '${{ inputs.prerelease }}',
      RELEASE_TAG: '${{ steps.version.outputs.tag }}',
      RELEASE_VERSION: '${{ steps.version.outputs.version }}',
    });
    expect(published.env).not.toHaveProperty('RELEASE_ELECTRON_BRIDGE');
    expect(published.run).not.toContain('$RELEASE_ELECTRON_BRIDGE');
    expect(published.run).toContain(
      '::notice::Desktop $RELEASE_VERSION is already published; skipping build, publish and sync-oss.',
    );
    expect(prepare.outputs.already_published).toBe(
      '${{ steps.published.outputs.already_published }}',
    );
    expect(releaseYaml.jobs.build_runtime.needs).toBe('prepare');
    expect(releaseYaml.jobs.build_runtime.if).toBe(
      "${{ needs.prepare.outputs.already_published != 'true' }}",
    );
    expect(releaseYaml.jobs.build_dry_run.needs).toEqual([
      'prepare',
      'build_runtime',
    ]);
    expect(releaseYaml.jobs.build_dry_run.if).toBe(
      "${{ needs.prepare.outputs.already_published != 'true' && github.event_name != 'release' && inputs.dry_run != false }}",
    );
    expect(releaseYaml.jobs.build.needs).toEqual([
      'prepare',
      'desktop_shell',
      'build_runtime',
    ]);
    expect(releaseYaml.jobs.build.if).toBe(
      "${{ needs.prepare.outputs.already_published != 'true' && (github.event_name == 'release' || inputs.dry_run == false) && github.repository == 'QwenLM/qwen-code' }}",
    );
    expect(releaseYaml.jobs.publish.needs).toContain('prepare');
    expect(releaseYaml.jobs.publish.if).toBe(
      "${{ !inputs.verify_only && (github.event_name == 'release' || inputs.dry_run == false) && github.repository == 'QwenLM/qwen-code' && needs.prepare.outputs.already_published != 'true' }}",
    );
    expect(releaseYaml.jobs['sync-oss'].needs).toContain('prepare');
    expect(releaseYaml.jobs['sync-oss'].if).toBe(
      "${{ !inputs.verify_only && github.repository == 'QwenLM/qwen-code' && (github.event_name == 'release' || (github.event_name == 'workflow_dispatch' && inputs.dry_run == false && inputs.draft == false && inputs.prerelease == false)) && needs.prepare.outputs.already_published != 'true' }}",
    );
  });

  it.skipIf(!replayable).each([
    ['completed stable dispatch', {}, 'already_published=true'],
    [
      'completed stable release event with empty inputs',
      {
        GITHUB_EVENT_NAME: 'release',
        RELEASE_CLOBBER: '',
        RELEASE_DRAFT: '',
        RELEASE_DRY_RUN: '',
        RELEASE_PRERELEASE: '',
      },
      'already_published=true',
    ],
    [
      'missing versioned release',
      { RELEASE_STATE: 'missing' },
      'already_published=false',
    ],
    [
      'draft versioned release',
      { RELEASE_STATE: 'draft' },
      'already_published=false',
    ],
    [
      'prerelease versioned release',
      { RELEASE_STATE: 'prerelease' },
      'already_published=false',
    ],
    [
      'malformed versioned release metadata',
      { RELEASE_STATE: 'malformed' },
      'already_published=false',
    ],
    [
      'missing GitHub feed',
      { GH_FEED_STATE: 'missing' },
      'already_published=false',
    ],
    [
      'different GitHub feed',
      { GH_FEED_STATE: 'different' },
      'already_published=false',
    ],
    [
      'malformed GitHub feed',
      { GH_FEED_STATE: 'malformed' },
      'already_published=false',
    ],
    [
      'missing OSS feed',
      { OSS_FEED_STATE: 'missing' },
      'already_published=false',
    ],
    [
      'different OSS feed',
      { OSS_FEED_STATE: 'different' },
      'already_published=false',
    ],
    [
      'malformed OSS feed',
      { OSS_FEED_STATE: 'malformed' },
      'already_published=false',
    ],
    [
      'OSS feed that recovers on retry',
      { OSS_FEED_STATE: 'flaky' },
      'already_published=true',
    ],
    ['dry run', { RELEASE_DRY_RUN: 'true' }, 'already_published=false'],
    ['draft dispatch', { RELEASE_DRAFT: 'true' }, 'already_published=false'],
    [
      'prerelease dispatch',
      { RELEASE_PRERELEASE: 'true' },
      'already_published=false',
    ],
    [
      'clobber dispatch',
      { RELEASE_CLOBBER: 'true' },
      'already_published=false',
    ],
    [
      'Electron bridge dispatch over a completed release',
      { RELEASE_ELECTRON_BRIDGE: 'true' },
      'already_published=true',
    ],
  ])('reports %s conservatively', (_name, overrides, expected) => {
    expect(runAlreadyPublishedProbe(overrides).output).toBe(expected);
  });

  it.skipIf(!replayable).each([
    [
      'GitHub feed lags',
      { GH_FEED_STATE: 'different' },
      "the GitHub stable feed is '1.2.2', expected 1.2.3",
    ],
    [
      'release is missing',
      { RELEASE_STATE: 'missing' },
      "release 'desktop-v1.2.3' could not be inspected",
    ],
    [
      'release is not stable',
      { RELEASE_STATE: 'draft' },
      "release 'desktop-v1.2.3' is not a published stable release",
    ],
    [
      'GitHub feed is missing',
      { GH_FEED_STATE: 'missing' },
      "the GitHub stable feed 'desktop-latest' has no readable desktop-latest.json",
    ],
    [
      'OSS mirror lags',
      { OSS_FEED_STATE: 'different' },
      "the OSS mirror feed is '1.2.2', expected 1.2.3",
    ],
    [
      'OSS mirror is unreachable',
      { OSS_FEED_STATE: 'missing' },
      'the OSS mirror feed could not be downloaded',
    ],
  ])('says why %s did not short-circuit', (_name, overrides, reason) => {
    const { output, stdout } = runAlreadyPublishedProbe(overrides);
    expect(output).toBe('already_published=false');
    expect(stdout).toContain('::notice::Already-published check stopped:');
    expect(stdout).toContain(reason);
  });

  it.skipIf(!replayable)('explains a successful short-circuit', () => {
    expect(runAlreadyPublishedProbe().stdout).toContain(
      '::notice::Desktop 1.2.3 is already published; skipping build, publish and sync-oss.',
    );
  });

  it('mirrors only published stable Desktop releases', () => {
    expect(syncWorkflow).not.toContain('pull_request:');
    expect(releaseYaml.concurrency.group).toMatch(/^desktop-release-/);
    // Both flags write the same tag; splitting the group would race them.
    expect(releaseYaml.concurrency.group).not.toContain('inputs.draft');
    expect(releaseYaml.concurrency.group).not.toContain('inputs.clobber');
    const prepare = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'prepare'),
      'Resolve version',
    );
    expect(prepare).toContain("IS_DRAFT: '${{ inputs.draft }}'");
    expect(prepare).toContain("IS_DRY_RUN: '${{ inputs.dry_run }}'");
    expect(prepare).toContain("IS_PRERELEASE: '${{ inputs.prerelease }}'");
    expect(prepare).toContain('Use verify_only for a verification version');
    expect(prepare).toContain(
      'Published stable Desktop versions must use X.Y.Z',
    );
    expect(prepare).toContain(
      'Desktop prereleases must use a SemVer prerelease suffix',
    );

    const syncOss = getWorkflowJob(releaseWorkflow, 'sync-oss');
    expect(syncOss).toContain(
      "if: \"${{ !inputs.verify_only && github.repository == 'QwenLM/qwen-code' && (github.event_name == 'release' || (github.event_name == 'workflow_dispatch' && inputs.dry_run == false && inputs.draft == false && inputs.prerelease == false)) && needs.prepare.outputs.already_published != 'true' }}\"",
    );
    expect(syncOss).toContain("- 'publish'");
    expect(syncOss).toContain("source: 'artifact'");
    expect(syncOss).toContain(
      'follows_release: "${{ github.event_name == \'release\' }}"',
    );
    expect(syncOss).not.toContain('secrets: inherit');
  });

  it('uses OIDC instead of static OSS secrets in the reusable workflow', () => {
    expect(releaseWorkflow).toContain("permissions:\n  contents: 'read'");
    const syncOss = getWorkflowJob(releaseWorkflow, 'sync-oss');
    expect(syncOss).toContain(
      "permissions:\n      actions: 'read'\n      contents: 'read'\n      id-token: 'write'",
    );
    expect(syncWorkflow).toContain(
      'aliyun/configure-aliyun-credentials-action@1e5248c8d5d93a8781ac344a68e19a43341e79e6',
    );
    expect(syncWorkflow).toContain('vars.ALIYUN_OIDC_PROVIDER_ARN');
    expect(syncWorkflow).toContain('vars.ALIYUN_OSS_ROLE_ARN');
    for (const secret of [
      'ALIYUN_OSS_ACCESS_KEY_ID',
      'ALIYUN_OSS_ACCESS_KEY_SECRET',
    ]) {
      expect(syncWorkflow).not.toContain(secret);
      expect(syncOss).not.toContain(secret);
    }
  });

  it('grants the sync-oss permissions in the daily Desktop Checks caller', () => {
    const checkWorkflow = readFileSync(
      '.github/workflows/desktop-packaging-check.yml',
      'utf8',
    );
    // A caller must grant every permission the called workflow's jobs declare,
    // or the run fails to load before any `if` is evaluated.
    expect(checkWorkflow).toContain("actions: 'read'");
    expect(checkWorkflow).toContain("contents: 'write'");
    expect(checkWorkflow).toContain("id-token: 'write'");
    expect(checkWorkflow).toContain("issues: 'write'");
    expect(checkWorkflow).toContain("pull-requests: 'read'");
  });

  it('files and reconciles failure issues only for real Desktop releases', () => {
    const report = releaseYaml.jobs['report-failure'];
    const reconcile = releaseYaml.jobs['reconcile-failure'];
    for (const job of [report, reconcile]) {
      expect(job.if).toContain("github.repository == 'QwenLM/qwen-code'");
      expect(job.if).toContain("github.event_name != 'workflow_call'");
      expect(job.if).toContain(
        "(github.event_name == 'release' || (!inputs.verify_only && inputs.dry_run == false))",
      );
      expect(job.needs).toEqual([
        'prepare',
        'desktop_shell',
        'build_runtime',
        'build',
        'verify_rpm_install',
        'publish',
        'sync-oss',
      ]);
    }
    for (const jobName of [
      'prepare',
      'desktop_shell',
      'build_runtime',
      'build',
      'verify_rpm_install',
      'publish',
      'sync-oss',
    ]) {
      expect(report.if).toContain(`needs.${jobName}.result == 'failure'`);
    }
    expect(reconcile.if).toContain("needs.sync-oss.result == 'success'");
    expect(reconcile.if).toContain(
      "(github.event_name == 'workflow_dispatch' && (inputs.draft == true || inputs.prerelease == true) && needs.sync-oss.result == 'skipped')",
    );
  });

  it('configures the STS session token and authenticates before configuring', () => {
    expect(syncWorkflow).toContain('-t "$ALIBABA_CLOUD_SECURITY_TOKEN"');
    expect(
      syncWorkflow.indexOf("name: 'Authenticate to Aliyun via OIDC'"),
    ).toBeLessThan(
      syncWorkflow.indexOf("name: 'Configure Aliyun OSS credentials'"),
    );
  });

  it('publishes verified versioned assets before advancing the OSS feed', () => {
    const sync = getWorkflowJob(syncWorkflow, 'sync');
    const prepare = getWorkflowStep(sync, 'Verify and prepare mirror assets');
    expect(prepare).toContain(
      '--base-url "${ALIYUN_OSS_PUBLIC_BASE_URL}/desktop/v${VERSION}"',
    );
    // Only the re-mirror path may treat a platform as optional; the artifact
    // path is a fresh build and must fail if a leg did not upload (#12806).
    expect(prepare).toContain("SOURCE: '${{ steps.release.outputs.source }}'");
    expect(prepare).toContain(`if [ "$SOURCE" = 'release' ]; then`);
    expect(prepare).toContain(
      'for suffix in linux-x64-rpm-fedora44 linux-x64-rpm-rhel10; do',
    );
    expect(prepare).toContain(
      'find . -maxdepth 1 -name "*-${suffix}.rpm" -print -quit',
    );
    expect(prepare).toContain(
      'find . -maxdepth 1 -name "*-${suffix}.rpm.sig" -print -quit',
    );
    expect(prepare).toContain(
      'manifest_args=(--allow-missing-platform linux-aarch64 --allow-missing-platform linux-aarch64-deb --allow-missing-platform linux-x86_64-rpm-fedora44 --allow-missing-platform linux-x86_64-rpm-rhel10)',
    );
    // Pin the containment, not only the pieces: hoisting the tolerant
    // assignment into the unconditional declaration above the guard leaves
    // every string above present and the `if` block merely redundant, yet a
    // SOURCE=artifact fresh build whose arm64 leg failed to upload then
    // publishes the mirror feed without linux-aarch64 and exits 0 — #12806
    // again, with this test green.
    expect(prepare).toContain(
      'manifest_args=()\n' +
        `          if [ "$SOURCE" = 'release' ]; then\n` +
        '            manifest_args=(--allow-missing-platform linux-aarch64 --allow-missing-platform linux-aarch64-deb --allow-missing-platform linux-x86_64-rpm-fedora44 --allow-missing-platform linux-x86_64-rpm-rhel10)\n' +
        '          fi',
    );
    // Pin the effect, not only the pieces: the declaration and the `if` guard
    // both survive a refactor that drops the expansion, and an unexpanded array
    // is not an error under `set -u` — the mirror would then die with
    // `found 0` on exactly the path this flag exists for.
    expect(prepare).toMatch(
      /create-desktop-update-manifest\.mjs[\s\S]*?"\$\{manifest_args\[@\]}"/,
    );
    expect(prepare).toContain('sha256sum -- * > SHA256SUMS.txt');

    const upload = getWorkflowStep(
      sync,
      'Upload versioned assets to Aliyun OSS',
    );
    expect(upload).toContain('--prefix "desktop/v${VERSION}"');

    const latest = getWorkflowStep(
      sync,
      'Publish latest manifest to Aliyun OSS',
    );
    expect(latest).toContain("--prefix 'desktop/latest'");
    expect(latest).toContain('dist/desktop/desktop-latest.json');
    expect(latest).not.toContain('.dmg');

    const verifyIndex = sync.indexOf(
      "name: 'Verify versioned assets on Aliyun OSS'",
    );
    expect(verifyIndex).toBeGreaterThan(0);
    expect(verifyIndex).toBeLessThan(
      sync.indexOf("name: 'Publish latest manifest to Aliyun OSS'"),
    );
    expect(
      getWorkflowStep(sync, 'Verify versioned assets on Aliyun OSS'),
    ).toContain('sha256sum -c SHA256SUMS.txt');
    expect(
      getWorkflowStep(sync, 'Verify latest manifest on Aliyun OSS'),
    ).toContain('cmp ');
  });

  it('advances the OSS feed only for the current GitHub stable version', () => {
    const publish = getWorkflowJob(releaseWorkflow, 'publish');
    // The other side of the strictness split. A fresh build must never be able
    // to tolerate a missing leg: an operator unblocking a release by adding the
    // flag here would drop the key from the primary feed while the arm64 asset
    // still ships — #12806 again, with every test green and no step failing.
    const generateManifest = getWorkflowStep(
      publish,
      'Generate checksums and updater manifest',
    );
    expect(generateManifest).toContain('create-desktop-update-manifest.mjs');
    expect(generateManifest).not.toContain('--allow-missing-platform');
    const updateFeed = getWorkflowStep(publish, 'Update stable updater feed');
    expect(updateFeed).toContain('sort -V');
    expect(updateFeed).toContain(
      'Desktop $RELEASE_VERSION will not replace newer stable feed $current',
    );
    // The page notes link to the versioned release; the replay below sets the
    // tag itself, so only this pin notices the binding going missing.
    expect(feedUpdateStep.env.RELEASE_TAG).toBe(
      '${{ needs.prepare.outputs.tag }}',
    );

    const sync = getWorkflowJob(syncWorkflow, 'sync');
    const check = getWorkflowStep(
      sync,
      'Check whether release matches GitHub stable feed',
    );
    expect(check).toContain("gh release download 'desktop-latest'");
    expect(check).toContain("SOURCE: '${{ steps.release.outputs.source }}'");
    expect(check).toContain('elif [ "$SOURCE" = \'artifact\' ]; then');
    expect(check).toContain('sort -V');
    expect(check).toContain('GitHub stable feed is already newer at $actual');
    expect(check).toContain(
      'GitHub stable feed is $actual after publishing Desktop $expected',
    );
    expect(check).toContain('echo \'matches=true\' >> "$GITHUB_OUTPUT"');
    expect(check).toContain('echo \'matches=false\' >> "$GITHUB_OUTPUT"');
    expect(check).toContain(
      'expected="$(jq -r \'.version\' dist/desktop/desktop-latest.json)"',
    );
    expect(check).toContain(
      'actual="$(jq -r \'.version\' "$directory/desktop-latest.json")"',
    );
    expect(
      getWorkflowStep(sync, 'Publish latest manifest to Aliyun OSS'),
    ).toContain('if: "${{ steps.latest.outputs.matches == \'true\' }}"');
    expect(
      getWorkflowStep(sync, 'Verify latest manifest on Aliyun OSS'),
    ).toContain('if: "${{ steps.latest.outputs.matches == \'true\' }}"');
  });

  const feedPageTitle = 'Qwen Code Desktop latest (v1.2.3)';
  const feedPageNotes = expect.stringContaining(
    'https://github.com/QwenLM/qwen-code/releases/tag/desktop-v1.2.3',
  );
  const advanceCalls = [
    ['release', 'view', 'desktop-latest'],
    [
      'release',
      'download',
      'desktop-latest',
      '--dir',
      expect.any(String),
      '--pattern',
      'desktop-latest.json',
    ],
    [
      'release',
      'upload',
      'desktop-latest',
      'release-assets/desktop-latest.json',
      '--clobber',
    ],
    [
      'release',
      'edit',
      'desktop-latest',
      '--title',
      feedPageTitle,
      '--notes',
      feedPageNotes,
      '--latest=false',
    ],
  ];

  it.skipIf(!replayable).each([
    ['an older feed', '1.2.2'],
    ['a same-version rerun', '1.2.3'],
  ])('rewrites the feed page text after advancing %s', (_name, feedVersion) => {
    expect(runFeedUpdate({ FEED_VERSION: feedVersion }).calls).toEqual(
      advanceCalls,
    );
  });

  it.skipIf(!replayable)(
    'leaves a newer feed and its page text untouched',
    () => {
      const { calls, stdout } = runFeedUpdate({ FEED_VERSION: '1.2.4' });
      expect(calls).toEqual(advanceCalls.slice(0, 2));
      expect(stdout).toContain('will not replace newer stable feed 1.2.4');
    },
  );

  it.skipIf(!replayable)(
    'warns instead of failing when only the page text update fails',
    () => {
      const { calls, stdout } = runFeedUpdate({
        EDIT_FAILS: 'true',
        FEED_VERSION: '1.2.2',
      });
      expect(calls).toEqual(advanceCalls);
      expect(stdout).toContain('::warning::');
    },
  );

  it.skipIf(!replayable)(
    'creates a missing feed with the same page text',
    () => {
      expect(runFeedUpdate({ FEED_VERSION: 'missing' }).calls).toEqual([
        ['release', 'view', 'desktop-latest'],
        [
          'release',
          'create',
          'desktop-latest',
          'release-assets/desktop-latest.json',
          '--title',
          feedPageTitle,
          '--notes',
          feedPageNotes,
          '--latest=false',
        ],
      ]);
    },
  );

  it('sync workflow validates stable-only releases in the reusable job', () => {
    expect(syncWorkflow).not.toContain('pull_request:');
    const sync = getWorkflowJob(syncWorkflow, 'sync');
    const resolve = getWorkflowStep(sync, 'Resolve release');
    expect(resolve).toContain('^[0-9]+\\.[0-9]+\\.[0-9]+$');
    expect(resolve).toContain("!= 'artifact'");
    expect(resolve).toContain("!= 'release'");
    expect(getWorkflowStep(sync, 'Download GitHub release assets')).toContain(
      '.isDraft == false and .isPrerelease == false',
    );
  });

  it('keeps the workflow default aligned with the shipped updater endpoint', () => {
    expect(updateFeedUrls.length).toBeGreaterThan(0);
    expect(syncWorkflow).toContain(new URL(updateFeedUrls[0]).origin);
  });

  it('admits the release path in the reusable sync job gate', () => {
    const sync = getWorkflowJob(syncWorkflow, 'sync');
    expect(sync).toContain(
      "if: \"${{ github.repository == 'QwenLM/qwen-code' && (github.ref == 'refs/heads/main' || inputs.follows_release) }}\"",
    );
    expect(syncWorkflow).toContain(
      "      follows_release:\n        default: false\n        type: 'boolean'",
    );
    expect(syncWorkflow).not.toContain(
      '      follows_release:\n        required: true',
    );
  });

  it('resolves the release tag parent before the main ancestry check', () => {
    const source = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'prepare'),
      'Resolve Qwen Code source',
    );
    expect(source).toContain(
      'if [ "$GITHUB_REF_NAME" != \'main\' ] && [ "$GITHUB_EVENT_NAME" != \'release\' ]; then',
    );
    expect(source).toContain(
      '::error::Published desktop releases must run from main or follow a published release.',
    );
    expect(source).toContain('ancestor="$sha"');
    expect(source).toContain('if [ "$GITHUB_EVENT_NAME" = \'release\' ]; then');
    expect(source).toContain('ancestor="$(git rev-parse "${sha}^")"');
    expect(source).toContain(
      'git merge-base --is-ancestor "$ancestor" refs/remotes/origin/main',
    );
    expect(
      source.indexOf('ancestor="$(git rev-parse "${sha}^")"'),
    ).toBeGreaterThan(source.indexOf('ancestor="$sha"'));
    expect(
      source.indexOf('ancestor="$(git rev-parse "${sha}^")"'),
    ).toBeLessThan(source.indexOf('git merge-base --is-ancestor "$ancestor"'));
    expect(source).toContain('sha="$(git rev-parse FETCH_HEAD)"');
    expect(source).toContain('echo "sha=$sha" >> "$GITHUB_OUTPUT"');
    expect(source).not.toContain('sha="$ancestor"');
  });

  it('puts the feed-clobbering publish behind the deployment gate', () => {
    const publish = getWorkflowJob(releaseWorkflow, 'publish');
    expect(publish).toContain("environment:\n      name: 'production-release'");
  });

  it('publishes Desktop releases and stable feed with the CI bot PAT', () => {
    const createStep = releaseYaml.jobs.publish.steps.find(
      ({ name }) => name === 'Create GitHub release',
    );
    expect(createStep.env.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
    expect(feedUpdateStep.env.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
  });
});

describe('Desktop release event', () => {
  it('limits the signing environment to official builds outside dry runs', () => {
    const { prepare, build_dry_run: dryRun, build } = releaseYaml.jobs;
    const key = prepare.steps.find((step) => step.id === 'rpm_key');
    expect(key.if).toBe(
      "github.repository == 'QwenLM/qwen-code' && (github.event_name == 'release' || inputs.dry_run == false)",
    );
    expect(key.run).toContain('packages/desktop/RPM-GPG-KEY-Qwen-Code');
    expect(dryRun.environment).toBeUndefined();
    expect(build.environment).toEqual({
      name: 'production-release',
      deployment: false,
    });
    const scope =
      "matrix.rpm == 'true' && needs.prepare.outputs.rpm_public_key != ''";
    const installers = build.steps.find((step) => step.id === 'installers');
    for (const secret of [
      'TAURI_SIGNING_RPM_KEY',
      'TAURI_SIGNING_RPM_KEY_PASSPHRASE',
    ]) {
      expect(installers.env[secret]).toBe(
        `\${{ ${scope} && secrets.${secret} || '' }}`,
      );
    }
    expect(installers.run).toContain(
      'unset TAURI_SIGNING_RPM_KEY TAURI_SIGNING_RPM_KEY_PASSPHRASE',
    );
  });

  it('checks the embedded RPM signature on every leg that signs', () => {
    const { build } = releaseYaml.jobs;
    const installers = build.steps.find((step) => step.id === 'installers');
    expect(installers.run).toContain(
      `else\n  echo 'rpm_signing=true' >> "$GITHUB_OUTPUT"\nfi`,
    );
    const whenSigned =
      "if [ '${{ steps.installers.outputs.rpm_signing }}' = 'true' ]; then";
    const runtimes = build.steps.find(
      (step) => step.name === 'Verify Linux installer runtimes',
    );
    expect(runtimes.run).toContain(whenSigned);
    expect(runtimes.run).toContain(
      'rpmkeys --dbpath "$keydb" --define "_pkgverify_level all" --checksig',
    );
    const collect = build.steps.find(
      (step) => step.name === 'Collect artifacts',
    );
    expect(collect.run).toContain(whenSigned);
    expect(collect.run).toContain(
      'cp "$RUNNER_TEMP/RPM-GPG-KEY-Qwen-Code" "$destination/"',
    );
  });

  it('compiles the RPM application before exposing signing credentials to the bundler', () => {
    const { steps } = releaseYaml.jobs.build;
    const compile = steps.find((step) => step.run?.includes('--no-bundle'));
    const bundle = steps.find((step) => step.id === 'installers');
    expect(compile.if).toBe(
      "matrix.rpm == 'true' && (github.event_name == 'release' || inputs.dry_run == false)",
    );
    expect(steps.indexOf(compile)).toBeLessThan(steps.indexOf(bundle));
    expect(compile.run).toContain('tauri build --ci --no-bundle --no-sign');
    expect(JSON.stringify(compile)).not.toContain('secrets.');
    expect(bundle.run).toContain(
      `elif [ '\${{ matrix.rpm }}' = 'true' ] && [ "$DRY_RUN" != 'true' ]; then\n` +
        '  ./node_modules/.bin/tauri bundle --ci "${args[@]}"',
    );
  });

  it('restricts signed verification to a manual main snapshot', () => {
    const { on, jobs } = releaseYaml;
    expect(on.workflow_dispatch.inputs.verify_only.default).toBe(false);
    expect(on.workflow_call.inputs).not.toHaveProperty('verify_only');
    const guard = jobs.prepare.steps.find((step) => step.env?.ALLOWED);
    expect(guard.if).toBe('inputs.verify_only');
    expect(guard.env.ALLOWED).toBe(
      "${{ github.event_name == 'workflow_dispatch' && github.repository == 'QwenLM/qwen-code' && github.ref == 'refs/heads/main' && inputs.qwen_code_ref == 'main' && !inputs.dry_run && inputs.draft && inputs.prerelease && !inputs.clobber && !inputs.electron_bridge }}",
    );
    const source = jobs.prepare.steps.find((step) => step.id === 'source');
    expect(source.env.VERIFY_ONLY).toBe('${{ inputs.verify_only }}');
    expect(source.run).toContain('INPUT_REF="$GITHUB_SHA"');
  });

  it.skipIf(process.platform === 'win32')(
    'stops official RPM packaging without signing credentials',
    () => {
      const step = releaseYaml.jobs.build.steps.find(
        (step) => step.id === 'installers',
      );
      const script = step.run
        .replaceAll('${{ matrix.rpm }}', 'true')
        .replaceAll(/\$\{\{ .*? \}\}/g, '');
      const result = spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          RUNNER_OS: 'Linux',
          GITHUB_WORKSPACE: process.cwd(),
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          DRY_RUN: 'false',
          TAURI_SIGNING_RPM_KEY: '',
          TAURI_SIGNING_RPM_KEY_PASSPHRASE: '',
        },
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('RPM signing requires both');
    },
  );

  it('keeps signed verification packages off Actions and out of release jobs', () => {
    const { build, verify_manifest: manifest } = releaseYaml.jobs;
    const uploads = build.steps.filter((step) =>
      step.uses?.startsWith('actions/upload-artifact@'),
    );
    expect(uploads).toHaveLength(3);
    const metadata = uploads.find((step) => step.if === 'inputs.verify_only');
    expect(metadata.with).toMatchObject({
      path: '${{ runner.temp }}/verified-updates/*',
      'if-no-files-found': 'error',
      'retention-days': 1,
    });
    const releaseUploads = uploads.filter((step) => step !== metadata);
    expect(releaseUploads).toHaveLength(2);
    for (const upload of releaseUploads) {
      expect(upload.if).toContain('!inputs.verify_only');
    }
    const verifier = build.steps.find((step) =>
      step.run?.includes('verify-desktop-updater.mjs'),
    );
    expect(verifier.if).toBe('inputs.verify_only');
    expect(build.steps.indexOf(verifier)).toBeLessThan(
      build.steps.indexOf(metadata),
    );
    expect(manifest.if).toBe('${{ inputs.verify_only }}');
    expect(manifest.needs).toEqual(['prepare', 'desktop_shell', 'build']);
    expect(manifest.permissions).toBeUndefined();
    expect(manifest.steps.at(-1).run).toContain(
      'create-desktop-update-manifest',
    );
    expect(manifest.steps.at(-1).run).not.toContain('--allow-missing');
    expect(manifest.steps.at(-1).run).toContain('.platforms | length == 9');
  });

  it('installs historical Qwen Code refs with their available lockfile', () => {
    const install = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'build_runtime'),
      'Install Qwen Code dependencies',
    );
    expect(install).toContain("shell: 'bash'");
    expect(install).toContain('if [ -f pnpm-lock.yaml ]');
    expect(install).toContain(
      'corepack pnpm install --frozen-lockfile --prefer-offline',
    );
    expect(install).toContain('npm ci --no-audit --progress=false');
  });

  it('gates automatic publishing like the VS Code release workflow', () => {
    expect(releaseWorkflow).toContain("release:\n    types: ['published']");
    const prepare = getWorkflowJob(releaseWorkflow, 'prepare');
    expect(prepare).toContain(
      "github.event_name != 'release' ||\n" +
        '        (\n' +
        "          github.repository == 'QwenLM/qwen-code' &&\n" +
        "          vars.RELEASE_DESKTOP_SYNC_PUBLISH == 'true' &&\n" +
        "          startsWith(github.event.release.tag_name, 'v') &&\n" +
        '          github.event.release.prerelease == false',
    );
    expect(prepare).toContain(
      "INPUT_VERSION: '${{ github.event.release.tag_name || inputs.version }}'",
    );
    expect(prepare).toContain(
      "INPUT_REF: '${{ github.event.release.tag_name || inputs.qwen_code_ref }}'",
    );
    expect(releaseWorkflow).not.toContain(
      '      follows_release:\n        default:',
    );
    expect(prepare).toContain('$GITHUB_EVENT_NAME');
    expect(prepare).toContain('if [ "$IS_DRY_RUN" != \'true\' ]; then');
    expect(getWorkflowJob(releaseWorkflow, 'build')).toContain(
      "github.event_name == 'release' || inputs.dry_run == false",
    );
    expect(getWorkflowJob(releaseWorkflow, 'publish')).toContain(
      "github.event_name == 'release' || inputs.dry_run == false",
    );
    expect(getWorkflowJob(releaseWorkflow, 'sync-oss')).toContain(
      'follows_release: "${{ github.event_name == \'release\' }}"',
    );
  });
});
