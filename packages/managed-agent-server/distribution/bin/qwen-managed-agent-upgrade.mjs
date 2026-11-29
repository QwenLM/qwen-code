#!/usr/bin/env node
/* global AbortSignal, Buffer, URL, console, fetch, process, setTimeout */

/**
 * Upgrades a systemd deployment of the reference distribution in phases.
 *
 * Run every phase as root from the extracted new distribution, in order:
 * check, stop, backup, install, start and verify. Each phase reads the units,
 * their environment and the installed release again, and refuses unless the
 * previous phase left the deployment as it expects, so an interrupted upgrade
 * resumes at the phase that failed. Stopping ingress and installing Qwen Code
 * stay with the operator; check prints where they fall.
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  constants,
  createReadStream,
  realpathSync,
  rmSync,
} from 'node:fs';
import {
  access,
  chmod,
  chown,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { inflateRawSync } from 'node:zlib';

export const PHASES = ['check', 'stop', 'backup', 'install', 'start', 'verify'];
const SERVER_UNIT = 'qwen-managed-agent-server';
const HARNESS_UNIT = 'qwen-hosted-harness';
const SERVER_LAUNCHER = 'bin/qwen-managed-agent-server';
// The units name their templates' files whatever the installed unit is called.
const UNIT_TEMPLATES = {
  server: 'systemd/qwen-managed-agent-server.service',
  harness: 'systemd/qwen-hosted-harness.service',
};
// What a system service gets when its unit sets no PATH.
const SYSTEMD_PATH =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const BACKUP_FILE = 'backup.json';
const DEFAULT_TIMEOUT_SECONDS = { stop: 60, start: 300, verify: 300 };
const SHOW_PROPERTIES = [
  'LoadState',
  'ActiveState',
  'SubState',
  'NRestarts',
  'ExecStart',
  'EnvironmentFiles',
  'Environment',
  'User',
  'WorkingDirectory',
  'ControlGroup',
  'FragmentPath',
  'DropInPaths',
  'ActiveEnterTimestampMonotonic',
  'InactiveEnterTimestampMonotonic',
  'Result',
  'ExecMainStatus',
];
// The class that prints the configuration the server resolves; see
// ResolvedConfiguration.java.
const RESOLVER_MAIN =
  'com.alibaba.qwen.code.managedagent.preflight.ResolvedConfiguration';
const RESOLVED_PREFIX = 'qwen-managed-agent-configuration ';

const USAGE = `Usage: qwen-managed-agent-upgrade <phase> [options]

Run each phase as root from the new distribution, in this order:
  check                    compare this distribution with the installed one
  stop                     stop the control plane, its Runtime workers and the Harness
  backup --to <dir>        dump MySQL and archive the Runtime state and configuration
  install --backup <dir>   install this release and switch the distribution link
  start                    start the Harness, run --check, start the control plane
  verify [--tenant <id> [--actor <id> [--turn]]]
                           run --check --online and read the API

Options:
  --server-unit <name>     control-plane unit (default ${SERVER_UNIT})
  --harness-unit <name>    Hosted Harness unit (default ${HARNESS_UNIT})
  --releases <dir>         release directory (default <distribution link>-releases)
  --mysqldump <path>       check, backup: mysqldump to run (default mysqldump)
  --skip-database          check, backup: the database is backed up another way
  --runtime-state <dir>    check, backup: the Runtime state directory, or none,
                           instead of the one the server's configuration resolves to
  --server-url <url>       start, verify: control-plane URL (default: the listener
                           the server's configuration resolves to); check refuses
                           a URL they would refuse, as its plan repeats it
  --timeout <seconds>      stop, start, verify: how long to wait
  --actor <id>             verify: read Sessions as this actor, through the server's
                           trusted actor header
  --turn                   verify: create a Session as --actor and run one Turn
                           in it, which calls the model; needs --actor`;

class Refusal extends Error {}

// ---------------------------------------------------------------------------
// Parsing

const WHITESPACE = ' \t\n\r';
const NEWLINE = '\n\r';
// Inside double quotes a backslash escapes only these; before any other
// character it stays, as in the shell.
const DOUBLE_QUOTE_ESCAPES = '"\\`$';

/**
 * Reads a systemd EnvironmentFile with systemd's own grammar, the state
 * machine of parse_env_file_internal() in src/basic/env-file.c.
 */
export function parseEnvironmentFile(text) {
  const values = new Map();
  let state = 'pre-key';
  let key = '';
  let value = '';
  // Where trailing whitespace starts, or -1.
  let keyEnd = -1;
  let valueEnd = -1;
  const push = (chomp) => {
    const name = keyEnd >= 0 ? key.slice(0, keyEnd) : key;
    const content = chomp && valueEnd >= 0 ? value.slice(0, valueEnd) : value;
    // systemd skips, with a warning, a name a shell could not export.
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      values.set(name, content);
    }
    key = '';
    value = '';
  };
  for (const character of text) {
    switch (state) {
      case 'pre-key':
        if (character === '#' || character === ';') {
          state = 'comment';
        } else if (!WHITESPACE.includes(character)) {
          state = 'key';
          key = character;
          keyEnd = -1;
        }
        break;
      case 'key':
        if (NEWLINE.includes(character)) {
          state = 'pre-key';
          key = '';
        } else if (character === '=') {
          state = 'pre-value';
          value = '';
          valueEnd = -1;
        } else {
          if (!WHITESPACE.includes(character)) {
            keyEnd = -1;
          } else if (keyEnd < 0) {
            keyEnd = key.length;
          }
          key += character;
        }
        break;
      case 'pre-value':
        if (NEWLINE.includes(character)) {
          state = 'pre-key';
          push(false);
        } else if (character === "'") {
          state = 'single-quote';
        } else if (character === '"') {
          state = 'double-quote';
        } else if (character === '\\') {
          state = 'value-escape';
        } else if (!WHITESPACE.includes(character)) {
          state = 'value';
          value += character;
        }
        break;
      case 'value':
        if (NEWLINE.includes(character)) {
          state = 'pre-key';
          push(true);
        } else if (character === '\\') {
          state = 'value-escape';
          valueEnd = -1;
        } else {
          if (!WHITESPACE.includes(character)) {
            valueEnd = -1;
          } else if (valueEnd < 0) {
            valueEnd = value.length;
          }
          value += character;
        }
        break;
      case 'value-escape':
        // An escaped newline continues the line.
        state = 'value';
        if (!NEWLINE.includes(character)) {
          value += character;
        }
        break;
      case 'single-quote':
        if (character === "'") {
          state = 'pre-value';
        } else {
          value += character;
        }
        break;
      case 'double-quote':
        if (character === '"') {
          state = 'pre-value';
        } else if (character === '\\') {
          state = 'double-quote-escape';
        } else {
          value += character;
        }
        break;
      case 'double-quote-escape':
        state = 'double-quote';
        if (DOUBLE_QUOTE_ESCAPES.includes(character)) {
          value += character;
        } else if (character !== '\n') {
          value += `\\${character}`;
        }
        break;
      case 'comment':
        if (character === '\\') {
          state = 'comment-escape';
        } else if (NEWLINE.includes(character)) {
          state = 'pre-key';
        }
        break;
      case 'comment-escape':
        state = NEWLINE.includes(character) ? 'pre-key' : 'comment';
        break;
      default:
        throw new Error(`unknown state ${state}`);
    }
  }
  // The last assignment needs no newline, and an open quote runs to the end.
  if (!['pre-key', 'key', 'comment', 'comment-escape'].includes(state)) {
    push(state === 'value');
  }
  return values;
}

/**
 * EnvironmentFile= text that systemd, like parseEnvironmentFile, reads back as
 * exactly these values: inside double quotes only a backslash, a double
 * quote, a backtick and a dollar sign need a backslash, and a newline stands
 * for itself.
 */
export function formatEnvironmentFile(entries) {
  return [...entries]
    .map(
      ([key, value]) =>
        key + '="' + String(value).replace(/[\\"`$]/g, '\\$&') + '"\n',
    )
    .join('');
}

/**
 * The arguments ExecStart passes after the program, or undefined when the
 * text systemctl prints cannot tell them apart: it joins the words with
 * spaces and quotes none of them.
 */
export function execStartArguments(value) {
  const argv = /\bargv\[\]=(.*?) ; /.exec(value ?? '')?.[1];
  return argv !== undefined && !argv.includes(' ') ? [] : undefined;
}

/** Splits `systemctl show` output; a property listed more than once keeps every value. */
export function parseShow(text) {
  const properties = new Map();
  for (const line of text.split('\n')) {
    const separator = line.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const key = line.slice(0, separator);
    const values = properties.get(key) ?? [];
    values.push(line.slice(separator + 1));
    properties.set(key, values);
  }
  return properties;
}

export function execStartPath(value) {
  return /(?:^|[{;]\s*)path=([^\s;]+)/.exec(value ?? '')?.[1];
}

/** `/etc/x.env (ignore_errors=no)` → { path, optional } */
export function environmentFileEntry(value) {
  const match = /^(.*) \(ignore_errors=(yes|no)\)$/.exec(value);
  return match
    ? { path: match[1], optional: match[2] === 'yes' }
    : { path: value, optional: false };
}

/** Splits `Environment=` as `systemctl show` prints it: `"A=1 2" B=x`. */
export function parseEnvironmentAssignments(value) {
  const values = new Map();
  let current = '';
  let quoted = false;
  let started = false;
  const flush = () => {
    const separator = current.indexOf('=');
    if (started && separator > 0) {
      values.set(current.slice(0, separator), current.slice(separator + 1));
    }
    current = '';
    started = false;
  };
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === '\\' && index + 1 < value.length) {
      const next = value[index + 1];
      if (
        next === 'x' &&
        /^[0-9a-fA-F]{2}$/.test(value.slice(index + 2, index + 4))
      ) {
        current += String.fromCharCode(
          parseInt(value.slice(index + 2, index + 4), 16),
        );
        index += 3;
      } else {
        current += next;
        index += 1;
      }
      started = true;
    } else if (character === '"') {
      quoted = !quoted;
      started = true;
    } else if (/\s/.test(character) && !quoted) {
      flush();
    } else {
      current += character;
      started = true;
    }
  }
  flush();
  return values;
}

/** Semantic-version precedence, prerelease identifiers included. */
export function compareVersions(left, right) {
  const parse = (version) => {
    const match =
      /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
        version,
      );
    if (!match) {
      throw new Error(`${JSON.stringify(version)} is not a semantic version.`);
    }
    return {
      core: match.slice(1, 4).map(BigInt),
      prerelease: match[4] ? match[4].split('.') : [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) {
      return a.core[index] < b.core[index] ? -1 : 1;
    }
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return Math.sign(b.prerelease.length - a.prerelease.length);
  }
  for (let index = 0; ; index += 1) {
    if (index === a.prerelease.length || index === b.prerelease.length) {
      return Math.sign(a.prerelease.length - b.prerelease.length);
    }
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    const numeric = [x, y].map((part) => /^\d+$/.test(part));
    if (numeric[0] && numeric[1]) {
      if (BigInt(x) !== BigInt(y)) {
        return BigInt(x) < BigInt(y) ? -1 : 1;
      }
    } else if (numeric[0] !== numeric[1]) {
      return numeric[0] ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
}

/** True, false, or undefined when the range is not a plain `>=` bound. */
export function meetsMinimum(range, version) {
  const bound = /^>=\s*(\d+(?:\.\d+){0,2})$/.exec(range ?? '');
  const actual = /(\d+(?:\.\d+){0,2})/.exec(version ?? '');
  if (!bound || !actual) {
    return undefined;
  }
  const wanted = bound[1].split('.').map(Number);
  const have = actual[1].split('.').map(Number);
  for (let index = 0; index < wanted.length; index += 1) {
    if ((have[index] ?? 0) !== wanted[index]) {
      return (have[index] ?? 0) > wanted[index];
    }
  }
  return true;
}

/** `java -version` output → the feature release, reading 1.8 as 8. */
export function javaFeatureVersion(output) {
  const match = /version "(\d+)(?:\.(\d+))?/.exec(output ?? '');
  if (!match) {
    return undefined;
  }
  return match[1] === '1' && match[2] ? match[2] : match[1];
}

/** `jdbc:mysql://host[:port]/database[?…]` for one host, or undefined. */
export function parseMysqlJdbcUrl(url) {
  const match =
    /^jdbc:mysql:\/\/(\[[^\]]+\]|[^/:?,@[\]]+)(?::(\d+))?\/([^/?#]+)(?:\?.*)?$/.exec(
      url ?? '',
    );
  if (!match) {
    return undefined;
  }
  let database;
  try {
    database = decodeURIComponent(match[3]);
  } catch {
    return undefined;
  }
  return {
    host: match[1].replace(/^\[|\]$/g, ''),
    port: match[2] ?? '3306',
    database,
  };
}

function optionFileValue(value) {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * The files Spring reads for SPRING_CONFIG_ADDITIONAL_LOCATION, and the
 * entries that are not files this command can read.
 */
export function configurationFiles(value) {
  const files = [];
  const unread = [];
  for (const entry of (value ?? '').split(',')) {
    const location = entry.trim().replace(/^optional:/, '');
    if (!location) {
      continue;
    }
    if (!location.startsWith('file:')) {
      unread.push(location);
    } else if (location.endsWith('/')) {
      // A directory location: the default names within it.
      files.push(
        ...[
          'application.properties',
          'application.yaml',
          'application.yml',
        ].map((name) => path.join(location.slice('file:'.length), name)),
      );
    } else {
      files.push(location.slice('file:'.length));
    }
  }
  return { files, unread };
}

// The control plane as server.env alone places it, for a configuration the
// server jar cannot resolve.
export function serverBaseUrl(environment) {
  let host =
    environment.get('QWEN_MANAGED_AGENT_SERVER_ADDRESS') || '127.0.0.1';
  if (host === '0.0.0.0') {
    host = '127.0.0.1';
  } else if (host === '::' || host === '[::]') {
    host = '::1';
  }
  if (host.includes(':') && !host.startsWith('[')) {
    host = `[${host}]`;
  }
  return `http://${host}:${environment.get('SERVER_PORT') || '8080'}`;
}

// The ports fetch refuses to dial over http and https, as the Fetch standard
// lists them (https://fetch.spec.whatwg.org/#bad-port) and Node's fetch reads
// them.
const FETCH_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

/**
 * Why fetch refuses every request to `url`, or undefined when it dials it: not
 * a URL, as a link-local IPv6 address with its zone is not; a scheme other
 * than http and https, as `proxy.test:8443` has; a user name or password,
 * which a request may not carry; or a port the Fetch standard blocks.
 */
export function fetchRefusal(url) {
  if (!URL.canParse(url)) {
    return `is not a URL${/\[[^\]]*%/.test(url) ? ': a URL cannot carry an IPv6 zone' : ''}`;
  }
  const { protocol, username, password, port } = new URL(url);
  if (protocol !== 'http:' && protocol !== 'https:') {
    return 'is not an http or https URL';
  }
  if (username || password) {
    return 'carries a user name or password, so fetch refuses it';
  }
  if (FETCH_BLOCKED_PORTS.has(Number(port))) {
    return `is on port ${port}, so fetch refuses to dial it`;
  }
  return undefined;
}

/**
 * `url` as a refusal or report row may print it: its user information, a
 * password or a token in the user-name position, shows as `***`.
 */
export function withoutCredentials(url) {
  let shown = url;
  if (URL.canParse(url)) {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '';
      shown = parsed.href;
    }
  }
  // Past what the parser reads as user information, a value may still spell
  // some before an @: one the parser rejects or reads without an authority,
  // and one whose password holds a / ? or # that ends the authority early.
  // Such a value does not parse, unless the password starts with digits, as
  // in http://svc:2024#Secret@harness:4170, which the parser and
  // java.net.URI both read as port 2024 with the rest of the password in
  // the fragment. So everything up to the last @ shows as ***: of a URL
  // dialled with an @ in its path, as a base path the configuration sets
  // may give one, the host and port too, which could as well be the front
  // of such a password.
  return shown.replace(
    /^([a-zA-Z][a-zA-Z0-9+.-]*:(?:\/\/)?|\/\/)?[\s\S]*@/,
    '$1***@',
  );
}

// ---------------------------------------------------------------------------
// Host access

export function createSystem() {
  return {
    uid: () => process.getuid?.(),
    // Who owns what this process creates.
    euid: () => process.geteuid?.(),
    run: (command, args, options = {}) =>
      spawnSync(command, args, {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        ...options,
      }),
    fetch: (url, init) => fetch(url, init),
    connect: (host, port) =>
      new Promise((resolve) => {
        const socket = net.connect({ host, port });
        socket.setTimeout(2000);
        socket.once('connect', () => {
          socket.destroy();
          resolve(true);
        });
        socket.once('timeout', () => {
          socket.destroy();
          resolve(false);
        });
        socket.once('error', () => resolve(false));
      }),
    sleep: (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    now: () => Date.now(),
    bootId: async () =>
      (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
    cgroupRoot: '/sys/fs/cgroup',
    readCgroup: (file) => readFile(file, 'utf8'),
    // The distribution this script came from: the release being installed.
    distribution: path.dirname(
      path.dirname(realpathSync(fileURLToPath(import.meta.url))),
    ),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    // Runs `cleanup` on SIGHUP, SIGINT or SIGTERM and exits as the signal
    // would have; returns what removes the handlers.
    onSignal: (cleanup) => {
      const handlers = Object.entries(SIGNALS).map(([name, number]) => {
        const handler = () => {
          cleanup(name);
          process.exit(128 + number);
        };
        process.on(name, handler);
        return [name, handler];
      });
      return () => {
        for (const [name, handler] of handlers) {
          process.off(name, handler);
        }
      };
    },
  };
}

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

/**
 * What a phase removes when it fails: credential files and what a backup or
 * install has half written. Node ends on these signals without running
 * finally blocks, so the signal handler removes them too.
 */
const removeOnSignal = new Set();

function runChecked(system, command, args, options) {
  const result = system.run(command, args, options);
  if (result.error) {
    throw new Refusal(`${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const reason =
      String(result.stderr ?? '').trim() || `exit ${result.status}`;
    throw new Refusal(`${command} ${args.join(' ')}: ${reason}`);
  }
  return result;
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function isFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

function which(name, searchPath) {
  const candidates = name.includes('/')
    ? [name]
    : (searchPath || SYSTEMD_PATH)
        .split(':')
        .filter(Boolean)
        .map((directory) => path.join(directory, name));
  return candidates.find((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

/** Files a distribution's SHA256SUMS lists, and the ones that differ. */
export async function verifyChecksums(root) {
  const text = await readFile(path.join(root, 'SHA256SUMS'), 'utf8');
  const listed = [];
  const failed = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (
      !match ||
      path.isAbsolute(match[2]) ||
      match[2].split('/').includes('..')
    ) {
      failed.push(line);
      continue;
    }
    listed.push(match[2]);
    const file = path.join(root, match[2]);
    if (!(await isFile(file)) || (await sha256(file)) !== match[1]) {
      failed.push(match[2]);
    }
  }
  return { listed, failed };
}

/**
 * Lets every account read the release's own files and enter its
 * directories, whatever umask they were extracted with: the service account
 * runs them, and they hold no secrets. Files SHA256SUMS does not list, such as
 * an operator's, keep their modes.
 */
async function grantRead(root, files) {
  const directories = new Set([root]);
  for (const name of files) {
    const file = path.join(root, name);
    const stats = await lstat(file);
    if (!stats.isFile()) {
      continue;
    }
    const { mode } = stats;
    await chmod(file, (mode & 0o7777) | (mode & 0o100 ? 0o555 : 0o444));
    for (
      let parent = path.dirname(file);
      parent !== root;
      parent = path.dirname(parent)
    ) {
      directories.add(parent);
    }
  }
  for (const directory of directories) {
    const { mode } = await stat(directory);
    await chmod(directory, (mode & 0o7777) | 0o555);
  }
}

// Mirrors the owner and mode, so a 0600 file stays the account's own.
async function copyPreserving(source, destination) {
  const temporary = `${destination}.tmp-${randomBytes(4).toString('hex')}`;
  const { mode, uid, gid } = await stat(source);
  await copyFile(source, temporary, constants.COPYFILE_EXCL);
  try {
    await chown(temporary, uid, gid);
    await chmod(temporary, mode & 0o7777);
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// The deployment

async function showUnit(system, name) {
  const result = runChecked(system, 'systemctl', [
    'show',
    name,
    ...SHOW_PROPERTIES.flatMap((property) => ['-p', property]),
  ]);
  const properties = parseShow(result.stdout);
  const first = (key) => properties.get(key)?.[0] ?? '';
  return {
    name,
    loaded: first('LoadState') === 'loaded',
    activeState: first('ActiveState'),
    subState: first('SubState'),
    restarts: Number(first('NRestarts')) || 0,
    execStart: first('ExecStart'),
    execPath: execStartPath(first('ExecStart')),
    environmentFiles: (properties.get('EnvironmentFiles') ?? [])
      .filter(Boolean)
      .map(environmentFileEntry),
    assignments: parseEnvironmentAssignments(first('Environment')),
    user: first('User'),
    workingDirectory: first('WorkingDirectory'),
    controlGroup: first('ControlGroup'),
    unitFiles: [
      first('FragmentPath'),
      ...first('DropInPaths').split(/\s+/),
    ].filter(Boolean),
    activeEnter: first('ActiveEnterTimestampMonotonic'),
    inactiveEnter: first('InactiveEnterTimestampMonotonic'),
    result: first('Result'),
    execMainStatus: first('ExecMainStatus'),
  };
}

// Environment files override Environment=, later files earlier ones.
async function unitEnvironment(unit) {
  const environment = new Map(unit.assignments);
  const missing = [];
  for (const entry of unit.environmentFiles) {
    let text;
    try {
      text = await readFile(entry.path, 'utf8');
    } catch {
      if (!entry.optional) {
        missing.push(entry.path);
      }
      continue;
    }
    for (const [key, value] of parseEnvironmentFile(text)) {
      environment.set(key, value);
    }
  }
  return { environment, missing };
}

// systemd names a unit's cgroup within the hierarchy it manages: the unified
// one, or on cgroup v1 and the hybrid layout its own named hierarchy.
async function cgroupHierarchy(system) {
  const root = system.cgroupRoot;
  if (await exists(path.join(root, 'cgroup.controllers'))) {
    return root;
  }
  if (await exists(path.join(root, 'systemd', 'cgroup.procs'))) {
    return path.join(root, 'systemd');
  }
  throw new Refusal(
    `${root} holds neither the unified cgroup hierarchy nor systemd's, so the Runtime workers cannot be counted.`,
  );
}

async function processesOf(system, unit) {
  if (!unit.controlGroup) {
    return [];
  }
  const file = path.join(
    await cgroupHierarchy(system),
    unit.controlGroup,
    'cgroup.procs',
  );
  let text;
  try {
    text = await system.readCgroup(file);
  } catch (error) {
    // systemd removes a cgroup once its last process exits, and a cgroup
    // being removed answers ENODEV.
    if (error.code === 'ENOENT' || error.code === 'ENODEV') {
      return [];
    }
    throw new Refusal(
      `cannot read ${file} (${error.code ?? error.message}), so the Runtime workers of ${unit.name} cannot be counted.`,
    );
  }
  return text.split('\n').filter(Boolean);
}

async function readManifest(root) {
  try {
    return await readJson(path.join(root, 'manifest.json'));
  } catch {
    return undefined;
  }
}

// The link install renames over the distribution path, which it names
// <distribution>.upgrade-<8 hex digits>; other names are the operator's.
function isInstallLink(current, entry) {
  const prefix = `${path.basename(current)}.upgrade-`;
  return (
    entry.isSymbolicLink() &&
    entry.name.startsWith(prefix) &&
    /^[0-9a-f]{8}$/.test(entry.name.slice(prefix.length))
  );
}

// A crash between moving a directory away and the rename that puts the link
// in its place leaves the link beside the missing path.
async function interruptedInstall(current) {
  let entries;
  try {
    entries = await readdir(path.dirname(current), { withFileTypes: true });
  } catch {
    return undefined;
  }
  const links = entries.filter((entry) => isInstallLink(current, entry));
  return links.length === 1
    ? path.join(path.dirname(current), links[0].name)
    : undefined;
}

// The names install gives a copy and a configuration file before the rename
// that puts each in place.
const PARTIAL_COPY = /^\..+\.partial-[0-9a-f]{8}$/;
const PARTIAL_FILE = /\.tmp-[0-9a-f]{8}$/;

/**
 * What an install that was killed left behind once the distribution path
 * exists again: partial copies, links it made, and half-copied operator
 * files in the release it will use. A later install removes them; a stray
 * link would otherwise hide the one a later interruption leaves.
 */
async function interruptedInstallLeftovers(deployment) {
  const found = [];
  const collect = async (directory, matches) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (matches(entry)) {
        found.push(path.join(directory, entry.name));
      }
    }
  };
  await collect(
    deployment.releases,
    (entry) => entry.isDirectory() && PARTIAL_COPY.test(entry.name),
  );
  await collect(path.dirname(deployment.current), (entry) =>
    isInstallLink(deployment.current, entry),
  );
  await collect(
    path.join(deployment.releases, deployment.manifest.version, 'config'),
    (entry) => entry.isFile() && PARTIAL_FILE.test(entry.name),
  );
  return found;
}

/** Everything a phase reads about the running deployment, read afresh. */
async function inspect(system, options) {
  const { distribution } = system;
  const manifest = await readManifest(distribution);
  const server = await showUnit(system, options.serverUnit);
  const harness = await showUnit(system, options.harnessUnit);
  const deployment = {
    distribution,
    manifest,
    server,
    harness,
    problems: [],
  };
  if (!manifest) {
    deployment.problems.push(`${distribution}/manifest.json is unreadable`);
    deployment.remedy = 'extract the verified archive again';
    return deployment;
  }
  for (const unit of [server, harness]) {
    if (!unit.loaded) {
      deployment.problems.push(`${unit.name} is not a loaded unit`);
    }
  }
  if (!server.execPath?.endsWith(`/${SERVER_LAUNCHER}`)) {
    deployment.problems.push(
      `${server.name} does not start ${SERVER_LAUNCHER} from a distribution`,
    );
    return deployment;
  }
  deployment.current = path.dirname(path.dirname(server.execPath));
  deployment.releases = options.releases ?? `${deployment.current}-releases`;
  try {
    const link = await lstat(deployment.current);
    deployment.currentIsLink = link.isSymbolicLink();
    deployment.currentTarget = await realpath(deployment.current);
  } catch {
    const link = await interruptedInstall(deployment.current);
    if (link) {
      deployment.problems.push(
        `${deployment.current} is missing and ${link} is left from an interrupted install`,
      );
      deployment.remedy = `finish the install with mv -T ${link} ${deployment.current}, then run start`;
    } else {
      deployment.problems.push(`${deployment.current} does not exist`);
    }
    return deployment;
  }
  deployment.installed = await readManifest(deployment.current);
  if (!deployment.installed) {
    deployment.problems.push(
      `${deployment.current}/manifest.json is unreadable`,
    );
  }
  const serverEnvironment = await unitEnvironment(server);
  const harnessEnvironment = await unitEnvironment(harness);
  deployment.serverEnvironment = serverEnvironment.environment;
  deployment.harnessEnvironment = harnessEnvironment.environment;
  for (const file of [
    ...serverEnvironment.missing,
    ...harnessEnvironment.missing,
  ]) {
    deployment.problems.push(`environment file ${file} is unreadable`);
  }
  const credentialsFile = deployment.serverEnvironment.get(
    'QWEN_MANAGED_AGENT_HARNESS_CREDENTIALS_FILE',
  );
  if (credentialsFile) {
    deployment.credentialsFile = credentialsFile;
    try {
      deployment.credentials = parseEnvironmentFile(
        await readFile(credentialsFile, 'utf8'),
      );
    } catch {
      deployment.problems.push(
        `credentials file ${credentialsFile} is unreadable`,
      );
    }
  }
  return deployment;
}

/** Operator files in the installed release's config/, which the release itself does not list. */
async function operatorConfigFiles(root) {
  const directory = path.join(root, 'config');
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return { files: [], others: [] };
  }
  let listed = new Set(['config/application.example.yml']);
  try {
    listed = new Set(
      (await readFile(path.join(root, 'SHA256SUMS'), 'utf8'))
        .split('\n')
        .map((line) => /^[0-9a-f]{64} [ *](.+)$/.exec(line)?.[1])
        .filter(Boolean),
    );
  } catch {
    // An archive without SHA256SUMS: only the template is the release's.
  }
  const files = [];
  const others = [];
  for (const entry of entries) {
    if (listed.has(`config/${entry.name}`)) {
      continue;
    }
    (entry.isFile() ? files : others).push(entry.name);
  }
  return { files: files.sort(), others: others.sort() };
}

// ---------------------------------------------------------------------------
// Rows

const row = (name, status, detail, fix) => ({ name, status, detail, fix });

// Row text is display text: each control byte shows as U+FFFD, without the
// length bound printable() also applies, which a long path must not hit.
function rowText(text) {
  // eslint-disable-next-line no-control-regex -- matching control bytes is the point
  return text.replace(/[\x00-\x1F\x7F-\x9F]/g, '\uFFFD');
}

function printRows(system, title, rows) {
  system.out(title);
  system.out(`${'STATUS'.padEnd(6)} ${'CHECK'.padEnd(14)} DETAIL`);
  for (const { name, status, detail, fix } of rows) {
    system.out(`${status.padEnd(6)} ${name.padEnd(14)} ${rowText(detail)}`);
    if (fix) {
      system.out(`${''.padEnd(6)} ${''.padEnd(14)} fix: ${rowText(fix)}`);
    }
  }
  const count = (status) =>
    rows.filter((each) => each.status === status).length;
  system.out(
    `${rows.length} check(s), ${count('WARN')} warning(s), ${count('FAIL')} failure(s)`,
  );
}

const failed = (rows) => rows.some((each) => each.status === 'FAIL');

function versionOutput(system, command, args, searchPath) {
  const result = system.run(command, args, {
    env: { PATH: searchPath || SYSTEMD_PATH },
  });
  if (result.error || result.status !== 0) {
    return undefined;
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
}

// Flyway's versioned, undo and repeatable prefixes are case-sensitive; its
// suffix is not.
const MIGRATION_SCRIPT = /^(db\/.+\/[VUR][^/]*__[^/]*)$/;
// Flyway reads its location off the classpath: the server's own classes, and
// the nested jars of its modules, since the module that owns the schema
// ships it in one.
const CLASSES = 'BOOT-INF/classes/';
const NESTED_JAR = /^BOOT-INF\/lib\/[^/]+\.jar$/;

/** The entries of the zip archive `read` reads, which is `size` bytes long. */
async function zipEntries(read, size, label) {
  const tailLength = Math.min(size, 22 + 0xffff);
  const tail = await read(tailLength, size - tailLength);
  const end = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) {
    throw new Error(`${label} is not a zip archive`);
  }
  const count = tail.readUInt16LE(end + 10);
  const offset = tail.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) {
    throw new Error(`${label} is a ZIP64 archive`);
  }
  const directory = await read(tail.readUInt32LE(end + 12), offset);
  const entries = [];
  for (let at = 0, index = 0; index < count; index += 1) {
    if (directory.readUInt32LE(at) !== 0x02014b50) {
      throw new Error(`${label} has a damaged central directory`);
    }
    const nameLength = directory.readUInt16LE(at + 28);
    entries.push({
      method: directory.readUInt16LE(at + 10),
      length: directory.readUInt32LE(at + 20),
      local: directory.readUInt32LE(at + 42),
      name: directory.toString('utf8', at + 46, at + 46 + nameLength),
    });
    at +=
      46 +
      nameLength +
      directory.readUInt16LE(at + 30) +
      directory.readUInt16LE(at + 32);
  }
  return entries;
}

// Where an entry's data starts: past its local header, whose name and extra
// field may differ in length from the central directory's.
async function dataStart(read, entry) {
  const header = await read(30, entry.local);
  return entry.local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
}

/** The Flyway scripts in a Spring Boot jar, by path, as SHA-256 digests. */
export async function migrationScripts(jar) {
  const handle = await open(jar, 'r');
  const read = async (length, position) => {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead !== length) {
      throw new Error(`${jar} ends early`);
    }
    return buffer;
  };
  const scripts = new Map();
  // Where each script was first found: BOOT-INF/classes or a nested jar.
  const containers = new Map();
  const add = async (from, entry, script, label, container) => {
    if (!script || !script.toLowerCase().endsWith('.sql')) {
      return;
    }
    const data = await from(entry.length, await dataStart(from, entry));
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error(
        `${entry.name} in ${label} uses compression method ${entry.method}`,
      );
    }
    const content = entry.method === 8 ? inflateRawSync(data) : data;
    const digest = createHash('sha256').update(content).digest('hex');
    // The same path in the classes and a module, or in two modules, is one
    // script to Flyway only when the copies match; otherwise which one the
    // database gets depends on the class loader, so the row cannot tell.
    if (scripts.has(script) && scripts.get(script) !== digest) {
      throw new Error(
        `${jar} ships two different copies of ${script}, in ${containers.get(script)} and in ${container}`,
      );
    }
    scripts.set(script, digest);
    containers.set(script, containers.get(script) ?? container);
  };
  try {
    const { size } = await handle.stat();
    for (const entry of await zipEntries(read, size, jar)) {
      if (entry.name.startsWith(CLASSES)) {
        const script = MIGRATION_SCRIPT.exec(
          entry.name.slice(CLASSES.length),
        )?.[1];
        await add(read, entry, script, jar, 'BOOT-INF/classes');
      } else if (NESTED_JAR.test(entry.name) && entry.method === 0) {
        // Spring Boot stores a nested jar as it is, so its own entries read
        // in place, without reading the whole jar.
        const label = `${entry.name} in ${jar}`;
        const start = await dataStart(read, entry);
        const nested = async (length, position) => {
          if (position + length > entry.length) {
            throw new Error(`${label} ends early`);
          }
          return read(length, start + position);
        };
        for (const inner of await zipEntries(nested, entry.length, label)) {
          await add(
            nested,
            inner,
            MIGRATION_SCRIPT.exec(inner.name)?.[1],
            label,
            entry.name,
          );
        }
      }
    }
    return scripts;
  } finally {
    await handle.close();
  }
}

// Flyway's version of V<version>__<description>.sql, as numbers, or
// undefined for a script that has none.
function migrationVersion(name) {
  const version = /^V([^_].*?)__/.exec(name)?.[1].replaceAll('_', '.');
  if (!version || !/^\d+(\.\d+)*$/.test(version)) {
    return undefined;
  }
  return version.split('.').map(BigInt);
}

// Flyway compares versions part by part, a missing part counting as 0.
function compareMigrationVersions(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0n;
    const b = right[index] ?? 0n;
    if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return 0;
}

function controlPlaneJar(root, manifest) {
  const component = manifest?.components?.find(
    (each) => each.role === 'control-plane',
  );
  if (!component) {
    throw new Error(`${root}/manifest.json names no control-plane jar`);
  }
  return path.join(root, component.path);
}

// Flyway applies only scripts the database has not seen, and the server
// refuses a schema it no longer matches. Until the first formal release a
// release may rewrite its baseline in place, so the scripts are compared by
// content, not by the version the manifests name.
async function databaseRow({
  currentTarget,
  distribution,
  installed,
  manifest,
}) {
  let before;
  let after;
  try {
    [before, after] = await Promise.all(
      [
        controlPlaneJar(currentTarget, installed),
        controlPlaneJar(distribution, manifest),
      ].map(async (jar) => {
        const scripts = await migrationScripts(jar);
        // No server ships without its schema, so none found is a misread.
        if (scripts.size === 0) {
          throw new Error(`no Flyway script found in ${jar}`);
        }
        return scripts;
      }),
    );
  } catch (error) {
    return row(
      'database',
      'WARN',
      `cannot compare the Flyway scripts (${error.message}); the first start refuses a database this release cannot serve`,
    );
  }
  // Flyway runs a changed repeatable script again; any other change to a
  // script the database ran, or its removal, fails validation.
  const repeatable = (name) => path.posix.basename(name).startsWith('R');
  const name = (each) => path.posix.basename(each);
  const rewritten = [...before.keys()]
    .filter(
      (each) =>
        !after.has(each) ||
        (!repeatable(each) && after.get(each) !== before.get(each)),
    )
    .map(name);
  if (rewritten.length > 0) {
    return row(
      'database',
      'FAIL',
      `this release changed or removed ${rewritten.join(', ')}, which the installed database ran, so it cannot start on that database`,
      'keep the installed release, or deploy this one on a new, empty database',
    );
  }
  const applied = [...after.keys()]
    .filter((each) => before.get(each) !== after.get(each))
    .map(name);
  // Flyway runs a new versioned script only above the newest one the
  // database ran, as outOfOrder stays off.
  const newest = [...before.keys()]
    .map(name)
    .filter((each) => migrationVersion(each))
    .sort((a, b) =>
      compareMigrationVersions(migrationVersion(a), migrationVersion(b)),
    )
    .at(-1);
  const below = applied.filter(
    (each) =>
      newest &&
      migrationVersion(each) &&
      compareMigrationVersions(
        migrationVersion(each),
        migrationVersion(newest),
      ) <= 0,
  );
  if (below.length > 0) {
    return row(
      'database',
      'FAIL',
      `this release adds ${below.join(', ')}, which does not sort after ${newest}, the newest script the installed database ran, so Flyway refuses it`,
      'keep the installed release; migrations out of order are not supported',
    );
  }
  return applied.length > 0
    ? row(
        'database',
        'WARN',
        `start applies ${applied.join(', ')}; only the database backup undoes it`,
      )
    : row(
        'database',
        'PASS',
        `the ${after.size} Flyway script(s) did not change`,
      );
}

function versionRow({ current, installed, manifest }) {
  if (installed.name !== manifest.name) {
    return row(
      'version',
      'FAIL',
      `${current} holds ${installed.name}, not ${manifest.name}`,
    );
  }
  let order;
  try {
    order = compareVersions(manifest.version, installed.version);
  } catch (error) {
    return row('version', 'FAIL', error.message);
  }
  if (order > 0) {
    return row(
      'version',
      'PASS',
      `${installed.version} -> ${manifest.version}`,
    );
  }
  return order === 0
    ? row(
        'version',
        'FAIL',
        `${manifest.version} is already installed`,
        'run start or verify for this release',
      )
    : row(
        'version',
        'FAIL',
        `${manifest.version} is older than the installed ${installed.version}`,
        'a downgrade restores the backup instead; see docs/deployment.md',
      );
}

// The new release reads the Broker pair from the Harness's environment only.
// The backup must keep the files the old release reads, so this is an edit
// after backup: check warns about it, and start refuses until it is done.
function harnessEnvironmentRow(deployment) {
  const credentials = deployment.credentials ?? deployment.harnessEnvironment;
  const name = deployment.credentialsFile ?? deployment.harness.name;
  if (credentials.has('QWEN_HOSTED_HARNESS_BROKER_ARGS')) {
    return row(
      'harness-env',
      'WARN',
      `${name} sets QWEN_HOSTED_HARNESS_BROKER_ARGS, which this release no longer reads`,
      'after backup, replace it with QWEN_MANAGED_RUNTIME_BROKER_URL and QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
    );
  }
  if (
    deployment.credentials?.has('QWEN_MANAGED_RUNTIME_BROKER_TOKEN') &&
    deployment.serverEnvironment.has('QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN')
  ) {
    return row(
      'harness-env',
      'WARN',
      `both ${name} and ${deployment.server.name} set the Broker token, which this release refuses`,
      `after backup, delete QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN from ${deployment.server.name}'s environment`,
    );
  }
  return row('harness-env', 'PASS', `${name} uses the current Broker settings`);
}

/** The rows that decide whether this distribution can replace the installed one. */
export async function compatibilityRows(system, deployment) {
  const rows = [];
  const { manifest } = deployment;
  const sums = await verifyChecksums(deployment.distribution).catch(() => ({
    listed: [],
    failed: ['SHA256SUMS'],
  }));
  rows.push(
    sums.failed.length === 0 && sums.listed.includes('manifest.json')
      ? row(
          'distribution',
          'PASS',
          `${sums.listed.length} file(s) match SHA256SUMS`,
        )
      : row(
          'distribution',
          'FAIL',
          `${sums.failed.slice(0, 3).join(', ') || 'manifest.json'} does not match SHA256SUMS`,
          'extract the verified archive again',
        ),
  );
  if (deployment.problems.length > 0) {
    rows.push(
      row(
        'deployment',
        'FAIL',
        deployment.problems.join('; '),
        deployment.remedy ??
          'install the units as systemd/README.md shows, or pass --server-unit and --harness-unit',
      ),
    );
    return rows;
  }
  rows.push(
    row(
      'deployment',
      'PASS',
      `${deployment.server.name} runs ${deployment.current}${deployment.currentIsLink ? ` -> ${deployment.currentTarget}` : ''}`,
    ),
  );

  rows.push(versionRow(deployment));

  rows.push(await databaseRow(deployment));

  const javaPath = which('java', deployment.serverEnvironment.get('PATH'));
  const java = javaPath && versionOutput(system, javaPath, ['-version']);
  const javaVersion = javaFeatureVersion(java);
  const javaRange = manifest.compatibility?.java;
  const javaOk = meetsMinimum(javaRange, javaVersion);
  rows.push(
    javaOk
      ? row('java', 'PASS', `${javaPath} is Java ${javaVersion}, ${javaRange}`)
      : row(
          'java',
          javaOk === undefined && javaVersion ? 'WARN' : 'FAIL',
          javaVersion
            ? `${javaPath} is Java ${javaVersion}; this release needs ${javaRange}`
            : `no java on the control plane's PATH`,
          `install a JDK ${javaRange} first`,
        ),
  );

  const harnessPath = deployment.harnessEnvironment.get('PATH');
  const nodePath = which('node', harnessPath);
  const nodeVersion =
    nodePath && versionOutput(system, nodePath, ['--version']);
  const nodeRange = manifest.compatibility?.node;
  const nodeOk = meetsMinimum(nodeRange, nodeVersion);
  rows.push(
    nodeOk
      ? row('node', 'PASS', `${nodePath} is ${nodeVersion}, ${nodeRange}`)
      : row(
          'node',
          nodeOk === undefined && nodeVersion ? 'WARN' : 'FAIL',
          nodeVersion
            ? `${nodePath} is ${nodeVersion}; this release needs ${nodeRange}`
            : `no node on the Harness's PATH`,
          `install Node.js ${nodeRange} first`,
        ),
  );

  const qwenWanted = manifest.compatibility?.qwenCodeVersion;
  const qwen =
    deployment.harness.execPath &&
    versionOutput(
      system,
      deployment.harness.execPath,
      ['--version'],
      harnessPath,
    );
  let newer = false;
  try {
    newer = Boolean(qwen) && compareVersions(qwen, qwenWanted) > 0;
  } catch {
    // Not a version to order, such as a build's own string.
  }
  if (qwen === qwenWanted) {
    rows.push(
      row('qwen-code', 'PASS', `${deployment.harness.execPath} is ${qwen}`),
    );
  } else if (newer) {
    // The manifest names the version the release was built and tested
    // with; a later one may be the operator's own patched Harness.
    rows.push(
      row(
        'qwen-code',
        'WARN',
        `${deployment.harness.execPath} is ${qwen}, newer than the ${qwenWanted} this release is built for`,
        `keep Qwen Code ${qwen} for the Harness only if you have tested it with this release; otherwise, after stop, install ${qwenWanted}`,
      ),
    );
  } else {
    rows.push(
      row(
        'qwen-code',
        'WARN',
        `${deployment.harness.execPath ?? 'the Harness'} is ${qwen ?? 'unknown'}; this release is built for ${qwenWanted}`,
        `after stop, install Qwen Code ${qwenWanted} for the Harness`,
      ),
    );
  }

  rows.push(harnessEnvironmentRow(deployment));

  const config = await operatorConfigFiles(deployment.currentTarget);
  rows.push(
    config.others.length > 0
      ? row(
          'config',
          'FAIL',
          `${deployment.current}/config holds ${config.others.join(', ')}, which is not a file`,
          'move it out of the distribution and point server.env at it',
        )
      : row(
          'config',
          'PASS',
          config.files.length > 0
            ? `install copies ${config.files.join(', ')} into the new release`
            : `no operator file in ${deployment.current}/config`,
        ),
  );

  const changed = [];
  for (const template of Object.values(UNIT_TEMPLATES)) {
    const [before, after] = await Promise.all(
      [deployment.currentTarget, deployment.distribution].map((root) =>
        readFile(path.join(root, template), 'utf8').catch(() => undefined),
      ),
    );
    if (before !== after) {
      changed.push(template);
    }
  }
  rows.push(
    changed.length > 0
      ? row(
          'unit-files',
          'WARN',
          `${changed.join(', ')} changed in this release; the installed units stay as they are`,
          'before start, carry their changes over to the installed units and run systemctl daemon-reload',
        )
      : row('unit-files', 'PASS', 'the unit templates did not change'),
  );

  rows.push(await layoutRow(deployment));
  return rows;
}

async function layoutRow(deployment) {
  const target = path.join(deployment.releases, deployment.manifest.version);
  const inside = (parent) =>
    deployment.releases === parent ||
    deployment.releases.startsWith(`${parent}${path.sep}`);
  // install copies the new distribution into the releases directory.
  for (const root of [
    deployment.current,
    deployment.currentTarget,
    deployment.distribution,
  ]) {
    if (inside(root)) {
      return row(
        'layout',
        'FAIL',
        `${deployment.releases} is inside the distribution ${root}`,
        'pass --releases outside it',
      );
    }
  }
  const parent = path.dirname(deployment.current);
  const releasesParent = (await exists(deployment.releases))
    ? deployment.releases
    : path.dirname(deployment.releases);
  try {
    const [a, b] = await Promise.all([stat(parent), stat(releasesParent)]);
    if (!deployment.currentIsLink && a.dev !== b.dev) {
      return row(
        'layout',
        'FAIL',
        `${deployment.releases} is on another file system than ${deployment.current}, which install moves into it`,
        'pass --releases on the same file system',
      );
    }
  } catch {
    return row(
      'layout',
      'FAIL',
      `${releasesParent} does not exist`,
      'create it or pass --releases',
    );
  }
  const plan = deployment.currentIsLink
    ? `install adds ${target} and switches ${deployment.current} to it`
    : `install moves ${deployment.current} to ${path.join(deployment.releases, deployment.installed.version)} and links it to ${target}`;
  const leftovers = await interruptedInstallLeftovers(deployment);
  return row(
    'layout',
    'PASS',
    leftovers.length > 0
      ? `${plan}, after removing what an interrupted install left: ${leftovers.join(', ')}`
      : plan,
  );
}

// ---------------------------------------------------------------------------
// Phases

function requireRoot(system) {
  if (system.uid() !== 0) {
    throw new Refusal(
      'Run the upgrade as root: it manages units and reads their credentials.',
    );
  }
}

function refuseUnless(deployment) {
  if (deployment.problems.length > 0) {
    throw new Refusal(
      [...deployment.problems, deployment.remedy].filter(Boolean).join('; '),
    );
  }
}

async function requireStopped(system, deployment, next) {
  const active = [deployment.server, deployment.harness].filter(
    (unit) => !['inactive', 'failed'].includes(unit.activeState),
  );
  if (active.length > 0) {
    throw new Refusal(
      `${active.map((unit) => unit.name).join(' and ')} still ${active.length > 1 ? 'run' : 'runs'}; run stop before ${next}.`,
    );
  }
  const processes = await processesOf(system, deployment.server);
  if (processes.length > 0) {
    throw new Refusal(
      `Runtime workers of ${deployment.server.name} still run (PID ${processes.join(', ')}); run stop before ${next}.`,
    );
  }
}

function requireInstalled(deployment) {
  if (deployment.installed?.version !== deployment.manifest.version) {
    throw new Refusal(
      `${deployment.current} holds ${deployment.installed?.version ?? 'no release'}, not ${deployment.manifest.version}; run install first.`,
    );
  }
}

/** The configuration files the server's launcher hands to Spring. */
function serverConfigurationFiles(deployment) {
  const locations = deployment.serverEnvironment.get(
    'SPRING_CONFIG_ADDITIONAL_LOCATION',
  );
  // The launcher's default when the variable is unset.
  return locations === undefined
    ? {
        files: [path.join(deployment.current, 'config/application.yml')],
        unread: [],
      }
    : configurationFiles(locations);
}

/**
 * Where the server keeps its Runtime state: the directory its configuration
 * resolves to, or the one --runtime-state names instead.
 */
async function runtimeState(system, deployment, options) {
  if (options.runtimeState === 'none') {
    return { none: true };
  }
  if (options.runtimeState) {
    return { directory: options.runtimeState, source: '--runtime-state' };
  }
  const resolved = await resolvedConfiguration(system, deployment);
  if (resolved.error) {
    return { unresolved: resolved.error };
  }
  return resolved.runtimeStateDirectory
    ? {
        directory: resolved.runtimeStateDirectory,
        source: resolved.runtimeStateOrigin,
      }
    : {};
}

async function runtimeStateRow(system, deployment, options) {
  const state = await runtimeState(system, deployment, options);
  const name = 'runtime-state';
  if (state.none) {
    return row(
      name,
      'SKIP',
      'backup archives no Runtime state, as --runtime-state none asks',
    );
  }
  if (state.unresolved) {
    return row(
      name,
      'FAIL',
      `cannot resolve the Runtime state directory: ${state.unresolved}`,
      'pass --runtime-state <the directory the server uses>, or none when it keeps no Runtime state, to check and backup',
    );
  }
  if (!state.directory) {
    return row(
      name,
      'SKIP',
      "the server's configuration names no Runtime state directory, so backup archives none",
    );
  }
  let directory = false;
  try {
    directory = (await stat(state.directory)).isDirectory();
  } catch {
    // Reported below.
  }
  if (directory) {
    return {
      ...row(
        name,
        'PASS',
        `backup archives ${state.directory} (${state.source})`,
      ),
      directory: state.directory,
    };
  }
  return state.source === '--runtime-state'
    ? row(
        name,
        'FAIL',
        `${state.directory} is not a directory`,
        'pass the directory the server keeps its Runtime state in',
      )
    : row(
        name,
        'WARN',
        `${state.directory} (${state.source}) does not exist, so backup archives no Runtime state`,
        `correct ${state.source} if the server keeps its Runtime state elsewhere`,
      );
}

function backupToolsRow(deployment, options) {
  if (options.skipDatabase) {
    return row(
      'backup-tools',
      'SKIP',
      'backup dumps no database, as --skip-database asks',
    );
  }
  if (
    !parseMysqlJdbcUrl(
      deployment.serverEnvironment.get('SPRING_DATASOURCE_URL'),
    )
  ) {
    return row(
      'backup-tools',
      'FAIL',
      'SPRING_DATASOURCE_URL is not a single-host jdbc:mysql URL',
      'back the database up yourself and pass --skip-database',
    );
  }
  const mysqldump = which(options.mysqldump, process.env.PATH);
  return mysqldump
    ? row('backup-tools', 'PASS', `backup dumps the database with ${mysqldump}`)
    : row(
        'backup-tools',
        'FAIL',
        `${options.mysqldump} is not installed`,
        'install a MySQL client or pass --mysqldump <path>; with another database backup, pass --skip-database',
      );
}

/** The rows that decide whether backup can stand for the deployment. */
async function backupRows(system, deployment, options) {
  return [
    backupToolsRow(deployment, options),
    await runtimeStateRow(system, deployment, options),
  ];
}

function shellWord(word) {
  if (/^[\w@%+=:,./-]+$/.test(word)) {
    return word;
  }
  // Quoted, a control character would still reach the terminal; $'...'
  // spells each as the three-digit octal escapes of its UTF-8 bytes, which
  // bash, zsh and ksh turn back into it. ksh would read a \x escape on
  // through a hex digit after it.
  // eslint-disable-next-line no-control-regex -- matching control bytes is the point
  if (/[\u0000-\u001F\u007F-\u009F]/.test(word)) {
    return `$'${word.replace(
      // eslint-disable-next-line no-control-regex -- as above
      /[\\'\u0000-\u001F\u007F-\u009F]/g,
      (character) =>
        character === '\\' || character === "'"
          ? `\\${character}`
          : [...Buffer.from(character)]
              .map((byte) => `\\${byte.toString(8).padStart(3, '0')}`)
              .join(''),
    )}'`;
  }
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The options a phase was given that the printed plan must repeat. */
function planFlags(options, names) {
  const flags = {
    'server-unit':
      options.serverUnit !== SERVER_UNIT ? options.serverUnit : undefined,
    'harness-unit':
      options.harnessUnit !== HARNESS_UNIT ? options.harnessUnit : undefined,
    releases: options.releases,
    mysqldump:
      options.mysqldump !== 'mysqldump' ? options.mysqldump : undefined,
    'skip-database': options.skipDatabase || undefined,
    'runtime-state': options.runtimeState,
    // check has refused a --server-url that would print a password.
    'server-url': options.serverUrl,
  };
  return names
    .filter((name) => flags[name] !== undefined)
    .map((name) =>
      flags[name] === true
        ? ` --${name}`
        : ` --${name} ${shellWord(flags[name])}`,
    )
    .join('');
}

async function phaseCheck(system, deployment, options) {
  // The plan repeats --server-url, so check judges it as start and verify
  // will, an empty one too, as "$CONTROL_PLANE" leaves with it unset.
  if (options.serverUrl !== undefined) {
    refuseServerUrl(options.serverUrl);
  }
  const rows = await compatibilityRows(system, deployment);
  const backup =
    deployment.problems.length === 0
      ? await backupRows(system, deployment, options)
      : [];
  printRows(
    system,
    `Managed Agent upgrade check: ${deployment.installed?.version ?? '?'} -> ${deployment.manifest?.version ?? '?'}`,
    [...rows, ...backup],
  );
  const self = shellWord(
    path.join(deployment.distribution, 'bin/qwen-managed-agent-upgrade'),
  );
  // The steps this command leaves to the operator, where they fall.
  const manual = (name) => {
    const found = rows.find((each) => each.name === name);
    return found && found.status !== 'PASS' && found.fix
      ? [`${found.fix[0].toUpperCase()}${found.fix.slice(1)} (manual).`]
      : [];
  };
  const units = ['server-unit', 'harness-unit'];
  const steps = [
    'Stop new ingress and let admitted work settle (manual).',
    `${self} stop${planFlags(options, [...units, 'releases'])}`,
    `${self} backup --to <new empty directory>${planFlags(options, [...units, 'releases', 'mysqldump', 'skip-database', 'runtime-state'])}`,
    `${self} install --backup <that directory>${planFlags(options, [...units, 'releases'])}`,
    ...manual('qwen-code'),
    ...manual('harness-env'),
    ...manual('unit-files'),
    `${self} start${planFlags(options, [...units, 'server-url'])}`,
    `${self} verify --tenant <tenant> [--actor <id> --turn]${planFlags(options, [...units, 'server-url'])}, then reopen ingress (manual).`,
  ];
  system.out('');
  if (failed(rows)) {
    system.out('stop refuses until the FAIL rows pass. Then the plan is:');
  } else if (failed(backup)) {
    system.out(
      'backup refuses until the FAIL rows pass; pass them before stop. Then the plan is:',
    );
  } else {
    system.out('Plan:');
  }
  steps.forEach((step, index) => system.out(`  ${index + 1}. ${step}`));
  return failed(rows) || failed(backup) ? 1 : 0;
}

async function phaseStop(system, deployment, options) {
  refuseUnless(deployment);
  // Once this release is installed, stop is how a failed start is undone,
  // and the comparison it guards has already been made.
  if (deployment.installed?.version !== deployment.manifest.version) {
    const rows = await compatibilityRows(system, deployment);
    if (failed(rows)) {
      printRows(system, 'Managed Agent upgrade stop refused', rows);
      return 1;
    }
  }
  const { server, harness } = deployment;
  system.out(`Stopping ${server.name}`);
  runChecked(system, 'systemctl', ['stop', server.name]);
  // KillMode=process leaves the Runtime workers in the stopped unit's cgroup.
  let stopped = await showUnit(system, server.name);
  if ((await processesOf(system, stopped)).length > 0) {
    system.out(`Stopping the Runtime workers of ${server.name}`);
    runChecked(system, 'systemctl', [
      'kill',
      '--kill-whom=all',
      '-s',
      'TERM',
      server.name,
    ]);
  }
  const deadline = system.now() + options.timeout * 1000;
  let remaining = await processesOf(system, stopped);
  while (remaining.length > 0 && system.now() < deadline) {
    await system.sleep(500);
    stopped = await showUnit(system, server.name);
    remaining = await processesOf(system, stopped);
  }
  if (remaining.length > 0) {
    throw new Refusal(
      `Runtime workers still run after ${options.timeout}s (PID ${remaining.join(', ')}); stop them with systemctl kill --kill-whom=all -s KILL ${server.name} and run stop again.`,
    );
  }
  system.out(`Stopping ${harness.name}`);
  runChecked(system, 'systemctl', ['stop', harness.name]);
  system.out(
    `Stopped ${server.name}, its Runtime workers and ${harness.name}.`,
  );
  if (stopped.activeState === 'failed') {
    // A JVM stopped by SIGTERM exits 143, which a unit installed before
    // SuccessExitStatus=143 counts as a failed exit code. A stop that ends
    // a start command instead fails with the signal, whatever the status.
    system.out(
      stopped.result === 'exit-code' && stopped.execMainStatus === '143'
        ? `${server.name} shows as failed: its unit counts the exit status 143 of a stopped JVM as a failure. This release's unit template adds SuccessExitStatus=143; carry it over before start, then systemctl reset-failed ${server.name} clears the state.`
        : `${server.name} shows as failed (${stopped.result || 'no result'}, status ${stopped.execMainStatus || 'unknown'}); see journalctl -u ${server.name}. start runs it again.`,
    );
  }
  return 0;
}

async function dumpDatabase(system, deployment, options, directory) {
  const environment = deployment.serverEnvironment;
  const database = parseMysqlJdbcUrl(environment.get('SPRING_DATASOURCE_URL'));
  // Outside the backup, which the operator copies elsewhere: a killed dump
  // must not leave the password in it.
  const scratch = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-agent-upgrade-'),
  );
  const credentials = path.join(scratch, 'mysqldump.cnf');
  let handle;
  removeOnSignal.add(scratch);
  try {
    await writeFile(
      credentials,
      [
        '[client]',
        `user=${optionFileValue(environment.get('SPRING_DATASOURCE_USERNAME') ?? '')}`,
        `password=${optionFileValue(environment.get('SPRING_DATASOURCE_PASSWORD') ?? '')}`,
        `host=${optionFileValue(database.host)}`,
        `port=${database.port}`,
        '',
      ].join('\n'),
      { mode: 0o600, flag: 'wx' },
    );
    handle = await open(path.join(directory, 'database.sql'), 'wx', 0o600);
    const version = system.run(options.mysqldump, ['--version']);
    system.out(
      `Dumping ${database.database} from ${database.host}:${database.port}`,
    );
    runChecked(
      system,
      options.mysqldump,
      [
        // mysqldump reads this option only in the first position. Only this
        // file: one read after it, such as root's ~/.my.cnf, would otherwise
        // replace the service's account, password or host.
        `--defaults-file=${credentials}`,
        '--protocol=TCP',
        '--single-transaction',
        '--routines',
        '--triggers',
        '--hex-blob',
        '--no-tablespaces',
        // MariaDB's mysqldump has no such option; MySQL's otherwise writes a
        // GTID_PURGED that a restore into the same server refuses.
        ...(/MariaDB/i.test(String(version.stdout ?? ''))
          ? []
          : ['--set-gtid-purged=OFF']),
        '--databases',
        database.database,
      ],
      {
        stdio: ['ignore', handle.fd, 'pipe'],
        // MySQL reads ~/.mylogin.cnf even then, from this variable's path.
        env: {
          ...process.env,
          MYSQL_TEST_LOGIN_FILE: path.join(scratch, 'no-login-path'),
        },
      },
    );
  } finally {
    await handle?.close();
    await rm(scratch, { recursive: true, force: true });
    removeOnSignal.delete(scratch);
  }
  return 'database.sql';
}

/** What a dump is of, without credentials; a backup holds for that database only. */
function datasourceIdentity(environment) {
  const url = environment.get('SPRING_DATASOURCE_URL') ?? '';
  return (
    parseMysqlJdbcUrl(url) ?? {
      urlSha256: createHash('sha256').update(url).digest('hex'),
    }
  );
}

// Where install leaves the installed release.
function previousRelease(deployment) {
  return deployment.currentIsLink
    ? deployment.currentTarget
    : path.join(deployment.releases, deployment.installed.version);
}

/** Paths below a release root, relative to it, or undefined. */
function releasePath(deployment, file) {
  for (const root of [deployment.current, deployment.currentTarget]) {
    const relative = path.relative(root, file);
    if (
      relative &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      return relative;
    }
  }
  return undefined;
}

async function phaseBackup(system, deployment, options) {
  refuseUnless(deployment);
  // It would record this release as the one to roll back to, and the
  // database as start may have migrated it.
  if (deployment.installed?.version === deployment.manifest.version) {
    throw new Refusal(
      `${deployment.manifest.version} is already installed at ${deployment.current}; roll back with the backup install was given.`,
    );
  }
  await requireStopped(system, deployment, 'backup');
  if (!options.to) {
    throw new Refusal('backup needs --to <new empty directory>.');
  }
  const preconditions = await backupRows(system, deployment, options);
  for (const each of preconditions) {
    if (each.status === 'FAIL') {
      throw new Refusal(`${each.detail}; ${each.fix}.`);
    }
  }
  const [, stateRow] = preconditions;
  const state = stateRow.directory;
  const directory = path.resolve(options.to);
  const created = !(await exists(directory));
  if (!created && (await readdir(directory)).length > 0) {
    throw new Refusal(`${directory} is not empty; choose a new directory.`);
  }
  // Its owner could read the archives while they are written and replace
  // them before the rollback extracts them as root.
  const owner = !created && (await stat(directory)).uid;
  if (!created && owner !== system.euid()) {
    throw new Refusal(
      `${directory} belongs to uid ${owner}, not to this account; choose a new directory.`,
    );
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  // What the catch below removes, should a signal end the backup instead.
  const pending = created
    ? [directory]
    : [
        'database.sql',
        'runtime-state.tar',
        'configuration.tar',
        'release-config.tar',
        BACKUP_FILE,
      ].map((name) => path.join(directory, name));
  for (const each of pending) {
    removeOnSignal.add(each);
  }
  const files = [];
  const previous = previousRelease(deployment);
  try {
    if (options.skipDatabase) {
      system.out('Skipping the database, as --skip-database asks.');
    } else {
      files.push('database.sql');
      await dumpDatabase(system, deployment, options, directory);
    }

    if (stateRow.status === 'PASS') {
      system.out(`Archiving ${state}`);
      files.push('runtime-state.tar');
      runChecked(system, 'tar', [
        '--create',
        '--numeric-owner',
        '--file',
        path.join(directory, 'runtime-state.tar'),
        '--directory',
        state,
        '.',
      ]);
    }

    const configuration = new Set([
      ...[deployment.server, deployment.harness].flatMap((unit) => [
        ...unit.unitFiles,
        ...unit.environmentFiles.map((entry) => entry.path),
      ]),
      ...serverConfigurationFiles(deployment).files,
      ...(deployment.credentialsFile ? [deployment.credentialsFile] : []),
      path.join(deployment.currentTarget, 'config'),
    ]);
    // Files under the release go in by their path within it: after install
    // the distribution path is a link to the new release, and the old one is
    // at `previous`.
    const outside = [];
    const inside = [];
    for (const file of configuration) {
      if (!(await exists(file))) {
        continue;
      }
      // tar stores a link as a link, so what it names goes in as well: the
      // rollback then restores the content, not only the link.
      const paths = [path.resolve(file)];
      if ((await lstat(file)).isSymbolicLink()) {
        paths.push(await realpath(file));
      }
      for (const resolved of paths) {
        const relative = releasePath(deployment, resolved);
        if (relative === undefined) {
          outside.push(resolved.slice(1));
        } else {
          inside.push(relative);
        }
      }
    }
    const covered = (relative) =>
      inside.some(
        (other) =>
          other !== relative && relative.startsWith(`${other}${path.sep}`),
      );
    const release = [...new Set(inside)].filter((each) => !covered(each));
    const absolute = [...new Set(outside)];
    system.out(
      `Archiving ${absolute.length + release.length} configuration path(s)`,
    );
    for (const [name, root, members] of [
      ['configuration.tar', '/', absolute],
      ['release-config.tar', deployment.currentTarget, release],
    ]) {
      if (members.length === 0) {
        continue;
      }
      files.push(name);
      runChecked(system, 'tar', [
        '--create',
        '--numeric-owner',
        '--file',
        path.join(directory, name),
        '--directory',
        root,
        ...members,
      ]);
    }

    const record = {
      schemaVersion: 1,
      createdAt: new Date(system.now()).toISOString(),
      bootId: await system.bootId(),
      distribution: deployment.current,
      from: {
        version: deployment.installed.version,
        release: previous,
      },
      to: { version: deployment.manifest.version },
      server: {
        unit: deployment.server.name,
        activeEnter: deployment.server.activeEnter,
        inactiveEnter: deployment.server.inactiveEnter,
      },
      harness: { unit: deployment.harness.name },
      datasource: datasourceIdentity(deployment.serverEnvironment),
      database: options.skipDatabase ? 'skipped' : 'database.sql',
      runtimeState: state ?? null,
      files: [],
    };
    for (const name of files) {
      const file = path.join(directory, name);
      await chmod(file, 0o600);
      record.files.push({
        name,
        size: (await stat(file)).size,
        sha256: await sha256(file),
      });
    }
    // Written last, so a backup that stopped halfway never looks complete.
    await writeFile(
      path.join(directory, BACKUP_FILE),
      `${JSON.stringify(record, null, 2)}\n`,
      { mode: 0o600, flag: 'wx' },
    );
  } catch (error) {
    for (const name of files) {
      await rm(path.join(directory, name), { force: true });
    }
    if (created) {
      await rmdir(directory).catch(() => {});
    }
    throw error;
  } finally {
    for (const each of pending) {
      removeOnSignal.delete(each);
    }
  }
  system.out(`Backed up ${files.join(', ')} to ${directory}.`);
  if (stateRow.status !== 'PASS') {
    system.out(`No Runtime state archived: ${stateRow.detail}.`);
  }
  system.out(
    deployment.currentIsLink
      ? `The previous release stays at ${previous}.`
      : `install moves the previous release to ${previous}.`,
  );
  return 0;
}

/** Why a backup cannot stand for the deployment as it is now, or undefined. */
export async function staleBackup(system, deployment, directory) {
  let record;
  try {
    record = await readJson(path.join(directory, BACKUP_FILE));
  } catch {
    return `${directory} holds no completed backup`;
  }
  const installed = deployment.installed?.version;
  if (record.from?.version !== installed) {
    return `the backup is of ${record.from?.version}, but ${installed} is installed`;
  }
  if (record.to?.version !== deployment.manifest.version) {
    return `the backup was taken for ${record.to?.version}, not ${deployment.manifest.version}`;
  }
  // The rollback restores the old release's files to where install put it.
  if (record.from?.release !== previousRelease(deployment)) {
    return `the backup expects the previous release at ${record.from?.release}, not ${previousRelease(deployment)}; pass the --releases backup had`;
  }
  // A start since the backup could have written to the database.
  if (
    record.bootId !== (await system.bootId()) ||
    record.server?.unit !== deployment.server.name ||
    record.server?.activeEnter !== deployment.server.activeEnter ||
    record.server?.inactiveEnter !== deployment.server.inactiveEnter
  ) {
    return `${deployment.server.name} has started since the backup`;
  }
  // start migrates the database the unit names, which the dump must be of.
  if (
    JSON.stringify(record.datasource) !==
    JSON.stringify(datasourceIdentity(deployment.serverEnvironment))
  ) {
    return `SPRING_DATASOURCE_URL names another database than the backup's`;
  }
  for (const file of record.files ?? []) {
    const location = path.join(directory, file.name);
    if (
      !(await isFile(location)) ||
      (await stat(location)).size !== file.size ||
      (await sha256(location)) !== file.sha256
    ) {
      return `${file.name} in the backup changed`;
    }
  }
  return undefined;
}

async function phaseInstall(system, deployment, options) {
  refuseUnless(deployment);
  // The rename that installs the release is its last step: a second run
  // finds it done, and start comes next, not another backup.
  if (deployment.installed?.version === deployment.manifest.version) {
    throw new Refusal(
      `${deployment.manifest.version} is already installed at ${deployment.current}; run start or verify for this release.`,
    );
  }
  await requireStopped(system, deployment, 'install');
  if (!options.backup) {
    throw new Refusal('install needs --backup <directory backup wrote>.');
  }
  const stale = await staleBackup(
    system,
    deployment,
    path.resolve(options.backup),
  );
  if (stale) {
    throw new Refusal(`${stale}; run backup again.`);
  }
  const rows = await compatibilityRows(system, deployment);
  if (failed(rows)) {
    printRows(system, 'Managed Agent upgrade install refused', rows);
    return 1;
  }
  const { version } = deployment.manifest;
  const target = path.join(deployment.releases, version);
  // After the gate above: with the distribution path missing, inspect has
  // refused, so the one link that finishes the install is never removed here.
  for (const leftover of await interruptedInstallLeftovers(deployment)) {
    await rm(leftover, { recursive: true, force: true });
    system.out(`Removed ${leftover}, which an interrupted install left`);
  }
  await mkdir(deployment.releases, { recursive: true, mode: 0o755 });

  if (await exists(target)) {
    // An earlier install of this release, or the archive extracted there:
    // the same SHA256SUMS, and files that still match it, make it this build.
    const sums = await verifyChecksums(target).catch(() => ({
      listed: [],
      failed: ['SHA256SUMS'],
    }));
    if ((await realpath(target)) !== deployment.distribution) {
      const [ours, theirs] = await Promise.all(
        [deployment.distribution, target].map((root) =>
          readFile(path.join(root, 'SHA256SUMS'), 'utf8').catch(
            () => undefined,
          ),
        ),
      );
      if (theirs === undefined || theirs !== ours || sums.failed.length > 0) {
        throw new Refusal(
          `${target} exists but is not this release; remove it and run install again.`,
        );
      }
    }
    // An archive extracted there keeps the extraction's modes, which a copy
    // made here would not.
    await grantRead(target, sums.listed);
    system.out(`Using ${target}`);
  } else {
    const partial = path.join(
      deployment.releases,
      `.${version}.partial-${randomBytes(4).toString('hex')}`,
    );
    system.out(`Copying ${deployment.distribution} to ${target}`);
    removeOnSignal.add(partial);
    try {
      await cp(deployment.distribution, partial, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
        verbatimSymlinks: true,
      });
      const sums = await verifyChecksums(partial);
      if (sums.failed.length > 0) {
        throw new Refusal(
          `The copy at ${partial} does not match SHA256SUMS (${sums.failed.join(', ')}).`,
        );
      }
      await grantRead(partial, sums.listed);
      await rename(partial, target);
    } catch (error) {
      await rm(partial, { recursive: true, force: true });
      throw error;
    } finally {
      removeOnSignal.delete(partial);
    }
  }

  const config = await operatorConfigFiles(deployment.currentTarget);
  for (const name of config.files) {
    const source = path.join(deployment.currentTarget, 'config', name);
    const destination = path.join(target, 'config', name);
    if (await exists(destination)) {
      if ((await sha256(source)) !== (await sha256(destination))) {
        throw new Refusal(
          `${destination} differs from ${source}; reconcile them and run install again.`,
        );
      }
      continue;
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await copyPreserving(source, destination);
    system.out(`Copied config/${name}`);
  }

  const previous = previousRelease(deployment);
  if (!deployment.currentIsLink && (await exists(previous))) {
    throw new Refusal(
      `${previous} exists, so ${deployment.current} cannot move there.`,
    );
  }
  // The link exists before anything moves; rename() over the old link
  // swaps it in one step, and a directory leaves only between two renames.
  // A crash between them leaves the link behind, which inspect reports.
  const link = `${deployment.current}.upgrade-${randomBytes(4).toString('hex')}`;
  await symlink(target, link);
  let stranded = false;
  try {
    if (!deployment.currentIsLink) {
      system.out(`Moving ${deployment.current} to ${previous}`);
      await rename(deployment.current, previous);
    }
    try {
      await rename(link, deployment.current);
    } catch (error) {
      if (!deployment.currentIsLink) {
        try {
          await rename(previous, deployment.current);
        } catch (undo) {
          // The link is then all that says where the release went.
          stranded = true;
          throw new Refusal(
            `${link} did not replace ${deployment.current} (${error.message}), and ${previous} did not move back (${undo.message}); finish the install with mv -T ${link} ${deployment.current}, or undo it with mv -T ${previous} ${deployment.current}.`,
          );
        }
      }
      throw error;
    }
  } finally {
    if (!stranded) {
      await rm(link, { force: true });
    }
  }
  system.out(`${deployment.current} -> ${await readlink(deployment.current)}`);
  system.out(`The previous release stays at ${previous}.`);
  const wanted = deployment.manifest.compatibility?.qwenCodeVersion;
  system.out(
    `Install Qwen Code ${wanted} for the Harness now if check's qwen-code row asked for it, then run start.`,
  );
  return 0;
}

// A directory for the files one command hands to systemd, removed after it.
async function withScratch(task) {
  const scratch = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-agent-upgrade-'),
  );
  removeOnSignal.add(scratch);
  try {
    // The service account opens a file in it by name; it lists nothing.
    await chmod(scratch, 0o711);
    return await task(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
    removeOnSignal.delete(scratch);
  }
}

/**
 * systemd-run options that run a command the way the server unit runs its
 * own: as its account, in its working directory, with its environment.
 * Environment= assignments travel in a file, since every local user can read
 * a command line. `launcher` adds what the launcher exports before Java runs.
 */
async function asServerUnit(deployment, scratch, launcher = new Map()) {
  const { server } = deployment;
  const args = ['--wait', '--pipe', '--collect', '--quiet'];
  if (server.user) {
    args.push(`--uid=${server.user}`);
  }
  if (server.workingDirectory) {
    args.push(`--working-directory=${server.workingDirectory}`);
  }
  const write = async (name, entries) => {
    const file = path.join(scratch, name);
    await writeFile(file, formatEnvironmentFile(entries), { mode: 0o600 });
    return file;
  };
  // systemd applies Environment= first, then each EnvironmentFile= in turn.
  const files = [];
  if ([...server.assignments].length > 0) {
    files.push(await write('unit.env', server.assignments));
  }
  files.push(
    ...server.environmentFiles.map(
      (entry) => `${entry.optional ? '-' : ''}${entry.path}`,
    ),
  );
  if (launcher.size > 0) {
    files.push(await write('launcher.env', launcher));
  }
  return [
    ...args,
    ...files.map((file) => `--property=EnvironmentFile=${file}`),
  ];
}

/** Runs the installed launcher's preflight as the service account, with the unit's environment. */
async function preflight(system, deployment, extra) {
  return withScratch(async (scratch) => {
    const result = system.run(
      'systemd-run',
      [
        ...(await asServerUnit(deployment, scratch)),
        path.join(deployment.current, SERVER_LAUNCHER),
        '--check',
        ...extra,
      ],
      { stdio: 'inherit' },
    );
    return !result.error && result.status === 0;
  });
}

/**
 * The settings the server's configuration resolves to, read once per phase:
 * this release's jar prepares Spring's environment the way the server does,
 * run as the server unit runs it and with the launcher's default, so imports,
 * profiles, every configuration file and relaxed names count as they do
 * there. On a failure, `error` says why.
 */
async function resolvedConfiguration(system, deployment) {
  deployment.resolved ??= await resolveConfiguration(system, deployment);
  return deployment.resolved;
}

async function resolveConfiguration(system, deployment) {
  const { server } = deployment;
  const args = execStartArguments(server.execStart);
  if (!args) {
    return {
      error: `${server.name} passes arguments to ${SERVER_LAUNCHER}, which systemctl does not print exactly`,
    };
  }
  const java = which('java', deployment.serverEnvironment.get('PATH'));
  if (!java) {
    return { error: "no java on the control plane's PATH" };
  }
  // The launcher names config/application.yml unless the variable is set
  // and not empty.
  const launcher = new Map();
  const config = path.join(deployment.current, 'config/application.yml');
  if (
    !deployment.serverEnvironment.get('SPRING_CONFIG_ADDITIONAL_LOCATION') &&
    (await isFile(config))
  ) {
    launcher.set('SPRING_CONFIG_ADDITIONAL_LOCATION', `file:${config}`);
  }
  return withScratch(async (scratch) => {
    let jar;
    if (deployment.installed?.version === deployment.manifest.version) {
      jar = controlPlaneJar(deployment.currentTarget, deployment.installed);
    } else {
      // A copy the service account can read wherever the archive was extracted.
      jar = path.join(scratch, 'server.jar');
      await copyFile(
        controlPlaneJar(system.distribution, deployment.manifest),
        jar,
      );
      await chmod(jar, 0o644);
    }
    const result = system.run('systemd-run', [
      ...(await asServerUnit(deployment, scratch, launcher)),
      java,
      `-Dloader.main=${RESOLVER_MAIN}`,
      '-cp',
      jar,
      'org.springframework.boot.loader.launch.PropertiesLauncher',
      ...args,
    ]);
    const line = String(result.stdout ?? '')
      .split('\n')
      .find((each) => each.startsWith(RESOLVED_PREFIX));
    if (result.error || result.status !== 0 || !line) {
      const stderr = String(result.stderr ?? '')
        .trim()
        .split('\n');
      return {
        error:
          result.error?.message ??
          (stderr.find((each) => each.startsWith('cannot resolve')) ||
            stderr[0] ||
            `exit ${result.status}`),
      };
    }
    try {
      return JSON.parse(line.slice(RESOLVED_PREFIX.length));
    } catch {
      return { error: `unreadable output: ${line}` };
    }
  });
}

/**
 * Where start and verify reach the control plane, its health endpoint and the
 * Harness: the listeners the server's configuration resolves to, with the
 * control plane at --server-url when that is given. When the configuration
 * does not resolve, the URLs server.env names, and a line that says so. A
 * listener without a fixed port, or at a URL fetch refuses, is refused before
 * anything runs. verify, which does not reach the Harness, passes
 * `reachesHarness: false`, and then leaves the configuration alone when
 * --server-url names the control plane.
 */
async function listeners(
  system,
  deployment,
  options,
  { reachesHarness = true, readsApi = false } = {},
) {
  let urls = {};
  const named = options.serverUrl !== undefined;
  if (reachesHarness || !named) {
    const resolved = await resolvedConfiguration(system, deployment);
    if (resolved.error) {
      const environment = deployment.serverEnvironment;
      const server = serverBaseUrl(environment);
      urls = {
        server,
        health: `${server}/actuator/health`,
        harness:
          environment.get('QWEN_MANAGED_AGENT_HARNESS_BASE_URL') ??
          'http://127.0.0.1:4170',
      };
      system.out(
        `Cannot resolve the server's listeners: ${resolved.error}; ${named ? 'using the Harness URL server.env names' : 'using the URLs server.env names, or pass --server-url'}.`,
      );
    } else {
      urls = {
        server: resolved.serverUrl,
        health: resolved.healthUrl,
        harness: resolved.harnessBaseUrl,
        // 'false' when the server would refuse the Harness URL, 'skip' when
        // it does not read it.
        harnessOrigin: resolved.harnessOrigin,
      };
    }
  }
  if (named) {
    refuseServerUrl(options.serverUrl);
    urls.server = options.serverUrl;
    urls.health = `${options.serverUrl}/actuator/health`;
  }
  // A phase is refused only over a URL it dials: both probe the health
  // endpoint, and only verify --tenant reads the API.
  const dialled = [
    ...(readsApi ? [['the control plane', urls.server]] : []),
    ['the health endpoint', urls.health],
  ];
  const serves = 'a URL that serves the API and /actuator/health';
  for (const [name, url] of dialled) {
    if (!url) {
      throw new Refusal(
        `The server's configuration gives ${name} no fixed port: 0 picks one at start, and a negative one opens none. Pass --server-url <${serves}>.`,
      );
    }
  }
  // fetch would fail on each probe until the timeout, so say why up front.
  // --server-url has been judged already.
  for (const [name, url] of dialled) {
    const refusal = fetchRefusal(url);
    if (refusal) {
      throw new Refusal(
        `The server's configuration puts ${name} at ${quoted(withoutCredentials(url))}, which ${refusal}. Bind it where fetch can reach it, or pass --server-url <${serves}>.`,
      );
    }
  }
  return urls;
}

/**
 * Refuses a --server-url no phase can dial as given, as check does for the
 * later phases it prints. Past fetchRefusal the URL parser reads no user
 * information, so a ? or # starts a query or a fragment, which would take in
 * the paths appended to the URL: http://proxy.test/?a probes
 * /?a/actuator/health, and fetch drops a fragment with the path after it.
 * An @ left after that can be the rest of a password that starts with
 * digits, as in https://svc:12/s3cret@cp.example.com, which the parser reads
 * as host svc and port 12: dialling it would reach the wrong host, and
 * naming it would print the password. Such an @ cannot be told from one a
 * path holds, which the operator writes as %40.
 */
function refuseServerUrl(serverUrl) {
  // The value itself first: https:, which --server-url "https://$HOST"
  // leaves with HOST unset, is no URL, though https:/actuator/health is one,
  // of host actuator.
  const reason =
    fetchRefusal(serverUrl) ??
    fetchRefusal(`${serverUrl}/actuator/health`) ??
    (/[?#]/.test(serverUrl)
      ? 'carries a query or a fragment, where the /actuator/health and API paths appended to it would land'
      : serverUrl.includes('@')
        ? 'carries an @, as a user name or password would before its host; write an @ in a path as %40'
        : undefined);
  if (reason) {
    throw new Refusal(
      `--server-url ${quoted(withoutCredentials(serverUrl))} ${reason}.`,
    );
  }
}

/**
 * Whether a unit start started has exited since `started`, how it showed
 * right after the start: it failed, waits to be run again, which the shipped
 * units' Restart=on-failure does instead of failing, or was run again. The
 * restarts count from that start, so a counter it did not reset is no exit.
 */
function exitedSinceStart(unit, started) {
  return (
    unit.activeState === 'failed' ||
    unit.subState === 'auto-restart' ||
    unit.restarts > started.restarts
  );
}

// The probe's own answer, or undefined once the deadline passes.
async function waitFor(system, deadline, probe) {
  for (;;) {
    const outcome = await probe(Math.max(deadline - system.now(), 1));
    if (outcome !== undefined) {
      return outcome;
    }
    if (system.now() >= deadline) {
      return undefined;
    }
    await system.sleep(1000);
  }
}

// One probe of a polling loop waits at most this long, so a listener that
// never answers cannot hold the loop past its --timeout; a request made once
// waits for the whole budget.
const PROBE_TIMEOUT_MS = 5000;

// Endpoint text stops at this many code points.
const PRINTABLE_LIMIT = 200;

// Endpoint-supplied text — a health body's status, a fetch error's message —
// is interpolated into single-line terminal reports. Neutralize control bytes
// so a queryable endpoint cannot drive the terminal that reports it: moving
// the cursor to repaint a FAIL verdict as PASS, splitting a row with a newline,
// or writing the clipboard through OSC-52. Replacing every C0 control, DEL and
// C1 byte with U+FFFD breaks the escape introducer (ESC) and keeps the row on
// one line, while leaving the readable text intact.
function printable(text) {
  let shown = text;
  if (typeof text !== 'string') {
    // A JSON value that is no string prints as its JSON: String() throws on
    // an object whose own toString is no function, as {"toString":1} has,
    // and JSON.stringify() on one nested deeper than its stack.
    try {
      shown = JSON.stringify(text) ?? String(text);
    } catch {
      shown = '[unprintable]';
    }
  }
  // Nor can an endpoint scroll the report away: the text stops at
  // PRINTABLE_LIMIT code points. One pass counts them and keeps the head, so
  // a status of many megabytes costs no copy of itself; each control byte is
  // one code point, as its replacement is, so the count is the shown text's.
  let head = '';
  let points = 0;
  for (const point of shown) {
    if (points < PRINTABLE_LIMIT) {
      head += point;
    }
    points += 1;
  }
  // eslint-disable-next-line no-control-regex -- matching control bytes is the point
  const flat = head.replace(/[\u0000-\u001F\u007F-\u009F]/g, '\uFFFD');
  return points > PRINTABLE_LIMIT ? `${flat}… (${points} characters)` : flat;
}

/** A URL as a report prints it: user information masked, controls neutralized. */
function shown(url) {
  return printable(withoutCredentials(url));
}

// A value a refusal or a row quotes, as JSON, which escapes C0 controls but
// not DEL or C1 bytes, such as the CSI introducer U+009B: printable() takes
// those, and bounds the text.
function quoted(value) {
  return printable(JSON.stringify(value));
}

// Why fetch rejected: fetch itself words every failure as "fetch failed", and
// the cause says why, or, for a connection refused on each address of a name,
// only its code.
function fetchFailure(error) {
  return printable(error.cause?.message || error.cause?.code || error.message);
}

/**
 * Whether the health endpoint reports UP, and what it answered when it does
 * not: its status, or why fetch failed, which fetch itself words only as
 * "fetch failed"; and whether the probe ran out of its time.
 */
async function health(system, url, budgetMs, capMs = PROBE_TIMEOUT_MS) {
  let response;
  try {
    response = await system.fetch(url, {
      signal: AbortSignal.timeout(Math.min(budgetMs, capMs)),
    });
  } catch (error) {
    return {
      up: false,
      answer: fetchFailure(error),
      // How fetch rejects once the timeout signal fires.
      timedOut: error.name === 'TimeoutError',
    };
  }
  const status = `HTTP ${response.status}`;
  let body;
  try {
    body = await response.json();
  } catch (error) {
    // A proxy's error page is no JSON, and its status says enough.
    return {
      up: false,
      answer: response.ok ? `${status}, ${printable(error.message)}` : status,
      // The signal ends a body that stalls after its headers as well.
      timedOut: error.name === 'TimeoutError',
    };
  }
  // Any status the body carries is shown, 0, false or an empty string too,
  // which a test of its truth would drop; an empty one shows as its JSON, so
  // the row does not end in a bare "status". A null one, like none, names
  // nothing.
  const answered = body?.status ?? undefined;
  return response.ok && answered === 'UP'
    ? { up: true }
    : {
        up: false,
        answer:
          answered === undefined
            ? status
            : `${status}, status ${answered === '' ? '""' : printable(answered)}`,
      };
}

// What a Harness base URL shows that the server's Harness connector refuses:
// a user name or password, a query or a fragment, or an @ in an authority
// that java.net.URI reads, which takes // right after the scheme and ends at
// a /, ? or #. Each is a reason the server gives too; none predicts how the
// JVM reads the rest.
function harnessUrlReason(text, url) {
  if (url.username || url.password) {
    return 'carries a user name or password';
  }
  if (/[?#]/.test(text)) {
    return 'carries a query or a fragment';
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#\\]*@/.test(text)) {
    return 'carries an @ before its host';
  }
  return undefined;
}

// The Harness base URLs start takes when the server gives no verdict: an
// http(s) URL whose authority is a host name as java.net.URI reads one, labels
// of letters, digits and inner hyphens whose last starts with a letter unless
// it is the only one, with or without the final dot of a fully qualified name,
// a dotted-quad IPv4 address or a bracketed IPv6 address, which may end in an
// IPv4 one, as ::ffff:127.0.0.1 does, and an optional port, which may be empty,
// and whose path holds only the characters a URI path may, untrimmed, a % only
// as the start of an escape. It is narrower than the server's rule, never
// wider, by the hosts the URL parser fetch uses reads as another address: a
// name of one label that it reads as a number, of digits, as 1234 is 0.0.4.210,
// or of 0x and hex digits, and an octet with a leading zero, which it reads as
// octal, as 010.0.0.1 is 8.0.0.1.
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
const NAME = [
  `(?:${LABEL}\\.)*[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?\\.?`,
  `(?!(?:[0-9]+|0x[0-9a-f]*)\\.?(?::|/|$))[0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\\.?`,
].join('|');
const OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])';
const IPV4 = `${OCTET}(?:\\.${OCTET}){3}`;
const H16 = '[0-9A-Fa-f]{1,4}';
const IPV6 = [
  `(?:${H16}:){7}${H16}`,
  `(?:${H16}:){1,7}:`,
  ...[1, 2, 3, 4, 5, 6].map(
    (tail) => `(?:${H16}:){1,${7 - tail}}(?::${H16}){1,${tail}}`,
  ),
  `:(?::${H16}){1,7}`,
  '::',
  // The last 32 bits as an IPv4 address, after six groups or fewer around a ::.
  `(?:${H16}:){6}${IPV4}`,
  `::(?:${H16}:){0,5}${IPV4}`,
  ...[1, 2, 3, 4, 5].map(
    (head) => `(?:${H16}:){${head}}:(?:${H16}:){0,${5 - head}}${IPV4}`,
  ),
].join('|');
const PLAIN_HTTP_URL = new RegExp(
  `^https?://(?:${NAME}|${IPV4}|\\[(?:${IPV6})\\])(?::[0-9]{0,5})?(?:/(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9\\-._~!$&'()*+,;=:@/])*)?$`,
  'i',
);

async function phaseStart(system, deployment, options) {
  refuseUnless(deployment);
  requireInstalled(deployment);
  const { server, harness } = deployment;
  if (!['inactive', 'failed'].includes(server.activeState)) {
    throw new Refusal(
      `${server.name} already runs; run verify, or run stop to start it again.`,
    );
  }
  const environment = harnessEnvironmentRow(deployment);
  if (environment.status !== 'PASS') {
    throw new Refusal(
      `${environment.detail}; ${environment.fix.replace(/^after backup, /, '')}.`,
    );
  }
  const workers = await processesOf(system, server);
  if (workers.length > 0) {
    throw new Refusal(
      `Runtime workers of ${server.name} still run (PID ${workers.join(', ')}); run stop first.`,
    );
  }
  const urls = await listeners(system, deployment, options);
  const harnessUrl = URL.canParse(urls.harness)
    ? new URL(urls.harness)
    : undefined;
  // start waits for the Harness at this URL, so it takes only an http(s) URL,
  // which has a host: an opaque value such as proxy.test:8443 names none to
  // wait on. A value that does not parse gets fetchRefusal's reason, which
  // names an IPv6 zone as --server-url's refusal does.
  // Past those, the server's verdict, which the resolver passes on: its
  // Harness connector takes only an http(s) URL with a host and without user
  // information, a query or a fragment, read untrimmed as java.net.URI reads
  // it. The preflight fails any other after the Harness restarts, and a
  // pool, whose row the preflight skips, drops each member over it. 'true'
  // and 'skip', for a disabled Harness that nothing reads, ask nothing more;
  // 'false' refuses, with the reason when the value shows it.
  // Without a verdict, as when the configuration did not resolve, start
  // takes only a plain http(s) URL, a rule of its own, narrower than the
  // server's: a disabled Harness's value may then be refused for nothing,
  // which costs an edit, where letting it through could start a pool that
  // accepts no Session. The preflight judges the rest, such as reachability.
  const reason = harnessUrl && harnessUrlReason(urls.harness, harnessUrl);
  const unusable = !harnessUrl
    ? fetchRefusal(urls.harness)
    : !['http:', 'https:'].includes(harnessUrl.protocol)
      ? 'is not an http or https URL'
      : ['true', 'skip'].includes(urls.harnessOrigin)
        ? undefined
        : urls.harnessOrigin === 'false'
          ? (reason ??
            'the server does not take as an http or https base URL, reading it untrimmed as java.net.URI does')
          : (reason ??
            fetchRefusal(urls.harness) ??
            (PLAIN_HTTP_URL.test(urls.harness)
              ? undefined
              : 'is not a plain http or https URL, a host java.net.URI and fetch read alike with a port of up to five digits and a path of URI characters, which is all start takes while the configuration does not resolve'));
  if (unusable) {
    throw new Refusal(
      `The control plane reaches ${harness.name} at ${quoted(withoutCredentials(urls.harness))}, which ${unusable}; correct qwen.managed-agent.harness.base-url.`,
    );
  }

  // An earlier start that the preflight stopped left the Harness running,
  // and systemctl start would leave it as it was: restart it, so it reads
  // what was fixed since.
  if (['inactive', 'failed'].includes(harness.activeState)) {
    system.out(`Starting ${harness.name}`);
    runChecked(system, 'systemctl', ['start', harness.name]);
  } else {
    system.out(
      `Restarting ${harness.name}, which an earlier start left running`,
    );
    runChecked(system, 'systemctl', ['restart', harness.name]);
  }
  const harnessStarted = await showUnit(system, harness.name);
  const harnessPort =
    Number(harnessUrl.port) || (harnessUrl.protocol === 'https:' ? 443 : 80);
  const harnessHost = harnessUrl.hostname.replace(/^\[|\]$/g, '');
  const listening = await waitFor(
    system,
    system.now() + options.timeout * 1000,
    async () => {
      if (
        exitedSinceStart(await showUnit(system, harness.name), harnessStarted)
      ) {
        return false;
      }
      return (await system.connect(harnessHost, harnessPort))
        ? true
        : undefined;
    },
  );
  if (listening === false) {
    throw new Refusal(
      `${harness.name} exited before it listened on ${harnessUrl.host}; see journalctl -u ${harness.name}, then run start again.`,
    );
  }
  if (!listening) {
    throw new Refusal(
      `${harness.name} is not listening on ${harnessUrl.host} after ${options.timeout}s; see journalctl -u ${harness.name}.`,
    );
  }

  system.out(`Running ${SERVER_LAUNCHER} --check as ${server.user || 'root'}`);
  if (!(await preflight(system, deployment, []))) {
    throw new Refusal(
      `The preflight failed, so ${server.name} stays stopped; fix its FAIL rows and run start again.`,
    );
  }

  system.out(`Starting ${server.name}`);
  runChecked(system, 'systemctl', ['start', server.name]);
  const serverStarted = await showUnit(system, server.name);
  let answer;
  const healthy = await waitFor(
    system,
    system.now() + options.timeout * 1000,
    async (budget) => {
      if (
        exitedSinceStart(await showUnit(system, server.name), serverStarted)
      ) {
        return false;
      }
      const probe = await health(system, urls.health, budget);
      // A probe the deadline cut short, as it cuts the last one to 1 ms, can
      // time out before any endpoint answers; it does not replace what an
      // earlier probe was told. One whose own 5 s ran out before the
      // deadline can, and so can any other failure.
      if (!(probe.timedOut && budget < PROBE_TIMEOUT_MS && answer)) {
        answer = probe.answer;
      }
      return probe.up ? true : undefined;
    },
  );
  if (healthy === false) {
    // Ends the restarts systemd would go on with, so start can run again.
    runChecked(system, 'systemctl', ['stop', server.name]);
    throw new Refusal(
      `${server.name} exited before it reported UP at ${shown(urls.health)}, and is stopped now; see journalctl -u ${server.name}, then run start again.`,
    );
  }
  if (!healthy) {
    // Left running: the journal may show a start that is merely slow.
    throw new Refusal(
      `${server.name} did not report UP at ${shown(urls.health)} within ${options.timeout}s${answer ? ` (the last answer: ${answer})` : ''} and keeps running; see journalctl -u ${server.name}, then run verify, or run stop to start it again.`,
    );
  }
  system.out(
    `${server.name} is UP at ${shown(urls.health)}${urls.server ? `; its API is at ${shown(urls.server)}` : ''}. Run verify before reopening ingress.`,
  );
  return 0;
}

class ApiError extends Error {
  constructor(message, transient) {
    super(message);
    // A dropped connection, a timeout or a 5xx, which a later poll may pass.
    this.transient = transient;
  }
}

/**
 * One API request within the client's deadline, and at most `capMs`.
 * `client` holds the base URL, the tenant, the actor header to send if any,
 * and the deadline.
 */
async function api(system, client, route, init = {}, capMs = Infinity) {
  // A route can carry an id the API returned, as long as the API made it.
  const label = `${init.method ?? 'GET'} ${printable(route)}`;
  let response;
  try {
    response = await system.fetch(`${client.baseUrl}${route}`, {
      ...init,
      signal: AbortSignal.timeout(
        Math.min(Math.max(client.deadline - system.now(), 1), capMs),
      ),
      headers: {
        'X-Qwen-Tenant-Id': client.tenant,
        ...(client.actor ? { [client.actor.header]: client.actor.id } : {}),
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
  } catch (error) {
    throw new ApiError(`${label}: ${fetchFailure(error)}`, true);
  }
  let body;
  try {
    body = await response.json();
  } catch (error) {
    // A body cut off or garbled after a success status is a failed read, not
    // an empty answer; a poll may pass it. An error answer keeps its status.
    if (response.ok) {
      throw new ApiError(
        `${label}: ${response.status} with an unreadable body (${printable(error.message)})`,
        true,
      );
    }
  }
  if (!response.ok) {
    const reason = body?.error?.message ?? body?.message ?? response.statusText;
    throw new ApiError(
      `${label}: ${response.status} ${printable(reason)}`,
      response.status >= 500,
    );
  }
  return body;
}

// The route of a Session the API answered, which only a string id names:
// encodeURIComponent() coerces any other, and coercing a JSON object or array
// calls its toString or joins it, which throws on {"toString":1} or on one
// nested deeper than the stack, before printable() could say what came back.
function sessionRoute(session) {
  if (typeof session?.id !== 'string') {
    // An entry that is no object, or that has no id, is shown as it came.
    const shown =
      session !== null && typeof session === 'object' && 'id' in session
        ? session.id
        : session;
    throw new Error(
      `the API answered a Session without a string id (${printable(shown)})`,
    );
  }
  // fetch resolves a dot segment, so "." or ".." would read another route,
  // and an empty id would read the list. A lone surrogate has no UTF-8 to
  // percent-encode, so encodeURIComponent() would throw "URI malformed".
  if (['', '.', '..'].includes(session.id) || !session.id.isWellFormed()) {
    throw new Error(
      `the API answered a Session whose id ${quoted(session.id)} names no route`,
    );
  }
  return `/v1/agents/sessions/${encodeURIComponent(session.id)}`;
}

// The list a page of the API answered, which every page carries in its data.
// Any other value is no list to read: iterating it would throw, or walk a
// string's characters, its length would be any value it chose, and a page
// without one would read as an empty list.
function listed(page, route) {
  if (Array.isArray(page?.data)) {
    return page.data;
  }
  const shown =
    page !== null && typeof page === 'object' && 'data' in page
      ? page.data
      : page;
  throw new Error(
    `GET ${printable(route)} answered no data list (${printable(shown)})`,
  );
}

async function sessionRow(system, client) {
  try {
    const route = '/v1/agents/sessions?limit=1';
    const [session] = listed(await api(system, client, route), route);
    if (session === undefined) {
      // Without an actor the API lists only Sessions outside Workspaces.
      return client.actor
        ? row(
            'session',
            'WARN',
            `actor ${client.actor.id} reads no Session of tenant ${client.tenant}`,
            'pass a tenant and actor that have one',
          )
        : row(
            'session',
            'WARN',
            `tenant ${client.tenant} has no Session that a request without an actor reads`,
            'pass --actor <id> to read Workspace Sessions as one of their readers',
          );
    }
    const read = sessionRoute(session);
    await api(system, client, read);
    const items = `${read}/items?limit=20`;
    const count = listed(await api(system, client, items), items).length;
    return row(
      'session',
      'PASS',
      `read Session ${printable(session.id)} and ${count} item(s)`,
    );
  } catch (error) {
    return row('session', 'FAIL', error.message);
  }
}

// Reads the events of a Session a verify row created, moving `cursor` forward
// as a page is read. `lastError` keeps the last transient poll failure of a
// Turn still waiting for its terminal event.
function streamEvents() {
  return {
    lastError: undefined,
    read(events, cursor) {
      let terminal;
      for (const event of events) {
        // A sequence moves the cursor only as a whole number, or the digits
        // of one: Number() coerces any other value as encodeURIComponent()
        // would, and reads "Infinity", "0x10" or " 4 " as numbers.
        const sequence =
          typeof event?.sequence === 'string' && /^\d+$/.test(event.sequence)
            ? Number(event.sequence)
            : event?.sequence;
        if (Number.isSafeInteger(sequence) && sequence > cursor.current) {
          cursor.current = sequence;
        }
        // As the API sends it: a "false" is no end.
        if (terminal === undefined && event?.terminal === true) {
          terminal = event;
        }
      }
      return terminal;
    },
  };
}

async function turnRow(system, client, timeout) {
  let session;
  try {
    session = await api(system, client, '/v1/agents/sessions', {
      method: 'POST',
      headers: {
        'Idempotency-Key': `upgrade-verify-${randomBytes(8).toString('hex')}`,
      },
      body: JSON.stringify({
        agent_id: 'qwen-code',
        metadata: { title: 'qwen-managed-agent-upgrade verify' },
        input: [{ type: 'input_text', text: 'Reply with the single word OK.' }],
      }),
    });
    const route = sessionRoute(session);
    const stream = streamEvents();
    const cursor = { current: 0 };
    const terminal = await waitFor(system, client.deadline, async () => {
      let page;
      try {
        page = await api(
          system,
          client,
          `${route}/events?after=${cursor.current}&limit=100`,
          {},
          PROBE_TIMEOUT_MS,
        );
      } catch (error) {
        // A restarted Harness's 503 or a proxy's 502 passes; a 4xx does not.
        if (!error.transient) {
          throw error;
        }
        stream.lastError = error;
        return undefined;
      }
      stream.lastError = undefined;
      return stream.read(listed(page, `${route}/events`), cursor);
    });
    if (!terminal) {
      return row(
        'turn',
        'FAIL',
        `Session ${printable(session.id)}: no terminal event within ${timeout}s${stream.lastError ? `; the last poll failed: ${stream.lastError.message}` : ''}`,
      );
    }
    const ended = `Session ${printable(session.id)} ended with ${printable(terminal.type)}`;
    // Only a string type names an outcome: matching coerces any other value,
    // as encodeURIComponent() would, and none of them names a success.
    return typeof terminal.type !== 'string' ||
      /fail|error|cancel/i.test(terminal.type)
      ? row('turn', 'FAIL', ended)
      : row('turn', 'PASS', `${ended}; archive it when done`);
  } catch (error) {
    return row(
      'turn',
      'FAIL',
      `${typeof session?.id === 'string' ? `Session ${printable(session.id)}: ` : ''}${error.message}`,
    );
  }
}

async function phaseVerify(system, deployment, options) {
  refuseUnless(deployment);
  requireInstalled(deployment);
  const { server, harness } = deployment;
  const down = [server, harness].filter(
    (unit) => unit.activeState !== 'active',
  );
  if (down.length > 0) {
    throw new Refusal(
      `${down.map((unit) => unit.name).join(' and ')} not running; run start first.`,
    );
  }
  // Whether the session row reads the API comes first, from the resolver run
  // the listeners take too: the API URL is checked only when it is read.
  const ingress = 'read a Session through the ingress';
  const resolved = options.tenant
    ? await resolvedConfiguration(system, deployment)
    : undefined;
  let unread;
  if (!options.tenant) {
    unread = row(
      'session',
      'SKIP',
      'no --tenant',
      'pass --tenant <id> to read an existing Session',
    );
  } else if (resolved.error) {
    unread = row(
      'session',
      'SKIP',
      `cannot resolve the API's auth mode: ${resolved.error}`,
      ingress,
    );
  } else if (resolved.authMode !== 'open') {
    unread = row(
      'session',
      'SKIP',
      resolved.authMode === 'signed'
        ? 'the API takes signed requests only'
        : `the API's auth mode is ${resolved.authMode}`,
      ingress,
    );
  } else if (options.actor && !resolved.trustedActorHeader) {
    unread = row(
      'session',
      'FAIL',
      '--actor needs a trusted actor header, which the server does not name',
      `set QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER, or omit ${options.turn ? '--actor and --turn' : '--actor'}`,
    );
  }
  const urls = await listeners(system, deployment, options, {
    reachesHarness: false,
    readsApi: !unread,
  });
  const rows = [];
  system.out(
    `Running ${SERVER_LAUNCHER} --check --online as ${server.user || 'root'}`,
  );
  rows.push(
    (await preflight(system, deployment, ['--online']))
      ? row('preflight', 'PASS', '--check --online passed')
      : row(
          'preflight',
          'FAIL',
          '--check --online failed',
          'read its FAIL rows above',
        ),
  );
  const budget = options.timeout * 1000;
  // start has waited for UP already, so one probe that may take the whole
  // budget tells a slow answer from a wrong one.
  const probe = await health(system, urls.health, budget, budget);
  rows.push(
    probe.up
      ? row('health', 'PASS', `${shown(urls.health)} is UP`)
      : row(
          'health',
          'FAIL',
          `${shown(urls.health)} is not UP: ${probe.answer}`,
        ),
  );
  if (unread) {
    rows.push(unread);
  } else {
    const client = {
      baseUrl: urls.server,
      tenant: options.tenant,
      actor: options.actor && {
        header: resolved.trustedActorHeader,
        id: options.actor,
      },
      deadline: system.now() + budget,
    };
    rows.push(await sessionRow(system, client));
    if (options.turn && !options.actor) {
      // A new Session outside a Workspace belongs to its creating actor, so a
      // create with none is refused; say so instead of failing the Turn.
      rows.push(
        row(
          'turn',
          'SKIP',
          'no Turn without --actor',
          'pass --actor <id> --turn',
        ),
      );
    } else if (options.turn) {
      rows.push(await turnRow(system, client, options.timeout));
    }
  }
  if (options.turn && !rows.some((each) => each.name === 'turn')) {
    rows.push(
      row(
        'turn',
        'SKIP',
        'no Turn without the Session read above',
        'run a Turn through the ingress',
      ),
    );
  }
  printRows(
    system,
    `Managed Agent upgrade verify: ${deployment.manifest.version}`,
    rows,
  );
  return failed(rows) ? 1 : 0;
}

const RUNNERS = {
  check: phaseCheck,
  stop: phaseStop,
  backup: phaseBackup,
  install: phaseInstall,
  start: phaseStart,
  verify: phaseVerify,
};

export async function runUpgrade(argv, system = createSystem()) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'server-unit': { type: 'string', default: SERVER_UNIT },
        'harness-unit': { type: 'string', default: HARNESS_UNIT },
        releases: { type: 'string' },
        to: { type: 'string' },
        backup: { type: 'string' },
        mysqldump: { type: 'string', default: 'mysqldump' },
        'skip-database': { type: 'boolean', default: false },
        'runtime-state': { type: 'string' },
        'server-url': { type: 'string' },
        timeout: { type: 'string' },
        tenant: { type: 'string' },
        actor: { type: 'string' },
        turn: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    system.err(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [phase] = positionals;
  if (values.help || positionals.length !== 1 || !PHASES.includes(phase)) {
    (values.help ? system.out : system.err)(USAGE);
    return values.help ? 0 : 2;
  }
  const timeout =
    values.timeout === undefined
      ? DEFAULT_TIMEOUT_SECONDS[phase]
      : Number(values.timeout);
  if (
    values.timeout !== undefined &&
    !(Number.isInteger(timeout) && timeout > 0)
  ) {
    system.err('--timeout takes a positive number of seconds.');
    return 2;
  }
  if ((values.turn || values.actor) && !values.tenant) {
    system.err(`--${values.turn ? 'turn' : 'actor'} needs --tenant.`);
    return 2;
  }
  if (values.turn && !values.actor?.trim()) {
    system.err('--turn needs --actor <id> to create a Session.');
    return 2;
  }
  const options = {
    serverUnit: values['server-unit'],
    harnessUnit: values['harness-unit'],
    releases: values.releases && path.resolve(values.releases),
    to: values.to,
    backup: values.backup,
    mysqldump: values.mysqldump,
    skipDatabase: values['skip-database'],
    runtimeState:
      values['runtime-state'] === 'none'
        ? 'none'
        : values['runtime-state'] && path.resolve(values['runtime-state']),
    serverUrl: values['server-url']?.replace(/\/+$/, ''),
    timeout,
    tenant: values.tenant,
    actor: values.actor,
    turn: values.turn,
  };
  const stopHandling = system.onSignal((name) => {
    const lines = [];
    for (const file of removeOnSignal) {
      // One that cannot go must not keep the rest, or the exit, from happening.
      try {
        rmSync(file, { recursive: true, force: true });
      } catch (error) {
        lines.push(`${file} is left: ${error.message}`);
      }
    }
    lines.push(`${phase} stopped by ${name}`);
    try {
      for (const line of lines) {
        system.err(line);
      }
    } catch {
      // A hung-up terminal.
    }
  });
  try {
    requireRoot(system);
    const deployment = await inspect(system, options);
    return await RUNNERS[phase](system, deployment, options);
  } catch (error) {
    if (error instanceof Refusal) {
      system.err(`${phase} refused: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    stopHandling();
  }
}

function invokedAsMain() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (invokedAsMain()) {
  runUpgrade(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
