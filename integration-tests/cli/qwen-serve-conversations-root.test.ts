/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import {
  DEFAULT_CLI_BIN,
  spawnDaemon,
  type SpawnedDaemon,
} from './_daemon-harness.js';

const execFileAsync = promisify(execFile);
const cleanup: Array<() => Promise<void>> = [];
const token = 'conversations-root-e2e-token';
const sandboxed = Boolean(
  process.env['QWEN_SANDBOX'] &&
    process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false',
);

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllEnvs();
});

async function fixture(baseUrl = 'http://127.0.0.1:9/v1') {
  vi.stubEnv('QWEN_CONVERSATIONS_DIR', undefined);
  vi.stubEnv('QWEN_CODE_CLI', undefined);
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(tmpdir(), 'qwen-conversations-root-e2e-')),
  );
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const config = path.join(root, 'config');
  const runtime = path.join(root, 'runtime');
  const workspace = path.join(root, 'workspace');
  const selected = path.join(root, 'chosen-root');
  await Promise.all(
    [home, config, runtime, workspace].map((dir) =>
      fs.mkdir(dir, { mode: 0o700 }),
    ),
  );
  await fs.writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [
          {
            id: 'fake-model',
            baseUrl,
            envKey: 'OPENAI_API_KEY',
          },
        ],
      },
    }),
  );
  const env: Record<string, string> = {
    HOME: home,
    QWEN_HOME: config,
    QWEN_RUNTIME_DIR: runtime,
    QWEN_CLI_ENTRY: DEFAULT_CLI_BIN,
    QWEN_SERVE_NO_PERSISTENT_REGISTRATION: '1',
    QWEN_CODE_MODELS_DEV: 'off',
    OPENAI_API_KEY: 'fake-key',
    OPENAI_BASE_URL: baseUrl,
    OPENAI_MODEL: 'fake-model',
    QWEN_MODEL: 'fake-model',
  };
  const start = async (extraArgs: string[] = []) => {
    const daemon = await spawnDaemon({
      workspaceCwd: workspace,
      token,
      env,
      bootTimeoutMs: 60_000,
      extraArgs: ['--no-web', '--enable-session-shell', ...extraArgs],
    });
    cleanup.push(() => daemon.dispose());
    return daemon;
  };
  const command = (args: string[]) =>
    execFileAsync(process.execPath, [DEFAULT_CLI_BIN, ...args], {
      cwd: workspace,
      env: { ...process.env, ...env },
      timeout: 90_000,
      maxBuffer: 1024 * 1024,
    });
  return {
    root,
    config,
    runtime,
    workspace,
    selected,
    defaultRoot: path.join(home, 'Documents', 'Qwen Code', 'Conversations'),
    env,
    start,
    command,
  };
}

function post(
  daemon: Pick<SpawnedDaemon, 'base' | 'token'>,
  route: string,
  body: unknown,
  clientId?: string,
) {
  return fetch(`${daemon.base}${route}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
      ...(clientId ? { 'X-Qwen-Client-Id': clientId } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
}

/**
 * Some runners' Node prints process-level experimental warnings (e.g. the
 * arm64 self-hosted runner emits `[UNDICI-EHPA] EnvHttpProxyAgent is
 * experimental`) into the captured shell output. Those lines are not part of
 * the command's own stdout, so strip them before exact-match assertions.
 */
function stripNodeProcessWarnings(output: string): string {
  return output
    .split('\n')
    .filter(
      (line) =>
        !/^\(node:\d+\)\s/.test(line) &&
        !/^\(Use `node --trace-warnings/.test(line),
    )
    .join('\n');
}

async function shell(
  daemon: SpawnedDaemon,
  session: { sessionId: string; clientId?: string },
  command: string,
) {
  const response = await post(
    daemon,
    `/session/${session.sessionId}/shell`,
    { command },
    session.clientId,
  );
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.exitCode, body.output).toBe(0);
  return stripNodeProcessWarnings(body.output as string).trim();
}

describe.skipIf(process.platform === 'win32' || sandboxed)(
  'Conversations working-directory root',
  () => {
    it.runIf(process.platform === 'linux')(
      'keeps the released standalone binding across a verified OverlayFS inode change',
      async () => {
        const model = await startFakeOpenAIServer(() => ({
          content: 'overlay-reply',
        }));
        cleanup.push(() => model.close());
        const f = await fixture(model.baseUrl);
        const entry = path.join(f.root, 'overlay.mjs');
        const control = path.join(f.root, 'drift');
        // Both daemon and ACP import this test entry. Change getattr results for
        // selected directories only. The descriptors, /proc and paths stay real.
        await fs.writeFile(control, '[]');
        await fs.writeFile(
          entry,
          `
        import fs from 'node:fs';
        import fsp from 'node:fs/promises';
        import {syncBuiltinESMExports} from 'node:module';
        const root = ${JSON.stringify(f.selected)};
        const target = p => typeof p === 'string' && (p === root || p.startsWith(root + '/conversation-'));
        const drift = (p, stats) => {
          if (target(p) && stats.isDirectory() && JSON.parse(fs.readFileSync(${JSON.stringify(control)}, 'utf8')).includes(p)) {
            stats.ino += typeof stats.ino === 'bigint' ? 90001n : 90001;
          }
          return stats;
        };
        const { lstat, open, statfs } = fsp;
        fsp.statfs = async (p, ...args) => target(p) ? {type:0x794c7630} : statfs(p,...args);
        fsp.lstat = async (p,...args) => drift(p,await lstat(p,...args));
        fsp.open = async (p,...args) => {
          const handle = await open(p,...args);
          if (target(p)) {
            const stat = handle.stat.bind(handle);
            handle.stat = async (...opts) => drift(fs.readlinkSync('/proc/self/fd/' + handle.fd),await stat(...opts));
          }
          return handle;
        };
        syncBuiltinESMExports();
        process.argv[1] = ${JSON.stringify(DEFAULT_CLI_BIN)};
        await import(process.argv[1]);
      `,
        );
        const started = await spawnDaemon({
          workspaceCwd: f.workspace,
          cliBin: entry,
          env: {
            ...f.env,
            QWEN_CLI_ENTRY: entry,
            QWEN_CONVERSATIONS_DIR: f.selected,
          },
          extraArgs: ['--no-web'],
          bootTimeoutMs: 60_000,
        });
        cleanup.push(() => started.dispose());
        const { client, daemon } = started;
        const a = await client.createStandaloneSession();
        const b = await client.createStandaloneSession();
        const child = a.projectlessOutputDirectory;
        const ask = (
          session: Pick<typeof a, 'sessionId' | 'clientId'>,
          text: string,
        ) =>
          client.prompt(
            session.sessionId,
            { prompt: [{ type: 'text', text }] },
            AbortSignal.timeout(60_000),
            session.clientId,
          );
        await ask(b, 'before-close');
        await client.closeSession(b.sessionId, b.clientId);
        await ask(a, 'overlay-before');
        const first = await client.loadStandaloneSession(a.sessionId);
        expect(first.eventEpoch).toBeTruthy();
        for (const paths of [[child], [f.selected], [f.selected, child]]) {
          await fs.writeFile(control, JSON.stringify(paths));
          const page = await client.listStandaloneSessionsPage();
          expect(page.sessions.map((s) => s.sessionId)).toContain(a.sessionId);
          await expect(
            client.loadStandaloneSession(a.sessionId),
          ).resolves.toMatchObject({
            attached: true,
            eventEpoch: first.eventEpoch,
            workingDirectory: { state: 'ready' },
          });
          await expect(ask(a, 'overlay-next')).resolves.toMatchObject({
            stopReason: 'end_turn',
          });
        }
        const loaded = await client.loadStandaloneSession(b.sessionId);
        expect(loaded.attached).toBe(false);
        await expect(ask(loaded, 'cold-during')).resolves.toMatchObject({
          stopReason: 'end_turn',
        });
        await fs.writeFile(control, '[]');
        await expect(ask(loaded, 'cold-after')).resolves.toMatchObject({
          stopReason: 'end_turn',
        });
        await fs.writeFile(control, JSON.stringify([f.selected, child]));
        await fs.rename(child, path.join(f.root, 'saved-child'));
        await fs.mkdir(child, { mode: 0o700 });
        await expect(ask(a, 'overlay-blocked')).rejects.toMatchObject({
          status: 409,
        });
        expect(JSON.stringify(model.requests)).not.toContain('overlay-blocked');
        await expect(ask(loaded, 'overlay-other')).resolves.toMatchObject({
          stopReason: 'end_turn',
        });
        await fs.rename(f.selected, path.join(f.root, 'saved-root'));
        await fs.mkdir(f.selected, { mode: 0o700 });
        await expect(client.listStandaloneSessionsPage()).rejects.toMatchObject(
          { status: 503 },
        );
        expect(daemon.exitCode).toBeNull();
      },
      150_000,
    );

    it('keeps the omitted default lazy', async () => {
      const f = await fixture();
      const daemon = await f.start();
      const health = await fetch(`${daemon.base}/health`);
      expect(health.status).toBe(200);
      await expect(fs.lstat(f.defaultRoot)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('uses the environment root for real shell files and same-root restore', async () => {
      const f = await fixture();
      f.env['QWEN_CONVERSATIONS_DIR'] = f.selected;
      let daemon = await f.start();
      await expect(fs.lstat(f.selected)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const session = await daemon.client.createStandaloneSession();
      const expectedChild = path.join(
        f.selected,
        `conversation-${createHash('sha256').update(session.sessionId).digest('hex')}`,
      );
      expect(session.projectlessOutputDirectory).toBe(expectedChild);
      expect(await shell(daemon, session, 'node -p "process.cwd()"')).toBe(
        expectedChild,
      );
      await shell(daemon, session, 'printf root-probe > root-probe.txt');
      for (const cwd of [f.selected, expectedChild]) {
        const reserved = await post(daemon, '/workspaces', { cwd });
        const body = await reserved.json();
        expect(reserved.status, JSON.stringify(body)).toBe(409);
        expect(body.code).toBe('conversation_workspace_reserved');
      }
      const ordinary = path.join(f.root, 'ordinary');
      await fs.mkdir(ordinary);
      const registered = await post(daemon, '/workspaces', { cwd: ordinary });
      expect(registered.status, await registered.text()).toBe(201);
      await daemon.dispose();

      const storage = new Storage(f.selected, f.runtime);
      await expect(
        fs.stat(
          path.join(
            storage.getProjectDir(),
            'chats',
            `${session.sessionId}.jsonl`,
          ),
        ),
      ).resolves.toBeDefined();
      await expect(fs.lstat(f.defaultRoot)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      daemon = await f.start();
      const listed = await daemon.client.listStandaloneSessions();
      expect(listed.some((item) => item.sessionId === session.sessionId)).toBe(
        true,
      );
      const restored = await daemon.client.loadStandaloneSession(
        session.sessionId,
      );
      expect(restored.projectlessOutputDirectory).toBe(expectedChild);
      expect(await shell(daemon, restored, 'cat root-probe.txt')).toBe(
        'root-probe',
      );
      expect(await shell(daemon, restored, 'node -p "process.cwd()"')).toBe(
        expectedChild,
      );
    }, 180_000);

    it('lets the CLI override an invalid environment root', async () => {
      const f = await fixture();
      f.env['QWEN_CONVERSATIONS_DIR'] = 'relative-env-root';
      const daemon = await f.start(['--conversations-dir', f.selected]);
      const session = await daemon.client.createStandaloneSession();
      expect(path.dirname(session.projectlessOutputDirectory)).toBe(f.selected);
      await expect(fs.lstat(f.defaultRoot)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }, 120_000);

    it('accepts user env configuration while rejecting project env and settings injection', async () => {
      const f = await fixture();
      const injected = path.join(f.root, 'project-injected');
      await fs.writeFile(
        path.join(f.config, '.env'),
        `QWEN_CONVERSATIONS_DIR=${f.selected}\n`,
      );
      await fs.writeFile(
        path.join(f.workspace, '.env'),
        `QWEN_CONVERSATIONS_DIR=${injected}\n`,
      );
      await fs.mkdir(path.join(f.workspace, '.qwen'));
      await fs.writeFile(
        path.join(f.workspace, '.qwen', 'settings.json'),
        JSON.stringify({ env: { QWEN_CONVERSATIONS_DIR: injected } }),
      );
      const daemon = await f.start();
      const session = await daemon.client.createStandaloneSession();
      expect(path.dirname(session.projectlessOutputDirectory)).toBe(f.selected);
      await expect(fs.lstat(injected)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(fs.lstat(f.defaultRoot)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }, 120_000);

    it.each([
      { source: 'environment', value: 'relative-root' },
      { source: 'CLI', value: '' },
      { source: 'CLI', value: '~/unexpanded-root' },
    ])(
      'rejects $source root "$value" before listening',
      async ({ source, value }) => {
        const f = await fixture();
        if (source === 'environment') f.env['QWEN_CONVERSATIONS_DIR'] = value;
        try {
          await f.command([
            'serve',
            '--hostname',
            '127.0.0.1',
            '--port',
            '0',
            '--no-web',
            ...(source === 'CLI' ? ['--conversations-dir', value] : []),
          ]);
          throw new Error('Invalid root unexpectedly started a daemon');
        } catch (error) {
          const result = error as Error & {
            code?: number;
            stdout?: string;
            stderr?: string;
            killed?: boolean;
          };
          expect(result.killed).not.toBe(true);
          expect(result.code).not.toBe(0);
          const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
          expect(output).toMatch(
            /conversations.*(absolute|fully qualified|nonempty|non-empty)/i,
          );
          expect(output).not.toMatch(/listening on/);
        }
        await expect(fs.lstat(f.defaultRoot)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      },
    );

    it('retains the selected root through daemon start and restart with a changed environment', async () => {
      const f = await fixture();
      delete f.env['QWEN_SERVE_NO_PERSISTENT_REGISTRATION'];
      f.env['QWEN_SERVER_TOKEN'] = token;
      f.env['QWEN_CONVERSATIONS_DIR'] = path.join(f.root, 'ignored-env');
      cleanup.push(async () => {
        await f.command(['daemon', 'stop', '--all', '--force']);
      });
      const started = await f.command([
        'daemon',
        'start',
        '--port',
        '0',
        '--hostname',
        '127.0.0.1',
        '--workspace',
        f.workspace,
        '--conversations-dir',
        f.selected,
        '--no-web',
        '--wait',
        '--json',
      ]);
      const summary = JSON.parse(started.stdout.trim()) as {
        port: number;
        pid: number;
        url: string;
      };
      const recordPath = path.join(
        f.runtime,
        'daemon',
        `daemon-${summary.port}.json`,
      );
      const first = JSON.parse(await fs.readFile(recordPath, 'utf8')) as {
        conversationsDir: string;
        pid: number;
      };
      expect(first.conversationsDir).toBe(f.selected);
      const occupancyFiles = async () =>
        (await fs.readdir(path.dirname(recordPath))).filter(
          (name) =>
            name.startsWith(`occupancy-${summary.port}-`) &&
            name.endsWith('.json'),
        );
      const [oldOccupancyFile] = await vi.waitFor(
        async () => {
          const files = await occupancyFiles();
          expect(files).toHaveLength(1);
          return files;
        },
        { timeout: 10_000 },
      );
      f.env['QWEN_CONVERSATIONS_DIR'] = path.join(f.root, 'changed-env');
      await f.command(['daemon', 'restart', '--port', String(summary.port)]);
      const second = JSON.parse(await fs.readFile(recordPath, 'utf8')) as {
        conversationsDir: string;
        pid: number;
      };
      expect(second.pid).not.toBe(first.pid);
      expect(second.conversationsDir).toBe(f.selected);
      await vi.waitFor(
        async () => {
          const files = await occupancyFiles();
          expect(files).toHaveLength(1);
          expect(files).not.toContain(oldOccupancyFile);
        },
        { timeout: 10_000 },
      );
      const sessionId = '123e4567-e89b-42d3-a456-426614174000';
      const response = await post(
        { base: summary.url, token },
        '/standalone/sessions',
        { sessionId },
      );
      const session = await response.json();
      expect(response.status, JSON.stringify(session)).toBe(200);
      expect(path.dirname(session.projectlessOutputDirectory)).toBe(f.selected);
      await expect(
        fs.lstat(f.env['QWEN_CONVERSATIONS_DIR']),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    }, 180_000);
  },
);

describe('stripNodeProcessWarnings', () => {
  const realCwd =
    '/tmp/qwen-e2e-home-tlnowhc/qwen-conversations-root-e2e-PupcPS/chosen-root/conversation-c7ecf9eceadd20ac37d1deeb3225f92b4564efdd03abd24be77015c7489fa002';

  it('strips the UNDICI-EHPA experimental warning some runners prepend', () => {
    const polluted = [
      '(node:3882326) [UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental, expect them to change at any time.',
      '(Use `node --trace-warnings ...` to show where the warning was created)',
      realCwd,
    ].join('\n');
    expect(stripNodeProcessWarnings(polluted).trim()).toBe(realCwd);
  });

  it('leaves warning-free output untouched', () => {
    expect(stripNodeProcessWarnings(realCwd)).toBe(realCwd);
  });

  it('does not strip legitimate output that merely mentions node', () => {
    const legit = 'node -p "process.cwd()"';
    expect(stripNodeProcessWarnings(legit)).toBe(legit);
  });
});
