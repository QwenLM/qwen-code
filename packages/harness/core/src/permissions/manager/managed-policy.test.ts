/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SettingsService } from '@qwen-code/resource';
import { SettingsManagedPolicy } from './managed-policy.js';

const roots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'managed-policy-'));
  roots.push(root);
  const userConfigDir = join(root, 'user-config');
  mkdirSync(userConfigDir);
  const policyPath = join(root, 'managed-settings.json');
  const settings = new SettingsService();
  settings.initialize({ userConfigDir, policySettingsPath: policyPath });
  return {
    policyPath,
    policy: new SettingsManagedPolicy(settings),
  };
}

function writePolicy(path: string, document: unknown): void {
  writeFileSync(path, JSON.stringify(document, null, 2));
}

// The enterprise document denies the shell tool and the yolo mode.
function enterprisePolicy(): unknown {
  return {
    rules: [
      {
        subject: { kind: 'tool', toolName: 'shell' },
        behavior: 'deny',
        message: 'enterprise policy: shell tool is not permitted',
      },
      {
        subject: { kind: 'mode', mode: 'yolo' },
        behavior: 'deny',
        message: 'enterprise policy: yolo mode is not permitted',
      },
    ],
  };
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it('keeps the last known policy when the managed file becomes unparseable', () => {
  const { policy, policyPath } = fixture();
  writePolicy(policyPath, enterprisePolicy());

  expect(policy.getRules().deny.policySettings).toEqual(['shell']);
  expect(policy.getModeRestriction('yolo')?.message).toContain(
    'yolo mode is not permitted',
  );

  // A half-written file: exists, but its content cannot be parsed.
  writeFileSync(policyPath, '{"rules": [{"subject": {"kind": "tool"');

  expect(policy.getRules().deny.policySettings).toEqual(['shell']);
  expect(policy.getModeRestriction('yolo')?.message).toContain(
    'yolo mode is not permitted',
  );
});

it('fails closed when the managed file is unreadable before any valid read', () => {
  const { policy, policyPath } = fixture();
  writeFileSync(policyPath, 'not json');

  // The content is unknown, so every tool is denied instead of none.
  expect(policy.getRules().deny.policySettings).toEqual(['*']);
});

it('still treats a removed policy file as withdrawn', () => {
  const { policy, policyPath } = fixture();
  writePolicy(policyPath, enterprisePolicy());
  expect(policy.getRules().deny.policySettings).toEqual(['shell']);

  rmSync(policyPath);

  expect(policy.getRules().deny.policySettings).toBeUndefined();
  expect(policy.getModeRestriction('yolo')).toBeUndefined();
});

it('still treats an explicitly emptied policy file as withdrawn', () => {
  const { policy, policyPath } = fixture();
  writePolicy(policyPath, enterprisePolicy());
  expect(policy.getRules().deny.policySettings).toEqual(['shell']);

  writeFileSync(policyPath, '  \n');

  expect(policy.getRules().deny.policySettings).toBeUndefined();
  expect(policy.getModeRestriction('yolo')).toBeUndefined();
});

it('recovers when a valid policy is written after a failed first read', () => {
  const { policy, policyPath } = fixture();
  writeFileSync(policyPath, 'not json');
  expect(policy.getRules().deny.policySettings).toEqual(['*']);

  writePolicy(policyPath, enterprisePolicy());

  expect(policy.getRules().deny.policySettings).toEqual(['shell']);
});

it('still applies a rewritten valid policy immediately', () => {
  const { policy, policyPath } = fixture();
  writePolicy(policyPath, enterprisePolicy());

  writePolicy(policyPath, {});

  expect(policy.getRules().deny.policySettings).toBeUndefined();
  expect(policy.getModeRestriction('yolo')).toBeUndefined();
});
