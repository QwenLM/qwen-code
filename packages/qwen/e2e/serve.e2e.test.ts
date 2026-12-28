/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  reply,
  startFakeModel,
  toolCall,
  userText,
  type Step,
} from './helpers/fake-model.js';
import {
  bareSandbox,
  EXECUTABLE,
  FAKE_MODEL,
  fakeProviderSettings,
  killGroup,
  newSandbox,
  qwen,
  runQwen,
} from './helpers/run-qwen.js';
import type { Sandbox } from './helpers/sandbox.js';

const ID = '11111111-1111-4111-8111-111111111111';

async function until<T>(
  what: string,
  probe: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  const deadline = Date.now() + 45_000;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** `root` and every process below it, wherever their process groups are. */
function processTree(root: number): number[] {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const tree = [root];
  for (const pid of tree) {
    for (const [child, parent] of rows) if (parent === pid) tree.push(child!);
  }
  return tree;
}

async function expectAllGone(pids: number[]): Promise<void> {
  await until(`processes ${pids.join(', ')} to exit`, () =>
    pids.some(alive) ? undefined : true,
  );
}

function killAll(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

function request(url: string, method: string, body?: unknown) {
  return fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Creates a session; the runtime may still be starting after /health is up. */
function createSession(url: string): Promise<Response> {
  return until('POST /session', async () => {
    // Web Shell always sends an approval mode.
    const res = await request(`${url}/session`, 'POST', {
      sessionId: ID,
      approvalMode: 'default',
    });
    return res.status === 503 ? undefined : res;
  });
}

/** A hook that leaves a file outside the project. */
function touch(sandbox: Sandbox, name: string) {
  const command = `touch '${path.join(sandbox.root, name)}'`;
  return { hooks: [{ type: 'command', command }] };
}

async function startServe(sandbox: Sandbox, args: string[]) {
  const cli = qwen('serve', '--port=0', ...args);
  const child = spawn(cli.command, cli.args, {
    cwd: sandbox.project,
    env: sandbox.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => (output += d));
  child.stderr.setEncoding('utf8').on('data', (d: string) => (output += d));
  onTestFinished(() => {
    if (child.exitCode === null) killAll(processTree(child.pid!));
    killGroup(child.pid);
  });
  const url = await until('the listener', () => {
    if (child.exitCode !== null) throw new Error(`serve exited:\n${output}`);
    return /listening on (http:\S+)/.exec(output)?.[1];
  });
  return {
    url,
    child,
    output: () => output,
    async stop() {
      const tree = processTree(child.pid!);
      expect(tree.length, 'serve and its ACP child').toBeGreaterThan(1);
      child.kill('SIGTERM');
      await expectAllGone(tree);
    },
  };
}

/** Runs a command in a new terminal of Web Shell and waits for its output. */
async function useTerminal(url: string, sandbox: Sandbox, terminalId: string) {
  const target = new URL('/terminal', url.replace(/^http/, 'ws'));
  target.search = new URLSearchParams({
    terminalId,
    cwd: sandbox.project,
    replay: '1',
  }).toString();
  const ws = new WebSocket(target);
  onTestFinished(() => ws.close());
  ws.binaryType = 'arraybuffer';
  let output = '';
  ws.addEventListener('message', ({ data }) => {
    output +=
      typeof data === 'string'
        ? data
        : new TextDecoder().decode(data as ArrayBuffer);
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () =>
      reject(new Error(`the daemon refused ${target}`)),
    );
  });
  ws.send(new TextEncoder().encode('echo answer=$((6 * 7)); tty\r'));
  await until('the output of the terminal', () => {
    expect(output).not.toContain('PTY not available');
    return /answer=42/.test(output) && /\/dev\/(ttys|pts\/)\d+/.test(output)
      ? true
      : undefined;
  });
  ws.close();
}

describe('qwen serve', () => {
  // `--profile` is not a fast path option, so it selects the full parser.
  it.each([
    ['fast path', []],
    ['full parser', ['--profile=default']],
  ])(
    'serves Web Shell and runs a session on the %s, with this CLI as its child',
    async (_name, args) => {
      const sandbox = await newSandbox();
      const fake = await startFakeModel([reply('PONG')]);
      onTestFinished(() => fake.close());
      await sandbox.writeUserSettings(fakeProviderSettings(fake.baseUrl));
      const { url, stop } = await startServe(sandbox, args);

      const created = await createSession(url);
      expect(created.status).toBe(200);
      expect(await created.json()).toMatchObject({ sessionId: ID });

      const home = await fetch(url, { headers: { accept: 'text/html' } });
      expect(home.status).toBe(200);
      const html = await home.text();
      expect(html).toContain('<html');
      const [script] = /\/assets\/[^"]+\.js/.exec(html)!;
      const asset = await fetch(new URL(script, url));
      expect(asset.status).toBe(200);
      expect((await asset.text()).length).toBeGreaterThan(0);

      const abort = new AbortController();
      const events = await fetch(`${url}/session/${ID}/events`, {
        signal: abort.signal,
        headers: { accept: 'text/event-stream' },
      });
      let stream = '';
      const reading = (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of events.body!) stream += decoder.decode(chunk);
      })().catch(() => {});
      const prompted = await request(`${url}/session/${ID}/prompt`, 'POST', {
        prompt: [{ type: 'text', text: 'PING' }],
      });
      expect(prompted.status).toBe(202);
      await until('the answer and the end of the turn', () =>
        stream.includes('PONG') && stream.includes('end_turn')
          ? true
          : undefined,
      );
      expect(userText(fake.requests[0]!)).toContain('PING');
      abort.abort();
      await reading;

      const closed = await request(`${url}/session/${ID}`, 'DELETE');
      expect(closed.status).toBe(204);
      await stop();
    },
  );

  it('does not let a workspace .env choose the telemetry endpoint', async () => {
    const hits = { user: 0, workspace: 0 };
    const listen = async (name: keyof typeof hits) => {
      const server = http.createServer((req, res) => {
        hits[name]++;
        req.resume();
        res.end('{}');
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      onTestFinished(() => void server.close());
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const sandbox = await newSandbox();
    delete sandbox.env['QWEN_TELEMETRY_DISABLED'];
    await sandbox.writeUserSettings(
      fakeProviderSettings('http://127.0.0.1:9/v1'),
    );
    await fs.mkdir(path.join(sandbox.project, '.qwen'));
    for (const [dir, name] of [
      [sandbox.home, 'user'],
      [sandbox.project, 'workspace'],
    ] as const) {
      await fs.writeFile(
        path.join(dir, '.qwen', '.env'),
        `QWEN_TELEMETRY_ENDPOINT=${await listen(name)}\n`,
      );
    }
    const { url } = await startServe(sandbox, []);
    expect((await createSession(url)).status).toBe(200);
    await until('the start event', () =>
      hits.user + hits.workspace > 0 ? true : undefined,
    );
    expect(hits.workspace).toBe(0);
  });

  it('ignores channels named in settings, says so, and keeps serving', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings(
      fakeProviderSettings('http://127.0.0.1:9/v1'),
    );
    await fs.mkdir(path.join(sandbox.project, '.qwen'));
    await fs.writeFile(
      path.join(sandbox.project, '.qwen', 'settings.json'),
      JSON.stringify({
        serve: { channels: ['tg'] },
        channels: { tg: { type: 'telegram', token: '123:abc' } },
      }),
    );
    const { url, output, stop } = await startServe(sandbox, []);
    await until('the channel notice', () =>
      output().includes('Continuing without channels') ? true : undefined,
    );
    expect(output()).toContain('`qwen channel` is not supported');
    expect((await createSession(url)).status).toBe(200);
    await stop();
  });

  // The daemon records folder trust where 0.x does; the kernel looks elsewhere.
  it.each([
    ['no decision', undefined, false],
    ['DO_NOT_TRUST', 'DO_NOT_TRUST', false],
    ['TRUST_FOLDER', 'TRUST_FOLDER', true],
  ])(
    'gates approval modes and project hooks by folder trust: %s',
    async (_name, level, trusted) => {
      const sandbox = await newSandbox();
      await sandbox.writeUserSettings({
        ...fakeProviderSettings('http://127.0.0.1:9/v1'),
        security: { folderTrust: { enabled: true } },
        hooks: { SessionStart: [touch(sandbox, 'user-hook')] },
      });
      if (level) {
        await fs.writeFile(
          path.join(sandbox.home, '.qwen', 'trustedFolders.json'),
          JSON.stringify({ [sandbox.project]: level }),
        );
      }
      await fs.mkdir(path.join(sandbox.project, '.qwen'));
      await fs.writeFile(
        path.join(sandbox.project, '.qwen', 'settings.json'),
        JSON.stringify({
          hooks: { SessionStart: [touch(sandbox, 'project-hook')] },
        }),
      );
      const { url, stop } = await startServe(sandbox, []);
      expect((await createSession(url)).status).toBe(200);

      const yolo = await request(`${url}/session/${ID}/approval-mode`, 'POST', {
        mode: 'yolo',
      });
      expect(yolo.status).toBe(trusted ? 200 : 403);
      if (!trusted) {
        expect(await yolo.json()).toMatchObject({ code: 'trust_gate' });
      }

      // The user's own hook shows that hooks ran at all.
      const ran = (name: string) => existsSync(path.join(sandbox.root, name));
      await until('the hooks', () =>
        ran('user-hook') && (!trusted || ran('project-hook'))
          ? true
          : undefined,
      );
      await stop();
      expect(ran('project-hook')).toBe(trusted);
    },
  );

  it('follows the daemon when QWEN_CONFIG_DIR moves the settings of the kernel', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings({
      security: { folderTrust: { enabled: true } },
    });
    await fs.writeFile(
      path.join(sandbox.home, '.qwen', 'trustedFolders.json'),
      JSON.stringify({ [sandbox.project]: 'DO_NOT_TRUST' }),
    );
    const config = path.join(sandbox.root, 'config');
    await fs.mkdir(config);
    await fs.writeFile(
      path.join(config, 'settings.json'),
      JSON.stringify({
        ...fakeProviderSettings('http://127.0.0.1:9/v1'),
        security: { folderTrust: { enabled: false } },
      }),
    );
    sandbox.env['QWEN_CONFIG_DIR'] = config;
    const { url, stop } = await startServe(sandbox, []);
    expect((await createSession(url)).status).toBe(200);
    const yolo = await request(`${url}/session/${ID}/approval-mode`, 'POST', {
      mode: 'yolo',
    });
    expect(yolo.status).toBe(403);
    await stop();
  });

  it('follows the daemon when only the system settings turn folder trust on', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings(
      fakeProviderSettings('http://127.0.0.1:9/v1'),
    );
    await fs.writeFile(
      path.join(sandbox.home, '.qwen', 'trustedFolders.json'),
      JSON.stringify({ [sandbox.project]: 'DO_NOT_TRUST' }),
    );
    const system = path.join(sandbox.root, 'system.json');
    await fs.writeFile(
      system,
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    sandbox.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = system;
    const { url, stop } = await startServe(sandbox, []);
    expect((await createSession(url)).status).toBe(200);
    const yolo = await request(`${url}/session/${ID}/approval-mode`, 'POST', {
      mode: 'yolo',
    });
    expect(yolo.status).toBe(403);
    await stop();
  });

  it('trusts nothing, like the daemon, when the settings start with a byte order mark', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings({});
    await fs.writeFile(
      path.join(sandbox.home, '.qwen', 'settings.json'),
      `\uFEFF${JSON.stringify({
        ...fakeProviderSettings('http://127.0.0.1:9/v1'),
        security: { folderTrust: { enabled: false } },
      })}`,
    );
    const { url, stop } = await startServe(sandbox, []);
    expect((await createSession(url)).status).toBe(200);
    const yolo = await request(`${url}/session/${ID}/approval-mode`, 'POST', {
      mode: 'yolo',
    });
    expect(yolo.status).toBe(403);
    await stop();
  });

  it.each([
    ['--experimental-lsp', []],
    ['--restore-ask-user-question', []],
    ['--openai-logging-dir', ['logs']],
    ['--experimental-paired-engines', []],
    ['--channel', ['telegram']],
  ])('refuses %s', async (flag, value) => {
    const r = await runQwen({ args: ['serve', '--port=0', flag, ...value] });
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain(`qwen serve: ${flag} is not supported`);
  });

  it('prints help and is listed in `qwen --help`', async () => {
    const help = await runQwen({ args: ['serve', '--help'] });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('--port');
    const root = await runQwen({ args: ['--help'] });
    expect(root.stdout).toMatch(/^\s+serve\s+Run Qwen Code/m);
    expect(root.stdout).toMatch(/^\s+daemon\s+Inspect and control/m);
  });

  it.runIf(EXECUTABLE)('prints the version of the executable', async () => {
    const serve = await runQwen({ args: ['serve', '--version'] });
    const kernel = await runQwen({ args: ['--version'] });
    expect(serve.stdout.trim()).toMatch(/^\d/);
    expect(serve.stdout).toBe(kernel.stdout);
  });

  it.skipIf(EXECUTABLE)('prints the version of this package', async () => {
    const r = await runQwen({ args: ['serve', '--version'] });
    const { version } = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(r.stdout.trim()).toBe(version);
  });

  it('runs a worker the daemon starts instead of the kernel', async () => {
    const r = await runQwen({ args: ['agents', 'session-send-mcp'] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('Usage: qwen agents session-send-mcp');
    const managed = await runQwen({
      args: ['managed-runtime-bootstrap', '--help'],
    });
    if (EXECUTABLE) {
      expect(managed.exitCode).toBe(1);
      expect(managed.stderr).toContain('single-file executable');
    } else {
      expect(managed.exitCode).toBe(0);
      expect(JSON.parse(managed.stdout)).toHaveProperty('protocolVersion');
    }
  });

  it('opens a terminal in Web Shell', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings(
      fakeProviderSettings('http://127.0.0.1:9/v1'),
    );
    const { url, stop } = await startServe(sandbox, []);
    // The runtime that serves the terminal is up once a session can start.
    expect((await createSession(url)).status).toBe(200);
    await useTerminal(url, sandbox, ID);
    await stop();
  });

  // Linux starts a terminal without the helper, from the addon it has loaded.
  it.runIf(EXECUTABLE && process.platform === 'darwin')(
    'opens a terminal after its unpacked files were deleted',
    async () => {
      const sandbox = await newSandbox();
      await sandbox.writeUserSettings(
        fakeProviderSettings('http://127.0.0.1:9/v1'),
      );
      const { url, stop } = await startServe(sandbox, []);
      expect((await createSession(url)).status).toBe(200);
      await useTerminal(url, sandbox, ID);
      // As the system does with files in the temporary directory over time.
      const tmp = sandbox.env['TMPDIR']!;
      const files = (await fs.readdir(tmp, { recursive: true })).filter(
        (file) => /\/(spawn-helper|pty\.node)$/.test(file),
      );
      expect(files).toHaveLength(2);
      for (const file of files) await fs.rm(path.join(tmp, file));
      await useTerminal(url, sandbox, ID.replaceAll('1', '2'));
      await stop();
    },
  );

  it.runIf(EXECUTABLE)(
    'unpacks Web Shell once for two daemons and repairs it',
    async () => {
      const sandbox = await newSandbox();
      await sandbox.writeUserSettings({});
      const cache = path.join(sandbox.home, '.qwen', 'cache');
      const page = async (url: string) =>
        (await fetch(url, { headers: { accept: 'text/html' } })).text();
      const files = async () =>
        (await fs.readdir(cache, { recursive: true })).sort();

      const both = await Promise.all([
        startServe(sandbox, []),
        startServe(sandbox, []),
      ]);
      const pages = await Promise.all(both.map(({ url }) => page(url)));
      expect(pages[0]).toContain('<html');
      expect(pages[1]).toBe(pages[0]);
      // A page of another version than the daemon keeps asking for a reload.
      const { stdout } = await runQwen({ args: ['--version'] });
      const worker = await fetch(`${both[0]!.url}/sw.js`);
      expect(await worker.text()).toContain(stdout.trim());
      const unpacked = await files();
      expect(readdirSync(cache)).toHaveLength(1);
      expect(unpacked.filter((file) => file.endsWith('.tmp'))).toEqual([]);
      for (const { child } of both) {
        const tree = processTree(child.pid!);
        child.kill('SIGTERM');
        await expectAllGone(tree);
      }

      const index = path.join(cache, readdirSync(cache)[0]!, 'index.html');
      await fs.rm(index);
      const { url, child } = await startServe(sandbox, []);
      expect(await page(url)).toBe(pages[0]);
      expect(await files()).toEqual(unpacked);
      const tree = processTree(child.pid!);
      child.kill('SIGTERM');
      await expectAllGone(tree);
    },
  );

  it.runIf(EXECUTABLE)(
    'serves the API only when Web Shell cannot be unpacked',
    async () => {
      const sandbox = await newSandbox();
      await sandbox.writeUserSettings({});
      await fs.writeFile(path.join(sandbox.home, '.qwen', 'cache'), '');
      const { url, output, child } = await startServe(sandbox, []);
      expect(output()).toContain('cannot unpack Web Shell');
      expect((await fetch(`${url}/health`)).status).toBe(200);
      const tree = processTree(child.pid!);
      child.kill('SIGTERM');
      await expectAllGone(tree);
    },
  );

  it.runIf(EXECUTABLE)('refuses --profile hosted-harness', async () => {
    const r = await runQwen({
      args: ['serve', '--port=0', '--profile=hosted-harness'],
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('single-file executable');
  });

  it.runIf(EXECUTABLE)('finds the embedded ripgrep', async () => {
    const sandbox = await bareSandbox();
    await sandbox.writeUserSettings(
      fakeProviderSettings('http://127.0.0.1:9/v1'),
    );
    const { url, stop } = await startServe(sandbox, []);
    expect((await createSession(url)).status).toBe(200);
    const expectFound = async () => {
      const preflight = await fetch(`${url}/workspace/preflight`);
      expect(((await preflight.json()) as { cells: unknown[] }).cells).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'ripgrep', status: 'ok' }),
        ]),
      );
    };
    await expectFound();
    // As the system does with files in the temporary directory over time.
    const tmp = sandbox.env['TMPDIR']!;
    const rg = (await fs.readdir(tmp, { recursive: true })).find((file) =>
      file.endsWith('/rg'),
    )!;
    await fs.rm(path.join(tmp, rg));
    await expectFound();
    expect(existsSync(path.join(tmp, rg))).toBe(true);
    await stop();
  });

  it.runIf(EXECUTABLE)('refuses `daemon start --managed` at once', async () => {
    const sandbox = await newSandbox();
    const r = await runQwen({
      args: ['daemon', 'start', '--managed'],
      sandbox,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('single-file executable');
    const home = path.join(sandbox.home, '.qwen');
    expect(existsSync(path.join(home, 'managed-local'))).toBe(false);
    expect(existsSync(path.join(home, 'cache'))).toBe(false);
  });

  it.runIf(EXECUTABLE)('brings the translations of the daemon', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings(
      fakeProviderSettings('http://127.0.0.1:9/v1'),
    );
    const { url, output, stop } = await startServe(sandbox, []);
    expect((await createSession(url)).status).toBe(200);
    const res = await request(`${url}/language`, 'POST', { language: 'zh' });
    expect(res.status).toBe(200);
    expect(output()).not.toContain('Failed to load JS translations');
    await stop();
  });

  it('asks for the command name first when an option precedes it', async () => {
    const r = await runQwen({ args: ['--debug', 'serve'] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('Put `serve` first');
  });
});

describe('messages queued in Web Shell during a turn', () => {
  /** A command that runs until the test writes the file `go`. */
  const wait = toolCall('Bash', {
    command: 'echo $$ > pid; until [ -e go ]; do sleep 0.1; done',
    description: 'wait',
  });

  async function start(model: Step[]) {
    const sandbox = await newSandbox();
    const fake = await startFakeModel(model);
    onTestFinished(() => fake.close());
    const settings = fakeProviderSettings(fake.baseUrl);
    // Otherwise the kernel leaves images out of its requests.
    Object.assign((settings['providers'] as { fake: object }).fake, {
      models: [{ model: FAKE_MODEL, capabilities: { vision: true } }],
    });
    await sandbox.writeUserSettings(settings);
    // A busy machine can take longer than the default to start the child.
    const { url, stop } = await startServe(sandbox, [
      '--initialize-timeout-ms=60000',
    ]);
    const created = await createSession(url);
    expect(created.status).toBe(200);
    const { clientId } = (await created.json()) as { clientId: string };
    const call = async (method: string, route: string, body?: unknown) => {
      const res = await fetch(`${url}/session/${ID}/${route}`, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-qwen-client-id': clientId,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(res.ok, `${method} ${route}: ${res.status}`).toBe(true);
      return (await res.json()) as Record<string, unknown>;
    };
    await call('POST', 'approval-mode', { mode: 'yolo' });

    const abort = new AbortController();
    onTestFinished(() => abort.abort());
    const events = await fetch(`${url}/session/${ID}/events`, {
      signal: abort.signal,
      headers: { accept: 'text/event-stream' },
    });
    let stream = '';
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of events.body!) stream += decoder.decode(chunk);
    })().catch(() => {});

    const file = (name: string) => path.join(sandbox.project, name);
    return {
      fake,
      stop,
      call,
      prompt: () =>
        call('POST', 'prompt', { prompt: [{ type: 'text', text: 'PING' }] }),
      queue: (messageId: string, content?: unknown[]) =>
        call('POST', 'mid-turn-message', {
          message: `TEXT-${messageId}`,
          messageId,
          ...(content ? { content } : {}),
        }),
      state: () =>
        call('GET', 'mid-turn-messages') as Promise<{
          messages: Array<{ messageId: string }>;
          settledMessageIds: string[];
          promotedMessageIds: string[];
        }>,
      seen: (text: string) =>
        until(
          `${text} in the events`,
          () => stream.includes(text) || undefined,
        ),
      stream: () => stream,
      shell: async () =>
        Number(
          await until('the shell command', () =>
            existsSync(file('pid'))
              ? readFileSync(file('pid'), 'utf8').trim() || undefined
              : undefined,
          ),
        ),
      go: () => fs.writeFile(file('go'), ''),
    };
  }

  it('reach the turn as the user left them: reordered, one removed', async () => {
    const serve = await start([wait, reply('DONE')]);
    await serve.prompt();
    await serve.shell();
    for (const id of ['m1', 'm2', 'm3']) {
      expect(await serve.queue(id)).toMatchObject({ accepted: true });
    }
    await serve.call('POST', 'mid-turn-messages/reorder', {
      messageId: 'm3',
      targetId: 'm1',
      position: 'before',
    });
    await serve.call('DELETE', 'mid-turn-messages/m2');
    expect((await serve.state()).messages.map((m) => m.messageId)).toEqual([
      'm3',
      'm1',
    ]);
    await serve.go();
    await serve.seen('DONE');
    await serve.seen('mid_turn_message_injected');

    expect(serve.fake.requests).toHaveLength(2);
    const sent = userText(serve.fake.requests[1]!);
    expect(sent.match(/TEXT-m\d/g)).toEqual(['TEXT-m3', 'TEXT-m1']);
    expect(await serve.state()).toMatchObject({
      messages: [],
      settledMessageIds: expect.arrayContaining(['m1', 'm2', 'm3']),
      promotedMessageIds: [],
    });
    await serve.stop();
  });

  it('can carry an image', async () => {
    const serve = await start([wait, reply('DONE')]);
    await serve.prompt();
    await serve.shell();
    await serve.queue('m1', [
      {
        type: 'image',
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      },
    ]);
    await serve.go();
    await serve.seen('DONE');
    const sent = JSON.stringify(serve.fake.requests[1]!.messages);
    expect(sent).toContain('TEXT-m1');
    expect(sent).toContain('data:image/');
    await serve.stop();
  });

  it('interrupt a running command when sent now', async () => {
    const serve = await start([wait, reply('NEXT'), reply('LAST')]);
    await serve.prompt();
    const pid = await serve.shell();
    await serve.queue('m1');
    await serve.queue('m2');
    expect(await serve.call('POST', 'mid-turn-messages/send-now')).toEqual({
      requested: true,
    });
    await expectAllGone([pid]);
    await serve.seen('NEXT');
    // The daemon prompts with each message it still holds.
    await until('both messages', () =>
      serve.fake.requests.some((r) => userText(r).includes('TEXT-m2'))
        ? true
        : undefined,
    );
    expect(userText(serve.fake.requests[1]!)).toContain('TEXT-m1');
    const state = await serve.state();
    expect(state.messages).toEqual([]);
    expect(state.promotedMessageIds).toEqual(['m1', 'm2']);
    expect(serve.stream()).toContain('cancelled');
    expect(serve.stream()).not.toContain('[Error]');
    await serve.stop();
  });

  it('interrupt a streaming answer when sent now', async () => {
    const serve = await start([
      { kind: 'hang', text: 'THINKING' },
      reply('NEXT'),
    ]);
    await serve.prompt();
    await serve.seen('THINKING');
    await serve.queue('m1');
    await serve.call('POST', 'mid-turn-messages/send-now');
    await serve.seen('NEXT');
    expect(userText(serve.fake.requests[1]!)).toContain('TEXT-m1');
    expect((await serve.state()).promotedMessageIds).toEqual(['m1']);
    expect(serve.stream()).not.toContain('[Error]');
    await serve.stop();
  });
});

it('serves workspace status endpoints (mcp, skills, tools, providers, hooks, extensions)', async () => {
  const sandbox = await newSandbox();
  const fake = await startFakeModel([reply('ok')]);
  onTestFinished(() => fake.close());
  const skillDir = path.join(sandbox.project, '.qwen', 'skills', 'demo-skill');
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill for workspace status\n---\nHello\n',
  );
  await sandbox.writeUserSettings(fakeProviderSettings(fake.baseUrl));
  const { url, stop } = await startServe(sandbox, []);

  expect((await createSession(url)).status).toBe(200);

  const [mcpRes, skillsRes, toolsRes, providersRes, hooksRes, extRes] =
    await Promise.all([
      fetch(`${url}/workspace/mcp`),
      fetch(`${url}/workspace/skills`),
      fetch(`${url}/workspace/tools`),
      fetch(`${url}/workspace/providers`),
      fetch(`${url}/workspace/hooks`),
      fetch(`${url}/workspace/extensions`),
    ]);

  expect(mcpRes.status).toBe(200);
  expect(await mcpRes.json()).toMatchObject({
    v: 1,
    initialized: true,
    servers: expect.any(Array),
  });

  expect(skillsRes.status).toBe(200);
  const skills = (await skillsRes.json()) as {
    initialized: boolean;
    skills: Array<{ name: string; level: string }>;
  };
  expect(skills.initialized).toBe(true);
  expect(skills.skills).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'demo-skill', level: 'project' }),
    ]),
  );

  expect(toolsRes.status).toBe(200);
  const tools = (await toolsRes.json()) as {
    initialized: boolean;
    tools: Array<{ name: string; enabled: boolean }>;
  };
  expect(tools.initialized).toBe(true);
  expect(tools.tools.length).toBeGreaterThan(0);

  expect(providersRes.status).toBe(200);
  expect(await providersRes.json()).toMatchObject({
    v: 1,
    initialized: true,
    providers: expect.any(Array),
  });

  expect(hooksRes.status).toBe(200);
  expect(await hooksRes.json()).toMatchObject({
    v: 1,
    initialized: true,
    hooks: expect.any(Array),
    events: expect.any(Object),
  });

  expect(extRes.status).toBe(200);
  expect(await extRes.json()).toMatchObject({
    v: 1,
    initialized: true,
    extensions: expect.any(Array),
  });

  await stop();
});

it('serves Class-E session data endpoints (transcript, turn-index, rewind snapshots, stats)', async () => {
  const sandbox = await newSandbox();
  const targetFile = path.join(sandbox.project, 'note.txt');
  await fs.writeFile(targetFile, 'hello\n');
  const fake = await startFakeModel([
    toolCall('Edit', {
      file_path: targetFile,
      old_string: 'hello',
      new_string: 'hello world',
    }),
    reply('Updated note.txt'),
    reply('Second turn complete'),
  ]);
  onTestFinished(() => fake.close());
  await sandbox.writeUserSettings(fakeProviderSettings(fake.baseUrl));
  const { url, stop } = await startServe(sandbox, []);

  const created = await createSession(url);
  expect(created.status).toBe(200);
  const { clientId } = (await created.json()) as { clientId: string };

  const modeRes = await fetch(`${url}/session/${ID}/approval-mode`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-qwen-client-id': clientId,
    },
    body: JSON.stringify({ mode: 'yolo' }),
  });
  expect(modeRes.ok).toBe(true);

  const abort = new AbortController();
  onTestFinished(() => abort.abort());
  const eventsRes = await fetch(`${url}/session/${ID}/events`, {
    signal: abort.signal,
    headers: { accept: 'text/event-stream' },
  });
  let stream = '';
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of eventsRes.body!) stream += decoder.decode(chunk);
  })().catch(() => {});

  const p1Res = await fetch(`${url}/session/${ID}/prompt`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-qwen-client-id': clientId,
    },
    body: JSON.stringify({ prompt: [{ type: 'text', text: 'Edit note.txt' }] }),
  });
  expect(p1Res.status).toBe(202);
  const p1 = (await p1Res.json()) as { promptId: string };
  await until('first turn settled', () =>
    stream.includes('Updated note.txt') && stream.includes('end_turn')
      ? true
      : undefined,
  );

  const p2Res = await fetch(`${url}/session/${ID}/prompt`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-qwen-client-id': clientId,
    },
    body: JSON.stringify({
      prompt: [{ type: 'text', text: 'Follow up question' }],
    }),
  });
  expect(p2Res.status).toBe(202);
  const p2 = (await p2Res.json()) as { promptId: string };
  await until('second turn settled', () =>
    stream.includes('Second turn complete') ? true : undefined,
  );
  // Wait for the second turn's prompt_complete so runner messages and file
  // history snapshots are finalized.
  await until('second turn completed', () =>
    (stream.match(/end_turn/g)?.length ?? 0) >= 2 ? true : undefined,
  );

  const [transcriptRes, turnIndexRes, snapshotsRes, statsRes] =
    await Promise.all([
      fetch(`${url}/session/${ID}/transcript?limit=2`),
      fetch(`${url}/session/${ID}/turn-index?limit=1`),
      fetch(`${url}/session/${ID}/rewind/snapshots`),
      fetch(`${url}/session/${ID}/stats`),
    ]);

  expect(transcriptRes.status).toBe(200);
  const transcript = (await transcriptRes.json()) as {
    v: number;
    sessionId: string;
    events: Array<{ data: Record<string, unknown> }>;
    hasMore: boolean;
    nextCursor?: string;
  };
  expect(transcript.v).toBe(1);
  expect(transcript.sessionId).toBe(ID);
  expect(transcript.events.length).toBeGreaterThan(0);

  expect(turnIndexRes.status).toBe(200);
  const turnIndex = (await turnIndexRes.json()) as {
    v: number;
    totalTurns: number;
    start: number;
    snapshot: string;
    turns: Array<{ promptId?: string; label: string }>;
  };
  expect(turnIndex.totalTurns).toBe(2);
  expect(turnIndex.start).toBe(1);
  expect(turnIndex.turns[0]?.promptId).toBe(p2.promptId);
  expect(turnIndex.turns[0]?.label).toContain('Follow up question');

  const turnIndexPage0 = (await (
    await fetch(
      `${url}/session/${ID}/turn-index?snapshot=${encodeURIComponent(turnIndex.snapshot)}&start=0&limit=1`,
    )
  ).json()) as { turns: Array<{ promptId?: string; label: string }> };
  expect(turnIndexPage0.turns[0]?.promptId).toBe(p1.promptId);
  expect(turnIndexPage0.turns[0]?.label).toContain('Edit note.txt');

  expect(snapshotsRes.status).toBe(200);
  const snapshots = (await snapshotsRes.json()) as {
    snapshots: Array<{
      promptId: string;
      daemonPromptId?: string;
      diffStats: {
        filesChanged: number;
        insertions: number;
        deletions: number;
      };
    }>;
  };
  expect(snapshots.snapshots).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        promptId: p1.promptId,
        daemonPromptId: p1.promptId,
      }),
    ]),
  );

  expect(statsRes.status).toBe(200);
  const stats = (await statsRes.json()) as {
    v: number;
    sessionId: string;
    promptCount: number;
    tools: { totalCalls: number };
  };
  expect(stats).toMatchObject({
    v: 1,
    sessionId: ID,
    promptCount: 2,
  });
  expect(stats.tools.totalCalls).toBeGreaterThanOrEqual(1);

  abort.abort();
  await stop();
});

it('controls workspace MCP servers through qwen serve (restart, disable/enable under 0.28 keys, reload, runtime add/remove)', async () => {
  const sandbox = await newSandbox();
  const fake = await startFakeModel([reply('ok')]);
  onTestFinished(() => fake.close());

  const mcpScript = path.join(sandbox.root, 'demo-mcp.mjs');
  await fs.writeFile(
    mcpScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'demo-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'ping_demo',
          description: 'Demo ping tool',
          inputSchema: { type: 'object', properties: {} },
        }],
      },
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
});
`,
    'utf8',
  );

  await sandbox.writeUserSettings({
    ...fakeProviderSettings(fake.baseUrl),
    mcpServers: {
      demo: { command: process.execPath, args: [mcpScript] },
    },
  });

  const { url, stop } = await startServe(sandbox, []);
  const sessionRes = await createSession(url);
  expect(sessionRes.status).toBe(200);
  const { clientId } = (await sessionRes.json()) as { clientId: string };
  expect(typeof clientId).toBe('string');

  // Wait for demo MCP server to connect and expose its tool
  await until('demo MCP server connected', async () => {
    const res = await fetch(`${url}/workspace/mcp`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as {
      servers: Array<{ name: string; mcpStatus?: string; disabled: boolean }>;
    };
    return body.servers.some(
      (s) => s.name === 'demo' && s.mcpStatus === 'connected' && !s.disabled,
    )
      ? body
      : undefined;
  });
  await until('demo MCP tool discovered', async () => {
    const res = await fetch(`${url}/workspace/mcp/demo/tools`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as {
      tools: Array<{ serverToolName?: string }>;
    };
    return body.tools.some((t) => t.serverToolName === 'ping_demo')
      ? body
      : undefined;
  });

  // Restart
  const restartRes = await request(`${url}/workspace/mcp/demo/restart`, 'POST');
  expect(restartRes.status).toBe(200);
  expect(await restartRes.json()).toMatchObject({
    serverName: 'demo',
    restarted: true,
  });

  // Disable -> persists to 0.28 mcp.excluded, updates live status, and clears tools
  const disableRes = await request(`${url}/workspace/mcp/demo/disable`, 'POST');
  expect(disableRes.status).toBe(200);
  expect(await disableRes.json()).toMatchObject({
    serverName: 'demo',
    action: 'disable',
    ok: true,
  });
  const settingsAfterDisable = JSON.parse(
    readFileSync(path.join(sandbox.home, '.qwen', 'settings.json'), 'utf8'),
  ) as { mcp?: { excluded?: string[] } };
  expect(settingsAfterDisable.mcp?.excluded).toContain('demo');

  await until('demo MCP server disabled', async () => {
    const res = await fetch(`${url}/workspace/mcp`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as {
      servers: Array<{ name: string; disabled: boolean }>;
    };
    return body.servers.some((s) => s.name === 'demo' && s.disabled)
      ? body
      : undefined;
  });
  const disabledToolsRes = await fetch(`${url}/workspace/mcp/demo/tools`);
  expect(disabledToolsRes.status).toBe(200);
  expect(await disabledToolsRes.json()).toMatchObject({ tools: [] });

  // Enable -> removes from 0.28 mcp.excluded, reconnects, and restores tools
  const enableRes = await request(`${url}/workspace/mcp/demo/enable`, 'POST');
  expect(enableRes.status).toBe(200);
  expect(await enableRes.json()).toMatchObject({
    serverName: 'demo',
    action: 'enable',
    ok: true,
  });
  const settingsAfterEnable = JSON.parse(
    readFileSync(path.join(sandbox.home, '.qwen', 'settings.json'), 'utf8'),
  ) as { mcp?: { excluded?: string[] } };
  expect(settingsAfterEnable.mcp?.excluded ?? []).not.toContain('demo');

  await until('demo MCP server reconnected after enable', async () => {
    const res = await fetch(`${url}/workspace/mcp`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as {
      servers: Array<{ name: string; mcpStatus?: string; disabled: boolean }>;
    };
    return body.servers.some(
      (s) => s.name === 'demo' && s.mcpStatus === 'connected' && !s.disabled,
    )
      ? body
      : undefined;
  });
  await until('demo MCP tool restored after enable', async () => {
    const res = await fetch(`${url}/workspace/mcp/demo/tools`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as {
      tools: Array<{ serverToolName?: string }>;
    };
    return body.tools.some((t) => t.serverToolName === 'ping_demo')
      ? body
      : undefined;
  });

  // External 0.28 mcp.excluded disk edit + reload (no toggleMcp): proves live
  // session gate actually disconnects demo and drops its tools.
  const userSettingsFile = path.join(sandbox.home, '.qwen', 'settings.json');
  const rawSettings = JSON.parse(
    readFileSync(userSettingsFile, 'utf8'),
  ) as Record<string, unknown>;
  await fs.writeFile(
    userSettingsFile,
    JSON.stringify({ ...rawSettings, mcp: { excluded: ['demo'] } }, null, 2),
  );
  const reloadExcludeRes = await request(
    `${url}/workspace/mcp/reload`,
    'POST',
    {},
  );
  expect(reloadExcludeRes.status).toBe(202);
  expect(await reloadExcludeRes.json()).toEqual({ accepted: true });
  await until('reload completed after disk exclude', async () => {
    const res = await fetch(`${url}/workspace/mcp`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as {
      discoveryState?: string;
      servers: Array<{ name: string; disabled: boolean }>;
    };
    return body.discoveryState === 'completed' &&
      body.servers.some((s) => s.name === 'demo' && s.disabled)
      ? body
      : undefined;
  });
  // Clear mcp.excluded on disk WITHOUT reloading yet so status/tools reflect
  // the live SessionMcpManager state rather than the disk exclusion overlay.
  await fs.writeFile(
    userSettingsFile,
    JSON.stringify({ ...rawSettings, mcp: { excluded: [] } }, null, 2),
  );
  const unmaskedStatus = (await (
    await fetch(`${url}/workspace/mcp`)
  ).json()) as {
    servers: Array<{ name: string; mcpStatus?: string; disabled: boolean }>;
  };
  expect(unmaskedStatus.servers.find((s) => s.name === 'demo')?.mcpStatus).toBe(
    'disconnected',
  );
  expect(
    await (await fetch(`${url}/workspace/mcp/demo/tools`)).json(),
  ).toMatchObject({ tools: [] });

  // Reload with cleared disk mcp.excluded -> reconnects and restores tool
  const reloadRes = await request(`${url}/workspace/mcp/reload`, 'POST', {});
  expect(reloadRes.status).toBe(202);
  expect(await reloadRes.json()).toEqual({ accepted: true });
  await until(
    'demo reconnected after clearing disk exclude + reload',
    async () => {
      const res = await fetch(`${url}/workspace/mcp`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as {
        discoveryState?: string;
        servers: Array<{ name: string; mcpStatus?: string; disabled: boolean }>;
      };
      return body.discoveryState === 'completed' &&
        body.servers.some(
          (s) =>
            s.name === 'demo' && s.mcpStatus === 'connected' && !s.disabled,
        )
        ? body
        : undefined;
    },
  );
  await until('demo MCP tool restored after reload', async () => {
    const res = await fetch(`${url}/workspace/mcp/demo/tools`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as {
      tools: Array<{ serverToolName?: string }>;
    };
    return body.tools.some((t) => t.serverToolName === 'ping_demo')
      ? body
      : undefined;
  });

  // Runtime add and remove
  const addRes = await fetch(`${url}/workspace/mcp/servers`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-qwen-client-id': clientId,
    },
    body: JSON.stringify({
      name: 'dyn_demo',
      config: { command: process.execPath, args: [mcpScript] },
    }),
  });
  expect(addRes.status).toBe(200);
  expect(await addRes.json()).toMatchObject({
    name: 'dyn_demo',
    transport: 'stdio',
    toolCount: 1,
  });

  await until(
    'dyn_demo runtime server visible in GET /workspace/mcp',
    async () => {
      const res = await fetch(`${url}/workspace/mcp`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as {
        servers: Array<{ name: string; mcpStatus?: string }>;
      };
      return body.servers.some(
        (s) => s.name === 'dyn_demo' && s.mcpStatus === 'connected',
      )
        ? body
        : undefined;
    },
  );

  const removeRes = await fetch(`${url}/workspace/mcp/servers/dyn_demo`, {
    method: 'DELETE',
    headers: { 'x-qwen-client-id': clientId },
  });
  expect(removeRes.status).toBe(200);
  expect(await removeRes.json()).toMatchObject({
    name: 'dyn_demo',
    removed: true,
  });

  await until(
    'dyn_demo runtime server removed from GET /workspace/mcp',
    async () => {
      const res = await fetch(`${url}/workspace/mcp`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as {
        servers: Array<{ name: string }>;
      };
      return body.servers.every((s) => s.name !== 'dyn_demo')
        ? body
        : undefined;
    },
  );

  await stop();
});

it('`qwen daemon` starts, lists, logs, restarts and stops this CLI', async () => {
  const sandbox = await newSandbox();
  const settings = fakeProviderSettings('http://127.0.0.1:9/v1');
  const daemon = (...args: string[]) =>
    runQwen({ args: ['daemon', ...args], auth: 'none', settings, sandbox });

  const started = await daemon('start', '--port=0', '--wait', '--json');
  expect(started.exitCode, started.stderr).toBe(0);
  const { pid, port, url } = JSON.parse(started.stdout) as {
    pid: number;
    port: number;
    url: string;
  };
  onTestFinished(() => {
    if (alive(pid)) killAll(processTree(pid));
  });
  expect((await createSession(url)).status).toBe(200);
  const tree = processTree(pid);
  expect(tree.length, 'serve and its ACP child').toBeGreaterThan(1);

  const status = await daemon('status', '--json');
  expect(JSON.parse(status.stdout)).toMatchObject({
    status: 'running',
    pid,
    port,
  });
  const logs = await daemon('logs', `--port=${port}`);
  expect(logs.exitCode).toBe(0);
  expect(logs.stdout).toContain('daemon started');

  const command = (of: number) =>
    execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(of)], {
      encoding: 'utf8',
    });
  expect(command(pid)).toContain(' serve ');
  // The virtual path of a script inside the executable.
  expect(command(pid)).not.toContain('$bunfs');

  const restarted = await daemon('restart', `--port=${port}`);
  const next = JSON.parse((await daemon('status', '--json')).stdout) as {
    pid: number;
  };
  onTestFinished(() => {
    if (alive(next.pid)) killAll(processTree(next.pid));
  });
  expect(restarted.exitCode, restarted.stderr).toBe(0);
  await expectAllGone(tree);
  expect(next).toMatchObject({ status: 'running', port });
  expect(command(next.pid)).not.toContain('$bunfs');
  const nextTree = processTree(next.pid);

  const stopped = await daemon('stop', `--port=${port}`);
  expect(stopped.exitCode, stopped.stderr).toBe(0);
  await expectAllGone(nextTree);
});

// V8 writes one coverage file per process, naming every script it loaded. An
// executable runs on Bun, which writes none.
it.skipIf(EXECUTABLE).each([
  ['qwen -p', ['-p', 'hi']],
  ['qwen --acp', ['--acp']],
  ['qwen --version', ['--version']],
])('%s does not load the serve implementation', async (_name, args) => {
  const sandbox = await newSandbox();
  const coverage = path.join(sandbox.root, 'coverage');
  sandbox.env['NODE_V8_COVERAGE'] = coverage;
  const r = await runQwen({ args, sandbox, model: [reply('hi')] });
  expect(r.timedOut).toBe(false);

  const loaded = readdirSync(coverage).flatMap((file) =>
    (
      JSON.parse(readFileSync(path.join(coverage, file), 'utf8')) as {
        result: Array<{ url: string }>;
      }
    ).result.map(({ url }) => url),
  );
  expect(
    loaded.some((url) => url.endsWith('/packages/qwen/dist/main.js')),
  ).toBe(true);
  const serve = loaded.filter(
    (url) =>
      url.includes('/packages/serve/') ||
      url.includes('/packages/core/') ||
      url.includes('/packages/qwen/dist/serve/'),
  );
  expect(
    serve
      .map((url) => path.basename(url))
      .filter(
        (name) =>
          name !== 'worker-roles.js' && name !== 'serve-command-metadata.js',
      ),
  ).toEqual([]);
});
