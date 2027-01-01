/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sanitizeChildEnv } from '@qwen-code/qwen-code-core/utils/sanitize-child-env.js';
import { MIN_PROGRAM_VERSIONS } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import {
  findCodexExecutable,
  parseSemver,
  probeExecutable,
  PROGRAM_VERSION_TIMEOUT_MS,
} from './program-probe.js';
import {
  readJsonLines,
  scrubAgentEnv,
  spawnAgentProcess,
  terminateAgentProcess,
  type AgentSpawnOptions,
  type AgentProcess,
} from './adapters/agent-process.js';

type Connection = 'signed_in' | 'signed_out' | 'unknown' | 'failed';

function accountStatus(result: Record<string, unknown>): Connection {
  const account = result['account'];
  if (account === null && result['requiresOpenaiAuth'] === true)
    return 'signed_out';
  if (
    account &&
    typeof account === 'object' &&
    'type' in account &&
    (account.type === 'chatgpt' || account.type === 'apiKey')
  )
    return 'signed_in';
  return 'unknown';
}

function handshake(child: AgentProcess, finish: (value: Connection) => void) {
  const send = (message: object) =>
    child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  let initialized = false;
  send({
    id: 1,
    method: 'initialize',
    params: {
      clientInfo: { name: 'qwen-code', title: 'Qwen Code', version: '1' },
    },
  });
  return (line: string) => {
    const message: unknown = JSON.parse(line);
    if (
      !message ||
      typeof message !== 'object' ||
      !('id' in message) ||
      'method' in message ||
      message.id !== (initialized ? 2 : 1)
    )
      return;
    if (
      'error' in message ||
      !('result' in message) ||
      !message.result ||
      typeof message.result !== 'object'
    ) {
      finish(initialized ? 'unknown' : 'failed');
      return;
    }
    if (initialized) {
      finish(accountStatus(message.result as Record<string, unknown>));
      return;
    }
    if (
      !('userAgent' in message.result) ||
      typeof message.result.userAgent !== 'string' ||
      !message.result.userAgent.trim()
    ) {
      finish('failed');
      return;
    }
    initialized = true;
    send({ method: 'initialized' });
    send({ method: 'account/read', id: 2, params: { refreshToken: false } });
  };
}

async function check(
  executable: string,
  args: string[],
  options: AgentSpawnOptions,
): Promise<string> {
  const child = spawnAgentProcess(executable, args, options);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      let done = false;
      const finish = (value: string) => {
        done = true;
        resolve(value);
      };
      const fail = () => {
        done = true;
        reject(new Error('Codex check failed'));
      };
      timer = setTimeout(fail, PROGRAM_VERSION_TIMEOUT_MS);
      child.on('error', fail);
      child.stdin?.on('error', fail);
      child.stderr?.on('error', fail).resume();
      if (!child.stdout || !child.stdin) {
        fail();
        return;
      }
      if (args[0] === '--version') {
        const exit = new Promise<number | null>((resolveExit) =>
          child.once('exit', resolveExit),
        );
        const output = readJsonLines(
          child.stdout,
          (line) => {
            if (!done && parseSemver(line)) finish(line);
          },
          64 * 1024,
        );
        void Promise.all([exit, output]).then(
          ([code]) => (code === 0 ? finish('') : fail()),
          fail,
        );
        return;
      }
      const onLine = handshake(child, finish);
      void readJsonLines(
        child.stdout,
        (line) => {
          if (done) return;
          try {
            onLine(line);
          } catch {
            fail();
          }
        },
        64 * 1024,
      ).then(fail, fail);
    });
  } finally {
    clearTimeout(timer);
    await terminateAgentProcess(child, 250);
  }
}

export function localCodex(cwd: string, env: NodeJS.ProcessEnv) {
  const executable = findCodexExecutable(env, cwd);
  if (!executable) return undefined;
  return { executable, env: scrubAgentEnv(sanitizeChildEnv(env)) };
}

export function probeLocalCodex(
  cwd: string,
  program: NonNullable<ReturnType<typeof localCodex>>,
) {
  return probeExecutable('codex', () =>
    check(program.executable, ['--version'], { cwd, env: program.env }),
  );
}

export async function diagnoseCodex(
  cwd: string,
  env: NodeJS.ProcessEnv,
  active: () => boolean,
) {
  const program = localCodex(cwd, env);
  if (!program) return { status: 'missing' };
  const { executable } = program;
  const options = { cwd, env: program.env };
  const probe = await probeLocalCodex(cwd, program);
  const numbers = parseSemver(probe.version ?? '');
  const version = numbers?.every(Number.isSafeInteger)
    ? numbers.join('.')
    : undefined;
  if (!probe.available)
    return numbers
      ? { status: 'outdated', version, minimum: MIN_PROGRAM_VERSIONS.codex }
      : { status: 'version_failed' };
  if (!active()) return { status: 'failed' };
  const status = await check(
    executable,
    ['app-server', '--listen', 'stdio://'],
    options,
  ).catch(() => 'failed');
  return { status, version };
}
