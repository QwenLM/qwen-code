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

export async function inspect() {
  const current = await manifestVersion(installed);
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

function run(file, args) {
  return new Promise((resolve, reject) => {
    childProcess.execFile(file, args, { shell: false }, (error, stdout) => {
      // Do not pass command output or credentials back to the HTTP layer.
      if (error) reject(new Error('Upgrade command failed'));
      else resolve(stdout);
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
    !/^PASS +harness-env +/m.test(report)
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
