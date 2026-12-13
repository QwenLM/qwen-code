/* global console, process, queueMicrotask */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { inspect, upgrade } from './managed-upgrade-runner.mjs';

const installed = '/opt/qwen-managed-agent';
const candidates = '/opt/qwen-managed-agent-candidates';
const hooks = '/etc/qwen-managed-agent/upgrade-hooks';
const version = '1.10.0';
const root = `${candidates}/${version}`;
const command = `${root}/bin/qwen-managed-agent-upgrade`;
const report = `Managed Agent upgrade check: 1.9.0 -> 1.10.0
STATUS CHECK          DETAIL
PASS   deployment     qwen-managed-agent-server runs ${installed} -> /opt/releases/1.9.0
PASS   harness-env    current
PASS   unit-files     unchanged
`;

const migration = report.replace('PASS   harness-env', 'WARN   harness-env');

for (const row of ['FAIL   harness-env', 'WARN   unit-files']) {
  test(`${row} blocks drain`, async (t) => {
    const { events, onPhase } = fixture(t, {
      report: report.replace(`PASS${row.slice(4)}`, row),
    });
    await assert.rejects(upgrade(version, onPhase), /Manual upgrade/);
    assert.deepEqual(events, [
      [`${hooks}/preflight`, version],
      [command, 'check'],
    ]);
  });
}

function fixture(t, options = {}) {
  const events = [];
  const directories = [
    candidates,
    root,
    `${candidates}/${options.manifest ?? version}`,
    `${root}/bin`,
    '/etc/qwen-managed-agent',
    hooks,
  ];
  t.mock.method(fs, 'lstat', async (file) => ({
    uid: file === command ? (options.owner ?? 0) : 0,
    mode: file === options.writable ? 0o777 : 0o755,
    isFile: () => !directories.includes(file),
    isDirectory: () => directories.includes(file) && options.link !== file,
  }));
  t.mock.method(fs, 'access', async (file, mode) => {
    assert.equal(mode, fs.constants.X_OK);
    if (file === options.disabled) throw new Error('Not executable');
  });
  t.mock.method(fs, 'readdir', async (dir) => {
    assert.equal(dir, candidates);
    return options.entries ?? [version, '1.9.1', '1.10.0-beta', '2.0.0.old'];
  });
  let active = options.current ?? '1.9.0';
  t.mock.method(fs, 'readFile', async (file) => {
    const current = file === `${installed}/manifest.json`;
    if (!current)
      assert.equal(
        file,
        `${candidates}/${options.entries?.[0] ?? version}/manifest.json`,
      );
    return JSON.stringify({
      name:
        (!current && options.manifestName) || 'qwen-managed-agent-reference',
      version: current ? active : (options.manifest ?? version),
    });
  });
  const journal = t.mock.method(console, 'error', () => {});
  t.mock.method(childProcess, 'spawn', (file, args, config) => {
    assert.equal(config.shell, false);
    assert.equal(config.detached, true);
    events.push([file, ...args]);
    const index = events.filter(Array.isArray).length;
    const child = Object.assign(new EventEmitter(), {
      pid: 12345,
      stdout: config.stdio[1] === 'pipe' ? new PassThrough() : null,
      stderr: new PassThrough(),
    });
    queueMicrotask(() => {
      if (index === options.hang) return options.started(child);
      if (index === options.fail) {
        child.stderr.end(options.stderr ?? 'private output');
        child.emit('close', 1, null);
        return;
      }
      if (args[0] === 'install' && !options.stale) active = version;
      child.stdout?.end(options.report ?? report);
      child.emit('close', 0, null);
    });
    return child;
  });
  const onPhase = async (name) => {
    await Promise.resolve();
    events.push(name);
  };
  return { events, onPhase, journal };
}

test('only advertises a higher numeric release with a matching manifest', async (t) => {
  fixture(t);
  assert.deepEqual(await inspect(), { current: '1.9.0', available: version });
});

test('a broken next candidate cannot invalidate the installed version check', async (t) => {
  fixture(t, { manifestName: 'other-package' });
  await assert.rejects(inspect(), /Invalid Managed Agent release/);
  assert.deepEqual(await inspect({ installedOnly: true }), {
    current: '1.9.0',
    available: null,
  });
});

test('orders staged experimental releases by SemVer', async (t) => {
  const next = '1.10.0-alpha.10';
  fixture(t, {
    entries: [next, '1.10.0-alpha.9'],
    manifest: next,
    current: '1.10.0-alpha.8',
  });
  assert.deepEqual(await inspect(), {
    current: '1.10.0-alpha.8',
    available: next,
  });
});

test('no upgrade for old, equal or malformed entries', async (t) => {
  fixture(t, {
    entries: ['1.8.9', '1.9.0', '01.10.0', '2.0.0-rc.01', '../2.0.0'],
  });
  assert.deepEqual(await inspect(), { current: '1.9.0', available: null });
  await assert.rejects(
    upgrade(null, async () => {}),
    /unavailable/,
  );
});

test('rejects traversal, stale targets, downgrades and non-string input', async (t) => {
  const { events, onPhase } = fixture(t);
  for (const target of ['../1.10.0', '1.9.1', '1.8.0', [version]]) {
    await assert.rejects(upgrade(target, onPhase), /unavailable/);
  }
  assert.deepEqual(events, []);
});

for (const options of [
  { owner: 1000 },
  { manifestName: 'other-package' },
  { manifest: '2.0.0' },
  { link: root },
  { writable: command },
  { disabled: `${hooks}/resume` },
]) {
  test(`blocks before any command: ${JSON.stringify(options)}`, async (t) => {
    const { events, onPhase } = fixture(t, options);
    await assert.rejects(
      upgrade(version, onPhase),
      /mismatch|Untrusted|Not executable|Invalid Managed Agent release/,
    );
    assert.deepEqual(events, []);
  });
}

for (const mismatch of [
  report.replace(version, '2.0.0'),
  report.replace(installed, `${installed}-other`),
]) {
  test(`blocks mismatched check: ${mismatch.split('\n')[2]} ${mismatch.split('\n')[0]}`, async (t) => {
    const { events, onPhase } = fixture(t, { report: mismatch });
    await assert.rejects(upgrade(version, onPhase), /does not match/);
    assert.deepEqual(events, [
      [`${hooks}/preflight`, version],
      [command, 'check'],
    ]);
  });
}

test('unmigrated harness settings stop at start; only safe diagnostics reach the journal', async (t) => {
  const { events, onPhase, journal } = fixture(t, {
    report: migration,
    fail: 8,
    stderr:
      'start refused: secret sets QWEN_HOSTED_HARNESS_BROKER_ARGS, which this release no longer reads\nTOKEN=sensitive',
  });
  await assert.rejects(upgrade(version, onPhase), {
    message: 'Upgrade command failed',
  });
  assert.deepEqual(events.slice(-3), [
    [`${hooks}/harness`, version],
    'start',
    [command, 'start'],
  ]);
  assert.deepEqual(
    journal.mock.calls.map((call) => call.arguments),
    [
      [
        'Managed upgrade CLI start: obsolete QWEN_HOSTED_HARNESS_BROKER_ARGS (exit 1)',
      ],
    ],
  );
});

for (const hang of [2, 3]) {
  test(`command ${hang} timeout kills the group even without close`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const kill = t.mock.method(process, 'kill', () => true);
    const started = Promise.withResolvers();
    const { events, onPhase, journal } = fixture(t, {
      hang,
      started: started.resolve,
    });
    const pending = upgrade(version, onPhase);
    const child = await started.promise;
    t.mock.timers.tick(30 * 60 * 1000 - 1);
    assert.equal(kill.mock.callCount(), 0);
    t.mock.timers.tick(1);
    await assert.rejects(pending, /Upgrade command failed/);
    assert.deepEqual(
      kill.mock.calls.map((call) => call.arguments),
      [[-child.pid, 'SIGKILL']],
    );
    assert.ok(child.stderr.destroyed);
    if (hang === 2) assert.ok(child.stdout.destroyed);
    child.emit('close', 0, null);
    assert.equal(events.filter(Array.isArray).length, hang);
    assert.equal(journal.mock.callCount(), 1);
    assert.match(journal.mock.calls[0].arguments[0], /timed out/);
  });
}

test('migrates WARN harness-env after a paired backup and verifies twice before resume', async (t) => {
  const { events, onPhase } = fixture(t, { report: migration });
  await upgrade(version, onPhase);
  const backup = events[7][3];
  assert.match(backup, /^\/var\/backups\/qwen-managed-agent\/[a-f0-9-]+$/);
  assert.deepEqual(events, [
    [`${hooks}/preflight`, version],
    [command, 'check'],
    'drain',
    [`${hooks}/drain`, version],
    'stop',
    [command, 'stop'],
    'backup',
    [command, 'backup', '--to', backup],
    'install',
    [command, 'install', '--backup', backup],
    'harness',
    [`${hooks}/harness`, version],
    'start',
    [command, 'start'],
    'verify',
    [command, 'verify'],
    [`${hooks}/verify`, version],
    'resume',
    [`${hooks}/resume`, version],
  ]);
});

test('refuses to reopen traffic if the installation has not switched', async (t) => {
  const { events, onPhase } = fixture(t, { stale: true });
  await assert.rejects(upgrade(version, onPhase), /Installed version mismatch/);
  assert.deepEqual(events.at(-1), [`${hooks}/verify`, version]);
});

for (let fail = 1; fail <= 11; fail++) {
  test(`command ${fail} failure stops without rollback or further hooks`, async (t) => {
    const { events, onPhase } = fixture(t, { fail });
    await assert.rejects(upgrade(version, onPhase), {
      message: 'Upgrade command failed',
    });
    assert.equal(events.filter(Array.isArray).length, fail);
    assert.ok(Array.isArray(events.at(-1)));
  });
}
