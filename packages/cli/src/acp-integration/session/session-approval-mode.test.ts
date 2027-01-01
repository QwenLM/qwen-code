/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { resetHomeEnvBootstrapForTesting } from '../../config/settings.js';
import {
  readWorkspaceApprovalModePin,
  resolveSessionUnattendedChildApprovalMode,
} from './session-approval-mode.js';

describe('readWorkspaceApprovalModePin', () => {
  let tmpDir: string;
  let workspace: string;
  const originalQwenHome = process.env['QWEN_HOME'];
  const originalRuntime = process.env['QWEN_RUNTIME_DIR'];
  const originalSystemSettings = process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
  const originalSystemDefaults = process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-approval-pin-'));
    workspace = path.join(tmpDir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'qwen-home'), { recursive: true });
    process.env['QWEN_HOME'] = path.join(tmpDir, 'qwen-home');
    process.env['QWEN_RUNTIME_DIR'] = tmpDir;
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
      tmpDir,
      'system-settings.json',
    );
    process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
      tmpDir,
      'system-defaults.json',
    );
    resetHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    restoreEnv('QWEN_HOME', originalQwenHome);
    restoreEnv('QWEN_RUNTIME_DIR', originalRuntime);
    restoreEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', originalSystemSettings);
    restoreEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', originalSystemDefaults);
    resetHomeEnvBootstrapForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('fails closed on a malformed workspace file without rewriting it', () => {
    const settingsPath = writeRaw('{"tools": {"approvalMode": "plan",}}');
    const before = fs.readFileSync(settingsPath, 'utf8');

    expect(readWorkspaceApprovalModePin(workspace)).toEqual({
      unreadable: true,
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
    expect(
      resolveSessionUnattendedChildApprovalMode(fakeConfig(workspace)),
    ).toBe(ApprovalMode.DEFAULT);
  });

  it('fails closed on a present non-string pin without coercing it', () => {
    writeRaw(JSON.stringify({ tools: { approvalMode: 123 } }));
    expect(readWorkspaceApprovalModePin(workspace)).toEqual({
      unreadable: true,
    });
    expect(
      resolveSessionUnattendedChildApprovalMode(fakeConfig(workspace)),
    ).toBe(ApprovalMode.DEFAULT);
  });

  it('fails closed on a one-element array pin instead of coercing it to a mode', () => {
    writeRaw(JSON.stringify({ tools: { approvalMode: ['yolo'] } }));
    expect(readWorkspaceApprovalModePin(workspace)).toEqual({
      unreadable: true,
    });
    expect(
      resolveSessionUnattendedChildApprovalMode(fakeConfig(workspace)),
    ).toBe(ApprovalMode.DEFAULT);
  });

  it('honors a pin when $version is an unsupported string', () => {
    writeRaw(
      JSON.stringify({ $version: '4', tools: { approvalMode: 'plan' } }),
    );
    expect(readWorkspaceApprovalModePin(workspace)).toEqual({
      pin: 'plan',
      unreadable: false,
    });
    expect(
      resolveSessionUnattendedChildApprovalMode(fakeConfig(workspace)),
    ).toBe(ApprovalMode.PLAN);
  });

  it('does not rewrite a version-less workspace settings file', () => {
    const original = '{"tools":{"approvalMode":"plan"}}';
    const settingsPath = writeRaw(original);
    expect(readWorkspaceApprovalModePin(workspace)).toEqual({
      pin: 'plan',
      unreadable: false,
    });
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(original);
  });

  function writeRaw(contents: string): string {
    const dir = path.join(workspace, '.qwen');
    fs.mkdirSync(dir, { recursive: true });
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, contents, 'utf8');
    return settingsPath;
  }
});

function fakeConfig(workspace: string): Config {
  return {
    getTargetDir: () => workspace,
    getApprovalMode: () => ApprovalMode.DEFAULT,
    isSafeMode: () => false,
    getBareMode: () => false,
    isApprovalModeExplicitlyChosen: () => false,
  } as unknown as Config;
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
