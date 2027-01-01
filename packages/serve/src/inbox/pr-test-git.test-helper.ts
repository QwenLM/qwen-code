/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';

export async function createGitShim(
  root: string,
  options: { version?: string; log?: string; logEnv?: boolean } = {},
) {
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });
  const realGit = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
  }).trim();
  const lines = ['#!/bin/sh'];
  if (options.log) {
    lines.push(
      options.logEnv
        ? `printf 'ARGS=%s|ASKPASS=%s|SSH=%s|NO_LAZY=%s\\n' "$*" "\${GIT_ASKPASS-}" "\${GIT_SSH_COMMAND-}" "\${GIT_NO_LAZY_FETCH-}" >> '${options.log}'`
        : `printf '%s\\n' "$*" >> '${options.log}'`,
    );
  }
  if (options.version)
    lines.push(
      `case " $* " in *" --version "*) printf '%s\\n' '${options.version}'; exit 0;; esac`,
    );
  lines.push(`exec '${realGit}' "$@"`);
  await writeFile(join(bin, 'git'), `${lines.join('\n')}\n`, { mode: 0o755 });
  return bin;
}

export function installSupportedGitEnv() {
  let root = '';
  let path = '';
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'pr-git-shim-'));
    const bin = await createGitShim(root, { version: 'git version 2.56.0' });
    path = `${bin}:${process.env['PATH'] ?? ''}`;
  });
  beforeEach(() => {
    vi.stubEnv('PATH', path);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });
}
