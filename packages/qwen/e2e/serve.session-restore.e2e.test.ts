/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { LegacyChatRecord } from '../src/legacy-transcript/types.js';
import { reply, startFakeModel, toolCall } from './helpers/fake-model.js';
import {
  fakeProviderSettings,
  killGroup,
  newSandbox,
  qwen,
  runQwen,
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

async function startAcp(sandbox: Sandbox) {
  const cli = qwen('--acp');
  const child = spawn(cli.command, cli.args, {
    cwd: sandbox.project,
    env: sandbox.env,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  onTestFinished(async () => {
    killGroup(child.pid);
    await exited;
  });
  const connection = new ClientSideConnection(
    () => ({
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    }),
    ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  );
  await connection.initialize({ protocolVersion: 1, clientCapabilities: {} });
  return { connection, child };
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
  it.each(['native', 'migrated', 'forked', 'user', 'tool_result', 'assistant'])(
    'reads and archives a %s Harness conversation after its checkout disappears',
    async (format) => {
      const sandbox = await newSandbox();
      const cwd = sandbox.project;
      const primary = {
        ...sandbox,
        project: path.join(sandbox.root, 'primary'),
      };
      mkdirSync(primary.project);
      let legacyId: string | undefined;
      if (format === 'migrated')
        legacyId = await sandbox.seedLegacySession('text');
      if (
        format === 'user' ||
        format === 'tool_result' ||
        format === 'assistant'
      ) {
        legacyId = await sandbox.seedLegacySession('tool-call');
        const file = path.join(legacyChatsDir(sandbox), legacyId + '.jsonl');
        const lines = readFileSync(file, 'utf8').trim().split('\n');
        const tail = lines.findIndex(
          (line) => JSON.parse(line).type === format,
        );
        expect(tail).toBeGreaterThanOrEqual(0);
        writeFileSync(file, lines.slice(0, tail + 1).join('\n') + '\n');
      }
      let sourceId: string | undefined;
      if (format === 'forked') {
        const source = await runQwen({
          sandbox,
          args: ['-p', 'source prompt', '--output-format', 'json'],
          model: [reply('source reply')],
        });
        expect(source.exitCode).toBe(0);
        sourceId = (JSON.parse(source.stdout) as { session_id: string })
          .session_id;
        expect(sourceId).toBeTruthy();
      }
      const note = path.join(cwd, 'note.txt');
      writeFileSync(note, 'history tool output');
      const recorded = await runQwen({
        sandbox,
        args: [
          ...(legacyId ? ['--resume', legacyId] : []),
          ...(sourceId ? ['--resume', sourceId, '--fork-session'] : []),
          '-p',
          'history prompt',
          '--output-format',
          'json',
        ],
        model: [toolCall('Read', { file_path: note }), reply('history reply')],
      });
      expect(recorded.exitCode).toBe(0);
      expect(JSON.stringify(recorded.model.requests[1]?.messages)).toContain(
        'history tool output',
      );
      const { session_id: id } = JSON.parse(recorded.stdout) as {
        session_id: string;
      };
      expect(id).toBeTruthy();
      if (legacyId) expect(id).toBe(legacyId);
      if (sourceId) expect(id).not.toBe(sourceId);
      const files = findFilesBySuffix(
        path.join(sandbox.home, '.qwen', 'projects'),
        id + '.jsonl',
      ).sort();
      expect(files).toHaveLength(legacyId ? 2 : 1);
      const before = files.map((file) => readFileSync(file));
      if (sourceId)
        expect(before[0].toString()).toContain('"type":"relocated"');
      const initial = await startServe(primary);
      const added = await until('workspace registration', async () => {
        const response = await request(initial.url + '/workspaces', 'POST', {
          cwd,
          persist: true,
        });
        return response.status === 503 ? undefined : response;
      });
      expect(added.status).toBe(201);
      const workspace = ((await added.json()) as { id: string }).id;
      if (format === 'native') {
        const library = await request(
          initial.url +
            '/workspaces/' +
            workspace +
            '/session/' +
            id +
            '/artifact-library',
          'GET',
        );
        expect(library.status).toBe(200);
        expect(await library.json()).toMatchObject({
          sessionId: id,
          artifacts: [],
        });
      }
      initial.child.kill('SIGTERM');
      await until('Serve shutdown', () =>
        initial.child.exitCode !== null || initial.child.signalCode !== null
          ? true
          : undefined,
      );
      const acp =
        format === 'native' || format === 'migrated'
          ? await startAcp(format === 'native' ? sandbox : primary)
          : undefined;
      const live =
        acp && format === 'migrated'
          ? await acp.connection.newSession({ cwd, mcpServers: [] })
          : undefined;
      renameSync(cwd, cwd + '-moved');
      const restarted = await startServe(primary);
      const base = restarted.url + '/workspaces/' + workspace;
      const listed = await until('history', async () => {
        const response = await request(base + '/sessions', 'GET');
        return response.status === 503 ? undefined : response;
      });
      expect(await listed.json()).toMatchObject({
        sessions: sourceId
          ? expect.arrayContaining([
              expect.objectContaining({ sessionId: id }),
              expect.objectContaining({ sessionId: sourceId }),
            ])
          : [{ sessionId: id }],
      });
      const replay = () =>
        request(base + '/session/' + id + '/transcript', 'GET');
      expect(await (await replay()).text()).toContain('history reply');
      const move = async (action: string) =>
        (
          await request(base + '/sessions/' + action, 'POST', {
            sessionIds: [id],
          })
        ).json();
      if (acp && live) {
        expect(await move('archive')).toMatchObject({
          archived: [],
          errors: [{ sessionId: id, error: 'Workspace history is busy' }],
        });
        await acp.connection.closeSession({ sessionId: live.sessionId });
      }
      expect(await move('archive')).toMatchObject({
        archived: [id],
        errors: [],
      });
      for (const [index, file] of files.entries()) {
        expect(existsSync(file)).toBe(false);
        expect(
          readFileSync(
            path.join(path.dirname(file), 'archive', path.basename(file)),
          ),
        ).toEqual(before[index]);
      }
      expect((await replay()).status).toBe(409);
      expect(await move('unarchive')).toMatchObject({
        unarchived: [id],
        errors: [],
      });
      expect(await (await replay()).text()).toContain('history reply');
      if (sourceId) {
        // The fork shares its first prompt with the still-active source.
        const restored = readFileSync(files[0]);
        expect(restored.subarray(0, before[0].length)).toEqual(before[0]);
        expect(JSON.parse(restored.toString('utf8', before[0].length))).toEqual(
          {
            type: 'ai-title',
            sessionId: id,
            aiTitle: 'source prompt(1)',
          },
        );
      } else {
        expect(files.map((file) => readFileSync(file))).toEqual(before);
      }
      if (acp) {
        expect(acp.child.exitCode).toBeNull();
        expect(acp.child.signalCode).toBeNull();
      }
      expect(existsSync(cwd)).toBe(false);
    },
  );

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
  const load = (url: string, id: string) =>
    until('POST /session/:id/load', async () => {
      const res = await request(`${url}/session/${id}/load`, 'POST', {});
      return res.status === 503 ? undefined : res;
    });

  function legacyRecords(sandbox: Sandbox, id: string) {
    const file = path.join(legacyChatsDir(sandbox), `${id}.jsonl`);
    const records = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as LegacyChatRecord);
    return { file, records };
  }

  it('continues it with its context and model, and deletes both copies', async () => {
    const sandbox = await newSandbox();
    const fake = await startFakeModel([
      reply('second answer'),
      reply('third answer'),
    ]);
    onTestFinished(() => fake.close());
    const entry = (id: string) => ({
      id,
      baseUrl: fake.baseUrl,
      envKey: 'FAKE_KEY',
    });
    await sandbox.writeUserSettings({
      env: { FAKE_KEY: 'test' },
      modelProviders: { openai: [entry('other-model'), entry('fake-model')] },
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'other-model' },
    });
    mkdirSync(path.join(sandbox.project, '.qwen'));
    writeFileSync(
      path.join(sandbox.project, '.qwen', 'settings.local.json'),
      '{ "privacy": { "usageStatisticsEnabled": false, }, }',
    );
    const id = await sandbox.seedLegacySession('text');
    const legacyFile = path.join(legacyChatsDir(sandbox), `${id}.jsonl`);
    const last = readFileSync(legacyFile, 'utf8').trim().split('\n').at(-1)!;
    appendFileSync(
      legacyFile,
      `${JSON.stringify({
        uuid: 'set-model',
        parentUuid: (JSON.parse(last) as { uuid: string }).uuid,
        sessionId: id,
        cwd: sandbox.project,
        type: 'system',
        subtype: 'session_model',
        systemPayload: {
          modelId: 'fake-model',
          authType: 'openai',
          baseUrl: fake.baseUrl,
        },
      })}\n`,
    );
    const recorded = readFileSync(legacyFile, 'utf8');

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
      return fake.requests[answered - 1]!;
    };

    const first = await startServe(sandbox);
    const loaded = await load(first.url, id);
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toMatchObject({
      state: { models: { currentModelId: 'openai/fake-model' } },
    });
    const second = await prompt(first.url, 'second question', 1);
    expect(second.model).toBe('fake-model');
    expect(second.messages.map(({ role }) => role)).toContain('assistant');
    expect(readFileSync(legacyFile, 'utf8')).toBe(recorded);

    const exited = new Promise((resolve) => first.child.once('exit', resolve));
    first.child.kill('SIGTERM');
    await exited;

    const restarted = await startServe(sandbox);
    expect((await load(restarted.url, id)).status).toBe(200);
    const third = await prompt(restarted.url, 'third question', 2);
    expect(third.model).toBe('fake-model');
    expect(JSON.stringify(third.messages)).toContain('second answer');

    const deleted = await request(`${restarted.url}/sessions/delete`, 'POST', {
      sessionIds: [id],
    });
    expect(await deleted.json()).toMatchObject({ removed: [id] });
    expect(
      findFilesBySuffix(path.join(sandbox.home, '.qwen'), `${id}.jsonl`),
    ).toEqual([]);
    expect((await load(restarted.url, id)).status).toBe(404);
  });

  it('refuses to move a restored child alone or with its parent', async () => {
    const sandbox = await newSandbox();
    const fake = await startFakeModel([]);
    onTestFinished(() => fake.close());
    await sandbox.writeUserSettings(fakeProviderSettings(fake.baseUrl));
    const parentSessionId = await sandbox.seedLegacySession('text');
    const id = await sandbox.seedLegacySession('multi-turn');
    const { file, records } = legacyRecords(sandbox, id);
    const parentRecord: LegacyChatRecord = {
      uuid: 'legacy-parent',
      parentUuid: null,
      sessionId: id,
      cwd: sandbox.project,
      timestamp: records[0]!.timestamp,
      type: 'system',
      subtype: 'parent_session',
      systemPayload: { parentSessionId },
    };
    records[0]!.parentUuid = parentRecord.uuid;
    writeFileSync(
      file,
      [parentRecord, ...records]
        .map((record) => `${JSON.stringify(record)}\n`)
        .join(''),
    );

    const first = await startServe(sandbox);
    expect((await load(first.url, id)).status).toBe(200);
    const projectsDir = path.join(sandbox.home, '.qwen', 'projects');
    const childFiles = () => findFilesBySuffix(projectsDir, `${id}.jsonl`);
    expect(childFiles()).toHaveLength(2);

    const exited = new Promise((resolve) => first.child.once('exit', resolve));
    first.child.kill('SIGTERM');
    await exited;

    const restarted = await startServe(sandbox);
    const targetCwd = path.join(sandbox.root, 'target');
    mkdirSync(targetCwd);
    const registered = await until('workspace registration', async () => {
      const response = await request(`${restarted.url}/workspaces`, 'POST', {
        cwd: targetCwd,
      });
      return response.status === 503 ? undefined : response;
    });
    expect(registered.status).toBe(201);

    const groupFiles = () =>
      [
        ...findFilesBySuffix(projectsDir, `${parentSessionId}.jsonl`),
        ...childFiles(),
      ]
        .sort()
        .map((file) => [file, readFileSync(file)]);
    const beforeMove = groupFiles();
    for (const sessionId of [parentSessionId, id]) {
      const moved = await request(
        `${restarted.url}/session/${sessionId}/move`,
        'POST',
        { targetCwd },
      );
      expect(moved.status, `moving ${sessionId}`).toBe(409);
      expect(await moved.json()).toMatchObject({
        code: 'session_move_unsupported',
        reason: 'converted_legacy',
        sessionId: id,
      });
      expect(groupFiles()).toEqual(beforeMove);
    }

    const deleted = await request(`${restarted.url}/sessions/delete`, 'POST', {
      sessionIds: [parentSessionId],
      includeChildren: true,
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({
      removed: expect.arrayContaining([parentSessionId, id]),
      errors: [],
    });
    expect(childFiles()).toEqual([]);
  });

  it.each([
    [
      'the old reply names a model under another provider',
      'openai/gpt-4o',
      'reply',
    ],
    ['a full provider setting overrides the old endpoint', 'gpt-4o', 'user'],
    [
      'an expanded workspace key does not activate a provider',
      'gpt-4o',
      'workspace',
    ],
    ['the old record has no endpoint', 'gpt-4o', 'missing-endpoint'],
  ])('keeps the startup model when %s', async (_, modelId, scope) => {
    const sandbox = await newSandbox();
    const fake = await startFakeModel([]);
    onTestFinished(() => fake.close());
    const oldEndpoint = 'http://127.0.0.1:1/v1';
    const provider = (model: string) => ({
      protocol: 'openai',
      baseUrl: fake.baseUrl,
      apiKey: 'test',
      model,
    });
    await sandbox.writeUserSettings({
      model: { name: 'fake/fake-model' },
      providers: {
        fake: provider('fake-model'),
        openai: provider('gpt-4o'),
      },
      ...(scope === 'user'
        ? {
            modelProviders: { openai: [{ id: modelId, baseUrl: oldEndpoint }] },
          }
        : {}),
    });
    if (scope === 'workspace') {
      sandbox.env['WORKSPACE_PROVIDER_KEY'] = 'test';
      mkdirSync(path.join(sandbox.project, '.qwen'));
      writeFileSync(
        path.join(sandbox.project, '.qwen', 'settings.json'),
        JSON.stringify({
          modelProviders: {
            openai: [
              {
                id: modelId,
                baseUrl: oldEndpoint,
                envKey: 'WORKSPACE_PROVIDER_KEY',
              },
            ],
          },
        }),
      );
    }
    const id = await sandbox.seedLegacySession('text');
    const { file, records } = legacyRecords(sandbox, id);
    for (const record of records) {
      if (record.type === 'assistant') record.model = modelId;
    }
    records.push({
      uuid: 'recorded-model',
      parentUuid: records.at(-1)!.uuid,
      sessionId: id,
      cwd: sandbox.project,
      type: 'system',
      subtype: 'session_model',
      systemPayload: {
        modelId,
        authType: 'openai',
        ...(scope !== 'missing-endpoint' ? { baseUrl: oldEndpoint } : {}),
      },
    });
    writeFileSync(
      file,
      records.map((record) => `${JSON.stringify(record)}\n`).join(''),
    );

    const { url } = await startServe(sandbox);
    const loaded = await load(url, id);
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toMatchObject({
      state: { models: { currentModelId: 'fake/fake-model' } },
    });
  });

  it('includes retained tool results from a compressed legacy conversation in the next prompt', async () => {
    const sandbox = await newSandbox();
    const fake = await startFakeModel([reply('continued')]);
    onTestFinished(() => fake.close());
    await sandbox.writeUserSettings(fakeProviderSettings(fake.baseUrl));
    const id = await sandbox.seedLegacySession('tool-call');
    const { file, records } = legacyRecords(sandbox, id);
    appendFileSync(
      file,
      `${JSON.stringify({
        uuid: 'legacy-compaction',
        parentUuid: records.at(-1)!.uuid,
        sessionId: id,
        cwd: sandbox.project,
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          compressedHistory: records
            .filter(({ type }) =>
              ['user', 'assistant', 'tool_result'].includes(type),
            )
            .map(({ message }) => message),
        },
      })}\n`,
    );

    const { url } = await startServe(sandbox);
    expect((await load(url, id)).status).toBe(200);
    const res = await request(`${url}/session/${id}/prompt`, 'POST', {
      prompt: [{ type: 'text', text: 'What was the tool output?' }],
    });
    expect(res.status).toBe(202);
    const { messages } = await until(
      'the model request',
      () => fake.requests[0],
    );
    const result = messages.find(({ role }) => role === 'tool');
    expect(JSON.stringify(result?.content ?? null)).toContain(
      'Output (stdout and stderr combined): TOOL-OUTPUT',
    );
  });
});
