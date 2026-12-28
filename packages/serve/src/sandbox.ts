/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { exec, execSync, spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { quote, parse } from 'shell-quote';
import {
  getUserSettingsDir,
  SETTINGS_DIRECTORY_NAME,
} from '@qwen-code/settings/config/settings.js';
import { promisify } from 'node:util';
import type {
  Config,
  SandboxConfig,
} from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';
import { FatalSandboxError } from '@qwen-code/qwen-code-core/utils/errors.js';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import { MODEL_CATALOG_ENV } from '@qwen-code/qwen-code-core/models/model-catalog.js';
import {
  MODEL_CATALOG_REFRESH_ENV,
  MODEL_CATALOG_URL_ENV,
} from '@qwen-code/qwen-code-core/models/model-catalog-refresh.js';
import { BWRAP_MIGRATION_MESSAGE } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import { randomBytes } from 'node:crypto';
import { writeStderrLine } from './support/utils/stdioHelpers.js';
import { parseSandboxImageName } from './support/utils/sandboxImageName.js';
import { isContainerPathWithinWorkdir } from './support/utils/sandbox-path.js';
import { parseSandboxMountSpec } from './support/utils/sandboxMounts.js';
import {
  CUSTOM_SANDBOX_IMAGE_ENV_VAR,
  HOST_UPDATE_RELAUNCH_ENV_VAR,
  SEATBELT_PARENT_PID_ENV_VAR,
  SKIP_UPDATE_CHECK_ENV_VAR,
} from './support/utils/process-env-vars.js';
import {
  QWEN_CODE_DESKTOP_ENV,
  QWEN_CODE_MANAGED_RUNTIME_ENV,
  QWEN_CODE_SERVE_ENV,
} from '@qwen-code/settings/config/acp-channel-fallback.js';

const execAsync = promisify(exec);

function getContainerPath(hostPath: string): string {
  if (os.platform() !== 'win32') {
    return hostPath;
  }

  const withForwardSlashes = hostPath.replace(/\\/g, '/');
  const match = withForwardSlashes.match(/^([A-Z]):\/(.*)/i);
  if (match) {
    return `/${match[1].toLowerCase()}/${match[2]}`;
  }
  return hostPath;
}

function ensureDirectoryAndGetRealPath(dir: string): string {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return fs.realpathSync(dir);
}

const LOCAL_DEV_SANDBOX_IMAGE_NAME = 'qwen-code-sandbox';
const SANDBOX_NETWORK_NAME = 'qwen-code-sandbox';
const SANDBOX_PROXY_NAME = 'qwen-code-sandbox-proxy';
/**
 * Exported so the colocation tripwire in `sandbox.test.ts` can iterate every
 * builtin profile by construction instead of pinning a hand-copied snapshot
 * that silently stops at the list as written.
 */
export const BUILTIN_SEATBELT_PROFILES = [
  'permissive-open',
  'permissive-closed',
  'permissive-proxied',
  'restrictive-open',
  'restrictive-closed',
  'restrictive-proxied',
];

export function getSandboxPassthroughEnvArgs(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return [
    'QWEN_DEBUG_LOG_FILE',
    'QWEN_CODE_LEGACY_MCP_BLOCKING',
    MODEL_CATALOG_ENV,
    MODEL_CATALOG_REFRESH_ENV,
    MODEL_CATALOG_URL_ENV,
    SKIP_UPDATE_CHECK_ENV_VAR,
    CUSTOM_SANDBOX_IMAGE_ENV_VAR,
    HOST_UPDATE_RELAUNCH_ENV_VAR,
    QWEN_CODE_SERVE_ENV,
    QWEN_CODE_DESKTOP_ENV,
    QWEN_CODE_MANAGED_RUNTIME_ENV,
    // Workflow enablement is an operator decision; the inner CLI would
    // otherwise read only the mounted settings and ignore the exported switch.
    'QWEN_CODE_ENABLE_WORKFLOWS',
    'QWEN_CODE_DISABLE_WORKFLOWS',
    // Same precedent for the streaming tool dispatch switch: the documented
    // env force on/off must reach the inner CLI, not be shadowed by the
    // mounted settings.
    'QWEN_CODE_ENABLE_STREAMING_TOOL_DISPATCH',
    // Otherwise the container writes project memory to the global memory dir.
    'QWEN_CODE_MEMORY_LOCAL',
  ].flatMap((envVar) =>
    env[envVar] === undefined ? [] : ['--env', `${envVar}=${env[envVar]}`],
  );
}

export function resolveSeatbeltProfileFile(
  profile: string,
  importMetaUrl = import.meta.url,
): string {
  if (!BUILTIN_SEATBELT_PROFILES.includes(profile)) {
    return path.join(SETTINGS_DIRECTORY_NAME, `sandbox-macos-${profile}.sb`);
  }

  return path.join(
    resolveBundleDir(importMetaUrl),
    `sandbox-macos-${profile}.sb`,
  );
}

/**
 * Determines whether the sandbox container should be run with the current user's UID and GID.
 * This is often necessary on Linux systems when using rootful Docker without userns-remap
 * configured, to avoid permission issues with
 * mounted volumes.
 *
 * The behavior is controlled by the `SANDBOX_SET_UID_GID` environment variable:
 * - If `SANDBOX_SET_UID_GID` is "1" or "true", this function returns `true`.
 * - If `SANDBOX_SET_UID_GID` is "0" or "false", this function returns `false`.
 * - If `SANDBOX_SET_UID_GID` is not set:
 *   - On Linux, it defaults to `true`.
 *   - On other OSes, it defaults to `false`.
 *
 * For more context on running Docker containers as non-root, see:
 * https://medium.com/redbubble/running-a-docker-container-as-a-non-root-user-7d2e00f8ee15
 *
 * @returns {Promise<boolean>} A promise that resolves to true if the current user's UID/GID should be used, false otherwise.
 */
async function shouldUseCurrentUserInSandbox(): Promise<boolean> {
  const envVar = process.env['SANDBOX_SET_UID_GID']?.toLowerCase().trim();

  if (envVar === '1' || envVar === 'true') {
    return true;
  }
  if (envVar === '0' || envVar === 'false') {
    return false;
  }

  if (os.platform() === 'linux') {
    if (isDebugEnabled() || isTruthyEnvFlag(process.env['DEBUG_MODE'])) {
      // Use stderr so it doesn't clutter normal STDOUT output (e.g. in `--prompt` runs).
      writeStderrLine(
        'INFO: Using current user UID/GID in Linux sandbox. Set SANDBOX_SET_UID_GID=false to disable.',
      );
    }
    return true;
  }

  return false;
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  // Normalize the same way as `SANDBOX_SET_UID_GID` above, so one function
  // does not answer "is this flag on" two different ways.
  const normalized = value?.trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

/**
 * `DEBUG` only enables sandbox debugging for explicit truthy values.
 *
 * qwen-code-action always exports `DEBUG=false` for non-debug runs, so the old
 * truthiness check treated every CI run as a debug run: the sandbox container
 * was started as `node --inspect-brk=...`, waited for a debugger that never
 * attached, and kept host port 9229 bound after the job timed out, which made
 * every later sandboxed job on that host fail with "port is already allocated".
 *
 * `DEBUG_MODE` stays out of this check on purpose: it controls debug logging
 * elsewhere and must not make an interactive sandbox pause at a breakpoint.
 */
function isDebugEnabled(): boolean {
  return isTruthyEnvFlag(process.env['DEBUG']);
}

function ports(): string[] {
  return (process.env['SANDBOX_PORTS'] ?? '')
    .split(',')
    .filter((p) => p.trim())
    .map((p) => p.trim());
}

function entrypoint(workdir: string, cliArgs: string[]): string[] {
  const isWindows = os.platform() === 'win32';
  const containerWorkdir = getContainerPath(workdir);
  const shellCmds = [];
  const pathSeparator = isWindows ? ';' : ':';

  let pathSuffix = '';
  if (process.env['PATH']) {
    const paths = process.env['PATH'].split(pathSeparator);
    for (const p of paths) {
      const containerPath = getContainerPath(p);
      if (isContainerPathWithinWorkdir(containerWorkdir, containerPath)) {
        pathSuffix += `:${containerPath}`;
      }
    }
  }
  if (pathSuffix) {
    shellCmds.push(`export PATH="$PATH${pathSuffix}";`);
  }

  let pythonPathSuffix = '';
  if (process.env['PYTHONPATH']) {
    const paths = process.env['PYTHONPATH'].split(pathSeparator);
    for (const p of paths) {
      const containerPath = getContainerPath(p);
      if (isContainerPathWithinWorkdir(containerWorkdir, containerPath)) {
        pythonPathSuffix += `:${containerPath}`;
      }
    }
  }
  if (pythonPathSuffix) {
    shellCmds.push(`export PYTHONPATH="$PYTHONPATH${pythonPathSuffix}";`);
  }

  const projectSandboxBashrc = path.join(
    SETTINGS_DIRECTORY_NAME,
    'sandbox.bashrc',
  );
  if (fs.existsSync(projectSandboxBashrc)) {
    shellCmds.push(`source ${getContainerPath(projectSandboxBashrc)};`);
  }

  ports().forEach((p) =>
    shellCmds.push(
      `socat TCP4-LISTEN:${p},bind=$(hostname -i),fork,reuseaddr TCP4:127.0.0.1:${p} 2> /dev/null &`,
    ),
  );

  const quotedCliArgs = cliArgs.slice(2).map((arg) => quote([arg]));
  const cliCmd =
    process.env['NODE_ENV'] === 'development'
      ? isDebugEnabled()
        ? 'npm run debug --'
        : 'npm rebuild && npm run start --'
      : isDebugEnabled()
        ? `node --inspect-brk=0.0.0.0:${process.env['DEBUG_PORT'] || '9229'} $(which qwen)`
        : 'qwen';

  const args = [...shellCmds, cliCmd, ...quotedCliArgs];
  return ['bash', '-c', args.join(' ')];
}

export interface StartSandboxOptions {
  /**
   * Forward `process.stdin` to the sandbox child over a pipe instead of
   * inheriting fd 0. Required when the outer process already attached a
   * reader to `process.stdin` (for example during ACP standby bind), because
   * Node's `Readable` buffers bytes in userspace that an inherited fd 0
   * cannot see.
   */
  forwardStdin?: boolean;
  /** Relay headless Docker output through pipes owned by this launcher. */
  forwardOutput?: boolean;
}

function shouldForwardSandboxStdin(options?: StartSandboxOptions): boolean {
  return (
    !process.stdin.isTTY &&
    (options?.forwardStdin === true || process.stdin.readableLength > 0)
  );
}

function attachSandboxStdinForwarder(child: ChildProcess): () => void {
  const childStdin = child.stdin;
  if (!childStdin) return () => {};
  const onChildStdinError = () => {
    // Ignore EPIPE/ERR_STREAM_DESTROYED if the sandbox exits while
    // forwarded stdin bytes are still in flight.
  };
  childStdin.on('error', onChildStdinError);
  if (process.stdin.readableEnded && process.stdin.readableLength === 0) {
    childStdin.end();
  } else {
    process.stdin.pipe(childStdin);
  }
  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    process.stdin.unpipe(childStdin);
    process.stdin.pause();
  };
}

async function relaySandboxOutput(
  source: Readable,
  output: Writable,
  onReaderClosed: () => void,
  signal?: AbortSignal,
) {
  const relay = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      output.once('error', onOutputError);
      output.write(chunk, (error) => {
        const finish = () => {
          output.off('error', onOutputError);
          callback(error);
        };
        // This write can outlast the relay. Keep listening through its error
        // event, which Node emits after it calls the write callback.
        if (error) setImmediate(finish);
        else finish();
      });
    },
  });
  const onOutputError = (error: Error) => {
    relay.destroy(error);
  };
  try {
    await pipeline(source, relay, { signal });
  } catch (error) {
    const code =
      error instanceof Error
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    if (code === 'EPIPE') {
      onReaderClosed();
      return;
    }
    if (code !== 'ABORT_ERR' || !signal?.aborted) throw error;
  }
}

export async function start_sandbox(
  config: SandboxConfig,
  nodeArgs: string[] = [],
  cliConfig?: Config,
  cliArgs: string[] = [],
  childEnv?: Readonly<Record<string, string>>,
  options?: StartSandboxOptions,
): Promise<number> {
  if (config.command === 'bwrap')
    throw new FatalSandboxError(BWRAP_MIGRATION_MESSAGE);
  if (config.command === 'sandbox-exec') {
    // disallow BUILD_SANDBOX
    if (process.env['BUILD_SANDBOX']) {
      throw new FatalSandboxError(
        'Cannot BUILD_SANDBOX when using macOS Seatbelt',
      );
    }

    const profile = (process.env['SEATBELT_PROFILE'] ??= 'permissive-open');
    const profileFile = resolveSeatbeltProfileFile(profile);
    if (!fs.existsSync(profileFile)) {
      throw new FatalSandboxError(
        `Missing macos seatbelt profile file '${profileFile}'`,
      );
    }
    // Log on STDERR so it doesn't clutter the output on STDOUT
    writeStderrLine(`using macos seatbelt (profile: ${profile}) ...`);
    // if debugging is explicitly enabled, convert to --inspect-brk in NODE_OPTIONS
    const nodeOptions = [
      ...(isDebugEnabled() ? ['--inspect-brk'] : []),
      ...nodeArgs,
    ].join(' ');

    // Canonicalize via realpathSync so seatbelt's `subpath` matcher sees the
    // same path the kernel will. mkdirSync first because realpathSync throws
    // on missing dirs and a custom QWEN_HOME / QWEN_RUNTIME_DIR may not exist
    // yet on first run.
    const qwenDir = Storage.getGlobalQwenDir();
    const runtimeDir = Storage.getRuntimeBaseDir();
    fs.mkdirSync(qwenDir, { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });

    const args = [
      '-D',
      `TARGET_DIR=${fs.realpathSync(process.cwd())}`,
      '-D',
      `TMP_DIR=${fs.realpathSync(os.tmpdir())}`,
      '-D',
      `HOME_DIR=${fs.realpathSync(os.homedir())}`,
      '-D',
      `CACHE_DIR=${fs.realpathSync(execSync(`getconf DARWIN_USER_CACHE_DIR`).toString().trim())}`,
      '-D',
      `QWEN_DIR=${fs.realpathSync(qwenDir)}`,
      '-D',
      `RUNTIME_DIR=${fs.realpathSync(runtimeDir)}`,
    ];

    // Add included directories from the workspace context
    // Always add 5 INCLUDE_DIR parameters to ensure .sb files can reference them
    const MAX_INCLUDE_DIRS = 5;
    const targetDir = fs.realpathSync(cliConfig?.getTargetDir() || '');
    const includedDirs: string[] = [];

    if (cliConfig) {
      const workspaceContext = cliConfig.getWorkspaceContext();
      const directories = workspaceContext.getDirectories();

      // Filter out TARGET_DIR
      for (const dir of directories) {
        const realDir = fs.realpathSync(dir);
        if (realDir !== targetDir) {
          includedDirs.push(realDir);
        }
      }
    }

    for (let i = 0; i < MAX_INCLUDE_DIRS; i++) {
      let dirPath = '/dev/null'; // Default to a safe path that won't cause issues

      if (i < includedDirs.length) {
        dirPath = includedDirs[i];
      }

      args.push('-D', `INCLUDE_DIR_${i}=${dirPath}`);
    }

    const finalArgv = cliArgs;

    args.push(
      '-f',
      profileFile,
      'sh',
      '-c',
      [
        ...(process.env['QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE'] === '1'
          ? ['ELECTRON_RUN_AS_NODE=1']
          : []),
        `SANDBOX=sandbox-exec`,
        `NODE_OPTIONS="${nodeOptions}"`,
        `${SEATBELT_PARENT_PID_ENV_VAR}=${process.pid}`,
        // Keep the outer CLI as the sandboxed CLI's direct parent.
        'exec',
        ...finalArgv.map((arg) => quote([arg])),
      ].join(' '),
    );
    // start and set up proxy if QWEN_SANDBOX_PROXY_COMMAND is set
    const proxyCommand = process.env['QWEN_SANDBOX_PROXY_COMMAND'];
    let proxyProcess: ChildProcess | undefined = undefined;
    let sandboxProcess: ChildProcess | undefined = undefined;
    const sandboxEnv = { ...process.env };
    if (proxyCommand) {
      const proxy =
        process.env['HTTPS_PROXY'] ||
        process.env['https_proxy'] ||
        process.env['HTTP_PROXY'] ||
        process.env['http_proxy'] ||
        'http://localhost:8877';
      sandboxEnv['HTTPS_PROXY'] = proxy;
      sandboxEnv['https_proxy'] = proxy; // lower-case can be required, e.g. for curl
      sandboxEnv['HTTP_PROXY'] = proxy;
      sandboxEnv['http_proxy'] = proxy;
      const noProxy = process.env['NO_PROXY'] || process.env['no_proxy'];
      if (noProxy) {
        sandboxEnv['NO_PROXY'] = noProxy;
        sandboxEnv['no_proxy'] = noProxy;
      }
      // Note: CodeQL flags this as js/shell-command-injection-from-environment.
      // This is intentional - CLI tool executes user-provided proxy commands.
      proxyProcess = spawn('bash', ['-c', proxyCommand], {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      // install handlers to stop proxy on exit/signal
      const stopProxy = () => {
        writeStderrLine('stopping proxy ...');
        if (proxyProcess?.pid) {
          process.kill(-proxyProcess.pid, 'SIGTERM');
        }
      };
      process.on('exit', stopProxy);
      process.on('SIGINT', stopProxy);
      process.on('SIGTERM', stopProxy);

      // Proxy stdout is intentionally not piped — it disrupts ink rendering.
      proxyProcess.stderr?.on('data', (data) => {
        writeStderrLine(data.toString());
      });
      proxyProcess.on('close', (code, signal) => {
        if (sandboxProcess?.pid) {
          process.kill(-sandboxProcess.pid, 'SIGTERM');
        }
        throw new FatalSandboxError(
          `Proxy command '${proxyCommand}' exited with code ${code}, signal ${signal}`,
        );
      });
      writeStderrLine('waiting for proxy to start ...');
      await execAsync(
        `until timeout 0.25 curl -s http://localhost:8877; do sleep 0.25; done`,
      );
    }
    // spawn child and let it inherit stdio (or forward stdin when Node's
    // Readable stream has already read/buffered fd 0, e.g. standby bind).
    const forwardStdin = shouldForwardSandboxStdin(options);
    if (!forwardStdin) {
      process.stdin.pause();
    }
    sandboxProcess = spawn(config.command, args, {
      stdio: forwardStdin ? ['pipe', 'inherit', 'inherit'] : 'inherit',
      ...(childEnv ? { env: { ...process.env, ...childEnv } } : {}),
    });
    const detachStdinForwarder = forwardStdin
      ? attachSandboxStdinForwarder(sandboxProcess)
      : undefined;
    return new Promise((resolve, reject) => {
      sandboxProcess?.on('error', (err) => {
        detachStdinForwarder?.();
        reject(err);
      });
      sandboxProcess?.on('close', (code) => {
        if (detachStdinForwarder) {
          detachStdinForwarder();
        } else {
          process.stdin.resume();
        }
        resolve(code ?? 1);
      });
    });
  }

  writeStderrLine(`hopping into sandbox (command: ${config.command}) ...`);

  // determine full path for qwen-code to distinguish linked vs installed setting
  const gcPath = fs.realpathSync(process.argv[1]);

  const projectSandboxDockerfile = path.join(
    SETTINGS_DIRECTORY_NAME,
    'sandbox.Dockerfile',
  );
  const isCustomProjectSandbox = fs.existsSync(projectSandboxDockerfile);

  const image = config.image;
  // `image` is optional on SandboxConfig because the in-place backends never
  // pull one; `loadSandboxConfig` only emits a container command together with
  // an image. Fail loudly rather than handing `undefined` to the runtime, where
  // it would stringify into an "undefined" image reference.
  if (!image) {
    throw new FatalSandboxError(
      `Sandbox command '${config.command}' requires an image`,
    );
  }
  const workdir = path.resolve(process.cwd());
  const containerWorkdir = getContainerPath(workdir);

  // if BUILD_SANDBOX is set, then call scripts/build_sandbox.js under qwen-code repo
  //
  // note this can only be done with binary linked from qwen-code repo
  if (process.env['BUILD_SANDBOX']) {
    if (!gcPath.includes('qwen-code/packages/')) {
      throw new FatalSandboxError(
        'Cannot build sandbox using installed Qwen Code binary; ' +
          'run `npm link ./packages/cli` under QwenCode-cli repo to switch to linked binary.',
      );
    } else {
      writeStderrLine('building sandbox ...');
      const gcRoot = gcPath.split('/packages/')[0];
      // if project folder has sandbox.Dockerfile under project settings folder, use that
      let buildArgs = '';
      const projectSandboxDockerfile = path.join(
        SETTINGS_DIRECTORY_NAME,
        'sandbox.Dockerfile',
      );
      if (isCustomProjectSandbox) {
        writeStderrLine(`using ${projectSandboxDockerfile} for sandbox`);
        buildArgs += `-f ${path.resolve(projectSandboxDockerfile)} -i ${image}`;
      }
      execSync(
        `cd ${gcRoot} && node scripts/build_sandbox.js -s ${buildArgs}`,
        {
          stdio: 'inherit',
          env: {
            ...process.env,
            QWEN_SANDBOX: config.command, // in case sandbox is enabled via flags (see config.ts under cli package)
          },
        },
      );
    }
  }

  // stop if image is missing
  if (!(await ensureSandboxImageIsPresent(config.command, image))) {
    const remedy =
      image === LOCAL_DEV_SANDBOX_IMAGE_NAME
        ? 'Try running `npm run build:all` or `npm run build:sandbox` under the qwen-code repo to build it locally, or check the image name and your network connection.'
        : 'Please check the image name, your network connection, or notify qwen-code-dev@service.alibaba.com if the issue persists.';
    throw new FatalSandboxError(
      `Sandbox image '${image}' is missing or could not be pulled. ${remedy}`,
    );
  }

  // use interactive mode and auto-remove container on exit
  // run init binary inside container to forward signals & reap zombies
  const args = ['run', '-i', '--rm', '--init', '--workdir', containerWorkdir];

  // add custom flags from SANDBOX_FLAGS
  if (process.env['SANDBOX_FLAGS']) {
    const flags = parse(process.env['SANDBOX_FLAGS'], process.env).filter(
      (f): f is string => typeof f === 'string',
    );
    args.push(...flags);
  }

  // add TTY only if stdin is TTY as well, i.e. for piped input don't init TTY in container
  if (process.stdin.isTTY) {
    args.push('-t');
  }

  // allow access to host.docker.internal
  args.push('--add-host', 'host.docker.internal:host-gateway');

  // mount current directory as working directory in sandbox (set via --workdir)
  args.push('--volume', `${workdir}:${containerWorkdir}`);

  // Mount user settings at /home/node/.qwen and at the canonical host path
  // used by QWEN_HOME, unless that host path is already covered by a broader
  // runtime-dir mount below.
  const userSettingsDirOnHost = getUserSettingsDir();
  const runtimeBaseDirOnHost = Storage.getRuntimeBaseDir();
  const userSettingsDirRealPath = ensureDirectoryAndGetRealPath(
    userSettingsDirOnHost,
  );
  const runtimeBaseDirRealPath =
    ensureDirectoryAndGetRealPath(runtimeBaseDirOnHost);
  const userSettingsDirInSandbox = getContainerPath(
    `/home/node/${SETTINGS_DIRECTORY_NAME}`,
  );
  const userSettingsDirContainerPath = getContainerPath(
    userSettingsDirRealPath,
  );
  const runtimeBaseDirContainerPath = getContainerPath(runtimeBaseDirRealPath);
  const runtimeCoveredByUserSettings = isSubpath(
    userSettingsDirRealPath,
    runtimeBaseDirRealPath,
  );
  const userSettingsCoveredByRuntime = isSubpath(
    runtimeBaseDirRealPath,
    userSettingsDirRealPath,
  );
  const runtimeSameAsUserSettings =
    runtimeCoveredByUserSettings && userSettingsCoveredByRuntime;

  args.push(
    '--volume',
    `${userSettingsDirRealPath}:${userSettingsDirInSandbox}`,
  );
  if (
    (!userSettingsCoveredByRuntime || runtimeSameAsUserSettings) &&
    userSettingsDirInSandbox !== userSettingsDirContainerPath
  ) {
    args.push(
      '--volume',
      `${userSettingsDirRealPath}:${userSettingsDirContainerPath}`,
    );
  }

  // Pass QWEN_HOME so the sandboxed CLI resolves the global qwen dir to the
  // same path the host did, instead of relying on the /home/node/.qwen mount
  // being the default fallback.
  args.push('--env', `QWEN_HOME=${userSettingsDirContainerPath}`);

  // Mount the runtime base dir and pass QWEN_RUNTIME_DIR when it diverges
  // from the global qwen dir; otherwise the existing user-settings mount
  // already covers it.
  if (!runtimeCoveredByUserSettings) {
    args.push(
      '--volume',
      `${runtimeBaseDirRealPath}:${runtimeBaseDirContainerPath}`,
    );
  }
  if (!runtimeSameAsUserSettings) {
    args.push('--env', `QWEN_RUNTIME_DIR=${runtimeBaseDirContainerPath}`);
  }

  // mount os.tmpdir() as os.tmpdir() inside container
  args.push('--volume', `${os.tmpdir()}:${getContainerPath(os.tmpdir())}`);

  // mount gcloud config directory if it exists
  const gcloudConfigDir = path.join(os.homedir(), '.config', 'gcloud');
  if (fs.existsSync(gcloudConfigDir)) {
    args.push(
      '--volume',
      `${gcloudConfigDir}:${getContainerPath(gcloudConfigDir)}:ro`,
    );
  }

  // mount ADC file if GOOGLE_APPLICATION_CREDENTIALS is set
  if (process.env['GOOGLE_APPLICATION_CREDENTIALS']) {
    const adcFile = process.env['GOOGLE_APPLICATION_CREDENTIALS'];
    if (fs.existsSync(adcFile)) {
      args.push('--volume', `${adcFile}:${getContainerPath(adcFile)}:ro`);
      args.push(
        '--env',
        `GOOGLE_APPLICATION_CREDENTIALS=${getContainerPath(adcFile)}`,
      );
    }
  }

  // mount paths listed in SANDBOX_MOUNTS
  if (process.env['SANDBOX_MOUNTS']) {
    for (let mount of process.env['SANDBOX_MOUNTS'].split(',')) {
      if (mount.trim()) {
        // parse mount as from:to:opts
        const { from, to, opts } = parseSandboxMountSpec(mount);
        mount = `${from}:${to}:${opts}`;
        // check that from path is absolute
        if (!path.isAbsolute(from)) {
          throw new FatalSandboxError(
            `Path '${from}' listed in SANDBOX_MOUNTS must be absolute`,
          );
        }
        // check that from path exists on host
        if (!fs.existsSync(from)) {
          throw new FatalSandboxError(
            `Missing mount path '${from}' listed in SANDBOX_MOUNTS`,
          );
        }
        writeStderrLine(`SANDBOX_MOUNTS: ${from} -> ${to} (${opts})`);
        args.push('--volume', mount);
      }
    }
  }

  // expose env-specified ports on the sandbox
  ports().forEach((p) => args.push('--publish', `${p}:${p}`));

  // if debugging is explicitly enabled, expose debugging port
  if (isDebugEnabled()) {
    const debugPort = process.env['DEBUG_PORT'] || '9229';
    args.push(`--publish`, `${debugPort}:${debugPort}`);
  }

  // copy proxy environment variables, replacing localhost with SANDBOX_PROXY_NAME
  // copy as both upper-case and lower-case as is required by some utilities
  // QWEN_SANDBOX_PROXY_COMMAND implies HTTPS_PROXY unless HTTP_PROXY is set
  const proxyCommand = process.env['QWEN_SANDBOX_PROXY_COMMAND'];

  if (proxyCommand) {
    let proxy =
      process.env['HTTPS_PROXY'] ||
      process.env['https_proxy'] ||
      process.env['HTTP_PROXY'] ||
      process.env['http_proxy'] ||
      'http://localhost:8877';
    proxy = proxy.replace('localhost', SANDBOX_PROXY_NAME);
    if (proxy) {
      args.push('--env', `HTTPS_PROXY=${proxy}`);
      args.push('--env', `https_proxy=${proxy}`); // lower-case can be required, e.g. for curl
      args.push('--env', `HTTP_PROXY=${proxy}`);
      args.push('--env', `http_proxy=${proxy}`);
    }
    const noProxy = process.env['NO_PROXY'] || process.env['no_proxy'];
    if (noProxy) {
      args.push('--env', `NO_PROXY=${noProxy}`);
      args.push('--env', `no_proxy=${noProxy}`);
    }

    // if using proxy, switch to internal networking through proxy
    if (proxy) {
      execSync(
        `${config.command} network inspect ${SANDBOX_NETWORK_NAME} || ${config.command} network create --internal ${SANDBOX_NETWORK_NAME}`,
      );
      args.push('--network', SANDBOX_NETWORK_NAME);
      // if proxy command is set, create a separate network w/ host access (i.e. non-internal)
      // we will run proxy in its own container connected to both host network and internal network
      // this allows proxy to work even on rootless podman on macos with host<->vm<->container isolation
      if (proxyCommand) {
        execSync(
          `${config.command} network inspect ${SANDBOX_PROXY_NAME} || ${config.command} network create ${SANDBOX_PROXY_NAME}`,
        );
      }
    }
  }

  // name container after image, plus random suffix to avoid conflicts
  const imageName = parseSandboxImageName(image);
  const isIntegrationTest =
    process.env['QWEN_CODE_INTEGRATION_TEST'] === 'true';
  let containerName;
  if (isIntegrationTest) {
    containerName = `qwen-code-integration-test-${randomBytes(4).toString(
      'hex',
    )}`;
    writeStderrLine(`ContainerName: ${containerName}`);
  } else {
    // Random suffix, NOT a counted index: several runner registrations can
    // share one docker daemon (the CI pool packs multiple runners per
    // host), and the old count-then-run window let concurrent launches
    // pick the same index — docker then rejects the loser's `docker run`
    // with a name Conflict (exit 125). Observed at scale: 7 of 14 legs of
    // one autofix scan lost that race in a single tick. Consumers that
    // need the name parse it from the line below rather than predicting
    // it, and cleanup tooling matches on the image-name prefix, so the
    // suffix shape is free to be collision-proof.
    containerName = `${imageName}-${randomBytes(4).toString('hex')}`;
    writeStderrLine(`ContainerName (regular): ${containerName}`);
  }
  args.push('--name', containerName);
  if (containerName.length <= 64) {
    args.push('--hostname', containerName);
  }

  // copy QWEN_CODE_TEST_VAR for integration tests
  if (process.env['QWEN_CODE_TEST_VAR']) {
    args.push(
      '--env',
      `QWEN_CODE_TEST_VAR=${process.env['QWEN_CODE_TEST_VAR']}`,
    );
  }
  args.push(...getSandboxPassthroughEnvArgs());
  if (process.env['QWEN_CODE_MCP_APPROVALS_PATH']) {
    args.push(
      '--env',
      `QWEN_CODE_MCP_APPROVALS_PATH=${getContainerPath(
        process.env['QWEN_CODE_MCP_APPROVALS_PATH'],
      )}`,
    );
  }
  if (process.env['QWEN_CODE_HOOK_APPROVALS_PATH']) {
    args.push(
      '--env',
      `QWEN_CODE_HOOK_APPROVALS_PATH=${getContainerPath(
        process.env['QWEN_CODE_HOOK_APPROVALS_PATH'],
      )}`,
    );
  }
  // A custom trust store is the folder-trust feature's only authority; the
  // container cannot see the host path, and its fallback (QWEN_HOME) may not
  // hold the decision either, so workspace hooks and settings stay withheld.
  if (process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH']) {
    args.push(
      '--env',
      `QWEN_CODE_TRUSTED_FOLDERS_PATH=${getContainerPath(
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      )}`,
    );
  }
  if (process.env['QWEN_CODE_WARNINGS_FILE']) {
    args.push(
      '--env',
      `QWEN_CODE_WARNINGS_FILE=${getContainerPath(
        process.env['QWEN_CODE_WARNINGS_FILE'],
      )}`,
    );
  }

  // copy GEMINI_API_KEY(s)
  if (process.env['GEMINI_API_KEY']) {
    args.push('--env', `GEMINI_API_KEY=${process.env['GEMINI_API_KEY']}`);
  }
  if (process.env['GOOGLE_API_KEY']) {
    args.push('--env', `GOOGLE_API_KEY=${process.env['GOOGLE_API_KEY']}`);
  }

  // copy OPENAI_API_KEY and related env vars for Qwen
  if (process.env['OPENAI_API_KEY']) {
    args.push('--env', `OPENAI_API_KEY=${process.env['OPENAI_API_KEY']}`);
  }
  if (process.env['OPENAI_BASE_URL']) {
    args.push('--env', `OPENAI_BASE_URL=${process.env['OPENAI_BASE_URL']}`);
  }
  if (process.env['OPENAI_MODEL']) {
    args.push('--env', `OPENAI_MODEL=${process.env['OPENAI_MODEL']}`);
  }
  if (process.env['OPENAI_WIRE_API']) {
    args.push('--env', `OPENAI_WIRE_API=${process.env['OPENAI_WIRE_API']}`);
  }
  if (process.env['QWEN_MODEL']) {
    args.push('--env', `QWEN_MODEL=${process.env['QWEN_MODEL']}`);
  }

  // copy GOOGLE_GENAI_USE_VERTEXAI
  if (process.env['GOOGLE_GENAI_USE_VERTEXAI']) {
    args.push(
      '--env',
      `GOOGLE_GENAI_USE_VERTEXAI=${process.env['GOOGLE_GENAI_USE_VERTEXAI']}`,
    );
  }

  // copy GOOGLE_GENAI_USE_GCA
  if (process.env['GOOGLE_GENAI_USE_GCA']) {
    args.push(
      '--env',
      `GOOGLE_GENAI_USE_GCA=${process.env['GOOGLE_GENAI_USE_GCA']}`,
    );
  }

  // copy GOOGLE_CLOUD_PROJECT
  if (process.env['GOOGLE_CLOUD_PROJECT']) {
    args.push(
      '--env',
      `GOOGLE_CLOUD_PROJECT=${process.env['GOOGLE_CLOUD_PROJECT']}`,
    );
  }

  // copy GOOGLE_CLOUD_LOCATION
  if (process.env['GOOGLE_CLOUD_LOCATION']) {
    args.push(
      '--env',
      `GOOGLE_CLOUD_LOCATION=${process.env['GOOGLE_CLOUD_LOCATION']}`,
    );
  }

  // copy GEMINI_MODEL
  if (process.env['GEMINI_MODEL']) {
    args.push('--env', `GEMINI_MODEL=${process.env['GEMINI_MODEL']}`);
  }

  // copy TERM and COLORTERM to try to maintain terminal setup
  if (process.env['TERM']) {
    args.push('--env', `TERM=${process.env['TERM']}`);
  }
  if (process.env['COLORTERM']) {
    args.push('--env', `COLORTERM=${process.env['COLORTERM']}`);
  }

  // Pass through IDE mode environment variables
  for (const envVar of [
    'QWEN_CODE_IDE_SERVER_PORT',
    'QWEN_CODE_IDE_WORKSPACE_PATH',
    'TERM_PROGRAM',
  ]) {
    if (process.env[envVar]) {
      args.push('--env', `${envVar}=${process.env[envVar]}`);
    }
  }

  // copy VIRTUAL_ENV if under working directory
  // also mount-replace VIRTUAL_ENV directory with <project_settings>/sandbox.venv
  // sandbox can then set up this new VIRTUAL_ENV directory using sandbox.bashrc (see below)
  // directory will be empty if not set up, which is still preferable to having host binaries
  const virtualEnv = process.env['VIRTUAL_ENV'];
  if (
    virtualEnv &&
    isContainerPathWithinWorkdir(
      getContainerPath(workdir),
      getContainerPath(virtualEnv),
    )
  ) {
    const sandboxVenvPath = path.resolve(
      SETTINGS_DIRECTORY_NAME,
      'sandbox.venv',
    );
    if (!fs.existsSync(sandboxVenvPath)) {
      fs.mkdirSync(sandboxVenvPath, { recursive: true });
    }
    args.push('--volume', `${sandboxVenvPath}:${getContainerPath(virtualEnv)}`);
    args.push('--env', `VIRTUAL_ENV=${getContainerPath(virtualEnv)}`);
  }

  // copy additional environment variables from SANDBOX_ENV
  if (process.env['SANDBOX_ENV']) {
    for (let env of process.env['SANDBOX_ENV'].split(',')) {
      if ((env = env.trim())) {
        if (env.includes('=')) {
          writeStderrLine(`SANDBOX_ENV: ${env}`);
          args.push('--env', env);
        } else {
          throw new FatalSandboxError(
            'SANDBOX_ENV must be a comma-separated list of key=value pairs',
          );
        }
      }
    }
  }

  for (const name of Object.keys(childEnv ?? {})) {
    args.push('--env', name);
  }

  // copy NODE_OPTIONS
  const existingNodeOptions = process.env['NODE_OPTIONS'] || '';
  const allNodeOptions = [
    ...(existingNodeOptions ? [existingNodeOptions] : []),
    ...nodeArgs,
  ].join(' ');

  if (allNodeOptions.length > 0) {
    args.push('--env', `NODE_OPTIONS="${allNodeOptions}"`);
  }

  // set SANDBOX as container name
  args.push('--env', `SANDBOX=${containerName}`);

  // for podman only, use empty --authfile to skip unnecessary auth refresh overhead
  if (config.command === 'podman') {
    const emptyAuthFilePath = path.join(os.tmpdir(), 'empty_auth.json');
    fs.writeFileSync(emptyAuthFilePath, '{}', 'utf-8');
    args.push('--authfile', emptyAuthFilePath);
  }

  // Determine if the current user's UID/GID should be passed to the sandbox.
  // See shouldUseCurrentUserInSandbox for more details.
  let userFlag = '';
  const finalEntrypoint = entrypoint(workdir, cliArgs);

  // Check if we should use current user's UID/GID in sandbox
  // In integration test mode, we still respect SANDBOX_SET_UID_GID to allow
  // tests that need to access host's ~/.qwen (e.g., --resume functionality)
  const useCurrentUser = await shouldUseCurrentUserInSandbox();

  if (useCurrentUser) {
    // SANDBOX_SET_UID_GID is enabled: create user with host's UID/GID
    // This includes integration test mode with SANDBOX_SET_UID_GID=true,
    // allowing tests that need to access host's ~/.qwen (e.g., --resume) to work.
    // For the user-creation logic to work, the container must start as root.
    // The entrypoint script then handles dropping privileges to the correct user.
    args.push('--user', 'root');

    const uid = execSync('id -u').toString().trim();
    const gid = execSync('id -g').toString().trim();

    // Instead of passing --user to the main sandbox container, we let it
    // start as root, then create a user with the host's UID/GID, and
    // finally switch to that user to run the qwen process. This is
    // necessary on Linux to ensure the user exists within the
    // container's /etc/passwd file, which is required by os.userInfo().
    const username = 'qwen';
    const homeDir = getContainerPath(os.homedir());

    const setupUserCommands = [
      // Use -f with groupadd to avoid errors if the group already exists.
      `groupadd -f -g ${gid} ${username}`,
      // Create user only if it doesn't exist. Use -o for non-unique UID and
      // -m so the passed-through HOME exists inside the container.
      `id -u ${username} &>/dev/null || useradd -o -m -u ${uid} -g ${gid} -d ${homeDir} -s /bin/bash ${username}`,
    ].join(' && ');

    const originalCommand = finalEntrypoint[2];
    const escapedOriginalCommand = originalCommand.replace(/'/g, "'\\''");

    // Use `su -p` to preserve the environment.
    const suCommand = `su -p ${username} -c '${escapedOriginalCommand}'`;

    // The entrypoint is always `['bash', '-c', '<command>']`, so we modify the command part.
    finalEntrypoint[2] = `${setupUserCommands} && ${suCommand}`;

    // We still need userFlag for the simpler proxy container, which does not have this issue.
    userFlag = `--user ${uid}:${gid}`;
    // When forcing a UID in the sandbox, $HOME can be reset to '/', so we copy $HOME as well.
    args.push('--env', `HOME=${os.homedir()}`);
  } else if (isIntegrationTest) {
    // Integration test mode with UID/GID matching disabled: use root
    args.push('--user', 'root');
    userFlag = '--user root';
  }
  // else: non-IT mode with UID/GID matching disabled - use image default user (node)

  // push container image name
  args.push(image);

  // push container entrypoint (including args)
  args.push(...finalEntrypoint);

  // start and set up proxy if QWEN_SANDBOX_PROXY_COMMAND is set
  let proxyProcess: ChildProcess | undefined = undefined;
  let sandboxProcess: ChildProcess | undefined = undefined;

  if (proxyCommand) {
    // run proxyCommand in its own container
    const proxyContainerCommand = `${config.command} run --rm --init ${userFlag} --name ${SANDBOX_PROXY_NAME} --network ${SANDBOX_PROXY_NAME} -p 8877:8877 -v ${process.cwd()}:${workdir} --workdir ${workdir} ${image} ${proxyCommand}`;
    const isWindows = os.platform() === 'win32';
    const proxyShell = isWindows ? 'cmd.exe' : 'bash';
    const proxyShellArgs = isWindows
      ? ['/c', proxyContainerCommand]
      : ['-c', proxyContainerCommand];
    // Note: CodeQL flags this as js/shell-command-injection-from-environment.
    // This is intentional - CLI tool executes user-provided proxy commands in container.
    proxyProcess = spawn(proxyShell, proxyShellArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    // install handlers to stop proxy on exit/signal
    const stopProxy = () => {
      writeStderrLine('stopping proxy container ...');
      execSync(`${config.command} rm -f ${SANDBOX_PROXY_NAME}`);
    };
    process.on('exit', stopProxy);
    process.on('SIGINT', stopProxy);
    process.on('SIGTERM', stopProxy);

    // Proxy stdout is intentionally not piped — it disrupts ink rendering.
    proxyProcess.stderr?.on('data', (data) => {
      writeStderrLine(data.toString().trim());
    });
    proxyProcess.on('close', (code, signal) => {
      if (sandboxProcess?.pid) {
        process.kill(-sandboxProcess.pid, 'SIGTERM');
      }
      throw new FatalSandboxError(
        `Proxy container command '${proxyContainerCommand}' exited with code ${code}, signal ${signal}`,
      );
    });
    writeStderrLine('waiting for proxy to start ...');
    await execAsync(
      `until timeout 0.25 curl -s http://localhost:8877; do sleep 0.25; done`,
    );
    // connect proxy container to sandbox network
    // (workaround for older versions of docker that don't support multiple --network args)
    await execAsync(
      `${config.command} network connect ${SANDBOX_NETWORK_NAME} ${SANDBOX_PROXY_NAME}`,
    );
  }

  // spawn child and let it inherit stdio (or forward stdin when Node's
  // Readable stream has already read/buffered fd 0, e.g. standby bind).
  const forwardStdin = shouldForwardSandboxStdin(options);
  const forwardOutput =
    options?.forwardOutput === true &&
    config.command === 'docker' &&
    process.platform !== 'win32' &&
    !process.stdin.isTTY &&
    !process.stdout.isTTY;
  if (!forwardStdin) {
    process.stdin.pause();
  }
  sandboxProcess = spawn(config.command, args, {
    // Docker copies both streams over one connection. On launcher exit, a
    // blocked write to either pipe can fail and release that connection.
    stdio:
      forwardStdin || forwardOutput
        ? [
            forwardStdin ? 'pipe' : 'inherit',
            forwardOutput ? 'pipe' : 'inherit',
            forwardOutput ? 'pipe' : 'inherit',
          ]
        : 'inherit',
    ...(childEnv ? { env: { ...process.env, ...childEnv } } : {}),
  });
  const detachStdinForwarder = forwardStdin
    ? attachSandboxStdinForwarder(sandboxProcess)
    : undefined;
  const stderrAbort = new AbortController();
  let stoppingAttachment = false;
  const stopDockerAttachment = (reader: 'stdout' | 'stderr') => {
    if (
      stoppingAttachment ||
      sandboxProcess.exitCode !== null ||
      sandboxProcess.signalCode !== null
    ) {
      return;
    }
    stoppingAttachment = true;
    // When only stderr closes, stdout may still hold result bytes to deliver.
    if (reader === 'stdout') stderrAbort.abort();
    // Docker forwards ordinary stop signals to the container. End the local
    // client itself so an idle attach releases its connection immediately.
    sandboxProcess.kill('SIGKILL');
  };
  const stdoutRelayed =
    forwardOutput && sandboxProcess.stdout
      ? relaySandboxOutput(sandboxProcess.stdout, process.stdout, () =>
          stopDockerAttachment('stdout'),
        )
      : undefined;
  const stderrRelayed =
    forwardOutput && sandboxProcess.stderr
      ? relaySandboxOutput(
          sandboxProcess.stderr,
          process.stderr,
          () => stopDockerAttachment('stderr'),
          stderrAbort.signal,
        )
      : undefined;

  const closed = new Promise<number>((resolve, reject) => {
    sandboxProcess.on('error', (err) => {
      detachStdinForwarder?.();
      writeStderrLine(`Sandbox process error: ${err}`);
      reject(err);
    });

    sandboxProcess?.on('close', (code, signal) => {
      if (detachStdinForwarder) {
        detachStdinForwarder();
      } else {
        process.stdin.resume();
      }
      if (code !== 0 && code !== null) {
        writeStderrLine(
          `Sandbox process exited with code: ${code}, signal: ${signal}`,
        );
      }
      resolve(code ?? 1);
    });
  });
  const [code] = await Promise.all([closed, stdoutRelayed, stderrRelayed]);
  return code;
}

// Helper functions to ensure sandbox image is present
async function imageExists(sandbox: string, image: string): Promise<boolean> {
  return new Promise((resolve) => {
    // `images -q` lists repository:tag entries only, so a digest reference
    // (`repo@sha256:…`) lists empty even when its content is local — forcing
    // a needless registry round-trip for content already present. `image
    // inspect` resolves digest references against local content offline
    // (#9527).
    const args = ['image', 'inspect', '--format', '{{.Id}}', image];
    const checkProcess = spawn(sandbox, args);

    let stdoutData = '';
    if (checkProcess.stdout) {
      checkProcess.stdout.on('data', (data) => {
        stdoutData += data.toString();
      });
    }

    checkProcess.on('error', (err) => {
      writeStderrLine(
        `Failed to start '${sandbox}' command for image check: ${err.message}`,
      );
      resolve(false);
    });

    checkProcess.on('close', () => {
      // Non-zero exit code may indicate docker daemon not running, etc.
      // The primary success indicator is non-empty stdoutData.
      resolve(stdoutData.trim() !== '');
    });
  });
}

async function pullImage(sandbox: string, image: string): Promise<boolean> {
  writeStderrLine(`Attempting to pull image ${image} using ${sandbox}...`);
  return new Promise((resolve) => {
    const args = ['pull', image];
    const pullProcess = spawn(sandbox, args, { stdio: 'pipe' });

    let stderrData = '';

    const onStdoutData = (data: Buffer) => {
      writeStderrLine(data.toString().trim()); // Show pull progress
    };

    const onStderrData = (data: Buffer) => {
      stderrData += data.toString();
      writeStderrLine(data.toString().trim()); // Show pull errors/info from the command itself
    };

    const onError = (err: Error) => {
      writeStderrLine(
        `Failed to start '${sandbox} pull ${image}' command: ${err.message}`,
      );
      cleanup();
      resolve(false);
    };

    const onClose = (code: number | null) => {
      if (code === 0) {
        writeStderrLine(`Successfully pulled image ${image}.`);
        cleanup();
        resolve(true);
      } else {
        writeStderrLine(
          `Failed to pull image ${image}. '${sandbox} pull ${image}' exited with code ${code}.`,
        );
        if (stderrData.trim()) {
          // Details already printed by the stderr listener above
        }
        cleanup();
        resolve(false);
      }
    };

    const cleanup = () => {
      if (pullProcess.stdout) {
        pullProcess.stdout.removeListener('data', onStdoutData);
      }
      if (pullProcess.stderr) {
        pullProcess.stderr.removeListener('data', onStderrData);
      }
      pullProcess.removeListener('error', onError);
      pullProcess.removeListener('close', onClose);
      if (pullProcess.connected) {
        pullProcess.disconnect();
      }
    };

    if (pullProcess.stdout) {
      pullProcess.stdout.on('data', onStdoutData);
    }
    if (pullProcess.stderr) {
      pullProcess.stderr.on('data', onStderrData);
    }
    pullProcess.on('error', onError);
    pullProcess.on('close', onClose);
  });
}

async function ensureSandboxImageIsPresent(
  sandbox: string,
  image: string,
): Promise<boolean> {
  writeStderrLine(`Checking for sandbox image: ${image}`);
  if (await imageExists(sandbox, image)) {
    writeStderrLine(`Sandbox image ${image} found locally.`);
    return true;
  }

  writeStderrLine(`Sandbox image ${image} not found locally.`);
  if (image === LOCAL_DEV_SANDBOX_IMAGE_NAME) {
    // user needs to build the image themselves
    return false;
  }

  if (await pullImage(sandbox, image)) {
    // After attempting to pull, check again to be certain
    if (await imageExists(sandbox, image)) {
      writeStderrLine(`Sandbox image ${image} is now available after pulling.`);
      return true;
    } else {
      writeStderrLine(
        `Sandbox image ${image} still not found after a pull attempt. This might indicate an issue with the image name or registry, or the pull command reported success but failed to make the image available.`,
      );
      return false;
    }
  }

  writeStderrLine(
    `Failed to obtain sandbox image ${image} after check and pull attempt.`,
  );
  return false; // Pull command failed or image still not present
}
