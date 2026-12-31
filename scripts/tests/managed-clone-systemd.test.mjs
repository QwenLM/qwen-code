/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const server = new URL('../../packages/managed-agent-server/', import.meta.url);
const examples = new URL('clone-systemd/', server);
const roles = ['manager', 'relay', 'server'];

test('Clone examples cannot start, install or pull in another role', () => {
  const files = roles.map((role) => `qwen-clone-${role}@.service.example`);
  assert.deepEqual(readdirSync(examples).sort(), files);
  for (const [index, role] of roles.entries()) {
    const prerequisites = ['guard', ...roles.slice(0, index)]
      .map((name) => `qwen-clone-${name}@%i.service`)
      .join(' ');
    const account = role === 'manager' ? 'root' : `qwen-clone-${role}`;
    const lines = readFileSync(new URL(files[index], examples), 'utf8')
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith('#'));
    assert.deepEqual(lines, [
      '[Unit]',
      `Description=Disabled Clone ${role} reference (%i)`,
      'RefuseManualStart=yes',
      `Requisite=${prerequisites}`,
      `After=${prerequisites}`,
      '[Service]',
      'Type=notify',
      `User=${account}`,
      `Group=${account}`,
      'Slice=qwenclone.slice',
      'Restart=no',
      'KillMode=control-group',
      'ExecStart=/usr/bin/false',
    ]);
  }
});

test('shipped units retain their Worker policies and exclude Clone examples', () => {
  const shipped = new URL('distribution/systemd/', server);
  for (const [unit, mode] of [
    ['qwen-managed-agent-server.service', 'process'],
    ['qwen-hosted-harness.service', 'mixed'],
  ]) {
    const text = readFileSync(new URL(unit, shipped), 'utf8');
    assert.deepEqual(text.match(/^KillMode=.*$/gm), [`KillMode=${mode}`]);
    assert.doesNotMatch(text, /qwen-clone-|qwenclone\.slice/);
  }
  assert.equal(
    readdirSync(shipped).some((name) => name.includes('clone')),
    false,
  );
  const packager = new URL(
    '../package-managed-agent-reference.mjs',
    import.meta.url,
  );
  assert.doesNotMatch(
    readFileSync(packager, 'utf8'),
    /clone-systemd|qwen-clone-/,
  );
});
