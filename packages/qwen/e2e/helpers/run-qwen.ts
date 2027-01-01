/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import {
  reply,
  startFakeModel,
  toolCall,
  type ChatRequest,
  type Step,
} from './fake-model.js';
import { createSandbox, type Sandbox } from './sandbox.js';

/** A single-file executable to test instead of `dist/main.js`. */
export const EXECUTABLE = process.env['QWEN_E2E_EXECUTABLE'];
// process.execPath rather than `node`: version-manager shims on PATH
// (Volta, nvm) read HOME and break once it points into the sandbox.
const [command, ...leadingArgs] = EXECUTABLE
  ? [path.resolve(EXECUTABLE)]
  : [
      process.execPath,
      fileURLToPath(new URL('../../dist/main.js', import.meta.url)),
    ];
/** What to spawn for `qwen ...args`. */
export const qwen = (...args: string[]) => ({
  command: command!,
  args: [...leadingArgs, ...args],
});
export const FAKE_MODEL = 'fake-model';
const FAKE_API_KEY = 'sk-e2e';
const RUN_TIMEOUT_MS = 60_000;

export interface RunOptions {
  args: string[];
  stdin?: string;
  /**
   * - `settings`: a custom provider in the sandbox's user settings, so tests
   *   do not depend on environment-variable auth compatibility.
   * - `openai-env`: only OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL.
   * - `none`: no provider at all.
   */
  auth?: 'settings' | 'openai-env' | 'none';
  model?: Step[];
  /** Merged into the sandbox's user settings. */
  settings?: Record<string, unknown>;
  /** Run with the user settings that the sandbox already has. */
  keepSettings?: boolean;
  /** Reuse a sandbox across runs; otherwise a fresh one is removed when the test ends. */
  sandbox?: Sandbox;
}

export interface Observation {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  model: { requests: ChatRequest[]; unexpected: number };
  /** Connections made through the black-hole HTTP(S) proxy. */
  egress: number;
  sandbox: Sandbox;
}

/** Every observation in this worker, so `pending` can read the run behind a failure. */
export const runs: Observation[] = [];

export async function newSandbox(): Promise<Sandbox> {
  const sandbox = await createSandbox();
  onTestFinished(() => sandbox.cleanup());
  return sandbox;
}

/** A sandbox whose PATH leads to no Node, Bun, ripgrep or Poppler. */
export async function bareSandbox(): Promise<Sandbox> {
  const sandbox = await newSandbox();
  // The system tools without those: a host may have them in /usr/bin, and
  // the kernel prefers them to its own.
  const bin = path.join(sandbox.root, 'bin');
  await fs.mkdir(bin);
  const names = new Map<string, string>();
  for (const dir of ['/usr/bin', '/bin']) {
    for (const name of await fs.readdir(dir)) {
      if (/^(node|nodejs|bun|rg|pdf.*)$/.test(name)) continue;
      if (!names.has(name)) names.set(name, path.join(dir, name));
    }
  }
  await Promise.all(
    [...names].map(([name, file]) => fs.symlink(file, path.join(bin, name))),
  );
  sandbox.env['PATH'] = bin;
  return sandbox;
}

export async function runQwen(options: RunOptions): Promise<Observation> {
  const sandbox = options.sandbox ?? (await newSandbox());
  const auth = options.auth ?? 'settings';
  const fake = await startFakeModel(options.model ?? []);
  const proxy = await startBlackHoleProxy();

  try {
    const env: Record<string, string> = {
      ...sandbox.env,
      HTTP_PROXY: proxy.url,
      HTTPS_PROXY: proxy.url,
      http_proxy: proxy.url,
      https_proxy: proxy.url,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    };
    let settings: Record<string, unknown> = {};
    if (auth === 'settings') {
      settings = fakeProviderSettings(fake.baseUrl);
    } else if (auth === 'openai-env') {
      env['OPENAI_API_KEY'] = FAKE_API_KEY;
      env['OPENAI_BASE_URL'] = fake.baseUrl;
      env['OPENAI_MODEL'] = FAKE_MODEL;
    }
    if (!options.keepSettings) {
      await sandbox.writeUserSettings(merge(settings, options.settings ?? {}));
    }

    const result = await spawnCli(
      options.args,
      env,
      sandbox.project,
      options.stdin ?? '',
    );
    const observation: Observation = {
      ...result,
      model: { requests: fake.requests, unexpected: fake.unexpected },
      egress: proxy.connections,
      sandbox,
    };
    runs.push(observation);
    return observation;
  } finally {
    await Promise.all([fake.close(), proxy.close()]);
  }
}

/** User settings that send every model request to the fake model. */
export function fakeProviderSettings(baseUrl: string): Record<string, unknown> {
  return {
    providers: {
      fake: {
        type: 'openai-compatible',
        baseUrl,
        apiKey: FAKE_API_KEY,
        model: FAKE_MODEL,
      },
    },
    model: { name: `fake/${FAKE_MODEL}` },
  };
}

function spawnCli(
  args: string[],
  env: Record<string, string>,
  cwd: string,
  stdin: string,
): Promise<Pick<Observation, 'exitCode' | 'timedOut' | 'stdout' | 'stderr'>> {
  return new Promise((resolve, reject) => {
    // Detached puts the CLI in its own process group so its descendants can
    // be reaped with it.
    const cli = qwen(...args);
    const child = spawn(cli.command, cli.args, {
      cwd,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, RUN_TIMEOUT_MS);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      killGroup(child.pid);
      resolve({ exitCode: code, timedOut, stdout, stderr });
    });
  });
}

export function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

export async function until<T>(
  what: string,
  probe: () => Promise<T | undefined> | T | undefined,
  onTimeout?: () => string,
): Promise<T> {
  const deadline = Date.now() + 45_000;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      const detail = onTimeout ? `\n${onTimeout()}` : '';
      throw new Error(`timed out waiting for ${what}${detail}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** `root` and every process below it, wherever their process groups are. */
export function processTree(root: number): number[] {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const tree = [root];
  for (const pid of tree) {
    for (const [child, parent] of rows) if (parent === pid) tree.push(child!);
  }
  return tree;
}

export function killAll(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

async function startBlackHoleProxy(): Promise<{
  url: string;
  readonly connections: number;
  close(): Promise<void>;
}> {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get connections() {
      return connections;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function merge(
  base: Record<string, unknown>,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const prev = out[key];
    out[key] = isRecord(prev) && isRecord(value) ? merge(prev, value) : value;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MARKER = 'shell-ran.txt';

/** A model script whose single shell call leaves a marker file in the project. */
export const SHELL_SCRIPT: Step[] = [
  toolCall('Bash', { command: `touch ${MARKER}`, description: 'touch' }),
  reply('done'),
];

export function shellRan(r: Observation): boolean {
  return existsSync(path.join(r.sandbox.project, MARKER));
}

/** Parses stream-json stdout into frames; throws on any non-JSON line. */
export function frames(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
