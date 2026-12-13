/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Real-daemon coverage for the native transcript page selector. Unit tests
// drive SessionTranscriptReader directly; only a live `qwen serve` proves the
// HTTP route reaches the selector, that the kill switch still routes to the
// pruned-index path, and that both tracks return the same replay events.

const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI_ENTRY = path.join(REPO_ROOT, 'packages/cli/dist/index.js');
// Resolve the helper for the host instead of pinning one target, so the
// committed arm64-linux and arm64-darwin helpers get the same live coverage.
const SCANNER_TARGET =
  process.platform === 'linux' && process.arch === 'x64'
    ? 'x64-linux'
    : process.platform === 'linux' && process.arch === 'arm64'
      ? 'arm64-linux'
      : process.platform === 'linux' && process.arch === 'riscv64'
        ? 'riscv64-linux'
        : process.platform === 'darwin' && process.arch === 'arm64'
          ? 'arm64-darwin'
          : undefined;
const SCANNER = path.join(
  REPO_ROOT,
  'packages/core/vendor/session-scan',
  SCANNER_TARGET ?? 'unsupported-host',
  'qwen-session-scan',
);
const SESSION_ID = '44444444-4444-4444-8444-000000000001';
const SKIP =
  SCANNER_TARGET === undefined ||
  !existsSync(CLI_ENTRY) ||
  !existsSync(SCANNER);

interface Arm {
  readonly child: ChildProcess;
  readonly baseUrl: string;
  readonly callsFile: string;
  readonly root: string;
}

function transcriptLines(workspace: string): string {
  const lines: string[] = [];
  let parent: string | null = null;
  const push = (record: Record<string, unknown>): void => {
    lines.push(
      JSON.stringify({
        cwd: workspace,
        gitBranch: 'main',
        version: '0.29.10',
        ...record,
      }),
    );
    parent = record['uuid'] as string;
  };
  const ts = '2026-03-01T00:00:00.000Z';
  push({
    uuid: 'meta',
    parentUuid: null,
    sessionId: SESSION_ID,
    timestamp: ts,
    type: 'system',
    subtype: 'session_model',
    systemPayload: { authType: 'qwen-oauth', model: 'qwen3-coder-plus' },
  });
  // Comfortably above the 2 MiB default so the production threshold, not a
  // test override, decides whether the native selector runs.
  const pad = 'x'.repeat(4096);
  for (let i = 0; i < 700; i += 1) {
    const user = i % 2 === 0;
    push({
      uuid: `r${i}`,
      parentUuid: parent,
      sessionId: SESSION_ID,
      timestamp: ts,
      type: user ? 'user' : 'assistant',
      ...(user ? { promptId: `${SESSION_ID}########${i / 2 + 1}` } : {}),
      message: {
        role: user ? 'user' : 'model',
        parts: [{ text: `${user ? 'q' : 'a'}${i} ${pad}` }],
      },
    });
  }
  push({
    uuid: 'call',
    parentUuid: parent,
    sessionId: SESSION_ID,
    timestamp: ts,
    type: 'assistant',
    message: {
      role: 'model',
      parts: [{ functionCall: { id: 'c1', name: 'read_file' } }],
    },
  });
  push({
    uuid: 'result',
    parentUuid: parent,
    sessionId: SESSION_ID,
    timestamp: ts,
    type: 'tool_result',
    message: {
      role: 'user',
      parts: [{ functionResponse: { id: 'c1', name: 'read_file' } }],
    },
  });
  push({
    uuid: 'final',
    parentUuid: parent,
    sessionId: SESSION_ID,
    timestamp: ts,
    type: 'assistant',
    message: { role: 'model', parts: [{ text: 'done' }] },
  });
  return `${lines.join('\n')}\n`;
}

async function startArm(native: boolean): Promise<Arm> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'w9-native-select-'));
  const workspace = path.join(root, 'ws');
  const home = path.join(root, 'home');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'fake-model' },
    }),
  );

  // Counting wrapper: records every helper subcommand, then execs the real
  // binary so the executable-bit and identity checks still see a valid helper.
  const callsFile = path.join(root, 'calls');
  const wrapper = path.join(root, 'scan-wrapper.sh');
  await fs.writeFile(
    wrapper,
    `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(callsFile)}\nexec ${JSON.stringify(SCANNER)} "$@"\n`,
    { mode: 0o755 },
  );

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('QWEN_') || key === 'NODE_OPTIONS') delete env[key];
  }
  Object.assign(env, {
    QWEN_HOME: home,
    QWEN_RUNTIME_DIR: workspace,
    QWEN_CODE_NO_RELAUNCH: '1',
    QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
    QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(home, 'system.json'),
    QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(home, 'defaults.json'),
    QWEN_SESSION_SCAN_BIN: wrapper,
    QWEN_SERVE_RATE_LIMIT: '0',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    OPENAI_API_KEY: 'fake-key',
    OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
    OPENAI_MODEL: 'fake-model',
    QWEN_MODEL: 'fake-model',
  });
  if (!native) env['QWEN_DISABLE_RUST_TRANSCRIPT_SELECT'] = '1';

  const child = spawn(
    process.execPath,
    [
      CLI_ENTRY,
      'serve',
      '--port',
      '0',
      '--hostname',
      '127.0.0.1',
      '--workspace',
      workspace,
      '--no-web',
      '--no-open',
      '--no-load-admission',
      '--chat-recording',
      '--session-reap-interval-ms',
      '0',
      '--session-idle-timeout-ms',
      '600000',
      '--rate-limit-prompt',
      '0',
      '--rate-limit-window-ms',
      '1',
    ],
    {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => (stdout += String(chunk)));
  child.stderr?.on('data', (chunk) => (stderr += String(chunk)));
  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`daemon boot timeout: ${stdout}${stderr}`)),
      90_000,
    );
    const onData = (): void => {
      const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
      if (!match) return;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      resolve(`http://127.0.0.1:${match[1]}`);
    };
    child.stdout?.on('data', onData);
    child.once('close', (code) => {
      clearTimeout(timer);
      reject(new Error(`daemon exited with ${code}: ${stderr}`));
    });
  });

  // /health answers before the deferred runtime is up; wait for the workspace
  // session route to stop reporting daemon_runtime_starting.
  const workspaceRoute = `${baseUrl}/workspaces/${encodeURIComponent(workspace)}`;
  for (let i = 0; i < 240; i += 1) {
    const response = await fetch(`${workspaceRoute}/sessions`);
    if (response.status !== 503) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  // Write the transcript only after the runtime is ready so the read under
  // test is genuinely cold: a file present at boot can be warmed by startup
  // scans, and a warm index hit legitimately bypasses the selector.
  const chats = path.join(
    workspace,
    'projects',
    workspace.replace(/[^a-zA-Z0-9]/g, '-'),
    'chats',
  );
  await fs.mkdir(chats, { recursive: true });
  await fs.writeFile(
    path.join(chats, `${SESSION_ID}.jsonl`),
    transcriptLines(workspace),
  );
  return { child, baseUrl, callsFile, root };
}

async function stopArm(arm: Arm): Promise<void> {
  try {
    if (arm.child.pid !== undefined) process.kill(-arm.child.pid, 'SIGTERM');
  } catch {
    arm.child.kill('SIGTERM');
  }
  await Promise.race([
    new Promise((resolve) => arm.child.once('close', resolve)),
    new Promise((resolve) => setTimeout(resolve, 15_000)),
  ]);
  await fs.rm(arm.root, { recursive: true, force: true });
}

async function readCalls(arm: Arm): Promise<string[]> {
  const text = await fs.readFile(arm.callsFile, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean);
}

async function getJson(
  arm: Arm,
  route: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${arm.baseUrl}${route}`);
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

const describeDaemon = SKIP ? describe.skip : describe;

describeDaemon('qwen serve — native transcript page selection', () => {
  let nativeArm: Arm;
  let legacyArm: Arm;

  beforeAll(async () => {
    nativeArm = await startArm(true);
    legacyArm = await startArm(false);
  }, 240_000);

  afterAll(async () => {
    if (nativeArm) await stopArm(nativeArm);
    if (legacyArm) await stopArm(legacyArm);
  }, 60_000);

  it('serves an identical cold backward page from both tracks and only the native track selects in Rust', async () => {
    const route = `/session/${SESSION_ID}/transcript?limit=5&direction=backward`;
    const native = await getJson(nativeArm, route);
    const legacy = await getJson(legacyArm, route);

    expect(native.status).toBe(200);
    expect(legacy.status).toBe(200);
    expect(native.body['events']).toEqual(legacy.body['events']);
    expect(native.body['hasMore']).toBe(legacy.body['hasMore']);
    expect(native.body['startTime']).toBe(legacy.body['startTime']);
    expect(Array.isArray(native.body['events'])).toBe(true);
    expect((native.body['events'] as unknown[]).length).toBeGreaterThan(0);

    const nativeCalls = await readCalls(nativeArm);
    const legacyCalls = await readCalls(legacyArm);
    expect(nativeCalls).toContain('select-transcript-page');
    expect(nativeCalls).not.toContain('prune-transcript');
    expect(legacyCalls).toContain('prune-transcript');
    expect(legacyCalls).not.toContain('select-transcript-page');
  }, 120_000);

  it('keeps cursor pagination identical across tracks', async () => {
    const first = await getJson(
      nativeArm,
      `/session/${SESSION_ID}/transcript?limit=5&direction=backward`,
    );
    const legacyFirst = await getJson(
      legacyArm,
      `/session/${SESSION_ID}/transcript?limit=5&direction=backward`,
    );
    const nativeCursor = first.body['nextCursor'];
    const legacyCursor = legacyFirst.body['nextCursor'];
    expect(typeof nativeCursor).toBe('string');
    expect(typeof legacyCursor).toBe('string');

    const nativeNext = await getJson(
      nativeArm,
      `/session/${SESSION_ID}/transcript?limit=5&cursor=${encodeURIComponent(String(nativeCursor))}`,
    );
    const legacyNext = await getJson(
      legacyArm,
      `/session/${SESSION_ID}/transcript?limit=5&cursor=${encodeURIComponent(String(legacyCursor))}`,
    );
    expect(nativeNext.status).toBe(200);
    expect(legacyNext.status).toBe(200);
    expect(nativeNext.body['events']).toEqual(legacyNext.body['events']);
    expect(nativeNext.body['hasMore']).toBe(legacyNext.body['hasMore']);
  }, 120_000);
});
