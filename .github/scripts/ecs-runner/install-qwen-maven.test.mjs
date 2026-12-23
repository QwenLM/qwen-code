import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(scriptDir, '../../..');
const installScript = join(scriptDir, 'install-qwen-maven.sh');
const sdkJavaWorkflowPath = join(repoRoot, '.github/workflows/sdk-java.yml');
const referenceWorkflowPath = join(
  repoRoot,
  '.github/workflows/release-managed-agent-reference.yml',
);
const ciWorkflowPath = join(repoRoot, '.github/workflows/ci.yml');

const TEST_VERSION = '3.9.11';

function buildFixtureArchive(workDir, version = TEST_VERSION) {
  const srcRoot = join(workDir, `apache-maven-${version}`);
  mkdirSync(join(srcRoot, 'bin'), { recursive: true });
  mkdirSync(join(srcRoot, 'lib'), { recursive: true });
  writeFileSync(
    join(srcRoot, 'bin', 'mvn'),
    `#!/usr/bin/env bash\necho "Apache Maven ${version}"\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(srcRoot, 'lib', `maven-core-${version}.jar`),
    'fixture-jar-bytes',
  );
  const archive = join(workDir, `apache-maven-${version}-bin.tar.gz`);
  const tar = spawnSync(
    'tar',
    ['-czf', archive, '-C', workDir, `apache-maven-${version}`],
    { encoding: 'utf8' },
  );
  assert.equal(tar.status, 0, tar.stderr);
  const sha512 = createHash('sha512')
    .update(readFileSync(archive))
    .digest('hex');
  return { archive, sha512 };
}

function makeHarness({
  curlBehavior = 'intranet-ok',
  stubUid,
  withJava = false,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qwen-maven-test-'));
  const bin = join(dir, 'bin');
  const fixtureDir = join(dir, 'fixture');
  const prefixRoot = join(dir, 'opt-maven');
  const runnerTemp = join(dir, 'runner-temp');
  const home = join(dir, 'home');
  const githubPath = join(dir, 'github-path');
  const callsFile = join(dir, 'calls');
  mkdirSync(bin);
  mkdirSync(fixtureDir);
  mkdirSync(runnerTemp);
  mkdirSync(home);
  writeFileSync(githubPath, '');

  const { archive, sha512 } = buildFixtureArchive(fixtureDir);
  const badArchive = join(dir, 'bad.tar.gz');
  writeFileSync(badArchive, 'not-a-valid-maven-tarball');

  const writeStub = (name, body) =>
    writeFileSync(join(bin, name), body, { mode: 0o755 });

  writeStub(
    'curl',
    `#!/usr/bin/env bash
set -euo pipefail
out=''
url=''
prev=''
for arg in "$@"; do
  if [ "$prev" = '-o' ]; then
    out="$arg"
    prev=''
    continue
  fi
  case "$arg" in
    -o) prev='-o' ;;
    http://*|https://*) url="$arg" ;;
  esac
done
printf 'curl %s\\n' "$url" >> "$TEST_CALLS_FILE"
case "$TEST_CURL_BEHAVIOR" in
  intranet-ok)
    if [[ "$url" == http://mirrors.cloud.aliyuncs.com/* ]]; then
      cp -- "$TEST_GOOD_ARCHIVE" "$out"
      exit 0
    fi
    exit 22
    ;;
  intranet-corrupt-aliyun-ok)
    if [[ "$url" == http://mirrors.cloud.aliyuncs.com/* ]]; then
      cp -- "$TEST_BAD_ARCHIVE" "$out"
      exit 0
    fi
    if [[ "$url" == https://maven.aliyun.com/* ]]; then
      cp -- "$TEST_GOOD_ARCHIVE" "$out"
      exit 0
    fi
    exit 22
    ;;
  central-only-ok)
    if [[ "$url" == https://repo.maven.apache.org/* ]]; then
      cp -- "$TEST_GOOD_ARCHIVE" "$out"
      exit 0
    fi
    exit 22
    ;;
  all-corrupt)
    cp -- "$TEST_BAD_ARCHIVE" "$out"
    exit 0
    ;;
  all-fail)
    exit 22
    ;;
  *)
    echo "unexpected TEST_CURL_BEHAVIOR=$TEST_CURL_BEHAVIOR" >&2
    exit 99
    ;;
esac
`,
  );

  if (stubUid !== undefined) {
    writeStub(
      'id',
      `#!/usr/bin/env bash
if [ "\${1:-}" = '-u' ]; then
  echo '${stubUid}'
  exit 0
fi
exec /usr/bin/id "$@"
`,
    );
  }

  if (withJava) {
    writeStub('java', '#!/usr/bin/env bash\necho "openjdk 21"\n');
  }

  // Keep PATH minimal so the host's own java (if any) does not leak into
  // --check tests unless withJava is requested.
  const basePath = withJava
    ? `${bin}:${process.env.PATH}`
    : `${bin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;

  const env = {
    ...process.env,
    PATH: basePath,
    HOME: home,
    RUNNER_TEMP: runnerTemp,
    GITHUB_PATH: githubPath,
    MAVEN_VERSION: TEST_VERSION,
    MAVEN_SHA512: sha512,
    MAVEN_PREFIX_ROOT: prefixRoot,
    MAVEN_PREINSTALL_DIR: join(prefixRoot, TEST_VERSION),
    QWEN_MAVEN_INSTALL_TEST_ALLOW_NON_ROOT: '1',
    TEST_CALLS_FILE: callsFile,
    TEST_CURL_BEHAVIOR: curlBehavior,
    TEST_GOOD_ARCHIVE: archive,
    TEST_BAD_ARCHIVE: badArchive,
  };
  if (!withJava) {
    delete env.JAVA_HOME;
  }

  return {
    dir,
    prefixRoot,
    runnerTemp,
    home,
    githubPath,
    callsFile,
    archive,
    sha512,
    env,
    readCalls() {
      return existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : '';
    },
    cleanup() {
      const dest = join(prefixRoot, TEST_VERSION);
      for (const rel of ['', 'bin', 'bin/mvn', '.sha512', 'lib']) {
        const p = rel ? join(dest, rel) : dest;
        try {
          chmodSync(p, 0o755);
        } catch {
          // ignore missing paths during cleanup
        }
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function runBashFile(scriptPath, args, env) {
  return spawnSync('bash', [scriptPath, ...args], {
    env,
    encoding: 'utf8',
  });
}

function extractWorkflowMavenStep() {
  const workflow = readFileSync(sdkJavaWorkflowPath, 'utf8');
  const match = workflow.match(
    /- name: 'Set up Maven \(self-hosted\)'\n {8}if: "[^"]+"\n {8}run: &sdk_java_setup_pool_maven_run \|-\n([\s\S]*?)\n\n {6}- name:/,
  );
  assert.ok(
    match,
    'Set up Maven (self-hosted) anchor must exist in sdk-java.yml',
  );
  return match[1].replace(/^ {10}/gm, '');
}

function runWorkflowMavenStep(harness, extraEnv = {}) {
  const stepScript = join(harness.dir, 'workflow-maven-step.sh');
  writeFileSync(stepScript, extractWorkflowMavenStep(), { mode: 0o755 });
  const started = Date.now();
  const result = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-eo', 'pipefail', stepScript],
    {
      env: { ...harness.env, ...extraEnv },
      encoding: 'utf8',
    },
  );
  return { ...result, elapsedMs: Date.now() - started };
}

function lockDownPreinstalledForNonRoot(dest) {
  chmodSync(join(dest, 'bin', 'mvn'), 0o555);
  chmodSync(join(dest, '.sha512'), 0o444);
  chmodSync(join(dest, 'bin'), 0o555);
  chmodSync(dest, 0o555);
}

test('install-qwen-maven.sh pins the same MAVEN_VERSION and MAVEN_SHA512 as sdk-java.yml and reference workflow', () => {
  const script = readFileSync(installScript, 'utf8');
  const sdkJava = readFileSync(sdkJavaWorkflowPath, 'utf8');
  const reference = readFileSync(referenceWorkflowPath, 'utf8');

  const scriptVer = script.match(
    /MAVEN_VERSION="\$\{MAVEN_VERSION:-([^}]+)\}"/,
  );
  const scriptSha = script.match(
    /MAVEN_SHA512="\$\{MAVEN_SHA512:-([0-9a-f]{128})\}"/,
  );
  const wfVer = sdkJava.match(/^\s+MAVEN_VERSION:\s*'([^']+)'/m);
  const wfSha = sdkJava.match(/^\s+MAVEN_SHA512:\s*'([0-9a-f]{128})'/m);

  assert.ok(
    scriptVer && scriptSha,
    'installer must define default version and SHA-512',
  );
  assert.ok(
    wfVer && wfSha,
    'sdk-java.yml must define MAVEN_VERSION and MAVEN_SHA512',
  );
  assert.equal(scriptVer[1], wfVer[1]);
  assert.equal(scriptSha[1], wfSha[1]);
  assert.match(reference, new RegExp(`MAVEN_VERSION:\\s*'${wfVer[1]}'`));
  assert.match(reference, new RegExp(`MAVEN_SHA512:\\s*'${wfSha[1]}'`));
});

test('registers install-qwen-maven.test.mjs in both HELPER_TESTS lists in ci.yml', () => {
  const ci = readFileSync(ciWorkflowPath, 'utf8');
  const suite = '.github/scripts/ecs-runner/install-qwen-maven.test.mjs';
  for (const key of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
    const line = ci.match(new RegExp(`^\\s+${key}:\\s*'([^']+)'`, 'm'));
    assert.ok(line, `${key} must be present in ci.yml`);
    assert.ok(
      line[1].split(/\s+/).includes(suite),
      `${suite} must be listed in ${key}`,
    );
  }
});

test('installer refuses to run as non-root without test seam and rejects bad args', () => {
  const h = makeHarness({ stubUid: '1000' });
  try {
    const nonRoot = runBashFile(installScript, [], {
      ...h.env,
      QWEN_MAVEN_INSTALL_TEST_ALLOW_NON_ROOT: '0',
    });
    assert.equal(nonRoot.status, 1);
    assert.match(nonRoot.stderr, /as root/);

    const badArg = runBashFile(installScript, ['--unknown'], h.env);
    assert.equal(badArg.status, 2);
    assert.match(badArg.stderr, /Unknown argument/);
  } finally {
    h.cleanup();
  }
});

test('installer provisions from VPC intranet mirror, is idempotent, and passes --check without root', () => {
  const h = makeHarness({ curlBehavior: 'intranet-ok', withJava: true });
  try {
    const first = runBashFile(installScript, [], h.env);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Provisioned Maven 3\.9\.11/);
    assert.match(h.readCalls(), /mirrors\.cloud\.aliyuncs\.com/);

    const dest = join(h.prefixRoot, TEST_VERSION);
    assert.equal(readFileSync(join(dest, '.sha512'), 'utf8').trim(), h.sha512);

    // Second run is a zero-network no-op.
    writeFileSync(h.callsFile, '');
    const second = runBashFile(installScript, [], h.env);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /already provisioned/);
    assert.equal(h.readCalls(), '');

    // --check runs without root.
    const check = runBashFile(installScript, ['--check'], {
      ...h.env,
      QWEN_MAVEN_INSTALL_TEST_ALLOW_NON_ROOT: '0',
    });
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /provisioned and verified/);
  } finally {
    h.cleanup();
  }
});

test('installer falls back from corrupt intranet response to Aliyun mirror and fails closed when all fail', () => {
  const h = makeHarness({ curlBehavior: 'intranet-corrupt-aliyun-ok' });
  try {
    const res = runBashFile(installScript, [], h.env);
    assert.equal(res.status, 0, res.stderr);
    const calls = h.readCalls();
    assert.match(calls, /mirrors\.cloud\.aliyuncs\.com/);
    assert.match(calls, /maven\.aliyun\.com/);
    assert.doesNotMatch(calls, /repo\.maven\.apache\.org/);
  } finally {
    h.cleanup();
  }

  const failHarness = makeHarness({ curlBehavior: 'all-corrupt' });
  try {
    const res = runBashFile(installScript, [], failHarness.env);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Failed to acquire checksum-verified Maven/);
    assert.equal(existsSync(join(failHarness.prefixRoot, TEST_VERSION)), false);
  } finally {
    failHarness.cleanup();
  }
});

test('installer replaces stale checksum installation and --check rejects tampered or symlinked installs', () => {
  const h = makeHarness({ curlBehavior: 'intranet-ok' });
  try {
    const dest = join(h.prefixRoot, TEST_VERSION);
    mkdirSync(join(dest, 'bin'), { recursive: true });
    mkdirSync(join(dest, 'lib'), { recursive: true });
    writeFileSync(join(dest, 'bin', 'mvn'), '#!/usr/bin/env bash\nexit 0\n', {
      mode: 0o755,
    });
    writeFileSync(join(dest, 'lib', `maven-core-${TEST_VERSION}.jar`), 'old');
    writeFileSync(join(dest, '.sha512'), '0'.repeat(128) + '\n');

    const checkStale = runBashFile(installScript, ['--check'], h.env);
    assert.equal(checkStale.status, 1);
    assert.match(checkStale.stderr, /checksum marker mismatch/);

    const repair = runBashFile(installScript, [], h.env);
    assert.equal(repair.status, 0, repair.stderr);
    assert.equal(readFileSync(join(dest, '.sha512'), 'utf8').trim(), h.sha512);

    // Group-writable directory must fail --check.
    chmodSync(dest, 0o775);
    const checkWritable = runBashFile(installScript, ['--check'], h.env);
    assert.equal(checkWritable.status, 1);
    assert.match(checkWritable.stderr, /group\/world-writable/);
    chmodSync(dest, 0o755);

    // Symlinked prefix must fail --check.
    const symlinkTarget = join(h.dir, 'real-maven');
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(symlinkTarget, { recursive: true });
    symlinkSync(symlinkTarget, dest);
    const checkSymlink = runBashFile(installScript, ['--check'], h.env);
    assert.equal(checkSymlink.status, 1);
    assert.match(checkSymlink.stderr, /missing or symlinked/);
  } finally {
    h.cleanup();
  }
});

test('workflow Set up Maven step uses preinstalled prefix with zero network and zero extraction under 1s', () => {
  const h = makeHarness({ curlBehavior: 'all-fail' });
  try {
    const install = runBashFile(installScript, [], {
      ...h.env,
      TEST_CURL_BEHAVIOR: 'intranet-ok',
    });
    assert.equal(install.status, 0, install.stderr);
    writeFileSync(h.callsFile, '');

    const dest = join(h.prefixRoot, TEST_VERSION);
    lockDownPreinstalledForNonRoot(dest);

    const step = runWorkflowMavenStep(h);
    assert.equal(step.status, 0, step.stderr);
    assert.match(step.stdout, /Using preinstalled Maven 3\.9\.11/);
    assert.equal(h.readCalls(), '');
    assert.equal(readFileSync(h.githubPath, 'utf8').trim(), join(dest, 'bin'));
    assert.equal(
      existsSync(join(h.runnerTemp, `apache-maven-${TEST_VERSION}`)),
      false,
    );
    assert.ok(
      step.elapsedMs < 1000,
      `expected <1000ms, got ${step.elapsedMs}ms`,
    );
  } finally {
    h.cleanup();
  }
});

test('workflow Set up Maven step falls back when preinstalled marker mismatches, is symlinked, or is runner-writable', () => {
  // 1) Mismatched .sha512 marker falls back to verified download.
  const mismatch = makeHarness({ curlBehavior: 'intranet-corrupt-aliyun-ok' });
  try {
    const install = runBashFile(installScript, [], {
      ...mismatch.env,
      TEST_CURL_BEHAVIOR: 'intranet-ok',
    });
    assert.equal(install.status, 0, install.stderr);
    const dest = join(mismatch.prefixRoot, TEST_VERSION);
    writeFileSync(join(dest, '.sha512'), 'f'.repeat(128) + '\n');
    lockDownPreinstalledForNonRoot(dest);
    writeFileSync(mismatch.callsFile, '');

    const step = runWorkflowMavenStep(mismatch);
    assert.equal(step.status, 0, step.stderr);
    assert.doesNotMatch(step.stdout, /Using preinstalled Maven/);
    assert.match(mismatch.readCalls(), /mirrors\.cloud\.aliyuncs\.com/);
    assert.match(mismatch.readCalls(), /maven\.aliyun\.com/);
    assert.equal(
      readFileSync(mismatch.githubPath, 'utf8').trim(),
      join(mismatch.runnerTemp, `apache-maven-${TEST_VERSION}`, 'bin'),
    );
  } finally {
    mismatch.cleanup();
  }

  // 2) Symlinked preinstalled directory is rejected and falls back to warm host cache.
  const symlinked = makeHarness({ curlBehavior: 'all-fail' });
  try {
    const install = runBashFile(installScript, [], {
      ...symlinked.env,
      TEST_CURL_BEHAVIOR: 'intranet-ok',
    });
    assert.equal(install.status, 0, install.stderr);
    const dest = join(symlinked.prefixRoot, TEST_VERSION);
    const linkPath = join(symlinked.dir, 'linked-maven');
    symlinkSync(dest, linkPath);

    const cacheDir = join(symlinked.home, '.cache/qwen-code-ci');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, `apache-maven-${TEST_VERSION}-bin.tar.gz`),
      readFileSync(symlinked.archive),
    );
    writeFileSync(symlinked.callsFile, '');

    const step = runWorkflowMavenStep(symlinked, {
      MAVEN_PREINSTALL_DIR: linkPath,
    });
    assert.equal(step.status, 0, step.stderr);
    assert.doesNotMatch(step.stdout, /Using preinstalled Maven/);
    assert.equal(symlinked.readCalls(), '');
    assert.equal(
      readFileSync(symlinked.githubPath, 'utf8').trim(),
      join(symlinked.runnerTemp, `apache-maven-${TEST_VERSION}`, 'bin'),
    );
  } finally {
    symlinked.cleanup();
  }

  // 3) Runner-writable preinstalled directory (non-root uid=1000) is rejected.
  const writable = makeHarness({
    curlBehavior: 'central-only-ok',
    stubUid: '1000',
  });
  try {
    const install = runBashFile(installScript, [], {
      ...writable.env,
      TEST_CURL_BEHAVIOR: 'intranet-ok',
    });
    assert.equal(install.status, 0, install.stderr);
    writeFileSync(writable.callsFile, '');

    const step = runWorkflowMavenStep(writable);
    assert.equal(step.status, 0, step.stderr);
    assert.doesNotMatch(step.stdout, /Using preinstalled Maven/);
    assert.match(writable.readCalls(), /repo\.maven\.apache\.org/);
    assert.equal(
      readFileSync(writable.githubPath, 'utf8').trim(),
      join(writable.runnerTemp, `apache-maven-${TEST_VERSION}`, 'bin'),
    );
  } finally {
    writable.cleanup();
  }
});

test('workflow Set up Maven step fails closed and writes no cache when all sources fail', () => {
  const h = makeHarness({ curlBehavior: 'all-corrupt' });
  try {
    const step = runWorkflowMavenStep(h);
    assert.equal(step.status, 1);
    assert.match(step.stdout + step.stderr, /no checksum-verified Maven/);
    assert.equal(
      existsSync(
        join(
          h.home,
          '.cache/qwen-code-ci',
          `apache-maven-${TEST_VERSION}-bin.tar.gz`,
        ),
      ),
      false,
    );
  } finally {
    h.cleanup();
  }
});
