/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { parse } from 'yaml';

const directories = [];
afterEach(() =>
  directories
    .splice(0)
    .forEach((path) => rmSync(path, { recursive: true, force: true })),
);
const write = (root, path, data) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), data);
};

it.skipIf(process.platform === 'win32').each([
  ['current', '', 'mirrors.aliyun.com', 'selected by probe'],
  [
    'pinned',
    'mirror.example:8080',
    'mirror.example:8080',
    'configured by runner',
  ],
  [
    'invalid',
    'mirror.example unexpected',
    'mirrors.aliyun.com',
    'Ignoring invalid APT_MIRROR',
  ],
  ['older', '', '', 'Selected release ref has no apt mirror helper'],
])(
  'preserves the isolated SDK image and handles apt configuration (%s)',
  (source, aptMirror, expectedMirror, diagnostic) => {
    const root = mkdtempSync(join(tmpdir(), 'sdk-image-'));
    directories.push(root);
    const step = parse(
      readFileSync('.github/workflows/release-sdk.yml', 'utf8'),
    ).jobs['release-sdk'].steps.find(
      (step) => step.name === 'Run SDK Integration Tests',
    );
    const commands = {
      npm: `printf "%s\\n" "$*" >> "$TRACE"
      if [ "$2" = build:sandbox ]; then
        printf 'build flags: %s\\n' "$BUILD_SANDBOX_FLAGS" >> "$TRACE"
      fi`,
      curl: `for arg do
        case "$arg" in
          http://mirrors.aliyun.com/*) printf '206 2000000'; exit 0 ;;
        esac
      done
      printf '206 100000'`,
      docker: `if [ "$1" = image ]; then
      printf '%s\\n' "$*" >> "$TRACE"
      echo sha256:tested-image
    fi`,
      npx: 'printf "%s %s\\n" "$QWEN_SANDBOX" "$QWEN_SANDBOX_IMAGE" >> "$TRACE"',
      xargs: 'exit 0',
    };
    for (const [name, body] of Object.entries(commands)) {
      write(root, `bin/${name}`, `#!/bin/sh\n${body}\n`);
      chmodSync(join(root, 'bin', name), 0o755);
    }
    const mirrorHelper = '.github/scripts/apt-mirror-probe.sh';
    if (source !== 'older') {
      write(root, mirrorHelper, readFileSync(mirrorHelper));
    }
    const trace = join(root, 'trace');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${root}/bin:${process.env.PATH}`,
        TRACE: trace,
        APT_MIRROR: aptMirror,
        BUILD_SANDBOX_FLAGS: '--build-arg EXISTING=1',
        ...(step.env?.APT_MIRROR !== undefined
          ? { APT_MIRROR: step.env.APT_MIRROR }
          : {}),
        RELEASE_CONTAINER_OWNER: '123-1-release-sdk',
      },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(diagnostic);
    expect(readFileSync(trace, 'utf8').trim().split('\n')).toEqual([
      'run test:integration:sdk:sandbox:none',
      'run build:sandbox -- --no-prune -i qwen-sdk-release:123-1-release-sdk',
      `build flags: --build-arg EXISTING=1${expectedMirror ? ` --build-arg APT_MIRROR=${expectedMirror}` : ''}`,
      'image inspect --format {{.Id}} qwen-sdk-release:123-1-release-sdk',
      'docker sha256:tested-image',
    ]);
  },
);
