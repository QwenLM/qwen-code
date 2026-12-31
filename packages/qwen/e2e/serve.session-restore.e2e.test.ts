/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { reply, startFakeModel, toolCall } from './helpers/fake-model.js';
import {
  fakeProviderSettings,
  killGroup,
  newSandbox,
  qwen,
} from './helpers/run-qwen.js';
import { legacyChatsDir, type Sandbox } from './helpers/sandbox.js';

const DELETED_ID = '4c8b15a9-f86e-45b2-8e4f-429f674349ea';
const FOLLOWUP_ID = '5d9c26ba-f86e-45b2-8e4f-429f674349eb';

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

async function startServe(sandbox: Sandbox) {
  const cli = qwen('serve', '--port=0');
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
  return { url, child, output: () => output };
}

function findFilesBySuffix(dir: string, suffix: string): string[] {
  const matches: string[] = [];
  const walk = (current: string) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(suffix)) matches.push(full);
    }
  };
  walk(dir);
  return matches;
}

describe('qwen serve missing-session load and archive-generation cleanup', () => {
  it('returns 404 without killing the ACP channel and cleans up archive-generation on delete', async () => {
    const sandbox = await newSandbox();
    const fake = await startFakeModel([reply('ok')]);
    onTestFinished(() => fake.close());
    await sandbox.writeUserSettings(fakeProviderSettings(fake.baseUrl));

    // Seed a git repo with enough worktrees that the upstream
    // INVALID_SESSION_IDENTIFIER message would exceed 1024 bytes if not
    // normalized to RequestError.resourceNotFound.
    const gitEnv = {
      ...sandbox.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], {
      cwd: sandbox.project,
      env: gitEnv,
      stdio: 'ignore',
    });
    for (let i = 0; i < 16; i++) {
      const wtDir = path.join(
        sandbox.root,
        `worktree-long-name-padding-segment-${i}-${'a'.repeat(40)}`,
      );
      execFileSync('git', ['worktree', 'add', '-b', `wt-${i}`, wtDir, 'HEAD'], {
        cwd: sandbox.project,
        env: gitEnv,
        stdio: 'ignore',
      });
    }

    const serve = await startServe(sandbox);

    const created = await until('POST /session', async () => {
      const res = await request(`${serve.url}/session`, 'POST', {
        sessionId: DELETED_ID,
        approvalMode: 'default',
      });
      return res.status === 503 ? undefined : res;
    });
    expect(created.status).toBe(200);

    const prompted = await request(
      `${serve.url}/session/${DELETED_ID}/prompt`,
      'POST',
      { prompt: [{ type: 'text', text: 'hello' }] },
    );
    expect(prompted.status).toBe(202);
    await until('prompt turn to complete', async () => {
      const res = await request(
        `${serve.url}/session/${DELETED_ID}/status`,
        'GET',
      );
      if (res.status !== 200) return undefined;
      const body = (await res.json()) as { hasActivePrompt?: boolean };
      return body.hasActivePrompt === false ? true : undefined;
    });

    const qwenHome = path.join(sandbox.home, '.qwen');

    // Archive + unarchive writes <id>.jsonl.archive-generation on disk.
    const archived = await request(`${serve.url}/sessions/archive`, 'POST', {
      sessionIds: [DELETED_ID],
    });
    expect(archived.status).toBe(200);
    expect(await archived.json()).toMatchObject({ archived: [DELETED_ID] });
    expect(
      findFilesBySuffix(qwenHome, `${DELETED_ID}.jsonl.archive-generation`)
        .length,
    ).toBeGreaterThan(0);

    const unarchived = await request(
      `${serve.url}/sessions/unarchive`,
      'POST',
      { sessionIds: [DELETED_ID] },
    );
    expect(unarchived.status).toBe(200);
    expect(await unarchived.json()).toMatchObject({ unarchived: [DELETED_ID] });

    // Delete the session: both transcript and .archive-generation must be gone.
    const deleted = await request(`${serve.url}/sessions/delete`, 'POST', {
      sessionIds: [DELETED_ID],
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ removed: [DELETED_ID] });
    expect(
      findFilesBySuffix(qwenHome, `${DELETED_ID}.jsonl.archive-generation`),
    ).toEqual([]);

    // Loading the deleted session must return 404 (not 500) without corrupting
    // the NDJSON transport or tearing down the ACP child.
    const missingLoad = await request(
      `${serve.url}/session/${DELETED_ID}/load`,
      'POST',
      {},
    );
    expect(missingLoad.status).toBe(404);
    const missingBody = (await missingLoad.json()) as {
      code?: string;
      sessionId?: string;
    };
    expect(missingBody.code).toBe('session_not_found');
    expect(missingBody.sessionId).toBe(DELETED_ID);
    expect(serve.output()).not.toContain('ndjson_invalid_message');

    // Verify the ACP child is still healthy and can create another session.
    const followup = await request(`${serve.url}/session`, 'POST', {
      sessionId: FOLLOWUP_ID,
      approvalMode: 'default',
    });
    expect(followup.status).toBe(200);
    expect(serve.output()).not.toContain('ndjson_invalid_message');
  });
});

describe('qwen serve with a session that 0.x recorded', () => {
  it.each([
    { setup: 'the configured endpoint', expected: 'explicit' },
    { setup: 'an unrelated default', expected: 'implicit' },
    { setup: 'a candidate with missing credentials', expected: 'explicit' },
    { setup: 'an invalid project override', expected: 'explicit' },
  ])(
    'continues on a matching endpoint with $setup',
    async ({ setup, expected }) => {
      const sandbox = await newSandbox();
      const missingCredentials =
        setup === 'a candidate with missing credentials';
      const defaultChanged =
        setup === 'an unrelated default' || missingCredentials;
      const [configured, implicit, unrelated] = await Promise.all([
        startFakeModel([reply('configured endpoint')]),
        startFakeModel([reply('implicit endpoint')]),
        startFakeModel([reply('unrelated endpoint')]),
      ]);
      onTestFinished(async () => {
        await Promise.all([
          configured.close(),
          implicit.close(),
          unrelated.close(),
        ]);
      });
      await sandbox.writeUserSettings({
        security: {
          auth: {
            selectedType: 'openai',
            apiKey: 'test',
            baseUrl: implicit.baseUrl,
          },
        },
        modelProviders: {
          openai: [
            {
              id: 'fake-model',
              ...(missingCredentials
                ? { envKey: 'QWEN_TEST_MISSING_API_KEY' }
                : {}),
            },
            { id: 'fake-model', baseUrl: configured.baseUrl },
            { id: 'other-model', baseUrl: unrelated.baseUrl },
          ],
        },
        model: defaultChanged
          ? { name: 'other-model' }
          : { name: 'fake-model', baseUrl: configured.baseUrl },
      });
      if (setup === 'an invalid project override') {
        const dir = path.join(sandbox.project, '.qwen');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, 'settings.json'),
          JSON.stringify({
            providers: {
              'openai-2': {
                protocol: 'openai',
                baseUrl: unrelated.baseUrl,
                apiKey: '${QWEN_TEST_MISSING_API_KEY}',
                model: 'fake-model',
              },
            },
          }),
        );
      }
      const id = await sandbox.seedLegacySession('text');
      const serve = await startServe(sandbox);
      const session = `${serve.url}/session/${id}`;
      const loaded = await until('POST /session/:id/load', async () => {
        const res = await request(`${session}/load`, 'POST', {});
        return res.status === 503 ? undefined : res;
      });
      expect(loaded.status).toBe(200);

      const prompted = await request(`${session}/prompt`, 'POST', {
        prompt: [{ type: 'text', text: 'next question' }],
      });
      expect(prompted.status).toBe(202);
      const sent = await until(
        'the next model request',
        () =>
          configured.requests[0] ??
          implicit.requests[0] ??
          unrelated.requests[0],
      );
      const selected = expected === 'implicit' ? implicit : configured;
      const alternate = expected === 'implicit' ? configured : implicit;
      expect(selected.requests).toContain(sent);
      expect(alternate.requests).toHaveLength(0);
      expect(unrelated.requests).toHaveLength(0);
      expect(sent.model).toBe('fake-model');
      expect(JSON.stringify(sent.messages)).toContain('FIRST-REPLY');
    },
  );

  it.each([
    { setup: 'an Alibaba built-in', expected: 'alibaba' },
    { setup: 'an unrelated QWEN_MODEL', expected: 'alibaba' },
    { setup: 'a configured URL with a trailing slash', expected: 'gateway' },
    { setup: 'an unavailable project override', expected: 'gateway' },
  ])(
    'continues at the recorded endpoint with $setup',
    async ({ setup, expected }) => {
      const sandbox = await newSandbox();
      if (setup === 'an unrelated QWEN_MODEL') {
        sandbox.env['QWEN_MODEL'] = 'other/other-model';
      }
      const [recorded, other] = await Promise.all([
        startFakeModel([reply('recorded answer')]),
        startFakeModel([reply('other answer')]),
      ]);
      onTestFinished(async () => {
        await Promise.all([recorded.close(), other.close()]);
      });
      await sandbox.writeUserSettings({
        providers: {
          alibaba: {
            baseUrl: expected === 'alibaba' ? recorded.baseUrl : other.baseUrl,
            apiKey: 'test',
          },
          other: {
            baseUrl: other.baseUrl,
            apiKey: 'test',
            model: 'other-model',
          },
          ...(expected === 'gateway' && {
            gateway: {
              baseUrl:
                setup === 'a configured URL with a trailing slash'
                  ? `${recorded.baseUrl}/`
                  : recorded.baseUrl,
              apiKey: 'test',
              model: 'qwen3.8-max',
            },
          }),
        },
        model: { name: 'other/other-model' },
      });
      if (setup === 'an unavailable project override') {
        sandbox.env['QWEN_TEST_ALIBABA_KEY'] = 'test';
        const config = path.join(sandbox.project, '.qwen');
        mkdirSync(config, { recursive: true });
        writeFileSync(
          path.join(config, 'settings.json'),
          JSON.stringify({
            providers: {
              alibaba: {
                baseUrl: recorded.baseUrl,
                apiKey: '${QWEN_TEST_ALIBABA_KEY}',
              },
            },
          }),
        );
        writeFileSync(
          path.join(sandbox.home, '.qwen', 'trustedFolders.json'),
          JSON.stringify({ [sandbox.project]: 'TRUST_FOLDER' }),
        );
      }
      const id = await sandbox.seedLegacySession('text');
      const file = path.join(legacyChatsDir(sandbox), `${id}.jsonl`);
      const last = readFileSync(file, 'utf8').trim().split('\n').at(-1)!;
      const { uuid: parentUuid } = JSON.parse(last) as { uuid: string };
      appendFileSync(
        file,
        JSON.stringify({
          uuid: randomUUID(),
          parentUuid,
          sessionId: id,
          cwd: sandbox.project,
          type: 'system',
          subtype: 'session_model',
          systemPayload: {
            modelId: 'qwen3.8-max',
            authType: 'openai',
            baseUrl: recorded.baseUrl,
          },
        }) + '\n',
      );

      const serve = await startServe(sandbox);
      const session = `${serve.url}/session/${id}`;
      const loaded = await until('POST /session/:id/load', async () => {
        const res = await request(`${session}/load`, 'POST', {});
        return res.status === 503 ? undefined : res;
      });
      expect(loaded.status).toBe(200);
      expect(await loaded.json()).toMatchObject({
        state: { models: { currentModelId: `${expected}/qwen3.8-max` } },
      });

      const prompted = await request(`${session}/prompt`, 'POST', {
        prompt: [{ type: 'text', text: 'next question' }],
      });
      expect(prompted.status).toBe(202);
      const sent = await until(
        'the next model request',
        () => recorded.requests[0] ?? other.requests[0],
      );
      expect(recorded.requests).toContain(sent);
      expect(other.requests).toHaveLength(0);
      expect(sent.model).toBe('qwen3.8-max');
      expect(JSON.stringify(sent.messages)).toContain('FIRST-REPLY');
    },
  );

  it('continues it with its context, model and approval mode', async () => {
    const sandbox = await newSandbox();
    const marker = path.join(sandbox.project, 'ran-without-asking');
    const fake = await startFakeModel([
      toolCall('Bash', { command: `touch '${marker}'`, description: 'touch' }),
      reply('second answer'),
      reply('third answer'),
    ]);
    onTestFinished(() => fake.close());
    const entry = (id: string) => ({
      id,
      baseUrl: fake.baseUrl,
    });
    const projectSettingsDir = path.join(sandbox.project, '.qwen');
    mkdirSync(projectSettingsDir, { recursive: true });
    writeFileSync(
      path.join(projectSettingsDir, 'settings.json'),
      JSON.stringify({
        modelProviders: { openai: [entry('other-model'), entry('fake-model')] },
        security: { auth: { selectedType: 'openai', apiKey: 'test' } },
        model: { name: 'other-model' },
      }),
    );
    const id = await sandbox.seedLegacySession('text');
    const legacyFile = path.join(legacyChatsDir(sandbox), `${id}.jsonl`);
    const record = (subtype: string, systemPayload: object) => {
      const last = readFileSync(legacyFile, 'utf8').trim().split('\n').at(-1)!;
      const { uuid: parentUuid } = JSON.parse(last) as { uuid: string };
      const uuid = randomUUID();
      appendFileSync(
        legacyFile,
        `${JSON.stringify({ uuid, parentUuid, sessionId: id, cwd: sandbox.project, type: 'system', subtype, systemPayload })}\n`,
      );
    };
    record('session_model', {
      modelId: 'fake-model',
      authType: 'openai',
      baseUrl: fake.baseUrl,
    });
    record('session_approval_mode', { mode: 'yolo' });

    const load = (url: string) =>
      until('POST /session/:id/load', async () => {
        const res = await request(`${url}/session/${id}/load`, 'POST', {});
        return res.status === 503 ? undefined : res;
      });
    const prompt = async (url: string, text: string, answered: number) => {
      const res = await request(`${url}/session/${id}/prompt`, 'POST', {
        prompt: [{ type: 'text', text }],
      });
      expect(res.status).toBe(202);
      await until(`the answer to ${text}`, async () => {
        const status = await request(`${url}/session/${id}/status`, 'GET');
        const body = (await status.json()) as { hasActivePrompt?: boolean };
        return (
          (body.hasActivePrompt === false &&
            fake.requests.length >= answered) ||
          undefined
        );
      });
    };

    const first = await startServe(sandbox);
    const loaded = await load(first.url);
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toMatchObject({
      state: {
        modes: { currentModeId: 'yolo' },
        models: { currentModelId: 'openai/fake-model' },
      },
    });
    await prompt(first.url, 'second question', 2);
    expect(existsSync(marker)).toBe(true);
    const [request1] = fake.requests;
    expect(request1!.model).toBe('fake-model');
    expect(request1!.messages.map(({ role }) => role)).toContain('assistant');

    const exited = new Promise((resolve) => first.child.once('exit', resolve));
    first.child.kill('SIGTERM');
    await exited;

    // The kernel's transcript carries the model and both turns from here on.
    const second = await startServe(sandbox);
    expect((await load(second.url)).status).toBe(200);
    await prompt(second.url, 'third question', 3);
    const last = fake.requests.at(-1)!;
    expect(last.model).toBe('fake-model');
    expect(JSON.stringify(last.messages)).toContain('second answer');

    // Neither copy may bring the session back.
    const deleted = await request(`${second.url}/sessions/delete`, 'POST', {
      sessionIds: [id],
    });
    expect(await deleted.json()).toMatchObject({ removed: [id] });
    expect(
      findFilesBySuffix(path.join(sandbox.home, '.qwen'), `${id}.jsonl`),
    ).toEqual([]);
    expect((await load(second.url)).status).toBe(404);
  });
});
