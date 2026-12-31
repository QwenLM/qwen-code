/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { copyManagedLocalRuntime } from './managed-local-package.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const JAVA_TENANT_ID = /^[A-Za-z0-9._:-]{1,36}$/u;
const DEFAULT_BOOT_TIMEOUT_MS = 180_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 90_000;

// Mirrors the internal-secret list in packages/core/src/utils/sanitize-child-env.ts
// and the launcher env stamps removed by packages/serve/src/daemon-update-restart.ts
// and packages/cli/src/ui/standalone-update.ts.
const LEAKED_ENV_NAMES = new Set([
  'QWEN_CODE_SERVE',
  'QWEN_RUNTIME_DIR',
  'QWEN_RUNTIME_BASE_DIR',
  'QWEN_VERIFY_CONTEXT',
  'QWEN_CODE_SESSION_ID',
  'QWEN_CODE_WORKSPACE',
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
]);

export function redactToken(text) {
  return text.replace(/#token=[^\s]+/gu, '#token=<redacted>');
}

function isLeakedEnvKey(key) {
  const upper = key.toUpperCase();
  return (
    LEAKED_ENV_NAMES.has(upper) ||
    upper.startsWith('QWEN_SERVE_') ||
    upper.startsWith('QWEN_CODE_SERVE_') ||
    upper.startsWith('QWEN_E2E_')
  );
}

export function parseSmokeArgs(argv = process.argv.slice(2)) {
  const parsed = {
    cliEntry: undefined,
    runtimeDir: undefined,
    serverJar: undefined,
    summaryJson: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      return argv[++i];
    };
    if (arg === '--cli-entry') parsed.cliEntry = next();
    else if (arg === '--runtime-dir') parsed.runtimeDir = next();
    else if (arg === '--server-jar') parsed.serverJar = next();
    else if (arg === '--summary-json') parsed.summaryJson = next();
    else throw new Error(`Unknown option: ${arg}`);
  }
  return parsed;
}

export function resolveCliEntry({
  root = REPO_ROOT,
  cliEntry,
  env = process.env,
} = {}) {
  const explicit = cliEntry ?? env['QWEN_MANAGED_LOCAL_CLI_ENTRY'];
  if (explicit) {
    const resolved = path.resolve(root, explicit);
    if (!fs.existsSync(resolved)) {
      throw new Error(`CLI entry not found: ${resolved}`);
    }
    return resolved;
  }
  const bundleEntry = path.join(root, 'dist', 'cli.js');
  const bundleWebShell = path.join(root, 'dist', 'web-shell', 'index.html');
  const workspaceEntry = path.join(root, 'packages', 'cli', 'dist', 'index.js');
  const workspaceManagedServe = path.join(
    root,
    'packages',
    'serve',
    'dist',
    'managed-local-serve.js',
  );
  const workspaceWebShell = path.join(
    root,
    'packages',
    'web-shell',
    'dist',
    'index.html',
  );
  const hasBundle = fs.existsSync(bundleEntry) && fs.existsSync(bundleWebShell);
  const hasWorkspace =
    fs.existsSync(workspaceEntry) && fs.existsSync(workspaceWebShell);
  if (hasBundle && hasWorkspace) {
    const bundleMtime = Math.max(
      fs.statSync(bundleEntry).mtimeMs,
      fs.statSync(bundleWebShell).mtimeMs,
    );
    const workspaceMtime = Math.max(
      fs.statSync(workspaceEntry).mtimeMs,
      fs.existsSync(workspaceManagedServe)
        ? fs.statSync(workspaceManagedServe).mtimeMs
        : 0,
      fs.statSync(workspaceWebShell).mtimeMs,
    );
    return bundleMtime >= workspaceMtime ? bundleEntry : workspaceEntry;
  }
  if (hasBundle) return bundleEntry;
  if (hasWorkspace) return workspaceEntry;
  throw new Error(
    `Built CLI + WebShell entry not found under ${root}. Run "npm run build" (and optionally "npm run bundle") first.`,
  );
}

export function resolveCliVersion({ root = REPO_ROOT, cliEntry } = {}) {
  const candidatePackages = cliEntry.includes(
    `${path.sep}packages${path.sep}cli${path.sep}`,
  )
    ? [
        path.join(root, 'packages', 'cli', 'package.json'),
        path.join(root, 'package.json'),
      ]
    : [
        path.join(root, 'package.json'),
        path.join(root, 'packages', 'cli', 'package.json'),
      ];
  for (const pkgPath of candidatePackages) {
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (typeof parsed.version === 'string' && parsed.version) {
        return parsed.version;
      }
    }
  }
  throw new Error(`Could not resolve CLI version under ${root}`);
}

export function resolveServerJar({
  root = REPO_ROOT,
  serverJar,
  env = process.env,
} = {}) {
  const explicit = serverJar ?? env['QWEN_MANAGED_LOCAL_SERVER_JAR'];
  if (explicit) {
    const resolved = path.resolve(root, explicit);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Managed server JAR not found: ${resolved}`);
    }
    return resolved;
  }
  const pomPath = path.join(
    root,
    'packages',
    'managed-agent-server',
    'pom.xml',
  );
  const pomXml = fs.readFileSync(pomPath, 'utf8');
  const version = pomXml.match(
    /<artifactId>qwen-managed-agent-parent<\/artifactId>\s*<version>\s*([^<]*?\S)\s*<\/version>/,
  )?.[1];
  if (!version) {
    throw new Error(`Could not read project <version> from ${pomPath}`);
  }
  const localJarPath = path.join(
    root,
    'packages',
    'managed-agent-server',
    'server-local',
    'target',
    `qwen-managed-agent-server-local-${version}-exec.jar`,
  );
  if (fs.existsSync(localJarPath)) {
    return localJarPath;
  }
  const fullJarPath = path.join(
    root,
    'packages',
    'managed-agent-server',
    'server',
    'target',
    `qwen-managed-agent-server-${version}-exec.jar`,
  );
  if (fs.existsSync(fullJarPath)) {
    return fullJarPath;
  }
  throw new Error(
    `Managed server JAR not found at ${localJarPath}. Build it first with:\n` +
      '  mvn -f packages/sdk-java/qwencode/pom.xml -DskipTests -Dgpg.skip=true install\n' +
      '  mvn -f packages/managed-agent-server/pom.xml -pl server-local -am -DskipTests package',
  );
}

export function buildSanitizedChildEnv({
  baseEnv = process.env,
  homeDir,
  qwenHomeDir,
  runtimeDir,
} = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (isLeakedEnvKey(key)) continue;
    env[key] = value;
  }
  env['HOME'] = homeDir;
  env['QWEN_HOME'] = qwenHomeDir;
  env['QWEN_MANAGED_LOCAL_RUNTIME_DIR'] = runtimeDir;
  env['QWEN_USAGE_STATISTICS_ENABLED'] ??= 'false';
  return env;
}

export function parseWebShellReadyLine(output) {
  const match = output.match(
    /^WebShell:\s+(http:\/\/127\.0\.0\.1:\d+)\/#token=([^\s]+)$/mu,
  );
  if (!match) return null;
  return {
    url: match[1],
    token: decodeURIComponent(match[2]),
  };
}

function readTail(filePath, lines = 40) {
  if (!fs.existsSync(filePath)) return '';
  return fs.readFileSync(filePath, 'utf8').split('\n').slice(-lines).join('\n');
}

async function isPortListening(port) {
  return await new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (listening) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function fetchJson(url, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, ok: response.ok, text, json };
}

async function launchAndWaitReady({ cliEntry, dataDir, env, label }) {
  const startedAt = Date.now();
  const child = spawn(
    process.execPath,
    [
      cliEntry,
      'serve',
      '--managed',
      '--port',
      '0',
      '--managed-data-dir',
      dataDir,
    ],
    { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  let exited = null;
  let ready = null;
  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const formatDiagnostics = () =>
    [
      `[${label}] stdout:\n${redactToken(stdout.trim()) || '(empty)'}`,
      `[${label}] stderr:\n${redactToken(stderr.trim()) || '(empty)'}`,
      `[${label}] server.log tail:\n${redactToken(readTail(path.join(dataDir, 'logs', 'server.log'))) || '(missing)'}`,
      `[${label}] harness.log tail:\n${redactToken(readTail(path.join(dataDir, 'logs', 'harness.log'))) || '(missing)'}`,
    ].join('\n\n');

  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
    if (!ready) {
      const parsed = parseWebShellReadyLine(stdout);
      if (parsed) {
        ready = parsed;
        resolveReady(parsed);
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = { code, signal };
      if (!ready) {
        rejectReady(
          new Error(
            `${label} exited before ready (code=${code}, signal=${signal})\n${formatDiagnostics()}`,
          ),
        );
      }
      resolve(exited);
    });
  });

  const waitExitOrTimeout = async (timeoutMs) => {
    if (exited) return exited;
    const ac = new AbortController();
    try {
      return await Promise.race([
        exitPromise,
        delay(timeoutMs, null, { signal: ac.signal }).catch(() => null),
      ]);
    } finally {
      ac.abort();
    }
  };

  const stopChildTree = async (timeoutMs) => {
    if (exited) return exited;
    child.kill('SIGTERM');
    const result = await waitExitOrTimeout(timeoutMs);
    if (result) return result;
    child.kill('SIGKILL');
    await waitExitOrTimeout(5_000);
    return null;
  };

  const timer = setTimeout(() => {
    if (!ready) {
      child.kill('SIGTERM');
      rejectReady(
        new Error(
          `${label} timed out after ${DEFAULT_BOOT_TIMEOUT_MS}ms waiting for WebShell ready line\n${formatDiagnostics()}`,
        ),
      );
    }
  }, DEFAULT_BOOT_TIMEOUT_MS);

  try {
    const readyInfo = await readyPromise;
    return {
      child,
      url: readyInfo.url,
      token: readyInfo.token,
      port: Number(new URL(readyInfo.url).port),
      bootMs: Date.now() - startedAt,
      exitPromise,
      getOutput: () => ({ stdout, stderr }),
      stopGracefully: async () => {
        if (exited) return { ...exited, shutdownMs: 0 };
        const stopStartedAt = Date.now();
        const result = await stopChildTree(DEFAULT_SHUTDOWN_TIMEOUT_MS);
        if (!result) {
          throw new Error(
            `${label} did not exit within ${DEFAULT_SHUTDOWN_TIMEOUT_MS}ms of SIGTERM\n${formatDiagnostics()}`,
          );
        }
        return { ...result, shutdownMs: Date.now() - stopStartedAt };
      },
      forceKill: async () => {
        await stopChildTree(DEFAULT_SHUTDOWN_TIMEOUT_MS);
      },
    };
  } catch (error) {
    await stopChildTree(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function verifyAuthenticatedSurface({
  url,
  token,
  installationId,
  dataDir,
}) {
  for (const [method, route, body] of [
    ['GET', '/managed/boot', undefined],
    ['GET', '/capabilities', undefined],
    ['POST', '/api/agent/web-shell/v1/workspaces/query', {}],
  ]) {
    const unauth = await fetchJson(`${url}${route}`, { method, body });
    assert.equal(
      unauth.status,
      401,
      `Expected 401 without token on ${method} ${route}, got ${unauth.status}: ${unauth.text}`,
    );
  }

  const boot = await fetchJson(`${url}/managed/boot`, { token });
  assert.equal(
    boot.status,
    200,
    `GET /managed/boot failed (${boot.status}): ${boot.text}`,
  );
  assert.equal(boot.json?.mode, 'managed');
  assert.equal(boot.json?.productScope, `local:${installationId}`);
  assert.equal(boot.json?.agentId, 'qwen-code');
  assert.equal(boot.json?.enableWorkspaceBinding, true);

  const capabilities = await fetchJson(`${url}/capabilities`, { token });
  assert.equal(
    capabilities.status,
    200,
    `GET /capabilities failed (${capabilities.status}): ${capabilities.text}`,
  );
  assert.equal(
    typeof capabilities.json,
    'object',
    `GET /capabilities did not return JSON object: ${capabilities.text}`,
  );
  assert.notEqual(capabilities.json, null);
  assert.equal(Array.isArray(capabilities.json), false);
  assert.ok(
    Object.keys(capabilities.json).length > 0,
    `GET /capabilities returned empty object: ${capabilities.text}`,
  );

  const healthPath = path.join(
    dataDir,
    'harness',
    'hosted-harness-health.json',
  );
  const harnessHealth = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
  assert.equal(harnessHealth.instanceId, 'managed-local');
  assert.equal(harnessHealth.state, 'ACCEPTING');
  assert.equal(harnessHealth.pollStatus, 'ok');

  return {
    boot: boot.json,
    capabilitiesKeys: Object.keys(capabilities.json).sort(),
  };
}

export async function runManagedLocalSmoke(options = {}) {
  const cliEntry = resolveCliEntry({
    cliEntry: options.cliEntry,
    env: process.env,
  });
  const cliVersion = resolveCliVersion({ cliEntry });
  const tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-managed-local-smoke-')),
  );
  const homeDir = path.join(tempRoot, 'home');
  const qwenHomeDir = path.join(tempRoot, 'qwen-home');
  const dataDir = path.join(tempRoot, 'data');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(qwenHomeDir, { recursive: true });

  const activeInstances = [];
  let succeeded = false;
  try {
    let runtimeDir =
      options.runtimeDir ?? process.env['QWEN_MANAGED_LOCAL_RUNTIME_DIR'];
    if (runtimeDir) {
      runtimeDir = path.resolve(REPO_ROOT, runtimeDir);
      if (!fs.existsSync(runtimeDir)) {
        throw new Error(`Managed runtime directory not found: ${runtimeDir}`);
      }
    } else {
      const serverJar = resolveServerJar({
        serverJar: options.serverJar,
        env: process.env,
      });
      runtimeDir = path.join(tempRoot, 'runtime');
      copyManagedLocalRuntime({
        destination: runtimeDir,
        serverJar,
        version: cliVersion,
        target: `${process.platform}-${process.arch}`,
        runtime: 'node',
      });
    }

    const childEnv = buildSanitizedChildEnv({
      baseEnv: process.env,
      homeDir,
      qwenHomeDir,
      runtimeDir,
    });

    // Boot #1: fresh data directory -> verify default workspace admission,
    // auth surface, session create/get/rename/query, and graceful SIGTERM exit.
    const boot1 = await launchAndWaitReady({
      cliEntry,
      dataDir,
      env: childEnv,
      label: 'boot-1',
    });
    activeInstances.push(boot1);

    const state1 = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'),
    );
    assert.match(state1.installationId, UUID_V4);
    assert.match(state1.installationId, JAVA_TENANT_ID);
    assert.ok(state1.installationId.length <= 36);
    assert.equal(boot1.token, state1.publicToken);

    const surface1 = await verifyAuthenticatedSurface({
      url: boot1.url,
      token: boot1.token,
      installationId: state1.installationId,
      dataDir,
    });

    const workspaces1 = await fetchJson(
      `${boot1.url}/api/agent/web-shell/v1/workspaces/query`,
      { method: 'POST', token: boot1.token, body: {} },
    );
    assert.equal(
      workspaces1.status,
      200,
      `workspaces/query failed (${workspaces1.status}): ${workspaces1.text}`,
    );
    const localWorkspace = workspaces1.json?.data?.find(
      (entry) => entry.displayName === 'Local workspace',
    );
    assert.ok(
      localWorkspace?.workspaceId,
      `Expected admitted "Local workspace" in ${workspaces1.text}`,
    );
    assert.equal(localWorkspace.state, 'active');
    assert.equal(localWorkspace.canCreateSession, true);
    assert.equal(workspaces1.json.data.length, 1);

    const workspaceReplay = await fetchJson(
      `${boot1.url}/api/agent/web-shell/v1/workspaces/create`,
      {
        method: 'POST',
        token: boot1.token,
        body: {
          displayName: 'Local workspace',
          idempotencyKey: 'managed-local-default-workspace-v1',
        },
      },
    );
    assert.ok(
      workspaceReplay.ok,
      `default workspace idempotent replay failed (${workspaceReplay.status}): ${workspaceReplay.text}`,
    );
    assert.equal(workspaceReplay.json?.workspaceId, localWorkspace.workspaceId);

    const initialTitle = 'Managed Local Smoke Initial';
    const renamedTitle = 'Managed Local Smoke Renamed';
    const created = await fetchJson(
      `${boot1.url}/api/agent/web-shell/v1/sessions/create`,
      {
        method: 'POST',
        token: boot1.token,
        body: {
          idempotencyKey: 'managed-local-smoke-session-create-1',
          agentId: 'qwen-code',
          title: initialTitle,
          input: [],
          workspace: { workspaceId: localWorkspace.workspaceId },
        },
      },
    );
    assert.equal(
      created.status,
      202,
      `sessions/create failed (${created.status}): ${created.text}`,
    );
    const sessionId = created.json?.sessionId;
    assert.ok(sessionId, `Expected sessionId in ${created.text}`);

    const fetched1 = await fetchJson(
      `${boot1.url}/api/agent/web-shell/v1/sessions/get`,
      { method: 'POST', token: boot1.token, body: { sessionId } },
    );
    assert.equal(
      fetched1.status,
      200,
      `sessions/get failed (${fetched1.status}): ${fetched1.text}`,
    );
    assert.equal(fetched1.json?.sessionId, sessionId);
    assert.equal(fetched1.json?.title, initialTitle);
    assert.equal(
      fetched1.json?.workspace?.workspaceId,
      localWorkspace.workspaceId,
    );

    const renamed = await fetchJson(
      `${boot1.url}/api/agent/web-shell/v1/sessions/rename`,
      {
        method: 'POST',
        token: boot1.token,
        body: {
          idempotencyKey: 'managed-local-smoke-session-rename-1',
          sessionId,
          title: renamedTitle,
        },
      },
    );
    assert.equal(
      renamed.status,
      200,
      `sessions/rename failed (${renamed.status}): ${renamed.text}`,
    );
    assert.equal(renamed.json?.title, renamedTitle);

    const listed1 = await fetchJson(
      `${boot1.url}/api/agent/web-shell/v1/sessions/query`,
      { method: 'POST', token: boot1.token, body: {} },
    );
    assert.equal(
      listed1.status,
      200,
      `sessions/query failed (${listed1.status}): ${listed1.text}`,
    );
    const listedSession1 = listed1.json?.data?.find(
      (entry) => entry.sessionId === sessionId,
    );
    assert.ok(listedSession1, `Created session missing from ${listed1.text}`);
    assert.equal(listedSession1.title, renamedTitle);

    const stop1 = await boot1.stopGracefully();
    assert.equal(
      stop1.code,
      0,
      `Expected boot-1 SIGTERM exit code 0, got code=${stop1.code} signal=${stop1.signal}`,
    );
    assert.equal(stop1.signal, null);
    assert.equal(await isPortListening(boot1.port), false);
    assert.equal(await isPortListening(state1.javaPort), false);

    // Boot #2: restart reusing the same data directory -> H2 reopens cleanly,
    // tenant/workspace stay stable, and persisted session survives restart.
    const boot2 = await launchAndWaitReady({
      cliEntry,
      dataDir,
      env: childEnv,
      label: 'boot-2',
    });
    activeInstances.push(boot2);

    const state2 = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'),
    );
    assert.equal(state2.installationId, state1.installationId);
    assert.equal(state2.publicToken, state1.publicToken);
    assert.equal(boot2.token, state1.publicToken);

    await verifyAuthenticatedSurface({
      url: boot2.url,
      token: boot2.token,
      installationId: state2.installationId,
      dataDir,
    });

    const workspaces2 = await fetchJson(
      `${boot2.url}/api/agent/web-shell/v1/workspaces/query`,
      { method: 'POST', token: boot2.token, body: {} },
    );
    assert.equal(
      workspaces2.status,
      200,
      `boot-2 workspaces/query failed (${workspaces2.status}): ${workspaces2.text}`,
    );
    assert.equal(workspaces2.json?.data?.length, 1);
    assert.equal(
      workspaces2.json?.data?.[0]?.workspaceId,
      localWorkspace.workspaceId,
    );
    assert.equal(workspaces2.json?.data?.[0]?.displayName, 'Local workspace');

    const fetched2 = await fetchJson(
      `${boot2.url}/api/agent/web-shell/v1/sessions/get`,
      { method: 'POST', token: boot2.token, body: { sessionId } },
    );
    assert.equal(
      fetched2.status,
      200,
      `boot-2 sessions/get failed (${fetched2.status}): ${fetched2.text}`,
    );
    assert.equal(fetched2.json?.sessionId, sessionId);
    assert.equal(fetched2.json?.title, renamedTitle);

    const listed2 = await fetchJson(
      `${boot2.url}/api/agent/web-shell/v1/sessions/query`,
      { method: 'POST', token: boot2.token, body: {} },
    );
    assert.equal(listed2.status, 200);
    const listedSession2 = listed2.json?.data?.find(
      (entry) => entry.sessionId === sessionId,
    );
    assert.ok(listedSession2, `Persisted session missing after restart`);
    assert.equal(listedSession2.title, renamedTitle);

    const stop2 = await boot2.stopGracefully();
    assert.equal(
      stop2.code,
      0,
      `Expected boot-2 SIGTERM exit code 0, got code=${stop2.code} signal=${stop2.signal}`,
    );
    assert.equal(stop2.signal, null);
    assert.equal(await isPortListening(boot2.port), false);
    assert.equal(await isPortListening(state2.javaPort), false);

    const summary = {
      ok: true,
      nodeVersion: process.version,
      cliEntry: path.relative(REPO_ROOT, cliEntry),
      cliVersion,
      installationId: state1.installationId,
      tenantId: state1.installationId,
      tenantIdLength: state1.installationId.length,
      productScope: surface1.boot.productScope,
      defaultWorkspaceId: localWorkspace.workspaceId,
      sessionId,
      persistedTitle: renamedTitle,
      boot1: {
        port: boot1.port,
        bootMs: boot1.bootMs,
        shutdownMs: stop1.shutdownMs,
        exitCode: stop1.code,
        stdoutLines: boot1
          .getOutput()
          .stdout.trim()
          .split('\n')
          .map(redactToken),
      },
      boot2: {
        port: boot2.port,
        bootMs: boot2.bootMs,
        shutdownMs: stop2.shutdownMs,
        exitCode: stop2.code,
        stdoutLines: boot2
          .getOutput()
          .stdout.trim()
          .split('\n')
          .map(redactToken),
      },
      checks: {
        unauthRejected401: true,
        managedBootOk: true,
        capabilitiesOk: true,
        harnessAccepting: true,
        defaultWorkspaceIdempotent: true,
        sessionCreateGetRenameQuery: true,
        restartPreservedData: true,
        gracefulSigtermExit: true,
      },
    };
    if (options.summaryJson) {
      fs.writeFileSync(
        options.summaryJson,
        `${JSON.stringify(summary, null, 2)}\n`,
      );
    }
    succeeded = true;
    return summary;
  } catch (error) {
    console.error(
      [
        `Managed local smoke failed; preserved artifacts at ${tempRoot}`,
        `server.log tail:\n${redactToken(readTail(path.join(dataDir, 'logs', 'server.log'))) || '(missing)'}`,
        `harness.log tail:\n${redactToken(readTail(path.join(dataDir, 'logs', 'harness.log'))) || '(missing)'}`,
      ].join('\n\n'),
    );
    throw error;
  } finally {
    await Promise.all(activeInstances.map((instance) => instance.forceKill()));
    if (succeeded) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = parseSmokeArgs(process.argv.slice(2));
  runManagedLocalSmoke(args)
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((error) => {
      console.error(
        `managed-local smoke failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      process.exitCode = 1;
    });
}
