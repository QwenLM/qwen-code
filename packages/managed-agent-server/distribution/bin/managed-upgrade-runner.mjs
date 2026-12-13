/* global console, process, setTimeout, clearTimeout */
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { compareVersions } from './qwen-managed-agent-upgrade.mjs';

const installed = '/opt/qwen-managed-agent';
const candidates = '/opt/qwen-managed-agent-candidates';
const hooks = '/etc/qwen-managed-agent/upgrade-hooks';
function isRelease(version) {
  return (
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
      version,
    ) &&
    !version
      .slice(version.indexOf('-') + 1)
      .split('.')
      .some((part) => /^0\d+$/.test(part))
  );
}

// Operators authorize the whole extracted release before staging it. The
// candidate's own check is a compatibility check, not a signature verifier.
async function trusted(path, directory = false) {
  const stat = await fs.lstat(path);
  if (
    stat.uid !== 0 ||
    (stat.mode & 0o022) !== 0 ||
    !(directory ? stat.isDirectory() : stat.isFile())
  ) {
    throw new Error('Untrusted upgrade path');
  }
}

async function manifestVersion(root) {
  const file = `${root}/manifest.json`;
  await trusted(file);
  const { name, version } = JSON.parse(await fs.readFile(file, 'utf8'));
  if (
    name !== 'qwen-managed-agent-reference' ||
    typeof version !== 'string' ||
    !isRelease(version)
  ) {
    throw new Error('Invalid Managed Agent release');
  }
  return version;
}

export async function inspect({ installedOnly = false } = {}) {
  const current = await manifestVersion(installed);
  if (installedOnly) return { current, available: null };
  let available = null;
  let entries;
  try {
    await trusted(candidates, true);
    entries = await fs.readdir(candidates);
  } catch (error) {
    if (error.code === 'ENOENT') return { current, available };
    throw error;
  }
  for (const version of entries) {
    if (
      isRelease(version) &&
      compareVersions(version, available ?? current) > 0
    ) {
      available = version;
    }
  }
  if (available) {
    const root = `${candidates}/${available}`;
    await trusted(root, true);
    if ((await manifestVersion(root)) !== available) {
      throw new Error('Candidate version mismatch');
    }
  }
  return { current, available };
}

// Never echo arbitrary hook or CLI output, even to the service journal.
function reason(stderr) {
  if (stderr.includes(' sets QWEN_HOSTED_HARNESS_BROKER_ARGS,')) {
    return 'obsolete QWEN_HOSTED_HARNESS_BROKER_ARGS';
  }
  if (stderr.includes(' set the Broker token, which this release refuses')) {
    return 'conflicting Broker token settings';
  }
  return stderr.includes('refused:') ? 'refused' : 'failed';
}

const commandTimeoutMs = 30 * 60 * 1000;

function run(file, args) {
  const hook = file.startsWith(`${hooks}/`);
  const label = hook
    ? `hook ${file.slice(hooks.length + 1)}`
    : `CLI ${args[0]}`;
  return new Promise((resolve, reject) => {
    // A wrapper may leave descendants holding the pipes open. Give each
    // command its own POSIX process group and bound the wait independently.
    const child = childProcess.spawn(file, args, {
      shell: false,
      detached: true,
      stdio: [
        'ignore',
        !hook && args[0] === 'check' ? 'pipe' : 'ignore',
        'pipe',
      ],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH')
            console.error('Upgrade group kill failed');
        }
      }
      child.stdout?.destroy();
      child.stderr.destroy();
      fail('timed out');
    }, commandTimeoutMs);
    function fail(detail) {
      clearTimeout(timer);
      child.removeListener('close', closed);
      console.error(`Managed upgrade ${label}: ${detail}`);
      reject(new Error('Upgrade command failed'));
    }
    function closed(code, signal) {
      clearTimeout(timer);
      if (code !== 0) fail(`${reason(stderr)} (${signal ?? `exit ${code}`})`);
      else if (stdout.length > 1024 * 1024) fail('check report too large');
      else resolve(stdout);
    }
    child.once('error', () => fail('could not execute'));
    child.once('close', closed);
    child.stdout?.setEncoding('utf8').on('data', (chunk) => {
      if (stdout.length > 1024 * 1024) return;
      stdout += chunk;
      // Abort while the command is still streaming, not after it buffered
      // everything: a runaway check must not OOM the upgrade unit. Kill the
      // group too — fail() disarms the timeout, so a child that stops
      // writing but keeps computing would otherwise linger detached.
      if (stdout.length > 1024 * 1024) {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch (error) {
            if (error.code !== 'ESRCH')
              console.error('Upgrade group kill failed');
          }
        }
        child.stdout.destroy();
        fail('check report too large');
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
    });
  });
}

export async function upgrade(version, onPhase) {
  const { current, available } = await inspect();
  if (!available || available !== version) {
    throw new Error('Upgrade target unavailable');
  }
  const bin = `${candidates}/${version}/bin`;
  const command = `${bin}/qwen-managed-agent-upgrade`;
  await trusted(bin, true);
  await trusted(`${command}.mjs`);
  await trusted('/etc/qwen-managed-agent', true);
  await trusted(hooks, true);
  const actions = ['preflight', 'drain', 'harness', 'verify', 'resume'];
  for (const file of [command, ...actions.map((name) => `${hooks}/${name}`)]) {
    await trusted(file);
    await fs.access(file, fs.constants.X_OK);
  }

  const hook = (name) => run(`${hooks}/${name}`, [version]);
  await hook('preflight');
  const report = await run(command, ['check']);
  // The CLI discovers its installation from systemd, not from our manifest.
  const deployment =
    /^PASS +deployment +qwen-managed-agent-server runs (.+)$/m.exec(
      report,
    )?.[1];
  if (
    !report.startsWith(
      `Managed Agent upgrade check: ${current} -> ${version}\n`,
    ) ||
    (deployment !== installed && !deployment?.startsWith(`${installed} -> `))
  ) {
    throw new Error('Upgrade check does not match the selected deployment');
  }

  if (
    !/^PASS +unit-files +/m.test(report) ||
    !/^(?:PASS|WARN) +harness-env +/m.test(report)
  ) {
    throw new Error('Manual upgrade required');
  }

  const backup = `/var/backups/qwen-managed-agent/${randomUUID()}`;
  await onPhase('drain');
  await hook('drain');
  await onPhase('stop');
  await run(command, ['stop']);
  await onPhase('backup');
  await run(command, ['backup', '--to', backup]);
  await onPhase('install');
  await run(command, ['install', '--backup', backup]);
  await onPhase('harness');
  await hook('harness');
  await onPhase('start');
  await run(command, ['start']);
  await onPhase('verify');
  await run(command, ['verify']);
  await hook('verify');
  if ((await manifestVersion(installed)) !== version) {
    throw new Error('Installed version mismatch');
  }
  await onPhase('resume');
  await hook('resume');
}
