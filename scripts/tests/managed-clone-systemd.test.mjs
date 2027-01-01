/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

// Run by node --test in release-managed-agent-reference.yml; Vitest skips .mjs.
const server = new URL('../../packages/managed-agent-server/', import.meta.url);
const examples = new URL('clone-systemd/', server);
const roles = ['manager', 'relay', 'server'];
const warnings = {
  manager: 'The external guard must outlive all roles (D69).',
  relay: 'Ordering does not establish lease adoption (D69).',
  server: 'Freeze externally before stopping any role (D69).',
};

test('Clone examples cannot start, install or pull in another role', () => {
  const files = roles.map((role) => `qwen-clone-${role}@.service.example`);
  assert.deepEqual(readdirSync(examples).sort(), files);
  for (const [index, role] of roles.entries()) {
    const prerequisites = ['guard', ...roles.slice(0, index)]
      .map((name) => `qwen-clone-${name}@%i.service`)
      .join(' ');
    const account = role === 'manager' ? 'root' : `qwen-clone-${role}`;
    const source = readFileSync(new URL(files[index], examples), 'utf8');
    assert.ok(
      source.startsWith(`# Not installable. ${warnings[role]}\n`),
      role,
    );
    const lines = source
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

test('shipped distribution retains Worker policies and excludes Clone', () => {
  const shipped = new URL('distribution/systemd/', server);
  for (const [unit, mode] of [
    ['qwen-managed-agent-server.service', 'process'],
    ['qwen-hosted-harness.service', 'mixed'],
  ]) {
    const text = readFileSync(new URL(unit, shipped), 'utf8');
    assert.deepEqual(text.match(/^KillMode=.*$/gm), [`KillMode=${mode}`]);
  }
  const shippedFiles = readdirSync(shipped);
  for (const unit of [
    'qwen-managed-upgrade.service',
    'qwen-managed-upgrade.socket',
  ]) {
    assert.ok(shippedFiles.includes(unit), unit);
  }
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      assert.doesNotMatch(entry.name, /clone/i, entry.name);
      assert.equal(entry.isSymbolicLink(), false, entry.name);
      const url = new URL(
        `${entry.name}${entry.isDirectory() ? '/' : ''}`,
        dir,
      );
      if (entry.isDirectory()) walk(url);
      else files.push({ name: entry.name, url });
    }
  };
  walk(new URL('distribution/', server));
  for (const { name, url } of files) {
    assert.doesNotMatch(readFileSync(url, 'utf8'), /clone/i, name);
  }
  const packager = new URL(
    '../package-managed-agent-reference.mjs',
    import.meta.url,
  );
  assert.doesNotMatch(
    readFileSync(packager, 'utf8'),
    /clone-systemd|qwen-clone-/,
  );
});
