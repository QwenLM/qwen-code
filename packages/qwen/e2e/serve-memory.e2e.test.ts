/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { reply, startFakeModel, userText } from './helpers/fake-model.js';
import {
  alive,
  fakeProviderSettings,
  killAll,
  killGroup,
  newSandbox,
  processTree,
  qwen,
  until,
} from './helpers/run-qwen.js';
import type { Sandbox } from './helpers/sandbox.js';

const SESSION_1 = '22222222-2222-4222-8222-222222222222';
const SESSION_2 = '33333333-3333-4333-8333-333333333333';

function request(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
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
  const url = await until('serve listener', () => {
    if (child.exitCode !== null) throw new Error(`serve exited:\n${output}`);
    return /listening on (http:\S+)/.exec(output)?.[1];
  });
  return {
    url,
    output: () => output,
    async stop() {
      const tree = processTree(child.pid!);
      child.kill('SIGTERM');
      await until('serve exit', () => (tree.some(alive) ? undefined : true));
    },
  };
}

async function createSession(url: string, sessionId: string) {
  return until(`POST /session ${sessionId}`, async () => {
    const res = await request(`${url}/session`, 'POST', {
      sessionId,
      approvalMode: 'default',
    });
    return res.status === 503 ? undefined : res;
  });
}

describe('qwen serve workspace memory HTTP end-to-end', () => {
  it('runs remember, forget, and full memory import with new-session recall', async () => {
    const sandbox = await newSandbox();
    const importSourceDoc = [
      '---',
      'name: Prefers bun runtime',
      'description: "IMPORT-MARKER-BUN prefers bun over npm"',
      'type: user',
      'category: tech_stack',
      'keywords:',
      '  - "bun runtime"',
      '  - "package manager"',
      'usage_scenarios:',
      '  - "choosing js package manager"',
      '---',
      '',
      'Always use bun instead of npm.',
      '',
    ].join('\n');

    const script = [
      // 1. remember
      reply(
        JSON.stringify({
          action: 'create',
          scope: 'user',
          name: 'editor-choice',
          description: 'REMEMBER-MARKER-NEOVIM uses Neovim',
          type: 'user',
          content: 'Prefers Neovim for all editing.',
        }),
      ),
      // 2. forget
      reply(JSON.stringify({ ids: ['user/editor-choice.md'] })),
      // 3. import/plan (patched once preview returns section id)
      reply('placeholder'),
      // 4. new session prompt after import
      reply('IMPORT-RECALL-OK'),
    ];
    const fake = await startFakeModel(script);
    onTestFinished(() => fake.close());

    await sandbox.writeUserSettings({
      ...fakeProviderSettings(fake.baseUrl),
      autoMemoryEnabled: true,
      autoMemoryUserScopeEnabled: true,
    });

    const { url, stop } = await startServe(sandbox);

    // Create an active session so workspace memory has a live Config.
    const created1 = await createSession(url, SESSION_1);
    expect(created1.status).toBe(200);
    const { clientId } = (await created1.json()) as { clientId: string };
    const authHeaders = { 'x-qwen-client-id': clientId };

    // 1. Remember via HTTP
    const remStart = await request(
      `${url}/workspace/memory/remember`,
      'POST',
      { content: 'I prefer Neovim', contextMode: 'clean', scope: 'user' },
      authHeaders,
    );
    expect(remStart.status).toBe(202);
    const { taskId: remTaskId } = (await remStart.json()) as { taskId: string };

    const remDone = await until('remember completed', async () => {
      const res = await fetch(`${url}/workspace/memory/remember/${remTaskId}`, {
        headers: authHeaders,
      });
      const body = (await res.json()) as {
        status: string;
        result?: { filesTouched: string[]; touchedScopes: string[] };
        error?: unknown;
      };
      if (body.status === 'failed') {
        throw new Error(`remember failed: ${JSON.stringify(body.error)}`);
      }
      return body.status === 'completed' ? body : undefined;
    });
    const userMemDir = path.join(sandbox.home, '.qwen', 'memory');
    const rememberedFile = path.join(userMemDir, 'editor-choice.md');
    expect(remDone.result?.filesTouched).toEqual([rememberedFile]);
    expect(remDone.result?.touchedScopes).toEqual(['user']);
    expect(await fs.readFile(rememberedFile, 'utf8')).toContain('Neovim');

    // 2. Forget via HTTP
    const forgetStart = await request(
      `${url}/workspace/memory/forget`,
      'POST',
      { query: 'Neovim', scope: 'user' },
      authHeaders,
    );
    expect(forgetStart.status).toBe(202);
    const { taskId: forgetTaskId } = (await forgetStart.json()) as {
      taskId: string;
    };

    const forgetDone = await until('forget completed', async () => {
      const res = await fetch(
        `${url}/workspace/memory/forget/${forgetTaskId}`,
        { headers: authHeaders },
      );
      const body = (await res.json()) as {
        status: string;
        result?: {
          removedEntries: Array<{ filePath: string }>;
          touchedScopes: string[];
        };
        error?: unknown;
      };
      if (body.status === 'failed') {
        throw new Error(`forget failed: ${JSON.stringify(body.error)}`);
      }
      return body.status === 'completed' ? body : undefined;
    });
    expect(forgetDone.result?.removedEntries).toHaveLength(1);
    expect(forgetDone.result?.removedEntries[0]?.filePath).toBe(rememberedFile);
    await expect(fs.access(rememberedFile)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    // 3. Full memory import flow: preview -> submit -> poll completed
    const workspaceId = encodeURIComponent(sandbox.project);

    const importSource = {
      version: 1,
      source: 'codex',
      files: [
        {
          path: 'MEMORY.md',
          content: '# Preferences\nI always use bun instead of npm.',
        },
      ],
    };
    const previewRes = await request(
      `${url}/workspaces/${workspaceId}/memory/import/preview`,
      'POST',
      importSource,
    );
    const previewBody = await previewRes.text();
    expect(previewRes.status, previewBody).toBe(200);
    const preview = JSON.parse(previewBody) as {
      sections: Array<{ id: string; selectable: boolean }>;
    };
    const selectable = preview.sections.find((s) => s.selectable);
    expect(selectable).toBeDefined();
    const importSectionId = selectable!.id;

    // Replace step 3 in the fake model script with the real section id.
    script[2] = reply(
      JSON.stringify({
        items: [
          {
            id: importSectionId,
            decision: 'new',
            reason: 'Durable preference',
            documents: [importSourceDoc],
          },
        ],
      }),
    );

    const submitRes = await request(
      `${url}/workspaces/${workspaceId}/memory/import/batches`,
      'POST',
      {
        source: importSource,
        selection: [{ id: importSectionId, scope: 'user' }],
        idempotencyKey: 'e2e-import-1',
      },
    );
    expect(submitRes.status).toBe(202);
    const submitted = (await submitRes.json()) as { id: string };

    const imported = await until('memory import completed', async () => {
      const res = await fetch(
        `${url}/workspaces/${workspaceId}/memory/import/batches/${submitted.id}`,
      );
      const body = (await res.json()) as {
        status: string;
        items: Array<{ status: string; refs?: string[]; reason?: string }>;
      };
      if (body.status === 'partial' || body.status === 'cancelled') {
        throw new Error(`import did not complete: ${JSON.stringify(body)}`);
      }
      return body.status === 'completed' ? body : undefined;
    });
    expect(imported.items[0]?.status).toBe('added');

    // Verify file + MEMORY.md landed in harness user memory directory.
    const userIndex = await fs.readFile(
      path.join(userMemDir, 'MEMORY.md'),
      'utf8',
    );
    expect(userIndex).toContain('IMPORT-MARKER-BUN');

    // 4. Open a NEW session and verify it injects the imported memory index.
    const created2 = await createSession(url, SESSION_2);
    expect(created2.status).toBe(200);
    const { clientId: clientId2 } = (await created2.json()) as {
      clientId: string;
    };

    const abort = new AbortController();
    onTestFinished(() => abort.abort());
    const events = await fetch(`${url}/session/${SESSION_2}/events`, {
      signal: abort.signal,
      headers: { accept: 'text/event-stream' },
    });
    let stream = '';
    const reading = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of events.body!) stream += decoder.decode(chunk);
    })().catch(() => {});

    const reqCountBefore = fake.requests.length;
    const promptRes = await request(
      `${url}/session/${SESSION_2}/prompt`,
      'POST',
      { prompt: [{ type: 'text', text: 'Which package manager do I use?' }] },
      { 'x-qwen-client-id': clientId2 },
    );
    expect(promptRes.status).toBe(202);
    await until('new session turn done', () =>
      stream.includes('IMPORT-RECALL-OK') && stream.includes('end_turn')
        ? true
        : undefined,
    );
    abort.abort();
    await reading;

    const newSessionReq = fake.requests
      .slice(reqCountBefore)
      .find((r) => userText(r).includes('Which package manager do I use?'));
    expect(newSessionReq).toBeDefined();
    expect(JSON.stringify(newSessionReq!.messages)).toContain(
      'IMPORT-MARKER-BUN',
    );

    await stop();
  });
});
