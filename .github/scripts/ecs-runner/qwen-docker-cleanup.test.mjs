import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const source = readFileSync(
  new URL('./qwen-docker-cleanup.sh', import.meta.url),
  'utf8',
);

const EMPTY_LABELS_FORMAT =
  '{{range $k, $v := .Config.Labels}}{{if eq $v ""}}{{println $k}}{{end}}{{end}}';

const mockDockerScript = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');

const caseDir = process.env.CASE_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(caseDir, 'calls'), args.join(' ') + '\\n');

if (args[0] === 'builder' && args[1] === 'prune' && process.env.FAIL === '1') {
  process.exit(1);
}

const statePath = path.join(caseDir, 'containers.json');
const readContainers = () =>
  fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : [];
const writeContainers = (list) =>
  fs.writeFileSync(statePath, JSON.stringify(list));

if (args[0] === 'ps') {
  let filter = '';
  let format = '';
  let quiet = false;
  let all = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--quiet') quiet = true;
    else if (args[i] === '--all') all = true;
    else if (args[i] === '--filter') filter = args[++i] ?? '';
    else if (args[i] === '--format') format = args[++i] ?? '';
  }
  let list = readContainers();
  if (!all) list = list.filter((c) => c.running !== false);
  if (filter.startsWith('label=')) {
    const expr = filter.slice('label='.length);
    const eq = expr.indexOf('=');
    if (eq === -1) {
      list = list.filter((c) => Object.prototype.hasOwnProperty.call(c.labels ?? {}, expr));
    } else {
      const key = expr.slice(0, eq);
      const val = expr.slice(eq + 1);
      list = list.filter((c) => (c.labels ?? {})[key] === val);
    }
  } else if (filter.startsWith('name=')) {
    const needle = filter.slice('name='.length);
    list = list.filter((c) => c.name.includes(needle));
  }
  for (const c of list) {
    if (quiet) console.log(c.id);
    else if (format === '{{.ID}} {{.Names}}') console.log(c.id + ' ' + c.name);
    else {
      console.error('unexpected ps format: ' + format);
      process.exit(1);
    }
  }
} else if (args[0] === 'inspect') {
  const formatIdx = args.indexOf('--format');
  const format = formatIdx === -1 ? '' : args[formatIdx + 1];
  const id = args[args.length - 1];
  const container = readContainers().find((c) => c.id === id);
  if (!container) process.exit(1);
  if (format === '{{.Created}}') {
    console.log(container.created);
  } else if (format === ${JSON.stringify(EMPTY_LABELS_FORMAT)}) {
    for (const [k, v] of Object.entries(container.labels ?? {})) {
      if (v === '') console.log(k);
    }
  } else {
    console.error('unexpected inspect format: ' + format);
    process.exit(1);
  }
} else if (args[0] === 'rm') {
  const id = args[args.length - 1];
  const remaining = readContainers().filter((c) => c.id !== id);
  writeContainers(remaining);
}
`;

function run({
  daemonLock = true,
  busy = false,
  fail = false,
  containers = [],
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qwen-cleanup-test-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const lockDir = join(dir, '.cache/qwen-code-ci');
    mkdirSync(lockDir, { recursive: true });
    if (daemonLock)
      writeFileSync(join(lockDir, 'docker-sandbox-daemon.lock'), '');
    writeFileSync(join(dir, 'containers.json'), JSON.stringify(containers));
    const commands = {
      getent:
        '#!/bin/bash\nprintf "github-runner:x:1000:1000::%s:/bin/bash\\n" "$CASE_DIR"\n',
      flock: '#!/bin/bash\n[[ "$*" != "--nonblock 8" || "$BUSY" != 1 ]]\n',
      timeout:
        '#!/bin/bash\nprintf "timeout %s\\n" "$*" >> "$CASE_DIR/calls"\nshift\nexec "$@"\n',
      docker: mockDockerScript,
    };
    for (const [name, script] of Object.entries(commands)) {
      writeFileSync(join(bin, name), script, { mode: 0o755 });
    }
    // Only relocate the root-owned mutex; exercise the actual cleanup logic.
    const script = join(dir, 'cleanup.sh');
    writeFileSync(
      script,
      source.replace(
        '/run/qwen-docker-cleanup.lock',
        join(dir, 'cleanup.lock'),
      ),
    );
    const result = spawnSync('bash', [script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        CASE_DIR: dir,
        BUSY: busy ? '1' : '0',
        FAIL: fail ? '1' : '0',
      },
      // Each docker mock call is a cold Node start (~25 in the container-heavy
      // fixture), so this cap is priced for the self-hosted pool's documented
      // 2-4x step slowdown; 5000 ETIMEDOUTs under contention.
      timeout: 30000,
    });
    assert.ifError(result.error);
    const remainingIds = JSON.parse(
      readFileSync(join(dir, 'containers.json'), 'utf8'),
    ).map((c) => c.id);
    return {
      ...result,
      calls: readFileSync(join(dir, 'calls'), 'utf8'),
      remainingIds,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const options of [{}, { busy: true }, { daemonLock: false }]) {
  test(`reclaims old unused cache even with ${JSON.stringify(options)}`, () => {
    const result = run(options);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.calls,
      /^builder prune --all --force --filter until=24h --keep-storage 30GB$/m,
    );
    assert.match(
      result.calls,
      /^timeout 20m docker builder prune --all --force --filter until=24h --keep-storage 30GB$/m,
    );
    assert.equal(
      result.calls.includes('image prune --all'),
      !options.busy && options.daemonLock !== false,
    );
  });
}

test('reports cache-prune failure instead of a successful service exit', () => {
  const result = run({ fail: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Docker build cache cleanup failed/);
  assert.match(result.calls, /^image prune --all --force/m);
});

test('reaps the qwen-review- containers the review sandbox creates', () => {
  // The CLI names its reviewed-command containers `qwen-review-*`
  // (packages/cli/src/commands/review/lib/sandboxed-exec.ts, containerName),
  // and they carry no sandbox label because the published image has none. The
  // `qwen-code-` filter alone therefore misses every one of them, and a
  // container leaked by a killed job outlives the 24h gate for good.
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /^ps --all --quiet --filter name=qwen-review-$/m);
});

test('reaps stale Actions job containers and owner-labelled containers while sparing recent or unrelated ones', () => {
  const staleCreated = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  const freshCreated = new Date(Date.now() - 2 * 3600 * 1000).toISOString();

  const result = run({
    containers: [
      {
        id: 'actions-stale-hz8',
        name: '90ecdb82798b4269b6326b60ae46fcc7_node22bookworm_21c2db',
        created: staleCreated,
        labels: { '2fc8a5': '' },
      },
      {
        id: 'actions-stale-extra-labels',
        name: '/0123456789abcdef0123456789abcdef_node22_bookworm_fedcba',
        created: staleCreated,
        labels: {
          'org.opencontainers.image.source': 'https://example.com',
          'other-empty': '',
          a1b2c3: '',
        },
      },
      {
        // The digest-pinned image qwen-code-pr-review.yml runs, after the
        // runner's NameValidation.Sanitize strips it to [A-Za-z0-9_].
        id: 'actions-stale-digest-image',
        name:
          'e1f2a3b4c5d6e7f8091a2b3c4d5e6f7a_node22bookwormsha256' +
          '7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e_9ab12c',
        created: staleCreated,
        labels: { '2fc8a5': '' },
      },
      {
        // A killed job leaves an exited container — the leak shape #18603
        // describes — so this is the fixture `--all` exists for.
        id: 'actions-stale-exited',
        name: 'ffffffffffffffffffffffffffffffff_node22bookworm_555555',
        created: staleCreated,
        running: false,
        labels: { '2fc8a5': '' },
      },
      {
        id: 'owner-stale',
        name: 'custom-owner-container',
        created: staleCreated,
        labels: { 'org.qwen-code.ci.owner': 'run-123' },
      },
      {
        id: 'actions-fresh',
        name: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_node22bookworm_111111',
        created: freshCreated,
        labels: { '2fc8a5': '' },
      },
      {
        id: 'owner-fresh',
        name: 'recent-owner-container',
        created: freshCreated,
        labels: { 'org.qwen-code.ci.owner': 'run-456' },
      },
      {
        id: 'actions-name-no-label',
        name: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb_node22bookworm_222222',
        created: staleCreated,
        labels: { app: 'web' },
      },
      {
        id: 'actions-name-nonempty-hex-label',
        name: 'cccccccccccccccccccccccccccccccc_node22bookworm_333333',
        created: staleCreated,
        labels: { '2fc8a5': 'non-empty' },
      },
      {
        id: 'actions-name-nonhex-empty-labels',
        name: 'dddddddddddddddddddddddddddddddd_node22bookworm_444444',
        created: staleCreated,
        labels: { 'other-empty': '', '2fc8a50': '' },
      },
      {
        id: 'near-miss-name-with-hex-label',
        name: 'short_node22bookworm_21c2db',
        created: staleCreated,
        labels: { '2fc8a5': '' },
      },
      {
        id: 'unrelated-with-hex-label',
        name: 'my-host-service',
        created: staleCreated,
        labels: { '2fc8a5': '' },
      },
    ],
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.remainingIds, [
    'actions-fresh',
    'owner-fresh',
    'actions-name-no-label',
    'actions-name-nonempty-hex-label',
    'actions-name-nonhex-empty-labels',
    'near-miss-name-with-hex-label',
    'unrelated-with-hex-label',
  ]);
  assert.match(result.calls, /^rm --force actions-stale-hz8$/m);
  assert.match(result.calls, /^rm --force actions-stale-extra-labels$/m);
  assert.match(result.calls, /^rm --force actions-stale-digest-image$/m);
  assert.match(result.calls, /^rm --force actions-stale-exited$/m);
  assert.match(result.calls, /^rm --force owner-stale$/m);
});

test('installs a one-day /tmp retention policy', () => {
  // Measured 2026-10-31: CI hosts generate ~120-260k temp files/day, and a
  // 7d steady state exceeds the ~1M-inode tmpfs ceiling — that is the hz
  // fleet incident. The installer's conf must pin 1d; a revert ships the
  // incident again with every test green.
  const conf = readFileSync(
    new URL('./qwen-ci-tmp.conf', import.meta.url),
    'utf8',
  );
  assert.match(conf, /^D \/tmp 1777 root root 1d$/m);
  assert.doesNotMatch(conf, /^D \/tmp 1777 root root 7d$/m);
});

test('the daily service enforces the /tmp retention itself', () => {
  // The distro's systemd-tmpfiles-clean.timer can be masked (hardened
  // images) and reports "static" on stock Ubuntu — unverifiable via
  // is-enabled — so the retention policy needs an enforcement agent the
  // qwen stack owns. Dropping the ExecStartPost regrows the 2026-10-31
  // incident class with every doc and test green.
  const service = readFileSync(
    new URL('./qwen-docker-cleanup.service', import.meta.url),
    'utf8',
  );
  assert.match(
    service,
    /^ExecStartPost=\/usr\/bin\/systemd-tmpfiles --clean --prefix=\/tmp$/m,
  );
});
