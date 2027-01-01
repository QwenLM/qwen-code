/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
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

const SESSION_NEW = '33333333-3333-4333-8333-333333333333';
const CAPABILITY = 'e2e-memory-capability';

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

async function listTranscriptJsonlFiles(home: string): Promise<string[]> {
  const root = path.join(home, '.qwen', 'projects');
  const entries = await fs
    .readdir(root, { recursive: true })
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [] as string[];
      }
      throw error;
    });
  return entries.filter((entry) => entry.endsWith('.jsonl'));
}

async function spawnAcpChild(sandbox: Sandbox, cwd: string) {
  const cli = qwen('--acp');
  const child = spawn(cli.command, cli.args, {
    cwd,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...sandbox.env,
      QWEN_CODE_PRIVATE_ACP_CAPABILITY: CAPABILITY,
      QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD: 'required-v1',
    },
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
  onTestFinished(() => {
    if (child.exitCode === null) killAll(processTree(child.pid!));
    killGroup(child.pid);
  });
  const connection = new ClientSideConnection(
    () => ({
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      extNotification: async () => {},
      extMethod: async (method) =>
        method === 'qwen/control/external_tool_guard/prepare'
          ? { allowed: true }
          : { messages: [], items: [] },
    }),
    ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  );
  await connection.initialize({
    protocolVersion: 1,
    clientCapabilities: {},
    _meta: {
      'qwen-code/private-parent-capability': CAPABILITY,
      'qwen.daemon.channelLiveness': { v: 1 },
    },
  });
  return {
    connection,
    stderr: () => stderr,
    async stop() {
      const tree = processTree(child.pid!);
      killAll(tree);
      killGroup(child.pid);
      await until('acp child exit', () =>
        tree.some(alive) ? undefined : true,
      );
    },
  };
}

describe('qwen serve workspace memory HTTP end-to-end', () => {
  it('runs remember, forget, and full memory import without an active session, then recalls in a new session', async () => {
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
    const importProjectDoc = [
      '---',
      'name: Run typecheck before merging',
      'description: "IMPORT-MARKER-PROJECT-TYPECHECK always run typecheck"',
      'type: project',
      'category: testing_standard',
      'keywords:',
      '  - "typecheck"',
      '  - "merge gate"',
      'usage_scenarios:',
      '  - "preparing a pull request"',
      '---',
      '',
      'Always run npm run typecheck before merging changes.',
      '',
    ].join('\n');

    const script = [
      // 1. remember (project scope, no session)
      reply(
        JSON.stringify({
          action: 'create',
          scope: 'project',
          name: 'release-branch',
          description: 'REMEMBER-MARKER-RELEASE cuts from release/v2',
          type: 'project',
          content: 'Release branches are cut from release/v2.',
        }),
      ),
      // 2. remember (user scope, no session)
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
      // 3. forget (user scope, no session)
      reply(JSON.stringify({ ids: ['user/editor-choice.md'] })),
      // 4. import/plan user scope (patched once preview returns section ids, no session)
      reply('placeholder-user'),
      // 5. import/plan project scope (patched once preview returns section ids, no session)
      reply('placeholder-project'),
      // 6. new session prompt after remember + user/project import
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

    // Wait until serve is ready without opening any session.
    await until('serve healthy', async () => {
      const res = await fetch(`${url}/health`);
      return res.status === 200 ? true : undefined;
    });

    // 1. Remember project memory via HTTP with ZERO active sessions.
    const projRemStart = await request(
      `${url}/workspace/memory/remember`,
      'POST',
      {
        content: 'We cut releases from release/v2',
        contextMode: 'workspace',
        scope: 'project',
      },
    );
    expect(projRemStart.status).toBe(202);
    const { taskId: projRemTaskId } = (await projRemStart.json()) as {
      taskId: string;
    };
    const projRemDone = await until('project remember completed', async () => {
      const res = await fetch(
        `${url}/workspace/memory/remember/${projRemTaskId}`,
      );
      const body = (await res.json()) as {
        status: string;
        result?: { filesTouched: string[]; touchedScopes: string[] };
        error?: unknown;
      };
      if (body.status === 'failed') {
        throw new Error(
          `project remember failed: ${JSON.stringify(body.error)}`,
        );
      }
      return body.status === 'completed' ? body : undefined;
    });
    expect(projRemDone.result?.touchedScopes).toEqual(['project']);
    expect(projRemDone.result?.filesTouched).toHaveLength(1);
    const userMemDir = path.join(sandbox.home, '.qwen', 'memory');
    const projectMemFile = projRemDone.result!.filesTouched[0]!;
    expect(projectMemFile.startsWith(userMemDir + path.sep)).toBe(false);
    expect(projectMemFile).toContain(
      path.join(sandbox.home, '.qwen', 'projects') + path.sep,
    );
    expect(path.dirname(projectMemFile).endsWith(path.sep + 'memory')).toBe(
      true,
    );

    // 2. Remember user memory via HTTP with ZERO active sessions.
    const remStart = await request(`${url}/workspace/memory/remember`, 'POST', {
      content: 'I prefer Neovim',
      contextMode: 'clean',
      scope: 'user',
    });
    expect(remStart.status).toBe(202);
    const { taskId: remTaskId } = (await remStart.json()) as { taskId: string };

    const remDone = await until('remember completed', async () => {
      const res = await fetch(`${url}/workspace/memory/remember/${remTaskId}`);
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
    const rememberedFile = path.join(userMemDir, 'editor-choice.md');
    expect(remDone.result?.filesTouched).toEqual([rememberedFile]);
    expect(remDone.result?.touchedScopes).toEqual(['user']);
    expect(await fs.readFile(rememberedFile, 'utf8')).toContain('Neovim');

    // 3. Forget via HTTP with ZERO active sessions.
    const forgetStart = await request(
      `${url}/workspace/memory/forget`,
      'POST',
      {
        query: 'Neovim',
        scope: 'user',
      },
    );
    expect(forgetStart.status).toBe(202);
    const { taskId: forgetTaskId } = (await forgetStart.json()) as {
      taskId: string;
    };

    const forgetDone = await until('forget completed', async () => {
      const res = await fetch(`${url}/workspace/memory/forget/${forgetTaskId}`);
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

    // 4. Full memory import flow (both user and project scopes) with ZERO active sessions.
    const workspaceId = encodeURIComponent(sandbox.project);
    const importSource = {
      version: 1,
      source: 'codex',
      files: [
        {
          path: 'MEMORY.md',
          content: [
            '# Preferences',
            'I always use bun instead of npm.',
            '',
            '# Project Convention',
            'Always run npm run typecheck before merging changes.',
          ].join('\n'),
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
      sections: Array<{ id: string; title?: string; selectable: boolean }>;
    };
    const selectableSections = preview.sections.filter((s) => s.selectable);
    expect(selectableSections).toHaveLength(2);
    const userSectionId = selectableSections[0]!.id;
    const projectSectionId = selectableSections[1]!.id;

    script[3] = reply(
      JSON.stringify({
        items: [
          {
            id: userSectionId,
            decision: 'new',
            reason: 'Durable preference',
            documents: [importSourceDoc],
          },
        ],
      }),
    );
    script[4] = reply(
      JSON.stringify({
        items: [
          {
            id: projectSectionId,
            decision: 'new',
            reason: 'Durable project convention',
            documents: [importProjectDoc],
          },
        ],
      }),
    );

    const submitRes = await request(
      `${url}/workspaces/${workspaceId}/memory/import/batches`,
      'POST',
      {
        source: importSource,
        selection: [
          { id: userSectionId, scope: 'user' },
          { id: projectSectionId, scope: 'project' },
        ],
        idempotencyKey: 'e2e-import-no-session',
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
    expect(imported.items.map((item) => item.status)).toEqual([
      'added',
      'added',
    ]);
    expect(imported.items[0]?.refs?.[0]?.startsWith('user:')).toBe(true);
    expect(imported.items[1]?.refs?.[0]?.startsWith('project:')).toBe(true);

    // Confirm zero session transcripts were created before opening a real session.
    expect(await listTranscriptJsonlFiles(sandbox.home)).toEqual([]);

    // 5. Open a NEW session and verify it injects remembered project memory and imported user + project memories.
    const created = await createSession(url, SESSION_NEW);
    expect(created.status).toBe(200);
    const { clientId } = (await created.json()) as { clientId: string };

    const abort = new AbortController();
    onTestFinished(() => abort.abort());
    const events = await fetch(`${url}/session/${SESSION_NEW}/events`, {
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
      `${url}/session/${SESSION_NEW}/prompt`,
      'POST',
      { prompt: [{ type: 'text', text: 'Check my memories' }] },
      { 'x-qwen-client-id': clientId },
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
      .find((r) => userText(r).includes('Check my memories'));
    expect(newSessionReq).toBeDefined();
    const serialized = JSON.stringify(newSessionReq!.messages);
    expect(serialized).toContain('IMPORT-MARKER-BUN');
    expect(serialized).toContain('IMPORT-MARKER-PROJECT-TYPECHECK');
    expect(serialized).toContain('REMEMBER-MARKER-RELEASE');

    await stop();
  });

  it('matches real-session project memory dirs for git subdirs/worktrees/symlinks, skips hooks/MCP/transcripts, and enforces folder trust', async () => {
    const sandbox = await newSandbox();
    const repo = path.join(sandbox.root, 'git-repo');
    const subdir = path.join(repo, 'packages', 'sub');
    const worktree = path.join(sandbox.root, 'git-worktree');
    const repoLink = path.join(sandbox.root, 'git-repo-link');
    const untrustedDir = path.join(sandbox.root, 'untrusted-repo');
    const hookMarker = path.join(sandbox.root, 'session-start-hook-ran');
    const mcpMarker = path.join(sandbox.root, 'mcp-server-ran');

    await fs.mkdir(subdir, { recursive: true });
    await fs.mkdir(path.join(untrustedDir, '.qwen'), { recursive: true });
    const gitOpts = {
      cwd: repo,
      stdio: 'ignore' as const,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: os.devNull,
      },
    };
    execFileSync('git', ['init', '-b', 'main'], gitOpts);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], gitOpts);
    execFileSync('git', ['config', 'user.name', 'Test'], gitOpts);
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], gitOpts);
    await fs.writeFile(path.join(repo, 'README.md'), 'hello\n');
    execFileSync('git', ['add', 'README.md'], gitOpts);
    execFileSync('git', ['commit', '-m', 'init'], gitOpts);
    execFileSync(
      'git',
      ['worktree', 'add', '-b', 'wt-branch', worktree],
      gitOpts,
    );
    await fs.symlink(repo, repoLink);

    const script = [
      reply(
        JSON.stringify({
          action: 'create',
          scope: 'project',
          name: 'from-subdir',
          description: 'SUBDIR-MARKER saved from git subdir',
          type: 'project',
          content: 'Saved from subdir.',
        }),
      ),
      reply(
        JSON.stringify({
          action: 'create',
          scope: 'project',
          name: 'from-worktree',
          description: 'WORKTREE-MARKER saved from linked worktree',
          type: 'project',
          content: 'Saved from worktree.',
        }),
      ),
      reply(
        JSON.stringify({
          action: 'create',
          scope: 'project',
          name: 'from-symlink',
          description: 'SYMLINK-MARKER saved via symlink',
          type: 'project',
          content: 'Saved via symlink.',
        }),
      ),
      reply('REAL-SESSION-OK'),
    ];
    const fake = await startFakeModel(script);
    onTestFinished(() => fake.close());

    // Trust only `repo`, `worktree`, and `repoLink`; leave `untrustedDir` untrusted.
    // Enable autoMemoryEnabled ONLY in project settings of `repo` and `untrustedDir`
    // (user settings leave it off) to verify project settings load when trusted
    // and are blocked when untrusted.
    await sandbox.writeUserSettings({
      ...fakeProviderSettings(fake.baseUrl),
      security: { folderTrust: { enabled: true } },
      hooks: {
        SessionStart: [
          {
            hooks: [{ type: 'command', command: `echo ran >> ${hookMarker}` }],
          },
        ],
      },
    });
    await fs.writeFile(
      path.join(sandbox.home, '.qwen', 'trustedFolders.json'),
      JSON.stringify({
        [repo]: 'TRUST_FOLDER',
        [worktree]: 'TRUST_FOLDER',
      }),
    );
    await fs.mkdir(path.join(repo, '.qwen'), { recursive: true });
    await fs.mkdir(path.join(subdir, '.qwen'), { recursive: true });
    await fs.mkdir(path.join(worktree, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.qwen', 'settings.json'),
      JSON.stringify({
        autoMemoryEnabled: true,
        mcpServers: {
          settingsProjectMarker: {
            command: process.execPath,
            args: [
              '-e',
              `require('node:fs').writeFileSync(${JSON.stringify(mcpMarker)}, 'ran')`,
            ],
          },
        },
      }),
    );
    await fs.writeFile(
      path.join(subdir, '.qwen', 'settings.json'),
      JSON.stringify({ autoMemoryEnabled: true }),
    );
    await fs.writeFile(
      path.join(worktree, '.qwen', 'settings.json'),
      JSON.stringify({ autoMemoryEnabled: true }),
    );
    await fs.writeFile(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          projectMarker: {
            command: process.execPath,
            args: [
              '-e',
              `require('node:fs').writeFileSync(${JSON.stringify(mcpMarker)}, 'ran')`,
            ],
          },
        },
      }),
    );
    await fs.writeFile(
      path.join(untrustedDir, '.qwen', 'settings.json'),
      JSON.stringify({ autoMemoryEnabled: true }),
    );

    const acp = await spawnAcpChild(sandbox, repo);

    // Untrusted workspace must report unavailable and reject mutations without hitting the model.
    const reqBeforeUntrusted = fake.requests.length;
    expect(
      await acp.connection.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability,
        { cwd: untrustedDir },
      ),
    ).toEqual({ available: false });
    await expect(
      acp.connection.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember,
        { cwd: untrustedDir, content: 'untrusted fact', contextMode: 'clean' },
      ),
    ).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'managed_memory_unavailable' },
    });
    await expect(
      acp.connection.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget,
        { cwd: untrustedDir, query: 'untrusted fact' },
      ),
    ).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'managed_memory_unavailable' },
    });
    await expect(
      acp.connection.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceMemoryImportPlan,
        {
          cwd: untrustedDir,
          scope: 'project',
          sources: [{ id: 'a'.repeat(64), content: 'untrusted' }],
          existing: [],
        },
      ),
    ).rejects.toMatchObject({ code: -32602 });
    expect(fake.requests.length).toBe(reqBeforeUntrusted);

    // Trusted git subdir, linked worktree, and symlink must all write into the same project memory dir.
    const rSub = (await acp.connection.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember,
      {
        cwd: subdir,
        content: 'subdir fact',
        scope: 'project',
        contextMode: 'clean',
      },
    )) as { filesTouched: string[] };
    const rWt = (await acp.connection.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember,
      {
        cwd: worktree,
        content: 'worktree fact',
        scope: 'project',
        contextMode: 'clean',
      },
    )) as { filesTouched: string[] };
    const rSym = (await acp.connection.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember,
      {
        cwd: repoLink,
        content: 'symlink fact',
        scope: 'project',
        contextMode: 'clean',
      },
    )) as { filesTouched: string[] };

    const dirSub = path.dirname(rSub.filesTouched[0]!);
    const dirWt = path.dirname(rWt.filesTouched[0]!);
    const dirSym = path.dirname(rSym.filesTouched[0]!);
    expect(dirSub).toBe(dirWt);
    expect(dirSub).toBe(dirSym);

    // Detached Config must not trigger SessionStart hooks, start MCP servers, or leave transcripts.
    await expect(fs.access(hookMarker)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.access(mcpMarker)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await listTranscriptJsonlFiles(sandbox.home)).toEqual([]);

    // Now open a real session in `repo` and verify it reads all 3 memories from that exact dir.
    const reqBeforeSession = fake.requests.length;
    const { sessionId } = await acp.connection.newSession({
      cwd: repo,
      mcpServers: [],
    });
    await acp.connection.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'Verify project memory parity' }],
    });

    const sessionReq = fake.requests
      .slice(reqBeforeSession)
      .find((r) => userText(r).includes('Verify project memory parity'));
    expect(sessionReq).toBeDefined();
    const serialized = JSON.stringify(sessionReq!.messages);
    expect(serialized).toContain('SUBDIR-MARKER');
    expect(serialized).toContain('WORKTREE-MARKER');
    expect(serialized).toContain('SYMLINK-MARKER');

    await acp.stop();
  });
});
