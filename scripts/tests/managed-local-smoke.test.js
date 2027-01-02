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
  redactToken,
  resolveCliEntry,
  resolveCliVersion,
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
        QWEN_CODE_SERVE_URL: 'http://127.0.0.1:4170',
        QWEN_CODE_SERVE_TOKEN: 'secret',
        QWEN_SERVE_MCP_BUDGET_MODE: 'off',
        QWEN_SERVE_CLIENT_MCP_OVER_WS: '1',
        QWEN_RUNTIME_DIR: '/leaked/runtime',
        QWEN_RUNTIME_BASE_DIR: '/leaked/base',
        QWEN_VERIFY_CONTEXT: 'ci',
        QWEN_CODE_SESSION_ID: 'session-123',
        QWEN_CODE_WORKSPACE: '/leaked/ws',
        QWEN_E2E_REGISTER_STORAGE: '1',
        QWEN_E2E_EXTENSION_CGROUP_ROOT: '/sys/fs/cgroup/e2e',
        NODE_OPTIONS: '--require /nonexistent/preload.cjs',
        BUN_OPTIONS: '--preload /nonexistent',
        CLI_VERSION: '9.9.9',
        QWEN_CODE_RELAUNCH_ARGS: 'serve --port 1',
        QWEN_CODE_STARTUP_VERSION: '9.9.9',
        QWEN_CODE_LAUNCHER_PATH: '/opt/qwen/cli.js',
        QWEN_CODE_MANAGED_NPM_PIN: '0.29.10',
        QWEN_CODE_MANAGED_NPM_UPDATE_VERSION: '0.29.10',
        QWEN_SERVER_TOKEN: 'outer-server-token',
        QWEN_DAEMON_TOKEN: 'outer-daemon-token',
        QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN: 'outer-guard-token',
        QWEN_MANAGED_RUNTIME_BROKER_TOKEN: 'outer-broker-token',
        QWEN_CODE_PRIVATE_ACP_CAPABILITY: 'outer-acp-capability',
        qwen_daemon_token: 'lowercase-token',
      },
      homeDir: '/tmp/isolated-home',
      qwenHomeDir: '/tmp/isolated-qwen',
      runtimeDir: '/tmp/isolated-runtime',
    });
    expect(env.JAVA_HOME).toBe('/opt/jdk-21');
    expect(env.HOME).toBe('/tmp/isolated-home');
    expect(env.QWEN_HOME).toBe('/tmp/isolated-qwen');
    expect(env.QWEN_MANAGED_LOCAL_RUNTIME_DIR).toBe('/tmp/isolated-runtime');
    expect(env.QWEN_USAGE_STATISTICS_ENABLED).toBe('false');
    for (const leaked of [
      'QWEN_CODE_SERVE',
      'QWEN_CODE_SERVE_URL',
      'QWEN_CODE_SERVE_TOKEN',
      'QWEN_SERVE_MCP_BUDGET_MODE',
      'QWEN_SERVE_CLIENT_MCP_OVER_WS',
      'QWEN_RUNTIME_DIR',
      'QWEN_RUNTIME_BASE_DIR',
      'QWEN_VERIFY_CONTEXT',
      'QWEN_CODE_SESSION_ID',
      'QWEN_CODE_WORKSPACE',
      'QWEN_E2E_REGISTER_STORAGE',
      'QWEN_E2E_EXTENSION_CGROUP_ROOT',
      'NODE_OPTIONS',
      'BUN_OPTIONS',
      'CLI_VERSION',
      'QWEN_CODE_RELAUNCH_ARGS',
      'QWEN_CODE_STARTUP_VERSION',
      'QWEN_CODE_LAUNCHER_PATH',
      'QWEN_CODE_MANAGED_NPM_PIN',
      'QWEN_CODE_MANAGED_NPM_UPDATE_VERSION',
      'QWEN_SERVER_TOKEN',
      'QWEN_DAEMON_TOKEN',
      'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
      'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
      'QWEN_CODE_PRIVATE_ACP_CAPABILITY',
      'qwen_daemon_token',
    ]) {
      expect(env[leaked]).toBeUndefined();
    }
  });

  it('preserves explicit QWEN_USAGE_STATISTICS_ENABLED opt-in in sanitized child env', () => {
    const env = buildSanitizedChildEnv({
      baseEnv: {
        PATH: '/usr/bin',
        QWEN_USAGE_STATISTICS_ENABLED: 'true',
      },
      homeDir: '/tmp/isolated-home',
      qwenHomeDir: '/tmp/isolated-qwen',
      runtimeDir: '/tmp/isolated-runtime',
    });
    expect(env.QWEN_USAGE_STATISTICS_ENABLED).toBe('true');
  });

  it('redacts managed-local bearer tokens in diagnostics', () => {
    const redacted = redactToken(
      'WebShell: http://127.0.0.1:9/#token=SECRET-TOKEN-abc123\n' +
        'retry: http://127.0.0.1:10/#token=SECOND-TOKEN-xyz789\n',
    );
    expect(redacted).toBe(
      'WebShell: http://127.0.0.1:9/#token=<redacted>\n' +
        'retry: http://127.0.0.1:10/#token=<redacted>\n',
    );
    expect(redacted).not.toContain('SECRET-TOKEN-abc123');
    expect(redacted).not.toContain('SECOND-TOKEN-xyz789');
    expect(redacted).toContain('WebShell: http://127.0.0.1:9/');
  });

  it('resolves CLI version from the matching package entry', () => {
    const root = makeTempDir();
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ version: '0.29.10' }),
    );
    fs.mkdirSync(path.join(root, 'packages', 'cli'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'packages', 'cli', 'package.json'),
      JSON.stringify({ version: '0.29.11' }),
    );
    const workspaceEntry = path.join(
      root,
      'packages',
      'cli',
      'dist',
      'index.js',
    );
    const bundleEntry = path.join(root, 'dist', 'cli.js');
    expect(resolveCliVersion({ root, cliEntry: workspaceEntry })).toBe(
      '0.29.11',
    );
    expect(resolveCliVersion({ root, cliEntry: bundleEntry })).toBe('0.29.10');
  });

  it('prefers the fresher built CLI + WebShell entry set and rejects missing builds', () => {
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
    const oldTime = new Date(Date.now() - 120_000);
    const midTime = new Date(Date.now() - 60_000);
    const newTime = new Date(Date.now());
    const newest = new Date(Date.now() + 60_000);
    const setMtime = (file, time) => fs.utimesSync(file, time, time);

    setMtime(bundleEntry, oldTime);
    setMtime(bundleWeb, oldTime);
    setMtime(workspaceEntry, midTime);
    setMtime(workspaceWeb, midTime);
    expect(resolveCliEntry({ root, env: {} })).toBe(workspaceEntry);

    setMtime(bundleEntry, newTime);
    setMtime(bundleWeb, newTime);
    setMtime(workspaceEntry, oldTime);
    setMtime(workspaceWeb, oldTime);
    expect(resolveCliEntry({ root, env: {} })).toBe(bundleEntry);

    const managedServeFile = path.join(
      root,
      'packages/serve/dist/managed-local-serve.js',
    );
    fs.mkdirSync(path.dirname(managedServeFile), { recursive: true });
    fs.writeFileSync(managedServeFile, 'stub');
    setMtime(bundleEntry, midTime);
    setMtime(bundleWeb, midTime);
    setMtime(workspaceEntry, oldTime);
    setMtime(workspaceWeb, oldTime);
    setMtime(managedServeFile, newest);
    expect(resolveCliEntry({ root, env: {} })).toBe(workspaceEntry);

    setMtime(bundleEntry, midTime);
    setMtime(bundleWeb, midTime);
    setMtime(workspaceEntry, oldTime);
    setMtime(managedServeFile, oldTime);
    setMtime(workspaceWeb, newest);
    expect(resolveCliEntry({ root, env: {} })).toBe(workspaceEntry);
  });

  it('resolves the packaged slim local server JAR from pom.xml version with fallback to full server JAR', () => {
    const root = makeTempDir();
    const pom = path.join(root, 'packages/managed-agent-server/pom.xml');
    const fullJar = path.join(
      root,
      'packages/managed-agent-server/server/target/qwen-managed-agent-server-0.1.0-alpha-exec.jar',
    );
    const localJar = path.join(
      root,
      'packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-0.1.0-alpha-exec.jar',
    );
    fs.mkdirSync(path.dirname(pom), { recursive: true });
    fs.writeFileSync(
      pom,
      '<project><artifactId>qwen-managed-agent-parent</artifactId><version>0.1.0-alpha</version></project>',
    );
    expect(() => resolveServerJar({ root, env: {} })).toThrow(
      /Managed server JAR not found/u,
    );
    fs.mkdirSync(path.dirname(fullJar), { recursive: true });
    fs.writeFileSync(fullJar, 'full-jar');
    expect(resolveServerJar({ root, env: {} })).toBe(fullJar);
    fs.mkdirSync(path.dirname(localJar), { recursive: true });
    fs.writeFileSync(localJar, 'local-jar');
    expect(resolveServerJar({ root, env: {} })).toBe(localJar);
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
