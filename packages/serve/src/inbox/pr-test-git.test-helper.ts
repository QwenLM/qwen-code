/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function createGitShim(
  root: string,
  options: {
    version?: string;
    log?: string;
    logEnv?: boolean;
    stripNoLazy?: boolean;
    silentNoLazy?: boolean;
    hideFilterWarning?: boolean;
  } = {},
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
  if (options.stripNoLazy) lines.push('unset GIT_NO_LAZY_FETCH');
  if (options.silentNoLazy)
    lines.push(
      `case " $* " in *" cat-file -e "*) if [ -n "\${GIT_NO_LAZY_FETCH-}" ]; then exit 1; fi;; esac`,
    );
  if (options.hideFilterWarning) {
    lines.push(
      `errfile=$(mktemp)`,
      `'${realGit}' "$@" 2>"$errfile"`,
      `code=$?`,
      `grep -v 'filtering not recognized by server' "$errfile" >&2 || true`,
      `rm -f "$errfile"`,
      `exit $code`,
    );
  } else {
    lines.push(`exec '${realGit}' "$@"`);
  }
  await writeFile(join(bin, 'git'), `${lines.join('\n')}\n`, { mode: 0o755 });
  return bin;
}
