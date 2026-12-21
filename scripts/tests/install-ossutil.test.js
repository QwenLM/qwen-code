/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const installer = '.github/scripts/install-ossutil.sh';
const cdn = 'https://gosspublic.alicdn.com/ossutil/1.7.19';
const overrideUrl = 'https://mirror.example.test/ossutil.zip';

function install({
  machine,
  url = '',
  sha,
  smokeExit = 0,
  binary = 'ossutil64',
}) {
  const root = mkdtempSync(join(tmpdir(), 'test-install-ossutil-'));
  try {
    const commands = join(root, 'bin');
    const pathFile = join(root, 'github-path');
    const smokeFile = join(root, 'smoked');
    const downloaded = join(root, 'downloaded');
    const archive = join(root, 'fixture.zip');
    mkdirSync(commands);
    writeFileSync(
      join(root, binary),
      `#!/bin/bash\nprintf '%s' "$0" > "$SMOKE_FILE"\nexit ${smokeExit}\n`,
    );
    const zip = spawnSync('zip', ['-q', archive, binary], { cwd: root });
    expect(zip.status, zip.stderr?.toString()).toBe(0);
    const digest = createHash('sha256')
      .update(readFileSync(archive))
      .digest('hex');

    // Only the host architecture and CDN are simulated. Bash, digest checking,
    // extraction, installation and execution of the installed fixture are real.
    writeFileSync(
      join(commands, 'uname'),
      '#!/bin/bash\nprintf "%s\\n" "$MACHINE"\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(commands, 'curl'),
      '#!/bin/bash\nprintf "%s" "${@: -1}" > "$DOWNLOADED"\ncat "$ARCHIVE"\n',
      { mode: 0o755 },
    );
    const res = spawnSync('bash', [installer], {
      encoding: 'utf8',
      env: {
        PATH: `${commands}:${process.env.PATH}`,
        MACHINE: machine,
        RUNNER_TEMP: root,
        GITHUB_PATH: pathFile,
        OSSUTIL_URL: url,
        OSSUTIL_SHA256: sha ?? digest,
        SMOKE_FILE: smokeFile,
        DOWNLOADED: downloaded,
        ARCHIVE: archive,
      },
    });
    const read = (path) =>
      existsSync(path) ? readFileSync(path, 'utf8') : null;
    expect(
      readdirSync(root).filter((name) => name.startsWith('ossutil-install.')),
    ).toEqual([]);
    return {
      res,
      downloaded: read(downloaded),
      path: read(pathFile),
      smoked: read(smokeFile),
      installDir: join(root, 'ossutil-bin'),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== 'linux')('ossutil installer', () => {
  it.each([
    ['x86_64', `${cdn}/ossutil-v1.7.19-linux-amd64.zip`, 'ossutil64', ''],
    ['aarch64', `${cdn}/ossutil-v1.7.19-linux-arm64.zip`, 'ossutil', ''],
    ['aarch64', overrideUrl, 'ossutil64', overrideUrl],
  ])(
    'selects %s -> %s and smoke-tests the job-local binary',
    (machine, expectedUrl, binary, url) => {
      const result = install({ machine, url, binary });
      expect(result.res.status, result.res.stderr).toBe(0);
      expect(result.downloaded).toBe(expectedUrl);
      expect(result.smoked).toBe(join(result.installDir, 'ossutil'));
      expect(result.path).toBe(`${result.installDir}\n`);
    },
  );

  it('rejects unrecognized host architectures before downloading', () => {
    const result = install({ machine: 'riscv64' });
    expect(result.res.status).toBe(1);
    expect(result.res.stderr).toContain('Unsupported ossutil architecture');
    expect(result.downloaded).toBeNull();
    expect(result.path).toBeNull();
  });

  it('rejects a mismatched digest without running the binary', () => {
    const result = install({ machine: 'aarch64', sha: '0'.repeat(64) });
    expect(result.res.status).toBe(1);
    expect(result.res.stderr).toContain('checksum did NOT match');
    expect(result.smoked).toBeNull();
    expect(result.path).toBeNull();
  });

  it('does not advertise a binary that fails its smoke test', () => {
    const result = install({ machine: 'aarch64', smokeExit: 42 });
    expect(result.res.status).toBe(42);
    expect(result.smoked).toBe(join(result.installDir, 'ossutil'));
    expect(result.path).toBeNull();
  });
});
