/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  defaultPersonalWorkerConfigPath,
  resolvePhysicalConfigPath,
  withPersonalWorkerLock,
} from './personal-worker-policy.js';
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

function isManaged(text: string) {
  return text === marked(text.slice(text.indexOf('\n') + 1));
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
    // A readable unit installed by an administrator can use this pairing too.
    if (
      stat.isFile() &&
      (mode === 'inspect' || stat.uid === process.getuid?.())
    ) {
      const text = await handle.readFile('utf8');
      if (mode === 'inspect' || isManaged(text)) return text;
    }
    if (mode === 'inspect') return '';
    throw new Error(`Refusing to manage a foreign or modified ${file}`);
  } finally {
    await handle.close();
  }
}

async function serviceState() {
  const output = await systemctl(
    'show',
    '--property=FragmentPath,DropInPaths,ActiveState,UnitFileState,LoadState,Result',
    unit,
  );
  const fields: Record<string, string> = {};
  for (const [, key, value] of output.matchAll(/^(\w+)=(.*)$/gm)) {
    fields[key] = value;
  }
  return fields;
}

async function state(file: string) {
  const fields = await serviceState();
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
  if (status['Result'] !== 'success') await systemctl('reset-failed', unit);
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

function unitPath(homedir?: string) {
  const { servicePath } = getPersonalWorkerServiceTarget({ homedir });
  return path.join(path.dirname(servicePath), unit);
}

function loginHome() {
  try {
    return os.userInfo().homedir;
  } catch {
    // A container UID may have no passwd entry.
    return undefined;
  }
}

function refuseAmbiguousConfig(): never {
  throw new Error(
    `Cannot determine the pairing used by ${unit}. Stop and remove the modified service before disconnecting.`,
  );
}

const systemdEscapes: Record<string, string> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  s: ' ',
  t: '\t',
  v: '\v',
  '\\': '\\',
  '"': '"',
  "'": "'",
};

// Read systemd command arguments without invoking a shell. Hex and octal
// escapes encode bytes, so decode UTF-8 only after assembling the whole word.
function systemdArguments(command: string): string[] {
  const args: string[] = [];
  let quote: string | undefined;
  let word: Buffer[] = [];
  const tokens =
    /\\(?:x[\da-fA-F]{2}|[0-7]{3}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)|["']|\s+|[^\s"'\\]+/g;
  for (const [token] of (command + ' ').matchAll(tokens)) {
    if (!quote && /^\s/.test(token)) {
      if (word.length) {
        args.push(Buffer.concat(word).toString());
        word = [];
      }
    } else if (token === quote) {
      quote = undefined;
    } else if (!quote && (token === '"' || token === "'")) {
      quote = token;
      word.push(Buffer.alloc(0));
    } else if (token.startsWith('\\x') && token.length === 4) {
      word.push(Buffer.from(token.slice(2), 'hex'));
    } else if (/^\\[0-7]{3}$/.test(token)) {
      word.push(Buffer.from([Number.parseInt(token.slice(1), 8)]));
    } else if (/^\\[uU]/.test(token) && token.length > 2) {
      const code = Number.parseInt(token.slice(2), 16);
      word.push(
        Buffer.from(code <= 0x10ffff ? String.fromCodePoint(code) : token),
      );
    } else if (token.startsWith('\\')) {
      word.push(Buffer.from(systemdEscapes[token[1]] ?? token));
    } else {
      word.push(Buffer.from(token));
    }
  }
  return args;
}

function runnerConfigPaths(
  command: string,
  definition: string,
  managed: boolean,
): string[] {
  const args = systemdArguments(command);
  if (!managed) {
    // Only a direct invocation has runner arguments we can interpret.
    // Arbitrary wrappers can select a pairing without naming it here.
    if (!args.length || /^\/(?:usr\/)?bin\/true$/.test(args[0])) return [];
    let index = 0;
    if (path.basename(args[0]) === 'env') {
      index++;
      while (/^[A-Za-z_]\w*=/.test(args[index])) index++;
    }
    const program = path.basename(args[index++] ?? '');
    if (program === 'node') {
      if (!['cli.js', 'index.js'].includes(path.basename(args[index++] ?? '')))
        refuseAmbiguousConfig();
    } else if (program !== 'qwen') refuseAmbiguousConfig();
    if (
      args[index] !== 'worker' ||
      args[index + 1] !== 'runner' ||
      args[index + 2] !== 'start' ||
      args.some((arg) => /^\$[A-Za-z_]\w*$/.test(arg))
    )
      refuseAmbiguousConfig();
  }
  // The disconnecting shell can override HOME independently of systemd.
  // CLI-generated absolute paths never need this lookup.
  const serviceHome = () => {
    const home = loginHome();
    if (
      !home ||
      home !== os.homedir() ||
      /^\s*(?:EnvironmentFile\s*=|(?:Pass)?Environment\s*=.*\bHOME\b)/m.test(
        definition,
      )
    )
      refuseAmbiguousConfig();
    return home;
  };
  const paths: string[] = [];
  for (const [index, arg] of args.entries()) {
    const value =
      arg === '--config' ? args[index + 1] : /^--config=(.*)$/.exec(arg)?.[1];
    if (!value?.trim()) continue;
    // Only resolve known literals. The service's environment and working
    // directory can differ from the disconnecting shell's.
    const config = value
      .trim()
      .replace(/%%|\$\$|%h|\$\{HOME\}|%[a-zA-Z]|\$(?=[{a-zA-Z_])/g, (token) => {
        if (token === '%%' || token === '$$') return token[0];
        if (token === '%h' || token === '${HOME}') return serviceHome();
        return refuseAmbiguousConfig();
      });
    if (path.isAbsolute(config)) {
      paths.push(config);
    } else {
      if (/^\s*WorkingDirectory\s*=/m.test(definition)) refuseAmbiguousConfig();
      paths.push(`${serviceHome()}/${config}`);
    }
  }
  // An edited unit may omit --config. The user manager defaults to the
  // user's home and does not inherit overrides from the disconnecting shell.
  if (!paths.length) {
    if (
      args.some((arg) => /^(?:HOME|QWEN_PERSONAL_WORKER_CONFIG)=/.test(arg)) ||
      /^\s*(?:Pass)?Environment\s*=.*\bQWEN_PERSONAL_WORKER_CONFIG\b/m.test(
        definition,
      )
    )
      refuseAmbiguousConfig();
    paths.push(defaultPersonalWorkerConfigPath(serviceHome(), {}));
  }
  return paths;
}

export async function assertRunnerDisconnected(
  configPath: string,
): Promise<void> {
  if (process.platform !== 'linux') return;
  const files = new Set([unitPath()]);
  // A different HOME can hide the unit installed under the login home.
  if (!path.isAbsolute(process.env['XDG_CONFIG_HOME']?.trim() ?? '')) {
    const home = loginHome();
    if (home && home !== os.homedir()) files.add(unitPath(home));
  }
  const inspected = new Set<string>();
  for (const file of files) {
    if (await inspectUnit(file, configPath)) inspected.add(file);
  }
  const manager = await serviceState().catch(() => undefined);
  if (
    manager?.['LoadState'] === 'loaded' &&
    !inspected.has(manager['FragmentPath'])
  )
    refuseAmbiguousConfig();
  if (manager?.['DropInPaths']) refuseDropIn();
}

function refuseDropIn(): never {
  throw new Error(
    `A systemd drop-in can override the pairing used by ${unit}. Stop the service and remove its overrides before disconnecting.`,
  );
}

async function inspectUnit(file: string, configPath: string) {
  const text = await readOwned(file, 'inspect').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error;
      return '';
    },
  );
  if (!text) return false;
  const managed = isManaged(text);
  // systemd joins continued lines with a space, skipping intervening comments.
  const definition = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*[#;]/.test(line))
    .join('\n')
    .replace(/\\\n/g, ' ');
  for (const line of definition.split('\n')) {
    const command =
      /^\s*Exec(?:Condition|Start(?:Pre|Post)?|Reload|Stop(?:Post)?)\s*=(.*)$/.exec(
        line,
      )?.[1];
    if (!command) continue;
    for (const absolute of runnerConfigPaths(command, definition, managed)) {
      if (
        absolute === configPath ||
        resolvePhysicalConfigPath(absolute) === configPath
      ) {
        throw new Error(
          'Run "qwen worker runner disable" before disconnecting this worker. For a modified or linked unit, stop and remove it manually.',
        );
      }
    }
  }

  // A drop-in can replace ExecStart entirely. Check the on-disk unit even
  // when the user manager is offline or has not reloaded its overrides yet.
  const local = await fs
    .readdir(`${file}.d`)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
  if (local.some((name) => name.endsWith('.conf'))) refuseDropIn();
  return true;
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
