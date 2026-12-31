/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { wrapCommandWithExecutionPolicy } from '../../packages/core/dist/src/services/shell-execution-policy.js';

test('Bubblewrap lets Python write session artifacts and /tmp while keeping input read-only', async (t) => {
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid(), 0);
  const sessionRoot = await mkdtemp('/var/tmp/qwen-shell-policy-');
  t.after(() => rm(sessionRoot, { recursive: true, force: true }));
  const cwd = path.join(sessionRoot, 'analysis');
  await mkdir(cwd);
  const input = path.join(cwd, 'input.txt');
  await writeFile(input, '42');

  const instruction = path.join(cwd, 'instruction.txt');
  const config = path.join(cwd, 'config');
  const nested = path.join(config, 'internal.txt');
  await mkdir(config);
  await writeFile(instruction, 'private instruction');
  await writeFile(nested, 'private config');
  const script = `
import errno
from pathlib import Path

# A nodev bind may deny the open instead of returning EOF.
try:
    assert Path('instruction.txt').read_bytes() == b''
except PermissionError as error:
    assert error.errno == errno.EACCES
assert list(Path('config').iterdir()) == []
assert not Path('config/internal.txt').exists()
source = Path('input.txt')
value = int(source.read_text())
root = Path.cwd().parent
(Path('/tmp') / root.name).write_text(str(value))
(root / 'artifacts' / 'result.txt').write_text(str(value * 2))
try:
    source.write_text('changed')
except OSError as error:
    if error.errno != errno.EROFS:
        raise
else:
    raise AssertionError('input was writable')
`;
  const wrapped = wrapCommandWithExecutionPolicy(
    {
      executable: '/usr/bin/python3',
      args: ['-I', '-c', script],
      cwd,
      env: { PATH: '/usr/bin:/bin' },
    },
    {
      enabled: true,
      filesystem: 'read-only',
      sessionRoot,
      writablePaths: [],
      maskedPaths: [instruction, config],
      writableCwdSubdirs: ['artifacts'],
      tempCwdSubdir: 'scratch',
      failClosed: true,
    },
  );
  assert.equal(wrapped.isolated, true);
  execFileSync(wrapped.executable, wrapped.args, {
    env: wrapped.env,
    timeout: 10_000,
  });
  assert.equal(await readFile(instruction, 'utf8'), 'private instruction');
  assert.equal(await readFile(nested, 'utf8'), 'private config');
  assert.equal(await readFile(input, 'utf8'), '42');
  assert.equal(
    await readFile(path.join(sessionRoot, 'artifacts', 'result.txt'), 'utf8'),
    '84',
  );
  assert.equal(
    await readFile(
      path.join(sessionRoot, 'scratch', path.basename(sessionRoot)),
      'utf8',
    ),
    '42',
  );
});
