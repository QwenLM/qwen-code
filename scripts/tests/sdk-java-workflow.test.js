import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { globSync } from 'glob';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { LOCATIONS } from '../flyway-migration-utils.js';
import {
  CONTRACT_DOCUMENT,
  CONTRACT_DOCUMENT_PREDECESSOR,
} from '../contract-version-utils.js';

const brokerTestPattern = ['Test*', '*Test', '*Tests', '*TestCase']
  .map((pattern) => `com/alibaba/qwen/code/runtimebroker/**/${pattern}.java`)
  .join(',');

const writeBackFind =
  "timeout 300 find . \\( -path '*/com/alibaba/qwencode-sdk' -o -path '*/com/alibaba/qwen-managed-agent-parent' -o -path '*/com/alibaba/qwen-managed-agent-contracts' -o -path '*/com/alibaba/qwen-managed-agent-control-plane' -o -path '*/com/alibaba/qwen-managed-agent-runtime-broker' -o -path '*/com/alibaba/qwen-managed-agent-persistence' -o -path '*/com/alibaba/qwen-managed-agent-adapters' -o -path '*/com/alibaba/qwen-managed-agent-runtime-external' -o -path '*/com/alibaba/qwen-managed-agent-runtime-host' -o -path '*/com/alibaba/qwen-managed-agent-runtime-http' -o -path '*/com/alibaba/qwen-managed-agent-runtime-local' -o -path '*/com/alibaba/qwen-managed-agent-runtime-ssh' -o -path '*/com/alibaba/qwen-managed-agent-runtime-static' -o -path '*/com/alibaba/qwen-managed-agent-server' -o -path '*/com/alibaba/qwen-managed-agent-verification' -o -path '*/com/alibaba/qwen-managed-agent-*' \\) -prune -o -type f -links 1 ! -name '*.lastUpdated' ! -name 'resolver-status.properties' ! -name '_remote.repositories' ! -name 'maven-metadata-*.xml*' ! -name '*.part' ! -name '*.part.lock' ! -name '*.tmp' -exec cp -ln --parents -t \"${HOME}/.m2/repository\" {} + 9>&- || write_back=$?";

const writeBackPurge =
  "find -P \"${HOME}/.m2/repository\" -xdev -depth \\( -path '*/com/alibaba/qwencode-sdk' -o -path '*/com/alibaba/qwencode-sdk/*' -o -path '*/com/alibaba/qwen-managed-agent-*' -o -path '*/com/alibaba/qwen-managed-agent-*/*' \\) -delete 9>&- || write_back=$?";

const workflow = readFileSync('.github/workflows/sdk-java.yml', 'utf8');
const phaseActive = {
  'hosted-harness-mysql': "steps.hosted_shard.outputs.active == 'true'",
  'mysql-integration': "steps.managed_validation.outputs.mode != 'skip'",
};
const mysqlIntegrationOnly = "${{ matrix.suite == 'integration' }}";
function poolStepCondition(
  name,
  condition = "runner.environment == 'self-hosted'",
) {
  const active = phaseActive[name] ? phaseActive[name] + ' && ' : '';
  return '${{ ' + active + condition + ' }}';
}
const job = (name) => {
  const start = workflow.indexOf(`  ${name}:`);
  const next = workflow.slice(start + 1).search(/\n {2}[a-z0-9-]+:\n/);
  return workflow.slice(start, next < 0 ? undefined : start + 1 + next);
};

function inlineMavenCacheHelper(run) {
  const guard = 'if [ ! -f "${seed_helper}" ]; then';
  const guardStart = run.indexOf(guard);
  if (guardStart < 0) return run;
  const lineStart = run.lastIndexOf('\n', guardStart) + 1;
  const indent = run.slice(lineStart, guardStart);
  const end = run.indexOf(`\n${indent}fi`, guardStart);
  expect(end).toBeGreaterThan(guardStart);
  const sourceStart = run.indexOf('source "${seed_helper}"', end);
  expect(sourceStart).toBeGreaterThan(end);
  const localRoot = run.includes('RUNNER_ENVIRONMENT')
    ? '${repo}'
    : '${RUNNER_TEMP}/m2-repo';
  const helper = readFileSync('.github/scripts/maven-cache-seed.sh', 'utf8')
    .replaceAll('${repo}', localRoot)
    .replace(/^/gm, indent);
  const inlined = `${run.slice(0, guardStart)}${helper}${run.slice(sourceStart + 'source "${seed_helper}"'.length)}`;
  return inlined.replace(
    `${indent}seed_helper="\${GITHUB_WORKSPACE}/.github/scripts/maven-cache-seed.sh"\n`,
    '',
  );
}

function canDenyRemoval() {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-java-deny-removal-'));
  const probe = join(dir, 'probe');
  let denied = false;
  let probeError;
  let cleanupError;
  try {
    writeFileSync(probe, 'probe');
    chmodSync(dir, 0o555);
    try {
      rmSync(probe);
    } catch (error) {
      if (!['EACCES', 'EPERM'].includes(error?.code)) throw error;
      denied = true;
    }
  } catch (error) {
    probeError = error;
  } finally {
    try {
      chmodSync(dir, 0o700);
    } catch (error) {
      cleanupError = error;
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      cleanupError ??= error;
    }
  }
  if (probeError) throw probeError;
  if (cleanupError) throw cleanupError;
  return denied;
}

const readSeedHelperSteps = () =>
  Object.values(parse(workflow).jobs)
    .flatMap((entry) => entry.steps ?? [])
    .filter((candidate) => candidate.run?.includes('seed_helper'));

const hasLineContinuation = (line) =>
  ((line.match(/\\+$/)?.[0].length ?? 0) & 1) === 1;

function readBashCodeLines(run) {
  const lines = [];
  let current = '';
  let continuing = false;
  // A continuation can land on a comment; bash runs only the prefix, so
  // keeping the comment text would reject words that never execute.
  const flush = () => {
    const text = current.trim();
    if (text && !text.startsWith('#')) lines.push(text);
    current = '';
    continuing = false;
  };
  for (const rawLine of run.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const trimmedStart = line.trimStart();
    if (!continuing) {
      if (!trimmedStart || trimmedStart.startsWith('#')) continue;
      current = trimmedStart;
    } else {
      const hadSpace = /\s$/.test(current) || /^\s/.test(line);
      if (hadSpace && trimmedStart.startsWith('#')) {
        flush();
        continue;
      }
      current = hadSpace
        ? `${current.trimEnd()} ${trimmedStart}`
        : `${current}${line}`;
    }
    if (hasLineContinuation(line)) {
      current = current.slice(0, -1);
      continuing = true;
    } else {
      flush();
    }
  }
  if (continuing) flush();
  return lines;
}

const readStepTraps = (run) =>
  readBashCodeLines(run).filter((line) => /\btrap\b/.test(line));

function assertReferenceSeedHelperContract(referenceStep) {
  expect(referenceStep['continue-on-error']).toBeUndefined();
  expect(referenceStep.if).toBeUndefined();
  expect(referenceStep.env).toBeUndefined();
  expect(referenceStep.shell).toBeUndefined();
  const codeLines = readBashCodeLines(referenceStep.run);
  expect(codeLines.slice(0, 8)).toEqual([
    'set -euo pipefail',
    'export MAVEN_ARGS="--settings ${RUNNER_TEMP}/setup-java-m2/settings.xml --toolchains ${RUNNER_TEMP}/setup-java-m2/toolchains.xml"',
    'if [[ "${RUNNER_ENVIRONMENT}" == \'self-hosted\' ]]; then',
    'repo="${RUNNER_TEMP}/m2-repo"',
    'seed_helper="${GITHUB_WORKSPACE}/.github/scripts/maven-cache-seed.sh"',
    'source "${seed_helper}"',
    'MAVEN_ARGS="${MAVEN_ARGS} -Dmaven.repo.local=${repo}"',
    'fi',
  ]);
  const mavenLines = codeLines.slice(8);
  expect(mavenLines.length).toBeGreaterThan(0);
  for (const line of mavenLines) {
    expect(line).toMatch(/^mvn\s/);
  }
  const mavenBody = mavenLines.join('\n');
  expect(mavenBody).not.toMatch(
    /\b(?:seed_helper|maven-cache-seed\.sh|source|shopt|curl|wget|aria2c|fetch|mktemp)\b|\bset\s|[;&|{}<>()$#`]|(?:^|\s)\.\s/m,
  );
}

const step = (block, name) => {
  const marker = `      - name: '${name}'`;
  const start = block.indexOf(marker);
  if (start < 0) throw new Error(`Missing workflow step: ${name}`);
  const next = block.slice(start + 1).search(/\n {6}- name:/);
  const run = block.slice(start, next < 0 ? undefined : start + 1 + next);
  return inlineMavenCacheHelper(run);
};

function writeDeviceProbe(
  root,
  {
    lockBackend = false,
    cacheHelperContents = readFileSync(
      '.github/scripts/maven-cache-seed.sh',
      'utf8',
    ),
    hostDevice = '17',
    jobDevice = '29',
    homeDevice = hostDevice,
    cpExit = 0,
    statExit = 0,
    hostStatExit = statExit,
    jobStatExit = statExit,
  } = {},
) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'stat'),
    `#!/bin/sh
printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/stat-calls"
case "$3" in
  "\${HOME}/.m2/repository"|"\${HOME}/.m2")
    [ ${hostStatExit} -eq 0 ] || printf 'injected stat failure\\n' >&2
    [ ${hostStatExit} -eq 0 ] && printf '%s\\n' '${hostDevice}'
    exit ${hostStatExit}
    ;;
  "\${HOME}")
    [ ${hostStatExit} -eq 0 ] || printf 'injected stat failure\\n' >&2
    [ ${hostStatExit} -eq 0 ] && printf '%s\\n' '${homeDevice}'
    exit ${hostStatExit}
    ;;
  "\${RUNNER_TEMP}/m2-repo")
    [ ${jobStatExit} -eq 0 ] || printf 'injected stat failure\\n' >&2
    [ ${jobStatExit} -eq 0 ] && printf '%s\\n' '${jobDevice}'
    exit ${jobStatExit}
    ;;
  *) printf 'unexpected stat path: %s\\n' "$3" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  // `find -exec` cannot see a shell function; record its real cp children.
  writeFileSync(
    join(bin, 'cp'),
    `#!/bin/sh
printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/cp-calls"
if [ ${cpExit} -ne 0 ]; then
  mkdir -p "\${RUNNER_TEMP}/m2-repo/com/acme" || exit ${cpExit}
  printf 'partial-copy\\n' > "\${RUNNER_TEMP}/m2-repo/com/acme/cp-partial.jar" || exit ${cpExit}
  exit ${cpExit}
fi
exec /bin/cp "$@"
`,
    { mode: 0o755 },
  );
  const scripts = join(root, 'workspace', '.github', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'maven-cache-seed.sh'), cacheHelperContents);
  writeFileSync(
    join(scripts, 'sdk-java-lock.sh'),
    lockBackend
      ? 'sdk_java_lock_acquire() { printf "lock\\n" >> "${RUNNER_TEMP}/lock-calls"; return 0; }\n'
      : 'sdk_java_lock_acquire() { return 0; }\n',
  );
}

describe('SDK Java self-hosted workflow guards', () => {
  it('runs both ordinary dependency host modes from the verified local reactor', () => {
    const steps = parse(workflow).jobs['mysql-integration'].steps;
    const verify = steps.find((candidate) =>
      candidate.name.startsWith(
        'Install and verify Managed Agent dependencies',
      ),
    );
    const embedding = steps.find(
      (candidate) =>
        candidate.name === 'Verify ordinary and enabled embedding hosts',
    );
    expect(steps.indexOf(embedding)).toBeGreaterThan(steps.indexOf(verify));
    expect(embedding['working-directory']).toBe(
      'packages/managed-agent-server',
    );
    expect(embedding.env.MAVEN_ARGS).toBe(verify.env.MAVEN_ARGS);
    expect(embedding.run).toBe(
      'bash ../../.github/scripts/verify-managed-agent-embedding.sh',
    );
    const embeddingScript = readFileSync(
      '.github/scripts/verify-managed-agent-embedding.sh',
      'utf8',
    );
    expect(embeddingScript).toContain('set -euo pipefail');
    expect(embeddingScript).toContain('-pl server -am -DskipTests');
    expect(embeddingScript).toContain('-Dexpression=project.version');
    const hostRuns = embeddingScript
      .split('\n')
      .filter((line) =>
        line.includes('-f verification/src/test/embedding-host/pom.xml'),
      );
    expect(hostRuns).toHaveLength(2);
    for (const line of hostRuns) {
      expect(line).toContain('-Dmanaged-agent.version="${managed_version}"');
      expect(line).toContain('-DfailIfNoTests=true');
      expect(line).not.toContain('-DskipTests');
    }
    expect(hostRuns[0]).toContain('-Dtest=EmbeddingHostTest');
    expect(hostRuns[0]).not.toContain('-Pembedded');
    expect(hostRuns[1]).toContain('-Dtest=EnabledHostTest');
    expect(hostRuns[1]).toContain('-Pembedded');
    expect(
      steps.find(
        (candidate) =>
          candidate.name === 'Upload Maven test reports on failure',
      ).with.path,
    ).toContain('embedding-host/target/surefire-reports/*');
    expect(
      readFileSync(
        'packages/managed-agent-server/verification/src/test/embedding-host/pom.xml',
        'utf8',
      ),
    ).toContain('<version>${managed-agent.version}</version>');
  });

  it('builds native producer prerequisites before either Server test lane', () => {
    const jobs = parse(workflow).jobs;
    for (const name of ['mysql-integration', 'hosted-harness-mysql']) {
      const steps = jobs[name].steps;
      const install = steps.findIndex((s) =>
        s.run?.includes('corepack pnpm install --frozen-lockfile'),
      );
      const verify = steps.findIndex(
        (s) =>
          (s.run?.includes('-f packages/managed-agent-server/pom.xml') ||
            s.run?.includes('cd packages/managed-agent-server')) &&
          s.run?.includes('clean verify'),
      );
      expect(install, name).toBeGreaterThan(-1);
      expect(verify, name).toBeGreaterThan(install);
      expect(steps[install].run, name).not.toContain('--ignore-scripts');
    }
  });

  it('protects the SDK matrix job', () => {
    const block = job('test');
    for (const fragment of [
      "github.repository == ''QwenLM/qwen-code''",
      'github.event.pull_request.head.repo.full_name == github.repository',
      "vars.MAINTAINER_ECS_RUNNER_DISABLED != ''true''",
      // Write-access fork authors route to ECS too; the association list is
      // the repo's established trusted set. Negative associations (CONTRIBUTOR,
      // NONE, '') fail contains() and stay hosted.
      'contains(fromJSON(\'\'["OWNER","MEMBER","COLLABORATOR"]\'\'), github.event.pull_request.author_association)',
      'fromJSON(\'\'["self-hosted", "linux", "x64", "ecs-qwen"]\'\')',
      "ref: '${{ inputs.ref || github.sha }}'",
    ]) {
      expect(block).toContain(fragment);
    }
  });

  it('pins the explicit Build/Bundle/Run steps before releasing the SDK', () => {
    const steps = parse(
      readFileSync('.github/workflows/release-sdk-java.yml', 'utf8'),
    ).jobs.release.steps;
    const names = steps.map((s) => s.name);
    let previous = -1;
    for (const [name, run] of [
      ['Build Qwen Code', 'npm run build'],
      ['Bundle Qwen Code', 'npm run bundle'],
      ['Run Java daemon E2E', 'npx tsx scripts/run-java-daemon-sdk-e2e.ts'],
    ]) {
      const index = names.indexOf(name);
      expect(index, name).toBeGreaterThan(previous);
      previous = index;
      expect(steps[index].run, name).toBe(run);
      expect(steps[index]['continue-on-error'], name).toBeUndefined();
      expect(steps[index].if, name).toBeUndefined();
    }
  });

  it('keeps the pinned build steps pointed at files that exist', () => {
    const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
    expect(existsSync('scripts/run-java-daemon-sdk-e2e.ts')).toBe(true);
    expect(scripts.build).toBeTruthy();
    expect(scripts.bundle).toBeTruthy();
  });

  it('starts the daemon fixture independently of host load admission', () => {
    const source = readFileSync('scripts/run-java-daemon-sdk-e2e.ts', 'utf8');
    expect(source).toContain("'--no-load-admission',");
  });

  it('gates every pool-capable Java job and calibrates its floor', () => {
    const jobs = parse(workflow).jobs;
    for (const [name, definition] of Object.entries(jobs)) {
      const steps = definition.steps ?? [];
      const gateIndex = steps.findIndex(
        (candidate) => candidate.name === 'Disk floor gate (self-hosted)',
      );
      expect(gateIndex, name).toBeGreaterThan(-1);
      const checkoutIndex = gateIndex - (phaseActive[name] ? 2 : 1);
      expect(steps[checkoutIndex]?.uses, name).toMatch(/^actions\/checkout@/);
      if (name === 'hosted-harness-mysql') {
        expect(steps[checkoutIndex + 1].id).toBe('hosted_shard');
      }
      if (name === 'mysql-integration') {
        expect(steps[checkoutIndex + 1].id).toBe('managed_validation');
      }
      expect(steps[gateIndex].if, name).toBe(poolStepCondition(name));
      expect(steps[gateIndex].run, name).toBe(
        'bash .github/scripts/check-disk-floor.sh "${GITHUB_WORKSPACE}" "${RUNNER_TEMP:-/tmp}"',
      );
      // continue-on-error would neuter the gate while every other assertion
      // stays true; the job must actually stop on a saturated host.
      expect(steps[gateIndex]['continue-on-error'], name).toBeUndefined();
    }

    // The shared 2 GiB default is a light-lane floor. These lanes install,
    // build and fork JUnit, so they need the repo's build-sized figure; the
    // broker lanes are refused by RocketMQ's own used-ratio rule long before
    // free bytes run out, which no absolute floor can express (#16003).
    const heavyFloors = {
      test: 8388608,
      'mysql-integration': 8388608,
      'hosted-harness-mysql': 8388608,
      'hosted-failover-e2e': 8388608,
      'event-transport-broker': 8388608,
      'event-transport-multi-node': 8388608,
    };
    for (const [name, kib] of Object.entries(heavyFloors)) {
      expect(
        Number(jobs[name].env?.DISK_FLOOR_MIN_FREE_KB),
        `${name}: DISK_FLOOR_MIN_FREE_KB`,
      ).toBe(kib);
    }
    // Remaining on the shared default on purpose: its Maven run is a single
    // migration pass, and raising the shared value would move every other
    // lane's gate (run-release-docker-integration.sh depends on that split).
    expect(
      jobs['flyway-migrations'].env?.DISK_FLOOR_MIN_FREE_KB,
    ).toBeUndefined();

    for (const name of [
      'event-transport-broker',
      'event-transport-multi-node',
    ]) {
      expect(
        Number(jobs[name].env?.DISK_FLOOR_MAX_USED_PCT),
        `${name}: DISK_FLOOR_MAX_USED_PCT`,
      ).toBe(90);
    }
    expect(jobs['test'].env?.DISK_FLOOR_MAX_USED_PCT).toBeUndefined();
  });

  it('serializes the host-shared Maven cache write-back on each physical ECS host', () => {
    const block = job('test');
    expect(block).toContain(
      'if: "${{ runner.environment == \'self-hosted\' }}"',
    );
    // The suite resolves from a job-local repository; only the cache
    // write-back mutates the host-shared ~/.m2. The ticketed queue orders
    // that one wait and keeps the fast class ahead of full-tier tickets, so
    // the pin is the sourced helper, its budget, and the tier argument. The
    // 9600 s budget is carried from the pre-split topology where a test lane
    // could queue behind several suite holds; with the suite unlocked it is
    // a conservative bound, not a measured need (#14566, #15031). Run
    // 39754359013 burned the old 5400 s behind the MariaDB lane's verify
    // hold, a shape #15128 removed.
    expect(block).toContain(
      'source "${GITHUB_WORKSPACE}/.github/scripts/sdk-java-lock.sh"',
    );
    expect(block).toContain('sdk_java_lock_acquire "${lock_wait}" "${TIER}"');
    // release-sdk-java.yml resumes an existing tag by checking out that
    // immutable commit, which may predate this helper; the guarded bare-lock
    // fallback keeps acquisition independent of the checkout's ref.
    expect(block).toContain('flock --wait "${lock_wait}" 9');
    expect(block).toContain(
      '::warning::Maven cache write-back skipped: the sdk-java host lock stayed busy for the full wait budget',
    );
    expect(block).toContain(
      'if: "${{ runner.environment == \'github-hosted\' }}"',
    );
  });

  it('keeps the host lock out of every locked child', () => {
    const jobs = parse(workflow).jobs;
    const lockedSteps = ['test', 'mysql-integration'].flatMap((name) =>
      jobs[name].steps.filter((s) => s.run?.includes('sdk-java-tests.lock')),
    );
    // The MariaDB lane's two Maven steps are one step now (#14903), so the
    // lock-bearing steps are the test job's and this job's single one. Both
    // lock only their cache write-back: every Maven run is above the
    // acquisition, and the write-back children drop fd 9 so a cancelled
    // job's survivor cannot retain the lock.
    expect(lockedSteps).toHaveLength(2);
    for (const locked of lockedSteps) {
      const lockAt = locked.run.indexOf(
        'source "${GITHUB_WORKSPACE}/.github/scripts/sdk-java-lock.sh"',
      );
      expect(lockAt, locked.name).toBeGreaterThan(-1);
      const seedAt = locked.run.indexOf('source "${seed_helper}"');
      expect(seedAt, locked.name).toBeGreaterThan(-1);
      expect(seedAt, locked.name).toBeLessThan(lockAt);
      // Assert on the region below the acquisition, not on first-occurrence
      // indices: a duplicated Maven run below the lock shares its text with
      // the legitimate run above it, so indexOf would resolve to the wrong
      // one. Comments are stripped because the MariaDB step's post-lock
      // comment names mvn.
      const belowCode = locked.run
        .slice(lockAt)
        .split('\n')
        .filter((line) => !line.trim().startsWith('#'))
        .join('\n');
      expect(belowCode, locked.name).not.toMatch(/\bmvn\b/);
      expect(locked.run).toContain('mkdir -p "${HOME}/.m2/repository" 9>&-');
      expect(locked.run).toMatch(
        /timeout 300 find \..*-exec cp -ln --parents -t "\$\{HOME\}\/\.m2\/repository" \{\} \+ 9>&- \|\| write_back=\$\?/,
      );
    }
    // The MariaDB lane keeps its two specific Maven runs above the lock.
    const integration = lockedSteps.find((lockedStep) =>
      lockedStep.run.includes('-Pmysql-integration'),
    ).run;
    const integrationLockAt = integration.indexOf(
      'source "${GITHUB_WORKSPACE}/.github/scripts/sdk-java-lock.sh"',
    );
    const integrationInstallAt = integration.indexOf(
      '-f packages/sdk-java/qwencode/pom.xml',
    );
    expect(integrationInstallAt).toBeGreaterThan(-1);
    expect(integrationInstallAt).toBeLessThan(integrationLockAt);
    expect(integration.indexOf('-Pmysql-integration')).toBeGreaterThan(-1);
  });

  it('keeps the cache write-back byte-identical across both lock sites', () => {
    // The test job's write-back prelude and tail were cloned from
    // mysql-integration's, and the wildcard pin above would not notice one
    // copy losing an errexit probe, -links 1 or its -prune excludes. That is
    // the #13506 drift class: a later fix applied to only one copy
    // republishes the whole seeded tree, publishes the in-house fixed
    // coordinates into the host cache the next seed reads, or reintroduces
    // the fatal setup path this PR warns past.
    const runs = ['test', 'mysql-integration'].map(
      (name) =>
        parse(workflow).jobs[name].steps.find((candidate) =>
          candidate.run?.includes('sdk-java-tests.lock'),
        ).run,
    );
    const preludes = runs.map((run) => {
      const start = run.indexOf('lock_setup_fault() {');
      const end = run.indexOf('\nfi\n', start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return run.slice(start, end + '\nfi\n'.length);
    });
    // The test job alone passes its tier; the prelude must otherwise stay
    // byte-identical. The comment block between the prelude and the
    // write-back differs by site, so the tail is pinned from its first
    // command instead.
    expect(preludes[0]).toContain(
      'sdk_java_lock_acquire "${lock_wait}" "${TIER}"',
    );
    expect(preludes[1]).toContain('sdk_java_lock_acquire "${lock_wait}" >&7');
    expect(preludes[0]).toContain('flock --wait "${lock_wait}" 9');
    expect(preludes[1]).toContain('flock --wait "${lock_wait}" 9');
    // Both jobs defer their Maven status to the end of the step and name the
    // failed stage from their tolerated-skip arms, so only the wait budget
    // above may differ. Normalize the deferred names on both sides before
    // comparing the rest byte for byte.
    const normalizePrelude = (text) =>
      text
        .replaceAll('exit "${mvn_status}"', 'exit 0')
        .replaceAll(/\n[ \t]+mvn_report_failed_suite(?=\n)/g, '');
    expect(
      normalizePrelude(preludes[1]).replace(
        'sdk_java_lock_acquire "${lock_wait}" >&7',
        'sdk_java_lock_acquire "${lock_wait}" "${TIER}" >&7',
      ),
    ).toBe(normalizePrelude(preludes[0]));
    // A red leg waits only as long as the copy itself may run: a failure
    // that is already decided must not spend the green lane's queue budget.
    expect(runs[0]).toMatch(
      /lock_wait=9600\s+if \[ "\$\{TIER\}" = "fast" \] \|\| \[ "\$\{mvn_status:-0\}" -ne 0 \]; then\s+lock_wait=300/,
    );
    expect(runs[1]).toMatch(
      /lock_wait=5400[\s\S]{0,80}if \[ "\$\{mvn_status:-0\}" -ne 0 \]; then\s+lock_wait=300/,
    );
    const tails = runs.map((run) => {
      const start = run.indexOf('write_back=0');
      expect(start).toBeGreaterThan(-1);
      return run.slice(start);
    });
    // Both write-backs publish the same delta under the same exclusions and
    // end with the deferred suite status.
    expect(tails[1]).toBe(tails[0]);
    expect(tails[0]).toContain(
      '# Deferred so a failed suite still reaches the write-back',
    );
    expect(tails[0].trimEnd().endsWith('exit "${mvn_status}"')).toBe(true);
  });

  it('keeps the seeded coordinate drops and write-back prunes in step', () => {
    // Seeds and host purges match both in-house families at any depth. The
    // write-back retains every explicit coordinate plus the module glob so
    // the host purge cannot make a seeded inode eligible for copy-back.
    const parsed = parse(workflow);
    const drops = [];
    const hostPurges = [];
    const prunes = [];
    // Maven's resolver tracking markers are spelled twice too: the seed
    // deletes them, and a write-back that forgets them publishes a failed
    // resolution into the host cache every consumer reads. Compare both
    // spellings instead of pinning one.
    const markersOf = (text) =>
      [...text.matchAll(/-name '([^']+)'/g)].map((match) => match[1]).sort();
    const pathsOf = (text) =>
      [...text.matchAll(/-path '\*\/com\/alibaba\/([^']+)'/g)]
        .map((match) => match[1])
        .sort();
    const seedMarkers = [];
    const pruneMarkers = [];
    for (const [jobName, job] of Object.entries(parsed.jobs)) {
      for (const candidate of job.steps ?? []) {
        const run = candidate.run;
        if (typeof run !== 'string') continue;
        const seedAt = run.indexOf('source "${seed_helper}"');
        if (seedAt !== -1) {
          expect(run.split('source "${seed_helper}"').length - 1, jobName).toBe(
            1,
          );
          const seed = readFileSync(
            '.github/scripts/maven-cache-seed.sh',
            'utf8',
          ).replaceAll('${repo}', '${RUNNER_TEMP}/m2-repo');
          expect(seed, jobName).toContain(
            'find -P "${RUNNER_TEMP}/m2-repo" -xdev -depth',
          );
          expect(seed, jobName).toContain('-delete || exit 1');
          drops.push([jobName, pathsOf(seed)]);
          seedMarkers.push([jobName, markersOf(seed)]);
        }
        const pruneAt = run.indexOf('timeout 300 find .');
        if (pruneAt === -1) continue;
        const hostPurgeAt = run.indexOf(
          'find -P "${HOME}/.m2/repository" -xdev -depth',
        );
        expect(hostPurgeAt, jobName).toBeGreaterThan(-1);
        expect(hostPurgeAt, jobName).toBeLessThan(pruneAt);
        const hostPurge = run.slice(hostPurgeAt, pruneAt);
        expect(hostPurge, jobName).toContain('-delete 9>&- || write_back=$?');
        hostPurges.push([jobName, pathsOf(hostPurge)]);
        const prune = run.slice(pruneAt, run.indexOf('\n', pruneAt));
        prunes.push([jobName, pathsOf(prune)]);
        pruneMarkers.push([jobName, markersOf(prune)]);
      }
    }
    const expected = [
      'qwen-managed-agent-adapters',
      'qwen-managed-agent-contracts',
      'qwen-managed-agent-control-plane',
      'qwen-managed-agent-parent',
      'qwen-managed-agent-persistence',
      'qwen-managed-agent-runtime-broker',
      'qwen-managed-agent-runtime-external',
      'qwen-managed-agent-runtime-host',
      'qwen-managed-agent-runtime-http',
      'qwen-managed-agent-runtime-local',
      'qwen-managed-agent-runtime-ssh',
      'qwen-managed-agent-runtime-static',
      'qwen-managed-agent-server',
      'qwen-managed-agent-verification',
      'qwencode-sdk',
    ];
    const expectedFamilies = ['qwen-managed-agent-*', 'qwencode-sdk']
      .flatMap((name) => [name, `${name}/*`])
      .sort();
    expect(drops.length).toBeGreaterThan(0);
    expect(hostPurges).toHaveLength(prunes.length);
    expect(prunes.length).toBeGreaterThan(0);
    for (const [jobName, set] of [...drops, ...hostPurges]) {
      expect(set, jobName).toEqual(expectedFamilies);
    }
    for (const [jobName, set] of prunes) {
      expect(set, jobName).toEqual(
        ['qwen-managed-agent-*', ...expected].sort(),
      );
    }
    const expectedMarkers = [
      '*.lastUpdated',
      '*.part',
      '*.part.lock',
      '*.tmp',
      '_remote.repositories',
      'maven-metadata-*.xml*',
      'resolver-status.properties',
    ];
    expect(seedMarkers.length).toBe(drops.length);
    expect(pruneMarkers.length).toBe(prunes.length);
    for (const [jobName, set] of [...seedMarkers, ...pruneMarkers]) {
      expect(set, jobName).toEqual(expectedMarkers);
    }
  });

  it('keeps every seed de-alias and write-back exclusion list in step', () => {
    // Six SDK callers share this seed implementation, the Hosted seeds
    // included; the two Hosted lanes share one anchored step, so the file
    // spells the source five times. Validate its list directly, while still
    // checking that each write-back excludes the same mutable resolver and
    // transfer state.
    const names = (text, pattern) =>
      [...text.matchAll(pattern)].map((match) => match[1]).sort();
    expect([...workflow.matchAll(/source "\$\{seed_helper\}"/g)]).toHaveLength(
      5,
    );
    const helper = readFileSync(
      '.github/scripts/maven-cache-seed.sh',
      'utf8',
    ).replaceAll('${repo}', '${RUNNER_TEMP}/m2-repo');
    const seeds = [
      ...helper.matchAll(/find -P "\$\{RUNNER_TEMP\}\/m2-repo" .*?-delete/g),
    ].filter((match) => match[0].includes('*.lastUpdated'));
    expect([
      ...helper.matchAll(
        /find -P "\$\{RUNNER_TEMP\}\/m2-repo" -xdev -mindepth 1 -delete/g,
      ),
    ]).toHaveLength(1);
    const writeBacks = [
      ...workflow.matchAll(/timeout 300 find \..*?write_back=\$\?/g),
    ];
    expect(seeds).toHaveLength(1);
    expect(writeBacks).toHaveLength(2);
    const expected = [
      '*.lastUpdated',
      '*.part',
      '*.part.lock',
      '*.tmp',
      '_remote.repositories',
      'maven-metadata-*.xml*',
      'resolver-status.properties',
    ];
    seeds.forEach((match, index) => {
      expect(names(match[0], /-name '([^']+)'/g), `seed ${index}`).toEqual(
        expected,
      );
    });
    writeBacks.forEach((match, index) => {
      expect(
        names(match[0], /! -name '([^']+)'/g),
        `write-back ${index}`,
      ).toEqual(expected);
    });
  });

  it('binds the lock and queue probes to the helper paths', () => {
    // Both call sites spell the helper's lock/queue paths by hand. Read
    // them from the helper so a rename cannot leave a probe watching a
    // path the helper never creates.
    const helper = readFileSync('.github/scripts/sdk-java-lock.sh', 'utf8');
    const lockPath = helper.match(/local lock="\$\{HOME\}\/([^"]+)"/)?.[1];
    expect(lockPath).toBeDefined();
    expect(helper).toContain('local queue="${lock}.queue"');
    const separator = lockPath.lastIndexOf('/');
    const cacheDir = lockPath.slice(0, separator);
    const lockName = lockPath.slice(separator + 1);
    const runs = Object.values(parse(workflow).jobs)
      .flatMap((job) => (job.steps ?? []).map((step) => step.run))
      .filter(
        (run) => typeof run === 'string' && run.includes('sdk-java-tests.lock'),
      );
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run).toContain(`cache_dir="\${HOME}/${cacheDir}"`);
      expect(run).toContain(`queue_dir="\${cache_dir}/${lockName}.queue"`);
      expect(run).toContain(`[ ! -d "\${cache_dir}/${lockName}" ]`);
      expect(run).toContain(`exec 9>"\${cache_dir}/${lockName}"`);
    }
  });

  // The deferred-status reporter is defined above the lock block it is called
  // from. Carry only its definition, not the filesystem probe between the
  // definition and the lock block, into a probe's prelude.
  const deferredReporter = (run) => {
    const at = run.indexOf('mvn_report_failed_suite() {');
    const end = run.indexOf('writeback_host_root=', at);
    return at === -1 || end === -1 ? '' : run.slice(at, end);
  };

  it.skipIf(process.platform !== 'linux')(
    'runs the Maven suite before taking the host lock',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const suite = run.slice(
        run.indexOf('if [ -d "${HOME}/.m2/repository" ]; then'),
        run.indexOf('# Only the write-back mutates host-shared state'),
      );
      expect(suite).toContain(
        'mvn --batch-mode --no-transfer-progress clean test',
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-lock-'));
      mkdirSync(join(dir, 'home', '.cache', 'qwen-code-ci'), {
        recursive: true,
      });
      try {
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `
            mvn() { :; }
            ${suite}
            flock --nonblock "$HOME/.cache/qwen-code-ci/sdk-java-tests.lock" true
          `,
          ],
          {
            encoding: 'utf8',
            timeout: 5000,
            env: {
              ...process.env,
              HOME: join(dir, 'home'),
              RUNNER_TEMP: join(dir, 'temp'),
              GITHUB_WORKSPACE: process.cwd(),
              MATRIX_JAVA: '11',
              TIER: 'fast',
            },
          },
        );
        expect(result.error, suite).toBeUndefined();
        expect(result.status, suite + result.stderr).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'drops seeded in-house coordinates so Maven writes fresh inodes',
    () => {
      const jobs = parse(workflow).jobs;
      const seeds = Object.entries(jobs).flatMap(([name, job]) =>
        (job.steps ?? [])
          .filter((candidate) => candidate.run?.includes('maven-cache-seed.sh'))
          .map((candidate) => [name, candidate.run]),
      );
      expect(seeds.map(([name]) => name).sort()).toEqual([
        'event-transport-broker',
        'event-transport-multi-node',
        'hosted-failover-e2e',
        'hosted-harness-mysql',
        'mysql-integration',
        'test',
      ]);
      for (const [name, seedRun] of seeds) {
        const expandedRun = inlineMavenCacheHelper(seedRun);
        const start = expandedRun.indexOf(
          'if [ -L "${RUNNER_TEMP}/m2-repo" ]; then',
        );
        const end = expandedRun.indexOf('\nmvn --batch-mode', start);
        expect(start, name).toBeGreaterThan(-1);
        if (!name.startsWith('hosted-')) {
          expect(end, name).toBeGreaterThan(start);
        }
        const seed =
          end < 0 ? expandedRun.slice(start) : expandedRun.slice(start, end);
        expect(seed, name).toContain(
          'find -P "${RUNNER_TEMP}/m2-repo" -xdev -depth',
        );
        expect(seed, name).toContain(
          "-path '*/com/alibaba/qwencode-sdk' -o -path '*/com/alibaba/qwencode-sdk/*' -o -path '*/com/alibaba/qwen-managed-agent-*' -o -path '*/com/alibaba/qwen-managed-agent-*/*'",
        );
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-seed-'));
        const home = join(dir, 'home');
        const runnerTemp = join(dir, 'runner-temp');
        mkdirSync(runnerTemp, { recursive: true });
        const hostRepo = join(home, '.m2', 'repository');
        const hostJars = [
          ...[
            'qwen-managed-agent-parent',
            'qwen-managed-agent-contracts',
            'qwen-managed-agent-control-plane',
            'qwen-managed-agent-runtime-broker',
            'qwen-managed-agent-runtime-external',
            'qwen-managed-agent-runtime-host',
            'qwen-managed-agent-runtime-http',
            'qwen-managed-agent-runtime-local',
            'qwen-managed-agent-runtime-ssh',
            'qwen-managed-agent-runtime-static',
            'qwen-managed-agent-persistence',
            'qwen-managed-agent-adapters',
            'qwen-managed-agent-server',
            'qwen-managed-agent-verification',
          ]
            .filter((name) => name !== 'qwen-managed-agent-server')
            .map((name) => [
              'com',
              'alibaba',
              name,
              '0.1.0-alpha',
              'module.jar',
            ]),
          ['com', 'alibaba', 'qwencode-sdk', '0.1.0-alpha', 'sdk.jar'],
          [
            'com',
            'alibaba',
            'qwen-managed-agent-server',
            '0.1.0-alpha',
            'server.jar',
          ],
          ['org', 'example', 'third-party', '1.0', 'third-party.jar'],
        ].map((parts) => join(hostRepo, ...parts));
        for (const jar of hostJars) {
          mkdirSync(dirname(jar), { recursive: true });
          writeFileSync(jar, 'host');
        }
        // Maven rewrites these tracking files in place, so a seeded hardlink
        // would let the unlocked run mutate the host cache through it.
        const hostMarkers = [
          ['resolver-status.properties'],
          ['_remote.repositories'],
          ['third-party-1.0.pom.lastUpdated'],
          ['maven-metadata-local.xml'],
          ['maven-metadata-central.xml.sha1'],
          ['maven-metadata-central.xml.md5'],
          ['maven-metadata-central.xml.sha256'],
          ['maven-metadata-central.xml.sha512'],
          ['third-party-1.0.jar.part'],
          ['third-party-1.0.jar.part.lock'],
          ['third-party-1.0.jar.1234.tmp'],
        ].map((parts) =>
          join(hostRepo, 'org', 'example', 'third-party', '1.0', ...parts),
        );
        for (const marker of hostMarkers) {
          writeFileSync(marker, 'host');
        }
        try {
          const result = spawnSync('bash', ['-e', '-c', seed], {
            encoding: 'utf8',
            timeout: 5000,
            env: {
              ...process.env,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
            },
          });
          expect(result.error, name).toBeUndefined();
          expect(result.status, name + result.stderr).toBe(0);
          for (const coordinate of [
            'qwen-managed-agent-parent',
            'qwen-managed-agent-contracts',
            'qwen-managed-agent-control-plane',
            'qwen-managed-agent-runtime-broker',
            'qwen-managed-agent-runtime-external',
            'qwen-managed-agent-runtime-host',
            'qwen-managed-agent-runtime-http',
            'qwen-managed-agent-runtime-local',
            'qwen-managed-agent-runtime-ssh',
            'qwen-managed-agent-runtime-static',
            'qwen-managed-agent-persistence',
            'qwen-managed-agent-adapters',
            'qwen-managed-agent-server',
            'qwen-managed-agent-verification',
            'qwencode-sdk',
          ]) {
            expect(
              existsSync(
                join(runnerTemp, 'm2-repo', 'com', 'alibaba', coordinate),
              ),
              `${name}/${coordinate}`,
            ).toBe(false);
          }
          expect(
            existsSync(
              join(
                runnerTemp,
                'm2-repo',
                'org',
                'example',
                'third-party',
                '1.0',
                'third-party.jar',
              ),
            ),
            name,
          ).toBe(true);
          for (const jar of hostJars.slice(0, 2)) {
            expect(readFileSync(jar, 'utf8'), name).toBe('host');
            // The job-local copy held the only extra link; dropping it must
            // leave the host file exactly as seeded.
            expect(statSync(jar).nlink, name).toBe(1);
          }
          for (const marker of hostMarkers) {
            expect(
              existsSync(
                join(runnerTemp, 'm2-repo', marker.slice(hostRepo.length + 1)),
              ),
              `${name}/${marker}`,
            ).toBe(false);
            expect(readFileSync(marker, 'utf8'), name).toBe('host');
            expect(statSync(marker).nlink, name).toBe(1);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'releases the host lock when a write-back child survives the step',
    () => {
      const jobs = parse(workflow).jobs;
      for (const jobName of ['test', 'mysql-integration']) {
        const step = jobs[jobName].steps.find((s) =>
          s.run?.includes('sdk-java-tests.lock'),
        );
        const start = step.run.indexOf('write_back=0');
        expect(start, step.name).toBeGreaterThan(-1);
        // Bound the probe to the write-back stanza: an unbounded slice would
        // execute whatever a future edit places below it and report that
        // failure as an opaque filesystem error.
        const stanza = step.run
          .slice(start)
          .match(
            /^write_back=0[\s\S]*?cache write-back failed; the gate result above is unaffected"\n\s*fi/,
          )?.[0];
        expect(stanza, step.name).toBeTruthy();
        // Both lanes defer their Maven status, so each stanza needs the
        // reporter and status definition even though this probe ends at `fi`.
        // The stanza begins after the device probe, which has its own full-step
        // matrix below. A known-compatible pair keeps this lock-release probe
        // on the publication path it was built to test.
        const writeBack = step.run.includes('mvn_report_failed_suite() {')
          ? `mvn_status=0\nwriteback_device_host=probe\nwriteback_device_job=probe\n${deferredReporter(step.run)}${stanza}`
          : `writeback_device_host=probe\nwriteback_device_job=probe\n${stanza}`;
        // Derive the children from the write-back itself: a command added
        // without a fd 9 close must get its own survivor, or this guard
        // stays green while a cancelled job's child keeps the host lock.
        const builtins = new Set([
          'cd',
          'echo',
          'exit',
          'mvn_report_failed_suite',
          '[',
          'test',
          'if',
          'then',
          'else',
          'elif',
          'fi',
        ]);
        const shimNames = [
          ...new Set(
            stanza
              .replace(/"[^"]*"/g, '""')
              .split(/\|\||&&|[|;\n]/)
              .map((segment) => segment.trim())
              .filter((segment) => !/^[A-Za-z_]\w*=/.test(segment))
              .map((segment) => segment.match(/^([a-z][\w.-]*)/)?.[1])
              .filter((name) => name && !builtins.has(name)),
          ),
        ];
        expect(shimNames, step.name).toEqual(['mkdir', 'find', 'timeout']);
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-write-back-'));
        const shims = join(dir, 'bin');
        const home = join(dir, 'home');
        const runnerTemp = join(dir, 'runner-temp');
        const pidFile = join(dir, 'children.pid');
        mkdirSync(shims);
        mkdirSync(join(runnerTemp, 'm2-repo'), { recursive: true });
        // A child that outlives the step: if it inherits fd 9, the host lock
        // stays held after the step shell exits. Each derived command gets
        // one, and the mkdir shim creates the directory it stands in for.
        for (const name of shimNames) {
          writeFileSync(
            join(shims, name),
            '#!/bin/sh\n' +
              (name === 'mkdir' ? '/bin/mkdir -p "$@"\n' : '') +
              'sleep 30 </dev/null >/dev/null 2>&1 &\n' +
              'printf \'%s\\n\' "$!" >> "$CHILD_PID_FILE"\n' +
              'exit 0\n',
            { mode: 0o755 },
          );
        }
        try {
          const result = spawnSync(
            'bash',
            [
              '-e',
              '-c',
              `
              mvn_status=0
              mvn_stage='sdk-java test'
              exec 9>"$LOCK_FILE"
              flock --nonblock 9
              ${writeBack}
            `,
            ],
            {
              encoding: 'utf8',
              timeout: 5000,
              env: {
                ...process.env,
                PATH: `${shims}:${process.env.PATH}`,
                HOME: home,
                RUNNER_TEMP: runnerTemp,
                CHILD_PID_FILE: pidFile,
                LOCK_FILE: join(dir, 'tests.lock'),
              },
            },
          );
          expect(result.error, step.name).toBeUndefined();
          expect(result.status, step.name + result.stderr).toBe(0);
          expect(existsSync(join(home, '.m2', 'repository')), step.name).toBe(
            true,
          );
          const children = readFileSync(pidFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean);
          expect(children.length, step.name).toBe(shimNames.length);
          // The step shell has exited. A survivor that inherited fd 9 would
          // still hold the lock; the closures are what keep it free.
          const free = spawnSync(
            'flock',
            ['--nonblock', join(dir, 'tests.lock'), 'true'],
            { encoding: 'utf8' },
          );
          expect(free.status, step.name + free.stderr).toBe(0);
        } finally {
          if (existsSync(pidFile)) {
            for (const pid of readFileSync(pidFile, 'utf8').split('\n')) {
              if (pid.trim()) {
                try {
                  process.kill(Number(pid), 'SIGKILL');
                } catch {
                  // Already gone.
                }
              }
            }
          }
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'keeps a failed write-back cache-directory creation from reddening the gate',
    () => {
      const jobs = parse(workflow).jobs;
      for (const jobName of ['test', 'mysql-integration']) {
        const step = jobs[jobName].steps.find((candidate) =>
          candidate.run?.includes('sdk-java-tests.lock'),
        );
        const start = step.run.indexOf('write_back=0');
        const mkdirAt = step.run.indexOf('mkdir -p "${HOME}/.m2/repository"');
        expect(start, step.name).toBeGreaterThan(-1);
        expect(start, step.name).toBeLessThan(mkdirAt);
        const writeBack = step.run
          .slice(start)
          .match(
            /^write_back=0[\s\S]*?cache write-back failed; the gate result above is unaffected"\n\s*fi/,
          )?.[0];
        expect(writeBack, step.name).toBeTruthy();
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-mkdir-'));
        const home = join(dir, 'home');
        const runnerTemp = join(dir, 'runner-temp');
        mkdirSync(home);
        mkdirSync(join(runnerTemp, 'm2-repo'), { recursive: true });
        // A regular file where the cache directory belongs: `mkdir -p`
        // cannot succeed, and the step used to die before its warning arm.
        writeFileSync(join(home, '.m2'), 'not a directory');
        try {
          const result = spawnSync(
            'bash',
            [
              '-e',
              '-c',
              `${deferredReporter(step.run)}\nmvn_status=0\nmvn_stage='sdk-java test'\n${writeBack}`,
            ],
            {
              encoding: 'utf8',
              timeout: 10000,
              env: { ...process.env, HOME: home, RUNNER_TEMP: runnerTemp },
            },
          );
          expect(result.status, step.name + result.stderr).toBe(0);
          expect(result.stdout, step.name).toContain(
            '::warning::Maven cache write-back skipped (host cache unusable); the gate result above is unaffected',
          );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'prunes the in-house SDK coordinates at any depth in the write-back',
    () => {
      const jobs = parse(workflow).jobs;
      for (const jobName of ['test', 'mysql-integration']) {
        const locked = jobs[jobName].steps.find((candidate) =>
          candidate.run?.includes('sdk-java-tests.lock'),
        );
        const findLine = locked.run
          .split('\n')
          .find((line) => line.trim().startsWith('timeout 300 find'));
        expect(findLine, locked.name).toBeTruthy();
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-prune-'));
        const repo = join(dir, 'm2-repo');
        const home = join(dir, 'home');
        const host = join(home, '.m2', 'repository');
        try {
          for (const [path, body] of [
            ['com/alibaba/qwencode-sdk/0.1.0-alpha/flat.jar', 'flat'],
            [
              'repository/com/alibaba/qwencode-sdk/0.1.0-alpha/nested.jar',
              'nested',
            ],
            ['org/example/lib/kept.jar', 'kept'],
          ]) {
            mkdirSync(dirname(join(repo, path)), { recursive: true });
            writeFileSync(join(repo, path), body);
          }
          // A seeded artifact is already a host inode. Asserting on the end
          // state cannot see the delta filter: `cp -n` skips an nlink-2 seed
          // because its host path exists. The candidate set can.
          mkdirSync(dirname(join(host, 'org/example/lib/seeded.jar')), {
            recursive: true,
          });
          writeFileSync(join(host, 'org/example/lib/seeded.jar'), 'seeded');
          linkSync(
            join(host, 'org/example/lib/seeded.jar'),
            join(repo, 'org/example/lib/seeded.jar'),
          );
          const candidates = findLine
            .trim()
            .replace(/^timeout 300 /, '')
            .replace(/ -exec .*$/, ' -print');
          const printed = spawnSync(
            'bash',
            ['-e', '-c', `cd "${repo}"\n${candidates}`],
            {
              encoding: 'utf8',
              timeout: 5000,
              env: { ...process.env, HOME: home },
            },
          );
          expect(printed.status, locked.name + printed.stderr).toBe(0);
          const candidatePaths = printed.stdout.trim().split('\n');
          expect(candidatePaths, locked.name).toContain(
            './org/example/lib/kept.jar',
          );
          expect(candidatePaths, locked.name).not.toContain(
            './org/example/lib/seeded.jar',
          );
          const result = spawnSync(
            'bash',
            ['-e', '-c', `cd "${repo}"\n${findLine.trim()}`],
            {
              encoding: 'utf8',
              timeout: 5000,
              env: { ...process.env, HOME: home },
            },
          );
          expect(result.status, locked.name + result.stderr).toBe(0);
          expect(
            existsSync(
              join(home, '.m2', 'repository', 'org/example/lib/kept.jar'),
            ),
            locked.name,
          ).toBe(true);
          expect(
            existsSync(
              join(home, '.m2', 'repository', 'com/alibaba/qwencode-sdk'),
            ),
            locked.name,
          ).toBe(false);
          expect(
            existsSync(join(home, '.m2', 'repository', 'repository')),
            locked.name,
          ).toBe(false);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'removes nested in-house trees without restoring glob-only modules',
    () => {
      const jobs = parse(workflow).jobs;
      for (const jobName of ['test', 'mysql-integration']) {
        const locked = jobs[jobName].steps.find((candidate) =>
          candidate.run?.includes('sdk-java-tests.lock'),
        );
        const lockAt = locked.run.indexOf(
          'source "${GITHUB_WORKSPACE}/.github/scripts/sdk-java-lock.sh"',
        );
        const start = locked.run.indexOf('write_back=0');
        expect(start, locked.name).toBeGreaterThan(lockAt);
        const mkdirAt = locked.run.indexOf('mkdir -p "${HOME}/.m2/repository"');
        expect(mkdirAt, locked.name).toBeGreaterThan(start);
        const purgeAt = locked.run.indexOf(
          'find -P "${HOME}/.m2/repository" -xdev -depth',
        );
        expect(purgeAt, locked.name).toBeGreaterThan(mkdirAt);
        const writeBack = locked.run
          .slice(start)
          .match(
            /^write_back=0[\s\S]*?cache write-back failed; the gate result above is unaffected"\n\s*fi/,
          )?.[0];
        expect(writeBack, locked.name).toBeTruthy();
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-host-prune-'));
        const home = join(dir, 'home');
        const runnerTemp = join(dir, 'runner-temp');
        const host = join(home, '.m2', 'repository');
        const repo = join(runnerTemp, 'm2-repo');
        try {
          for (const [path, body] of [
            ['com/alibaba/qwencode-sdk/0.1.0-alpha/old.jar', 'sdk'],
            [
              'com/alibaba/qwen-managed-agent-server/0.1.0-alpha/old.jar',
              'server',
            ],
            [
              'com/alibaba/qwen-managed-agent-contracts/0.1.0-alpha/old.jar',
              'contracts',
            ],
            [
              'com/alibaba/qwen-managed-agent-future-module/1.0/future.jar',
              'future',
            ],
            [
              'repository/com/alibaba/qwencode-sdk/0.1.0-alpha/nested-sdk.jar',
              'nested-sdk',
            ],
            [
              'repository/com/alibaba/qwen-managed-agent-future-module/1.0/nested-future.jar',
              'nested-future',
            ],
            ['com/alibaba/qwen-managed-agent/1.0/lookalike.jar', 'lookalike'],
            [
              'com/alibaba/qwen-managed-agentx-future/1.0/lookalike.jar',
              'lookalike',
            ],
            ['repository/com/alibaba/druid/1.0/decoy.jar', 'decoy'],
            ['org/example/lib/kept.jar', 'kept'],
          ]) {
            mkdirSync(dirname(join(host, path)), { recursive: true });
            writeFileSync(join(host, path), body);
          }
          // The host purge unlinks only the host name. Without the matching
          // write-back prune, these now-nlink-1 seeds are copied straight
          // back; without the any-depth purge, nested seeds stay hardlinked.
          for (const path of [
            'com/alibaba/qwen-managed-agent-future-module/1.0/future.jar',
            'repository/com/alibaba/qwencode-sdk/0.1.0-alpha/nested-sdk.jar',
            'repository/com/alibaba/qwen-managed-agent-future-module/1.0/nested-future.jar',
          ]) {
            mkdirSync(dirname(join(repo, path)), { recursive: true });
            linkSync(join(host, path), join(repo, path));
          }
          mkdirSync(join(repo, 'org/example/lib/1.0'), { recursive: true });
          writeFileSync(join(repo, 'org/example/lib/new.jar'), 'new');
          // Resolver bookkeeping is job-local by design: a hardlinked
          // _remote.repositories or *.lastUpdated would be rewritten in place
          // by the next job's Maven outside the lock (issue #15281).
          for (const name of [
            '_remote.repositories',
            'maven-metadata-local.xml',
            'resolver-status.properties',
            'new.jar.lastUpdated',
          ]) {
            writeFileSync(join(repo, 'org/example/lib/1.0', name), name);
          }
          const result = spawnSync(
            'bash',
            [
              '-e',
              '-c',
              `mvn_report_failed_suite() { :; }\nwriteback_device_host=probe\nwriteback_device_job=probe\nmvn_status=0\nmvn_stage='sdk-java test'\n${writeBack}`,
            ],
            {
              encoding: 'utf8',
              timeout: 10000,
              env: { ...process.env, HOME: home, RUNNER_TEMP: runnerTemp },
            },
          );
          expect(result.status, locked.name + result.stderr).toBe(0);
          // The stanza starts at write_back=0; without that initialization
          // both status checks compare an empty string and pass on the `[`
          // error rather than on a clean write-back.
          expect(result.stderr, locked.name).not.toContain(
            'integer expression expected',
          );
          expect(
            existsSync(join(host, 'com/alibaba/qwencode-sdk')),
            locked.name,
          ).toBe(false);
          expect(
            existsSync(join(host, 'com/alibaba/qwen-managed-agent-server')),
            locked.name,
          ).toBe(false);
          // The purge globs every qwen-managed-agent-* module, not just the
          // pre-split server coordinate (#15871).
          expect(
            existsSync(join(host, 'com/alibaba/qwen-managed-agent-contracts')),
            locked.name,
          ).toBe(false);
          for (const path of [
            'com/alibaba/qwen-managed-agent-future-module/1.0/future.jar',
            'repository/com/alibaba/qwencode-sdk/0.1.0-alpha/nested-sdk.jar',
            'repository/com/alibaba/qwen-managed-agent-future-module/1.0/nested-future.jar',
          ]) {
            expect(existsSync(join(host, path)), locked.name + path).toBe(
              false,
            );
            expect(existsSync(join(repo, path)), locked.name + path).toBe(true);
            expect(statSync(join(repo, path)).nlink, path).toBe(1);
          }
          for (const path of [
            'com/alibaba/qwen-managed-agent/1.0/lookalike.jar',
            'com/alibaba/qwen-managed-agentx-future/1.0/lookalike.jar',
            'repository/com/alibaba/druid/1.0/decoy.jar',
          ]) {
            expect(existsSync(join(host, path)), locked.name + path).toBe(true);
          }
          expect(
            existsSync(join(host, 'org/example/lib/kept.jar')),
            locked.name,
          ).toBe(true);
          expect(
            existsSync(join(host, 'org/example/lib/new.jar')),
            locked.name,
          ).toBe(true);
          for (const name of [
            '_remote.repositories',
            'maven-metadata-local.xml',
            'resolver-status.properties',
            'new.jar.lastUpdated',
          ]) {
            expect(
              existsSync(join(host, 'org/example/lib/1.0', name)),
              locked.name + name,
            ).toBe(false);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'seeds the in-house coordinates without hardlinked metadata',
    () => {
      // Maven's resolver rewrites its bookkeeping in place, so a hardlinked
      // seed would mutate the host cache above the lock. Each inline seed
      // and its Maven command are in one step; standalone Hosted seeds
      // use the same helper and have their step order checked separately.
      // Each seed must drop those names across the job-local copy and
      // leave Maven to create them fresh.
      const reference = parse(
        readFileSync(
          '.github/workflows/release-managed-agent-reference.yml',
          'utf8',
        ),
      );
      const sdkJavaSeeds = Object.values(parse(workflow).jobs)
        .flatMap((entry) => entry.steps ?? [])
        .filter((candidate) =>
          candidate.run?.includes('source "${seed_helper}"'),
        );
      const referenceSeeds = Object.values(reference.jobs)
        .flatMap((entry) => entry.steps ?? [])
        .filter((candidate) => candidate.run?.includes('maven-cache-seed.sh'));
      expect(sdkJavaSeeds).toHaveLength(6);
      expect(referenceSeeds).toHaveLength(1);
      // The release lane has no write-back and takes no lock; its isolation
      // is the any-depth removal of every in-house tree, so pin it explicitly.
      const helper = readFileSync(
        '.github/scripts/maven-cache-seed.sh',
        'utf8',
      );
      for (const candidate of referenceSeeds) {
        expect(candidate.run, candidate.name).toContain(
          'source "${seed_helper}"',
        );
        expect(helper, candidate.name).toContain(
          'find -P "${repo}" -xdev -depth',
        );
        expect(helper, candidate.name).toContain(
          "-path '*/com/alibaba/qwencode-sdk' -o -path '*/com/alibaba/qwencode-sdk/*' -o -path '*/com/alibaba/qwen-managed-agent-*' -o -path '*/com/alibaba/qwen-managed-agent-*/*'",
        );
      }
      const seeding = [...sdkJavaSeeds, ...referenceSeeds].map((candidate) => ({
        ...candidate,
        run: inlineMavenCacheHelper(candidate.run),
      }));
      for (const candidate of seeding) {
        const lines = candidate.run.split('\n');
        const seedAt = lines.findIndex(
          (line) =>
            line.includes('repo="${RUNNER_TEMP}/m2-repo"') ||
            line.includes('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        );
        expect(seedAt, candidate.name).toBeGreaterThan(-1);
        const sourceAt = lines.findIndex((line) =>
          line.includes('source "${seed_helper}"'),
        );
        const cpAt =
          sourceAt >= 0
            ? helper
                .split('\n')
                .findIndex((line) =>
                  line.includes('cp -aln "${HOME}/.m2/repository'),
                )
            : lines.findIndex(
                (line, index) =>
                  index > seedAt &&
                  line.includes('cp -aln "${HOME}/.m2/repository'),
              );
        expect(cpAt, candidate.name).toBeGreaterThan(
          sourceAt >= 0 ? -1 : seedAt,
        );
        const mvnAfter = sourceAt >= 0 ? sourceAt : cpAt;
        const mvn = lines.findIndex(
          (line, index) => index > mvnAfter && /^\s*mvn /.test(line),
        );
        // The standalone Hosted seeds stage the job-local repository for a
        // later step, so they have no Maven run of their own to precede.
        const seedOnly = mvn === -1;
        if (!seedOnly) {
          expect(mvn, candidate.name).toBeGreaterThan(mvnAfter);
        }
        const seedLines = lines.slice(seedAt, seedOnly ? undefined : mvn);
        // The release lane's seed sits inside an `if` whose closing `fi`
        // precedes its first Maven run; the slice runs the body alone.
        if (!seedOnly && seedLines.at(-1)?.trim() === 'fi') seedLines.pop();
        const seed = seedLines.join('\n');
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-seed-'));
        const home = join(dir, 'home');
        const runnerTemp = join(dir, 'runner-temp');
        const workspace = join(dir, 'workspace');
        const host = join(home, '.m2', 'repository');
        const local = join(runnerTemp, 'm2-repo');
        const metadata = [
          'com/alibaba/qwencode-sdk/0.1.0-alpha/_remote.repositories',
          'com/alibaba/qwencode-sdk/maven-metadata-local.xml',
          'com/alibaba/qwen-managed-agent-server/0.1.0-alpha/_remote.repositories',
          'com/alibaba/qwen-managed-agent-server/maven-metadata-local.xml',
          'org/example/lib/1.0/_remote.repositories',
          'org/example/lib/1.0/resolver-status.properties',
          'org/example/lib/1.0/artifact.lastUpdated',
        ];
        const artifacts = [
          'com/alibaba/qwencode-sdk/0.1.0-alpha/qwencode-sdk.jar',
          'com/alibaba/qwencode-sdk/0.1.0-alpha/qwencode-sdk.pom',
          'com/alibaba/qwen-managed-agent-future-module/1.0/future.jar',
          'repository/com/alibaba/qwencode-sdk/0.1.0-alpha/nested-sdk.jar',
          'repository/com/alibaba/qwen-managed-agent-future-module/1.0/nested-future.jar',
          'org/example/lib/kept.jar',
          'com/alibaba/qwen-managed-agent/1.0/lookalike.jar',
          'com/alibaba/qwen-managed-agentx-future/1.0/lookalike.jar',
          'repository/com/alibaba/druid/1.0/third-party.jar',
        ];
        try {
          // The Actions runner guarantees this directory before every step;
          // the extracted seed stanza assumes its parent already exists.
          mkdirSync(runnerTemp, { recursive: true });
          const scripts = join(workspace, '.github', 'scripts');
          mkdirSync(scripts, { recursive: true });
          writeFileSync(
            join(scripts, 'maven-cache-seed.sh'),
            readFileSync('.github/scripts/maven-cache-seed.sh', 'utf8'),
          );
          for (const path of [...metadata, ...artifacts]) {
            mkdirSync(dirname(join(host, path)), { recursive: true });
            writeFileSync(join(host, path), path);
          }
          const result = spawnSync('bash', ['-e', '-c', seed], {
            encoding: 'utf8',
            timeout: 10000,
            env: {
              ...process.env,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: workspace,
              repo: local,
            },
          });
          expect(result.status, candidate.name + result.stderr).toBe(0);
          // Left in the job-local copy these are the host inodes, and Maven
          // would rewrite them without the lock.
          for (const path of metadata) {
            expect(existsSync(join(local, path)), candidate.name + path).toBe(
              false,
            );
            expect(readFileSync(join(host, path), 'utf8'), path).toBe(path);
          }
          // Every seed removes canonical and legacy nested in-house trees,
          // including future glob-only modules; ordinary artifacts and
          // lookalikes stay hardlinked and their host bytes stay unchanged.
          for (const path of artifacts) {
            const localPath = join(local, path);
            const hostPath = join(host, path);
            const inHouse =
              /^(?:repository\/)?com\/alibaba\/(?:qwencode-sdk|qwen-managed-agent-[^/]+)\//.test(
                path,
              );
            if (inHouse) {
              expect(existsSync(localPath), candidate.name + path).toBe(false);
              expect(statSync(hostPath).nlink, path).toBe(1);
            } else {
              expect(existsSync(localPath), candidate.name + path).toBe(true);
              expect(statSync(localPath).nlink, path).toBe(2);
            }
            expect(readFileSync(hostPath, 'utf8'), path).toBe(path);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'skips the cache write-back when the host lock cannot be acquired',
    () => {
      const signatures = new RegExp(
        parse(
          readFileSync('.github/workflows/qwen-autofix.yml', 'utf8'),
        ).env.INFRA_FAILURE_SIGNATURES,
        'i',
      );
      const helperSource = readFileSync(
        '.github/scripts/sdk-java-lock.sh',
        'utf8',
      );
      // Derive the stub's timeout line from the real helper: a wording or
      // casing drift in the helper must not leave this arm passing against
      // a hand-copied line the call site's sed rewrite no longer matches.
      const timeoutLine = helperSource
        .split('\n')
        .find((line) =>
          line.includes('::error::sdk-java host lock not acquired within'),
        );
      expect(timeoutLine).toBeDefined();
      const jobs = parse(workflow).jobs;
      for (const name of ['test', 'mysql-integration']) {
        const run = jobs[name].steps.find((candidate) =>
          candidate.run?.includes('sdk-java-tests.lock'),
        ).run;
        const start = run.indexOf('lock_wait=');
        expect(start, name).toBeGreaterThan(-1);
        const slice = run.slice(start);
        // Both jobs defer their Maven status to the end of the step, so the
        // skip arms read `mvn_status` while the slice starts below that
        // assignment. Run those arms green and red: a tolerated skip must
        // report the suite's status instead of turning a red suite green.
        const deferred = slice.includes('exit "${mvn_status}"');
        const arms = [
          'helper',
          'helper-capitalised',
          'helper-no-flock',
          'fallback',
          'fallback-no-flock',
          'setup-fault',
          'queue-fault',
          'lock-fault',
          'fallback-setup-fault',
          'fallback-fault',
        ];
        for (const [status, arm] of (deferred ? [0, 7] : [0]).flatMap((value) =>
          arms.map((candidate) => [value, candidate]),
        )) {
          const prelude = deferredReporter(run);
          const acquisitionAndWriteBack = deferred
            ? `${prelude}\nmvn_status=${status}\nmvn_stage='sdk-java test'\n${slice}`
            : `${prelude}\n${slice}`;
          const noFlock =
            arm === 'helper-no-flock' || arm === 'fallback-no-flock';
          const dir = mkdtempSync(join(tmpdir(), 'sdk-java-lock-skip-'));
          const workspace = join(dir, 'workspace');
          const home = join(dir, 'home');
          const runnerTemp = join(dir, 'runner-temp');
          const shims = join(dir, 'bin');
          mkdirSync(join(workspace, '.github', 'scripts'), { recursive: true });
          mkdirSync(join(home, '.m2', 'repository'), { recursive: true });
          mkdirSync(join(runnerTemp, 'm2-repo'), { recursive: true });
          mkdirSync(shims);
          // A publishable delta (nlink 1, outside the pruned coordinates):
          // if the skip falls through into the write-back, it lands in the
          // host cache and the assertion below catches it.
          writeFileSync(join(runnerTemp, 'm2-repo', 'delta.marker'), 'x');
          if (arm === 'helper' || arm === 'helper-capitalised') {
            // The slot the slice sources is this stub, built from the real
            // helper's own timeout annotation. The capitalised arm pins the
            // sed rewrite's case-insensitivity against the classifiers,
            // which are all case-insensitive.
            const stubLine =
              arm === 'helper-capitalised'
                ? timeoutLine.replace(
                    /lock not acquired within/i,
                    'Lock not acquired within',
                  )
                : timeoutLine;
            writeFileSync(
              join(workspace, '.github', 'scripts', 'sdk-java-lock.sh'),
              'sdk_java_lock_acquire() {\n' +
                '  local wait_seconds=5400 seq=1 class=fast head="(no other ticket queued)"\n' +
                '  printf \'%s\\n\' "$1" >> "${RUNNER_TEMP}/lock-wait"\n' +
                `  ${stubLine.trim()}\n` +
                '  return 1\n' +
                '}\n',
            );
          } else if (arm === 'helper-no-flock') {
            // The real helper without flock on PATH: the probe must skip in
            // seconds instead of spinning out the whole wait budget.
            writeFileSync(
              join(workspace, '.github', 'scripts', 'sdk-java-lock.sh'),
              helperSource,
            );
          } else if (
            arm === 'setup-fault' ||
            arm === 'queue-fault' ||
            arm === 'lock-fault'
          ) {
            // The real helper with a broken setup: a mkdir fault, a stray
            // file at the queue path, and a directory at the lock path are
            // the shapes the parent-directory probe could not see.
            writeFileSync(
              join(workspace, '.github', 'scripts', 'sdk-java-lock.sh'),
              helperSource,
            );
            if (arm === 'setup-fault') {
              writeFileSync(join(shims, 'mkdir'), '#!/bin/sh\nexit 1\n', {
                mode: 0o755,
              });
            } else if (arm === 'queue-fault') {
              mkdirSync(join(home, '.cache', 'qwen-code-ci'), {
                recursive: true,
              });
              writeFileSync(
                join(
                  home,
                  '.cache',
                  'qwen-code-ci',
                  'sdk-java-tests.lock.queue',
                ),
                'stray',
              );
            } else {
              mkdirSync(
                join(home, '.cache', 'qwen-code-ci', 'sdk-java-tests.lock'),
                { recursive: true },
              );
            }
          } else if (arm === 'fallback-setup-fault') {
            // The fallback's own cache probe: without it a read-only HOME
            // would redden the step after the gate already passed.
            writeFileSync(join(shims, 'mkdir'), '#!/bin/sh\nexit 1\n', {
              mode: 0o755,
            });
          } else if (arm === 'fallback-fault') {
            writeFileSync(join(shims, 'flock'), '#!/bin/sh\nexit 127\n', {
              mode: 0o755,
            });
          } else if (arm === 'fallback') {
            writeFileSync(join(shims, 'flock'), '#!/bin/sh\nexit 1\n', {
              mode: 0o755,
            });
          }
          if (noFlock) {
            // Keep the device probe, mkdir and sed available; flock is the
            // only missing command this arm tests.
            for (const command of ['mkdir', 'sed', 'stat']) {
              writeFileSync(
                join(shims, command),
                `#!/bin/sh\nexec /bin/${command} "$@"\n`,
                { mode: 0o755 },
              );
            }
          }
          try {
            const result = spawnSync(
              '/bin/bash',
              ['-e', '-c', acquisitionAndWriteBack],
              {
                encoding: 'utf8',
                timeout: 5000,
                env: {
                  ...process.env,
                  PATH: noFlock ? shims : `${shims}:${process.env.PATH}`,
                  HOME: home,
                  RUNNER_TEMP: runnerTemp,
                  GITHUB_WORKSPACE: workspace,
                  TIER: 'fast',
                },
              },
            );
            expect(result.error, `${name}/${arm}/${status}`).toBeUndefined();
            // A genuine timeout and a known host fault warn and skip; an
            // unexpected flock status is not a fault this call site knows,
            // so it stays fatal. A skip reports the suite's own status: a
            // red suite must not turn green because the copy was skipped.
            const label = `${name}/${arm}/${status}`;
            if (arm === 'fallback-fault') {
              expect(result.status, `${label}${result.stderr}`).toBe(1);
              expect(result.stdout, label).toContain(
                'Maven cache write-back setup failed',
              );
            } else {
              expect(result.status, `${label}${result.stderr}`).toBe(status);
              expect(result.stdout, label).toContain(
                '::warning::Maven cache write-back skipped',
              );
            }
            // Neither the call-site warning nor the helper's timeout line
            // (rewritten at the call site) may carry a rerun-classifier
            // signature onto this now-green step.
            expect(result.stdout, label).not.toMatch(signatures);
            // A red skip names the stage that failed, so the skip warning is
            // not the last word on a red step; the red-path budget clamp
            // keeps that failure from spending the green lane's queue budget.
            if (status === 0) {
              expect(result.stdout, label).not.toContain(
                '::error::Maven suite',
              );
            } else {
              expect(result.stdout, label).toContain(
                "::error::Maven suite 'sdk-java test' failed with status 7",
              );
            }
            if (arm === 'helper' || arm === 'helper-capitalised') {
              const expectedWait =
                status !== 0 || name === 'test' ? '300' : '5400';
              expect(
                readFileSync(join(runnerTemp, 'lock-wait'), 'utf8').trim(),
                label,
              ).toBe(expectedWait);
            }
            const reasons = {
              'setup-fault':
                '::warning::Maven cache write-back skipped: the write-back queue directory cannot be created',
              'queue-fault':
                '::warning::Maven cache write-back skipped: the write-back queue directory cannot be created',
              'lock-fault':
                '::warning::Maven cache write-back skipped: the write-back lock path is a directory',
              'fallback-setup-fault':
                '::warning::Maven cache write-back skipped: ' +
                join(home, '.cache', 'qwen-code-ci') +
                ' cannot be created',
            };
            if (reasons[arm]) {
              expect(result.stdout, `${name}/${arm}`).toContain(reasons[arm]);
            }
            // The skip must not fall through into an unlocked write-back.
            expect(
              existsSync(join(home, '.m2', 'repository', 'delta.marker')),
              `${name}/${arm}`,
            ).toBe(false);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }
      }
    },
  );

  it('runs Broker tests from the combined Server after installing the SDK on self-hosted Java 21', () => {
    const block = step(job('test'), 'Run Java SDK tests (self-hosted)');
    expect(block).toContain("working-directory: 'packages/sdk-java/qwencode'");
    expect(block).toContain("MATRIX_JAVA: '${{ matrix.java }}'");
    expect(block).toContain("TIER: '${{ inputs.tier }}'");
    expect(block).toContain(
      'mvn_status=0\n' +
        "          mvn_stage='sdk-java test'\n" +
        '          mvn --batch-mode --no-transfer-progress clean test || mvn_status=$?\n' +
        '          if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]; then\n' +
        "            mvn_stage='sdk-java install'\n" +
        '            mvn --batch-mode --no-transfer-progress -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true install || mvn_status=$?\n' +
        '            if [ "${mvn_status}" -eq 0 ]; then\n' +
        '              # A missing checkout fails the step here instead of running the\n' +
        '              # Server suites inside the SDK module.\n' +
        '              cd ../../managed-agent-server || mvn_status=$?\n' +
        '              if [ "${mvn_status}" -eq 0 ]; then\n' +
        '                if [ "${TIER}" = "fast" ]; then\n' +
        "                  mvn_stage='managed-agent compile and class-size ratchet'\n" +
        '                  mvn --batch-mode --no-transfer-progress -pl verification -am -Dtest=ClassSizeRatchetTest -Dsurefire.failIfNoSpecifiedTests=false clean test || mvn_status=$?\n' +
        '                else\n' +
        "                  mvn_stage='runtime-broker suite'\n" +
        `                  mvn --batch-mode --no-transfer-progress '-Dtest=${brokerTestPattern}' clean test || mvn_status=$?\n` +
        '                fi\n' +
        '              fi\n' +
        '            fi\n' +
        '          fi',
    );
  });

  it('keeps host cache copies best-effort and observable while guarding seed rebuilds', () => {
    const helper = readFileSync('.github/scripts/maven-cache-seed.sh', 'utf8');
    const seeds = helper.match(
      /cp -aln "\$\{HOME\}\/\.m2\/repository\/\."[\s\S]*?echo "::warning::Maven cache seed failed[^\n]+/g,
    );
    expect(seeds).toHaveLength(1);
    for (const seed of seeds) {
      expect(seed).toContain('|| {');
      expect(seed).toContain('seed_cold_start=$?');
      expect(seed).toContain('echo "::warning::Maven cache seed failed');
      // cp's own EACCES/ENOSPC/EXDEV diagnosis must reach the log; the
      // warning alone would point every seed failure at Maven and the net.
      expect(seed).not.toContain('2>/dev/null');
    }
    // A fresh host has no cache yet. That expected miss stays quiet, so the
    // warning keeps meaning the seed actually failed.
    const guarded = helper.matchAll(
      /seed_source_device="\$\(stat -Lc '%d' "\$\{HOME\}\/.m2\/repository"[^\n]+\n\s+seed_job_device=/g,
    );
    const homeGuard = 'if [ -d "${HOME}/.m2/repository" ]; then';
    const seedStarts = new Set();
    for (const match of guarded) {
      expect(Number.isInteger(match.index)).toBe(true);
      seedStarts.add(match.index);
      const beforeCopy = helper.slice(
        match.index,
        helper.indexOf('cp -aln "', match.index),
      );
      expect(beforeCopy).toContain(
        '[ "${seed_source_device}" = "${seed_job_device}" ]',
      );
      const guardAt = helper.lastIndexOf(homeGuard, match.index);
      expect(guardAt).toBeGreaterThan(-1);
      expect(
        helper.slice(guardAt, match.index).trimEnd().endsWith(homeGuard),
      ).toBe(true);
    }
    expect(seedStarts.size).toBe(1);
    expect([...workflow.matchAll(/source "\$\{seed_helper\}"/g)]).toHaveLength(
      5,
    );
    // Maven rewrites resolver tracking files and version metadata in place,
    // and a half-written transfer leaves *.tmp fragments, so every seed
    // needs the de-alias before that lane runs Maven against the job-local
    // copy. Residual hardlinks must never survive to an unlocked Maven run,
    // so a failed prune now stops the lane and reports its own diagnostic.
    const deAlias =
      "find -P \"${RUNNER_TEMP}/m2-repo\" -xdev ! -type d \\( -name '*.lastUpdated' -o -name 'resolver-status.properties' -o -name '_remote.repositories' -o -name 'maven-metadata-*.xml*' -o -name '*.part' -o -name '*.part.lock' -o -name '*.tmp' \\) -delete || exit 1";
    for (const match of workflow.matchAll(/source "\$\{seed_helper\}"/g)) {
      const mvnAt = workflow.indexOf('mvn ', match.index);
      expect(mvnAt).toBeGreaterThan(match.index);
      expect(helper.replaceAll('${repo}', '${RUNNER_TEMP}/m2-repo')).toContain(
        deAlias,
      );
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'keeps a missing host cache quiet without probing devices',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf('# The suite resolves from the job-local copy above'),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-fresh-host-'));
      const runnerTemp = join(dir, 'runner-temp');
      mkdirSync(runnerTemp, { recursive: true });
      writeDeviceProbe(dir, { hostDevice: '17', jobDevice: '17' });
      const execute = (script) =>
        spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `mvn() { printf 'mvn\\n' >> "\${RUNNER_TEMP}/mvn-calls"; }\n${script}\nmvn --batch-mode --no-transfer-progress clean test`,
          ],
          {
            encoding: 'utf8',
            timeout: 15000,
            env: {
              ...process.env,
              PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
              HOME: join(dir, 'home'),
              RUNNER_TEMP: runnerTemp,
              LC_ALL: 'C',
            },
          },
        );
      try {
        const result = execute(body);
        expect(result.error, result.stderr).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(true);
        expect(existsSync(join(runnerTemp, 'stat-calls'))).toBe(false);
        expect(result.stdout + result.stderr).not.toContain('Maven cache seed');
        const unguarded = execute(
          body
            .replaceAll(
              'if [ -d "${HOME}/.m2/repository" ]; then',
              'if :; then',
            )
            .replace(
              'if seed_mount_guard "${HOME}/.m2/repository"; then',
              'if :; then',
            ),
        );
        expect(unguarded.stdout + unguarded.stderr).toContain(
          'Maven cache seed failed',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('keeps the seed and write-back filesystem guards byte-identical', () => {
    const steps = Object.values(parse(workflow).jobs).flatMap(
      (entry) => entry.steps ?? [],
    );
    const guardCall = (run) => {
      const start = run.indexOf('if [ ! -f "${seed_helper}" ]; then');
      const errorAt = run.indexOf(
        `echo "::error::Maven cache seed helper is unavailable at workflow revision \${GITHUB_SHA}"`,
        start,
      );
      const end = run.indexOf('source "${seed_helper}"', errorAt);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(errorAt).toBeGreaterThan(start);
      expect(end).toBeGreaterThan(errorAt);
      return run.slice(start, end + 'source "${seed_helper}"'.length);
    };
    const seedRuns = steps.filter((candidate) =>
      candidate.run?.includes('seed_helper'),
    );
    // Every seed in the file takes the same guarded form, the Hosted lanes'
    // included: an unguarded source fails on the immutable release refs that
    // predate the helper.
    // Six seeds in `sdk-java.yml`: the four inline ones plus the two
    // standalone Hosted seeds, which take the same guarded form.
    expect(seedRuns).toHaveLength(6);
    for (const { run } of seedRuns) {
      const start = run.indexOf('repo="${RUNNER_TEMP}/m2-repo"');
      expect(start).toBeGreaterThanOrEqual(0);
      const call = guardCall(run);
      expect(call.startsWith('if [ ! -f "${seed_helper}" ]; then')).toBe(true);
      expect(call).toContain('source "${seed_helper}"');
      expect(call).toContain('exit 1');
      expect(call).not.toContain('seed_mount_guard() {');
      expect(call).not.toContain('cp -aln "${HOME}/.m2/repository/."');
    }
    const sdkCalls = seedRuns.map(({ run }) => guardCall(run));
    for (const call of sdkCalls.slice(1)) {
      expect(call).toBe(sdkCalls[0]);
    }
    const helper = readFileSync('.github/scripts/maven-cache-seed.sh', 'utf8');
    expect(helper.match(/seed_mount_guard\(\) \{/g)).toHaveLength(1);
    expect(helper.match(/seed_remove_quarantine\(\) \{/g)).toHaveLength(1);
    expect(helper).toContain(
      'if [ -e "${seed_previous_stale_repo}" ] || [ -L "${seed_previous_stale_repo}" ]; then',
    );
    const referenceJob = parse(
      readFileSync(
        '.github/workflows/release-managed-agent-reference.yml',
        'utf8',
      ),
    ).jobs.build;
    const referenceCheckout = referenceJob.steps.find((candidate) =>
      candidate.uses?.startsWith('actions/checkout@'),
    );
    expect(referenceCheckout.with.ref).toBeUndefined();
    const referenceStep = referenceJob.steps.find(
      (candidate) => candidate.name === 'Build Java components',
    );
    const referenceRun = referenceStep.run;
    assertReferenceSeedHelperContract(referenceStep);
    expect(referenceRun).not.toContain('seed_mount_guard() {');
    expect(referenceRun).toContain(
      'MAVEN_ARGS="${MAVEN_ARGS} -Dmaven.repo.local=${repo}"',
    );
    expect(referenceRun).toContain('set -euo pipefail');
    expect(referenceRun).not.toContain('writeback_');
    expect(referenceRun).not.toContain('sdk_java_lock_acquire');
    const writeBackGuards = steps
      .filter((candidate) => candidate.run?.includes('writeback_device_host='))
      .map((candidate) =>
        candidate.run.slice(
          candidate.run.indexOf('writeback_host_root='),
          candidate.run.indexOf('lock_setup_fault() {'),
        ),
      );
    expect(writeBackGuards).toHaveLength(2);
    expect(writeBackGuards[1]).toBe(writeBackGuards[0]);
  });

  it('pins cleanup to the downloaded helper only', () => {
    const seedSteps = readSeedHelperSteps();
    expect(seedSteps).toHaveLength(6);
    const traps = seedSteps.map(({ run }) => {
      const codeLines = readBashCodeLines(run);
      const stepTraps = readStepTraps(run);
      expect(stepTraps).toHaveLength(1);
      const [trap] = stepTraps;
      expect(trap).toMatch(
        /^trap 'seed_helper_status=\$\?; rm -f -- "\$\{seed_helper\}" \|\| \(echo "::warning::[^'"$`\\]*\$\{seed_helper\}[^'"$`\\]*"\) \|\| true; exit "\$\{seed_helper_status\}"' EXIT$/,
      );
      const guardAt = codeLines.indexOf('if [ ! -f "${seed_helper}" ]; then');
      const sourceAt = codeLines.indexOf('source "${seed_helper}"', guardAt);
      expect(guardAt).toBeGreaterThanOrEqual(0);
      expect(sourceAt).toBeGreaterThan(guardAt);
      const guardLines = codeLines.slice(guardAt + 1, sourceAt);
      expect(guardLines.at(-1)).toBe('fi');
      const guardBody = guardLines.slice(0, -1);
      expect(
        guardBody.some((line) => /\b(?:if|fi|else|elif)\b/.test(line)),
      ).toBe(false);
      const mktempAt = guardBody.indexOf(
        'seed_helper="$(mktemp "${RUNNER_TEMP}/maven-cache-seed.XXXXXX")" || exit 1',
      );
      const trapAt = guardBody.indexOf(trap);
      const curlAt = guardBody.findIndex((line) =>
        line.startsWith('curl --fail '),
      );
      expect(mktempAt).toBeGreaterThanOrEqual(0);
      expect(trapAt).toBeGreaterThan(mktempAt);
      expect(curlAt).toBeGreaterThan(trapAt);
      const nonTrapLines = codeLines.filter((line) => line !== trap);
      // The trap owns the step's only removal: matching "command + helper" on
      // one line lets an aliased target delete the checkout helper unseen.
      expect(nonTrapLines.some((line) => /\b(?:rm|unlink)\b/.test(line))).toBe(
        false,
      );
      // Allow only the write-back's host-cache coordinate purge, verbatim: a
      // prefix match would also admit a broad purge of the shared cache.
      expect(
        nonTrapLines
          .filter((line) => /-delete\b/.test(line))
          .every((line) => line === writeBackPurge),
      ).toBe(true);
      return trap;
    });
    expect(new Set(traps).size).toBe(1);
  });

  it.skipIf(process.platform === 'win32')(
    'stops the reference build when the checkout helper is missing',
    () => {
      const referenceStep = Object.values(
        parse(
          readFileSync(
            '.github/workflows/release-managed-agent-reference.yml',
            'utf8',
          ),
        ).jobs,
      )
        .flatMap((entry) => entry.steps ?? [])
        .find((candidate) => candidate.name === 'Build Java components');
      assertReferenceSeedHelperContract(referenceStep);
      const referenceRun = referenceStep.run;
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-reference-missing-'));
      try {
        const runnerTemp = join(dir, 'runner-temp');
        const workspace = join(dir, 'workspace');
        const missingHelper = join(
          workspace,
          '.github',
          'scripts',
          'maven-cache-seed.sh',
        );
        // Pre-create .github/scripts so only the helper file itself is missing.
        mkdirSync(dirname(missingHelper), { recursive: true });
        mkdirSync(runnerTemp, { recursive: true });
        const commandLog = join(runnerTemp, 'commands.log');
        const fetchAttempt = join(runnerTemp, 'helper-fetch-attempted');
        for (const command of ['curl', 'wget', 'aria2c', 'fetch']) {
          const executable = join(dir, 'bin', command);
          mkdirSync(dirname(executable), { recursive: true });
          writeFileSync(
            executable,
            '#!/bin/sh\nprintf \'%s\\n\' "$0" > "${FETCH_ATTEMPT}"\nexit 97\n',
            { mode: 0o755 },
          );
        }
        const invocation = `mvn() { printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"; }
trap 'printf "%s\\n" "$BASH_COMMAND" >> "\${RUNNER_TEMP}/commands.log"' DEBUG
${referenceRun}`;
        // Run the full step without forcing -e externally so its own set -euo pipefail is tested.
        const result = spawnSync('bash', ['-c', invocation], {
          cwd: workspace,
          encoding: 'utf8',
          timeout: 15000,
          env: {
            ...process.env,
            PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
            HOME: join(dir, 'home'),
            RUNNER_TEMP: runnerTemp,
            GITHUB_WORKSPACE: workspace,
            RUNNER_ENVIRONMENT: 'self-hosted',
            FETCH_ATTEMPT: fetchAttempt,
            LC_ALL: 'C',
          },
        });
        expect(result.error).toBeUndefined();
        expect(result.signal).toBeNull();
        expect(result.status, result.stderr).not.toBe(0);
        expect(result.stderr).toContain(
          `${missingHelper}: No such file or directory`,
        );
        expect(readFileSync(commandLog, 'utf8').trim().split('\n')).toEqual([
          'set -euo pipefail',
          'export MAVEN_ARGS="--settings ${RUNNER_TEMP}/setup-java-m2/settings.xml --toolchains ${RUNNER_TEMP}/setup-java-m2/toolchains.xml"',
          '[[ "${RUNNER_ENVIRONMENT}" == \'self-hosted\' ]]',
          'repo="${RUNNER_TEMP}/m2-repo"',
          'seed_helper="${GITHUB_WORKSPACE}/.github/scripts/maven-cache-seed.sh"',
          'source "${seed_helper}"',
        ]);
        expect(existsSync(missingHelper)).toBe(false);
        expect(existsSync(fetchAttempt)).toBe(false);
        expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(false);
        expect(existsSync(join(runnerTemp, 'm2-repo'))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'loads the shared Maven cache seed helper only when it exists',
    () => {
      const rawRun = parse(workflow).jobs.test.steps.find(
        (candidate) => candidate.name === 'Run Java SDK tests (self-hosted)',
      ).run;
      const body = `${rawRun
        .slice(
          rawRun.indexOf('repo="${RUNNER_TEMP}/m2-repo"'),
          rawRun.indexOf('mvn_status=0'),
        )
        .replaceAll('${{ github.repository }}', '${GITHUB_REPOSITORY}')
        .replaceAll(
          '${{ github.sha }}',
          '${GITHUB_SHA}',
        )}\nmvn --batch-mode --no-transfer-progress clean test`;
      expect(body).not.toContain('${{');
      expect(body).toContain('source "${seed_helper}"');
      expect(body).not.toContain('seed_mount_guard() {');
      const removalDenied = canDenyRemoval();
      for (const [
        helperExists,
        curlFailure,
        removeFailFlag = false,
        failSourceGuard = false,
        mutation = null,
      ] of [
        [true, 97],
        [false, 0],
        [false, 23],
        [false, 404, true],
        [false, 404],
        [false, 0, false, true],
        [false, 0, false, false, 'no-cleanup'],
        [false, 0, false, true, 'no-cleanup'],
        [true, 97, false, false, 'delete-workspace'],
        [false, 0, false, false, 'rm-denied'],
        [false, 0, false, false, 'rm-denied-nonzero'],
        [false, 0, false, false, 'rm-denied-closed-stdout'],
        [false, 0, false, false, 'rm-denied-closed-stdout-nonzero'],
      ]) {
        const cleanupDenied = mutation?.startsWith('rm-denied') ?? false;
        const echoDenied =
          mutation?.startsWith('rm-denied-closed-stdout') ?? false;
        const nonzeroCleanup = [
          'rm-denied-nonzero',
          'rm-denied-closed-stdout-nonzero',
        ].includes(mutation);
        if (cleanupDenied && !removalDenied) continue;
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-seed-helper-'));
        const home = join(dir, 'home');
        const runnerTemp = join(dir, 'runner-temp');
        const workspace = join(dir, 'workspace');
        mkdirSync(workspace, { recursive: true });
        const hostJar = join(
          home,
          '.m2',
          'repository',
          'org',
          'example',
          'host.jar',
        );
        mkdirSync(dirname(hostJar), { recursive: true });
        mkdirSync(runnerTemp, { recursive: true });
        writeFileSync(hostJar, 'host\n');
        if (helperExists) {
          const scripts = join(workspace, '.github', 'scripts');
          mkdirSync(scripts, { recursive: true });
          writeFileSync(
            join(scripts, 'maven-cache-seed.sh'),
            readFileSync('.github/scripts/maven-cache-seed.sh', 'utf8'),
          );
        }
        const downloadVictim = join(dir, 'download-target.sh');
        if (!helperExists) {
          writeFileSync(downloadVictim, 'original\n');
          const legacyOutput = join(runnerTemp, 'maven-cache-seed.sh');
          if (curlFailure === 0) {
            linkSync(downloadVictim, legacyOutput);
          } else {
            symlinkSync(downloadVictim, legacyOutput);
          }
        }
        const workflowRevision = '0123456789abcdef0123456789abcdef01234567';
        const expectedUrl = `https://raw.githubusercontent.com/QwenLM/qwen-code/${workflowRevision}/.github/scripts/maven-cache-seed.sh`;
        const downloadSource = join(dir, 'remote-maven-cache-seed.sh');
        writeFileSync(
          downloadSource,
          readFileSync('.github/scripts/maven-cache-seed.sh', 'utf8'),
        );
        mkdirSync(join(dir, 'bin'), { recursive: true });
        writeFileSync(
          join(dir, 'bin', 'curl'),
          `#!/bin/sh
url='${expectedUrl}'
output=''
has_fail=0
for arg in "$@"; do
  if [ "$arg" = '--fail' ]; then
    has_fail=1
  fi
done
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then
    output="$2"
    shift 2
  else
    url="$1"
    shift
  fi
done
[ "$url" = "\${EXPECTED_URL}" ] || { printf 'unexpected helper URL: %s\\n' "$url" >&2; exit 64; }
case "$output" in
  "\${RUNNER_TEMP}"/maven-cache-seed.??????) ;;
  *) printf 'unsafe helper output: %s\\n' "$output" >&2; exit 65 ;;
esac
[ -f "$output" ] && [ ! -L "$output" ] || { printf 'helper output is not a fresh regular file\\n' >&2; exit 65; }
[ "$(stat -Lc '%h' "$output")" = "1" ] || { printf 'helper output has an extra link\\n' >&2; exit 65; }
printf '%s' "$output" > "\${RUNNER_TEMP}/helper-output.log"
if [ "\${FETCH_HTTP_STATUS:-200}" != "404" ] && [ "$has_fail" -ne 1 ]; then
  printf 'missing --fail\\n' >&2
  exit 66
fi
printf '%s\\n' "$url" >> "\${RUNNER_TEMP}/helper-url.log"
if [ "\${FETCH_HTTP_STATUS:-200}" = "404" ]; then
  printf '404: Not Found\\n' > "$output"
  cp "$output" "\${RUNNER_TEMP}/helper-response.log"
  if [ "$has_fail" -eq 1 ]; then
    printf 'stub: HTTP 404\\n' >&2
    exit 22
  fi
  exit 0
fi
if [ "\${FETCH_FAILURE:-0}" -ne 0 ]; then
  printf 'injected helper fetch failure\\n' >&2
  exit "\${FETCH_FAILURE}"
fi
cp "\${HELPER_DOWNLOAD_SOURCE}" "$output"
`,
          { mode: 0o755 },
        );
        const stub = `
          mvn() {
            printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
            ${echoDenied ? 'exec 1>&-' : ''}
            ${cleanupDenied ? 'chmod a-w "${RUNNER_TEMP}"' : ''}
            ${nonzeroCleanup ? 'return 37' : ''}
          }
        `;
        let scriptBody =
          curlFailure === 404 && removeFailFlag
            ? body.replace('curl --fail', 'curl')
            : body;
        expect(scriptBody.includes('curl --fail')).toBe(!removeFailFlag);
        if (mutation === 'no-cleanup') {
          expect(scriptBody).toContain("trap 'seed_helper_status=$?;");
          scriptBody = scriptBody
            .split('\n')
            .filter(
              (line) =>
                !line.trimStart().startsWith("trap 'seed_helper_status="),
            )
            .join('\n');
          expect(scriptBody).not.toContain("trap 'seed_helper_status=$?;");
        }
        if (mutation === 'delete-workspace') {
          scriptBody = scriptBody.replace(
            'source "${seed_helper}"',
            'source "${seed_helper}"\nrm -f -- "${seed_helper}"',
          );
        }
        const executableBody = failSourceGuard
          ? scriptBody.replace(
              'source "${seed_helper}"',
              'findmnt() { return 1; }\nsource "${seed_helper}"',
            )
          : scriptBody;
        try {
          const result = spawnSync(
            'bash',
            ['-e', '-c', `${stub}\n${executableBody}`],
            {
              cwd: workspace,
              encoding: 'utf8',
              timeout: 15000,
              env: {
                ...process.env,
                HOME: home,
                PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
                RUNNER_TEMP: runnerTemp,
                GITHUB_WORKSPACE: workspace,
                HELPER_DOWNLOAD_SOURCE: downloadSource,
                GITHUB_REPOSITORY: 'QwenLM/qwen-code',
                GITHUB_SHA: workflowRevision,
                EXPECTED_URL: expectedUrl,
                FETCH_FAILURE: `${curlFailure}`,
                FETCH_HTTP_STATUS: curlFailure === 404 ? '404' : '200',
                MATRIX_JAVA: '11',
                TIER: 'fast',
              },
            },
          );
          expect(result.error, body).toBeUndefined();
          const seedSucceeded =
            helperExists || (curlFailure === 0 && !failSourceGuard);
          expect(result.status, result.stderr).toBe(
            nonzeroCleanup
              ? 37
              : failSourceGuard
                ? 1
                : seedSucceeded
                  ? 0
                  : curlFailure === 404 && removeFailFlag
                    ? 127
                    : 1,
          );
          expect(readFileSync(hostJar, 'utf8')).toBe('host\n');
          if (!helperExists) {
            expect(readFileSync(downloadVictim, 'utf8')).toBe('original\n');
          }
          const downloadPath = helperExists
            ? null
            : readFileSync(join(runnerTemp, 'helper-output.log'), 'utf8');
          expect(existsSync(join(runnerTemp, 'm2-repo'))).toBe(
            helperExists || curlFailure === 0,
          );
          expect(
            readdirSync(runnerTemp).filter((name) =>
              /^maven-cache-seed\..{6}$/.test(name),
            ),
          ).toHaveLength(mutation === 'no-cleanup' || cleanupDenied ? 1 : 0);
          if (echoDenied) {
            expect(result.stdout).toBe('');
            expect(result.stderr).toContain('Permission denied');
            expect(result.stderr).toMatch(
              /echo: write error: Bad file descriptor/,
            );
          } else if (cleanupDenied) {
            expect(result.stderr).toContain('Permission denied');
            expect(result.stdout).toContain(
              '::warning::Maven cache seed helper cleanup failed',
            );
          } else {
            expect(result.stdout).not.toContain(
              '::warning::Maven cache seed helper cleanup failed',
            );
          }
          if (helperExists) {
            expect(
              existsSync(
                join(workspace, '.github', 'scripts', 'maven-cache-seed.sh'),
              ),
            ).toBe(mutation !== 'delete-workspace');
          }
          if (seedSucceeded) {
            expect(
              statSync(
                join(runnerTemp, 'm2-repo', 'org', 'example', 'host.jar'),
              ).nlink,
            ).toBe(2);
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(true);
            expect(result.stderr).not.toContain(
              'injected helper fetch failure',
            );
          } else if (failSourceGuard) {
            expect(result.stdout).toContain(
              'filesystem boundaries could not be inspected',
            );
            expect(statSync(hostJar).nlink).toBe(1);
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(false);
          } else if (curlFailure === 404) {
            if (removeFailFlag) {
              expect(result.stderr).toContain('404:: command not found');
            } else {
              expect(result.stderr).toContain('stub: HTTP 404');
              expect(result.stdout).toContain(
                'Maven cache seed helper is unavailable at workflow revision',
              );
              expect(result.stderr).not.toContain('404:: command not found');
            }
            expect(existsSync(downloadPath)).toBe(false);
            expect(
              readFileSync(join(runnerTemp, 'helper-response.log'), 'utf8'),
            ).toBe('404: Not Found\n');
            expect(statSync(hostJar).nlink).toBe(1);
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(false);
          } else {
            expect(statSync(hostJar).nlink).toBe(1);
            expect(result.stderr).toContain('injected helper fetch failure');
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(false);
          }
          expect(existsSync(join(runnerTemp, 'helper-url.log'))).toBe(
            !helperExists,
          );
          if (!helperExists) {
            expect(
              readFileSync(join(runnerTemp, 'helper-url.log'), 'utf8'),
            ).toBe(`${expectedUrl}\n`);
          }
        } finally {
          if (cleanupDenied) chmodSync(runnerTemp, 0o755);
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'preserves step status when the cleanup log pipe closes',
    async () => {
      const traps = readSeedHelperSteps().flatMap(({ run }) =>
        readStepTraps(run),
      );
      expect(traps).toHaveLength(6);
      expect(new Set(traps.map((entry) => entry.trim())).size).toBe(1);
      const [trap] = traps;
      for (const expected of [0, 37]) {
        for (const closingPipe of [false, true]) {
          const dir = mkdtempSync(join(tmpdir(), 'sdk-java-seed-log-pipe-'));
          let reader;
          let writer;
          let closed = false;
          const closePorts = () => {
            if (closed) return;
            closed = true;
            if (reader !== undefined) closeSync(reader);
            if (writer !== undefined) closeSync(writer);
          };
          try {
            const helper = join(dir, 'maven-cache-seed.fixture');
            // rm -f fails on a directory regardless of DAC capabilities.
            mkdirSync(helper, { recursive: true });
            const workspace = join(dir, 'workspace');
            const workspaceHelper = join(
              workspace,
              '.github',
              'scripts',
              'maven-cache-seed.sh',
            );
            mkdirSync(dirname(workspaceHelper), { recursive: true });
            const workspaceHelperContents = readFileSync(
              '.github/scripts/maven-cache-seed.sh',
              'utf8',
            );
            // The armed trap must leave the fixture workspace helper untouched.
            writeFileSync(workspaceHelper, workspaceHelperContents);
            if (closingPipe) {
              const fifo = join(dir, 'warning.fifo');
              execFileSync('mkfifo', [fifo]);
              reader = openSync(fifo, 'r+');
              writer = openSync(fifo, 'w');
            }
            const result = await new Promise((resolve, reject) => {
              const child = spawn(
                'bash',
                [
                  '-e',
                  '-c',
                  `seed_helper="\${HELPER_PATH}"\n${trap}\nIFS= read -r _ || true\nexit ${expected}`,
                ],
                {
                  cwd: workspace,
                  stdio: ['pipe', writer ?? 'pipe', 'pipe'],
                  env: {
                    ...process.env,
                    RUNNER_TEMP: dir,
                    GITHUB_WORKSPACE: workspace,
                    HELPER_PATH: helper,
                    LC_ALL: 'C',
                  },
                },
              );
              let stdout = '';
              let stderr = '';
              if (child.stdout) child.stdout.setEncoding('utf8');
              child.stderr.setEncoding('utf8');
              child.stdout?.on('data', (chunk) => {
                stdout += chunk;
              });
              child.stderr.on('data', (chunk) => {
                stderr += chunk;
              });
              // Make the pipe loss deterministic before allowing the exit trap.
              child.once('spawn', () => {
                closePorts();
                child.stdin.end();
              });
              const timeout = setTimeout(() => {
                child.kill('SIGTERM');
                reject(new Error('log-pipe probe timed out'));
              }, 15000);
              child.once('error', (error) => {
                clearTimeout(timeout);
                closePorts();
                reject(error);
              });
              child.once('close', (status, signal) => {
                clearTimeout(timeout);
                resolve({ status, signal, stdout, stderr });
              });
            });
            expect(result.signal, result.stderr).toBeNull();
            expect(result.status, result.stderr).toBe(expected);
            expect(result.stderr).toContain('Is a directory');
            if (!closingPipe) {
              expect(
                result.stdout
                  .split('\n')
                  .filter((line) =>
                    line.startsWith(
                      '::warning::Maven cache seed helper cleanup failed',
                    ),
                  ),
              ).toHaveLength(1);
              expect(result.stdout).toContain(helper);
            }
            expect(lstatSync(helper).isDirectory()).toBe(true);
            expect(readFileSync(workspaceHelper, 'utf8')).toBe(
              workspaceHelperContents,
            );
          } finally {
            closePorts();
            rmSync(dir, { recursive: true, force: true });
          }
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32').each(
    [
      { scenario: 'device mismatch', hostDevice: '17', jobDevice: '29' },
      { scenario: 'unknown devices', hostDevice: '', jobDevice: '' },
      {
        scenario: 'copy failure on the same device',
        hostDevice: '17',
        jobDevice: '17',
        cpExit: 1,
      },
      {
        scenario: 'read-only inherited directories',
        hostDevice: '17',
        jobDevice: '29',
        readOnly: true,
      },
      {
        scenario: 'repository root symlink',
        hostDevice: '17',
        jobDevice: '29',
        rootSymlink: true,
      },
      {
        scenario: 'cleanup failure',
        hostDevice: '17',
        jobDevice: '29',
        cleanupFailure: true,
      },
      {
        scenario: 'permission repair failure',
        hostDevice: '17',
        jobDevice: '17',
        repairFailure: true,
      },
      {
        scenario: 'repository root dangling symlink',
        hostDevice: '17',
        jobDevice: '29',
        danglingRootSymlink: true,
      },
    ].filter(
      ({ readOnly }) =>
        !readOnly || (process.getuid?.() !== 0 && process.platform === 'linux'),
    ),
  )(
    'cold-starts safely after $scenario',
    ({
      scenario,
      hostDevice,
      jobDevice,
      cpExit = 0,
      readOnly = false,
      rootSymlink = false,
      danglingRootSymlink = false,
      cleanupFailure = false,
      repairFailure = false,
    }) => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-cold-seed-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const jobLocal = join(runnerTemp, 'm2-repo');
      const repoContents =
        rootSymlink || danglingRootSymlink
          ? join(runnerTemp, 'aliased-job-cache')
          : jobLocal;
      const hostMarker = join(
        home,
        '.m2',
        'repository',
        'com',
        'acme',
        'host.jar',
      );
      const partial = join(repoContents, 'com', 'acme', 'incomplete.jar');
      mkdirSync(dirname(hostMarker), { recursive: true });
      mkdirSync(dirname(partial), { recursive: true });
      writeFileSync(hostMarker, 'host\n');
      writeFileSync(partial, 'partial\n');
      symlinkSync(hostMarker, join(dirname(partial), 'host-alias.jar'));
      if (rootSymlink) {
        symlinkSync(repoContents, jobLocal, 'dir');
      }
      if (danglingRootSymlink) {
        symlinkSync(join(runnerTemp, 'dangling-job-cache'), jobLocal, 'dir');
      }
      if (readOnly) {
        chmodSync(jobLocal, 0o555);
        chmodSync(dirname(partial), 0o000);
      }
      if (repairFailure) {
        chmodSync(dirname(hostMarker), 0o555);
      }
      writeDeviceProbe(dir, {
        hostDevice,
        jobDevice,
        cpExit,
        statExit: scenario === 'unknown devices' ? 47 : 0,
      });
      if (cleanupFailure) {
        writeFileSync(
          join(dir, 'bin', 'find'),
          '#!/bin/sh\ncase "$*" in\n  *" -mindepth 1 -delete") exit 7 ;;\n  *) exec /usr/bin/find "$@" ;;\nesac\n',
          { mode: 0o755 },
        );
      }
      if (repairFailure) {
        writeFileSync(
          join(dir, 'bin', 'chmod'),
          '#!/bin/sh\nif [ "$1" = "u+rwx" ] && [ "$2" = "${QWEN_TEST_UNREPAIRABLE}" ]; then\n  printf \'%s\\n\' "$*" >> "${RUNNER_TEMP}/repair-failed.log"\n  printf \'chmod: injected permission repair failure\\n\' >&2\n  exit 42\nfi\nexec /bin/chmod "$@"\n',
          { mode: 0o755 },
        );
        writeFileSync(
          join(dir, 'bin', 'find'),
          '#!/bin/sh\ncase "$*" in\n  *" -mindepth 1 -delete"*) printf \'%s\\n\' "$*" >> "${RUNNER_TEMP}/cleanup-calls" ;;\nesac\nexec /usr/bin/find "$@"\n',
          { mode: 0o755 },
        );
        writeFileSync(
          join(dir, 'bin', 'touch'),
          '#!/bin/sh\nprintf \'touch attempted\\n\' >> "${RUNNER_TEMP}/touch-calls"\nexit 17\n',
          { mode: 0o755 },
        );
      }
      const hostMode = statSync(hostMarker).mode;
      const env = {
        ...process.env,
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: home,
        RUNNER_TEMP: runnerTemp,
        GITHUB_WORKSPACE: join(dir, 'workspace'),
        QWEN_TEST_UNREPAIRABLE: dirname(partial),
        MATRIX_JAVA: '11',
        TIER: 'fast',
      };
      const stubs = `
      mvn() {
        printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
        return 0
      }
    `;
      const guardStart = body.indexOf(
        'if [ -L "${RUNNER_TEMP}/m2-repo" ]; then',
      );
      const guardEnd = body.indexOf('# Drop resolver', guardStart);
      expect(guardStart).toBeGreaterThanOrEqual(0);
      expect(guardEnd).toBeGreaterThan(guardStart);
      const legacyBody =
        body.slice(0, guardStart) +
        'seed_stale_repo=""\n' +
        'if [ -d "${HOME}/.m2/repository" ]; then\n' +
        '  cp -aln "${HOME}/.m2/repository" "${RUNNER_TEMP}/m2-repo" || echo "::warning::Maven cache seed failed (cp exit $?); this leg will resolve Maven dependencies from the network"\nfi\n' +
        body
          .slice(guardEnd)
          .replaceAll('-delete || exit 1', '-delete 2>/dev/null || true');
      expect(legacyBody).toContain(
        'cp -aln "${HOME}/.m2/repository" "${RUNNER_TEMP}/m2-repo"',
      );
      const legacySyntax = spawnSync('bash', ['-n', '-c', legacyBody], {
        encoding: 'utf8',
      });
      expect(legacySyntax.status, legacySyntax.stderr).toBe(0);
      try {
        const legacyResult = spawnSync(
          'bash',
          ['-e', '-c', `${stubs}\n${legacyBody}`],
          { encoding: 'utf8', timeout: 15000, env },
        );
        expect(legacyResult.status, legacyResult.stderr).toBe(0);
        expect(existsSync(join(runnerTemp, 'cp-calls'))).toBe(true);
        if (readOnly) {
          // Inaccessible traversal makes existsSync false even for a real file.
          chmodSync(dirname(partial), 0o700);
          expect(readFileSync(partial, 'utf8')).toBe('partial\n');
          chmodSync(dirname(partial), 0o000);
        } else if (danglingRootSymlink) {
          expect(lstatSync(jobLocal).isSymbolicLink()).toBe(true);
        } else {
          expect(existsSync(partial)).toBe(true);
        }
        rmSync(join(runnerTemp, 'cp-calls'));
        const mvnCalls = join(runnerTemp, 'mvn-calls');
        const priorCalls = readFileSync(mvnCalls, 'utf8')
          .trim()
          .split('\n').length;
        if (cleanupFailure || repairFailure) {
          rmSync(mvnCalls);
        }

        if (rootSymlink || danglingRootSymlink) {
          if (existsSync(jobLocal)) {
            renameSync(
              jobLocal,
              join(runnerTemp, 'legacy-cache-before-current'),
            );
          } else {
            rmSync(jobLocal, { force: true });
          }
          if (danglingRootSymlink) {
            rmSync(join(runnerTemp, 'dangling-job-cache'), {
              recursive: true,
              force: true,
            });
          }
          symlinkSync(
            rootSymlink ? repoContents : join(runnerTemp, 'dangling-job-cache'),
            jobLocal,
            'dir',
          );
          expect(lstatSync(jobLocal).isSymbolicLink()).toBe(true);
          if (danglingRootSymlink) {
            expect(existsSync(jobLocal)).toBe(false);
          }
        }
        const result = spawnSync('bash', ['-e', '-c', `${stubs}\n${body}`], {
          encoding: 'utf8',
          timeout: 15000,
          env,
        });
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(
          cleanupFailure || repairFailure ? 1 : 0,
        );
        expect(readFileSync(hostMarker, 'utf8')).toBe('host\n');
        expect(statSync(hostMarker).mode).toBe(hostMode);
        expect(existsSync(join(runnerTemp, 'cp-calls'))).toBe(
          hostDevice !== '' && hostDevice === jobDevice,
        );
        if (cleanupFailure || repairFailure) {
          expect(existsSync(partial)).toBe(false);
          const quarantinedPartial = globSync(
            'm2-repo.stale.*/com/acme/incomplete.jar',
            { cwd: runnerTemp },
          );
          expect(quarantinedPartial).toHaveLength(1);
          expect(
            readFileSync(join(runnerTemp, quarantinedPartial[0]), 'utf8'),
          ).toBe('partial\n');
          expect(existsSync(mvnCalls)).toBe(false);
          if (repairFailure) {
            expect(result.stderr).toContain(
              'injected permission repair failure',
            );
            expect(
              readFileSync(join(runnerTemp, 'repair-failed.log'), 'utf8'),
            ).toContain('u+rwx');
            expect(result.stdout).toContain('could not be repaired');
            expect(existsSync(join(runnerTemp, 'cleanup-calls'))).toBe(false);
            expect(existsSync(join(runnerTemp, 'touch-calls'))).toBe(false);
          }
        } else {
          expect(existsSync(partial)).toBe(rootSymlink || danglingRootSymlink);
          if (rootSymlink || danglingRootSymlink) {
            expect(lstatSync(jobLocal).isSymbolicLink()).toBe(false);
          }
          if (danglingRootSymlink) {
            expect(
              readFileSync(
                join(repoContents, 'com', 'acme', 'incomplete.jar'),
                'utf8',
              ),
            ).toBe('partial\n');
          }
          expect(readdirSync(jobLocal)).toHaveLength(0);
          expect(globSync('m2-repo.stale.*', { cwd: runnerTemp })).toHaveLength(
            0,
          );
          expect(result.stdout).toContain('using a clean job-local repository');
          expect(result.stdout).toContain(
            cpExit === 0
              ? 'hard links are unavailable'
              : `Maven cache seed failed (cp exit ${cpExit})`,
          );
          if (cpExit !== 0) {
            expect(result.stdout).not.toContain('hard links are unavailable');
            expect(
              existsSync(join(jobLocal, 'com', 'acme', 'cp-partial.jar')),
            ).toBe(false);
          }
          expect(
            readFileSync(mvnCalls, 'utf8').trim().split('\n'),
          ).toHaveLength(priorCalls + 1);
        }
        if (scenario === 'unknown devices') {
          rmSync(mvnCalls);
          for (const assignment of [
            'seed_source_device="$(stat -Lc \'%d\' "${HOME}/.m2/repository" || true)"',
            'seed_job_device="$(stat -Lc \'%d\' "${RUNNER_TEMP}/m2-repo" || true)"',
          ]) {
            expect(body).toContain(assignment);
            const mutant = body.replace(
              assignment,
              assignment.replace(' || true', ''),
            );
            const failedProbe = spawnSync(
              'bash',
              ['-e', '-c', `${stubs}\n${mutant}`],
              { encoding: 'utf8', timeout: 15000, env },
            );
            expect(failedProbe.status, failedProbe.stderr).toBe(47);
            expect(failedProbe.stderr).toContain('injected stat failure');
            expect(existsSync(mvnCalls)).toBe(false);
            expect(existsSync(join(runnerTemp, 'cp-calls'))).toBe(false);
          }
        }
      } finally {
        if (readOnly || repairFailure) {
          const repaired = spawnSync(
            'find',
            [dir, '-type', 'd', '-exec', 'chmod', 'u+rwx', '{}', ';'],
            { encoding: 'utf8', timeout: 5000, env: process.env },
          );
          expect(repaired.status, repaired.stderr).toBe(0);
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps a quarantine deletion failure non-fatal and observable',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-quarantine-delete-'));
      const runnerTemp = join(dir, 'runner-temp');
      const jobLocal = join(runnerTemp, 'm2-repo');
      const partial = join(jobLocal, 'com', 'acme', 'incomplete.jar');
      mkdirSync(dirname(partial), { recursive: true });
      writeFileSync(partial, 'partial\n');
      writeDeviceProbe(dir, { hostDevice: '17', jobDevice: '17' });
      writeFileSync(
        join(dir, 'bin', 'rm'),
        '#!/bin/sh\nif [ "$1" = "--help" ]; then\n  printf \'rm [options] [--one-file-system]\\n\'\n  exit 0\nfi\nfor target in "$@"; do\n  case "$target" in\n    "${RUNNER_TEMP}/m2-repo.stale."*)\n      printf \'%s\\n\' "$*" >> "${RUNNER_TEMP}/quarantine-delete.log"\n      printf \'rm: injected quarantine deletion failure\\n\' >&2\n      exit 23\n      ;;\n  esac\ndone\nexec /bin/rm "$@"\n',
        { mode: 0o755 },
      );
      expect(existsSync(join(dir, 'home', '.m2', 'repository'))).toBe(false);
      const stub = `
        mvn() {
          printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
        }
      `;
      try {
        const result = spawnSync('bash', ['-e', '-c', `${stub}\n${body}`], {
          encoding: 'utf8',
          timeout: 15000,
          env: {
            ...process.env,
            LC_ALL: 'C',
            PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
            HOME: join(dir, 'home'),
            RUNNER_TEMP: runnerTemp,
            MATRIX_JAVA: '11',
            TIER: 'fast',
          },
        });
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(0);
        const retained = globSync('m2-repo.stale.*', { cwd: runnerTemp });
        expect(retained).toHaveLength(1);
        expect(
          readFileSync(
            join(runnerTemp, retained[0], 'com', 'acme', 'incomplete.jar'),
            'utf8',
          ),
        ).toBe('partial\n');
        expect(result.stdout).toContain(
          `Maven cache was left in quarantine at ${join(runnerTemp, retained[0])}`,
        );
        expect(result.stderr).toContain('injected quarantine deletion failure');
        expect(
          readFileSync(
            join(runnerTemp, 'quarantine-delete.log'),
            'utf8',
          ).trim(),
        ).toBe(`-rf --one-file-system -- ${join(runnerTemp, retained[0])}`);
        expect(
          readFileSync(join(runnerTemp, 'mvn-calls'), 'utf8')
            .trim()
            .split('\n'),
        ).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'bounds quarantine reclamation across jobs',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      const stub = `
        mvn() {
          printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
        }
      `;
      for (const reclaimFails of [false, true]) {
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-reclaim-old-'));
        const runnerTemp = join(dir, 'runner-temp');
        const oldStale = join(runnerTemp, 'm2-repo.stale.previous');
        const oldArtifact = join(oldStale, 'com', 'acme', 'old.jar');
        mkdirSync(dirname(oldArtifact), { recursive: true });
        writeFileSync(oldArtifact, 'previous\n');
        if (!reclaimFails) {
          chmodSync(oldStale, 0o555);
          chmodSync(dirname(oldArtifact), 0o000);
        }
        writeDeviceProbe(dir, { hostDevice: '', jobDevice: '' });
        if (reclaimFails) {
          writeFileSync(
            join(dir, 'bin', 'rm'),
            '#!/bin/sh\nif [ "$1" = "--help" ]; then\n  printf \'rm [options] [--one-file-system]\\n\'\n  exit 0\nfi\nfor target in "$@"; do\n  if [ "$target" = "${QWEN_TEST_STALE}" ]; then\n    printf \'%s\\n\' "$*" >> "${RUNNER_TEMP}/quarantine-delete.log"\n    printf \'rm: injected historical quarantine failure\\n\' >&2\n    exit 19\n  fi\ndone\nexec /bin/rm "$@"\n',
            { mode: 0o755 },
          );
        }
        const env = {
          ...process.env,
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          HOME: join(dir, 'home'),
          RUNNER_TEMP: runnerTemp,
          QWEN_TEST_STALE: oldStale,
          MATRIX_JAVA: '11',
          TIER: 'fast',
        };
        try {
          const result = spawnSync('bash', ['-e', '-c', `${stub}\n${body}`], {
            encoding: 'utf8',
            timeout: 15000,
            env,
          });
          expect(result.error, body).toBeUndefined();
          const remaining = globSync('m2-repo.stale.*', { cwd: runnerTemp });
          if (reclaimFails) {
            expect(result.status, result.stderr).toBe(1);
            expect(remaining).toEqual(['m2-repo.stale.previous']);
            expect(
              readFileSync(
                join(runnerTemp, 'quarantine-delete.log'),
                'utf8',
              ).trim(),
            ).toBe(`-rf --one-file-system -- ${oldStale}`);
            expect(result.stdout).toContain('could not be reclaimed');
            expect(result.stderr).toContain(
              'injected historical quarantine failure',
            );
            expect(existsSync(join(runnerTemp, 'm2-repo'))).toBe(false);
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(false);
            expect(readFileSync(oldArtifact, 'utf8')).toBe('previous\n');
          } else {
            expect(result.status, result.stderr).toBe(0);
            expect(remaining).toHaveLength(0);
            expect(existsSync(oldArtifact)).toBe(false);
            expect(readdirSync(join(runnerTemp, 'm2-repo'))).toHaveLength(0);
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(true);
          }
        } finally {
          if (existsSync(oldStale)) {
            chmodSync(oldStale, 0o755);
          }
          if (existsSync(dirname(oldArtifact))) {
            chmodSync(dirname(oldArtifact), 0o755);
          }
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'reclaims a dangling historical quarantine through the full seed loop',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      const linkGuard = ' || [ -L "${seed_previous_stale_repo}" ]';
      expect(body).toContain(linkGuard);
      const stub = `
        mvn() {
          printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
        }
      `;
      for (const removeLinkGuard of [false, true]) {
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-reclaim-link-'));
        const runnerTemp = join(dir, 'runner-temp');
        const stale = join(runnerTemp, 'm2-repo.stale.dangling');
        mkdirSync(runnerTemp, { recursive: true });
        symlinkSync(join(runnerTemp, 'missing-target'), stale, 'dir');
        expect(existsSync(stale)).toBe(false);
        expect(lstatSync(stale).isSymbolicLink()).toBe(true);
        writeDeviceProbe(dir, { hostDevice: '', jobDevice: '' });
        const testBody = removeLinkGuard ? body.replace(linkGuard, '') : body;
        const env = {
          ...process.env,
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          HOME: join(dir, 'home'),
          RUNNER_TEMP: runnerTemp,
          GITHUB_WORKSPACE: join(dir, 'workspace'),
          MATRIX_JAVA: '11',
          TIER: 'fast',
        };
        try {
          const result = spawnSync(
            'bash',
            ['-e', '-c', `${stub}\n${testBody}`],
            { encoding: 'utf8', timeout: 15000, env },
          );
          expect(result.error, testBody).toBeUndefined();
          expect(result.status, testBody + result.stderr).toBe(0);
          expect(
            lstatSync(stale, { throwIfNoEntry: false })?.isSymbolicLink(),
          ).toBe(removeLinkGuard ? true : undefined);
          expect(globSync('m2-repo.stale.*', { cwd: runnerTemp })).toEqual(
            removeLinkGuard ? ['m2-repo.stale.dangling'] : [],
          );
          expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(true);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'stops Maven when the old repository cannot be quarantined',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      const moveGuard =
        'mv "${RUNNER_TEMP}/m2-repo" "${seed_stale_repo}" || exit 1';
      expect(body).toContain(moveGuard);
      for (const tolerateMoveFailure of [false, true]) {
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-move-failure-'));
        const runnerTemp = join(dir, 'runner-temp');
        const jobLocal = join(runnerTemp, 'm2-repo');
        const outside = join(dir, 'outside');
        const partial = join(jobLocal, 'partial.txt');
        const outsidePartial = join(outside, 'partial.txt');
        mkdirSync(jobLocal, { recursive: true });
        mkdirSync(outside, { recursive: true });
        writeFileSync(partial, 'partial\n');
        writeFileSync(outsidePartial, 'outside unchanged\n');
        symlinkSync(outside, join(jobLocal, 'vendor'), 'dir');
        mkdirSync(join(dir, 'bin'));
        writeFileSync(
          join(dir, 'bin', 'mv'),
          '#!/bin/sh\nif [ "$1" = "${RUNNER_TEMP}/m2-repo" ]; then\n  printf \'%s\\n\' "$*" >> "${RUNNER_TEMP}/move-failure.log"\n  printf \'mv: injected quarantine failure\\n\' >&2\n  exit 19\nfi\nexec /bin/mv "$@"\n',
          { mode: 0o755 },
        );
        const testBody = tolerateMoveFailure
          ? body.replace(moveGuard, `${moveGuard.replace('exit 1', 'true')}`)
          : body;
        expect(testBody).toContain(
          tolerateMoveFailure
            ? '-repo" "${seed_stale_repo}" || true'
            : '-repo" "${seed_stale_repo}" || exit 1',
        );
        const env = {
          ...process.env,
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          HOME: join(dir, 'home'),
          RUNNER_TEMP: runnerTemp,
          MATRIX_JAVA: '11',
          TIER: 'fast',
        };
        const stub = `
          mvn() {
            mkdir -p "\${RUNNER_TEMP}/m2-repo/vendor/acme/new-dependency" || return "$?"
            printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
          }
        `;
        try {
          const result = spawnSync(
            'bash',
            ['-e', '-c', `${stub}\n${testBody}`],
            {
              encoding: 'utf8',
              timeout: 15000,
              env,
            },
          );
          expect(result.error, testBody).toBeUndefined();
          expect(result.status, testBody).toBe(tolerateMoveFailure ? 0 : 1);
          expect(result.stderr).toContain('injected quarantine failure');
          expect(
            readFileSync(join(runnerTemp, 'move-failure.log'), 'utf8'),
          ).toContain(jobLocal);
          expect(readFileSync(partial, 'utf8')).toBe('partial\n');
          expect(readFileSync(outsidePartial, 'utf8')).toBe(
            'outside unchanged\n',
          );
          const newDependency = join(outside, 'acme', 'new-dependency');
          if (tolerateMoveFailure) {
            expect(existsSync(newDependency)).toBe(true);
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(true);
          } else {
            expect(existsSync(newDependency)).toBe(false);
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(false);
            expect(
              globSync('m2-repo.stale.*', { cwd: runnerTemp }),
            ).toHaveLength(0);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'preserves intended semantics when quarantine permission repair fails',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      const repairScan =
        'find -P "$1" -xdev -type d ! -perm -u=rwx ! -exec chmod u+rwx {} \\; -print -quit';
      const unrepairableGuard = '[ -z "${unrepairable}" ] || return 1';
      expect(body).toContain(repairScan);
      expect(body).toContain(unrepairableGuard);
      for (const prior of [true, false]) {
        for (const ignoreRepairFailure of [false, true]) {
          const dir = mkdtempSync(join(tmpdir(), 'sdk-java-repair-stale-'));
          const runnerTemp = join(dir, 'runner-temp');
          const jobLocal = join(runnerTemp, 'm2-repo');
          const quarantineRoot = prior
            ? join(runnerTemp, 'm2-repo.stale.injected')
            : jobLocal;
          const targetDir = join(quarantineRoot, 'com', 'acme');
          const artifact = join(targetDir, 'host.jar');
          mkdirSync(targetDir, { recursive: true });
          writeFileSync(artifact, 'host\n', { mode: 0o444 });
          // Keep the target itself removable so dropping the guard has an
          // observable consequence distinct from a raw filesystem failure.
          chmodSync(targetDir, 0o555);
          writeDeviceProbe(dir, { hostDevice: '', jobDevice: '' });
          writeFileSync(
            join(dir, 'bin', 'chmod'),
            '#!/bin/sh\ncase "$1:$2" in\n  u+rwx:"${RUNNER_TEMP}/m2-repo"*/com/acme)\n    /bin/chmod "$@" || exit "$?"\n    printf \'%s\\n\' "$*" >> "${RUNNER_TEMP}/repair-failed.log"\n    printf \'chmod: injected permission repair failure\\n\' >&2\n    exit 39\n    ;;\nesac\nexec /bin/chmod "$@"\n',
            { mode: 0o755 },
          );
          const testBody = ignoreRepairFailure
            ? body.replace(unrepairableGuard, ': "${unrepairable}"')
            : body;
          expect(testBody).toContain(repairScan);
          expect(testBody).toContain(
            ignoreRepairFailure ? ': "${unrepairable}"' : unrepairableGuard,
          );
          const env = {
            ...process.env,
            LC_ALL: 'C',
            PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
            HOME: join(dir, 'home'),
            RUNNER_TEMP: runnerTemp,
            MATRIX_JAVA: '11',
            TIER: 'fast',
          };
          const stub = `
            mvn() {
              printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
            }
          `;
          try {
            const result = spawnSync(
              'bash',
              ['-e', '-c', `${stub}\n${testBody}`],
              { encoding: 'utf8', timeout: 15000, env },
            );
            expect(result.error, testBody).toBeUndefined();
            expect(result.stderr, testBody).toContain(
              'injected permission repair failure',
            );
            expect(
              readFileSync(join(runnerTemp, 'repair-failed.log'), 'utf8'),
            ).toContain('u+rwx');
            expect(
              existsSync(join(runnerTemp, 'mvn-calls')),
              JSON.stringify({
                prior,
                ignoreRepairFailure,
                status: result.status,
                stdout: result.stdout,
                stderr: result.stderr,
              }),
            ).toBe(!prior || ignoreRepairFailure);
            if (prior) {
              expect(result.status).toBe(ignoreRepairFailure ? 0 : 1);
              expect(existsSync(jobLocal)).toBe(ignoreRepairFailure);
              expect(existsSync(artifact)).toBe(!ignoreRepairFailure);
              if (!ignoreRepairFailure) {
                expect(result.stdout).toContain('could not be reclaimed');
              }
            } else {
              expect(result.status).toBe(0);
              const retained = globSync('m2-repo.stale.*/com/acme/host.jar', {
                cwd: runnerTemp,
              });
              expect(retained).toHaveLength(ignoreRepairFailure ? 0 : 1);
              if (!ignoreRepairFailure) {
                expect(
                  readFileSync(join(runnerTemp, retained[0]), 'utf8'),
                ).toBe('host\n');
                expect(result.stdout).toContain(
                  'Maven cache was left in quarantine at',
                );
              }
            }
          } finally {
            const repair = spawnSync(
              'find',
              [dir, '-type', 'd', '-exec', 'chmod', 'u+rwx', '{}', ';'],
              { env: process.env, encoding: 'utf8', timeout: 5000 },
            );
            expect(repair.status, repair.stderr).toBe(0);
            rmSync(dir, { recursive: true, force: true });
          }
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0).each([
    ...['history', 'seed'].flatMap((stage) =>
      [
        'unreadable',
        'nested',
        'root',
        'sibling',
        'space',
        'alias',
        'uname-failure',
        'permission-scan-failure',
        'malformed',
        'findmnt-missing',
        'node-missing',
        'grandchild',
      ].map((scenario) => ({
        stage,
        scenario,
      })),
    ),
  ])(
    'checks mount boundaries before changing $stage cache ($scenario)',
    ({ stage, scenario }) => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      expect(body).toContain('kernel_name="$(uname -s)" || return "$?"');
      expect(body).toContain(
        'mount_table="$(findmnt -J -n -o TARGET)" || return "$?"',
      );
      expect(body).toContain('fs.realpathSync.native');
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-mount-guard-'));
      const realRunnerTemp = join(
        dir,
        scenario === 'space' ? 'runner temp' : 'runner-temp',
      );
      mkdirSync(realRunnerTemp, { recursive: true });
      const runnerTemp =
        scenario === 'alias' ? join(dir, 'runner-alias') : realRunnerTemp;
      if (scenario === 'alias') {
        symlinkSync(realRunnerTemp, runnerTemp, 'dir');
      }
      const jobLocal = join(runnerTemp, 'm2-repo');
      const prior = stage === 'history';
      const quarantine = join(runnerTemp, 'm2-repo.stale.injected');
      const cache = prior ? quarantine : join(dir, 'home', '.m2', 'repository');
      const targetDir = join(cache, 'mounted');
      const artifact = join(targetDir, 'host.jar');
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(artifact, 'host\n', { mode: 0o444 });
      chmodSync(targetDir, 0o555);
      writeDeviceProbe(dir, { hostDevice: '17', jobDevice: '17' });
      const unavailable = new Set(['findmnt-missing', 'node-missing']);
      const isolatedPath = unavailable.has(scenario);
      if (isolatedPath) {
        for (const command of [
          'mkdir',
          'mktemp',
          'find',
          'mv',
          'cp',
          'rm',
          'chmod',
          'grep',
          'sed',
          'rmdir',
        ]) {
          if (command !== 'cp') {
            symlinkSync(`/usr/bin/${command}`, join(dir, 'bin', command));
          }
        }
        if (scenario === 'findmnt-missing') {
          symlinkSync(process.execPath, join(dir, 'bin', 'node'));
        }
      }
      writeFileSync(
        join(dir, 'bin', 'uname'),
        scenario === 'uname-failure'
          ? "#!/bin/sh\nprintf 'injected uname failure\\n' >&2\nexit 47"
          : '#!/bin/sh\nprintf Linux\n',
        { mode: 0o755 },
      );
      const physicalMountRoot = join(
        realpathSync(realRunnerTemp),
        prior ? 'm2-repo.stale.injected' : 'm2-repo',
      );
      const mountRoot = physicalMountRoot;
      const siblingMount = `${mountRoot}-other/mounted`;
      const mountTableTarget = [
        'unreadable',
        'permission-scan-failure',
        'malformed',
      ].includes(scenario)
        ? null
        : scenario === 'sibling'
          ? siblingMount
          : scenario === 'root'
            ? mountRoot
            : join(mountRoot, 'mounted');
      const tableTargetJson = mountTableTarget
        ? JSON.stringify(mountTableTarget).replace(/ /g, '\\u0020')
        : null;
      const mountTableJson =
        scenario === 'malformed'
          ? 'not json'
          : !tableTargetJson
            ? '{"filesystems":[]}'
            : scenario === 'grandchild'
              ? `{"filesystems":[{"target":"/","children":[{"target":"/mnt","children":[{"target":${tableTargetJson}}]}]}]}`
              : `{"filesystems":[{"target":"/","children":[{"target":${tableTargetJson}}]}]}`;
      if (scenario !== 'findmnt-missing') {
        writeFileSync(
          join(dir, 'bin', 'findmnt'),
          `#!/bin/sh
printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/findmnt-calls"
${scenario === 'unreadable' ? "printf 'injected mount table failure\\n' >&2\nexit 47" : 'printf \'%s\\n\' "${MOUNT_TABLE_JSON}"'}
`,
          { mode: 0o755 },
        );
      }
      if (scenario === 'permission-scan-failure') {
        writeFileSync(
          join(dir, 'bin', 'find'),
          `#!/bin/sh
case "$*" in
  *"-type d ! -perm -u=rwx"*) printf 'injected permission scan failure\\n' >&2; exit 41 ;;
esac
exec /usr/bin/find "$@"
`,
          { mode: 0o755 },
        );
      }
      const jobArtifact = prior
        ? artifact
        : join(jobLocal, 'mounted', 'host.jar');
      const testBodies = [body];
      if (isolatedPath) {
        testBodies.push(
          body.replace(
            'local kernel_name mount_table',
            'local kernel_name mount_table\n return 0',
          ),
        );
      } else if (scenario === 'grandchild') {
        testBodies.push(
          body.replace(
            'pending.push(...(entry.children ?? []));',
            'if (entry.target === "/") { pending.push(...(entry.children ?? [])); }',
          ),
        );
      }
      try {
        for (const [arm, testBody] of testBodies.entries()) {
          const result = spawnSync(
            isolatedPath ? '/bin/bash' : 'bash',
            [
              '-e',
              '-c',
              `mvn() { printf 'mvn\\n' >> "\${RUNNER_TEMP}/mvn-calls"; }\n${testBody}`,
            ],
            {
              encoding: 'utf8',
              timeout: 15000,
              env: {
                ...process.env,
                PATH: isolatedPath
                  ? join(dir, 'bin')
                  : `${join(dir, 'bin')}:${process.env.PATH}`,
                HOME: join(dir, 'home'),
                RUNNER_TEMP: runnerTemp,
                MOUNT_TABLE_JSON: mountTableJson,
                LC_ALL: 'C',
              },
            },
          );
          expect(result.error, result.stderr).toBeUndefined();
          if (unavailable.has(scenario)) {
            const missingTool =
              scenario === 'node-missing' ? 'node' : 'findmnt';
            const lookup = spawnSync(
              '/bin/sh',
              ['-c', `command -v ${missingTool}`],
              {
                encoding: 'utf8',
                timeout: 5000,
                env: { ...process.env, PATH: join(dir, 'bin') },
              },
            );
            expect(lookup.status).not.toBe(0);
          }
          if (arm > 0) {
            expect(result.status, result.stdout + result.stderr).toBe(0);
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(true);
            if (prior) {
              expect(existsSync(jobArtifact)).toBe(false);
            } else {
              expect(statSync(dirname(jobArtifact)).mode & 0o777).not.toBe(
                0o555,
              );
            }
            continue;
          }
          if (scenario === 'uname-failure' || unavailable.has(scenario)) {
            expect(existsSync(join(runnerTemp, 'findmnt-calls'))).toBe(false);
            if (scenario === 'uname-failure') {
              expect(result.stderr).toContain('injected uname failure');
            }
          } else {
            expect(
              readFileSync(join(runnerTemp, 'findmnt-calls'), 'utf8'),
            ).toContain('-n -o TARGET');
          }
          const blocked = scenario !== 'sibling';
          const sourceInspectionFailed =
            stage === 'seed' &&
            [
              'unreadable',
              'uname-failure',
              'malformed',
              'findmnt-missing',
              'node-missing',
            ].includes(scenario);
          const preservedArtifact = sourceInspectionFailed
            ? artifact
            : jobArtifact;
          expect(
            result.status,
            JSON.stringify({
              scenario,
              stage,
              stdout: result.stdout,
              stderr: result.stderr,
            }),
          ).toBe(blocked ? 1 : 0);
          expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(!blocked);
          if (blocked) {
            expect(statSync(dirname(preservedArtifact)).mode & 0o777).toBe(
              0o555,
            );
            expect(readFileSync(preservedArtifact, 'utf8')).toBe('host\n');
            if (sourceInspectionFailed) {
              expect(existsSync(jobArtifact)).toBe(false);
            }
            if (prior) {
              expect(existsSync(jobLocal)).toBe(false);
              expect(result.stdout).toContain('could not be reclaimed');
            } else if (sourceInspectionFailed) {
              expect(result.stdout).toContain(
                'host cache mount boundaries are unsafe or uninspectable',
              );
            } else if (scenario !== 'permission-scan-failure') {
              expect(result.stdout).toContain(
                'filesystem boundaries could not be inspected',
              );
            }
          } else if (prior) {
            expect(existsSync(artifact)).toBe(false);
          } else {
            expect(statSync(dirname(jobArtifact)).mode & 0o777).toBe(0o755);
            expect(statSync(dirname(artifact)).mode & 0o777).toBe(0o555);
            expect(statSync(jobArtifact).nlink).toBe(2);
          }
          if (scenario === 'unreadable') {
            expect(result.stderr).toContain('injected mount table failure');
          }
          if (scenario === 'permission-scan-failure') {
            expect(result.stderr).toContain('injected permission scan failure');
          }
        }
      } finally {
        spawnSync(
          'find',
          [dir, '-type', 'd', '-exec', 'chmod', 'u+rwx', '{}', ';'],
          { env: process.env, encoding: 'utf8' },
        );
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'cold-starts instead of hardlinking a mounted host source',
    () => {
      const run = inlineMavenCacheHelper(
        parse(workflow).jobs.test.steps.find(
          (candidate) => candidate.name === 'Run Java SDK tests (self-hosted)',
        ).run,
      );
      const body = run.slice(
        run.indexOf('repo="${RUNNER_TEMP}/m2-repo"'),
        run.indexOf('mvn_status=0'),
      );
      const sourceGuard = 'if seed_mount_guard "${HOME}/.m2/repository"; then';
      expect(body).toContain(sourceGuard);
      const bypassedBody = body.replace(sourceGuard, 'if :; then');
      expect(bypassedBody).not.toContain(sourceGuard);
      for (const guarded of [true, false]) {
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-source-mount-'));
        const runnerTemp = join(dir, 'runner-temp');
        const home = join(dir, 'home');
        const sourceMount = join(home, '.m2', 'repository', 'vendor');
        const hostJar = join(sourceMount, 'host.jar');
        const localJar = join(runnerTemp, 'm2-repo', 'vendor', 'host.jar');
        mkdirSync(runnerTemp, { recursive: true });
        writeDeviceProbe(dir, { hostDevice: '17', jobDevice: '17' });
        mkdirSync(sourceMount, { recursive: true });
        writeFileSync(hostJar, 'host\n');
        chmodSync(sourceMount, 0o555);
        writeFileSync(
          join(dir, 'bin', 'findmnt'),
          '#!/bin/sh\nprintf \'%s\\n\' "${MOUNT_TABLE_JSON}"\n',
          { mode: 0o755 },
        );
        const table = JSON.stringify({
          filesystems: [{ target: sourceMount }],
        });
        try {
          const result = spawnSync(
            'bash',
            [
              '-e',
              '-c',
              `mvn() {
                if [ -f "\${RUNNER_TEMP}/m2-repo/vendor/host.jar" ]; then
                  printf 'rewritten by job\\n' > "\${RUNNER_TEMP}/m2-repo/vendor/host.jar"
                fi
                printf 'mvn\\n' >> "\${RUNNER_TEMP}/mvn-calls"
              }
              ${guarded ? body : bypassedBody}
              mvn clean test`,
            ],
            {
              encoding: 'utf8',
              timeout: 15000,
              env: {
                ...process.env,
                PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
                HOME: home,
                RUNNER_TEMP: runnerTemp,
                GITHUB_WORKSPACE: join(dir, 'workspace'),
                MOUNT_TABLE_JSON: table,
                LC_ALL: 'C',
              },
            },
          );
          expect(result.error).toBeUndefined();
          expect(result.status, result.stdout + result.stderr).toBe(0);
          expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(true);
          expect(statSync(sourceMount).mode & 0o777).toBe(0o555);
          if (guarded) {
            expect(result.stdout).toContain(
              'host cache mount boundaries are unsafe or uninspectable',
            );
            expect(existsSync(join(runnerTemp, 'cp-calls'))).toBe(false);
            expect(existsSync(localJar)).toBe(false);
            expect(statSync(hostJar).nlink).toBe(1);
            expect(readFileSync(hostJar, 'utf8')).toBe('host\n');
          } else {
            expect(existsSync(join(runnerTemp, 'cp-calls'))).toBe(true);
            expect(statSync(localJar).nlink).toBe(2);
            expect(readFileSync(hostJar, 'utf8')).toBe('rewritten by job\n');
          }
        } finally {
          spawnSync('find', [
            dir,
            '-type',
            'd',
            '-exec',
            'chmod',
            'u+rwx',
            '{}',
            ';',
          ]);
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it
    .skipIf(process.platform === 'win32')
    .each(['plain file', 'directory symlink', 'dangling symlink', 'directory'])(
    'reclaims a non-GNU quarantine root: $0',
    (kind) => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const helpers = run.slice(
        run.indexOf('seed_mount_guard() {'),
        run.indexOf('# Retry any reclaimed prior-job quarantine'),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-quarantine-kind-'));
      const root = join(dir, 'm2-repo.stale.injected');
      const outside = join(dir, 'outside');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'sentinel'), 'preserve\n', { mode: 0o444 });
      chmodSync(outside, 0o555);
      if (kind === 'plain file') {
        writeFileSync(root, 'partial\n');
      } else if (kind === 'directory symlink') {
        symlinkSync(outside, root, 'dir');
      } else if (kind === 'dangling symlink') {
        symlinkSync(join(dir, 'missing'), root, 'dir');
      } else {
        mkdirSync(root);
        writeFileSync(join(root, 'artifact'), 'discard\n');
        chmodSync(root, 0o555);
      }
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'rm'),
        '#!/bin/sh\nif [ "$1" = "--help" ]; then exit 64; fi\nexec /bin/rm "$@"\n',
        { mode: 0o755 },
      );
      try {
        const result = spawnSync(
          'bash',
          ['-e', '-c', `${helpers}\nseed_remove_quarantine "${root}"`],
          {
            encoding: 'utf8',
            timeout: 15000,
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              HOME: join(dir, 'home'),
              RUNNER_TEMP: dir,
              LC_ALL: 'C',
            },
          },
        );
        expect(result.error, helpers + result.stderr).toBeUndefined();
        expect(result.status, helpers + result.stderr).toBe(0);
        expect(lstatSync(root, { throwIfNoEntry: false })).toBeUndefined();
        expect(readFileSync(join(outside, 'sentinel'), 'utf8')).toBe(
          'preserve\n',
        );
        expect(statSync(outside).mode & 0o777).toBe(0o555);
      } finally {
        spawnSync(
          'find',
          [dir, '-type', 'd', '-exec', 'chmod', 'u+rwx', '{}', ';'],
          { encoding: 'utf8', env: process.env },
        );
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it
    .skipIf(process.platform === 'win32')
    .each([
      { scenario: 'inherited alias without host cache', hostCache: false },
      { scenario: 'inherited alias with host cache' },
      { scenario: 'alias copied from host cache', hostSeedAlias: true },
    ])(
    'keeps nested repository aliases out of Maven writes: $scenario',
    ({ hostCache = true, hostSeedAlias = false }) => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-nested-alias-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const jobLocal = join(runnerTemp, 'm2-repo');
      const externalCom = join(dir, 'external', 'com');
      const hostRepo = join(home, '.m2', 'repository');
      const hostArtifact = join(hostRepo, 'com', 'acme', 'host.jar');
      const outsidePartial = join(externalCom, 'acme', 'incomplete.txt');
      if (hostCache) {
        mkdirSync(dirname(hostArtifact), { recursive: true });
        writeFileSync(hostArtifact, 'host\n', { mode: 0o444 });
        if (hostSeedAlias) {
          symlinkSync(externalCom, join(hostRepo, 'com', 'vendor'), 'dir');
        }
      }
      mkdirSync(dirname(outsidePartial), { recursive: true });
      mkdirSync(jobLocal, { recursive: true });
      writeFileSync(outsidePartial, 'partial keep\n');
      if (!hostSeedAlias) {
        symlinkSync(externalCom, join(jobLocal, 'com'), 'dir');
      }
      writeDeviceProbe(dir, { hostDevice: '17', jobDevice: '17' });
      const env = {
        ...process.env,
        LC_ALL: 'C',
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: home,
        RUNNER_TEMP: runnerTemp,
        MATRIX_JAVA: '11',
        TIER: 'fast',
      };
      const relativeDependency = hostSeedAlias
        ? 'com/vendor/acme/new-dependency'
        : 'com/acme/new-dependency';
      const stubs = `
        mvn() {
          mkdir -p "\${RUNNER_TEMP}/m2-repo/${relativeDependency}" || return "$?"
          printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
        }
      `;
      if (hostSeedAlias) {
        expect(
          lstatSync(join(hostRepo, 'com', 'vendor')).isSymbolicLink(),
        ).toBe(true);
      } else {
        expect(lstatSync(join(jobLocal, 'com')).isSymbolicLink()).toBe(true);
      }
      try {
        const result = spawnSync(
          'bash',
          ['-e', '-c', `${stubs}\n${body}\nexit "\${mvn_status}"`],
          { encoding: 'utf8', timeout: 15000, env },
        );
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(0);
        expect(lstatSync(join(jobLocal, 'com')).isSymbolicLink()).toBe(false);
        expect(existsSync(join(jobLocal, relativeDependency))).toBe(true);
        expect(existsSync(hostRepo)).toBe(hostCache);
        if (hostCache) {
          expect(
            readFileSync(join(jobLocal, 'com', 'acme', 'host.jar'), 'utf8'),
          ).toBe('host\n');
        }
        if (hostSeedAlias) {
          expect(
            lstatSync(join(jobLocal, 'com', 'vendor')).isSymbolicLink(),
          ).toBe(false);
        }
        expect(existsSync(join(externalCom, 'acme', 'host.jar'))).toBe(false);
        expect(existsSync(join(externalCom, 'acme', 'new-dependency'))).toBe(
          false,
        );
        expect(readFileSync(outsidePartial, 'utf8')).toBe('partial keep\n');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps Maven writes possible after a read-only warm seed',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      const guardStart = body.indexOf(
        'if [ -L "${RUNNER_TEMP}/m2-repo" ]; then',
      );
      const guardEnd = body.indexOf('# Drop resolver', guardStart);
      expect(guardStart).toBeGreaterThanOrEqual(0);
      expect(guardEnd).toBeGreaterThan(guardStart);
      const legacyBody =
        body.slice(0, guardStart) +
        'seed_stale_repo=""\n' +
        'if [ -d "${HOME}/.m2/repository" ]; then\n' +
        '  cp -aln "${HOME}/.m2/repository" "${RUNNER_TEMP}/m2-repo" || echo "::warning::Maven cache seed failed (cp exit $?)"\nfi\n' +
        body.slice(guardEnd);
      expect(
        spawnSync('bash', ['-n', '-c', legacyBody], { encoding: 'utf8' })
          .status,
      ).toBe(0);
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-warm-ro-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const hostRepo = join(home, '.m2', 'repository');
      const hostArtifact = join(hostRepo, 'com', 'acme', 'host.jar');
      const jobLocal = join(runnerTemp, 'm2-repo');
      mkdirSync(jobLocal, { recursive: true });
      chmodSync(jobLocal, 0o755);
      writeDeviceProbe(runnerTemp, {
        hostDevice: '17',
        jobDevice: '17',
      });
      mkdirSync(dirname(hostArtifact), { recursive: true });
      writeFileSync(hostArtifact, 'host\n', { mode: 0o444 });
      chmodSync(hostRepo, 0o555);
      chmodSync(dirname(hostArtifact), 0o555);
      const env = {
        ...process.env,
        LC_ALL: 'C',
        PATH: `${join(runnerTemp, 'bin')}:${process.env.PATH}`,
        HOME: home,
        RUNNER_TEMP: runnerTemp,
        MATRIX_JAVA: '11',
        TIER: 'fast',
      };
      const stubs = `
      mvn() {
        mkdir "\${RUNNER_TEMP}/m2-repo/new-dependency" || return "$?"
        printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
      }
    `;
      const execute = (script) =>
        spawnSync(
          'bash',
          ['-e', '-c', `${stubs}\n${script}\nexit "\${mvn_status}"`],
          { encoding: 'utf8', timeout: 15000, env },
        );
      const initialLinks = statSync(hostArtifact).nlink;
      try {
        const legacy = execute(legacyBody);
        expect(legacy.status, legacy.stderr).toBe(0);
        expect(
          readFileSync(
            join(jobLocal, 'repository', 'com', 'acme', 'host.jar'),
            'utf8',
          ),
        ).toBe('host\n');
        expect(statSync(jobLocal).mode & 0o777).toBe(0o755);
        expect(statSync(hostArtifact).nlink).toBe(initialLinks + 1);
        renameSync(jobLocal, join(runnerTemp, 'legacy-job-cache'));
        mkdirSync(jobLocal);
        chmodSync(jobLocal, 0o755);

        const beforeLinks = statSync(hostArtifact).nlink;
        const result = execute(body);
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(0);
        expect(
          readFileSync(join(jobLocal, 'com', 'acme', 'host.jar'), 'utf8'),
        ).toBe('host\n');
        expect(statSync(hostArtifact).nlink).toBe(beforeLinks + 1);
        expect(statSync(jobLocal).mode & 0o777).toBe(0o755);
        expect(statSync(join(jobLocal, 'com', 'acme')).mode & 0o777).toBe(
          0o755,
        );
        expect(result.stdout).not.toContain(
          'using a clean job-local repository',
        );
        expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(true);
        expect(existsSync(join(jobLocal, 'new-dependency'))).toBe(true);
        expect(statSync(hostRepo).mode & 0o777).toBe(0o555);
        expect(statSync(dirname(hostArtifact)).mode & 0o777).toBe(0o555);
        expect(statSync(hostArtifact).mode & 0o777).toBe(0o444);
      } finally {
        const repaired = spawnSync(
          'find',
          [runnerTemp, '-type', 'd', '-exec', 'chmod', 'u+rwx', '{}', ';'],
          {
            env: process.env,
            encoding: 'utf8',
            timeout: 5000,
          },
        );
        chmodSync(home, 0o755);
        if (existsSync(join(dir, 'home'))) {
          const hostRepair = spawnSync(
            'find',
            [home, '-type', 'd', '-exec', 'chmod', 'u+rwx', '{}', ';'],
            { env: process.env, encoding: 'utf8', timeout: 5000 },
          );
          expect(hostRepair.status, hostRepair.stderr).toBe(0);
        }
        expect(repaired.status, repaired.stderr).toBe(0);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'stops Maven when a seeded alias cannot be deleted',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      const aliasCommand =
        'find -P "${RUNNER_TEMP}/m2-repo" -xdev -type l -delete || exit 1';
      expect(body).toContain(aliasCommand);
      for (const tolerateFailure of [false, true]) {
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-alias-delete-'));
        const runnerTemp = join(dir, 'runner-temp');
        const hostCache = join(dir, 'home', '.m2', 'repository');
        const outside = join(dir, 'outside');
        const outsidePartial = join(outside, 'partial.txt');
        mkdirSync(join(hostCache, 'com'), { recursive: true });
        mkdirSync(outside, { recursive: true });
        writeFileSync(outsidePartial, 'outside unchanged\n');
        symlinkSync(outside, join(hostCache, 'com', 'vendor'), 'dir');
        writeDeviceProbe(dir, { hostDevice: '17', jobDevice: '17' });
        writeFileSync(
          join(dir, 'bin', 'find'),
          '#!/bin/sh\ncase "$*" in\n  *"-type l -delete"*)\n    printf \'%s\\n\' "$*" >> "${RUNNER_TEMP}/alias-delete.log"\n    printf \'find: injected alias deletion failure\\n\' >&2\n    exit 19\n    ;;\nesac\nexec /usr/bin/find "$@"\n',
          { mode: 0o755 },
        );
        const testBody = tolerateFailure
          ? body.replace(
              aliasCommand,
              `${aliasCommand.replace('exit 1', 'true')}`,
            )
          : body;
        expect(testBody).toContain(
          tolerateFailure ? '-delete || true' : '-delete || exit 1',
        );
        const stubs = `
          mvn() {
            mkdir -p "\${RUNNER_TEMP}/m2-repo/com/vendor/acme/new-dependency" || return "$?"
            printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
          }
        `;
        const env = {
          ...process.env,
          LC_ALL: 'C',
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          HOME: join(dir, 'home'),
          RUNNER_TEMP: runnerTemp,
          MATRIX_JAVA: '11',
          TIER: 'fast',
        };
        try {
          const result = spawnSync(
            'bash',
            ['-e', '-c', `${stubs}\n${testBody}\nexit "\${mvn_status}"`],
            {
              encoding: 'utf8',
              timeout: 15000,
              env,
            },
          );
          expect(result.error, testBody).toBeUndefined();
          expect(result.status, testBody).toBe(tolerateFailure ? 0 : 1);
          expect(result.stderr).toContain('injected alias deletion failure');
          expect(
            readFileSync(join(runnerTemp, 'alias-delete.log'), 'utf8'),
          ).toContain('-type l -delete');
          expect(readFileSync(outsidePartial, 'utf8')).toBe(
            'outside unchanged\n',
          );
          const newDependency = join(outside, 'acme', 'new-dependency');
          if (tolerateFailure) {
            expect(existsSync(newDependency)).toBe(true);
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(true);
          } else {
            expect(existsSync(newDependency)).toBe(false);
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(false);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each(['metadata', 'coordinate'])(
    'stops release Maven after $0 cleanup failure',
    (kind) => {
      const script = Object.values(
        parse(
          readFileSync(
            '.github/workflows/release-managed-agent-reference.yml',
            'utf8',
          ),
        ).jobs,
      )
        .flatMap((entry) => entry.steps ?? [])
        .find((candidate) => candidate.name === 'Build Java components').run;
      const helper = readFileSync(
        '.github/scripts/maven-cache-seed.sh',
        'utf8',
      );
      const body = script.slice(
        script.indexOf('if [[ "${RUNNER_ENVIRONMENT}" == \'self-hosted\' ]]'),
      );
      const pruneStart = helper.indexOf(
        kind === 'coordinate'
          ? 'find -P "${repo}" -xdev -depth'
          : 'find -P "${repo}" -xdev ! -type d \\( -name',
      );
      const pruneEnd =
        helper.indexOf(' || exit 1', pruneStart) + ' || exit 1'.length;
      expect(pruneStart, kind).toBeGreaterThan(0);
      expect(pruneEnd, kind).toBeGreaterThan(pruneStart);
      const prune = helper.slice(pruneStart, pruneEnd);
      expect(prune).toContain('-delete || exit 1');
      for (const tolerateFailure of [false, true]) {
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-reference-prune-'));
        const runnerTemp = join(dir, 'runner-temp');
        const hostRepo = join(dir, 'home', '.m2', 'repository');
        const trackerGroup =
          kind === 'coordinate'
            ? 'com/alibaba/qwencode-sdk'
            : 'com/example/tracking';
        const hostTracking = join(
          hostRepo,
          trackerGroup,
          '1.0',
          '_remote.repositories',
        );
        const hostJar = join(
          hostRepo,
          'com',
          'alibaba',
          'qwencode-sdk',
          '1.0',
          'qwencode-sdk-1.0.jar',
        );
        const sentence =
          kind === 'coordinate'
            ? '-path */com/alibaba/qwencode-sdk'
            : '_remote.repositories';
        const probePath =
          kind === 'coordinate'
            ? 'com/alibaba/qwencode-sdk/1.0/qwencode-sdk-1.0.jar'
            : `${trackerGroup}/1.0/_remote.repositories`;
        try {
          mkdirSync(dirname(hostTracking), { recursive: true });
          mkdirSync(dirname(hostJar), { recursive: true });
          writeFileSync(hostTracking, 'ORIGINAL_HOST_TRACKING=host\n');
          writeFileSync(hostJar, 'host-artifact\n', { mode: 0o444 });
          chmodSync(dirname(hostTracking), 0o555);
          const cacheHelperContents = tolerateFailure
            ? helper.replace(
                prune,
                prune.replace(
                  '-delete || exit 1',
                  '-delete 2>/dev/null || true',
                ),
              )
            : helper;
          writeDeviceProbe(dir, {
            hostDevice: '17',
            jobDevice: '17',
            cacheHelperContents,
          });
          writeFileSync(
            join(dir, 'bin', 'find'),
            `#!/bin/sh
case "$*" in
  *"${sentence}"*)
    /usr/bin/stat -Lc '%h' "\${RUNNER_TEMP}/m2-repo/${probePath}" > "\${RUNNER_TEMP}/fault-link-count"
    printf 'injected reference ${kind} prune failure\\n' >&2
    exit 31
    ;;
esac
exec /usr/bin/find "$@"
`,
            { mode: 0o755 },
          );
          const invocation = `mvn() { printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"; }\n${body}`;
          const result = spawnSync('bash', ['-e', '-c', invocation], {
            encoding: 'utf8',
            timeout: 15000,
            env: {
              ...process.env,
              PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
              HOME: join(dir, 'home'),
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: join(dir, 'workspace'),
              RUNNER_ENVIRONMENT: 'self-hosted',
              LC_ALL: 'C',
            },
          });
          expect(result.error, body).toBeUndefined();
          if (!tolerateFailure) {
            expect(result.stderr).toContain(
              `injected reference ${kind} prune failure`,
            );
          }
          expect(result.status, body + result.stderr).toBe(
            tolerateFailure ? 0 : 1,
          );
          const localTracking = join(
            runnerTemp,
            'm2-repo',
            trackerGroup,
            '1.0',
            '_remote.repositories',
          );
          if (!tolerateFailure) {
            if (kind === 'metadata') {
              expect(existsSync(localTracking)).toBe(true);
            } else {
              expect(existsSync(localTracking)).toBe(false);
              const localJar = join(
                runnerTemp,
                'm2-repo',
                'com/alibaba/qwencode-sdk/1.0/qwencode-sdk-1.0.jar',
              );
              expect(existsSync(localJar)).toBe(true);
              expect(statSync(localJar).nlink).toBe(2);
            }
          }
          expect(
            readFileSync(join(runnerTemp, 'fault-link-count'), 'utf8').trim(),
            result.stdout + result.stderr,
          ).toBe('2');
          expect(readFileSync(hostTracking, 'utf8')).toBe(
            'ORIGINAL_HOST_TRACKING=host\n',
          );
          expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(
            tolerateFailure,
          );
          if (tolerateFailure) {
            expect(
              readFileSync(join(runnerTemp, 'mvn-calls'), 'utf8')
                .trim()
                .split('\n'),
            ).toHaveLength(2);
          }
        } finally {
          spawnSync(
            'find',
            [dir, '-type', 'd', '-exec', 'chmod', 'u+rwx', '{}', ';'],
            {
              env: process.env,
              encoding: 'utf8',
            },
          );
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)(
    'removes inherited metadata and transfer residue from the reference seed',
    () => {
      const source = Object.values(
        parse(
          readFileSync(
            '.github/workflows/release-managed-agent-reference.yml',
            'utf8',
          ),
        ).jobs,
      )
        .flatMap((entry) => entry.steps ?? [])
        .find((candidate) => candidate.name === 'Build Java components').run;
      const helper = readFileSync(
        '.github/scripts/maven-cache-seed.sh',
        'utf8',
      );
      const relativeFiles = [
        'org/example/lib/maven-metadata-central.xml',
        'org/example/lib/maven-metadata-central.xml.sha1',
        'org/example/lib/maven-metadata-central.xml.sha256',
        'org/example/lib/maven-metadata-central.xml.sha512',
        'org/example/lib/maven-metadata-central.xml.md5',
        'org/example/lib/artifact.jar.part',
        'org/example/lib/artifact.jar.part.lock',
      ];
      for (const mode of ['keep', 'dropPart', 'dropDirGuard']) {
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-reference-residue-'));
        const runnerTemp = join(dir, 'runner-temp');
        const hostRepo = join(dir, 'home', '.m2', 'repository');
        mkdirSync(runnerTemp, { recursive: true });
        for (const relative of relativeFiles) {
          mkdirSync(dirname(join(hostRepo, relative)), { recursive: true });
          writeFileSync(join(hostRepo, relative), 'host\n');
        }
        const validArtifact = join(
          hostRepo,
          'com/acme/artifact.tmp/1.0/artifact.tmp-1.0.jar',
        );
        const validResolver = join(
          hostRepo,
          'com/acme/artifact.tmp/1.0/resolver-status.properties',
        );
        mkdirSync(dirname(validArtifact), { recursive: true });
        writeFileSync(validArtifact, 'jar\n');
        writeFileSync(validResolver, 'stale\n');
        const jobLocal = join(runnerTemp, 'm2-repo');
        const cacheHelperContents =
          mode === 'dropPart'
            ? helper.replace("-o -name '*.part'", '')
            : mode === 'dropDirGuard'
              ? helper.replace('-xdev ! -type d', '-xdev')
              : helper;
        writeDeviceProbe(dir, {
          hostDevice: '17',
          jobDevice: '17',
          cacheHelperContents,
        });
        try {
          const result = spawnSync(
            'bash',
            [
              '-e',
              '-c',
              `mvn() { printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"; }\n${source}`,
            ],
            {
              encoding: 'utf8',
              timeout: 15000,
              env: {
                ...process.env,
                PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
                HOME: join(dir, 'home'),
                RUNNER_TEMP: runnerTemp,
                GITHUB_WORKSPACE: join(dir, 'workspace'),
                RUNNER_ENVIRONMENT: 'self-hosted',
                LC_ALL: 'C',
              },
            },
          );

          expect(result.error, source).toBeUndefined();
          expect(result.status, source + result.stderr).toBe(
            mode === 'dropDirGuard' ? 1 : 0,
          );
          if (mode === 'dropDirGuard') {
            expect(result.stderr).toContain('Directory not empty');
            expect(
              existsSync(
                join(
                  jobLocal,
                  'com/acme/artifact.tmp/1.0/artifact.tmp-1.0.jar',
                ),
              ),
            ).toBe(true);
            expect(
              statSync(
                join(
                  jobLocal,
                  'com/acme/artifact.tmp/1.0/artifact.tmp-1.0.jar',
                ),
              ).nlink,
            ).toBe(2);
          } else {
            const jobArtifact = join(
              jobLocal,
              'com/acme/artifact.tmp/1.0/artifact.tmp-1.0.jar',
            );
            const jobResolver = join(
              jobLocal,
              'com/acme/artifact.tmp/1.0/resolver-status.properties',
            );
            expect(existsSync(jobArtifact)).toBe(true);
            expect(statSync(jobArtifact).nlink).toBe(2);
            expect(existsSync(jobResolver)).toBe(false);
            expect(readFileSync(validArtifact, 'utf8')).toBe('jar\n');
            expect(statSync(validArtifact).nlink).toBe(2);
            expect(readFileSync(validResolver, 'utf8')).toBe('stale\n');
            expect(statSync(validResolver).nlink).toBe(1);
          }
          for (const relative of relativeFiles) {
            expect(
              existsSync(join(jobLocal, relative)),
              `${mode}: ${relative}: ${result.stderr}`,
            ).toBe(mode === 'dropPart' && relative.endsWith('.part'));
            const host = join(hostRepo, relative);
            expect(readFileSync(host, 'utf8')).toBe('host\n');
            expect(statSync(host).nlink).toBe(
              mode === 'dropPart' && relative.endsWith('.part') ? 2 : 1,
            );
          }
          if (mode === 'dropDirGuard') {
            expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(false);
          } else {
            expect(
              readFileSync(join(runnerTemp, 'mvn-calls'), 'utf8')
                .trim()
                .split('\n'),
            ).toHaveLength(2);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the reference Maven repository writable after a read-only seed',
    () => {
      const source = Object.values(
        parse(
          readFileSync(
            '.github/workflows/release-managed-agent-reference.yml',
            'utf8',
          ),
        ).jobs,
      )
        .flatMap((entry) => entry.steps ?? [])
        .find((candidate) => candidate.name === 'Build Java components').run;
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-release-seed-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const hostRepo = join(home, '.m2', 'repository');
      const hostArtifact = join(hostRepo, 'com', 'acme', 'host.jar');
      const repo = join(runnerTemp, 'm2-repo');
      mkdirSync(dirname(hostArtifact), { recursive: true });
      writeFileSync(hostArtifact, 'host\n', { mode: 0o444 });
      chmodSync(join(hostRepo, 'com'), 0o755);
      chmodSync(hostRepo, 0o555);
      chmodSync(dirname(hostArtifact), 0o555);
      writeDeviceProbe(dir, { hostDevice: '17', jobDevice: '17' });
      writeFileSync(
        join(dir, 'bin', 'chmod'),
        '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "${RUNNER_TEMP}/chmod-calls"\nexec /bin/chmod "$@"\n',
        { mode: 0o755 },
      );
      const stub = `
        mvn() {
          mkdir -p "${repo}/com/acme/new-dependency" || return "$?"
          printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/mvn-calls"
        }
      `;
      try {
        const result = spawnSync('bash', ['-e', '-c', `${stub}\n${source}`], {
          encoding: 'utf8',
          timeout: 15000,
          env: {
            ...process.env,
            LC_ALL: 'C',
            PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
            HOME: home,
            RUNNER_TEMP: runnerTemp,
            GITHUB_WORKSPACE: join(dir, 'workspace'),
            RUNNER_ENVIRONMENT: 'self-hosted',
          },
        });
        expect(result.error, source).toBeUndefined();
        expect(result.status, source + result.stderr).toBe(0);
        expect(
          existsSync(join(repo, 'com', 'acme', 'new-dependency')),
          result.stderr,
        ).toBe(true);
        expect(
          readFileSync(join(repo, 'com', 'acme', 'host.jar'), 'utf8'),
        ).toBe('host\n');
        expect(statSync(repo).mode & 0o777).toBe(0o755);
        expect(statSync(join(repo, 'com', 'acme')).mode & 0o777).toBe(0o755);
        expect(statSync(join(repo, 'com', 'acme', 'host.jar')).nlink).toBe(
          statSync(hostArtifact).nlink,
        );
        expect(statSync(hostArtifact).nlink).toBeGreaterThan(1);
        expect(statSync(hostRepo).mode & 0o777).toBe(0o555);
        expect(statSync(hostArtifact).mode & 0o777).toBe(0o444);
        expect(
          readFileSync(join(runnerTemp, 'chmod-calls'), 'utf8')
            .trim()
            .split('\n'),
        ).toEqual([`u+rwx ${repo}`, `u+rwx ${join(repo, 'com', 'acme')}`]);
        expect(
          readFileSync(join(runnerTemp, 'mvn-calls'), 'utf8')
            .trim()
            .split('\n'),
        ).toHaveLength(2);
      } finally {
        const repair = spawnSync(
          'find',
          [dir, '-type', 'd', '-exec', 'chmod', 'u+rwx', '{}', ';'],
          { env: process.env, encoding: 'utf8', timeout: 5000 },
        );
        expect(repair.status, repair.stderr).toBe(0);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each([
    ...['test', 'mysql-integration'].flatMap((jobName) => [
      { jobName, suiteStatus: 0, hostDevice: '17', jobDevice: '29' },
      { jobName, suiteStatus: 1, hostDevice: '17', jobDevice: '29' },
      { jobName, suiteStatus: 0, hostDevice: '', jobDevice: '29' },
      { jobName, suiteStatus: 1, hostDevice: '17', jobDevice: '' },
      { jobName, suiteStatus: 0, hostDevice: '', jobDevice: '' },
      { jobName, suiteStatus: 1, hostDevice: '', jobDevice: '' },
    ]),
    {
      jobName: 'test',
      suiteStatus: 0,
      hostDevice: '29',
      jobDevice: '17',
      withoutRepository: true,
    },
    {
      jobName: 'test',
      suiteStatus: 0,
      hostDevice: '29',
      jobDevice: '29',
      withoutRepository: true,
      publishes: true,
    },
  ])(
    'enforces write-back safety in $jobName with status $suiteStatus, host "$hostDevice" and job "$jobDevice"',
    ({
      jobName,
      suiteStatus,
      hostDevice,
      jobDevice,
      withoutRepository = false,
      publishes = false,
    }) => {
      const step = parse(workflow).jobs[jobName].steps.find((candidate) =>
        candidate.run?.includes('sdk-java-tests.lock'),
      );
      const body = step.run.slice(
        step.run.indexOf('mvn_report_failed_suite() {'),
      );
      const declarationsAt = body.indexOf('writeback_host_root=');
      const lockAt = body.indexOf('lock_setup_fault() {', declarationsAt);
      const hostPrune = 'find -P "${HOME}/.m2/repository" -xdev -depth';
      const deviceGuardAt = body.indexOf(
        'if [ -z "${writeback_device_host}" ]',
      );
      const publishAt = body.indexOf(
        'cd "${RUNNER_TEMP}/m2-repo"',
        deviceGuardAt,
      );
      expect(declarationsAt).toBeGreaterThanOrEqual(0);
      expect(lockAt).toBeGreaterThan(declarationsAt);
      expect(deviceGuardAt).toBeGreaterThan(body.indexOf(hostPrune));
      expect(publishAt).toBeGreaterThan(deviceGuardAt);
      const declarations = body.slice(declarationsAt, lockAt);
      const deviceGuard = body.slice(deviceGuardAt, publishAt);
      expect(declarations).toContain('writeback_device_host=');
      expect(declarations).toContain('writeback_device_job=');
      expect(deviceGuard).toContain('hard links are unavailable');
      expect(deviceGuard).toContain('exit "${mvn_status}"');
      const legacyBody = body
        .replace(declarations, '')
        .replace(deviceGuard, '');
      expect(legacyBody).not.toContain('writeback_device_host=');
      expect(legacyBody).not.toContain('writeback_device_job=');
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-cross-write-back-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const targetArtifact = join(home, '.m2', 'repository', 'delta.jar');
      const sourceArtifact = join(runnerTemp, 'm2-repo', 'delta.jar');
      const staleCoordinate = join(
        home,
        '.m2',
        'repository',
        'com',
        'alibaba',
        'qwencode-sdk',
        'stale.jar',
      );
      mkdirSync(
        withoutRepository ? join(home, '.m2') : dirname(targetArtifact),
        { recursive: true },
      );
      if (!withoutRepository) {
        mkdirSync(dirname(staleCoordinate), { recursive: true });
        writeFileSync(staleCoordinate, 'stale\n');
      }
      mkdirSync(dirname(sourceArtifact), { recursive: true });
      writeFileSync(sourceArtifact, 'downloaded\n');
      writeDeviceProbe(dir, {
        lockBackend: true,
        hostDevice,
        jobDevice,
        homeDevice: '17',
      });
      const invocation = `
        mvn_status=${suiteStatus}
        mvn_stage='sdk-java test'
      `;
      const sharedOptions = {
        encoding: 'utf8',
        timeout: 10000,
        env: {
          ...process.env,
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          HOME: home,
          RUNNER_TEMP: runnerTemp,
          GITHUB_WORKSPACE: join(dir, 'workspace'),
        },
      };
      try {
        if (suiteStatus === 0 && hostDevice && jobDevice) {
          const legacy = spawnSync(
            'bash',
            ['-e', '-c', `${invocation}\n${legacyBody}`],
            sharedOptions,
          );
          expect(legacy.status, legacy.stderr).toBe(0);
          expect(readFileSync(targetArtifact, 'utf8')).toBe('downloaded\n');
          expect(existsSync(join(runnerTemp, 'lock-calls'))).toBe(true);
          rmSync(targetArtifact, { force: true });
          rmSync(join(runnerTemp, 'lock-calls'));
          expect(statSync(sourceArtifact).nlink).toBe(1);
        }
        if (withoutRepository) {
          // The legacy arm creates it; restore the fallback's precondition.
          rmSync(dirname(targetArtifact), { recursive: true, force: true });
        }
        if (existsSync(join(runnerTemp, 'cp-calls'))) {
          rmSync(join(runnerTemp, 'cp-calls'));
        }
        const result = spawnSync(
          'bash',
          ['-e', '-c', `${invocation}\n${body}`],
          {
            ...sharedOptions,
          },
        );
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(suiteStatus);
        const hostProbe = withoutRepository
          ? join(home, '.m2')
          : join(home, '.m2', 'repository');
        expect(readFileSync(join(runnerTemp, 'stat-calls'), 'utf8')).toBe(
          `-Lc %d ${hostProbe}\n` + `-Lc %d ${join(runnerTemp, 'm2-repo')}\n`,
        );
        expect(existsSync(staleCoordinate)).toBe(false);
        expect(existsSync(join(runnerTemp, 'lock-calls'))).toBe(true);
        if (publishes) {
          expect(readFileSync(targetArtifact, 'utf8')).toBe('downloaded\n');
          expect(existsSync(join(runnerTemp, 'cp-calls'))).toBe(true);
          expect(result.stdout).not.toContain('write-back skipped');
        } else {
          expect(existsSync(targetArtifact)).toBe(false);
          expect(existsSync(join(runnerTemp, 'cp-calls'))).toBe(false);
          expect(result.stdout).toContain('Maven cache write-back skipped');
        }
        if (suiteStatus === 1) {
          expect(result.stdout).toContain('failed with status 1');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // A partially cleaned tree must not reach Maven through residual links.
  it.skipIf(process.platform !== 'linux').each([
    { suiteStatus: 0, pruneExit: 31 },
    { suiteStatus: 1, pruneExit: 41 },
    { suiteStatus: 0, pruneExit: 124 },
  ])(
    'reports a host prune failure before skipping publication (suite $suiteStatus, prune $pruneExit)',
    ({ suiteStatus, pruneExit }) => {
      const source = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = source.slice(source.indexOf('mvn_report_failed_suite() {'));
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-prune-writeback-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const hostRepo = join(home, '.m2', 'repository');
      mkdirSync(hostRepo, { recursive: true });
      mkdirSync(join(runnerTemp, 'm2-repo'), { recursive: true });
      writeDeviceProbe(dir, {
        lockBackend: true,
        hostDevice: '17',
        jobDevice: '29',
      });
      writeFileSync(
        join(dir, 'bin', 'find'),
        `#!/bin/sh
case "$*" in
  *"-depth"*"-delete"*)
    printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/host-prune-calls"
    printf 'injected host prune failure\\n' >&2
    exit ${pruneExit}
    ;;
esac
exec /usr/bin/find "$@"
`,
        { mode: 0o755 },
      );
      try {
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `mvn_status=${suiteStatus}\nmvn_stage='sdk-java test'\n${body}`,
          ],
          {
            encoding: 'utf8',
            timeout: 15000,
            env: {
              ...process.env,
              PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: join(dir, 'workspace'),
              LC_ALL: 'C',
            },
          },
        );
        expect(result.error, result.stderr).toBeUndefined();
        expect(result.status, result.stdout + result.stderr).toBe(suiteStatus);
        expect(result.stderr).toContain('injected host prune failure');
        expect(
          readFileSync(join(runnerTemp, 'host-prune-calls'), 'utf8'),
        ).toContain('-depth');
        expect(result.stdout).toContain('Maven cache write-back failed');
        expect(result.stdout).toContain(
          'hard links are unavailable between the job and host filesystems',
        );
        expect(existsSync(join(runnerTemp, 'cp-calls'))).toBe(false);
        expect(readFileSync(join(runnerTemp, 'lock-calls'), 'utf8')).toContain(
          'lock',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each([
    { jobName: 'test', suiteStatus: 0, device: 'host' },
    { jobName: 'test', suiteStatus: 1, device: 'job' },
    { jobName: 'mysql-integration', suiteStatus: 1, device: 'host' },
    { jobName: 'mysql-integration', suiteStatus: 0, device: 'job' },
  ])(
    'preserves the suite status when the $device device probe fails in $jobName (suite $suiteStatus)',
    ({ jobName, suiteStatus, device }) => {
      const source = parse(workflow).jobs[jobName].steps.find((candidate) =>
        candidate.run?.includes('sdk-java-tests.lock'),
      ).run;
      const body = source.slice(source.indexOf('mvn_report_failed_suite() {'));
      const assignment =
        device === 'host'
          ? 'writeback_device_host="$(stat -Lc \'%d\' "${writeback_host_root}" || true)"'
          : 'writeback_device_job="$(stat -Lc \'%d\' "${RUNNER_TEMP}/m2-repo" || true)"';
      expect(body).toContain(assignment);
      for (const tolerateFailure of [true, false]) {
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-writeback-stat-'));
        const home = join(dir, 'home');
        const runnerTemp = join(dir, 'runner-temp');
        const staleCoordinate = join(
          home,
          '.m2',
          'repository',
          'com',
          'alibaba',
          'qwencode-sdk',
          '1.0',
          'stale.jar',
        );
        try {
          mkdirSync(dirname(staleCoordinate), { recursive: true });
          mkdirSync(join(runnerTemp, 'm2-repo'), { recursive: true });
          writeFileSync(staleCoordinate, 'stale\n');
          writeDeviceProbe(dir, {
            lockBackend: true,
            hostDevice: '17',
            jobDevice: '17',
            hostStatExit: device === 'host' ? 47 : 0,
            jobStatExit: device === 'job' ? 47 : 0,
          });
          mkdirSync(join(runnerTemp, 'm2-repo', 'com', 'example'), {
            recursive: true,
          });
          writeFileSync(
            join(runnerTemp, 'm2-repo', 'com', 'example', 'new.jar'),
            'new\n',
          );
          const testBody = tolerateFailure
            ? body
            : body.replace(assignment, assignment.replace(' || true', ''));
          const result = spawnSync(
            'bash',
            [
              '-e',
              '-c',
              `mvn_status=${suiteStatus}\nmvn_stage='sdk-java test'\n${testBody}`,
            ],
            {
              encoding: 'utf8',
              timeout: 15000,
              env: {
                ...process.env,
                PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
                HOME: home,
                RUNNER_TEMP: runnerTemp,
                GITHUB_WORKSPACE: join(dir, 'workspace'),
                LC_ALL: 'C',
              },
            },
          );
          expect(result.error, result.stderr).toBeUndefined();
          expect(result.stderr).toContain('injected stat failure');
          expect(result.status, result.stdout + result.stderr).toBe(
            tolerateFailure ? suiteStatus : 47,
          );
          expect(existsSync(join(runnerTemp, 'cp-calls'))).toBe(false);
          if (tolerateFailure) {
            expect(result.stdout).toContain(
              'hard links are unavailable between the job and host filesystems',
            );
            expect(existsSync(staleCoordinate)).toBe(false);
            expect(
              readFileSync(join(runnerTemp, 'lock-calls'), 'utf8'),
            ).toContain('lock');
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)(
    'blocks Maven when seeded resolver metadata cannot be removed',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-seed-prune-'));
      const workspace = join(dir, 'workspace');
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const shims = join(dir, 'bin');
      const hostCache = join(home, '.m2', 'repository');
      const jobLocal = join(runnerTemp, 'm2-repo');
      mkdirSync(join(workspace, '.github', 'scripts'), { recursive: true });
      mkdirSync(shims);
      mkdirSync(runnerTemp, { recursive: true });
      // `cp -a` keeps the source mode; the targeted find failure, rather than
      // the repaired job-local mode, leaves this exact marker behind.
      const locked = join(hostCache, 'com', 'example', 'locked');
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, '_remote.repositories'), 'central\n');
      chmodSync(locked, 0o555);
      // A marker in a writable directory proves the prune still ran: the
      // failed entry must not turn the whole de-alias into a no-op.
      const alias = join(
        hostCache,
        'com',
        'example',
        'lib',
        'resolver-status.properties',
      );
      mkdirSync(dirname(alias), { recursive: true });
      writeFileSync(alias, 'resolved\n');
      writeFileSync(
        join(workspace, '.github', 'scripts', 'sdk-java-lock.sh'),
        'sdk_java_lock_acquire() { return 0; }\n',
      );
      writeFileSync(
        join(shims, 'mvn'),
        '#!/bin/sh\nprintf "%s\\n" "$*" >> "${RUNNER_TEMP}/mvn-calls"\n',
        { mode: 0o755 },
      );
      writeFileSync(
        join(shims, 'find'),
        [
          '#!/bin/bash',
          'args=("$@")',
          'if [[ "$*" == *"-name *.lastUpdated"* ]] && [ "${args[${#args[@]}-1]}" = "-delete" ]; then',
          "  unset 'args[${#args[@]}-1]'",
          '  printf \'%s\\n\' "$*" >> "${QWEN_TEST_FIND_CALLS}"',
          '  /usr/bin/find "${args[@]}" -exec "${QWEN_TEST_SHIMS}/delete-rest" \'{}\' \';\' || exit "$?"',
          '  exit 23',
          'fi',
          'exec /usr/bin/find "$@"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      writeFileSync(
        join(shims, 'delete-rest'),
        [
          '#!/bin/bash',
          'case "$1" in',
          '  */com/example/locked/_remote.repositories)',
          '    printf \'find: cannot delete %s: injected fault\\n\' "$1" >&2',
          '    ;;',
          '  *) rm -f -- "$1" ;;',
          'esac',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      try {
        const result = spawnSync('bash', ['-e', '-c', body], {
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            ...process.env,
            PATH: `${shims}:${process.env.PATH}`,
            QWEN_TEST_SHIMS: shims,
            QWEN_TEST_FIND_CALLS: join(runnerTemp, 'injected-find.log'),
            GITHUB_WORKSPACE: workspace,
            HOME: home,
            RUNNER_TEMP: runnerTemp,
            MATRIX_JAVA: '11',
            TIER: 'fast',
          },
        });
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(1);
        expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(false);
        expect(result.stderr).toContain('injected fault');
        // The guarded target, and only that target, survives the prune.
        expect(
          readFileSync(join(runnerTemp, 'injected-find.log'), 'utf8'),
        ).toContain('-name *.lastUpdated');
        expect(
          existsSync(
            join(jobLocal, 'com', 'example', 'locked', '_remote.repositories'),
          ),
          body + result.stderr,
        ).toBe(true);
        const marker = join(
          jobLocal,
          'com',
          'example',
          'locked',
          '_remote.repositories',
        );
        expect(statSync(marker).nlink).toBe(2);
        expect(readFileSync(join(locked, '_remote.repositories'), 'utf8')).toBe(
          'central\n',
        );
        expect(readFileSync(marker, 'utf8')).toBe('central\n');
        // The failed marker remains hardlinked, but cannot reach Maven.
        // Other reachable aliases are still removed before the reported error.
        expect(
          existsSync(
            join(
              jobLocal,
              'com',
              'example',
              'lib',
              'resolver-status.properties',
            ),
          ),
        ).toBe(false);
      } finally {
        // Restore the fixture-owned directories before recursive cleanup.
        for (const path of [
          locked,
          join(jobLocal, 'com', 'example', 'locked'),
        ]) {
          if (existsSync(path)) chmodSync(path, 0o755);
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)(
    'stops Maven when the in-house coordinate prune fails',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -L "${RUNNER_TEMP}/m2-repo" ]; then'),
        run.indexOf(
          'if [ "${mvn_status}" -eq 0 ] && [ "${MATRIX_JAVA}" = "21" ]',
        ),
      );
      for (const tolerateFailure of [false, true]) {
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-coordinate-fault-'));
        const runnerTemp = join(dir, 'runner-temp');
        const hostCache = join(dir, 'home', '.m2', 'repository');
        const coordinate = 'com/alibaba/qwencode-sdk/1.0';
        const hostJar = join(hostCache, coordinate, 'qwencode-sdk-1.0.jar');
        const jobJar = join(
          runnerTemp,
          'm2-repo',
          coordinate,
          'qwencode-sdk-1.0.jar',
        );
        try {
          mkdirSync(dirname(hostJar), { recursive: true });
          mkdirSync(runnerTemp, { recursive: true });
          writeFileSync(hostJar, 'host-artifact\n', { mode: 0o444 });
          writeDeviceProbe(dir, { hostDevice: '17', jobDevice: '17' });
          writeFileSync(
            join(dir, 'bin', 'find'),
            `#!/bin/sh
case "$*" in
  *"-path */com/alibaba/qwencode-sdk"*) printf 'injected in-house prune failure\\n' >&2; exit 31 ;;
esac
exec /usr/bin/find "$@"
`,
            { mode: 0o755 },
          );
          const pruneStart = body.indexOf(
            'find -P "${RUNNER_TEMP}/m2-repo" -xdev -depth',
          );
          const pruneEnd =
            body.indexOf(' || exit 1', pruneStart) + ' || exit 1'.length;
          expect(pruneStart).toBeGreaterThan(0);
          expect(pruneEnd).toBeGreaterThan(pruneStart);
          const prune = body.slice(pruneStart, pruneEnd);
          expect(prune).toContain('-delete || exit 1');
          const testBody = tolerateFailure
            ? body.slice(0, pruneStart) +
              prune.replace(
                '-delete || exit 1',
                '-delete 2>/dev/null || true',
              ) +
              body.slice(pruneEnd)
            : body;
          const result = spawnSync(
            'bash',
            [
              '-e',
              '-c',
              `mvn() { printf 'mvn\\n' >> "\${RUNNER_TEMP}/mvn-calls"; }\n${testBody}`,
            ],
            {
              encoding: 'utf8',
              timeout: 15000,
              env: {
                ...process.env,
                PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
                HOME: join(dir, 'home'),
                RUNNER_TEMP: runnerTemp,
                LC_ALL: 'C',
              },
            },
          );
          expect(result.error, testBody).toBeUndefined();
          if (!tolerateFailure) {
            expect(result.stderr).toContain('injected in-house prune failure');
          }
          expect(result.status, testBody + result.stderr).toBe(
            tolerateFailure ? 0 : 1,
          );
          expect(existsSync(join(runnerTemp, 'mvn-calls'))).toBe(
            tolerateFailure,
          );
          expect(readFileSync(jobJar, 'utf8')).toBe('host-artifact\n');
          expect(statSync(jobJar).nlink).toBe(2);
          expect(readFileSync(hostJar, 'utf8')).toBe('host-artifact\n');
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  // RUNNER_TEMP survives across jobs on the pool, so the job-local repository
  // can already hold a previous job's mutable resolver state at nlink 1 when
  // the seed runs. The de-alias must clear that inherited state too, not just
  // the nlink-2 hardlinks this seed created: an inherited *.lastUpdated makes
  // Maven abort with "resolution will not be reattempted" before it downloads
  // anything. A `-links +1` filter would skip every inherited entry.
  it('clears inherited single-link resolver state from the job-local repository', () => {
    const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
    const body = run
      .slice(
        run.indexOf('seed_mount_guard() {'),
        run.indexOf('# The suite resolves from the job-local copy above'),
      )
      .replace(
        '# Drop resolver tracking markers',
        `mkdir -p "\${RUNNER_TEMP}/m2-repo/com/acme/lib/1.0"
          printf '%s\\n' 'stale-prior-job' > "\${RUNNER_TEMP}/m2-repo/com/acme/lib/1.0/resolver-status.properties"
          printf '%s\\n' 'stale-prior-job' > "\${RUNNER_TEMP}/m2-repo/com/acme/lib/1.0/x.jar.lastUpdated"
          # Drop resolver tracking markers`,
      );
    const dir = mkdtempSync(join(tmpdir(), 'sdk-java-seed-inherited-'));
    const home = join(dir, 'home');
    const runnerTemp = join(dir, 'runner-temp');
    const hostCache = join(home, '.m2', 'repository');
    const jobLocal = join(runnerTemp, 'm2-repo');
    mkdirSync(runnerTemp, { recursive: true });
    // These are planted after quarantine, so the test measures resolver
    // pruning rather than the old repository being moved and deleted.
    const inherited = [
      join(jobLocal, 'com', 'acme', 'lib', '1.0', 'resolver-status.properties'),
      join(jobLocal, 'com', 'acme', 'lib', '1.0', 'x.jar.lastUpdated'),
    ];
    // The host cache seeds a marker of its own at the canonical job-local
    // path; the de-alias removes that alias without removing the host peer.
    const hostMarker = join(
      hostCache,
      'com',
      'example',
      'lib-1.0.jar.lastUpdated',
    );
    const hostJar = join(hostCache, 'com', 'example', 'lib-1.0.jar');
    mkdirSync(dirname(hostMarker), { recursive: true });
    writeFileSync(hostMarker, 'host\n');
    writeFileSync(hostJar, 'jar\n');
    expect(statSync(home).dev).toBe(statSync(runnerTemp).dev);
    writeDeviceProbe(dir, {
      hostDevice: String(statSync(home).dev),
      jobDevice: String(statSync(runnerTemp).dev),
    });
    try {
      for (const skipSingleLinks of [false, true]) {
        const testBody = skipSingleLinks
          ? body.replace(
              'find -P "${RUNNER_TEMP}/m2-repo" -xdev ! -type d \\( -name',
              'find -P "${RUNNER_TEMP}/m2-repo" -xdev -links +1 \\( -name',
            )
          : body;
        const result = spawnSync('bash', ['-e', '-c', testBody], {
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            ...process.env,
            PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
            HOME: home,
            RUNNER_TEMP: runnerTemp,
          },
        });
        expect(result.error, testBody).toBeUndefined();
        expect(result.status, testBody + result.stderr).toBe(0);
        expect(
          statSync(join(jobLocal, 'com', 'example', 'lib-1.0.jar')).nlink,
        ).toBe(2);
        for (const path of inherited) {
          expect(existsSync(path), path).toBe(skipSingleLinks);
          if (skipSingleLinks) {
            expect(statSync(path).nlink, path).toBe(1);
          }
        }
      }
      // The seeded alias is de-aliased in the same pass, and deleting a
      // job-local link never removes the host peer.
      expect(
        existsSync(join(jobLocal, 'com', 'example', 'lib-1.0.jar.lastUpdated')),
      ).toBe(false);
      expect(existsSync(hostMarker)).toBe(true);
      expect(existsSync(hostJar)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'publishes the delta but not resolver markers or version metadata',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(run.indexOf('write_back=0'));
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-write-back-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const jobLocal = join(runnerTemp, 'm2-repo');
      const hostCache = join(home, '.m2', 'repository');
      const planted = {
        'marker.txt': 'downloaded\n',
        'com/example/lib/maven-metadata-central.xml': '<metadata/>\n',
        'com/example/lib/maven-metadata-central.xml.sha1': 'sha1\n',
        'com/example/lib/maven-metadata-central.xml.md5': 'md5\n',
        'com/example/lib/maven-metadata-central.xml.sha256': 'sha256\n',
        'com/example/lib/maven-metadata-central.xml.sha512': 'sha512\n',
        'com/example/lib/x-1.0.jar.part': 'partial\n',
        'com/example/lib/x-1.0.jar.part.lock': 'lock\n',
        'com/example/lib/resolver-status.properties': 'resolved\n',
      };
      for (const [name, content] of Object.entries(planted)) {
        mkdirSync(dirname(join(jobLocal, name)), { recursive: true });
        writeFileSync(join(jobLocal, name), content);
      }
      try {
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `writeback_device_host=probe\nwriteback_device_job=probe\n${deferredReporter(run)}\nmvn_status=0\nmvn_stage='sdk-java test'\n${body}`,
          ],
          {
            encoding: 'utf8',
            timeout: 5000,
            env: {
              ...process.env,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: process.cwd(),
            },
          },
        );
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(0);
        expect(existsSync(join(hostCache, 'marker.txt'))).toBe(true);
        for (const name of Object.keys(planted).filter(
          (name) => name !== 'marker.txt',
        )) {
          expect(existsSync(join(hostCache, name)), name).toBe(false);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each([
    { java: '11', failAt: 1 },
    { java: '21', failAt: 2 },
    { java: '21', failAt: 3 },
  ])(
    'publishes a failed suite on Java $java when Maven run $failAt fails and exits with its status',
    ({ java, failAt }) => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -d "${HOME}/.m2/repository" ]; then'),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-suite-failed-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const planted = join(runnerTemp, 'm2-repo', 'marker.txt');
      const published = join(home, '.m2', 'repository', 'marker.txt');
      mkdirSync(dirname(planted), { recursive: true });
      writeFileSync(planted, 'downloaded\n');
      mkdirSync(home, { recursive: true });
      try {
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `
            n=0
            mvn() { n=$((n + 1)); [ "$n" -ne "$MVN_FAIL_AT" ]; }
            ${body}
          `,
          ],
          {
            encoding: 'utf8',
            timeout: 15000,
            // The Java-21 branch changes into ../../managed-agent-server
            // relative to the step's working-directory.
            cwd: join(process.cwd(), 'packages/sdk-java/qwencode'),
            env: {
              ...process.env,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: process.cwd(),
              MATRIX_JAVA: java,
              TIER: 'fast',
              MVN_FAIL_AT: String(failAt),
            },
          },
        );
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(1);
        expect(existsSync(published), body + result.stderr).toBe(true);
        expect(readFileSync(published, 'utf8')).toBe('downloaded\n');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'fails the step when the managed-agent checkout is missing',
    () => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -d "${HOME}/.m2/repository" ]; then'),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-server-missing-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const log = join(dir, 'mvn.log');
      mkdirSync(join(dir, 'packages', 'sdk-java', 'qwencode'), {
        recursive: true,
      });
      mkdirSync(join(runnerTemp, 'm2-repo'), { recursive: true });
      try {
        const result = spawnSync(
          'bash',
          ['-e', '-c', `mvn() { echo run >> "$MVN_LOG"; }\n${body}`],
          {
            encoding: 'utf8',
            timeout: 5000,
            // No ../../managed-agent-server under this checkout, so the
            // step's relative cd must fail rather than run the SDK suite.
            cwd: join(dir, 'packages', 'sdk-java', 'qwencode'),
            env: {
              ...process.env,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: process.cwd(),
              MATRIX_JAVA: '21',
              TIER: 'fast',
              MVN_LOG: log,
            },
          },
        );
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(1);
        // Only the SDK's own clean test and install ran; the H2 suite did
        // not run in the wrong module.
        expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each([0, 1])(
    'demotes an unusable host cache to the suite status (suite exit %i)',
    (suiteStatus) => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -d "${HOME}/.m2/repository" ]; then'),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-cache-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      mkdirSync(home, { recursive: true });
      mkdirSync(join(runnerTemp, 'm2-repo'), { recursive: true });
      writeFileSync(join(home, '.m2'), 'not a directory\n');
      try {
        const result = spawnSync(
          'bash',
          ['-e', '-c', `mvn() { return ${suiteStatus}; }\n${body}`],
          {
            encoding: 'utf8',
            timeout: 5000,
            env: {
              ...process.env,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: process.cwd(),
              MATRIX_JAVA: '11',
              TIER: 'fast',
            },
          },
        );
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(suiteStatus);
        expect(result.stdout).toContain(
          '::warning::Maven cache write-back skipped (host cache unusable)',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each([0, 1])(
    'demotes a missing job-local repository to the suite status (suite exit %i)',
    (suiteStatus) => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(
        run.indexOf('if [ -d "${HOME}/.m2/repository" ]; then'),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-no-repo-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      mkdirSync(home, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });
      try {
        const result = spawnSync(
          'bash',
          ['-e', '-c', `mvn() { return ${suiteStatus}; }\n${body}`],
          {
            encoding: 'utf8',
            timeout: 5000,
            env: {
              ...process.env,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: process.cwd(),
              MATRIX_JAVA: '11',
              TIER: 'fast',
            },
          },
        );
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(suiteStatus);
        expect(result.stdout).toContain(
          '::warning::Maven cache write-back skipped: hard links are unavailable between the job and host filesystems',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each(
    ['test', 'mysql-integration'].flatMap((jobName) => [
      { jobName, suiteStatus: 0 },
      { jobName, suiteStatus: 1 },
    ]),
  )(
    'demotes a non-directory job-local repository in $jobName (suite exit $suiteStatus)',
    ({ jobName, suiteStatus }) => {
      const source = parse(workflow).jobs[jobName].steps.find((candidate) =>
        candidate.run?.includes('sdk-java-tests.lock'),
      ).run;
      const body = source.slice(source.indexOf('mvn_report_failed_suite() {'));
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-file-repo-'));
      const home = join(dir, 'home');
      const hostRepo = join(home, '.m2', 'repository');
      const runnerTemp = join(dir, 'runner-temp');
      const jobRepo = join(runnerTemp, 'm2-repo');
      mkdirSync(hostRepo, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });
      writeFileSync(jobRepo, 'not a directory\n');
      writeDeviceProbe(dir, {
        lockBackend: true,
        hostDevice: '17',
        jobDevice: '17',
      });
      try {
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `mvn_status=${suiteStatus}\nmvn_stage='sdk-java test'\n${body}`,
          ],
          {
            encoding: 'utf8',
            timeout: 5000,
            env: {
              ...process.env,
              LC_ALL: 'C',
              PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: join(dir, 'workspace'),
            },
          },
        );
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(suiteStatus);
        expect(result.stderr).toContain('Not a directory');
        expect(readFileSync(join(runnerTemp, 'lock-calls'), 'utf8')).toContain(
          'lock',
        );
        expect(readFileSync(join(runnerTemp, 'stat-calls'), 'utf8')).toBe(
          `-Lc %d ${hostRepo}\n-Lc %d ${jobRepo}\n`,
        );
        expect(result.stdout).toContain(
          '::warning::Maven cache write-back skipped; the gate result above is unaffected',
        );
        expect(result.stdout).not.toContain('hard links are unavailable');
        expect(existsSync(join(runnerTemp, 'cp-calls'))).toBe(false);
        if (suiteStatus === 1) {
          expect(result.stdout).toContain('failed with status 1');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each([{ failAt: 1 }, { failAt: 2 }])(
    "publishes a failed MySQL run's downloads (Maven run $failAt) and exits with its status",
    ({ failAt }) => {
      const name =
        'Install and verify Managed Agent dependencies, tests, Checkstyle, and MySQL integration';
      const run = step(job('mysql-integration'), name);
      const body = run.slice(
        run.indexOf('if [ -d "${HOME}/.m2/repository" ]; then'),
      );
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-mysql-failed-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const workspace = join(dir, 'workspace');
      const planted = join(runnerTemp, 'm2-repo', 'marker.txt');
      const published = join(home, '.m2', 'repository', 'marker.txt');
      mkdirSync(join(workspace, '.github', 'scripts'), { recursive: true });
      writeFileSync(
        join(workspace, '.github', 'scripts', 'sdk-java-lock.sh'),
        'sdk_java_lock_acquire() { printf "%s\\n" "$1" > "${RUNNER_TEMP}/lock-wait"; }\n',
      );
      mkdirSync(dirname(planted), { recursive: true });
      writeFileSync(planted, 'downloaded\n');
      mkdirSync(home, { recursive: true });
      try {
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `
            n=0
            mvn() { n=$((n + 1)); [ "$n" -ne "$MVN_FAIL_AT" ]; }
            ${body}
          `,
          ],
          {
            encoding: 'utf8',
            timeout: 15000,
            env: {
              ...process.env,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: workspace,
              MVN_FAIL_AT: String(failAt),
            },
          },
        );
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(1);
        expect(readFileSync(join(runnerTemp, 'lock-wait'), 'utf8').trim()).toBe(
          '300',
        );
        expect(existsSync(published), body + result.stderr).toBe(true);
        expect(readFileSync(published, 'utf8')).toBe('downloaded\n');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each([0, 1])(
    'exits with the suite status when the write-back lock wait expires (suite exit %i)',
    (suiteStatus) => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(run.indexOf('lock_setup_fault() {'));
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-lock-status-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const workspace = join(dir, 'workspace');
      mkdirSync(join(workspace, '.github', 'scripts'), { recursive: true });
      mkdirSync(join(home, '.cache', 'qwen-code-ci'), { recursive: true });
      mkdirSync(join(runnerTemp, 'm2-repo'), { recursive: true });
      writeFileSync(
        join(workspace, '.github', 'scripts', 'sdk-java-lock.sh'),
        'sdk_java_lock_acquire() { echo "::error::sdk-java host lock not acquired within 0 minutes"; return 1; }\n',
      );
      try {
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `${deferredReporter(run)}\nmvn_status=${suiteStatus}\nmvn_stage='sdk-java test'\n${body}`,
          ],
          {
            encoding: 'utf8',
            timeout: 5000,
            env: {
              ...process.env,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: workspace,
              MATRIX_JAVA: '11',
              TIER: 'fast',
            },
          },
        );
        expect(result.error, body).toBeUndefined();
        // The best-effort copy is skipped, but the suite result is not.
        expect(result.status, body + result.stderr).toBe(suiteStatus);
        expect(result.stdout).toContain(
          '::warning::Maven cache write-back skipped: the sdk-java host lock stayed busy',
        );
        // The pinned infrastructure line must not reach the log.
        expect(result.stdout).not.toContain('lock not acquired within');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each([0, 1])(
    'exits with the suite status when the bare-lock fallback times out (suite exit %i)',
    (suiteStatus) => {
      const run = step(job('test'), 'Run Java SDK tests (self-hosted)');
      const body = run.slice(run.indexOf('lock_setup_fault() {'));
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-bare-lock-'));
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const workspace = join(dir, 'workspace');
      const bin = join(dir, 'bin');
      mkdirSync(join(home, '.cache', 'qwen-code-ci'), { recursive: true });
      mkdirSync(join(runnerTemp, 'm2-repo'), { recursive: true });
      // No helper in this checkout is what selects the bare-lock fallback.
      mkdirSync(join(workspace, '.github', 'scripts'), { recursive: true });
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'flock'), '#!/bin/sh\nexit 1\n');
      chmodSync(join(bin, 'flock'), 0o755);
      try {
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-c',
            `${deferredReporter(run)}\nmvn_status=${suiteStatus}\nmvn_stage='sdk-java test'\n${body}`,
          ],
          {
            encoding: 'utf8',
            timeout: 5000,
            env: {
              ...process.env,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              GITHUB_WORKSPACE: workspace,
              MATRIX_JAVA: '11',
              TIER: 'fast',
              PATH: `${bin}:${process.env.PATH}`,
            },
          },
        );
        expect(result.error, body).toBeUndefined();
        expect(result.status, body + result.stderr).toBe(suiteStatus);
        expect(result.stdout).toContain(
          '::warning::Maven cache write-back skipped: the sdk-java host lock stayed busy',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each([0, 1])(
    'demotes an unusable lock directory to the suite status (suite exit %i)',
    (suiteStatus) => {
      for (const [jobName, stepName] of [
        ['test', 'Run Java SDK tests (self-hosted)'],
        [
          'mysql-integration',
          'Install and verify Managed Agent dependencies, tests, Checkstyle, and MySQL integration',
        ],
      ]) {
        const run = step(job(jobName), stepName);
        const body = run.slice(
          run.indexOf('if [ -d "${HOME}/.m2/repository" ]; then'),
        );
        const dir = mkdtempSync(join(tmpdir(), 'sdk-java-lock-dir-'));
        const home = join(dir, 'home');
        const runnerTemp = join(dir, 'runner-temp');
        const workspace = join(dir, 'workspace');
        mkdirSync(home, { recursive: true });
        mkdirSync(join(runnerTemp, 'm2-repo'), { recursive: true });
        mkdirSync(join(workspace, '.github', 'scripts'), { recursive: true });
        // A regular file at ~/.cache keeps the directory uncreatable even
        // when the suite runs as root, where a mode-only check would write.
        writeFileSync(join(home, '.cache'), 'not a directory\n');
        writeFileSync(
          join(workspace, '.github', 'scripts', 'sdk-java-lock.sh'),
          'sdk_java_lock_acquire() { echo "HELPER-RAN"; return 0; }\n',
        );
        try {
          const result = spawnSync(
            'bash',
            ['-e', '-c', `mvn() { return ${suiteStatus}; }\n${body}`],
            {
              encoding: 'utf8',
              timeout: 5000,
              env: {
                ...process.env,
                HOME: home,
                RUNNER_TEMP: runnerTemp,
                GITHUB_WORKSPACE: workspace,
                MATRIX_JAVA: '11',
                TIER: 'fast',
              },
            },
          );
          expect(result.error, body).toBeUndefined();
          // The helper would spin its whole budget on an unwritable queue,
          // so the guard must skip it and keep the suite status.
          expect(result.status, body + result.stderr).toBe(suiteStatus);
          expect(result.stdout).not.toContain('HELPER-RAN');
          expect(result.stdout).toContain(
            '::warning::Maven cache write-back skipped: the write-back queue directory cannot be created',
          );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it('defers the Maven status so a red suite still reaches the write-back', () => {
    const block = step(job('test'), 'Run Java SDK tests (self-hosted)');
    const mvnLines = block
      .split('\n')
      .filter((line) => /^\s+mvn --batch-mode/.test(line));
    expect(mvnLines).toHaveLength(4);
    for (const line of mvnLines) {
      // A bare `mvn` would stop the step under errexit, so the write-back
      // below never ran for a red suite — the downloads of that run were
      // then re-fetched by the next leg.
      expect(line).toMatch(/ \|\| mvn_status=\$\?$/);
    }
    // Every tolerated skip reports the deferred suite status instead of
    // turning a red suite green: the filesystem guard, fault handler, both
    // timeout arms, both write-back setup probes, and the end of the step.
    expect(block).not.toMatch(/^\s+exit 0$/m);
    const exitStatusPattern = /\bexit\s+"?\$\{mvn_status\}"?/g;
    expect(block.match(exitStatusPattern)).toHaveLength(7);
    expect(
      `${block}\n  || exit \${mvn_status}\n`.match(exitStatusPattern),
    ).toHaveLength(8);
    expect(block.trimEnd().endsWith('exit "${mvn_status}"')).toBe(true);
    // Each Maven run names its stage, and every exit that can end a red step
    // reports it through the one reporter: the write-back output is the log
    // tail, so the tail alone cannot tell three suites apart.
    expect(block.match(/mvn_stage='[^']+'/g)).toHaveLength(4);
    expect(block.match(/mvn_report_failed_suite/g)).toHaveLength(9);
    expect(block).toContain(
      "echo \"::error::Maven suite '${mvn_stage}' failed with status ${mvn_status}",
    );
    expect(block).not.toContain('the cache write-back above ran after it');
  });

  it.skipIf(process.platform !== 'linux')(
    'publishes the job-local repository when the Maven suite fails',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-failed-suite-'));
      const workspace = join(dir, 'workspace');
      const home = join(dir, 'home');
      const runnerTemp = join(dir, 'runner-temp');
      const shims = join(dir, 'bin');
      const cwd = join(dir, 'repo', 'packages', 'sdk-java', 'qwencode');
      mkdirSync(join(workspace, '.github', 'scripts'), { recursive: true });
      mkdirSync(join(home, '.m2', 'repository'), { recursive: true });
      mkdirSync(cwd, { recursive: true });
      mkdirSync(shims);
      // The Actions runner guarantees RUNNER_TEMP before the seed runs.
      mkdirSync(runnerTemp, { recursive: true });
      writeFileSync(
        join(workspace, '.github', 'scripts', 'maven-cache-seed.sh'),
        readFileSync('.github/scripts/maven-cache-seed.sh', 'utf8'),
      );
      writeFileSync(
        join(workspace, '.github', 'scripts', 'sdk-java-lock.sh'),
        'sdk_java_lock_acquire() {\n' +
          '  printf \'%s\\n\' "$1" >> "${RUNNER_TEMP}/lock-wait"\n' +
          '  return 0\n' +
          '}\n',
      );
      // A failing suite that still downloaded one artifact: the write-back
      // must publish it, the step must keep Maven's status, and the later
      // suites must not run. The marker and *.tmp names are what a failed
      // resolution and an interrupted transfer leave behind; both must stay
      // out of the host cache, which nothing ever deletes from.
      writeFileSync(
        join(shims, 'mvn'),
        '#!/bin/sh\n' +
          'printf "%s\\n" "$*" >> "${RUNNER_TEMP}/mvn-calls"\n' +
          'mkdir -p "${RUNNER_TEMP}/m2-repo/org/example/newdep/1.0"\n' +
          'printf data > "${RUNNER_TEMP}/m2-repo/org/example/newdep/1.0/newdep-1.0.jar"\n' +
          'printf err > "${RUNNER_TEMP}/m2-repo/org/example/newdep/1.0/newdep-1.0.jar.lastUpdated"\n' +
          'printf central > "${RUNNER_TEMP}/m2-repo/org/example/newdep/1.0/_remote.repositories"\n' +
          'printf fragment > "${RUNNER_TEMP}/m2-repo/org/example/newdep/1.0/newdep-1.0.jar.1234.5678.tmp"\n' +
          'exit 7\n',
        { mode: 0o755 },
      );
      try {
        const stepBlock = parse(workflow).jobs.test.steps.find(
          (candidate) => candidate.name === 'Run Java SDK tests (self-hosted)',
        );
        const result = spawnSync(
          'bash',
          ['--noprofile', '--norc', '-eo', 'pipefail', '-c', stepBlock.run],
          {
            encoding: 'utf8',
            cwd,
            timeout: 30_000,
            env: {
              ...process.env,
              PATH: `${shims}:${process.env.PATH}`,
              GITHUB_WORKSPACE: workspace,
              HOME: home,
              RUNNER_TEMP: runnerTemp,
              MATRIX_JAVA: '21',
              TIER: 'fast',
            },
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(7);
        // The write-back output is the log tail now, so the deferred exit
        // names the stage that failed instead of leaving only the runner's
        // bare "process completed with exit code".
        expect(result.stdout).toContain(
          "::error::Maven suite 'sdk-java test' failed with status 7",
        );
        // That annotation lands where the rerun classifiers grep, so it must
        // stay clear of INFRA_FAILURE_SIGNATURES like every other line this
        // step emits — otherwise a genuine test failure auto-reruns.
        expect(result.stdout).not.toMatch(
          new RegExp(
            parse(
              readFileSync('.github/workflows/qwen-autofix.yml', 'utf8'),
            ).env.INFRA_FAILURE_SIGNATURES,
            'i',
          ),
        );
        // A red leg does not spend the green lane's 9600 s queue budget.
        expect(readFileSync(join(runnerTemp, 'lock-wait'), 'utf8').trim()).toBe(
          '300',
        );
        const published = (...parts) =>
          join(
            home,
            '.m2',
            'repository',
            'org',
            'example',
            'newdep',
            '1.0',
            ...parts,
          );
        expect(existsSync(published('newdep-1.0.jar'))).toBe(true);
        // The marker and interrupted-transfer names record a resolution
        // outcome rather than an artifact: published, every later seed would
        // hardlink them and nothing ever deletes from the host cache.
        for (const name of [
          'newdep-1.0.jar.lastUpdated',
          '_remote.repositories',
          'newdep-1.0.jar.1234.5678.tmp',
        ]) {
          expect(existsSync(published(name)), name).toBe(false);
        }
        // The failure stops the remaining suites instead of letting a red
        // lane spend the install and H2 suite on top of it.
        expect(
          readFileSync(join(runnerTemp, 'mvn-calls'), 'utf8')
            .trim()
            .split('\n'),
        ).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('runs the Broker suite on hosted Java 21 after installing its SDK dependency', () => {
    const block = step(job('test'), 'Run Runtime Broker state tests');
    const hosted = parse(workflow).jobs.test.steps.find(
      (candidate) => candidate.name === 'Run Runtime Broker state tests',
    );
    expect(hosted.shell).toBe('bash');
    expect(block).toContain(
      "working-directory: 'packages/managed-agent-server'",
    );
    expect(block).toContain("matrix.java == '21'");
    expect(block.indexOf('../sdk-java/qwencode/pom.xml')).toBeLessThan(
      block.indexOf('clean test'),
    );
    expect(block).toContain(`'-Dtest=${brokerTestPattern}'`);
    expect(block).toContain("TIER: '${{ inputs.tier }}'");
    expect(hosted.run).toContain(
      'if [ "${TIER}" = "fast" ]; then\n' +
        '  mvn --batch-mode --no-transfer-progress -pl verification -am -Dtest=ClassSizeRatchetTest -Dsurefire.failIfNoSpecifiedTests=false clean test\n' +
        'else\n' +
        `  mvn --batch-mode --no-transfer-progress '-Dtest=${brokerTestPattern}' clean test\n` +
        'fi',
    );
  });

  it.each([
    {
      name: 'test',
      artifact:
        'sdk-java-test-reports-${{ matrix.os }}-java-${{ matrix.java }}',
      paths: [
        'packages/sdk-java/qwencode/target/surefire-reports/*.txt',
        'packages/sdk-java/qwencode/target/surefire-reports/*.dumpstream',
        'packages/managed-agent-server/verification/target/surefire-reports/*.txt',
        'packages/managed-agent-server/verification/target/surefire-reports/*.dumpstream',
      ],
      testStep: 'Run Runtime Broker state tests',
    },
    {
      name: 'mysql-integration',
      artifact:
        "${{ matrix.suite == 'unit' && 'sdk-java-test-reports-managed-agent-unit-java-21' || 'sdk-java-test-reports-mysql-integration-java-21' }}",
      paths: [
        'packages/managed-agent-server/verification/src/test/embedding-host/target/surefire-reports/*',
        'packages/managed-agent-server/verification/target/surefire-reports/*.txt',
        'packages/managed-agent-server/verification/target/surefire-reports/*.dumpstream',
        'packages/managed-agent-server/verification/target/failsafe-reports/*.txt',
        'packages/managed-agent-server/verification/target/failsafe-reports/*.dumpstream',
      ],
      testStep:
        'Install and verify Managed Agent dependencies, tests, Checkstyle, and MySQL integration',
    },
  ])(
    'preserves Surefire text reports on $name test failure',
    ({ name, artifact, paths, testStep }) => {
      const steps = parse(workflow).jobs[name].steps;
      const upload = steps.find(
        (s) => s.name === 'Upload Maven test reports on failure',
      );
      expect(upload.if).toBe('failure() || cancelled()');
      expect(upload.uses).toBe(
        'actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a',
      );
      expect(upload.with.name).toBe(artifact);
      const matrix = parse(workflow).jobs[name].strategy?.matrix;
      const legs = matrix?.include;
      if (matrix && (!Array.isArray(legs) || legs.length > 1)) {
        expect(artifact).toMatch(/\$\{\{\s*matrix\./);
      } else {
        expect(artifact).not.toMatch(/\$\{\{\s*matrix\./);
      }
      expect(upload.with.path.trim().split('\n')).toEqual(paths);
      expect(upload.with['if-no-files-found']).toBe('ignore');
      expect(upload.with['retention-days']).toBe(7);
      const testIndex = steps.findIndex((s) => s.name === testStep);
      expect(testIndex).toBeGreaterThan(-1);
      expect(steps.indexOf(upload)).toBeGreaterThan(testIndex);
    },
  );

  it('keeps the Java fast tier independent of a workspace JavaScript build', () => {
    const steps = parse(workflow).jobs.test.steps;
    const node = steps.find(
      (step) => step.name === 'Set up Node.js 22 (hosted)',
    );
    expect(node.if).toContain("inputs.tier != 'fast'");
    expect(steps.some((step) => step.run?.includes('pnpm install'))).toBe(
      false,
    );
    const checkstyle = steps.find(
      (step) => step.name === 'Run Java SDK Checkstyle',
    );
    expect(checkstyle.if).toBe("${{ matrix.os == 'ubuntu-latest' }}");
    const artifacts = steps.find(
      (step) => step.name === 'Build release artifacts',
    );
    expect(artifacts.if).toBe(
      "${{ matrix.os == 'ubuntu-latest' && inputs.tier != 'fast' }}",
    );
  });

  it.skipIf(process.platform === 'win32').each([0, 23])(
    'gates the hosted Broker test command on SDK install exit %s',
    (installStatus) => {
      const hosted = parse(workflow).jobs.test.steps.find(
        (candidate) => candidate.name === 'Run Runtime Broker state tests',
      );
      expect(hosted.shell).toBe('bash');
      const result = spawnSync(
        hosted.shell,
        [
          '--noprofile',
          '--norc',
          '-e',
          '-o',
          'pipefail',
          '-c',
          `mvn() {
            printf 'ARG<%s>\\n' "$@"
            if [[ "$*" == *" install" ]]; then return "$SDK_INSTALL_STATUS"; fi
            printf 'BROKER_TESTS_RAN\\n'
          }
          ${hosted.run}`,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, SDK_INSTALL_STATUS: String(installStatus) },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(installStatus);
      expect(result.stdout).toContain('ARG<-Dgpg.skip=true>');
      expect(result.stdout).toContain('ARG<-Dmaven.javadoc.skip=true>');
      expect(result.stdout.includes('BROKER_TESTS_RAN')).toBe(
        installStatus === 0,
      );
      if (installStatus === 0) {
        expect(result.stdout).toContain(`ARG<-Dtest=${brokerTestPattern}>`);
      }
    },
  );

  it('keeps the Broker matrix selector matched to every default test including nested packages', () => {
    const cwd = 'packages/managed-agent-server/verification/src/test/java';
    const prefix = 'com/alibaba/qwen/code/runtimebroker';
    const selected = [
      ...new Set(
        brokerTestPattern
          .split(',')
          .flatMap((pattern) => globSync(pattern, { cwd })),
      ),
    ].sort();
    const defaults = globSync(
      `${prefix}/**/{Test*,*Test,*Tests,*TestCase}.java`,
      { cwd },
    ).sort();
    expect(selected.length).toBeGreaterThan(0);
    expect(selected).toEqual(defaults);
    expect(selected.some((file) => file.includes('/managedworkspace/'))).toBe(
      true,
    );
    expect(selected.some((file) => file.includes('/managedschema/'))).toBe(
      true,
    );
    expect(
      readFileSync(
        'packages/managed-agent-server/verification/pom.xml',
        'utf8',
      ),
    ).toContain('<failIfNoTests>true</failIfNoTests>');
  });

  it('checks both package rulesets in the standalone Checkstyle lane', () => {
    const block = step(job('test'), 'Run Managed Agent Server Checkstyle');
    expect(block).toContain(
      'checkstyle:check checkstyle:check@runtime-broker-checkstyle',
    );
    // The self-hosted SDK install populates the job-local repository, so the
    // ECS leg must resolve from it; without the suffix Checkstyle reads the
    // host-shared ~/.m2, where another run's same-coordinate jar can sit.
    // The hosted leg's state-test step populates the default repository.
    expect(block).toContain(
      'if [ "${RUNNER_ENVIRONMENT}" = "self-hosted" ]; then',
    );
    expect(block).toContain(
      'export MAVEN_ARGS="${MAVEN_ARGS} -Dmaven.repo.local=${RUNNER_TEMP}/m2-repo"',
    );
  });

  it.each([
    'test',
    'mysql-integration',
    'hosted-harness-mysql',
    'hosted-failover-e2e',
    'event-transport-broker',
    'event-transport-multi-node',
  ])('keeps setup-java Maven files job-local in the %s job', (name) => {
    const block = job(name);
    expect(block).toContain(
      "settings-path: '${{ runner.temp }}/setup-java-m2'",
    );
    if (name.startsWith('hosted-')) {
      const { steps } = parse(workflow).jobs[name];
      const seed = steps.find((step) =>
        step.run?.includes('maven-cache-seed.sh'),
      );
      expect(seed.if).toBe(poolStepCondition(name));
      expect(seed.run).toContain('source "${seed_helper}"');
      const mavenSteps = steps.filter((step) => step.run?.includes('mvn '));
      expect(mavenSteps).toHaveLength(name === 'hosted-harness-mysql' ? 5 : 2);
      expect(steps.indexOf(seed)).toBeLessThan(steps.indexOf(mavenSteps[0]));
      for (const step of mavenSteps) {
        expect(step.env.MAVEN_ARGS).toBe(
          "--settings ${{ runner.temp }}/setup-java-m2/settings.xml --toolchains ${{ runner.temp }}/setup-java-m2/toolchains.xml${{ runner.environment == 'self-hosted' && format(' -Dmaven.repo.local={0}/m2-repo', runner.temp) || '' }}",
        );
      }
      return;
    }
    // Two tail-anchored forms, no prefix match: mysql-integration appends
    // a job-local -Dmaven.repo.local to both Maven-bearing steps
    // (pinned by the 'installs and verifies against one job-local Maven
    // repository' test), the EventTransport lanes to both of theirs, and
    // the test job to its self-hosted suite;
    // the other jobs must carry no suffix at all — an appended -DskipTests
    // would be word-split live by the mvn launcher.
    const exact = block.match(
      /MAVEN_ARGS: '--settings \$\{\{ runner\.temp \}\}\/setup-java-m2\/settings\.xml --toolchains \$\{\{ runner\.temp \}\}\/setup-java-m2\/toolchains\.xml'/g,
    );
    const jobLocal = block.match(
      /MAVEN_ARGS: '--settings \$\{\{ runner\.temp \}\}\/setup-java-m2\/settings\.xml --toolchains \$\{\{ runner\.temp \}\}\/setup-java-m2\/toolchains\.xml -Dmaven\.repo\.local=\$\{\{ runner\.temp \}\}\/m2-repo'/g,
    );
    expect((exact?.length ?? 0) + (jobLocal?.length ?? 0)).toBe(
      {
        test: 6,
        'mysql-integration': 2,
        'event-transport-broker': 2,
        'event-transport-multi-node': 2,
      }[name],
    );
    if (name.startsWith('event-transport-')) {
      expect(exact).toBeNull();
      expect(block).toContain('source "${seed_helper}"');
    } else if (name === 'test') {
      // The self-hosted suite resolves from a job-local repository; only the
      // cache write-back takes the host lock. Bind the suffix to the step,
      // not just its count: moving it to another step leaves the suite on
      // the host-shared ~/.m2 and the write-back with no delta to publish.
      expect(jobLocal?.length ?? 0).toBe(1);
      const selfHosted = parse(workflow).jobs[name].steps.find(
        (candidate) => candidate.name === 'Run Java SDK tests (self-hosted)',
      );
      expect(selfHosted?.env?.MAVEN_ARGS).toContain(
        '-Dmaven.repo.local=${{ runner.temp }}/m2-repo',
      );
      expect(block).toContain('source "${seed_helper}"');
    } else if (name !== 'mysql-integration') {
      expect(jobLocal).toBeNull();
    }
    expect(block).not.toContain('Drop shared Maven toolchains.xml');
    expect(block).not.toContain('rm -f "${HOME}/.m2/toolchains.xml"');
  });

  it('keeps the self-hosted Maven bootstrap byte-identical across pool jobs', () => {
    // A step copied between jobs and later fixed in only one is the #13506
    // drift class; the checksum gate in this body is the security-relevant
    // part, so pin the whole body equal — not just the step name.
    const parsed = parse(workflow);
    const reference = parse(
      readFileSync(
        '.github/workflows/release-managed-agent-reference.yml',
        'utf8',
      ),
    );
    const bodies = [
      ...[
        'test',
        'mysql-integration',
        'hosted-harness-mysql',
        'hosted-failover-e2e',
        'event-transport-broker',
        'event-transport-multi-node',
      ].map((name) => [name, parsed.jobs[name]]),
      ['release-managed-agent-reference', reference.jobs.build],
    ].map(([name, pooledJob]) => {
      const s = pooledJob.steps.find(
        (candidate) => candidate.name === 'Set up Maven (self-hosted)',
      );
      expect(s, name).toBeDefined();
      expect(s.if, name).toBe(poolStepCondition(name));
      return s.run;
    });
    for (const body of bodies.slice(1)) expect(body).toBe(bodies[0]);
    expect(reference.jobs.build.env).toEqual({
      MAVEN_VERSION: parsed.env.MAVEN_VERSION,
      MAVEN_SHA512: parsed.env.MAVEN_SHA512,
      MYSQL_CONTAINER:
        'qwen-code-reference-mysql-${{ github.run_id }}-${{ github.run_attempt }}',
    });
    expect(bodies[0]).toContain('sha512sum --check');
    expect(bodies[0]).toContain('>> "${GITHUB_PATH}"');
  });
});

// #12940: the duplicate-version guard is the fast lane for a collision two
// green PRs can only produce in the merge result. It runs for Java coverage
// and in the full tier, without Java or a database. #13245 moved its
// trusted runs onto the ECS pool (a seconds-long scan sat 26 minutes in the
// hosted queue); untrusted fork PRs stay hosted.
describe('SDK Java Flyway migration version guard', () => {
  it('runs the uniqueness check for Java coverage and the full tier', () => {
    const block = job('flyway-migrations');
    const parsed = parse(workflow).jobs['flyway-migrations'];
    expect(parsed.if).toBeUndefined();
    for (const fragment of [
      "github.event_name != ''pull_request''",
      'github.event.pull_request.head.repo.full_name == github.repository',
      "vars.MAINTAINER_ECS_RUNNER_DISABLED != ''true''",
      'fromJSON(\'\'["self-hosted", "linux", "x64", "ecs-qwen"]\'\')',
      "fromJSON(''[\"ubuntu-latest\"]'')",
    ]) {
      expect(block).toContain(fragment);
    }
    // Every lane checks the release commit, or the event SHA on daily runs.
    expect(block).toContain('actions/checkout@');
    expect(block).not.toContain('refs/pull/');
    const steps = parsed.steps.map((s) => s.name);
    expect(steps.indexOf('Restore workspace ownership')).toBeLessThan(
      steps.indexOf('Checkout'),
    );
    expect(block).toContain(
      "run: 'node scripts/check-flyway-migrations.js packages/managed-agent-server packages/sdk-java/qwencode'",
    );
  });

  it('scans every Maven module that owns a registered migration directory', () => {
    const modules = [
      'packages/managed-agent-server',
      ...readdirSync('packages/sdk-java', { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `packages/sdk-java/${entry.name}`),
    ];
    const owners = modules.filter((module) =>
      LOCATIONS.some((location) => existsSync(join(module, ...location.dir))),
    );
    expect(owners.length).toBeGreaterThan(0);
    const block = job('flyway-migrations');
    for (const owner of owners) {
      expect(block).toContain(owner);
    }
  });

  it('runs the full suite daily or on demand', () => {
    const yml = parse(workflow);
    expect(Object.keys(yml.on).sort()).toEqual([
      'schedule',
      'workflow_call',
      'workflow_dispatch',
    ]);
    expect(yml.on.schedule).toEqual([{ cron: '47 19 * * *' }]);
  });

  it('keeps the cheap migration guard in PR and post-merge CI', () => {
    const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
    expect(ci.on.pull_request.branches).toContain('main');
    expect(ci.on.push.branches).toContain('main');
    expect(ci.on.pull_request.paths).toBeUndefined();
    expect(ci.on.push.paths).toBeUndefined();
    const guard = ci.jobs.lint_and_static.steps.find(
      (s) => s.name === 'Check Flyway migration versions are unique',
    );
    expect(guard.run).toBe(
      parse(workflow).jobs['flyway-migrations'].steps.find(
        (s) => s.name === 'Check Flyway migration versions are unique',
      ).run,
    );
    expect(guard.if).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.ci_profile != 'docs_only' }}",
    );
  });
});

// #13804: the OpenAPI document's info.version must strictly advance past
// the base ref's whenever the document changed. Consumers key capability
// detection on it, and a regressed or stalled number breaks nothing at
// runtime to be caught by — both modes were seen in flight on 2026-10-09.
// The lightweight checks share the existing PR lint job.
describe('SDK Java contract version guard', () => {
  it('runs the advance check in PR CI before dependency installation', () => {
    const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
    expect(ci.on.pull_request.branches).toContain('main');
    expect(ci.on.pull_request.paths).toBeUndefined();
    const parsed = ci.jobs.lint_and_static;
    const names = parsed.steps.map((s) => s.name);
    const index = names.indexOf('Check the API contract version advances');
    expect(index).toBeGreaterThan(names.indexOf('Checkout'));
    const step = parsed.steps[index];
    // A push has no base ref to compare against; the races that remain
    // after a pull request's check are the re-check workflow's below.
    expect(step.if).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' && steps.ci_profile.outputs.ci_profile != 'docs_only' }}",
    );
    // The freshness check now runs after `npm ci` (it parses ci.yml with the
    // `yaml` dependency), so both cheap guards come before it, not after.
    expect(index).toBeLessThan(names.indexOf('Check lint gate freshness'));
    expect(
      names.indexOf('Check Flyway migration versions are unique'),
    ).toBeLessThan(names.indexOf('Check lint gate freshness'));
    expect(names.indexOf('Check lint gate freshness')).toBeGreaterThan(
      parsed.steps.findIndex((s) => s.run?.includes('pnpm install')),
    );
    expect(index).toBeLessThan(
      parsed.steps.findIndex((s) => s.run?.includes('pnpm install')),
    );
    expect(step.env).toEqual({
      BASE_REF: '${{ github.event.pull_request.base.ref }}',
      GH_TOKEN: '${{ github.token }}',
      REPO: '${{ github.repository }}',
      PR_NUMBER: '${{ github.event.pull_request.number }}',
    });
    // The default checkout is one commit deep, so the comparison copy comes
    // from a depth-one fetch of the base branch's head — not of a stale
    // merge base.
    expect(step.run).toContain(
      'git fetch --quiet --depth=1 --filter=blob:none origin "refs/heads/${BASE_REF}"',
    );
    expect(step.run).toContain(CONTRACT_DOCUMENT);
    expect(parsed.permissions['pull-requests']).toBe('read');
    expect(step.run).toContain('--paginate');
    expect(step.run).toContain(
      "--jq '.[] | .filename, .previous_filename // empty'",
    );
    expect(step.run).toContain(
      'grep -qxF "${DOCUMENT}" "${RUNNER_TEMP}/contract-pr-files.txt"',
    );
    expect(step.run).toContain('node scripts/check-contract-version.js');
  });

  it.skipIf(process.platform === 'win32').each([
    { changed: false, version: '1.2.0', status: 0 },
    { changed: true, version: '1.2.0', status: 1 },
    { changed: true, version: '1.3.0', status: 0 },
  ])(
    'compares a renamed contract with its predecessor: changed=$changed version=$version',
    ({ changed, version, status }) => {
      const root = mkdtempSync(join(tmpdir(), 'contract-rename-'));
      try {
        const bin = join(root, 'bin');
        mkdirSync(bin);
        const base = join(root, 'base.json');
        writeFileSync(base, JSON.stringify({ info: { version: '1.2.0' } }));
        const document = join(root, CONTRACT_DOCUMENT);
        mkdirSync(dirname(document), { recursive: true });
        writeFileSync(
          document,
          JSON.stringify({
            info: { version },
            ...(changed ? { paths: {} } : {}),
          }),
        );
        symlinkSync(resolve('scripts'), join(root, 'scripts'), 'dir');
        for (const [name, body] of [
          ['gh', 'printf \'%s\\n\' "$PREDECESSOR"'],
          [
            'git',
            'if [ "$1" = fetch ]; then exit 0; fi\n' +
              'if [ "$1" = show ] && [ "$2" = "FETCH_HEAD:$PREDECESSOR" ]; then cat "$BASE_FIXTURE"; else exit 1; fi',
          ],
        ]) {
          writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
          chmodSync(join(bin, name), 0o755);
        }
        const run = parse(
          readFileSync('.github/workflows/ci.yml', 'utf8'),
        ).jobs.lint_and_static.steps.find(
          (step) => step.name === 'Check the API contract version advances',
        ).run;
        const result = spawnSync(
          'bash',
          [
            '-euc',
            `DOCUMENT='${CONTRACT_DOCUMENT}'\n${run.slice(run.indexOf('BASE_DOCUMENT='))}`,
          ],
          {
            cwd: root,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              RUNNER_TEMP: root,
              BASE_REF: 'main',
              REPO: 'QwenLM/qwen-code',
              PR_NUMBER: '1',
              BASE_FIXTURE: base,
              PREDECESSOR: CONTRACT_DOCUMENT_PREDECESSOR,
            },
          },
        );
        expect(result.status, result.stdout + result.stderr).toBe(status);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

// #13742: the guard above sees each PR merged with the main of the moment it
// ran. This workflow re-checks every open PR whenever main gains a
// migration, from the API's file lists, and marks each PR head with a status.
describe('SDK Java Flyway re-check of open PRs', () => {
  const recheck = parse(
    readFileSync('.github/workflows/sdk-java-flyway-open-prs.yml', 'utf8'),
  );
  const job = recheck.jobs.recheck;
  const moduleArgs = (run) =>
    run.replace(/^node scripts\/check-flyway-[a-z-]+\.js /, '').split(' ');

  it('runs after every push to main that changes a migration, and on a schedule', () => {
    expect(Object.keys(recheck.on).sort()).toEqual([
      'push',
      'schedule',
      'workflow_dispatch',
    ]);
    expect(recheck.on.schedule).toEqual([{ cron: '7,37 * * * *' }]);
    expect(recheck.on.push.branches).toEqual(['main']);
    // Every location the scripts scan, so a new one cannot go unwatched.
    expect(recheck.on.push.paths).toEqual([
      ...['packages/sdk-java/*', 'packages/managed-agent-server'].flatMap(
        (module) =>
          LOCATIONS.map((location) => `${module}/${location.dir.join('/')}/**`),
      ),
      'scripts/check-flyway-open-prs.js',
      'scripts/flyway-migration-utils.js',
      '.github/workflows/sdk-java-flyway-open-prs.yml',
    ]);
    // A dispatch from another branch would run that branch's workflow.
    expect(job.if).toBe(
      "${{ github.repository == 'QwenLM/qwen-code' && github.ref == 'refs/heads/main' }}",
    );
  });

  it('holds only the token scopes the status write needs', () => {
    expect(recheck.permissions).toEqual({ contents: 'read' });
    expect(job.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
      statuses: 'write',
    });
    const checkout = job.steps.find((s) =>
      String(s.uses ?? '').startsWith('actions/checkout'),
    );
    // main, not the triggering commit: a re-run must not write statuses
    // computed against an older main over a newer run's.
    expect(checkout.with).toEqual({
      ref: 'main',
      'persist-credentials': false,
    });
  });

  it('lets a newer main queue behind a running re-check instead of cancelling it', () => {
    // Keyed by ref: a skipped dispatch from another branch must not replace
    // a pending main run.
    expect(recheck.concurrency).toEqual({
      group: 'sdk-java-flyway-open-prs-${{ github.ref }}',
      'cancel-in-progress': false,
    });
  });

  it('routes to the ECS pool behind the kill-switch', () => {
    expect(job['runs-on']).toBe(
      '${{ (github.repository == \'QwenLM/qwen-code\' && vars.MAINTAINER_ECS_RUNNER_DISABLED != \'true\') && fromJSON(\'["self-hosted", "linux", "x64", "ecs-qwen"]\') || fromJSON(\'["ubuntu-latest"]\') }}',
    );
  });

  it('scans the same Maven modules as the guard', () => {
    const guard = parse(workflow).jobs['flyway-migrations'].steps.find(
      (s) => s.name === 'Check Flyway migration versions are unique',
    ).run;
    const run = job.steps.find((s) => s.name === 'Re-check open pull requests');
    expect(run.run.startsWith('node scripts/check-flyway-open-prs.js ')).toBe(
      true,
    );
    expect(run.env).toEqual({ GH_TOKEN: '${{ github.token }}' });
    expect(moduleArgs(run.run)).toEqual(moduleArgs(guard));
    // The push filter's `*` matches one path segment.
    for (const module of moduleArgs(run.run)) {
      expect(module).toMatch(
        /^packages\/(?:sdk-java\/[^/]+|managed-agent-server)$/,
      );
    }
  });
});

// #13623: three main runs lost their GitHub-hosted lanes to runner-queue
// starvation — every failed job recorded zero steps and no assigned runner
// while the pool legs passed. The MySQL lane is pool-safe (per-job
// container, no host installs), so its trusted runs route to the ECS pool the
// way the flyway guard's do; untrusted fork PRs stay hosted.
describe('SDK Java MySQL lane on the ECS pool', () => {
  it('routes trusted mysql-integration runs to the pool', () => {
    const block = job('mysql-integration');
    for (const fragment of [
      "github.repository == ''QwenLM/qwen-code''",
      "vars.MAINTAINER_ECS_RUNNER_DISABLED != ''true''",
      "github.event_name != ''pull_request''",
      'github.event.pull_request.head.repo.full_name == github.repository',
      'contains(fromJSON(\'\'["OWNER","MEMBER","COLLABORATOR"]\'\'), github.event.pull_request.author_association)',
      'fromJSON(\'\'["self-hosted", "linux", "x64", "ecs-qwen"]\'\')',
      "fromJSON(''[\"ubuntu-latest\"]'')",
    ]) {
      expect(block).toContain(fragment);
    }
    // The lane stays character-identical to the flyway guard's, which the
    // evaluated routing inventory (.github/scripts/ci-runner-routing.test.mjs)
    // covers: a restructured expression (e.g. a flipped connective, invisible
    // to the fragment pins above) breaks the tie and turns this red.
    expect(parse(workflow).jobs['mysql-integration']['runs-on']).toBe(
      parse(workflow).jobs['flyway-migrations']['runs-on'],
    );
    // The default merge-ref checkout is deliberate (recorded at the job's
    // Checkout step): never the refs/pull/N/head the build lanes use.
    expect(block).toContain('actions/checkout@');
    expect(block).not.toContain('refs/pull/');
  });

  it('runs the complete non-Hosted family on the integration matrix leg', () => {
    const mysql = parse(workflow).jobs['mysql-integration'];
    expect(mysql.name).toBe(
      "${{ matrix.suite == 'unit' && 'Managed Agent unit and H2 tests / Java 21' || 'Runtime Broker and Managed Agent MySQL / Java 21' }}",
    );
    expect(mysql.services).toBeUndefined();
    expect(mysql.strategy).toEqual({
      'fail-fast': false,
      matrix: { suite: ['unit', 'integration'] },
    });
    expect(JSON.stringify(mysql)).not.toMatch(/mariadb/i);
    expect(mysql.env).toEqual({
      // The lane writes a database, two Maven runs and the JUnit forks into
      // the same host volume, so it carries the heavy floor (#16003).
      DISK_FLOOR_MIN_FREE_KB: '8388608',
      MYSQL_CONTAINER:
        'qwen-code-sdk-java-mysql-${{ github.run_id }}-${{ github.run_attempt }}',
    });
    const start = mysql.steps.find(
      (s) => s.name === 'Start the database without native AIO',
    );
    const configure = mysql.steps.find(
      (s) =>
        s.name ===
        'Configure the database packet budget and the managed OSS test database',
    );
    const verify = mysql.steps.find((s) =>
      s.run?.includes('-Pmysql-integration'),
    );
    const guard = mysql.steps.find(
      (step) =>
        step.name === 'Check that every non-Hosted integration test class ran',
    );
    expect(guard.run).toBe(
      'node scripts/check-failsafe-reports.js non-hosted packages/managed-agent-server',
    );
    const embedding = mysql.steps.find(
      (s) => s.name === 'Verify ordinary and enabled embedding hosts',
    );
    for (const step of [start, configure, guard, embedding]) {
      expect(step.if, step.name).toBe(mysqlIntegrationOnly);
      expect(step['continue-on-error'], step.name).toBeUndefined();
    }
    const active = '${{ ' + phaseActive['mysql-integration'] + ' }}';
    expect(verify.if).toBe(active);
    expect(verify['continue-on-error']).toBeUndefined();
    expect(verify.env.MYSQL_VALIDATION_MODE).toBe(
      '${{ steps.managed_validation.outputs.mode }}',
    );
    expect(
      mysql.steps.find((s) => s.name === 'Build native producer prerequisites')
        .if,
    ).toBe(active);
    const command = verify.run
      .replace(/\\\n/g, ' ')
      .match(/^\s*mvn .*-Pmysql-integration.*$/m)[0];
    expect(command).toContain('clean verify checkstyle:check');
    expect(command).not.toMatch(
      /-D(?:skipTests|skipITs|test|it\.test|failsafe\.excludes(?:File)?)(?:=|\s)/,
    );
    const pom = readFileSync(
      'packages/managed-agent-server/verification/pom.xml',
      'utf8',
    );
    const brokerProfile = pom.match(
      /<profile>\s*<id>ci-deduplicate-broker-tests<\/id>[\s\S]*?<\/profile>/,
    )?.[0];
    expect(brokerProfile).toContain(
      '<name>qwen.ci.deduplicate-broker-tests</name>',
    );
    expect(brokerProfile).toContain(
      '<exclude>com/alibaba/qwen/code/runtimebroker/**</exclude>',
    );
    expect(brokerProfile).toContain(
      '<include>**/HttpRuntimeTransportTest.java</include>',
    );
    expect(brokerProfile).toContain(
      '<include>**/ExternalWorkspaceBootContractTest.java</include>',
    );
    const integrationProfile = pom.match(
      /<profile>\s*<id>ci-mysql-integration-only<\/id>[\s\S]*?<\/profile>/,
    )?.[0];
    expect(integrationProfile).toMatch(
      /<name>qwen\.ci\.mysql-integration-only<\/name>\s*<value>true<\/value>/,
    );
    expect(integrationProfile).toMatch(
      /<artifactId>maven-surefire-plugin<\/artifactId>\s*<executions>\s*<execution>\s*<id>default-test<\/id>\s*<configuration>\s*<skipTests>true<\/skipTests>\s*<\/configuration>\s*<\/execution>\s*<\/executions>/,
    );
    expect(integrationProfile.match(/<plugin>/g)).toHaveLength(1);
    const cleanup = mysql.steps.at(-1);
    expect(start.shell).toBe('bash');
    // The shell tests below execute this body verbatim.
    expect(start.run).not.toContain('${{');
    expect(start.run).toContain(
      'mysql:8.4.6 --innodb-use-native-aio=0 --skip-log-bin',
    );
    expect(start.run).toContain("--publish '127.0.0.1::3306'");
    expect(start.run).toContain(
      '--mount type=tmpfs,destination=/var/lib/mysql',
    );
    // The lane's only consumer is the JDBC URL below, which owns its schema
    // through createDatabaseIfNotExist; a declared-but-unconsumed database
    // here would invite dropping that flag and dying on first connect.
    expect(start.run).not.toContain('MYSQL_DATABASE');
    expect(start.run).toContain("--env MYSQL_ROOT_PASSWORD='runtime-broker'");
    expect(start.run).toContain('for fork in 1 2');
    expect(start.run).toContain('for attempt in {1..60}');
    expect(start.run).toContain('sleep 2');
    expect(start.run).toContain(
      'mysqladmin ping --host=127.0.0.1 --user=root --password=runtime-broker --silent',
    );
    expect(start.run).toContain(
      'echo "MYSQL_PORT_${fork}=${port}" >> "${GITHUB_ENV}"',
    );
    expect(configure.env?.MYSQL_CONTAINER).toBeUndefined();
    // The shell test below cannot execute the step-level env, so the O4
    // password the Maven line relies on is pinned here.
    expect(verify.env?.QWEN_O4_MYSQL_PASSWORD).toBe('runtime-broker');
    expect(configure.run).toContain('for fork in 1 2');
    expect(configure.run).toContain(
      'docker exec "${MYSQL_CONTAINER}-${fork}" sh -c',
    );
    expect(configure.run).toContain('MYSQL_PWD="${MYSQL_ROOT_PASSWORD}" mysql');
    expect(configure.run).toContain('SET GLOBAL max_allowed_packet=134217728');
    expect(verify.env.MYSQL_PORT).toBeUndefined();
    expect(verify.run).toContain(
      '-Dmysql.url="jdbc:mysql://127.0.0.1:${MYSQL_PORT_1}/managed_agent_test?createDatabaseIfNotExist=true&allowPublicKeyRetrieval=true&useSSL=false"',
    );
    expect(verify.run).toContain('-Dmysql.integration.forks=2');
    for (const fork of [1, 2]) {
      expect(verify.run).toContain(
        `-Dmysql.url.${fork}="jdbc:mysql://127.0.0.1:\${MYSQL_PORT_${fork}}/managed_agent_test?createDatabaseIfNotExist=true&allowPublicKeyRetrieval=true&useSSL=false"`,
      );
    }
    expect(mysql.steps.indexOf(start)).toBeLessThan(
      mysql.steps.indexOf(configure),
    );
    expect(mysql.steps.indexOf(configure)).toBeLessThan(
      mysql.steps.indexOf(verify),
    );
    expect(cleanup.name).toBe('Remove the database containers');
    // The shell probe below cannot establish Actions cancellation scheduling.
    expect(cleanup.if).toBe("${{ always() && matrix.suite == 'integration' }}");
    expect(cleanup.shell).toBe('bash');
  });

  it.skipIf(process.platform === 'win32').each([
    { modern: true, suite: 'unit', mode: 'unit' },
    { modern: true, suite: 'integration', mode: 'integration' },
    { modern: false, suite: 'integration', mode: 'combined' },
    { modern: false, suite: 'unit', mode: 'skip' },
  ])(
    'selects $mode for the $suite leg (new profile: $modern)',
    ({ modern, suite, mode }) => {
      const { steps } = parse(workflow).jobs['mysql-integration'];
      const select = steps.find((s) => s.id === 'managed_validation');
      const verify = steps.find((s) => s.run?.includes('-Pmysql-integration'));
      expect(select.env.MANAGED_VALIDATION_SUITE).toBe('${{ matrix.suite }}');
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-managed-phase-'));
      const pom = 'packages/managed-agent-server/verification/pom.xml';
      const home = join(dir, 'home');
      const output = join(dir, 'output');
      try {
        mkdirSync(dirname(join(dir, pom)), { recursive: true });
        mkdirSync(home);
        writeFileSync(
          join(dir, pom),
          modern ? readFileSync(pom, 'utf8') : '<project/>',
        );
        const options = {
          cwd: dir,
          encoding: 'utf8',
          timeout: 5000,
          env: {
            ...process.env,
            HOME: home,
            GITHUB_OUTPUT: output,
            GITHUB_WORKSPACE: dir,
            MANAGED_VALIDATION_SUITE: suite,
            RUNNER_TEMP: dir,
            MYSQL_PORT_1: '43219',
            MYSQL_PORT_2: '43220',
          },
        };
        const selected = spawnSync('bash', ['-e', '-c', select.run], options);
        expect(selected.error).toBeUndefined();
        expect(selected.status, selected.stderr).toBe(0);
        const selectedMode = readFileSync(output, 'utf8');
        expect(selectedMode).toBe(`mode=${mode}\n`);
        if (mode === 'skip') return;

        const helper = '.github/scripts/maven-cache-seed.sh';
        mkdirSync(dirname(join(dir, helper)), { recursive: true });
        writeFileSync(join(dir, helper), readFileSync(helper));
        const body = verify.run.replaceAll(/\$\{\{[^}]+\}\}/g, 'fixture');
        const setup = `
        source "$GITHUB_OUTPUT"
        export MYSQL_VALIDATION_MODE="$mode"
        mvn() {
          printf 'mvn <%s>\n' "$*"
          if [[ "$*" != *' install' ]]; then return "$MVN_SUITE_STATUS"; fi
        }
        flock() { return 1; }
      `;
        for (const status of [0, 23]) {
          const tested = spawnSync('bash', ['-e', '-c', `${setup}\n${body}`], {
            ...options,
            env: { ...options.env, MVN_SUITE_STATUS: String(status) },
          });
          expect(tested.error).toBeUndefined();
          expect(tested.status, tested.stdout + tested.stderr).toBe(status);
          const calls = tested.stdout.match(/^mvn .*$/gm);
          expect(calls).toHaveLength(2);
          expect(calls[0]).toContain('-Dmaven.javadoc.skip=true install>');
          const command = calls[1];
          if (mode === 'unit') {
            expect(command).toBe(
              'mvn <--batch-mode --no-transfer-progress -Dqwen.ci.deduplicate-broker-tests=true clean test>',
            );
          } else {
            const flag =
              mode === 'combined'
                ? '-Dqwen.ci.deduplicate-broker-tests=true'
                : '-Dqwen.ci.mysql-integration-only=true';
            expect(command).toContain(
              `-Pmysql-integration ${flag} -Dmysql.integration.forks=2 `,
            );
            expect(command.match(/-Dqwen\.ci\./g)).toHaveLength(1);
            expect(command).toMatch(/ clean verify checkstyle:check>$/);
          }
          if (status !== 0)
            expect(tested.stdout).toContain(`failed with status ${status}`);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it
    .skipIf(process.platform === 'win32')
    .each(['ready', 'dead', 'timeout', 'dead-second', 'timeout-second'])(
    'executes MySQL startup and consumers with a %s container',
    (mode) => {
      const mysql = parse(workflow).jobs['mysql-integration'];
      const start = mysql.steps.find(
        (s) => s.name === 'Start the database without native AIO',
      );
      const configure = mysql.steps.find(
        (s) =>
          s.name ===
          'Configure the database packet budget and the managed OSS test database',
      );
      const verify = mysql.steps.find((s) =>
        s.run?.includes('-Pmysql-integration'),
      );
      // The step also stages the SDK with `-DskipTests install`, so pick the
      // integration command rather than the step's first Maven line.
      const command = verify.run
        .replace(/\\\n/g, ' ')
        .match(/^\s*mvn .*-Pmysql-integration.*$/m)[0];
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-mysql-'));
      const container = 'qwen-code-sdk-java-mysql-123-2';
      try {
        const result = spawnSync(
          'bash',
          [
            '-e',
            '-o',
            'pipefail',
            '-c',
            `
          attempts=0
          docker() {
            printf 'DOCKER<%s>\\n' "$*" >> "$TRACE"
            printf 'ARGC<%s>\\n' "$#" >> "$TRACE"
            case "$1" in
              run) attempts=0; return 0 ;;
              exec)
                if [[ "$3" == mysqladmin ]]; then
                  attempts=$((attempts + 1))
                  if [[ ( "$MODE" == ready || ( "$MODE" == *-second && "$2" == *-1 ) ) && "$attempts" -eq 3 ]]; then
                    return 0
                  fi
                  echo 'PROBE_SAYS_NO' >&2
                  return 1
                fi
                [[ "$3" == sh && ( "$5" == *'SET GLOBAL max_allowed_packet=134217728'* \
                  || "$5" == *'CREATE DATABASE IF NOT EXISTS qwen_o4_ci'* ) ]] ;;
              inspect)
                if [[ "$3" == *State.Running* ]]; then
                  [[ "$MODE" == dead || ( "$MODE" == dead-second && "$4" == *-2 ) ]] && echo false || echo true
                else
                  [[ "$4" == *-1 ]] && echo 43219 || echo 43220
                fi ;;
              logs) echo MYSQL_FAILURE_LOG ;;
              *) return 92 ;;
            esac
          }
          sleep() { printf 'SLEEP<%s>\\n' "$*" >> "$TRACE"; }
          ${start?.run}
          ${configure?.run}
          set -a
          source "$GITHUB_ENV"
          set +a
          mvn() { printf 'MAVEN<%s>\\n' "$@"; }
          integration_flags=(-Dqwen.ci.mysql-integration-only=true)
          ${command}
        `,
          ],
          {
            encoding: 'utf8',
            timeout: 5000,
            env: {
              ...process.env,
              MODE: mode,
              MYSQL_CONTAINER: container,
              GITHUB_ENV: join(dir, 'env'),
              RUNNER_TEMP: dir,
              TRACE: join(dir, 'trace'),
            },
          },
        );
        expect(result.error).toBeUndefined();
        const trace = readFileSync(join(dir, 'trace'), 'utf8');
        expect(trace).toContain(
          `run --detach --name ${container}-1 --publish 127.0.0.1::3306 --mount type=tmpfs,destination=/var/lib/mysql --env MYSQL_ROOT_PASSWORD=runtime-broker mysql:8.4.6 --innodb-use-native-aio=0 --skip-log-bin`,
        );
        expect(trace).toContain('ARGC<13>');
        expect(trace).toContain(`exec ${container}-1 mysqladmin`);
        if (mode === 'ready' || mode.endsWith('-second')) {
          expect(trace).toContain(
            `run --detach --name ${container}-2 --publish 127.0.0.1::3306 --mount type=tmpfs,destination=/var/lib/mysql --env MYSQL_ROOT_PASSWORD=runtime-broker mysql:8.4.6 --innodb-use-native-aio=0 --skip-log-bin`,
          );
          expect(trace).toContain(`exec ${container}-2 mysqladmin`);
        }
        if (mode === 'ready') {
          expect(result.status, result.stderr).toBe(0);
          expect(trace).toContain(
            `exec ${container}-1 sh -c MYSQL_PWD="\${MYSQL_ROOT_PASSWORD}" mysql --user=root --execute="CREATE DATABASE IF NOT EXISTS qwen_o4_ci"`,
          );
          expect(trace).not.toContain(
            `${container}-2 sh -c MYSQL_PWD="\${MYSQL_ROOT_PASSWORD}" mysql --user=root --execute="CREATE DATABASE`,
          );
          expect(readFileSync(join(dir, 'env'), 'utf8')).toBe(
            'MYSQL_PORT_1=43219\nMYSQL_PORT_2=43220\n',
          );
          expect(trace.match(/SLEEP<2>/g)).toHaveLength(4);
          expect(result.stdout).toContain(
            'MAVEN<-Dmysql.url=jdbc:mysql://127.0.0.1:43219/managed_agent_test?createDatabaseIfNotExist=true&allowPublicKeyRetrieval=true&useSSL=false>',
          );
          expect(result.stdout).toContain('MAVEN<-Dmysql.integration.forks=2>');
          expect(result.stdout).toContain(
            'MAVEN<-Dqwen.ci.mysql-integration-only=true>',
          );
          expect(result.stdout).toContain(
            'MAVEN<-Dqwen.o4.mysql.url=jdbc:mysql://127.0.0.1:43219/qwen_o4_ci?allowPublicKeyRetrieval=true&useSSL=false>',
          );
          expect(result.stdout).toContain('MAVEN<-Dqwen.o4.mysql.user=root>');
          expect(result.stdout).not.toContain(
            `MAVEN<-Dqwen.o4.mysql.url=jdbc:mysql://127.0.0.1:43220/qwen_o4_ci`,
          );
          for (const fork of [1, 2]) {
            expect(result.stdout).toContain(
              `MAVEN<-Dmysql.url.${fork}=jdbc:mysql://127.0.0.1:${43218 + fork}/managed_agent_test?createDatabaseIfNotExist=true&allowPublicKeyRetrieval=true&useSSL=false>`,
            );
            expect(trace).toContain(`exec ${container}-${fork} sh -c`);
          }
          expect(result.stdout).not.toContain('MYSQL_FAILURE_LOG');
          expect(result.stdout).not.toContain('PROBE_SAYS_NO');
        } else {
          expect(result.status, result.stderr).toBe(1);
          expect(result.stdout).toContain('MYSQL_FAILURE_LOG');
          // The probe's own output must reach the log: a broken probe is
          // otherwise indistinguishable from a server still starting.
          expect(result.stdout).toContain('PROBE_SAYS_NO');
          const second = mode.endsWith('-second');
          if (second) {
            expect(readFileSync(join(dir, 'env'), 'utf8')).toBe(
              'MYSQL_PORT_1=43219\n',
            );
          } else {
            expect(existsSync(join(dir, 'env'))).toBe(false);
          }
          expect(trace.match(/exec \S+ mysqladmin/g)).toHaveLength(
            (second ? 3 : 0) + (mode.startsWith('dead') ? 1 : 60),
          );
          expect(trace.match(/SLEEP<2>/g) ?? []).toHaveLength(
            (second ? 2 : 0) + (mode.startsWith('dead') ? 0 : 59),
          );
          expect(result.stdout).not.toContain('MAVEN<');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it
    .skipIf(process.platform === 'win32')
    .each([
      'exists',
      'missing',
      'removal-fails',
      'first-missing',
      'first-removal-fails',
    ])('executes owned MySQL cleanup when the container %s', (mode) => {
    const cleanup = parse(workflow).jobs['mysql-integration'].steps.at(-1);
    const result = spawnSync(
      'bash',
      [
        '-e',
        '-c',
        `
        docker() {
          printf 'DOCKER<%s>\\n' "$*"
          if [[ "$1" == inspect ]]; then [[ "$MODE" != missing && ! ( "$MODE" == first-missing && "$2" == *-1 ) ]];
          elif [[ "$1" == rm ]]; then [[ "$MODE" != removal-fails && ! ( "$MODE" == first-removal-fails && "$3" == *-1 ) ]];
          else return 92; fi
        }
        ${cleanup.run}
      `,
      ],
      {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          ...process.env,
          MODE: mode,
          MYSQL_CONTAINER: 'qwen-code-sdk-java-mysql-123-2',
        },
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    for (const fork of [1, 2]) {
      expect(
        result.stdout.includes(
          `DOCKER<rm --force qwen-code-sdk-java-mysql-123-2-${fork}>`,
        ),
      ).toBe(mode !== 'missing' && !(mode === 'first-missing' && fork === 1));
      expect(
        result.stdout.includes(
          `::warning::could not remove qwen-code-sdk-java-mysql-123-2-${fork}; the host cleanup service reaps it within ~48h`,
        ),
      ).toBe(
        mode === 'removal-fails' ||
          (mode === 'first-removal-fails' && fork === 1),
      );
    }
  });

  it('holds the per-host sdk-java lock once around the cache write-back', () => {
    // The Maven runs resolve from the job-local repository, so the lock now
    // guards only the host-shared cache write-back. Run 39627609266's
    // fast-tier job burned its full 90-minute wait while the previous
    // whole-suite hold ran from 15:54 to 18:57 (run 39628985638); a
    // multi-hour verify must not sit between the fast tier and its hold.
    const parsed = parse(workflow);
    const mavenSteps = parsed.jobs['mysql-integration'].steps.filter(
      (s) =>
        typeof s.run === 'string' &&
        (s.run.includes('mvn ') ||
          s.run.includes('verify-managed-agent-embedding.sh')),
    );
    expect(mavenSteps.map((s) => s.name)).toEqual([
      'Install and verify Managed Agent dependencies, tests, Checkstyle, and MySQL integration',
      'Verify ordinary and enabled embedding hosts',
    ]);
    expect(mavenSteps[1].run).not.toContain('sdk_java_lock_acquire');
    expect(
      readFileSync('.github/scripts/verify-managed-agent-embedding.sh', 'utf8'),
    ).not.toContain('sdk_java_lock_acquire');
    expect(mavenSteps[1].env.MAVEN_ARGS).toBe(mavenSteps[0].env.MAVEN_ARGS);
    const [step] = mavenSteps;
    expect(step.run).toContain(
      'source "${GITHUB_WORKSPACE}/.github/scripts/sdk-java-lock.sh"',
    );
    // Same ref-independence guard as the test job: a resumed release tag may
    // predate the helper, so this site must also keep the bare-lock arm.
    expect(step.run).toContain('flock --wait "${lock_wait}" 9');
    expect(step.run).toContain(
      '::warning::Maven cache write-back skipped: the sdk-java host lock stayed busy for the full wait budget',
    );
    const seconds = Number(step.run.match(/lock_wait=(\d+)/)?.[1]);
    // The fast tier owns the same lock: it overtakes this job only while
    // this ticket still waits, then waits out its hold. This write-back
    // keeps the shorter budget because its hold is the bounded copy and it
    // waits after the ~3-hour verify; the sibling test lane carries the
    // longer budget pinned below. Run 39229303984 died at the old 60-minute
    // wait before Maven started.
    expect(seconds).toBe(90 * 60);
    // This site stays in the normal class: a tier argument here would put
    // full-tier MariaDB holds ahead of fast PR-feedback work.
    expect(step.run).toContain(
      'sdk_java_lock_acquire "${lock_wait}" >&7 2>&1 || lock_rc=$?',
    );
    // Promotion must fire strictly inside the acquisition budget; at or
    // above it the rename lands in the iteration whose timeout arm deletes
    // the ticket, and no test would see the anti-starvation arm go dead.
    const helper = readFileSync('.github/scripts/sdk-java-lock.sh', 'utf8');
    const promoteAfter = Number(
      helper.match(/SDK_JAVA_LOCK_PROMOTE_AFTER:-(\d+)/)?.[1],
    );
    expect(promoteAfter).toBeGreaterThan(0);
    expect(promoteAfter).toBeLessThan(seconds);
    const lockWait = step.run.match(
      /sdk_java_lock_acquire "\$\{lock_wait\}"/,
    )?.[0];
    expect(lockWait).toBeDefined();
    const lockAt = step.run.indexOf(lockWait);
    const installAt = step.run.indexOf('-f packages/sdk-java/qwencode/pom.xml');
    // The deleted `working-directory:` applied to the whole step; its `cd`
    // replacement only applies from where it sits, so pin it between the two
    // Maven runs: above the install it breaks the SDK `-f` path, below the
    // verify it runs `clean verify` in the wrong module.
    const cdAt = step.run.indexOf('cd packages/managed-agent-server');
    const verifyAt = step.run.indexOf('-Pmysql-integration');
    const writeBackAt = step.run.indexOf('cd "${RUNNER_TEMP}/m2-repo"');
    expect(lockAt).toBeGreaterThan(-1);
    expect(installAt).toBeGreaterThan(-1);
    expect(installAt).toBeLessThan(lockAt);
    expect(cdAt).toBeGreaterThan(installAt);
    expect(verifyAt).toBeGreaterThan(cdAt);
    expect(verifyAt).toBeLessThan(lockAt);
    expect(writeBackAt).toBeGreaterThan(lockAt);
    // The ceiling must absorb one full lock wait, the ~3-hour Maven run,
    // the write-back backstop and ~30 minutes of uncapped setup; 310 leaves
    // a few minutes of margin.
    const writeBackBound = Number(
      step.run.match(/timeout (\d+) find \. /)?.[1],
    );
    expect(writeBackBound).toBe(300);
    expect(
      parsed.jobs['mysql-integration']['timeout-minutes'] * 60,
    ).toBeGreaterThanOrEqual(seconds + 3 * 60 * 60 + writeBackBound + 30 * 60);
    // The sibling test job carries the longer, now-conservative 9600 s
    // budget; its ceiling must cover that full wait, its worst measured
    // whole-step suite at this head (1205 s; the 925 s suite-alone figure
    // from #14801 is a lower bound), the bounded write-back it guards and
    // ~11 minutes of setup.
    const testBudget = Number(
      parsed.jobs.test.steps
        .map((s) => s.run?.match(/lock_wait=(\d+)/)?.[1])
        .find(Boolean),
    );
    expect(testBudget).toBe(9600);
    expect(testBudget).toBeGreaterThan(seconds);
    expect(parsed.jobs.test['timeout-minutes'] * 60).toBeGreaterThanOrEqual(
      testBudget + 1205 + writeBackBound + 11 * 60,
    );
  });

  it('installs and verifies against one job-local Maven repository', () => {
    // The fixed 0.1.0-alpha release coordinates must not resolve from the
    // host-shared ~/.m2: the job-local repo is seeded from that cache, and
    // both Maven runs resolve from the same copy.
    const steps = parse(workflow).jobs['mysql-integration'].steps;
    const step = steps.find(
      (s) =>
        s.name ===
        'Install and verify Managed Agent dependencies, tests, Checkstyle, and MySQL integration',
    );
    expect(step?.env?.MAVEN_ARGS).toContain(
      '-Dmaven.repo.local=${{ runner.temp }}/m2-repo',
    );
    expect(step.run).toContain('source "${seed_helper}"');
    // The write-back closes the host-shared ~/.m2 loop — the seed above only
    // reads that repository, so without it a pom key rotation leaves a
    // thin entry that never recaptures the managed-agent-server tree. The
    // excludes name the in-house fixed release coordinates, not the
    // whole com/alibaba group, so third-party artifacts under it (druid)
    // still recapture. The write-back is best-effort like the seed: its
    // warning arms keep a copy failure from reddening the gate after mvn
    // has already passed.
    expect(step.run).toContain('mkdir -p "${HOME}/.m2/repository"');
    // Both lanes defer their Maven status to the end of the step, so a skip
    // that ends the step must carry the suite's status: a deferred status
    // without its exit would turn a red suite green and publish it.
    expect(step.run).toContain(
      '-DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true install || mvn_status=$?',
    );
    expect(step.run.trimEnd().endsWith('exit "${mvn_status}"')).toBe(true);
    // Run 39563394993 spent 60 minutes streaming the whole seeded tree and
    // was cancelled at the job ceiling. Only the nlink == 1 delta Maven
    // fetched in this job is published, by per-file hardlinks that never
    // replace a host file, so the 300 s backstop cannot leave a truncated
    // artifact in the shared cache the next seed hardlinks from.
    expect(step.run).toContain('cd "${RUNNER_TEMP}/m2-repo"');
    expect(step.run).toContain(writeBackFind);
    expect(step.run).not.toMatch(/tar [^\n]*-xf/);
    expect(step.run).toContain(
      'if [ "${write_back}" -eq 124 ]; then\n  echo "::warning::Maven cache write-back stopped after 300 s;',
    );
    expect(step.run).toContain(
      'elif [ "${write_back}" -ne 0 ]; then\n  echo "::warning::Maven cache write-back failed; the gate result above is unaffected"',
    );
    // One body replaced the two-step split, so only these positions still
    // order the phases: the write-back runs against a directory the seed has
    // not created yet if hoisted above it, and its warning arm swallows the
    // failure instead of reddening the gate.
    const seedAt = step.run.indexOf('source "${seed_helper}"');
    const installAt = step.run.indexOf('-f packages/sdk-java/qwencode/pom.xml');
    const verifyAt = step.run.indexOf('-Pmysql-integration');
    const writeBackAt = step.run.indexOf('cd "${RUNNER_TEMP}/m2-repo"');
    expect(seedAt).toBeGreaterThan(-1);
    expect(installAt).toBeGreaterThan(seedAt);
    expect(verifyAt).toBeGreaterThan(installAt);
    expect(writeBackAt).toBeGreaterThan(verifyAt);
  });
});

// #13804: the advance check above sees each pull request against the base
// branch of the moment it ran. This workflow re-checks every open PR when
// main gains a contract change, from the API's file lists and the claiming
// PRs' documents — no PR code is fetched or run — and marks each PR head
// with the 'API contract version uniqueness (latest main)' status, the
// #13770 shape for the version number instead of the migrations.
describe('SDK Java contract re-check of open PRs', () => {
  const recheck = parse(
    readFileSync('.github/workflows/sdk-java-contract-open-prs.yml', 'utf8'),
  );
  const job = recheck.jobs.recheck;

  it('runs after every push to main that changes the document, and on a schedule', () => {
    expect(Object.keys(recheck.on).sort()).toEqual([
      'push',
      'schedule',
      'workflow_dispatch',
    ]);
    expect(recheck.on.schedule).toEqual([{ cron: '13,43 * * * *' }]);
    expect(recheck.on.push.branches).toEqual(['main']);
    expect(recheck.on.push.paths).toEqual([
      CONTRACT_DOCUMENT,
      'scripts/check-contract-open-prs.js',
      'scripts/contract-version-utils.js',
      '.github/workflows/sdk-java-contract-open-prs.yml',
    ]);
    // A dispatch from another branch would run that branch's workflow.
    expect(job.if).toBe(
      "${{ github.repository == 'QwenLM/qwen-code' && github.ref == 'refs/heads/main' }}",
    );
  });

  it('holds only the token scopes the status write needs', () => {
    expect(recheck.permissions).toEqual({ contents: 'read' });
    expect(job.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
      statuses: 'write',
    });
    const checkout = job.steps.find((s) =>
      String(s.uses ?? '').startsWith('actions/checkout'),
    );
    // main, not the triggering commit: a re-run must not write statuses
    // computed against an older main over a newer run's.
    expect(checkout.with).toEqual({
      ref: 'main',
      'persist-credentials': false,
    });
  });

  it('lets a newer main queue behind a running re-check instead of cancelling it', () => {
    // Keyed by ref: a skipped dispatch from another branch must not replace
    // a pending main run.
    expect(recheck.concurrency).toEqual({
      group: 'sdk-java-contract-open-prs-${{ github.ref }}',
      'cancel-in-progress': false,
    });
  });

  it('routes to the ECS pool behind the kill-switch', () => {
    expect(job['runs-on']).toBe(
      '${{ (github.repository == \'QwenLM/qwen-code\' && vars.MAINTAINER_ECS_RUNNER_DISABLED != \'true\') && fromJSON(\'["self-hosted", "linux", "x64", "ecs-qwen"]\') || fromJSON(\'["ubuntu-latest"]\') }}',
    );
  });

  it('re-checks from the one script, reading main from the checkout', () => {
    const run = job.steps.find((s) => s.name === 'Re-check open pull requests');
    expect(run.run).toBe('node scripts/check-contract-open-prs.js');
    expect(run.env).toEqual({ GH_TOKEN: '${{ github.token }}' });
  });
});

// #13506: the pool-routed legs inherited only the bare ownership restore
// while ci.yml grew the rest of its pre-checkout hygiene across
// recorded incidents — the safe.directory trust after #12648 and the
// stale-.qwen sweep after the 33146730771 checkout poisoning. A leftover
// review/autofix residue on a shared ECS host failed this workflow's
// Checkout step on main. Pin every pool job to restore → sweep → checkout
// and pin both step bodies byte-identical to the ci.yml copies so the two
// files cannot drift apart (ci.yml's own copies are pinned the same way in
// scripts/tests/review-worktree-cleanup-workflow.test.js).
describe('SDK Java pre-checkout hygiene on the ECS pool', () => {
  const docs = {
    'sdk-java.yml': parse(workflow),
    'sdk-java-flyway-open-prs.yml': parse(
      readFileSync('.github/workflows/sdk-java-flyway-open-prs.yml', 'utf8'),
    ),
    'sdk-java-contract-open-prs.yml': parse(
      readFileSync('.github/workflows/sdk-java-contract-open-prs.yml', 'utf8'),
    ),
    'release-managed-agent-reference.yml': parse(
      readFileSync(
        '.github/workflows/release-managed-agent-reference.yml',
        'utf8',
      ),
    ),
    'managed-agent-gate.yml': parse(
      readFileSync('.github/workflows/managed-agent-gate.yml', 'utf8'),
    ),
  };
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const ciSteps = Object.values(ci.jobs).flatMap((job) => job.steps ?? []);
  const ciSweep = ciSteps.find(
    (s) => s.name === 'Clean stale .qwen before checkout',
  )?.run;
  const ciRestore = ciSteps.find(
    (s) => s.name === 'Restore workspace ownership',
  )?.run;
  const poolJobs = [
    ['sdk-java.yml', 'test'],
    ['sdk-java.yml', 'flyway-migrations'],
    ['sdk-java.yml', 'mysql-integration'],
    ['sdk-java.yml', 'hosted-harness-mysql'],
    ['sdk-java.yml', 'hosted-failover-e2e'],
    ['sdk-java.yml', 'event-transport-broker'],
    ['sdk-java.yml', 'event-transport-multi-node'],
    ['sdk-java-flyway-open-prs.yml', 'recheck'],
    ['sdk-java-contract-open-prs.yml', 'recheck'],
    ['release-managed-agent-reference.yml', 'build'],
    ['managed-agent-gate.yml', 'scope'],
  ];

  it.each(poolJobs)(
    'restores ownership, sweeps stale .qwen, then checks out in %s %s',
    (file, name) => {
      const steps = docs[file].jobs[name].steps;
      const names = steps.map((s) => s.name);
      const restoreIdx = names.indexOf('Restore workspace ownership');
      const sweepIdx = names.indexOf('Clean stale .qwen before checkout');
      const checkoutIdx = steps.findIndex((s) =>
        String(s.uses ?? '').includes('actions/checkout'),
      );
      expect(restoreIdx, name).toBeGreaterThanOrEqual(0);
      expect(sweepIdx, name).toBeGreaterThan(restoreIdx);
      expect(sweepIdx, name).toBeLessThan(checkoutIdx);
      // The matrix legs on fresh hosted VMs never take this branch, and
      // Windows would run it under pwsh — the recipe is bash.
      expect(steps[sweepIdx].if).toBe(
        "${{ runner.environment == 'self-hosted' }}",
      );
    },
  );

  it.each(poolJobs)(
    'keeps the %s %s restore and sweep bodies byte-identical to ci.yml',
    (file, name) => {
      const steps = docs[file].jobs[name].steps;
      const restore = steps.find(
        (s) => s.name === 'Restore workspace ownership',
      )?.run;
      const sweep = steps.find(
        (s) => s.name === 'Clean stale .qwen before checkout',
      )?.run;
      expect(ciRestore).toBeDefined();
      expect(ciSweep).toBeDefined();
      expect(restore, name).toBe(ciRestore);
      expect(sweep, name).toBe(ciSweep);
    },
  );

  it.each(poolJobs)(
    'trusts the workspace as a git safe.directory in %s %s',
    (file, name) => {
      const restore = docs[file].jobs[name].steps.find(
        (s) => s.name === 'Restore workspace ownership',
      )?.run;
      expect(restore).toContain(
        'git config --global --add safe.directory "$GITHUB_WORKSPACE"',
      );
    },
  );
});

describe('Java SDK release validation gate', () => {
  const checks = parse(workflow);
  const release = parse(
    readFileSync('.github/workflows/release-sdk-java.yml', 'utf8'),
  );

  it('checks the prepared source in every lane before publishing', () => {
    expect(checks.on.workflow_call.inputs.ref).toMatchObject({
      required: true,
      type: 'string',
    });
    // The lane conditions only restrict the fast tier. Release uses the full
    // default, so every lane validates the prepared release source.
    expect(checks.on.workflow_call.inputs.tier).toMatchObject({
      required: false,
      default: 'full',
    });
    for (const lane of Object.values(checks.jobs)) {
      const checkout = lane.steps.find((entry) =>
        entry.uses?.startsWith('actions/checkout@'),
      );
      expect(checkout.with.ref).toBe('${{ inputs.ref || github.sha }}');
      expect([undefined, "${{ inputs.tier != 'fast' }}"]).toContain(lane.if);
      expect(lane['continue-on-error']).toBeUndefined();
    }
    expect(release.jobs.java_checks).toMatchObject({
      needs: 'prepare',
      uses: './.github/workflows/sdk-java.yml',
      with: { ref: '${{ needs.prepare.outputs.release_sha }}' },
    });
    expect(release.jobs.java_checks.with.tier).toBeUndefined();
    expect(release.jobs.java_checks['continue-on-error']).toBeUndefined();
    expect(release.jobs.release.needs).toEqual(['prepare', 'java_checks']);
    expect(release.jobs.release.if).toBeUndefined();
    const checkout = release.jobs.release.steps.find((entry) =>
      entry.uses?.startsWith('actions/checkout@'),
    );
    expect(checkout.with.ref).toBe('${{ needs.prepare.outputs.release_sha }}');
  });

  it('resolves an existing tag before checks and refuses a changed tag', () => {
    const prepare = release.jobs.prepare;
    expect(prepare.permissions).toEqual({ contents: 'read' });
    expect(prepare.environment).toBeUndefined();
    const preflight = prepare.steps.find((entry) => entry.id === 'preflight');
    expect(prepare.outputs.release_sha).toBe(
      '${{ steps.preflight.outputs.release_sha }}',
    );
    expect(preflight.run.indexOf('echo "release_sha=')).toBeGreaterThan(
      preflight.run.indexOf('git checkout --detach "${tag_commit}"'),
    );
    const steps = release.jobs.release.steps;
    const guard = steps.findIndex(
      (entry) => entry.name === 'Verify release tag has not changed',
    );
    expect(guard).toBeGreaterThan(-1);
    expect(steps[guard].run).toContain('"${peeled_tag}" != "${RELEASE_SHA}"');
    expect(steps[guard].run).toContain('exit 1');
    expect(steps[guard].env.RELEASE_SHA).toBe(
      '${{ needs.prepare.outputs.release_sha }}',
    );
    expect(guard).toBeLessThan(
      steps.findIndex((entry) => entry.name === 'Create and push release tag'),
    );
  });
});

// An ECS host keeps ~/.m2 between jobs, and setup-java's post-job save tars
// that whole shared repository before reserving the key: 14 to 37 minutes per
// job on 2026-10-16, discarded when a parallel job wins the reservation.
//
// The corpus is derived, not listed: a lane joins the pool with a one-line
// runs-on ternary (3bddf6e0bb moved three), and a closed file list stays
// green through exactly that move. Only pool-capable lanes are pinned — a
// hosted-literal runs-on never lands there, so release-sdk-java.yml keeps
// cache: 'maven' and mobile-shell.yml declares no cache at all.
describe('setup-java Maven cache stays on hosted runners', () => {
  const hostedOnly =
    "${{ runner.environment == 'github-hosted' && 'maven' || '' }}";
  const sites = globSync('.github/workflows/*.{yml,yaml}').flatMap((file) =>
    Object.entries(parse(readFileSync(file, 'utf8')).jobs).flatMap(
      ([name, job]) =>
        (job.steps ?? [])
          .filter((s) => String(s.uses ?? '').startsWith('actions/setup-java'))
          .map((s) => [`${file} ${name}`, s, job['runs-on']]),
    ),
  );
  const poolCapable = sites.filter(([, , runsOn]) =>
    String(runsOn ?? '').includes('self-hosted'),
  );
  it('finds every pool-capable setup-java step', () => {
    expect(poolCapable.length).toBe(7);
  });
  it.each(poolCapable)('%s caches Maven only on hosted runners', (_, step) => {
    expect(step.with?.cache).toBe(hostedOnly);
  });
});

describe('SDK Java runner-local tool-cache repair', () => {
  it('repairs only default local caches without gating Java installation', () => {
    for (const [name, job] of Object.entries(parse(workflow).jobs)) {
      const steps = job.steps ?? [];
      const java = steps.findIndex((s) =>
        String(s.uses ?? '').startsWith('actions/setup-java'),
      );
      const helper = '.github/scripts/restore-java-tool-cache.sh';
      const repair = steps.findIndex((s) =>
        String(s.run ?? '').includes(helper),
      );
      if (java < 0 || !String(job['runs-on']).includes('self-hosted')) {
        expect(repair, name).toBe(-1);
        continue;
      }
      // A resumed release checks out an older tag that predates this helper,
      // so the step must probe for it before invoking bash.
      expect(steps[repair].run, name).toContain(`[ -f ${helper} ]`);
      const checkout = steps.findIndex((s) =>
        String(s.uses ?? '').startsWith('actions/checkout'),
      );
      expect(repair, name).toBeGreaterThan(checkout);
      expect(repair, name).toBe(java - 1);
      expect(steps[repair].if, name).toBe(
        poolStepCondition(
          name,
          "runner.environment == 'self-hosted' && endsWith(runner.tool_cache, '/_tool')",
        ),
      );
      expect(steps[repair]['continue-on-error'], name).toBeUndefined();
      expect(steps[java].if, name).toBe(
        phaseActive[name] ? '${{ ' + phaseActive[name] + ' }}' : undefined,
      );
      expect(steps[java].env?.RUNNER_TOOL_CACHE, name).toBeUndefined();
    }
  });
});

// A bare `corepack pnpm install` has no retry. Run 39348512071's daemon E2E
// lane died in that step before any test ran, inside the workspace build the
// install's `prepare` re-enters: packages/cli's `tsc --build` exhausted V8's
// heap. The network class of that failure is what e2e.yml, repo-hygiene.yml
// and qwen-autofix.yml already absorb (#11726); the heap class is capped in
// pnpm-workspace.yaml, and a retry only offers it a quieter host. Pin the
// recipe on every install so a new bare step fails here instead of on main.
// Each install that runs prepare repeats its build (~4m32s observed) on retry.
// Scope is sdk-java.yml: release-sdk-java.yml's install is a bare one-liner
// with no retry loop or prepare skip, so these assertions do not describe it;
// its explicit Build/Bundle/Run steps are pinned separately above.
describe('SDK Java install-transient retry', () => {
  // Mirrors scripts/prepare.js, which skips on '1' or 'true' case-insensitively;
  // Actions merges workflow/job env into the step environment.
  const installSkipsPrepare = (step, inheritedEnv = {}) =>
    ['1', 'true'].includes(
      String(
        { ...inheritedEnv, ...step.env }.QWEN_SKIP_PREPARE ?? '',
      ).toLowerCase(),
    );

  const parsedWorkflow = parse(workflow);
  const installs = Object.entries(parsedWorkflow.jobs).flatMap(
    ([jobName, job]) =>
      (job.steps ?? [])
        .filter(
          (s) => typeof s.run === 'string' && s.run.includes('pnpm install'),
        )
        .map((s) => [jobName, s, { ...parsedWorkflow.env, ...job.env }]),
  );

  it('finds every install step', () => {
    expect(installs.map(([jobName]) => jobName).sort()).toEqual([
      'event-transport-multi-node',
      'hosted-failover-e2e',
      'hosted-harness-mysql',
      'mysql-integration',
    ]);
  });

  it.each(installs)(
    "%s install warning matches the step's prepare behaviour",
    (jobName, step, inheritedEnv) => {
      const skips = installSkipsPrepare(step, inheritedEnv);
      expect(step.run, jobName).toMatch(
        new RegExp(
          '::warning::[^\\n]*' +
            (skips
              ? "this step skips prepare's build"
              : "this step also runs prepare's build"),
        ),
      );
    },
  );

  it('classifies prepare-skip spellings the way scripts/prepare.js does', () => {
    for (const value of ['1', 'true', 'TRUE', 1]) {
      expect(installSkipsPrepare({ env: { QWEN_SKIP_PREPARE: value } })).toBe(
        true,
      );
      expect(installSkipsPrepare({}, { QWEN_SKIP_PREPARE: value })).toBe(true);
    }
    for (const value of [undefined, '', '0', 'false']) {
      expect(installSkipsPrepare({ env: { QWEN_SKIP_PREPARE: value } })).toBe(
        false,
      );
    }
  });

  it.each(installs)('%s retries a transient install', (jobName, step) => {
    for (const fragment of [
      'for attempt in 1 2 3; do',
      'if corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only; then',
      'if [[ "${attempt}" != "1" ]]; then',
      'echo "::warning::corepack pnpm install',
      'break',
      'if [[ "${attempt}" == "3" ]]; then',
      'exit 1',
      'sleep $((attempt * 15))',
    ]) {
      expect(step.run, jobName).toContain(fragment);
    }
    expect(step.run, jobName).not.toMatch(/^\s*corepack pnpm install/m);
  });

  it.skipIf(process.platform === 'win32')(
    'retries a failed install and exits 1 only after the third attempt',
    () => {
      const [, installStep] = installs.find(
        ([jobName]) => jobName === 'hosted-failover-e2e',
      );
      const runInstall = (failures) =>
        spawnSync(
          'bash',
          [
            '--noprofile',
            '--norc',
            '-e',
            '-o',
            'pipefail',
            '-c',
            [
              'attempts=0',
              `corepack() {
                attempts=$((attempts + 1))
                echo "ATTEMPT $attempts"
                if (( attempts < ${failures} )); then return 1; fi
                return 0
              }`,
              'sleep() { echo "SLEEP $1"; }',
              installStep.run,
            ].join('\n'),
          ],
          { encoding: 'utf8' },
        );

      const absorbed = runInstall(2);
      expect(absorbed.error).toBeUndefined();
      expect(absorbed.status, absorbed.stderr).toBe(0);
      expect(absorbed.stdout.match(/ATTEMPT/g)).toHaveLength(2);
      expect(absorbed.stdout).toContain('SLEEP 15');
      expect(absorbed.stdout).toContain('failed 1 time(s)');

      const firstTry = runInstall(1);
      expect(firstTry.status, firstTry.stderr).toBe(0);
      expect(firstTry.stdout.match(/ATTEMPT/g)).toHaveLength(1);
      expect(firstTry.stdout).not.toContain('::warning::');
      expect(firstTry.stdout).not.toContain('SLEEP');

      const exhausted = runInstall(4);
      expect(exhausted.error).toBeUndefined();
      expect(exhausted.status, exhausted.stderr).toBe(1);
      expect(exhausted.stdout.match(/ATTEMPT/g)).toHaveLength(3);
      expect(exhausted.stdout).toContain('SLEEP 30');
      expect(exhausted.stdout).not.toContain('::warning::');
    },
  );
});

describe('sdk-java test job runner.environment fail-closed guard', () => {
  const testSteps = parse(workflow).jobs.test.steps;
  const selfHostedIdx = testSteps.findIndex(
    (s) => s.name === 'Run Java SDK tests (self-hosted)',
  );
  const hostedIdx = testSteps.findIndex(
    (s) => s.name === 'Run Java SDK tests (hosted)',
  );
  const guardIdx = testSteps.findIndex(
    (s) => s.name === 'Require Java SDK tests to have run',
  );
  const uploadIdx = testSteps.findIndex(
    (s) => s.name === 'Upload Maven test reports on failure',
  );

  it('fails closed when neither self-hosted nor hosted Java SDK tests run', () => {
    expect(selfHostedIdx).toBeGreaterThan(-1);
    expect(hostedIdx).toBeGreaterThan(selfHostedIdx);
    expect(guardIdx).toBeGreaterThan(hostedIdx);
    expect(uploadIdx).toBeGreaterThan(guardIdx);

    const selfHosted = testSteps[selfHostedIdx];
    const hosted = testSteps[hostedIdx];
    const guard = testSteps[guardIdx];

    expect(selfHosted.id).toBe('sdk_java_tests_self_hosted');
    expect(hosted.id).toBe('sdk_java_tests_hosted');
    expect(guard.if).toBe(
      "${{ steps.sdk_java_tests_self_hosted.outcome == 'skipped' && steps.sdk_java_tests_hosted.outcome == 'skipped' }}",
    );
    expect(guard.if).not.toMatch(/\b(always|failure|cancelled)\s*\(/);
    expect(guard.shell).toBe('bash');
    expect(guard.env).toEqual({
      RUNNER_ENVIRONMENT: '${{ runner.environment }}',
    });
    expect(guard.run).not.toContain('${{');

    const evalEnvCond = (expr, runnerEnvironment) => {
      const m = /^\$\{\{\s*runner\.environment\s*==\s*'([^']+)'\s*\}\}$/.exec(
        expr,
      );
      expect(m, `unexpected condition shape: ${expr}`).not.toBeNull();
      return runnerEnvironment === m[1];
    };

    const evalGuard = (expr, outcomes) => {
      const inner = expr.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
      return inner.split(/\s*&&\s*/).every((term) => {
        const m = /^steps\.([a-z0-9_]+)\.outcome\s*==\s*'([^']+)'$/.exec(term);
        expect(m, `unexpected guard term: ${term}`).not.toBeNull();
        return outcomes[m[1]] === m[2];
      });
    };

    for (const [envValue, expectSelf, expectHosted, expectGuard] of [
      ['self-hosted', true, false, false],
      ['github-hosted', false, true, false],
      ['', false, false, true],
      ['enterprise-hosted', false, false, true],
    ]) {
      const ranSelf = evalEnvCond(selfHosted.if, envValue);
      const ranHosted = evalEnvCond(hosted.if, envValue);
      expect(ranSelf, `self-hosted for ${JSON.stringify(envValue)}`).toBe(
        expectSelf,
      );
      expect(ranHosted, `hosted for ${JSON.stringify(envValue)}`).toBe(
        expectHosted,
      );
      const outcomes = {
        [selfHosted.id]: ranSelf ? 'success' : 'skipped',
        [hosted.id]: ranHosted ? 'success' : 'skipped',
      };
      expect(
        evalGuard(guard.if, outcomes),
        `guard for ${JSON.stringify(envValue)}`,
      ).toBe(expectGuard);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'exits 1 with an Actions error naming the unrecognized runner.environment',
    () => {
      const guard = testSteps[guardIdx];
      expect(guard).toBeDefined();
      for (const value of ['', 'enterprise-hosted']) {
        const result = spawnSync(
          'bash',
          ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', guard.run],
          {
            encoding: 'utf8',
            env: { ...process.env, RUNNER_ENVIRONMENT: value },
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(1);
        expect(result.stdout).toContain(
          `::error::Neither self-hosted nor hosted Java SDK tests ran (runner.environment='${value}')`,
        );
      }
    },
  );
});
