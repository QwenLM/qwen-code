/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { gitEnv } from './git-branches.js';
import {
  NO_EXEC_CONFIG,
  getConfiguredFilterNames,
  getFilterDisabledConfigEnv,
} from './gitUtils.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

export function noHooksConfig(cwd: string): string[] {
  return ['-c', `core.hooksPath=${path.join(cwd, '.git', 'HEAD')}`];
}

export async function getFilterNeutralizationEnv(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<Record<string, string>> {
  return getFilterDisabledConfigEnv(cwd, gitEnv(env));
}

export async function hasFilterAttributes(
  cwd: string,
  paths: readonly string[],
  options: { cached?: boolean } = {},
): Promise<boolean> {
  if (paths.length === 0) return false;
  const env = gitEnv();
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(
      'git',
      [
        ...NO_EXEC_CONFIG,
        ...noHooksConfig(cwd),
        'check-attr',
        ...(options.cached ? ['--cached'] : []),
        '-a',
        '-z',
        '--stdin',
      ],
      {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let settled = false;
    let totalBytes = 0;
    let carry = Buffer.alloc(0);
    const fields: Buffer[] = [];
    let filterValue: 'none' | 'unset' | 'unsafe' = 'none';
    let failure: Error | undefined;
    const finish = (error?: Error, result = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const fail = (message: string) => {
      if (failure || settled) return;
      failure = new Error(message);
      child.kill('SIGKILL');
    };
    const timer = setTimeout(
      () => fail('git check-attr timed out'),
      GIT_TIMEOUT_MS,
    );
    child.stdin.on('error', () => {});
    child.stderr.on('data', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure || settled) return;
      totalBytes += chunk.length;
      if (totalBytes > GIT_MAX_BUFFER) {
        fail('git check-attr output exceeded buffer limit');
        return;
      }
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0;
      let end = data.indexOf(0, start);
      while (end !== -1) {
        fields.push(data.subarray(start, end));
        start = end + 1;
        if (fields.length === 3) {
          const attr = fields[1]!.toString('latin1').toLowerCase();
          const value = fields[2]!.toString('latin1');
          fields.length = 0;
          if (attr === 'filter') {
            if (value !== 'unset') {
              filterValue = 'unsafe';
              child.kill('SIGKILL');
              finish(undefined, true);
              return;
            }
            if (filterValue !== 'unsafe') filterValue = 'unset';
          }
        }
        end = data.indexOf(0, start);
      }
      carry =
        start >= data.length
          ? Buffer.alloc(0)
          : Buffer.from(data.subarray(start));
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (failure) return finish(failure);
      if (filterValue === 'unsafe') return finish(undefined, true);
      if (code !== 0) {
        finish(
          new Error(`git check-attr failed with exit code ${String(code)}`),
        );
        return;
      }
      if (filterValue === 'unset') {
        getConfiguredFilterNames(cwd, env).then(
          (names) => finish(undefined, names.includes('unset')),
          (error) =>
            finish(error instanceof Error ? error : new Error(String(error))),
        );
        return;
      }
      finish(undefined, false);
    });
    child.stdin.end(paths.join('\0') + '\0');
  });
}

export async function runGitWithFilterNeutralization(
  cwd: string,
  args: string[],
  options: {
    env?: Readonly<Record<string, string | undefined>>;
    maxBuffer?: number;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const filterEnv = await getFilterNeutralizationEnv(cwd, options.env);
  const { stdout, stderr } = await execFileAsync(
    'git',
    [...NO_EXEC_CONFIG, ...noHooksConfig(cwd), ...args],
    {
      cwd,
      env: { ...gitEnv(options.env), ...filterEnv },
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
    },
  );
  return { stdout, stderr };
}
