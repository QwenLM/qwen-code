/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { withPersonalWorkerLock } from './personal-worker-policy.js';
import {
  buildServicePathEnv,
  escapeSystemdArg,
  escapeSystemdEnvValue,
  getPersonalWorkerServiceTarget,
} from './personal-worker-service.js';

const unit = 'qwen-worker-runner.service';
const exec = promisify(execFile);

async function systemctl(...args: string[]) {
  const { stdout } = await exec('systemctl', ['--user', ...args]);
  return stdout.trim();
}

function marked(body: string) {
  const hash = createHash('sha256').update(body).digest('hex');
  return `# Managed by qwen worker runner: ${hash}\n${body}`;
}

function render(args: string[], drainSeconds: number) {
  const env = buildServicePathEnv(args[0], process.env['PATH'], 'linux');
  return marked(`[Unit]
Description=Qwen Code worker runner

[Service]
Type=simple
ExecStart=${args.map(escapeSystemdArg).join(' ')}
Environment="PATH=${escapeSystemdEnvValue(env)}"
Restart=on-failure
RestartSec=10
KillMode=mixed
TimeoutStopSec=${Math.max(3600, Math.ceil(drainSeconds) + 300)}
SuccessExitStatus=143

[Install]
WantedBy=default.target
`);
}

async function readOwned(file: string, mode: 'manage' | 'inspect' = 'manage') {
  // A linked or edited unit can still depend on the pairing. Only inspect
  // its target for disconnect, never allow management through a symlink.
  const handle = await fs.open(
    mode === 'inspect' ? await fs.realpath(file) : file,
    constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (stat.isFile() && stat.uid === process.getuid?.()) {
      const text = await handle.readFile('utf8');
      if (
        mode === 'inspect' ||
        text === marked(text.slice(text.indexOf('\n') + 1))
      )
        return text;
    }
    if (mode === 'inspect') return '';
    throw new Error(`Refusing to manage a foreign or modified ${file}`);
  } finally {
    await handle.close();
  }
}

async function state(file: string) {
  const output = await systemctl(
    'show',
    '--property=FragmentPath,DropInPaths,ActiveState,UnitFileState,LoadState,Result',
    unit,
  );
  const fields: Record<string, string> = {};
  for (const [, key, value] of output.matchAll(/^(\w+)=(.*)$/gm)) {
    fields[key] = value;
  }
  if (
    fields['LoadState'] !== 'loaded' ||
    fields['FragmentPath'] !== file ||
    fields['DropInPaths']
  ) {
    throw new Error(
      `Expected ${file} without overrides; refusing to manage ${unit}`,
    );
  }
  return fields;
}

async function stopService(file: string, status: Record<string, string>) {
  // Clear a previous failure before stopping so a new cleanup error still blocks removal.
  if (status['ActiveState'] === 'failed') await systemctl('reset-failed', unit);
  await systemctl('disable', '--now', unit);
  const stopped = await state(file);
  if (
    stopped['ActiveState'] !== 'inactive' ||
    stopped['Result'] !== 'success' ||
    stopped['UnitFileState'] !== 'disabled'
  ) {
    throw new Error(
      `Runner cleanup not confirmed. Inspect journalctl --user -u ${unit} before resuming or removing the service.`,
    );
  }
}

function unitPath() {
  const { servicePath } = getPersonalWorkerServiceTarget();
  return path.join(path.dirname(servicePath), unit);
}

export async function assertRunnerDisconnected(
  configPath: string,
): Promise<void> {
  if (process.platform !== 'linux') return;
  const text = await readOwned(unitPath(), 'inspect').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error;
      return '';
    },
  );
  // systemd joins continued lines with a space, skipping intervening comments.
  const definition = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*[#;]/.test(line))
    .join('\n')
    .replace(/\\\n/g, ' ');
  const expected = escapeSystemdArg(configPath);
  for (const line of definition.split('\n')) {
    if (!/^\s*ExecStart\s*=/.test(line)) continue;
    for (const option of line.matchAll(/\s--config(?:\s+|=)/g)) {
      const args = line.slice(option.index + option[0].length);
      if (
        args.startsWith(expected) &&
        !/\S/.test(args.charAt(expected.length))
      ) {
        throw new Error(
          'Run "qwen worker runner disable" before disconnecting this worker. For a modified or linked unit, stop and remove it manually.',
        );
      }
    }
  }
}

export async function manageRunnerService(
  action: 'status' | 'drain' | 'resume' | 'disable' | 'enable',
  startArgs?: string[],
  drainSeconds = 0,
): Promise<string> {
  if (process.platform !== 'linux') {
    throw new Error('Runner services require Linux systemd --user.');
  }
  const file = unitPath();
  if (action === 'enable') {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  } else if (
    !(await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    }))
  ) {
    if (action === 'resume') throw new Error(`Enable ${unit} first.`);
    return `${unit}: not installed`;
  }

  return withPersonalWorkerLock(file, 'service', async (signal) => {
    if (action === 'enable') {
      if (!startArgs?.length)
        throw new Error('Missing runner start arguments.');
      const text = render(startArgs, drainSeconds);
      const tmp = await fs.mkdtemp(`${file}.`);
      try {
        const source = path.join(tmp, unit);
        await fs.writeFile(source, text, { mode: 0o600 });
        signal.throwIfAborted();
        await fs.link(source, file).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'EEXIST') {
            error.message = `${unit} already exists. Run "qwen worker runner disable" before enabling with new settings.`;
          }
          throw error;
        });
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
      let started = false;
      try {
        await systemctl('daemon-reload');
        await state(file);
        signal.throwIfAborted();
        started = true;
        await systemctl('start', unit);
        await systemctl('enable', unit);
        return `${unit}: enabled and started`;
      } catch (error) {
        if ((await readOwned(file)) !== text) throw error;
        if (started) await stopService(file, await state(file));
        if ((await readOwned(file)) === text) {
          await fs.unlink(file);
          await systemctl('daemon-reload');
        }
        throw error;
      }
    }

    const text = await readOwned(file);
    const status = await state(file);
    if (action === 'status')
      return `${unit}: ${status['ActiveState']}, ${status['UnitFileState']}`;
    signal.throwIfAborted();
    if ((await readOwned(file)) !== text) throw new Error(`${file} changed`);
    if (action === 'resume') {
      await systemctl('start', unit);
      try {
        await systemctl('enable', unit);
      } catch (error) {
        if ((await readOwned(file)) === text) {
          await stopService(file, await state(file));
        }
        throw error;
      }
      return `${unit}: resumed and enabled`;
    }
    await stopService(file, status);
    if (action === 'drain') return `${unit}: drained, autostart disabled`;
    signal.throwIfAborted();
    if ((await readOwned(file)) !== text) throw new Error(`${file} changed`);
    await fs.unlink(file);
    await systemctl('daemon-reload');
    return `${unit}: removed`;
  });
}
