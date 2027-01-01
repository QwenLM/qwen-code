/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Shared driver for .github/scripts/run-release-docker-integration.sh, split out
// of release-workflow.test.js so the disk-sampling cases can live in
// release-workflow.docker-disk-sampling.test.js without a second stub copy.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dockerIntegrationScriptAbsolutePath = join(
  process.cwd(),
  '.github/scripts/run-release-docker-integration.sh',
);

// Drives the extracted script against stub git/node/docker/npm/npx
// binaries so the reclaim-and-gate contract is pinned by execution, not
// just text. `timeout` (coreutils) and `flock` are stubbed too because
// stock macOS ships neither, and the lock protocol only runs on the
// self-hosted path.
export const runDockerIntegrationScript = ({
  gateExit = '0',
  imagePresent = false,
  runnerEnvironment = 'github-hosted',
  pruneFails = false,
  imagePruneFails = false,
  dockerInfoFails = false,
  dockerRootMissing = false,
  helperAbsent = false,
  ambientDiskFloorKb,
  ambientDiskFloorInodes,
  dockerFloorKb,
  dockerFloorInodes,
  dockerPostFloorKb,
  postGateExit,
  inspectTimesOut = false,
  buildFails = false,
  suiteFailures = 0,
  failSuite = 'cli',
  suiteSeconds = 0,
  retrySuiteSeconds = suiteSeconds,
  preLoopSeconds = 0,
  postGateFailAt = 2,
  dockerPsFails = false,
  dockerPsIds = '',
  aptMirror = '',
  aptDefaultRate,
  aptAliyunRate,
  aptTunaRate,
  extraEnv = {},
  sampleDisk = false,
} = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'release-docker-integration-'));
  const bin = join(directory, 'bin');
  const dockerRoot = join(directory, 'docker-root');
  const samplesPath = join(directory, 'disk-samples.log');
  const callsLog = join(directory, 'calls.log');
  mkdirSync(bin);
  if (!dockerRootMissing) {
    mkdirSync(dockerRoot);
  }
  mkdirSync(join(directory, '.github', 'scripts'), { recursive: true });
  writeFileSync(callsLog, '');
  const stub = (name, body) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('git', 'echo 0123456789abcdef0123456789abcdef01234567');
  stub('node', 'echo ghcr.io/qwenlm/qwen-code:0.0.0-test');
  // Virtual clock: each stubbed vitest run advances it by
  // STUB_SUITE_SECONDS so a case can model an attempt's duration without
  // wall-clock waits.
  stub(
    'date',
    `offset=0
if [ -f "$CALLS_LOG.clock" ]; then offset=$(cat "$CALLS_LOG.clock"); fi
echo $(( \${STUB_DATE_START:-1000000} + offset ))`,
  );
  stub('timeout', 'shift; exec "$@"');
  stub('flock', `printf 'flock %s\\n' "$*" >> "$CALLS_LOG"`);
  stub(
    'docker',
    `printf 'docker %s\\n' "$*" >> "$CALLS_LOG"
if [ "$1" = 'ps' ] && [ "$DOCKER_PS_FAILS" = '1' ]; then
  echo 'ERROR: cannot connect to the Docker daemon' >&2
  exit 1
fi
if [ "$1" = 'ps' ] && [ -n "$DOCKER_PS_IDS" ]; then
  printf '%s\n' "$DOCKER_PS_IDS"
  exit 0
fi
if [ "$1" = 'image' ] && [ "$2" = 'inspect' ]; then
  if [ "$3" = '--format' ]; then
    echo sha256:fakeimageid
    exit 0
  fi
  # The stubbed timeout passes the child's status through, so a 124 here
  # stands in for the probe hitting its bound.
  if [ "$INSPECT_TIMES_OUT" = '1' ]; then
    exit 124
  fi
  if [ "$IMAGE_PRESENT" = '1' ]; then
    exit 0
  fi
  exit 1
fi
if [ "$1" = 'image' ] && [ "$2" = 'prune' ] && [ "$IMAGE_PRUNE_FAILS" = '1' ]; then
  echo 'ERROR: failed to prune images' >&2
  exit 1
fi
if [ "$1" = 'builder' ] && [ "$2" = 'prune' ] && [ "$PRUNE_FAILS" = '1' ]; then
  echo 'ERROR: failed to prune build cache' >&2
  exit 1
fi
if [ "$1" = 'info' ]; then
  # Answer only the exact expression the gate depends on, so a template typo
  # drops the gate from this suite instead of silently disabling it in CI.
  if [ "$DOCKER_INFO_FAILS" != '1' ] && [ "$2" = '--format' ] && [ "$3" = '{{.DockerRootDir}}' ]; then
    # DOCKER_INFO_FAIL_TIMES models a transient outage; the call log this stub
    # already writes counts prior lookups, so no extra state file is needed.
    if [ "$(grep -c '^docker info' "$CALLS_LOG")" -le "\${DOCKER_INFO_FAIL_TIMES:-0}" ]; then
      exit 1
    fi
    echo "$DOCKER_ROOT_DIR"
    exit 0
  fi
  exit 1
fi
exit 0`,
  );
  stub(
    'npm',
    `printf 'npm %s flags=%s\\n' "$*" "\${BUILD_SANDBOX_FLAGS:-}" >> "$CALLS_LOG"
offset=0
if [ -f "$CALLS_LOG.clock" ]; then offset=$(cat "$CALLS_LOG.clock"); fi
printf '%s' "$(( offset + \${BUILD_SECONDS:-0} ))" > "$CALLS_LOG.clock"
if [ "$BUILD_FAILS" = '1' ] && [ "$1" = 'run' ] && [ "$2" = 'build:sandbox' ]; then
  exit 1
fi`,
  );
  stub(
    'npx',
    `printf 'npx %s\\n' "$*" >> "$CALLS_LOG"
suite=cli
case "$*" in
  *" interactive") suite=interactive ;;
esac
attempts_file="$CALLS_LOG.npx-\${suite}-attempts"
attempts=0
if [ -f "$attempts_file" ]; then attempts=$(cat "$attempts_file"); fi
attempts=$((attempts + 1))
printf '%s' "$attempts" > "$attempts_file"
seconds=\${STUB_SUITE_SECONDS:-0}
if [ "$attempts" -gt 1 ]; then seconds=\${RETRY_SUITE_SECONDS:-$seconds}; fi
offset=0
if [ -f "$CALLS_LOG.clock" ]; then offset=$(cat "$CALLS_LOG.clock"); fi
printf '%s' "$(( offset + seconds ))" > "$CALLS_LOG.clock"
if [ -n "$RELEASE_DOCKER_DISK_SAMPLES" ] && [ "$suite" = interactive ]; then
  # Keep Vitest active until a periodic sample arrives, not just the startup sample.
  for i in $(seq 1 75); do
    [ "$(grep -c '^DFSAMPLE ' "$RELEASE_DOCKER_DISK_SAMPLES" 2>/dev/null)" -ge 2 ] 2>/dev/null && break
    sleep 0.2
  done
fi
if [ "\${SUITE_FAILURES:-0}" -gt 0 ] && [ "$suite" = "$FAIL_SUITE" ] && [ "$attempts" -le "$SUITE_FAILURES" ]; then
  exit 1
fi`,
  );
  // Deterministic stand-in for the probe's range reads so the suite stays
  // hermetic (#16278 R1-1): answer the -w '%{http_code} %{speed_download}'
  // projection per URL, default slow + one fast mirror.
  stub(
    'curl',
    `for url; do :; done
case "$url" in
  *deb.debian.org*) printf '206 %s' "\${CURL_DEFAULT_RATE:-10000}" ;;
  *mirrors.aliyun.com*) printf '206 %s' "\${CURL_ALIYUN_RATE:-5000000}" ;;
  *mirrors.tuna.tsinghua.edu.cn*) printf '206 %s' "\${CURL_TUNA_RATE:-0}" ;;
  *mirrors.cloud.aliyuncs.com*) printf '000 0' ;;
  *) printf '000 0' ;;
esac`,
  );
  if (!helperAbsent) {
    // Both checkpoints share this stub: count invocations so a case can
    // fail the pre-vitest gate while the pre-build gate passes.
    writeFileSync(
      join(directory, '.github', 'scripts', 'check-disk-floor.sh'),
      '#!/bin/sh\n' +
        'count_file="$CALLS_LOG.gate-count"\n' +
        'count=0\n' +
        'if [ -f "$count_file" ]; then count=$(cat "$count_file"); fi\n' +
        'count=$((count + 1))\n' +
        'printf \'%s\' "$count" > "$count_file"\n' +
        'printf \'disk-floor %s floor=%s inodes=%s\\n\' "$*" "${DISK_FLOOR_MIN_FREE_KB:-unset}" "${DISK_FLOOR_MIN_FREE_INODES:-unset}" >> "$CALLS_LOG"\n' +
        'if [ "$count" -ge "${POST_GATE_FAIL_AT:-2}" ] && [ -n "${POST_GATE_EXIT:-}" ]; then\n' +
        '  exit "$POST_GATE_EXIT"\n' +
        'fi\n' +
        'exit "${GATE_EXIT:-0}"\n',
      { mode: 0o755 },
    );
  }
  try {
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: directory,
      RUNNER_ENVIRONMENT: runnerEnvironment,
      RELEASE_CONTAINER_OWNER: 'test-owner',
      CALLS_LOG: callsLog,
      DOCKER_ROOT_DIR: dockerRoot,
      IMAGE_PRESENT: imagePresent ? '1' : '0',
      INSPECT_TIMES_OUT: inspectTimesOut ? '1' : '0',
      GATE_EXIT: gateExit,
      PRUNE_FAILS: pruneFails ? '1' : '0',
      IMAGE_PRUNE_FAILS: imagePruneFails ? '1' : '0',
      DOCKER_INFO_FAILS: dockerInfoFails ? '1' : '0',
      BUILD_SANDBOX_FLAGS: '--label org.qwen-code.ci.sandbox=true',
      BUILD_FAILS: buildFails ? '1' : '0',
      SUITE_FAILURES: String(suiteFailures),
      FAIL_SUITE: failSuite,
      STUB_DATE_START: '1000000',
      STUB_SUITE_SECONDS: String(suiteSeconds),
      RETRY_SUITE_SECONDS: String(retrySuiteSeconds),
      BUILD_SECONDS: String(preLoopSeconds),
      POST_GATE_FAIL_AT: String(postGateFailAt),
      DOCKER_PS_FAILS: dockerPsFails ? '1' : '0',
      DOCKER_PS_IDS: dockerPsIds,
      APT_MIRROR: aptMirror,
      CURL_DEFAULT_RATE: String(aptDefaultRate ?? 10000),
      CURL_ALIYUN_RATE: String(aptAliyunRate ?? 5000000),
      CURL_TUNA_RATE: String(aptTunaRate ?? 0),
      RUNNER_TEMP: directory,
      RELEASE_DOCKER_DISK_SAMPLES: sampleDisk ? samplesPath : '',
    };
    // The floor and network knobs come from the test, never the ambient
    // environment: the suite's verdict must not depend on the env of whoever
    // runs it (for example a self-hosted ECS runner with proxy/mirror vars).
    delete env.DISK_FLOOR_MIN_FREE_KB;
    delete env.DISK_FLOOR_MIN_FREE_INODES;
    delete env.DISK_FLOOR_DOCKER_MIN_FREE_KB;
    delete env.DISK_FLOOR_DOCKER_MIN_FREE_INODES;
    delete env.DISK_FLOOR_DOCKER_POST_MIN_FREE_KB;
    delete env.POST_GATE_EXIT;
    delete env.NPM_CONFIG_REGISTRY;
    delete env.npm_config_registry;
    delete env.COREPACK_NPM_REGISTRY;
    delete env.HTTP_PROXY;
    delete env.http_proxy;
    delete env.HTTPS_PROXY;
    delete env.https_proxy;
    delete env.NO_PROXY;
    delete env.no_proxy;
    Object.assign(env, extraEnv);
    if (ambientDiskFloorKb !== undefined) {
      env.DISK_FLOOR_MIN_FREE_KB = ambientDiskFloorKb;
    }
    if (ambientDiskFloorInodes !== undefined) {
      env.DISK_FLOOR_MIN_FREE_INODES = ambientDiskFloorInodes;
    }
    if (dockerFloorKb !== undefined) {
      env.DISK_FLOOR_DOCKER_MIN_FREE_KB = dockerFloorKb;
    }
    if (dockerFloorInodes !== undefined) {
      env.DISK_FLOOR_DOCKER_MIN_FREE_INODES = dockerFloorInodes;
    }
    if (dockerPostFloorKb !== undefined) {
      env.DISK_FLOOR_DOCKER_POST_MIN_FREE_KB = dockerPostFloorKb;
    }
    if (postGateExit !== undefined) {
      env.POST_GATE_EXIT = postGateExit;
    }
    const result = spawnSync('bash', [dockerIntegrationScriptAbsolutePath], {
      cwd: directory,
      encoding: 'utf8',
      env,
    });
    const clockPath = `${callsLog}.clock`;
    const modelledSeconds = existsSync(clockPath)
      ? Number(readFileSync(clockPath, 'utf8'))
      : 0;
    return {
      result,
      calls: readFileSync(callsLog, 'utf8'),
      dockerRoot,
      runnerTemp: directory,
      samples: existsSync(samplesPath) ? readFileSync(samplesPath, 'utf8') : '',
      modelledSeconds,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};
