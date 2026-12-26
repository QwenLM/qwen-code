/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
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

export async function getFilterNeutralizationEnv(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<Record<string, string>> {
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
    if ((error as { code?: unknown }).code === 1) return {};
    throw error;
  }
  const drivers = new Set<string>();
  for (const key of listing.split('\0')) {
    const match = /^filter\.(.*)\.(?:smudge|clean|process|required)$/i.exec(
      key,
    );
    if (match) drivers.add(match[1]!);
  }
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

export async function runGitWithFilterNeutralization(
  cwd: string,
  args: string[],
  options: {
    env?: Readonly<Record<string, string | undefined>>;
    maxBuffer?: number;
    timeoutMs?: number;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const filterEnv = await getFilterNeutralizationEnv(cwd, options.env);
  const { stdout, stderr } = await execFileAsync(
    'git',
    [...NO_EXEC_CONFIG, ...noHooksConfig(cwd), ...args],
    {
      cwd,
      env: { ...gitEnv(options.env), ...filterEnv },
      timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
    },
  );
  return { stdout, stderr };
}
