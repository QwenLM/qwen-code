/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { gitEnv } from './git-branches.js';
import { NO_EXEC_CONFIG } from './gitUtils.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

export function noHooksConfig(cwd: string): string[] {
  return ['-c', `core.hooksPath=${path.join(cwd, '.git', 'HEAD')}`];
}

async function configuredFilterDrivers(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<Set<string>> {
  let listing = '';
  try {
    const result = await execFileAsync(
      'git',
      [
        ...NO_EXEC_CONFIG,
        ...noHooksConfig(cwd),
        'config',
        '--null',
        '--name-only',
        '--get-regexp',
        '^filter\\.',
      ],
      {
        cwd,
        env: gitEnv(env),
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
      },
    );
    listing = result.stdout;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return new Set();
    throw error;
  }
  const drivers = new Set<string>();
  for (const key of listing.split('\0')) {
    const match =
      /^filter\.([\s\S]*)\.(?:smudge|clean|process|required)$/i.exec(key);
    if (match) drivers.add(match[1]!);
  }
  return drivers;
}

export async function getFilterNeutralizationEnv(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<Record<string, string>> {
  const drivers = await configuredFilterDrivers(cwd, env);
  const configEnv: Record<string, string> = {};
  let index = 0;
  for (const driver of drivers) {
    for (const [field, value] of [
      ['smudge', ''],
      ['clean', ''],
      ['process', ''],
      ['required', 'false'],
    ] as const) {
      configEnv[`GIT_CONFIG_KEY_${index}`] = `filter.${driver}.${field}`;
      configEnv[`GIT_CONFIG_VALUE_${index}`] = value;
      index += 1;
    }
  }
  if (index > 0) configEnv['GIT_CONFIG_COUNT'] = String(index);
  return configEnv;
}

export async function hasFilterAttributes(
  cwd: string,
  paths: readonly string[],
): Promise<boolean> {
  if (paths.length === 0) return false;
  const child = spawn(
    'git',
    [
      ...NO_EXEC_CONFIG,
      ...noHooksConfig(cwd),
      'check-attr',
      '-a',
      '-z',
      '--stdin',
    ],
    {
      cwd,
      env: gitEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const chunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stdin.on('error', () => {});
  const closed = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(`git check-attr failed with exit code ${String(code)}`),
        );
    });
  });
  child.stdin.end(paths.join('\0') + '\0');
  await closed;
  const output = Buffer.concat(chunks);
  let offset = 0;
  const readField = (): Buffer | undefined => {
    const end = output.indexOf(0, offset);
    if (end < 0) return undefined;
    const field = output.subarray(offset, end);
    offset = end + 1;
    return field;
  };
  while (offset < output.length) {
    const pathField = readField();
    const attrField = readField();
    const valueField = readField();
    if (!pathField || !attrField || !valueField) {
      throw new Error('Unexpected git check-attr output');
    }
    if (attrField.toString('latin1').toLowerCase() === 'filter') {
      if (valueField.toString('latin1') !== 'unset') return true;
      if ((await configuredFilterDrivers(cwd)).has('unset')) return true;
    }
  }
  return false;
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
