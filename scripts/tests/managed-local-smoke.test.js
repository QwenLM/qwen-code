/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSanitizedChildEnv,
  parseSmokeArgs,
  parseWebShellReadyLine,
  resolveCliEntry,
  resolveServerJar,
} from '../run-managed-local-smoke.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-local-smoke-ut-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('run-managed-local-smoke helpers', () => {
  it('strips leaked serve/runtime env vars and isolates HOME, QWEN_HOME, and runtime dir', () => {
    const env = buildSanitizedChildEnv({
      baseEnv: {
        PATH: '/usr/bin',
        JAVA_HOME: '/opt/jdk-21',
        QWEN_CODE_SERVE: '1',
        QWEN_SERVE_MCP_BUDGET_MODE: 'off',
        QWEN_SERVE_CLIENT_MCP_OVER_WS: '1',
        QWEN_RUNTIME_DIR: '/leaked/runtime',
        QWEN_VERIFY_CONTEXT: 'ci',
        QWEN_CODE_SESSION_ID: 'session-123',
        QWEN_CODE_WORKSPACE: '/leaked/ws',
      },
      homeDir: '/tmp/isolated-home',
      qwenHomeDir: '/tmp/isolated-qwen',
      runtimeDir: '/tmp/isolated-runtime',
    });
    expect(env.JAVA_HOME).toBe('/opt/jdk-21');
    expect(env.HOME).toBe('/tmp/isolated-home');
    expect(env.QWEN_HOME).toBe('/tmp/isolated-qwen');
    expect(env.QWEN_MANAGED_LOCAL_RUNTIME_DIR).toBe('/tmp/isolated-runtime');
    for (const leaked of [
      'QWEN_CODE_SERVE',
      'QWEN_SERVE_MCP_BUDGET_MODE',
      'QWEN_SERVE_CLIENT_MCP_OVER_WS',
      'QWEN_RUNTIME_DIR',
      'QWEN_VERIFY_CONTEXT',
      'QWEN_CODE_SESSION_ID',
      'QWEN_CODE_WORKSPACE',
    ]) {
      expect(env[leaked]).toBeUndefined();
    }
  });

  it('prefers the fresher built CLI entry and rejects missing builds', () => {
    const root = makeTempDir();
    expect(() => resolveCliEntry({ root, env: {} })).toThrow(/npm run build/u);

    const workspaceEntry = path.join(root, 'packages/cli/dist/index.js');
    const workspaceWeb = path.join(root, 'packages/web-shell/dist/index.html');
    const bundleEntry = path.join(root, 'dist/cli.js');
    const bundleWeb = path.join(root, 'dist/web-shell/index.html');
    for (const file of [workspaceEntry, workspaceWeb, bundleEntry, bundleWeb]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'stub');
    }
    const older = new Date(Date.now() - 60_000);
    const newer = new Date(Date.now());
    fs.utimesSync(bundleEntry, older, older);
    fs.utimesSync(workspaceEntry, newer, newer);
    expect(resolveCliEntry({ root, env: {} })).toBe(workspaceEntry);

    fs.utimesSync(bundleEntry, newer, newer);
    fs.utimesSync(workspaceEntry, older, older);
    expect(resolveCliEntry({ root, env: {} })).toBe(bundleEntry);

    const managedServeFile = path.join(
      root,
      'packages/cli/dist/src/serve/managed-local-serve.js',
    );
    fs.mkdirSync(path.dirname(managedServeFile), { recursive: true });
    fs.writeFileSync(managedServeFile, 'stub');
    const newest = new Date(Date.now() + 5_000);
    fs.utimesSync(managedServeFile, newest, newest);
    expect(resolveCliEntry({ root, env: {} })).toBe(workspaceEntry);
  });

  it('resolves the packaged server JAR from pom.xml version', () => {
    const root = makeTempDir();
    const pom = path.join(root, 'packages/managed-agent-server/pom.xml');
    const jar = path.join(
      root,
      'packages/managed-agent-server/server/target/qwen-managed-agent-server-0.1.0-alpha-exec.jar',
    );
    fs.mkdirSync(path.dirname(pom), { recursive: true });
    fs.writeFileSync(
      pom,
      '<project><artifactId>qwen-managed-agent-parent</artifactId><version>0.1.0-alpha</version></project>',
    );
    expect(() => resolveServerJar({ root, env: {} })).toThrow(
      /Managed server JAR not found/u,
    );
    fs.mkdirSync(path.dirname(jar), { recursive: true });
    fs.writeFileSync(jar, 'jar');
    expect(resolveServerJar({ root, env: {} })).toBe(jar);
  });

  it('parses the WebShell ready line with URL-encoded token and rejects unknown CLI flags', () => {
    const parsed = parseWebShellReadyLine(
      'Starting Managed local services. Data: /tmp/d\n' +
        'Managed workspaces: /tmp/d/workspaces\n' +
        'WebShell: http://127.0.0.1:45678/#token=abc%2Bdef%3D\n',
    );
    expect(parsed).toEqual({
      url: 'http://127.0.0.1:45678',
      token: 'abc+def=',
    });
    expect(
      parseWebShellReadyLine('Starting Managed local services.'),
    ).toBeNull();
    expect(() => parseSmokeArgs(['--unknown'])).toThrow(/Unknown option/u);
    expect(
      parseSmokeArgs([
        '--runtime-dir',
        '/tmp/rt',
        '--summary-json',
        '/tmp/s.json',
      ]),
    ).toEqual({
      cliEntry: undefined,
      runtimeDir: '/tmp/rt',
      serverJar: undefined,
      summaryJson: '/tmp/s.json',
    });
  });
});
