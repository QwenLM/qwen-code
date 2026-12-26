/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resetJsInterpreterCacheForTests } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonDiscoveryRecord } from './daemon-discovery.js';
import { resolveRestrictedCliBundle } from './inbox/restricted-runtime.js';
import {
  ExtraCaInspectionError,
  extractCertificateBlocks,
} from './pem-certificate-blocks.js';
import { verifyWorkerTlsTrust } from './run-qwen-serve.js';
import { buildSessionSendServer } from './session-agents/orchestrator.js';
import {
  buildDaemonRestartPlan,
  buildDaemonStartArgs,
  resolveCliEntry,
} from './support/commands/daemon.js';

const VIRTUAL_ENTRY = '/$bunfs/root/packages/qwen/dist/aot/entry.js';
const SEND = ['agents', 'session-send-mcp', '--url', 'http://127.0.0.1/send'];
const RECORD: DaemonDiscoveryRecord = {
  v: 1,
  pid: 1,
  port: 4170,
  hostname: '127.0.0.1',
  url: 'http://127.0.0.1:4170',
  workspaces: ['/project'],
  primaryWorkspace: '/project',
  startedAt: '2026-01-01T00:00:00.000Z',
  auth: 'none',
  web: true,
  requireAuth: false,
};

let root: string;
let script: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'single-file-')));
  script = path.join(root, 'cli.js');
  writeFileSync(script, '');
  vi.stubEnv('QWEN_CLI_ENTRY', undefined);
  resetJsInterpreterCacheForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetJsInterpreterCacheForTests();
  rmSync(root, { recursive: true, force: true });
});

function runAs(execPath: string, entry: string, compiled: boolean): void {
  vi.stubGlobal('process', {
    ...process,
    execPath,
    argv: [execPath, entry],
    execArgv: [],
    versions: compiled
      ? { ...process.versions, bun: '1.5.0' }
      : process.versions,
  });
  if (compiled) vi.stubGlobal('Bun', { isStandaloneExecutable: true });
}

const startArgs = (entry: string) =>
  buildDaemonStartArgs({
    entry,
    port: 4170,
    hostname: '127.0.0.1',
    workspaces: [],
    web: true,
    requireAuth: false,
  });

describe('how the daemon starts this CLI again', () => {
  it('names the script on Node', () => {
    const node = process.execPath;
    runAs(node, script, false);
    expect(resolveCliEntry()).toBe(script);
    const { command, args } = startArgs(script);
    expect(command).toBe(node);
    expect(args.slice(0, 2)).toEqual([script, 'serve']);
    expect(
      buildSessionSendServer('http://127.0.0.1/send', 'token'),
    ).toMatchObject({ command: node, args: [script, ...SEND] });
    expect(resolveRestrictedCliBundle()).toBe(script);
  });

  it.each([
    ['the 0.x AOT directory', 'lib/qwen-aot'],
    ['the single-file executable', 'bin/qwen'],
  ])('starts the executable itself in %s', (_name, file) => {
    const executable = path.join(root, file);
    runAs(executable, VIRTUAL_ENTRY, true);
    expect(resolveCliEntry()).toBe(executable);
    const { command, args } = startArgs(executable);
    expect(command).toBe(executable);
    expect(args[0]).toBe('serve');
    const restart = buildDaemonRestartPlan(RECORD, {}, executable);
    expect(restart.command).toBe(executable);
    expect(restart.stopArgs?.slice(0, 2)).toEqual(['daemon', 'stop']);
    expect(restart.startArgs?.slice(0, 2)).toEqual(['daemon', 'start']);
    expect(
      buildSessionSendServer('http://127.0.0.1/send', 'token'),
    ).toMatchObject({ command: executable, args: SEND });
    expect(resolveRestrictedCliBundle(() => script)).toBeUndefined();
  });

  it('refuses to run scripts with the single-file executable', async () => {
    runAs(path.join(root, 'bin/qwen'), VIRTUAL_ENTRY, true);
    const reason = 'not supported in the single-file executable';
    expect(() => startArgs(script)).toThrow(reason);
    expect(() => extractCertificateBlocks('')).toThrow(ExtraCaInspectionError);
    expect(() => extractCertificateBlocks('')).toThrow(reason);
    await expect(
      verifyWorkerTlsTrust({
        daemonUrl: 'https://127.0.0.1:1',
        caCertPath: script,
      }),
    ).rejects.toThrow(reason);
  });
});
