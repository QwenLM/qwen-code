// Real `qwen serve` daemon for real-environment E2E: a real child process with
// an isolated HOME/runtime dir whose model provider points at a local
// OpenAI-compatible stub. The daemon creates the session, writes the transcript
// and streams SSE itself; the browser drives the real UI. No Playwright route
// mocks — only the external LLM endpoint is stubbed at the wire.
import { spawn, type ChildProcess } from 'node:child_process';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../../..');

function startStubModel(markdown: string, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    if ((req.url ?? '').endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'stub-table' }] }));
      return;
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      let parsed: { stream?: boolean } = {};
      try {
        parsed = JSON.parse(body || '{}') as { stream?: boolean };
      } catch {
        parsed = {};
      }
      const created = Math.floor(Date.now() / 1000);
      if (parsed.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const chunk = (delta: Record<string, unknown>, finish: string | null) =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-stub',
            object: 'chat.completion.chunk',
            created,
            model: 'stub-table',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        res.write(chunk({ role: 'assistant', content: '' }, null));
        // Split into a few deltas so streaming coalescing is exercised.
        const parts = markdown.match(/[\s\S]{1,200}/g) || [markdown];
        for (const part of parts) res.write(chunk({ content: part }, null));
        res.write(chunk({}, 'stop'));
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      const payload = {
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        created,
        model: 'stub-table',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: markdown },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => resolveListen(server));
  });
}

export interface RealDaemon {
  baseUrl: string;
  sessionId: string;
  workspace: string;
  stop(): Promise<void>;
}

export function buildDaemonEnv(
  base: NodeJS.ProcessEnv,
  home: string,
): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('QWEN_') ||
      key.startsWith('OPENAI_') ||
      key === 'HTTP_PROXY' ||
      key === 'HTTPS_PROXY' ||
      key === 'ALL_PROXY' ||
      key === 'http_proxy' ||
      key === 'https_proxy' ||
      key === 'all_proxy' ||
      key === 'NO_PROXY' ||
      key === 'no_proxy'
    )
      delete env[key];
  }
  env.HOME = home;
  // Storage.getGlobalQwenDir prefers QWEN_HOME over os.homedir(); pin both
  // config homes inside the temp root so the stub settings are the ones read.
  env.QWEN_HOME = join(home, '.qwen');
  env.QWEN_RUNTIME_DIR = join(home, '.qwen');
  // The daemon must reach the loopback wire stub directly, never via a
  // developer-shell corporate proxy.
  env.NO_PROXY = '127.0.0.1,localhost';
  env.no_proxy = '127.0.0.1,localhost';
  return env;
}

export const DAEMON_READY_PROBE_TIMEOUT_MS = 2_000;

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function capabilitiesBelongToWorkspace(
  payload: unknown,
  workspace: string,
): boolean {
  if (typeof payload !== 'object' || payload === null) return false;
  const cwd = (payload as { workspaceCwd?: unknown }).workspaceCwd;
  return (
    typeof cwd === 'string' && canonicalPath(cwd) === canonicalPath(workspace)
  );
}

export async function probeDaemonWorkspace(
  baseUrl: string,
  workspace: string,
  timeoutMs: number = DAEMON_READY_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const res = await globalThis.fetch(`${baseUrl}/capabilities`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return false;
  return capabilitiesBelongToWorkspace(await res.json(), workspace);
}

export async function startRealDaemon({
  markdown,
  port,
}: {
  markdown: string;
  port: number;
}): Promise<RealDaemon> {
  const stubPort = port + 1000;
  let stub: Server;
  try {
    stub = await startStubModel(markdown, stubPort);
  } catch (error) {
    throw new Error(
      `wire stub could not bind 127.0.0.1:${stubPort} (stale stub process?): ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  const root = mkdtempSync(join(tmpdir(), 'qwen-table-real-'));
  let child: ChildProcess | undefined;
  const cleanup = () => {
    child?.kill('SIGKILL');
    stub.close();
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const home = join(root, 'home');
    const workspace = join(root, 'ws');
    mkdirSync(join(home, '.qwen'), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(
      join(home, '.qwen', 'settings.json'),
      JSON.stringify(
        {
          modelProviders: {
            openai: [
              {
                id: 'stub-table',
                name: 'stub-table (local wire stub)',
                baseUrl: `http://127.0.0.1:${stubPort}/v1`,
                envKey: 'STUB_TABLE_KEY',
              },
            ],
          },
          env: { STUB_TABLE_KEY: 'sk-stub' },
          security: { auth: { selectedType: 'openai' } },
          model: { name: 'stub-table' },
        },
        null,
        2,
      ),
      'utf8',
    );

    const env = buildDaemonEnv(process.env, home);

    child = spawn(
      process.execPath,
      [
        join(repoRoot, 'packages/cli/dist/index.js'),
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        String(port),
        '--workspace',
        workspace,
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr?.on('data', (d) => (stderr += String(d)));
    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 60000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        if (await probeDaemonWorkspace(baseUrl, workspace)) {
          ready = true;
          break;
        }
      } catch {
        // not listening yet or probe timed out
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!ready) {
      throw new Error(
        `real daemon did not become ready: ${stderr.slice(-2000)}`,
      );
    }
    // Create the session and run one real turn through the daemon's REST API
    // so the daemon itself writes the transcript and streams SSE; the browser
    // then only renders. Avoids composer/contenteditable input variability.
    const sessionId = randomUUID();
    const createRes = await globalThis.fetch(`${baseUrl}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        cwd: workspace,
        sessionId,
        approvalMode: 'yolo',
        sourceType: 'web-shell',
        sourceId: 'real-daemon-e2e',
      }),
    });
    if (!createRes.ok) {
      throw new Error(`create session failed: ${createRes.status}`);
    }
    const promptRes = await globalThis.fetch(
      `${baseUrl}/session/${sessionId}/prompt`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          prompt: [{ type: 'text', text: 'Show the benchmark table.' }],
        }),
      },
    );
    if (!promptRes.ok) {
      throw new Error(`prompt failed: ${promptRes.status}`);
    }
    const spawnedChild = child;
    return {
      baseUrl,
      sessionId,
      workspace,
      async stop() {
        spawnedChild.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 500));
        if (spawnedChild.exitCode === null) spawnedChild.kill('SIGKILL');
        stub.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
